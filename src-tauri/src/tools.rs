use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Prefer PowerShell 7 (pwsh) when installed; fall back to Windows PowerShell 5.1.
#[cfg(windows)]
fn preferred_shell() -> String {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(format!("{local}\\Microsoft\\WindowsApps\\pwsh.exe"));
    }
    candidates.push(r"C:\Program Files\PowerShell\7\pwsh.exe".into());
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(format!("{pf}\\PowerShell\\7\\pwsh.exe"));
    }
    for p in candidates {
        if std::path::Path::new(&p).exists() {
            return p;
        }
    }
    "powershell.exe".into()
}

/// Kill a process and all its Windows descendants so CWD/file locks on the workspace are released immediately.
pub fn kill_pid_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill.exe")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
}

const MAX_OUTPUT_CHARS: usize = 12_000;
const MAX_CAPTURE_BYTES: usize = 512 * 1024;
const MAX_FETCH_BYTES: usize = 2 * 1024 * 1024;
const SKIP_DIRS: &[&str] = &[".git", "node_modules", "__pycache__", ".venv", "target", "dist"];

/// Atomically write bytes to `path` by writing a sibling temp file, syncing,
/// and renaming over the target. Prevents truncated files on crash.
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp-{}-{nanos}", std::process::id()));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp_path, path) {
        // Windows fallback when target exists and rename refuses to overwrite
        #[cfg(windows)]
        {
            if path.exists() {
                let bak_path = path.with_file_name(format!(".{file_name}.bak-{}-{nanos}", std::process::id()));
                if fs::rename(path, &bak_path).is_ok() {
                    if let Err(e2) = fs::rename(&tmp_path, path) {
                        let _ = fs::rename(&bak_path, path);
                        let _ = fs::remove_file(&tmp_path);
                        return Err(e2);
                    }
                    let _ = fs::remove_file(&bak_path);
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

pub fn atomic_write_string(path: &Path, content: &str) -> std::io::Result<()> {
    atomic_write_bytes(path, content.as_bytes())
}

#[derive(Debug, Clone)]
pub struct ProcessOutcome {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub timed_out: bool,
    pub cancelled: bool,
}

fn spawn_pipe_drainer<R: Read + Send + 'static>(mut reader: R, max_bytes: usize) -> std::thread::JoinHandle<(Vec<u8>, bool)> {
    std::thread::spawn(move || {
        let mut captured = Vec::with_capacity(max_bytes.min(64 * 1024));
        let mut buf = [0u8; 8192];
        let mut truncated = false;
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if captured.len() < max_bytes {
                        let remain = max_bytes - captured.len();
                        let take = n.min(remain);
                        captured.extend_from_slice(&buf[..take]);
                        if n > remain {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        (captured, truncated)
    })
}

/// Wait for an already-spawned child process while concurrently draining its
/// stdout and stderr pipes (preventing pipe-buffer deadlocks on large output),
/// enforcing timeout and optional cooperative cancellation, and killing the
/// entire descendant process tree on timeout or cancel.
pub fn wait_child_with_limits(
    mut child: Child,
    timeout: Duration,
    cancel: Option<Arc<AtomicBool>>,
    register_foreground: bool,
) -> Result<ProcessOutcome, String> {
    let pid = child.id();
    let stdout_handle = child.stdout.take().map(|r| spawn_pipe_drainer(r, MAX_CAPTURE_BYTES));
    let stderr_handle = child.stderr.take().map(|r| spawn_pipe_drainer(r, MAX_CAPTURE_BYTES));
    if register_foreground {
        crate::proc_registry::set_active_foreground(pid);
    }

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut cancelled = false;
    let exit_code = loop {
        if let Some(flag) = &cancel {
            if flag.load(Ordering::Relaxed) {
                cancelled = true;
                kill_pid_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
                break -1;
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_pid_tree(pid);
                    let _ = child.kill();
                    let _ = child.wait();
                    break -1;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                if register_foreground {
                    crate::proc_registry::set_active_foreground(0);
                }
                return Err(format!("Wait failed: {e}"));
            }
        }
    };

    if register_foreground {
        crate::proc_registry::set_active_foreground(0);
    }

    let (stdout_bytes, stdout_truncated) = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let (stderr_bytes, stderr_truncated) = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok(ProcessOutcome {
        exit_code,
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        stdout_truncated,
        stderr_truncated,
        timed_out,
        cancelled,
    })
}

pub struct TrackedJob {
    pub pid: u32,
    pub command: String,
    pub child: Child,
}

pub fn fs_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "list_dir",
                "description": "List files and subdirectories inside the active workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative path (defaults to '.')." },
                        "max_entries": { "type": "integer", "description": "Maximum entries (default 200)." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "glob_files",
                "description": "Find files by wildcard pattern (e.g. '*.html', 'src/*.rs') inside the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Wildcard filename or path pattern." },
                        "path": { "type": "string", "description": "Base relative directory (default '.')." },
                        "max_results": { "type": "integer", "description": "Maximum matching paths (default 100)." }
                    },
                    "required": ["pattern"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a UTF-8 file with 1-based line numbers.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path to read." },
                        "start_line": { "type": "integer", "description": "1-based start line (default 1)." },
                        "end_line": { "type": "integer", "description": "1-based end line (default 200)." }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Create or overwrite a text file inside the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Target file path." },
                        "content": { "type": "string", "description": "Full text content." }
                    },
                    "required": ["path", "content"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "edit_file",
                "description": "Replace a unique exact substring inside an existing file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path to edit." },
                        "old_text": { "type": "string", "description": "Exact existing text (must match once)." },
                        "new_text": { "type": "string", "description": "Replacement text." }
                    },
                    "required": ["path", "old_text", "new_text"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "search_text",
                "description": "Search for a text substring across workspace files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Text pattern to match." },
                        "path": { "type": "string", "description": "Relative directory or file (default '.')." },
                        "max_results": { "type": "integer", "description": "Max matches (default 50)." }
                    },
                    "required": ["pattern"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "reveal_in_explorer",
                "description": "Open Windows Explorer with a file or folder selected inside it. Use when the user asks to show, locate or select a file in Explorer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Workspace-relative or absolute path to reveal." }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "open_path",
                "description": "Open a file with its default Windows application, or open a folder in Explorer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Workspace-relative or absolute path to open." }
                    },
                    "required": ["path"]
                }
            }
        }),
    ]
}

