//! Virtual Dante and AVB devices so the controller can be used and demoed without hardware.

use crate::driver::{Driver, Log, Lookup, Notify};
use crate::model::{AvbInfo, AvbStream, ChSignal, ClockInfo, ClockLeader, Device, RxCh, SimSignal, TxCh};
use crate::protocol::status_info;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

const PRESETS: [(&str, &str, u16, u16, &str, &str); 6] = [
    ("STAGEBOX-A", "Virtual Stagebox 32x16", 32, 16, "Mic", "Out"),
    ("FOH-CONSOLE", "Virtual Mixing Console", 24, 32, "Mix", "In"),
    ("DSP-CORE", "Virtual DSP 16x16", 16, 16, "Zone", "Src"),
    ("AMP-RACK-1", "Virtual 8ch Amplifier", 0, 8, "", "Amp"),
    ("RECORDER-PC", "Virtual Soundcard", 16, 32, "Play", "Rec"),
    ("WALLPLATE-LOBBY", "Virtual 2x2 Wallplate", 2, 2, "Line", "Spk"),
];

/// Simulated AVB (Milan) devices: name, model, input streams and output streams, each with its channels.
/// Every stream is AAF, 8 channels, 48 kHz; a device may use only some of a stream's channels (the amplifier).
type Streams = &'static [(&'static str, &'static [&'static str])];
const AVB_PRESETS: [(&str, &str, Streams, Streams); 3] = [
    ("AVB-STAGEBOX", "Virtual Milan Stagebox 16x8",
        &[("Monitor mix", &["Mon 1", "Mon 2", "Mon 3", "Mon 4", "Mon 5", "Mon 6", "Mon 7", "Mon 8"])],
        &[("Mic 1-8", &["Mic 1", "Mic 2", "Mic 3", "Mic 4", "Mic 5", "Mic 6", "Mic 7", "Mic 8"]),
          ("Mic 9-16", &["Mic 9", "Mic 10", "Mic 11", "Mic 12", "Mic 13", "Mic 14", "Mic 15", "Mic 16"])]),
    ("AVB-CONSOLE", "Virtual Milan Console",
        &[("Stage 1-8", &["Ch 1", "Ch 2", "Ch 3", "Ch 4", "Ch 5", "Ch 6", "Ch 7", "Ch 8"]),
          ("Stage 9-16", &["Ch 9", "Ch 10", "Ch 11", "Ch 12", "Ch 13", "Ch 14", "Ch 15", "Ch 16"])],
        &[("Mains + aux", &["Main L", "Main R", "Aux 1", "Aux 2", "Aux 3", "Aux 4", "Aux 5", "Aux 6"])]),
    ("AVB-AMP", "Virtual Milan Amplifier 4ch",
        &[("Amp feed", &["Amp A", "Amp B", "Amp C", "Amp D"])],
        &[]),
];
const AVB_FORMAT: &str = "AAF · 8 ch · 48 kHz · 32-bit";
const AVB_GM: &str = "02:fb:00:ff:fe:00:00:ff";

fn avb_preset(name: &str) -> Option<&'static (&'static str, &'static str, Streams, Streams)> { AVB_PRESETS.iter().find(|p| p.0 == name) }
fn is_avb(d: &Device) -> bool { d.protocol == "avb" }

struct Inner {
    devs: Mutex<Vec<Device>>,
    notify: Notify,
    log: Log,
    /// Lookup of devices owned by *other* drivers (never called with our own lock held on them).
    external: OnceLock<Lookup>,
}

pub struct SimDriver {
    inner: Arc<Inner>,
}

fn rx(num: u16, name: String) -> RxCh {
    RxCh { num, name, tx_device: None, tx_channel: None, status: 0, status_info: status_info(0) }
}

