//! Dante ARC (Audio Routing Control) packet builders and parsers.
//!
//! Layout follows community interoperability research (e.g. the open-source
//! "network-audio-controller" project); it is NOT an official Audinate spec.
//! Parsers never panic on short or odd packets: they return what they could read.
//!
//! Header (8 bytes, big endian): 0x27 0xff | u16 length | u16 sequence | u16 opcode.
//! Responses carry u16 result (0x0001 = OK) at offset 8.

use crate::model::{default_name, RxCh, StatusInfo, TxCh};

pub const PAGE: u16 = 16;
const SUB_NAME_BASE: usize = 52;

#[allow(dead_code)]
pub mod op {
    pub const CHANNEL_COUNT: u16 = 0x1000;
    pub const SET_DEVICE_NAME: u16 = 0x1001;
    pub const SET_TX_CHANNEL_NAME: u16 = 0x2013;
    pub const SET_RX_CHANNEL_NAME: u16 = 0x3001;
    pub const DEVICE_NAME: u16 = 0x1002;
    pub const TX_CHANNELS: u16 = 0x2000;
    pub const TX_FRIENDLY_NAMES: u16 = 0x2010;
    pub const RX_CHANNELS: u16 = 0x3000;
    pub const ADD_SUBSCRIPTION: u16 = 0x3010;
    pub const REMOVE_SUBSCRIPTION: u16 = 0x3014;
}

pub fn status_info(code: u16) -> StatusInfo {
    let (label, state) = match code {
        0 => ("No subscription", "none"),
        1 | 2 => ("Unresolved", "warn"),
        3 => ("Unresolvable", "error"),
        4 => ("Resolve failed", "error"),
        6 => ("Self-subscribed", "ok"),
        7 => ("Idle", "warn"),
        8 => ("In progress", "warn"),
        9 => ("Connected (unicast)", "ok"),
        10 => ("Connected (multicast)", "ok"),
        14 => ("No receive (format mismatch?)", "error"),
        // AVB streams (FlowPatch's own codes; the AVB driver adds the reason to the label)
        101 => ("Connected (AVB stream)", "ok"),
        102 => ("Talker not found on the network", "warn"),
        103 => ("No stream reservation", "error"),
        104 => ("Connecting: waiting for the talker's stream", "warn"),
        105 => ("Stream formats differ", "error"),
        106 => ("This stream channel carries no channel on the talker", "warn"),
        _ => return StatusInfo { label: format!("Status {code}"), state: "warn" },
    };
    StatusInfo { label: label.into(), state }
}

fn packet(seq: u16, opcode: u16, args: &[u8]) -> Vec<u8> {
    let len = 8 + args.len();
    let mut v = Vec::with_capacity(len);
    v.extend_from_slice(&[0x27, 0xff]);
    v.extend_from_slice(&(len as u16).to_be_bytes());
    v.extend_from_slice(&seq.to_be_bytes());
    v.extend_from_slice(&opcode.to_be_bytes());
    v.extend_from_slice(args);
    v
}

fn page_args(start: u16) -> [u8; 8] {
    let s = start.to_be_bytes();
    [0, 0, 0, 1, s[0], s[1], 0, 0]
}

pub fn channel_count(seq: u16) -> Vec<u8> { packet(seq, op::CHANNEL_COUNT, &[0, 0]) }
#[allow(dead_code)]
pub fn device_name(seq: u16) -> Vec<u8> { packet(seq, op::DEVICE_NAME, &[0, 0]) }
pub fn tx_channels(seq: u16, start: u16) -> Vec<u8> { packet(seq, op::TX_CHANNELS, &page_args(start)) }
pub fn tx_friendly_names(seq: u16, start: u16) -> Vec<u8> { packet(seq, op::TX_FRIENDLY_NAMES, &page_args(start)) }
pub fn rx_channels(seq: u16, start: u16) -> Vec<u8> { packet(seq, op::RX_CHANNELS, &page_args(start)) }

