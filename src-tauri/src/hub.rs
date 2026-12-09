//! Owns the drivers, merges their devices, keeps the event log and pushes updates to the window.

use crate::dante::DanteDriver;
use crate::driver::{Diag, Driver, Log, Lookup, Notify};
use crate::model::*;
use crate::protocol::{check_channel_name, check_device_name};
use crate::sim::SimDriver;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "yes")]
    pub dante: bool,
    #[serde(default)]
    pub simulator: bool,
    #[serde(default)]
    pub iface: Option<String>,
    /// Never send routing or naming commands; discovery and monitoring only.
    #[serde(default)]
    pub read_only: bool,
    /// Discover AVB (IEEE 1722.1 / Milan) devices, read-only. Needs Npcap (Windows) or libpcap.
    #[serde(default)]
    pub avb: bool,
}
fn yes() -> bool { true }
impl Default for Settings {
    // A fresh install starts read-only: watch the network first, then allow changes in Network settings.
    fn default() -> Self { Self { dante: true, simulator: false, iface: None, read_only: true, avb: false } }
}

const READ_ONLY: &str = "Read-only mode is on: FlowPatch will not change the network. Turn it off in Network settings.";

pub struct Hub {
    drivers: Vec<Arc<dyn Driver>>,
    logs: Arc<Mutex<VecDeque<LogEntry>>>,
    log: Log,
    pub diag: Arc<Diag>,
    read_only: bool,
    avb: Option<AvbStatus>,
}