impl SimDriver {
    pub fn new(notify: Notify, log: Log) -> Self {
        let mut devs: Vec<Device> = PRESETS.iter().enumerate().map(|(i, (name, model, ntx, nrx, tp, rp))| Device {
            name: name.to_string(),
            driver: "sim",
            protocol: "dante",
            avb: None,
            ip: format!("10.0.0.{}", 21 + i),
            port: 4440,
            model: model.to_string(),
            manufacturer: "Simulator".into(),
            online: true,
            error: None,
            sample_rate: Some(48000),
            latency_ms: Some(1.0),
            encoding: Some(24),
            diag: None,
            clock: vec![],
            preferred_leader: Some(*name == "FOH-CONSOLE"),
            tx: (1..=*ntx).map(|k| TxCh { num: k, name: format!("{tp} {k}") }).collect(),
            rx: (1..=*nrx).map(|k| rx(k, format!("{rp} {k}"))).collect(),
            signal: Some(SimSignal { kind: "auto".into(), level: -18.0, ch: Default::default() }),
        }).collect();
        devs.extend(AVB_PRESETS.iter().map(|(name, model, ins, outs)| Device {
            name: name.to_string(),
            driver: "sim",
            protocol: "avb",
            ip: String::new(),
            port: 0,
            model: model.to_string(),
            manufacturer: "Simulator".into(),
            online: true,
            error: None,
            sample_rate: Some(48000),
            latency_ms: None,
            encoding: None,
            diag: None,
            clock: vec![],
            preferred_leader: None,
            tx: outs.iter().flat_map(|(_, c)| c.iter()).enumerate().map(|(k, n)| TxCh { num: k as u16 + 1, name: n.to_string() }).collect(),
            rx: ins.iter().flat_map(|(_, c)| c.iter()).enumerate().map(|(k, n)| rx(k as u16 + 1, n.to_string())).collect(),
            signal: None,
            avb: None, // filled in by devices()
        }));
        let mut seed = |rxd: &str, n: u16, txd: &str, txc: String| {
            let d = devs.iter_mut().find(|d| d.name == rxd).unwrap();
            let c = &mut d.rx[(n - 1) as usize];
            c.tx_device = Some(txd.into());
            c.tx_channel = Some(txc);
            c.status = 9;
            c.status_info = status_info(9);
        };
        for k in 1..=16 { seed("FOH-CONSOLE", k, "STAGEBOX-A", format!("Mic {k}")); }
        seed("AMP-RACK-1", 1, "FOH-CONSOLE", "Mix 1".into());
        seed("AMP-RACK-1", 2, "FOH-CONSOLE", "Mix 2".into());
        // AVB: stagebox -> console, console's mains and aux -> amplifier and stagebox monitors.
        for k in 1..=16 { seed("AVB-CONSOLE", k, "AVB-STAGEBOX", format!("Mic {k}")); }
        for (k, n) in ["Main L", "Main R", "Aux 1", "Aux 2", "Aux 3", "Aux 4", "Aux 5", "Aux 6"].iter().enumerate() { seed("AVB-STAGEBOX", k as u16 + 1, "AVB-CONSOLE", n.to_string()); }
        for (k, n) in ["Main L", "Main R", "Aux 1", "Aux 2"].iter().enumerate() { seed("AVB-AMP", k as u16 + 1, "AVB-CONSOLE", n.to_string()); }
        for d in devs.iter_mut().filter(|d| d.protocol == "avb") {
            for c in d.rx.iter_mut().filter(|c| c.tx_device.is_some()) { c.status = 101; c.status_info = status_info(101); }
        }
        log("info", format!("Simulator started with {} virtual devices", devs.len()));
        Self { inner: Arc::new(Inner { devs: Mutex::new(devs), notify, log, external: OnceLock::new() }) }
    }

    pub fn set_external_lookup(&self, f: Lookup) { let _ = self.inner.external.set(f); }
}

