//! Live Dante network driver: mDNS discovery + ARC control over UDP.
//! Every control packet and discovery record is captured in `Diag` for diagnostics export,
//! and each device keeps request/reply/timeout counters.

use crate::driver::{Diag, Driver, Log, Notify};
use crate::mdns::{self, RData, Record};
use crate::model::{default_name, now_ms, ClockLeader, Device, DeviceDiag, RxCh, TxCh};
use crate::ptp;
use crate::dante_clock::ClockSettings;
use crate::dante_meters::{Levels, Meters};
use crate::protocol as p;
use std::collections::{BTreeMap, HashMap};
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const SERVICES: [&str; 4] = ["_netaudio-arc._udp.local", "_netaudio-chan._udp.local", "_netaudio-cmc._udp.local", "_netaudio-dbc._udp.local"];
const ARC: &str = "_netaudio-arc._udp.local";
const OFFLINE_AFTER: Duration = Duration::from_secs(45);

struct Dev {
    name: String,
    ip: Ipv4Addr,
    port: u16,
    host: Option<String>,
    txt: BTreeMap<String, String>,
    online: bool,
    last_seen: Instant,
    error: Option<String>,
    counts: Option<(u16, u16)>,
    tx: Vec<TxCh>,
    rx: Vec<RxCh>,
    polling: bool,
    /// a refresh asked for (after a command) while a poll was running: Some(full) runs one more when it ends
    again: Option<bool>,
}

#[derive(Default)]
struct Stats {
    d: DeviceDiag,
    rtt_total_ms: f64,
}

struct Inner {
    devs: Mutex<HashMap<String, Dev>>,
    hosts: Mutex<HashMap<String, Ipv4Addr>>,
    stats: Mutex<HashMap<Ipv4Addr, Stats>>,
    sock: UdpSocket,
    pending: Mutex<HashMap<u16, mpsc::Sender<Vec<u8>>>>,
    seq: AtomicU16,
    ifaces: Vec<(String, Ipv4Addr)>,
    stop: Arc<AtomicBool>,
    clock: Arc<ptp::Tracker>,
    clock_ok: AtomicBool,
    clock_set: std::sync::OnceLock<Arc<ClockSettings>>,
    meters: std::sync::OnceLock<Arc<Meters>>,
    /// mDNS query socket, to re-read a device's announcement after a settings change
    mdns_tx: std::sync::OnceLock<Arc<UdpSocket>>,
    notify: Notify,
    log: Log,
    diag: Arc<Diag>,
}

pub struct DanteDriver {
    inner: Arc<Inner>,
}

