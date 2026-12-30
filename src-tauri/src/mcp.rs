//! Minimal MCP (Model Context Protocol) client.
//!
//! Supports two transports with zero extra dependencies:
//!  - `stdio`: spawn a local server process, exchange newline-delimited JSON-RPC over stdin/stdout.
//!  - `http`:  streamable-HTTP servers (POST JSON-RPC, JSON or SSE responses).
//!
//! Enabled servers contribute OpenAI tool schemas named `mcp__<server-id>__<tool>` and their
//! `initialize` result `instructions` are surfaced to the system prompt.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const INIT_TIMEOUT_SECS: u64 = 40;
const CALL_TIMEOUT_SECS: u64 = 180;
const PROTOCOL_VERSION: &str = "2025-03-26";

fn mcp_config_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness").join("mcp-servers.json")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// "stdio" (local command) or "http" (streamable HTTP URL)
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    // stdio fields
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: String,
    // http fields
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

fn default_true() -> bool {
    true
}

/// Common install locations that GUI-launched apps often miss on PATH
/// (npm global bin, nodejs, Store pwsh aliases, Git).
#[cfg(windows)]
fn augmented_path() -> String {
    let mut extras: Vec<String> = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        extras.push(format!("{appdata}\\npm"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        extras.push(format!("{local}\\Microsoft\\WindowsApps"));
    }
    extras.push(r"C:\Program Files\nodejs".into());
    extras.push(r"C:\Program Files\Git\cmd".into());
    extras.push(r"C:\Program Files\Git\bin".into());
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut parts = vec![existing];
    for dir in extras {
        if std::path::Path::new(&dir).is_dir() {
            parts.push(dir);
        }
    }
    parts.join(";")
}

#[derive(Debug, Clone, Serialize)]
pub struct McpServerView {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub enabled: bool,
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub url: String,
    pub connected: bool,
    pub tool_count: usize,
    pub tool_names: Vec<String>,
    pub instructions: String,
    pub last_error: String,
}

/// Sanitize a string for use inside an OpenAI tool name / exposed MCP name.
fn sanitize_name(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if cleaned.is_empty() { "server".into() } else { cleaned }
}

fn tool_name_chars(raw: &str) -> String {
    raw.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

struct McpConn {
    // stdio transport
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    reader: Option<BufReader<ChildStdout>>,
    // http transport
    url: Option<String>,
    headers: HashMap<String, String>,
    session_id: Option<String>,
    // shared
    next_id: u64,
    tools: Vec<Value>, // raw MCP tool objects: { name, description, inputSchema }
    instructions: String,
    last_error: String,
    connected: bool,
    /// sanitized id used inside exposed tool names (`mcp__<server_id>__<tool>`)
    server_id: String,
    stderr_buf: std::sync::Arc<std::sync::Mutex<String>>,
    /// exposed OpenAI tool name -> (server id, original MCP tool name)
    name_map: HashMap<String, (String, String)>,
}

impl McpConn {
    fn empty() -> Self {
        Self {
            child: None,
            stdin: None,
            reader: None,
            url: None,
            headers: HashMap::new(),
            session_id: None,
            next_id: 0,
            tools: Vec::new(),
            instructions: String::new(),
            last_error: String::new(),
            connected: false,
            server_id: String::new(),
            stderr_buf: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
            name_map: HashMap::new(),
        }
    }

    fn kill_stdio(&mut self) {
        drop(self.stdin.take());
        drop(self.reader.take());
        if let Some(mut child) = self.child.take() {
            crate::proc_registry::unregister(child.id().unwrap_or(0));
            #[cfg(windows)]
            {
                if let Some(pid) = child.id() {
                    let _ = Command::new("taskkill.exe")
                        .args(["/F", "/T", "/PID", &pid.to_string()])
                        .creation_flags(CREATE_NO_WINDOW)
                        .output();
                }
            }
            let _ = child.start_kill();
        }
    }

    async fn stdio_request(&mut self, method: &str, params: Value, timeout_secs: u64) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let line = serde_json::to_string(&msg).map_err(|e| format!("Serialize RPC failed: {e}"))?;
        let stdin = self.stdin.as_mut().ok_or("MCP stdio connection is not open.")?;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("MCP stdin write failed: {e}"))?;
        stdin.write_all(b"\n").await.map_err(|e| format!("MCP stdin write failed: {e}"))?;
        stdin.flush().await.map_err(|e| format!("MCP stdin flush failed: {e}"))?;

        let stderr_buf = std::sync::Arc::clone(&self.stderr_buf);
        let fmt_stderr = || {
            let raw = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                String::new()
            } else {
                format!(" | stderr: {}", trimmed.chars().rev().take(400).collect::<String>().chars().rev().collect::<String>())
            }
        };
        let reader = self.reader.as_mut().ok_or("MCP stdio reader is not open.")?;
        let mut buf = String::new();
        loop {
            buf.clear();
            let n = tokio::time::timeout(Duration::from_secs(timeout_secs), reader.read_line(&mut buf))
                .await
                .map_err(|_| format!("MCP server timed out after {timeout_secs}s waiting for '{method}'{}.", fmt_stderr()))?
                .map_err(|e| format!("MCP read error: {e}{}", fmt_stderr()))?;
            if n == 0 {
                return Err(format!("MCP server closed the connection{}.", fmt_stderr()));
            }
            let trimmed = buf.trim();
            if trimmed.is_empty() || !trimmed.starts_with('{') {
                continue; // SSE keep-alives or stray log lines leaking to stdout
            }
            let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if v.get("id").and_then(|i| i.as_u64()) != Some(id) {
                continue; // notification or unrelated message
            }
            if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
                let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
                let message = err.get("message").and_then(|m| m.as_str()).unwrap_or("unknown error");
                return Err(format!("MCP error {code} from '{method}': {message}"));
            }
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    async fn http_request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let url = self.url.clone().ok_or("Not an HTTP MCP server.")?;
        self.next_id += 1;
        let id = self.next_id;
        let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(CALL_TIMEOUT_SECS))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;
        let mut rb = client
            .post(&url)
            .json(&body)
            .header("Accept", "application/json, text/event-stream");
        for (k, v) in &self.headers {
            rb = rb.header(k.as_str(), v.as_str());
        }
        if let Some(sid) = self.session_id.clone() {
            rb = rb.header("Mcp-Session-Id", sid);
        }
        let resp = rb.send().await.map_err(|e| format!("MCP HTTP request failed: {e}"))?;
        if let Some(sid) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            self.session_id = Some(sid.to_string());
        }
        let status = resp.status();
        let ctype = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = resp.text().await.map_err(|e| format!("MCP HTTP read failed: {e}"))?;
        if !status.is_success() {
            let clipped: String = text.chars().take(400).collect();
            return Err(format!("MCP HTTP {status}: {clipped}"));
        }
        let matches = |v: &Value| v.get("id").and_then(|i| i.as_u64()) == Some(id);
        let extract = |v: Value| -> Result<Value, String> {
            if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
                let message = err.get("message").and_then(|m| m.as_str()).unwrap_or("unknown error");
                return Err(format!("MCP error from '{method}': {message}"));
            }
            Ok(v.get("result").cloned().unwrap_or(Value::Null))
        };
        if ctype.contains("text/event-stream") {
            for line in text.lines() {
                let Some(data) = line.strip_prefix("data:") else { continue };
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    if matches(&v) {
                        return extract(v);
                    }
                }
            }
            Err(format!("No matching JSON-RPC response found in MCP SSE stream for '{method}'."))
        } else {
            let v: Value = serde_json::from_str(&text)
                .map_err(|e| format!("MCP HTTP response is not valid JSON: {e}"))?;
            if matches(&v) {
                return extract(v);
            }
            Err(format!("Unexpected JSON-RPC response for '{method}'."))
        }
    }

    async fn request(&mut self, method: &str, params: Value, timeout_secs: u64) -> Result<Value, String> {
        if self.url.is_some() {
            self.http_request(method, params).await
        } else {
            self.stdio_request(method, params, timeout_secs).await
        }
    }

    /// Full MCP lifecycle: initialize -> notifications/initialized -> tools/list.
    async fn connect(&mut self, cfg: &McpServerConfig) -> Result<(), String> {
        self.kill_stdio();
        let server_id = std::mem::take(&mut self.server_id);
        *self = McpConn::empty();
        self.server_id = server_id;

        if cfg.kind == "http" {
            if cfg.url.trim().is_empty() {
                return Err("HTTP MCP server needs a 'url'.".into());
            }
            self.url = Some(cfg.url.trim().to_string());
            self.headers = cfg.headers.clone();
        } else {
            if cfg.command.trim().is_empty() {
                return Err("stdio MCP server needs a 'command' (e.g. npx, python, node).".into());
            }
            let mut cmd = Command::new(&cfg.command);
            cmd.args(&cfg.args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if !cfg.cwd.trim().is_empty() {
                cmd.current_dir(cfg.cwd.trim());
            }
            for (k, v) in &cfg.env {
                cmd.env(k, v);
            }
            #[cfg(windows)]
            {
                cmd.env("PATH", augmented_path());
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let mut child = cmd.spawn().map_err(|e| {
                format!("Failed to start MCP stdio server '{} {}': {e}", cfg.command, cfg.args.join(" "))
            })?;
            let stdin = child.stdin.take().ok_or("MCP server stdin unavailable.")?;
            let stdout = child.stdout.take().ok_or("MCP server stdout unavailable.")?;
            if let Some(stderr) = child.stderr.take() {
                let buf_clone = std::sync::Arc::clone(&self.stderr_buf);
                tokio::spawn(async move {
                    let mut sr = BufReader::new(stderr);
                    let mut line = String::new();
                    while let Ok(n) = sr.read_line(&mut line).await {
                        if n == 0 { break; }
                        if let Ok(mut g) = buf_clone.lock() {
                            g.push_str(&line);
                            if g.len() > 4096 {
                                let keep_from = g.len() - 4096;
                                let mut cut = keep_from;
                                while !g.is_char_boundary(cut) { cut += 1; }
                                g.drain(..cut);
                            }
                        }
                        line.clear();
                    }
                });
            }
            let child_pid = child.id().unwrap_or(0);
            self.child = Some(child);
            crate::proc_registry::register(child_pid, cfg.command.trim(), "mcp");
            self.stdin = Some(stdin);
            self.reader = Some(BufReader::new(stdout));
        }

        let init = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": { "tools": {} },
                    "clientInfo": { "name": "personal-harness", "version": env!("CARGO_PKG_VERSION") }
                }),
                INIT_TIMEOUT_SECS,
            )
            .await?;
        self.instructions = init
            .get("instructions")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        // initialized notification (no id, no response expected)
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        if self.url.is_some() {
            // streamable HTTP: fire and ignore result; server may 202 with empty body
            let _ = self.notify_http(&note).await;
        } else if let Some(stdin) = self.stdin.as_mut() {
            let _ = stdin.write_all(serde_json::to_string(&note).unwrap_or_default().as_bytes()).await;
            let _ = stdin.write_all(b"\n").await;
            let _ = stdin.flush().await;
        }

        let listed = self
            .request("tools/list", json!({}), INIT_TIMEOUT_SECS)
            .await
            .unwrap_or_else(|e| {
                // Some servers expose zero tools; keep connection usable but record why.
                self.last_error = e;
                json!({ "tools": [] })
            });
        self.tools = listed
            .get("tools")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        self.rebuild_name_map();
        self.connected = true;
        Ok(())
    }

    async fn notify_http(&mut self, msg: &Value) -> Result<(), String> {
        let url = self.url.clone().ok_or("Not HTTP.")?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| e.to_string())?;
        let mut rb = client
            .post(&url)
            .json(msg)
            .header("Accept", "application/json, text/event-stream");
        for (k, v) in &self.headers {
            rb = rb.header(k.as_str(), v.as_str());
        }
        if let Some(sid) = self.session_id.clone() {
            rb = rb.header("Mcp-Session-Id", sid);
        }
        let _ = rb.send().await;
        Ok(())
    }

    fn rebuild_name_map(&mut self) {
        self.name_map.clear();
        for t in &self.tools {
            let Some(raw_name) = t.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let exposed = format!("mcp__{}__{}", self.server_id, tool_name_chars(raw_name));
            self.name_map.insert(exposed, (self.server_id.clone(), raw_name.to_string()));
        }
    }
}