/// 9 = connected, 1 = unresolved (source missing/offline/no such channel), 14 = sample rates differ.
/// AVB receivers: 101 = connected, 102 = talker not found.
fn resolve(i: &Inner, devs: &[Device], tx_device: &str, tx_channel: &str, rx_rate: Option<u32>, rx_avb: bool) -> u16 {
    let st = |d: &Device| {
        if rx_avb { return if d.online && d.tx.iter().any(|c| c.name == tx_channel) { 101 } else { 102 }; }
        if !(d.online && d.tx.iter().any(|c| c.name == tx_channel)) { return 1; }
        match (rx_rate, d.sample_rate) { (Some(a), Some(b)) if a != b => 14, _ => 9 }
    };
    if let Some(d) = devs.iter().find(|d| d.name == tx_device) { return st(d); }
    match i.external.get().and_then(|f| f(tx_device)) { Some(d) => st(&d), _ => if rx_avb { 102 } else { 1 } }
}

/// The AVB view of a simulated AVB device: its streams, what feeds them and their state, from its channels' routes.
fn sim_avb_info(d: &Device, all: &[Device], index: usize) -> Option<AvbInfo> {
    let (_, _, ins, outs) = avb_preset(&d.name)?;
    let rank = |s: &str| match s { "error" => 3, "warn" => 2, "ok" => 1, _ => 0 };
    let mut first = 1u16;
    let inputs = ins.iter().enumerate().map(|(i, (sname, chans))| {
        let (lo, hi) = (first, first + chans.len() as u16 - 1);
        first = hi + 1;
        let routed: Vec<&RxCh> = d.rx.iter().filter(|c| c.num >= lo && c.num <= hi && c.tx_device.is_some()).collect();
        let worst = routed.iter().max_by_key(|c| rank(c.status_info.state));
        let talker = routed.first().and_then(|c| c.tx_device.clone());
        let talker_stream = routed.first().and_then(|c| {
            let t = all.iter().find(|x| Some(&x.name) == c.tx_device.as_ref())?;
            avb_preset(&t.name)?.3.iter().find(|(_, cs)| cs.iter().any(|n| Some(n.to_string()) == c.tx_channel)).map(|(n, _)| n.to_string())
        });
        AvbStream { index: i as u16, name: sname.to_string(), format: AVB_FORMAT.into(), channels: 8, first_ch: Some(lo), last_ch: Some(hi), talker, talker_stream,
            listeners: 0, state: worst.map_or("none", |c| c.status_info.state), status: worst.map_or("Not connected".into(), |c| c.status_info.label.clone()) }
    }).collect();
    let mut first = 1u16;
    let outputs = outs.iter().enumerate().map(|(u, (sname, chans))| {
        let (lo, hi) = (first, first + chans.len() as u16 - 1);
        first = hi + 1;
        // listener streams fed from this stream: (device, its input stream) pairs
        let mut fed = std::collections::BTreeSet::new();
        for l in all.iter().filter(|x| is_avb(x) && x.online) {
            let Some((_, _, lins, _)) = avb_preset(&l.name) else { continue };
            let mut f = 1u16;
            for (si, (_, lc)) in lins.iter().enumerate() {
                let (a, b) = (f, f + lc.len() as u16 - 1);
                f = b + 1;
                if l.rx.iter().any(|c| c.num >= a && c.num <= b && c.tx_device.as_deref() == Some(d.name.as_str()) && chans.iter().any(|n| Some(n.to_string()) == c.tx_channel)) { fed.insert((l.name.clone(), si)); }
            }
        }
        let n = fed.len() as u16;
        AvbStream { index: u as u16, name: sname.to_string(), format: AVB_FORMAT.into(), channels: 8, first_ch: Some(lo), last_ch: Some(hi), talker: None, talker_stream: None,
            listeners: n, state: if n > 0 { "ok" } else { "none" }, status: if n > 0 { format!("{n} listener stream(s)") } else { "No listeners".into() } }
    }).collect();
    Some(AvbInfo {
        entity_id: format!("0x02FB00FFFE{:06X}", index + 1),
        mac: format!("02:fb:00:00:00:{:02x}", index + 1),
        milan: true,
        firmware: "1.0 (simulated)".into(),
        serial: format!("SIM-{:04}", index + 1),
        group: "Simulator".into(),
        gptp_grandmaster: AVB_GM.into(),
        gptp_domain: 0,
        inputs,
        outputs,
    })
}

