//! Passive PTP (IEEE 1588) listener used to show who is the Dante clock leader.
//!
//! Dante elects its leader clock with PTPv1 on multicast 224.0.1.129 (ports 319/320);
//! AES67-enabled devices also run PTPv2 on the same group. The leader multicasts Sync
//! (v1) or Announce/Sync (v2); followers multicast Delay_Req. SignalFlow only listens: it
//! never sends PTP, so it cannot disturb clocking.
//!
//! PTPv1 Sync layout (124 bytes) verified against a real Dante device.

use crate::model::{now_ms, ClockInfo};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const PTP_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 1, 129);
/// A leader sends Sync several times a second; followers send Delay_Req far less often.
const LEADER_TTL: Duration = Duration::from_secs(6);
const FOLLOWER_TTL: Duration = Duration::from_secs(90);

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind { Lead, Follow, Other }

#[derive(Debug, Clone, PartialEq)]
pub struct Msg {
    pub version: u8,
    pub kind: Kind,
    /// v1: sub-domain name (e.g. "_DFLT"); v2: domain number.
    pub domain: String,
    /// v1: 6-byte UUID (MAC); v2: 8-byte clock identity.
    pub clock_id: String,
    pub grandmaster: Option<String>,
    pub preferred: bool,
    pub stratum: Option<u8>,
    pub priority1: Option<u8>,
    pub sync_interval_ms: Option<f64>,
}

fn hex_id(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect::<Vec<_>>().join(":") }
fn cstr(b: &[u8]) -> String { String::from_utf8_lossy(b).trim_end_matches('\0').to_string() }

pub fn parse(b: &[u8]) -> Option<Msg> {
    // PTPv1: u16 versionPTP == 1 at offset 0.
    if b.len() >= 36 && b[0] == 0 && b[1] == 1 {
        let control = b[32];
        let kind = match control { 0 => Kind::Lead, 1 => Kind::Follow, _ => Kind::Other };
        let mut m = Msg {
            version: 1, kind, domain: cstr(&b[4..20]), clock_id: hex_id(&b[22..28]),
            grandmaster: None, preferred: false, stratum: None, priority1: None, sync_interval_ms: None,
        };
        if control == 0 && b.len() >= 124 {
            m.grandmaster = Some(hex_id(&b[54..60]));
            m.stratum = Some(b[67]);
            m.preferred = b[77] != 0;
            m.sync_interval_ms = Some(2f64.powi(b[83] as i8 as i32) * 1000.0);
        }
        return Some(m);
    }
    // PTPv2: versionPTP in the low nibble of byte 1.
    if b.len() >= 34 && (b[1] & 0x0f) == 2 {
        let t = b[0] & 0x0f;
        let kind = match t { 0x0 | 0xb => Kind::Lead, 0x1 => Kind::Follow, _ => Kind::Other };
        let mut m = Msg {
            version: 2, kind, domain: b[4].to_string(), clock_id: hex_id(&b[20..28]),
            grandmaster: None, preferred: false, stratum: None, priority1: None, sync_interval_ms: None,
        };
        if t == 0xb && b.len() >= 64 {
            m.priority1 = Some(b[47]);
            m.grandmaster = Some(hex_id(&b[53..61]));
        }
        if t == 0x0 { m.sync_interval_ms = Some(2f64.powi(b[33] as i8 as i32) * 1000.0); }
        return Some(m);
    }
    None
}

#[derive(Default, Clone)]
struct Seen {
    domain: String,
    clock_id: String,
    last_lead: Option<Instant>,
    last_follow: Option<Instant>,
    last_any: Option<Instant>,
    grandmaster: Option<String>,
    preferred: bool,
    stratum: Option<u8>,
    priority1: Option<u8>,
    sync_interval_ms: Option<f64>,
}

/// What PTP traffic says about each sender IP, per PTP version.
#[derive(Default)]
pub struct Tracker {
    seen: Mutex<HashMap<(Ipv4Addr, u8), Seen>>,
    pub messages: std::sync::atomic::AtomicU64,
}

