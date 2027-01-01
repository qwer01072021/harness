// Personal Harness — 上下文洞察与管理
// 追加式 JSONL 事件日志：request / tool / compact / inject，按会话聚合出仪表板与跨会话洞察。
use serde_json::{json, Value};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::SharedState;

static CURRENT_CONV: OnceLock<Mutex<String>> = OnceLock::new();

fn conv_lock() -> &'static Mutex<String> {
    CURRENT_CONV.get_or_init(|| Mutex::new("default".into()))
}

pub fn set_current_conv(id: String) {
    if let Ok(mut g) = conv_lock().lock() {
        *g = id;
    }
}

pub fn current_conv() -> String {
    conv_lock().lock().map(|g| g.clone()).unwrap_or_else(|_| "default".into())
}

fn now_f() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn log_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("PersonalHarness").join("context_logs")
}

const EVENTS_MAX_BYTES: u64 = 10 * 1024 * 1024;
const EVENTS_KEEP_LINES: usize = 8_000;

fn maybe_rotate_events(path: &std::path::Path) {
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size <= EVENTS_MAX_BYTES {
        return;
    }
    let Ok(raw) = std::fs::read_to_string(path) else { return };
    let lines: Vec<&str> = raw.lines().collect();
    let keep_from = lines.len().saturating_sub(EVENTS_KEEP_LINES);
    let compacted = lines[keep_from..].join("\n") + "\n";
    let tmp = path.with_extension("jsonl.tmp");
    if std::fs::write(&tmp, compacted.as_bytes()).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// 追加一条事件（自动补 ts / kind / conv 字段，超 10 MB 自动轮转）。
pub fn log_event(kind: &str, mut extra: Value) {
    let dir = log_path();
    let _ = std::fs::create_dir_all(&dir);
    if let Some(map) = extra.as_object_mut() {
        map.insert("ts".into(), json!(now_f()));
        map.insert("kind".into(), json!(kind));
        map.insert("conv".into(), json!(current_conv()));
    }
    let Ok(line) = serde_json::to_string(&extra) else { return };
    let events_file = dir.join("events.jsonl");
    maybe_rotate_events(&events_file);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&events_file) {
        let _ = writeln!(f, "{line}");
    }
}

/// 读取最近 limit 条事件（新→旧反序读出后翻正）。
pub fn read_events(limit: usize) -> Vec<Value> {
    let path = log_path().join("events.jsonl");
    let Ok(raw) = std::fs::read_to_string(&path) else { return vec![] };
    let mut out: Vec<Value> = raw
        .lines()
        .rev()
        .take(limit)
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .collect();
    out.reverse();
    out
}

// ---- 消息分类 ----

pub const CAT_LABELS: [(&str, &str); 10] = [
    ("system_prompt", "系统提示词"),
    ("tool_definitions", "工具定义"),
    ("user_messages", "用户消息"),
    ("injected_context", "注入上下文"),
    ("assistant_answers", "助手回复"),
    ("reasoning", "思维链/推理"),
    ("tool_calls", "工具调用"),
    ("tool_results", "工具结果"),
    ("compacted_summary", "压缩摘要"),
    ("unaccounted", "分词/模板差异"),
];

fn cat_label(cat: &str) -> &str {
    CAT_LABELS.iter().find(|(k, _)| *k == cat).map(|(_, v)| *v).unwrap_or(cat)
}

fn add_cat(acc: &mut Vec<(String, u64)>, cat: &str, tok: u64) {
    if tok == 0 {
        return;
    }
    match acc.iter_mut().find(|(c, _)| c == cat) {
        Some((_, t)) => *t += tok,
        None => acc.push((cat.to_string(), tok)),
    }
}