impl DanteDriver {
    pub fn start(iface: Option<String>, notify: Notify, log: Log, diag: Arc<Diag>) -> std::io::Result<Self> {
        let sock = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0))?;
        sock.set_read_timeout(Some(Duration::from_millis(500)))?;
        let ifaces = mdns::ipv4_ifaces(iface.as_deref());
        let seed = (now_ms() & 0xffff) as u16;
        let inner = Arc::new(Inner {
            devs: Mutex::new(HashMap::new()),
            hosts: Mutex::new(HashMap::new()),
            stats: Mutex::new(HashMap::new()),
            sock,
            pending: Mutex::new(HashMap::new()),
            seq: AtomicU16::new(seed),
            ifaces,
            stop: Arc::new(AtomicBool::new(false)),
            clock: Arc::new(ptp::Tracker::default()),
            clock_ok: AtomicBool::new(false),
            clock_set: std::sync::OnceLock::new(),
            meters: std::sync::OnceLock::new(),
            mdns_tx: std::sync::OnceLock::new(),
            notify,
            log,
            diag,
        });
        if inner.ifaces.is_empty() {
            (inner.log)("warn", format!("No IPv4 network interface matches {:?}", iface));
        } else {
            let list: Vec<String> = inner.ifaces.iter().map(|(n, ip)| format!("{n} ({ip})")).collect();
            (inner.log)("info", format!("Dante discovery on {}", list.join(", ")));
        }

        // Passive PTP: who is clock leader / follower. Listen only, never send.
        match ptp::start(&inner.ifaces, inner.clock.clone(), inner.stop.clone(), inner.notify.clone()) {
            Ok(()) => { inner.clock_ok.store(true, Ordering::Relaxed); (inner.log)("info", "Listening for Dante clock (PTP) on 224.0.1.129".into()); }
            Err(e) => (inner.log)("warn", format!("Cannot listen for clock (PTP) messages: {e}. Leader/follower roles will not be shown.")),
        }

        // Preferred Leader status, read now and then over UDP 8700
        match ClockSettings::start(&inner.ifaces, inner.stop.clone(), inner.notify.clone()) {
            Ok(c) => {
                let _ = inner.clock_set.set(c.clone());
                let i = inner.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_secs(6));
                    while !i.stop.load(Ordering::Relaxed) {
                        let ips: Vec<Ipv4Addr> = i.devs.lock().unwrap().values().filter(|d| d.online).map(|d| d.ip).collect();
                        for ip in ips { let _ = c.query(ip); }
                        thread::sleep(Duration::from_secs(60));
                    }
                });
            }
            Err(e) => (inner.log)("warn", format!("Clock settings socket: {e}")),
        }

        // Level meters: passive, from the heartbeat multicast
        match Meters::start(&inner.ifaces, inner.stop.clone(), inner.log.clone(), inner.diag.clone()) {
            Ok(m) => { let _ = inner.meters.set(m); }
            Err(e) => (inner.log)("warn", format!("Level meters unavailable (UDP 8708): {e}")),
        }

        // ARC reply dispatcher
        let i = inner.clone();
        thread::spawn(move || {
            let mut buf = vec![0u8; 65536];
            while !i.stop.load(Ordering::Relaxed) {
                if let Ok((n, from)) = i.sock.recv_from(&mut buf) {
                    let b = buf[..n].to_vec();
                    i.diag.push("arc-rx", from.to_string(), p::op_name(p::op_of(&b)).into(), &b);
                    if let Some(seq) = p::seq_of(&b) {
                        if let Some(tx) = i.pending.lock().unwrap().remove(&seq) { let _ = tx.send(b); }
                    }
                }
            }
        });

        // mDNS: one sender (unicast replies) + optional shared 5353 listener (multicast replies)
        let sender = Arc::new(mdns::sender()?);
        let _ = inner.mdns_tx.set(sender.clone());
        spawn_mdns_reader(inner.clone(), sender.clone());
        match mdns::listener(&inner.ifaces) {
            Ok(l) => spawn_mdns_reader(inner.clone(), Arc::new(l)),
            Err(e) => (inner.log)("warn", format!("mDNS port 5353 unavailable ({e}); using unicast replies only")),
        }
        let i = inner.clone();
        thread::spawn(move || {
            let q = mdns::build_query(&SERVICES);
            let mut n = 0u32;
            while !i.stop.load(Ordering::Relaxed) {
                mdns::send_query(&sender, &i.ifaces, &q);
                i.diag.note("mdns-query", "224.0.0.251:5353".into(), SERVICES.join(" "));
                n += 1;
                thread::sleep(Duration::from_secs(if n < 3 { 2 } else { 15 }));
            }
        });

        // polling + ageing
        let i = inner.clone();
        thread::spawn(move || {
            let mut tick = 0u32;
            while !i.stop.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_secs(4));
                tick += 1;
                let full = tick % 8 == 0;
                let names: Vec<String> = i.devs.lock().unwrap().values().filter(|d| d.online).map(|d| d.name.clone()).collect();
                for n in names { poll(&i, &n, full); }
                age_out(&i);
            }
        });
        Ok(Self { inner })
    }
}

impl Drop for DanteDriver {
    fn drop(&mut self) { self.inner.stop.store(true, Ordering::Relaxed); }
}

fn spawn_mdns_reader(i: Arc<Inner>, s: Arc<UdpSocket>) {
    thread::spawn(move || {
        let mut buf = [0u8; 9000];
        while !i.stop.load(Ordering::Relaxed) {
            if let Ok((n, from)) = s.recv_from(&mut buf) {
                let ip = match from.ip() { std::net::IpAddr::V4(v) => v, _ => continue };
                if let Some(recs) = mdns::parse(&buf[..n]) {
                    for r in recs { on_record(&i, r, ip); }
                }
            }
        }
    });
}

