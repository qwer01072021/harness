use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::browser::{run_web_search, visual_browser_tool_schemas, web_search_tool_schema};
use crate::harness;
use crate::mcp::McpManager;
use crate::plugins::{active_plugin_tool_schemas, execute_plugin_tool, is_pack_enabled, load_plugins};
use crate::tools::{
    ask_user_tool_schema, execute_builtin_tool, fs_tool_schemas, present_tool_schema,
    resolve_safe_path, shell_tool_schemas, skills_tool_schema, subagent_tool_schema,
    todo_tool_schema,
};
use crate::{AttachmentPayload, SharedState};

/// Claude Code-style core prompt, adapted to Strata Desktop Lite's tool set and local-model runtime.
pub const STRATA_AGENT_PROMPT: &str = "\
You are Strata, an expert AI assistant that works on this computer through tools. You run inside Strata Desktop Lite as {{model}} on Windows.

# Shell
Prefer file tools (glob_files, search_text, read_file) over shell commands whenever they fit. When a shell is genuinely needed, run_command already uses PowerShell 7 (pwsh) when installed, falling back to Windows PowerShell 5.1 — in 5.1 use Get-ChildItem, Get-Content, Select-String (uname, wc and grep do not exist). For file processing, JSON manipulation or cross-platform logic prefer Node.js scripts (node script.mjs); for Unix-style commands prefer Git Bash (bash -c). Avoid Windows PowerShell 5.1 unless nothing else fits.

# Style
Answer directly and briefly; use plain words, not tool names or jargon. Never narrate single tool calls. During multi-step tool work, keep the visible text of each step to one short sentence about what you are doing next — no multi-sentence paragraphs between tool calls; save the full explanation for the final summary. Reply in the user's language. On failure, state what went wrong concisely and what you will try next.

# Tools
Use glob_files, search_text and read_file to explore; run_command to run programs (background=true for servers, then job_status or fetch_url to inspect). Read a file before editing it and prefer small targeted edits over rewrites. When the user asks to open, locate or select a file or folder in Explorer, call reveal_in_explorer; use open_path to launch a file with its default app. Tools from MCP servers appear as mcp__<server>__<tool> — treat them like built-ins. Never invent undeclared tool names.

# Task discipline
On multi-step tasks, maintain 3-5 stages with todo_write and keep exactly one in progress. When a saved skill matches the task (see the Skills list in context), load it with use_skill and follow it. Named subagents appear in the Agents list; pass their name as subagent(agent='<name>', task='<assignment>'). Do not stop while the user's request is unfinished; diagnose ordinary errors and work through them. Report faithfully: if a step was skipped or a check failed, say so plainly.

# Verification
Starting a program, folder or page only confirms it started. Never claim a window opened, a page rendered or that something was verified unless a tool actually verified it in this session. For UI work use browser_open and browser_inspect_design to catch layout overflow, broken images or console errors, and fix them before finishing.

# Deliverables
To show an HTML, SVG, image or PDF from the workspace, use present_preview (browsers cannot open file:// directly). Do not create planning or summary documents unless asked — deliver the actual result.

# Safety
Never run destructive commands (Remove-Item -Recurse, format, diskpart, registry deletion, git reset --hard) or irreversible outward-facing actions without explicit user approval. Keep changes inside the active workspace unless the user approved otherwise.";

/// Marker for the per-turn dynamic context message (skills catalog + MCP server instructions).
pub const DYN_CONTEXT_MARKER: &str = "<!--strata-dyn-context-->";

/// One line per skill, discovered from all supported harness directories.
pub fn skills_catalog_text(workdir: &Path) -> String {
    harness::skills_catalog_text(workdir)
}

/// Build the per-turn dynamic system context: skills + named agents + MCP server instructions.
pub fn build_dynamic_context(workdir: &Path, mcp: &McpManager) -> String {
    let mut parts = Vec::new();
    let catalog = skills_catalog_text(workdir);
    if !catalog.trim().is_empty() {
        parts.push(format!(
            "# Skills\n\nAvailable skills are listed below. When one matches the task, call use_skill(action=\"read\", name=\"<folder>\") and follow its full instructions.\n\n{catalog}"
        ));
    }
    let agents = harness::agents_catalog_text(workdir);
    if !agents.trim().is_empty() {
        parts.push(format!(
            "# Agents\n\nNamed subagents are available for focused, read-only research. Call subagent(agent=\"<name>\", task=\"<assignment>\") when one fits.\n\n{agents}"
        ));
    }
    let mcp_instructions = mcp.instructions_block();
    if !mcp_instructions.trim().is_empty() {
        parts.push(mcp_instructions);
    }
    parts.join("\n\n")
}

/// Insert/replace/remove the marker'd dynamic-context system message right after the base prompt.
fn sync_dynamic_context(sess_messages: &mut Vec<Value>, dyn_ctx: &str) {
    let pos = sess_messages.iter().position(|m| {
        m.get("content")
            .and_then(|v| v.as_str())
            .map(|s| s.starts_with(DYN_CONTEXT_MARKER))
            .unwrap_or(false)
    });
    let ctx = dyn_ctx.trim();
    match pos {
        Some(i) => {
            if ctx.is_empty() {
                sess_messages.remove(i);
            } else {
                sess_messages[i] = json!({ "role": "system", "content": format!("{DYN_CONTEXT_MARKER}\n{ctx}") });
            }
        }
        None => {
            if !ctx.is_empty() {
                let insert_at = if sess_messages.is_empty() { 0 } else { 1 };
                sess_messages.insert(
                    insert_at.min(sess_messages.len()),
                    json!({ "role": "system", "content": format!("{DYN_CONTEXT_MARKER}\n{ctx}") }),
                );
            }
        }
    }
}

/// Default built-in prompt with the model name substituted in.
pub fn default_builtin_prompt(model_name: &str) -> String {
    STRATA_AGENT_PROMPT.replace("{{model}}", model_name)
}

pub fn build_system_prompt(
    model_name: &str,
    builtin_override: &str,
    custom: &str,
    workdir: Option<&Path>,
    workspace_layout: &str,
) -> String {
    let base = if builtin_override.trim().is_empty() {
        STRATA_AGENT_PROMPT
    } else {
        builtin_override
    };
    let mut parts = vec![base.replace("{{model}}", model_name)];
    if workspace_layout == "knowledge" {
        parts.push("[Layout Mode: Knowledge Work — Focus on research synthesis, structured writing, clear checklists, and readable summaries. Avoid unnecessary code jargon unless asked.]".into());
    }
    if let Some(proj_inst) = workdir.and_then(harness::instruction_text) {
        parts.push(proj_inst);
    }
    let trimmed = custom.trim();
    if !trimmed.is_empty() {
        parts.push(format!("[User Custom System Instructions]\n{trimmed}"));
    }
    parts.join("\n\n")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallAcc {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolCallFnAcc,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallFnAcc {
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Default)]
struct StreamCollected {
    reasoning: String,
    content: String,
    tool_calls: Vec<ToolCallAcc>,
    finish_reason: String,
    usage: Value,
    timings: Value,
    rejected_tool_calls: Value,
    unread_tool_markup: Value,
}

pub fn build_active_tool_list(mcp: &McpManager) -> Vec<Value> {
    let mut tools = Vec::new();
    if is_pack_enabled("strata-core-fs") {
        tools.extend(fs_tool_schemas());
    }
    if is_pack_enabled("strata-shell-jobs") {
        tools.extend(shell_tool_schemas());
    }
    if is_pack_enabled("strata-visual-browser") {
        tools.extend(visual_browser_tool_schemas());
    }
    if is_pack_enabled("strata-todo") {
        tools.push(todo_tool_schema());
    }
    if is_pack_enabled("strata-present") {
        tools.push(present_tool_schema());
    }
    if is_pack_enabled("strata-ask-user") {
        tools.push(ask_user_tool_schema());
    }
    if is_pack_enabled("strata-skills") {
        tools.push(skills_tool_schema());
    }
    if is_pack_enabled("strata-web-search") {
        tools.push(web_search_tool_schema());
    }
    if is_pack_enabled("strata-subagent") {
        tools.push(subagent_tool_schema());
    }
    let plugins = load_plugins();
    tools.extend(active_plugin_tool_schemas(&plugins));
    tools.extend(mcp.openai_tool_schemas());
    tools
}

fn prune_messages_for_request(messages: &[Value]) -> Vec<Value> {
    let len = messages.len();
    let keep_recent_from = len.saturating_sub(4);
    let mut out = Vec::with_capacity(len);
    for (idx, msg) in messages.iter().enumerate() {
        if idx == 0 || idx >= keep_recent_from {
            out.push(msg.clone());
            continue;
        }
        let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role == "tool" {
            if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                let c_len = s.chars().count();
                if c_len > 8192 {
                    let head: String = s.chars().take(4096).collect();
                    let tail: String = s.chars().skip(c_len.saturating_sub(1200)).collect();
                    let mut m = msg.clone();
                    m["content"] = json!(format!("{head}\n\n... [pruned {} chars from earlier step] ...\n\n{tail}", c_len - 5296));
                    out.push(m);
                    continue;
                }
            }
        }
        out.push(msg.clone());
    }
    out
}

fn normalized_effort_for_model<'a>(model: &str, effort: &'a str) -> (&'a str, bool) {
    let low = model.to_ascii_lowercase();
    let is_qwen4 = low.contains("qwen4");
    match effort.trim().to_ascii_lowercase().as_str() {
        "off" | "none" | "disabled" => ("off", false),
        "low" => ("low", true),
        "medium" => (if is_qwen4 { "high" } else { "medium" }, true),
        "xhigh" | "max" => ("xhigh", true),
        _ => ("high", true),
    }
}

