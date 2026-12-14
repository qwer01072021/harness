pub mod browser;
pub mod chat;
pub mod config_store;
pub mod harness;
pub mod mcp;
pub mod plugins;
pub mod runtime;
pub mod serving;
pub mod tools;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, Theme, WindowEvent};
use tokio::sync::{oneshot, Mutex};

use crate::browser::BrowserManager;
use crate::chat::{
    build_system_prompt, compact_conversation_history, get_context_breakdown_data, run_chat_turn,
    run_side_chat_turn,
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
use crate::tools::{execute_builtin_tool, normalize_display_path, resolve_safe_path, TrackedJob};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn app_data_dir() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("StrataDesktopLite")
}

fn user_settings_path() -> PathBuf {
    app_data_dir().join("settings.json")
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
    pub electricity_price: f64,
    pub max_tool_rounds: usize,
    pub last_profile_id: String,
    pub serving_api_key: String,
    pub serving_lan: bool,
    pub workspace_layout: String,
    pub layout_sync_tools: bool,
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
            electricity_price: 0.55,
            max_tool_rounds: 25,
            last_profile_id: String::new(),
            serving_api_key: String::new(),
            serving_lan: false,
            workspace_layout: "engineering".into(),
            layout_sync_tools: true,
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
    std::fs::write(&p, format!("{pretty}\n")).map_err(|e| format!("Write settings failed: {e}"))
}

fn load_app_settings() -> AppSettings {
    let obj = read_settings_json();
    let mut cfg: AppSettings = obj
        .get("app_settings")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    cfg.language = "zh-CN".into();
    cfg
}

fn save_app_settings_disk(settings: &AppSettings) -> Result<(), String> {
    let mut obj = read_settings_json();
    obj["app_settings"] = serde_json::to_value(settings).map_err(|e| format!("Serialize settings failed: {e}"))?;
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
        "dark" => Some(Theme::Dark),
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
    let name = "StrataDesktopLite";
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
    pub mcp: Mutex<McpManager>,
    pub cancel_flag: AtomicBool,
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
        let default_model = chosen_cfg
            .map(|c| c.model_name.clone())
            .unwrap_or_else(|| "qwen4-35b-a3b-ud-q4_k_xl".into());
        let mut rt = EngineManager::default();
        if let Some(first) = chosen_cfg {
            rt.active_config = Some(PathBuf::from(&first.path));
            rt.active_port = first.port;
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
        let def_allow_outside = def_perm == "full";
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
            mcp: Mutex::new(McpManager::default()),
            cancel_flag: AtomicBool::new(false),
            minimize_to_tray_flag: AtomicBool::new(tray_on),
            exiting_flag: AtomicBool::new(false),
        }
    }
}

