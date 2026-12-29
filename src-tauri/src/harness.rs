//! Read-only discovery layer for local instruction files, skills, commands, and
//! named agents under the workspace and user configuration directories.
//!
//! Nothing in this module executes project files or third-party plugin code.
//! It only discovers Markdown instructions, skills, commands and named agents,
//! then exposes them to the prompt/tool loop.

use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize, Default)]
pub struct HarnessSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub path: String,
    pub source: String,
}

#[derive(Clone, Serialize, Default)]
pub struct HarnessCommand {
    pub name: String,
    pub description: String,
    pub template: String,
    pub agent: String,
    pub path: String,
    pub source: String,
}

#[derive(Clone, Serialize, Default)]
pub struct HarnessAgent {
    pub name: String,
    pub description: String,
    pub mode: String,
    pub model: String,
    pub body: String,
    pub path: String,
    pub source: String,
}

#[derive(Clone, Serialize, Default)]
pub struct HarnessInfo {
    pub workdir: String,
    pub instruction_files: Vec<String>,
    pub config_files: Vec<String>,
    pub skills_dirs: Vec<String>,
    pub skills: Vec<HarnessSkill>,
    pub commands: Vec<HarnessCommand>,
    pub agents: Vec<HarnessAgent>,
    pub warnings: Vec<String>,
}

fn home_dir() -> PathBuf {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn appdata_dir() -> PathBuf {
    std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| home_dir().join("AppData").join("Roaming"))
}

fn opencode_dir() -> PathBuf {
    home_dir().join(".config").join("opencode")
}

fn claude_dir() -> PathBuf {
    home_dir().join(".claude")
}

fn codex_dir() -> PathBuf {
    home_dir().join(".codex")
}

fn gemini_dir() -> PathBuf {
    home_dir().join(".gemini").join("config")
}

fn app_data_dir() -> PathBuf {
    appdata_dir().join("PersonalHarness")
}

fn clean_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn source_label(path: &Path) -> &'static str {
    let low = path.to_string_lossy().to_ascii_lowercase();
    if low.contains(".opencode") || low.contains("\\opencode\\") || low.contains("/opencode/") {
        "OpenCode"
    } else if low.contains(".claude") || low.contains("\\claude\\") || low.contains("/claude/") {
        "Claude Code"
    } else if low.contains(".codex") || low.contains("\\codex\\") || low.contains("/codex/") {
        "Codex"
    } else if low.contains(".gemini") || low.contains("antigravity") || low.contains("\\gemini\\") {
        "Gemini"
    } else {
        "Personal Harness"
    }
}

fn read_text(path: &Path, max_chars: usize) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    Some(trimmed.chars().take(max_chars).collect())
}

fn unquote(value: &str) -> String {
    value
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim()
        .to_string()
}

/// Parse the small YAML subset used by SKILL.md / agent / command frontmatter.
/// Supports single-line values, quoted values and `>` / `|` folded blocks.
fn parse_frontmatter(raw: &str) -> (BTreeMap<String, String>, String) {
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let text = text.trim_start_matches(['\r', '\n']);
    if !text.starts_with("---") {
        return (BTreeMap::new(), raw.to_string());
    }
    let rest = &text[3..];
    let Some(end) = rest.find("\n---") else {
        return (BTreeMap::new(), raw.to_string());
    };
    let front = &rest[..end];
    let body = rest[end + 4..].trim_start_matches(['\r', '\n']).to_string();

    let mut map: BTreeMap<String, String> = BTreeMap::new();
    let mut active_key: Option<String> = None;
    for line in front.lines() {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indented = line.starts_with(' ') || line.starts_with('\t');
        if indented {
            if let Some(key) = active_key.clone() {
                let piece = line.trim();
                if !piece.is_empty() {
                    let entry = map.entry(key).or_default();
                    if !entry.is_empty() {
                        entry.push(' ');
                    }
                    entry.push_str(piece);
                }
            }
            continue;
        }
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim().to_ascii_lowercase();
            if key.is_empty() {
                continue;
            }
            let value = value.trim();
            let is_block = value.starts_with('>') || value.starts_with('|');
            if value.is_empty() || is_block {
                map.insert(key.clone(), String::new());
            } else {
                map.insert(key.clone(), unquote(value));
            }
            active_key = Some(key);
        }
    }
    (map, body)
}

