//! AVB and Milan devices, over IEEE 1722.1 (AVDECC): discovery, each device's channels and streams, and which
//! talker stream each listener stream is bound to. Read-only for now: FlowPatch never connects or disconnects
//! AVB streams, renames AVB devices or changes their settings.
//!
//! AVDECC runs directly on Ethernet (no IP), so it needs raw frame access: Npcap on Windows, libpcap on macOS and
//! Linux (loaded at run time, so FlowPatch still starts without it). See `pcap` below.
// On Android and iOS AVB is off (no raw network access), so most of this goes unused there.
#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code, unused_imports))]

use crate::avdecc as a;
use crate::driver::{Diag, Driver, Log, Notify};
use crate::model::{AvbInfo, AvbStream, Device, DeviceDiag, RxCh, StatusInfo, TxCh};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const READ_ONLY: &str = "AVB connections are read-only in this version of FlowPatch. Change them in your AVB controller (such as Hive) for now.";

/// A raw Ethernet link: pcap on a real network card, or an in-memory bus in the tests.
pub trait Link: Send + Sync {
    fn send(&self, frame: &[u8]) -> Result<(), String>;
    /// The next frame, or None after `timeout`.
    fn recv(&self, timeout: Duration) -> Option<Vec<u8>>;
    fn mac(&self) -> [u8; 6];
    fn name(&self) -> String;
}

/// One audio channel of a device: a channel of an audio cluster on a stream port.
#[derive(Clone, Debug, Default, PartialEq)]
struct Chan {
    name: String,
    port: u16,
    offset: u16,
    ch: u16,
}

/// What FlowPatch read from a device's entity model.
#[derive(Clone, Debug, Default)]
struct Model {
    name: String,
    vendor: String,
    model: String,
    firmware: String,
    serial: String,
    group: String,
    sample_rate: Option<u32>,
    inputs: Vec<a::StreamDesc>,
    outputs: Vec<a::StreamDesc>,
    rx: Vec<Chan>,
    tx: Vec<Chan>,
    in_maps: Vec<(u16, a::Mapping)>,
    out_maps: Vec<(u16, a::Mapping)>,
    /// Stream input ports whose mappings are dynamic (read with GET_AUDIO_MAP, re-read while polling).
    in_dynamic: Vec<u16>,
}

#[derive(Clone, Debug)]
struct Ent {
    adp: a::Adp,
    mac: [u8; 6],
    seen: Instant,
    online: bool,
    model: Option<Model>,
    need_enum: bool,
    failures: u32,
    retry_at: Option<Instant>,
    error: Option<String>,
    /// listener stream index -> (talker entity, talker stream index, ACMP flags)
    rx_state: HashMap<u16, (u64, u16, u16)>,
    stream_info: HashMap<u16, a::StreamInfo>,
    /// GET_STREAM_INFO: None = not tried yet, Some(false) = the device does not support it.
    stream_info_ok: Option<bool>,
    milan: bool,
    registered: bool,
    poll_soon: bool,
    last_poll: Option<Instant>,
    last_name_check: Option<Instant>,
    diag: DeviceDiag,
}

impl Ent {
    fn new(adp: a::Adp, mac: [u8; 6]) -> Self {
        Ent { adp, mac, seen: Instant::now(), online: true, model: None, need_enum: true, failures: 0, retry_at: None, error: None, rx_state: HashMap::new(), stream_info: HashMap::new(), stream_info_ok: None, milan: false, registered: false, poll_soon: true, last_poll: None, last_name_check: None, diag: DeviceDiag::default() }
    }
}

#[derive(Clone, Copy)]
struct Target {
    id: u64,
    mac: [u8; 6],
}

struct Core {
    link: Arc<dyn Link>,
    mac: [u8; 6],
    /// This controller's own entity ID: the MAC address plus "FP".
    me: u64,
    ents: Mutex<HashMap<u64, Ent>>,
    pending: Mutex<HashMap<(u8, u16), mpsc::Sender<Vec<u8>>>>,
    aecp_seq: AtomicU16,
    acmp_seq: AtomicU16,
    available_index: AtomicU32,
    notify: Notify,
    log: Log,
    diag: Arc<Diag>,
    stop: AtomicBool,
    poll_every: Duration,
}

pub struct AvbDriver {
    core: Arc<Core>,
}

impl AvbDriver {
    /// Opens the network card (Npcap or libpcap) and starts discovery. Err explains what is missing.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub fn start(iface: Option<String>, notify: Notify, log: Log, diag: Arc<Diag>) -> Result<(AvbDriver, String), String> {
        let link = pcap::PcapLink::open(iface)?;
        let name = link.name();
        Ok((Self::with_link(Arc::new(link), notify, log, diag, Duration::from_secs(3)), name))
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    pub fn start(_iface: Option<String>, _notify: Notify, _log: Log, _diag: Arc<Diag>) -> Result<(AvbDriver, String), String> {
        Err("AVB is not available on Android: it needs raw network access that apps don't get.".into())
    }

    pub fn with_link(link: Arc<dyn Link>, notify: Notify, log: Log, diag: Arc<Diag>, poll_every: Duration) -> AvbDriver {
        let mac = link.mac();
        let me = u64::from_be_bytes([mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], b'F', b'P']);
        let core = Arc::new(Core {
            link, mac, me, ents: Mutex::new(HashMap::new()), pending: Mutex::new(HashMap::new()),
            aecp_seq: AtomicU16::new(1), acmp_seq: AtomicU16::new(1), available_index: AtomicU32::new(0),
            notify, log, diag, stop: AtomicBool::new(false), poll_every,
        });
        (core.log)("info", format!("AVB: listening on {}", core.link.name()));
        let c = core.clone();
        thread::spawn(move || c.reader());
        let c = core.clone();
        thread::spawn(move || c.worker());
        AvbDriver { core }
    }
}

impl Drop for AvbDriver {
    fn drop(&mut self) {
        let c = &self.core;
        // Tell devices to stop sending us change notifications (no need to wait for their replies), then leave.
        let registered: Vec<Target> = c.ents.lock().unwrap().iter().filter(|(_, e)| e.registered && e.online).map(|(id, e)| Target { id: *id, mac: e.mac }).collect();
        for t in registered {
            let seq = c.aecp_seq.fetch_add(1, Ordering::Relaxed);
            let _ = c.link.send(&a::ether(t.mac, c.mac, &a::aem_command(t.id, c.me, seq, a::CMD_DEREGISTER_UNSOLICITED, &[])));
        }
        c.announce(a::ADP_DEPARTING);
        c.stop.store(true, Ordering::Relaxed);
    }
}

fn dt_name(t: u16) -> &'static str {
    match t {
        a::DT_ENTITY => "ENTITY", a::DT_CONFIGURATION => "CONFIGURATION", a::DT_AUDIO_UNIT => "AUDIO_UNIT",
        a::DT_STREAM_INPUT => "STREAM_INPUT", a::DT_STREAM_OUTPUT => "STREAM_OUTPUT", a::DT_LOCALE => "LOCALE",
        a::DT_STRINGS => "STRINGS", a::DT_STREAM_PORT_INPUT => "STREAM_PORT_INPUT", a::DT_STREAM_PORT_OUTPUT => "STREAM_PORT_OUTPUT",
        a::DT_AUDIO_CLUSTER => "AUDIO_CLUSTER", a::DT_AUDIO_MAP => "AUDIO_MAP", _ => "descriptor",
    }
}

fn cmd_name(c: u16) -> &'static str {
    match c {
        a::CMD_READ_DESCRIPTOR => "READ_DESCRIPTOR", a::CMD_GET_STREAM_INFO => "GET_STREAM_INFO",
        a::CMD_REGISTER_UNSOLICITED => "REGISTER_UNSOLICITED_NOTIFICATION", a::CMD_GET_AUDIO_MAP => "GET_AUDIO_MAP", _ => "AEM command",
    }
}

impl Core {
    fn announce(&self, msg_type: u8) {
        let idx = self.available_index.fetch_add(1, Ordering::Relaxed);
        let adp = a::Adp { msg_type, valid_time: 10, entity_id: self.me, controller_caps: a::CONTROLLER_IMPLEMENTED, available_index: idx, ..Default::default() };
        let _ = self.link.send(&a::ether(a::MULTICAST, self.mac, &a::build_adp(&adp)));
    }

