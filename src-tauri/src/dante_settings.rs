//! Dante device settings: identify, sample rate, encoding, latency and reboot.
//! Layouts follow the open-source netaudio project (netaudio-core commands/settings.rs and commands/mod.rs).
//! Not yet verified against a device here: the UI marks them experimental, and sample rate, encoding and
//! latency are read back from the device's mDNS announcement (TXT keys rate, en, latency_ns) after a change.
//!
//! Settings packets go to UDP 8700:
//!   FF FF | total length | message id | 00 00 | device id (MAC + 00 00) | "Audinate" | 07 | kind | tail
//!   identify:    kind 0x31, MAC 0,            tail 00 63 00 00 00 64
//!   sample rate: kind 0x27, MAC "RT\0\0\0\0", tail 0x0081 u16, 100 u32, 1 u32, rate u32
//!   encoding:    kind 0x27, MAC "RT\0\0\0\0", tail 0x0083 u16, 100 u32, 1 u32, bits u32
//!   reboot:      kind 0x3a, controller's MAC, tail 0x0090 u16, 100 u32, 1 u16, 0 u16
//! Latency is an ARC command (opcode 0x1101) to the device's ARC port:
//!   27 FF | length | seq | 11 01 | 00 00 | 22-byte preamble | latency ns u32 | latency ns u32

use std::net::Ipv4Addr;

pub const SAMPLE_RATES: [u32; 6] = [44100, 48000, 88200, 96000, 176400, 192000];
pub const ENCODINGS: [u32; 3] = [16, 24, 32];
pub const LATENCIES_MS: [f64; 6] = [0.15, 0.25, 0.5, 1.0, 2.0, 5.0];

const MAGIC: &[u8; 8] = b"Audinate";
const AUDIO_CONFIG_MAC: [u8; 6] = [b'R', b'T', 0, 0, 0, 0];
const LATENCY_PREAMBLE: [u8; 22] = [
    0x05, 0x04, 0x82, 0x05, 0x00, 0x20, 0x02, 0x11, 0x00, 0x04, 0x83, 0x01, 0x00, 0x24, 0x03, 0x10, 0x00, 0x04, 0x83, 0x02, 0x83, 0x06,
];

fn settings_packet(msg_id: u16, mac: [u8; 6], kind: u8, tail: &[u8]) -> Vec<u8> {
    let mut body = vec![0u8, 0];
    body.extend_from_slice(&mac);
    body.extend_from_slice(&[0, 0]);
    body.extend_from_slice(MAGIC);
    body.extend_from_slice(&[0x07, kind]);
    body.extend_from_slice(tail);
    let mut p = Vec::with_capacity(6 + body.len());
    p.extend_from_slice(&[0xff, 0xff]);
    p.extend_from_slice(&((6 + body.len()) as u16).to_be_bytes());
    p.extend_from_slice(&msg_id.to_be_bytes());
    p.extend_from_slice(&body);
    p
}

pub fn build_identify(msg_id: u16) -> Vec<u8> { settings_packet(msg_id, [0; 6], 0x31, &[0x00, 0x63, 0x00, 0x00, 0x00, 0x64]) }

fn audio_config(msg_id: u16, what: u16, value: u32) -> Vec<u8> {
    let mut t = what.to_be_bytes().to_vec();
    t.extend_from_slice(&100u32.to_be_bytes());
    t.extend_from_slice(&1u32.to_be_bytes());
    t.extend_from_slice(&value.to_be_bytes());
    settings_packet(msg_id, AUDIO_CONFIG_MAC, 0x27, &t)
}

pub fn build_set_sample_rate(msg_id: u16, rate: u32) -> Result<Vec<u8>, String> {
    if !SAMPLE_RATES.contains(&rate) { return Err(format!("unsupported sample rate {rate}")); }
    Ok(audio_config(msg_id, 0x0081, rate))
}

pub fn build_set_encoding(msg_id: u16, bits: u32) -> Result<Vec<u8>, String> {
    if !ENCODINGS.contains(&bits) { return Err(format!("unsupported encoding {bits}")); }
    Ok(audio_config(msg_id, 0x0083, bits))
}

