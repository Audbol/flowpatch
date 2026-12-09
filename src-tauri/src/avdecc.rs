//! IEEE 1722.1 AVDECC messages for a controller: discovery (ADP), reading a device's entity model (AECP AEM)
//! and stream connection state (ACMP), plus the Milan extensions FlowPatch reads. Pure functions on bytes.
//!
//! Layouts follow IEEE 1722.1-2013 and Milan 1.2, checked against L-Acoustics' open-source la_avdecc.
//! Every frame is an Ethernet frame with EtherType 0x22F0; "pdu" below means the bytes after the Ethernet header.
// On Android and iOS AVB is off (no raw network access), so most of this goes unused there.
#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code, unused_imports))]

pub const ETHERTYPE: u16 = 0x22f0;
/// ADP and ACMP go to this multicast address; AECP commands go to the device's own MAC address.
pub const MULTICAST: [u8; 6] = [0x91, 0xe0, 0xf0, 0x01, 0x00, 0x00];

pub const SUB_ADP: u8 = 0xfa;
pub const SUB_AECP: u8 = 0xfb;
pub const SUB_ACMP: u8 = 0xfc;

pub const ADP_AVAILABLE: u8 = 0;
pub const ADP_DEPARTING: u8 = 1;
pub const ADP_DISCOVER: u8 = 2;

pub const AECP_AEM_COMMAND: u8 = 0;
pub const AECP_AEM_RESPONSE: u8 = 1;

pub const CMD_READ_DESCRIPTOR: u16 = 0x0004;
pub const CMD_GET_STREAM_INFO: u16 = 0x000f;
pub const CMD_REGISTER_UNSOLICITED: u16 = 0x0024;
pub const CMD_DEREGISTER_UNSOLICITED: u16 = 0x0025;
pub const CMD_GET_AUDIO_MAP: u16 = 0x002b;

pub const ACMP_CONNECT_RX_RESPONSE: u8 = 7;
pub const ACMP_DISCONNECT_RX_RESPONSE: u8 = 9;
pub const ACMP_GET_RX_STATE_COMMAND: u8 = 10;
#[allow(dead_code)] // sent by listeners; the controller matches replies by sequence id
pub const ACMP_GET_RX_STATE_RESPONSE: u8 = 11;

pub const DT_ENTITY: u16 = 0x0000;
pub const DT_CONFIGURATION: u16 = 0x0001;
pub const DT_AUDIO_UNIT: u16 = 0x0002;
pub const DT_STREAM_INPUT: u16 = 0x0005;
pub const DT_STREAM_OUTPUT: u16 = 0x0006;
pub const DT_LOCALE: u16 = 0x000c;
pub const DT_STRINGS: u16 = 0x000d;
pub const DT_STREAM_PORT_INPUT: u16 = 0x000e;
pub const DT_STREAM_PORT_OUTPUT: u16 = 0x000f;
pub const DT_AUDIO_CLUSTER: u16 = 0x0014;
pub const DT_AUDIO_MAP: u16 = 0x0017;

/// AEM status codes (5 bits).
pub const ST_SUCCESS: u8 = 0;
pub const ST_NOT_IMPLEMENTED: u8 = 1;
pub const ST_IN_PROGRESS: u8 = 9;
pub const ST_NOT_SUPPORTED: u8 = 11;

/// ENTITY capabilities we look at.
pub const CAP_AEM_SUPPORTED: u32 = 0x0000_0008;
pub const CAP_GENERAL_CONTROLLER_IGNORE: u32 = 0x0001_0000;
pub const CAP_ENTITY_NOT_READY: u32 = 0x0002_0000;
/// controller_capabilities: IMPLEMENTED
pub const CONTROLLER_IMPLEMENTED: u32 = 0x0000_0001;

/// ACMP flags
pub const ACMP_STREAMING_WAIT: u16 = 0x0008;
pub const ACMP_TALKER_FAILED: u16 = 0x0040;

/// GET_STREAM_INFO stream_info_flags
pub const SI_TALKER_FAILED: u32 = 0x0000_0040;
pub const SI_MSRP_FAILURE_VALID: u32 = 0x0800_0000;
#[allow(dead_code)]
pub const SI_CONNECTED: u32 = 0x0400_0000;

// ---------- byte helpers ----------
pub fn be16(b: &[u8], o: usize) -> u16 { u16::from_be_bytes([b[o], b[o + 1]]) }
pub fn be32(b: &[u8], o: usize) -> u32 { u32::from_be_bytes(b[o..o + 4].try_into().unwrap()) }
pub fn be64(b: &[u8], o: usize) -> u64 { u64::from_be_bytes(b[o..o + 8].try_into().unwrap()) }
fn put16(v: &mut Vec<u8>, x: u16) { v.extend_from_slice(&x.to_be_bytes()); }
fn put32(v: &mut Vec<u8>, x: u32) { v.extend_from_slice(&x.to_be_bytes()); }
fn put64(v: &mut Vec<u8>, x: u64) { v.extend_from_slice(&x.to_be_bytes()); }

