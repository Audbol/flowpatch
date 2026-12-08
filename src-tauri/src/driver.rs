//! Common driver interface plus the callbacks drivers use to report changes, log lines and packets.

use crate::model::{ClockLeader, Device, PacketRec};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

pub type Notify = Arc<dyn Fn() + Send + Sync>;
pub type Log = Arc<dyn Fn(&'static str, String) + Send + Sync>;
pub type Lookup = Arc<dyn Fn(&str) -> Option<Device> + Send + Sync>;

/// Ring buffer of recent control packets and discovery records, for "Export diagnostics".
#[derive(Default)]
pub struct Diag {
    packets: Mutex<VecDeque<PacketRec>>,
}

impl Diag {
    const CAP: usize = 4000;
    pub fn push(&self, kind: &'static str, peer: String, op: String, bytes: &[u8]) {
        let hex: String = bytes.iter().take(600).map(|b| format!("{b:02x}")).collect();
        let mut q = self.packets.lock().unwrap();
        q.push_back(PacketRec { t: crate::model::now_ms(), kind, peer, op, len: bytes.len(), hex });
        if q.len() > Self::CAP { q.pop_front(); }
    }
    pub fn note(&self, kind: &'static str, peer: String, text: String) {
        let mut q = self.packets.lock().unwrap();
        q.push_back(PacketRec { t: crate::model::now_ms(), kind, peer, op: text, len: 0, hex: String::new() });
        if q.len() > Self::CAP { q.pop_front(); }
    }
    pub fn all(&self) -> Vec<PacketRec> { self.packets.lock().unwrap().iter().cloned().collect() }
}

pub trait Driver: Send + Sync {
    fn id(&self) -> &'static str;
    fn devices(&self) -> Vec<Device>;
    fn owns(&self, name: &str) -> bool;
    fn subscribe(&self, rx_device: &str, rx: u16, tx_device: &str, tx_channel: &str) -> Result<(), String>;
    fn unsubscribe(&self, rx_device: &str, rx: u16) -> Result<(), String>;
    fn rename_device(&self, old: &str, new: &str) -> Result<(), String>;
    /// side = "rx" or "tx"
    fn rename_channel(&self, device: &str, side: &str, num: u16, name: &str) -> Result<(), String>;
    fn refresh(&self);
    /// Clock leaders this driver knows of (Dante: heard on PTP).
    fn clock_leaders(&self) -> Vec<ClockLeader> { vec![] }
    fn clock_listening(&self) -> bool { false }
    /// Re-check subscription status after another driver's devices changed.
    fn reresolve(&self) {}
    /// Level meters by device name (only devices that report them).
    fn meters(&self) -> std::collections::HashMap<String, crate::dante_meters::Levels> { Default::default() }
    /// Set or clear Dante "Preferred Leader". Ok(true) when the device confirmed it.
    fn set_preferred_leader(&self, _name: &str, _on: bool) -> Result<bool, String> {
        Err("This device type cannot change clock settings".into())
    }
    fn set_online(&self, _name: &str, _online: bool) -> Result<(), String> {
        Err("Only simulated devices can be taken offline".into())
    }
    /// Sample rate (Hz), encoding (bits) or latency (ms). Ok(true) when the device reported the new value.
    fn device_setting(&self, _name: &str, _setting: &str, _value: f64) -> Result<bool, String> {
        Err("This device type cannot change settings".into())
    }
    /// "identify" (flash the device's LEDs) or "reboot".
    fn device_action(&self, _name: &str, _action: &str) -> Result<(), String> {
        Err("This device type does not support that".into())
    }
    /// Simulated devices: test signal on all outputs (channels None) or some.
    fn set_signal(&self, _name: &str, _channels: Option<Vec<u16>>, _kind: &str, _level: f32) -> Result<(), String> {
        Err("Only simulated devices have a test signal".into())
    }
}