pub fn add_subscription(seq: u16, rx_channel: u16, tx_channel: &str, tx_device: &str) -> Vec<u8> {
    let ch = tx_channel.as_bytes();
    let dev = tx_device.as_bytes();
    let mut args = vec![0u8; SUB_NAME_BASE - 8];
    args[2..4].copy_from_slice(&0x0201u16.to_be_bytes());
    args[4..6].copy_from_slice(&rx_channel.to_be_bytes());
    args[6..8].copy_from_slice(&(SUB_NAME_BASE as u16).to_be_bytes());
    args[8..10].copy_from_slice(&((SUB_NAME_BASE + ch.len() + 1) as u16).to_be_bytes());
    args.extend_from_slice(ch);
    args.push(0);
    args.extend_from_slice(dev);
    args.push(0);
    packet(seq, op::ADD_SUBSCRIPTION, &args)
}

pub fn remove_subscription(seq: u16, rx_channel: u16) -> Vec<u8> {
    let r = rx_channel.to_be_bytes();
    packet(seq, op::REMOVE_SUBSCRIPTION, &[0, 0, 0, 1, 0, 0, r[0], r[1]])
}

// ---------- renaming (experimental: layout inferred, not verified on hardware) ----------

pub fn set_device_name(seq: u16, name: &str) -> Vec<u8> {
    let mut args = vec![0u8, 0];
    args.extend_from_slice(name.as_bytes());
    args.push(0);
    packet(seq, op::SET_DEVICE_NAME, &args)
}

/// [0][0x0201][channel][name offset=28], zero padding to absolute offset 28, then name.
pub fn set_rx_channel_name(seq: u16, channel: u16, name: &str) -> Vec<u8> {
    let mut args = vec![0u8; 28 - 8];
    args[2..4].copy_from_slice(&0x0201u16.to_be_bytes());
    args[4..6].copy_from_slice(&channel.to_be_bytes());
    args[6..8].copy_from_slice(&28u16.to_be_bytes());
    args.extend_from_slice(name.as_bytes());
    args.push(0);
    packet(seq, op::SET_RX_CHANNEL_NAME, &args)
}

/// [0][0x0201][0][channel][name offset=24], zero padding to absolute offset 24, then name.
pub fn set_tx_channel_name(seq: u16, channel: u16, name: &str) -> Vec<u8> {
    let mut args = vec![0u8; 24 - 8];
    args[2..4].copy_from_slice(&0x0201u16.to_be_bytes());
    args[6..8].copy_from_slice(&channel.to_be_bytes());
    args[8..10].copy_from_slice(&24u16.to_be_bytes());
    args.extend_from_slice(name.as_bytes());
    args.push(0);
    packet(seq, op::SET_TX_CHANNEL_NAME, &args)
}

pub fn op_name(opcode: u16) -> &'static str {
    match opcode {
        op::CHANNEL_COUNT => "channel-count",
        op::SET_DEVICE_NAME => "set-device-name",
        op::DEVICE_NAME => "device-name",
        op::TX_CHANNELS => "tx-channels",
        op::TX_FRIENDLY_NAMES => "tx-names",
        op::SET_TX_CHANNEL_NAME => "set-tx-name",
        op::RX_CHANNELS => "rx-channels",
        op::SET_RX_CHANNEL_NAME => "set-rx-name",
        op::ADD_SUBSCRIPTION => "add-subscription",
        op::REMOVE_SUBSCRIPTION => "remove-subscription",
        _ => "unknown",
    }
}

pub fn op_of(b: &[u8]) -> u16 { u16at(b, 6) }

/// Dante naming rules (as enforced by Dante Controller): device names are 1-31 chars of
/// letters, digits and '-', not starting or ending with '-'. Channel names are 1-31 chars
/// and may not contain '=', '.' or '@'.
pub fn check_device_name(n: &str) -> Result<(), String> {
    if n.is_empty() || n.len() > 31 { return Err("Device names must be 1-31 characters".into()); }
    if !n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') { return Err("Device names may only use letters, digits and '-'".into()); }
    if n.starts_with('-') || n.ends_with('-') { return Err("Device names cannot start or end with '-'".into()); }
    Ok(())
}