fn first_heading(body: &str) -> String {
    for line in body.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        return line.trim_start_matches('#').trim().chars().take(180).collect();
    }
    String::new()
}

fn directory_entries(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    paths.sort();
    paths
}

fn collect_markdown(dir: &Path, base: &Path, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    if depth > 2 || !dir.is_dir() {
        return;
    }
    for path in directory_entries(dir) {
        if path.is_dir() {
            collect_markdown(&path, base, depth + 1, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("md") {
            let rel = path.strip_prefix(base).unwrap_or(&path);
            let name = rel
                .with_extension("")
                .to_string_lossy()
                .replace('\\', "/");
            if !name.is_empty() {
                out.push((name, path));
            }
        }
    }
}

fn plugin_skill_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let plugins = gemini_dir().join("plugins");
    for entry in directory_entries(&plugins) {
        if entry.is_dir() {
            let skills = entry.join("skills");
            if skills.is_dir() {
                dirs.push(skills);
            }
        }
    }
    dirs
}

fn skill_dirs(workdir: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![
        workdir.join(".strata").join("skills"),
        workdir.join(".opencode").join("skills"),
        workdir.join(".claude").join("skills"),
        workdir.join(".agents").join("skills"),
        workdir.join(".codex").join("skills"),
        workdir.join(".gemini").join("skills"),
        app_data_dir().join("skills"),
        opencode_dir().join("skills"),
        claude_dir().join("skills"),
        codex_dir().join("skills"),
        gemini_dir().join("skills"),
    ];
    dirs.extend(plugin_skill_dirs());
    let mut seen = BTreeSet::new();
    dirs.retain(|p| seen.insert(clean_path(p).to_ascii_lowercase()));
    dirs
}

pub fn load_skills(workdir: &Path) -> Vec<HarnessSkill> {
    let mut found: BTreeMap<String, HarnessSkill> = BTreeMap::new();
    for dir in skill_dirs(workdir) {
        for entry in directory_entries(&dir) {
            let skill_file = entry.join("SKILL.md");
            if !entry.is_dir() || !skill_file.is_file() {
                continue;
            }
            let id = entry
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            let Some(raw) = read_text(&skill_file, 64_000) else {
                continue;
            };
            let (fm, body) = parse_frontmatter(&raw);
            let title = fm
                .get("name")
                .filter(|s| !s.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| id.clone());
            let description = fm
                .get("description")
                .filter(|s| !s.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| first_heading(&body));
            found.entry(id.clone()).or_insert(HarnessSkill {
                id,
                name: title,
                description,
                path: clean_path(&skill_file),
                source: source_label(&dir).to_string(),
            });
        }
    }
    let mut out: Vec<HarnessSkill> = found.into_values().collect();
    out.sort_by(|a, b| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()));
    out
}

pub fn find_skill(workdir: &Path, id: &str) -> Option<(HarnessSkill, String)> {
    let target = id.trim();
    if target.is_empty() {
        return None;
    }
    let skills = load_skills(workdir);
    let skill = skills
        .iter()
        .find(|s| s.id.eq_ignore_ascii_case(target))
        .or_else(|| skills.iter().find(|s| s.name.eq_ignore_ascii_case(target)))?;
    let raw = read_text(Path::new(&skill.path), 128_000)?;
    Some((skill.clone(), raw))
}

fn command_dirs(workdir: &Path) -> Vec<PathBuf> {
    vec![
        workdir.join(".strata").join("commands"),
        workdir.join(".opencode").join("commands"),
        workdir.join(".claude").join("commands"),
        opencode_dir().join("commands"),
        claude_dir().join("commands"),
    ]
}

