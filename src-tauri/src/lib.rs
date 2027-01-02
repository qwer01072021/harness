pub mod browser;
pub mod chat;
pub mod config_store;
pub mod context;
pub mod harness;
pub mod mcp;
pub mod permissions;
pub mod plugins;
pub mod proc_registry;
pub mod runtime;
pub mod serving;
pub mod tools;
pub mod updater;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, Theme, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::{oneshot, Mutex, Notify};

use crate::browser::BrowserManager;
use crate::chat::{
    build_dynamic_context, build_system_prompt, compact_conversation_history,
    get_context_breakdown_data, prune_old_reasoning_now, run_chat_turn, run_side_chat_turn,
    sync_dynamic_context,
};
use crate::config_store::{
    read_raw_config_file, save_knobs_to_config, save_raw_config_file, scan_local_configs,
    strata_install_dir, EditableKnobs, ModelProfileSummary,
};
use crate::harness::HarnessInfo;
use crate::mcp::{McpManager, McpServerConfig, McpServerView};
use crate::plugins::{
    create_plugin_scaffold, import_plugin_zip, load_plugins, plugins_root_dir, toggle_plugin, PluginView,
};
use crate::runtime::{
    collect_monitor_snapshot, fetch_json, read_log_tail, EngineManager, MonitorCollector, RuntimeSnapshot,
};
use crate::serving::{build_serving_snapshot, start_or_restart_gateway, ServingManager, ServingSnapshot};
use crate::tools::{
    delete_memory_note as tools_delete_memory_note, execute_builtin_tool,
    get_file_snapshot_diff as tools_get_file_snapshot_diff,
    get_git_file_diff as tools_get_git_file_diff,
    list_file_snapshots as tools_list_file_snapshots,
    list_memory_notes as tools_list_memory_notes,
    normalize_display_path, resolve_safe_path,
    save_memory_note as tools_save_memory_note,
    undo_file_snapshot as tools_undo_file_snapshot,
    TrackedJob,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn app_data_dir() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness")
}

fn user_settings_path() -> PathBuf {
    app_data_dir().join("settings.json")
}

/// One cloud (OpenAI-compatible) provider entry: endpoint + key + model list.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CloudProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub models: Vec<String>,
    pub context: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub language: String,
    pub theme: String,
    pub while_busy: String,
    pub done_sound: bool,
    pub approval_notify: bool,
    pub minimize_to_tray: bool,
    pub auto_start: bool,
    pub auto_load_model: bool,
    pub auto_chat_title: bool,
    #[serde(default)]
    pub next_turn_suggestion: bool,
    pub hide_failed_tools: bool,
    pub number_quotes: bool,
    pub font_mode: String,
    pub reading_font_size: u16,
    pub ui_scale: u16,
    pub reply_width: String,
    pub density: String,
    pub focus_mode: bool,
    pub default_permission_mode: String,
    pub default_reasoning_effort: String,
    pub compact_threshold_pct: u16,
    pub auto_compact_mode: String,
    pub electricity_price: f64,
    pub max_tool_rounds: usize,
    pub last_profile_id: String,
    pub serving_api_key: String,
    pub serving_lan: bool,
    pub workspace_layout: String,
    pub layout_sync_tools: bool,
    #[serde(default)]
    pub background_path: String,
    #[serde(default)]
    pub background_name: String,
    #[serde(default)]
    pub background_opacity: u16,
    #[serde(default)]
    pub background_blur: u16,
    #[serde(default)]
    pub background_fit: String,
    #[serde(default)]
    pub cloud_enabled: bool,
    #[serde(default)]
    pub cloud_base_url: String,
    #[serde(default)]
    pub cloud_api_key: String,
    #[serde(default)]
    pub cloud_model: String,
    #[serde(default = "default_cloud_context")]
    pub cloud_context: u64,
    /// Multiple cloud providers; `cloud_active_profile` selects the active one.
    #[serde(default)]
    pub cloud_profiles: Vec<CloudProfile>,
    #[serde(default)]
    pub cloud_active_profile: String,
    #[serde(default = "default_true")]
    pub auto_check_update: bool,
    #[serde(default)]
    pub skipped_update_version: String,
    #[serde(default)]
    pub update_channel_url: String,
}

fn default_cloud_context() -> u64 {
    131_072
}

fn default_true() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            language: "zh-CN".into(),
            theme: "light".into(),
            while_busy: "wait".into(),
            done_sound: false,
            approval_notify: true,
            minimize_to_tray: false,
            auto_start: false,
            auto_load_model: false,
            auto_chat_title: true,
            next_turn_suggestion: true,
            hide_failed_tools: false,
            number_quotes: false,
            font_mode: "roman_cn".into(),
            reading_font_size: 14,
            ui_scale: 100,
            reply_width: "comfortable".into(),
            density: "comfortable".into(),
            focus_mode: false,
            default_permission_mode: "default".into(),
            default_reasoning_effort: "high".into(),
            compact_threshold_pct: 80,
            auto_compact_mode: "auto".into(),
            electricity_price: 0.55,
            max_tool_rounds: 25,
            last_profile_id: String::new(),
            serving_api_key: String::new(),
            serving_lan: false,
            workspace_layout: "engineering".into(),
            layout_sync_tools: true,
            background_path: String::new(),
            background_name: String::new(),
            background_opacity: 100,
            background_blur: 0,
            background_fit: "cover".into(),
            cloud_enabled: false,
            cloud_base_url: String::new(),
            cloud_api_key: String::new(),
            cloud_model: String::new(),
            cloud_context: default_cloud_context(),
            cloud_profiles: Vec::new(),
            cloud_active_profile: String::new(),
            auto_check_update: true,
            skipped_update_version: String::new(),
            update_channel_url: String::new(),
        }
    }
}

fn read_settings_json() -> Value {
    let Ok(raw) = std::fs::read_to_string(user_settings_path()) else {
        return json!({});
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}))
}

fn write_settings_json(obj: &Value) -> Result<(), String> {
    let p = user_settings_path();
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let pretty = serde_json::to_string_pretty(obj).map_err(|e| format!("Serialize error: {e}"))?;
    crate::tools::atomic_write_string(&p, &format!("{pretty}\n")).map_err(|e| format!("Write settings failed: {e}"))
}

fn normalize_auto_compact_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "manual" => "manual".into(),
        "off" | "disabled" | "none" => "off".into(),
        _ => "auto".into(),
    }
}

impl AppSettings {
    /// The cloud provider entry currently selected in settings.
    fn active_cloud(&self) -> Option<&CloudProfile> {
        self.cloud_profiles
            .iter()
            .find(|p| p.id == self.cloud_active_profile)
            .or_else(|| self.cloud_profiles.first())
    }

    /// Normalize the cloud provider list: migrate the legacy single-config
    /// fields, fill missing ids/names, dedupe models and keep the active id
    /// pointing at a real entry.
    fn normalize_cloud(&mut self) {
        if self.cloud_profiles.is_empty() && !self.cloud_base_url.trim().is_empty() {
            let mut models: Vec<String> = Vec::new();
            let m = self.cloud_model.trim();
            if !m.is_empty() {
                models.push(m.to_string());
            }
            self.cloud_profiles.push(CloudProfile {
                id: "p1".into(),
                name: "默认服务商".into(),
                base_url: self.cloud_base_url.trim().to_string(),
                api_key: self.cloud_api_key.clone(),
                models,
                context: self.cloud_context.clamp(1024, 1_048_576),
            });
            self.cloud_active_profile = "p1".into();
        }
        for (i, p) in self.cloud_profiles.iter_mut().enumerate() {
            if p.id.trim().is_empty() {
                p.id = format!("p{}", i + 1);
            }
            if p.name.trim().is_empty() {
                p.name = format!("服务商 {}", i + 1);
            }
            p.base_url = p.base_url.trim().to_string();
            p.context = p.context.clamp(1024, 1_048_576);
            let mut seen: Vec<String> = Vec::new();
            for m in p.models.iter() {
                let t = m.trim();
                if !t.is_empty() && !seen.iter().any(|s| s == t) {
                    seen.push(t.to_string());
                }
            }
            p.models = seen;
        }
        if !self.cloud_profiles.iter().any(|p| p.id == self.cloud_active_profile) {
            self.cloud_active_profile = self
                .cloud_profiles
                .first()
                .map(|p| p.id.clone())
                .unwrap_or_default();
        }
        // Mirror the active entry into the legacy single-config fields so the
        // rest of the app (monitor, status bar, API gateway) keeps working.
        if let Some(p) = self.active_cloud() {
            let (base, key, ctx, first_model) = (
                p.base_url.clone(),
                p.api_key.clone(),
                p.context,
                p.models.first().cloned().unwrap_or_default(),
            );
            self.cloud_base_url = base;
            self.cloud_api_key = key;
            self.cloud_context = ctx;
            if self.cloud_model.trim().is_empty() {
                self.cloud_model = first_model;
            }
        }
    }

    /// Build the runtime cloud config from the active provider entry.
    fn cloud_runtime(&self) -> Option<runtime::CloudConfig> {
        if !self.cloud_enabled {
            return None;
        }
        let p = self.active_cloud()?;
        if p.base_url.trim().is_empty() {
            return None;
        }
        let model = if self.cloud_model.trim().is_empty() {
            p.models.first().cloned().unwrap_or_default()
        } else {
            self.cloud_model.trim().to_string()
        };
        Some(runtime::CloudConfig {
            base_url: p.base_url.trim().to_string(),
            api_key: p.api_key.clone(),
            model,
            max_context: p.context.clamp(1024, 1_048_576),
        })
    }
}

// ---- Windows DPAPI Secret Storage (zero external crates) ----

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for i in (0..hex.len()).step_by(2) {
        out.push(u8::from_str_radix(&hex[i..i + 2], 16).ok()?);
    }
    Some(out)
}

#[cfg(windows)]
mod win_sys {
    use std::ffi::c_void;
    #[repr(C)]
    pub struct DataBlob {
        pub cb_data: u32,
        pub pb_data: *mut u8,
    }
    #[link(name = "crypt32")]
    extern "system" {
        pub fn CryptProtectData(
            data_in: *const DataBlob,
            data_descr: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        pub fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_descr: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        pub fn LocalFree(hmem: *mut c_void) -> *mut c_void;
        pub fn CreateMutexW(attrs: *mut c_void, initial_owner: i32, name: *const u16) -> *mut c_void;
        pub fn GetLastError() -> u32;
    }
    #[link(name = "user32")]
    extern "system" {
        pub fn FindWindowW(class_name: *const u16, window_name: *const u16) -> *mut c_void;
        pub fn ShowWindow(hwnd: *mut c_void, cmd_show: i32) -> i32;
        pub fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
    }
}

fn protect_secret(plain: &str) -> String {
    if plain.is_empty() || plain.starts_with("dpapi:") {
        return plain.to_string();
    }
    #[cfg(windows)]
    unsafe {
        let mut bytes = plain.as_bytes().to_vec();
        let in_blob = win_sys::DataBlob {
            cb_data: bytes.len() as u32,
            pb_data: bytes.as_mut_ptr(),
        };
        let mut out_blob = win_sys::DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        if win_sys::CryptProtectData(
            &in_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0x01, // CRYPTPROTECT_UI_FORBIDDEN
            &mut out_blob,
        ) != 0
            && !out_blob.pb_data.is_null()
        {
            let slice = std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize);
            let encoded = format!("dpapi:{}", hex_encode(slice));
            win_sys::LocalFree(out_blob.pb_data as *mut _);
            return encoded;
        }
    }
    plain.to_string()
}

fn unprotect_secret(stored: &str) -> String {
    let Some(hex) = stored.strip_prefix("dpapi:") else {
        return stored.to_string();
    };
    #[cfg(windows)]
    if let Some(mut enc) = hex_decode(hex) {
        unsafe {
            let in_blob = win_sys::DataBlob {
                cb_data: enc.len() as u32,
                pb_data: enc.as_mut_ptr(),
            };
            let mut out_blob = win_sys::DataBlob {
                cb_data: 0,
                pb_data: std::ptr::null_mut(),
            };
            if win_sys::CryptUnprotectData(
                &in_blob,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0x01,
                &mut out_blob,
            ) != 0
                && !out_blob.pb_data.is_null()
            {
                let slice = std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize);
                let plain = String::from_utf8_lossy(slice).to_string();
                win_sys::LocalFree(out_blob.pb_data as *mut _);
                return plain;
            }
        }
    }
    String::new()
}

fn acquire_single_instance_lock() -> Option<usize> {
    #[cfg(windows)]
    unsafe {
        let name: Vec<u16> = "Local\\PersonalHarness_SingleInstance_v1\0".encode_utf16().collect();
        let h = win_sys::CreateMutexW(std::ptr::null_mut(), 0, name.as_ptr());
        if !h.is_null() && win_sys::GetLastError() == 183 {
            // ERROR_ALREADY_EXISTS: focus existing window and exit cleanly.
            let title: Vec<u16> = "Personal Harness\0".encode_utf16().collect();
            let hwnd = win_sys::FindWindowW(std::ptr::null(), title.as_ptr());
            if !hwnd.is_null() {
                win_sys::ShowWindow(hwnd, 9); // SW_RESTORE
                win_sys::SetForegroundWindow(hwnd);
            }
            return None;
        }
        return Some(h as usize);
    }
    #[cfg(not(windows))]
    {
        Some(1)
    }
}

// ---- Window geometry persistence ----

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedWindowState {
    width: u32,
    height: u32,
    x: Option<i32>,
    y: Option<i32>,
    maximized: bool,
}

fn window_state_file() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness").join("window_state.json")
}