    fn reader(self: Arc<Self>) {
        while !self.stop.load(Ordering::Relaxed) {
            let Some(buf) = self.link.recv(Duration::from_millis(200)) else { continue };
            let Some(f) = a::parse_ether(&buf) else { continue };
            if f.src == self.mac || (f.dst != a::MULTICAST && f.dst != self.mac) { continue; }
            match f.pdu.first() {
                Some(&a::SUB_ADP) => if let Some(adp) = a::parse_adp(f.pdu) { self.on_adp(adp, f.src) },
                Some(&a::SUB_AECP) => if let Some(m) = a::parse_aem(f.pdu) {
                    if m.msg_type != a::AECP_AEM_RESPONSE || m.controller != self.me { continue; }
                    self.diag.push("avb", a::fmt_id(m.target), format!("{} reply{}", cmd_name(m.cmd), if m.unsolicited { " (unsolicited)" } else { "" }), f.pdu);
                    if m.unsolicited {
                        // Something changed on the device (name, mapping, stream state): read it again.
                        if let Some(e) = self.ents.lock().unwrap().get_mut(&m.target) {
                            if m.cmd == a::CMD_GET_STREAM_INFO { e.poll_soon = true; } else { e.need_enum = true; }
                        }
                    } else if let Some(tx) = self.pending.lock().unwrap().get(&(a::SUB_AECP, m.seq)) {
                        let _ = tx.send(f.pdu.to_vec());
                    }
                },
                Some(&a::SUB_ACMP) => if let Some(m) = a::parse_acmp(f.pdu) {
                    if m.controller == self.me && m.msg_type % 2 == 1 {
                        self.diag.push("avb", a::fmt_id(m.listener), format!("ACMP reply type {}", m.msg_type), f.pdu);
                        if let Some(tx) = self.pending.lock().unwrap().get(&(a::SUB_ACMP, m.seq)) { let _ = tx.send(f.pdu.to_vec()); }
                    } else if m.msg_type == a::ACMP_CONNECT_RX_RESPONSE || m.msg_type == a::ACMP_DISCONNECT_RX_RESPONSE {
                        // Another controller connected or disconnected a stream: look at that listener soon.
                        if let Some(e) = self.ents.lock().unwrap().get_mut(&m.listener) { e.poll_soon = true; }
                    }
                },
                _ => {}
            }
        }
    }

    fn on_adp(&self, adp: a::Adp, src: [u8; 6]) {
        if adp.entity_id == self.me { return; }
        match adp.msg_type {
            a::ADP_AVAILABLE => {
                // Only devices with an entity model and audio streams: not other controllers.
                let device = adp.caps & a::CAP_AEM_SUPPORTED != 0 && adp.caps & a::CAP_GENERAL_CONTROLLER_IGNORE == 0
                    && (adp.talker_sources > 0 || adp.listener_sinks > 0);
                if !device { return; }
                let mut ents = self.ents.lock().unwrap();
                let mut changed = false;
                match ents.get_mut(&adp.entity_id) {
                    None => {
                        self.diag.push("avb", a::fmt_id(adp.entity_id), "ENTITY_AVAILABLE (new)".into(), &a::build_adp(&adp));
                        ents.insert(adp.entity_id, Ent::new(adp, src));
                    }
                    Some(e) => {
                        let rebooted = adp.available_index < e.adp.available_index;
                        if rebooted || !e.online {
                            e.need_enum = true;
                            e.registered = false;
                            e.failures = 0;
                            e.retry_at = None;
                            if !e.online { (self.log)("info", format!("AVB device {} is back online", e.model.as_ref().map(|m| m.name.as_str()).unwrap_or("?"))); }
                            changed = true;
                        }
                        changed |= e.adp.gm_id != adp.gm_id;
                        e.adp = adp;
                        e.mac = src;
                        e.seen = Instant::now();
                        e.online = true;
                    }
                }
                drop(ents);
                if changed { (self.notify)(); }
            }
            a::ADP_DEPARTING => {
                let mut ents = self.ents.lock().unwrap();
                if let Some(e) = ents.get_mut(&adp.entity_id) {
                    if e.online {
                        e.online = false;
                        (self.log)("warn", format!("AVB device {} left the network", e.model.as_ref().map(|m| m.name.as_str()).unwrap_or("?")));
                        drop(ents);
                        (self.notify)();
                    }
                }
            }
            a::ADP_DISCOVER => if adp.entity_id == 0 { self.announce(a::ADP_AVAILABLE) },
            _ => {}
        }
    }

    fn stat(&self, id: u64, f: impl FnOnce(&mut DeviceDiag)) {
        if let Some(e) = self.ents.lock().unwrap().get_mut(&id) { f(&mut e.diag); }
    }

    /// Sends a command built for a fresh sequence id and waits for its reply (one retry, as IEEE 1722.1 asks).
    fn request(&self, sub: u8, t: Target, dst: [u8; 6], build: &dyn Fn(u16) -> Vec<u8>, timeout: Duration, op: &str) -> Result<Vec<u8>, String> {
        let counter = if sub == a::SUB_AECP { &self.aecp_seq } else { &self.acmp_seq };
        for _ in 0..2 {
            let seq = counter.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel();
            self.pending.lock().unwrap().insert((sub, seq), tx);
            let pdu = build(seq);
            self.diag.push("avb", a::fmt_id(t.id), format!("{op} sent"), &pdu);
            let t0 = Instant::now();
            self.stat(t.id, |d| d.requests += 1);
            if let Err(e) = self.link.send(&a::ether(dst, self.mac, &pdu)) {
                self.pending.lock().unwrap().remove(&(sub, seq));
                self.stat(t.id, |d| { d.errors += 1; d.last_error = Some(e.clone()); });
                return Err(e);
            }
            let mut deadline = t0 + timeout;
            let mut got = None;
            loop {
                let now = Instant::now();
                if now >= deadline { break; }
                match rx.recv_timeout(deadline - now) {
                    Ok(p) => {
                        // IN_PROGRESS: the device is still working on it and will answer again.
                        if sub == a::SUB_AECP && a::parse_aem(&p).map(|m| m.status) == Some(a::ST_IN_PROGRESS) {
                            deadline = Instant::now() + Duration::from_secs(2);
                            continue;
                        }
                        got = Some(p);
                        break;
                    }
                    Err(_) => break,
                }
            }
            self.pending.lock().unwrap().remove(&(sub, seq));
            if let Some(p) = got {
                let rtt = t0.elapsed().as_secs_f64() * 1000.0;
                self.stat(t.id, |d| {
                    d.replies += 1;
                    d.last_reply_ms = Some(crate::model::now_ms());
                    d.avg_rtt_ms = Some(d.avg_rtt_ms.map_or(rtt, |a| a * 0.9 + rtt * 0.1));
                });
                return Ok(p);
            }
            self.stat(t.id, |d| d.timeouts += 1);
        }
        let msg = format!("No reply to {op}");
        self.stat(t.id, |d| d.last_error = Some(msg.clone()));
        Err(msg)
    }

    fn aem(&self, t: Target, cmd: u16, payload: &[u8]) -> Result<a::Aem, String> {
        let me = self.me;
        let p = self.request(a::SUB_AECP, t, t.mac, &|seq| a::aem_command(t.id, me, seq, cmd, payload), Duration::from_millis(250), cmd_name(cmd))?;
        let m = a::parse_aem(&p).ok_or("Malformed AECP reply")?;
        self.stat(t.id, |d| { d.last_result = Some(m.status as u16); if m.status != a::ST_SUCCESS { d.errors += 1; } });
        Ok(m)
    }

    fn read(&self, t: Target, config: u16, dtype: u16, index: u16) -> Result<Vec<u8>, String> {
        let r = self.aem(t, a::CMD_READ_DESCRIPTOR, &a::read_descriptor_payload(config, dtype, index))?;
        if r.status != a::ST_SUCCESS { return Err(format!("Reading {} {index} failed (status {})", dt_name(dtype), r.status)); }
        a::descriptor_of(&r.payload, dtype, index).map(|d| d.to_vec()).ok_or_else(|| format!("Malformed {} {index}", dt_name(dtype)))
    }

    fn rx_state(&self, t: Target, uid: u16) -> Result<a::Acmp, String> {
        let me = self.me;
        let p = self.request(a::SUB_ACMP, t, a::MULTICAST, &|seq| a::get_rx_state(me, t.id, uid, seq), Duration::from_millis(200), "GET_RX_STATE")?;
        a::parse_acmp(&p).ok_or_else(|| "Malformed ACMP reply".into())
    }

    /// Dynamic mappings of a stream port (Milan listeners), all map pages.
    fn audio_map(&self, t: Target, dtype: u16, port: u16) -> Result<Vec<a::Mapping>, String> {
        let mut out = Vec::new();
        let mut i = 0;
        loop {
            let r = self.aem(t, a::CMD_GET_AUDIO_MAP, &a::desc_ref_payload(dtype, port, Some(i)))?;
            if r.status != a::ST_SUCCESS { return if i == 0 { Err(format!("GET_AUDIO_MAP failed (status {})", r.status)) } else { Ok(out) }; }
            let (maps, m) = a::parse_get_audio_map(&r.payload).ok_or("Malformed GET_AUDIO_MAP reply")?;
            out.extend(m);
            i += 1;
            if i >= maps || i > 64 { return Ok(out); }
        }
    }

    fn target(&self, id: u64) -> Option<Target> { self.ents.lock().unwrap().get(&id).map(|e| Target { id, mac: e.mac }) }