pub fn build_reboot(msg_id: u16, host_mac: [u8; 6]) -> Result<Vec<u8>, String> {
    if host_mac == [0; 6] { return Err("reboot needs this computer's network (MAC) address".into()); }
    let mut t = 0x0090u16.to_be_bytes().to_vec();
    t.extend_from_slice(&100u32.to_be_bytes());
    t.extend_from_slice(&1u16.to_be_bytes());
    t.extend_from_slice(&0u16.to_be_bytes());
    Ok(settings_packet(msg_id, host_mac, 0x3a, &t))
}

pub fn latency_ns(ms: f64) -> Result<u32, String> {
    if !LATENCIES_MS.iter().any(|&l| (l - ms).abs() < 1e-9) { return Err(format!("unsupported latency {ms} ms")); }
    Ok((ms * 1_000_000.0).round() as u32)
}

pub fn build_set_latency(seq: u16, ns: u32) -> Vec<u8> {
    let mut body = vec![0u8, 0];
    body.extend_from_slice(&LATENCY_PREAMBLE);
    body.extend_from_slice(&ns.to_be_bytes());
    body.extend_from_slice(&ns.to_be_bytes());
    let mut p = vec![0x27, 0xff];
    p.extend_from_slice(&((8 + body.len()) as u16).to_be_bytes());
    p.extend_from_slice(&seq.to_be_bytes());
    p.extend_from_slice(&0x1101u16.to_be_bytes());
    p.extend_from_slice(&body);
    p
}

/// MAC of this computer's interface on the same subnet as `ip` (else the first one with an IPv4 address).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn host_mac_for(ip: Ipv4Addr) -> Option<[u8; 6]> {
    use network_interface::{Addr, NetworkInterface, NetworkInterfaceConfig};
    let parse = |s: &str| -> Option<[u8; 6]> {
        let v: Vec<u8> = s.split(|c| c == ':' || c == '-').filter_map(|x| u8::from_str_radix(x, 16).ok()).collect();
        let m: [u8; 6] = v.try_into().ok()?;
        (m != [0; 6]).then_some(m)
    };
    let mut first = None;
    for nic in NetworkInterface::show().ok()? {
        let Some(mac) = nic.mac_addr.as_deref().and_then(parse) else { continue };
        for a in &nic.addr {
            let Addr::V4(v4) = a else { continue };
            if v4.ip.is_loopback() { continue; }
            first.get_or_insert(mac);
            let mask = u32::from(v4.netmask.unwrap_or(Ipv4Addr::new(255, 255, 255, 0)));
            if u32::from(v4.ip) & mask == u32::from(ip) & mask { return Some(mac); }
        }
    }
    first
}

/// Android does not give apps the network card's MAC address.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn host_mac_for(_ip: Ipv4Addr) -> Option<[u8; 6]> { None }

#[cfg(test)]
mod tests {
    use super::*;
    fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }

    #[test]
    fn layouts_match_the_node_builders() {
        assert_eq!(hex(&build_identify(1)), "ffff0020000100000000000000000000417564696e6174650731006300000064");
        assert_eq!(hex(&build_set_sample_rate(2, 96000).unwrap()), "ffff0028000200005254000000000000417564696e61746507270081000000640000000100017700");
        assert_eq!(hex(&build_set_encoding(3, 24).unwrap()), "ffff0028000300005254000000000000417564696e61746507270083000000640000000100000018");
        assert_eq!(hex(&build_reboot(4, [0, 0x11, 0x22, 0x33, 0x44, 0x55]).unwrap()), "ffff0024000400000011223344550000417564696e617465073a00900000006400010000");
        assert_eq!(hex(&build_set_latency(5, latency_ns(1.0).unwrap())), "27ff002800051101000005048205002002110004830100240310000483028306000f4240000f4240");
        assert!(build_reboot(1, [0; 6]).is_err());
        assert!(latency_ns(3.0).is_err());
    }
}