fn restore_window_state(win: &tauri::WebviewWindow) {
    let Ok(raw) = std::fs::read_to_string(window_state_file()) else { return };
    let Ok(ws) = serde_json::from_str::<SavedWindowState>(&raw) else { return };
    if ws.width >= 800 && ws.width <= 4096 && ws.height >= 540 && ws.height <= 2600 {
        let _ = win.set_size(tauri::PhysicalSize::new(ws.width, ws.height));
    }
    if let (Some(x), Some(y)) = (ws.x, ws.y) {
        if x > -2000 && x < 8000 && y > -2000 && y < 6000 {
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
    if ws.maximized {
        let _ = win.maximize();
    }
}

fn save_window_state(win: &tauri::Window) {
    let maximized = win.is_maximized().unwrap_or(false);
    if win.is_minimized().unwrap_or(false) {
        return;
    }
    let size = win.inner_size().ok();
    let pos = win.outer_position().ok();
    let prev = std::fs::read_to_string(window_state_file())
        .ok()
        .and_then(|s| serde_json::from_str::<SavedWindowState>(&s).ok());
    let ws = SavedWindowState {
        width: if maximized { prev.as_ref().map(|p| p.width).unwrap_or(1280) } else { size.map(|s| s.width).unwrap_or(1280) },
        height: if maximized { prev.as_ref().map(|p| p.height).unwrap_or(840) } else { size.map(|s| s.height).unwrap_or(840) },
        x: if maximized { prev.as_ref().and_then(|p| p.x) } else { pos.map(|p| p.x) },
        y: if maximized { prev.as_ref().and_then(|p| p.y) } else { pos.map(|p| p.y) },
        maximized,
    };
    if let Ok(raw) = serde_json::to_string(&ws) {
        let _ = std::fs::write(window_state_file(), raw);
    }
}

fn load_app_settings() -> AppSettings {
    let obj = read_settings_json();
    let mut cfg: AppSettings = obj
        .get("app_settings")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    cfg.language = "zh-CN".into();
    cfg.max_tool_rounds = permissions::normalize_max_tool_rounds(cfg.max_tool_rounds);
    cfg.auto_compact_mode = normalize_auto_compact_mode(&cfg.auto_compact_mode);
    cfg.serving_api_key = unprotect_secret(&cfg.serving_api_key);
    cfg.cloud_api_key = unprotect_secret(&cfg.cloud_api_key);
    for p in &mut cfg.cloud_profiles {
        p.api_key = unprotect_secret(&p.api_key);
    }
    cfg.normalize_cloud();
    cfg
}

fn save_app_settings_disk(settings: &AppSettings) -> Result<(), String> {
    let mut obj = read_settings_json();
    let mut disk_cfg = settings.clone();
    disk_cfg.serving_api_key = protect_secret(&disk_cfg.serving_api_key);
    disk_cfg.cloud_api_key = protect_secret(&disk_cfg.cloud_api_key);
    for p in &mut disk_cfg.cloud_profiles {
        p.api_key = protect_secret(&p.api_key);
    }
    obj["app_settings"] = serde_json::to_value(&disk_cfg).map_err(|e| format!("Serialize settings failed: {e}"))?;
    write_settings_json(&obj)
}

fn load_custom_prompt() -> String {
    read_settings_json()
        .get("custom_system_prompt")
        .and_then(|s| s.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn save_custom_prompt(custom: &str) -> Result<(), String> {
    let mut obj = read_settings_json();
    obj["custom_system_prompt"] = json!(custom);
    write_settings_json(&obj)
}

fn load_builtin_prompt_override() -> String {
    read_settings_json()
        .get("builtin_system_prompt")
        .and_then(|s| s.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn save_builtin_prompt_override(override_text: &str) -> Result<(), String> {
    let mut obj = read_settings_json();
    obj["builtin_system_prompt"] = json!(override_text);
    write_settings_json(&obj)
}

fn apply_window_theme(app: &AppHandle, theme: &str) {
    let target = match theme.trim().to_ascii_lowercase().as_str() {
        "dark" | "starlight" | "life" | "death" | "time" | "space" | "reason" => Some(Theme::Dark),
        "light" => Some(Theme::Light),
        _ => None,
    };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_theme(target);
    }
}

#[cfg(windows)]
fn apply_windows_autostart(enabled: bool) -> Result<(), String> {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    let name = "PersonalHarness";
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("Cannot locate exe path: {e}"))?;
        let val = format!("\"{}\"", normalize_display_path(&exe).display());
        let out = Command::new("reg.exe")
            .args(["add", key, "/v", name, "/t", "REG_SZ", "/d", &val, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to run reg.exe: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
    } else {
        let _ = Command::new("reg.exe")
            .args(["delete", key, "/v", name, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    Ok(())
}

#[cfg(not(windows))]
fn apply_windows_autostart(_enabled: bool) -> Result<(), String> {
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
pub struct AttachmentPayload {
    pub kind: String,
    pub name: String,
    pub path: Option<String>,
    pub text: Option<String>,
    pub data_url: Option<String>,
}

pub struct SessionState {
    pub messages: Vec<Value>,
    pub workdir: PathBuf,
    pub workdir_announced: bool,
    pub model_name: String,
    pub reasoning_effort: String,
    pub permission_mode: String,
    pub custom_system_prompt: String,
    pub builtin_prompt_override: String,
    pub always_allowed_tools: HashSet<String>,
    pub allow_outside: bool,
    pub confirm_mutations: bool,
    pub busy: bool,
    pub turn_count: u64,
    pub step_count: u64,
    pub session_tokens: u64,
    pub last_metrics: Value,
    pub session_changed_files: HashMap<String, (u64, u64)>,
}

#[derive(Debug, Clone)]
pub struct SteerMessage {
    pub id: String,
    pub text: String,
    pub display_text: String,
    pub attachments: Vec<AttachmentPayload>,
}

#[derive(Clone)]
pub struct CancelHandle {
    pub id: u64,
    pub flag: Arc<AtomicBool>,
    pub notify: Arc<Notify>,
    pub steer_flag: Arc<AtomicBool>,
    pub steer_notify: Arc<Notify>,
}

impl CancelHandle {
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
        self.steer_notify.notify_waiters();
    }

    pub fn is_steered(&self) -> bool {
        self.steer_flag.load(Ordering::Relaxed)
    }

    pub fn request_steer(&self) {
        self.steer_flag.store(true, Ordering::Relaxed);
        self.steer_notify.notify_waiters();
    }

    pub fn clear_steer(&self) {
        self.steer_flag.store(false, Ordering::Relaxed);
    }
}

pub struct SharedState {
    pub runtime: Mutex<EngineManager>,
    pub monitor: Mutex<MonitorCollector>,
    pub browser: Mutex<BrowserManager>,
    pub serving: Mutex<ServingManager>,
    pub session: Mutex<SessionState>,
    pub settings: Mutex<AppSettings>,
    pub bg_jobs: Mutex<Vec<TrackedJob>>,
    pub pending_confirms: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    pub pending_questions: Mutex<HashMap<String, oneshot::Sender<String>>>,
    pub inject_queue: Mutex<Vec<SteerMessage>>,
    pub mcp: Mutex<McpManager>,
    pub cancel_flag: AtomicBool,
    pub next_turn_id: AtomicU64,
    pub active_cancel: Mutex<Option<CancelHandle>>,
    pub minimize_to_tray_flag: AtomicBool,
    pub exiting_flag: AtomicBool,
}

impl SharedState {
    fn new() -> Self {
        let raw_wd = if PathBuf::from(r"E:\AI-work").is_dir() {
            PathBuf::from(r"E:\AI-work")
        } else {
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
        };
        let default_wd = normalize_display_path(&raw_wd);
        let app_cfg = load_app_settings();
        let configs = scan_local_configs(None);
        let chosen_cfg = configs
            .iter()
            .find(|c| !app_cfg.last_profile_id.is_empty() && c.id == app_cfg.last_profile_id)
            .or_else(|| configs.first());
        let default_model = if app_cfg.cloud_enabled && !app_cfg.cloud_model.trim().is_empty() {
            app_cfg.cloud_model.trim().to_string()
        } else {
            chosen_cfg
                .map(|c| c.model_name.clone())
                .unwrap_or_else(|| "qwen4-35b-a3b-ud-q4_k_xl".into())
        };
        let mut rt = EngineManager::default();
        if let Some(first) = chosen_cfg {
            rt.active_config = Some(PathBuf::from(&first.path));
            rt.active_port = first.port;
        }
        if app_cfg.cloud_enabled && !app_cfg.cloud_base_url.trim().is_empty() {
            rt.cloud = app_cfg.cloud_runtime();
        }
        let custom_prompt = load_custom_prompt();
        let builtin_ov = load_builtin_prompt_override();
        let sys_prompt = build_system_prompt(
            &default_model,
            &builtin_ov,
            &custom_prompt,
            Some(&default_wd),
            &app_cfg.workspace_layout,
        );
        let tray_on = app_cfg.minimize_to_tray;
        let def_effort = app_cfg.default_reasoning_effort.clone();
        let def_perm = app_cfg.default_permission_mode.clone();
        let def_allow_outside = matches!(def_perm.as_str(), "guard" | "full");
        let def_confirm = matches!(def_perm.as_str(), "ask_all" | "default");
        let mut srv_mgr = ServingManager::default();
        srv_mgr.lan_sharing = app_cfg.serving_lan;
        if !app_cfg.serving_api_key.trim().is_empty() {
            srv_mgr.api_key = Some(app_cfg.serving_api_key.trim().to_string());
        }
        Self {
            runtime: Mutex::new(rt),
            monitor: Mutex::new(MonitorCollector::default()),
            browser: Mutex::new(BrowserManager::default()),
            serving: Mutex::new(srv_mgr),
            session: Mutex::new(SessionState {
                messages: vec![json!({ "role": "system", "content": sys_prompt })],
                workdir: default_wd,
                workdir_announced: false,
                model_name: default_model,
                reasoning_effort: def_effort,
                permission_mode: def_perm,
                custom_system_prompt: custom_prompt,
                builtin_prompt_override: builtin_ov,
                always_allowed_tools: HashSet::new(),
                allow_outside: def_allow_outside,
                confirm_mutations: def_confirm,
                busy: false,
                turn_count: 0,
                step_count: 0,
                session_tokens: 0,
                last_metrics: json!({}),
                session_changed_files: HashMap::new(),
            }),
            settings: Mutex::new(app_cfg),
            bg_jobs: Mutex::new(Vec::new()),
            pending_confirms: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            inject_queue: Mutex::new(Vec::new()),
            mcp: Mutex::new(McpManager::default()),
            cancel_flag: AtomicBool::new(false),
            next_turn_id: AtomicU64::new(1),
            active_cancel: Mutex::new(None),
            minimize_to_tray_flag: AtomicBool::new(tray_on),
            exiting_flag: AtomicBool::new(false),
        }
    }

    pub async fn begin_turn_cancel(&self) -> CancelHandle {
        let id = self.next_turn_id.fetch_add(1, Ordering::Relaxed);
        let handle = CancelHandle {
            id,
            flag: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
            steer_flag: Arc::new(AtomicBool::new(false)),
            steer_notify: Arc::new(Notify::new()),
        };
        self.cancel_flag.store(false, Ordering::Relaxed);
        *self.active_cancel.lock().await = Some(handle.clone());
        handle
    }

    pub async fn clear_turn_cancel(&self, id: u64) {
        let mut slot = self.active_cancel.lock().await;
        if slot.as_ref().map(|h| h.id) == Some(id) {
            *slot = None;
        }
    }

    pub async fn cancel_active_turn(&self) {
        self.cancel_flag.store(true, Ordering::Relaxed);
        if let Some(handle) = self.active_cancel.lock().await.as_ref() {
            handle.cancel();
        }
    }
}

#[derive(Serialize)]
struct AppBootstrap {
    configs: Vec<ModelProfileSummary>,
    plugins: Vec<PluginView>,
    mcp_servers: Vec<McpServerView>,
    plugins_dir: String,
    skills_dir: String,
    agents_dir: String,
    install_dir: String,
    data_dir: String,
    workdir: String,
    confirm_mutations: bool,
    reasoning_effort: String,
    permission_mode: String,
    model_name: String,
    app_version: String,
    app_settings: AppSettings,
}

#[tauri::command]
async fn get_bootstrap(state: tauri::State<'_, Arc<SharedState>>) -> Result<AppBootstrap, String> {
    let sess = state.session.lock().await;
    let app_settings = state.settings.lock().await.clone();
    let mcp_servers = {
        let mgr = state.mcp.lock().await;
        mgr.views_with_status()
    };
    Ok(AppBootstrap {
        configs: scan_local_configs(None),
        plugins: load_plugins(),
        mcp_servers,
        plugins_dir: normalize_display_path(&plugins_root_dir()).to_string_lossy().to_string(),
        skills_dir: normalize_display_path(&crate::harness::personal_skills_dir()).to_string_lossy().to_string(),
        agents_dir: normalize_display_path(&crate::harness::personal_agents_dir()).to_string_lossy().to_string(),
        install_dir: normalize_display_path(&strata_install_dir()).to_string_lossy().to_string(),
        data_dir: normalize_display_path(&app_data_dir()).to_string_lossy().to_string(),
        workdir: normalize_display_path(&sess.workdir).to_string_lossy().to_string(),
        confirm_mutations: sess.confirm_mutations,
        reasoning_effort: sess.reasoning_effort.clone(),
        permission_mode: sess.permission_mode.clone(),
        model_name: sess.model_name.clone(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        app_settings,
    })
}

#[tauri::command]
async fn list_configs() -> Result<Vec<ModelProfileSummary>, String> {
    Ok(scan_local_configs(None))
}

#[tauri::command]
async fn get_harness_info(state: tauri::State<'_, Arc<SharedState>>) -> Result<HarnessInfo, String> {
    let workdir = state.session.lock().await.workdir.clone();
    Ok(harness::load(&PathBuf::from(workdir)))
}

#[tauri::command]
async fn save_config_knobs(
    state: tauri::State<'_, Arc<SharedState>>,
    config_path: String,
    knobs: EditableKnobs,
) -> Result<ModelProfileSummary, String> {
    let saved = save_knobs_to_config(&PathBuf::from(&config_path), &knobs)?;
    let mut sess = state.session.lock().await;
    sess.model_name = saved.model_name.clone();
    Ok(saved)
}

#[tauri::command]
async fn read_config_raw(config_path: String) -> Result<String, String> {
    read_raw_config_file(&PathBuf::from(&config_path))
}

#[tauri::command]
async fn save_config_raw(
    state: tauri::State<'_, Arc<SharedState>>,
    config_path: String,
    raw_json: String,
) -> Result<ModelProfileSummary, String> {
    let saved = save_raw_config_file(&PathBuf::from(&config_path), &raw_json)?;
    let mut sess = state.session.lock().await;
    sess.model_name = saved.model_name.clone();
    Ok(saved)
}

#[tauri::command]
async fn start_engine(
    state: tauri::State<'_, Arc<SharedState>>,
    config_path: String,
    port: u16,
    model_name: String,
) -> Result<u32, String> {
    let mut rt = state.runtime.lock().await;
    let pid = rt.start_server(&PathBuf::from(&config_path), port)?;
    drop(rt);
    let mut sess = state.session.lock().await;
    sess.model_name = model_name;
    Ok(pid)
}

#[tauri::command]
async fn stop_engine(state: tauri::State<'_, Arc<SharedState>>) -> Result<bool, String> {
    let mut rt = state.runtime.lock().await;
    Ok(rt.stop_server())
}

#[tauri::command]
async fn get_runtime_snapshot(state: tauri::State<'_, Arc<SharedState>>) -> Result<RuntimeSnapshot, String> {
    let (pid, url, cloud_mode, cloud_model) = {
        let mut rt = state.runtime.lock().await;
        (
            rt.managed_pid(),
            rt.base_url(),
            rt.cloud_active(),
            rt.cloud.as_ref().map(|c| c.model.clone()).unwrap_or_default(),
        )
    };
    let health = fetch_json(&format!("{url}/health")).await;
    let status_url = format!("{url}/status");
    let metrics_url = format!("{url}/metrics");
    let (status, metrics) = if health.is_some() {
        tokio::join!(fetch_json(&status_url), fetch_json(&metrics_url))
    } else {
        (None, None)
    };
    Ok(RuntimeSnapshot {
        managed_pid: pid,
        strata_url: url,
        health,
        status,
        metrics,
        cloud_mode,
        cloud_model,
    })
}

#[tauri::command]
async fn get_session_overview(state: tauri::State<'_, Arc<SharedState>>) -> Result<Value, String> {
    let sess = state.session.lock().await;
    let mut jobs = state.bg_jobs.lock().await;
    let job_list: Vec<Value> = jobs
        .iter_mut()
        .map(|j| {
            let alive = matches!(j.child.try_wait(), Ok(None));
            json!({ "pid": j.pid, "command": j.command, "alive": alive })
        })
        .collect();
    Ok(json!({
        "workdir": sess.workdir.to_string_lossy(),
        "model_name": sess.model_name,
        "reasoning_effort": sess.reasoning_effort,
        "permission_mode": sess.permission_mode,
        "confirm_mutations": sess.confirm_mutations,
        "busy": sess.busy,
        "turn_count": sess.turn_count,
        "step_count": sess.step_count,
        "session_tokens": sess.session_tokens,
        "message_count": sess.messages.len(),
        "last_metrics": sess.last_metrics,
        "bg_jobs": job_list,
    }))
}

#[tauri::command]
async fn set_workdir(state: tauri::State<'_, Arc<SharedState>>, path: String) -> Result<String, String> {
    let trimmed = path.trim();
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_dir() {
        return Err(format!("Directory does not exist: {}", candidate.display()));
    }
    let canonical = normalize_display_path(
        &std::fs::canonicalize(&candidate).map_err(|e| format!("Invalid path: {e}"))?,
    );
    let mut sess = state.session.lock().await;
    sess.workdir = canonical.clone();
    if sess.messages.len() > 1 {
        sess.messages
            .push(json!({ "role": "user", "content": format!("[Workspace switched to: {}]", canonical.display()) }));
        sess.messages
            .push(json!({ "role": "assistant", "content": format!("Understood, workspace is now {}.", canonical.display()) }));
        sess.workdir_announced = true;
    } else {
        sess.workdir_announced = false;
    }
    Ok(canonical.to_string_lossy().to_string())
}

#[tauri::command]
async fn set_confirm_mutations(state: tauri::State<'_, Arc<SharedState>>, enabled: bool) -> Result<bool, String> {
    let mut sess = state.session.lock().await;
    sess.confirm_mutations = enabled;
    sess.permission_mode = if enabled { "default".into() } else { "auto".into() };
    Ok(enabled)
}

#[tauri::command]
async fn set_model_profile(
    state: tauri::State<'_, Arc<SharedState>>,
    model_name: String,
    config_path: Option<String>,
    port: Option<u16>,
) -> Result<String, String> {
    {
        let rt = state.runtime.lock().await;
        if rt.cloud_active() {
            return Err("云端 API 模式已启用，请先在设置中关闭后再切换本地模型。".into());
        }
    }
    {
        let mut rt = state.runtime.lock().await;
        if let Some(p) = config_path {
            rt.active_config = Some(PathBuf::from(p));
        }
        if let Some(pt) = port {
            rt.active_port = pt;
        }
    }
    let mut sess = state.session.lock().await;
    sess.model_name = model_name.clone();
    Ok(model_name)
}

#[tauri::command]
async fn set_reasoning_effort(state: tauri::State<'_, Arc<SharedState>>, effort: String) -> Result<String, String> {
    let normalized = match effort.trim().to_ascii_lowercase().as_str() {
        "off" | "none" => "off",
        "low" => "low",
        "medium" => "medium",
        "xhigh" | "max" => "xhigh",
        _ => "high",
    };
    let mut sess = state.session.lock().await;
    sess.reasoning_effort = normalized.to_string();
    Ok(sess.reasoning_effort.clone())
}

/// Queue a user steering message while the model is working.
/// When `interrupt` is true (default), the active LLM stream / approval wait is
/// interrupted immediately so the model adjusts course right away instead of
/// waiting for the whole step to finish.
/// Returns `{ "status": "idle" | "steering" | "queued", "id": ... }`.
#[tauri::command]
async fn inject_message(
    state: tauri::State<'_, Arc<SharedState>>,
    text: String,
    id: Option<String>,
    display_text: Option<String>,
    attachments: Option<Vec<AttachmentPayload>>,
    interrupt: Option<bool>,
) -> Result<Value, String> {
    let trimmed = text.trim();
    let atts = attachments.unwrap_or_default();
    if trimmed.is_empty() && atts.is_empty() {
        return Err("Cannot inject an empty message.".into());
    }
    let msg_id = id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            let seq = state.next_turn_id.fetch_add(1, Ordering::Relaxed);
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            format!("steer_{ts}_{seq}")
        });
    let disp = display_text
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| trimmed.to_string());
    let should_interrupt = interrupt.unwrap_or(true);

    // Lock order everywhere: session -> inject_queue (prevents race with turn exit).
    let is_busy = {
        let sess = state.session.lock().await;
        if !sess.busy {
            false
        } else {
            let mut q = state.inject_queue.lock().await;
            q.push(SteerMessage {
                id: msg_id.clone(),
                text: trimmed.to_string(),
                display_text: disp,
                attachments: atts,
            });
            true
        }
    };

    if !is_busy {
        return Ok(json!({ "status": "idle", "id": msg_id }));
    }

    if should_interrupt {
        if let Some(handle) = state.active_cancel.lock().await.as_ref() {
            handle.request_steer();
        }
        Ok(json!({ "status": "steering", "id": msg_id }))
    } else {
        Ok(json!({ "status": "queued", "id": msg_id }))
    }
}

#[tauri::command]
async fn set_permission_mode(state: tauri::State<'_, Arc<SharedState>>, mode: String) -> Result<String, String> {
    let normalized = match mode.trim().to_ascii_lowercase().as_str() {
        "ask_all" | "ask" => "ask_all",
        "auto" | "auto_smart" => "auto",
        "guard" | "high_risk" | "danger_only" => "guard",
        "full" | "fast" => "full",
        _ => "default",
    };
    let mut sess = state.session.lock().await;
    sess.permission_mode = normalized.to_string();
    sess.confirm_mutations = matches!(normalized, "ask_all" | "default");
    sess.allow_outside = matches!(normalized, "guard" | "full");
    Ok(sess.permission_mode.clone())
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3F) as usize] as char } else { '=' });
    }
    out
}

#[tauri::command]
async fn read_attachment_preview(path: String) -> Result<Value, String> {
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return Err(format!("File not found: {}", p.display()));
    }
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let mime = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    };

    if let Some(m) = mime {
        let bytes = std::fs::read(&p).map_err(|e| format!("Read image failed: {e}"))?;
        if bytes.len() > 4 * 1024 * 1024 {
            return Err("Image larger than 4 MB".into());
        }
        let b64 = encode_base64(&bytes);
        return Ok(json!({
            "kind": "image",
            "name": name,
            "path": p.to_string_lossy(),
            "size": bytes.len(),
            "data_url": format!("data:{m};base64,{b64}"),
        }));
    }

    let bytes = std::fs::read(&p).map_err(|e| format!("Read file failed: {e}"))?;
    let max_bytes = 40_000usize;
    let truncated = bytes.len() > max_bytes;
    let slice = &bytes[..bytes.len().min(max_bytes)];
    let mut text = String::from_utf8_lossy(slice).to_string();
    if truncated {
        text.push_str("\n... [truncated]");
    }
    Ok(json!({
        "kind": "text",
        "name": name,
        "path": p.to_string_lossy(),
        "size": bytes.len(),
        "text": text,
    }))
}