/// 把一次请求的完整上下文按类别拆分词元（tool_tokens 为工具定义 JSON 的估算值）。
pub fn classify_messages(msgs: &[Value], tool_tokens: u64) -> Vec<(String, u64)> {
    let mut acc: Vec<(String, u64)> = Vec::new();
    if tool_tokens > 0 {
        add_cat(&mut acc, "tool_definitions", tool_tokens);
    }
    for m in msgs {
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let content = m.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let cat = match role {
            "system" => {
                if content.starts_with(crate::chat::DYN_CONTEXT_MARKER) {
                    "injected_context"
                } else {
                    "system_prompt"
                }
            }
            "user" => {
                if content.contains("<compacted-summary>") {
                    "compacted_summary"
                } else {
                    "user_messages"
                }
            }
            "tool" => "tool_results",
            "assistant" => "assistant_answers",
            _ => "user_messages",
        };
        add_cat(&mut acc, cat, crate::chat::estimate_msg_content_tokens(m));
        let rtok = crate::chat::estimate_msg_reasoning_tokens(m);
        if rtok > 0 {
            add_cat(&mut acc, "reasoning", rtok);
        }
        if role == "assistant" {
            if let Some(tcs) = m.get("tool_calls").and_then(|v| v.as_array()) {
                let s = serde_json::to_string(tcs).unwrap_or_default();
                let t = crate::chat::estimate_text_tokens(&s);
                add_cat(&mut acc, "tool_calls", t);
            }
        }
    }
    acc
}

const PREVIEW_CHARS: usize = 6000;

fn truncate(s: &str, n: usize) -> (String, bool) {
    let c: Vec<char> = s.chars().collect();
    if c.len() <= n {
        (s.to_string(), false)
    } else {
        (c[..n].iter().collect(), true)
    }
}