#[derive(Serialize)]
struct AppBootstrap {
    configs: Vec<ModelProfileSummary>,
    plugins: Vec<PluginView>,
    mcp_servers: Vec<McpServerView>,
    plugins_dir: String,
    install_dir: String,
    data_dir: String,
    workdir: String,
    confirm_mutations: bool,
    reasoning_effort: String,
    permission_mode: String,
    model_name: String,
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
        install_dir: normalize_display_path(&strata_install_dir()).to_string_lossy().to_string(),
        data_dir: normalize_display_path(&app_data_dir()).to_string_lossy().to_string(),
        workdir: normalize_display_path(&sess.workdir).to_string_lossy().to_string(),
        confirm_mutations: sess.confirm_mutations,
        reasoning_effort: sess.reasoning_effort.clone(),
        permission_mode: sess.permission_mode.clone(),
        model_name: sess.model_name.clone(),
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
    let (pid, url) = {
        let mut rt = state.runtime.lock().await;
        (rt.managed_pid(), rt.base_url())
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

#[tauri::command]
async fn set_permission_mode(state: tauri::State<'_, Arc<SharedState>>, mode: String) -> Result<String, String> {
    let normalized = match mode.trim().to_ascii_lowercase().as_str() {
        "ask_all" | "ask" => "ask_all",
        "auto" | "auto_smart" => "auto",
        "full" | "fast" => "full",
        _ => "default",
    };
    let mut sess = state.session.lock().await;
    sess.permission_mode = normalized.to_string();
    sess.confirm_mutations = matches!(normalized, "ask_all" | "default");
    sess.allow_outside = normalized == "full";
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
async fn sync_conversation(
    state: tauri::State<'_, Arc<SharedState>>,
    turns: Vec<Value>,
    workdir: Option<String>,
    turn_count: Option<u64>,
    step_count: Option<u64>,
    session_tokens: Option<u64>,
) -> Result<(), String> {
    state.cancel_flag.store(true, Ordering::Relaxed);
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
    let layout = state.settings.lock().await.workspace_layout.clone();
    let sys_prompt = build_system_prompt(&sess.model_name, &sess.builtin_prompt_override, &sess.custom_system_prompt, Some(&sess.workdir), &layout);
    let mut msgs = vec![json!({ "role": "system", "content": sys_prompt })];
    for t in turns {
        if let (Some(role), Some(content)) = (t.get("role").and_then(|v| v.as_str()), t.get("content")) {
            if matches!(role, "user" | "assistant") {
                msgs.push(json!({ "role": role, "content": content }));
            }
        }
    }
    sess.messages = msgs;
    sess.always_allowed_tools.clear();
    sess.workdir_announced = sess.messages.len() > 1;
    sess.turn_count = turn_count.unwrap_or(0);
    sess.step_count = step_count.unwrap_or(0);
    sess.session_tokens = session_tokens.unwrap_or(0);
    sess.session_changed_files.clear();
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
         Write-Output \"`n__STRATA_CWD__:$((Get-Location).Path)\"",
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
        if let Some(rest) = line.strip_prefix("__STRATA_CWD__:") {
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
    state.cancel_flag.store(true, Ordering::Relaxed);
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
    // Rebuild the base prompt on every new user turn so edited AGENTS.md files,
    // OpenCode instructions and custom rules apply without restarting the app.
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
    let max_rounds = if raw_rounds == 0 || raw_rounds <= 50 { 500 } else { raw_rounds.min(500) };
    tokio::spawn(async move {
        if let Err(err) = run_chat_turn(app.clone(), &shared, message, att, max_rounds).await {
            let _ = app.emit("chat:error", json!({ "message": err }));
        }
    });
    Ok(())
}

#[tauri::command]
async fn stop_chat(state: tauri::State<'_, Arc<SharedState>>) -> Result<(), String> {
    state.cancel_flag.store(true, Ordering::Relaxed);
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
    let mut text = String::from_utf8_lossy(slice).to_string();
    if bytes.len() > max_bytes {
        text.push_str("\n\n... [文件较大，预览已截断至前 512 KB；可点击“打开”使用默认编辑器查看完整内容]");
    }
    Ok(json!({
        "kind": if ext == "svg" { "svg" } else if ext == "html" || ext == "htm" { "html" } else { "text" },
        "ext": ext,
        "size": size,
        "content": text,
        "abs_path": resolved.to_string_lossy(),
    }))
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
async fn save_app_settings(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
    mut settings: AppSettings,
) -> Result<AppSettings, String> {
    settings.language = "zh-CN".into();
    settings.max_tool_rounds = 0;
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
async fn set_window_theme(
    app: AppHandle,
    state: tauri::State<'_, Arc<SharedState>>,
    theme: String,
) -> Result<String, String> {
    let norm = match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => "dark",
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
    base.join("StrataDesktopLite").join("conversations.json")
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
    std::fs::write(&path, pretty).map_err(|e| format!("Write conversations failed: {e}"))?;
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
async fn get_log_tail(log_path: String) -> Result<String, String> {
    read_log_tail(&PathBuf::from(log_path), 24_576)
}

// ---------- MCP servers (Claude Code style tool extensions) ----------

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
    Ok(mgr.views(&configs).into_iter().find(|v| v.id == id).expect("just connected"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared = Arc::new(SharedState::new());
    let app_state = shared.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(shared)
        .setup(|app| {
            let state = app.state::<Arc<SharedState>>();
            let init_theme = load_app_settings().theme;
            apply_window_theme(app.handle(), &init_theme);
            let st_srv = state.inner().clone();
            tauri::async_runtime::spawn(async move {
                start_or_restart_gateway(st_srv).await;
            });

            let show_i = MenuItem::with_id(app, "tray_show", "显示 Strata Desktop Lite", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "tray_quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let st_menu = state.inner().clone();
            let mut builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Strata Desktop Lite")
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "tray_show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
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
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<Arc<SharedState>>();
                if state.minimize_to_tray_flag.load(Ordering::Relaxed)
                    && !state.exiting_flag.load(Ordering::Relaxed)
                {
                    api.prevent_close();
                    let _ = window.hide();
                }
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
            set_permission_mode,
            read_attachment_preview,
            sync_conversation,
            list_workspace_files,
            list_workspace_entries,
            ws_create_folder,
            ws_create_file,
            ws_rename_entry,
            ws_move_entry,
            ws_delete_entry,
            get_workspace_changes,
            run_terminal_command,
            get_context_breakdown,
            run_side_chat,
            get_serving_state,
            set_serving_config,
            clear_chat,
            compact_conversation,
            send_chat,
            stop_chat,
            resolve_tool_confirm,
            always_allow_tool,
            resolve_ask_user,
            get_system_prompt_config,
            save_system_prompt_config,
            save_builtin_prompt_config,
            read_preview_file,
            get_monitor_snapshot,
            get_app_settings,
            save_app_settings,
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
        ])
        .build(tauri::generate_context!())
        .expect("error while building Strata Desktop Lite");

    app.run(move |_handle, event| {
        if let RunEvent::Exit = event {
            tauri::async_runtime::block_on(async {
                {
                    let mut rt = app_state.runtime.lock().await;
                    rt.stop_server();
                }
                {
                    let mut br = app_state.browser.lock().await;
                    br.stop();
                }
                {
                    let mut jobs = app_state.bg_jobs.lock().await;
                    for mut j in jobs.drain(..) {
                        crate::tools::kill_pid_tree(j.pid);
                        let _ = j.child.kill();
                        let _ = j.child.wait();
                    }
                }
                {
                    let mut mgr = app_state.mcp.lock().await;
                    mgr.shutdown_all().await;
                }
                {
                    let srv = app_state.serving.lock().await;
                    srv.shutdown_notify.notify_waiters();
                }
            });
        }
    });
}