#[tauri::command]
async fn read_background_image(path: String) -> Result<Value, String> {
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return Err(format!("File not found: {}", p.display()));
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => return Err(format!("Unsupported image format: .{}", ext)),
    };
    let bytes = std::fs::read(&p).map_err(|e| format!("Read image failed: {e}"))?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("Background image larger than 16 MB".into());
    }
    let b64 = encode_base64(&bytes);
    Ok(json!({
        "name": p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "image".into()),
        "path": p.to_string_lossy(),
        "size": bytes.len(),
        "data_url": format!("data:{mime};base64,{b64}"),
    }))
}

fn load_background_bytes(path: &str) -> Result<(String, String), String> {
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return Err(format!("File not found: {}", p.display()));
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => return Err(format!("Unsupported image format: .{}", ext)),
    };
    let bytes = std::fs::read(&p).map_err(|e| format!("Read image failed: {e}"))?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("Background image larger than 16 MB".into());
    }
    let b64 = encode_base64(&bytes);
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "image".into());
    Ok((format!("data:{mime};base64,{b64}"), name))
}

#[tauri::command]
async fn load_background_persisted() -> Result<Value, String> {
    let settings = load_app_settings();
    if settings.background_path.trim().is_empty() {
        return Ok(json!({ "ok": true }));
    }
    match load_background_bytes(&settings.background_path) {
        Ok((data_url, name)) => Ok(json!({
            "ok": true,
            "data_url": data_url,
            "name": name,
            "opacity": settings.background_opacity,
            "blur": settings.background_blur,
            "fit": if settings.background_fit.is_empty() { "cover" } else { &settings.background_fit },
        })),
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

fn local_pet_dir() -> PathBuf {
    // Portable sidecar mode: prefer `<exe_dir>/local-pet` if a pack exists there,
    // so copying the application folder to another PC brings the companion along.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sidecar = dir.join("local-pet");
            if sidecar.join("pet.json").is_file() {
                return sidecar;
            }
        }
    }
    app_data_dir().join("local-pet")
}

fn local_pet_state_path() -> PathBuf {
    local_pet_dir().join("state.json")
}

fn local_pet_todos_path() -> PathBuf {
    local_pet_dir().join("todos.json")
}

fn local_pet_notes_path() -> PathBuf {
    local_pet_dir().join("notes.json")
}

fn local_pet_persona_path() -> PathBuf {
    local_pet_dir().join("persona.json")
}

fn read_local_pet_state_json() -> Value {
    let p = local_pet_state_path();
    let Ok(raw) = std::fs::read_to_string(&p) else {
        return json!({});
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}))
}

fn pet_window_height(w: f64) -> f64 {
    (w * 0.78).round() + 240.0
}

fn default_pet_pos(app: &AppHandle, w: f64, h: f64) -> Option<(i32, i32)> {
    let mon = app.primary_monitor().ok().flatten()?;
    let scale = mon.scale_factor();
    let size = mon.size();
    let pw = (w * scale).round() as i32;
    let ph = (h * scale).round() as i32;
    let margin_x = (20.0 * scale).round() as i32;
    let margin_y = (64.0 * scale).round() as i32;
    Some((
        (size.width as i32 - pw - margin_x).max(0),
        (size.height as i32 - ph - margin_y).max(0),
    ))
}

#[tauri::command]
async fn get_local_pet_pack() -> Result<Value, String> {
    let manifest_path = local_pet_dir().join("pet.json");
    if !manifest_path.is_file() {
        return Ok(json!({ "ok": false }));
    }
    let raw = match std::fs::read_to_string(&manifest_path) {
        Ok(s) => s,
        Err(e) => return Ok(json!({ "ok": false, "error": format!("Read pet.json failed: {e}") })),
    };
    let pack: Value = match serde_json::from_str::<Value>(&raw) {
        Ok(v) if v.is_object() => v,
        _ => return Ok(json!({ "ok": false, "error": "Invalid pet.json" })),
    };
    let mut available_files: Vec<String> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(local_pet_dir()) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.to_ascii_lowercase().ends_with(".webm") {
                        available_files.push(name.to_string());
                    }
                }
            }
        }
    }
    available_files.sort();
    Ok(json!({ "ok": true, "pack": pack, "availableFiles": available_files }))
}

#[tauri::command]
async fn get_local_pet_persona() -> Result<Value, String> {
    let p = local_pet_persona_path();
    if !p.is_file() {
        return Ok(json!({ "ok": false }));
    }
    let raw = std::fs::read_to_string(&p).map_err(|e| format!("Read pet persona failed: {e}"))?;
    let persona: Value = match serde_json::from_str::<Value>(&raw) {
        Ok(v) if v.is_object() => v,
        _ => return Ok(json!({ "ok": false })),
    };
    Ok(json!({ "ok": true, "persona": persona }))
}

#[tauri::command]
async fn save_local_pet_persona(persona: Value) -> Result<(), String> {
    if !local_pet_dir().is_dir() {
        return Ok(());
    }
    let pretty = serde_json::to_string_pretty(&persona).map_err(|e| format!("Serialize persona failed: {e}"))?;
    crate::tools::atomic_write_string(&local_pet_persona_path(), &format!("{pretty}\n"))
        .map_err(|e| format!("Write persona failed: {e}"))
}

#[tauri::command]
async fn get_local_pet_bounds(app: AppHandle) -> Result<Value, String> {
    let Some(win) = app.get_webview_window("local-pet") else {
        return Ok(json!({ "ok": false }));
    };
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let mon = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = mon else {
        return Ok(json!({ "ok": false }));
    };
    let mp = mon.position();
    let ms = mon.size();
    let scale = mon.scale_factor();
    Ok(json!({
        "ok": true,
        "win": { "x": pos.x, "y": pos.y, "w": size.width, "h": size.height },
        "mon": { "x": mp.x, "y": mp.y, "w": ms.width, "h": ms.height, "scale": scale },
    }))
}

