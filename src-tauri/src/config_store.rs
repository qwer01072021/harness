use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Candidate directories where Personal engine launch JSON configs may live.
/// Falls back across LOCALAPPDATA / USERPROFILE / APPDATA so configs remain
/// visible even if a Windows installer launches the app with an incomplete env.
fn strata_install_dir_candidates() -> Vec<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        let key = p.to_string_lossy().to_ascii_lowercase();
        if !cands
            .iter()
            .any(|existing| existing.to_string_lossy().to_ascii_lowercase() == key)
        {
            cands.push(p);
        }
    };
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            push(PathBuf::from(trimmed).join("Personal").join("install"));
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            push(
                PathBuf::from(trimmed)
                    .join("AppData")
                    .join("Local")
                    .join("Personal")
                    .join("install"),
            );
        }
    }
    if let Ok(roaming) = std::env::var("APPDATA") {
        let trimmed = roaming.trim();
        if !trimmed.is_empty() {
            if let Some(app_data) = Path::new(trimmed).parent() {
                push(app_data.join("Local").join("Personal").join("install"));
            }
        }
    }
    if cands.is_empty() {
        cands.push(PathBuf::from("Personal").join("install"));
    }
    cands
}

/// Locate Personal engine's install directory where model launch JSON configs live.
pub fn strata_install_dir() -> PathBuf {
    let cands = strata_install_dir_candidates();
    cands
        .iter()
        .find(|p| p.is_dir())
        .cloned()
        .unwrap_or_else(|| cands[0].clone())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelProfileSummary {
    pub id: String,
    pub path: String,
    pub model_name: String,
    pub shape_title: String,
    pub arch: String,
    pub engine_kind: String,
    pub port: u16,
    pub log_path: String,
    pub knobs: EditableKnobs,
}

/// Detect whether a launch JSON targets PolyStrata (KVMem) or original Strata.
pub fn detect_engine_kind(root: &Value) -> &'static str {
    if let Some(kind) = root.get("engine_kind").and_then(|v| v.as_str()) {
        if kind.trim().eq_ignore_ascii_case("polystrata") {
            return "polystrata";
        }
        if kind.trim().eq_ignore_ascii_case("strata") {
            return "strata";
        }
    }
    if let Some(exe) = root.get("exe").and_then(|v| v.as_str()) {
        let lower = exe.to_ascii_lowercase();
        if lower.contains("strata-poly") || lower.contains("polystrata") {
            return "polystrata";
        }
    }
    if let Some(args) = root.get("args").and_then(|v| v.as_array()) {
        if has_flag(args, "--kvmem-budget") || has_flag(args, "--kvmem-gen-reserve") {
            return "polystrata";
        }
    }
    "strata"
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct EditableKnobs {
    // 1. Context, VRAM & Expert Cache
    pub kv: String,
    pub kv_grow: bool,
    pub kv_resident: Option<String>,
    pub expert_cache: String,
    pub expert_cache_per_layer: bool,
    pub prefill: String,
    pub max_context: String,
    pub conversation_cache_mib: String,
    pub conversation_cache_min_tokens: String,
    pub vram_reserve_mib: String,
    pub prompt_cache_spread: bool,
    pub vram_elastic: Option<bool>,

    // 2. Performance, Drafting & CPU
    pub drafting: String,
    pub mtp_enabled: bool,
    pub mtp_spec: String,
    pub spec_min_p: String,
    pub qwen4_mtp_path: String,
    pub batch_mtp: bool,
    pub dflash2_spec: String,
    pub dflash2_conf: String,
    pub dflash2_tap: String,
    pub dflash2_model: String,
    pub q4_loop: String,
    pub pool_affinity: String,
    pub host_core: String,

    // 3. Responses, Thinking & Sampling Defaults
    pub thinking: String,
    pub effort: String,
    pub effort_position: String,
    pub reasoning_budget_tokens: Option<u64>,
    pub fit_max_tokens: Option<bool>,
    pub anthropic_thinking: String,
    pub undeclared_tool_calls: String,
    pub sample_temperature: Option<f64>,
    pub sample_top_p: Option<f64>,
    pub sample_top_k: Option<u32>,
    pub sample_min_p: Option<f64>,
    pub sample_repetition_penalty: Option<f64>,
    pub sample_presence_penalty: Option<f64>,
    pub sample_frequency_penalty: Option<f64>,
    pub sample_seed: Option<i64>,

    // 4. Serving, Recovery & Tools
    pub port: u16,
    pub aliases: Vec<String>,
    pub parallel: Option<u32>,
    pub idle_unload_s: Option<u64>,
    pub lazy_load: bool,
    pub engine_silence_s: Option<u64>,
    pub api_monitor: Option<bool>,
    pub mcp_timeout_s: Option<u64>,
    pub mcp_max_rounds: Option<u32>,
    pub mcp_max_result_chars: Option<u64>,

    // 5. Env Switches (STRATA_* / KVMEM_*)
    pub env: BTreeMap<String, String>,

    // 6. PolyStrata (KVMem) Engine Fields
    pub engine_kind: String,
    pub kvmem_budget: String,
    pub kvmem_gen_reserve: String,
    pub kvmem_host_mib: String,
    pub kvmem_block_tokens: String,
    pub prompt_batch: String,
    pub poly_threads: String,
    pub expert_swaps: String,
    pub elastic_experts: bool,
    pub expert_profile: String,
    pub ram_experts_mib: String,
    pub poly_draft_mode: String,
    pub poly_window: String,
    pub dmtp_dir: String,
    pub dmtp_weights: String,
    pub dmtp_full_window: String,
    pub dmtp_conf_cut: String,
    pub tail_skip: String,
    pub defer_rank: String,
    pub kvmem_sessions: String,
    pub kvmem_history_reuse: bool,
    pub kvmem_sample_thinking: bool,
}

fn read_flag_value(args: &[Value], flag: &str) -> Option<String> {
    for (idx, item) in args.iter().enumerate() {
        if item.as_str() == Some(flag) {
            if let Some(val) = args.get(idx + 1).and_then(|v| v.as_str()) {
                return Some(val.to_string());
            }
        }
    }
    None
}

fn has_flag(args: &[Value], flag: &str) -> bool {
    args.iter().any(|v| v.as_str() == Some(flag))
}

fn set_flag_value(args: &mut Vec<Value>, flag: &str, value: &str) {
    for idx in 0..args.len() {
        if args[idx].as_str() == Some(flag) {
            if idx + 1 < args.len() {
                args[idx + 1] = json!(value);
            } else {
                args.push(json!(value));
            }
            return;
        }
    }
    args.push(json!(flag));
    args.push(json!(value));
}

fn set_bool_flag(args: &mut Vec<Value>, flag: &str, present: bool) {
    args.retain(|v| v.as_str() != Some(flag));
    if present {
        args.push(json!(flag));
    }
}

fn remove_flag_pair(args: &mut Vec<Value>, flag: &str) {
    let mut out = Vec::with_capacity(args.len());
    let mut skip_next = false;
    for item in args.iter() {
        if skip_next {
            skip_next = false;
            continue;
        }
        if item.as_str() == Some(flag) {
            skip_next = true;
            continue;
        }
        out.push(item.clone());
    }
    *args = out;
}

fn set_optional_flag_value(args: &mut Vec<Value>, flag: &str, val: &str) {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        remove_flag_pair(args, flag);
    } else {
        set_flag_value(args, flag, trimmed);
    }
}