const AVB_SIM_READ_ONLY: &str = crate::avb::READ_ONLY;

fn set_status(c: &mut RxCh, s: u16) { c.status = s; c.status_info = status_info(s); }

impl Driver for SimDriver {
    fn id(&self) -> &'static str { "sim" }
    fn devices(&self) -> Vec<Device> {
        let mut devs = self.inner.devs.lock().unwrap().clone();
        let leader = sim_leader(&devs);
        let all = devs.clone();
        for d in devs.iter_mut() {
            if is_avb(d) {
                let i = AVB_PRESETS.iter().position(|p| p.0 == d.name).unwrap_or(0);
                d.avb = sim_avb_info(d, &all, i);
                continue;
            }
            d.clock = if !d.online { vec![] } else { vec![sim_clock(d, leader.as_deref() == Some(d.name.as_str()))] };
        }
        devs
    }
    fn clock_listening(&self) -> bool { true }
    fn clock_leaders(&self) -> Vec<ClockLeader> {
        let devs = self.inner.devs.lock().unwrap();
        sim_leader(&devs).and_then(|n| devs.iter().find(|d| d.name == n).map(|d| ClockLeader { ip: d.ip.clone(), device: Some(d.name.clone()), info: sim_clock(d, true) })).into_iter().collect()
    }
    fn owns(&self, name: &str) -> bool { self.inner.devs.lock().unwrap().iter().any(|d| d.name == name) }

