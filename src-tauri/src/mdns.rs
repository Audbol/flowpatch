//! Minimal mDNS / DNS-SD querier (RFC 6762/6763): PTR queries, parses PTR/SRV/TXT/A answers.

use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::time::Duration;

pub const MDNS_ADDR: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
pub const MDNS_PORT: u16 = 5353;

#[derive(Debug, Clone, PartialEq)]
pub enum RData {
    Ptr(String),
    Srv { port: u16, target: String },
    A(Ipv4Addr),
    Txt(Vec<(String, String)>),
    Other,
}

#[derive(Debug, Clone)]
pub struct Record {
    pub name: String,
    pub data: RData,
    /// 0 = goodbye: the responder withdraws this record
    pub ttl: u32,
}

pub fn encode_name(name: &str) -> Vec<u8> {
    let mut v = Vec::new();
    for part in name.trim_end_matches('.').split('.') {
        v.push(part.len() as u8);
        v.extend_from_slice(part.as_bytes());
    }
    v.push(0);
    v
}

/// PTR query for each service type, with the "unicast response" bit set.
pub fn build_query(names: &[&str]) -> Vec<u8> {
    let mut v = vec![0u8; 12];
    v[4..6].copy_from_slice(&(names.len() as u16).to_be_bytes());
    for n in names {
        v.extend(encode_name(n));
        v.extend_from_slice(&12u16.to_be_bytes());
        v.extend_from_slice(&0x8001u16.to_be_bytes());
    }
    v
}

fn read_name(b: &[u8], mut off: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let mut end: Option<usize> = None;
    for _ in 0..128 {
        let len = *b.get(off)? as usize;
        if len == 0 {
            return Some((labels.join("."), end.unwrap_or(off + 1)));
        }
        if len & 0xc0 == 0xc0 {
            let ptr = ((len & 0x3f) << 8) | *b.get(off + 1)? as usize;
            if end.is_none() { end = Some(off + 2); }
            off = ptr;
            continue;
        }
        labels.push(String::from_utf8_lossy(b.get(off + 1..off + 1 + len)?).into_owned());
        off += 1 + len;
    }
    None
}

fn u16at(b: &[u8], o: usize) -> Option<u16> { Some(u16::from_be_bytes([*b.get(o)?, *b.get(o + 1)?])) }
fn u32at(b: &[u8], o: usize) -> Option<u32> { Some(u32::from_be_bytes([*b.get(o)?, *b.get(o + 1)?, *b.get(o + 2)?, *b.get(o + 3)?])) }

/// Parse a response packet into resource records (answers + authority + additional).
pub fn parse(b: &[u8]) -> Option<Vec<Record>> {
    if b.len() < 12 || u16at(b, 2)? & 0x8000 == 0 { return None; }
    let qd = u16at(b, 4)?;
    let count = u16at(b, 6)? as usize + u16at(b, 8)? as usize + u16at(b, 10)? as usize;
    let mut off = 12;
    for _ in 0..qd { off = read_name(b, off)?.1 + 4; }
    let mut out = Vec::new();
    for _ in 0..count {
        let (name, next) = read_name(b, off)?;
        let typ = u16at(b, next)?;
        let ttl = u32at(b, next + 4)?;
        let rdlen = u16at(b, next + 8)? as usize;
        let rd = next + 10;
        if rd + rdlen > b.len() { break; }
        let data = match typ {
            12 => read_name(b, rd).map(|(n, _)| RData::Ptr(n)).unwrap_or(RData::Other),
            33 => match (u16at(b, rd + 4), read_name(b, rd + 6)) {
                (Some(port), Some((target, _))) => RData::Srv { port, target },
                _ => RData::Other,
            },
            1 if rdlen == 4 => RData::A(Ipv4Addr::new(b[rd], b[rd + 1], b[rd + 2], b[rd + 3])),
            16 => {
                let mut kv = Vec::new();
                let mut p = rd;
                while p < rd + rdlen {
                    let l = b[p] as usize;
                    let s = String::from_utf8_lossy(&b[(p + 1).min(rd + rdlen)..(p + 1 + l).min(rd + rdlen)]).into_owned();
                    p += 1 + l;
                    match s.split_once('=') {
                        Some((k, v)) => kv.push((k.to_string(), v.to_string())),
                        None if !s.is_empty() => kv.push((s, String::new())),
                        None => {}
                    }
                }
                RData::Txt(kv)
            }
            _ => RData::Other,
        };
        out.push(Record { name, data, ttl });
        off = rd + rdlen;
    }
    Some(out)
}