pub fn shell_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Run a PowerShell command in the workspace. Pass background=true for local servers or long jobs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "PowerShell command to execute." },
                        "timeout_sec": { "type": "integer", "description": "Timeout seconds (default 60)." },
                        "background": { "type": "boolean", "description": "Start as tracked background job." }
                    },
                    "required": ["command"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "job_status",
                "description": "Check running status of tracked background jobs started via run_command(background=true).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pid": { "type": "integer", "description": "Optional PID to check; omit to list all jobs." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "stop_job",
                "description": "Terminate a background job started with run_command(background=true).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pid": { "type": "integer", "description": "PID of background job to stop." }
                    },
                    "required": ["pid"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fetch_url",
                "description": "Probe a local or remote HTTP URL and return status + body snippet.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string", "description": "HTTP URL to fetch." },
                        "timeout_sec": { "type": "integer", "description": "Request timeout seconds (default 10)." }
                    },
                    "required": ["url"]
                }
            }
        }),
    ]
}

pub fn todo_tool_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "todo_write",
            "description": "Maintain a 3-5 stage checklist while working on multi-step tasks.",
            "parameters": {
                "type": "object",
                "properties": {
                    "stages": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": { "type": "string" },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "done"] }
                            },
                            "required": ["title", "status"]
                        }
                    }
                },
                "required": ["stages"]
            }
        }
    })
}