    fn subscribe(&self, rx_device: &str, rxn: u16, tx_device: &str, tx_channel: &str) -> Result<(), String> {
        {
            let mut devs = self.inner.devs.lock().unwrap();
            if devs.iter().any(|d| is_avb(d) && (d.name == rx_device || d.name == tx_device)) { return Err(AVB_SIM_READ_ONLY.into()); }
            let c = devs.iter_mut().find(|d| d.name == rx_device).and_then(|d| d.rx.iter_mut().find(|c| c.num == rxn))
                .ok_or_else(|| format!("no rx channel {rx_device}:{rxn}"))?;
            c.tx_device = Some(tx_device.into());
            c.tx_channel = Some(tx_channel.into());
            set_status(c, 8);
        }
        (self.inner.notify)();
        let i = self.inner.clone();
        let (rd, td, tc) = (rx_device.to_string(), tx_device.to_string(), tx_channel.to_string());
        let delay = 350 + (crate::model::now_ms() % 400);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(delay));
            let mut devs = i.devs.lock().unwrap();
            let rx_rate = devs.iter().find(|d| d.name == rd).and_then(|d| d.sample_rate);
            let status = resolve(&i, &devs, &td, &tc, rx_rate, false);
            if let Some(c) = devs.iter_mut().find(|d| d.name == rd).and_then(|d| d.rx.iter_mut().find(|c| c.num == rxn)) {
                if c.tx_device.as_deref() == Some(&td) && c.tx_channel.as_deref() == Some(&tc) { set_status(c, status); }
            }
            drop(devs);
            (i.notify)();
        });
        Ok(())
    }

    fn unsubscribe(&self, rx_device: &str, rxn: u16) -> Result<(), String> {
        {
            let mut devs = self.inner.devs.lock().unwrap();
            if devs.iter().any(|d| is_avb(d) && d.name == rx_device) { return Err(AVB_SIM_READ_ONLY.into()); }
            let c = devs.iter_mut().find(|d| d.name == rx_device).and_then(|d| d.rx.iter_mut().find(|c| c.num == rxn))
                .ok_or_else(|| format!("no rx channel {rx_device}:{rxn}"))?;
            c.tx_device = None;
            c.tx_channel = None;
            set_status(c, 0);
        }
        (self.inner.notify)();
        Ok(())
    }

    fn rename_device(&self, old: &str, new: &str) -> Result<(), String> {
        {
            let mut devs = self.inner.devs.lock().unwrap();
            if devs.iter().any(|d| d.name == old && is_avb(d)) { return Err("Renaming AVB devices comes in a later version of FlowPatch.".into()); }
            if devs.iter().any(|d| d.name == new) { return Err(format!("A device named {new} already exists")); }
            let d = devs.iter_mut().find(|d| d.name == old).ok_or("unknown device")?;
            d.name = new.to_string();
            // Self-subscriptions follow the device, exactly like Dante's "." local loop-back.
            for c in d.rx.iter_mut() { if c.tx_device.as_deref() == Some(old) { c.tx_device = Some(new.to_string()); } }
        }
        (self.inner.notify)();
        self.reresolve();
        Ok(())
    }

    fn rename_channel(&self, device: &str, side: &str, num: u16, name: &str) -> Result<(), String> {
        {
            let mut devs = self.inner.devs.lock().unwrap();
            let d = devs.iter_mut().find(|d| d.name == device).ok_or("unknown device")?;
            if is_avb(d) { return Err("Renaming AVB channels comes in a later version of FlowPatch.".into()); }
            match side {
                "rx" => d.rx.iter_mut().find(|c| c.num == num).ok_or("no such channel")?.name = name.to_string(),
                "tx" => {
                    if d.tx.iter().any(|c| c.name == name && c.num != num) { return Err(format!("{device} already has a transmit channel named {name}")); }
                    d.tx.iter_mut().find(|c| c.num == num).ok_or("no such channel")?.name = name.to_string()
                }
                _ => return Err("side must be rx or tx".into()),
            }
        }
        (self.inner.notify)();
        self.reresolve();
        Ok(())
    }

    fn refresh(&self) { self.reresolve(); (self.inner.notify)(); }

    fn reresolve(&self) {
        let mut devs = self.inner.devs.lock().unwrap();
        let snapshot = devs.clone();
        let mut changed = false;
        for d in devs.iter_mut() {
            let rx_rate = d.sample_rate;
            let rx_avb = is_avb(d);
            for c in d.rx.iter_mut() {
                if let (Some(td), Some(tc)) = (c.tx_device.clone(), c.tx_channel.clone()) {
                    let s = resolve(&self.inner, &snapshot, &td, &tc, rx_rate, rx_avb);
                    if s != c.status && c.status != 8 { set_status(c, s); changed = true; }
                }
            }
        }
        drop(devs);
        if changed { (self.inner.notify)(); }
    }

    /// Simulated meters: each output plays its test signal (see set_signal); inputs show their source's level.
    fn meters(&self) -> std::collections::HashMap<String, crate::dante_meters::Levels> {
        let t = crate::model::now_ms() as f64 / 1000.0;
        let devs = self.inner.devs.lock().unwrap();
        let tx_level = |d: &Device, num: u16| -> Option<f32> {
            if !d.online { return None; }
            let seed = format!("{}{}", d.name, num).bytes().fold(7u64, |a, c| (a * 31 + c as u64) % 1_000_003) % 1000;
            let (kind, level) = match &d.signal {
                Some(s) => s.ch.get(&num).map(|c| (c.kind.as_str(), c.level)).unwrap_or((s.kind.as_str(), s.level)),
                None => ("auto", -18.0),
            };
            signal_level(kind, level as f64, t, seed)
        };
        // AVB has no standard way to report levels, so simulated AVB devices have no meters either.
        devs.iter().filter(|d| d.online && !is_avb(d)).map(|d| {
            let mut l = crate::dante_meters::Levels::default();
            for c in &d.tx { l.tx.insert(c.num, tx_level(d, c.num)); }
            for c in &d.rx {
                let v = match (&c.tx_device, &c.tx_channel) {
                    (Some(td), Some(tc)) if c.status == 9 => devs.iter().find(|x| &x.name == td)
                        .and_then(|src| src.tx.iter().find(|x| &x.name == tc).and_then(|sc| tx_level(src, sc.num))),
                    _ => None,
                };
                l.rx.insert(c.num, v);
            }
            (d.name.clone(), l)
        }).collect()
    }

    fn set_preferred_leader(&self, name: &str, on: bool) -> Result<bool, String> {
        {
            let mut devs = self.inner.devs.lock().unwrap();
            let d = devs.iter_mut().find(|d| d.name == name).ok_or("unknown device")?;
            if is_avb(d) { return Err("AVB devices follow the gPTP grandmaster; FlowPatch can't change it.".into()); }
            d.preferred_leader = Some(on);
        }
        (self.inner.notify)();
        Ok(true)
    }

    fn set_signal(&self, name: &str, channels: Option<Vec<u16>>, kind: &str, level: f32) -> Result<(), String> {
        if !SIGNALS.contains(&kind) && !(channels.is_some() && kind == "device") { return Err(format!("unknown signal type {kind}")); }
        let level = if level.is_finite() { level.clamp(-60.0, 0.0) } else { -18.0 };
        {
            let mut devs = self.inner.devs.lock().unwrap();
            let d = devs.iter_mut().find(|d| d.name == name).ok_or("unknown device")?;
            if is_avb(d) { return Err("Simulated AVB devices have no test signal: AVB devices don't report levels.".into()); }
            let s = d.signal.get_or_insert_with(|| SimSignal { kind: "auto".into(), level: -18.0, ch: Default::default() });
            match channels {
                None => { s.kind = kind.into(); s.level = level; s.ch.clear(); }
                Some(chs) => for n in chs {
                    if kind == "device" { s.ch.remove(&n); } else { s.ch.insert(n, ChSignal { kind: kind.into(), level }); }
                },
            }
        }
        (self.inner.notify)();
        Ok(())
    }

    fn device_setting(&self, name: &str, setting: &str, value: f64) -> Result<bool, String> {
        use crate::dante_settings as ds;
        {
            let mut devs = self.inner.devs.lock().unwrap();
            let d = devs.iter_mut().find(|d| d.name == name).ok_or("unknown device")?;
            if !d.online { return Err(format!("{name} is offline")); }
            if is_avb(d) { return Err("Changing AVB device settings comes in a later version of FlowPatch.".into()); }
            match setting {
                "sampleRate" if ds::SAMPLE_RATES.contains(&(value as u32)) => d.sample_rate = Some(value as u32),
                "encoding" if ds::ENCODINGS.contains(&(value as u32)) => d.encoding = Some(value as u32),
                "latency" => { ds::latency_ns(value)?; d.latency_ms = Some(value); }
                "sampleRate" | "encoding" => return Err(format!("unsupported {setting} {value}")),
                _ => return Err(format!("unknown setting {setting}")),
            }
        }
        (self.inner.notify)();
        if setting == "sampleRate" { self.reresolve(); } // subscriptions across sample rates stop
        Ok(true)
    }

    fn device_action(&self, name: &str, action: &str) -> Result<(), String> {
        {
            let devs = self.inner.devs.lock().unwrap();
            let d = devs.iter().find(|d| d.name == name).ok_or("unknown device")?;
            if !d.online { return Err(format!("{name} is offline")); }
            if is_avb(d) { return Err("Identify and Reboot for AVB devices come in a later version of FlowPatch.".into()); }
        }
        match action {
            "identify" => { (self.inner.log)("info", format!("{name}: identify (simulated: its block flashes on the canvas)")); Ok(()) }
            "reboot" => {
                self.set_online(name, false)?;
                let me = SimDriver { inner: self.inner.clone() };
                let n = name.to_string();
                thread::spawn(move || { thread::sleep(Duration::from_secs(5)); let _ = me.set_online(&n, true); });
                Ok(())
            }
            _ => Err(format!("unknown action {action}")),
        }
    }

    fn set_online(&self, name: &str, online: bool) -> Result<(), String> {
        {
            let mut devs = self.inner.devs.lock().unwrap();
            let d = devs.iter_mut().find(|d| d.name == name).ok_or("unknown device")?;
            d.online = online;
        }
        (self.inner.log)(if online { "info" } else { "warn" }, format!("{name} {} (simulated)", if online { "came online" } else { "went offline" }));
        (self.inner.notify)();
        let i = self.inner.clone();
        let me = SimDriver { inner: i };
        thread::spawn(move || { thread::sleep(Duration::from_millis(300)); me.reresolve(); });
        Ok(())
    }
}

