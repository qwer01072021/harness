use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Url};
use tauri_plugin_updater::{Updater, UpdaterExt};

use crate::{cleanup_before_exit, SharedState};

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

pub const DEFAULT_RELEASE_ENDPOINT: &str =
    "https://github.com/qwer01072021/harness/releases/latest/download/latest.json";

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub date: Option<String>,
    pub body: Option<String>,
    pub checked_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateProgress {
    pub stage: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
    pub message: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn calc_progress_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let t = total?;
    if t == 0 {
        return None;
    }
    let pct = (downloaded.saturating_mul(100)) / t;
    Some(pct.min(100) as u8)
}

pub fn validate_update_endpoint(raw: &str) -> Result<Option<Url>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("更新源地址无效：{e}"))?;
    let scheme = parsed.scheme();
    if scheme == "https" {
        return Ok(Some(parsed));
    }
    #[cfg(debug_assertions)]
    {
        if scheme == "http" {
            let host = parsed.host_str().unwrap_or("");
            if matches!(host, "localhost" | "127.0.0.1" | "::1") {
                return Ok(Some(parsed));
            }
        }
    }
    Err("更新源地址必须使用 https:// 协议".to_string())
}

fn format_updater_error(err: impl std::fmt::Display) -> String {
    let msg = err.to_string();
    let lc = msg.to_lowercase();
    if lc.contains("404") || lc.contains("not found") {
        return "尚未找到可用的发布版本（Releases 中可能还没有 latest.json）".to_string();
    }
    if lc.contains("403") || lc.contains("unauthorized") {
        return "无权访问更新源（若 GitHub 仓库为私有，请改为公开或配置独立发布仓库）".to_string();
    }
    if lc.contains("timed out") || lc.contains("timeout") {
        return "检查更新超时，请检查网络连接或配置镜像更新源".to_string();
    }
    if lc.contains("signature") || lc.contains("minisign") || lc.contains("pubkey") {
        return format!("更新包签名校验失败：{msg}");
    }
    if lc.contains("dns") || lc.contains("connect") || lc.contains("network") || lc.contains("error sending request") {
        return format!("无法连接更新源，请检查网络或代理设置：{msg}");
    }
    format!("更新检查失败：{msg}")
}

fn build_updater(app: &AppHandle, endpoint_override: Option<&str>) -> Result<Updater, String> {
    let mut builder = app.updater_builder().timeout(Duration::from_secs(20));
    if let Some(raw) = endpoint_override {
        if let Some(url) = validate_update_endpoint(raw)? {
            builder = builder
                .endpoints(vec![url])
                .map_err(|e| format!("无法设置自定义更新源：{e}"))?;
        }
    }
    builder.build().map_err(format_updater_error)
}

fn emit_progress(
    app: &AppHandle,
    stage: &str,
    downloaded: u64,
    total: Option<u64>,
    message: Option<String>,
) {
    let _ = app.emit(
        "update:progress",
        UpdateProgress {
            stage: stage.to_string(),
            downloaded,
            total,
            percent: calc_progress_percent(downloaded, total),
            message,
        },
    );
}

pub async fn check_update(
    app: &AppHandle,
    endpoint_override: Option<&str>,
) -> Result<UpdateInfo, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let updater = build_updater(app, endpoint_override)?;
    let update = updater.check().await.map_err(format_updater_error)?;
    let checked_at_ms = now_ms();
    match update {
        Some(u) => Ok(UpdateInfo {
            available: true,
            current_version,
            version: Some(u.version),
            date: u.date.map(|d| d.to_string()),
            body: u.body,
            checked_at_ms,
        }),
        None => Ok(UpdateInfo {
            available: false,
            current_version,
            version: None,
            date: None,
            body: None,
            checked_at_ms,
        }),
    }
}

struct ProgressGuard;
impl Drop for ProgressGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::Release);
    }
}

pub async fn download_and_install_update(
    app: &AppHandle,
    state: &Arc<SharedState>,
    endpoint_override: Option<&str>,
) -> Result<(), String> {
    if UPDATE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("正在检查或下载更新，请勿重复操作".to_string());
    }
    let _guard = ProgressGuard;

    emit_progress(app, "checking", 0, None, Some("正在获取更新信息…".into()));
    let updater = build_updater(app, endpoint_override).map_err(|e| {
        emit_progress(app, "error", 0, None, Some(e.clone()));
        e
    })?;
    let maybe_update = updater.check().await.map_err(|e| {
        let msg = format_updater_error(e);
        emit_progress(app, "error", 0, None, Some(msg.clone()));
        msg
    })?;
    let Some(update) = maybe_update else {
        return Err("当前已是最新版本".to_string());
    };

    emit_progress(
        app,
        "downloading",
        0,
        None,
        Some(format!("正在下载 v{}…", update.version)),
    );

    let mut downloaded: u64 = 0;
    let mut last_pct: Option<u8> = None;
    let mut last_emit = Instant::now();
    let app_chunk = app.clone();
    let app_done = app.clone();

    let bytes = update
        .download(
            move |chunk_len, content_len| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let pct = calc_progress_percent(downloaded, content_len);
                let pct_changed = pct != last_pct;
                let elapsed_ok = last_emit.elapsed() >= Duration::from_millis(150);
                if pct_changed || elapsed_ok || content_len.map(|t| downloaded >= t).unwrap_or(false)
                {
                    last_pct = pct;
                    last_emit = Instant::now();
                    emit_progress(&app_chunk, "downloading", downloaded, content_len, None);
                }
            },
            move || {
                emit_progress(
                    &app_done,
                    "installing",
                    0,
                    None,
                    Some("下载完成，正在安全退出并启动安装程序…".into()),
                );
            },
        )
        .await
        .map_err(|e| {
            let msg = format_updater_error(e);
            emit_progress(app, "error", 0, None, Some(msg.clone()));
            msg
        })?;

    // Only stop running services/subprocesses AFTER the new package has
    // downloaded and passed signature verification inside `download()`.
    state.exiting_flag.store(true, Ordering::Relaxed);
    cleanup_before_exit(state).await;

    update.install(&bytes).map_err(|e| {
        state.exiting_flag.store(false, Ordering::Relaxed);
        let msg = format!("启动安装程序失败：{e}");
        emit_progress(app, "error", 0, None, Some(msg.clone()));
        msg
    })?;

    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_percent_edge_cases() {
        assert_eq!(calc_progress_percent(0, None), None);
        assert_eq!(calc_progress_percent(50, Some(0)), None);
        assert_eq!(calc_progress_percent(0, Some(100)), Some(0));
        assert_eq!(calc_progress_percent(25, Some(100)), Some(25));
        assert_eq!(calc_progress_percent(150, Some(100)), Some(100));
    }

    #[test]
    fn validate_endpoint_rules() {
        assert!(validate_update_endpoint("").unwrap().is_none());
        assert!(validate_update_endpoint("   ").unwrap().is_none());
        let ok = validate_update_endpoint("https://example.com/latest.json")
            .unwrap()
            .unwrap();
        assert_eq!(ok.scheme(), "https");
        assert!(validate_update_endpoint("file:///C:/latest.json").is_err());
        assert!(validate_update_endpoint("http://example.com/latest.json").is_err());
        assert!(validate_update_endpoint("not-a-url").is_err());
    }

    #[test]
    fn app_settings_defaults_backward_compatible() {
        let legacy: crate::AppSettings = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(legacy.theme, "dark");
        assert!(legacy.auto_check_update);
        assert_eq!(legacy.skipped_update_version, "");
        assert_eq!(legacy.update_channel_url, "");
    }
}