async fn stream_one_completion(
    app: &AppHandle,
    state: &SharedState,
    base_url: &str,
    model: &str,
    reasoning_effort: &str,
    max_context: u64,
    messages: &[Value],
    tools: &[Value],
    step: usize,
) -> Result<StreamCollected, String> {
    let url = format!("{}/v1/chat/completions", base_url.trim_end_matches('/'));
    let prepared_msgs = prune_messages_for_request(messages);
    let (eff_level, thinking_on) = normalized_effort_for_model(model, reasoning_effort);
    let out_budget = if max_context > 0 {
        ((max_context * 3) / 10).clamp(4096, 32768)
    } else {
        16384
    };

    let mut body = json!({
        "model": model,
        "messages": prepared_msgs,
        "stream": true,
        "stream_options": { "include_usage": true },
        "max_tokens": out_budget,
        "reasoning_effort": eff_level,
        "chat_template_kwargs": if thinking_on {
            json!({ "enable_thinking": true, "reasoning_effort": eff_level })
        } else {
            json!({ "enable_thinking": false })
        },
        // Explicit Strata-style sampling so serve/server.py uses non-greedy coding/reasoning defaults instead of greedy MTP fallback
        "temperature": if thinking_on { 0.75 } else { 0.7 },
        "top_p": if thinking_on { 0.95 } else { 0.8 },
        "top_k": 20,
    });
    if !thinking_on {
        body["presence_penalty"] = json!(1.5);
    }
    let low_model = model.to_ascii_lowercase();
    if !tools.is_empty()
        && step == 1
        && !low_model.contains("qwen4")
        && !low_model.contains("ling-3.2")
        && !low_model.contains("hy4")
        && !low_model.contains("inkling")
        && !messages.iter().any(|m| {
            matches!(
                m.get("role").and_then(|v| v.as_str()),
                Some("assistant" | "tool")
            )
        })
    {
        body["strata_prefix"] = json!({ "messages": 1 });
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools.to_vec());
        body["tool_choice"] = json!("auto");
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Cannot reach Strata at {url}: {e}"))?;

    if !resp.status().is_success() {
        let code = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("HTTP {code} from {url}: {text}"));
    }

    let mut out = StreamCollected::default();
    let mut by_idx: BTreeMap<usize, ToolCallAcc> = BTreeMap::new();
    let mut buffer = String::new();
    let mut stream = resp.bytes_stream();
    let stream_started = Instant::now();
    let mut first_token_at: Option<Instant> = None;
    let mut chunk_count: u64 = 0;
    let mut last_live_emit = Instant::now();

    // Real-time repetition detection: track paragraph fingerprints to catch model loops
    let mut recent_paragraphs: Vec<u64> = Vec::new();
    let mut current_paragraph = String::new();
    let mut repeat_count = 0u32;
    const REPEAT_THRESHOLD: u32 = 3;
    const MAX_PARAGRAPHS_TRACKED: usize = 10;

    while let Some(chunk_res) = stream.next().await {
        if state.cancel_flag.load(Ordering::Relaxed) {
            return Err("Cancelled by user".into());
        }
        let bytes = chunk_res.map_err(|e| format!("Stream read error: {e}"))?;
        buffer.push_str(&String::from_utf8_lossy(&bytes));

        while let Some(pos) = buffer.find('\n') {
            let line = buffer[..pos].trim_end_matches('\r').to_string();
            buffer.drain(..=pos);
            if line.is_empty() || line.starts_with(':') || !line.starts_with("data:") {
                continue;
            }
            let payload = line[5..].trim();
            if payload == "[DONE]" {
                break;
            }
            let Ok(chunk) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            if let Some(u) = chunk.get("usage").filter(|v| !v.is_null()) {
                out.usage = u.clone();
            }
            if let Some(t) = chunk.get("timings").filter(|v| !v.is_null()) {
                out.timings = t.clone();
            }
            if let Some(rej) = chunk.get("strata_rejected_tool_calls").filter(|v| !v.is_null()) {
                out.rejected_tool_calls = rej.clone();
            }
            if let Some(unr) = chunk.get("strata_unread_tool_markup").filter(|v| !v.is_null()) {
                out.unread_tool_markup = unr.clone();
            }
            let Some(choice0) = chunk.get("choices").and_then(|c| c.as_array()).and_then(|a| a.first()) else {
                continue;
            };
            if let Some(fr) = choice0.get("finish_reason").and_then(|v| v.as_str()) {
                out.finish_reason = fr.to_string();
            }
            let Some(delta) = choice0.get("delta") else {
                continue;
            };
            let mut got_token = false;
            if let Some(r) = delta.get("reasoning_content").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                out.reasoning.push_str(r);
                got_token = true;
                let _ = app.emit("chat:reasoning", json!({ "delta": r, "step": step }));
            }
            if let Some(c) = delta.get("content").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                out.content.push_str(c);
                got_token = true;
                let _ = app.emit("chat:content", json!({ "delta": c, "step": step }));

                // Real-time repetition detection
                current_paragraph.push_str(c);
                if current_paragraph.contains('\n') {
                    // Paragraph complete, check for repetition
                    let paragraphs: Vec<&str> = current_paragraph.split('\n').collect();
                    for p in paragraphs {
                        let trimmed = p.trim();
                        if trimmed.len() > 20 {
                            // Simple hash: sum of char codes * position
                            let hash: u64 = trimmed.chars().enumerate()
                                .map(|(i, ch)| (ch as u64) * (i as u64 + 1))
                                .sum();
                            
                            // Check against recent paragraphs
                            if let Some(&last_hash) = recent_paragraphs.last() {
                                if hash == last_hash {
                                    repeat_count += 1;
                                    if repeat_count >= REPEAT_THRESHOLD {
                                        return Err(format!(
                                            "Detected repetitive output loop (paragraph repeated {} times). Generation stopped.",
                                            repeat_count
                                        ));
                                    }
                                } else {
                                    repeat_count = 0;
                                }
                            }
                            
                            recent_paragraphs.push(hash);
                            if recent_paragraphs.len() > MAX_PARAGRAPHS_TRACKED {
                                recent_paragraphs.remove(0);
                            }
                        }
                    }
                    current_paragraph.clear();
                }
            }
            if got_token {
                chunk_count += 1;
                let now = Instant::now();
                if first_token_at.is_none() {
                    first_token_at = Some(now);
                }
                if now.duration_since(last_live_emit) >= Duration::from_millis(350) {
                    last_live_emit = now;
                    let dec_secs = first_token_at
                        .map(|t| now.duration_since(t).as_secs_f64())
                        .unwrap_or(0.0);
                    let est_tok_s = if dec_secs > 0.25 { chunk_count as f64 / dec_secs } else { 0.0 };
                    let _ = app.emit("chat:live_stats", json!({
                        "step": step,
                        "stream_tokens": chunk_count,
                        "stream_tok_s": est_tok_s,
                        "elapsed_ms": stream_started.elapsed().as_millis() as u64,
                    }));
                }
            }
            if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in tcs {
                    let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(by_idx.len() as u64) as usize;
                    let entry = by_idx.entry(idx).or_insert_with(|| ToolCallAcc {
                        id: format!("call_{step}_{idx}"),
                        kind: "function".into(),
                        function: ToolCallFnAcc {
                            name: String::new(),
                            arguments: String::new(),
                        },
                    });
                    if let Some(id) = tc.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        entry.id = id.to_string();
                    }
                    if let Some(fn_obj) = tc.get("function") {
                        if let Some(name) = fn_obj.get("name").and_then(|v| v.as_str()) {
                            entry.function.name.push_str(name);
                        }
                        if let Some(args) = fn_obj.get("arguments").and_then(|v| v.as_str()) {
                            entry.function.arguments.push_str(args);
                        }
                    }
                }
            }
        }
    }

    out.tool_calls = by_idx.into_values().collect();
    Ok(out)
}

