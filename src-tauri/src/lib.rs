// FlowPatch: Rust backend (Dante discovery/control + simulator) behind the canvas UI.
// Builds for Windows, macOS, Linux (incl. Raspberry Pi) and Android.

mod dante;
mod dante_clock;
mod dante_meters;
mod dante_settings;
mod driver;
mod hub;
mod mdns;
mod model;
mod protocol;
mod ptp;
mod sim;

use hub::{Hub, Settings};
use model::*;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, State};

struct AppState {
    hub: Arc<Hub>,
    settings: Settings,
    /// Level meters are pushed to the window only while it has meters on.
    meter_stream: Arc<AtomicBool>,
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

fn load_settings(app: &AppHandle) -> Settings {
    let mut s: Settings = settings_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    // Command-line overrides: --sim, --no-dante, --read-only, --iface=<ip|name>
    for a in std::env::args().skip(1) {
        match a.as_str() {
            "--sim" => s.simulator = true,
            "--no-dante" => s.dante = false,
            "--read-only" => s.read_only = true,
            _ => if let Some(v) = a.strip_prefix("--iface=") { s.iface = Some(v.to_string()); },
        }
    }
    s
}

#[tauri::command]
fn get_state(st: State<AppState>) -> Snapshot { st.hub.snapshot() }

#[tauri::command]
fn get_log(st: State<AppState>) -> Vec<LogEntry> { st.hub.logs() }

#[tauri::command(async)]
fn route(st: State<'_, AppState>, change: RouteChange) -> Result<(), String> { st.hub.route(&change) }

#[derive(Serialize)]
struct ApplyOut { results: Vec<RouteResult> }

#[tauri::command(async)]
fn apply(st: State<'_, AppState>, changes: Vec<RouteChange>) -> ApplyOut { ApplyOut { results: st.hub.apply(changes) } }

#[tauri::command(async)]
fn refresh(st: State<'_, AppState>) { st.hub.refresh() }

#[tauri::command(async)]
fn sim_online(st: State<'_, AppState>, name: String, online: bool) -> Result<(), String> { st.hub.set_online(&name, online) }

/// Sample rate (Hz), encoding (bits) or latency (ms). Ok(true) when the device reported the new value.
#[tauri::command(async)]
fn device_setting(st: State<'_, AppState>, name: String, setting: String, value: f64) -> Result<bool, String> {
    st.hub.device_setting(&name, &setting, value)
}

/// "identify" or "reboot".
#[tauri::command(async)]
fn device_action(st: State<'_, AppState>, name: String, action: String) -> Result<(), String> {
    st.hub.device_action(&name, &action)
}

#[tauri::command(async)]
fn sim_signal(st: State<'_, AppState>, name: String, channels: Option<Vec<u16>>, kind: String, level: f32) -> Result<(), String> {
    st.hub.set_signal(&name, channels, &kind, level)
}

#[tauri::command(async)]
fn meters(st: State<'_, AppState>) -> std::collections::HashMap<String, dante_meters::Levels> { st.hub.meters() }

#[tauri::command]
fn meter_stream(st: State<'_, AppState>, on: bool) { st.meter_stream.store(on, Ordering::Relaxed) }

#[tauri::command(async)]
fn clock_preferred(st: State<'_, AppState>, name: String, on: bool) -> Result<serde_json::Value, String> {
    st.hub.set_preferred_leader(&name, on).map(|v| serde_json::json!({ "ok": true, "verified": v }))
}

#[tauri::command(async)]
fn rename_device(st: State<'_, AppState>, old: String, new: String) -> Result<(), String> { st.hub.rename_device(&old, &new) }

#[tauri::command(async)]
fn rename_channel(st: State<'_, AppState>, device: String, side: String, num: u16, name: String) -> Result<(), String> {
    st.hub.rename_channel(&device, &side, num, &name)
}

/// Save a diagnostics bundle (settings, devices, log, captured packets, optional design) as JSON.
#[tauri::command(async)]
fn export_diagnostics(app: AppHandle, st: State<'_, AppState>, design: Option<serde_json::Value>) -> Result<Option<String>, String> {
    let bundle = serde_json::json!({
        "format": "flowpatch-diagnostics",
        "app": { "name": "FlowPatch", "version": app.package_info().version.to_string() },
        "os": { "family": std::env::consts::OS, "arch": std::env::consts::ARCH },
        "createdMs": now_ms(),
        "settings": st.settings,
        "state": st.hub.snapshot(),
        "log": st.hub.logs(),
        "packets": st.hub.diag.all(),
        "design": design,
    });
    save_file(&app, "Save diagnostics", "FlowPatch diagnostics", "json", "flowpatch-diagnostics.json", &serde_json::to_string_pretty(&bundle).unwrap())
}

/// Generic "save as" for exports (SVG of a canvas page, etc).
#[tauri::command(async)]
fn save_text(app: AppHandle, content: String, name: String, ext: String, label: String) -> Result<Option<String>, String> {
    save_file(&app, "Export", &label, &ext, &format!("{name}.{ext}"), &content)
}

#[tauri::command]
fn get_settings(st: State<AppState>) -> Settings { st.settings.clone() }

#[tauri::command]
fn set_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    let p = settings_path(&app).ok_or("no config directory")?;
    if let Some(dir) = p.parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
    std::fs::write(&p, serde_json::to_string_pretty(&settings).unwrap()).map_err(|e| e.to_string())?;
    // Desktop restarts itself to apply; a mobile app cannot relaunch its own process, so it closes
    // and the UI tells the user to open it again.
    #[cfg(desktop)]
    app.restart();
    #[cfg(mobile)]
    { app.exit(0); Ok(()) }
}

#[tauri::command(async)]
fn save_design(app: AppHandle, json: String, name: String) -> Result<Option<String>, String> {
    save_file(&app, "Save FlowPatch design", "FlowPatch design", "json", &format!("{name}.fpd.json"), &json)
}

/// Desktop: native open dialog. Mobile: not used (the UI opens Android's file picker instead).
#[tauri::command(async)]
fn open_design() -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        match rfd::FileDialog::new().set_title("Open FlowPatch design").add_filter("FlowPatch design", &["json"]).pick_file() {
            Some(p) => std::fs::read_to_string(p).map(Some).map_err(|e| e.to_string()),
            None => Ok(None),
        }
    }
    #[cfg(mobile)]
    { Err("Use the file picker".into()) }
}

/// Which platform the UI runs on, so it can adapt (file handling, touch layout).
#[tauri::command]
fn platform() -> serde_json::Value {
    serde_json::json!({ "os": std::env::consts::OS, "arch": std::env::consts::ARCH, "mobile": cfg!(mobile) })
}

/// Desktop: "Save as" dialog. Mobile: write into Download/FlowPatch (or the app's documents
/// folder if that is not writable) and return the path, since there is no save dialog.
#[allow(unused_variables)]
fn save_file(app: &AppHandle, title: &str, label: &str, ext: &str, file_name: &str, content: &str) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        match rfd::FileDialog::new().set_title(title).add_filter(label, &[ext]).set_file_name(file_name).save_file() {
            Some(p) => { std::fs::write(&p, content).map_err(|e| e.to_string())?; Ok(Some(p.display().to_string())) }
            None => Ok(None),
        }
    }
    #[cfg(mobile)]
    {
        let mut dirs: Vec<PathBuf> = vec![PathBuf::from("/storage/emulated/0/Download/FlowPatch")];
        if let Ok(d) = app.path().document_dir() { dirs.push(d.join("FlowPatch")); }
        if let Ok(d) = app.path().app_data_dir() { dirs.push(d.join("exports")); }
        let mut last = String::from("no writable folder");
        for d in dirs {
            let p = d.join(file_name);
            match std::fs::create_dir_all(&d).and_then(|_| std::fs::write(&p, content)) {
                Ok(()) => return Ok(Some(p.display().to_string())),
                Err(e) => last = format!("{}: {e}", d.display()),
            }
        }
        Err(last)
    }
}

/// The Raspberry Pi's GPU garbles WebKitGTK's DMA-BUF renderer (the window fills with smeared lines),
/// so on a Pi the web view passes its frames through shared memory instead. Setting
/// WEBKIT_DISABLE_DMABUF_RENDERER yourself (0 keeps DMA-BUF on) overrides this.
/// Runs before Tauri starts any threads or the web view.
fn webview_workarounds() {
    const VAR: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    if !cfg!(target_os = "linux") || std::env::var_os(VAR).is_some() {
        return;
    }
    let model = std::fs::read_to_string("/proc/device-tree/model")
        .or_else(|_| std::fs::read_to_string("/sys/firmware/devicetree/base/model"))
        .unwrap_or_default();
    if is_raspberry_pi(&model) {
        std::env::set_var(VAR, "1");
    }
}

/// `model` is the device tree's model string, e.g. "Raspberry Pi 5 Model B Rev 1.0".
fn is_raspberry_pi(model: &str) -> bool {
    model.contains("Raspberry Pi")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    webview_workarounds();
    tauri::Builder::default()
        .setup(|app| {
            let settings = load_settings(app.handle());
            let hub = Hub::start(app.handle().clone(), &settings);
            let meter_stream = Arc::new(AtomicBool::new(false));
            // ~25 updates a second while meters are shown; sends only when the levels changed
            let (h, on, handle) = (hub.clone(), meter_stream.clone(), app.handle().clone());
            std::thread::spawn(move || {
                let mut last = String::new();
                loop {
                    if on.load(Ordering::Relaxed) {
                        // sorted, so the same levels serialise the same way and are not re-sent
                        let m: std::collections::BTreeMap<_, _> = h.meters().into_iter().collect();
                        let s = serde_json::to_string(&m).unwrap_or_default();
                        if s != last { let _ = handle.emit("meters", &m); last = s; }
                        std::thread::sleep(std::time::Duration::from_millis(40));
                    } else {
                        last.clear();
                        std::thread::sleep(std::time::Duration::from_millis(150));
                    }
                }
            });
            app.manage(AppState { hub, settings, meter_stream });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_state, get_log, route, apply, refresh, sim_online, sim_signal, device_setting, device_action, get_settings, set_settings, save_design, open_design, rename_device, rename_channel, clock_preferred, meters, meter_stream, export_diagnostics, save_text, platform])
        .run(tauri::generate_context!())
        .expect("error while running FlowPatch");
}

#[cfg(test)]
mod tests {
    use super::is_raspberry_pi;

    #[test]
    fn recognises_raspberry_pi_models() {
        // device-tree strings end with a NUL
        assert!(is_raspberry_pi("Raspberry Pi 5 Model B Rev 1.0\0"));
        assert!(is_raspberry_pi("Raspberry Pi 4 Model B Rev 1.4"));
        assert!(is_raspberry_pi("Raspberry Pi Compute Module 4 Rev 1.1"));
        assert!(!is_raspberry_pi(""));
        assert!(!is_raspberry_pi("Radxa ROCK 5B"));
    }
}