/// A fixed 64-byte AVDECC string: UTF-8, NUL-padded (not NUL-terminated when all 64 bytes are used).
pub fn avdecc_string(b: &[u8], o: usize) -> String {
    let s = &b[o..o + 64];
    let end = s.iter().position(|&c| c == 0).unwrap_or(64);
    String::from_utf8_lossy(&s[..end]).trim().to_string()
}
#[cfg(test)]
pub fn put_string(v: &mut Vec<u8>, s: &str) {
    let mut b = [0u8; 64];
    let src = s.as_bytes();
    let n = src.len().min(64);
    b[..n].copy_from_slice(&src[..n]);
    v.extend_from_slice(&b);
}

pub fn fmt_id(id: u64) -> String { format!("0x{id:016X}") }
pub fn fmt_mac(m: &[u8; 6]) -> String { m.iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":") }
/// EUI-64 as colon-separated bytes (how gPTP clock identities are usually shown).
pub fn fmt_eui64(id: u64) -> String { id.to_be_bytes().iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":") }

// ---------- Ethernet ----------
pub struct Frame<'a> {
    pub dst: [u8; 6],
    pub src: [u8; 6],
    pub pdu: &'a [u8],
}

/// An AVDECC frame (EtherType 0x22F0, optionally VLAN-tagged), or None.
pub fn parse_ether(buf: &[u8]) -> Option<Frame<'_>> {
    if buf.len() < 14 { return None; }
    let (mut et, mut off) = (be16(buf, 12), 14);
    if et == 0x8100 {
        if buf.len() < 18 { return None; }
        et = be16(buf, 16);
        off = 18;
    }
    if et != ETHERTYPE { return None; }
    Some(Frame { dst: buf[0..6].try_into().unwrap(), src: buf[6..12].try_into().unwrap(), pdu: &buf[off..] })
}

/// Ethernet frame around an AVDECC pdu, padded to the 60-byte minimum.
pub fn ether(dst: [u8; 6], src: [u8; 6], pdu: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity((14 + pdu.len()).max(60));
    v.extend_from_slice(&dst);
    v.extend_from_slice(&src);
    put16(&mut v, ETHERTYPE);
    v.extend_from_slice(pdu);
    if v.len() < 60 { v.resize(60, 0); }
    v
}

// ---------- common control header (12 bytes) ----------
pub struct Ctl {
    pub subtype: u8,
    pub msg_type: u8,
    /// ADP: valid_time (2-second units). AECP and ACMP: status.
    pub status: u8,
    pub cdl: u16,
    /// ADP: entity_id. AECP: target_entity_id. ACMP: stream_id.
    pub id: u64,
}

pub fn parse_ctl(p: &[u8]) -> Option<Ctl> {
    if p.len() < 12 { return None; }
    Some(Ctl { subtype: p[0], msg_type: p[1] & 0x0f, status: p[2] >> 3, cdl: be16(p, 2) & 0x07ff, id: be64(p, 4) })
}

fn ctl(subtype: u8, msg_type: u8, status: u8, cdl: u16, id: u64) -> Vec<u8> {
    let mut v = Vec::with_capacity(12 + cdl as usize);
    v.push(subtype);
    v.push(msg_type & 0x0f); // sv = 0, version = 0
    put16(&mut v, ((status as u16 & 0x1f) << 11) | (cdl & 0x07ff));
    put64(&mut v, id);
    v
}

/// The bytes the header's control_data_length covers (after the 12-byte header), clipped to what arrived.
fn body<'a>(p: &'a [u8], c: &Ctl) -> &'a [u8] { &p[12..(12 + c.cdl as usize).min(p.len())] }

// ---------- ADP: discovery ----------
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Adp {
    pub msg_type: u8,
    /// How long the announcement is valid, in 2-second units.
    pub valid_time: u8,
    pub entity_id: u64,
    pub model_id: u64,
    pub caps: u32,
    pub talker_sources: u16,
    pub talker_caps: u16,
    pub listener_sinks: u16,
    pub listener_caps: u16,
    pub controller_caps: u32,
    pub available_index: u32,
    pub gm_id: u64,
    pub gm_domain: u8,
    pub association_id: u64,
}

const ADP_LEN: u16 = 56;

pub fn parse_adp(p: &[u8]) -> Option<Adp> {
    let c = parse_ctl(p)?;
    if c.subtype != SUB_ADP || c.cdl < ADP_LEN || p.len() < 12 + ADP_LEN as usize { return None; }
    Some(Adp {
        msg_type: c.msg_type,
        valid_time: c.status,
        entity_id: c.id,
        model_id: be64(p, 12),
        caps: be32(p, 20),
        talker_sources: be16(p, 24),
        talker_caps: be16(p, 26),
        listener_sinks: be16(p, 28),
        listener_caps: be16(p, 30),
        controller_caps: be32(p, 32),
        available_index: be32(p, 36),
        gm_id: be64(p, 40),
        gm_domain: p[48],
        association_id: be64(p, 56),
    })
}