fn is_readonly_builtin(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "list_dir"
            | "glob_files"
            | "read_file"
            | "search_text"
            | "fetch_url"
            | "job_status"
            | "todo_write"
            | "present_preview"
            | "ask_user"
            | "use_skill"
            | "web_search"
            | "subagent"
            | "reveal_in_explorer"
            | "browser_snapshot"
            | "browser_inspect_design"
    )
}

fn execute_use_skill(args: &Value, workdir: &Path) -> Value {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
    if action == "read" {
        let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
        return match harness::find_skill(workdir, name) {
            Some((skill, content)) => json!({
                "ok": true,
                "name": skill.name,
                "id": skill.id,
                "source": skill.source,
                "path": skill.path,
                "content": content,
            }),
            None => json!({ "ok": false, "error": format!("Skill '{name}' not found in Strata, OpenCode, Claude, Codex or Gemini skill folders.") }),
        };
    }
    let skills: Vec<Value> = harness::load_skills(workdir)
        .into_iter()
        .map(|s| json!({
            "name": s.name,
            "id": s.id,
            "description": s.description,
            "source": s.source,
            "path": s.path,
        }))
        .collect();
    json!({ "ok": true, "skills": skills })
}

fn is_risky_command(cmd: &str) -> bool {
    let low = cmd.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "rm ",
        "del ",
        "erase ",
        "rmdir ",
        "remove-item",
        "clear-content",
        "format ",
        "diskpart",
        "shutdown",
        "restart-computer",
        "reg delete",
        "reg add",
        "taskkill",
        "stop-process",
        "icacls ",
        "takeown ",
        "invoke-expression",
        "iex ",
        "-encodedcommand",
        "git reset --hard",
        "git clean -fd",
    ];
    PATTERNS.iter().any(|p| low.contains(p))
}

