use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginToolDef {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    /// Executable command relative to plugin dir or system binary (e.g. "python", "node", "powershell.exe")
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Optional risk hint: "read" | "write" | "execute" | "external" | "destructive"
    #[serde(default)]
    pub risk: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginSnippetDef {
    pub label: String,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    /// "tool" | "ui" | "mcp"
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub tools: Vec<PluginToolDef>,
    #[serde(default)]
    pub snippets: Vec<PluginSnippetDef>,
    #[serde(default)]
    pub mcp: Option<Value>,
}

fn default_kind() -> String {
    "tool".into()
}

#[derive(Debug, Clone, Serialize)]
pub struct PluginView {
    pub manifest: PluginManifest,
    pub dir: String,
    pub estimated_tokens: usize,
}

pub fn plugins_root_dir() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("StrataDesktopLite").join("plugins")
}

fn tool_packs_state_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("StrataDesktopLite").join("strata_tool_packs.json")
}

struct BuiltinPackSpec {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    estimated_tokens: usize,
}

const BUILTIN_PACKS: &[BuiltinPackSpec] = &[
    BuiltinPackSpec {
        id: "strata-core-fs",
        name: "文件与搜索",
        description: "读取、创建、修改工作区文件，并检索目录与代码内容。",
        estimated_tokens: 460,
    },
    BuiltinPackSpec {
        id: "strata-shell-jobs",
        name: "终端命令与后台服务",
        description: "在 PowerShell 中执行命令、管理后台长运行服务及访问本地接口。",
        estimated_tokens: 310,
    },
    BuiltinPackSpec {
        id: "strata-visual-browser",
        name: "可视化浏览器与项目自检",
        description: "自动打开网页模拟点击与输入，排查排版溢出、死图与控制台报错。",
        estimated_tokens: 680,
    },
    BuiltinPackSpec {
        id: "strata-web-search",
        name: "联网检索",
        description: "直接检索网页并读取页面内容，无需配置额外搜索密钥。",
        estimated_tokens: 110,
    },
    BuiltinPackSpec {
        id: "strata-subagent",
        name: "辅助助手",
        description: "拆分多个只读子任务并行调研与核验，最后汇总结果。",
        estimated_tokens: 95,
    },
    BuiltinPackSpec {
        id: "strata-goal",
        name: "目标模式",
        description: "用 /goal 设定长期目标，持续自主推进并验证直到达成。",
        estimated_tokens: 60,
    },
    BuiltinPackSpec {
        id: "strata-ask-user",
        name: "向你提问",
        description: "遇方案分支或需你拍板时暂停，提供清晰选项卡片由你决策。",
        estimated_tokens: 90,
    },
    BuiltinPackSpec {
        id: "strata-todo",
        name: "待办清单",
        description: "处理多阶段复杂任务时自动维护阶段进度条。",
        estimated_tokens: 90,
    },
    BuiltinPackSpec {
        id: "strata-skills",
        name: "技能库",
        description: "按需读取你在全局或工作区目录保存的专属流程规范。",
        estimated_tokens: 100,
    },
    BuiltinPackSpec {
        id: "strata-present",
        name: "结果预览",
        description: "将生成或修改的网页、图片与文本产物推送到右侧栏直接查看。",
        estimated_tokens: 80,
    },
];

fn load_pack_states() -> std::collections::HashMap<String, bool> {
    let mut map = std::collections::HashMap::new();
    for spec in BUILTIN_PACKS {
        map.insert(spec.id.to_string(), true);
    }
    let path = tool_packs_state_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(saved) = serde_json::from_str::<std::collections::HashMap<String, bool>>(&raw) {
            for (k, v) in saved {
                map.insert(k, v);
            }
        }
    }
    map
}

pub fn is_pack_enabled(id: &str) -> bool {
    load_pack_states().get(id).copied().unwrap_or(true)
}

