//! Dante clock settings ("Preferred Leader") over the settings channel, UDP 8700.
//! Layout follows the open-source netaudio project (netaudio-core commands/clock.rs, responses/clock.rs).
//! Not yet verified against a device here: every change is read back, and the UI marks it experimental.
//!
//! Packet: FF FF | total length | message id | 00 00 | host MAC (6) | 00 00 | "Audinate" | record
//! Request record (opcode 0x0021): [0]=profile, [2]=0x0021, [4]=100 (u32), [8]=field mask, [12]=preferred (1/0, mask bit 0x0002).
//! Status reply (opcode 0x0020), record = packet[24..]: [0]=revision, [14]=preferred, [15]=stratum,
//! extension (revision >= 0x0400) at the offset stored in record[0x2e]: capabilities, flags at +10.

use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const SETTINGS_PORT: u16 = 8700;
const INFO_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 231);
const INFO_PORT: u16 = 8702;
const MAGIC: &[u8; 8] = b"Audinate";

pub fn build_clock_control(profile: u16, msg_id: u16, preferred: Option<bool>) -> Vec<u8> {
    let mut rec = vec![0u8; if profile == 0x073a { 68 } else { 40 }];
    rec[0..2].copy_from_slice(&profile.to_be_bytes());
    rec[2..4].copy_from_slice(&0x0021u16.to_be_bytes());
    rec[4..8].copy_from_slice(&100u32.to_be_bytes());
    if let Some(on) = preferred { rec[8..10].copy_from_slice(&2u16.to_be_bytes()); rec[12] = on as u8; }
    let mut body = vec![0u8; 10];
    body.extend_from_slice(MAGIC);
    body.extend_from_slice(&rec);
    let mut p = Vec::with_capacity(6 + body.len());
    p.extend_from_slice(&[0xff, 0xff]);
    p.extend_from_slice(&((6 + body.len()) as u16).to_be_bytes());
    p.extend_from_slice(&msg_id.to_be_bytes());
    p.extend_from_slice(&body);
    p
}

#[derive(Clone, Debug, PartialEq)]
pub struct ClockStatus {
    pub revision: u16,
    pub preferred: Option<bool>,
    pub stratum: u8,
    pub can_prefer: bool,
    pub prefer_locked: bool,
}

pub fn parse_clock_status(b: &[u8]) -> Option<ClockStatus> {
    let u16at = |o: usize| b.get(o..o + 2).map(|x| u16::from_be_bytes([x[0], x[1]]));
    if b.len() < 40 || u16at(0)? != 0xffff || u16at(2)? as usize != b.len() || &b[16..24] != MAGIC || u16at(26)? != 0x0020 { return None; }
    let r = &b[24..];
    let r16 = |o: usize| r.get(o..o + 2).map(|x| u16::from_be_bytes([x[0], x[1]]));
    let rev = r16(0)?;
    let mut s = ClockStatus { revision: rev, preferred: match r[14] { 0 => Some(false), 1 => Some(true), _ => None }, stratum: r[15], can_prefer: true, prefer_locked: false };
    if rev >= 0x0400 {
        if let Some(ext) = r16(0x2e).map(|x| x as usize).filter(|&e| e > 0) {
            if let (Some(caps), Some(flags)) = (r16(ext), r16(ext + 10)) {
                s.can_prefer = caps & 0x0120 == 0;
                s.prefer_locked = rev >= 0x072e && flags & 0x1000 != 0;
            }
        }
    }
    Some(s)
}

fn profile_for(s: Option<&ClockStatus>) -> u16 { if s.map_or(false, |s| s.revision >= 0x073a) { 0x073a } else { 0x0734 } }

pub struct ClockSettings {
    sock: UdpSocket,
    status: Mutex<HashMap<Ipv4Addr, (ClockStatus, Instant)>>,
    cv: Condvar,
    msg: AtomicU16,
}