#[tauri::command]
async fn move_local_pet_window(app: AppHandle, x: i32, y: i32) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("local-pet") {
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    Ok(())
}

fn classify_dropped_path(p: &std::path::Path) -> (&'static str, String) {
    if p.is_dir() {
        return ("folder", String::new());
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let kind = match ext.as_str() {
        "exe" | "lnk" | "url" | "appref-ms" => "app",
        "bat" | "cmd" | "ps1" | "vbs" | "vbe" | "jse" | "msi" | "reg" => "script",
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "svg" => "image",
        "txt" | "md" | "markdown" | "json" | "jsonc" | "yaml" | "yml" | "toml" | "xml"
        | "csv" | "log" | "rs" | "js" | "mjs" | "ts" | "tsx" | "jsx" | "py" | "go"
        | "java" | "c" | "cpp" | "h" | "hpp" | "cs" | "css" | "html" | "sql" | "sh"
        | "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" => "doc",
        _ => "other",
    };
    (kind, ext)
}

fn launch_path_with_shell(p: &std::path::Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        Command::new("cmd.exe")
            .args(["/c", "start", "", &p.to_string_lossy()])
            .current_dir(p.parent().unwrap_or_else(|| std::path::Path::new(".")))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to open path: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn open_dropped_path(path: String, force: Option<bool>) -> Result<Value, String> {
    let p = normalize_display_path(&PathBuf::from(path.trim()));
    if !p.exists() {
        return Ok(json!({ "ok": false, "error": "路径不存在" }));
    }
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| p.to_string_lossy().to_string());
    let (kind, ext) = classify_dropped_path(&p);
    if kind == "script" && !force.unwrap_or(false) {
        return Ok(json!({
            "ok": false,
            "needs_confirm": true,
            "kind": kind,
            "ext": ext,
            "name": name,
            "path": p.to_string_lossy(),
        }));
    }
    launch_path_with_shell(&p)?;
    Ok(json!({
        "ok": true,
        "kind": kind,
        "ext": ext,
        "name": name,
        "path": p.to_string_lossy(),
    }))
}

#[tauri::command]
async fn get_local_pet_state() -> Result<Value, String> {
    let st = read_local_pet_state_json();
    if st.as_object().map(|m| m.is_empty()).unwrap_or(true) {
        return Ok(json!({ "ok": false }));
    }
    Ok(json!({ "ok": true, "state": st }))
}

#[tauri::command]
async fn save_local_pet_state(state: Value) -> Result<(), String> {
    if !local_pet_dir().is_dir() {
        return Ok(());
    }
    let pretty = serde_json::to_string_pretty(&state).map_err(|e| format!("Serialize pet state failed: {e}"))?;
    crate::tools::atomic_write_string(&local_pet_state_path(), &format!("{pretty}\n"))
        .map_err(|e| format!("Write pet state failed: {e}"))
}

#[tauri::command]
async fn get_local_pet_todos() -> Result<Value, String> {
    let p = local_pet_todos_path();
    if !p.is_file() {
        return Ok(json!({ "ok": true, "todos": [] }));
    }
    let raw = std::fs::read_to_string(&p).map_err(|e| format!("Read pet todos failed: {e}"))?;
    let todos: Value = serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([]));
    Ok(json!({ "ok": true, "todos": todos }))
}

#[tauri::command]
async fn save_local_pet_todos(app: AppHandle, todos: Value) -> Result<(), String> {
    if !local_pet_dir().is_dir() {
        return Ok(());
    }
    let pretty = serde_json::to_string_pretty(&todos).map_err(|e| format!("Serialize pet todos failed: {e}"))?;
    crate::tools::atomic_write_string(&local_pet_todos_path(), &format!("{pretty}\n"))
        .map_err(|e| format!("Write pet todos failed: {e}"))?;
    let _ = app.emit("pet:todos_updated", &todos);
    Ok(())
}

#[tauri::command]
async fn get_local_pet_notes() -> Result<Value, String> {
    let p = local_pet_notes_path();
    if !p.is_file() {
        return Ok(json!({ "ok": true, "notes": [] }));
    }
    let raw = std::fs::read_to_string(&p).map_err(|e| format!("Read pet notes failed: {e}"))?;
    let notes: Value = serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([]));
    Ok(json!({ "ok": true, "notes": notes }))
}

#[tauri::command]
async fn save_local_pet_notes(app: AppHandle, notes: Value) -> Result<(), String> {
    if !local_pet_dir().is_dir() {
        return Ok(());
    }
    let pretty = serde_json::to_string_pretty(&notes).map_err(|e| format!("Serialize pet notes failed: {e}"))?;
    crate::tools::atomic_write_string(&local_pet_notes_path(), &format!("{pretty}\n"))
        .map_err(|e| format!("Write pet notes failed: {e}"))?;
    let _ = app.emit("pet:notes_updated", &notes);
    Ok(())
}

static PET_WEATHER_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, Value)>>> =
    std::sync::OnceLock::new();

#[tauri::command]
async fn get_local_pet_weather(force: Option<bool>) -> Result<Value, String> {
    let cache = PET_WEATHER_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    let force_refresh = force.unwrap_or(false);
    if !force_refresh {
        if let Ok(guard) = cache.lock() {
            if let Some((ts, ref val)) = *guard {
                if ts.elapsed().as_secs() < 1800 {
                    return Ok(val.clone());
                }
            }
        }
    }
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .user_agent("PersonalHarness-Pet/1.0")
        .build()
    {
        Ok(c) => c,
        Err(_) => return Ok(json!({ "ok": false })),
    };
    let resp = match client.get("https://wttr.in/?format=j1&lang=zh").send().await {
        Ok(r) if r.status().is_success() => r,
        _ => return Ok(json!({ "ok": false })),
    };
    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Ok(json!({ "ok": false })),
    };
    let cur = body
        .get("current_condition")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first());
    let area = body
        .get("nearest_area")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first());
    let city = area
        .and_then(|a| a.get("areaName"))
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|o| o.get("value"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let temp_c = cur
        .and_then(|c| c.get("temp_C"))
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<i32>().ok());
    let desc = cur
        .and_then(|c| {
            c.get("lang_zh")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|o| o.get("value"))
                .and_then(|v| v.as_str())
                .or_else(|| {
                    c.get("weatherDesc")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.first())
                        .and_then(|o| o.get("value"))
                        .and_then(|v| v.as_str())
                })
        })
        .unwrap_or("")
        .trim()
        .to_string();
    let humidity = cur
        .and_then(|c| c.get("humidity"))
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<i32>().ok());
    let wind_kmph = cur
        .and_then(|c| c.get("windspeedKmph"))
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<i32>().ok());
    let result = json!({
        "ok": temp_c.is_some() || !desc.is_empty(),
        "city": city,
        "tempC": temp_c,
        "desc": desc,
        "humidity": humidity,
        "windKmph": wind_kmph,
    });
    if result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((std::time::Instant::now(), result.clone()));
        }
    }
    Ok(result)
}

#[cfg(windows)]
#[repr(C)]
struct WinPoint {
    x: i32,
    y: i32,
}

#[cfg(windows)]
extern "system" {
    fn GetCursorPos(lp_point: *mut WinPoint) -> i32;
}

#[derive(Debug, Clone, Deserialize)]
struct HitRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

static PET_HIT_RECTS: std::sync::OnceLock<std::sync::Mutex<Vec<HitRect>>> = std::sync::OnceLock::new();
static PET_POLL_RUNNING: AtomicBool = AtomicBool::new(false);

fn hit_rects_store() -> &'static std::sync::Mutex<Vec<HitRect>> {
    PET_HIT_RECTS.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

#[tauri::command]
async fn set_local_pet_hit_rects(rects: Vec<HitRect>) -> Result<(), String> {
    if let Ok(mut guard) = hit_rects_store().lock() {
        *guard = rects;
    }
    Ok(())
}

fn spawn_pet_clickthrough_poller(app: AppHandle) {
    #[cfg(windows)]
    {
        if PET_POLL_RUNNING.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || {
            let mut last_ignore = false;
            loop {
                std::thread::sleep(std::time::Duration::from_millis(35));
                let Some(win) = app.get_webview_window("local-pet") else {
                    break;
                };
                let (Ok(pos), Ok(scale)) = (win.outer_position(), win.scale_factor()) else {
                    continue;
                };
                let mut pt = WinPoint { x: 0, y: 0 };
                let ok = unsafe { GetCursorPos(&mut pt) } != 0;
                if !ok {
                    continue;
                }
                let lx = (pt.x - pos.x) as f64 / scale.max(0.5);
                let ly = (pt.y - pos.y) as f64 / scale.max(0.5);
                let inside = if let Ok(rects) = hit_rects_store().lock() {
                    if rects.is_empty() {
                        // Safe default tight center silhouette before JS reports rects
                        lx >= 74.0 && lx <= 182.0 && ly >= 228.0 && ly <= 418.0
                    } else {
                        rects.iter().any(|r| {
                            lx >= r.x && lx <= r.x + r.w && ly >= r.y && ly <= r.y + r.h
                        })
                    }
                } else {
                    true
                };
                let should_ignore = !inside;
                if should_ignore != last_ignore {
                    let _ = win.set_ignore_cursor_events(should_ignore);
                    last_ignore = should_ignore;
                }
            }
            PET_POLL_RUNNING.store(false, Ordering::SeqCst);
        });
    }
}

#[tauri::command]
async fn open_local_pet_window(app: AppHandle) -> Result<(), String> {
    if !local_pet_dir().join("pet.json").is_file() {
        return Err("No local pet pack installed".into());
    }
    if let Some(win) = app.get_webview_window("local-pet") {
        let _ = win.show();
        let _ = win.unminimize();
        spawn_pet_clickthrough_poller(app);
        return Ok(());
    }
    let st = read_local_pet_state_json();
    let w = st
        .get("size")
        .and_then(|v| v.as_f64())
        .unwrap_or(256.0)
        .clamp(180.0, 440.0);
    let h = pet_window_height(w);
    let always_on_top = st.get("alwaysOnTop").and_then(|v| v.as_bool()).unwrap_or(true);
    let skip_taskbar = st.get("skipTaskbar").and_then(|v| v.as_bool()).unwrap_or(true);

    let win = WebviewWindowBuilder::new(&app, "local-pet", WebviewUrl::App("pet.html".into()))
        .title("Desktop Companion")
        .inner_size(w, h)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(always_on_top)
        .skip_taskbar(skip_taskbar)
        .build()
        .map_err(|e| format!("Create local-pet window failed: {e}"))?;

    let saved_x = st.get("x").and_then(|v| v.as_i64()).map(|v| v as i32);
    let saved_y = st.get("y").and_then(|v| v.as_i64()).map(|v| v as i32);
    if let (Some(x), Some(y)) = (saved_x, saved_y) {
        let _ = win.set_position(PhysicalPosition::new(x, y));
    } else if let Some((dx, dy)) = default_pet_pos(&app, w, h) {
        let _ = win.set_position(PhysicalPosition::new(dx, dy));
    }
    spawn_pet_clickthrough_poller(app);
    Ok(())
}

#[tauri::command]
async fn close_local_pet_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("local-pet") {
        let _ = win.close();
    }
    Ok(())
}

#[tauri::command]
async fn set_local_pet_window_opts(
    app: AppHandle,
    width: Option<f64>,
    height: Option<f64>,
    always_on_top: Option<bool>,
    skip_taskbar: Option<bool>,
) -> Result<(), String> {
    let Some(win) = app.get_webview_window("local-pet") else {
        return Ok(());
    };
    if let (Some(w), Some(h)) = (width, height) {
        let _ = win.set_size(LogicalSize::new(w.clamp(180.0, 440.0), h.clamp(340.0, 640.0)));
    }
    if let Some(top) = always_on_top {
        let _ = win.set_always_on_top(top);
    }
    if let Some(skip) = skip_taskbar {
        let _ = win.set_skip_taskbar(skip);
    }
    Ok(())
}

#[tauri::command]
async fn reset_local_pet_position(app: AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window("local-pet") else {
        return Ok(());
    };
    let st = read_local_pet_state_json();
    let w = st
        .get("size")
        .and_then(|v| v.as_f64())
        .unwrap_or(256.0)
        .clamp(180.0, 440.0);
    let h = pet_window_height(w);
    if let Some((dx, dy)) = default_pet_pos(&app, w, h) {
        let _ = win.set_position(PhysicalPosition::new(dx, dy));
    }
    Ok(())
}

#[tauri::command]
async fn show_main_window(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    Ok(())
}

#[tauri::command]
async fn read_local_pet_asset(file: String) -> Result<Value, String> {
    let trimmed = file.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || !trimmed.to_ascii_lowercase().ends_with(".webm")
    {
        return Err("Invalid local pet asset filename".into());
    }
    let path = local_pet_dir().join(trimmed);
    if !path.is_file() {
        return Ok(json!({ "ok": false, "error": "Asset not found" }));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("Read asset failed: {e}"))?;
    if bytes.len() > 24 * 1024 * 1024 {
        return Err("Local pet asset larger than 24 MB".into());
    }
    Ok(json!({
        "ok": true,
        "mime": "video/webm",
        "data_base64": encode_base64(&bytes),
    }))
}

#[tauri::command]
async fn read_local_pet_image(file: String) -> Result<Value, String> {
    let trimmed = file.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("Invalid local pet image filename".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else {
        return Err("Unsupported image extension".into());
    };
    let path = local_pet_dir().join(trimmed);
    if !path.is_file() {
        return Ok(json!({ "ok": false, "error": "Image not found" }));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("Read image failed: {e}"))?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("Local pet image larger than 8 MB".into());
    }
    Ok(json!({
        "ok": true,
        "mime": mime,
        "data_base64": encode_base64(&bytes),
    }))
}

fn build_sync_messages(sys_prompt: &str, turns: Vec<Value>) -> Vec<Value> {
    let mut msgs = vec![json!({ "role": "system", "content": sys_prompt })];
    for t in turns {
        if let (Some(role), Some(content)) = (t.get("role").and_then(|v| v.as_str()), t.get("content")) {
            if matches!(role, "user" | "assistant") {
                let mut msg = json!({ "role": role, "content": content });
                if role == "assistant" {
                    if let Some(rc) = t
                        .get("reasoning_content")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                    {
                        msg["reasoning_content"] = Value::String(rc.to_string());
                    }
                }
                msgs.push(msg);
            }
        }
    }
    msgs
}