pub fn present_tool_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "present_preview",
            "description": "Show a generated HTML, SVG, code, text, image, or PDF file from the workspace in the built-in preview card.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace relative file path." },
                    "title": { "type": "string", "description": "Short display title." }
                },
                "required": ["path"]
            }
        }
    })
}

pub fn ask_user_tool_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "ask_user",
            "description": "Pause and present a multiple-choice question card when a user decision is required.",
            "parameters": {
                "type": "object",
                "properties": {
                    "question": { "type": "string" },
                    "options": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["question", "options"]
            }
        }
    })
}

pub fn skills_tool_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "use_skill",
            "description": "List saved SKILL.md skills or read instructions from a specific skill by name.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "read"] },
                    "name": { "type": "string", "description": "Skill folder name when action is 'read'." }
                }
            }
        }
    })
}

pub fn workflow_tool_schemas() -> Vec<Value> {
    vec![todo_tool_schema(), present_tool_schema(), ask_user_tool_schema()]
}

pub fn subagent_tool_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "subagent",
            "description": "Delegate a self-contained read/search/research subtask to a helper assistant and get its concise report. Optionally pick a named agent discovered from OpenCode/Claude/Strata agent folders.",
            "parameters": {
                "type": "object",
                "properties": {
                    "task": { "type": "string", "description": "Clear assignment and expected deliverable." },
                    "agent": { "type": "string", "description": "Optional named agent, e.g. 'reviewer'. Omit for the default read-only helper." }
                },
                "required": ["task"]
            }
        }
    })
}

pub fn built_in_tool_schemas() -> Vec<Value> {
    let mut all = fs_tool_schemas();
    all.extend(shell_tool_schemas());
    all
}

fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let half = limit / 2;
    let head: String = text.chars().take(half).collect();
    let tail: String = text.chars().rev().take(half).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{head}\n... [truncated] ...\n{tail}")
}

/// Strip Windows verbatim prefix (`\\?\` or `\\?\UNC\`) for clean UI and tool display.
pub fn normalize_display_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{stripped}"))
    } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        p.to_path_buf()
    }
}

pub fn resolve_safe_path(workdir: &Path, raw: &str, allow_outside: bool) -> Result<PathBuf, String> {
    let base = normalize_display_path(&fs::canonicalize(workdir).map_err(|e| format!("Invalid workspace: {e}"))?);
    let input = Path::new(raw);
    let joined = if input.is_absolute() {
        input.to_path_buf()
    } else {
        base.join(input)
    };
    let normalized_raw = if joined.exists() {
        fs::canonicalize(&joined).map_err(|e| format!("Path resolve failed: {e}"))?
    } else {
        let parent = joined.parent().ok_or("Invalid target path")?;
        let file = joined.file_name().ok_or("Missing file name")?;
        if parent.exists() {
            fs::canonicalize(parent)
                .map_err(|e| format!("Parent resolve failed: {e}"))?
                .join(file)
        } else {
            // Walk up to existing ancestor to verify containment before creating subdirs
            let mut cur = parent.to_path_buf();
            let mut tail_parts = vec![file.to_os_string()];
            while !cur.exists() {
                if let Some(name) = cur.file_name() {
                    tail_parts.push(name.to_os_string());
                }
                cur = match cur.parent() {
                    Some(p) => p.to_path_buf(),
                    None => break,
                };
            }
            let mut acc = fs::canonicalize(&cur).map_err(|e| format!("Ancestor resolve failed: {e}"))?;
            for part in tail_parts.into_iter().rev() {
                acc.push(part);
            }
            acc
        }
    };
    let normalized = normalize_display_path(&normalized_raw);

    if !allow_outside && !normalized.starts_with(&base) {
        return Err(format!(
            "Path '{}' is outside workspace '{}'.",
            normalized.display(),
            base.display()
        ));
    }
    Ok(normalized)
}