fn set_optional_obj_string(obj: &mut Map<String, Value>, key: &str, val: &str) {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        obj.remove(key);
    } else {
        obj.insert(key.to_string(), json!(trimmed));
    }
}

fn set_optional_obj_u64(obj: &mut Map<String, Value>, key: &str, val: Option<u64>) {
    match val {
        Some(n) => {
            obj.insert(key.to_string(), json!(n));
        }
        None => {
            obj.remove(key);
        }
    }
}

fn set_optional_obj_bool(obj: &mut Map<String, Value>, key: &str, val: Option<bool>) {
    match val {
        Some(b) => {
            obj.insert(key.to_string(), json!(b));
        }
        None => {
            obj.remove(key);
        }
    }
}

fn read_opt_f64(obj: Option<&Map<String, Value>>, key: &str) -> Option<f64> {
    obj.and_then(|m| m.get(key)).and_then(|v| v.as_f64())
}

fn read_opt_u64(root: &Value, key: &str) -> Option<u64> {
    root.get(key).and_then(|v| v.as_u64())
}

fn read_opt_u32(root: &Value, key: &str) -> Option<u32> {
    root.get(key)
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())
}

pub fn extract_knobs(root: &Value) -> EditableKnobs {
    let args = root.get("args").and_then(|v| v.as_array()).map(|v| v.as_slice()).unwrap_or(&[]);
    let user_args = root.get("user_args").and_then(|v| v.as_array()).map(|v| v.as_slice()).unwrap_or(&[]);
    let sampling = root.get("sampling").and_then(|v| v.as_object());
    let engine_kind = detect_engine_kind(root).to_string();
    let is_poly = engine_kind == "polystrata";

    let mut env_map = BTreeMap::new();
    if let Some(env_obj) = root.get("env").and_then(|v| v.as_object()) {
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                env_map.insert(k.clone(), s.to_string());
            } else if let Some(n) = v.as_i64() {
                env_map.insert(k.clone(), n.to_string());
            } else if let Some(b) = v.as_bool() {
                env_map.insert(k.clone(), if b { "1" } else { "0" }.to_string());
            }
        }
    }

    let aliases = match root.get("aliases") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::String(s)) => s
            .split(',')
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect(),
        _ => Vec::new(),
    };

    let mtp_enabled = root.get("mtp").and_then(|v| v.as_bool()).unwrap_or(false)
        || matches!(root.get("drafting").and_then(|v| v.as_str()), Some("mtp" | "auto" | "dflash2"));

    let drafting = root
        .get("drafting")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| if mtp_enabled { "mtp".into() } else { "off".into() });

    let mtp_spec = root
        .get("qwen4_mtp_spec")
        .and_then(|v| v.as_u64())
        .map(|n| n.to_string())
        .unwrap_or_default();

    let qwen4_mtp_path = root
        .get("qwen4_mtp")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let dflash2_spec = read_flag_value(user_args, "--spec")
        .or_else(|| {
            if drafting == "dflash2" {
                read_flag_value(args, "--spec")
            } else {
                None
            }
        })
        .unwrap_or_default();
    let dflash2_conf = read_flag_value(user_args, "--draft-conf")
        .or_else(|| read_flag_value(args, "--draft-conf"))
        .unwrap_or_default();
    let dflash2_tap = read_flag_value(user_args, "--draft-tap")
        .or_else(|| read_flag_value(args, "--draft-tap"))
        .or_else(|| root.get("draft_tap").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    let dflash2_model = read_flag_value(user_args, "--draft-model")
        .or_else(|| read_flag_value(args, "--draft-model"))
        .or_else(|| root.get("draft_model").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();

    let dmtp_dir = read_flag_value(args, "--dmtp")
        .or_else(|| root.get("kvmem_dmtp_dir").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    let dmtp_weights = read_flag_value(args, "--dmtp-weights")
        .or_else(|| root.get("kvmem_dmtp_weights").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_else(|| "q8".into());
    let poly_draft_mode = if has_flag(args, "--dmtp") || root.get("kvmem_dmtp").and_then(|v| v.as_bool()) == Some(true) {
        "dmtp".to_string()
    } else if has_flag(args, "--kvmem-mtp") {
        "mtp".to_string()
    } else {
        "off".to_string()
    };

    EditableKnobs {
        kv: read_flag_value(args, "--kv").unwrap_or_else(|| if is_poly { "q8_0".into() } else { "q4_0".into() }),
        kv_grow: has_flag(args, "--kv-grow"),
        kv_resident: read_flag_value(args, "--kv-resident"),
        expert_cache: read_flag_value(args, "--expert-cache").unwrap_or_else(|| "960".into()),
        expert_cache_per_layer: has_flag(args, "--expert-cache-per-layer"),
        prefill: read_flag_value(args, "--prefill").unwrap_or_else(|| "2048".into()),
        max_context: read_flag_value(args, "--max-context").unwrap_or_else(|| if is_poly { "393216".into() } else { "262144".into() }),
        conversation_cache_mib: read_flag_value(args, "--conversation-cache-mib")
            .unwrap_or_else(|| "4096".into()),
        conversation_cache_min_tokens: read_flag_value(args, "--conversation-cache-min-tokens")
            .unwrap_or_default(),
        vram_reserve_mib: read_flag_value(args, "--vram-reserve-mib")
            .or_else(|| read_opt_u64(root, "vram_reserve_mib").map(|n| n.to_string()))
            .unwrap_or_default(),
        prompt_cache_spread: root
            .get("prompt_cache_spread")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| has_flag(args, "--prompt-cache-spread")),
        vram_elastic: root.get("vram_elastic").and_then(|v| v.as_bool()),

        drafting,
        mtp_enabled,
        mtp_spec,
        spec_min_p: read_flag_value(args, "--spec-min-p").unwrap_or_default(),
        qwen4_mtp_path,
        batch_mtp: root.get("batchMtp").and_then(|v| v.as_bool()).unwrap_or(false),
        dflash2_spec,
        dflash2_conf,
        dflash2_tap,
        dflash2_model,
        q4_loop: root
            .get("q4_loop")
            .and_then(|v| v.as_str())
            .unwrap_or("off")
            .to_string(),
        pool_affinity: read_flag_value(args, "--pool-affinity").unwrap_or_else(|| "p-cores".into()),
        host_core: read_flag_value(args, "--host-core").unwrap_or_else(|| "last".into()),

        thinking: root
            .get("thinking")
            .and_then(|v| v.as_str())
            .unwrap_or("on")
            .to_string(),
        effort: root
            .get("effort")
            .and_then(|v| v.as_str())
            .unwrap_or("high")
            .to_string(),
        effort_position: root
            .get("effort_position")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        reasoning_budget_tokens: read_opt_u64(root, "reasoning_budget_tokens"),
        fit_max_tokens: root.get("fit_max_tokens").and_then(|v| v.as_bool()),
        anthropic_thinking: root
            .get("anthropic_thinking")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        undeclared_tool_calls: root
            .get("undeclared_tool_calls")
            .and_then(|v| v.as_str())
            .unwrap_or("call")
            .to_string(),
        sample_temperature: read_opt_f64(sampling, "temperature"),
        sample_top_p: read_opt_f64(sampling, "top_p"),
        sample_top_k: sampling
            .and_then(|m| m.get("top_k"))
            .and_then(|v| v.as_u64())
            .and_then(|n| u32::try_from(n).ok()),
        sample_min_p: read_opt_f64(sampling, "min_p"),
        sample_repetition_penalty: read_opt_f64(sampling, "repetition_penalty"),
        sample_presence_penalty: read_opt_f64(sampling, "presence_penalty"),
        sample_frequency_penalty: read_opt_f64(sampling, "frequency_penalty"),
        sample_seed: sampling.and_then(|m| m.get("seed")).and_then(|v| v.as_i64()),

        port: root
            .get("port")
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok())
            .unwrap_or(8080),
        aliases,
        parallel: read_opt_u32(root, "parallel"),
        idle_unload_s: read_opt_u64(root, "idle_unload_s"),
        lazy_load: root.get("lazy_load").and_then(|v| v.as_bool()).unwrap_or(false),
        engine_silence_s: read_opt_u64(root, "engine_silence_s"),
        api_monitor: root.get("api_monitor").and_then(|v| v.as_bool()),
        mcp_timeout_s: read_opt_u64(root, "mcp_timeout_s"),
        mcp_max_rounds: read_opt_u32(root, "mcp_max_rounds"),
        mcp_max_result_chars: read_opt_u64(root, "mcp_max_result_chars"),

        env: env_map,

        engine_kind,
        kvmem_budget: read_flag_value(args, "--kvmem-budget").unwrap_or_else(|| "16384".into()),
        kvmem_gen_reserve: read_flag_value(args, "--kvmem-gen-reserve").unwrap_or_else(|| "2048".into()),
        kvmem_host_mib: read_flag_value(args, "--kvmem-host-mib").unwrap_or_else(|| "12288".into()),
        kvmem_block_tokens: read_flag_value(args, "--kvmem-block-tokens").unwrap_or_else(|| "32".into()),
        prompt_batch: read_flag_value(args, "--prompt-batch").unwrap_or_else(|| "512".into()),
        poly_threads: read_flag_value(args, "--threads").unwrap_or_default(),
        expert_swaps: read_flag_value(args, "--expert-swaps").unwrap_or_default(),
        elastic_experts: has_flag(args, "--elastic-experts"),
        expert_profile: read_flag_value(args, "--expert-profile").unwrap_or_default(),
        ram_experts_mib: read_flag_value(args, "--ram-experts-mib").unwrap_or_else(|| "-1".into()),
        poly_draft_mode,
        poly_window: read_flag_value(args, "--window").unwrap_or_else(|| "2".into()),
        dmtp_dir,
        dmtp_weights,
        dmtp_full_window: read_flag_value(args, "--dmtp-full-window").unwrap_or_default(),
        dmtp_conf_cut: read_flag_value(args, "--dmtp-conf-cut").unwrap_or_default(),
        tail_skip: read_flag_value(args, "--tail-skip").unwrap_or_default(),
        defer_rank: read_flag_value(args, "--defer-rank").unwrap_or_default(),
        kvmem_sessions: read_flag_value(args, "--kvmem-sessions").unwrap_or_else(|| "4".into()),
        kvmem_history_reuse: if is_poly { has_flag(args, "--kvmem-history-reuse") } else { false },
        kvmem_sample_thinking: if is_poly { has_flag(args, "--kvmem-sample-thinking") } else { false },
    }
}

fn summarize_config(path: &Path, root: &Value) -> ModelProfileSummary {
    let id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("model")
        .to_string();
    let model_name = root
        .get("model_name")
        .and_then(|v| v.as_str())
        .unwrap_or(&id)
        .to_string();
    let shape_title = root
        .get("shape_title")
        .and_then(|v| v.as_str())
        .unwrap_or(&model_name)
        .to_string();
    let arch = root
        .get("arch")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let port = root
        .get("port")
        .and_then(|v| v.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(8080);
    let log_path = root
        .get("log")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let engine_kind = detect_engine_kind(root).to_string();

    ModelProfileSummary {
        id,
        path: path.to_string_lossy().to_string(),
        model_name,
        shape_title,
        arch,
        engine_kind,
        port,
        log_path,
        knobs: extract_knobs(root),
    }
}

/// Scan local Strata install JSON configs without ever modifying them.
pub fn scan_local_configs(extra_dir: Option<&Path>) -> Vec<ModelProfileSummary> {
    let mut dirs = strata_install_dir_candidates();
    if let Some(d) = extra_dir {
        if !dirs.iter().any(|p| p == d) {
            dirs.push(d.to_path_buf());
        }
    }

    let mut seen_files = std::collections::HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let key = path.to_string_lossy().to_ascii_lowercase();
            if !seen_files.insert(key) {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(root) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if root.get("args").and_then(|v| v.as_array()).is_none() {
                continue;
            }
            out.push(summarize_config(&path, &root));
        }
    }

    // Prefer custom config first so user's tuned config is default.
    out.sort_by(|a, b| {
        let a_custom = a.id.contains("custom");
        let b_custom = b.id.contains("custom");
        b_custom.cmp(&a_custom).then_with(|| a.id.cmp(&b.id))
    });
    out
}

fn ensure_valid_config_path(config_path: &Path) -> Result<(), String> {
    let ext_ok = config_path.extension().and_then(|s| s.to_str()) == Some("json");
    if !ext_ok || !config_path.is_file() {
        return Err(format!("无效的模型配置文件路径: {}", config_path.display()));
    }
    let install_dir = fs::canonicalize(strata_install_dir()).unwrap_or_else(|_| strata_install_dir());
    let cand = fs::canonicalize(config_path).unwrap_or_else(|_| config_path.to_path_buf());
    if !cand.starts_with(&install_dir) {
        return Err(format!(
            "安全限制：仅允许读写 Personal 模型配置目录中的文件 ({})",
            install_dir.display()
        ));
    }
    Ok(())
}

pub fn read_raw_config_file(config_path: &Path) -> Result<String, String> {
    ensure_valid_config_path(config_path)?;
    fs::read_to_string(config_path)
        .map_err(|e| format!("读取配置文件失败 {}: {e}", config_path.display()))
}

pub fn save_raw_config_file(config_path: &Path, raw_json: &str) -> Result<ModelProfileSummary, String> {
    ensure_valid_config_path(config_path)?;
    let parsed: Value = serde_json::from_str(raw_json)
        .map_err(|e| format!("JSON 语法错误，请检查括号/逗号/引号：{e}"))?;
    let Some(obj) = parsed.as_object() else {
        return Err("配置文件根节点必须是 JSON 对象 {...}".into());
    };
    if obj.get("args").and_then(|v| v.as_array()).is_none() {
        return Err("配置文件必须保留 \"args\" 参数数组字段。".into());
    }
    let bak = PathBuf::from(format!("{}.bak", config_path.display()));
    let _ = fs::copy(config_path, &bak);
    let pretty = serde_json::to_string_pretty(&parsed)
        .map_err(|e| format!("序列化 JSON 失败: {e}"))?;
    crate::tools::atomic_write_string(config_path, &format!("{pretty}\n"))
        .map_err(|e| format!("写入配置文件失败 {}: {e}", config_path.display()))?;
    Ok(summarize_config(config_path, &parsed))
}

fn set_opt_sampling_f64(sampling: &mut Map<String, Value>, key: &str, val: Option<f64>) {
    match val {
        Some(n) if n.is_finite() => {
            sampling.insert(key.to_string(), json!(n));
        }
        _ => {
            sampling.remove(key);
        }
    }
}

/// Explicitly save user-edited knobs into the target JSON file (only called on explicit Save).
pub fn save_knobs_to_config(config_path: &Path, knobs: &EditableKnobs) -> Result<ModelProfileSummary, String> {
    ensure_valid_config_path(config_path)?;
    let raw = fs::read_to_string(config_path)
        .map_err(|e| format!("Failed to read {}: {e}", config_path.display()))?;
    let mut root: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in {}: {e}", config_path.display()))?;

    let is_poly = detect_engine_kind(&root) == "polystrata";
    let mut args = root
        .get("args")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut user_args = root
        .get("user_args")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    if is_poly {
        let poly_kv = match knobs.kv.trim() {
            "f16" | "q8_0" | "int8" | "int8k" | "fp8" => knobs.kv.trim(),
            _ => "q8_0",
        };
        set_flag_value(&mut args, "--kv", poly_kv);
        set_optional_flag_value(&mut args, "--max-context", &knobs.max_context);
        set_optional_flag_value(&mut args, "--prompt-batch", &knobs.prompt_batch);
        set_optional_flag_value(&mut args, "--kvmem-budget", &knobs.kvmem_budget);
        set_optional_flag_value(&mut args, "--kvmem-gen-reserve", &knobs.kvmem_gen_reserve);
        let blk = if knobs.kvmem_block_tokens.trim() == "64" { "64" } else { "32" };
        set_flag_value(&mut args, "--kvmem-block-tokens", blk);
        set_optional_flag_value(&mut args, "--kvmem-host-mib", &knobs.kvmem_host_mib);
        set_optional_flag_value(&mut args, "--vram-reserve-mib", &knobs.vram_reserve_mib);
        set_optional_flag_value(&mut args, "--ram-experts-mib", &knobs.ram_experts_mib);
        set_optional_flag_value(&mut args, "--threads", &knobs.poly_threads);
        set_optional_flag_value(&mut args, "--expert-swaps", &knobs.expert_swaps);
        set_bool_flag(&mut args, "--elastic-experts", knobs.elastic_experts);
        set_optional_flag_value(&mut args, "--expert-profile", &knobs.expert_profile);
        set_optional_flag_value(&mut args, "--kvmem-sessions", &knobs.kvmem_sessions);
        set_bool_flag(&mut args, "--kvmem-history-reuse", knobs.kvmem_history_reuse);
        set_bool_flag(&mut args, "--kvmem-sample-thinking", knobs.kvmem_sample_thinking);

        let ts = knobs.tail_skip.trim();
        if ts.is_empty() || ts == "0" {
            remove_flag_pair(&mut args, "--tail-skip");
        } else {
            set_flag_value(&mut args, "--tail-skip", ts);
        }
        set_optional_flag_value(&mut args, "--defer-rank", &knobs.defer_rank);

        let p_mode = knobs.poly_draft_mode.trim();
        let parsed_win = knobs.poly_window.trim().parse::<u64>().unwrap_or(2);
        match p_mode {
            "dmtp" => {
                let win = parsed_win.clamp(2, 8);
                set_bool_flag(&mut args, "--kvmem-mtp", true);
                set_flag_value(&mut args, "--window", &win.to_string());
                set_optional_flag_value(&mut args, "--dmtp", &knobs.dmtp_dir);
                let wt = knobs.dmtp_weights.trim();
                let wt_eff = if wt.is_empty() { "q8" } else { wt };
                set_flag_value(&mut args, "--dmtp-weights", wt_eff);
                set_optional_flag_value(&mut args, "--dmtp-full-window", &knobs.dmtp_full_window);
                set_optional_flag_value(&mut args, "--dmtp-conf-cut", &knobs.dmtp_conf_cut);
            }
            "off" => {
                set_bool_flag(&mut args, "--kvmem-mtp", false);
                set_flag_value(&mut args, "--window", "1");
                for f in ["--dmtp", "--dmtp-weights", "--dmtp-full-window", "--dmtp-conf-cut"] {
                    remove_flag_pair(&mut args, f);
                }
            }
            _ => {
                let win = parsed_win.clamp(2, 4);
                set_bool_flag(&mut args, "--kvmem-mtp", true);
                set_flag_value(&mut args, "--window", &win.to_string());
                for f in ["--dmtp", "--dmtp-weights", "--dmtp-full-window", "--dmtp-conf-cut"] {
                    remove_flag_pair(&mut args, f);
                }
            }
        }
    } else {
        for arr in [&mut args, &mut user_args] {
            set_flag_value(arr, "--kv", &knobs.kv);
            set_bool_flag(arr, "--kv-grow", knobs.kv_grow);
            set_flag_value(arr, "--expert-cache", &knobs.expert_cache);
            set_bool_flag(arr, "--expert-cache-per-layer", knobs.expert_cache_per_layer);
            set_flag_value(arr, "--prefill", &knobs.prefill);
            set_flag_value(arr, "--max-context", &knobs.max_context);
            set_flag_value(arr, "--conversation-cache-mib", &knobs.conversation_cache_mib);
            set_optional_flag_value(arr, "--conversation-cache-min-tokens", &knobs.conversation_cache_min_tokens);
            set_optional_flag_value(arr, "--vram-reserve-mib", &knobs.vram_reserve_mib);
            set_flag_value(arr, "--pool-affinity", &knobs.pool_affinity);
            set_optional_flag_value(arr, "--host-core", &knobs.host_core);
        }

        if let Some(res_val) = knobs.kv_resident.as_deref().filter(|s| !s.trim().is_empty()) {
            set_flag_value(&mut args, "--kv-resident", res_val.trim());
            set_flag_value(&mut user_args, "--kv-resident", res_val.trim());
        } else {
            remove_flag_pair(&mut args, "--kv-resident");
            remove_flag_pair(&mut user_args, "--kv-resident");
        }

        set_bool_flag(&mut args, "--prompt-cache-spread", knobs.prompt_cache_spread);
        set_bool_flag(&mut user_args, "--prompt-cache-spread", knobs.prompt_cache_spread);
    }

    let obj = root
        .as_object_mut()
        .ok_or_else(|| "Config root must be a JSON object".to_string())?;

    if knobs.port > 0 {
        obj.insert("port".into(), json!(knobs.port));
    }

    if is_poly {
        obj.insert("engine_kind".into(), json!("polystrata"));
        let p_mode = knobs.poly_draft_mode.trim();
        let parsed_win = knobs.poly_window.trim().parse::<u64>().unwrap_or(2);
        match p_mode {
            "dmtp" => {
                let win = parsed_win.clamp(2, 8);
                obj.insert("kvmem_dmtp".into(), json!(true));
                obj.insert("kvmem_mtp_drafts_max".into(), json!(win.saturating_sub(1)));
                if !knobs.dmtp_dir.trim().is_empty() {
                    obj.insert("kvmem_dmtp_dir".into(), json!(knobs.dmtp_dir.trim()));
                }
                let wt = knobs.dmtp_weights.trim();
                obj.insert("kvmem_dmtp_weights".into(), json!(if wt.is_empty() { "q8" } else { wt }));
            }
            "off" => {
                obj.insert("kvmem_dmtp".into(), json!(false));
                obj.insert("kvmem_mtp_drafts_max".into(), json!(0));
                obj.remove("kvmem_dmtp_dir");
                obj.remove("kvmem_dmtp_weights");
            }
            _ => {
                let win = parsed_win.clamp(2, 4);
                obj.insert("kvmem_dmtp".into(), json!(false));
                obj.insert("kvmem_mtp_drafts_max".into(), json!(win.saturating_sub(1)));
                obj.remove("kvmem_dmtp_dir");
                obj.remove("kvmem_dmtp_weights");
            }
        }
        if let Ok(vr) = knobs.vram_reserve_mib.trim().parse::<u64>() {
            obj.insert("kvmem_vram_reserve_mib".into(), json!(vr));
        }
    } else {
        let draft_choice = knobs.drafting.trim();
        let effective_mtp = if !draft_choice.is_empty() {
            draft_choice != "off"
        } else {
            knobs.mtp_enabled
        };
        if effective_mtp {
            let eff_draft = if draft_choice.is_empty() { "mtp" } else { draft_choice };
            obj.insert("drafting".into(), json!(eff_draft));
            obj.insert("mtp".into(), json!(true));
            if obj.contains_key("qwen4_mtp_mode") || obj.get("arch").and_then(|v| v.as_str()).unwrap_or("").contains("qwen4") {
                obj.insert("qwen4_mtp_mode".into(), json!("on"));
            }
            if let Ok(spec_num) = knobs.mtp_spec.trim().parse::<u64>() {
                if spec_num > 0 {
                    obj.insert("qwen4_mtp_spec".into(), json!(spec_num));
                }
            }
            if !knobs.qwen4_mtp_path.trim().is_empty() {
                obj.insert("qwen4_mtp".into(), json!(knobs.qwen4_mtp_path.trim()));
            } else if eff_draft == "mtp" && obj.contains_key("qwen4_mtp") {
                // Only remove qwen4_mtp when user explicitly cleared it in MTP mode;
                // preserve it across temporary switches to DFlash2 / Auto.
                obj.remove("qwen4_mtp");
            }
            if eff_draft == "dflash2" || eff_draft == "auto" {
                for arr in [&mut args, &mut user_args] {
                    set_optional_flag_value(arr, "--spec", &knobs.dflash2_spec);
                    set_optional_flag_value(arr, "--draft-conf", &knobs.dflash2_conf);
                    set_optional_flag_value(arr, "--draft-tap", &knobs.dflash2_tap);
                    set_optional_flag_value(arr, "--draft-model", &knobs.dflash2_model);
                    if eff_draft == "dflash2" {
                        remove_flag_pair(arr, "--spec-min-p");
                    } else {
                        set_optional_flag_value(arr, "--spec-min-p", &knobs.spec_min_p);
                    }
                }
            } else {
                for arr in [&mut args, &mut user_args] {
                    remove_flag_pair(arr, "--spec");
                    remove_flag_pair(arr, "--draft-conf");
                    remove_flag_pair(arr, "--draft-tap");
                    remove_flag_pair(arr, "--draft-model");
                    set_optional_flag_value(arr, "--spec-min-p", &knobs.spec_min_p);
                }
            }
        } else {
            obj.insert("drafting".into(), json!("off"));
            obj.insert("mtp".into(), json!(false));
            if obj.contains_key("qwen4_mtp_mode") {
                obj.insert("qwen4_mtp_mode".into(), json!("off"));
            }
            for arr in [&mut args, &mut user_args] {
                remove_flag_pair(arr, "--spec");
                remove_flag_pair(arr, "--spec-min-p");
                remove_flag_pair(arr, "--draft-conf");
                remove_flag_pair(arr, "--draft-tap");
                remove_flag_pair(arr, "--draft-model");
            }
        }

        if knobs.batch_mtp {
            obj.insert("batchMtp".into(), json!(true));
        } else {
            obj.remove("batchMtp");
        }
        if knobs.q4_loop == "on" || knobs.q4_loop == "off" {
            if obj.contains_key("q4_loop") || knobs.q4_loop == "on" {
                obj.insert("q4_loop".into(), json!(knobs.q4_loop));
            }
        }

        obj.insert("prompt_cache_spread".into(), json!(knobs.prompt_cache_spread));
        set_optional_obj_bool(obj, "vram_elastic", knobs.vram_elastic);
        if !knobs.vram_reserve_mib.trim().is_empty() {
            if let Ok(vr) = knobs.vram_reserve_mib.trim().parse::<u64>() {
                obj.insert("vram_reserve_mib".into(), json!(vr));
            }
        } else {
            obj.remove("vram_reserve_mib");
        }
    }

    let eff_effort = knobs.effort.trim();
    let eff_thinking = if eff_effort == "off" {
        "off"
    } else if knobs.thinking.trim() == "off" && !eff_effort.is_empty() {
        "on"
    } else {
        knobs.thinking.trim()
    };
    set_optional_obj_string(obj, "thinking", eff_thinking);
    set_optional_obj_string(obj, "effort", if eff_thinking == "off" { "off" } else { eff_effort });
    set_optional_obj_string(obj, "effort_position", &knobs.effort_position);
    set_optional_obj_u64(obj, "reasoning_budget_tokens", knobs.reasoning_budget_tokens);
    set_optional_obj_bool(obj, "fit_max_tokens", knobs.fit_max_tokens);
    set_optional_obj_string(obj, "anthropic_thinking", &knobs.anthropic_thinking);

    obj.insert(
        "undeclared_tool_calls".into(),
        json!(if knobs.undeclared_tool_calls == "text" { "text" } else { "call" }),
    );

    if knobs.aliases.is_empty() {
        obj.remove("aliases");
    } else {
        obj.insert("aliases".into(), json!(knobs.aliases));
    }
    set_optional_obj_u64(obj, "parallel", knobs.parallel.map(u64::from));
    set_optional_obj_u64(obj, "idle_unload_s", knobs.idle_unload_s);
    if knobs.lazy_load {
        obj.insert("lazy_load".into(), json!(true));
    } else {
        obj.remove("lazy_load");
    }
    set_optional_obj_u64(obj, "engine_silence_s", knobs.engine_silence_s);
    set_optional_obj_bool(obj, "api_monitor", knobs.api_monitor);
    set_optional_obj_u64(obj, "mcp_timeout_s", knobs.mcp_timeout_s);
    set_optional_obj_u64(obj, "mcp_max_rounds", knobs.mcp_max_rounds.map(u64::from));
    set_optional_obj_u64(obj, "mcp_max_result_chars", knobs.mcp_max_result_chars);

    // Update sampling block preserving unknown keys
    let mut sampling = obj
        .get("sampling")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    set_opt_sampling_f64(&mut sampling, "temperature", knobs.sample_temperature);
    set_opt_sampling_f64(&mut sampling, "top_p", knobs.sample_top_p);
    match knobs.sample_top_k {
        Some(k) if k > 0 => {
            sampling.insert("top_k".into(), json!(k));
        }
        _ => {
            sampling.remove("top_k");
        }
    }
    set_opt_sampling_f64(&mut sampling, "min_p", knobs.sample_min_p);
    set_opt_sampling_f64(&mut sampling, "repetition_penalty", knobs.sample_repetition_penalty);
    set_opt_sampling_f64(&mut sampling, "presence_penalty", knobs.sample_presence_penalty);
    set_opt_sampling_f64(&mut sampling, "frequency_penalty", knobs.sample_frequency_penalty);
    match knobs.sample_seed {
        Some(seed) => {
            sampling.insert("seed".into(), json!(seed));
        }
        None => {
            sampling.remove("seed");
        }
    }
    obj.insert("sampling".into(), Value::Object(sampling));

    // Update env map cleanly
    let mut env_obj = Map::new();
    for (k, v) in &knobs.env {
        let key = k.trim();
        if !key.is_empty() {
            env_obj.insert(key.to_string(), json!(v.trim()));
        }
    }
    obj.insert("env".into(), Value::Object(env_obj));

    if is_poly {
        obj.insert("args".into(), Value::Array(args));
    } else {
        obj.insert("args".into(), Value::Array(args.clone()));
        obj.insert("user_args".into(), Value::Array(user_args));
        obj.insert("args_written".into(), Value::Array(args));
    }

    let bak = PathBuf::from(format!("{}.bak", config_path.display()));
    let _ = fs::copy(config_path, &bak);

    let pretty = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    crate::tools::atomic_write_string(config_path, &format!("{pretty}\n"))
        .map_err(|e| format!("Failed to write {}: {e}", config_path.display()))?;

    Ok(summarize_config(config_path, &root))
}