pub fn build_adp(a: &Adp) -> Vec<u8> {
    let mut v = ctl(SUB_ADP, a.msg_type, a.valid_time, ADP_LEN, a.entity_id);
    put64(&mut v, a.model_id);
    put32(&mut v, a.caps);
    put16(&mut v, a.talker_sources);
    put16(&mut v, a.talker_caps);
    put16(&mut v, a.listener_sinks);
    put16(&mut v, a.listener_caps);
    put32(&mut v, a.controller_caps);
    put32(&mut v, a.available_index);
    put64(&mut v, a.gm_id);
    put32(&mut v, (a.gm_domain as u32) << 24); // gptp_domain_number + 3 reserved bytes
    put16(&mut v, 0); // identify_control_index
    put16(&mut v, 0); // interface_index
    put64(&mut v, a.association_id);
    put32(&mut v, 0); // reserved
    v
}

/// "Who is out there?": every entity answers with ENTITY_AVAILABLE.
pub fn build_discover() -> Vec<u8> { build_adp(&Adp { msg_type: ADP_DISCOVER, ..Default::default() }) }

// ---------- AECP AEM: entity model ----------
pub fn build_aem(msg_type: u8, status: u8, target: u64, controller: u64, seq: u16, cmd: u16, unsolicited: bool, payload: &[u8]) -> Vec<u8> {
    let cdl = (8 + 2 + 2 + payload.len()) as u16;
    let mut v = ctl(SUB_AECP, msg_type, status, cdl, target);
    put64(&mut v, controller);
    put16(&mut v, seq);
    put16(&mut v, (if unsolicited { 0x8000 } else { 0 }) | (cmd & 0x7fff));
    v.extend_from_slice(payload);
    v
}

pub fn aem_command(target: u64, controller: u64, seq: u16, cmd: u16, payload: &[u8]) -> Vec<u8> {
    build_aem(AECP_AEM_COMMAND, 0, target, controller, seq, cmd, false, payload)
}

#[derive(Clone, Debug)]
pub struct Aem {
    pub msg_type: u8,
    pub status: u8,
    pub target: u64,
    pub controller: u64,
    pub seq: u16,
    pub unsolicited: bool,
    pub cmd: u16,
    pub payload: Vec<u8>,
}

pub fn parse_aem(p: &[u8]) -> Option<Aem> {
    let c = parse_ctl(p)?;
    if c.subtype != SUB_AECP || !(c.msg_type == AECP_AEM_COMMAND || c.msg_type == AECP_AEM_RESPONSE) || c.cdl < 12 || p.len() < 24 { return None; }
    let b = body(p, &c);
    if b.len() < 12 { return None; }
    let ct = be16(b, 10);
    Some(Aem { msg_type: c.msg_type, status: c.status, target: c.id, controller: be64(b, 0), seq: be16(b, 8), unsolicited: ct & 0x8000 != 0, cmd: ct & 0x7fff, payload: b[12..].to_vec() })
}

pub fn read_descriptor_payload(config: u16, dtype: u16, index: u16) -> Vec<u8> {
    let mut v = Vec::with_capacity(8);
    put16(&mut v, config);
    put16(&mut v, 0);
    put16(&mut v, dtype);
    put16(&mut v, index);
    v
}

/// The descriptor in a READ_DESCRIPTOR response (from its descriptor_type field on), if it is the one asked for.
pub fn descriptor_of(payload: &[u8], dtype: u16, index: u16) -> Option<&[u8]> {
    if payload.len() < 8 || be16(payload, 4) != dtype || be16(payload, 6) != index { return None; }
    Some(&payload[4..])
}

/// GET_AUDIO_MAP / GET_STREAM_INFO address a descriptor: type + index (+ map index for audio maps).
pub fn desc_ref_payload(dtype: u16, index: u16, extra: Option<u16>) -> Vec<u8> {
    let mut v = Vec::with_capacity(8);
    put16(&mut v, dtype);
    put16(&mut v, index);
    if let Some(x) = extra { put16(&mut v, x); put16(&mut v, 0); }
    v
}

// ---------- descriptors (each slice starts at descriptor_type) ----------
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EntityDesc {
    pub entity_id: u64,
    pub model_id: u64,
    pub caps: u32,
    pub name: String,
    pub vendor_ref: u16,
    pub model_ref: u16,
    pub firmware: String,
    pub group: String,
    pub serial: String,
    pub configurations: u16,
    pub current_configuration: u16,
}

pub fn parse_entity(d: &[u8]) -> Option<EntityDesc> {
    if d.len() < 312 { return None; }
    Some(EntityDesc {
        entity_id: be64(d, 4),
        model_id: be64(d, 12),
        caps: be32(d, 20),
        name: avdecc_string(d, 48),
        vendor_ref: be16(d, 112),
        model_ref: be16(d, 114),
        firmware: avdecc_string(d, 116),
        group: avdecc_string(d, 180),
        serial: avdecc_string(d, 244),
        configurations: be16(d, 308),
        current_configuration: be16(d, 310),
    })
}

