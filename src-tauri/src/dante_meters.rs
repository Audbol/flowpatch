//! Passive Dante level meters ("signal presence"), received only: Patchbay sends nothing to get them.
//! Devices that advertise per-channel signal presence put it in their heartbeat multicast
//! (224.0.0.233, UDP 8708) as record type 0x8002. Layout from the open-source netaudio project
//! (netaudio-core heartbeat.rs / signal_presence.rs); not yet verified on hardware here.
//! Level byte: 0 = clipping, 1..252 = -raw/2 dBFS, 253+ = muted / below the floor.

use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::collections::{BTreeMap, HashMap};
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 233);
const PORT: u16 = 8708;
const STALE: Duration = Duration::from_millis(2500);

/// Per-channel levels in dBFS (None = silent/muted), keyed by 1-based channel number.
#[derive(Clone, Debug, Default, serde::Serialize, PartialEq)]
pub struct Levels {
    pub tx: BTreeMap<u16, Option<f32>>,
    pub rx: BTreeMap<u16, Option<f32>>,
}

pub fn level_db(raw: u8) -> Option<f32> { match raw { 0 => Some(0.0), 1..=252 => Some(-(raw as f32) / 2.0), _ => None } }

pub fn parse_signal_presence(b: &[u8]) -> Option<Vec<Levels>> {
    let u16at = |b: &[u8], o: usize| b.get(o..o + 2).map(|x| u16::from_be_bytes([x[0], x[1]]));
    if b.len() < 0x20 || u16at(b, 0)? != 0xfffe || u16at(b, 2)? as usize != b.len() { return None; }
    let mut out = vec![];
    let mut off = 0x20;
    while off + 4 <= b.len() {
        let len = u16at(b, off)? as usize;
        let typ = u16at(b, off + 2)?;
        if len < 4 || len % 4 != 0 || off + len > b.len() { break; }
        if typ == 0x8002 {
            let r = &b[off..off + len];
            let g = |o| u16at(r, o).unwrap_or(0xffff) as usize;
            let (ext, pay) = (g(4), g(6));
            let (tx_n, tx_first, rx_n, rx_first, lv) = (g(12), g(14), g(16), g(18), g(20));
            if ext == 4 && pay % 4 == 0 && 8 + ext + pay == len && g(10) == 0 && g(22) == 0 && lv >= 0x18 && lv + tx_n + rx_n <= len {
                let mut l = Levels::default();
                for i in 0..tx_n { l.tx.insert((tx_first + i + 1) as u16, level_db(r[lv + i])); }
                for i in 0..rx_n { l.rx.insert((rx_first + i + 1) as u16, level_db(r[lv + tx_n + i])); }
                out.push(l);
            }
        }
        off += len;
    }
    Some(out)
}

#[derive(Default)]
pub struct Meters { levels: Mutex<HashMap<Ipv4Addr, (Levels, Instant)>> }

impl Meters {
    pub fn start(ifaces: &[(String, Ipv4Addr)], stop: Arc<AtomicBool>) -> std::io::Result<Arc<Self>> {
        let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
        s.set_reuse_address(true)?;
        #[cfg(unix)]
        let _ = s.set_reuse_port(true);
        s.bind(&SockAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, PORT)))?;
        for (_, ip) in ifaces { let _ = s.join_multicast_v4(&GROUP, ip); }
        let sock: UdpSocket = s.into();
        sock.set_read_timeout(Some(Duration::from_millis(500)))?;
        let me = Arc::new(Self::default());
        let m = me.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while !stop.load(Ordering::Relaxed) {
                let Ok((n, std::net::SocketAddr::V4(from))) = sock.recv_from(&mut buf) else { continue };
                let Some(recs) = parse_signal_presence(&buf[..n]) else { continue };
                if recs.is_empty() { continue; }
                let mut map = m.levels.lock().unwrap();
                let e = map.entry(*from.ip()).or_insert_with(|| (Levels::default(), Instant::now()));
                for r in recs { e.0.tx.extend(r.tx); e.0.rx.extend(r.rx); }
                e.1 = Instant::now();
            }
        });
        Ok(me)
    }
    pub fn of(&self, ip: Ipv4Addr) -> Option<Levels> {
        self.levels.lock().unwrap().get(&ip).filter(|(_, at)| at.elapsed() < STALE).map(|(l, _)| l.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_presence_record() {
        // heartbeat header (0x20) + one 0x8002 record: 2 tx, 1 rx, levels at 0x18
        let rec_len = 0x18 + 4; // 3 level bytes padded to 4
        let mut p = vec![0u8; 0x20 + rec_len];
        let total = p.len() as u16;
        p[0..2].copy_from_slice(&0xfffeu16.to_be_bytes());
        p[2..4].copy_from_slice(&total.to_be_bytes());
        let r = &mut p[0x20..];
        r[0..2].copy_from_slice(&(rec_len as u16).to_be_bytes());
        r[2..4].copy_from_slice(&0x8002u16.to_be_bytes());
        r[4..6].copy_from_slice(&4u16.to_be_bytes());
        r[6..8].copy_from_slice(&((rec_len - 12) as u16).to_be_bytes());
        r[12..14].copy_from_slice(&2u16.to_be_bytes());
        r[16..18].copy_from_slice(&1u16.to_be_bytes());
        r[20..22].copy_from_slice(&0x18u16.to_be_bytes());
        r[0x18] = 12; r[0x19] = 255; r[0x1a] = 0;
        let l = &parse_signal_presence(&p).unwrap()[0];
        assert_eq!(l.tx.get(&1), Some(&Some(-6.0)));
        assert_eq!(l.tx.get(&2), Some(&None));
        assert_eq!(l.rx.get(&1), Some(&Some(0.0)));
    }
}
