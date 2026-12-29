use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

use crate::SharedState;

pub const DEFAULT_SERVING_PORT: u16 = 47831;
const MAX_REQUEST_LOG: usize = 80;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServingRequestRecord {
    pub id: String,
    pub at_ms: u64,
    pub client: String,
    pub endpoint: String,
    pub model: String,
    pub state: String,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub duration_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServingSnapshot {
    pub running: bool,
    pub port: u16,
    pub bind_host: String,
    pub local_url: String,
    pub lan_url: Option<String>,
    pub lan_sharing: bool,
    pub api_key_set: bool,
    pub api_key_hint: Option<String>,
    pub pause_serving: bool,
    pub model_id: String,
    pub model_ready: bool,
    pub stats_running: usize,
    pub stats_queued: usize,
    pub stats_completed: usize,
    pub stats_failed: usize,
    pub requests: Vec<ServingRequestRecord>,
    pub last_error: Option<String>,
}

pub struct ServingManager {
    pub running: bool,
    pub port: u16,
    pub lan_sharing: bool,
    pub api_key: Option<String>,
    pub pause_serving: bool,
    pub requests: VecDeque<ServingRequestRecord>,
    pub last_error: Option<String>,
    pub generation: u64,
    pub shutdown_notify: Arc<Notify>,
}

impl Default for ServingManager {
    fn default() -> Self {
        Self {
            running: false,
            port: DEFAULT_SERVING_PORT,
            lan_sharing: false,
            api_key: None,
            pause_serving: false,
            requests: VecDeque::with_capacity(MAX_REQUEST_LOG),
            last_error: None,
            generation: 0,
            shutdown_notify: Arc::new(Notify::new()),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn detect_lan_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    if sock.connect("8.8.8.8:80").is_err() {
        return None;
    }
    let ip = sock.local_addr().ok()?.ip().to_string();
    if ip == "0.0.0.0" || ip == "127.0.0.1" {
        None
    } else {
        Some(ip)
    }
}

pub async fn build_serving_snapshot(state: &Arc<SharedState>) -> ServingSnapshot {
    let (model_id, base_url) = {
        let sess = state.session.lock().await;
        let mid = sess.model_name.clone();
        drop(sess);
        let rt = state.runtime.lock().await;
        (mid, rt.base_url())
    };
    let model_ready = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(700))
        .build()
        .ok()
        .map(|c| c)
        .is_some()
        && crate::runtime::fetch_json(&crate::runtime::api_url(&base_url, "/v1/models"))
            .await
            .is_some();

    let srv = state.serving.lock().await;
    let bind_host = if srv.lan_sharing {
        "0.0.0.0".to_string()
    } else {
        "127.0.0.1".to_string()
    };
    let local_url = format!("http://127.0.0.1:{}/v1", srv.port);
    let lan_url = if srv.lan_sharing {
        detect_lan_ip().map(|ip| format!("http://{ip}:{}/v1", srv.port))
    } else {
        None
    };
    let api_key_hint = srv.api_key.as_deref().map(|k| {
        let chars: Vec<char> = k.chars().collect();
        if chars.len() <= 4 {
            "****".to_string()
        } else {
            let tail: String = chars[chars.len() - 4..].iter().collect();
            format!("尾号 {tail}")
        }
    });
    let stats_running = srv.requests.iter().filter(|r| r.state == "generating").count();
    let stats_completed = srv.requests.iter().filter(|r| r.state == "done").count();
    let stats_failed = srv.requests.iter().filter(|r| r.state == "error").count();
    let requests: Vec<ServingRequestRecord> = srv.requests.iter().rev().cloned().collect();

    ServingSnapshot {
        running: srv.running,
        port: srv.port,
        bind_host,
        local_url,
        lan_url,
        lan_sharing: srv.lan_sharing,
        api_key_set: srv.api_key.as_ref().map(|s| !s.is_empty()).unwrap_or(false),
        api_key_hint,
        pause_serving: srv.pause_serving,
        model_id,
        model_ready,
        stats_running,
        stats_queued: 0,
        stats_completed,
        stats_failed,
        requests,
        last_error: srv.last_error.clone(),
    }
}

pub async fn start_or_restart_gateway(state: Arc<SharedState>) {
    let (bind_host, generation, notify) = {
        let mut srv = state.serving.lock().await;
        srv.generation += 1;
        srv.shutdown_notify.notify_waiters();
        let notify = Arc::new(Notify::new());
        srv.shutdown_notify = notify.clone();
        srv.running = false;
        srv.last_error = None;
        let host = if srv.lan_sharing { "0.0.0.0" } else { "127.0.0.1" };
        (host.to_string(), srv.generation, notify)
    };

    let mut bound: Option<(TcpListener, u16)> = None;
    for candidate in DEFAULT_SERVING_PORT..=(DEFAULT_SERVING_PORT + 12) {
        if let Ok(listener) = TcpListener::bind((bind_host.as_str(), candidate)).await {
            bound = Some((listener, candidate));
            break;
        }
    }

    let Some((listener, bound_port)) = bound else {
        let mut srv = state.serving.lock().await;
        if srv.generation == generation {
            srv.last_error = Some(format!("无法绑定 {bind_host} 本地 API 端口"));
        }
        return;
    };

    {
        let mut srv = state.serving.lock().await;
        if srv.generation != generation {
            return;
        }
        srv.port = bound_port;
        srv.running = true;
        srv.last_error = None;
    }

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = notify.notified() => {
                    break;
                }
                accept_res = listener.accept() => {
                    let Ok((stream, _peer)) = accept_res else {
                        break;
                    };
                    let st = state.clone();
                    tokio::spawn(async move {
                        let _ = handle_http_conn(stream, st).await;
                    });
                }
            }
        }
    });
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn cors_origin_header(origin: &str, has_api_key: bool) -> String {
    if has_api_key {
        return if origin.is_empty() { "*".to_string() } else { origin.to_string() };
    }
    let low = origin.to_ascii_lowercase();
    if low.is_empty()
        || low.starts_with("http://127.0.0.1")
        || low.starts_with("http://localhost")
        || low.starts_with("tauri://")
        || low.starts_with("http://tauri.localhost")
    {
        return if origin.is_empty() { "http://127.0.0.1".to_string() } else { origin.to_string() };
    }
    "null".to_string()
}