/// "Device._netaudio-arc._udp.local" -> "Device"; channel records "01@Device._netaudio-chan..." -> "Device".
fn instance_name(fqdn: &str) -> String {
    let lower = fqdn.to_ascii_lowercase();
    let inst = match lower.find("._netaudio-") { Some(p) => &fqdn[..p], None => fqdn };
    match inst.rfind('@') { Some(p) => inst[p + 1..].to_string(), None => inst.to_string() }
}

fn on_record(i: &Arc<Inner>, r: Record, from: Ipv4Addr) {
    let lname = r.name.to_ascii_lowercase();
    if let RData::A(ip) = r.data {
        // only the addresses of hosts our devices use go into the capture (every A record on the LAN would flood it)
        if i.devs.lock().unwrap().values().any(|d| d.host.as_deref() == Some(lname.as_str())) {
            i.diag.note("mdns", from.to_string(), format!("{} {:?}", r.name, r.data));
        }
        i.hosts.lock().unwrap().insert(lname, ip);
        resolve_hosts(i);
        return;
    }
    if !lname.contains("_netaudio-") { return; }
    i.diag.note("mdns", from.to_string(), format!("{} {:?}{}", r.name, r.data, if r.ttl == 0 { " (goodbye)" } else { "" }));
    if r.ttl == 0 { goodbye(i, &lname, &r.data); return; }
    match r.data {
        RData::Ptr(target) if lname == ARC => { ensure(i, &instance_name(&target), from); }
        RData::Srv { port, target } if lname.ends_with(ARC) => {
            let name = instance_name(&r.name);
            ensure(i, &name, from);
            if let Some(d) = i.devs.lock().unwrap().get_mut(&name) { d.port = port; d.host = Some(target.to_ascii_lowercase()); }
            resolve_hosts(i);
            drop_renamed(i, &name);
        }
        RData::Txt(kv) if lname.contains("._netaudio-") => {
            let name = instance_name(&r.name);
            if lname.ends_with(ARC) { ensure(i, &name, from); }
            let mut changed = false;
            if let Some(d) = i.devs.lock().unwrap().get_mut(&name) {
                for (k, v) in kv {
                    if d.txt.get(&k) != Some(&v) { d.txt.insert(k, v); changed = true; }
                }
                d.last_seen = Instant::now();
            }
            if changed { (i.notify)(); }
        }
        // Other Dante records (e.g. channel PTRs) refresh the device they name, if it is at that address.
        // Not every device at the address: a renamed device's old name would otherwise never go offline.
        RData::Ptr(target) => refresh_named(i, &instance_name(&target), from),
        _ => refresh_named(i, &instance_name(&r.name), from),
    }
}

fn refresh_named(i: &Arc<Inner>, name: &str, from: Ipv4Addr) {
    if let Some(d) = i.devs.lock().unwrap().get_mut(name) { if d.ip == from { d.last_seen = Instant::now(); } }
}

/// TTL 0: the device withdraws a record. A withdrawn ARC service (e.g. the old name after a rename) goes offline.
fn goodbye(i: &Arc<Inner>, lname: &str, data: &RData) {
    let RData::Ptr(target) = data else { return };
    if lname != ARC { return; }
    let name = instance_name(target);
    let mut devs = i.devs.lock().unwrap();
    if let Some(d) = devs.get_mut(&name) {
        if d.online {
            d.online = false;
            drop(devs);
            (i.log)("info", format!("{name} left the network"));
            (i.notify)();
        }
    }
}

/// Another entry at the same address and control port is the same device under its old name: drop it.
fn drop_renamed(i: &Arc<Inner>, name: &str) {
    let mut devs = i.devs.lock().unwrap();
    let Some((ip, port)) = devs.get(name).map(|d| (d.ip, d.port)) else { return };
    let old: Vec<String> = devs.values().filter(|o| o.name != name && o.ip == ip && o.port == port).map(|o| o.name.clone()).collect();
    for n in &old { devs.remove(n); }
    drop(devs);
    for n in &old { (i.log)("info", format!("{n} is now called {name}")); }
    if !old.is_empty() { (i.notify)(); }
}