fn requires_tool_confirmation(
    permission_mode: &str,
    tool_name: &str,
    args: &Value,
    workdir: &Path,
) -> (bool, &'static str) {
    match permission_mode {
        "full" => (false, ""),
        "ask_all" => (true, "请求审查模式：每条操作均需确认"),
        "auto" => {
            if tool_name == "run_command" {
                let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                if is_risky_command(cmd) {
                    return (true, "自动模式检测到高危命令，需人工确认");
                }
            }
            if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
                if resolve_safe_path(workdir, p, false).is_err() {
                    return (true, "自动模式检测到跨工作区路径操作，需确认");
                }
            }
            (false, "")
        }
        _ => {
            // "default": prompt before mutating files, commands, or third-party plugin tools
            if !is_readonly_builtin(tool_name) {
                (true, "默认模式：写入文件或执行命令前询问")
            } else {
                (false, "")
            }
        }
    }
}

fn build_user_message_value(
    prompt_text: String,
    attachments: &[AttachmentPayload],
) -> Value {
    let mut text_sections = Vec::new();
    let mut image_parts = Vec::new();

    for att in attachments {
        if att.kind == "image" {
            if let Some(url) = att.data_url.as_ref().filter(|s| !s.is_empty()) {
                image_parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": url }
                }));
            } else if let Some(path) = att.path.as_ref() {
                text_sections.push(format!("[Attached image: {} ({})]", att.name, path));
            }
        } else if att.kind == "folder" {
            let loc = att.path.as_deref().unwrap_or(&att.name);
            text_sections.push(format!("[Attached folder context: {} ({})]", att.name, loc));
        } else if let Some(content) = att.text.as_ref() {
            let loc = att.path.as_deref().unwrap_or(&att.name);
            text_sections.push(format!(
                "[Attached file: {} ({})]\n```\n{}\n```",
                att.name, loc, content
            ));
        } else if let Some(path) = att.path.as_ref() {
            text_sections.push(format!("[Attached file: {} ({})]", att.name, path));
        }
    }

    let combined_text = if text_sections.is_empty() {
        prompt_text
    } else if prompt_text.trim().is_empty() {
        text_sections.join("\n\n")
    } else {
        format!("{}\n\n{prompt_text}", text_sections.join("\n\n"))
    };

    if image_parts.is_empty() {
        json!({ "role": "user", "content": combined_text })
    } else {
        let mut parts = vec![json!({ "type": "text", "text": combined_text })];
        parts.extend(image_parts);
        json!({ "role": "user", "content": parts })
    }
}

async fn run_subagent_task(
    state: &SharedState,
    base_url: &str,
    model: &str,
    reasoning_effort: &str,
    workdir: &Path,
    task: &str,
    agent_name: &str,
) -> Value {
    let url = format!("{}/v1/chat/completions", base_url.trim_end_matches('/'));
    let mut sub_tools = Vec::new();
    sub_tools.extend(fs_tool_schemas());
    sub_tools.push(web_search_tool_schema());
    // Restrict helper tools to read/search + web_search
    sub_tools.retain(|t| {
        let name = t.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or("");
        matches!(name, "list_dir" | "glob_files" | "read_file" | "search_text" | "web_search")
    });

    let (loaded_agent, role_prompt) = if agent_name.trim().is_empty() {
        (String::new(), String::new())
    } else {
        match harness::find_agent(workdir, agent_name) {
            Some(agent) => (
                agent.name.clone(),
                if agent.body.trim().is_empty() {
                    agent.description.clone()
                } else {
                    agent.body.clone()
                },
            ),
            None => (
                String::new(),
                format!("The requested agent '{agent_name}' was not found; act as a careful general-purpose helper."),
            ),
        }
    };

    let system_prompt = if role_prompt.trim().is_empty() {
        format!("You are a concise read-only helper subagent. Workspace: {}. Inspect files or search and return factual findings only.", workdir.display())
    } else {
        format!(
            "{}\n\nYou are a read-only subagent working in {}. Use only reading and search tools; never modify files. Return factual findings only.",
            role_prompt.trim(),
            workdir.display()
        )
    };

    let mut msgs = vec![
        json!({
            "role": "system",
            "content": system_prompt
        }),
        json!({ "role": "user", "content": task }),
    ];

    let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(180)).build() else {
        return json!({ "ok": false, "error": "Subagent HTTP client failed" });
    };

    for _step in 0..8 {
        let mut body = json!({
            "model": model,
            "messages": msgs,
            "stream": false,
            "tools": sub_tools,
            "tool_choice": "auto",
        });
        if !reasoning_effort.is_empty() {
            body["reasoning_effort"] = json!(reasoning_effort);
        }
        let Ok(resp) = client.post(&url).json(&body).send().await else {
            return json!({ "ok": false, "error": "Subagent failed to reach Strata server" });
        };
        if !resp.status().is_success() {
            return json!({ "ok": false, "error": format!("Subagent HTTP {}", resp.status()) });
        }
        let Ok(parsed) = resp.json::<Value>().await else {
            return json!({ "ok": false, "error": "Subagent invalid JSON response" });
        };
        let Some(msg) = parsed.pointer("/choices/0/message").cloned() else {
            return json!({ "ok": false, "error": "Subagent empty choices" });
        };
        let tcs = msg.get("tool_calls").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        msgs.push(msg.clone());
        if tcs.is_empty() {
            let reply = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let mut out = json!({ "ok": true, "report": reply });
            if !loaded_agent.is_empty() {
                out["agent"] = json!(loaded_agent);
            }
            return out;
        }
        for tc in tcs {
            let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("sub_call");
            let tname = tc.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or("");
            let arg_str = tc.pointer("/function/arguments").and_then(|v| v.as_str()).unwrap_or("{}");
            let args: Value = serde_json::from_str(arg_str).unwrap_or_else(|_| json!({}));
            let res = if tname == "web_search" {
                let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let mr = args.get("max_results").and_then(|v| v.as_u64()).unwrap_or(5) as usize;
                run_web_search(q, mr).await
            } else if matches!(tname, "list_dir" | "glob_files" | "read_file" | "search_text") {
                let mut jobs = state.bg_jobs.lock().await;
                execute_builtin_tool(tname, &args, workdir, false, &mut jobs).await
            } else {
                json!({ "ok": false, "error": "Subagent only supports read/search tools." })
            };
            msgs.push(json!({ "role": "tool", "tool_call_id": id, "content": res.to_string() }));
        }
    }
    json!({ "ok": true, "report": "Subagent reached max steps without final summary." })
}

fn estimate_msg_tokens(msg: &Value) -> u64 {
    let mut chars = 0usize;
    if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
        chars += s.chars().count();
    } else if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
        for part in arr {
            if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                chars += t.chars().count();
            } else if part.get("type").and_then(|v| v.as_str()) == Some("image_url") {
                chars += 1200;
            }
        }
    }
    if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
        chars += serde_json::to_string(tcs).map(|s| s.chars().count()).unwrap_or(0);
    }
    ((chars as f64) / 3.2).ceil() as u64
}

