use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use futures_util::StreamExt;
use regex::RegexBuilder;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Prefer PowerShell 7 (pwsh) when installed (MSI install first, then Store alias); fall back to Windows PowerShell 5.1.
#[cfg(windows)]
fn preferred_shell() -> String {
    let mut candidates: Vec<String> = Vec::new();
    candidates.push(r"C:\Program Files\PowerShell\7\pwsh.exe".into());
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(format!("{pf}\\PowerShell\\7\\pwsh.exe"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(format!("{local}\\Microsoft\\WindowsApps\\pwsh.exe"));
    }
    for p in candidates {
        if std::path::Path::new(&p).exists() {
            return p;
        }
    }
    "powershell.exe".into()
}

/// Locate Git Bash on Windows when explicitly requested (`shell: "bash"`).
#[cfg(windows)]
fn preferred_bash() -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    candidates.push(r"C:\Program Files\Git\bin\bash.exe".into());
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(format!("{pf}\\Git\\bin\\bash.exe"));
    }
    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        candidates.push(format!("{pf86}\\Git\\bin\\bash.exe"));
    }
    candidates.push(r"E:\Git\bin\bash.exe".into());
    for p in candidates {
        if std::path::Path::new(&p).exists() {
            return Some(p);
        }
    }
    None
}

/// Build a shell Command honoring an optional `shell` selector ("pwsh" | "bash") with UTF-8 configured automatically.
fn build_shell_command(command: &str, shell_pref: Option<&str>) -> Result<(Command, String), String> {
    let pref = shell_pref.unwrap_or("pwsh").trim().to_ascii_lowercase();
    let want_bash = matches!(pref.as_str(), "bash" | "git-bash" | "sh");

    #[cfg(windows)]
    {
        if want_bash {
            let bash_bin = preferred_bash().ok_or_else(|| {
                "Git Bash (bash.exe) not found. Omit shell or pass shell=\"pwsh\" instead.".to_string()
            })?;
            let mut c = Command::new(&bash_bin);
            c.args(["-c", command]).env("LANG", "C.UTF-8");
            c.creation_flags(CREATE_NO_WINDOW);
            return Ok((c, "bash.exe".to_string()));
        }
        let shell_bin = preferred_shell();
        let label = std::path::Path::new(&shell_bin)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("pwsh.exe")
            .to_string();
        let wrapped = format!(
            "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[System.Text.UTF8Encoding]::new($false); {command}"
        );
        let mut c = Command::new(&shell_bin);
        c.args(["-NoProfile", "-Command", &wrapped]);
        c.creation_flags(CREATE_NO_WINDOW);
        Ok((c, label))
    }

    #[cfg(not(windows))]
    {
        if !want_bash && pref == "pwsh" {
            let mut c = Command::new("pwsh");
            c.args(["-NoProfile", "-Command", command]);
            return Ok((c, "pwsh".to_string()));
        }
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        Ok((c, "sh".to_string()))
    }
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
const MAX_BG_LOG_BYTES: usize = 64 * 1024;
const MAX_FETCH_BYTES: usize = 2 * 1024 * 1024;
const SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", "__pycache__", ".venv", "target", "dist", "build", ".next", "out",
    "bin", "obj", ".turbo", ".cache",
];

#[cfg(windows)]
extern "system" {
    fn MultiByteToWideChar(
        code_page: u32,
        dw_flags: u32,
        lp_multi_byte_str: *const u8,
        cb_multi_byte: i32,
        lp_wide_char_str: *mut u16,
        cch_wide_char: i32,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteW(
        hwnd: isize,
        lp_operation: *const u16,
        lp_file: *const u16,
        lp_parameters: *const u16,
        lp_directory: *const u16,
        n_show_cmd: i32,
    ) -> isize;
}

fn decode_text_bytes(bytes: &[u8]) -> (String, &'static str) {
    let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(s) = std::str::from_utf8(slice) {
        return (s.to_string(), "utf-8");
    }
    #[cfg(windows)]
    {
        if !slice.is_empty() && slice.len() <= (i32::MAX as usize) {
            let needed = unsafe { MultiByteToWideChar(936, 0, slice.as_ptr(), slice.len() as i32, std::ptr::null_mut(), 0) };
            if needed > 0 {
                let mut wide = vec![0u16; needed as usize];
                let written = unsafe {
                    MultiByteToWideChar(936, 0, slice.as_ptr(), slice.len() as i32, wide.as_mut_ptr(), needed)
                };
                if written > 0 {
                    wide.truncate(written as usize);
                    return (String::from_utf16_lossy(&wide), "gbk");
                }
            }
        }
    }
    (String::from_utf8_lossy(slice).into_owned(), "utf-8-lossy")
}

#[cfg(windows)]
fn shell_execute_open(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    let file_w: Vec<u16> = normalize_display_path(path).as_os_str().encode_wide().chain(Some(0)).collect();
    let verb_w: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let rc = unsafe { ShellExecuteW(0, verb_w.as_ptr(), file_w.as_ptr(), std::ptr::null(), std::ptr::null(), 1) };
    if rc > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed with code {rc}"))
    }
}

fn line_diff_counts(old_s: &str, new_s: &str) -> (usize, usize) {
    let old_lines: Vec<&str> = old_s.lines().collect();
    let new_lines: Vec<&str> = new_s.lines().collect();
    let mut prefix = 0usize;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut old_end = old_lines.len();
    let mut new_end = new_lines.len();
    while old_end > prefix && new_end > prefix && old_lines[old_end - 1] == new_lines[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }
    (new_end - prefix, old_end - prefix)
}

fn decode_html_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '&' {
            if let Some(rel) = chars[i + 1..chars.len().min(i + 12)].iter().position(|&c| c == ';') {
                let ent: String = chars[i + 1..i + 1 + rel].iter().collect();
                let decoded = match ent.as_str() {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" | "#39" => Some('\''),
                    "nbsp" => Some(' '),
                    x if x.starts_with("#x") || x.starts_with("#X") => {
                        u32::from_str_radix(&x[2..], 16).ok().and_then(char::from_u32)
                    }
                    x if x.starts_with('#') => x[1..].parse::<u32>().ok().and_then(char::from_u32),
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += rel + 2;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn strip_html_to_text(html: &str) -> String {
    // Remove HTML comments
    let mut no_comments = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find("<!--") {
        no_comments.push_str(&rest[..start]);
        if let Some(end) = rest[start + 4..].find("-->") {
            rest = &rest[start + 4 + end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    no_comments.push_str(rest);

    // Strip tags & drop content inside script/style/noscript/svg/head
    let lower = no_comments.to_ascii_lowercase();
    let bytes = no_comments.as_bytes();
    let lbytes = lower.as_bytes();
    let mut out = String::with_capacity(no_comments.len() / 2);
    let mut i = 0;
    let skip_blocks = ["script", "style", "noscript", "svg", "head"];
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let mut matched_skip = None;
            for tag in skip_blocks {
                let open = format!("<{tag}");
                if lbytes[i..].starts_with(open.as_bytes()) {
                    let next = lbytes.get(i + open.len()).copied().unwrap_or(b'>');
                    if matches!(next, b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/') {
                        matched_skip = Some(tag);
                        break;
                    }
                }
            }
            if let Some(tag) = matched_skip {
                let close = format!("</{tag}>");
                if let Some(pos) = lower[i..].find(&close) {
                    i += pos + close.len();
                    out.push('\n');
                    continue;
                }
            }
            if let Some(gt) = no_comments[i..].find('>') {
                let tag_str = lower[i + 1..i + gt].trim();
                let is_block = tag_str.starts_with("br")
                    || tag_str.starts_with("/p")
                    || tag_str.starts_with("/div")
                    || tag_str.starts_with("/li")
                    || tag_str.starts_with("/tr")
                    || tag_str.starts_with("/h1")
                    || tag_str.starts_with("/h2")
                    || tag_str.starts_with("/h3")
                    || tag_str.starts_with("/h4")
                    || tag_str.starts_with("/h5")
                    || tag_str.starts_with("/h6")
                    || tag_str.starts_with("p ")
                    || tag_str == "p"
                    || tag_str.starts_with("li ")
                    || tag_str == "li";
                if is_block {
                    out.push('\n');
                }
                i += gt + 1;
                continue;
            }
        }
        let ch = no_comments[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }

    let decoded = decode_html_entities(&out);
    let mut cleaned = Vec::new();
    for line in decoded.lines() {
        let t = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !t.is_empty() {
            cleaned.push(t);
        }
    }
    cleaned.join("\n")
}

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

fn spawn_rolling_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
    sink: Arc<Mutex<Vec<u8>>>,
    max_bytes: usize,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if let Ok(mut guard) = sink.lock() {
                        guard.extend_from_slice(&buf[..n]);
                        if guard.len() > max_bytes {
                            let drop_len = guard.len() - max_bytes;
                            guard.drain(..drop_len);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
}

pub struct TrackedJob {
    pub pid: u32,
    pub command: String,
    pub child: Child,
    pub stdout_buf: Arc<Mutex<Vec<u8>>>,
    pub stderr_buf: Arc<Mutex<Vec<u8>>>,
    pub exit_code: Option<i32>,
}

pub fn fs_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "find_files",
                "description": "List a directory (omit pattern) or find files matching a wildcard pattern (e.g. '*.html', 'src/**/*.rs') inside the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Directory relative path (default '.')." },
                        "pattern": { "type": "string", "description": "Optional wildcard filename/path pattern." },
                        "max_results": { "type": "integer", "description": "Maximum entries/paths (default 100)." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a UTF-8 file with 1-based line numbers. For 2+ file ranges in one call, pass requests[] instead of path.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path to read (single-file mode)." },
                        "start_line": { "type": "integer", "description": "1-based start line (default 1)." },
                        "end_line": { "type": "integer", "description": "1-based end line (default 200)." },
                        "requests": {
                            "type": "array",
                            "description": "Batch mode: read up to 12 file line ranges in one call.",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "path": { "type": "string" },
                                    "start_line": { "type": "integer" },
                                    "end_line": { "type": "integer" }
                                },
                                "required": ["path"]
                            }
                        }
                    }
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
                "description": "Replace unique exact substring(s) in an existing file. Pass either (old_text, new_text) or multi-hunk edits[].",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path to edit." },
                        "old_text": { "type": "string", "description": "Exact existing text (single-edit mode)." },
                        "new_text": { "type": "string", "description": "Replacement text (single-edit mode)." },
                        "replace_all": { "type": "boolean", "description": "Replace all occurrences instead of requiring a unique match." },
                        "edits": {
                            "type": "array",
                            "description": "Atomic multi-hunk replacements applied in order.",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "old_text": { "type": "string" },
                                    "new_text": { "type": "string" },
                                    "replace_all": { "type": "boolean" }
                                },
                                "required": ["old_text", "new_text"]
                            }
                        }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "delete_file",
                "description": "Safely delete a file inside the workspace (pass recursive=true to delete a directory).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Target file or directory path." },
                        "recursive": { "type": "boolean", "description": "Required to delete a non-empty directory." }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "move_file",
                "description": "Rename or move a file or directory inside the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "from": { "type": "string", "description": "Source path." },
                        "to": { "type": "string", "description": "Destination path." }
                    },
                    "required": ["from", "to"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "search_text",
                "description": "Search across workspace files (literal or regex, optional glob, context lines, and output mode).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Literal text or regex pattern." },
                        "path": { "type": "string", "description": "Relative directory or file (default '.')." },
                        "glob": { "type": "string", "description": "Optional filename/path filter, e.g. '*.rs' or '*.{ts,js}'." },
                        "regex": { "type": "boolean", "description": "Treat pattern as regular expression." },
                        "case_insensitive": { "type": "boolean", "description": "Ignore ASCII/Unicode case." },
                        "context_lines": { "type": "integer", "description": "Extra context lines around matches (0-5)." },
                        "output_mode": { "type": "string", "enum": ["content", "files_with_matches", "count"], "description": "Return matching lines, file paths only, or counts." },
                        "max_results": { "type": "integer", "description": "Max matches (default 50)." }
                    },
                    "required": ["pattern"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "open_path",
                "description": "Open a file with its default Windows application, or pass reveal=true to select it in Windows Explorer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Workspace-relative or absolute path." },
                        "reveal": { "type": "boolean", "description": "If true, reveal and select the path in Explorer instead of launching it." }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "file_outline",
                "description": "Extract symbol/section outline with 1-based line numbers for code, Markdown, or JSON files before ranged read_file (>300 lines).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path to outline." },
                        "max_items": { "type": "integer", "description": "Maximum outline items (default 120)." }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "read_image",
                "description": "Load a local image (PNG/JPG/WebP/GIF, <=8 MB) so vision models can inspect it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Workspace-relative or absolute image path." }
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
                "description": "Run a shell command in the workspace (or optional cwd). Uses PowerShell 7 (pwsh) by default with UTF-8 already configured; pass shell='bash' for Git Bash (grep/sed/awk/find). Pass background=true for local servers or long jobs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Command to execute (no need to prepend UTF-8 encoding boilerplate)." },
                        "shell": { "type": "string", "enum": ["pwsh", "bash"], "description": "Shell to use: 'pwsh' (default, PowerShell 7) or 'bash' (Git Bash)." },
                        "cwd": { "type": "string", "description": "Optional working directory relative to workspace." },
                        "timeout_sec": { "type": "integer", "description": "Timeout seconds (default 60)." },
                        "background": { "type": "boolean", "description": "Start as tracked background job with captured logs." }
                    },
                    "required": ["command"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "job_status",
                "description": "Check running status and recent stdout/stderr logs of tracked background jobs.",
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
                "name": "run_checks",
                "description": "Run up to 6 independent commands in parallel; returns compact pass summaries and tail output on failure.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "commands": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": { "type": "string" },
                                    "command": { "type": "string" },
                                    "shell": { "type": "string", "enum": ["pwsh", "bash"] },
                                    "cwd": { "type": "string" },
                                    "timeout_sec": { "type": "integer" }
                                },
                                "required": ["command"]
                            }
                        }
                    },
                    "required": ["commands"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fetch_url",
                "description": "Fetch an HTTP(S) URL and return status + cleaned readable text (pass raw=true for unmodified HTML/body).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string", "description": "HTTP URL to fetch." },
                        "raw": { "type": "boolean", "description": "Return raw body without stripping HTML tags." },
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
            "description": "Maintain a 3-5 stage checklist on multi-step tasks; update progress as stages finish and mark completed stages 'done' before the final answer.",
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
            "description": "Pause and present a choice card when a user decision is required. Every item in options MUST be a plain string (never an object).",
            "parameters": {
                "type": "object",
                "properties": {
                    "question": { "type": "string" },
                    "options": { "type": "array", "items": { "type": "string" }, "description": "Plain string labels only." },
                    "multi_select": { "type": "boolean", "description": "Allow selecting multiple options." }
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
            "description": "Delegate a self-contained read/search/research subtask to a helper assistant and get its concise report. Optionally pick a named agent discovered from configured agent folders.",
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

pub fn utility_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "git",
                "description": "Read-only git inspection (status, diff, or log).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["status", "diff", "log"], "description": "Git operation to run." },
                        "path": { "type": "string", "description": "Optional path filter for diff/log." },
                        "stat_only": { "type": "boolean", "description": "For diff: show --stat summary only." },
                        "staged": { "type": "boolean", "description": "For diff: show staged changes (--cached)." },
                        "limit": { "type": "integer", "description": "For log: max commits (default 15, max 50)." },
                        "cwd": { "type": "string", "description": "Optional relative subdirectory." }
                    },
                    "required": ["action"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "clipboard",
                "description": "Read or write the Windows clipboard text safely.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["read", "write"] },
                        "text": { "type": "string", "description": "Text to copy when action='write'." }
                    },
                    "required": ["action"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "memory",
                "description": "Persist short project notes (build commands, conventions, preferences) across conversations.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["list", "read", "save", "delete"] },
                        "scope": { "type": "string", "enum": ["workspace", "global"], "description": "Default 'workspace'." },
                        "key": { "type": "string", "description": "Note key for read/save/delete." },
                        "content": { "type": "string", "description": "Note text for save." }
                    },
                    "required": ["action"]
                }
            }
        }),
    ]
}