    /// Reads a device's names, streams, channels and mappings.
    fn enumerate(&self, t: Target) -> Result<Model, String> {
        let ed = a::parse_entity(&self.read(t, 0, a::DT_ENTITY, 0)?).ok_or("Malformed ENTITY descriptor")?;
        let cfg = ed.current_configuration;
        let counts = a::parse_configuration_counts(&self.read(t, 0, a::DT_CONFIGURATION, cfg)?).ok_or("Malformed CONFIGURATION descriptor")?;
        let count = |dt: u16| counts.iter().find(|(x, _)| *x == dt).map(|(_, n)| *n).unwrap_or(0);
        let (vendor, model_name) = self.localized(t, cfg, count(a::DT_LOCALE), ed.vendor_ref, ed.model_ref);
        let mut m = Model { name: ed.name, vendor, model: model_name, firmware: ed.firmware, serial: ed.serial, group: ed.group, ..Default::default() };
        for i in 0..count(a::DT_STREAM_INPUT) { m.inputs.push(a::parse_stream(&self.read(t, cfg, a::DT_STREAM_INPUT, i)?).ok_or("Malformed STREAM_INPUT")?); }
        for i in 0..count(a::DT_STREAM_OUTPUT) { m.outputs.push(a::parse_stream(&self.read(t, cfg, a::DT_STREAM_OUTPUT, i)?).ok_or("Malformed STREAM_OUTPUT")?); }
        for u in 0..count(a::DT_AUDIO_UNIT) {
            let au = a::parse_audio_unit(&self.read(t, cfg, a::DT_AUDIO_UNIT, u)?).ok_or("Malformed AUDIO_UNIT")?;
            if au.sample_rate > 0 { m.sample_rate.get_or_insert(au.sample_rate); }
            for (dtype, (n, base)) in [(a::DT_STREAM_PORT_INPUT, au.stream_in_ports), (a::DT_STREAM_PORT_OUTPUT, au.stream_out_ports)] {
                for p in base..base.saturating_add(n) {
                    let port = a::parse_stream_port(&self.read(t, cfg, dtype, p)?).ok_or("Malformed STREAM_PORT")?;
                    let input = dtype == a::DT_STREAM_PORT_INPUT;
                    for k in 0..port.clusters.0 {
                        let c = a::parse_cluster(&self.read(t, cfg, a::DT_AUDIO_CLUSTER, port.clusters.1 + k)?).ok_or("Malformed AUDIO_CLUSTER")?;
                        let list = if input { &mut m.rx } else { &mut m.tx };
                        let n = c.channels.max(1);
                        for ch in 0..n {
                            if list.len() >= 1024 { break; }
                            let base_name = if c.name.is_empty() { format!("{} {}", if input { "Input" } else { "Output" }, list.len() + 1) } else { c.name.clone() };
                            let name = if n > 1 { format!("{base_name} {}", ch + 1) } else { base_name };
                            list.push(Chan { name, port: p, offset: k, ch });
                        }
                    }
                    let maps: Vec<a::Mapping> = if port.maps.0 > 0 {
                        let mut v = Vec::new();
                        for mi in port.maps.1..port.maps.1 + port.maps.0 {
                            v.extend(a::parse_audio_map(&self.read(t, cfg, a::DT_AUDIO_MAP, mi)?).ok_or("Malformed AUDIO_MAP")?);
                        }
                        v
                    } else {
                        if input { m.in_dynamic.push(p); }
                        self.audio_map(t, dtype, p).unwrap_or_default()
                    };
                    let target = if input { &mut m.in_maps } else { &mut m.out_maps };
                    target.extend(maps.into_iter().map(|x| (p, x)));
                }
            }
        }
        // Transmit channels are addressed by name, so they must be unique on the device.
        let mut seen = HashSet::new();
        for (i, c) in m.tx.iter_mut().enumerate() { if !seen.insert(c.name.clone()) { c.name = format!("{} #{}", c.name, i + 1); seen.insert(c.name.clone()); } }
        Ok(m)
    }

    /// Vendor and model names: localized strings, English if the device has it.
    fn localized(&self, t: Target, cfg: u16, locales: u16, vendor: u16, model: u16) -> (String, String) {
        if locales == 0 { return (String::new(), String::new()); }
        let mut base = None;
        for i in 0..locales.min(8) {
            let Some(l) = self.read(t, cfg, a::DT_LOCALE, i).ok().and_then(|d| a::parse_locale(&d)) else { continue };
            if base.is_none() || l.id.to_ascii_lowercase().starts_with("en") { base = Some(l.base); }
            if l.id.to_ascii_lowercase().starts_with("en") { break; }
        }
        let Some(base) = base else { return (String::new(), String::new()) };
        let mut cache: HashMap<u16, Vec<String>> = HashMap::new();
        let mut get = |r: u16| -> String {
            let Some((off, idx)) = a::string_ref(r) else { return String::new() };
            let s = cache.entry(off).or_insert_with(|| self.read(t, cfg, a::DT_STRINGS, base + off).ok().and_then(|d| a::parse_strings(&d)).unwrap_or_default());
            s.get(idx).cloned().unwrap_or_default()
        };
        (get(vendor), get(model))
    }

    /// Which talker each listener stream is bound to, the streams' health, and dynamic mappings.
    fn poll(&self, id: u64) {
        let Some((t, n_in, dyn_ports, si_ok)) = ({
            let ents = self.ents.lock().unwrap();
            ents.get(&id).and_then(|e| e.model.as_ref().map(|m| (Target { id, mac: e.mac }, m.inputs.len() as u16, m.in_dynamic.clone(), e.stream_info_ok)))
        }) else { return };
        let mut rx_state = HashMap::new();
        let mut infos = HashMap::new();
        let mut si_ok_now = si_ok;
        let mut milan = false;
        for i in 0..n_in {
            if let Ok(r) = self.rx_state(t, i) {
                if r.status == 0 && r.talker != 0 { rx_state.insert(i, (r.talker, r.talker_uid, r.flags)); }
            }
            if si_ok_now != Some(false) {
                match self.aem(t, a::CMD_GET_STREAM_INFO, &a::desc_ref_payload(a::DT_STREAM_INPUT, i, None)) {
                    Ok(m) if m.status == a::ST_SUCCESS => {
                        if let Some(si) = a::parse_stream_info(&m.payload) { milan |= si.probing.is_some(); infos.insert(i, si); }
                        si_ok_now = Some(true);
                    }
                    Ok(m) if m.status == a::ST_NOT_IMPLEMENTED || m.status == a::ST_NOT_SUPPORTED => si_ok_now = Some(false),
                    _ => {}
                }
            }
        }
        let mut dyn_maps = Vec::new();
        for p in &dyn_ports {
            if let Ok(m) = self.audio_map(t, a::DT_STREAM_PORT_INPUT, *p) { dyn_maps.push((*p, m)); }
        }
        let mut ents = self.ents.lock().unwrap();
        let Some(e) = ents.get_mut(&id) else { return };
        let mut changed = e.rx_state != rx_state || e.stream_info != infos || e.milan != (e.milan || milan);
        e.rx_state = rx_state;
        e.stream_info = infos;
        e.stream_info_ok = si_ok_now;
        e.milan |= milan;
        e.last_poll = Some(Instant::now());
        e.poll_soon = false;
        if let Some(m) = e.model.as_mut() {
            for (p, maps) in dyn_maps {
                let mut next: Vec<(u16, a::Mapping)> = m.in_maps.iter().filter(|(x, _)| *x != p).cloned().collect();
                next.extend(maps.into_iter().map(|x| (p, x)));
                if next != m.in_maps { m.in_maps = next; changed = true; }
            }
        }
        drop(ents);
        if changed { (self.notify)(); }
    }

    fn worker(self: Arc<Self>) {
        self.announce(a::ADP_AVAILABLE);
        let _ = self.link.send(&a::ether(a::MULTICAST, self.mac, &a::build_discover()));
        let (mut last_announce, mut last_discover) = (Instant::now(), Instant::now());
        while !self.stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(50));
            if last_announce.elapsed() > Duration::from_secs(5) { self.announce(a::ADP_AVAILABLE); last_announce = Instant::now(); }
            if last_discover.elapsed() > Duration::from_secs(60) {
                let _ = self.link.send(&a::ether(a::MULTICAST, self.mac, &a::build_discover()));
                last_discover = Instant::now();
            }
            // Devices that stopped announcing themselves have gone.
            let mut gone = Vec::new();
            {
                let mut ents = self.ents.lock().unwrap();
                for e in ents.values_mut() {
                    let valid = Duration::from_secs(2 * e.adp.valid_time.max(1) as u64 + 2);
                    if e.online && e.seen.elapsed() > valid { e.online = false; gone.push(e.model.as_ref().map(|m| m.name.clone()).unwrap_or_else(|| a::fmt_id(e.adp.entity_id))); }
                }
            }
            for n in &gone { (self.log)("warn", format!("AVB device {n} stopped answering")); }
            if !gone.is_empty() { (self.notify)(); }