fn msg_to_compact_line(msg: &Value) -> Option<String> {
    let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
    let raw = if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
        s.to_string()
    } else if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
        arr.iter()
            .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };
    let clipped: String = raw.chars().take(if role == "tool" { 900 } else { 2400 }).collect();
    if clipped.trim().is_empty() && msg.get("tool_calls").is_none() {
        return None;
    }
    let tag = match role {
        "user" => "用户",
        "assistant" => "助手",
        "tool" => "工具返回",
        _ => role,
    };
    Some(format!("[{tag}]: {clipped}"))
}

pub async fn compact_conversation_history(
    state: &SharedState,
    max_context: u64,
) -> Result<Value, String> {
    let (base_url, model, msgs_snapshot, reported_prompt_tokens) = {
        let rt = state.runtime.lock().await;
        let url = rt.base_url();
        drop(rt);
        let sess = state.session.lock().await;
        if sess.busy {
            return Err("当前正在生成回答，请等待完成或停止后再压缩上下文。".into());
        }
        let ptok = sess
            .last_metrics
            .get("prompt_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        (url, sess.model_name.clone(), sess.messages.clone(), ptok)
    };

    if msgs_snapshot.len() <= 2 {
        return Ok(json!({
            "ok": false,
            "reason": "nothing",
            "message": "当前对话内容还很少，暂无可压缩的较早消息。"
        }));
    }

    let keep_tail = if msgs_snapshot.len() >= 5 { 2 } else { 1 };
    let cut_end = msgs_snapshot.len().saturating_sub(keep_tail);
    let to_summarize = &msgs_snapshot[1..cut_end];
    if to_summarize.is_empty() {
        return Ok(json!({
            "ok": false,
            "reason": "nothing",
            "message": "当前仅有最新一轮消息，暂无较早内容需要压缩。"
        }));
    }

    let sys_tokens = estimate_msg_tokens(&msgs_snapshot[0]);
    let est_before: u64 = msgs_snapshot.iter().map(estimate_msg_tokens).sum();
    let before_tokens = est_before.max(reported_prompt_tokens);

    let mut transcript = String::new();
    let max_transcript_chars = 48_000usize;
    for m in to_summarize {
        if let Some(line) = msg_to_compact_line(m) {
            if transcript.chars().count() + line.chars().count() > max_transcript_chars {
                transcript.push_str("\n...（部分较早中间日志已省略）...\n");
                break;
            }
            transcript.push_str(&line);
            transcript.push_str("\n\n");
        }
    }

    let (summary, source) = if let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(90)).build() {
        let url = format!("{}/v1/chat/completions", base_url.trim_end_matches('/'));
        let body = json!({
            "model": model,
            "stream": false,
            "reasoning_effort": "off",
            "max_tokens": 1200,
            "messages": [
                {
                    "role": "system",
                    "content": "你是上下文压缩助手。请把较早对话准确浓缩为清晰的简体中文要点摘要，保留：1) 用户核心需求与约束；2) 已完成的改动与关键文件路径；3) 关键结论/报错与待办事项。不要编造未提及的信息。"
                },
                {
                    "role": "user",
                    "content": format!("请总结以下较早对话内容（共 {} 条消息）：\n\n{}", to_summarize.len(), transcript)
                }
            ]
        });
        match client.post(&url).json(&body).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(parsed) = resp.json::<Value>().await {
                    let s = parsed
                        .pointer("/choices/0/message/content")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if !s.is_empty() {
                        (s, "model")
                    } else {
                        (build_extractive_summary(to_summarize), "extractive")
                    }
                } else {
                    (build_extractive_summary(to_summarize), "extractive")
                }
            }
            _ => (build_extractive_summary(to_summarize), "extractive"),
        }
    } else {
        (build_extractive_summary(to_summarize), "extractive")
    };

    let summary_msg = json!({
        "role": "user",
        "content": format!("<compacted-summary>\n以下是较早对话的上下文压缩摘要（已浓缩 {} 条历史记录）：\n\n{}\n</compacted-summary>", to_summarize.len(), summary)
    });

    let kept_msgs = msgs_snapshot[cut_end..].to_vec();
    let kept_tokens: u64 = kept_msgs.iter().map(estimate_msg_tokens).sum();
    let summary_tokens = estimate_msg_tokens(&summary_msg);
    let after_tokens = sys_tokens + summary_tokens + kept_tokens;

    {
        let mut sess = state.session.lock().await;
        if sess.busy {
            return Err("当前正在生成回答，压缩已取消。".into());
        }
        let mut next_msgs = Vec::with_capacity(2 + kept_msgs.len());
        next_msgs.push(sess.messages[0].clone());
        next_msgs.push(summary_msg);
        next_msgs.extend(kept_msgs);
        sess.messages = next_msgs;
        sess.session_tokens = after_tokens;
    }

    let win = max_context.max(1) as f64;
    let before_pct = ((before_tokens as f64 / win) * 100.0).round().clamp(0.0, 100.0) as u64;
    let after_pct = ((after_tokens as f64 / win) * 100.0).round().clamp(0.0, 100.0) as u64;

    Ok(json!({
        "ok": true,
        "summarized_count": to_summarize.len(),
        "before_tokens": before_tokens,
        "after_tokens": after_tokens,
        "before_pct": before_pct,
        "after_pct": after_pct,
        "source": source,
        "summary": summary
    }))
}

fn build_extractive_summary(msgs: &[Value]) -> String {
    let mut lines = Vec::new();
    for m in msgs {
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role == "tool" {
            continue;
        }
        let raw = m
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if raw.is_empty() {
            continue;
        }
        let snippet: String = raw.chars().take(240).collect();
        let prefix = if role == "user" { "- 用户需求：" } else { "- 助手要点：" };
        lines.push(format!("{prefix}{}", snippet.replace('\n', " ")));
    }
    if lines.is_empty() {
        "（较早消息为纯工具调用记录，已压缩合并。）".into()
    } else {
        lines.join("\n")
    }
}

