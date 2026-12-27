//! Central registry for long-lived child processes spawned by Personal Harness.
//!
//! Every durable spawn (browser sidecar, MCP stdio server, background job,
//! inference server) registers its PID here. The registry is persisted to a
//! JSON file, so at next startup we can sweep orphans left behind by a crash
//! or a forced kill — the normal `RunEvent::Exit` cleanup never ran in that
//! case.
//!
//! PID-reuse safety: each entry records the executable basename; the startup
//! sweep only kills a PID when the running process name still matches.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// PID of the currently-running foreground tool child (run_command, plugin
/// tool), so that stop_chat can kill it immediately instead of waiting for
/// the next step boundary. Cleared when the tool returns.
static ACTIVE_FOREGROUND_PID: AtomicU32 = AtomicU32::new(0);

pub fn set_active_foreground(pid: u32) {
    ACTIVE_FOREGROUND_PID.store(pid, Ordering::Relaxed);
}

pub fn take_active_foreground() -> u32 {
    ACTIVE_FOREGROUND_PID.swap(0, Ordering::Relaxed)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    pid: u32,
    /// Executable basename, used to guard against PID reuse at sweep time.
    exe: String,
    /// Human-readable label (browser / mcp:<name> / bg_job / runtime).
    label: String,
    /// Unix millis since epoch, informational only.
    spawned_at: u64,
}

fn registry_path() -> Option<PathBuf> {
    std::env::var("APPDATA")
        .map(|d| PathBuf::from(d).join("PersonalHarness").join("pids.json"))
        .ok()
}

fn load(path: &Path) -> Vec<Entry> {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_str::<Vec<Entry>>(&String::from_utf8_lossy(&b)).ok())
        .unwrap_or_default()
}

fn save(path: &Path, entries: &[Entry]) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(entries) {
        let _ = fs::write(path, json);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Register a long-lived child process. Call right after spawn.
pub fn register(pid: u32, exe: &str, label: &str) {
    if pid == 0 {
        return;
    }
    let Some(path) = registry_path() else { return };
    let exe_name = Path::new(exe)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| exe.to_string());
    let mut entries = load(&path);
    entries.retain(|e| e.pid != pid);
    entries.push(Entry {
        pid,
        exe: exe_name,
        label: label.to_string(),
        spawned_at: now_ms(),
    });
    save(&path, &entries);
}

/// Unregister a process that we are killing ourselves.
pub fn unregister(pid: u32) {
    if pid == 0 {
        return;
    }
    let Some(path) = registry_path() else { return };
    let mut entries = load(&path);
    let before = entries.len();
    entries.retain(|e| e.pid != pid);
    if entries.len() != before {
        save(&path, &entries);
    }
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Process still alive? (best effort, Windows: tasklist query)
#[cfg(windows)]
fn pid_alive_with_exe(pid: u32, exe: &str) -> bool {
    let Ok(out) = Command::new("tasklist.exe")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .creation_flags(0x08000000)
        .output()
    else {
        return false;
    };
    let text = String::from_utf8_lossy(&out.stdout).to_lowercase();
    // tasklist prints "INFO: No tasks are running which match the specified criteria."
    if text.contains("no tasks") || text.contains("信息") {
        return false;
    }
    // CSV row: "node.exe","1234",... — match the image name against the entry.
    let exe_lc = exe.to_lowercase();
    text.contains(&format!("\"{exe_lc}\""))
}

#[cfg(not(windows))]
fn pid_alive_with_exe(pid: u32, _exe: &str) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

/// Remove all entries (called on clean exit: everything is being killed
/// anyway, so the registry should start empty next session).
pub fn clear_all() {
    if let Some(path) = registry_path() {
        let _ = fs::remove_file(path);
    }
}

/// Startup sweep: kill stale entries from a previous session that crashed.
/// Returns the number of processes killed.
pub fn sweep_stale() -> u32 {
    let Some(path) = registry_path() else { return 0 };
    let entries = load(&path);
    let mut killed = 0u32;
    let mut keep = Vec::new();
    for e in entries {
        if pid_alive_with_exe(e.pid, &e.exe) {
            // Same exe still running under this PID: almost certainly an orphan
            // from a crashed session (our own process tree is gone). Kill it.
            crate::tools::kill_pid_tree(e.pid);
            killed += 1;
        } else {
            keep.push(e);
        }
    }
    // Rewrite with only the dead entries left (they'll age out naturally).
    save(&path, &keep);
    killed
}

#[cfg(test)]
mod tests {
    #[test]
    fn registry_entry_roundtrip() {
        // Pure logic check: entry serialization keeps exe name.
        let e = super::Entry {
            pid: 42,
            exe: "node.exe".into(),
            label: "browser".into(),
            spawned_at: 1,
        };
        let json = serde_json::to_string(&e).unwrap();
        let back: super::Entry = serde_json::from_str(&json).unwrap();
        assert_eq!(back.pid, 42);
        assert_eq!(back.exe, "node.exe");
    }

    #[test]
    fn active_foreground_swap() {
        super::set_active_foreground(7);
        assert_eq!(super::take_active_foreground(), 7);
        assert_eq!(super::take_active_foreground(), 0);
    }
}