pub fn load_commands(workdir: &Path) -> Vec<HarnessCommand> {
    let mut found: BTreeMap<String, HarnessCommand> = BTreeMap::new();
    for dir in command_dirs(workdir) {
        if !dir.is_dir() {
            continue;
        }
        let mut files = Vec::new();
        collect_markdown(&dir, &dir, 0, &mut files);
        for (name, path) in files {
            let Some(raw) = read_text(&path, 128_000) else {
                continue;
            };
            let (fm, body) = parse_frontmatter(&raw);
            let description = fm
                .get("description")
                .filter(|s| !s.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| first_heading(&body));
            found.entry(name.clone()).or_insert(HarnessCommand {
                name,
                description,
                template: body.trim().to_string(),
                agent: fm.get("agent").cloned().unwrap_or_default(),
                path: clean_path(&path),
                source: source_label(&dir).to_string(),
            });
        }
    }
    let mut out: Vec<HarnessCommand> = found.into_values().collect();
    out.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
    out
}

pub fn personal_skills_dir() -> PathBuf {
    app_data_dir().join("skills")
}

pub fn personal_agents_dir() -> PathBuf {
    app_data_dir().join("agents")
}

/// Auto-create dedicated Personal Harness skills & agents directories on launch.
/// Never touches other harnesses' directories (e.g. ~/.claude, ~/.opencode).
pub fn ensure_personal_harness_dirs() {
    let skills = personal_skills_dir();
    if !skills.exists() && std::fs::create_dir_all(&skills).is_ok() {
        let _ = std::fs::write(
            skills.join("README.txt"),
            "Personal Harness 专属技能目录\r\n将每个技能放在独立子文件夹内，例如：\r\n  my-skill/SKILL.md\r\n此目录独立于其他 Harness 软件，随「配置备份导出/导入」自动迁移。\r\n",
        );
    }
    let agents = personal_agents_dir();
    if !agents.exists() && std::fs::create_dir_all(&agents).is_ok() {
        let _ = std::fs::write(
            agents.join("README.txt"),
            "Personal Harness 专属命名代理目录\r\n在此目录放入 *.md 文件（支持 YAML frontmatter：name / description / mode）。\r\n此目录独立于其他 Harness 软件，随「配置备份导出/导入」自动迁移。\r\n",
        );
    }
}

fn collect_backup_files_rec(base: &Path, dir: &Path, depth: usize, out: &mut Vec<serde_json::Value>) {
    if depth > 4 || out.len() >= 120 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            collect_backup_files_rec(base, &path, depth + 1, out);
        } else if path.is_file() {
            if name.eq_ignore_ascii_case("README.txt") {
                continue;
            }
            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
            if !matches!(ext.as_str(), "md" | "txt" | "json" | "yaml" | "yml" | "toml") {
                continue;
            }
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX);
            if size > 128 * 1024 {
                continue;
            }
            let Ok(content) = std::fs::read_to_string(&path) else { continue };
            let Ok(rel) = path.strip_prefix(base) else { continue };
            out.push(serde_json::json!({
                "rel": rel.to_string_lossy().replace('\\', "/"),
                "content": content,
            }));
        }
    }
}

pub fn export_dir_text_files(root: &Path) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    if root.is_dir() {
        collect_backup_files_rec(root, root, 0, &mut out);
    }
    out
}

pub fn restore_dir_text_files(root: &Path, items: Option<&serde_json::Value>) -> usize {
    let Some(arr) = items.and_then(|v| v.as_array()) else { return 0 };
    let mut count = 0usize;
    for item in arr.iter().take(120) {
        let (Some(rel_raw), Some(content)) = (
            item.get("rel").and_then(|v| v.as_str()),
            item.get("content").and_then(|v| v.as_str()),
        ) else { continue };
        let clean = rel_raw.replace('\\', "/");
        if clean.is_empty()
            || clean.starts_with('/')
            || clean.contains(':')
            || clean.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            continue;
        }
        let target = root.join(&clean);
        let ext = target.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(), "md" | "txt" | "json" | "yaml" | "yml" | "toml") {
            continue;
        }
        if let Some(parent) = target.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                continue;
            }
        }
        if std::fs::write(&target, content.as_bytes()).is_ok() {
            count += 1;
        }
    }
    count
}