fn ensure(i: &Arc<Inner>, name: &str, ip: Ipv4Addr) {
    let mut devs = i.devs.lock().unwrap();
    match devs.get_mut(name) {
        Some(d) => {
            d.last_seen = Instant::now();
            if !d.online { d.online = true; drop(devs); (i.notify)(); }
        }
        None => {
            devs.insert(name.to_string(), Dev {
                name: name.to_string(), ip, port: 4440, host: None, txt: BTreeMap::new(), online: true, last_seen: Instant::now(),
                error: None, counts: None, tx: vec![], rx: vec![], polling: false, again: None,
            });
            drop(devs);
            (i.log)("info", format!("Discovered {name} @ {ip}"));
            (i.notify)();
            let i2 = i.clone();
            let n = name.to_string();
            thread::spawn(move || { thread::sleep(Duration::from_millis(200)); poll(&i2, &n, true); });
        }
    }
}

fn resolve_hosts(i: &Arc<Inner>) {
    let hosts = i.hosts.lock().unwrap().clone();
    let mut changed = false;
    for d in i.devs.lock().unwrap().values_mut() {
        if let Some(ip) = d.host.as_ref().and_then(|h| hosts.get(h)) {
            if *ip != d.ip { d.ip = *ip; changed = true; }
        }
    }
    if changed { (i.notify)(); }
}

fn age_out(i: &Arc<Inner>) {
    let mut went = vec![];
    for d in i.devs.lock().unwrap().values_mut() {
        if d.online && d.last_seen.elapsed() > OFFLINE_AFTER { d.online = false; went.push(d.name.clone()); }
    }
    for n in &went { (i.log)("warn", format!("{n} went offline")); }
    if !went.is_empty() { (i.notify)(); }
}

/// Send one ARC request and wait for the reply with the same sequence id (3 attempts, 800 ms each).
fn request(i: &Inner, addr: SocketAddrV4, build: &dyn Fn(u16) -> Vec<u8>) -> Result<Vec<u8>, String> {
    for _ in 0..3 {
        let seq = i.seq.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        let pkt = build(seq);
        let (tx, rx) = mpsc::channel();
        i.pending.lock().unwrap().insert(seq, tx);
        i.diag.push("arc-tx", addr.to_string(), p::op_name(p::op_of(&pkt)).into(), &pkt);
        i.stats.lock().unwrap().entry(*addr.ip()).or_default().d.requests += 1;
        let sent = Instant::now();
        if let Err(e) = i.sock.send_to(&pkt, addr) {
            i.pending.lock().unwrap().remove(&seq);
            let mut st = i.stats.lock().unwrap();
            let s = st.entry(*addr.ip()).or_default();
            s.d.errors += 1;
            s.d.last_error = Some(e.to_string());
            return Err(e.to_string());
        }
        match rx.recv_timeout(Duration::from_millis(800)) {
            Ok(b) => {
                let mut st = i.stats.lock().unwrap();
                let s = st.entry(*addr.ip()).or_default();
                s.d.replies += 1;
                s.d.last_result = Some(p::result_of(&b));
                s.d.last_reply_ms = Some(now_ms());
                s.rtt_total_ms += sent.elapsed().as_secs_f64() * 1000.0;
                s.d.avg_rtt_ms = Some(s.rtt_total_ms / s.d.replies as f64);
                return Ok(b);
            }
            Err(_) => {
                i.pending.lock().unwrap().remove(&seq);
                let mut st = i.stats.lock().unwrap();
                let s = st.entry(*addr.ip()).or_default();
                s.d.timeouts += 1;
                s.d.last_error = Some(format!("{} timed out", p::op_name(p::op_of(&pkt))));
            }
        }
    }
    Err("no reply (timeout)".into())
}

/// Treat any result other than 0x0001 as a failure the user should hear about.
fn command(i: &Inner, addr: SocketAddrV4, what: &str, build: &dyn Fn(u16) -> Vec<u8>) -> Result<(), String> {
    let reply = request(i, addr, build)?;
    match p::result_of(&reply) {
        code if p::result_ok(code) => Ok(()),
        code => {
            let msg = format!("{what}: device answered with result code 0x{code:04x}");
            let mut st = i.stats.lock().unwrap();
            let s = st.entry(*addr.ip()).or_default();
            s.d.errors += 1;
            s.d.last_error = Some(msg.clone());
            Err(msg)
        }
    }
}

