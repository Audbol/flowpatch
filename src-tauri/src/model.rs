//! Data shapes shared by the drivers and sent to the UI (field names match the web UI's JSON).

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct TxCh {
    pub num: u16,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct StatusInfo {
    pub label: String,
    pub state: &'static str,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RxCh {
    pub num: u16,
    pub name: String,
    pub tx_device: Option<String>,
    pub tx_channel: Option<String>,
    pub status: u16,
    pub status_info: StatusInfo,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub name: String,
    pub driver: &'static str,
    pub ip: String,
    pub port: u16,
    pub model: String,
    pub manufacturer: String,
    pub online: bool,
    pub error: Option<String>,
    pub sample_rate: Option<u32>,
    pub latency_ms: Option<f64>,
    pub encoding: Option<u32>,
    pub diag: Option<DeviceDiag>,
    /// Clock role(s) heard on PTP: Dante (v1) first, then AES67 (v2). Empty = not heard.
    pub clock: Vec<ClockInfo>,
    /// Dante "Preferred Leader" setting as last read from the device (None = unknown).
    pub preferred_leader: Option<bool>,
    pub tx: Vec<TxCh>,
    pub rx: Vec<RxCh>,
    /// Simulated devices only: the test signal on their outputs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<SimSignal>,
}

/// Test signal on a simulated device's outputs: a device-wide setting and per-channel overrides.
#[derive(Clone, Debug, Serialize)]
pub struct SimSignal {
    #[serde(rename = "type")]
    pub kind: String,
    pub level: f32,
    pub ch: std::collections::BTreeMap<u16, ChSignal>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ChSignal {
    #[serde(rename = "type")]
    pub kind: String,
    pub level: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct LogEntry {
    pub t: u64,
    pub level: &'static str,
    pub msg: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Iface {
    pub ifname: String,
    pub address: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub devices: Vec<Device>,
    pub drivers: Vec<&'static str>,
    pub interfaces: Vec<Iface>,
    pub read_only: bool,
    /// Every clock leader heard, including ones that are not a discovered device.
    pub clock_leaders: Vec<ClockLeader>,
    /// Whether passive PTP listening is running (false: port in use or no interface).
    pub clock_listening: bool,
    pub t: u64,
}

/// Control-protocol health for one device (live Dante devices only).
#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDiag {
    pub requests: u64,
    pub replies: u64,
    pub timeouts: u64,
    pub errors: u64,
    pub last_result: Option<u16>,
    pub last_error: Option<String>,
    pub last_reply_ms: Option<u64>,
    pub avg_rtt_ms: Option<f64>,
}

/// A device's role in PTP clock election, as heard passively on the network.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClockInfo {
    /// "leader" or "follower"
    pub role: &'static str,
    /// 1 = Dante PTPv1, 2 = PTPv2 (AES67)
    pub ptp_version: u8,
    pub domain: String,
    pub clock_id: String,
    pub grandmaster: Option<String>,
    /// Leader advertises itself as a preferred leader ("Preferred Leader" ticked in Dante Controller).
    pub preferred: bool,
    pub stratum: Option<u8>,
    pub priority1: Option<u8>,
    pub sync_interval_ms: Option<f64>,
    /// Wall-clock time of the last PTP message from this device.
    pub last_heard_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClockLeader {
    pub ip: String,
    pub device: Option<String>,
    pub info: ClockInfo,
}

/// One captured packet or discovery record for the diagnostics export.
#[derive(Clone, Debug, Serialize)]
pub struct PacketRec {
    pub t: u64,
    pub kind: &'static str,
    pub peer: String,
    pub op: String,
    pub len: usize,
    pub hex: String,
}

/// One routing change: tx_device/tx_channel = None clears the receive channel.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteChange {
    pub rx_device: String,
    pub rx_channel: u16,
    pub tx_device: Option<String>,
    pub tx_channel: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteResult {
    #[serde(flatten)]
    pub change: RouteChange,
    pub ok: bool,
    pub error: Option<String>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn default_name(num: u16) -> String {
    format!("{num:02}")
}
