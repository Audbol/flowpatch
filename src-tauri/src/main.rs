// Patchbay desktop: Rust backend (Dante discovery/control + simulator) behind the canvas UI.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod dante;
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
use tauri::{AppHandle, Manager, State};

struct AppState {
    hub: Arc<Hub>,
    settings: Settings,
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
        "format": "patchbay-diagnostics",
        "app": { "name": "Patchbay", "version": app.package_info().version.to_string() },
        "os": { "family": std::env::consts::OS, "arch": std::env::consts::ARCH },
        "createdMs": now_ms(),
        "settings": st.settings,
        "state": st.hub.snapshot(),
        "log": st.hub.logs(),
        "packets": st.hub.diag.all(),
        "design": design,
    });
    let file = rfd::FileDialog::new()
        .set_title("Save diagnostics")
        .add_filter("Patchbay diagnostics", &["json"])
        .set_file_name("patchbay-diagnostics.json")
        .save_file();
    match file {
        Some(p) => {
            std::fs::write(&p, serde_json::to_string_pretty(&bundle).unwrap()).map_err(|e| e.to_string())?;
            Ok(Some(p.display().to_string()))
        }
        None => Ok(None),
    }
}

/// Generic "save as" for exports (SVG of a canvas page, etc).
#[tauri::command(async)]
fn save_text(content: String, name: String, ext: String, label: String) -> Result<Option<String>, String> {
    match rfd::FileDialog::new().set_title("Export").add_filter(&label, &[ext.as_str()]).set_file_name(format!("{name}.{ext}")).save_file() {
        Some(p) => { std::fs::write(&p, content).map_err(|e| e.to_string())?; Ok(Some(p.display().to_string())) }
        None => Ok(None),
    }
}

#[tauri::command]
fn get_settings(st: State<AppState>) -> Settings { st.settings.clone() }

#[tauri::command]
fn set_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    let p = settings_path(&app).ok_or("no config directory")?;
    if let Some(dir) = p.parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
    std::fs::write(&p, serde_json::to_string_pretty(&settings).unwrap()).map_err(|e| e.to_string())?;
    app.restart();
}

#[tauri::command(async)]
fn save_design(json: String, name: String) -> Result<Option<String>, String> {
    let file = rfd::FileDialog::new()
        .set_title("Save Patchbay design")
        .add_filter("Patchbay design", &["pbd.json", "json"])
        .set_file_name(format!("{name}.pbd.json"))
        .save_file();
    match file {
        Some(p) => { std::fs::write(&p, json).map_err(|e| e.to_string())?; Ok(Some(p.display().to_string())) }
        None => Ok(None),
    }
}

#[tauri::command(async)]
fn open_design() -> Result<Option<String>, String> {
    match rfd::FileDialog::new().set_title("Open Patchbay design").add_filter("Patchbay design", &["json"]).pick_file() {
        Some(p) => std::fs::read_to_string(p).map(Some).map_err(|e| e.to_string()),
        None => Ok(None),
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let settings = load_settings(app.handle());
            let hub = Hub::start(app.handle().clone(), &settings);
            app.manage(AppState { hub, settings });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_state, get_log, route, apply, refresh, sim_online, get_settings, set_settings, save_design, open_design, rename_device, rename_channel, export_diagnostics, save_text])
        .run(tauri::generate_context!())
        .expect("error while running Patchbay");
}