/// Read channel lists/subscriptions for one device on a worker thread (skipped if already polling).
fn poll(i: &Arc<Inner>, name: &str, full: bool) { poll_req(i, name, full, false) }
/// A refresh after a command: if a poll is already running, one more runs when it ends (its data may predate the command).
fn poll_again(i: &Arc<Inner>, name: &str, full: bool) { poll_req(i, name, full, true) }
fn poll_req(i: &Arc<Inner>, name: &str, full: bool, again: bool) {
    let (addr, counts) = {
        let mut devs = i.devs.lock().unwrap();
        let Some(d) = devs.get_mut(name) else { return };
        if d.polling { if again { d.again = Some(d.again.unwrap_or(false) || full); } return; }
        d.polling = true;
        (SocketAddrV4::new(d.ip, d.port), d.counts)
    };
    let i = i.clone();
    let name = name.to_string();
    thread::spawn(move || {
        let res = (|| -> Result<(Option<((u16, u16), Vec<TxCh>)>, Vec<RxCh>), String> {
            let mut fresh = None;
            let counts = match (full, counts) {
                (false, Some(c)) => c,
                _ => {
                    let c = p::parse_channel_count(&request(&i, addr, &p::channel_count)?).ok_or("channel count request refused")?;
                    let mut tx: BTreeMap<u16, TxCh> = BTreeMap::new();
                    let mut start = 1;
                    // Devices return as many entries per reply as fit (not always 16): continue after the last one.
                    while start <= c.0 {
                        let n = c.0 - start + 1;
                        let page = p::parse_tx(&request(&i, addr, &|s| p::tx_channels(s, start))?, n);
                        let last = page.iter().map(|ch| ch.num).max().unwrap_or(0);
                        for ch in page { tx.insert(ch.num, ch); }
                        if let Ok(b) = request(&i, addr, &|s| p::tx_friendly_names(s, start)) {
                            for (num, nm) in p::parse_friendly(&b, n) { if let Some(t) = tx.get_mut(&num) { t.name = nm; } }
                        }
                        start = if last >= start { last + 1 } else { start + p::PAGE };
                    }
                    for k in 1..=c.0 { tx.entry(k).or_insert_with(|| TxCh { num: k, name: default_name(k) }); }
                    fresh = Some((c, tx.into_values().collect()));
                    c
                }
            };
            let mut rx: BTreeMap<u16, RxCh> = BTreeMap::new();
            let mut start = 1;
            while start <= counts.1 {
                let n = counts.1 - start + 1;
                let page = p::parse_rx(&request(&i, addr, &|s| p::rx_channels(s, start))?, n, &name);
                let last = page.iter().map(|ch| ch.num).max().unwrap_or(0);
                for ch in page { rx.insert(ch.num, ch); }
                start = if last >= start { last + 1 } else { start + p::PAGE };
            }
            for k in 1..=counts.1 {
                rx.entry(k).or_insert_with(|| RxCh { num: k, name: default_name(k), tx_device: None, tx_channel: None, status: 0, status_info: p::status_info(0) });
            }
            Ok((fresh, rx.into_values().collect()))
        })();

        let again = {
        let mut devs = i.devs.lock().unwrap();
        let Some(d) = devs.get_mut(&name) else { return };
        d.polling = false;
        let again = d.again.take();
        match res {
            Ok((fresh, rx)) => {
                let mut changed = d.error.take().is_some();
                if let Some((c, tx)) = fresh {
                    changed |= d.counts != Some(c) || d.tx != tx;
                    d.counts = Some(c);
                    d.tx = tx;
                }
                changed |= d.rx != rx;
                d.rx = rx;
                d.last_seen = Instant::now();
                drop(devs);
                if changed { (i.notify)(); }
            }
            Err(e) => {
                if d.error.as_deref() != Some(&e) {
                    d.error = Some(e.clone());
                    drop(devs);
                    (i.log)("warn", format!("{name}: {e}"));
                    (i.notify)();
                }
            }
        }
        again
        };
        if let Some(f) = again { poll(&i, &name, f); }
    });
}

impl Driver for DanteDriver {
    fn id(&self) -> &'static str { "dante" }