impl ClockSettings {
    pub fn start(ifaces: &[(String, Ipv4Addr)], stop: Arc<AtomicBool>, on_change: Arc<dyn Fn() + Send + Sync>) -> std::io::Result<Arc<Self>> {
        let sock = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0))?;
        sock.set_read_timeout(Some(Duration::from_millis(500)))?;
        let me = Arc::new(Self { sock, status: Mutex::new(HashMap::new()), cv: Condvar::new(), msg: AtomicU16::new(1 + (crate::model::now_ms() % 0x7fff) as u16) });
        let mut socks = vec![me.sock.try_clone()?];
        // devices may also announce clock status on the Dante info group
        if let Ok(s) = info_listener(ifaces) { socks.push(s); }
        for s in socks {
            let (me, stop, cb) = (me.clone(), stop.clone(), on_change.clone());
            thread::spawn(move || {
                let mut buf = [0u8; 2048];
                while !stop.load(Ordering::Relaxed) {
                    let Ok((n, std::net::SocketAddr::V4(from))) = s.recv_from(&mut buf) else { continue };
                    let Some(st) = parse_clock_status(&buf[..n]) else { continue };
                    let prev = me.status.lock().unwrap().insert(*from.ip(), (st.clone(), Instant::now()));
                    me.cv.notify_all();
                    if prev.map(|p| p.0.preferred) != Some(st.preferred) { cb(); }
                }
            });
        }
        Ok(me)
    }

    pub fn next(&self) -> u16 { let m = self.msg.fetch_add(1, Ordering::Relaxed); if m == 0 { 1 } else { m } }
    pub fn send(&self, ip: Ipv4Addr, pkt: &[u8]) -> Result<(), String> { self.sock.send_to(pkt, SocketAddrV4::new(ip, SETTINGS_PORT)).map(|_| ()).map_err(|e| e.to_string()) }

    pub fn preferred_of(&self, ip: Ipv4Addr) -> Option<bool> { self.status.lock().unwrap().get(&ip).and_then(|s| s.0.preferred) }

    /// Ask for the clock status; None when the device does not answer.
    pub fn query(&self, ip: Ipv4Addr) -> Option<ClockStatus> {
        for _ in 0..2 {
            let sent = Instant::now();
            let profile = profile_for(self.status.lock().unwrap().get(&ip).map(|s| &s.0));
            self.send(ip, &build_clock_control(profile, self.next(), None)).ok()?;
            let g = self.status.lock().unwrap();
            let (g, _) = self.cv.wait_timeout_while(g, Duration::from_millis(700), |m| m.get(&ip).map_or(true, |s| s.1 < sent)).unwrap();
            if let Some(s) = g.get(&ip).filter(|s| s.1 >= sent) { return Some(s.0.clone()); }
        }
        None
    }

    /// Set or clear Preferred Leader. Ok(true) = read back and confirmed, Ok(false) = sent but not confirmed.
    pub fn set_preferred(&self, ip: Ipv4Addr, on: bool) -> Result<bool, String> {
        let before = self.query(ip);
        if let Some(b) = &before {
            if !b.can_prefer { return Err("this device cannot be a preferred leader".into()); }
            if b.prefer_locked { return Err("Preferred Leader is locked on this device".into()); }
        }
        let mut profiles = vec![profile_for(before.as_ref())];
        for p in [0x0734, 0x073a] { if !profiles.contains(&p) { profiles.push(p); } }
        for p in profiles {
            self.send(ip, &build_clock_control(p, self.next(), Some(on)))?;
            thread::sleep(Duration::from_millis(400));
            match self.query(ip) {
                Some(a) if a.preferred == Some(on) => return Ok(true),
                None if before.is_none() => return Ok(false),
                _ => {}
            }
        }
        Ok(false)
    }
}

fn info_listener(ifaces: &[(String, Ipv4Addr)]) -> std::io::Result<UdpSocket> {
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    #[cfg(unix)]
    let _ = s.set_reuse_port(true);
    s.bind(&SockAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, INFO_PORT)))?;
    for (_, ip) in ifaces { let _ = s.join_multicast_v4(&INFO_GROUP, ip); }
    let u: UdpSocket = s.into();
    u.set_read_timeout(Some(Duration::from_millis(500)))?;
    Ok(u)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_layout() {
        let p = build_clock_control(0x0734, 7, Some(true));
        assert_eq!(p.len(), 64);
        assert_eq!(&p[0..6], &[0xff, 0xff, 0, 64, 0, 7]);
        assert_eq!(&p[16..24], b"Audinate");
        assert_eq!(&p[24..28], &[0x07, 0x34, 0x00, 0x21]);
        assert_eq!(&p[32..34], &[0, 2]);
        assert_eq!(p[36], 1);
        assert_eq!(build_clock_control(0x073a, 1, None).len(), 92);
    }

    #[test]
    fn status_roundtrip() {
        let mut p = build_clock_control(0x0734, 1, None);
        p[26..28].copy_from_slice(&0x0020u16.to_be_bytes());
        p[24 + 14] = 1;
        p[24 + 15] = 3;
        let s = parse_clock_status(&p).unwrap();
        assert_eq!((s.revision, s.preferred, s.stratum, s.can_prefer), (0x0734, Some(true), 3, true));
        p[27] = 0x21; // a request is not a status
        assert!(parse_clock_status(&p).is_none());
    }
}