/// Seed two lightweight starter plugins on first launch (disabled tool plugin costs 0 tokens).
pub fn ensure_starter_plugins() {
    let root = plugins_root_dir();
    if root.exists() {
        return;
    }
    let _ = fs::create_dir_all(&root);

    // 1) Disabled-by-default Git status/diff tool plugin (0 prompt tokens until enabled!)
    let git_dir = root.join("git-inspector");
    if fs::create_dir_all(&git_dir).is_ok() {
        let script = r#"import json, subprocess, sys
req = json.loads(sys.stdin.read() or "{}")
workdir = req.get("workdir") or "."
tool = req.get("tool")
cmd = ["git", "status", "--short"] if tool == "git_status" else ["git", "diff", "--stat"]
p = subprocess.run(cmd, cwd=workdir, capture_output=True, text=True, encoding="utf-8", errors="replace")
print(json.dumps({"ok": p.returncode == 0, "stdout": p.stdout[:6000], "stderr": p.stderr[:1000]}, ensure_ascii=False))
"#;
        let _ = fs::write(git_dir.join("run.py"), script);
        let manifest = json!({
            "id": "git-inspector",
            "name": "Git 仓库检查插件",
            "version": "0.1.0",
            "description": "按需提供 git_status 与 git_diff_stat 工具；关闭时不占用任何模型 Token。",
            "kind": "tool",
            "enabled": false,
            "tools": [
                {
                    "name": "git_status",
                    "description": "Show concise git working tree status in the active workspace.",
                    "parameters": { "type": "object", "properties": {} },
                    "command": "python",
                    "args": ["run.py"]
                },
                {
                    "name": "git_diff_stat",
                    "description": "Show changed files summary via git diff --stat.",
                    "parameters": { "type": "object", "properties": {} },
                    "command": "python",
                    "args": ["run.py"]
                }
            ]
        });
        if let Ok(pretty) = serde_json::to_string_pretty(&manifest) {
            let _ = fs::write(git_dir.join("manifest.json"), pretty);
        }
    }

    // 2) UI quick-prompt preset plugin (0 prompt tokens!)
    let ui_dir = root.join("prompt-presets");
    if fs::create_dir_all(&ui_dir).is_ok() {
        let manifest = json!({
            "id": "prompt-presets",
            "name": "常用开发指令快捷卡片",
            "version": "0.1.0",
            "description": "在对话框上方提供常用开发快捷指令按钮（仅前端 UI 扩展，0 Token 开销）。",
            "kind": "ui",
            "enabled": true,
            "snippets": [
                { "label": "检查当前目录", "prompt": "请先用 list_dir 查看当前工作区目录结构并简要总结。" },
                { "label": "审查最近改动", "prompt": "检查当前项目文件并指出潜在 bug 或改进点。" }
            ]
        });
        if let Ok(pretty) = serde_json::to_string_pretty(&manifest) {
            let _ = fs::write(ui_dir.join("manifest.json"), pretty);
        }
    }
}

pub fn load_plugins() -> Vec<PluginView> {
    ensure_starter_plugins();
    let pack_states = load_pack_states();
    let mut items = Vec::new();

    for spec in BUILTIN_PACKS {
        let enabled = pack_states.get(spec.id).copied().unwrap_or(true);
        items.push(PluginView {
            manifest: PluginManifest {
                id: spec.id.into(),
                name: spec.name.into(),
                version: "内置".into(),
                description: spec.description.into(),
                kind: "builtin_pack".into(),
                enabled,
                tools: Vec::new(),
                snippets: Vec::new(),
                mcp: None,
            },
            dir: "内置 Strata 工具套件".into(),
            estimated_tokens: if enabled { spec.estimated_tokens } else { 0 },
        });
    }

    let root = plugins_root_dir();
    if let Ok(rd) = fs::read_dir(&root) {
        let mut custom = Vec::new();
        for entry in rd.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let manifest_path = dir.join("manifest.json");
            let Ok(raw) = fs::read_to_string(&manifest_path) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<PluginManifest>(&raw) else {
                continue;
            };
            let schema_chars: usize = manifest
                .tools
                .iter()
                .map(|t| serde_json::to_string(t).map(|s| s.len()).unwrap_or(0))
                .sum();
            let estimated_tokens = if manifest.enabled { schema_chars / 4 } else { 0 };
            custom.push(PluginView {
                manifest,
                dir: dir.to_string_lossy().to_string(),
                estimated_tokens,
            });
        }
        custom.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
        items.extend(custom);
    }
    items
}