    fn devices(&self) -> Vec<Device> {
        let stats = self.inner.stats.lock().unwrap();
        let mut v: Vec<Device> = self.inner.devs.lock().unwrap().values().map(|d| Device {
            signal: None,
            name: d.name.clone(),
            driver: "dante",
            protocol: "dante",
            avb: None,
            ip: d.ip.to_string(),
            port: d.port,
            model: d.txt.get("model").cloned().unwrap_or_default(),
            manufacturer: d.txt.get("mf").cloned().unwrap_or_default(),
            online: d.online,
            error: d.error.clone(),
            sample_rate: d.txt.get("rate").and_then(|r| r.parse().ok()),
            latency_ms: d.txt.get("latency_ns").and_then(|r| r.parse::<f64>().ok()).map(|ns| ns / 1e6),
            encoding: d.txt.get("en").and_then(|r| r.parse().ok()),
            diag: Some(stats.get(&d.ip).map(|s| s.d.clone()).unwrap_or_default()),
            clock: self.inner.clock.info(d.ip),
            preferred_leader: self.inner.clock_set.get().and_then(|c| c.preferred_of(d.ip)),
            tx: d.tx.clone(),
            rx: d.rx.clone(),
        }).collect();
        v.sort_by(|a, b| a.name.cmp(&b.name));
        v
    }

    fn owns(&self, name: &str) -> bool { self.inner.devs.lock().unwrap().contains_key(name) }

    fn subscribe(&self, rx_device: &str, rx: u16, tx_device: &str, tx_channel: &str) -> Result<(), String> {
        let addr = self.addr(rx_device)?;
        let r = command(&self.inner, addr, &format!("{rx_device} rx {rx}"), &|s| p::add_subscription(s, rx, tx_channel, tx_device));
        self.repoll(rx_device);
        r
    }

    fn unsubscribe(&self, rx_device: &str, rx: u16) -> Result<(), String> {
        let addr = self.addr(rx_device)?;
        let r = command(&self.inner, addr, &format!("{rx_device} rx {rx}"), &|s| p::remove_subscription(s, rx));
        self.repoll(rx_device);
        r
    }

    fn rename_device(&self, old: &str, new: &str) -> Result<(), String> {
        let addr = self.addr(old)?;
        command(&self.inner, addr, &format!("rename {old}"), &|s| p::set_device_name(s, new))?;
        // The device re-announces itself under the new name; move our entry now so the UI follows.
        let mut devs = self.inner.devs.lock().unwrap();
        if let Some(mut d) = devs.remove(old) {
            d.name = new.to_string();
            d.polling = false;
            d.again = None;
            devs.insert(new.to_string(), d);
        }
        drop(devs);
        (self.inner.notify)();
        self.repoll(new);
        Ok(())
    }

    fn rename_channel(&self, device: &str, side: &str, num: u16, name: &str) -> Result<(), String> {
        let addr = self.addr(device)?;
        let what = format!("rename {device} {side} {num}");
        match side {
            "rx" => command(&self.inner, addr, &what, &|s| p::set_rx_channel_name(s, num, name))?,
            "tx" => command(&self.inner, addr, &what, &|s| p::set_tx_channel_name(s, num, name))?,
            _ => return Err("side must be rx or tx".into()),
        }
        let i = self.inner.clone();
        let n = device.to_string();
        thread::spawn(move || { thread::sleep(Duration::from_millis(300)); poll_again(&i, &n, true); });
        Ok(())
    }

    fn device_setting(&self, name: &str, setting: &str, value: f64) -> Result<bool, String> {
        use crate::dante_settings as ds;
        let addr = self.addr(name)?;
        let c = self.inner.clock_set.get().ok_or("device settings are unavailable (socket could not be opened)")?;
        let (key, want) = match setting {
            "sampleRate" => { c.send(*addr.ip(), &ds::build_set_sample_rate(c.next(), value as u32)?)?; ("rate", value) }
            "encoding" => { c.send(*addr.ip(), &ds::build_set_encoding(c.next(), value as u32)?)?; ("en", value) }
            "latency" => {
                let ns = ds::latency_ns(value)?;
                command(&self.inner, addr, &format!("latency {name}"), &|s| ds::build_set_latency(s, ns))?;
                ("latency_ns", ns as f64)
            }
            _ => return Err(format!("unknown setting {setting}")),
        };
        self.inner.diag.note("settings-tx", addr.to_string(), format!("{setting}={value}"));
        let ok = self.await_txt(name, key, want);
        (self.inner.notify)();
        Ok(ok)
    }