            // One job per turn: enumerate a new device, or poll one that is due.
            let job = {
                let ents = self.ents.lock().unwrap();
                let ready = |e: &&Ent| e.online && e.adp.caps & a::CAP_ENTITY_NOT_READY == 0;
                let enum_job = ents.values().filter(ready).find(|e| e.need_enum && e.retry_at.map_or(true, |r| Instant::now() >= r)).map(|e| (e.adp.entity_id, 0));
                enum_job.or_else(|| ents.values().filter(ready).filter(|e| e.model.is_some())
                    .find(|e| e.poll_soon || e.last_poll.map_or(true, |p| p.elapsed() >= self.poll_every)).map(|e| (e.adp.entity_id, 1)))
                    .or_else(|| ents.values().filter(ready).filter(|e| e.model.is_some())
                        .find(|e| e.last_name_check.map_or(false, |p| p.elapsed() >= Duration::from_secs(20))).map(|e| (e.adp.entity_id, 2)))
            };
            match job {
                Some((id, 0)) => self.do_enumerate(id),
                Some((id, 1)) => self.poll(id),
                Some((id, 2)) => self.check_name(id),
                _ => {}
            }
        }
    }

    fn do_enumerate(&self, id: u64) {
        let Some(t) = self.target(id) else { return };
        let result = self.enumerate(t);
        let mut ents = self.ents.lock().unwrap();
        let Some(e) = ents.get_mut(&id) else { return };
        let msg;
        match result {
            Ok(m) => {
                msg = Some(("info", format!("AVB device {}{}: {} input and {} output channel(s), {} input and {} output stream(s)",
                    if m.name.is_empty() { a::fmt_id(id) } else { m.name.clone() },
                    if m.model.is_empty() { String::new() } else { format!(" ({}{})", if m.vendor.is_empty() { String::new() } else { format!("{} ", m.vendor) }, m.model) },
                    m.rx.len(), m.tx.len(), m.inputs.len(), m.outputs.len())));
                e.model = Some(m);
                e.need_enum = false;
                e.failures = 0;
                e.error = None;
                e.poll_soon = true;
                e.last_name_check = Some(Instant::now());
            }
            Err(err) => {
                e.failures += 1;
                e.retry_at = Some(Instant::now() + Duration::from_secs((5 * e.failures as u64).min(60)));
                msg = (e.failures == 1).then(|| ("warn", format!("AVB device {}: could not read its channels ({err}); trying again", a::fmt_id(id))));
                e.error = Some(err);
            }
        }
        let register = e.model.is_some() && !e.registered;
        drop(ents);
        if let Some((lvl, m)) = msg { (self.log)(lvl, m); }
        if register {
            // Ask the device to tell us about changes (names, mappings, stream state) as they happen.
            if let Ok(r) = self.aem(t, a::CMD_REGISTER_UNSOLICITED, &[]) {
                if let Some(e) = self.ents.lock().unwrap().get_mut(&id) { e.registered = r.status == a::ST_SUCCESS; }
            }
        }
        (self.notify)();
    }

    /// Devices that don't send unsolicited notifications: notice a new name or group now and then.
    fn check_name(&self, id: u64) {
        let Some(t) = self.target(id) else { return };
        let ed = self.read(t, 0, a::DT_ENTITY, 0).ok().and_then(|d| a::parse_entity(&d));
        let mut ents = self.ents.lock().unwrap();
        let Some(e) = ents.get_mut(&id) else { return };
        e.last_name_check = Some(Instant::now());
        let changed = match (ed, e.model.as_mut()) {
            (Some(ed), Some(m)) if ed.name != m.name || ed.group != m.group => { m.name = ed.name; m.group = ed.group; true }
            _ => false,
        };
        drop(ents);
        if changed { (self.notify)(); }
    }
}

// ---------- building FlowPatch devices from the entity table ----------

const ST_CONNECTED: u16 = 101;
const ST_NO_TALKER: u16 = 102;
const ST_NO_RESERVATION: u16 = 103;
const ST_WAITING: u16 = 104;
const ST_FORMAT: u16 = 105;
const ST_UNMAPPED: u16 = 106;

fn status(code: u16, label: String) -> (u16, StatusInfo) {
    let state = match code { ST_CONNECTED => "ok", ST_NO_RESERVATION | ST_FORMAT => "error", _ => "warn" };
    (code, StatusInfo { label, state })
}

/// Health of a listener stream bound to talker stream (t, uid).
fn stream_status(listener: &Ent, s: u16, talker: Option<&Ent>, uid: u16, flags: u16) -> (u16, StatusInfo) {
    let Some(t) = talker.filter(|t| t.online && t.model.is_some()) else { return status(ST_NO_TALKER, "Talker not found on the network".into()) };
    let (lm, tm) = (listener.model.as_ref().unwrap(), t.model.as_ref().unwrap());
    if let (Some(li), Some(to)) = (lm.inputs.get(s as usize), tm.outputs.get(uid as usize)) {
        let (lf, tf) = (a::decode_format(li.format), a::decode_format(to.format));
        if (lf.kind, lf.channels, lf.rate) != (tf.kind, tf.channels, tf.rate) {
            return status(ST_FORMAT, format!("Stream formats differ: talker {}, listener {}", a::describe_format(to.format), a::describe_format(li.format)));
        }
    }
    let si = listener.stream_info.get(&s);
    if flags & a::ACMP_TALKER_FAILED != 0 || si.map_or(false, |i| i.flags & (a::SI_TALKER_FAILED | a::SI_MSRP_FAILURE_VALID) != 0) {
        let why = si.filter(|i| i.flags & a::SI_MSRP_FAILURE_VALID != 0).map(|i| format!(": {}", a::msrp_failure(i.msrp_failure_code))).unwrap_or_default();
        return status(ST_NO_RESERVATION, format!("No stream reservation{why}"));
    }
    if si.and_then(|i| i.probing).map_or(false, |p| p == 1 || p == 2) { return status(ST_WAITING, "Connecting: waiting for the talker's stream".into()); }
    if flags & a::ACMP_STREAMING_WAIT != 0 { return status(ST_WAITING, "Bound, but set to wait: not streaming yet".into()); }
    status(ST_CONNECTED, "Connected (AVB stream)".into())
}

fn display_names(ents: &HashMap<u64, Ent>) -> HashMap<u64, String> {
    let mut list: Vec<(&u64, &Ent)> = ents.iter().filter(|(_, e)| e.model.is_some()).collect();
    list.sort_by_key(|(id, _)| **id);
    let base: Vec<(u64, String)> = list.iter().map(|(id, e)| {
        let m = e.model.as_ref().unwrap();
        (**id, if !m.name.is_empty() { m.name.clone() } else { format!("{} {:04X}", if m.model.is_empty() { "AVB device" } else { m.model.as_str() }, **id & 0xffff) })
    }).collect();
    let mut count: HashMap<&str, usize> = HashMap::new();
    for (_, n) in &base { *count.entry(n.as_str()).or_default() += 1; }
    base.iter().map(|(id, n)| (*id, if count[n.as_str()] > 1 { format!("{n} ({:04X})", id & 0xffff) } else { n.clone() })).collect()
}