/// 上下文浏览器数据：七个可折叠类别 → 逐项列表（含内容预览，供前端展开查看）。
pub fn browser_data(msgs: &[Value], tools: &[Value], tool_tokens: u64) -> Value {
    // tool_call id → name，便于给 tool 结果标注来源
    let mut call_names: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for m in msgs {
        if m.get("role").and_then(|v| v.as_str()) == Some("assistant") {
            if let Some(tcs) = m.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in tcs {
                    if let (Some(id), Some(name)) = (
                        tc.get("id").and_then(|v| v.as_str()),
                        tc.pointer("/function/name").and_then(|v| v.as_str()),
                    ) {
                        call_names.insert(id.to_string(), name.to_string());
                    }
                }
            }
        }
    }

    let mut cats: Vec<Value> = Vec::new();
    let mut cat_index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let ensure_cat = |name: &str,
                          cats: &mut Vec<Value>,
                          idx: &mut std::collections::HashMap<String, usize>|
     -> usize {
        if let Some(i) = idx.get(name) {
            return *i;
        }
        cats.push(json!({ "cat": name, "label": cat_label(name), "tokens": 0u64, "items": [] }));
        let i = cats.len() - 1;
        idx.insert(name.to_string(), i);
        i
    };

    if tool_tokens > 0 {
        let i = ensure_cat("tool_definitions", &mut cats, &mut cat_index);
        for t in tools {
            let name = t.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or("?").to_string();
            let s = serde_json::to_string(t).unwrap_or_default();
            let (preview, trunc) = truncate(&s, PREVIEW_CHARS);
            let tok = ((s.chars().count() as f64) / 3.2).ceil() as u64;
            if let Some(arr) = cats[i]["items"].as_array_mut() {
                arr.push(
                    json!({ "name": name, "tokens": tok, "preview": preview, "truncated": trunc, "schema": true }),
                );
            }
        }
        cats[i]["tokens"] = json!(tool_tokens);
    }

    for (i, m) in msgs.iter().enumerate() {
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let content = m.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let cat = match role {
            "system" => {
                if content.starts_with(crate::chat::DYN_CONTEXT_MARKER) {
                    "injected_context"
                } else {
                    "system_prompt"
                }
            }
            "user" => {
                if content.contains("<compacted-summary>") {
                    "compacted_summary"
                } else {
                    "user_messages"
                }
            }
            "tool" => "tool_results",
            "assistant" => "assistant_answers",
            _ => "user_messages",
        };
        let tok = crate::chat::estimate_msg_tokens(m);
        let (preview, trunc) = truncate(content, PREVIEW_CHARS);
        let has_tools = m.get("tool_calls").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
        let reasoning = m
            .get("reasoning")
            .or_else(|| m.get("reasoning_content"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let mut item = json!({
            "idx": i, "role": role, "tokens": tok, "preview": preview, "truncated": trunc,
            "kind": if role == "assistant" {
                if has_tools { "tools" } else { "answer" }
            } else { "" },
        });
        if role == "assistant" && !reasoning.is_empty() {
            let (rp, rt) = truncate(reasoning, PREVIEW_CHARS);
            item["reasoning"] = json!(rp);
            item["reasoning_truncated"] = json!(rt);
            item["kind"] = json!("thinking");
        }
        if role == "tool" {
            let id = m.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
            item["tool"] = json!(call_names.get(id).cloned().unwrap_or_else(|| "?".into()));
        }
        if has_tools {
            let tcs: Vec<Value> = m
                .get("tool_calls")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            item["calls"] = json!(tcs.iter().map(|tc| json!({
                "name": tc.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or("?"),
                "arguments": tc.pointer("/function/arguments").and_then(|v| v.as_str()).unwrap_or(""),
            })).collect::<Vec<_>>());
        }
        let i = ensure_cat(cat, &mut cats, &mut cat_index);
        if let Some(arr) = cats[i]["items"].as_array_mut() {
            arr.push(item);
        }
        let t = cats[i]["tokens"].as_u64().unwrap_or(0) + tok;
        cats[i]["tokens"] = json!(t);
    }
    json!({ "categories": cats })
}

// ---- 工具事件提取 ----

const READ_TOOLS: [&str; 7] = ["read_file", "read_preview_file", "find_files", "list_dir", "glob_files", "search_text", "fetch_url"];
const WRITE_TOOLS: [&str; 4] = ["write_file", "edit_file", "create_file", "apply_edits"];
const SEARCH_TOOLS: [&str; 4] = ["search_text", "find_files", "glob_files", "web_search"];
const SHELL_TOOLS: [&str; 3] = ["run_command", "execute_command", "powershell"];

fn extract_files(_name: &str, args: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for key in ["path", "file_path", "relPath", "rel_path", "paths"] {
        if let Some(v) = args.get(key) {
            match v {
                Value::String(s) => out.push(s.clone()),
                Value::Array(a) => {
                    for x in a {
                        if let Some(s) = x.as_str() {
                            out.push(s.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
    }
    out
}

fn tool_kind(name: &str) -> &'static str {
    if WRITE_TOOLS.contains(&name) {
        "write"
    } else if READ_TOOLS.contains(&name) {
        "read"
    } else if SEARCH_TOOLS.contains(&name) {
        "search"
    } else {
        "other"
    }
}

pub fn log_tool(name: &str, args: &Value, result: &Value, duration_ms: u64, step: usize) {
    let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let args_preview = serde_json::to_string(args).unwrap_or_default();
    let (preview, _) = truncate(&args_preview, 400);
    let files = extract_files(name, args);
    let program = if SHELL_TOOLS.contains(&name) {
        args.get("command")
            .and_then(|v| v.as_str())
            .map(|c| c.trim().split(|ch: char| ch.is_whitespace() || ch == ';').next().unwrap_or("").to_string())
            .filter(|s| !s.is_empty())
    } else {
        None
    };
    let is_subagent = name == "run_subagent_task" || name == "subagent";
    let mut ev = json!({
        "step": step, "tool": name, "ok": ok, "duration_ms": duration_ms,
        "args_preview": preview, "files": files, "kind": tool_kind(name),
    });
    if let Some(p) = program {
        ev["program"] = json!(p);
    }
    if is_subagent {
        let task = args.get("task").or_else(|| args.get("prompt")).and_then(|v| v.as_str()).unwrap_or("");
        let (tp, _) = truncate(task, 300);
        ev["task"] = json!(tp);
        ev["agent"] = json!(args.get("agent").and_then(|v| v.as_str()).unwrap_or("default"));
    }
    log_event("tool", ev);
}

pub fn log_request(
    msgs: &[Value],
    tool_tokens: u64,
    model: &str,
    prompt_tokens: u64,
    output_tokens: u64,
    reused: u64,
    model_ms: u64,
    step: usize,
    turn: usize,
) {
    let comp = classify_messages(msgs, tool_tokens);
    log_event(
        "request",
        json!({
            "step": step, "turn": turn, "model": model,
            "prompt_tokens": prompt_tokens, "output_tokens": output_tokens, "reused": reused,
            "model_ms": model_ms, "msg_count": msgs.len(),
            "comp": comp.iter().map(|(c, t)| json!([c, t])).collect::<Vec<_>>(),
        }),
    );
}

// ---- 聚合 ----

pub fn conv_events(events: &[Value], conv: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|e| e.get("conv").and_then(|v| v.as_str()) == Some(conv))
        .cloned()
        .collect()
}

/// 当前会话仪表板：组成、浏览器、请求历史、工具/文件/命令/子代理事件、时间统计。
pub async fn build_dashboard(state: &SharedState) -> Value {
    let (msgs, model, workdir, reported_prompt) = {
        let sess = state.session.lock().await;
        let ptok = sess
            .last_metrics
            .get("prompt_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        (
            sess.messages.clone(),
            sess.model_name.clone(),
            sess.workdir.to_string_lossy().to_string(),
            ptok,
        )
    };
    let compact_pct = state.settings.lock().await.compact_threshold_pct.clamp(50, 98);
    let tools = {
        let mcp = state.mcp.lock().await;
        crate::chat::build_active_tool_list(&mcp)
    };
    let tool_tokens: u64 = tools
        .iter()
        .map(|t| {
            serde_json::to_string(t)
                .map(|s| crate::chat::estimate_text_tokens(&s))
                .unwrap_or(0)
        })
        .sum();

    let mut comp = classify_messages(&msgs, tool_tokens);
    let est_total: u64 = comp.iter().map(|(_, t)| *t).sum();
    if reported_prompt > est_total {
        add_cat(&mut comp, "unaccounted", reported_prompt - est_total);
    }
    let total_used = est_total.max(reported_prompt);
    let browser = browser_data(&msgs, &tools, tool_tokens);

    let conv = current_conv();
    let all = read_events(20000);
    let evs = conv_events(&all, &conv);
    let requests: Vec<Value> = evs.iter().filter(|e| e["kind"] == "request").cloned().collect();
    let tool_evs: Vec<Value> = evs.iter().filter(|e| e["kind"] == "tool").cloned().collect();
    let other_evs: Vec<Value> = evs
        .iter()
        .filter(|e| e["kind"] == "compact" || e["kind"] == "inject")
        .cloned()
        .collect();

    // 文件活动：按文件聚合
    let mut files: Vec<Value> = Vec::new();
    let mut commands: Vec<Value> = Vec::new();
    let mut subagents: Vec<Value> = Vec::new();
    let mut tool_ms_total: u64 = 0;
    for e in &tool_evs {
        tool_ms_total += e["duration_ms"].as_u64().unwrap_or(0);
        if e["tool"] == "run_subagent_task" || e["tool"] == "subagent" {
            subagents.push(e.clone());
        }
        if e.get("program").is_some() {
            commands.push(e.clone());
        }
        if let Some(fs) = e["files"].as_array() {
            for f in fs {
                let path = f.as_str().unwrap_or("");
                if path.is_empty() {
                    continue;
                }
                match files.iter_mut().find(|x| x["path"] == path) {
                    Some(row) => {
                        let n = row["ops"].as_array().map(|a| a.len()).unwrap_or(0);
                        if let Some(arr) = row["ops"].as_array_mut() {
                            arr.push(e.clone());
                        }
                        row["ops_count"] = json!(n + 1);
                    }
                    None => files.push(json!({
                        "path": path,
                        "ops_count": 1,
                        "kind": e["kind"],
                        "ops": [e.clone()],
                    })),
                }
            }
        }
    }

    let model_ms_total: u64 = requests.iter().map(|r| r["model_ms"].as_u64().unwrap_or(0)).sum();
    let turns = requests.iter().filter_map(|r| r["turn"].as_u64()).max().unwrap_or(0);
    let steps = requests.len();
    let user_msgs = msgs.iter().filter(|m| m["role"] == "user").count();

    json!({
        "conv": conv, "workdir": workdir, "model": model,
        "comp": comp.iter().map(|(c, t)| json!([c, t])).collect::<Vec<_>>(),
        "browser": browser,
        "tool_tokens": tool_tokens,
        "tools_count": tools.len(),
        "estimated_used_tokens": est_total,
        "reported_prompt_tokens": reported_prompt,
        "total_used": total_used,
        "compact_threshold_pct": compact_pct,
        "requests": requests,
        "tool_events": tool_evs,
        "other_events": other_evs,
        "files": files,
        "commands": commands,
        "subagents": subagents,
        "timing": { "model_ms": model_ms_total, "tool_ms": tool_ms_total },
        "stats": { "turns": turns, "steps": steps, "user_msgs": user_msgs, "tool_calls": tool_evs.len() },
    })
}

/// 跨会话洞察：按天聚合、活动热力图、会话卡片、组成汇总。
pub fn build_insights(days: u32) -> Value {
    let all = read_events(50000);
    let cutoff = now_f() - (days as f64) * 86400.0;
    let evs: Vec<Value> = all.into_iter().filter(|e| e["ts"].as_f64().unwrap_or(0.0) >= cutoff).collect();

    // 按天：token 与请求数
    let mut by_day: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    // 热力图：day -> hour -> count
    let mut heat: std::collections::BTreeMap<String, [u32; 24]> = std::collections::BTreeMap::new();
    // 会话：conv -> 汇总
    let mut convs: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    // 组成：每个会话最新一条 request 的 comp
    let mut latest_comp: std::collections::HashMap<String, Value> = std::collections::HashMap::new();

    for e in &evs {
        let ts = e["ts"].as_f64().unwrap_or(0.0);
        let conv = e["conv"].as_str().unwrap_or("?").to_string();
        let day = {
            let dt = time_local(ts);
            format!("{:04}-{:02}-{:02}", dt.0, dt.1, dt.2)
        };
        by_day.entry(day.clone()).or_insert_with(|| json!({
            "day": day, "requests": 0u64, "prompt_tokens": 0u64, "output_tokens": 0u64, "reused": 0u64, "tool_calls": 0u64,
        }));
        let Some(entry) = by_day.get_mut(&day) else {
            continue;
        };

        convs.entry(conv.clone()).or_insert_with(|| json!({
            "conv": conv, "requests": 0u64, "turns": 0u64, "prompt_tokens": 0u64, "output_tokens": 0u64,
            "reused": 0u64, "tool_calls": 0u64, "first_ts": ts, "last_ts": ts, "model": "",
        }));
        if let Some(obj) = convs.get_mut(&conv).and_then(|c| c.as_object_mut()) {
            obj.insert("last_ts".into(), json!(ts));
            let first = obj.get("first_ts").and_then(|v| v.as_f64()).unwrap_or(ts).min(ts);
            obj.insert("first_ts".into(), json!(first));
        }

        match e["kind"].as_str().unwrap_or("") {
            "request" => {
                let p = e["prompt_tokens"].as_u64().unwrap_or(0);
                let o = e["output_tokens"].as_u64().unwrap_or(0);
                let r = e["reused"].as_u64().unwrap_or(0);
                bump(entry, "requests", 1);
                bump(entry, "prompt_tokens", p);
                bump(entry, "output_tokens", o);
                bump(entry, "reused", r);
                if let Some(obj) = convs.get_mut(&conv).and_then(|c| c.as_object_mut()) {
                    bump_val(obj, "requests", 1);
                    bump_val(obj, "prompt_tokens", p);
                    bump_val(obj, "output_tokens", o);
                    bump_val(obj, "reused", r);
                    let turns = obj.get("turns").and_then(|v| v.as_u64()).unwrap_or(0).max(e["turn"].as_u64().unwrap_or(0));
                    obj.insert("turns".into(), json!(turns));
                    obj.insert("model".into(), json!(e["model"].as_str().unwrap_or("")));
                }
                latest_comp.insert(conv.clone(), e["comp"].clone());
                let h = local_hour(ts);
                let arr = heat.entry(day.clone()).or_insert_with(|| [0u32; 24]);
                arr[h] += 1;
            }
            "tool" => {
                bump(entry, "tool_calls", 1);
                if let Some(obj) = convs.get_mut(&conv).and_then(|c| c.as_object_mut()) {
                    bump_val(obj, "tool_calls", 1);
                }
            }
            _ => {}
        }
    }

    // 组成汇总：各会话最新 comp 求和
    let mut comp_sum: Vec<(String, u64)> = Vec::new();
    for (_, comp) in &latest_comp {
        if let Some(arr) = comp.as_array() {
            for pair in arr {
                if let (Some(c), Some(t)) = (pair[0].as_str(), pair[1].as_u64()) {
                    add_cat(&mut comp_sum, c, t);
                }
            }
        }
    }

    let session_cards: Vec<Value> = convs.values().cloned().collect();
    json!({
        "days": days,
        "by_day": by_day.values().cloned().collect::<Vec<_>>(),
        "heat": heat.iter().map(|(d, arr)| json!([d, arr])).collect::<Vec<_>>(),
        "sessions": session_cards,
        "comp": comp_sum.iter().map(|(c, t)| json!([c, t])).collect::<Vec<_>>(),
    })
}

fn bump(entry: &mut Value, key: &str, delta: u64) {
    if let Some(obj) = entry.as_object_mut() {
        bump_val(obj, key, delta);
    }
}

fn bump_val(obj: &mut serde_json::Map<String, Value>, key: &str, delta: u64) {
    let cur = obj.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
    obj.insert(key.to_string(), json!(cur + delta));
}

// ---- 本地时区（Windows API 估算 UTC 偏移，无外部依赖） ----

#[cfg(windows)]
#[repr(C)]
struct SysTimeW {
    year: u16,
    month: u16,
    day_of_week: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    milliseconds: u16,
}

#[cfg(windows)]
extern "system" {
    fn GetLocalTime(lpSystemTime: *mut SysTimeW) -> i32;
}

/// 本地时间相对 UTC 的秒偏移（含 DST 的当前偏移，足够按天/小时分桶）。
#[cfg(windows)]
fn local_utc_offset_secs() -> i64 {
    let mut st = SysTimeW { year: 0, month: 0, day_of_week: 0, day: 0, hour: 0, minute: 0, second: 0, milliseconds: 0 };
    if unsafe { GetLocalTime(&mut st) } == 0 {
        return 0;
    }
    // 把本地时间各字段当作 UTC 重建一个"伪 epoch"，与真实 epoch 之差即偏移
    let (y, m, d, h, mi, s) = (st.year as i64, st.month as i64, st.day as i64, st.hour as i64, st.minute as i64, st.second as i64);
    let z = (y + if m <= 2 { 1 } else { 0 }) * 10000 + m * 100 + d; // 仅用于粗对齐，下面用 civil 算法精确算
    let _ = z;
    let days = days_from_civil(y, m, d);
    let pseudo_epoch = days * 86400 + h * 3600 + mi * 60 + s;
    let real_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|dur| dur.as_secs() as i64)
        .unwrap_or(0);
    pseudo_epoch - real_epoch
}

#[cfg(not(windows))]
fn local_utc_offset_secs() -> i64 {
    0
}

/// Howard Hinnant's civil_from_days 逆运算：公历日期 → 距 epoch 天数。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 本地时间的 (年, 月, 日, 时)。
fn local_parts(ts: f64) -> (i64, u32, u32, u32) {
    let t = ts + local_utc_offset_secs() as f64;
    let days = (t / 86400.0).floor() as i64;
    let secs_of_day = t - (days as f64) * 86400.0;
    let hour = (secs_of_day / 3600.0).floor() as u32 % 24;
    // civil calendar (Howard Hinnant's algorithm)
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d, hour)
}

pub fn local_hour(ts: f64) -> usize {
    local_parts(ts).3 as usize
}

fn time_local(ts: f64) -> (i64, u32, u32) {
    let (y, m, d, _) = local_parts(ts);
    (y, m, d)
}