pub async fn execute_builtin_tool(
    name: &str,
    args: &Value,
    workdir: &Path,
    allow_outside: bool,
    bg_jobs: &mut Vec<TrackedJob>,
) -> Value {
    execute_builtin_tool_with_cancel(name, args, workdir, allow_outside, bg_jobs, None).await
}

pub async fn execute_builtin_tool_with_cancel(
    name: &str,
    args: &Value,
    workdir: &Path,
    allow_outside: bool,
    bg_jobs: &mut Vec<TrackedJob>,
    cancel: Option<Arc<AtomicBool>>,
) -> Value {
    match name {
        "list_dir" => {
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let max_entries = args.get("max_entries").and_then(|v| v.as_u64()).unwrap_or(200).clamp(1, 1000) as usize;
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let Ok(rd) = fs::read_dir(&target) else {
                return json!({ "ok": false, "error": format!("Cannot list directory: {}", target.display()) });
            };
            let mut items: Vec<(bool, String)> = rd
                .flatten()
                .map(|ent| {
                    let is_dir = ent.path().is_dir();
                    let label = if is_dir {
                        format!("{}/", ent.file_name().to_string_lossy())
                    } else {
                        let size = ent.metadata().map(|m| m.len()).unwrap_or(0);
                        format!("{} ({} B)", ent.file_name().to_string_lossy(), size)
                    };
                    (!is_dir, label)
                })
                .collect();
            items.sort();
            let entries: Vec<String> = items.into_iter().take(max_entries).map(|(_, s)| s).collect();
            json!({ "ok": true, "path": target.to_string_lossy(), "entries": entries })
        }
        "glob_files" => {
            let Some(pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'pattern'." });
            };
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let max_results = args.get("max_results").and_then(|v| v.as_u64()).unwrap_or(100).clamp(1, 500) as usize;
            let root = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let mut matched = Vec::new();
            collect_glob(&root, &root, &pattern.replace('\\', "/"), max_results, &mut matched);
            json!({ "ok": true, "count": matched.len(), "files": matched })
        }
        "job_status" => {
            let filter_pid = args.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
            // Prune jobs that have exited on their own so the list stays honest.
            bg_jobs.retain_mut(|j| matches!(j.child.try_wait(), Ok(None)));
            let list: Vec<Value> = bg_jobs
                .iter()
                .filter(|j| filter_pid.map(|p| p == j.pid).unwrap_or(true))
                .map(|j| {
                    json!({ "pid": j.pid, "command": j.command, "running": true })
                })
                .collect();
            json!({ "ok": true, "jobs": list })
        }
        "stop_job" => {
            let Some(pid) = args.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32) else {
                return json!({ "ok": false, "error": "Missing required parameter 'pid'." });
            };
            if let Some(pos) = bg_jobs.iter().position(|j| j.pid == pid) {
                let mut j = bg_jobs.remove(pos);
                crate::proc_registry::unregister(pid);
                kill_pid_tree(pid);
                let _ = j.child.kill();
                let _ = j.child.wait();
                json!({ "ok": true, "stopped_pid": pid })
            } else {
                json!({ "ok": false, "error": format!("No tracked background job with pid {pid}.") })
            }
        }
        "read_file" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let Ok(raw) = fs::read_to_string(&target) else {
                return json!({ "ok": false, "error": format!("Cannot read file: {}", target.display()) });
            };
            let start = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
            let mut end = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or((start + 199) as u64) as usize;
            if end < start {
                end = start;
            }
            if end - start > 500 {
                end = start + 500;
            }
            let lines: Vec<&str> = raw.lines().collect();
            let actual_end = end.min(lines.len());
            let slice = &lines[(start - 1).min(lines.len())..actual_end];
            let numbered: Vec<String> = slice
                .iter()
                .enumerate()
                .map(|(i, l)| format!("{}: {l}", start + i))
                .collect();
            let has_more = actual_end < lines.len();
            let mut body = truncate(&numbered.join("\n"), MAX_OUTPUT_CHARS);
            if has_more {
                body.push_str(&format!(
                    "\n\n[Showing lines {}-{} of {}. Call read_file with start_line={} to read further.]",
                    start,
                    actual_end,
                    lines.len(),
                    actual_end + 1
                ));
            }
            json!({
                "ok": true,
                "path": target.to_string_lossy(),
                "total_lines": lines.len(),
                "has_more": has_more,
                "content": body,
            })
        }
        "write_file" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let Some(content) = args.get("content").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'content'." });
            };
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            if let Some(parent) = target.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    return json!({ "ok": false, "error": format!("mkdir failed: {e}") });
                }
            }
            let prev_lines = fs::read_to_string(&target).map(|s| s.lines().count()).unwrap_or(0);
            let new_lines = content.lines().count();
            let (added_lines, removed_lines) = if prev_lines == 0 {
                (new_lines, 0)
            } else if new_lines >= prev_lines {
                (new_lines - prev_lines + 1, 1)
            } else {
                (1, prev_lines - new_lines + 1)
            };
            match atomic_write_string(&target, content) {
                Ok(()) => json!({
                    "ok": true,
                    "path": target.to_string_lossy(),
                    "rel_path": rel,
                    "bytes": content.len(),
                    "lines": new_lines,
                    "added_lines": added_lines,
                    "removed_lines": removed_lines,
                }),
                Err(e) => json!({ "ok": false, "error": format!("Write failed: {e}") }),
            }
        }
        "edit_file" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let Some(old_text) = args.get("old_text").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'old_text'." });
            };
            let Some(new_text) = args.get("new_text").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'new_text'." });
            };
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let Ok(current) = fs::read_to_string(&target) else {
                return json!({ "ok": false, "error": format!("Cannot read file: {}", target.display()) });
            };
            let count = current.matches(old_text).count();
            let (updated, match_err): (Option<String>, Option<String>) = if count == 1 {
                (Some(current.replacen(old_text, new_text, 1)), None)
            } else if count > 1 {
                (None, Some(format!("old_text matched {count} times; provide more surrounding context so it matches once.")))
            } else if current.contains("\r\n") && !old_text.contains("\r\n") {
                let norm_cur = current.replace("\r\n", "\n");
                let norm_old = old_text.replace("\r\n", "\n");
                let ncnt = norm_cur.matches(&norm_old).count();
                if ncnt == 1 {
                    let norm_new = new_text.replace("\r\n", "\n");
                    let replaced_lf = norm_cur.replacen(&norm_old, &norm_new, 1);
                    (Some(replaced_lf.replace('\n', "\r\n")), None)
                } else if ncnt > 1 {
                    (None, Some(format!("old_text matched {ncnt} times; provide more surrounding context so it matches once.")))
                } else {
                    (None, Some("old_text not found in file. Use read_file on this path to inspect exact current lines before retrying edit_file.".into()))
                }
            } else {
                (None, Some("old_text not found in file. Use read_file on this path to inspect exact current lines before retrying edit_file.".into()))
            };
            let Some(updated) = updated else {
                return json!({ "ok": false, "error": match_err.unwrap_or_else(|| "Edit failed".into()) });
            };
            let added_lines = new_text.lines().count();
            let removed_lines = old_text.lines().count();
            let total_bytes = updated.len();
            match atomic_write_string(&target, &updated) {
                Ok(()) => json!({
                    "ok": true,
                    "path": target.to_string_lossy(),
                    "rel_path": rel,
                    "bytes": total_bytes,
                    "replaced": 1,
                    "added_lines": added_lines,
                    "removed_lines": removed_lines,
                }),
                Err(e) => json!({ "ok": false, "error": format!("Write failed: {e}") }),
            }
        }
        "search_text" => {
            let Some(pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'pattern'." });
            };
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let max_results = args.get("max_results").and_then(|v| v.as_u64()).unwrap_or(50).clamp(1, 200) as usize;
            let root = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let mut matches = Vec::new();
            collect_matches(&root, &root, pattern, max_results, &mut matches);
            json!({ "ok": true, "count": matches.len(), "matches": matches })
        }
        "reveal_in_explorer" => {
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            if !target.exists() {
                return json!({ "ok": false, "error": format!("Path does not exist: {}", target.display()) });
            }
            #[cfg(windows)]
            {
                match Command::new("explorer.exe")
                    .arg(format!("/select,{}", normalize_display_path(&target).display()))
                    .spawn()
                {
                    Ok(_) => json!({ "ok": true, "path": target.to_string_lossy(), "revealed": true }),
                    Err(e) => json!({ "ok": false, "error": format!("Failed to reveal in Explorer: {e}") }),
                }
            }
            #[cfg(not(windows))]
            {
                json!({ "ok": false, "error": "reveal_in_explorer is only supported on Windows." })
            }
        }
        "open_path" => {
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            if !target.exists() {
                return json!({ "ok": false, "error": format!("Path does not exist: {}", target.display()) });
            }
            #[cfg(windows)]
            {
                match Command::new("cmd.exe")
                    .args(["/c", "start", "", &normalize_display_path(&target).to_string_lossy()])
                    .current_dir(std::env::temp_dir())
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn()
                {
                    Ok(_) => json!({ "ok": true, "path": target.to_string_lossy(), "opened": true }),
                    Err(e) => json!({ "ok": false, "error": format!("Failed to open path: {e}") }),
                }
            }
            #[cfg(not(windows))]
            {
                json!({ "ok": false, "error": "open_path is only supported on Windows." })
            }
        }
        "run_command" => {
            let Some(command) = args.get("command").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'command'." });
            };
            let bg = args.get("background").and_then(|v| v.as_bool()).unwrap_or(false);
            let timeout_sec = args.get("timeout_sec").and_then(|v| v.as_u64()).unwrap_or(60).clamp(1, 300);

            let mut cmd = if cfg!(windows) {
                let mut c = Command::new(preferred_shell());
                c.args(["-NoProfile", "-Command", command]);
                #[cfg(windows)]
                c.creation_flags(CREATE_NO_WINDOW);
                c
            } else {
                let mut c = Command::new("sh");
                c.args(["-c", command]);
                c
            };
            cmd.current_dir(workdir);

            if bg {
                cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
                return match cmd.spawn() {
                    Ok(mut child) => {
                        tokio::time::sleep(Duration::from_millis(700)).await;
                        let alive = matches!(child.try_wait(), Ok(None));
                        let pid = child.id();
                        crate::proc_registry::register(pid, "powershell.exe", "bg_job");
                        bg_jobs.push(TrackedJob {
                            pid,
                            command: command.to_string(),
                            child,
                        });
                        json!({ "ok": alive, "background": true, "pid": pid, "running": alive })
                    }
                    Err(e) => json!({ "ok": false, "error": format!("Spawn failed: {e}") }),
                };
            }

            cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
            let Ok(child) = cmd.spawn() else {
                return json!({ "ok": false, "error": "Failed to spawn shell process." });
            };
            let timeout = Duration::from_secs(timeout_sec);
            let outcome = tokio::task::spawn_blocking(move || {
                wait_child_with_limits(child, timeout, cancel, true)
            })
            .await;
            match outcome {
                Ok(Ok(res)) if res.cancelled => json!({
                    "ok": false,
                    "cancelled": true,
                    "error": "Command cancelled by user.",
                }),
                Ok(Ok(res)) if res.timed_out => json!({
                    "ok": false,
                    "timed_out": true,
                    "error": format!("Command timed out after {timeout_sec}s. Use background=true for servers."),
                    "stdout": truncate(&res.stdout, MAX_OUTPUT_CHARS),
                    "stderr": truncate(&res.stderr, MAX_OUTPUT_CHARS),
                }),
                Ok(Ok(res)) => {
                    let mut out_str = truncate(&res.stdout, MAX_OUTPUT_CHARS);
                    if res.stdout_truncated && !out_str.contains("truncated") {
                        out_str.push_str("\n... [stdout exceeded capture cap]");
                    }
                    let mut err_str = truncate(&res.stderr, MAX_OUTPUT_CHARS);
                    if res.stderr_truncated && !err_str.contains("truncated") {
                        err_str.push_str("\n... [stderr exceeded capture cap]");
                    }
                    json!({
                        "ok": res.exit_code == 0,
                        "exit_code": res.exit_code,
                        "stdout": out_str,
                        "stderr": err_str,
                    })
                }
                Ok(Err(e)) => json!({ "ok": false, "error": e }),
                Err(e) => json!({ "ok": false, "error": format!("Command runner join error: {e}") }),
            }
        }
        "fetch_url" => {
            let Some(url) = args.get("url").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'url'." });
            };
            let url_class = crate::permissions::classify_url(url);
            if matches!(url_class, crate::permissions::UrlClass::InvalidScheme) {
                return json!({ "ok": false, "error": "fetch_url only allows http:// and https:// URLs." });
            }
            if matches!(url_class, crate::permissions::UrlClass::MetadataBlocked) {
                return json!({ "ok": false, "error": "Access to cloud metadata or link-local addresses is blocked." });
            }
            let allow_private = matches!(url_class, crate::permissions::UrlClass::PrivateLan);
            let timeout_sec = args.get("timeout_sec").and_then(|v| v.as_u64()).unwrap_or(10).clamp(1, 60);
            let policy = reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= 5 {
                    return attempt.error("Too many redirects");
                }
                match crate::permissions::classify_url(attempt.url().as_str()) {
                    crate::permissions::UrlClass::InvalidScheme => {
                        attempt.error("Redirect to unsupported URL scheme blocked")
                    }
                    crate::permissions::UrlClass::MetadataBlocked => {
                        attempt.error("Redirect to cloud metadata / link-local address blocked")
                    }
                    crate::permissions::UrlClass::PrivateLan if !allow_private => {
                        attempt.error("Redirect to private/LAN address blocked")
                    }
                    _ => attempt.follow(),
                }
            });
            let Ok(client) = reqwest::Client::builder()
                .timeout(Duration::from_secs(timeout_sec))
                .redirect(policy)
                .build()
            else {
                return json!({ "ok": false, "error": "Failed to build HTTP client." });
            };
            match client.get(url).send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let final_url = resp.url().to_string();
                    let mut stream = resp.bytes_stream();
                    let mut buf: Vec<u8> = Vec::new();
                    let mut truncated = false;
                    while let Some(chunk_res) = stream.next().await {
                        match chunk_res {
                            Ok(chunk) => {
                                if buf.len() + chunk.len() > MAX_FETCH_BYTES {
                                    let remain = MAX_FETCH_BYTES.saturating_sub(buf.len());
                                    buf.extend_from_slice(&chunk[..remain]);
                                    truncated = true;
                                    break;
                                }
                                buf.extend_from_slice(&chunk);
                            }
                            Err(_) => break,
                        }
                    }
                    let body = String::from_utf8_lossy(&buf);
                    json!({
                        "ok": (200..400).contains(&status),
                        "status": status,
                        "url": final_url,
                        "body_truncated": truncated,
                        "body": truncate(&body, 4000),
                    })
                }
                Err(e) => json!({ "ok": false, "error": format!("Fetch failed: {e}") }),
            }
        }
        _ => json!({ "ok": false, "error": format!("Unknown built-in tool '{name}'.") }),
    }
}