fn build_devices(ents: &HashMap<u64, Ent>) -> Vec<Device> {
    let names = display_names(ents);
    let range = |nums: Vec<u16>| (nums.iter().min().copied(), nums.iter().max().copied());
    let mut out: Vec<Device> = ents.iter().filter_map(|(id, e)| {
        let m = e.model.as_ref()?;
        let name = names[id].clone();
        let tx: Vec<TxCh> = m.tx.iter().enumerate().map(|(i, c)| TxCh { num: i as u16 + 1, name: c.name.clone() }).collect();
        let rx: Vec<RxCh> = m.rx.iter().enumerate().map(|(i, c)| {
            let mut ch = RxCh { num: i as u16 + 1, name: c.name.clone(), tx_device: None, tx_channel: None, status: 0, status_info: crate::protocol::status_info(0) };
            let Some((_, mp)) = m.in_maps.iter().find(|(p, mp)| *p == c.port && mp.cluster_offset == c.offset && mp.cluster_channel == c.ch) else { return ch };
            let Some(&(talker, uid, flags)) = e.rx_state.get(&mp.stream_index) else { return ch };
            let t = ents.get(&talker);
            let tname = names.get(&talker).cloned().unwrap_or_else(|| format!("AVB {}", a::fmt_id(talker)));
            let txc = t.and_then(|t| t.model.as_ref()).and_then(|tm| {
                tm.out_maps.iter().find(|(_, x)| x.stream_index == uid && x.stream_channel == mp.stream_channel)
                    .and_then(|(p, x)| tm.tx.iter().position(|c| c.port == *p && c.offset == x.cluster_offset && c.ch == x.cluster_channel))
                    .map(|ix| tx_name(tm, ix))
            });
            let (code, info) = match &txc {
                Some(_) => stream_status(e, mp.stream_index, t, uid, flags),
                None if t.and_then(|t| t.model.as_ref()).is_some() => status(ST_UNMAPPED, "This stream channel carries no channel on the talker".into()),
                None => status(ST_NO_TALKER, "Talker not found on the network".into()),
            };
            ch.tx_device = Some(tname);
            ch.tx_channel = Some(txc.unwrap_or_else(|| format!("Stream {} · ch {}", uid + 1, mp.stream_channel + 1)));
            ch.status = code;
            ch.status_info = info;
            ch
        }).collect();
        let stream_nums = |maps: &[(u16, a::Mapping)], chans: &[Chan], s: u16| -> Vec<u16> {
            maps.iter().filter(|(_, x)| x.stream_index == s)
                .filter_map(|(p, x)| chans.iter().position(|c| c.port == *p && c.offset == x.cluster_offset && c.ch == x.cluster_channel).map(|i| i as u16 + 1)).collect()
        };
        let inputs = m.inputs.iter().enumerate().map(|(i, s)| {
            let i = i as u16;
            let (first_ch, last_ch) = range(stream_nums(&m.in_maps, &m.rx, i));
            let (talker, talker_stream, st) = match e.rx_state.get(&i) {
                Some(&(tid, uid, flags)) => {
                    let t = ents.get(&tid);
                    let ts = t.and_then(|t| t.model.as_ref()).and_then(|tm| tm.outputs.get(uid as usize)).map(|o| if o.name.is_empty() { format!("Stream {}", uid + 1) } else { o.name.clone() });
                    (Some(names.get(&tid).cloned().unwrap_or_else(|| format!("AVB {}", a::fmt_id(tid)))), ts, stream_status(e, i, t, uid, flags).1)
                }
                None => (None, None, StatusInfo { label: "Not connected".into(), state: "none" }),
            };
            AvbStream { index: i, name: s.name.clone(), format: a::describe_format(s.format), channels: a::decode_format(s.format).channels, first_ch, last_ch, talker, talker_stream, listeners: 0, state: st.state, status: st.label }
        }).collect();
        let outputs = m.outputs.iter().enumerate().map(|(u, s)| {
            let u = u as u16;
            let (first_ch, last_ch) = range(stream_nums(&m.out_maps, &m.tx, u));
            let listeners = ents.values().filter(|l| l.online).flat_map(|l| l.rx_state.values()).filter(|(t, uid, _)| t == id && *uid == u).count() as u16;
            AvbStream { index: u, name: s.name.clone(), format: a::describe_format(s.format), channels: a::decode_format(s.format).channels, first_ch, last_ch, talker: None, talker_stream: None, listeners,
                state: if listeners > 0 { "ok" } else { "none" }, status: if listeners > 0 { format!("{listeners} listener stream(s)") } else { "No listeners".into() } }
        }).collect();
        Some(Device {
            name,
            driver: "avb",
            protocol: "avb",
            ip: String::new(),
            port: 0,
            model: m.model.clone(),
            manufacturer: m.vendor.clone(),
            online: e.online,
            error: e.error.clone().filter(|_| e.need_enum),
            sample_rate: m.sample_rate,
            latency_ms: None,
            encoding: None,
            diag: Some(e.diag.clone()),
            clock: vec![],
            preferred_leader: None,
            tx,
            rx,
            signal: None,
            avb: Some(AvbInfo {
                entity_id: a::fmt_id(*id),
                mac: a::fmt_mac(&e.mac),
                milan: e.milan,
                firmware: m.firmware.clone(),
                serial: m.serial.clone(),
                group: m.group.clone(),
                gptp_grandmaster: a::fmt_eui64(e.adp.gm_id),
                gptp_domain: e.adp.gm_domain,
                inputs,
                outputs,
            }),
        })
    }).collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn tx_name(m: &Model, ix: usize) -> String { m.tx[ix].name.clone() }

impl Driver for AvbDriver {
    fn id(&self) -> &'static str { "avb" }
    fn devices(&self) -> Vec<Device> { build_devices(&self.core.ents.lock().unwrap()) }
    fn owns(&self, name: &str) -> bool { display_names(&self.core.ents.lock().unwrap()).values().any(|n| n == name) }
    fn subscribe(&self, _rx_device: &str, _rx: u16, _tx_device: &str, _tx_channel: &str) -> Result<(), String> { Err(READ_ONLY.into()) }
    fn unsubscribe(&self, _rx_device: &str, _rx: u16) -> Result<(), String> { Err(READ_ONLY.into()) }
    fn rename_device(&self, _old: &str, _new: &str) -> Result<(), String> { Err("Renaming AVB devices comes in a later version of FlowPatch.".into()) }
    fn rename_channel(&self, _device: &str, _side: &str, _num: u16, _name: &str) -> Result<(), String> { Err("Renaming AVB channels comes in a later version of FlowPatch.".into()) }
    fn refresh(&self) {
        for e in self.core.ents.lock().unwrap().values_mut() { e.need_enum = true; e.failures = 0; e.retry_at = None; }
        let _ = self.core.link.send(&a::ether(a::MULTICAST, self.core.mac, &a::build_discover()));
    }
}

/// Adapters that can't carry AVB: VPNs (Tailscale, WireGuard...), virtual machine and container switches, loopback.
#[allow(dead_code)]
fn virtual_adapter(name: &str, ip: std::net::Ipv4Addr) -> bool {
    let n = name.to_ascii_lowercase();
    let o = ip.octets();
    (o[0] == 100 && o[1] & 0xc0 == 64) // 100.64.0.0/10, carrier-grade NAT: Tailscale
        || ["tailscale", "vethernet", "virtual", "vmware", "virtualbox", "hyper-v", "docker", "wsl", "vpn", "wireguard", "zerotier", "loopback"].iter().any(|k| n.contains(k))
        || ["tun", "tap", "wg", "zt", "veth", "virbr", "br-", "utun", "vmnet", "vboxnet"].iter().any(|k| n.starts_with(k) && n.len() > k.len())
        || n == "lo"
}
#[allow(dead_code)]
fn wireless(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.contains("wi-fi") || n.contains("wifi") || n.contains("wlan") || n.contains("wireless") || n.starts_with("wl")
}

// ---------- raw Ethernet through Npcap / libpcap, loaded at run time ----------
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod pcap {
    use super::Link;
    use libloading::Library;
    use std::ffi::{c_char, c_int, c_uint, c_void, CStr, CString};
    use std::net::Ipv4Addr;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    #[repr(C)]
    struct PcapIf { next: *mut PcapIf, name: *mut c_char, description: *mut c_char, addresses: *mut PcapAddr, flags: c_uint }
    #[repr(C)]
    struct PcapAddr { next: *mut PcapAddr, addr: *const u8, netmask: *const u8, broadaddr: *const u8, dstaddr: *const u8 }
    #[repr(C)]
    struct BpfProgram { len: c_uint, insns: *mut c_void }
    /// struct pcap_pkthdr: a struct timeval, then caplen and len. Windows' timeval holds two 32-bit longs.
    #[cfg(windows)]
    #[repr(C)]
    struct PktHdr { sec: i32, usec: i32, caplen: u32, len: u32 }
    #[cfg(not(windows))]
    #[repr(C)]
    struct PktHdr { sec: isize, usec: isize, caplen: u32, len: u32 }

    type FindAllDevs = unsafe extern "C" fn(*mut *mut PcapIf, *mut c_char) -> c_int;
    type FreeAllDevs = unsafe extern "C" fn(*mut PcapIf);
    type OpenLive = unsafe extern "C" fn(*const c_char, c_int, c_int, c_int, *mut c_char) -> *mut c_void;
    type Compile = unsafe extern "C" fn(*mut c_void, *mut BpfProgram, *const c_char, c_int, c_uint) -> c_int;
    type SetFilter = unsafe extern "C" fn(*mut c_void, *mut BpfProgram) -> c_int;
    type FreeCode = unsafe extern "C" fn(*mut BpfProgram);
    type NextEx = unsafe extern "C" fn(*mut c_void, *mut *mut PktHdr, *mut *const u8) -> c_int;
    type SendPacket = unsafe extern "C" fn(*mut c_void, *const u8, c_int) -> c_int;
    type Close = unsafe extern "C" fn(*mut c_void);
    type GetErr = unsafe extern "C" fn(*mut c_void) -> *mut c_char;

    struct Lib {
        findalldevs: FindAllDevs,
        freealldevs: FreeAllDevs,
        open_live: OpenLive,
        compile: Compile,
        setfilter: SetFilter,
        freecode: FreeCode,
        next_ex: NextEx,
        sendpacket: SendPacket,
        close: Close,
        geterr: GetErr,
        _lib: Library,
    }

    #[cfg(windows)]
    fn open_library() -> Result<Library, String> {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let npcap = format!("{root}\\System32\\Npcap\\wpcap.dll");
        const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008; // find Packet.dll next to wpcap.dll
        unsafe {
            libloading::os::windows::Library::load_with_flags(&npcap, LOAD_WITH_ALTERED_SEARCH_PATH).map(Library::from)
                .or_else(|_| Library::new("wpcap.dll"))
                .map_err(|_| "Npcap is not installed. AVB needs it to read and send network frames: install it from https://npcap.com, then restart FlowPatch.".to_string())
        }
    }

    #[cfg(not(windows))]
    fn open_library() -> Result<Library, String> {
        #[cfg(target_os = "macos")]
        const NAMES: [&str; 3] = ["/usr/lib/libpcap.A.dylib", "libpcap.A.dylib", "libpcap.dylib"];
        #[cfg(not(target_os = "macos"))]
        const NAMES: [&str; 3] = ["libpcap.so.1", "libpcap.so.0.8", "libpcap.so"];
        for n in NAMES {
            if let Ok(l) = unsafe { Library::new(n) } { return Ok(l); }
        }
        Err("libpcap is not installed. AVB needs it to read and send network frames: install it (for example: sudo apt install libpcap0.8), then restart FlowPatch.".into())
    }

    unsafe fn sym<T: Copy>(lib: &Library, name: &[u8]) -> Result<T, String> {
        lib.get::<T>(name).map(|s| *s).map_err(|e| format!("The installed libpcap has no {}: {e}", String::from_utf8_lossy(&name[..name.len() - 1])))
    }

    fn load() -> Result<Lib, String> {
        let lib = open_library()?;
        unsafe {
            let findalldevs = sym(&lib, b"pcap_findalldevs\0")?;
            let freealldevs = sym(&lib, b"pcap_freealldevs\0")?;
            let open_live = sym(&lib, b"pcap_open_live\0")?;
            let compile = sym(&lib, b"pcap_compile\0")?;
            let setfilter = sym(&lib, b"pcap_setfilter\0")?;
            let freecode = sym(&lib, b"pcap_freecode\0")?;
            let next_ex = sym(&lib, b"pcap_next_ex\0")?;
            let sendpacket = sym(&lib, b"pcap_sendpacket\0")?;
            let close = sym(&lib, b"pcap_close\0")?;
            let geterr = sym(&lib, b"pcap_geterr\0")?;
            Ok(Lib { findalldevs, freealldevs, open_live, compile, setfilter, freecode, next_ex, sendpacket, close, geterr, _lib: lib })
        }
    }

    fn cstr(p: *const c_char) -> String { if p.is_null() { String::new() } else { unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned() } }

    /// IPv4 address in a sockaddr (BSD's sockaddr starts with a length byte, then the family).
    unsafe fn ipv4_of(sa: *const u8) -> Option<Ipv4Addr> {
        if sa.is_null() { return None; }
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
        let fam = *sa.add(1) as u16;
        #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "freebsd")))]
        let fam = u16::from_ne_bytes([*sa, *sa.add(1)]);
        (fam == 2).then(|| Ipv4Addr::new(*sa.add(4), *sa.add(5), *sa.add(6), *sa.add(7)))
    }

    /// The pcap device that has this IPv4 address: (pcap name, description).
    fn find_device(lib: &Lib, ip: Ipv4Addr) -> Result<(String, String), String> {
        let mut err = [0 as c_char; 512];
        let mut list: *mut PcapIf = std::ptr::null_mut();
        if unsafe { (lib.findalldevs)(&mut list, err.as_mut_ptr()) } != 0 { return Err(format!("Could not list network adapters: {}", cstr(err.as_ptr()))); }
        let mut found = None;
        let mut d = list;
        while !d.is_null() && found.is_none() {
            let dev = unsafe { &*d };
            let mut ad = dev.addresses;
            while !ad.is_null() {
                let a = unsafe { &*ad };
                if unsafe { ipv4_of(a.addr) } == Some(ip) { found = Some((cstr(dev.name), cstr(dev.description))); break; }
                ad = a.next;
            }
            d = dev.next;
        }
        if !list.is_null() { unsafe { (lib.freealldevs)(list) }; }
        found.ok_or_else(|| format!("No capture adapter has the address {ip}. On Windows, reinstall Npcap and make sure the adapter is included."))
    }

    fn permission_hint(e: &str) -> String {
        let l = e.to_ascii_lowercase();
        if !(l.contains("permission") || l.contains("not permitted") || l.contains("access is denied") || l.contains("denied")) { return e.to_string(); }
        #[cfg(target_os = "macos")]
        return format!("{e}. FlowPatch needs access to /dev/bpf*: install Wireshark's ChmodBPF, or see docs/PLATFORMS.md.");
        #[cfg(windows)]
        return format!("{e}. Npcap may be limited to administrators: reinstall it without \"Restrict Npcap driver's access to Administrators only\".");
        #[cfg(all(unix, not(target_os = "macos")))]
        return format!("{e}. Give FlowPatch raw network access: sudo setcap cap_net_raw,cap_net_admin,cap_net_bind_service=+ep \"$(command -v flowpatch)\"");
    }

    pub struct PcapLink {
        lib: Lib,
        cap: Mutex<*mut c_void>,
        snd: Mutex<*mut c_void>,
        mac: [u8; 6],
        name: String,
    }
    // The handles are only used under their mutexes: one thread reads, others send through the second handle.
    unsafe impl Send for PcapLink {}
    unsafe impl Sync for PcapLink {}

    fn open(lib: &Lib, dev: &CStr, filter: Option<&str>) -> Result<*mut c_void, String> {
        let mut err = [0 as c_char; 512];
        let h = unsafe { (lib.open_live)(dev.as_ptr(), 2048, 1, 100, err.as_mut_ptr()) };
        if h.is_null() { return Err(permission_hint(&cstr(err.as_ptr()))); }
        if let Some(f) = filter {
            let fc = CString::new(f).unwrap();
            let mut prog = BpfProgram { len: 0, insns: std::ptr::null_mut() };
            let ok = unsafe { (lib.compile)(h, &mut prog, fc.as_ptr(), 1, 0xffff_ffff) == 0 && (lib.setfilter)(h, &mut prog) == 0 };
            if !prog.insns.is_null() { unsafe { (lib.freecode)(&mut prog) }; }
            if !ok {
                let e = cstr(unsafe { (lib.geterr)(h) });
                unsafe { (lib.close)(h) };
                return Err(format!("Could not set the AVB capture filter: {e}"));
            }
        }
        Ok(h)
    }

    impl PcapLink {
        /// The adapter FlowPatch uses for Dante (Network settings), or the first one with an IPv4 address.
        pub fn open(iface: Option<String>) -> Result<PcapLink, String> {
            let lib = load()?;
            let mut cands = crate::mdns::ipv4_ifaces(iface.as_deref());
            if cands.is_empty() { return Err(format!("No network interface{} with an IPv4 address", iface.map(|i| format!(" {i}")).unwrap_or_default())); }
            // AVB needs a wired adapter: VPNs and virtual switches carry no AVB, and Wi-Fi can't do it.
            // (Link-local addresses are fine: a network card used only for AV often has one.)
            cands.sort_by_key(|(n, ip)| (super::virtual_adapter(n, *ip), super::wireless(n)));
            let (ifname, ip) = cands[0].clone();
            let (dev, _desc) = find_device(&lib, ip)?;
            let mac = crate::dante_settings::host_mac_for(ip).ok_or_else(|| format!("Could not read the network (MAC) address of {ifname}"))?;
            Self::open_device(lib, &dev, mac, format!("{ifname} ({ip}, {})", crate::avdecc::fmt_mac(&mac)))
        }

        fn open_device(lib: Lib, dev: &str, mac: [u8; 6], name: String) -> Result<PcapLink, String> {
            let cdev = CString::new(dev).map_err(|_| "bad adapter name".to_string())?;
            let cap = open(&lib, &cdev, Some("ether proto 0x22f0 or (vlan and ether proto 0x22f0)"))?;
            let snd = match open(&lib, &cdev, None) { Ok(h) => h, Err(e) => { unsafe { (lib.close)(cap) }; return Err(e); } };
            Ok(PcapLink { lib, cap: Mutex::new(cap), snd: Mutex::new(snd), mac, name })
        }

        /// For tests: a named pcap device (e.g. Linux "lo") with a chosen source MAC.
        #[allow(dead_code)]
        pub fn open_named(dev: &str, mac: [u8; 6]) -> Result<PcapLink, String> { Self::open_device(load()?, dev, mac, dev.to_string()) }
    }

    impl Link for PcapLink {
        fn send(&self, frame: &[u8]) -> Result<(), String> {
            let h = self.snd.lock().unwrap();
            if unsafe { (self.lib.sendpacket)(*h, frame.as_ptr(), frame.len() as c_int) } != 0 { return Err(format!("Send failed: {}", cstr(unsafe { (self.lib.geterr)(*h) }))); }
            Ok(())
        }
        fn recv(&self, timeout: Duration) -> Option<Vec<u8>> {
            let h = self.cap.lock().unwrap();
            let end = Instant::now() + timeout;
            loop {
                let mut hdr: *mut PktHdr = std::ptr::null_mut();
                let mut data: *const u8 = std::ptr::null();
                let r = unsafe { (self.lib.next_ex)(*h, &mut hdr, &mut data) };
                if r == 1 && !hdr.is_null() && !data.is_null() {
                    let n = unsafe { (*hdr).caplen } as usize;
                    return Some(unsafe { std::slice::from_raw_parts(data, n) }.to_vec());
                }
                if r < 0 { std::thread::sleep(Duration::from_millis(100)); return None; }
                if Instant::now() >= end { return None; }
            }
        }
        fn mac(&self) -> [u8; 6] { self.mac }
        fn name(&self) -> String { self.name.clone() }
    }

    impl Drop for PcapLink {
        fn drop(&mut self) {
            unsafe {
                (self.lib.close)(*self.cap.lock().unwrap());
                (self.lib.close)(*self.snd.lock().unwrap());
            }
        }
    }
}

// ---------- tests: a controller and simulated AVB entities on an in-memory network ----------
#[cfg(test)]
pub mod mem {
    use super::Link;
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    /// A switch that floods every frame to every other port (the controller filters by destination).
    #[derive(Default)]
    pub struct Bus { ports: Mutex<Vec<(usize, mpsc::Sender<Vec<u8>>)>> }
    pub struct Port { bus: Arc<Bus>, id: usize, rx: Mutex<mpsc::Receiver<Vec<u8>>>, mac: [u8; 6] }

    impl Bus {
        pub fn new() -> Arc<Bus> { Arc::new(Bus::default()) }
        pub fn port(self: &Arc<Self>, mac: [u8; 6]) -> Arc<Port> {
            let (tx, rx) = mpsc::channel();
            let mut p = self.ports.lock().unwrap();
            let id = p.len();
            p.push((id, tx));
            Arc::new(Port { bus: self.clone(), id, rx: Mutex::new(rx), mac })
        }
    }

    impl Link for Port {
        fn send(&self, frame: &[u8]) -> Result<(), String> {
            for (id, tx) in self.bus.ports.lock().unwrap().iter() { if *id != self.id { let _ = tx.send(frame.to_vec()); } }
            Ok(())
        }
        fn recv(&self, timeout: Duration) -> Option<Vec<u8>> { self.rx.lock().unwrap().recv_timeout(timeout).ok() }
        fn mac(&self) -> [u8; 6] { self.mac }
        fn name(&self) -> String { "memory bus".into() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::avdecc::build;
    use std::sync::atomic::AtomicU8;

    /// A minimal AVDECC entity: answers ADP discovery, READ_DESCRIPTOR, GET_AUDIO_MAP, GET_STREAM_INFO and
    /// ACMP GET_RX_STATE from a fixed model.
    struct Fake {
        id: u64,
        link: Arc<dyn Link>,
        descs: HashMap<(u16, u16), Vec<u8>>,
        dynamic: HashMap<u16, Vec<a::Mapping>>,
        bound: Mutex<HashMap<u16, (u64, u16)>>,
        info_flags: AtomicU32,
        failure: AtomicU8,
        talkers: u16,
        listeners: u16,
        stop: AtomicBool,
    }

    impl Fake {
        fn adp(&self, msg_type: u8) -> Vec<u8> {
            a::ether(a::MULTICAST, self.link.mac(), &a::build_adp(&a::Adp { msg_type, valid_time: 5, entity_id: self.id, caps: a::CAP_AEM_SUPPORTED, talker_sources: self.talkers, listener_sinks: self.listeners, gm_id: 0x02fb_00ff_fe00_00ff, available_index: 1, ..Default::default() }))
        }
        fn run(self: Arc<Self>) {
            let _ = self.link.send(&self.adp(a::ADP_AVAILABLE));
            let mut last = Instant::now();
            while !self.stop.load(Ordering::Relaxed) {
                if last.elapsed() > Duration::from_secs(2) { let _ = self.link.send(&self.adp(a::ADP_AVAILABLE)); last = Instant::now(); }
                let Some(buf) = self.link.recv(Duration::from_millis(50)) else { continue };
                let Some(f) = a::parse_ether(&buf) else { continue };
                match f.pdu[0] {
                    a::SUB_ADP => if a::parse_adp(f.pdu).map(|x| x.msg_type) == Some(a::ADP_DISCOVER) { let _ = self.link.send(&self.adp(a::ADP_AVAILABLE)); },
                    a::SUB_AECP => if let Some(m) = a::parse_aem(f.pdu) {
                        if m.msg_type != a::AECP_AEM_COMMAND || m.target != self.id || f.dst != self.link.mac() { continue; }
                        let p = &m.payload;
                        let (st, payload) = match m.cmd {
                            a::CMD_READ_DESCRIPTOR => {
                                let (dt, ix) = (a::be16(p, 4), a::be16(p, 6));
                                match self.descs.get(&(dt, ix)) { Some(d) => (0, build::read_response(0, d)), None => (2, p.clone()) }
                            }
                            a::CMD_GET_AUDIO_MAP => match self.dynamic.get(&a::be16(p, 2)) {
                                Some(m) => (0, build::get_audio_map_response(a::DT_STREAM_PORT_INPUT, a::be16(p, 2), 0, 1, m)),
                                None => (2, p.clone()),
                            },
                            a::CMD_GET_STREAM_INFO => (0, build::stream_info(a::be16(p, 0), a::be16(p, 2), &a::StreamInfo { flags: self.info_flags.load(Ordering::Relaxed), msrp_failure_code: self.failure.load(Ordering::Relaxed), probing: Some(3), ..Default::default() })),
                            a::CMD_REGISTER_UNSOLICITED => (0, vec![]),
                            _ => (1, p.clone()),
                        };
                        let r = a::build_aem(a::AECP_AEM_RESPONSE, st, self.id, m.controller, m.seq, m.cmd, false, &payload);
                        let _ = self.link.send(&a::ether(f.src, self.link.mac(), &r));
                    },
                    a::SUB_ACMP => if let Some(m) = a::parse_acmp(f.pdu) {
                        if m.msg_type != a::ACMP_GET_RX_STATE_COMMAND || m.listener != self.id { continue; }
                        let b = self.bound.lock().unwrap().get(&m.listener_uid).copied();
                        let r = a::Acmp { msg_type: a::ACMP_GET_RX_STATE_RESPONSE, talker: b.map_or(0, |x| x.0), talker_uid: b.map_or(0, |x| x.1), connection_count: b.is_some() as u16, ..m };
                        let _ = self.link.send(&a::ether(a::MULTICAST, self.link.mac(), &a::build_acmp(&r)));
                    },
                    _ => {}
                }
            }
        }
    }

    const AAF8: u64 = 0x0205_0220_0200_6000;

    /// "STAGEBOX": one 8-channel output stream, channels Mic 1..8 with a static map; vendor and model strings.
    fn stagebox(link: Arc<dyn Link>) -> Fake {
        let mut d = HashMap::new();
        let e = a::EntityDesc { entity_id: 0x10, name: "STAGEBOX".into(), vendor_ref: 0, model_ref: 1, firmware: "2.1".into(), configurations: 1, ..Default::default() };
        d.insert((a::DT_ENTITY, 0), build::entity(&e, 1, 0));
        d.insert((a::DT_CONFIGURATION, 0), build::configuration(0, "Default", &[(a::DT_AUDIO_UNIT, 1), (a::DT_STREAM_OUTPUT, 1), (a::DT_LOCALE, 1), (a::DT_STRINGS, 1), (a::DT_STREAM_PORT_OUTPUT, 1), (a::DT_AUDIO_CLUSTER, 8), (a::DT_AUDIO_MAP, 1)]));
        d.insert((a::DT_LOCALE, 0), build::locale(0, "en-US", 1, 0));
        d.insert((a::DT_STRINGS, 0), build::strings(0, &["Acme Audio", "Stagebox 8"]));
        d.insert((a::DT_AUDIO_UNIT, 0), build::audio_unit(0, &a::AudioUnitDesc { name: "Unit".into(), stream_in_ports: (0, 0), stream_out_ports: (1, 0), sample_rate: 48000 }));
        d.insert((a::DT_STREAM_OUTPUT, 0), build::stream(a::DT_STREAM_OUTPUT, 0, &a::StreamDesc { name: "Mic 1-8".into(), format: AAF8 }));
        d.insert((a::DT_STREAM_PORT_OUTPUT, 0), build::stream_port(a::DT_STREAM_PORT_OUTPUT, 0, &a::StreamPortDesc { clusters: (8, 0), maps: (1, 0) }));
        for k in 0..8u16 { d.insert((a::DT_AUDIO_CLUSTER, k), build::cluster(k, &a::ClusterDesc { name: format!("Mic {}", k + 1), channels: 1 })); }
        let maps: Vec<a::Mapping> = (0..8).map(|k| a::Mapping { stream_index: 0, stream_channel: k, cluster_offset: k, cluster_channel: 0 }).collect();
        d.insert((a::DT_AUDIO_MAP, 0), build::audio_map(0, &maps));
        Fake { id: 0x10, link, descs: d, dynamic: HashMap::new(), bound: Mutex::new(HashMap::new()), info_flags: AtomicU32::new(0), failure: AtomicU8::new(0), talkers: 1, listeners: 0, stop: AtomicBool::new(false) }
    }

    /// "AMP": one 8-channel input stream feeding 4 channels through dynamic mappings (stream ch 1, 2, 5, 6).
    fn amp(link: Arc<dyn Link>) -> Fake {
        let mut d = HashMap::new();
        let e = a::EntityDesc { entity_id: 0x20, name: "AMP".into(), vendor_ref: 0xffff, model_ref: 0xffff, configurations: 1, ..Default::default() };
        d.insert((a::DT_ENTITY, 0), build::entity(&e, 0, 1));
        d.insert((a::DT_CONFIGURATION, 0), build::configuration(0, "Default", &[(a::DT_AUDIO_UNIT, 1), (a::DT_STREAM_INPUT, 1), (a::DT_STREAM_PORT_INPUT, 1), (a::DT_AUDIO_CLUSTER, 4)]));
        d.insert((a::DT_AUDIO_UNIT, 0), build::audio_unit(0, &a::AudioUnitDesc { name: "Unit".into(), stream_in_ports: (1, 0), stream_out_ports: (0, 0), sample_rate: 48000 }));
        d.insert((a::DT_STREAM_INPUT, 0), build::stream(a::DT_STREAM_INPUT, 0, &a::StreamDesc { name: "Amp in".into(), format: AAF8 }));
        d.insert((a::DT_STREAM_PORT_INPUT, 0), build::stream_port(a::DT_STREAM_PORT_INPUT, 0, &a::StreamPortDesc { clusters: (4, 0), maps: (0, 0) }));
        for (k, n) in ["Amp A", "Amp B", "Amp C", "Amp D"].iter().enumerate() { d.insert((a::DT_AUDIO_CLUSTER, k as u16), build::cluster(k as u16, &a::ClusterDesc { name: n.to_string(), channels: 1 })); }
        let dynamic = HashMap::from([(0u16, [(0, 0), (1, 1), (4, 2), (5, 3)].iter().map(|&(s, c)| a::Mapping { stream_index: 0, stream_channel: s, cluster_offset: c, cluster_channel: 0 }).collect())]);
        Fake { id: 0x20, link, descs: d, dynamic, bound: Mutex::new(HashMap::from([(0, (0x10, 0))])), info_flags: AtomicU32::new(0), failure: AtomicU8::new(0), talkers: 0, listeners: 1, stop: AtomicBool::new(false) }
    }

    fn wait_for(drv: &AvbDriver, what: &str, ok: impl Fn(&[Device]) -> bool) -> Vec<Device> {
        let end = Instant::now() + Duration::from_secs(8);
        loop {
            let d = drv.devices();
            if ok(&d) { return d; }
            assert!(Instant::now() < end, "timed out waiting for {what}: {d:#?}");
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn run_on(bus: &Arc<mem::Bus>, f: impl FnOnce(Arc<dyn Link>) -> Fake, mac: [u8; 6]) -> Arc<Fake> {
        let fake = Arc::new(f(bus.port(mac)));
        let r = fake.clone();
        thread::spawn(move || r.run());
        fake
    }

    #[test]
    fn discovers_devices_channels_and_routes() {
        let bus = mem::Bus::new();
        let sb = run_on(&bus, stagebox, [2, 0, 0, 0, 0, 0x10]);
        let amp = run_on(&bus, amp, [2, 0, 0, 0, 0, 0x20]);
        let drv = AvbDriver::with_link(bus.port([2, 0, 0, 0, 0, 1]), Arc::new(|| {}), Arc::new(|_, _| {}), Arc::new(Diag::default()), Duration::from_millis(200));

        let devs = wait_for(&drv, "both devices with routes", |d| d.len() == 2 && d.iter().any(|x| x.name == "AMP" && x.rx[0].status == ST_CONNECTED));
        let s = devs.iter().find(|d| d.name == "STAGEBOX").unwrap();
        assert_eq!((s.protocol, s.driver, s.manufacturer.as_str(), s.model.as_str(), s.sample_rate), ("avb", "avb", "Acme Audio", "Stagebox 8", Some(48000)));
        assert_eq!(s.tx.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), (1..=8).map(|k| format!("Mic {k}")).collect::<Vec<_>>());
        let am = devs.iter().find(|d| d.name == "AMP").unwrap();
        let routes: Vec<(String, String)> = am.rx.iter().map(|c| (c.name.clone(), c.tx_channel.clone().unwrap_or_default())).collect();
        assert_eq!(routes, [("Amp A", "Mic 1"), ("Amp B", "Mic 2"), ("Amp C", "Mic 5"), ("Amp D", "Mic 6")].map(|(a, b)| (a.to_string(), b.to_string())));
        assert!(am.rx.iter().all(|c| c.tx_device.as_deref() == Some("STAGEBOX") && c.status_info.state == "ok"));
        let info = am.avb.as_ref().unwrap();
        assert_eq!((info.inputs[0].talker.as_deref(), info.inputs[0].talker_stream.as_deref(), info.inputs[0].first_ch, info.inputs[0].last_ch), (Some("STAGEBOX"), Some("Mic 1-8"), Some(1), Some(4)));
        assert!(info.milan);
        assert_eq!(info.gptp_grandmaster, "02:fb:00:ff:fe:00:00:ff");
        assert_eq!(s.avb.as_ref().unwrap().outputs[0].listeners, 1);
        assert!(drv.subscribe("AMP", 1, "STAGEBOX", "Mic 3").is_err(), "read-only");

        // A failed stream reservation shows on the wires, with the reason.
        amp.info_flags.store(a::SI_MSRP_FAILURE_VALID, Ordering::Relaxed);
        amp.failure.store(8, Ordering::Relaxed);
        let devs = wait_for(&drv, "reservation failure", |d| d.iter().any(|x| x.name == "AMP" && x.rx[0].status == ST_NO_RESERVATION));
        assert!(devs.iter().find(|d| d.name == "AMP").unwrap().rx[0].status_info.label.contains("not AVB-capable"));
        amp.info_flags.store(0, Ordering::Relaxed);

        // The talker leaves: its listener's wires stay, marked as not found.
        sb.stop.store(true, Ordering::Relaxed);
        let _ = sb.link.send(&sb.adp(a::ADP_DEPARTING));
        let devs = wait_for(&drv, "talker gone", |d| d.iter().any(|x| x.name == "AMP" && x.rx[0].status == ST_NO_TALKER));
        assert!(!devs.iter().find(|d| d.name == "STAGEBOX").unwrap().online);
        amp.stop.store(true, Ordering::Relaxed);
    }

    #[test]
    fn wired_adapters_come_first() {
        use std::net::Ipv4Addr;
        let mut c = vec![("Tailscale", Ipv4Addr::new(100, 81, 1, 2)), ("Wi-Fi", Ipv4Addr::new(192, 168, 1, 9)), ("vEthernet (WSL)", Ipv4Addr::new(172, 25, 1, 1)),
            ("Ethernet 2", Ipv4Addr::new(169, 254, 10, 5)), ("Ethernet", Ipv4Addr::new(192, 168, 1, 65))];
        c.sort_by_key(|(n, ip)| (virtual_adapter(n, *ip), wireless(n)));
        assert_eq!(c.iter().map(|x| x.0).collect::<Vec<_>>(), ["Ethernet 2", "Ethernet", "Wi-Fi", "Tailscale", "vEthernet (WSL)"]);
        for n in ["lo", "docker0", "tun0", "wg0", "virbr0", "veth12ab"] { assert!(virtual_adapter(n, Ipv4Addr::new(10, 0, 0, 1)), "{n}"); }
        for n in ["eth0", "enp3s0", "en0", "Ethernet", "Local Area Connection", "wlan0"] { assert!(!virtual_adapter(n, Ipv4Addr::new(10, 0, 0, 1)), "{n}"); }
        assert!(wireless("wlp2s0") && !wireless("enp3s0"));
    }

    #[test]
    fn duplicate_and_empty_names_are_made_unique() {
        let mut ents = HashMap::new();
        for (id, n) in [(0x1111u64, "BOX"), (0x2222, "BOX"), (0x3333, "")] {
            let mut e = Ent::new(a::Adp { entity_id: id, ..Default::default() }, [0; 6]);
            e.model = Some(Model { name: n.into(), model: "Speaker".into(), ..Default::default() });
            ents.insert(id, e);
        }
        let mut names: Vec<String> = display_names(&ents).into_values().collect();
        names.sort();
        assert_eq!(names, ["BOX (1111)", "BOX (2222)", "Speaker 3333"]);
    }

    /// Real libpcap on Linux's loopback interface: needs CAP_NET_RAW, so CI runs it on its own.
    #[test]
    #[ignore]
    #[cfg(target_os = "linux")]
    fn pcap_loopback() {
        let link = |mac| -> Arc<dyn Link> { Arc::new(pcap::PcapLink::open_named("lo", mac).expect("open lo")) };
        let sb = Arc::new(stagebox(link([2, 0, 0, 0, 0, 0x10])));
        let amp = Arc::new(amp(link([2, 0, 0, 0, 0, 0x20])));
        for f in [sb.clone(), amp.clone()] { thread::spawn(move || f.run()); }
        let drv = AvbDriver::with_link(link([2, 0, 0, 0, 0, 1]), Arc::new(|| {}), Arc::new(|_, _| {}), Arc::new(Diag::default()), Duration::from_millis(200));
        let devs = wait_for(&drv, "devices over pcap", |d| d.len() == 2 && d.iter().any(|x| x.name == "AMP" && x.rx[3].tx_channel.as_deref() == Some("Mic 6")));
        assert_eq!(devs.iter().find(|d| d.name == "STAGEBOX").unwrap().tx.len(), 8);
        sb.stop.store(true, Ordering::Relaxed);
        amp.stop.store(true, Ordering::Relaxed);
    }
}