fn agent_dirs(workdir: &Path) -> Vec<PathBuf> {
    vec![
        workdir.join(".strata").join("agents"),
        workdir.join(".opencode").join("agents"),
        workdir.join(".claude").join("agents"),
        personal_agents_dir(),
        opencode_dir().join("agents"),
        claude_dir().join("agents"),
    ]
}

pub fn load_agents(workdir: &Path) -> Vec<HarnessAgent> {
    let mut found: BTreeMap<String, HarnessAgent> = BTreeMap::new();
    for dir in agent_dirs(workdir) {
        if !dir.is_dir() {
            continue;
        }
        let mut files = Vec::new();
        collect_markdown(&dir, &dir, 0, &mut files);
        for (file_name, path) in files {
            let Some(raw) = read_text(&path, 128_000) else {
                continue;
            };
            let (fm, body) = parse_frontmatter(&raw);
            let name = fm
                .get("name")
                .filter(|s| !s.trim().is_empty())
                .cloned()
                .unwrap_or(file_name);
            found.entry(name.clone()).or_insert(HarnessAgent {
                name,
                description: fm.get("description").cloned().unwrap_or_default(),
                mode: fm
                    .get("mode")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "subagent".into()),
                model: fm.get("model").cloned().unwrap_or_default(),
                body: body.trim().to_string(),
                path: clean_path(&path),
                source: source_label(&dir).to_string(),
            });
        }
    }
    let mut out: Vec<HarnessAgent> = found.into_values().collect();
    out.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
    out
}

pub fn find_agent(workdir: &Path, name: &str) -> Option<HarnessAgent> {
    let target = name.trim();
    if target.is_empty() {
        return None;
    }
    load_agents(workdir)
        .into_iter()
        .find(|a| a.name.eq_ignore_ascii_case(target))
}

fn opencode_config_files(workdir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut seen = BTreeSet::new();
    let mut push = |p: PathBuf| {
        if p.is_file() {
            let key = clean_path(&p).to_ascii_lowercase();
            if seen.insert(key) {
                files.push(p);
            }
        }
    };
    for name in ["opencode.jsonc", "opencode.json"] {
        push(opencode_dir().join(name));
    }
    for ancestor in workdir.ancestors() {
        for name in ["opencode.jsonc", "opencode.json"] {
            push(ancestor.join(name));
        }
    }
    files
}