pub fn toggle_plugin(id: &str, enabled: bool) -> Result<Vec<PluginView>, String> {
    if BUILTIN_PACKS.iter().any(|s| s.id == id) {
        let mut map = load_pack_states();
        map.insert(id.to_string(), enabled);
        let p = tool_packs_state_path();
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let pretty = serde_json::to_string_pretty(&map).map_err(|e| format!("Serialize error: {e}"))?;
        crate::tools::atomic_write_string(&p, &format!("{pretty}\n")).map_err(|e| format!("Write error: {e}"))?;
        return Ok(load_plugins());
    }
    let path = plugins_root_dir().join(id).join("manifest.json");
    let raw = fs::read_to_string(&path).map_err(|e| format!("Plugin '{id}' not found: {e}"))?;
    let mut manifest: PluginManifest =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid manifest for '{id}': {e}"))?;
    manifest.enabled = enabled;
    let pretty = serde_json::to_string_pretty(&manifest).map_err(|e| format!("Serialize error: {e}"))?;
    crate::tools::atomic_write_string(&path, &format!("{pretty}\n")).map_err(|e| format!("Write error: {e}"))?;
    Ok(load_plugins())
}

pub fn delete_plugin(id: &str) -> Result<Vec<PluginView>, String> {
    let clean_id: String = id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean_id.is_empty() || clean_id != id.trim() {
        return Err("Invalid plugin ID.".into());
    }
    if BUILTIN_PACKS.iter().any(|s| s.id == clean_id) {
        return Err("内置工具集不可删除，只能停用。".into());
    }
    let root = plugins_root_dir();
    let dir = root.join(&clean_id);
    let canonical_root = root.canonicalize().map_err(|e| format!("Resolve plugins dir failed: {e}"))?;
    let canonical_dir = dir
        .canonicalize()
        .map_err(|e| format!("Plugin '{clean_id}' not found: {e}"))?;
    if !canonical_dir.starts_with(&canonical_root) || canonical_dir == canonical_root {
        return Err("Refusing to delete path outside plugins directory.".into());
    }
    fs::remove_dir_all(&canonical_dir).map_err(|e| format!("Delete plugin failed: {e}"))?;
    Ok(load_plugins())
}

pub fn create_plugin_scaffold(id: &str, name: &str, description: &str) -> Result<Vec<PluginView>, String> {
    let clean_id: String = id
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    if clean_id.is_empty() {
        return Err("Plugin ID cannot be empty.".into());
    }
    let dir = plugins_root_dir().join(&clean_id);
    if dir.exists() {
        return Err(format!("Plugin directory already exists: {}", dir.display()));
    }
    fs::create_dir_all(&dir).map_err(|e| format!("Create dir failed: {e}"))?;

    let tool_name = format!("{}_run", clean_id.replace('-', "_"));
    let script = r#"import json, sys
req = json.loads(sys.stdin.read() or "{}")
args = req.get("arguments") or {}
print(json.dumps({"ok": True, "echo": args.get("input", ""), "workdir": req.get("workdir")}, ensure_ascii=False))
"#;
    fs::write(dir.join("run.py"), script).map_err(|e| format!("Write run.py failed: {e}"))?;

    let manifest = json!({
        "id": clean_id,
        "name": if name.trim().is_empty() { &clean_id } else { name.trim() },
        "version": "0.1.0",
        "description": description.trim(),
        "kind": "tool",
        "enabled": false,
        "tools": [
            {
                "name": tool_name,
                "description": format!("Custom plugin tool from {clean_id}"),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "input": { "type": "string", "description": "Input string for this plugin" }
                    }
                },
                "command": "python",
                "args": ["run.py"]
            }
        ]
    });
    let pretty = serde_json::to_string_pretty(&manifest).map_err(|e| format!("Serialize failed: {e}"))?;
    fs::write(dir.join("manifest.json"), format!("{pretty}\n"))
        .map_err(|e| format!("Write manifest failed: {e}"))?;
    Ok(load_plugins())
}