async fn write_simple_http(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> Result<(), ()> {
    let hdr = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: http://127.0.0.1\r\n\
         Access-Control-Allow-Headers: Content-Type, Authorization, x-api-key\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(hdr.as_bytes()).await.map_err(|_| ())?;
    stream.write_all(body).await.map_err(|_| ())?;
    stream.flush().await.map_err(|_| ())
}

async fn push_or_update_req(state: &Arc<SharedState>, rec: ServingRequestRecord) {
    let mut srv = state.serving.lock().await;
    if let Some(existing) = srv.requests.iter_mut().find(|r| r.id == rec.id) {
        *existing = rec;
    } else {
        if srv.requests.len() >= MAX_REQUEST_LOG {
            srv.requests.pop_front();
        }
        srv.requests.push_back(rec);
    }
}

async fn handle_http_conn(mut stream: TcpStream, state: Arc<SharedState>) -> Result<(), ()> {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await.map_err(|_| ())? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return write_simple_http(&mut stream, 400, "Bad Request", "application/json", br#"{"error":"bad request"}"#).await;
    }
    let method = parts[0].to_ascii_uppercase();
    let path = parts[1].to_string();

    let mut content_len = 0usize;
    let mut auth_header = String::new();
    let mut x_api_key = String::new();
    let mut user_agent = String::from("API Client");
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.map_err(|_| ())?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if kl == "content-length" {
                content_len = val.parse().unwrap_or(0).min(16 * 1024 * 1024);
            } else if kl == "authorization" {
                auth_header = val;
            } else if kl == "x-api-key" {
                x_api_key = val;
            } else if kl == "user-agent" && !val.is_empty() {
                user_agent = val.split('/').next().unwrap_or("API Client").chars().take(36).collect();
            }
        }
    }

    let mut req_body = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut req_body).await.map_err(|_| ())?;
    }
    drop(reader);

    if method == "OPTIONS" {
        return write_simple_http(&mut stream, 204, "No Content", "text/plain", b"").await;
    }

    let (required_key, paused) = {
        let srv = state.serving.lock().await;
        (srv.api_key.clone(), srv.pause_serving)
    };
    if let Some(expected) = required_key.filter(|k| !k.is_empty()) {
        let bearer = auth_header.strip_prefix("Bearer ").unwrap_or("").trim();
        if !constant_time_eq(bearer, &expected) && !constant_time_eq(x_api_key.trim(), &expected) {
            return write_simple_http(
                &mut stream,
                401,
                "Unauthorized",
                "application/json",
                br#"{"error":{"message":"Invalid or missing API key","type":"auth_error"}}"#,
            )
            .await;
        }
    }
    if paused {
        return write_simple_http(
            &mut stream,
            503,
            "Service Unavailable",
            "application/json",
            br#"{"error":{"message":"Serving gateway is paused","type":"paused"}}"#,
        )
        .await;
    }

    let (upstream_base, active_model, cloud_auth) = {
        let rt = state.runtime.lock().await;
        let base = rt.base_url();
        let auth = rt.cloud_auth_header();
        drop(rt);
        let sess = state.session.lock().await;
        (base, sess.model_name.clone(), auth)
    };

    if method == "GET" && (path == "/v1/models" || path == "/models") {
        let url = crate::runtime::api_url(&upstream_base, "/v1/models");
        if let Some(models_json) = crate::runtime::fetch_json(&url).await {
            let bytes = serde_json::to_vec(&models_json).unwrap_or_else(|_| b"{}".to_vec());
            return write_simple_http(&mut stream, 200, "OK", "application/json", &bytes).await;
        }
        let fallback = json!({
            "object": "list",
            "data": [{ "id": active_model, "object": "model", "owned_by": "personal-harness" }]
        });
        return write_simple_http(&mut stream, 200, "OK", "application/json", fallback.to_string().as_bytes()).await;
    }

    let normalized_path = if path.starts_with("/v1/") {
        path.clone()
    } else if path == "/messages" {
        "/v1/messages".to_string()
    } else if path == "/chat/completions" {
        "/v1/chat/completions".to_string()
    } else {
        path.clone()
    };

    let req_json = serde_json::from_slice::<Value>(&req_body).ok();
    let is_stream = req_json
        .as_ref()
        .and_then(|v| v.get("stream"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let req_model = req_json
        .as_ref()
        .and_then(|v| v.get("model"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&active_model)
        .to_string();

    let req_id = format!("req_{}", now_ms());
    let started = Instant::now();
    let rec = ServingRequestRecord {
        id: req_id.clone(),
        at_ms: now_ms(),
        client: user_agent,
        endpoint: normalized_path.clone(),
        model: req_model,
        state: "generating".into(),
        tokens_in: 0,
        tokens_out: 0,
        duration_ms: 0,
        error: None,
    };
    push_or_update_req(&state, rec.clone()).await;

    let target_url = crate::runtime::api_url(&upstream_base, &normalized_path);
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .build()
    else {
        let mut fail = rec.clone();
        fail.state = "error".into();
        fail.duration_ms = started.elapsed().as_millis() as u64;
        fail.error = Some("HTTP client init failed".into());
        push_or_update_req(&state, fail).await;
        return write_simple_http(&mut stream, 500, "Internal Server Error", "application/json", br#"{"error":"client init"}"#).await;
    };

    let req_builder = match method.as_str() {
        "GET" => client.get(&target_url),
        _ => client
            .post(&target_url)
            .header("Content-Type", "application/json")
            .body(req_body),
    };
    let req_builder = if let Some(h) = cloud_auth {
        req_builder.header("Authorization", h)
    } else {
        req_builder
    };

    let upstream_resp = match req_builder.send().await {
        Ok(r) => r,
        Err(e) => {
            let msg = format!("Model engine unreachable at {target_url}: {e}");
            let mut fail = rec.clone();
            fail.state = "error".into();
            fail.duration_ms = started.elapsed().as_millis() as u64;
            fail.error = Some(msg.clone());
            push_or_update_req(&state, fail).await;
            let body = json!({ "error": { "message": msg, "type": "engine_offline" } });
            return write_simple_http(&mut stream, 502, "Bad Gateway", "application/json", body.to_string().as_bytes()).await;
        }
    };

    let status_code = upstream_resp.status().as_u16();
    let ctype = upstream_resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();

    if is_stream && status_code == 200 {
        let _ = cors_origin_header("", true);
        let hdr = "HTTP/1.1 200 OK\r\n\
                   Content-Type: text/event-stream; charset=utf-8\r\n\
                   Cache-Control: no-cache\r\n\
                   Access-Control-Allow-Origin: http://127.0.0.1\r\n\
                   Connection: close\r\n\r\n";
        if stream.write_all(hdr.as_bytes()).await.is_err() {
            return Err(());
        }
        let mut body_stream = upstream_resp.bytes_stream();
        let mut tok_in = 0u64;
        let mut tok_out = 0u64;
        while let Some(chunk_res) = body_stream.next().await {
            match chunk_res {
                Ok(chunk) => {
                    let s = String::from_utf8_lossy(&chunk);
                    for line in s.lines() {
                        if let Some(data) = line.strip_prefix("data:") {
                            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                                if let Some(u) = v.get("usage") {
                                    tok_in = u.get("prompt_tokens").or_else(|| u.get("input_tokens")).and_then(|x| x.as_u64()).unwrap_or(tok_in);
                                    tok_out = u.get("completion_tokens").or_else(|| u.get("output_tokens")).and_then(|x| x.as_u64()).unwrap_or(tok_out);
                                }
                            }
                        }
                    }
                    if stream.write_all(&chunk).await.is_err() {
                        break;
                    }
                    let _ = stream.flush().await;
                }
                Err(e) => {
                    let mut fail = rec.clone();
                    fail.state = "error".into();
                    fail.tokens_in = tok_in;
                    fail.tokens_out = tok_out;
                    fail.duration_ms = started.elapsed().as_millis() as u64;
                    fail.error = Some(e.to_string());
                    push_or_update_req(&state, fail).await;
                    return Err(());
                }
            }
        }
        let mut done = rec.clone();
        done.state = "done".into();
        done.tokens_in = tok_in;
        done.tokens_out = tok_out;
        done.duration_ms = started.elapsed().as_millis() as u64;
        push_or_update_req(&state, done).await;
        Ok(())
    } else {
        let bytes = upstream_resp.bytes().await.unwrap_or_default();
        let (tok_in, tok_out) = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|v| v.get("usage").cloned())
            .map(|u| {
                let i = u.get("prompt_tokens").or_else(|| u.get("input_tokens")).and_then(|x| x.as_u64()).unwrap_or(0);
                let o = u.get("completion_tokens").or_else(|| u.get("output_tokens")).and_then(|x| x.as_u64()).unwrap_or(0);
                (i, o)
            })
            .unwrap_or((0, 0));

        let mut finished = rec.clone();
        finished.state = if status_code < 400 { "done" } else { "error" }.into();
        finished.tokens_in = tok_in;
        finished.tokens_out = tok_out;
        finished.duration_ms = started.elapsed().as_millis() as u64;
        if status_code >= 400 {
            finished.error = Some(format!("HTTP {status_code}"));
        }
        push_or_update_req(&state, finished).await;
        write_simple_http(
            &mut stream,
            status_code,
            if status_code == 200 { "OK" } else { "Error" },
            &ctype,
            &bytes,
        )
        .await
    }
}