pub fn built_in_tool_schemas() -> Vec<Value> {
    let mut all = fs_tool_schemas();
    all.extend(shell_tool_schemas());
    all.extend(utility_tool_schemas());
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
        "find_files" => {
            if let Some(pattern) = args.get("pattern").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let max_results = args.get("max_results").and_then(|v| v.as_u64()).unwrap_or(100).clamp(1, 500) as usize;
                let root = match resolve_safe_path(workdir, rel, allow_outside) {
                    Ok(p) => p,
                    Err(e) => return json!({ "ok": false, "error": e }),
                };
                let mut matched = Vec::new();
                let norm_pat = pattern.replace('\\', "/");
                collect_glob(&root, &root, &norm_pat, max_results + 1, &mut matched);
                let truncated = matched.len() > max_results;
                matched.truncate(max_results);
                json!({ "ok": true, "count": matched.len(), "truncated": truncated, "files": matched })
            } else {
                let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let max_entries = args
                    .get("max_results")
                    .or_else(|| args.get("max_entries"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(200)
                    .clamp(1, 1000) as usize;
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
        }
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
            let norm_pat = pattern.replace('\\', "/");
            collect_glob(&root, &root, &norm_pat, max_results + 1, &mut matched);
            let truncated = matched.len() > max_results;
            matched.truncate(max_results);
            json!({ "ok": true, "count": matched.len(), "truncated": truncated, "files": matched })
        }
        "job_status" => {
            let filter_pid = args.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
            for j in bg_jobs.iter_mut() {
                if j.exit_code.is_none() {
                    if let Ok(Some(st)) = j.child.try_wait() {
                        j.exit_code = Some(st.code().unwrap_or(-1));
                    }
                }
            }
            // Keep all running jobs plus the 8 most recently exited jobs so crash logs remain readable.
            let mut exited_seen = 0usize;
            let mut keep_flags = vec![true; bg_jobs.len()];
            for i in (0..bg_jobs.len()).rev() {
                if bg_jobs[i].exit_code.is_some() {
                    exited_seen += 1;
                    if exited_seen > 8 {
                        keep_flags[i] = false;
                    }
                }
            }
            let mut idx = 0usize;
            bg_jobs.retain(|_| {
                let keep = keep_flags[idx];
                idx += 1;
                keep
            });
            let tail_text = |b: &Arc<Mutex<Vec<u8>>>| -> String {
                let raw = b.lock().map(|g| g.clone()).unwrap_or_default();
                let (s, _) = decode_text_bytes(&raw);
                let chars: Vec<char> = s.chars().collect();
                if chars.len() <= 2000 {
                    s
                } else {
                    chars[chars.len() - 2000..].iter().collect()
                }
            };
            let list: Vec<Value> = bg_jobs
                .iter()
                .filter(|j| filter_pid.map(|p| p == j.pid).unwrap_or(true))
                .map(|j| {
                    json!({
                        "pid": j.pid,
                        "command": j.command,
                        "running": j.exit_code.is_none(),
                        "exit_code": j.exit_code,
                        "stdout_tail": tail_text(&j.stdout_buf),
                        "stderr_tail": tail_text(&j.stderr_buf),
                    })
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
        "file_outline" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let max_items = args.get("max_items").and_then(|v| v.as_u64()).unwrap_or(120).clamp(1, 300) as usize;
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let Ok(bytes) = fs::read(&target) else {
                return json!({ "ok": false, "error": format!("Cannot read file: {}", target.display()) });
            };
            let (raw, encoding) = decode_text_bytes(&bytes);
            let ext = target.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            let (items, truncated) = extract_file_outline(&raw, &ext, max_items);
            json!({
                "ok": true,
                "path": target.to_string_lossy(),
                "encoding": encoding,
                "total_lines": raw.lines().count(),
                "count": items.len(),
                "truncated": truncated,
                "items": items,
            })
        }
        "batch_read" => {
            let Some(arr) = args.get("requests").and_then(|v| v.as_array()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'requests'." });
            };
            let slice = &arr[..arr.len().min(12)];
            let per_file_cap = (MAX_OUTPUT_CHARS / slice.len().max(1)).max(1500);
            let mut results = Vec::with_capacity(slice.len());
            for item in slice {
                let Some(rel) = item.get("path").and_then(|v| v.as_str()) else {
                    results.push(json!({ "ok": false, "error": "Missing 'path'." }));
                    continue;
                };
                let target = match resolve_safe_path(workdir, rel, allow_outside) {
                    Ok(p) => p,
                    Err(e) => {
                        results.push(json!({ "ok": false, "path": rel, "error": e }));
                        continue;
                    }
                };
                let Ok(bytes) = fs::read(&target) else {
                    results.push(json!({ "ok": false, "path": rel, "error": format!("Cannot read file: {}", target.display()) }));
                    continue;
                };
                let (raw, encoding) = decode_text_bytes(&bytes);
                let start = item.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
                let mut end = item.get("end_line").and_then(|v| v.as_u64()).unwrap_or((start + 119) as u64) as usize;
                if end < start { end = start; }
                if end - start > 300 { end = start + 300; }
                let lines: Vec<&str> = raw.lines().collect();
                let s_idx = (start - 1).min(lines.len());
                let e_idx = end.min(lines.len());
                let mut out_lines = Vec::new();
                let mut used = 0usize;
                let mut actual_end = s_idx;
                let mut truncated = false;
                for (off, l) in lines[s_idx..e_idx].iter().enumerate() {
                    let f = format!("{}: {l}", s_idx + off + 1);
                    let fl = f.chars().count() + 1;
                    if !out_lines.is_empty() && used + fl > per_file_cap {
                        truncated = true;
                        break;
                    }
                    used += fl;
                    out_lines.push(f);
                    actual_end = s_idx + off + 1;
                }
                results.push(json!({
                    "ok": true,
                    "path": rel,
                    "encoding": encoding,
                    "total_lines": lines.len(),
                    "shown_start": if lines.is_empty() { 0 } else { s_idx + 1 },
                    "shown_end": actual_end,
                    "has_more": actual_end < lines.len(),
                    "truncated": truncated,
                    "content": out_lines.join("\n"),
                }));
            }
            json!({ "ok": true, "count": results.len(), "results": results })
        }
        "read_image" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let ext = target.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            let mime = match ext.as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                _ => return json!({ "ok": false, "error": format!("Unsupported image extension '.{ext}'. Use png/jpg/webp/gif.") }),
            };
            let Ok(meta) = fs::metadata(&target) else {
                return json!({ "ok": false, "error": format!("Image not found: {}", target.display()) });
            };
            if meta.len() > 8 * 1024 * 1024 {
                return json!({ "ok": false, "error": format!("Image too large ({} bytes, max 8 MB).", meta.len()) });
            }
            let (width, height) = read_image_dimensions(&target).unwrap_or((0, 0));
            let abs = normalize_display_path(&target).to_string_lossy().to_string();
            json!({
                "ok": true,
                "path": abs,
                "image": abs,
                "mime": mime,
                "bytes": meta.len(),
                "width": width,
                "height": height,
            })
        }
        "run_checks" => {
            let Some(arr) = args.get("commands").and_then(|v| v.as_array()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'commands'." });
            };
            if arr.is_empty() {
                return json!({ "ok": false, "error": "commands must not be empty." });
            }
            let mut tasks = Vec::new();
            for (idx, item) in arr.iter().take(6).enumerate() {
                let name = item.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_else(|| format!("check-{}", idx + 1));
                let Some(command) = item.get("command").and_then(|v| v.as_str()) else {
                    return json!({ "ok": false, "error": format!("commands[{idx}] missing 'command'.") });
                };
                let timeout_sec = item.get("timeout_sec").and_then(|v| v.as_u64()).unwrap_or(60).clamp(1, 180);
                let run_cwd = if let Some(c) = item.get("cwd").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    match resolve_safe_path(workdir, c, allow_outside) {
                        Ok(p) if p.is_dir() => p,
                        Ok(p) => return json!({ "ok": false, "error": format!("commands[{idx}].cwd is not a directory: {}", p.display()) }),
                        Err(e) => return json!({ "ok": false, "error": e }),
                    }
                } else {
                    workdir.to_path_buf()
                };
                let shell_pref = item.get("shell").and_then(|v| v.as_str()).map(|s| s.to_string());
                let cmd_owned = command.to_string();
                let cancel_clone = cancel.clone();
                tasks.push(tokio::task::spawn_blocking(move || {
                    let t0 = Instant::now();
                    let (mut cmd, _shell_label) = match build_shell_command(&cmd_owned, shell_pref.as_deref()) {
                        Ok(pair) => pair,
                        Err(e) => return json!({ "name": name, "ok": false, "error": e }),
                    };
                    cmd.current_dir(&run_cwd).stdout(Stdio::piped()).stderr(Stdio::piped());
                    let child = match cmd.spawn() {
                        Ok(ch) => ch,
                        Err(e) => return json!({ "name": name, "ok": false, "error": format!("spawn failed: {e}") }),
                    };
                    match wait_child_with_limits(child, Duration::from_secs(timeout_sec), cancel_clone, false) {
                        Ok(res) => {
                            let ms = t0.elapsed().as_millis() as u64;
                            let ok = res.exit_code == 0 && !res.timed_out && !res.cancelled;
                            let mut obj = json!({
                                "name": name,
                                "ok": ok,
                                "exit_code": res.exit_code,
                                "duration_ms": ms,
                                "timed_out": res.timed_out,
                            });
                            if !ok {
                                obj["stdout"] = json!(truncate(&res.stdout, 2000));
                                obj["stderr"] = json!(truncate(&res.stderr, 2000));
                            } else {
                                let last_line = res.stdout.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").chars().take(160).collect::<String>();
                                if !last_line.is_empty() {
                                    obj["summary"] = json!(last_line);
                                }
                            }
                            obj
                        }
                        Err(e) => json!({ "name": name, "ok": false, "error": e }),
                    }
                }));
            }
            let joined = join_all(tasks).await;
            let results: Vec<Value> = joined
                .into_iter()
                .map(|r| r.unwrap_or_else(|e| json!({ "ok": false, "error": format!("join error: {e}") })))
                .collect();
            let passed = results.iter().filter(|r| r.get("ok").and_then(|v| v.as_bool()) == Some(true)).count();
            json!({
                "ok": passed == results.len(),
                "passed": passed,
                "total": results.len(),
                "results": results,
            })
        }
        "git" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("status");
            let run_cwd = resolve_optional_cwd(workdir, args.get("cwd").and_then(|v| v.as_str()), allow_outside);
            let Ok(cwd) = run_cwd else { return json!({ "ok": false, "error": run_cwd.unwrap_err() }); };
            match action {
                "status" => run_git_readonly(&cwd, &["status", "--short", "--branch"]),
                "diff" => {
                    let mut gargs: Vec<String> = vec!["diff".into()];
                    if args.get("staged").and_then(|v| v.as_bool()).unwrap_or(false) {
                        gargs.push("--cached".into());
                    }
                    if args.get("stat_only").and_then(|v| v.as_bool()).unwrap_or(false) {
                        gargs.push("--stat".into());
                    }
                    if let Some(p) = args.get("path").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                        gargs.push("--".into());
                        gargs.push(p.to_string());
                    }
                    let refs: Vec<&str> = gargs.iter().map(|s| s.as_str()).collect();
                    run_git_readonly(&cwd, &refs)
                }
                "log" => {
                    let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(15).clamp(1, 50);
                    let limit_flag = format!("-{limit}");
                    let mut gargs: Vec<String> = vec!["log".into(), limit_flag, "--oneline".into(), "--decorate".into()];
                    if let Some(p) = args.get("path").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                        gargs.push("--".into());
                        gargs.push(p.to_string());
                    }
                    let refs: Vec<&str> = gargs.iter().map(|s| s.as_str()).collect();
                    run_git_readonly(&cwd, &refs)
                }
                other => json!({ "ok": false, "error": format!("Unsupported git action '{other}'. Use status, diff, or log.") }),
            }
        }
        "git_status" => {
            let run_cwd = resolve_optional_cwd(workdir, args.get("cwd").and_then(|v| v.as_str()), allow_outside);
            let Ok(cwd) = run_cwd else { return json!({ "ok": false, "error": run_cwd.unwrap_err() }); };
            run_git_readonly(&cwd, &["status", "--short", "--branch"])
        }
        "git_diff" => {
            let run_cwd = resolve_optional_cwd(workdir, args.get("cwd").and_then(|v| v.as_str()), allow_outside);
            let Ok(cwd) = run_cwd else { return json!({ "ok": false, "error": run_cwd.unwrap_err() }); };
            let mut gargs: Vec<String> = vec!["diff".into()];
            if args.get("staged").and_then(|v| v.as_bool()).unwrap_or(false) {
                gargs.push("--cached".into());
            }
            if args.get("stat_only").and_then(|v| v.as_bool()).unwrap_or(false) {
                gargs.push("--stat".into());
            }
            if let Some(p) = args.get("path").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                gargs.push("--".into());
                gargs.push(p.to_string());
            }
            let refs: Vec<&str> = gargs.iter().map(|s| s.as_str()).collect();
            run_git_readonly(&cwd, &refs)
        }
        "git_log" => {
            let run_cwd = resolve_optional_cwd(workdir, args.get("cwd").and_then(|v| v.as_str()), allow_outside);
            let Ok(cwd) = run_cwd else { return json!({ "ok": false, "error": run_cwd.unwrap_err() }); };
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(15).clamp(1, 50);
            let limit_flag = format!("-{limit}");
            let mut gargs: Vec<String> = vec!["log".into(), limit_flag, "--oneline".into(), "--decorate".into()];
            if let Some(p) = args.get("path").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                gargs.push("--".into());
                gargs.push(p.to_string());
            }
            let refs: Vec<&str> = gargs.iter().map(|s| s.as_str()).collect();
            run_git_readonly(&cwd, &refs)
        }
        "clipboard" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("read");
            handle_clipboard(action, args.get("text").and_then(|v| v.as_str()).unwrap_or(""))
        }
        "memory" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
            let scope = args.get("scope").and_then(|v| v.as_str()).unwrap_or("workspace");
            let key = args.get("key").and_then(|v| v.as_str()).unwrap_or("");
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            handle_memory(workdir, action, scope, key, content)
        }
        "read_file" => {
            if let Some(arr) = args.get("requests").and_then(|v| v.as_array()) {
                let slice = &arr[..arr.len().min(12)];
                let per_file_cap = (MAX_OUTPUT_CHARS / slice.len().max(1)).max(1500);
                let mut results = Vec::with_capacity(slice.len());
                for item in slice {
                    let Some(rel) = item.get("path").and_then(|v| v.as_str()) else {
                        results.push(json!({ "ok": false, "error": "Missing 'path'." }));
                        continue;
                    };
                    let target = match resolve_safe_path(workdir, rel, allow_outside) {
                        Ok(p) => p,
                        Err(e) => {
                            results.push(json!({ "ok": false, "path": rel, "error": e }));
                            continue;
                        }
                    };
                    let Ok(bytes) = fs::read(&target) else {
                        results.push(json!({ "ok": false, "path": rel, "error": format!("Cannot read file: {}", target.display()) }));
                        continue;
                    };
                    let (raw, encoding) = decode_text_bytes(&bytes);
                    let start = item.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
                    let mut end = item.get("end_line").and_then(|v| v.as_u64()).unwrap_or((start + 119) as u64) as usize;
                    if end < start { end = start; }
                    if end - start > 300 { end = start + 300; }
                    let lines: Vec<&str> = raw.lines().collect();
                    let s_idx = (start - 1).min(lines.len());
                    let e_idx = end.min(lines.len());
                    let mut out_lines = Vec::new();
                    let mut used = 0usize;
                    let mut actual_end = s_idx;
                    let mut truncated = false;
                    for (off, l) in lines[s_idx..e_idx].iter().enumerate() {
                        let f = format!("{}: {l}", s_idx + off + 1);
                        let fl = f.chars().count() + 1;
                        if !out_lines.is_empty() && used + fl > per_file_cap {
                            truncated = true;
                            break;
                        }
                        used += fl;
                        out_lines.push(f);
                        actual_end = s_idx + off + 1;
                    }
                    results.push(json!({
                        "ok": true,
                        "path": rel,
                        "encoding": encoding,
                        "total_lines": lines.len(),
                        "shown_start": if lines.is_empty() { 0 } else { s_idx + 1 },
                        "shown_end": actual_end,
                        "has_more": actual_end < lines.len(),
                        "truncated": truncated,
                        "content": out_lines.join("\n"),
                    }));
                }
                return json!({ "ok": true, "count": results.len(), "results": results });
            }
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path' (or batch 'requests')." });
            };
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let Ok(bytes) = fs::read(&target) else {
                return json!({ "ok": false, "error": format!("Cannot read file: {}", target.display()) });
            };
            let (raw, encoding) = decode_text_bytes(&bytes);
            let start = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
            let mut end = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or((start + 199) as u64) as usize;
            if end < start {
                end = start;
            }
            if end - start > 500 {
                end = start + 500;
            }
            let lines: Vec<&str> = raw.lines().collect();
            let slice_start = (start - 1).min(lines.len());
            let capped_end = end.min(lines.len());
            let mut shown_lines = Vec::new();
            let mut char_used = 0usize;
            let mut actual_end = slice_start;
            let mut char_truncated = false;
            for (offset, l) in lines[slice_start..capped_end].iter().enumerate() {
                let formatted = format!("{}: {l}", slice_start + offset + 1);
                let flen = formatted.chars().count() + 1;
                if !shown_lines.is_empty() && char_used + flen > MAX_OUTPUT_CHARS {
                    char_truncated = true;
                    break;
                }
                char_used += flen;
                shown_lines.push(formatted);
                actual_end = slice_start + offset + 1;
            }
            let has_more = actual_end < lines.len();
            let mut body = shown_lines.join("\n");
            if has_more {
                let outline_tip = if lines.len() > 300 {
                    " Tip: file >300 lines; prefer file_outline or search_text first to locate target lines."
                } else {
                    ""
                };
                body.push_str(&format!(
                    "\n\n[Showing lines {}-{} of {}{}. Call read_file with start_line={} to continue.{}]",
                    if lines.is_empty() { 0 } else { slice_start + 1 },
                    actual_end,
                    lines.len(),
                    if char_truncated { " (output cap reached)" } else { "" },
                    actual_end + 1,
                    outline_tip
                ));
            }
            json!({
                "ok": true,
                "path": target.to_string_lossy(),
                "encoding": encoding,
                "total_lines": lines.len(),
                "shown_start": if lines.is_empty() { 0 } else { slice_start + 1 },
                "shown_end": actual_end,
                "has_more": has_more,
                "truncated": char_truncated,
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
            let prev_bytes = fs::read(&target).ok();
            let prev_content = prev_bytes.as_ref().map(|b| decode_text_bytes(b).0).unwrap_or_default();
            let new_lines = content.lines().count();
            let (added_lines, removed_lines) = if prev_content.is_empty() {
                (new_lines, 0)
            } else {
                line_diff_counts(&prev_content, content)
            };
            let snap_id = record_file_backup(workdir, &target, "write_file", None);
            match atomic_write_string(&target, content) {
                Ok(()) => json!({
                    "ok": true,
                    "path": target.to_string_lossy(),
                    "rel_path": rel,
                    "bytes": content.len(),
                    "lines": new_lines,
                    "added_lines": added_lines,
                    "removed_lines": removed_lines,
                    "snapshot_id": snap_id,
                }),
                Err(e) => json!({ "ok": false, "error": format!("Write failed: {e}") }),
            }
        }
        "edit_file" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let Ok(bytes) = fs::read(&target) else {
                return json!({ "ok": false, "error": format!("Cannot read file: {}", target.display()) });
            };
            let (original, _enc) = decode_text_bytes(&bytes);
            let mut hunks: Vec<(String, String, bool)> = Vec::new();
            if let Some(arr) = args.get("edits").and_then(|v| v.as_array()) {
                for (i, item) in arr.iter().enumerate() {
                    let Some(old_t) = item.get("old_text").and_then(|v| v.as_str()) else {
                        return json!({ "ok": false, "error": format!("edits[{i}] missing 'old_text'.") });
                    };
                    let Some(new_t) = item.get("new_text").and_then(|v| v.as_str()) else {
                        return json!({ "ok": false, "error": format!("edits[{i}] missing 'new_text'.") });
                    };
                    let rep_all = item.get("replace_all").and_then(|v| v.as_bool()).unwrap_or(false);
                    hunks.push((old_t.to_string(), new_t.to_string(), rep_all));
                }
            } else {
                let Some(old_text) = args.get("old_text").and_then(|v| v.as_str()) else {
                    return json!({ "ok": false, "error": "Missing 'old_text' (or 'edits' array)." });
                };
                let Some(new_text) = args.get("new_text").and_then(|v| v.as_str()) else {
                    return json!({ "ok": false, "error": "Missing required parameter 'new_text'." });
                };
                let rep_all = args.get("replace_all").and_then(|v| v.as_bool()).unwrap_or(false);
                hunks.push((old_text.to_string(), new_text.to_string(), rep_all));
            }
            if hunks.is_empty() {
                return json!({ "ok": false, "error": "No edits provided." });
            }
            let mut updated = original.clone();
            let mut total_replaced = 0usize;
            for (idx, (old_t, new_t, rep_all)) in hunks.iter().enumerate() {
                match apply_one_edit(&updated, old_t, new_t, *rep_all) {
                    Ok((next, cnt)) => {
                        updated = next;
                        total_replaced += cnt;
                    }
                    Err(e) => {
                        let prefix = if hunks.len() > 1 { format!("edits[{idx}]: ") } else { String::new() };
                        let mut err_obj = json!({ "ok": false, "error": format!("{prefix}{e}") });
                        attach_edit_mismatch_hint(&mut err_obj, &updated, old_t);
                        return err_obj;
                    }
                }
            }
            let (added_lines, removed_lines) = line_diff_counts(&original, &updated);
            let total_bytes = updated.len();
            let snap_id = record_file_backup(workdir, &target, "edit_file", None);
            match atomic_write_string(&target, &updated) {
                Ok(()) => json!({
                    "ok": true,
                    "path": target.to_string_lossy(),
                    "rel_path": rel,
                    "bytes": total_bytes,
                    "replaced": total_replaced,
                    "hunks": hunks.len(),
                    "added_lines": added_lines,
                    "removed_lines": removed_lines,
                    "snapshot_id": snap_id,
                }),
                Err(e) => json!({ "ok": false, "error": format!("Write failed: {e}") }),
            }
        }
        "delete_file" => {
            let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'path'." });
            };
            let recursive = args.get("recursive").and_then(|v| v.as_bool()).unwrap_or(false);
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            if !target.exists() {
                return json!({ "ok": false, "error": format!("Path does not exist: {}", target.display()) });
            }
            let snap_id = if target.is_file() {
                record_file_backup(workdir, &target, "delete_file", None)
            } else {
                None
            };
            let res = if target.is_dir() {
                if recursive {
                    fs::remove_dir_all(&target)
                } else {
                    fs::remove_dir(&target)
                }
            } else {
                fs::remove_file(&target)
            };
            match res {
                Ok(()) => json!({ "ok": true, "deleted": target.to_string_lossy(), "rel_path": rel, "snapshot_id": snap_id }),
                Err(e) => json!({ "ok": false, "error": format!("Delete failed: {e}") }),
            }
        }
        "move_file" => {
            let Some(from_rel) = args.get("from").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'from'." });
            };
            let Some(to_rel) = args.get("to").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'to'." });
            };
            let src = match resolve_safe_path(workdir, from_rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let dst = match resolve_safe_path(workdir, to_rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            if !src.exists() {
                return json!({ "ok": false, "error": format!("Source not found: {}", src.display()) });
            }
            if let Some(parent) = dst.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    return json!({ "ok": false, "error": format!("mkdir failed: {e}") });
                }
            }
            let snap_id = if src.is_file() {
                record_file_backup(workdir, &src, "move_file", Some(&dst))
            } else {
                None
            };
            match fs::rename(&src, &dst) {
                Ok(()) => json!({ "ok": true, "from": src.to_string_lossy(), "to": dst.to_string_lossy(), "snapshot_id": snap_id }),
                Err(e) => json!({ "ok": false, "error": format!("Move failed: {e}") }),
            }
        }
        "search_text" => {
            let Some(pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
                return json!({ "ok": false, "error": "Missing required parameter 'pattern'." });
            };
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let glob_filter = args.get("glob").and_then(|v| v.as_str()).map(|s| s.replace('\\', "/"));
            let use_regex = args.get("regex").and_then(|v| v.as_bool()).unwrap_or(false);
            let case_ins = args.get("case_insensitive").and_then(|v| v.as_bool()).unwrap_or(false);
            let ctx_lines = args.get("context_lines").and_then(|v| v.as_u64()).unwrap_or(0).min(5) as usize;
            let output_mode = args.get("output_mode").and_then(|v| v.as_str()).unwrap_or("content");
            let max_results = args.get("max_results").and_then(|v| v.as_u64()).unwrap_or(50).clamp(1, 200) as usize;
            let root = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let regex = if use_regex {
                match RegexBuilder::new(pattern).case_insensitive(case_ins).build() {
                    Ok(re) => Some(re),
                    Err(e) => return json!({ "ok": false, "error": format!("Invalid regex: {e}") }),
                }
            } else {
                None
            };
            let opts = SearchOpts {
                pattern,
                pattern_lower: pattern.to_lowercase(),
                regex,
                case_insensitive: case_ins,
                glob: glob_filter.as_deref(),
                context_lines: ctx_lines,
                output_mode,
                max_results,
            };
            let mut st = SearchState::default();
            collect_matches(&root, &root, &opts, &mut st);
            json!({
                "ok": true,
                "output_mode": output_mode,
                "count": st.total_matches,
                "truncated": st.truncated,
                "skipped_large_files": st.skipped_large,
                "matches": st.results,
            })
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
            let reveal = args.get("reveal").and_then(|v| v.as_bool()).unwrap_or(false);
            let target = match resolve_safe_path(workdir, rel, allow_outside) {
                Ok(p) => p,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            if !target.exists() {
                return json!({ "ok": false, "error": format!("Path does not exist: {}", target.display()) });
            }
            #[cfg(windows)]
            {
                if reveal {
                    match Command::new("explorer.exe")
                        .arg(format!("/select,{}", normalize_display_path(&target).display()))
                        .spawn()
                    {
                        Ok(_) => json!({ "ok": true, "path": target.to_string_lossy(), "revealed": true }),
                        Err(e) => json!({ "ok": false, "error": format!("Failed to reveal in Explorer: {e}") }),
                    }
                } else {
                    match shell_execute_open(&target) {
                        Ok(()) => json!({ "ok": true, "path": target.to_string_lossy(), "opened": true }),
                        Err(e) => json!({ "ok": false, "error": format!("Failed to open path: {e}") }),
                    }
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
            let run_cwd = if let Some(cwd_arg) = args.get("cwd").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                match resolve_safe_path(workdir, cwd_arg, allow_outside) {
                    Ok(p) if p.is_dir() => p,
                    Ok(p) => return json!({ "ok": false, "error": format!("cwd is not a directory: {}", p.display()) }),
                    Err(e) => return json!({ "ok": false, "error": e }),
                }
            } else {
                workdir.to_path_buf()
            };

            let pure_file_tip = if is_plain_file_shell_command(command) {
                Some("Prefer dedicated read_file / find_files / search_text over shell commands for plain file inspection.")
            } else {
                None
            };
            let shell_pref = args.get("shell").and_then(|v| v.as_str());
            let (mut cmd, shell_label) = match build_shell_command(command, shell_pref) {
                Ok(pair) => pair,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            cmd.current_dir(&run_cwd);

            if bg {
                cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
                return match cmd.spawn() {
                    Ok(mut child) => {
                        let stdout_buf = Arc::new(Mutex::new(Vec::new()));
                        let stderr_buf = Arc::new(Mutex::new(Vec::new()));
                        if let Some(r) = child.stdout.take() {
                            spawn_rolling_pipe_reader(r, stdout_buf.clone(), MAX_BG_LOG_BYTES);
                        }
                        if let Some(r) = child.stderr.take() {
                            spawn_rolling_pipe_reader(r, stderr_buf.clone(), MAX_BG_LOG_BYTES);
                        }
                        tokio::time::sleep(Duration::from_millis(700)).await;
                        let exit_code = match child.try_wait() {
                            Ok(Some(st)) => Some(st.code().unwrap_or(-1)),
                            _ => None,
                        };
                        let alive = exit_code.is_none();
                        let pid = child.id();
                        if alive {
                            crate::proc_registry::register(pid, &shell_label, "bg_job");
                        }
                        let out_tail = decode_text_bytes(&stdout_buf.lock().map(|g| g.clone()).unwrap_or_default()).0;
                        let err_tail = decode_text_bytes(&stderr_buf.lock().map(|g| g.clone()).unwrap_or_default()).0;
                        bg_jobs.push(TrackedJob {
                            pid,
                            command: command.to_string(),
                            child,
                            stdout_buf,
                            stderr_buf,
                            exit_code,
                        });
                        json!({
                            "ok": alive,
                            "background": true,
                            "pid": pid,
                            "running": alive,
                            "exit_code": exit_code,
                            "stdout_tail": truncate(&out_tail, 2000),
                            "stderr_tail": truncate(&err_tail, 2000),
                        })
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
                    let mut out_json = json!({
                        "ok": res.exit_code == 0,
                        "exit_code": res.exit_code,
                        "stdout": out_str,
                        "stderr": err_str,
                    });
                    if let Some(tip) = pure_file_tip {
                        if let Some(obj) = out_json.as_object_mut() {
                            obj.insert("tip".into(), json!(tip));
                        }
                    }
                    if res.exit_code != 0 {
                        if let Some(next_step) = infer_shell_error_hint(&res.stderr, &res.stdout, &shell_label) {
                            if let Some(obj) = out_json.as_object_mut() {
                                obj.insert("next_step".into(), json!(next_step));
                            }
                        }
                    }
                    out_json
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
                    let resp_ct_lower = resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_ascii_lowercase();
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
                    let raw_mode = args.get("raw").and_then(|v| v.as_bool()).unwrap_or(false);
                    let content_type = resp_ct_lower.clone();
                    let (decoded, _) = decode_text_bytes(&buf);
                    let looks_html = content_type.contains("html")
                        || decoded.trim_start().to_ascii_lowercase().starts_with("<!doctype")
                        || decoded.trim_start().to_ascii_lowercase().starts_with("<html");
                    let body = if !raw_mode && looks_html {
                        strip_html_to_text(&decoded)
                    } else {
                        decoded
                    };
                    json!({
                        "ok": (200..400).contains(&status),
                        "status": status,
                        "url": final_url,
                        "content_type": content_type,
                        "cleaned": !raw_mode && looks_html,
                        "body_truncated": truncated,
                        "body": truncate(&body, 8000),
                    })
                }
                Err(e) => json!({ "ok": false, "error": format!("Fetch failed: {e}") }),
            }
        }
        _ => json!({ "ok": false, "error": format!("Unknown built-in tool '{name}'.") }),
    }
}

fn apply_one_edit(current: &str, old_text: &str, new_text: &str, replace_all: bool) -> Result<(String, usize), String> {
    if old_text.is_empty() {
        return Err("old_text must not be empty.".into());
    }
    let count = current.matches(old_text).count();
    if count == 1 {
        return Ok((current.replacen(old_text, new_text, 1), 1));
    }
    if count > 1 {
        if replace_all {
            return Ok((current.replace(old_text, new_text), count));
        }
        return Err(format!("old_text matched {count} times; provide more surrounding context or pass replace_all=true."));
    }
    // Surgical CRLF fallback: convert only old_text/new_text to CRLF so mixed-EOL files keep untouched lines intact.
    if current.contains("\r\n") && !old_text.contains("\r\n") && old_text.contains('\n') {
        let old_crlf = old_text.replace('\n', "\r\n");
        let new_crlf = new_text.replace("\n", "\r\n");
        let c2 = current.matches(&old_crlf).count();
        if c2 == 1 {
            return Ok((current.replacen(&old_crlf, &new_crlf, 1), 1));
        }
        if c2 > 1 {
            if replace_all {
                return Ok((current.replace(&old_crlf, &new_crlf), c2));
            }
            return Err(format!("old_text matched {c2} times; provide more surrounding context or pass replace_all=true."));
        }
    }
    Err("old_text not found in file. Use the closest_lines snippet below (or read_file) before retrying edit_file.".into())
}

fn infer_shell_error_hint(stderr: &str, stdout: &str, shell_label: &str) -> Option<&'static str> {
    let combined = format!("{stderr}\n{stdout}").to_ascii_lowercase();
    if combined.contains("token '&&'") || combined.contains("token '||'") {
        return Some("PowerShell 5.1 does not support '&&'/'||'. Use ';' and check $LASTEXITCODE, or pass shell='pwsh' / 'bash'.");
    }
    if combined.contains("commandnotfoundexception") || combined.contains("is not recognized as the name of a cmdlet") {
        if shell_label.contains("pwsh") || shell_label.contains("powershell") {
            return Some("Command not found in PowerShell. If it is a Unix tool (grep/sed/awk/find), retry with shell='bash'; otherwise verify the binary name/PATH.");
        }
        return Some("Command not found. Verify the binary is installed and in PATH before retrying.");
    }
    if combined.contains("cannot find path") || combined.contains("no such file or directory") {
        return Some("Target path was not found. Verify the path with find_files before retrying.");
    }
    None
}

/// Attach actionable mismatch diagnostics directly inside the failed `edit_file` result
/// so the model sees the real file lines immediately without an extra round-trip.
fn attach_edit_mismatch_hint(err_obj: &mut Value, current: &str, old_text: &str) {
    let Some(map) = err_obj.as_object_mut() else { return };
    if old_text.is_empty() {
        return;
    }
    // 1. Ambiguous exact match: report exact 1-based starting line numbers.
    let needle_crlf = if current.contains("\r\n") && !old_text.contains("\r\n") && old_text.contains('\n') {
        Some(old_text.replace('\n', "\r\n"))
    } else {
        None
    };
    let active_needle = if current.matches(old_text).count() > 1 {
        Some(old_text)
    } else {
        needle_crlf.as_deref().filter(|n| current.matches(*n).count() > 1)
    };
    if let Some(needle) = active_needle {
        let match_lines: Vec<usize> = current
            .match_indices(needle)
            .take(10)
            .map(|(byte_idx, _)| current[..byte_idx].bytes().filter(|&b| b == b'\n').count() + 1)
            .collect();
        map.insert("match_lines".into(), json!(match_lines));
        map.insert("hint".into(), json!("Include 2-3 surrounding unique lines in old_text, or pass replace_all=true if every match should change."));
        return;
    }

    // 2. Not found: find the best-matching line window using trimmed non-empty lines.
    let file_lines: Vec<&str> = current.lines().collect();
    let needle_lines: Vec<&str> = old_text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if file_lines.is_empty() || needle_lines.is_empty() {
        return;
    }
    let anchor = needle_lines[0];
    let mut best_score = 0usize;
    let mut best_start = 0usize;
    let win_len = old_text.lines().count().max(needle_lines.len()).min(file_lines.len());
    for (i, fl) in file_lines.iter().enumerate() {
        let ft = fl.trim();
        if ft.is_empty() {
            continue;
        }
        let anchor_hit = ft == anchor || ft.contains(anchor) || anchor.contains(ft);
        if !anchor_hit && needle_lines.len() == 1 {
            continue;
        }
        let mut score = if anchor_hit { 2 } else { 0 };
        let span_end = (i + win_len + 2).min(file_lines.len());
        if needle_lines.len() > 1 {
            for nl in &needle_lines[1..] {
                if file_lines[i..span_end].iter().any(|l| {
                    let t = l.trim();
                    !t.is_empty() && (t == *nl || t.contains(*nl) || nl.contains(t))
                }) {
                    score += 1;
                }
            }
        }
        if score > best_score {
            best_score = score;
            best_start = i;
        }
    }
    if best_score == 0 {
        map.insert("hint".into(), json!("No matching lines found. Use search_text or read_file to locate the current text before editing."));
        return;
    }
    let ctx_start = best_start.saturating_sub(2);
    let ctx_end = (best_start + win_len + 3).min(file_lines.len());
    let mut snippet_lines = Vec::new();
    let mut used = 0usize;
    for idx in ctx_start..ctx_end {
        let line_str = format!("{}: {}", idx + 1, file_lines[idx]);
        used += line_str.chars().count() + 1;
        if used > 900 && !snippet_lines.is_empty() {
            break;
        }
        snippet_lines.push(line_str);
    }
    map.insert(
        "closest_lines".into(),
        json!({
            "start_line": ctx_start + 1,
            "end_line": ctx_start + snippet_lines.len(),
            "snippet": snippet_lines.join("\n"),
        }),
    );
    map.insert("hint".into(), json!("old_text did not match verbatim (check indentation, quotes, or edited lines). Copy the exact text from closest_lines."));
}

fn expand_braces(pat: &str) -> Vec<String> {
    if let (Some(l), Some(r)) = (pat.find('{'), pat.find('}')) {
        if l < r {
            let prefix = &pat[..l];
            let suffix = &pat[r + 1..];
            let inner = &pat[l + 1..r];
            let mut out = Vec::new();
            for alt in inner.split(',') {
                let expanded = format!("{prefix}{alt}{suffix}");
                out.extend(expand_braces(&expanded));
            }
            return out;
        }
    }
    vec![pat.to_string()]
}

fn match_segment(pat: &[char], text: &[char]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut match_ti) = (None, 0usize);
    while ti < text.len() {
        if pi < pat.len() && (pat[pi] == '?' || pat[pi].eq_ignore_ascii_case(&text[ti])) {
            pi += 1;
            ti += 1;
        } else if pi < pat.len() && pat[pi] == '*' {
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
    while pi < pat.len() && pat[pi] == '*' {
        pi += 1;
    }
    pi == pat.len()
}

fn match_glob_segs(pats: &[&str], segs: &[&str]) -> bool {
    if pats.is_empty() {
        return segs.is_empty();
    }
    if pats[0] == "**" {
        if match_glob_segs(&pats[1..], segs) {
            return true;
        }
        return !segs.is_empty() && match_glob_segs(pats, &segs[1..]);
    }
    if segs.is_empty() {
        return false;
    }
    let pchars: Vec<char> = pats[0].chars().collect();
    let schars: Vec<char> = segs[0].chars().collect();
    match_segment(&pchars, &schars) && match_glob_segs(&pats[1..], &segs[1..])
}

fn glob_matches(pattern: &str, rel_path: &str) -> bool {
    let norm_rel = rel_path.replace('\\', "/");
    let fname = norm_rel.rsplit('/').next().unwrap_or(&norm_rel);
    for pat in expand_braces(&pattern.replace('\\', "/")) {
        if !pat.contains('/') {
            let pchars: Vec<char> = pat.chars().collect();
            let fchars: Vec<char> = fname.chars().collect();
            if match_segment(&pchars, &fchars) {
                return true;
            }
        } else {
            let p_segs: Vec<&str> = pat.split('/').filter(|s| !s.is_empty()).collect();
            let r_segs: Vec<&str> = norm_rel.split('/').filter(|s| !s.is_empty()).collect();
            if match_glob_segs(&p_segs, &r_segs) {
                return true;
            }
        }
    }
    false
}

fn collect_glob(base: &Path, dir: &Path, pattern: &str, max_results: usize, out: &mut Vec<String>) {
    if out.len() >= max_results {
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
            collect_glob(base, &path, pattern, max_results, out);
        } else {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            if glob_matches(pattern, &rel) {
                out.push(rel);
            }
        }
    }
}

struct SearchOpts<'a> {
    pattern: &'a str,
    pattern_lower: String,
    regex: Option<regex::Regex>,
    case_insensitive: bool,
    glob: Option<&'a str>,
    context_lines: usize,
    output_mode: &'a str,
    max_results: usize,
}