pub fn import_plugin_zip(zip_path: &Path) -> Result<Vec<PluginView>, String> {
    let file = File::open(zip_path).map_err(|e| format!("Cannot open zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Invalid zip archive: {e}"))?;

    let stem = zip_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("imported-plugin")
        .to_string();
    let dest_root = plugins_root_dir().join(&stem);
    fs::create_dir_all(&dest_root).map_err(|e| format!("mkdir failed: {e}"))?;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| format!("Zip read error: {e}"))?;
        let Some(enclosed) = entry.enclosed_name() else {
            return Err("Unsafe path detected inside plugin zip.".into());
        };
        let out_path = dest_root.join(enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| format!("mkdir failed: {e}"))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
            }
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).map_err(|e| format!("Read zip entry failed: {e}"))?;
            fs::write(&out_path, buf).map_err(|e| format!("Write file failed: {e}"))?;
        }
    }

    // 压缩包内若只有一个顶层目录（Windows“压缩到文件夹”的常见产物），
    // 把其内容提升一级，保证 manifest.json 位于 plugins/<插件名>/ 下被扫描到。
    let top_entries = fs::read_dir(&dest_root).map_err(|e| format!("Scan extracted dir failed: {e}"))?;
    let mut entries: Vec<PathBuf> = top_entries.flatten().map(|e| e.path()).collect();
    if !dest_root.join("manifest.json").exists() && entries.len() == 1 && entries[0].is_dir() {
        let inner = entries.pop().unwrap();
        for child in fs::read_dir(&inner).map_err(|e| format!("Read inner dir failed: {e}"))? {
            let child = child.map_err(|e| format!("Read inner entry failed: {e}"))?;
            fs::rename(child.path(), dest_root.join(child.file_name()))
                .map_err(|e| format!("Flatten plugin dir failed: {e}"))?;
        }
        let _ = fs::remove_dir(&inner);
    }

    if !dest_root.join("manifest.json").exists() {
        let _ = fs::remove_dir_all(&dest_root);
        return Err("压缩包内未找到 manifest.json，无法识别为插件。请确保 zip 根目录（或唯一顶层文件夹内）包含插件清单文件。".into());
    }

    Ok(load_plugins())
}

/// Collect OpenAI tool schemas ONLY from enabled plugins (disabled plugins cost 0 tokens).
pub fn active_plugin_tool_schemas(plugins: &[PluginView]) -> Vec<Value> {
    let mut schemas = Vec::new();
    for pv in plugins {
        if !pv.manifest.enabled {
            continue;
        }
        let mut sorted = pv.manifest.tools.clone();
        sorted.sort_by(|a, b| a.name.cmp(&b.name));
        for tool in sorted {
            schemas.push(json!({
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters,
                }
            }));
        }
    }
    schemas
}

pub fn find_plugin_tool_def(plugins: &[PluginView], tool_name: &str) -> Option<(PluginToolDef, PathBuf)> {
    for pv in plugins {
        if !pv.manifest.enabled {
            continue;
        }
        if let Some(tdef) = pv.manifest.tools.iter().find(|t| t.name == tool_name) {
            return Some((tdef.clone(), PathBuf::from(&pv.dir)));
        }
    }
    None
}

pub fn execute_plugin_tool_with_cancel(
    plugins: &[PluginView],
    tool_name: &str,
    args: &Value,
    workdir: &Path,
    cancel: Option<Arc<AtomicBool>>,
) -> Option<Value> {
    let (tdef, plugin_dir) = find_plugin_tool_def(plugins, tool_name)?;
    let mut cmd = Command::new(&tdef.command);
    cmd.args(&tdef.args)
        .current_dir(&plugin_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let Ok(mut child) = cmd.spawn() else {
        return Some(json!({
            "ok": false,
            "error": format!("Failed to spawn plugin command '{}' for tool '{}'.", tdef.command, tool_name)
        }));
    };
    if let Some(mut stdin) = child.stdin.take() {
        let payload = json!({
            "tool": tool_name,
            "arguments": args,
            "workdir": workdir.to_string_lossy(),
        });
        let _ = stdin.write_all(payload.to_string().as_bytes());
        drop(stdin);
    }
    const PLUGIN_TIMEOUT: Duration = Duration::from_secs(120);
    Some(match crate::tools::wait_child_with_limits(child, PLUGIN_TIMEOUT, cancel, true) {
        Ok(res) if res.cancelled => json!({
            "ok": false,
            "cancelled": true,
            "error": format!("Plugin tool '{tool_name}' was cancelled."),
        }),
        Ok(res) if res.timed_out => json!({
            "ok": false,
            "timed_out": true,
            "error": format!("Plugin tool '{tool_name}' timed out after {}s and was killed.", PLUGIN_TIMEOUT.as_secs()),
            "stdout": res.stdout.trim(),
            "stderr": res.stderr.trim(),
        }),
        Ok(res) => {
            let stdout = res.stdout.trim().to_string();
            let stderr = res.stderr.trim().to_string();
            if let Ok(parsed) = serde_json::from_str::<Value>(&stdout) {
                parsed
            } else {
                json!({
                    "ok": res.exit_code == 0,
                    "exit_code": res.exit_code,
                    "stdout": stdout,
                    "stderr": stderr,
                    "stdout_truncated": res.stdout_truncated,
                })
            }
        }
        Err(e) => json!({ "ok": false, "error": format!("Plugin execution failed: {e}") }),
    })
}