pub fn check_channel_name(n: &str) -> Result<(), String> {
    if n.is_empty() || n.len() > 31 { return Err("Channel names must be 1-31 characters".into()); }
    if n.chars().any(|c| c == '=' || c == '.' || c == '@' || c.is_control()) { return Err("Channel names cannot contain '=', '.' or '@'".into()); }
    Ok(())
}

// ---------- parsing ----------

fn u16at(b: &[u8], off: usize) -> u16 {
    if off + 2 <= b.len() { u16::from_be_bytes([b[off], b[off + 1]]) } else { 0 }
}

pub fn seq_of(b: &[u8]) -> Option<u16> { (b.len() >= 6).then(|| u16at(b, 4)) }
pub fn result_of(b: &[u8]) -> u16 { u16at(b, 8) }
/// 0x0001 = OK; 0x8112 = OK as well (paged replies, and some devices on commands).
pub fn result_ok(code: u16) -> bool { code == 0x0001 || code == 0x8112 }

/// Null-terminated string at an absolute offset, if it looks like a real label.
pub fn label(b: &[u8], off: u16) -> Option<String> {
    let off = off as usize;
    if off < 10 || off >= b.len() { return None; }
    let end = b[off..].iter().position(|&c| c == 0).map(|p| off + p).unwrap_or(b.len());
    if end == off || end - off > 64 { return None; }
    let s = std::str::from_utf8(&b[off..end]).ok()?;
    if s.chars().any(|c| c.is_control()) { return None; }
    Some(s.to_string())
}

/// Channel counts; None for an error reply or one too short to hold them. Capped like the channel parsers (1024).
pub fn parse_channel_count(b: &[u8]) -> Option<(u16, u16)> {
    if b.len() < 16 || !result_ok(result_of(b)) { return None; }
    Some((u16at(b, 12).min(1024), u16at(b, 14).min(1024)))
}

#[allow(dead_code)]
pub fn parse_device_name(b: &[u8]) -> Option<String> { label(b, 10) }

/// TX entries: 8 bytes each from offset 12: [num][flags][x][y], x or y is the name offset.
pub fn parse_tx(b: &[u8], expected: u16) -> Vec<TxCh> {
    let mut out = Vec::new();
    let mut prev = 0u16;
    for i in 0..expected as usize {
        let base = 12 + i * 8;
        if base + 8 > b.len() { break; }
        let num = u16at(b, base);
        if !(1..=1024).contains(&num) || num <= prev { break; }
        prev = num;
        let name = label(b, u16at(b, base + 6)).or_else(|| label(b, u16at(b, base + 4))).unwrap_or_else(|| default_name(num));
        out.push(TxCh { num, name });
    }
    out
}

/// Friendly-name entries: 6 bytes each from offset 12: [num][x][nameOffset].
pub fn parse_friendly(b: &[u8], expected: u16) -> Vec<(u16, String)> {
    let mut out = Vec::new();
    let mut prev = 0u16;
    for i in 0..expected as usize {
        let base = 12 + i * 6;
        if base + 6 > b.len() { break; }
        // [index][channel number][name offset]
        let num = match u16at(b, base + 2) { n @ 1..=1024 => n, _ => u16at(b, base) };
        if !(1..=1024).contains(&num) || num <= prev { break; }
        prev = num;
        // only the name offset: base+2 is the channel number, not a string offset
        if let Some(n) = label(b, u16at(b, base + 4)) { out.push((num, n)); }
    }
    out
}