pub struct McpManager {
    conns: HashMap<String, McpConn>,
    server_ids: HashMap<String, String>, // config id -> sanitized id used in tool names
}

impl Default for McpManager {
    fn default() -> Self {
        Self { conns: HashMap::new(), server_ids: HashMap::new() }
    }
}

impl McpManager {
    // ---------- config persistence ----------

    pub fn load_configs() -> Vec<McpServerConfig> {
        let path = mcp_config_path();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<McpServerConfig>>(&raw).unwrap_or_default()
    }

    pub fn save_configs_pub(configs: &[McpServerConfig]) -> Result<(), String> {
        Self::save_configs(configs)
    }

    fn save_configs(configs: &[McpServerConfig]) -> Result<(), String> {
        let path = mcp_config_path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let pretty = serde_json::to_string_pretty(configs).map_err(|e| format!("Serialize error: {e}"))?;
        crate::tools::atomic_write_string(&path, &format!("{pretty}\n")).map_err(|e| format!("Write error: {e}"))
    }

    // ---------- lifecycle ----------

    pub async fn connect_server(&mut self, cfg: &McpServerConfig) -> Result<(), String> {
        let mut conn = self.conns.remove(&cfg.id).unwrap_or_else(McpConn::empty);
        conn.server_id = sanitize_name(&cfg.id);
        conn.connect(cfg).await?;
        self.server_ids.insert(cfg.id.clone(), conn.server_id.clone());
        self.conns.insert(cfg.id.clone(), conn);
        Ok(())
    }