/// Test signals for simulated outputs. level = dBFS: the tone's level, the noise's average, the programme's
/// typical level (peaks go higher) or the speech's loudest syllables. "auto" = varied demo programme, some silent.
const SIGNALS: [&str; 6] = ["auto", "off", "tone", "noise", "music", "speech"];

fn rnd(n: f64) -> f64 { let x = (n * 12.9898).sin() * 43758.5453; x - x.floor() }

fn signal_level(kind: &str, level: f64, t: f64, seed: u64) -> Option<f32> {
    let s = seed as f64;
    let v = match kind {
        "off" => return None,
        "tone" => level,
        "noise" => level + (rnd((t * 20.0).floor() + s * 7.1) - 0.5) * 2.0,
        "music" => {
            let hit = 10.0 * (t * (1.9 + (seed % 4) as f64 * 0.3) + s * 0.3).sin().max(0.0).powi(16);
            level - 3.0 + 6.0 * (t * (0.5 + (seed % 7) as f64 / 10.0) + s).sin() + 3.0 * (t * 4.7 + s * 1.3).sin() + hit
        }
        "speech" => {
            if (t * 1.7 + s).sin() < -0.75 { return None; } // short pause between phrases
            let e = (t * std::f64::consts::PI * 3.6 + s).sin().abs().powf(1.5) * (0.7 + 0.3 * (t * 1.3 + s).sin());
            level + 20.0 * e.max(0.05).log10()
        }
        _ => {
            // "auto": a slow swell, a faster wobble and short hits now and then; some channels silent
            if seed % 5 == 0 { return None; }
            let hit = 14.0 * (t * (1.7 + (seed % 4) as f64 * 0.4) + s * 0.3).sin().max(0.0).powi(16);
            -30.0 + 14.0 * (t * (0.6 + (seed % 7) as f64 / 5.0) + s).sin() + 6.0 * (t * 5.3 + s * 1.7).sin() + hit
        }
    };
    Some(((v.clamp(-72.0, 0.0) * 2.0).round() / 2.0) as f32)
}