impl Hub {
    pub fn start(app: AppHandle, settings: &Settings) -> Arc<Hub> {
        let (ntx, nrx) = mpsc::channel::<()>();
        let (ltx, lrx) = mpsc::channel::<LogEntry>();
        let notify: Notify = Arc::new(move || { let _ = ntx.send(()); });
        let log: Log = Arc::new(move |level, msg| { let _ = ltx.send(LogEntry { t: now_ms(), level, msg }); });
        let diag = Arc::new(Diag::default());

        let mut drivers: Vec<Arc<dyn Driver>> = Vec::new();
        let mut sim_handle: Option<Arc<SimDriver>> = None;
        if settings.simulator {
            let s = Arc::new(SimDriver::new(notify.clone(), log.clone()));
            sim_handle = Some(s.clone());
            drivers.push(s);
        }
        if settings.dante {
            match DanteDriver::start(settings.iface.clone(), notify.clone(), log.clone(), diag.clone()) {
                Ok(d) => drivers.push(Arc::new(d)),
                Err(e) => log("error", format!("Could not start Dante discovery: {e}")),
            }
        }
        let mut avb = None;
        if settings.avb {
            match crate::avb::AvbDriver::start(settings.iface.clone(), notify.clone(), log.clone(), diag.clone()) {
                Ok((d, on)) => { drivers.push(Arc::new(d)); avb = Some(AvbStatus { running: true, message: format!("Listening on {on}") }); }
                Err(e) => { log("error", format!("Could not start AVB discovery: {e}")); avb = Some(AvbStatus { running: false, message: e }); }
            }
        }
        if drivers.is_empty() { log("warn", "No drivers enabled - open Network settings to enable Dante, AVB or the simulator".into()); }
        if settings.read_only { log("warn", "Read-only mode: routing and naming commands are disabled".into()); }

        let hub = Arc::new(Hub { drivers, logs: Arc::new(Mutex::new(VecDeque::new())), log: log.clone(), diag, read_only: settings.read_only, avb });

        // Simulated receivers can subscribe to real devices: let the simulator see non-sim drivers.
        if let Some(sim) = sim_handle {
            let others: Vec<Arc<dyn Driver>> = hub.drivers.iter().filter(|d| d.id() != "sim").cloned().collect();
            let lookup: Lookup = Arc::new(move |name| others.iter().flat_map(|d| d.devices()).find(|d| d.name == name));
            sim.set_external_lookup(lookup);
        }

        // Log pump
        let logs = hub.logs.clone();
        let app2 = app.clone();
        thread::spawn(move || {
            for e in lrx {
                println!("[{}] {}", e.level, e.msg);
                { let mut l = logs.lock().unwrap(); l.push_back(e.clone()); if l.len() > 500 { l.pop_front(); } }
                let _ = app2.emit("log", e);
            }
        });

        // State pump: coalesce bursts of changes into one snapshot.
        let h = hub.clone();
        thread::spawn(move || {
            while nrx.recv().is_ok() {
                thread::sleep(Duration::from_millis(40));
                while nrx.try_recv().is_ok() {}
                for d in &h.drivers { if d.id() == "sim" && h.drivers.len() > 1 { d.reresolve(); } }
                let _ = app.emit("state", h.snapshot());
            }
        });
        hub
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            devices: self.drivers.iter().flat_map(|d| d.devices()).collect(),
            drivers: self.drivers.iter().map(|d| d.id()).collect(),
            interfaces: crate::mdns::ipv4_ifaces(None).into_iter().map(|(n, ip)| Iface { ifname: n, address: ip.to_string() }).collect(),
            read_only: self.read_only,
            clock_leaders: self.drivers.iter().flat_map(|d| d.clock_leaders()).collect(),
            clock_listening: self.drivers.iter().any(|d| d.clock_listening()),
            avb: self.avb.clone(),
            t: now_ms(),
        }
    }

    pub fn logs(&self) -> Vec<LogEntry> { self.logs.lock().unwrap().iter().cloned().collect() }

    fn owner(&self, name: &str) -> Result<&Arc<dyn Driver>, String> {
        self.drivers.iter().find(|d| d.owns(name)).ok_or_else(|| format!("{name} not found on network"))
    }

    fn writable(&self) -> Result<(), String> { if self.read_only { Err(READ_ONLY.into()) } else { Ok(()) } }

    /// Names of AVB devices (real and simulated): FlowPatch shows their connections but does not change them yet.
    fn avb_names(&self) -> std::collections::HashSet<String> {
        self.drivers.iter().flat_map(|d| d.devices()).filter(|d| d.protocol == "avb").map(|d| d.name).collect()
    }

    pub fn route(&self, c: &RouteChange) -> Result<(), String> { self.route_with(c, &self.avb_names()) }

    fn route_with(&self, c: &RouteChange, avb: &std::collections::HashSet<String>) -> Result<(), String> {
        self.writable()?;
        if avb.contains(&c.rx_device) || c.tx_device.as_ref().map_or(false, |t| avb.contains(t)) { return Err(crate::avb::READ_ONLY.into()); }
        let d = self.owner(&c.rx_device)?;
        match (&c.tx_device, &c.tx_channel) {
            (Some(td), Some(tc)) => {
                d.subscribe(&c.rx_device, c.rx_channel, td, tc)?;
                (self.log)("info", format!("Route {tc}@{td} -> {} rx {}", c.rx_device, c.rx_channel));
            }
            _ => {
                d.unsubscribe(&c.rx_device, c.rx_channel)?;
                (self.log)("info", format!("Cleared {} rx {}", c.rx_device, c.rx_channel));
            }
        }
        Ok(())
    }

    pub fn apply(&self, changes: Vec<RouteChange>) -> Vec<RouteResult> {
        let avb = self.avb_names();
        let results: Vec<RouteResult> = changes.into_iter().map(|c| match self.route_with(&c, &avb) {
            Ok(()) => RouteResult { change: c, ok: true, error: None },
            Err(e) => { (self.log)("error", e.clone()); RouteResult { change: c, ok: false, error: Some(e) } }
        }).collect();
        let ok = results.iter().filter(|r| r.ok).count();
        (self.log)("info", format!("Sent to network: {ok}/{} changes applied", results.len()));
        results
    }

    pub fn rename_device(&self, old: &str, new: &str) -> Result<(), String> {
        self.writable()?;
        check_device_name(new)?;
        if old == new { return Ok(()); }
        if self.drivers.iter().any(|d| d.owns(new)) { return Err(format!("A device named {new} is already on the network")); }
        self.owner(old)?.rename_device(old, new)?;
        (self.log)("info", format!("Renamed device {old} -> {new}"));
        Ok(())
    }

    pub fn rename_channel(&self, device: &str, side: &str, num: u16, name: &str) -> Result<(), String> {
        self.writable()?;
        check_channel_name(name)?;
        self.owner(device)?.rename_channel(device, side, num, name)?;
        (self.log)("info", format!("Renamed {device} {side} {num} -> {name}"));
        Ok(())
    }

    pub fn meters(&self) -> std::collections::HashMap<String, crate::dante_meters::Levels> {
        self.drivers.iter().flat_map(|d| d.meters()).collect()
    }

    pub fn set_preferred_leader(&self, name: &str, on: bool) -> Result<bool, String> {
        self.writable()?;
        let v = self.owner(name)?.set_preferred_leader(name, on)?;
        (self.log)(if v { "info" } else { "warn" }, format!("{} Preferred Leader on {name}{}", if on { "Set" } else { "Cleared" }, if v { "" } else { " (sent, but the device did not confirm it)" }));
        Ok(v)
    }

    pub fn refresh(&self) { for d in &self.drivers { d.refresh(); } }

    pub fn set_online(&self, name: &str, online: bool) -> Result<(), String> {
        self.drivers.iter().find(|d| d.id() == "sim").ok_or("Simulator not enabled")?.set_online(name, online)
    }

    pub fn device_setting(&self, name: &str, setting: &str, value: f64) -> Result<bool, String> {
        self.writable()?;
        let v = self.owner(name)?.device_setting(name, setting, value)?;
        let (what, unit) = match setting { "sampleRate" => ("Sample rate", " Hz"), "encoding" => ("Encoding", "-bit"), "latency" => ("Latency", " ms"), _ => (setting, "") };
        (self.log)(if v { "info" } else { "warn" }, format!("{what} on {name} set to {value}{unit}{}", if v { "" } else { " (sent, but the device has not reported the new value)" }));
        Ok(v)
    }

    pub fn device_action(&self, name: &str, action: &str) -> Result<(), String> {
        if action != "identify" { self.writable()?; } // identify changes nothing, so read-only mode allows it
        self.owner(name)?.device_action(name, action)?;
        (self.log)("info", if action == "reboot" { format!("Reboot sent to {name}") } else { format!("Identify sent to {name}") });
        Ok(())
    }

    pub fn set_signal(&self, name: &str, channels: Option<Vec<u16>>, kind: &str, level: f32) -> Result<(), String> {
        self.drivers.iter().find(|d| d.id() == "sim").ok_or("Simulator not enabled")?.set_signal(name, channels, kind, level)
    }
}