    pub async fn disconnect_server(&mut self, id: &str) {
        if let Some(mut conn) = self.conns.remove(id) {
            conn.kill_stdio();
        }
    }

    pub async fn shutdown_all(&mut self) {
        let ids: Vec<String> = self.conns.keys().cloned().collect();
        for id in ids {
            self.disconnect_server(&id).await;
        }
    }

    /// Reconnect enabled servers and refresh their tool lists. Returns per-server status lines.
    pub async fn refresh_enabled(&mut self) -> Vec<Value> {
        let configs = Self::load_configs();
        let mut report = Vec::new();
        for cfg in configs.iter().filter(|c| c.enabled) {
            match self.connect_server(cfg).await {
                Ok(()) => {
                    let conn = self.conns.get(&cfg.id);
                    report.push(json!({
                        "id": cfg.id,
                        "ok": true,
                        "tool_count": conn.map(|c| c.tools.len()).unwrap_or(0),
                        "instructions": conn.map(|c| c.instructions.clone()).unwrap_or_default(),
                    }));
                }
                Err(e) => {
                    self.disconnect_server(&cfg.id).await;
                    report.push(json!({ "id": cfg.id, "ok": false, "error": e }));
                }
            }
        }
        report
    }

    // ---------- views ----------

    pub fn views(&self, configs: &[McpServerConfig]) -> Vec<McpServerView> {
        configs
            .iter()
            .map(|cfg| {
                let conn = self.conns.get(&cfg.id);
                McpServerView {
                    id: cfg.id.clone(),
                    name: if cfg.name.trim().is_empty() { cfg.id.clone() } else { cfg.name.clone() },
                    kind: cfg.kind.clone(),
                    enabled: cfg.enabled,
                    command: cfg.command.clone(),
                    args: cfg.args.clone(),
                    env: cfg.env.clone(),
                    url: cfg.url.clone(),
                    connected: conn.map(|c| c.connected).unwrap_or(false),
                    tool_count: conn.map(|c| c.tools.len()).unwrap_or(0),
                    tool_names: conn
                        .map(|c| c.tools.iter().filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(String::from)).collect())
                        .unwrap_or_default(),
                    instructions: conn.map(|c| c.instructions.clone()).unwrap_or_default(),
                    last_error: conn.map(|c| c.last_error.clone()).unwrap_or_default(),
                }
            })
            .collect()
    }

    pub fn views_with_status(&self) -> Vec<McpServerView> {
        let configs = Self::load_configs();
        self.views(&configs)
    }

    // ---------- tool schemas for the model ----------

    pub fn openai_tool_schemas(&self) -> Vec<Value> {
        let configs = Self::load_configs();
        let mut schemas = Vec::new();
        for cfg in configs.iter().filter(|c| c.enabled) {
            let Some(conn) = self.conns.get(&cfg.id) else { continue };
            for t in &conn.tools {
                let Some(raw_name) = t.get("name").and_then(|v| v.as_str()) else { continue };
                let exposed = format!("mcp__{}__{}", sanitize_name(&cfg.id), tool_name_chars(raw_name));
                let mut schema = t.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                if schema.get("type").is_none() {
                    schema["type"] = json!("object");
                }
                schemas.push(json!({
                    "type": "function",
                    "function": {
                        "name": exposed,
                        "description": t.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        "parameters": schema,
                    }
                }));
            }
        }
        schemas
    }

    /// "[MCP Server Instructions]" block for the dynamic system context.
    pub fn instructions_block(&self) -> String {
        let configs = Self::load_configs();
        let mut lines = Vec::new();
        for cfg in configs.iter().filter(|c| c.enabled) {
            if let Some(conn) = self.conns.get(&cfg.id) {
                let text = conn.instructions.trim();
                if !text.is_empty() {
                    lines.push(format!("## {}\n{}", cfg.name.trim().trim_end_matches(':'), text));
                }
            }
        }
        if lines.is_empty() {
            return String::new();
        }
        format!("# MCP Server Instructions\n\n{}", lines.join("\n\n"))
    }

    /// Return `(readOnlyHint, destructiveHint)` from MCP tool annotations when advertised.
    pub fn tool_annotations(&self, exposed_name: &str) -> (Option<bool>, Option<bool>) {
        for conn in self.conns.values() {
            if let Some((_, real_name)) = conn.name_map.get(exposed_name) {
                if let Some(t) = conn
                    .tools
                    .iter()
                    .find(|t| t.get("name").and_then(|v| v.as_str()) == Some(real_name.as_str()))
                {
                    let ro = t.pointer("/annotations/readOnlyHint").and_then(|v| v.as_bool());
                    let desc = t.pointer("/annotations/destructiveHint").and_then(|v| v.as_bool());
                    return (ro, desc);
                }
            }
        }
        (None, None)
    }

    // ---------- tool calls ----------

    pub async fn call_tool(&mut self, exposed_name: &str, args: &Value) -> Value {
        // Resolve exposed name -> (server id, real tool name)
        let resolved: Option<(String, String)> = {
            let mut found = None;
            for conn in self.conns.values() {
                if let Some(hit) = conn.name_map.get(exposed_name) {
                    found = Some(hit.clone());
                    break;
                }
            }
            found.or_else(|| {
                // Fallback: mcp__<sid>__<tool>
                let rest = exposed_name.strip_prefix("mcp__")?;
                let (sid, tool) = rest.split_once("__")?;
                Some((sid.to_string(), tool.to_string()))
            })
        };
        let Some((server_id, real_name)) = resolved else {
            return json!({ "ok": false, "error": format!("Unknown MCP tool '{exposed_name}'. Refresh the MCP server from the plugin center.") });
        };
        let cfg = Self::load_configs().into_iter().find(|c| c.id == server_id);
        let Some(cfg) = cfg.filter(|c| c.enabled) else {
            return json!({ "ok": false, "error": format!("MCP server '{server_id}' is not configured or disabled.") });
        };
        if !self.conns.contains_key(&server_id) {
            if let Err(e) = self.connect_server(&cfg).await {
                return json!({ "ok": false, "error": format!("MCP server '{server_id}' connect failed: {e}") });
            }
        }
        let Some(conn) = self.conns.get_mut(&server_id) else {
            return json!({ "ok": false, "error": format!("MCP server '{server_id}' connection missing after connect.") });
        };
        let result = tokio::time::timeout(
            Duration::from_secs(CALL_TIMEOUT_SECS),
            conn.request("tools/call", json!({ "name": real_name, "arguments": args }), CALL_TIMEOUT_SECS),
        )
        .await
        .unwrap_or_else(|_| Err(format!("MCP call to '{exposed_name}' timed out after {CALL_TIMEOUT_SECS}s.")));

        match result {
            Ok(v) => {
                let is_error = v.get("isError").and_then(|b| b.as_bool()).unwrap_or(false);
                json!({
                    "ok": !is_error,
                    "server": cfg.name,
                    "tool": real_name,
                    "isError": is_error,
                    "content": v.get("content").cloned().unwrap_or_default(),
                    "structuredContent": v.get("structuredContent").cloned().unwrap_or(Value::Null),
                })
            }
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
}