/// Simulated clock election: FOH-CONSOLE is the preferred leader; if it is offline the
/// online device with the lowest clock id (here: name) wins, as Dante would by MAC address.
fn sim_leader(devs: &[Device]) -> Option<String> {
    let online: Vec<&Device> = devs.iter().filter(|d| d.online && !is_avb(d)).collect();
    let lowest = |v: Vec<&&Device>| v.into_iter().min_by(|a, b| a.ip.cmp(&b.ip)).map(|d| d.name.clone());
    lowest(online.iter().filter(|d| d.preferred_leader == Some(true)).collect()).or_else(|| lowest(online.iter().collect()))
}

fn sim_clock(d: &Device, leader: bool) -> ClockInfo {
    let last = d.ip.rsplit('.').next().and_then(|x| x.parse::<u8>().ok()).unwrap_or(0);
    ClockInfo {
        role: if leader { "leader" } else { "follower" },
        ptp_version: 1,
        domain: "_DFLT".into(),
        clock_id: format!("00:1d:c1:00:00:{last:02x}"),
        grandmaster: None,
        preferred: leader && d.preferred_leader == Some(true),
        stratum: leader.then_some(if d.preferred_leader == Some(true) { 1 } else { 254 }),
        priority1: None,
        sync_interval_ms: leader.then_some(250.0),
        last_heard_ms: crate::model::now_ms(),
    }
}