/// Remove `//` and `/* */` comments plus trailing commas without a JSON library.
fn sanitize_jsonc(raw: &str) -> String {
    let mut no_comments = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut in_string = false;
    let mut escaped = false;
    while let Some(ch) = chars.next() {
        if in_string {
            no_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
            no_comments.push(ch);
        } else if ch == '/' {
            match chars.peek() {
                Some('/') => {
                    for c in chars.by_ref() {
                        if c == '\n' {
                            no_comments.push('\n');
                            break;
                        }
                    }
                }
                Some('*') => {
                    let mut prev = '\0';
                    for c in chars.by_ref() {
                        if prev == '*' && c == '/' {
                            break;
                        }
                        prev = c;
                    }
                }
                _ => no_comments.push(ch),
            }
        } else {
            no_comments.push(ch);
        }
    }

    // Drop trailing commas: a comma followed only by whitespace then } or ].
    let bytes: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(no_comments.len());
    let mut in_string = false;
    let mut escaped = false;
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == ',' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_whitespace() {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == '}' || bytes[j] == ']') {
                i += 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn simple_glob_match(pattern: &str, text: &str) -> bool {
    let p = pattern.replace('\\', "/").to_ascii_lowercase();
    let t = text.replace('\\', "/").to_ascii_lowercase();
    if !p.contains('*') && !p.contains('?') {
        return t == p || t.ends_with(&format!("/{p}"));
    }
    let mut pi = 0;
    let mut ti = 0;
    let pb = p.as_bytes();
    let tb = t.as_bytes();
    let mut star: Option<usize> = None;
    let mut match_at = 0;
    while ti < tb.len() {
        if pi < pb.len() && (pb[pi] == b'?' || pb[pi] == tb[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pb.len() && pb[pi] == b'*' {
            star = Some(pi);
            match_at = ti;
            pi += 1;
        } else if let Some(sp) = star {
            pi = sp + 1;
            match_at += 1;
            ti = match_at;
        } else {
            return false;
        }
    }
    while pi < pb.len() && pb[pi] == b'*' {
        pi += 1;
    }
    pi == pb.len()
}

fn collect_glob_files(root: &Path, base: &Path, pattern: &str, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 6 || out.len() >= 200 {
        return;
    }
    for path in directory_entries(root) {
        if out.len() >= 200 {
            break;
        }
        let rel = path.strip_prefix(base).unwrap_or(&path);
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if path.is_dir() {
            collect_glob_files(&path, base, pattern, depth + 1, out);
        } else if simple_glob_match(pattern, &rel_str) {
            out.push(path);
        }
    }
}

struct InstructionAccumulator {
    files: Vec<String>,
    chunks: Vec<String>,
    seen: BTreeSet<String>,
    warnings: Vec<String>,
    total_chars: usize,
}

impl InstructionAccumulator {
    fn new() -> Self {
        Self {
            files: Vec::new(),
            chunks: Vec::new(),
            seen: BTreeSet::new(),
            warnings: Vec::new(),
            total_chars: 0,
        }
    }

    fn add_file(&mut self, path: &Path, label: Option<&str>) {
        if self.total_chars >= 60_000 || !path.is_file() {
            return;
        }
        let key = clean_path(path).to_ascii_lowercase();
        if !self.seen.insert(key) {
            return;
        }
        let Some(text) = read_text(path, 16_000) else {
            self.warnings.push(format!("无法读取指令文件: {}", clean_path(path)));
            return;
        };
        if text.trim().is_empty() {
            return;
        }
        self.files.push(clean_path(path));
        let label = label.unwrap_or_else(|| source_label(path));
        let clipped: String = text.chars().take(16_000).collect();
        self.total_chars += clipped.chars().count();
        self.chunks
            .push(format!("[Harness Instructions · {label} · {}]\n{}", clean_path(path), clipped.trim()));
    }

    fn add_config_instructions(&mut self, workdir: &Path) {
        for config_path in opencode_config_files(workdir) {
            let Some(raw) = read_text(&config_path, 256_000) else {
                continue;
            };
            let sanitized = sanitize_jsonc(&raw);
            let parsed: Value = match serde_json::from_str(&sanitized) {
                Ok(v) => v,
                Err(err) => {
                    self.warnings
                        .push(format!("{} 解析失败: {err}", clean_path(&config_path)));
                    continue;
                }
            };
            let Some(instructions) = parsed.get("instructions") else {
                continue;
            };
            let entries: Vec<String> = match instructions {
                Value::String(s) => vec![s.clone()],
                Value::Array(arr) => arr
                    .iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect(),
                _ => continue,
            };
            let base = config_path.parent().unwrap_or(workdir);
            for entry in entries {
                let entry = entry.trim();
                if entry.is_empty() {
                    continue;
                }
                if entry.starts_with("http://") || entry.starts_with("https://") {
                    self.warnings.push(format!(
                        "{}: 远程 instructions 未自动下载 ({entry})",
                        clean_path(&config_path)
                    ));
                    continue;
                }
                if entry.contains('*') || entry.contains('?') {
                    let mut matches = Vec::new();
                    collect_glob_files(base, base, entry, 0, &mut matches);
                    for path in matches {
                        self.add_file(&path, Some("OpenCode instructions"));
                    }
                } else {
                    let path = if Path::new(entry).is_absolute() {
                        PathBuf::from(entry)
                    } else {
                        base.join(entry)
                    };
                    self.add_file(&path, Some("OpenCode instructions"));
                }
            }
        }
    }

    fn add_global_files(&mut self) {
        for path in [
            opencode_dir().join("AGENTS.md"),
            app_data_dir().join("AGENTS.md"),
            claude_dir().join("CLAUDE.md"),
            codex_dir().join("AGENTS.md"),
            gemini_dir().join("AGENTS.md"),
        ] {
            self.add_file(&path, None);
        }
    }

    fn add_project_files(&mut self, workdir: &Path) {
        // Closest directory first.
        for ancestor in workdir.ancestors() {
            for name in ["AGENTS.md", "CLAUDE.md", "STRATA.md", "GEMINI.md"] {
                let path = ancestor.join(name);
                if path.is_file() {
                    self.add_file(&path, None);
                    break;
                }
            }
        }
    }
}

fn load_instructions(workdir: &Path) -> InstructionAccumulator {
    let mut acc = InstructionAccumulator::new();
    acc.add_global_files();
    acc.add_project_files(workdir);
    acc.add_config_instructions(workdir);
    acc
}

pub fn instruction_text(workdir: &Path) -> Option<String> {
    let acc = load_instructions(workdir);
    if acc.chunks.is_empty() {
        None
    } else {
        Some(acc.chunks.join("\n\n"))
    }
}

pub fn skills_catalog_text(workdir: &Path) -> String {
    let mut lines = Vec::new();
    for skill in load_skills(workdir) {
        let mut desc = skill.description.chars().take(220).collect::<String>();
        if desc.trim().is_empty() {
            desc = "(no description)".into();
        }
        lines.push(format!(
            "- {} (use_skill name=`{}`, source={}): {}",
            skill.name, skill.id, skill.source, desc
        ));
    }
    lines.join("\n")
}

pub fn agents_catalog_text(workdir: &Path) -> String {
    let mut lines = Vec::new();
    for agent in load_agents(workdir) {
        let desc = if agent.description.trim().is_empty() {
            first_heading(&agent.body)
        } else {
            agent.description.clone()
        };
        let desc = desc.chars().take(180).collect::<String>();
        lines.push(format!(
            "- {} (source={}, mode={}): {}",
            agent.name,
            agent.source,
            if agent.mode.is_empty() { "subagent" } else { agent.mode.as_str() },
            if desc.trim().is_empty() { "(no description)" } else { desc.as_str() }
        ));
    }
    lines.join("\n")
}

pub fn load(workdir: &Path) -> HarnessInfo {
    let resolved = std::fs::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
    let instructions = load_instructions(&resolved);
    let skills = load_skills(&resolved);
    let commands = load_commands(&resolved);
    let agents = load_agents(&resolved);
    let config_files = opencode_config_files(&resolved)
        .iter()
        .map(|p| clean_path(p))
        .collect();
    let mut seen = BTreeSet::new();
    let dirs = skill_dirs(&resolved)
        .iter()
        .filter_map(|p| {
            if p.is_dir() {
                let clean = clean_path(p);
                if seen.insert(clean.to_ascii_lowercase()) {
                    Some(clean)
                } else {
                    None
                }
            } else {
                None
            }
        })
        .collect();
    let mut warnings = instructions.warnings;
    if agents.is_empty() && !agent_dirs(&resolved).iter().any(|p| p.is_dir()) {
        warnings.push("未发现命名代理目录（可选）".into());
    }
    HarnessInfo {
        workdir: clean_path(&resolved),
        instruction_files: instructions.files,
        config_files,
        skills_dirs: dirs,
        skills,
        commands,
        agents,
        warnings,
    }
}