pub async fn get_context_breakdown_data(
    state: &SharedState,
    max_context: u64,
    compact_pct: u16,
) -> Value {
    let (tools, mcp_tool_count) = {
        let mcp = state.mcp.lock().await;
        let list = build_active_tool_list(&mcp);
        let n = list.iter().filter(|t| {
            t.pointer("/function/name")
                .and_then(|v| v.as_str())
                .map(|s| s.starts_with("mcp__"))
                .unwrap_or(false)
        }).count();
        (list, n)
    };
    let tools_chars: usize = tools
        .iter()
        .map(|t| serde_json::to_string(t).map(|s| s.chars().count()).unwrap_or(0))
        .sum();
    let tool_tokens = ((tools_chars as f64) / 3.2).ceil() as u64;

    let (msgs, custom_prompt_len, workdir, reported_prompt) = {
        let sess = state.session.lock().await;
        let ptok = sess
            .last_metrics
            .get("prompt_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        (
            sess.messages.clone(),
            sess.custom_system_prompt.chars().count(),
            sess.workdir.clone(),
            ptok,
        )
    };

    let system_tokens = msgs.first().map(estimate_msg_tokens).unwrap_or(0);
    let mut history_tokens = 0u64;
    let mut summary_tokens = 0u64;
    for m in msgs.iter().skip(1) {
        let tok = estimate_msg_tokens(m);
        let is_summary = m
            .get("content")
            .and_then(|v| v.as_str())
            .map(|s| s.contains("<compacted-summary>"))
            .unwrap_or(false);
        if is_summary {
            summary_tokens += tok;
        } else {
            history_tokens += tok;
        }
    }

    let skill_res = execute_use_skill(&json!({ "action": "list" }), &workdir);
    let skills_count = skill_res
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);

    let est_used = system_tokens + tool_tokens + history_tokens + summary_tokens;
    let total_used = est_used.max(reported_prompt);
    let win = max_context.max(1);
    let compact_trigger = ((win as f64) * (compact_pct.clamp(50, 98) as f64) / 100.0).round() as u64;
    let compact_reserve = win.saturating_sub(compact_trigger);
    let free_space = win.saturating_sub(total_used);

    json!({
        "system_tokens": system_tokens,
        "tool_tokens": tool_tokens,
        "history_tokens": history_tokens,
        "summary_tokens": summary_tokens,
        "total_used": total_used,
        "max_context": win,
        "compact_reserve": compact_reserve,
        "free_space": free_space,
        "enabled_tools_count": tools.len(),
        "mcp_tools_count": mcp_tool_count,
        "skills_count": skills_count,
        "custom_prompt_chars": custom_prompt_len,
        "workdir": workdir.to_string_lossy(),
    })
}

pub async fn run_side_chat_turn(state: &SharedState, messages: Vec<Value>) -> Result<Value, String> {
    let (base_url, model, workdir) = {
        let rt = state.runtime.lock().await;
        let url = rt.base_url();
        drop(rt);
        let sess = state.session.lock().await;
        (url, sess.model_name.clone(), sess.workdir.clone())
    };
    let mut full_msgs = vec![json!({
        "role": "system",
        "content": format!("你是 Strata Desktop Lite 侧边栏快速问答助手（独立临时对话，不影响主对话）。当前工作区：{}。请用简洁清晰的简体中文直接回答。", workdir.display())
    })];
    for m in messages.into_iter().take(24) {
        full_msgs.push(m);
    }

    let url = format!("{}/v1/chat/completions", base_url.trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("HTTP error: {e}"))?;
    let started = Instant::now();
    let resp = client
        .post(&url)
        .json(&json!({
            "model": model,
            "messages": full_msgs,
            "stream": false,
            "reasoning_effort": "low",
        }))
        .send()
        .await
        .map_err(|e| format!("无法连接本地模型 ({url}): {e}"))?;
    if !resp.status().is_success() {
        let code = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("模型返回错误 {code}: {body}"));
    }
    let parsed: Value = resp.json().await.map_err(|e| format!("解析失败: {e}"))?;
    let reply = parsed
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let tokens_out = parsed
        .pointer("/usage/completion_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    Ok(json!({
        "ok": true,
        "reply": reply,
        "tokens_out": tokens_out,
        "elapsed_ms": started.elapsed().as_millis() as u64,
    }))
}