/// RX entries: 20 bytes each from offset 12 (verified against a real device):
/// [num][?][formatPtr][txChannelNameOff][txDeviceNameOff][rxNameOff][rxStatus][subStatus][..4]
pub fn parse_rx(b: &[u8], expected: u16, self_name: &str) -> Vec<RxCh> {
    let mut out = Vec::new();
    let mut prev = 0u16;
    for i in 0..expected as usize {
        let base = 12 + i * 20;
        if base + 16 > b.len() { break; }
        let num = u16at(b, base);
        if !(1..=1024).contains(&num) || num <= prev { break; }
        prev = num;
        let tx_ch_off = u16at(b, base + 6);
        let tx_dev_off = u16at(b, base + 8);
        let rx_name = label(b, u16at(b, base + 10)).unwrap_or_else(|| default_name(num));
        let sub = u16at(b, base + 14);
        let mut tx_device = if tx_dev_off != 0 { label(b, tx_dev_off) } else { None };
        if tx_device.as_deref() == Some(".") { tx_device = Some(self_name.to_string()); }
        let tx_channel = tx_device.as_ref().map(|_| label(b, tx_ch_off).unwrap_or_else(|| rx_name.clone()));
        let status = if tx_device.is_some() { sub } else { 0 };
        out.push(RxCh { num, name: rx_name, tx_device, tx_channel, status, status_info: status_info(status) });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hex(v: &[u8]) -> String { v.iter().map(|b| format!("{b:02x}")).collect() }

    #[test]
    fn channel_count_request() { assert_eq!(hex(&channel_count(0x1234)), "27ff000a123410000000"); }

    #[test]
    fn rx_page_request() { assert_eq!(hex(&rx_channels(1, 17)), "27ff0010000130000000000100110000"); }

    #[test]
    fn remove_sub() { assert_eq!(hex(&remove_subscription(2, 5)), "27ff0010000230140000000100000005"); }

    #[test]
    fn add_sub_layout() {
        let b = add_subscription(7, 3, "Mic 1", "STAGE");
        assert_eq!(u16at(&b, 2) as usize, b.len());
        assert_eq!(u16at(&b, 6), op::ADD_SUBSCRIPTION);
        assert_eq!(u16at(&b, 12), 3);
        assert_eq!(u16at(&b, 14), 52);
        assert_eq!(u16at(&b, 16), 58);
        assert_eq!(label(&b, 52).as_deref(), Some("Mic 1"));
        assert_eq!(label(&b, 58).as_deref(), Some("STAGE"));
    }

    #[test]
    fn parse_rx_page() {
        let strings = b"In 1\0In 2\0Mic 7\0STAGE\0";
        let base = 12 + 2 * 20;
        let mut b = vec![0u8; base];
        b.extend_from_slice(strings);
        let off = |s: &str| (base + strings.windows(s.len()).position(|w| w == s.as_bytes()).unwrap()) as u16;
        let put = |b: &mut Vec<u8>, at: usize, v: u16| b[at..at + 2].copy_from_slice(&v.to_be_bytes());
        put(&mut b, 12, 1); put(&mut b, 18, off("Mic 7")); put(&mut b, 20, off("STAGE")); put(&mut b, 22, off("In 1")); put(&mut b, 26, 9);
        put(&mut b, 32, 2); put(&mut b, 42, off("In 2"));
        let rx = parse_rx(&b, 2, "ME");
        assert_eq!(rx[0].tx_device.as_deref(), Some("STAGE"));
        assert_eq!(rx[0].tx_channel.as_deref(), Some("Mic 7"));
        assert_eq!(rx[0].status, 9);
        assert_eq!(rx[1].name, "In 2");
        assert_eq!(rx[1].tx_device, None);
    }

    #[test]
    fn rename_layouts() {
        let r = set_rx_channel_name(1, 7, "Vocal");
        assert_eq!(u16at(&r, 2) as usize, r.len());
        assert_eq!(u16at(&r, 12), 7);
        assert_eq!(label(&r, 28).as_deref(), Some("Vocal"));
        let t = set_tx_channel_name(1, 3, "Kick");
        assert_eq!(u16at(&t, 14), 3);
        assert_eq!(label(&t, 24).as_deref(), Some("Kick"));
        let d = set_device_name(1, "AMP-2");
        assert_eq!(label(&d, 10).as_deref(), Some("AMP-2"));
        assert!(check_device_name("Bad name").is_err());
        assert!(check_device_name("-x").is_err());
        assert!(check_device_name("FOH-1").is_ok());
        assert!(check_channel_name("L.R").is_err());
        assert!(check_channel_name("Lead Vox").is_ok());
    }

    #[test]
    fn garbage_is_safe() {
        let junk = [0x27, 0xff, 0, 5];
        assert!(parse_rx(&junk, 16, "x").is_empty());
        assert!(parse_tx(&junk, 16).is_empty());
        assert_eq!(parse_channel_count(&junk), None);
    }
}