#[tauri::command]
async fn sync_conversation(
    state: tauri::State<'_, Arc<SharedState>>,
    turns: Vec<Value>,
    workdir: Option<String>,
    turn_count: Option<u64>,
    step_count: Option<u64>,
    session_tokens: Option<u64>,
) -> Result<(), String> {
    state.cancel_flag.store(true, Ordering::Relaxed);
    let (model_name, builtin_override, custom_prompt, effective_workdir) = {
        let mut sess = state.session.lock().await;
        if sess.busy {
            return Err("Cannot switch conversation while busy.".into());
        }
        if let Some(wd) = workdir {
            let p = PathBuf::from(wd.trim());
            if p.is_dir() {
                if let Ok(canon) = std::fs::canonicalize(&p) {
                    sess.workdir = normalize_display_path(&canon);
                }
            }
        }
        (
            sess.model_name.clone(),
            sess.builtin_prompt_override.clone(),
            sess.custom_system_prompt.clone(),
            sess.workdir.clone(),
        )
    };
    let layout = state.settings.lock().await.workspace_layout.clone();
    let dyn_ctx = {
        let mcp = state.mcp.lock().await;
        build_dynamic_context(&effective_workdir, &mcp)
    };
    let sys_prompt = build_system_prompt(
        &model_name,
        &builtin_override,
        &custom_prompt,
        Some(&effective_workdir),
        &layout,
    );
    let mut msgs = build_sync_messages(&sys_prompt, turns);
    // Keep canonical dynamic context at messages[1] on resumed conversations so prefix KV
    // stays consistent across turns and the right context panel shows injected tokens immediately.
    if !dyn_ctx.trim().is_empty() {
        let dyn_msg = json!({
            "role": "system",
            "content": format!("{}\n{}", crate::chat::DYN_CONTEXT_MARKER, dyn_ctx.trim()),
        });
        msgs.insert(1.min(msgs.len()), dyn_msg);
    } else {
        sync_dynamic_context(&mut msgs, &dyn_ctx);
    }
    {
        let mut sess = state.session.lock().await;
        if sess.busy {
            return Err("Cannot switch conversation while busy.".into());
        }
        sess.messages = msgs;
        sess.always_allowed_tools.clear();
        sess.workdir_announced = sess.messages.len() > 2;
        sess.turn_count = turn_count.unwrap_or(0);
        sess.step_count = step_count.unwrap_or(0);
        sess.session_tokens = session_tokens.unwrap_or(0);
        sess.session_changed_files.clear();
    }
    state.inject_queue.lock().await.clear();
    Ok(())
}

#[tauri::command]
async fn list_workspace_files(state: tauri::State<'_, Arc<SharedState>>, rel_path: Option<String>) -> Result<Value, String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let mut jobs = state.bg_jobs.lock().await;
    Ok(execute_builtin_tool(
        "list_dir",
        &json!({ "path": rel_path.unwrap_or_else(|| ".".into()), "max_entries": 300 }),
        &workdir,
        allow_outside,
        &mut jobs,
    )
    .await)
}

#[tauri::command]
async fn list_workspace_entries(
    state: tauri::State<'_, Arc<SharedState>>,
    rel_path: Option<String>,
) -> Result<Value, String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let rel = rel_path.unwrap_or_else(|| ".".into());
    let dir = resolve_safe_path(&workdir, &rel, allow_outside)?;
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", dir.display()));
    }
    let mut folders = Vec::new();
    let mut files = Vec::new();
    let rd = std::fs::read_dir(&dir).map_err(|e| format!("Read directory failed: {e}"))?;
    for entry in rd.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".$") {
            continue;
        }
        let meta = entry.metadata().ok();
        let is_dir = p.is_dir();
        let size = if is_dir { 0 } else { meta.as_ref().map(|m| m.len()).unwrap_or(0) };
        let rel_child = if rel == "." || rel.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", rel.trim_end_matches('/'), name)
        };
        let obj = json!({
            "name": name,
            "rel_path": rel_child,
            "abs_path": normalize_display_path(&p).to_string_lossy(),
            "is_dir": is_dir,
            "size": size,
        });
        if is_dir {
            folders.push(obj);
        } else {
            files.push(obj);
        }
    }
    folders.sort_by(|a, b| {
        a.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase()
            .cmp(&b.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase())
    });
    files.sort_by(|a, b| {
        a.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase()
            .cmp(&b.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase())
    });
    folders.extend(files);
    Ok(json!({
        "ok": true,
        "workdir": workdir.to_string_lossy(),
        "rel_path": rel,
        "entries": folders,
    }))
}

#[tauri::command]
async fn ws_create_folder(state: tauri::State<'_, Arc<SharedState>>, rel_path: String) -> Result<(), String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let clean = rel_path.trim();
    if clean.is_empty() || clean == "." {
        return Err("文件夹名称不能为空".into());
    }
    let target = resolve_safe_path(&workdir, clean, allow_outside)?;
    std::fs::create_dir_all(&target).map_err(|e| format!("创建文件夹失败: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn ws_create_file(
    state: tauri::State<'_, Arc<SharedState>>,
    rel_path: String,
    content: Option<String>,
) -> Result<(), String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let clean = rel_path.trim();
    if clean.is_empty() {
        return Err("文件名不能为空".into());
    }
    let target = resolve_safe_path(&workdir, clean, allow_outside)?;
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&target, content.unwrap_or_default()).map_err(|e| format!("创建文件失败: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn ws_rename_entry(
    state: tauri::State<'_, Arc<SharedState>>,
    old_rel: String,
    new_name: String,
) -> Result<(), String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let clean_new = new_name.trim();
    if clean_new.is_empty() || clean_new.contains('/') || clean_new.contains('\\') || clean_new == ".." {
        return Err("无效的新名称".into());
    }
    let src = resolve_safe_path(&workdir, &old_rel, allow_outside)?;
    let Some(parent) = src.parent() else {
        return Err("无法确定父目录".into());
    };
    let dst = parent.join(clean_new);
    if !allow_outside && !dst.starts_with(&workdir) {
        return Err("目标路径超出工作区范围".into());
    }
    std::fs::rename(&src, &dst).map_err(|e| format!("重命名失败: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn ws_move_entry(
    state: tauri::State<'_, Arc<SharedState>>,
    src_rel: String,
    dest_dir_rel: String,
) -> Result<(), String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let src = resolve_safe_path(&workdir, &src_rel, allow_outside)?;
    let dst_dir = resolve_safe_path(&workdir, dest_dir_rel.trim(), allow_outside)?;
    if !dst_dir.is_dir() {
        return Err("目标路径不是有效文件夹".into());
    }
    let Some(file_name) = src.file_name() else {
        return Err("无效的源文件名".into());
    };
    let dst = dst_dir.join(file_name);
    if src == dst {
        return Ok(());
    }
    if src.is_dir() && dst.starts_with(&src) {
        return Err("不能将文件夹移动到自身子目录中".into());
    }
    std::fs::rename(&src, &dst).map_err(|e| format!("移动失败: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn ws_delete_entry(state: tauri::State<'_, Arc<SharedState>>, rel_path: String) -> Result<(), String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let target = resolve_safe_path(&workdir, &rel_path, allow_outside)?;
    if target == workdir {
        return Err("不能删除工作区根目录".into());
    }
    if !target.exists() {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let escaped = normalize_display_path(&target).to_string_lossy().replace('\'', "''");
        let ps_cmd = if target.is_dir() {
            format!(
                "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('{escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
            )
        } else {
            format!(
                "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('{escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
            )
        };
        if let Ok(out) = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &ps_cmd])
            .current_dir(std::env::temp_dir())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() {
                return Ok(());
            }
        }
    }
    if target.is_dir() {
        std::fs::remove_dir_all(&target).map_err(|e| format!("删除文件夹失败: {e}"))?;
    } else if target.exists() {
        std::fs::remove_file(&target).map_err(|e| format!("删除文件失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn get_workspace_changes(state: tauri::State<'_, Arc<SharedState>>) -> Result<Value, String> {
    let (workdir, session_changed) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.session_changed_files.clone())
    };
    let mut items: Vec<Value> = Vec::new();
    let mut is_git = false;

    #[cfg(windows)]
    let git_out = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&workdir)
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    #[cfg(not(windows))]
    let git_out = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&workdir)
        .output();

    let mut seen = std::collections::HashSet::new();
    if let Ok(out) = git_out {
        if out.status.success() {
            is_git = true;
            let txt = String::from_utf8_lossy(&out.stdout);
            for line in txt.lines().take(120) {
                if line.len() < 4 {
                    continue;
                }
                let code = line[..2].trim().to_string();
                let rel = line[3..].trim().trim_matches('"').to_string();
                let abs = normalize_display_path(&workdir.join(&rel)).to_string_lossy().to_string();
                seen.insert(abs.clone());
                let (add_l, rem_l) = session_changed.get(&abs).copied().unwrap_or((0, 0));
                items.push(json!({
                    "rel_path": rel,
                    "abs_path": abs,
                    "status": code,
                    "added": add_l,
                    "removed": rem_l,
                    "source": "git"
                }));
            }
        }
    }

    for (abs, (add_l, rem_l)) in session_changed {
        if !seen.contains(&abs) {
            let p = PathBuf::from(&abs);
            let rel = p.strip_prefix(&workdir).map(|r| r.to_string_lossy().to_string()).unwrap_or_else(|_| abs.clone());
            items.push(json!({
                "rel_path": rel,
                "abs_path": abs,
                "status": "M",
                "added": add_l,
                "removed": rem_l,
                "source": "session"
            }));
        }
    }

    Ok(json!({
        "is_git": is_git,
        "workdir": workdir.to_string_lossy(),
        "files": items,
    }))
}

#[tauri::command]
async fn run_terminal_command(
    state: tauri::State<'_, Arc<SharedState>>,
    command: String,
    cwd: Option<String>,
) -> Result<Value, String> {
    let workdir = {
        let sess = state.session.lock().await;
        sess.workdir.clone()
    };
    let start_dir = cwd
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| workdir.clone());

    let wrapped = format!(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
         $OutputEncoding = [System.Text.Encoding]::UTF8; \
         {}; \
         Write-Output \"`n__PH_CWD__:$((Get-Location).Path)\"",
        command
    );

    let out_res = tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        let cmd_out = Command::new("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", &wrapped])
            .current_dir(&start_dir)
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        #[cfg(not(windows))]
        let cmd_out = Command::new("sh")
            .args(["-lc", &command])
            .current_dir(&start_dir)
            .output();
        cmd_out
    })
    .await
    .map_err(|e| format!("Task join failed: {e}"))?
    .map_err(|e| format!("Failed to spawn terminal: {e}"))?;

    let raw_stdout = String::from_utf8_lossy(&out_res.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out_res.stderr).to_string();
    let mut final_cwd = workdir.to_string_lossy().to_string();
    let mut clean_lines = Vec::new();
    for line in raw_stdout.lines() {
        if let Some(rest) = line.strip_prefix("__PH_CWD__:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                final_cwd = trimmed.to_string();
            }
        } else {
            clean_lines.push(line);
        }
    }
    let stdout = clean_lines.join("\n").trim_end().to_string();

    Ok(json!({
        "ok": out_res.status.success(),
        "code": out_res.status.code().unwrap_or(-1),
        "stdout": stdout,
        "stderr": stderr.trim_end(),
        "cwd": final_cwd,
    }))
}

#[tauri::command]
async fn get_context_breakdown(
    state: tauri::State<'_, Arc<SharedState>>,
    max_context: Option<u64>,
) -> Result<Value, String> {
    let pct = state.settings.lock().await.compact_threshold_pct;
    Ok(get_context_breakdown_data(&state, max_context.unwrap_or(262_144), pct).await)
}

#[tauri::command]
async fn run_side_chat(
    state: tauri::State<'_, Arc<SharedState>>,
    messages: Vec<Value>,
) -> Result<Value, String> {
    run_side_chat_turn(&state, messages).await
}

#[tauri::command]
async fn quick_complete(
    state: tauri::State<'_, Arc<SharedState>>,
    system: String,
    user: String,
    max_tokens: Option<u32>,
) -> Result<String, String> {
    crate::chat::quick_complete_text(&state, system, user, max_tokens.unwrap_or(96)).await
}

#[tauri::command]
async fn get_serving_state(state: tauri::State<'_, Arc<SharedState>>) -> Result<ServingSnapshot, String> {
    Ok(build_serving_snapshot(state.inner()).await)
}

#[tauri::command]
async fn set_serving_config(
    state: tauri::State<'_, Arc<SharedState>>,
    api_key: Option<String>,
    clear_key: Option<bool>,
    lan_sharing: Option<bool>,
    pause_serving: Option<bool>,
) -> Result<ServingSnapshot, String> {
    let mut need_restart = false;
    {
        let mut srv = state.serving.lock().await;
        let mut app_cfg = state.settings.lock().await;
        if clear_key.unwrap_or(false) {
            srv.api_key = None;
            app_cfg.serving_api_key.clear();
        } else if let Some(k) = api_key {
            let trimmed = k.trim().to_string();
            srv.api_key = if trimmed.is_empty() { None } else { Some(trimmed.clone()) };
            app_cfg.serving_api_key = trimmed;
        }
        if let Some(lan) = lan_sharing {
            if srv.lan_sharing != lan {
                srv.lan_sharing = lan;
                app_cfg.serving_lan = lan;
                need_restart = true;
            }
        }
        if let Some(p) = pause_serving {
            srv.pause_serving = p;
        }
        let _ = save_app_settings_disk(&app_cfg);
    }
    if need_restart {
        start_or_restart_gateway(state.inner().clone()).await;
    }
    Ok(build_serving_snapshot(state.inner()).await)
}