fn wildcard_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut match_ti) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi].eq_ignore_ascii_case(&t[ti])) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            match_ti = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            match_ti += 1;
            ti = match_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn collect_glob(base: &Path, dir: &Path, pattern: &str, max_results: usize, out: &mut Vec<String>) {
    if out.len() >= max_results {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let clean_pat = pattern.trim_start_matches("**/");
    for entry in rd.flatten() {
        if out.len() >= max_results {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            let name = entry.file_name();
            if SKIP_DIRS.iter().any(|s| name.to_string_lossy().as_ref() == *s) {
                continue;
            }
            collect_glob(base, &path, pattern, max_results, out);
        } else {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let fname = entry.file_name().to_string_lossy().to_string();
            if wildcard_match(clean_pat, &rel) || (!pattern.contains('/') && wildcard_match(clean_pat, &fname)) {
                out.push(rel);
            }
        }
    }
}

fn collect_matches(base: &Path, dir: &Path, pattern: &str, max_results: usize, out: &mut Vec<String>) {
    if out.len() >= max_results {
        return;
    }
    if dir.is_file() {
        search_one_file(base, dir, pattern, max_results, out);
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= max_results {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            let name = entry.file_name();
            if SKIP_DIRS.iter().any(|s| name.to_string_lossy().as_ref() == *s) {
                continue;
            }
            collect_matches(base, &path, pattern, max_results, out);
        } else {
            search_one_file(base, &path, pattern, max_results, out);
        }
    }
}

fn search_one_file(base: &Path, file: &Path, pattern: &str, max_results: usize, out: &mut Vec<String>) {
    let Ok(meta) = fs::metadata(file) else {
        return;
    };
    if meta.len() > 2_000_000 {
        return;
    }
    let Ok(bytes) = fs::read(file) else {
        return;
    };
    if bytes.iter().take(4096).any(|b| *b == 0) {
        return;
    }
    let text = String::from_utf8_lossy(&bytes);
    let rel = file.strip_prefix(base).unwrap_or(file).to_string_lossy();
    for (idx, line) in text.lines().enumerate() {
        if line.contains(pattern) {
            let preview: String = line.chars().take(240).collect();
            out.push(format!("{rel}:{}: {preview}", idx + 1));
            if out.len() >= max_results {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_roundtrip_overwrites_safely() {
        let dir = std::env::temp_dir().join(format!("strata_atomic_test_{}", std::process::id()));
        let f = dir.join("cfg.json");
        atomic_write_string(&f, "first").unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "first");
        atomic_write_string(&f, "second-updated").unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "second-updated");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wait_child_handles_large_output_without_deadlock() {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("powershell.exe");
            c.args(["-NoProfile", "-Command", "1..12000 | ForEach-Object { \"line-$_-abcdefghijklmnopqrstuvwxyz\" }"]);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "seq 1 12000"]);
            c
        };
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let child = cmd.spawn().expect("spawn shell");
        let res = wait_child_with_limits(child, Duration::from_secs(20), None, false).expect("wait child");
        assert!(!res.timed_out);
        assert!(!res.cancelled);
        assert_eq!(res.exit_code, 0);
        assert!(res.stdout.len() > 100_000, "expected large stdout capture, got {} bytes", res.stdout.len());
    }

    #[test]
    fn wait_child_respects_cancel_flag() {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("powershell.exe");
            c.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"]);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 30"]);
            c
        };
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let child = cmd.spawn().expect("spawn sleeper");
        let flag = Arc::new(AtomicBool::new(false));
        let flag_bg = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(250));
            flag_bg.store(true, Ordering::Relaxed);
        });
        let started = Instant::now();
        let res = wait_child_with_limits(child, Duration::from_secs(20), Some(flag), false).expect("wait child");
        assert!(res.cancelled);
        assert!(started.elapsed() < Duration::from_secs(5), "cancel should stop quickly");
    }
}