impl Tracker {
    pub fn note(&self, ip: Ipv4Addr, m: &Msg) {
        self.messages.fetch_add(1, Ordering::Relaxed);
        let mut seen = self.seen.lock().unwrap();
        let s = seen.entry((ip, m.version)).or_default();
        let now = Instant::now();
        s.last_any = Some(now);
        s.domain = m.domain.clone();
        s.clock_id = m.clock_id.clone();
        match m.kind {
            Kind::Lead => {
                s.last_lead = Some(now);
                if m.grandmaster.is_some() { s.grandmaster = m.grandmaster.clone(); }
                if m.stratum.is_some() { s.stratum = m.stratum; s.preferred = m.preferred; }
                if m.priority1.is_some() { s.priority1 = m.priority1; }
                if m.sync_interval_ms.is_some() { s.sync_interval_ms = m.sync_interval_ms; }
            }
            Kind::Follow => s.last_follow = Some(now),
            Kind::Other => {}
        }
    }

    fn info_of(s: &Seen, version: u8) -> Option<ClockInfo> {
        let fresh = |t: Option<Instant>, ttl| t.map(|t| t.elapsed() < ttl).unwrap_or(false);
        let role = if fresh(s.last_lead, LEADER_TTL) { "leader" } else if fresh(s.last_follow, FOLLOWER_TTL) { "follower" } else { return None };
        let heard = s.last_any.map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
        Some(ClockInfo {
            role, ptp_version: version, domain: s.domain.clone(), clock_id: s.clock_id.clone(),
            grandmaster: s.grandmaster.clone(), preferred: s.preferred, stratum: s.stratum, priority1: s.priority1,
            sync_interval_ms: s.sync_interval_ms, last_heard_ms: now_ms().saturating_sub(heard),
        })
    }

    /// Current clock roles of one IP (v1 first).
    pub fn info(&self, ip: Ipv4Addr) -> Vec<ClockInfo> {
        let seen = self.seen.lock().unwrap();
        [1u8, 2].iter().filter_map(|v| seen.get(&(ip, *v)).and_then(|s| Self::info_of(s, *v))).collect()
    }

    /// Every IP currently acting as leader.
    pub fn leaders(&self) -> Vec<(Ipv4Addr, ClockInfo)> {
        let seen = self.seen.lock().unwrap();
        let mut v: Vec<_> = seen.iter().filter_map(|((ip, ver), s)| Self::info_of(s, *ver).filter(|c| c.role == "leader").map(|c| (*ip, c))).collect();
        v.sort_by_key(|(ip, c)| (c.ptp_version, *ip));
        v
    }
}

fn bind(port: u16, ifaces: &[(String, Ipv4Addr)]) -> std::io::Result<UdpSocket> {
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    #[cfg(unix)]
    let _ = s.set_reuse_port(true);
    s.bind(&SockAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)))?;
    let mut joined = 0;
    for (_, ip) in ifaces { if s.join_multicast_v4(&PTP_GROUP, ip).is_ok() { joined += 1; } }
    if joined == 0 { return Err(std::io::Error::new(std::io::ErrorKind::Other, "could not join 224.0.1.129 on any interface")); }
    let u: UdpSocket = s.into();
    u.set_read_timeout(Some(Duration::from_millis(500)))?;
    Ok(u)
}