#[tauri::command]
async fn clear_chat(state: tauri::State<'_, Arc<SharedState>>) -> Result<usize, String> {
    state.cancel_active_turn().await;
    let active_pid = proc_registry::take_active_foreground();
    if active_pid != 0 {
        crate::tools::kill_pid_tree(active_pid);
    }
    let mut jobs = state.bg_jobs.lock().await;
    let stopped = jobs.len();
    for mut j in jobs.drain(..) {
        let _ = j.child.kill();
        let _ = j.child.wait();
    }
    let mut sess = state.session.lock().await;
    let layout = state.settings.lock().await.workspace_layout.clone();
    let sys_prompt = build_system_prompt(&sess.model_name, &sess.builtin_prompt_override, &sess.custom_system_prompt, Some(&sess.workdir), &layout);
    sess.messages = vec![json!({ "role": "system", "content": sys_prompt })];
    sess.always_allowed_tools.clear();
    sess.workdir_announced = false;
    sess.turn_count = 0;
    sess.step_count = 0;
    sess.session_tokens = 0;
    sess.last_metrics = json!({});
    sess.session_changed_files.clear();
    state.inject_queue.lock().await.clear();
    Ok(stopped)
}

#[tauri::command]
async fn send_chat(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
    message: String,
    attachments: Option<Vec<AttachmentPayload>>,
) -> Result<(), String> {
    let shared = state.inner().clone();
    let att = attachments.unwrap_or_default();
    // Rebuild the base prompt on every new user turn so edited instruction files
    // and custom rules apply without restarting the app.
    {
        let mut sess = state.session.lock().await;
        if !sess.busy {
            let layout = state.settings.lock().await.workspace_layout.clone();
            let sys_prompt = build_system_prompt(
                &sess.model_name,
                &sess.builtin_prompt_override,
                &sess.custom_system_prompt,
                Some(&sess.workdir),
                &layout,
            );
            if let Some(first) = sess.messages.first_mut() {
                if first.get("role").and_then(|v| v.as_str()) == Some("system") {
                    first["content"] = json!(sys_prompt);
                }
            }
        }
    }
    let raw_rounds = state.settings.lock().await.max_tool_rounds;
    let max_rounds = permissions::normalize_max_tool_rounds(raw_rounds);
    // Reject duplicate concurrent sends and allocate the per-turn cancel token
    // BEFORE spawning so stop_chat immediately after send_chat can never race.
    {
        let sess = state.session.lock().await;
        if sess.busy {
            return Err("Generation already in progress.".into());
        }
    }
    let cancel_handle = state.begin_turn_cancel().await;
    tokio::spawn(async move {
        let turn_id = cancel_handle.id;
        if let Err(err) = run_chat_turn(app.clone(), &shared, message, att, max_rounds, cancel_handle).await {
            let _ = app.emit("chat:error", json!({ "message": err }));
        }
        shared.clear_turn_cancel(turn_id).await;
    });
    Ok(())
}

#[tauri::command]
async fn stop_chat(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
) -> Result<(), String> {
    state.cancel_active_turn().await;
    // Drain any undelivered steering messages so they cannot leak into the next turn.
    let undelivered: Vec<Value> = {
        let mut q = state.inject_queue.lock().await;
        q.drain(..)
            .map(|m| json!({ "id": m.id, "text": m.display_text }))
            .collect()
    };
    if !undelivered.is_empty() {
        let _ = app.emit("chat:steer_cancelled", json!({ "items": undelivered }));
    }
    // Kill a foreground tool child that is still running so "stop" is
    // immediate instead of waiting for the tool to finish or time out.
    let active_pid = proc_registry::take_active_foreground();
    if active_pid != 0 {
        crate::tools::kill_pid_tree(active_pid);
    }
    let mut pending = state.pending_confirms.lock().await;
    for (_, tx) in pending.drain() {
        let _ = tx.send(false);
    }
    let mut pq = state.pending_questions.lock().await;
    for (_, tx) in pq.drain() {
        let _ = tx.send("Cancelled".into());
    }
    Ok(())
}

#[tauri::command]
async fn resolve_ask_user(
    state: tauri::State<'_, Arc<SharedState>>,
    ask_id: String,
    answer: String,
) -> Result<bool, String> {
    let mut pq = state.pending_questions.lock().await;
    if let Some(tx) = pq.remove(&ask_id) {
        let _ = tx.send(answer);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn get_system_prompt_config(state: tauri::State<'_, Arc<SharedState>>) -> Result<Value, String> {
    let sess = state.session.lock().await;
    let layout = state.settings.lock().await.workspace_layout.clone();
    Ok(json!({
        "builtin": build_system_prompt(&sess.model_name, &sess.builtin_prompt_override, "", Some(&sess.workdir), &layout),
        "builtin_default": crate::chat::default_builtin_prompt(&sess.model_name),
        "builtin_override": sess.builtin_prompt_override,
        "custom": sess.custom_system_prompt,
    }))
}

#[tauri::command]
async fn save_builtin_prompt_config(
    state: tauri::State<'_, Arc<SharedState>>,
    builtin: String,
) -> Result<Value, String> {
    let mut sess = state.session.lock().await;
    let default = crate::chat::default_builtin_prompt(&sess.model_name);
    let trimmed = builtin.trim().to_string();
    // Saving text identical to the built-in default (or empty) clears the override.
    let override_text = if trimmed.is_empty() || trimmed == default.trim() {
        String::new()
    } else {
        builtin
    };
    save_builtin_prompt_override(&override_text)?;
    sess.builtin_prompt_override = override_text.clone();
    let layout = state.settings.lock().await.workspace_layout.clone();
    let full = build_system_prompt(
        &sess.model_name,
        &sess.builtin_prompt_override,
        &sess.custom_system_prompt,
        Some(&sess.workdir),
        &layout,
    );
    if !sess.messages.is_empty() {
        sess.messages[0] = json!({ "role": "system", "content": full });
    }
    Ok(json!({
        "builtin": full,
        "builtin_default": default,
        "builtin_override": sess.builtin_prompt_override,
        "custom": sess.custom_system_prompt,
    }))
}

#[tauri::command]
async fn save_system_prompt_config(
    state: tauri::State<'_, Arc<SharedState>>,
    custom: String,
) -> Result<Value, String> {
    save_custom_prompt(&custom)?;
    let layout = state.settings.lock().await.workspace_layout.clone();
    let mut sess = state.session.lock().await;
    sess.custom_system_prompt = custom.clone();
    let full = build_system_prompt(&sess.model_name, &sess.builtin_prompt_override, &custom, Some(&sess.workdir), &layout);
    if !sess.messages.is_empty() {
        sess.messages[0] = json!({ "role": "system", "content": full });
    }
    Ok(json!({
        "builtin": full,
        "builtin_default": crate::chat::default_builtin_prompt(&sess.model_name),
        "builtin_override": sess.builtin_prompt_override,
        "custom": sess.custom_system_prompt,
    }))
}

fn read_preview_at(resolved: std::path::PathBuf) -> Result<Value, String> {
    let size = std::fs::metadata(&resolved).map(|m| m.len()).unwrap_or(0);
    let ext = resolved
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "ico") {
        let bytes = std::fs::read(&resolved).map_err(|e| format!("Read failed: {e}"))?;
        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            _ => "application/octet-stream",
        };
        let b64 = encode_base64(&bytes);
        return Ok(json!({ "kind": "image", "ext": ext, "size": size, "data_url": format!("data:{mime};base64,{b64}"), "abs_path": resolved.to_string_lossy() }));
    }
    let bytes = std::fs::read(&resolved).map_err(|e| format!("Read failed: {e}"))?;
    let max_bytes = 512 * 1024usize;
    let slice = &bytes[..bytes.len().min(max_bytes)];
    let is_likely_binary = slice.iter().take(4096).filter(|&&b| b == 0).count() > 0;
    if is_likely_binary {
        return Ok(json!({
            "kind": "binary",
            "ext": ext,
            "size": size,
            "abs_path": resolved.to_string_lossy(),
        }));
    }
    let truncated = bytes.len() > max_bytes;
    let mut text = String::from_utf8_lossy(slice).to_string();
    if truncated {
        text.push_str("\n\n... [文件较大，预览已截断至前 512 KB；可点击“打开”使用默认编辑器查看完整内容]");
    }
    Ok(json!({
        "kind": if ext == "svg" { "svg" } else if ext == "html" || ext == "htm" { "html" } else { "text" },
        "ext": ext,
        "size": size,
        "truncated": truncated,
        "content": text,
        "abs_path": resolved.to_string_lossy(),
    }))
}

#[tauri::command]
async fn save_preview_file(
    state: tauri::State<'_, Arc<SharedState>>,
    path: String,
    content: String,
) -> Result<Value, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".into());
    }
    let resolved = {
        let p = std::path::PathBuf::from(trimmed);
        if p.is_absolute() {
            if !p.is_file() {
                return Err(format!("文件不存在或不是普通文件: {}", p.display()));
            }
            p
        } else {
            let (workdir, allow_outside) = {
                let sess = state.session.lock().await;
                (sess.workdir.clone(), sess.allow_outside)
            };
            let target = crate::tools::resolve_safe_path(&workdir, trimmed, allow_outside)?;
            if !target.is_file() {
                return Err(format!("文件不存在或不是普通文件: {}", target.display()));
            }
            target
        }
    };
    std::fs::write(&resolved, content.as_bytes()).map_err(|e| format!("保存失败: {e}"))?;
    let size = content.len() as u64;
    Ok(json!({
        "ok": true,
        "size": size,
        "abs_path": resolved.to_string_lossy(),
    }))
}

#[tauri::command]
async fn read_preview_file(
    state: tauri::State<'_, Arc<SharedState>>,
    rel_path: String,
) -> Result<Value, String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let resolved = crate::tools::resolve_safe_path(&workdir, &rel_path, allow_outside)?;
    read_preview_at(resolved)
}

// Read-only preview for files outside the workspace (referenced by absolute
// path from chat:preview events). No writes; user explicitly opened the file.
#[tauri::command]
async fn read_preview_file_abs(path: String) -> Result<Value, String> {
    let cleaned = normalize_display_path(&PathBuf::from(path.trim()));
    if !cleaned.is_file() {
        return Err(format!("File not found: {}", cleaned.display()));
    }
    read_preview_at(cleaned)
}