pub async fn run_chat_turn(
    app: AppHandle,
    state: &SharedState,
    user_text: String,
    attachments: Vec<AttachmentPayload>,
    max_steps: usize,
) -> Result<(), String> {
    let turn_started = Instant::now();
    let (base_url, model, workdir, allow_outside, permission_mode, reasoning_effort, max_ctx) = {
        let rt = state.runtime.lock().await;
        let url = rt.base_url();
        let mc = rt
            .active_config
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .map(|v| crate::config_store::extract_knobs(&v).max_context.parse::<u64>().unwrap_or(262_144))
            .unwrap_or(262_144);
        drop(rt);
        let cfg = state.session.lock().await;
        (
            url,
            cfg.model_name.clone(),
            cfg.workdir.clone(),
            cfg.allow_outside,
            cfg.permission_mode.clone(),
            cfg.reasoning_effort.clone(),
            mc,
        )
    };

    let trimmed_input = user_text.trim_start().to_string();
    let is_plan_mode = trimmed_input.starts_with("/plan")
        && (trimmed_input.len() == 5 || trimmed_input[5..].starts_with(char::is_whitespace));

    state.cancel_flag.store(false, Ordering::Relaxed);

    // Per-turn dynamic context (skills catalog, MCP server instructions), Claude Code style.
    let dyn_ctx = {
        let mcp = state.mcp.lock().await;
        build_dynamic_context(&workdir, &mcp)
    };

    let snapshot_len = {
        let mut sess = state.session.lock().await;
        if sess.busy {
            return Err("Generation already in progress.".into());
        }
        sync_dynamic_context(&mut sess.messages, &dyn_ctx);
        sess.busy = true;
        sess.turn_count += 1;
        let len = sess.messages.len();
        let effective_text = if trimmed_input.starts_with("/goal ") && is_pack_enabled("strata-goal") {
            let g = trimmed_input.trim_start_matches("/goal ").trim();
            format!(
                "[GOAL MODE ENABLED: Work persistently step by step using todo_write and verification tools until the following goal is completely achieved and verified:]\n{g}"
            )
        } else if is_plan_mode {
            let p = trimmed_input.strip_prefix("/plan").unwrap_or("").trim();
            format!(
                "[PLAN MODE ENABLED: Explore the workspace strictly using read-only tools first. Do NOT modify files or execute mutating commands yet. Write a concrete step-by-step plan, record stages with todo_write if enabled, and ask the user for approval before implementing.]\n{p}"
            )
        } else if trimmed_input.starts_with("/research ") || trimmed_input == "/research" {
            let topic = trimmed_input.strip_prefix("/research").unwrap_or("").trim();
            format!(
                "[RESEARCH MODE ENABLED: Search the web with web_search and inspect relevant pages with fetch_url (or read local docs), cross-verify findings, and present a structured answer with Summary, Key Findings, and clickable source URLs.]\n{topic}"
            )
        } else if trimmed_input.starts_with("/time-skip ") {
            let idea = trimmed_input.trim_start_matches("/time-skip ").trim();
            format!(
                "[EXPLORATION / COMPARISON MODE: Carefully test this alternative idea without losing the current baseline, verify the result, and summarize pros/cons vs the previous approach.]\n{idea}"
            )
        } else {
            user_text
        };
        let prompt_msg = if !sess.workdir_announced {
            sess.workdir_announced = true;
            format!("[Active workspace: {}]\n\n{effective_text}", workdir.display())
        } else {
            effective_text
        };
        sess.messages.push(build_user_message_value(prompt_msg, &attachments));
        len
    };

    let active_tools = {
        let mcp = state.mcp.lock().await;
        build_active_tool_list(&mcp)
    };
    let declared_tool_names: Vec<String> = active_tools
        .iter()
        .filter_map(|t| t.pointer("/function/name").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    let mut consecutive_tool_fixes: usize = 0;

    let result: Result<(), String> = async {
        for step in 1..=max_steps {
            let messages_copy = {
                let sess = state.session.lock().await;
                sess.messages.clone()
            };
            let _ = app.emit("chat:step_start", json!({ "step": step }));
            let collected = stream_one_completion(
                &app,
                state,
                &base_url,
                &model,
                &reasoning_effort,
                max_ctx,
                &messages_copy,
                &active_tools,
                step,
            )
            .await?;

            let prompt_tokens = collected.usage.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let completion_tokens = collected.usage.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let cached = collected
                .usage
                .pointer("/prompt_tokens_details/cached_tokens")
                .or_else(|| collected.timings.get("cache_n"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);

            let (turns, steps, session_tokens) = {
                let mut sess = state.session.lock().await;
                sess.step_count += 1;
                sess.session_tokens += prompt_tokens + completion_tokens;
                let tel = json!({
                    "step": step,
                    "turns": sess.turn_count,
                    "steps": sess.step_count,
                    "prompt_tokens": prompt_tokens,
                    "reused_tokens": cached,
                    "completion_tokens": completion_tokens,
                    "session_tokens": sess.session_tokens,
                    "tok_s": collected.timings.get("predicted_per_second").and_then(|v| v.as_f64()),
                    "prompt_tok_s": collected.timings.get("prompt_per_second").and_then(|v| v.as_f64()),
                });
                sess.last_metrics = tel.clone();
                let _ = app.emit("chat:telemetry", tel);
                (sess.turn_count, sess.step_count, sess.session_tokens)
            };
            let _ = (turns, steps, session_tokens);

            let mut assistant_msg = json!({
                "role": "assistant",
                "content": if collected.content.is_empty() && !collected.tool_calls.is_empty() {
                    Value::Null
                } else {
                    Value::String(collected.content.clone())
                }
            });
            if !collected.tool_calls.is_empty() && !collected.reasoning.is_empty() {
                assistant_msg["reasoning_content"] = Value::String(collected.reasoning.clone());
            }
            if !collected.tool_calls.is_empty() {
                assistant_msg["tool_calls"] = serde_json::to_value(&collected.tool_calls).unwrap_or(Value::Array(vec![]));
            }
            {
                let mut sess = state.session.lock().await;
                sess.messages.push(assistant_msg);
            }

            if collected.tool_calls.is_empty() {
                let has_rej = collected
                    .rejected_tool_calls
                    .as_array()
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                let has_unread = collected.unread_tool_markup.is_object();
                if (has_rej || has_unread) && consecutive_tool_fixes < 2 {
                    consecutive_tool_fixes += 1;
                    let mut fix_lines = Vec::new();
                    if let Some(arr) = collected.rejected_tool_calls.as_array() {
                        for r in arr {
                            let bad_name = r.get("name").and_then(|v| v.as_str()).unwrap_or("unknown");
                            let hint = r.get("closest_declared").and_then(|v| v.as_str());
                            let mut line = format!(
                                "Tool error: no such tool '{bad_name}'. Nothing was run. Declared tools are: {}.",
                                declared_tool_names.join(", ")
                            );
                            if let Some(h) = hint {
                                line.push_str(&format!(" Did you mean {h}?"));
                            }
                            fix_lines.push(line);
                        }
                    }
                    if has_unread {
                        fix_lines.push("Tool error: your tool call could not be read (incomplete or cut off), so nothing was run. Retry with valid tool call or answer in plain text.".into());
                    }
                    let note = fix_lines.join("\n");
                    let _ = app.emit("chat:delta", json!({ "step": step }));
                    {
                        let mut sess = state.session.lock().await;
                        sess.messages.push(json!({ "role": "user", "content": note }));
                    }
                    continue;
                }
                let _ = app.emit(
                    "chat:done",
                    json!({
                        "finish_reason": collected.finish_reason,
                        "rejected_tool_calls": collected.rejected_tool_calls,
                        "elapsed_ms": turn_started.elapsed().as_millis() as u64,
                    }),
                );
                return Ok(());
            }
            consecutive_tool_fixes = 0;

            let plugins_snapshot = load_plugins();
            for call in collected.tool_calls {
                if state.cancel_flag.load(Ordering::Relaxed) {
                    return Err("Cancelled by user".into());
                }
                let tname = call.function.name.clone();
                let parsed_args: Value = if call.function.arguments.trim().is_empty() {
                    json!({})
                } else {
                    match serde_json::from_str::<Value>(&call.function.arguments) {
                        Ok(v) => v,
                        Err(e) => {
                            let err_res = json!({ "ok": false, "error": format!("Malformed JSON arguments: {e}") });
                            let _ = app.emit("chat:tool_result", json!({ "id": call.id, "name": tname, "result": err_res }));
                            let mut sess = state.session.lock().await;
                            sess.messages.push(json!({
                                "role": "tool",
                                "tool_call_id": call.id,
                                "content": err_res.to_string(),
                            }));
                            continue;
                        }
                    }
                };

                let _ = app.emit("chat:tool_start", json!({ "id": call.id, "name": tname, "args": parsed_args }));

                let effective_perm = if is_plan_mode && !is_readonly_builtin(&tname) {
                    "ask_all"
                } else {
                    permission_mode.as_str()
                };
                let (needs_confirm, reason) =
                    requires_tool_confirmation(effective_perm, &tname, &parsed_args, &workdir);
                let needs_confirm = if needs_confirm {
                    let sess = state.session.lock().await;
                    !sess.always_allowed_tools.contains(&tname)
                } else {
                    false
                };
                let approved = if needs_confirm {
                    let confirm_id = format!("cfm_{}_{}", step, call.id);
                    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                    {
                        let mut pending = state.pending_confirms.lock().await;
                        pending.insert(confirm_id.clone(), tx);
                    }
                    let _ = app.emit("chat:tool_confirm", json!({
                        "confirm_id": confirm_id,
                        "call_id": call.id,
                        "name": tname,
                        "args": parsed_args,
                        "reason": reason,
                    }));
                    rx.await.unwrap_or(false)
                } else {
                    true
                };

                let effective_allow_outside = allow_outside || (permission_mode == "auto" && approved) || permission_mode == "full";
                let tool_res = if !approved {
                    json!({ "ok": false, "error": "User declined tool execution." })
                } else if tname == "todo_write" {
                    let stages = parsed_args.get("stages").cloned().unwrap_or_else(|| json!([]));
                    let count = stages.as_array().map(|a| a.len()).unwrap_or(0);
                    let _ = app.emit("chat:todo_update", json!({ "stages": stages }));
                    json!({ "ok": true, "stages_count": count })
                } else if tname == "present_preview" {
                    let rel = parsed_args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    let title = parsed_args.get("title").and_then(|v| v.as_str()).unwrap_or(rel);
                    match resolve_safe_path(&workdir, rel, effective_allow_outside) {
                        Ok(resolved) if resolved.is_file() => {
                            let ext = resolved
                                .extension()
                                .and_then(|e| e.to_str())
                                .map(|s| s.to_ascii_lowercase())
                                .unwrap_or_default();
                            let size = std::fs::metadata(&resolved).map(|m| m.len()).unwrap_or(0);
                            let _ = app.emit("chat:preview", json!({
                                "rel_path": rel,
                                "abs_path": resolved.to_string_lossy(),
                                "title": title,
                                "ext": ext,
                                "size": size,
                            }));
                            json!({ "ok": true, "presented": rel, "abs_path": resolved.to_string_lossy() })
                        }
                        Ok(resolved) => json!({ "ok": false, "error": format!("File not found: {}", resolved.display()) }),
                        Err(e) => json!({ "ok": false, "error": e }),
                    }
                } else if tname == "use_skill" {
                    execute_use_skill(&parsed_args, &workdir)
                } else if tname == "ask_user" {
                    let question = parsed_args.get("question").and_then(|v| v.as_str()).unwrap_or("请选择下一步操作");
                    let options = parsed_args.get("options").cloned().unwrap_or_else(|| json!([]));
                    let ask_id = format!("ask_{}_{}", step, call.id);
                    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
                    {
                        let mut pq = state.pending_questions.lock().await;
                        pq.insert(ask_id.clone(), tx);
                    }
                    let _ = app.emit("chat:ask_user", json!({
                        "ask_id": ask_id,
                        "call_id": call.id,
                        "question": question,
                        "options": options,
                    }));
                    let ans = rx.await.unwrap_or_else(|_| "User cancelled".into());
                    json!({ "ok": true, "answer": ans })
                } else if tname == "web_search" {
                    let query = parsed_args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    let max_r = parsed_args.get("max_results").and_then(|v| v.as_u64()).unwrap_or(6).clamp(1, 15) as usize;
                    run_web_search(query, max_r).await
                } else if tname == "subagent" {
                    let task = parsed_args.get("task").and_then(|v| v.as_str()).unwrap_or("");
                    let agent_name = parsed_args.get("agent").and_then(|v| v.as_str()).unwrap_or("");
                    run_subagent_task(state, &base_url, &model, &reasoning_effort, &workdir, task, agent_name).await
                } else if tname.starts_with("mcp__") {
                    let mut mcp = state.mcp.lock().await;
                    mcp.call_tool(&tname, &parsed_args).await
                } else if tname.starts_with("browser_") {
                    let mut raw_res = {
                        let mut br = state.browser.lock().await;
                        br.call(&tname, &parsed_args, &workdir)
                    };
                    if let Some(frame) = raw_res.get("frame").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                        let url = raw_res.pointer("/snapshot/url").or_else(|| raw_res.pointer("/audit/url")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let title = raw_res.pointer("/snapshot/title").or_else(|| raw_res.pointer("/audit/title")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let _ = app.emit("chat:browser_frame", json!({
                            "tool": tname,
                            "url": url,
                            "title": title,
                            "frame": frame,
                        }));
                    }
                    if let Some(obj) = raw_res.as_object_mut() {
                        obj.remove("frame");
                    }
                    raw_res
                } else if let Some(plugin_out) = execute_plugin_tool(&plugins_snapshot, &tname, &parsed_args, &workdir) {
                    plugin_out
                } else {
                    let mut jobs = state.bg_jobs.lock().await;
                    let out = execute_builtin_tool(&tname, &parsed_args, &PathBuf::from(&workdir), effective_allow_outside, &mut jobs).await;
                    if matches!(tname.as_str(), "write_file" | "edit_file") && out.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        let abs_path = out.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let rel_path = out.get("rel_path").and_then(|v| v.as_str()).unwrap_or(abs_path);
                        let p = PathBuf::from(abs_path);
                        let file_title = p.file_name().and_then(|s| s.to_str()).unwrap_or(rel_path).to_string();
                        let ext = p.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).unwrap_or_else(|| "file".into());
                        let add_l = out.get("added_lines").and_then(|v| v.as_u64()).unwrap_or(0);
                        let rem_l = out.get("removed_lines").and_then(|v| v.as_u64()).unwrap_or(0);
                        {
                            let mut sess = state.session.lock().await;
                            let entry = sess.session_changed_files.entry(abs_path.to_string()).or_insert((0, 0));
                            entry.0 += add_l;
                            entry.1 += rem_l;
                        }
                        let _ = app.emit("chat:preview", json!({
                            "rel_path": abs_path,
                            "abs_path": abs_path,
                            "title": file_title,
                            "ext": ext,
                            "size": out.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
                            "added_lines": add_l,
                            "removed_lines": rem_l,
                        }));
                    }
                    out
                };

                let _ = app.emit("chat:tool_result", json!({ "id": call.id, "name": tname, "result": tool_res }));
                let mut sess = state.session.lock().await;
                sess.messages.push(json!({
                    "role": "tool",
                    "tool_call_id": call.id,
                    "content": tool_res.to_string(),
                }));
            }
        }
        let _ = app.emit("chat:done", json!({
            "finish_reason": "max_steps",
            "elapsed_ms": turn_started.elapsed().as_millis() as u64,
        }));
        Ok(())
    }
    .await;

    let mut sess = state.session.lock().await;
    sess.busy = false;
    if result.is_err() {
        sess.messages.truncate(snapshot_len);
    }
    result
}