    fn device_action(&self, name: &str, action: &str) -> Result<(), String> {
        use crate::dante_settings as ds;
        let ip = *self.addr(name)?.ip();
        let c = self.inner.clock_set.get().ok_or("device settings are unavailable (socket could not be opened)")?;
        let pkt = match action {
            "identify" => ds::build_identify(c.next()),
            "reboot" => ds::build_reboot(c.next(), ds::host_mac_for(ip).ok_or("Reboot needs this computer's network (MAC) address, which could not be read here")?)?,
            _ => return Err(format!("unknown action {action}")),
        };
        self.inner.diag.note("settings-tx", format!("{ip}:{}", crate::dante_clock::SETTINGS_PORT), action.to_string());
        c.send(ip, &pkt)
    }

    fn clock_listening(&self) -> bool { self.inner.clock_ok.load(Ordering::Relaxed) }

    fn meters(&self) -> HashMap<String, Levels> {
        let Some(m) = self.inner.meters.get() else { return HashMap::new() };
        self.inner.devs.lock().unwrap().values().filter_map(|d| m.of(d.ip).map(|l| (d.name.clone(), l))).collect()
    }

    fn set_preferred_leader(&self, name: &str, on: bool) -> Result<bool, String> {
        let ip = *self.addr(name)?.ip();
        let c = self.inner.clock_set.get().ok_or("clock settings are unavailable (socket could not be opened)")?;
        self.inner.diag.note("settings-tx", format!("{ip}:{}", crate::dante_clock::SETTINGS_PORT), format!("clock-control preferred={on}"));
        let v = c.set_preferred(ip, on)?;
        (self.inner.notify)();
        Ok(v)
    }

    fn clock_leaders(&self) -> Vec<ClockLeader> {
        let devs = self.inner.devs.lock().unwrap();
        self.inner.clock.leaders().into_iter().map(|(ip, info)| ClockLeader {
            ip: ip.to_string(),
            device: devs.values().find(|d| d.ip == ip).map(|d| d.name.clone()),
            info,
        }).collect()
    }

    /// Re-browse (finds devices plugged in since the last query) and re-read every online device.
    fn refresh(&self) {
        if let Some(s) = self.inner.mdns_tx.get() { mdns::send_query(s, &self.inner.ifaces, &mdns::build_query(&SERVICES)); }
        let names: Vec<String> = self.inner.devs.lock().unwrap().values().filter(|d| d.online).map(|d| d.name.clone()).collect();
        for n in names { poll(&self.inner, &n, true); }
    }
}

impl DanteDriver {
    fn addr(&self, name: &str) -> Result<SocketAddrV4, String> {
        let devs = self.inner.devs.lock().unwrap();
        let d = devs.get(name).ok_or_else(|| format!("unknown device {name}"))?;
        if !d.online { return Err(format!("{name} is offline")); }
        Ok(SocketAddrV4::new(d.ip, d.port))
    }
    /// Re-browse mDNS until the device announces TXT `key` = `want`, for up to about 6 s.
    fn await_txt(&self, name: &str, key: &str, want: f64) -> bool {
        let has = || self.inner.devs.lock().unwrap().get(name)
            .and_then(|d| d.txt.get(key)).and_then(|v| v.parse::<f64>().ok())
            .map_or(false, |v| (v - want).abs() < 0.5);
        let q = mdns::build_query(&SERVICES); // rate / en / latency_ns come in the channel service's TXT records
        for _ in 0..6 {
            thread::sleep(Duration::from_secs(1));
            if has() { return true; }
            if let Some(s) = self.inner.mdns_tx.get() { mdns::send_query(s, &self.inner.ifaces, &q); }
        }
        has()
    }
    fn repoll(&self, name: &str) {
        let i = self.inner.clone();
        let n = name.to_string();
        thread::spawn(move || { thread::sleep(Duration::from_millis(250)); poll_again(&i, &n, false); });
    }
}