#[tauri::command]
async fn resolve_existing_path(
    state: tauri::State<'_, Arc<SharedState>>,
    target: String,
    candidates: Option<Vec<String>>,
) -> Result<Value, String> {
    let raw = target
        .trim()
        .trim_matches(|c| matches!(c, '`' | '"' | '\''))
        .trim();
    if raw.is_empty() {
        return Ok(json!({ "ok": false, "error": "路径为空" }));
    }

    // Strip optional trailing :line or :line:col suffix (e.g. chat.rs:145 or C:\a\b.rs:12:4)
    let mut line_num: Option<u64> = None;
    let stripped_line = {
        let parts: Vec<&str> = raw.rsplitn(3, ':').collect();
        if parts.len() >= 2 && parts[0].chars().all(|c| c.is_ascii_digit()) && !parts[0].is_empty() {
            let p1_is_digits = parts.len() == 3 && parts[1].chars().all(|c| c.is_ascii_digit()) && !parts[1].is_empty();
            let prefix_len = if p1_is_digits {
                raw.len() - parts[0].len() - parts[1].len() - 2
            } else {
                raw.len() - parts[0].len() - 1
            };
            let prefix = &raw[..prefix_len];
            // Avoid stripping Windows drive letter like "C:"
            if prefix.len() > 1 && !prefix.ends_with(['\\', '/']) {
                line_num = (if p1_is_digits { parts[1] } else { parts[0] }).parse::<u64>().ok();
                prefix
            } else {
                raw
            }
        } else {
            raw
        }
    };

    let clean_target = stripped_line
        .trim()
        .strip_prefix(r"\\?\")
        .unwrap_or(stripped_line.trim())
        .trim_end_matches(|c| matches!(c, '\\' | '/'));
    let clean_target = if clean_target.is_empty() { stripped_line.trim() } else { clean_target };
    let target_path = PathBuf::from(clean_target);

    if target_path.is_absolute() {
        let norm = normalize_display_path(&target_path);
        if norm.exists() {
            return Ok(json!({
                "ok": true,
                "path": norm.to_string_lossy(),
                "is_dir": norm.is_dir(),
                "line": line_num,
            }));
        }
        return Ok(json!({
            "ok": false,
            "error": format!("Path does not exist: {}", norm.display()),
            "tried": [norm.to_string_lossy()],
        }));
    }

    let rel_norm = clean_target
        .trim_start_matches("./")
        .trim_start_matches(".\\")
        .replace('/', std::path::MAIN_SEPARATOR_STR)
        .replace('\\', std::path::MAIN_SEPARATOR_STR);

    let workdir = state.session.lock().await.workdir.clone();
    let mut bases: Vec<PathBuf> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_base = |p: PathBuf| {
        let norm = normalize_display_path(&p);
        let dir = if norm.is_dir() {
            norm
        } else if norm.is_file() {
            match norm.parent() {
                Some(parent) => parent.to_path_buf(),
                None => return,
            }
        } else {
            return;
        };
        let key = dir.to_string_lossy().to_ascii_lowercase();
        if seen.insert(key) {
            bases.push(dir);
        }
    };

    if let Some(cands) = candidates {
        for c in cands.into_iter().take(40) {
            let trimmed = c.trim().strip_prefix(r"\\?\").unwrap_or(c.trim());
            if trimmed.is_empty() {
                continue;
            }
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                push_base(p);
            }
        }
    }
    push_base(workdir);

    let mut tried = Vec::new();
    for base in bases {
        let joined = normalize_display_path(&base.join(&rel_norm));
        if joined.exists() {
            return Ok(json!({
                "ok": true,
                "path": joined.to_string_lossy(),
                "is_dir": joined.is_dir(),
                "line": line_num,
            }));
        }
        tried.push(joined.to_string_lossy().to_string());
    }

    Ok(json!({
        "ok": false,
        "error": format!("未找到路径: {clean_target}"),
        "tried": tried,
    }))
}

#[tauri::command]
async fn browser_ui_action(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
    tool: String,
    args: Value,
) -> Result<Value, String> {
    let allowed = matches!(
        tool.as_str(),
        "browser_open"
            | "browser_snapshot"
            | "browser_click"
            | "browser_hover"
            | "browser_type"
            | "browser_press"
            | "browser_scroll"
            | "browser_set_viewport"
            | "browser_set_mode"
            | "browser_demo"
    );
    if !allowed {
        return Err(format!("Unsupported browser UI action: {tool}"));
    }
    if tool == "browser_open" {
        if let Some(u) = args.get("url").and_then(|v| v.as_str()).map(|s| s.trim()) {
            if u.contains("://") {
                match crate::permissions::classify_url(u) {
                    crate::permissions::UrlClass::InvalidScheme => {
                        return Err("仅允许 http://、https:// 或工作区相对 .html 路径".into());
                    }
                    crate::permissions::UrlClass::MetadataBlocked => {
                        return Err("已拦截云元数据或链路本地地址访问".into());
                    }
                    _ => {}
                }
            }
        }
    }
    let workdir = {
        let sess = state.session.lock().await;
        sess.workdir.clone()
    };
    let app_ev = app.clone();
    let tool_c = tool.clone();
    let mut br = state.browser.lock().await;
    let mut res = tokio::task::block_in_place(|| {
        br.call_with_events(&tool_c, &args, &workdir, |ev| {
            if let Some(frame) = ev.get("frame").and_then(|v| v.as_str()) {
                let _ = app_ev.emit("chat:browser_frame", json!({
                    "tool": ev.get("tool").and_then(|v| v.as_str()).unwrap_or(&tool_c),
                    "url": ev.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                    "title": ev.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                    "action": ev.get("action").and_then(|v| v.as_str()).unwrap_or(""),
                    "cursor": ev.get("cursor").cloned().unwrap_or(Value::Null),
                    "viewport": ev.get("viewport").cloned().unwrap_or(Value::Null),
                    "headed": ev.get("headed").and_then(|v| v.as_bool()).unwrap_or(false),
                    "frame": frame,
                    "is_browser": true,
                }));
            }
        })
    });
    if let Some(frame) = res.get("frame").and_then(|v| v.as_str()).map(|s| s.to_string()) {
        let url = res.pointer("/snapshot/url").or_else(|| res.pointer("/audit/url")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let title = res.pointer("/snapshot/title").or_else(|| res.pointer("/audit/title")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let _ = app.emit("chat:browser_frame", json!({
            "tool": tool,
            "url": url,
            "title": title,
            "action": res.get("action").and_then(|v| v.as_str()).unwrap_or(""),
            "cursor": res.get("cursor").cloned().unwrap_or(Value::Null),
            "viewport": res.get("viewport").or_else(|| res.pointer("/snapshot/viewport")).cloned().unwrap_or(Value::Null),
            "headed": res.get("headed").and_then(|v| v.as_bool()).unwrap_or(false),
            "frame": frame,
            "is_browser": true,
        }));
    }
    if let Some(obj) = res.as_object_mut() {
        obj.remove("frame");
    }
    Ok(res)
}

#[cfg(test)]
mod preview_tests {
    use super::read_preview_at;

    #[test]
    fn read_preview_text_file() {
        let dir = std::env::temp_dir().join("strata_preview_test");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("sample.txt");
        std::fs::write(&f, "hello outside workspace").unwrap();
        let v = read_preview_at(f.clone()).unwrap();
        assert_eq!(v["kind"], "text");
        assert_eq!(v["content"], "hello outside workspace");
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn read_preview_missing_file_errors() {
        let v = read_preview_at(std::path::PathBuf::from("Z:\\nope\\missing.txt"));
        assert!(v.is_err());
    }
}

#[tauri::command]
async fn get_monitor_snapshot(
    state: tauri::State<'_, Arc<SharedState>>,
    all_requests: Option<bool>,
) -> Result<Value, String> {
    let url = {
        let rt = state.runtime.lock().await;
        rt.base_url()
    };
    let price = state.settings.lock().await.electricity_price;
    Ok(collect_monitor_snapshot(&state.monitor, &url, all_requests.unwrap_or(false), price).await)
}

#[tauri::command]
async fn get_app_settings(state: tauri::State<'_, Arc<SharedState>>) -> Result<AppSettings, String> {
    Ok(state.settings.lock().await.clone())
}

#[tauri::command]
async fn set_context_conv(conv_id: String) -> Result<(), String> {
    crate::context::set_current_conv(conv_id);
    Ok(())
}

#[tauri::command]
async fn get_context_dashboard(state: tauri::State<'_, Arc<SharedState>>) -> Result<Value, String> {
    Ok(crate::context::build_dashboard(&state).await)
}

#[tauri::command]
async fn get_context_insights(days: Option<u32>) -> Result<Value, String> {
    Ok(crate::context::build_insights(days.unwrap_or(7)))
}

#[tauri::command]
async fn check_app_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
) -> Result<updater::UpdateInfo, String> {
    let endpoint = state.settings.lock().await.update_channel_url.clone();
    updater::check_update(&app, Some(endpoint.as_str())).await
}

#[tauri::command]
async fn install_app_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
) -> Result<(), String> {
    let endpoint = state.settings.lock().await.update_channel_url.clone();
    updater::download_and_install_update(&app, state.inner(), Some(endpoint.as_str())).await
}

pub async fn cleanup_before_exit(state: &SharedState) {
    {
        let mut rt = state.runtime.lock().await;
        rt.stop_server();
    }
    {
        let mut br = state.browser.lock().await;
        br.stop();
    }
    {
        let mut jobs = state.bg_jobs.lock().await;
        for mut j in jobs.drain(..) {
            crate::tools::kill_pid_tree(j.pid);
            let _ = j.child.kill();
            let _ = j.child.wait();
        }
    }
    {
        let mut mgr = state.mcp.lock().await;
        mgr.shutdown_all().await;
    }
    {
        let srv = state.serving.lock().await;
        srv.shutdown_notify.notify_waiters();
    }
    proc_registry::clear_all();
}

#[tauri::command]
async fn save_app_settings(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
    mut settings: AppSettings,
) -> Result<AppSettings, String> {
    settings.language = "zh-CN".into();
    settings.max_tool_rounds = permissions::normalize_max_tool_rounds(settings.max_tool_rounds);
    settings.auto_compact_mode = normalize_auto_compact_mode(&settings.auto_compact_mode);
    settings.normalize_cloud();
    settings.compact_threshold_pct = settings.compact_threshold_pct.clamp(50, 95);
    settings.reading_font_size = settings.reading_font_size.clamp(12, 22);
    settings.ui_scale = settings.ui_scale.clamp(85, 140);
    if settings.workspace_layout != "knowledge" {
        settings.workspace_layout = "engineering".into();
    }
    apply_windows_autostart(settings.auto_start)?;
    save_app_settings_disk(&settings)?;
    apply_window_theme(&app, &settings.theme);
    state
        .minimize_to_tray_flag
        .store(settings.minimize_to_tray, Ordering::Relaxed);
    *state.settings.lock().await = settings.clone();
    {
        let mut rt = state.runtime.lock().await;
        rt.cloud = settings.cloud_runtime();
    }
    {
        let mut sess = state.session.lock().await;
        if settings.cloud_enabled && !settings.cloud_model.trim().is_empty() {
            sess.model_name = settings.cloud_model.trim().to_string();
        }
    }
    {
        let mut sess = state.session.lock().await;
        let full = build_system_prompt(
            &sess.model_name,
            &sess.builtin_prompt_override,
            &sess.custom_system_prompt,
            Some(&sess.workdir),
            &settings.workspace_layout,
        );
        if !sess.messages.is_empty() {
            sess.messages[0] = json!({ "role": "system", "content": full });
        }
    }
    Ok(settings)
}

#[tauri::command]
async fn test_cloud_connection(base_url: String, api_key: String) -> Result<Value, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("API 地址不能为空".into());
    }
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err("API 地址必须以 http:// 或 https:// 开头".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("HTTP 客户端错误: {e}"))?;
    let mut req = client.get(crate::runtime::api_url(base, "/v1/models"));
    let key = api_key.trim();
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("连接失败: {e}（请检查地址、网络或防火墙）"))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        let snippet: String = text.chars().take(200).collect();
        return Err(format!("服务返回 HTTP {status}: {snippet}"));
    }
    let parsed: Value = resp.json().await.map_err(|e| format!("响应解析失败: {e}"))?;
    let models: Vec<String> = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "ok": true,
        "count": models.len(),
        "models": models.into_iter().take(20).collect::<Vec<_>>(),
    }))
}

#[tauri::command]
async fn set_window_theme(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
    theme: String,
) -> Result<String, String> {
    let norm = match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => "dark",
        "starlight" => "starlight",
        "life" => "life",
        "death" => "death",
        "time" => "time",
        "space" => "space",
        "reason" => "reason",
        "system" => "system",
        _ => "light",
    }
    .to_string();
    apply_window_theme(&app, &norm);
    let mut cfg = state.settings.lock().await;
    cfg.theme = norm.clone();
    let _ = save_app_settings_disk(&cfg);
    Ok(norm)
}