/// How many descriptors of each type the configuration has.
pub fn parse_configuration_counts(d: &[u8]) -> Option<Vec<(u16, u16)>> {
    if d.len() < 74 { return None; }
    let (n, off) = (be16(d, 70) as usize, be16(d, 72) as usize);
    if off < 74 || d.len() < off + n * 4 { return None; }
    Some((0..n).map(|i| (be16(d, off + i * 4), be16(d, off + i * 4 + 2))).collect())
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AudioUnitDesc {
    pub name: String,
    pub stream_in_ports: (u16, u16),  // (count, base)
    pub stream_out_ports: (u16, u16), // (count, base)
    pub sample_rate: u32,
}

pub fn parse_audio_unit(d: &[u8]) -> Option<AudioUnitDesc> {
    if d.len() < 144 { return None; }
    Some(AudioUnitDesc {
        name: avdecc_string(d, 4),
        stream_in_ports: (be16(d, 72), be16(d, 74)),
        stream_out_ports: (be16(d, 76), be16(d, 78)),
        sample_rate: sampling_rate(be32(d, 136)),
    })
}

/// A sampling rate field: 3 bits of "pull" (a 1000/1001-style multiplier) and a 29-bit base frequency.
pub fn sampling_rate(v: u32) -> u32 {
    let base = (v & 0x1fff_ffff) as f64;
    let mul = match v >> 29 { 1 => 1.0 / 1.001, 2 => 1.001, 3 => 24.0 / 25.0, 4 => 25.0 / 24.0, 5 => 1.0 / 8.0, _ => 1.0 };
    (base * mul).round() as u32
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct StreamDesc {
    pub name: String,
    pub format: u64,
}

pub fn parse_stream(d: &[u8]) -> Option<StreamDesc> {
    if d.len() < 132 { return None; }
    Some(StreamDesc { name: avdecc_string(d, 4), format: be64(d, 74) })
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct StreamPortDesc {
    pub clusters: (u16, u16), // (count, base)
    pub maps: (u16, u16),     // (count, base): no maps = the mappings are dynamic (GET_AUDIO_MAP)
}

pub fn parse_stream_port(d: &[u8]) -> Option<StreamPortDesc> {
    if d.len() < 20 { return None; }
    Some(StreamPortDesc { clusters: (be16(d, 12), be16(d, 14)), maps: (be16(d, 16), be16(d, 18)) })
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ClusterDesc {
    pub name: String,
    pub channels: u16,
}

pub fn parse_cluster(d: &[u8]) -> Option<ClusterDesc> {
    if d.len() < 87 { return None; }
    Some(ClusterDesc { name: avdecc_string(d, 4), channels: be16(d, 84) })
}

/// One audio mapping: stream channel <-> cluster channel. cluster_offset counts from the port's base cluster.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Mapping {
    pub stream_index: u16,
    pub stream_channel: u16,
    pub cluster_offset: u16,
    pub cluster_channel: u16,
}

fn mappings_at(b: &[u8], off: usize, n: usize) -> Option<Vec<Mapping>> {
    if b.len() < off + n * 8 { return None; }
    Some((0..n).map(|i| {
        let o = off + i * 8;
        Mapping { stream_index: be16(b, o), stream_channel: be16(b, o + 2), cluster_offset: be16(b, o + 4), cluster_channel: be16(b, o + 6) }
    }).collect())
}

pub fn parse_audio_map(d: &[u8]) -> Option<Vec<Mapping>> {
    if d.len() < 8 { return None; }
    let (off, n) = (be16(d, 4) as usize, be16(d, 6) as usize);
    if off < 8 { return None; }
    mappings_at(d, off, n)
}

/// GET_AUDIO_MAP response: (number_of_maps, mappings).
pub fn parse_get_audio_map(p: &[u8]) -> Option<(u16, Vec<Mapping>)> {
    if p.len() < 12 { return None; }
    Some((be16(p, 6), mappings_at(p, 12, be16(p, 8) as usize)?))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct LocaleDesc {
    pub id: String,
    pub strings: u16,
    pub base: u16,
}

pub fn parse_locale(d: &[u8]) -> Option<LocaleDesc> {
    if d.len() < 72 { return None; }
    Some(LocaleDesc { id: avdecc_string(d, 4), strings: be16(d, 68), base: be16(d, 70) })
}

pub fn parse_strings(d: &[u8]) -> Option<Vec<String>> {
    if d.len() < 4 + 7 * 64 { return None; }
    Some((0..7).map(|i| avdecc_string(d, 4 + i * 64)).collect())
}

/// A localized string reference: (STRINGS descriptor offset from the locale's base, string index), or None.
pub fn string_ref(r: u16) -> Option<(u16, usize)> { (r != 0xffff).then_some((r >> 3, (r & 7) as usize)) }

#[derive(Clone, Debug, Default, PartialEq)]
pub struct StreamInfo {
    pub flags: u32,
    pub format: u64,
    pub stream_id: u64,
    pub msrp_failure_code: u8,
    /// Milan: probing status 0 disabled, 1 passive, 2 active, 3 completed (None if the device is not Milan).
    pub probing: Option<u8>,
}

pub fn parse_stream_info(p: &[u8]) -> Option<StreamInfo> {
    if p.len() < 48 { return None; }
    let milan = p.len() >= 56;
    Some(StreamInfo {
        flags: be32(p, 4),
        format: be64(p, 8),
        stream_id: be64(p, 16),
        msrp_failure_code: p[34],
        probing: milan.then(|| p[52] >> 5),
    })
}

/// MSRP failure codes (IEEE 802.1Q 35.2.2.8.7) in words.
pub fn msrp_failure(code: u8) -> &'static str {
    match code {
        1 => "insufficient bandwidth",
        2 => "insufficient bridge resources",
        3 => "insufficient bandwidth for the traffic class",
        4 => "stream ID already in use by another talker",
        5 => "stream destination address already in use",
        6 => "stream pre-empted by a higher-ranked stream",
        7 => "reported latency has changed",
        8 => "a switch port on the way is not AVB-capable",
        9 => "use a different destination address",
        10 => "out of MSRP resources",
        11 => "out of MMRP resources",
        12 => "cannot store the destination address",
        13 => "priority is not an SR class priority",
        14 => "frame size too large for the medium",
        15 => "fan-in port limit reached",
        16 => "first value changed for a registered stream",
        17 => "VLAN is blocked on a switch port",
        18 => "VLAN tagging is off on a switch port",
        19 => "SR class priority mismatch",
        _ => "reservation failed",
    }
}

// ---------- stream formats ----------
#[derive(Clone, Debug, PartialEq)]
pub struct Format {
    /// "AAF", "AM824", "CRF" (media clock) or "Other"
    pub kind: &'static str,
    pub channels: u16,
    pub rate: u32,
    pub bits: u8,
}

pub fn decode_format(f: u64) -> Format {
    let b = f.to_be_bytes();
    match b[0] & 0x7f {
        0x02 => {
            // AAF: nsr, format, bit depth, channels_per_frame (10 bits), samples_per_frame (10 bits)
            const NSR: [u32; 11] = [0, 8000, 16000, 32000, 44100, 48000, 88200, 96000, 176400, 192000, 24000];
            let cpf = (u32::from_be_bytes([b[4], b[5], b[6], b[7]]) >> 22) & 0x3ff;
            Format { kind: "AAF", channels: cpf as u16, rate: NSR.get((b[1] & 0x0f) as usize).copied().unwrap_or(0), bits: b[3] }
        }
        0x00 if b[1] & 0x80 != 0 && (b[1] >> 1) & 0x3f == 0x10 => {
            // IEC 61883-6 AM824: sample rate code, data block size; label_mbla_cnt = audio channels
            const SFC: [u32; 7] = [32000, 44100, 48000, 88200, 96000, 176400, 192000];
            let ch = if b[6] > 0 { b[6] } else { b[3] };
            Format { kind: "AM824", channels: ch as u16, rate: SFC.get((b[2] & 0x07) as usize).copied().unwrap_or(0), bits: 24 }
        }
        0x04 => Format { kind: "CRF", channels: 0, rate: 0, bits: 0 },
        _ => Format { kind: "Other", channels: 0, rate: 0, bits: 0 },
    }
}

pub fn describe_format(f: u64) -> String {
    let d = decode_format(f);
    let khz = |r: u32| if r % 1000 == 0 { format!("{} kHz", r / 1000) } else { format!("{:.1} kHz", r as f64 / 1000.0) };
    match d.kind {
        "AAF" => format!("AAF · {} ch · {} · {}-bit", d.channels, khz(d.rate), d.bits),
        "AM824" => format!("AM824 · {} ch · {}", d.channels, khz(d.rate)),
        "CRF" => "Media clock (CRF)".into(),
        _ => format!("0x{f:016X}"),
    }
}

// ---------- ACMP: connections ----------
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Acmp {
    pub msg_type: u8,
    pub status: u8,
    pub stream_id: u64,
    pub controller: u64,
    pub talker: u64,
    pub listener: u64,
    pub talker_uid: u16,
    pub listener_uid: u16,
    pub dest_mac: [u8; 6],
    pub connection_count: u16,
    pub seq: u16,
    pub flags: u16,
    pub vlan: u16,
}

const ACMP_LEN: u16 = 44;

pub fn build_acmp(a: &Acmp) -> Vec<u8> {
    let mut v = ctl(SUB_ACMP, a.msg_type, a.status, ACMP_LEN, a.stream_id);
    put64(&mut v, a.controller);
    put64(&mut v, a.talker);
    put64(&mut v, a.listener);
    put16(&mut v, a.talker_uid);
    put16(&mut v, a.listener_uid);
    v.extend_from_slice(&a.dest_mac);
    put16(&mut v, a.connection_count);
    put16(&mut v, a.seq);
    put16(&mut v, a.flags);
    put16(&mut v, a.vlan);
    put16(&mut v, 0);
    v
}

pub fn parse_acmp(p: &[u8]) -> Option<Acmp> {
    let c = parse_ctl(p)?;
    if c.subtype != SUB_ACMP || c.cdl < ACMP_LEN || p.len() < 12 + ACMP_LEN as usize { return None; }
    Some(Acmp {
        msg_type: c.msg_type,
        status: c.status,
        stream_id: c.id,
        controller: be64(p, 12),
        talker: be64(p, 20),
        listener: be64(p, 28),
        talker_uid: be16(p, 36),
        listener_uid: be16(p, 38),
        dest_mac: p[40..46].try_into().unwrap(),
        connection_count: be16(p, 46),
        seq: be16(p, 48),
        flags: be16(p, 50),
        vlan: be16(p, 52),
    })
}

/// "Which talker stream is this listener stream bound to?"
pub fn get_rx_state(controller: u64, listener: u64, listener_uid: u16, seq: u16) -> Vec<u8> {
    build_acmp(&Acmp { msg_type: ACMP_GET_RX_STATE_COMMAND, controller, listener, listener_uid, seq, ..Default::default() })
}

// ---------- serializers for the test entities ----------
#[cfg(test)]
pub mod build {
    use super::*;

    fn head(dtype: u16, index: u16) -> Vec<u8> { let mut v = Vec::new(); put16(&mut v, dtype); put16(&mut v, index); v }

    pub fn entity(e: &EntityDesc, talker_sources: u16, listener_sinks: u16) -> Vec<u8> {
        let mut v = head(DT_ENTITY, 0);
        put64(&mut v, e.entity_id);
        put64(&mut v, e.model_id);
        put32(&mut v, e.caps);
        put16(&mut v, talker_sources);
        put16(&mut v, 1);
        put16(&mut v, listener_sinks);
        put16(&mut v, 1);
        put32(&mut v, 0); // controller capabilities
        put32(&mut v, 0); // available index
        put64(&mut v, 0); // association id
        put_string(&mut v, &e.name);
        put16(&mut v, e.vendor_ref);
        put16(&mut v, e.model_ref);
        put_string(&mut v, &e.firmware);
        put_string(&mut v, &e.group);
        put_string(&mut v, &e.serial);
        put16(&mut v, e.configurations);
        put16(&mut v, e.current_configuration);
        v
    }

    pub fn configuration(index: u16, name: &str, counts: &[(u16, u16)]) -> Vec<u8> {
        let mut v = head(DT_CONFIGURATION, index);
        put_string(&mut v, name);
        put16(&mut v, 0xffff);
        put16(&mut v, counts.len() as u16);
        put16(&mut v, 74);
        for (t, n) in counts { put16(&mut v, *t); put16(&mut v, *n); }
        v
    }

    pub fn audio_unit(index: u16, u: &AudioUnitDesc) -> Vec<u8> {
        let mut v = head(DT_AUDIO_UNIT, index);
        put_string(&mut v, &u.name);
        put16(&mut v, 0xffff); // localized description
        put16(&mut v, 0); // clock domain
        put16(&mut v, u.stream_in_ports.0);
        put16(&mut v, u.stream_in_ports.1);
        put16(&mut v, u.stream_out_ports.0);
        put16(&mut v, u.stream_out_ports.1);
        v.resize(136, 0); // external/internal ports, controls, signal processing: none
        put32(&mut v, u.sample_rate);
        put16(&mut v, 144); // sampling_rates_offset
        put16(&mut v, 1);
        put32(&mut v, u.sample_rate);
        v
    }

    pub fn stream(dtype: u16, index: u16, s: &StreamDesc) -> Vec<u8> {
        let mut v = head(dtype, index);
        put_string(&mut v, &s.name);
        put16(&mut v, 0xffff);
        put16(&mut v, 0); // clock domain
        put16(&mut v, 0x0002); // stream flags: class A
        put64(&mut v, s.format);
        put16(&mut v, 132); // formats_offset
        put16(&mut v, 1);
        v.resize(126, 0); // backup talkers
        put16(&mut v, 0); // avb_interface_index
        put32(&mut v, 0); // buffer_length
        put64(&mut v, s.format);
        v
    }

    pub fn stream_port(dtype: u16, index: u16, p: &StreamPortDesc) -> Vec<u8> {
        let mut v = head(dtype, index);
        put16(&mut v, 0); // clock domain
        put16(&mut v, 0); // port flags
        put16(&mut v, 0); // controls
        put16(&mut v, 0);
        put16(&mut v, p.clusters.0);
        put16(&mut v, p.clusters.1);
        put16(&mut v, p.maps.0);
        put16(&mut v, p.maps.1);
        v
    }

    pub fn cluster(index: u16, c: &ClusterDesc) -> Vec<u8> {
        let mut v = head(DT_AUDIO_CLUSTER, index);
        put_string(&mut v, &c.name);
        put16(&mut v, 0xffff);
        put16(&mut v, 0); // signal type
        put16(&mut v, 0); // signal index
        put16(&mut v, 0); // signal output
        put32(&mut v, 0); // path latency
        put32(&mut v, 0); // block latency
        put16(&mut v, c.channels);
        v.push(0x40); // MBLA
        v
    }

    fn put_mappings(v: &mut Vec<u8>, m: &[Mapping]) {
        for x in m { put16(v, x.stream_index); put16(v, x.stream_channel); put16(v, x.cluster_offset); put16(v, x.cluster_channel); }
    }

    pub fn audio_map(index: u16, m: &[Mapping]) -> Vec<u8> {
        let mut v = head(DT_AUDIO_MAP, index);
        put16(&mut v, 8);
        put16(&mut v, m.len() as u16);
        put_mappings(&mut v, m);
        v
    }

    pub fn get_audio_map_response(dtype: u16, index: u16, map_index: u16, maps: u16, m: &[Mapping]) -> Vec<u8> {
        let mut v = head(dtype, index);
        put16(&mut v, map_index);
        put16(&mut v, maps);
        put16(&mut v, m.len() as u16);
        put16(&mut v, 0);
        put_mappings(&mut v, m);
        v
    }

    pub fn locale(index: u16, id: &str, strings: u16, base: u16) -> Vec<u8> {
        let mut v = head(DT_LOCALE, index);
        put_string(&mut v, id);
        put16(&mut v, strings);
        put16(&mut v, base);
        v
    }

    pub fn strings(index: u16, s: &[&str]) -> Vec<u8> {
        let mut v = head(DT_STRINGS, index);
        for i in 0..7 { put_string(&mut v, s.get(i).copied().unwrap_or("")); }
        v
    }

    /// GET_STREAM_INFO response (Milan length when probing is given).
    pub fn stream_info(dtype: u16, index: u16, i: &StreamInfo) -> Vec<u8> {
        let mut v = head(dtype, index);
        put32(&mut v, i.flags);
        put64(&mut v, i.format);
        put64(&mut v, i.stream_id);
        put32(&mut v, 0); // msrp accumulated latency
        v.extend_from_slice(&[0; 6]); // dest mac
        v.push(i.msrp_failure_code);
        v.push(0);
        put64(&mut v, 0); // failure bridge id
        put16(&mut v, 0); // vlan
        put16(&mut v, 0);
        if let Some(p) = i.probing { put32(&mut v, 0); v.push(p << 5); v.push(0); put16(&mut v, 0); }
        v
    }

    /// READ_DESCRIPTOR response payload: configuration index + reserved + the descriptor.
    pub fn read_response(config: u16, desc: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        put16(&mut v, config);
        put16(&mut v, 0);
        v.extend_from_slice(desc);
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn milan_base_formats() {
        // Milan's base formats: AAF, 48 kHz, 32-bit, 6 samples per frame; 8 and 2 channels.
        assert_eq!(decode_format(0x0205_0220_0200_6000), Format { kind: "AAF", channels: 8, rate: 48000, bits: 32 });
        assert_eq!(decode_format(0x0205_0220_0080_6000), Format { kind: "AAF", channels: 2, rate: 48000, bits: 32 });
        assert_eq!(describe_format(0x0205_0220_0200_6000), "AAF · 8 ch · 48 kHz · 32-bit");
        // IEC 61883-6 AM824, 48 kHz, 8 channels
        assert_eq!(decode_format(0x00A0_0208_4000_0800), Format { kind: "AM824", channels: 8, rate: 48000, bits: 24 });
        assert_eq!(decode_format(0x041060010000BB80).kind, "CRF");
    }

    #[test]
    fn sampling_rate_pull() {
        assert_eq!(sampling_rate(48000), 48000);
        assert_eq!(sampling_rate((1 << 29) | 48000), 47952); // 48 kHz × 1/1.001
    }

    #[test]
    fn adp_round_trip_and_sizes() {
        let a = Adp { msg_type: ADP_AVAILABLE, valid_time: 10, entity_id: 0x001b_92ff_fe01_b930, model_id: 0x1122, caps: CAP_AEM_SUPPORTED, talker_sources: 2, talker_caps: 0x4001, listener_sinks: 1, listener_caps: 0x4001, controller_caps: 0, available_index: 7, gm_id: 0x0011_22ff_fe33_4455, gm_domain: 0, association_id: 0 };
        let p = build_adp(&a);
        assert_eq!(p.len(), 68); // 12-byte header + 56
        assert_eq!(&p[0..4], &[0xfa, 0x00, 0x50, 0x38]); // subtype, type, valid_time 10 << 3 and cdl 56
        assert_eq!(parse_adp(&p).unwrap(), a);
        let d = build_discover();
        assert_eq!(&d[0..4], &[0xfa, 0x02, 0x00, 0x38]);
        assert_eq!(ether(MULTICAST, [2, 0, 0, 0, 0, 1], &d).len(), 82);
    }

    #[test]
    fn read_descriptor_command_bytes() {
        let p = aem_command(0x0102_0304_0506_0708, 0x0a0b_0c0d_0e0f_1011, 0x1234, CMD_READ_DESCRIPTOR, &read_descriptor_payload(0, DT_STREAM_INPUT, 3));
        assert_eq!(p.len(), 32);
        assert_eq!(&p[0..4], &[0xfb, 0x00, 0x00, 20]); // AEM_COMMAND, cdl 20
        assert_eq!(&p[4..12], &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(&p[12..20], &[0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11]);
        assert_eq!(&p[20..24], &[0x12, 0x34, 0x00, 0x04]);
        assert_eq!(&p[24..32], &[0, 0, 0, 0, 0, 5, 0, 3]);
        let r = parse_aem(&p).unwrap();
        assert_eq!((r.seq, r.cmd, r.unsolicited, r.payload.len()), (0x1234, CMD_READ_DESCRIPTOR, false, 8));
    }

    #[test]
    fn descriptor_sizes_match_the_standard() {
        let e = EntityDesc { entity_id: 1, name: "STAGEBOX".into(), firmware: "1.2".into(), current_configuration: 0, configurations: 1, vendor_ref: 0, model_ref: 1, ..Default::default() };
        let d = build::entity(&e, 2, 1);
        assert_eq!(d.len(), 312);
        assert_eq!(parse_entity(&d).unwrap().name, "STAGEBOX");
        assert_eq!(build::audio_unit(0, &AudioUnitDesc { name: "U".into(), stream_in_ports: (1, 0), stream_out_ports: (1, 0), sample_rate: 48000 }).len(), 148);
        let s = build::stream(DT_STREAM_INPUT, 0, &StreamDesc { name: "In".into(), format: 0x0205_0220_0200_6000 });
        assert_eq!(s.len(), 140); // 132 + one format
        assert_eq!(parse_stream(&s).unwrap().format, 0x0205_0220_0200_6000);
        assert_eq!(build::stream_port(DT_STREAM_PORT_INPUT, 0, &StreamPortDesc::default()).len(), 20);
        assert_eq!(build::cluster(0, &ClusterDesc { name: "Ch".into(), channels: 1 }).len(), 87);
        let m = [Mapping { stream_index: 0, stream_channel: 1, cluster_offset: 1, cluster_channel: 0 }];
        assert_eq!(parse_audio_map(&build::audio_map(0, &m)).unwrap(), m);
        assert_eq!(parse_get_audio_map(&build::get_audio_map_response(DT_STREAM_PORT_INPUT, 0, 0, 1, &m)).unwrap(), (1, m.to_vec()));
        let c = build::configuration(0, "Default", &[(DT_STREAM_INPUT, 2), (DT_AUDIO_UNIT, 1)]);
        assert_eq!(parse_configuration_counts(&c).unwrap(), vec![(DT_STREAM_INPUT, 2), (DT_AUDIO_UNIT, 1)]);
        let si = build::stream_info(DT_STREAM_INPUT, 0, &StreamInfo { flags: SI_CONNECTED, probing: Some(3), msrp_failure_code: 0, ..Default::default() });
        assert_eq!(si.len(), 56); // Milan length
        assert_eq!(parse_stream_info(&si).unwrap().probing, Some(3));
    }

    #[test]
    fn acmp_round_trip() {
        let a = Acmp { msg_type: ACMP_GET_RX_STATE_RESPONSE, status: 0, stream_id: 9, controller: 1, talker: 2, listener: 3, talker_uid: 1, listener_uid: 0, dest_mac: [0x91, 0xe0, 0xf0, 0, 1, 2], connection_count: 1, seq: 77, flags: ACMP_TALKER_FAILED, vlan: 2 };
        let p = build_acmp(&a);
        assert_eq!(p.len(), 56);
        assert_eq!(&p[0..4], &[0xfc, 0x0b, 0x00, 44]);
        assert_eq!(parse_acmp(&p).unwrap(), a);
    }

    #[test]
    fn strings_and_refs() {
        assert_eq!(string_ref(0xffff), None);
        assert_eq!(string_ref(0x0009), Some((1, 1)));
        let s = build::strings(0, &["Vendor", "Model"]);
        assert_eq!(parse_strings(&s).unwrap()[1], "Model");
        let mut long = vec![0u8; 64];
        long.copy_from_slice(&[b'A'; 64]);
        assert_eq!(avdecc_string(&long, 0).len(), 64); // a full 64-byte string has no terminator
    }
}