/// Non-loopback IPv4 interfaces, optionally filtered by address or interface name.
pub fn ipv4_ifaces(filter: Option<&str>) -> Vec<(String, Ipv4Addr)> {
    let mut out = Vec::new();
    if let Ok(list) = if_addrs::get_if_addrs() {
        for i in list {
            if i.is_loopback() { continue; }
            if let std::net::IpAddr::V4(ip) = i.ip() {
                if ip.is_link_local() && filter.is_none() { /* keep: Dante often runs link-local */ }
                out.push((i.name.clone(), ip));
            }
        }
    }
    match filter {
        Some(f) if !f.is_empty() => out.into_iter().filter(|(n, ip)| n == f || ip.to_string() == f).collect(),
        _ => out,
    }
}

/// Passive listener on 5353 (shared with other responders). May fail if the port is held exclusively.
pub fn listener(ifaces: &[(String, Ipv4Addr)]) -> std::io::Result<UdpSocket> {
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    // macOS/Linux: share 5353 with Bonjour/Avahi.
    #[cfg(unix)]
    let _ = s.set_reuse_port(true);
    s.bind(&SockAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, MDNS_PORT)))?;
    for (_, ip) in ifaces { let _ = s.join_multicast_v4(&MDNS_ADDR, ip); }
    let u: UdpSocket = s.into();
    u.set_read_timeout(Some(Duration::from_millis(500)))?;
    Ok(u)
}

/// Ephemeral-port sender: responders answer queries from non-5353 ports by unicast to us.
pub fn sender() -> std::io::Result<UdpSocket> {
    let u = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0))?;
    u.set_read_timeout(Some(Duration::from_millis(500)))?;
    let _ = u.set_multicast_ttl_v4(255);
    Ok(u)
}

pub fn send_query(sock: &UdpSocket, ifaces: &[(String, Ipv4Addr)], pkt: &[u8]) {
    let sr = socket2::SockRef::from(sock);
    for (_, ip) in ifaces {
        if sr.set_multicast_if_v4(ip).is_ok() {
            let _ = sock.send_to(pkt, SocketAddrV4::new(MDNS_ADDR, MDNS_PORT));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_ptr_srv_a() {
        let mut p = vec![0u8; 12];
        p[2] = 0x84; p[7] = 3;
        let rr = |name: &str, typ: u16, rdata: Vec<u8>| {
            let mut v = encode_name(name);
            v.extend_from_slice(&typ.to_be_bytes());
            v.extend_from_slice(&[0, 1, 0, 0, 0, 120]);
            v.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
            v.extend(rdata);
            v
        };
        let mut srv = vec![0, 0, 0, 0, 0x11, 0x58];
        srv.extend(encode_name("amp.local"));
        p.extend(rr("_netaudio-arc._udp.local", 12, encode_name("AMP-1._netaudio-arc._udp.local")));
        p.extend(rr("AMP-1._netaudio-arc._udp.local", 33, srv));
        p.extend(rr("amp.local", 1, vec![192, 168, 1, 50]));
        let r = parse(&p).unwrap();
        assert_eq!(r[0].data, RData::Ptr("AMP-1._netaudio-arc._udp.local".into()));
        assert_eq!(r[1].data, RData::Srv { port: 4440, target: "amp.local".into() });
        assert_eq!(r[2].data, RData::A(Ipv4Addr::new(192, 168, 1, 50)));
        assert_eq!(r[0].ttl, 120);
    }
}