/// Start listening on 319 (event) and 320 (general). Returns the error text if neither port could be opened.
pub fn start(ifaces: &[(String, Ipv4Addr)], tracker: Arc<Tracker>, stop: Arc<AtomicBool>, on_change: Arc<dyn Fn() + Send + Sync>) -> Result<(), String> {
    let mut errs = vec![];
    let mut ok = 0;
    for port in [319u16, 320] {
        match bind(port, ifaces) {
            Ok(sock) => {
                ok += 1;
                let (t, stop, cb) = (tracker.clone(), stop.clone(), on_change.clone());
                thread::spawn(move || {
                    let mut buf = [0u8; 1500];
                    let mut roles: HashMap<Ipv4Addr, Kind> = HashMap::new();
                    while !stop.load(Ordering::Relaxed) {
                        if let Ok((n, from)) = sock.recv_from(&mut buf) {
                            let std::net::SocketAddr::V4(from) = from else { continue };
                            if let Some(m) = parse(&buf[..n]) {
                                t.note(*from.ip(), &m);
                                // Tell the UI only when a sender's role changes, not on every Sync.
                                if m.kind != Kind::Other && roles.insert(*from.ip(), m.kind) != Some(m.kind) { cb(); }
                            }
                        }
                    }
                });
            }
            Err(e) => errs.push(format!("port {port}: {e}")),
        }
    }
    // Roles also expire with time: nudge the UI every few seconds so stale leaders drop off.
    let (stop2, cb) = (stop.clone(), on_change.clone());
    thread::spawn(move || while !stop2.load(Ordering::Relaxed) { thread::sleep(Duration::from_secs(5)); cb(); });
    if ok == 0 {
        let mut msg = errs.join("; ");
        if cfg!(target_os = "linux") && msg.contains("ermission") {
            let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_else(|_| "/usr/bin/signalflow".into());
            msg.push_str(&format!(". On Linux, ports below 1024 need permission: run `sudo setcap cap_net_bind_service=+ep \"{exe}\"` once, then restart SignalFlow"));
        }
        if cfg!(target_os = "android") { msg.push_str(". Android apps cannot open ports below 1024, so clock roles are not available on Android"); }
        Err(msg)
    } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn unhex(s: &str) -> Vec<u8> { (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect() }

    /// Sync captured from a real Dante (Inferno) leader.
    const SYNC: &str = concat!(
        "000100015f44464c540000000000000000000000",
        "0101e0d55ee2391b0001a1130000000800000000",
        "0000000000000000000000000001e0d55ee2391b",
        "0001a113000000fe44464c540000000000000000",
        "000000fe0000000000000000000000fe44464c54",
        "0001e0d55ee2391b000000010000000000000000",
        "00000000",
    );

    #[test]
    fn v1_sync_from_real_device() {
        let m = parse(&unhex(SYNC)).unwrap();
        assert_eq!(m.version, 1);
        assert_eq!(m.kind, Kind::Lead);
        assert_eq!(m.domain, "_DFLT");
        assert_eq!(m.clock_id, "e0:d5:5e:e2:39:1b");
        assert_eq!(m.grandmaster.as_deref(), Some("e0:d5:5e:e2:39:1b"));
        assert_eq!(m.stratum, Some(254));
        assert!(!m.preferred);
        assert_eq!(m.sync_interval_ms, Some(250.0));
    }

    #[test]
    fn v1_delay_req_is_follower() {
        let mut b = unhex(SYNC);
        b[32] = 1;
        b.truncate(52);
        let m = parse(&b).unwrap();
        assert_eq!(m.kind, Kind::Follow);
    }

    #[test]
    fn preferred_flag_and_tracker() {
        let mut b = unhex(SYNC);
        b[77] = 1;
        let t = Tracker::default();
        let ip = Ipv4Addr::new(10, 0, 0, 5);
        t.note(ip, &parse(&b).unwrap());
        let mut f = unhex(SYNC); f[32] = 1; f[22] = 0xaa;
        t.note(Ipv4Addr::new(10, 0, 0, 6), &parse(&f).unwrap());
        let i = t.info(ip);
        assert_eq!(i[0].role, "leader");
        assert!(i[0].preferred);
        assert_eq!(t.info(Ipv4Addr::new(10, 0, 0, 6))[0].role, "follower");
        assert_eq!(t.leaders().len(), 1);
    }

    #[test]
    fn junk_is_ignored() {
        assert!(parse(&[1, 2, 3]).is_none());
        assert!(parse(&[0x27, 0xff, 0, 10, 0, 1, 0x10, 0, 0, 0]).is_none());
    }
}