#[derive(Default)]
struct SearchState {
    results: Vec<String>,
    total_matches: usize,
    skipped_large: usize,
    truncated: bool,
}

fn collect_matches(base: &Path, dir: &Path, opts: &SearchOpts<'_>, st: &mut SearchState) {
    if st.truncated {
        return;
    }
    if dir.is_file() {
        search_one_file(base, dir, opts, st);
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if st.truncated {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            let name = entry.file_name();
            if SKIP_DIRS.iter().any(|s| name.to_string_lossy().as_ref() == *s) {
                continue;
            }
            collect_matches(base, &path, opts, st);
        } else {
            search_one_file(base, &path, opts, st);
        }
    }
}

fn search_one_file(base: &Path, file: &Path, opts: &SearchOpts<'_>, st: &mut SearchState) {
    let rel = file.strip_prefix(base).unwrap_or(file).to_string_lossy().replace('\\', "/");
    if let Some(g) = opts.glob {
        if !glob_matches(g, &rel) {
            return;
        }
    }
    let Ok(meta) = fs::metadata(file) else {
        return;
    };
    if meta.len() > 2_000_000 {
        st.skipped_large += 1;
        return;
    }
    let Ok(bytes) = fs::read(file) else {
        return;
    };
    if bytes.iter().take(4096).any(|b| *b == 0) {
        return;
    }
    let (text, _) = decode_text_bytes(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let is_match = |line: &str| -> bool {
        if let Some(re) = &opts.regex {
            re.is_match(line)
        } else if opts.case_insensitive {
            line.to_lowercase().contains(&opts.pattern_lower)
        } else {
            line.contains(opts.pattern)
        }
    };

    if opts.output_mode == "files_with_matches" {
        if lines.iter().any(|l| is_match(l)) {
            if st.results.len() >= opts.max_results {
                st.truncated = true;
                return;
            }
            st.results.push(rel);
            st.total_matches += 1;
        }
        return;
    }

    if opts.output_mode == "count" {
        let cnt = lines.iter().filter(|l| is_match(l)).count();
        if cnt > 0 {
            if st.results.len() >= opts.max_results {
                st.truncated = true;
                return;
            }
            st.results.push(format!("{rel}:{cnt}"));
            st.total_matches += cnt;
        }
        return;
    }

    for (idx, line) in lines.iter().enumerate() {
        if is_match(line) {
            if st.results.len() >= opts.max_results {
                st.truncated = true;
                return;
            }
            let lo = idx.saturating_sub(opts.context_lines);
            let hi = (idx + opts.context_lines + 1).min(lines.len());
            if opts.context_lines == 0 {
                let preview: String = line.chars().take(240).collect();
                st.results.push(format!("{rel}:{}: {preview}", idx + 1));
            } else {
                let block: Vec<String> = (lo..hi)
                    .map(|k| {
                        let sep = if k == idx { ":" } else { "-" };
                        let preview: String = lines[k].chars().take(240).collect();
                        format!("{rel}{sep}{}{sep} {preview}", k + 1)
                    })
                    .collect();
                st.results.push(block.join("\n"));
            }
            st.total_matches += 1;
        }
    }
}

fn extract_file_outline(raw: &str, ext: &str, max_items: usize) -> (Vec<Value>, bool) {
    let patterns: Vec<(&str, &str)> = match ext {
        "rs" => vec![
            ("fn", r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)"),
            ("type", r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)"),
            ("impl", r"^\s*impl(?:<[^>]*>)?\s+([A-Za-z0-9_:<>,\s]+?)(?:\s+where\b|\s*\{)"),
            ("mod", r"^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)"),
        ],
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "vue" | "svelte" => vec![
            ("fn", r"^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
            ("class", r"^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
            ("type", r"^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
            ("const", r"^\s*export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
        ],
        "cs" | "java" | "kt" => vec![
            ("ns", r"^\s*(?:namespace|package)\s+([A-Za-z0-9_.]+)"),
            ("type", r"^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|record)\s+)*(?:class|struct|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)"),
            ("fn", r"^\s*(?:(?:public|private|protected|internal|static|async|virtual|override|abstract|extern|sealed|fun)\s+)+(?:[A-Za-z0-9_<>,?\[\]]+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\("),
        ],
        "py" => vec![
            ("class", r"^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)"),
            ("fn", r"^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)"),
        ],
        "go" => vec![
            ("fn", r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)"),
            ("type", r"^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)"),
        ],
        "md" | "markdown" | "mdx" => vec![
            ("heading", r"^(#{1,4}\s+.+)$"),
        ],
        "css" | "scss" | "less" => vec![
            ("section", r"^\s*([.#@][A-Za-z0-9_-][^{]{0,60})\s*\{"),
        ],
        "json" => vec![
            ("key", r#"^\s{0,4}"([^"]{1,60})"\s*:"#),
        ],
        _ => vec![
            ("fn", r"^\s*(?:pub\s+|export\s+|async\s+)?(?:fn|function|def|func|class|struct|interface)\s+([A-Za-z_][A-Za-z0-9_]*)"),
        ],
    };
    let compiled: Vec<(&str, regex::Regex)> = patterns
        .into_iter()
        .filter_map(|(k, p)| RegexBuilder::new(p).build().ok().map(|re| (k, re)))
        .collect();
    let mut items = Vec::new();
    let mut truncated = false;
    for (idx, line) in raw.lines().enumerate() {
        for (kind, re) in &compiled {
            if let Some(caps) = re.captures(line) {
                let name = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
                if name.is_empty() {
                    continue;
                }
                if items.len() >= max_items {
                    truncated = true;
                    return (items, truncated);
                }
                items.push(json!({ "line": idx + 1, "kind": kind, "name": name }));
                break;
            }
        }
    }
    (items, truncated)
}

fn read_image_dimensions(path: &Path) -> Option<(u32, u32)> {
    let mut f = File::open(path).ok()?;
    let mut buf = [0u8; 64];
    let n = f.read(&mut buf).ok()?;
    if n >= 24 && buf.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        let w = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let h = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]);
        return Some((w, h));
    }
    if n >= 10 && (&buf[0..6] == b"GIF87a" || &buf[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([buf[6], buf[7]]) as u32;
        let h = u16::from_le_bytes([buf[8], buf[9]]) as u32;
        return Some((w, h));
    }
    None
}

fn resolve_optional_cwd(workdir: &Path, cwd_opt: Option<&str>, allow_outside: bool) -> Result<PathBuf, String> {
    if let Some(c) = cwd_opt.filter(|s| !s.trim().is_empty()) {
        let p = resolve_safe_path(workdir, c, allow_outside)?;
        if !p.is_dir() {
            return Err(format!("cwd is not a directory: {}", p.display()));
        }
        Ok(p)
    } else {
        Ok(workdir.to_path_buf())
    }
}

fn run_git_readonly(cwd: &Path, args: &[&str]) -> Value {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let Ok(out) = cmd.output() else {
        return json!({ "ok": false, "error": "Failed to execute git." });
    };
    let (stdout, _) = decode_text_bytes(&out.stdout);
    let (stderr, _) = decode_text_bytes(&out.stderr);
    json!({
        "ok": out.status.success(),
        "exit_code": out.status.code().unwrap_or(-1),
        "stdout": truncate(&stdout, MAX_OUTPUT_CHARS),
        "stderr": truncate(&stderr, 2000),
    })
}

fn handle_clipboard(action: &str, text: &str) -> Value {
    #[cfg(windows)]
    {
        if action == "write" {
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-Command",
                "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
            let Ok(mut child) = cmd.spawn() else {
                return json!({ "ok": false, "error": "Failed to launch clipboard writer." });
            };
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            match child.wait_with_output() {
                Ok(out) if out.status.success() => json!({ "ok": true, "written_chars": text.chars().count() }),
                Ok(out) => json!({ "ok": false, "error": decode_text_bytes(&out.stderr).0 }),
                Err(e) => json!({ "ok": false, "error": format!("clipboard write failed: {e}") }),
            }
        } else {
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-Command",
                "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Get-Clipboard -Raw",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
            match cmd.output() {
                Ok(out) if out.status.success() => {
                    let (content, _) = decode_text_bytes(&out.stdout);
                    json!({ "ok": true, "content": truncate(&content, MAX_OUTPUT_CHARS) })
                }
                Ok(out) => json!({ "ok": false, "error": decode_text_bytes(&out.stderr).0 }),
                Err(e) => json!({ "ok": false, "error": format!("clipboard read failed: {e}") }),
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (action, text);
        json!({ "ok": false, "error": "clipboard tool is only supported on Windows." })
    }
}

fn memory_dir() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness").join("memories")
}

fn workspace_memory_file(workdir: &Path) -> PathBuf {
    let norm = normalize_display_path(workdir).to_string_lossy().to_ascii_lowercase();
    let mut hash: u64 = 14695981039346656037;
    for b in norm.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    memory_dir().join(format!("ws_{hash:016x}.json"))
}

fn memory_file_for(workdir: &Path, scope: &str) -> PathBuf {
    if scope == "global" {
        memory_dir().join("global.json")
    } else {
        workspace_memory_file(workdir)
    }
}

fn load_memory_map(path: &Path) -> serde_json::Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn handle_memory(workdir: &Path, action: &str, scope: &str, key: &str, content: &str) -> Value {
    let path = memory_file_for(workdir, scope);
    handle_memory_file(&path, action, scope, key, content)
}

fn handle_memory_file(path: &Path, action: &str, scope: &str, key: &str, content: &str) -> Value {
    let mut map = load_memory_map(path);
    match action {
        "list" => {
            let keys: Vec<String> = map.keys().cloned().collect();
            json!({ "ok": true, "scope": scope, "count": keys.len(), "keys": keys })
        }
        "read" => {
            if key.trim().is_empty() {
                return json!({ "ok": true, "scope": scope, "entries": map });
            }
            match map.get(key) {
                Some(v) => json!({ "ok": true, "scope": scope, "key": key, "content": v }),
                None => json!({ "ok": false, "error": format!("No memory note found for key '{key}'.") }),
            }
        }
        "save" => {
            if key.trim().is_empty() {
                return json!({ "ok": false, "error": "Missing required parameter 'key'." });
            }
            map.insert(key.trim().to_string(), json!(content));
            let serialized = serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_else(|_| "{}".into());
            match atomic_write_string(path, &serialized) {
                Ok(()) => json!({ "ok": true, "scope": scope, "key": key.trim(), "saved": true }),
                Err(e) => json!({ "ok": false, "error": format!("Failed to save memory: {e}") }),
            }
        }
        "delete" => {
            if key.trim().is_empty() {
                return json!({ "ok": false, "error": "Missing required parameter 'key'." });
            }
            let removed = map.remove(key.trim()).is_some();
            if removed {
                let serialized = serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_else(|_| "{}".into());
                let _ = atomic_write_string(path, &serialized);
            }
            json!({ "ok": removed, "scope": scope, "key": key.trim(), "deleted": removed })
        }
        _ => json!({ "ok": false, "error": format!("Unknown memory action '{action}'.") }),
    }
}

pub fn memory_catalog_text(workdir: &Path) -> String {
    let mut lines = Vec::new();
    for (scope, label) in [("global", "Global"), ("workspace", "Workspace")] {
        let map = load_memory_map(&memory_file_for(workdir, scope));
        for (k, v) in map.iter().take(16) {
            let preview: String = v.as_str().unwrap_or("").replace('\n', " ").chars().take(140).collect();
            if !preview.is_empty() {
                lines.push(format!("- [{label}] {k}: {preview}"));
            }
        }
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("# Saved Memory Notes\n\n{}\n\nCall `memory(action=\"read\", key=\"...\")` for full text or `memory(action=\"save\", ...)` to update.", lines.join("\n"))
    }
}

pub fn list_memory_notes(workdir: &Path) -> Value {
    let map_to_vec = |scope: &str| -> Vec<Value> {
        load_memory_map(&memory_file_for(workdir, scope))
            .into_iter()
            .map(|(k, v)| {
                json!({
                    "key": k,
                    "content": v.as_str().unwrap_or(""),
                })
            })
            .collect()
    };
    json!({
        "ok": true,
        "workspace": map_to_vec("workspace"),
        "global": map_to_vec("global"),
    })
}

pub fn save_memory_note(workdir: &Path, scope: &str, key: &str, content: &str) -> Value {
    let sc = if scope == "global" { "global" } else { "workspace" };
    handle_memory(workdir, "save", sc, key, content)
}

pub fn delete_memory_note(workdir: &Path, scope: &str, key: &str) -> Value {
    let sc = if scope == "global" { "global" } else { "workspace" };
    handle_memory(workdir, "delete", sc, key, "")
}

// ---- File mutation snapshots, undo, and unified diff ----

const MAX_SNAPSHOT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SNAPSHOTS_PER_WS: usize = 40;
static SNAP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn workspace_hash(workdir: &Path) -> String {
    let norm = normalize_display_path(workdir).to_string_lossy().to_ascii_lowercase();
    let mut hash: u64 = 14695981039346656037;
    for b in norm.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    format!("{hash:016x}")
}

fn backup_dir_for(workdir: &Path) -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness")
        .join("backups")
        .join(workspace_hash(workdir))
}

fn load_snapshot_index(dir: &Path) -> Vec<Value> {
    let idx = dir.join("manifest.json");
    fs::read_to_string(idx)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

fn save_snapshot_index(dir: &Path, entries: &[Value]) {
    let _ = fs::create_dir_all(dir);
    let idx = dir.join("manifest.json");
    if let Ok(raw) = serde_json::to_string_pretty(&Value::Array(entries.to_vec())) {
        let _ = atomic_write_string(&idx, &raw);
    }
}

fn record_file_backup_in_dir(
    dir: &Path,
    workdir: &Path,
    target: &Path,
    op: &str,
    moved_to: Option<&Path>,
) -> Option<String> {
    let existed = target.exists();
    if existed && !target.is_file() {
        return None;
    }
    let size = if existed {
        fs::metadata(target).map(|m| m.len()).unwrap_or(u64::MAX)
    } else {
        0
    };
    if size > MAX_SNAPSHOT_BYTES {
        return None;
    }
    if fs::create_dir_all(dir).is_err() {
        return None;
    }
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let seq = SNAP_SEQ.fetch_add(1, Ordering::Relaxed);
    let id = format!("{ts_ms}_{seq}");

    let before_file = if existed {
        let bak_name = format!("{id}.bak");
        let bak_path = dir.join(&bak_name);
        if fs::copy(target, &bak_path).is_err() {
            return None;
        }
        Some(bak_name)
    } else {
        None
    };

    let dst_before_file = moved_to.and_then(|dst| {
        if dst.is_file() && fs::metadata(dst).map(|m| m.len()).unwrap_or(u64::MAX) <= MAX_SNAPSHOT_BYTES {
            let bak_name = format!("{id}.dst.bak");
            if fs::copy(dst, dir.join(&bak_name)).is_ok() {
                return Some(bak_name);
            }
        }
        None
    });

    let norm_abs = normalize_display_path(target);
    let norm_ws = normalize_display_path(workdir);
    let rel_path = norm_abs
        .strip_prefix(&norm_ws)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| norm_abs.to_string_lossy().to_string());

    let mut entries = load_snapshot_index(dir);
    entries.push(json!({
        "id": id,
        "ts": ts_ms / 1000,
        "op": op,
        "rel_path": rel_path,
        "abs_path": norm_abs.to_string_lossy(),
        "existed": existed,
        "before_file": before_file,
        "moved_to": moved_to.map(|p| normalize_display_path(p).to_string_lossy().to_string()),
        "dst_before_file": dst_before_file,
        "undone": false,
    }));

    while entries.len() > MAX_SNAPSHOTS_PER_WS {
        let oldest = entries.remove(0);
        if let Some(f) = oldest.get("before_file").and_then(|v| v.as_str()) {
            let _ = fs::remove_file(dir.join(f));
        }
        if let Some(f) = oldest.get("dst_before_file").and_then(|v| v.as_str()) {
            let _ = fs::remove_file(dir.join(f));
        }
    }
    save_snapshot_index(dir, &entries);
    Some(id)
}

fn record_file_backup(workdir: &Path, target: &Path, op: &str, moved_to: Option<&Path>) -> Option<String> {
    let dir = backup_dir_for(workdir);
    record_file_backup_in_dir(&dir, workdir, target, op, moved_to)
}

/// Compute a clean unified diff (`@@ -a,b +c,d @@`) with bounded DP for fast interactive review.
pub fn compute_unified_diff(rel_path: &str, old_text: &str, new_text: &str, context: usize) -> (String, usize, usize) {
    let old_lines: Vec<&str> = if old_text.is_empty() {
        Vec::new()
    } else {
        old_text.lines().collect()
    };
    let new_lines: Vec<&str> = if new_text.is_empty() {
        Vec::new()
    } else {
        new_text.lines().collect()
    };
    if old_lines == new_lines {
        return (String::new(), 0, 0);
    }

    let mut prefix = 0usize;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < old_lines.len() - prefix
        && suffix < new_lines.len() - prefix
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let old_mid = &old_lines[prefix..old_lines.len() - suffix];
    let new_mid = &new_lines[prefix..new_lines.len() - suffix];

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Op {
        Eq(usize, usize),
        Del(usize),
        Add(usize),
    }

    let mut ops: Vec<Op> = Vec::with_capacity(old_lines.len() + new_lines.len());
    for i in 0..prefix {
        ops.push(Op::Eq(i, i));
    }

    let m = old_mid.len();
    let n = new_mid.len();
    if m.saturating_mul(n) <= 250_000 {
        let cols = n + 1;
        let mut dp = vec![0u32; (m + 1) * cols];
        for i in (0..m).rev() {
            for j in (0..n).rev() {
                dp[i * cols + j] = if old_mid[i] == new_mid[j] {
                    dp[(i + 1) * cols + j + 1] + 1
                } else {
                    dp[(i + 1) * cols + j].max(dp[i * cols + j + 1])
                };
            }
        }
        let (mut i, mut j) = (0usize, 0usize);
        while i < m && j < n {
            if old_mid[i] == new_mid[j] {
                ops.push(Op::Eq(prefix + i, prefix + j));
                i += 1;
                j += 1;
            } else if dp[(i + 1) * cols + j] >= dp[i * cols + j + 1] {
                ops.push(Op::Del(prefix + i));
                i += 1;
            } else {
                ops.push(Op::Add(prefix + j));
                j += 1;
            }
        }
        while i < m {
            ops.push(Op::Del(prefix + i));
            i += 1;
        }
        while j < n {
            ops.push(Op::Add(prefix + j));
            j += 1;
        }
    } else {
        for i in 0..m {
            ops.push(Op::Del(prefix + i));
        }
        for j in 0..n {
            ops.push(Op::Add(prefix + j));
        }
    }

    let old_tail_start = old_lines.len() - suffix;
    let new_tail_start = new_lines.len() - suffix;
    for k in 0..suffix {
        ops.push(Op::Eq(old_tail_start + k, new_tail_start + k));
    }

    let mut added = 0usize;
    let mut removed = 0usize;
    let mut changed_idxs: Vec<usize> = Vec::new();
    for (idx, op) in ops.iter().enumerate() {
        match op {
            Op::Add(_) => {
                added += 1;
                changed_idxs.push(idx);
            }
            Op::Del(_) => {
                removed += 1;
                changed_idxs.push(idx);
            }
            Op::Eq(_, _) => {}
        }
    }
    if changed_idxs.is_empty() {
        return (String::new(), 0, 0);
    }

    let mut hunks: Vec<(usize, usize)> = Vec::new();
    let mut cur_s = changed_idxs[0].saturating_sub(context);
    let mut cur_e = (changed_idxs[0] + context + 1).min(ops.len());
    for &ci in &changed_idxs[1..] {
        let s = ci.saturating_sub(context);
        let e = (ci + context + 1).min(ops.len());
        if s <= cur_e {
            cur_e = cur_e.max(e);
        } else {
            hunks.push((cur_s, cur_e));
            cur_s = s;
            cur_e = e;
        }
    }
    hunks.push((cur_s, cur_e));

    let mut out = format!("--- a/{rel_path}\n+++ b/{rel_path}\n");
    for (s, e) in hunks {
        let mut old_start = 1usize;
        let mut new_start = 1usize;
        let mut old_cnt = 0usize;
        let mut new_cnt = 0usize;
        let mut got_start = false;
        let mut o_cur = 1usize;
        let mut n_cur = 1usize;
        for (idx, op) in ops.iter().enumerate() {
            if idx == s && !got_start {
                old_start = o_cur;
                new_start = n_cur;
                got_start = true;
            }
            match op {
                Op::Eq(_, _) => {
                    if idx >= s && idx < e {
                        old_cnt += 1;
                        new_cnt += 1;
                    }
                    o_cur += 1;
                    n_cur += 1;
                }
                Op::Del(_) => {
                    if idx >= s && idx < e {
                        old_cnt += 1;
                    }
                    o_cur += 1;
                }
                Op::Add(_) => {
                    if idx >= s && idx < e {
                        new_cnt += 1;
                    }
                    n_cur += 1;
                }
            }
        }
        out.push_str(&format!("@@ -{old_start},{old_cnt} +{new_start},{new_cnt} @@\n"));
        for op in &ops[s..e] {
            match *op {
                Op::Eq(oi, _) => {
                    out.push(' ');
                    out.push_str(old_lines[oi]);
                    out.push('\n');
                }
                Op::Del(oi) => {
                    out.push('-');
                    out.push_str(old_lines[oi]);
                    out.push('\n');
                }
                Op::Add(ni) => {
                    out.push('+');
                    out.push_str(new_lines[ni]);
                    out.push('\n');
                }
            }
        }
    }
    (out, added, removed)
}

fn list_file_snapshots_in_dir(dir: &Path) -> Value {
    let entries = load_snapshot_index(dir);
    let mut rev: Vec<Value> = entries
        .into_iter()
        .rev()
        .filter(|e| !e.get("undone").and_then(|v| v.as_bool()).unwrap_or(false))
        .collect();
    for e in &mut rev {
        let existed = e.get("existed").and_then(|v| v.as_bool()).unwrap_or(false);
        let has_bak = e
            .get("before_file")
            .and_then(|v| v.as_str())
            .map(|f| dir.join(f).is_file())
            .unwrap_or(false);
        if let Some(obj) = e.as_object_mut() {
            obj.insert("can_undo".into(), json!(!existed || has_bak));
        }
    }
    json!({ "ok": true, "snapshots": rev })
}

pub fn list_file_snapshots(workdir: &Path) -> Value {
    list_file_snapshots_in_dir(&backup_dir_for(workdir))
}

fn get_file_snapshot_diff_in_dir(dir: &Path, id: &str) -> Result<Value, String> {
    let entries = load_snapshot_index(dir);
    let entry = entries
        .iter()
        .find(|e| e.get("id").and_then(|v| v.as_str()) == Some(id))
        .ok_or_else(|| format!("Snapshot '{id}' not found."))?;
    let rel_path = entry.get("rel_path").and_then(|v| v.as_str()).unwrap_or("");
    let abs_path = entry.get("abs_path").and_then(|v| v.as_str()).unwrap_or("");
    let op = entry.get("op").and_then(|v| v.as_str()).unwrap_or("edit_file");
    let old_text = entry
        .get("before_file")
        .and_then(|v| v.as_str())
        .and_then(|f| fs::read(dir.join(f)).ok())
        .map(|b| decode_text_bytes(&b).0)
        .unwrap_or_default();
    let new_text = if op == "move_file" {
        entry
            .get("moved_to")
            .and_then(|v| v.as_str())
            .and_then(|p| fs::read(p).ok())
            .map(|b| decode_text_bytes(&b).0)
            .unwrap_or_default()
    } else {
        fs::read(abs_path)
            .ok()
            .map(|b| decode_text_bytes(&b).0)
            .unwrap_or_default()
    };
    let (diff, added, removed) = compute_unified_diff(rel_path, &old_text, &new_text, 3);
    Ok(json!({
        "ok": true,
        "id": id,
        "rel_path": rel_path,
        "abs_path": abs_path,
        "op": op,
        "diff": diff,
        "added": added,
        "removed": removed,
    }))
}

pub fn get_file_snapshot_diff(workdir: &Path, id: &str) -> Result<Value, String> {
    get_file_snapshot_diff_in_dir(&backup_dir_for(workdir), id)
}

fn undo_file_snapshot_in_dir(dir: &Path, id: &str) -> Result<Value, String> {
    let mut entries = load_snapshot_index(dir);
    let pos = entries
        .iter()
        .position(|e| e.get("id").and_then(|v| v.as_str()) == Some(id))
        .ok_or_else(|| format!("Snapshot '{id}' not found."))?;
    let entry = entries[pos].clone();
    if entry.get("undone").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err("Snapshot was already undone.".into());
    }
    let abs_path = PathBuf::from(entry.get("abs_path").and_then(|v| v.as_str()).unwrap_or(""));
    let rel_path = entry.get("rel_path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let op = entry.get("op").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let existed = entry.get("existed").and_then(|v| v.as_bool()).unwrap_or(false);

    if op == "move_file" {
        if let Some(moved_to) = entry.get("moved_to").and_then(|v| v.as_str()) {
            let dst = PathBuf::from(moved_to);
            if let Some(parent) = abs_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if dst.exists() {
                fs::rename(&dst, &abs_path).map_err(|e| format!("Restore move failed: {e}"))?;
            } else if let Some(bak) = entry.get("before_file").and_then(|v| v.as_str()) {
                fs::copy(dir.join(bak), &abs_path).map_err(|e| format!("Restore copy failed: {e}"))?;
            }
            if let Some(dst_bak) = entry.get("dst_before_file").and_then(|v| v.as_str()) {
                let _ = fs::copy(dir.join(dst_bak), &dst);
            }
        }
    } else if existed {
        let bak_name = entry
            .get("before_file")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Backup file missing.".to_string())?;
        let bak_path = dir.join(bak_name);
        if !bak_path.is_file() {
            return Err("Backup file no longer exists.".into());
        }
        if let Some(parent) = abs_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::copy(&bak_path, &abs_path).map_err(|e| format!("Restore failed: {e}"))?;
    } else if abs_path.is_file() {
        fs::remove_file(&abs_path).map_err(|e| format!("Remove created file failed: {e}"))?;
    }

    if let Some(obj) = entries[pos].as_object_mut() {
        obj.insert("undone".into(), json!(true));
    }
    save_snapshot_index(dir, &entries);
    Ok(json!({
        "ok": true,
        "id": id,
        "rel_path": rel_path,
        "abs_path": abs_path.to_string_lossy(),
        "op": op,
    }))
}

pub fn undo_file_snapshot(workdir: &Path, id: &str) -> Result<Value, String> {
    undo_file_snapshot_in_dir(&backup_dir_for(workdir), id)
}

pub fn get_git_file_diff(workdir: &Path, rel_path: &str) -> Result<Value, String> {
    let mut cmd = Command::new("git");
    cmd.arg("diff").arg("--").arg(rel_path).current_dir(workdir);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| format!("git diff failed: {e}"))?;
    let diff = String::from_utf8_lossy(&out.stdout).to_string();
    let mut added = 0usize;
    let mut removed = 0usize;
    for l in diff.lines() {
        if l.starts_with('+') && !l.starts_with("+++") {
            added += 1;
        } else if l.starts_with('-') && !l.starts_with("---") {
            removed += 1;
        }
    }
    Ok(json!({
        "ok": out.status.success(),
        "rel_path": rel_path,
        "diff": diff,
        "added": added,
        "removed": removed,
    }))
}

pub(crate) fn is_plain_file_shell_command(cmd: &str) -> bool {
    let t = cmd.trim();
    if t.is_empty() || t.contains('|') || t.contains(';') || t.contains("&&") || t.contains('>') {
        return false;
    }
    let first = t
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        first.as_str(),
        "get-content" | "gc" | "cat" | "type" | "get-childitem" | "gci" | "ls" | "dir" | "select-string" | "head" | "tail"
    )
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

    #[test]
    fn glob_supports_nested_double_star_and_braces() {
        assert!(glob_matches("src/**/*.rs", "src/main.rs"));
        assert!(glob_matches("src/**/*.rs", "src/a/b/mod.rs"));
        assert!(!glob_matches("src/*.rs", "src/a/b/mod.rs"));
        assert!(glob_matches("*.{ts,js}", "frontend/app.js"));
        assert!(!glob_matches("*.{ts,js}", "frontend/app.py"));
    }

    #[test]
    fn edit_preserves_mixed_eol_and_supports_replace_all() {
        let mixed = "line1\r\nline2\nkeep_lf\nline4\r\n";
        let (out, cnt) = apply_one_edit(mixed, "line1\nline2", "L1\nL2", false).unwrap();
        assert_eq!(cnt, 1);
        assert_eq!(out, "L1\r\nL2\nkeep_lf\nline4\r\n");

        let dup = "foo bar foo baz foo";
        let (out2, cnt2) = apply_one_edit(dup, "foo", "qux", true).unwrap();
        assert_eq!(cnt2, 3);
        assert_eq!(out2, "qux bar qux baz qux");
    }

    #[test]
    fn html_stripper_removes_scripts_and_decodes_entities() {
        let html = "<!doctype html><html><head><style>body{color:red}</style><script>var x=1;</script></head><body><!-- secret --><h1>Hello &amp; World</h1><p>Line 1<br>Line 2</p></body></html>";
        let text = strip_html_to_text(html);
        assert!(!text.contains("color:red"));
        assert!(!text.contains("var x=1"));
        assert!(!text.contains("secret"));
        assert!(text.contains("Hello & World"));
        assert!(text.contains("Line 1"));
        assert!(text.contains("Line 2"));
    }

    #[test]
    fn file_outline_extracts_rust_and_js_symbols() {
        let rs = "pub struct Foo {}\nimpl Foo {\n    pub async fn bar_baz() {}\n}\n";
        let (items, trunc) = extract_file_outline(rs, "rs", 50);
        assert!(!trunc);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["name"], "Foo");
        assert_eq!(items[2]["name"], "bar_baz");

        let md = "# Title\n## Section A\nbody\n";
        let (md_items, _) = extract_file_outline(md, "md", 50);
        assert_eq!(md_items.len(), 2);
        assert_eq!(md_items[1]["name"], "## Section A");
    }

    #[test]
    fn memory_roundtrip_and_catalog() {
        let tmp = std::env::temp_dir().join(format!("strata_mem_test_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let mem_file = tmp.join("ws_test.json");
        let save = handle_memory_file(&mem_file, "save", "workspace", "build_cmd", "cargo check");
        assert_eq!(save["ok"], true);
        let read = handle_memory_file(&mem_file, "read", "workspace", "build_cmd", "");
        assert_eq!(read["content"], "cargo check");
        let list = handle_memory_file(&mem_file, "list", "workspace", "", "");
        assert_eq!(list["count"], 1);
        let del = handle_memory_file(&mem_file, "delete", "workspace", "build_cmd", "");
        assert_eq!(del["deleted"], true);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn snapshot_diff_and_undo_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("strata_snap_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let ws = tmp.join("ws");
        let bak_dir = tmp.join("bak");
        fs::create_dir_all(&ws).unwrap();
        let target = ws.join("hello.txt");
        fs::write(&target, "line1\nline2\nline3\n").unwrap();

        let id = record_file_backup_in_dir(&bak_dir, &ws, &target, "edit_file", None).unwrap();
        fs::write(&target, "line1\nLINE2\nline3\nline4\n").unwrap();

        let listed = list_file_snapshots_in_dir(&bak_dir);
        assert_eq!(listed["snapshots"].as_array().unwrap().len(), 1);

        let diff = get_file_snapshot_diff_in_dir(&bak_dir, &id).unwrap();
        assert_eq!(diff["added"], 2);
        assert_eq!(diff["removed"], 1);
        assert!(diff["diff"].as_str().unwrap().contains("-line2"));
        assert!(diff["diff"].as_str().unwrap().contains("+LINE2"));

        let undone = undo_file_snapshot_in_dir(&bak_dir, &id).unwrap();
        assert_eq!(undone["ok"], true);
        assert_eq!(fs::read_to_string(&target).unwrap(), "line1\nline2\nline3\n");

        let created = ws.join("new.txt");
        let id2 = record_file_backup_in_dir(&bak_dir, &ws, &created, "write_file", None).unwrap();
        fs::write(&created, "temp").unwrap();
        undo_file_snapshot_in_dir(&bak_dir, &id2).unwrap();
        assert!(!created.exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn plain_file_shell_command_detection() {
        assert!(is_plain_file_shell_command("Get-Content src/main.rs"));
        assert!(is_plain_file_shell_command("cat README.md"));
        assert!(is_plain_file_shell_command("dir src"));
        assert!(!is_plain_file_shell_command("Get-Content a.txt | Select-Object -First 5"));
        assert!(!is_plain_file_shell_command("cargo test --lib"));
        assert!(!is_plain_file_shell_command("npm run build"));
    }

    #[test]
    fn edit_mismatch_reports_closest_lines_and_ambiguous_lines() {
        let content = "fn a() {\n    let x = 1;\n    let y = 2;\n}\nfn b() {\n    let x = 1;\n}\n";
        let mut nf = json!({ "ok": false, "error": "not found" });
        attach_edit_mismatch_hint(&mut nf, content, "    let x = 999;\n    let y = 2;");
        assert!(nf.get("closest_lines").is_some(), "expected closest_lines: {nf}");
        assert!(nf["closest_lines"]["snippet"].as_str().unwrap().contains("let y = 2;"));

        let mut amb = json!({ "ok": false, "error": "ambiguous" });
        attach_edit_mismatch_hint(&mut amb, content, "let x = 1;");
        let lines = amb["match_lines"].as_array().expect("match_lines array");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], 2);
        assert_eq!(lines[1], 6);
    }
}