#[tauri::command]
async fn open_file_external(state: tauri::State<'_, Arc<SharedState>>, path: String) -> Result<(), String> {
    let (workdir, allow_outside) = {
        let sess = state.session.lock().await;
        (sess.workdir.clone(), sess.allow_outside)
    };
    let resolved = normalize_display_path(
        &crate::tools::resolve_safe_path(&workdir, &path, true).unwrap_or_else(|_| PathBuf::from(path.trim())),
    );
    let _ = allow_outside;
    if !resolved.exists() {
        return Err(format!("Path does not exist: {}", resolved.display()));
    }
    #[cfg(windows)]
    {
        Command::new("cmd.exe")
            .args(["/c", "start", "", &resolved.to_string_lossy()])
            .current_dir(std::env::temp_dir())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to open file: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn reveal_in_explorer(path: String) -> Result<(), String> {
    let p = normalize_display_path(&PathBuf::from(path.trim()));
    if !p.exists() {
        return Err(format!("Path does not exist: {}", p.display()));
    }
    #[cfg(windows)]
    {
        Command::new("explorer.exe")
            .arg(format!("/select,{}", p.display()))
            .spawn()
            .map_err(|e| format!("Failed to reveal file: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn list_file_snapshots(state: tauri::State<'_, Arc<SharedState>>) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    Ok(tools_list_file_snapshots(&wd))
}

#[tauri::command]
async fn get_file_snapshot_diff(
    state: tauri::State<'_, Arc<SharedState>>,
    id: String,
) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    tools_get_file_snapshot_diff(&wd, &id)
}

#[tauri::command]
async fn undo_file_snapshot(
    state: tauri::State<'_, Arc<SharedState>>,
    id: String,
) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    tools_undo_file_snapshot(&wd, &id)
}

#[tauri::command]
async fn get_git_file_diff(
    state: tauri::State<'_, Arc<SharedState>>,
    rel_path: String,
) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    tools_get_git_file_diff(&wd, &rel_path)
}

#[tauri::command]
async fn list_memory_notes(state: tauri::State<'_, Arc<SharedState>>) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    Ok(tools_list_memory_notes(&wd))
}

#[tauri::command]
async fn save_memory_note(
    state: tauri::State<'_, Arc<SharedState>>,
    scope: String,
    key: String,
    content: String,
) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    Ok(tools_save_memory_note(&wd, &scope, &key, &content))
}

#[tauri::command]
async fn delete_memory_note(
    state: tauri::State<'_, Arc<SharedState>>,
    scope: String,
    key: String,
) -> Result<Value, String> {
    let wd = state.session.lock().await.workdir.clone();
    Ok(tools_delete_memory_note(&wd, &scope, &key))
}

#[tauri::command]
async fn export_text_to_downloads(filename: String, content: String) -> Result<String, String> {
    let safe_name: String = filename
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect();
    let safe_name = safe_name.trim().trim_matches('.').to_string();
    let final_name = if safe_name.is_empty() {
        "conversation.md".to_string()
    } else {
        safe_name
    };
    let dl_dir = std::env::var("USERPROFILE")
        .map(|u| PathBuf::from(u).join("Downloads"))
        .unwrap_or_else(|_| std::env::temp_dir());
    let _ = std::fs::create_dir_all(&dl_dir);
    let mut target = dl_dir.join(&final_name);
    if target.exists() {
        let stem = target.file_stem().and_then(|s| s.to_str()).unwrap_or("export").to_string();
        let ext = target.extension().and_then(|s| s.to_str()).unwrap_or("txt").to_string();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        target = dl_dir.join(format!("{stem}_{ts}.{ext}"));
    }
    std::fs::write(&target, content.as_bytes()).map_err(|e| format!("Export failed: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
async fn export_config_bundle(state: tauri::State<'_, Arc<SharedState>>) -> Result<String, String> {
    let wd = state.session.lock().await.workdir.clone();
    let mut cfg = load_app_settings();
    // Never export plaintext API keys in portable backup bundles.
    cfg.cloud_api_key.clear();
    cfg.serving_api_key.clear();
    for p in &mut cfg.cloud_profiles {
        p.api_key.clear();
    }
    let bundle = json!({
        "format": "personal-harness-backup-v1",
        "exported_at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        "api_keys_included": false,
        "app_settings": cfg,
        "custom_system_prompt": load_custom_prompt(),
        "memory_notes": tools_list_memory_notes(&wd),
        "mcp_servers": McpManager::load_configs(),
        "skills_files": crate::harness::export_dir_text_files(&crate::harness::personal_skills_dir()),
        "agents_files": crate::harness::export_dir_text_files(&crate::harness::personal_agents_dir()),
    });
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let dl_dir = std::env::var("USERPROFILE")
        .map(|u| PathBuf::from(u).join("Downloads"))
        .unwrap_or_else(|_| std::env::temp_dir());
    let _ = std::fs::create_dir_all(&dl_dir);
    let target = dl_dir.join(format!("personal-harness-backup-{ts}.json"));
    let text = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
    std::fs::write(&target, text.as_bytes()).map_err(|e| format!("Export backup failed: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
async fn import_config_bundle(state: tauri::State<'_, Arc<SharedState>>, path: String) -> Result<Value, String> {
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("Cannot read backup file: {e}"))?;
    let bundle: Value = serde_json::from_str(&raw).map_err(|e| format!("Invalid backup JSON: {e}"))?;
    if bundle.get("format").and_then(|v| v.as_str()) != Some("personal-harness-backup-v1") {
        return Err("Unrecognized backup file format.".into());
    }
    let mut restored_notes = 0usize;
    if let Some(prompt) = bundle.get("custom_system_prompt").and_then(|v| v.as_str()) {
        save_custom_prompt(prompt)?;
    }
    let wd = state.session.lock().await.workdir.clone();
    if let Some(mem) = bundle.get("memory_notes") {
        for scope in ["workspace", "global"] {
            if let Some(arr) = mem.get(scope).and_then(|v| v.as_array()) {
                for item in arr {
                    if let (Some(k), Some(c)) = (
                        item.get("key").and_then(|v| v.as_str()),
                        item.get("content").and_then(|v| v.as_str()),
                    ) {
                        let _ = tools_save_memory_note(&wd, scope, k, c);
                        restored_notes += 1;
                    }
                }
            }
        }
    }
    let restored_skills = crate::harness::restore_dir_text_files(
        &crate::harness::personal_skills_dir(),
        bundle.get("skills_files"),
    );
    let restored_agents = crate::harness::restore_dir_text_files(
        &crate::harness::personal_agents_dir(),
        bundle.get("agents_files"),
    );
    Ok(json!({
        "ok": true,
        "restored_notes": restored_notes,
        "restored_skills": restored_skills,
        "restored_agents": restored_agents,
    }))
}

#[tauri::command]
async fn open_in_explorer(path: String) -> Result<(), String> {
    let p = normalize_display_path(&PathBuf::from(path.trim()));
    if !p.exists() {
        return Err(format!("Path does not exist: {}", p.display()));
    }
    #[cfg(windows)]
    {
        Command::new("explorer.exe")
            .arg(&p)
            .spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn resolve_tool_confirm(
    state: tauri::State<'_, Arc<SharedState>>,
    confirm_id: String,
    approved: bool,
) -> Result<bool, String> {
    let mut pending = state.pending_confirms.lock().await;
    if let Some(tx) = pending.remove(&confirm_id) {
        let _ = tx.send(approved);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn always_allow_tool(
    state: tauri::State<'_, Arc<SharedState>>,
    confirm_id: String,
    tool_name: String,
) -> Result<bool, String> {
    {
        let mut sess = state.session.lock().await;
        sess.always_allowed_tools.insert(tool_name);
    }
    let mut pending = state.pending_confirms.lock().await;
    if let Some(tx) = pending.remove(&confirm_id) {
        let _ = tx.send(true);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn get_plugins() -> Result<Vec<PluginView>, String> {
    Ok(load_plugins())
}

#[tauri::command]
async fn set_plugin_enabled(id: String, enabled: bool) -> Result<Vec<PluginView>, String> {
    toggle_plugin(&id, enabled)
}

#[tauri::command]
async fn delete_plugin(id: String) -> Result<Vec<PluginView>, String> {
    crate::plugins::delete_plugin(&id)
}

fn conversations_store_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness").join("conversations.json")
}

#[tauri::command]
async fn load_conversations() -> Result<Value, String> {
    let path = conversations_store_path();
    if !path.exists() {
        return Ok(json!([]));
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("Read conversations failed: {e}"))?;
    let v: Value = serde_json::from_str(&raw).map_err(|e| format!("Parse conversations failed: {e}"))?;
    Ok(v)
}

#[tauri::command]
async fn save_conversations(list: Value) -> Result<(), String> {
    let path = conversations_store_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Create data dir failed: {e}"))?;
    }
    let pretty = serde_json::to_string_pretty(&list).map_err(|e| format!("Serialize conversations failed: {e}"))?;
    crate::tools::atomic_write_string(&path, &pretty).map_err(|e| format!("Write conversations failed: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn create_plugin_template(id: String, name: String, description: String) -> Result<Vec<PluginView>, String> {
    create_plugin_scaffold(&id, &name, &description)
}

#[tauri::command]
async fn import_plugin_archive(zip_path: String) -> Result<Vec<PluginView>, String> {
    import_plugin_zip(&PathBuf::from(zip_path))
}

#[tauri::command]
async fn compact_conversation(
    state: tauri::State<'_, Arc<SharedState>>,
    max_context: Option<u64>,
) -> Result<Value, String> {
    compact_conversation_history(&state, max_context.unwrap_or(262_144)).await
}

#[tauri::command]
async fn prune_old_reasoning(
    state: tauri::State<'_, Arc<SharedState>>,
) -> Result<Value, String> {
    prune_old_reasoning_now(&state).await
}

#[tauri::command]
async fn get_log_tail(log_path: String) -> Result<String, String> {
    read_log_tail(&PathBuf::from(log_path), 24_576)
}

// ---------- MCP servers (tool extensions) ----------

#[tauri::command]
async fn get_mcp_servers(state: tauri::State<'_, Arc<SharedState>>) -> Result<Vec<McpServerView>, String> {
    let mgr = state.mcp.lock().await;
    Ok(mgr.views_with_status())
}

fn sanitize_mcp_id(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c.to_ascii_lowercase() } else { '-' })
        .collect();
    if cleaned.is_empty() || cleaned.len() > 40 {
        Err("MCP 服务器标识只能由字母、数字、- 和 _ 组成（最长 40 字符）。".into())
    } else {
        Ok(cleaned)
    }
}

#[tauri::command]
async fn add_mcp_server(
    state: tauri::State<'_, Arc<SharedState>>,
    server: McpServerConfig,
) -> Result<Vec<McpServerView>, String> {
    let clean_id = sanitize_mcp_id(&server.id)?;
    let mut configs = McpManager::load_configs();
    if configs.iter().any(|c| c.id == clean_id) {
        return Err(format!("MCP 服务器 '{clean_id}' 已存在。"));
    }
    let mut cfg = server;
    cfg.id = clean_id.clone();
    cfg.kind = if cfg.kind.trim() == "http" { "http".into() } else { "stdio".into() };
    if cfg.kind == "http" && cfg.url.trim().is_empty() {
        return Err("HTTP 类型的 MCP 服务器必须填写 URL。".into());
    }
    if cfg.kind == "stdio" && cfg.command.trim().is_empty() {
        return Err("stdio 类型的 MCP 服务器必须填写启动命令（如 npx、python、node）。".into());
    }
    configs.push(cfg.clone());
    McpManager::save_configs_pub(&configs)?;
    if cfg.enabled {
        let connect_result = {
            let mut mgr = state.mcp.lock().await;
            mgr.connect_server(&cfg).await
        };
        if let Err(e) = connect_result {
            // keep the config saved but disabled so the user can fix it from the UI
            let mut configs = McpManager::load_configs();
            if let Some(c) = configs.iter_mut().find(|c| c.id == clean_id) {
                c.enabled = false;
            }
            let _ = McpManager::save_configs_pub(&configs);
            return Err(format!("已保存 '{clean_id}'，但连接失败（已自动停用）：{e}"));
        }
    }
    let mgr = state.mcp.lock().await;
    Ok(mgr.views_with_status())
}

#[tauri::command]
async fn toggle_mcp_server(
    state: tauri::State<'_, Arc<SharedState>>,
    id: String,
    enabled: bool,
) -> Result<Vec<McpServerView>, String> {
    let mut configs = McpManager::load_configs();
    let Some(idx) = configs.iter().position(|c| c.id == id) else {
        return Err(format!("MCP 服务器 '{id}' 不存在。"));
    };
    configs[idx].enabled = enabled;
    let cfg_clone = configs[idx].clone();
    McpManager::save_configs_pub(&configs)?;
    let mut mgr = state.mcp.lock().await;
    if enabled {
        if let Err(e) = mgr.connect_server(&cfg_clone).await {
            return Err(format!("启用失败：{e}"));
        }
    } else {
        mgr.disconnect_server(&id).await;
    }
    Ok(mgr.views_with_status())
}

#[tauri::command]
async fn remove_mcp_server(
    state: tauri::State<'_, Arc<SharedState>>,
    id: String,
) -> Result<Vec<McpServerView>, String> {
    let mut configs = McpManager::load_configs();
    configs.retain(|c| c.id != id);
    McpManager::save_configs_pub(&configs)?;
    let mut mgr = state.mcp.lock().await;
    mgr.disconnect_server(&id).await;
    Ok(mgr.views_with_status())
}

#[tauri::command]
async fn refresh_mcp_server(
    state: tauri::State<'_, Arc<SharedState>>,
    id: String,
) -> Result<McpServerView, String> {
    let configs = McpManager::load_configs();
    let Some(cfg) = configs.iter().find(|c| c.id == id).cloned() else {
        return Err(format!("MCP 服务器 '{id}' 不存在。"));
    };
    let mut mgr = state.mcp.lock().await;
    mgr.connect_server(&cfg).await?;
    mgr.views(&configs)
        .into_iter()
        .find(|v| v.id == id)
        .ok_or_else(|| format!("MCP 服务器 '{id}' 连接后状态不可用。"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[cfg(test)]
mod sync_conversation_tests {
    use super::*;

    #[test]
    fn sync_messages_preserve_assistant_reasoning_content() {
        let msgs = build_sync_messages(
            "sys",
            vec![
                json!({ "role": "user", "content": "hi", "reasoning_content": "ignore-on-user" }),
                json!({ "role": "assistant", "content": "5", "reasoning_content": "MARK-REOPEN-789" }),
                json!({ "role": "assistant", "content": "plain", "reasoning_content": "   " }),
                json!({ "role": "user", "content": "follow-up" }),
            ],
        );
        assert_eq!(msgs.len(), 5);
        assert!(msgs[1].get("reasoning_content").is_none());
        assert_eq!(msgs[2]["reasoning_content"], "MARK-REOPEN-789");
        assert!(msgs[3].get("reasoning_content").is_none());
    }
}

pub fn run() {
    let _instance_guard = match acquire_single_instance_lock() {
        Some(h) => h,
        None => return,
    };
    let shared = Arc::new(SharedState::new());
    let app_state = shared.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(shared)
        .setup(|app| {
            // Sweep orphans from a previous session that crashed or was
            // force-killed (RunEvent::Exit cleanup never ran for those).
            {
                let killed = proc_registry::sweep_stale();
                if killed > 0 {
                    eprintln!("proc_registry: swept {killed} orphaned process(es) from a previous session");
                }
            }
            if let Some(main_win) = app.get_webview_window("main") {
                restore_window_state(&main_win);
            }
            crate::harness::ensure_personal_harness_dirs();
            let state = app.state::<Arc<SharedState>>();
            let init_theme = load_app_settings().theme;
            apply_window_theme(app.handle(), &init_theme);
            let st_srv = state.inner().clone();
            tauri::async_runtime::spawn(async move {
                start_or_restart_gateway(st_srv).await;
            });

            let show_i = MenuItem::with_id(app, "tray_show", "显示 Personal Harness", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "tray_quit", "退出", true, None::<&str>)?;
            let has_local_pet = local_pet_dir().join("pet.json").is_file();
            let menu = if has_local_pet {
                let pet_i = MenuItem::with_id(app, "tray_pet_toggle", "显示 / 隐藏桌面伙伴", true, None::<&str>)?;
                Menu::with_items(app, &[&show_i, &pet_i, &quit_i])?
            } else {
                Menu::with_items(app, &[&show_i, &quit_i])?
            };

            let st_menu = state.inner().clone();
            let mut builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Personal Harness")
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "tray_show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "tray_pet_toggle" => {
                        if let Some(pw) = app.get_webview_window("local-pet") {
                            let _ = pw.close();
                            let _ = app.emit("pet:sync_state", json!({ "mode": "off" }));
                        } else {
                            let handle = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = open_local_pet_window(handle.clone()).await;
                                let _ = handle.emit("pet:sync_state", json!({ "mode": "desktop" }));
                            });
                        }
                    }
                    "tray_quit" => {
                        st_menu.exiting_flag.store(true, Ordering::Relaxed);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone());
            }
            let _tray = builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    save_window_state(window);
                    let state = window.state::<Arc<SharedState>>();
                    if state.minimize_to_tray_flag.load(Ordering::Relaxed)
                        && !state.exiting_flag.load(Ordering::Relaxed)
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                    save_window_state(window);
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_bootstrap,
            get_harness_info,
            list_configs,
            save_config_knobs,
            read_config_raw,
            save_config_raw,
            start_engine,
            stop_engine,
            get_runtime_snapshot,
            get_session_overview,
            set_workdir,
            set_confirm_mutations,
            set_model_profile,
            set_reasoning_effort,
            inject_message,
            set_permission_mode,
            read_attachment_preview,
            read_background_image,
            load_background_persisted,
            get_local_pet_pack,
            get_local_pet_persona,
            save_local_pet_persona,
            get_local_pet_state,
            save_local_pet_state,
            get_local_pet_bounds,
            move_local_pet_window,
            open_dropped_path,
            get_local_pet_todos,
            save_local_pet_todos,
            get_local_pet_notes,
            save_local_pet_notes,
            get_local_pet_weather,
            open_local_pet_window,
            close_local_pet_window,
            set_local_pet_hit_rects,
            set_local_pet_window_opts,
            reset_local_pet_position,
            show_main_window,
            read_local_pet_asset,
            read_local_pet_image,
            sync_conversation,
            list_workspace_files,
            list_workspace_entries,
            ws_create_folder,
            ws_create_file,
            ws_rename_entry,
            ws_move_entry,
            ws_delete_entry,
            get_workspace_changes,
            list_file_snapshots,
            get_file_snapshot_diff,
            undo_file_snapshot,
            get_git_file_diff,
            list_memory_notes,
            save_memory_note,
            delete_memory_note,
            export_text_to_downloads,
            export_config_bundle,
            import_config_bundle,
            run_terminal_command,
            get_context_breakdown,
            run_side_chat,
            quick_complete,
            get_serving_state,
            set_serving_config,
            clear_chat,
            compact_conversation,
            prune_old_reasoning,
            send_chat,
            stop_chat,
            resolve_tool_confirm,
            always_allow_tool,
            resolve_ask_user,
            get_system_prompt_config,
            save_system_prompt_config,
            save_builtin_prompt_config,
            read_preview_file,
            read_preview_file_abs,
            resolve_existing_path,
            save_preview_file,
            browser_ui_action,
            get_monitor_snapshot,
            set_context_conv,
            get_context_dashboard,
            get_context_insights,
            get_app_settings,
            save_app_settings,
            test_cloud_connection,
            set_window_theme,
            open_in_explorer,
            open_file_external,
            reveal_in_explorer,
            get_mcp_servers,
            add_mcp_server,
            toggle_mcp_server,
            remove_mcp_server,
            refresh_mcp_server,
            get_plugins,
            set_plugin_enabled,
            delete_plugin,
            load_conversations,
            save_conversations,
            create_plugin_template,
            import_plugin_archive,
            get_log_tail,
            check_app_update,
            install_app_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Personal Harness");

    app.run(move |handle, event| {
        if let RunEvent::Exit = event {
            if let Some(pw) = handle.get_webview_window("local-pet") {
                let _ = pw.close();
            }
            tauri::async_runtime::block_on(cleanup_before_exit(&app_state));
        }
    });
}
