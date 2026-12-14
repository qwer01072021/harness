(() => {
  const tauriCore = window.__TAURI__?.core;
  const tauriEvent = window.__TAURI__?.event;
  const tauriDialog = window.__TAURI__?.dialog;
  const $ = (id) => document.getElementById(id);

  async function invoke(cmd, args = {}) {
    if (!tauriCore?.invoke) {
      throw new Error("请在 Tauri 桌面环境中运行此客户端");
    }
    return tauriCore.invoke(cmd, args);
  }

  // Adds visible feedback to every refresh button: 刷新中… → 已刷新 / 刷新失败.
  async function runRefresh(btn, fn, { busyText = "刷新中…", doneText = "已刷新", failText = "刷新失败" } = {}) {
    if (!btn || btn.dataset.refreshBusy === "1") return;
    const original = btn.textContent;
    btn.dataset.refreshBusy = "1";
    btn.disabled = true;
    btn.textContent = busyText;
    btn.title = "";
    let ok = false;
    try {
      await fn();
      ok = true;
    } catch (err) {
      btn.title = String(err || "未知错误");
    } finally {
      btn.textContent = ok ? doneText : failText;
      setTimeout(() => {
        btn.textContent = original;
        btn.disabled = false;
        btn.dataset.refreshBusy = "";
      }, ok ? 900 : 1800);
    }
  }

  const STORAGE_CONVS = "strata.lite.conversations.v1";
  const STORAGE_DAILY = "strata.lite.daily_tokens.v1";
  const EFFORT_LABELS = { xhigh: "深度", high: "高", medium: "中", low: "低", off: "关闭" };
  const PERM_LABELS = { ask_all: "请求", default: "默认", auto: "自动", full: "极速" };

  const appState = {
    configs: [],
    selectedIdx: 0,
    selectedConfig: null,
    plugins: [],
    mcpServers: [],
    harness: null,
    harnessWorkdir: "",
    workdir: "",
    busy: false,
    reasoningEffort: "high",
    permissionMode: "default",
    attachments: [],
    conversations: [],
    activeConvId: null,
    activeAssistant: null,
    activeTab: "chat",
    runningEngine: false,
    maxContext: 262144,
    lastMetrics: {},
    searchQuery: "",
    monAllRequests: false,
    monTimer: null,
    lastBrowserFrame: null,
    wsSubPath: ".",
    activeDockTab: null,
    dockFilesPath: ".",
    termCwd: "",
    termHistory: [],
    termHistIdx: -1,
    sideChatMessages: [],
    pendingQuote: null,
    servingState: null,
    servingFilter: "all",
    srvTimer: null,
    liveTimer: null,
    queuedMessages: [],
    dirs: { install_dir: "", data_dir: "", plugins_dir: "" },
    settings: {
      language: "zh-CN",
      theme: "light",
      while_busy: "wait",
      done_sound: false,
      approval_notify: true,
      minimize_to_tray: false,
      auto_start: false,
      auto_load_model: false,
      auto_chat_title: true,
      hide_failed_tools: false,
      number_quotes: false,
      font_mode: "roman_cn",
      reading_font_size: 14,
      ui_scale: 100,
      reply_width: "comfortable",
      density: "comfortable",
      focus_mode: false,
      workspace_layout: "engineering",
      layout_sync_tools: true,
      default_permission_mode: "default",
      default_reasoning_effort: "high",
      compact_threshold_pct: 80,
      electricity_price: 0.55,
      max_tool_rounds: 25,
      last_profile_id: "",
    },
  };

  // ---- In-App Safe Modal Dialog (replaces native window.confirm / window.prompt) ----
  function openAppDialog({ title = "确认", msg = "", withInput = false, defaultValue = "", okText = "确定", danger = false }) {
    return new Promise((resolve) => {
      const modal = $("app-dialog-modal");
      const titleEl = $("app-dialog-title");
      const msgEl = $("app-dialog-msg");
      const inputEl = $("app-dialog-input");
      const okBtn = $("app-dialog-ok");
      const cancelBtn = $("app-dialog-cancel");
      const closeBtn = $("app-dialog-close");

      titleEl.textContent = title;
      msgEl.textContent = msg;
      inputEl.hidden = !withInput;
      inputEl.value = withInput ? String(defaultValue ?? "") : "";
      okBtn.textContent = okText;
      okBtn.className = danger ? "st-btn st-btn--sm st-btn--danger" : "st-btn st-btn--sm st-btn--primary";
      modal.hidden = false;

      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        modal.hidden = true;
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        closeBtn.removeEventListener("click", onCancel);
        modal.removeEventListener("click", onBackdrop);
        window.removeEventListener("keydown", onKey, true);
        resolve(val);
      };
      const onOk = () => done(withInput ? inputEl.value : true);
      const onCancel = () => done(withInput ? null : false);
      const onBackdrop = (e) => { if (e.target === modal) onCancel(); };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onCancel(); }
        else if (e.key === "Enter" && withInput && document.activeElement === inputEl) { e.preventDefault(); onOk(); }
      };

      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      closeBtn.addEventListener("click", onCancel);
      modal.addEventListener("click", onBackdrop);
      window.addEventListener("keydown", onKey, true);
      setTimeout(() => {
        if (withInput) { inputEl.focus(); inputEl.select(); }
        else cancelBtn.focus();
      }, 20);
    });
  }
  const appConfirm = (opts) => openAppDialog({ ...opts, withInput: false });
  const appPrompt = (opts) => openAppDialog({ ...opts, withInput: true });

  function toast(msg, type) {
    let wrap = $("toast-wrap");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = "toast-wrap";
      document.body.append(wrap);
    }
    if (!type) type = /失败|错误|无法|拒绝/.test(String(msg)) ? "error" : "info";
    const el = document.createElement("div");
    el.className = "toast toast--" + type;
    el.textContent = String(msg);
    wrap.append(el);
    requestAnimationFrame(() => el.classList.add("is-show"));
    setTimeout(() => {
      el.classList.remove("is-show");
      setTimeout(() => el.remove(), 250);
    }, type === "error" ? 5000 : 3200);
  }

  function stripWinPrefix(p) {
    return String(p || "").replace(/^\\\\\?\\UNC\\/, "\\\\").replace(/^\\\\\?\\/, "");
  }

  function playDoneChime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const now = ctx.currentTime;
      [[587.33, 0, 0.14], [880, 0.11, 0.22]].forEach(([freq, delay, dur]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + delay);
        gain.gain.setValueAtTime(0.0001, now + delay);
        gain.gain.exponentialRampToValueAtTime(0.11, now + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + delay);
        osc.stop(now + delay + dur + 0.02);
      });
    } catch (e) {}
  }

  function notifyBackground(title, body) {
    try {
      if (!appState.settings.approval_notify) return;
      if (!document.hidden && document.hasFocus()) return;
      if ("Notification" in window) {
        if (Notification.permission === "granted") {
          new Notification(title, { body });
        } else if (Notification.permission !== "denied") {
          Notification.requestPermission().then((perm) => {
            if (perm === "granted") new Notification(title, { body });
          });
        }
      }
    } catch (e) {}
  }

  async function applyThemeChoice(choice, syncBackend = true) {
    const mode = choice === "dark" || choice === "system" ? choice : "light";
    const resolved = mode === "system"
      ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : mode;
    document.documentElement.dataset.theme = resolved;
    try { localStorage.setItem("strata.lite.theme", mode); } catch (e) {}
    if ($("set-theme")) $("set-theme").value = mode;
    if (syncBackend) {
      try { await invoke("set_window_theme", { theme: mode }); } catch (e) {}
    }
  }

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function loadDailyTokens() {
    try {
      const obj = JSON.parse(localStorage.getItem(STORAGE_DAILY) || "{}");
      if (obj.date === todayKey() && typeof obj.tokens === "number") return obj.tokens;
    } catch (e) {}
    return 0;
  }

  function addDailyTokens(delta) {
    if (!delta || delta <= 0) return loadDailyTokens();
    const next = loadDailyTokens() + delta;
    try {
      localStorage.setItem(STORAGE_DAILY, JSON.stringify({ date: todayKey(), tokens: next }));
    } catch (e) {}
    return next;
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function fmtAge(ts) {
    if (!ts) return "";
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  function fmtSecs(ms) {
    const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m} 分 ${r} 秒`;
    }
    return `${s} 秒`;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---- VS Code Dark+ Multi-Language Syntax Highlighter ----
  const HL_CTRL = new Set([
    "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "default",
    "try", "catch", "finally", "throw", "return", "await", "yield", "import", "from", "export",
    "as", "match", "loop", "elif", "except", "raise", "with", "pass", "then", "elseif", "end",
  ]);
  const HL_KW = new Set([
    "const", "let", "var", "function", "async", "class", "extends", "implements", "interface",
    "type", "enum", "new", "delete", "typeof", "instanceof", "void", "in", "of", "static",
    "public", "private", "protected", "readonly", "get", "set", "declare", "namespace",
    "fn", "pub", "mut", "struct", "impl", "trait", "mod", "use", "crate", "where", "ref", "move", "unsafe",
    "def", "lambda", "global", "nonlocal", "local", "and", "or", "not", "is",
    "true", "false", "null", "undefined", "None", "True", "False", "nil", "this", "super", "self", "Self", "NaN", "Infinity",
  ]);
  const HL_TYPES = new Set([
    "string", "number", "boolean", "object", "any", "unknown", "never", "symbol", "bigint",
    "Promise", "Array", "Map", "Set", "WeakMap", "WeakSet", "Record", "Date", "RegExp", "Error",
    "Math", "JSON", "Object", "Number", "String", "Boolean", "Symbol", "Function",
    "Vec", "Option", "Result", "Some", "Ok", "Err", "Box", "Rc", "Arc", "HashMap", "PathBuf", "Path", "Value",
    "i8", "i16", "i32", "i64", "isize", "u8", "u16", "u32", "u64", "usize", "f32", "f64", "bool", "str", "char",
    "int", "float", "list", "dict", "tuple", "set", "bytes",
    "document", "window", "console", "navigator", "location", "localStorage",
  ]);
  const HL_SQL_KW = /^(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|DROP|ALTER|TABLE|INDEX|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AS|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|DISTINCT|UNION|ALL|AND|OR|NOT|NULL|TRUE|FALSE|CASE|WHEN|THEN|ELSE|END|IN|IS|LIKE|EXISTS|COUNT|SUM|AVG|MIN|MAX)$/i;

  function detectCodeLang(hint = "", code = "") {
    const clean = String(hint || "").toLowerCase().replace(/^.*\./, "").trim();
    if (clean) return clean;
    const head = String(code || "").trim().slice(0, 240);
    if (/^<!doctype|^<html|^<svg|^<[a-zA-Z][\w:-]*[\s>]/i.test(head)) return "html";
    if (/^\s*[\[{]/.test(head)) return "json";
    if (/(?:^|\n)\s*(?:fn |pub |impl |use |struct )/.test(head)) return "rs";
    if (/(?:^|\n)\s*(?:def |import |from .+ import )/.test(head)) return "py";
    if (/(?:^|\n)\s*[.#@]?[a-zA-Z][\w-]*\s*\{[^}]*:[^}]*\}/.test(head)) return "css";
    return "js";
  }

  function highlightCss(src) {
    let out = "";
    let i = 0;
    let depth = 0;
    const n = src.length;
    while (i < n) {
      if (src[i] === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        const to = end === -1 ? n : end + 2;
        out += `<span class="hl-cmt">${esc(src.slice(i, to))}</span>`;
        i = to;
        continue;
      }
      if (src[i] === '"' || src[i] === "'") {
        const q = src[i];
        let j = i + 1;
        while (j < n && src[j] !== q) {
          if (src[j] === "\\" && j + 1 < n) j += 2;
          else j += 1;
        }
        const to = j < n ? j + 1 : n;
        out += `<span class="hl-str">${esc(src.slice(i, to))}</span>`;
        i = to;
        continue;
      }
      if (src[i] === "{") {
        depth += 1;
        out += "{";
        i += 1;
        continue;
      }
      if (src[i] === "}") {
        depth = Math.max(0, depth - 1);
        out += "}";
        i += 1;
        continue;
      }
      if (src[i] === "@" && /[a-zA-Z-]/.test(src[i + 1] || "")) {
        let j = i + 1;
        while (j < n && /[a-zA-Z0-9_-]/.test(src[j])) j += 1;
        out += `<span class="hl-ctrl">${esc(src.slice(i, j))}</span>`;
        i = j;
        continue;
      }
      if (depth === 0) {
        if (/[\s,;()]/.test(src[i])) {
          out += esc(src[i]);
          i += 1;
          continue;
        }
        let j = i;
        while (j < n && !/[{},\n/*"']/.test(src[j])) j += 1;
        if (j > i) {
          out += `<span class="hl-sel">${esc(src.slice(i, j))}</span>`;
          i = j;
          continue;
        }
        out += esc(src[i]);
        i += 1;
        continue;
      }
      // Inside CSS declaration block
      if (src[i] === "#" && /[0-9a-fA-F]/.test(src[i + 1] || "")) {
        let j = i + 1;
        while (j < n && /[0-9a-fA-F]/.test(src[j])) j += 1;
        out += `<span class="hl-str">${esc(src.slice(i, j))}</span>`;
        i = j;
        continue;
      }
      const prevCh = i > 0 ? src[i - 1] : "";
      if ((/\d/.test(src[i]) || (src[i] === "." && /\d/.test(src[i + 1] || "")) || (src[i] === "-" && /\d|\./.test(src[i + 1] || ""))) && !/[A-Za-z_-]/.test(prevCh)) {
        const numMatch = src.slice(i).match(/^-?(?:\d+\.\d+|\d+|\.\d+)(?:%|px|vh|vw|vmin|vmax|em|rem|deg|rad|turn|s|ms|fr|pt|ch)?/i);
        if (numMatch) {
          out += `<span class="hl-num">${esc(numMatch[0])}</span>`;
          i += numMatch[0].length;
          continue;
        }
      }
      if (/[A-Za-z_-]/.test(src[i])) {
        let j = i;
        while (j < n && /[A-Za-z0-9_-]/.test(src[j])) j += 1;
        const word = src.slice(i, j);
        const rest = src.slice(j);
        if (/^\s*:/.test(rest)) out += `<span class="hl-attr">${esc(word)}</span>`;
        else if (/^\s*\(/.test(rest)) out += `<span class="hl-fn">${esc(word)}</span>`;
        else out += `<span class="hl-str">${esc(word)}</span>`;
        i = j;
        continue;
      }
      out += esc(src[i]);
      i += 1;
    }
    return out;
  }

  function highlightHtmlTag(tag) {
    const m = tag.match(/^(<\/?!?)([a-zA-Z0-9:-]+)([\s\S]*?)(\/?>)$/);
    if (!m) return esc(tag);
    const [, openP, name, attrs, closeP] = m;
    let attrHtml = "";
    let last = 0;
    const reAttr = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(\s*=\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'>]+)|(\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*)/g;
    for (const am of attrs.matchAll(reAttr)) {
      if (am.index > last) attrHtml += esc(attrs.slice(last, am.index));
      if (am[1]) {
        attrHtml += `<span class="hl-attr">${esc(am[1])}</span>${esc(am[2])}<span class="hl-str">${esc(am[3])}</span>`;
      } else if (am[4]) {
        attrHtml += `<span class="hl-attr">${esc(am[4])}</span>`;
      }
      last = am.index + am[0].length;
    }
    if (last < attrs.length) attrHtml += esc(attrs.slice(last));
    return `<span class="hl-punct">${esc(openP)}</span><span class="hl-tag">${esc(name)}</span>${attrHtml}<span class="hl-punct">${esc(closeP)}</span>`;
  }

  function highlightHtml(src) {
    const reHtml = /(<!--[\s\S]*?-->)|(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)|(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)|(<\/?[a-zA-Z!][a-zA-Z0-9:-]*(?:\s+[^<>]*?)?\s*\/?>)/gi;
    let out = "";
    let last = 0;
    for (const m of src.matchAll(reHtml)) {
      if (m.index > last) out += esc(src.slice(last, m.index));
      if (m[1]) {
        out += `<span class="hl-cmt">${esc(m[1])}</span>`;
      } else if (m[2] !== undefined) {
        out += highlightHtmlTag(m[2]) + highlightCss(m[3] || "") + highlightHtmlTag(m[4] || "");
      } else if (m[5] !== undefined) {
        out += highlightHtmlTag(m[5]) + highlightCodeTokens(m[6] || "", "js") + highlightHtmlTag(m[7] || "");
      } else if (m[8]) {
        out += highlightHtmlTag(m[8]);
      }
      last = m.index + m[0].length;
    }
    if (last < src.length) out += esc(src.slice(last));
    return out;
  }

  function highlightCodeTokens(src, lang = "js") {
    const isHashCmt = /^(?:py|python|sh|bash|zsh|ps1|powershell|yaml|yml|toml|ini|conf)$/.test(lang);
    const isSql = lang === "sql";
    const isJsLike = /^(?:js|mjs|cjs|jsx|ts|tsx|code)$/.test(lang);
    let out = "";
    let i = 0;
    let canRegex = true;
    const n = src.length;

    while (i < n) {
      const ch = src[i];
      if (/\s/.test(ch)) {
        out += esc(ch);
        i += 1;
        continue;
      }
      // Line & block comments
      if (ch === "/" && src[i + 1] === "/" && !isHashCmt && !isSql) {
        const nl = src.indexOf("\n", i);
        const to = nl === -1 ? n : nl;
        out += `<span class="hl-cmt">${esc(src.slice(i, to))}</span>`;
        i = to;
        continue;
      }
      if (ch === "/" && src[i + 1] === "*" && !isHashCmt) {
        const end = src.indexOf("*/", i + 2);
        const to = end === -1 ? n : end + 2;
        out += `<span class="hl-cmt">${esc(src.slice(i, to))}</span>`;
        i = to;
        continue;
      }
      if ((ch === "#" && isHashCmt) || (ch === "-" && src[i + 1] === "-" && isSql)) {
        const nl = src.indexOf("\n", i);
        const to = nl === -1 ? n : nl;
        out += `<span class="hl-cmt">${esc(src.slice(i, to))}</span>`;
        i = to;
        continue;
      }
      // Regex literals in JS/TS
      if (ch === "/" && isJsLike && canRegex && src[i + 1] !== "/" && src[i + 1] !== "*") {
        let j = i + 1;
        let inCls = false;
        let closed = false;
        while (j < n && src[j] !== "\n") {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === "[") inCls = true;
          else if (src[j] === "]") inCls = false;
          else if (src[j] === "/" && !inCls) { closed = true; break; }
          j += 1;
        }
        if (closed) {
          j += 1;
          while (j < n && /[gimsuyd]/.test(src[j])) j += 1;
          out += `<span class="hl-rx">${esc(src.slice(i, j))}</span>`;
          i = j;
          canRegex = false;
          continue;
        }
      }
      // JS/TS template literal with ${...} interpolation
      if (ch === "`" && isJsLike) {
        let chunk = "`";
        let j = i + 1;
        while (j < n) {
          if (src[j] === "\\") {
            chunk += src.slice(j, Math.min(n, j + 2));
            j += 2;
            continue;
          }
          if (src[j] === "`") {
            chunk += "`";
            j += 1;
            break;
          }
          if (src[j] === "$" && src[j + 1] === "{") {
            if (chunk) {
              out += `<span class="hl-str">${esc(chunk)}</span>`;
              chunk = "";
            }
            out += `<span class="hl-tpl">\${</span>`;
            j += 2;
            let depth = 1;
            const exprStart = j;
            while (j < n && depth > 0) {
              if (src[j] === "\\") { j += 2; continue; }
              if (src[j] === "'" || src[j] === '"') {
                const q = src[j++];
                while (j < n && src[j] !== q) {
                  if (src[j] === "\\") j += 2;
                  else j += 1;
                }
                if (j < n) j += 1;
                continue;
              }
              if (src[j] === "{") depth += 1;
              else if (src[j] === "}") depth -= 1;
              if (depth > 0) j += 1;
            }
            out += highlightCodeTokens(src.slice(exprStart, j), lang);
            if (j < n && src[j] === "}") {
              out += `<span class="hl-tpl">}</span>`;
              j += 1;
            }
            continue;
          }
          chunk += src[j];
          j += 1;
        }
        if (chunk) out += `<span class="hl-str">${esc(chunk)}</span>`;
        i = j;
        canRegex = false;
        continue;
      }
      // Quoted strings
      if (ch === '"' || ch === "'" || ch === "`") {
        const q = ch;
        let j = i + 1;
        while (j < n && src[j] !== q) {
          if (src[j] === "\\") j += 2;
          else j += 1;
        }
        const to = j < n ? j + 1 : n;
        const tok = src.slice(i, to);
        if (lang === "json" && /^\s*:/.test(src.slice(to, to + 12))) {
          out += `<span class="hl-attr">${esc(tok)}</span>`;
        } else {
          out += `<span class="hl-str">${esc(tok)}</span>`;
        }
        i = to;
        canRegex = false;
        continue;
      }
      // Arrow function =>
      if (ch === "=" && src[i + 1] === ">") {
        out += `<span class="hl-kw">=&gt;</span>`;
        i += 2;
        canRegex = true;
        continue;
      }
      // Numbers
      const prevCh = i > 0 ? src[i - 1] : "";
      if ((/\d/.test(ch) || (ch === "." && /\d/.test(src[i + 1] || ""))) && !/[A-Za-z0-9_$]/.test(prevCh)) {
        const numMatch = src.slice(i).match(/^(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?:n|[ui](?:8|16|32|64|128|size)|f(?:32|64))?/);
        if (numMatch) {
          out += `<span class="hl-num">${esc(numMatch[0])}</span>`;
          i += numMatch[0].length;
          canRegex = false;
          continue;
        }
      }
      // Identifiers / keywords / functions / variables
      if (/[A-Za-z_$\u4e00-\u9fa5]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$\u4e00-\u9fa5]/.test(src[j])) j += 1;
        const word = src.slice(i, j);
        let k = j;
        while (k < n && (src[k] === " " || src[k] === "\t")) k += 1;
        const nextNonWs = src[k] || "";
        if (isSql && HL_SQL_KW.test(word)) {
          out += `<span class="hl-kw">${esc(word)}</span>`;
          canRegex = true;
        } else if (HL_CTRL.has(word)) {
          out += `<span class="hl-ctrl">${esc(word)}</span>`;
          canRegex = /^(?:return|case|throw|else|await|yield)$/.test(word);
        } else if (HL_KW.has(word)) {
          out += `<span class="hl-kw">${esc(word)}</span>`;
          canRegex = /^(?:new|typeof|in|of|delete|void)$/.test(word);
        } else if (nextNonWs === "(") {
          out += `<span class="hl-fn">${esc(word)}</span>`;
          canRegex = false;
        } else if (/^[A-Z][A-Z0-9_]*$/.test(word) && (word.length > 1 || word === "V")) {
          out += `<span class="hl-const">${esc(word)}</span>`;
          canRegex = false;
        } else if (HL_TYPES.has(word) || /^[A-Z][a-zA-Z0-9_]*[a-z][a-zA-Z0-9_]*$/.test(word)) {
          out += `<span class="hl-type">${esc(word)}</span>`;
          canRegex = false;
        } else {
          out += `<span class="hl-var">${esc(word)}</span>`;
          canRegex = false;
        }
        i = j;
        continue;
      }
      out += esc(ch);
      canRegex = "([,{:;=!?&|+-*%<>~^".includes(ch);
      i += 1;
    }
    return out;
  }

  function highlightCodeHtml(code, langHint = "") {
    const src = String(code || "");
    const lang = detectCodeLang(langHint, src);
    if (lang === "html" || lang === "htm" || lang === "xml" || lang === "svg") return highlightHtml(src);
    if (lang === "css" || lang === "scss" || lang === "less") return highlightCss(src);
    return highlightCodeTokens(src, lang);
  }

  function buildCodePreviewEl(code, langHint = "") {
    const lang = detectCodeLang(langHint, code);
    const wrap = document.createElement("div");
    wrap.className = "code-preview-wrap";
    wrap.innerHTML = `
      <div class="code-preview-head">
        <span>代码预览 · ${esc(lang.toUpperCase())}</span>
        <button class="st-btn st-btn--xs" type="button" style="background:#21262d;color:#e6edf3;border-color:#30363d;">复制代码</button>
      </div>
      <pre class="code-preview"><code>${highlightCodeHtml(code, lang)}</code></pre>`;
    const btn = wrap.querySelector("button");
    btn.addEventListener("click", () => {
      navigator.clipboard?.writeText(code);
      btn.textContent = "已复制";
      setTimeout(() => { btn.textContent = "复制代码"; }, 1200);
    });
    return wrap;
  }

  function renderMarkdown(raw) {
    const blocks = [];
    let text = String(raw || "").replace(/```([\w.-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push(`<pre><button class="copy-btn" type="button">复制</button><code>${highlightCodeHtml(code, lang)}</code></pre>`);
      return `\u0000BLOCK_${idx}\u0000`;
    });
    text = esc(text)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/^### (.+)$/gm, "<h4>$1</h4>")
      .replace(/^## (.+)$/gm, "<h3>$1</h3>");
    const paras = text.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`).join("");
    return paras.replace(/\u0000BLOCK_(\d+)\u0000/g, (_, idx) => blocks[Number(idx)] || "");
  }

  function renderKV(el, pairs) {
    el.innerHTML = pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? "-")}</dd>`).join("");
  }

  // ---- Sparkline SVG helper for Fig 2 Monitor ----
  function makeSparkline(values, strokeColor, fillColor, fixedMax = null) {
    const arr = Array.isArray(values) && values.length ? values.map((v) => Number(v || 0)) : [0, 0];
    const pts = arr.length === 1 ? [arr[0], arr[0]] : arr;
    const minV = 0;
    const maxV = fixedMax !== null ? fixedMax : Math.max(1, ...pts) * 1.15;
    const W = 220;
    const H = 34;
    const coords = pts.map((v, i) => {
      const x = ((i / Math.max(1, pts.length - 1)) * W).toFixed(1);
      const norm = Math.max(0, Math.min(1, (v - minV) / Math.max(1e-6, maxV - minV)));
      const y = (H - 3 - norm * (H - 6)).toFixed(1);
      return `${x},${y}`;
    });
    const line = coords.join(" ");
    const area = `0,${H} ${line} ${W},${H}`;
    return `
      <svg class="mon-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <polygon points="${area}" fill="${fillColor}" />
        <polyline points="${line}" fill="none" stroke="${strokeColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>`;
  }

  // ---- Preview Drawer (Visual Browser & Deliverable Preview) ----
  const previewState = { title: "", url: "", frame: null, html: null, image: null, text: null, binary: false, absPath: "", rawMode: false };

  function renderPreviewDrawerBody() {
    const body = $("preview-drawer-body");
    body.innerHTML = "";
    const modeBtn = $("preview-mode-btn");
    const extBtn = $("preview-ext-btn");
    const canToggleRaw = Boolean(previewState.html);
    modeBtn.hidden = !canToggleRaw;
    if (canToggleRaw) modeBtn.textContent = previewState.rawMode ? "实时渲染" : "查看源码";
    extBtn.hidden = !previewState.absPath;

    if (previewState.frame || previewState.image) {
      const img = document.createElement("img");
      img.className = "preview-frame-img";
      img.src = previewState.frame || previewState.image;
      body.append(img);
    } else if (previewState.html && !previewState.rawMode) {
      const iframe = document.createElement("iframe");
      iframe.className = "preview-iframe";
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.srcdoc = previewState.html;
      body.append(iframe);
    } else if (previewState.binary) {
      const box = document.createElement("div");
      box.className = "empty-state";
      box.style.margin = "32px auto";
      box.innerHTML = `
        <h3 style="margin:0 0 8px;">无法直接内嵌预览此类文件</h3>
        <p class="muted" style="margin-bottom:14px;">${esc(previewState.absPath || previewState.url)}</p>
        <div class="row-gap" style="justify-content:center;">
          <button class="st-btn st-btn--sm st-btn--primary" type="button" id="pd-open-ext">用默认程序打开</button>
          <button class="st-btn st-btn--sm" type="button" id="pd-reveal">在文件夹中显示</button>
        </div>`;
      box.querySelector("#pd-open-ext").addEventListener("click", () => {
        invoke("open_file_external", { path: previewState.absPath }).catch((e) => toast(String(e)));
      });
      box.querySelector("#pd-reveal").addEventListener("click", () => {
        invoke("reveal_in_explorer", { path: previewState.absPath }).catch((e) => toast(String(e)));
      });
      body.append(box);
    } else {
      const codeStr = previewState.rawMode ? (previewState.html || "") : (previewState.text || "无内容");
      const extHint = (previewState.absPath || previewState.url || "").split(".").pop() || (previewState.html ? "html" : "");
      body.append(buildCodePreviewEl(codeStr, extHint));
    }
  }

  // ---- Unified Right Utility Dock (Fig 6-9) ----
  const DOCK_TITLES = {
    context: "环境与上下文",
    terminal: "PowerShell 终端",
    changes: "工作区更改",
    preview: "实时预览",
    files: "工作区文件",
    sidechat: "侧聊",
  };

  function updateDockTabHighlight() {
    const visible = !$("preview-drawer").hidden;
    document.querySelectorAll(".dock-icon-btn").forEach((btn) => {
      btn.classList.toggle("is-active", visible && btn.dataset.dock === appState.activeDockTab);
    });
  }

  async function refreshDockContext() {
    try {
      const d = await invoke("get_context_breakdown", { maxContext: appState.maxContext || 262144 });
      $("dock-env-workdir").textContent = stripWinPrefix(d.workdir || appState.workdir || "-");
      const used = Number(d.total_used || 0);
      const maxC = Number(d.max_context || 262144);
      const pct = maxC > 0 ? Math.min(100, Math.round((used / maxC) * 100)) : 0;
      $("dock-ctx-nums").textContent = `已使用 ${pct}% · ${fmtTokens(used)} / ${fmtTokens(maxC)}`;
      $("dock-ctx-tools-cnt").textContent = `${d.enabled_tools_count ?? 0} 个`;
      $("dock-ctx-skills-cnt").textContent = `${d.skills_count ?? 0} 个`;

      const buckets = [
        { name: "系统提示词", val: Number(d.system_tokens || 0), color: "#f59e0b" },
        { name: "工具定义", val: Number(d.tool_tokens || 0), color: "#3b82f6" },
        { name: "对话消息", val: Number(d.history_tokens || 0), color: "#10b981" },
        { name: "压缩摘要", val: Number(d.summary_tokens || 0), color: "#8b5cf6" },
        { name: "自动压缩预留", val: Number(d.compact_reserve || 0), color: "#64748b" },
        { name: "剩余可用空间", val: Number(d.free_space || 0), color: "rgba(148,163,184,0.28)" },
      ];
      $("dock-ctx-bar").innerHTML = buckets
        .filter((b) => b.val > 0)
        .map((b) => `<div class="ctx-seg" style="width:${((b.val / Math.max(1, maxC)) * 100).toFixed(2)}%;background:${b.color};" title="${esc(b.name)}: ${fmtTokens(b.val)}"></div>`)
        .join("");
      $("dock-ctx-legend").innerHTML = buckets
        .map((b) => {
          const bp = ((b.val / Math.max(1, maxC)) * 100).toFixed(1);
          return `<div class="ctx-legend-row"><span class="ctx-dot" style="background:${b.color};"></span><span class="ctx-legend-row__name">${esc(b.name)}</span><span class="ctx-legend-row__val">${fmtTokens(b.val)}</span><span class="ctx-legend-row__pct">${bp}%</span></div>`;
        })
        .join("");
    } catch (e) {}
  }

  async function refreshDockChanges() {
    try {
      const res = await invoke("get_workspace_changes");
      const files = res.files || [];
      $("dock-changes-summary").textContent = files.length
        ? `${res.is_git ? "Git 仓库 + 本会话" : "本会话修改"} · 共 ${files.length} 个文件`
        : "当前工作区暂无未提交或本会话修改的文件";
      const wrap = $("dock-changes-list");
      wrap.innerHTML = "";
      for (const f of files) {
        const row = document.createElement("div");
        row.className = "dock-item-row";
        const diffTxt = (f.added || f.removed)
          ? `<span class="diff-add">+${f.added}</span> <span class="diff-del">-${f.removed}</span>`
          : `<span class="muted">${esc(f.status || "M")}</span>`;
        row.innerHTML = `<span class="dock-item-row__name" title="${esc(f.abs_path)}">${esc(f.rel_path)}</span><span class="row-gap"><span>${diffTxt}</span><button class="st-btn st-btn--xs" type="button" data-dock-reveal title="在资源管理器中定位">定位</button></span>`;
        row.querySelector("[data-dock-reveal]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(f.abs_path || f.rel_path);
        });
        row.addEventListener("click", async () => {
          try {
            const p = await invoke("read_preview_file", { relPath: f.abs_path || f.rel_path });
            openPreviewDrawer({
              title: f.rel_path.split(/[\\/]/).pop() || f.rel_path,
              url: stripWinPrefix(p.abs_path || f.abs_path),
              absPath: p.abs_path || f.abs_path,
              image: p.kind === "image" ? p.data_url : null,
              html: p.kind === "html" || p.kind === "svg" ? p.content : null,
              text: p.kind === "text" ? p.content : null,
              binary: p.kind === "binary",
            });
          } catch (err) {}
        });
        wrap.append(row);
      }
    } catch (e) {}
  }

  async function refreshDockFiles(relPath = appState.dockFilesPath || ".") {
    appState.dockFilesPath = relPath || ".";
    $("dock-files-path").textContent = appState.dockFilesPath;
    $("dock-files-up").hidden = appState.dockFilesPath === ".";
    try {
      const res = await invoke("list_workspace_entries", { relPath: appState.dockFilesPath });
      const wrap = $("dock-files-list");
      wrap.innerHTML = "";
      for (const ent of res.entries || []) {
        const row = document.createElement("div");
        row.className = "dock-item-row";
        row.innerHTML = `<span class="dock-item-row__name">${ent.is_dir ? "📁 " : "📄 "}${esc(ent.name)}</span><span class="row-gap"><span class="muted">${ent.is_dir ? "文件夹" : fmtBytes(ent.size)}</span><button class="st-btn st-btn--xs" type="button" data-dock-reveal title="在资源管理器中定位">定位</button></span>`;
        row.querySelector("[data-dock-reveal]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(ent.abs_path);
        });
        row.addEventListener("click", async () => {
          if (ent.is_dir) {
            await refreshDockFiles(ent.rel_path);
          } else {
            const p = await invoke("read_preview_file", { relPath: ent.abs_path || ent.rel_path });
            openPreviewDrawer({
              title: ent.name,
              url: stripWinPrefix(p.abs_path || ent.abs_path),
              absPath: p.abs_path || ent.abs_path,
              image: p.kind === "image" ? p.data_url : null,
              html: p.kind === "html" || p.kind === "svg" ? p.content : null,
              text: p.kind === "text" ? p.content : null,
              binary: p.kind === "binary",
            });
          }
        });
        wrap.append(row);
      }
    } catch (e) {}
  }

  async function openRightDock(tabName) {
    appState.activeDockTab = tabName;
    $("preview-drawer").hidden = false;
    $("preview-resizer").hidden = false;
    clampPaneWidths();
    $("preview-drawer-title").textContent = DOCK_TITLES[tabName] || "右侧工具栏";
    ["context", "terminal", "changes", "preview", "files", "sidechat"].forEach((t) => {
      const el = $(`dock-pane-${t}`);
      if (el) el.hidden = t !== tabName;
    });
    const isPrev = tabName === "preview";
    $("preview-mode-btn").hidden = !(isPrev && previewState.html);
    $("preview-ext-btn").hidden = !(isPrev && previewState.absPath);
    $("preview-reveal-btn").hidden = !(isPrev && previewState.absPath);
    $("dock-refresh-btn").hidden = tabName === "sidechat" || tabName === "terminal";
    updateDockTabHighlight();

    if (tabName === "context") await refreshDockContext();
    else if (tabName === "changes") await refreshDockChanges();
    else if (tabName === "files") await refreshDockFiles(appState.dockFilesPath || ".");
    else if (tabName === "terminal") {
      $("dock-term-cwd").textContent = `PS ${stripWinPrefix(appState.termCwd || appState.workdir || "-")}>`;
      $("dock-term-input").focus();
    } else if (tabName === "sidechat") {
      $("dock-sidechat-input").focus();
    }
  }

  function openPreviewDrawer(opts) {
    Object.assign(previewState, {
      title: opts.title || "实时预览",
      url: opts.url || "-",
      frame: opts.frame || null,
      html: opts.html || null,
      image: opts.image || null,
      text: opts.text ?? null,
      binary: Boolean(opts.binary),
      absPath: stripWinPrefix(opts.absPath || (opts.url && opts.url !== "-" && !/^https?:\/\//i.test(opts.url) ? opts.url : "")),
      rawMode: false,
    });
    openRightDock("preview");
    $("preview-drawer-title").textContent = previewState.title;
    $("preview-drawer-url").textContent = stripWinPrefix(previewState.url);
    renderPreviewDrawerBody();
  }

  function closePreviewDrawer() {
    $("preview-drawer").hidden = true;
    $("preview-resizer").hidden = true;
    appState.activeDockTab = null;
    updateDockTabHighlight();
  }

  document.querySelectorAll(".dock-icon-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.dock;
      if (!$("preview-drawer").hidden && appState.activeDockTab === tab) closePreviewDrawer();
      else openRightDock(tab);
    });
  });

  $("dock-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, () => {
    if (appState.activeDockTab === "context") return refreshDockContext();
    if (appState.activeDockTab === "changes") return refreshDockChanges();
    if (appState.activeDockTab === "files") return refreshDockFiles(appState.dockFilesPath || ".");
    if (appState.activeDockTab === "preview" && appState.lastBrowserFrame) openPreviewDrawer(appState.lastBrowserFrame);
    return Promise.resolve();
  }));
  $("dock-compact-btn").addEventListener("click", async () => {
    await runCompactCommand();
    await refreshDockContext();
  });
  $("dock-files-up").addEventListener("click", () => {
    const parts = (appState.dockFilesPath || ".").split("/").filter(Boolean);
    parts.pop();
    refreshDockFiles(parts.length ? parts.join("/") : ".");
  });
  $("dock-files-newfolder").addEventListener("click", async () => {
    const name = await appPrompt({ title: "新建文件夹", msg: "请输入新文件夹名称：", okText: "创建" });
    if (!name || !name.trim()) return;
    const base = appState.dockFilesPath === "." ? "" : appState.dockFilesPath + "/";
    await invoke("ws_create_folder", { relPath: base + name.trim() });
    refreshDockFiles(appState.dockFilesPath);
  });

  $("dock-term-clear").addEventListener("click", () => { $("dock-term-output").innerHTML = ""; });
  $("dock-term-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cmd = $("dock-term-input").value.trim();
    if (!cmd) return;
    $("dock-term-input").value = "";
    appState.termHistory.unshift(cmd);
    appState.termHistIdx = -1;
    const outBox = $("dock-term-output");
    const cmdEl = document.createElement("div");
    cmdEl.className = "term-entry__cmd";
    cmdEl.textContent = `PS ${stripWinPrefix(appState.termCwd || appState.workdir || ".")}> ${cmd}`;
    outBox.append(cmdEl);
    outBox.scrollTop = outBox.scrollHeight;
    try {
      const res = await invoke("run_terminal_command", { command: cmd, cwd: appState.termCwd || appState.workdir || null });
      if (res.cwd) {
        appState.termCwd = stripWinPrefix(res.cwd);
        $("dock-term-cwd").textContent = `PS ${appState.termCwd}>`;
      }
      if (res.stdout) {
        const pre = document.createElement("div");
        pre.textContent = res.stdout;
        outBox.append(pre);
      }
      if (res.stderr) {
        const err = document.createElement("div");
        err.className = "term-entry__err";
        err.textContent = res.stderr;
        outBox.append(err);
      }
    } catch (err) {
      const errEl = document.createElement("div");
      errEl.className = "term-entry__err";
      errEl.textContent = String(err);
      outBox.append(errEl);
    }
    outBox.scrollTop = outBox.scrollHeight;
  });
  $("dock-term-input").addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && appState.termHistory.length) {
      e.preventDefault();
      appState.termHistIdx = Math.min(appState.termHistory.length - 1, appState.termHistIdx + 1);
      $("dock-term-input").value = appState.termHistory[appState.termHistIdx];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      appState.termHistIdx = Math.max(-1, appState.termHistIdx - 1);
      $("dock-term-input").value = appState.termHistIdx >= 0 ? appState.termHistory[appState.termHistIdx] : "";
    }
  });

  function renderSideChat() {
    const thread = $("dock-sidechat-thread");
    if (!appState.sideChatMessages.length) {
      thread.innerHTML = `<div class="muted" style="text-align:center;padding:24px 8px;">在这里快速向本地模型提问、翻译或解释代码，主对话记录保持干净。</div>`;
      return;
    }
    thread.innerHTML = appState.sideChatMessages
      .map((m) => `<div class="sidechat-msg sidechat-msg--${m.role === "user" ? "user" : "assistant"}">${esc(m.content)}</div>`)
      .join("");
    thread.scrollTop = thread.scrollHeight;
  }
  $("dock-sidechat-clear").addEventListener("click", () => {
    appState.sideChatMessages = [];
    renderSideChat();
  });
  $("dock-sidechat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("dock-sidechat-form").requestSubmit();
    }
  });
  $("dock-sidechat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("dock-sidechat-input").value.trim();
    if (!q) return;
    $("dock-sidechat-input").value = "";
    appState.sideChatMessages.push({ role: "user", content: q });
    renderSideChat();
    $("dock-sidechat-send").disabled = true;
    try {
      const res = await invoke("run_side_chat", { messages: appState.sideChatMessages });
      appState.sideChatMessages.push({ role: "assistant", content: res.reply || "(无回复)" });
    } catch (err) {
      appState.sideChatMessages.push({ role: "assistant", content: `错误：${String(err)}` });
    } finally {
      $("dock-sidechat-send").disabled = false;
      renderSideChat();
    }
  });

  $("preview-mode-btn").addEventListener("click", () => {
    previewState.rawMode = !previewState.rawMode;
    renderPreviewDrawerBody();
  });
  $("preview-ext-btn").addEventListener("click", () => {
    if (previewState.absPath) invoke("open_file_external", { path: previewState.absPath }).catch((e) => toast(String(e)));
  });
  $("preview-reveal-btn").addEventListener("click", () => {
    if (previewState.absPath) revealPath(previewState.absPath);
  });
  $("preview-drawer-close").addEventListener("click", closePreviewDrawer);

  // ---- Conversations Persistence ----
  function makeConv(workdir) {
    return {
      id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: "新对话",
      updatedAt: Date.now(),
      workdir: workdir || appState.workdir || "",
      turns: 0,
      steps: 0,
      sessionTokens: 0,
      entries: [],
    };
  }

  async function loadConversations() {
    let raw = null;
    try {
      const stored = await invoke("load_conversations");
      if (Array.isArray(stored) && stored.length) raw = stored;
    } catch (e) {}
    if (!raw) {
      try {
        const legacy = JSON.parse(localStorage.getItem(STORAGE_CONVS) || "[]");
        if (Array.isArray(legacy) && legacy.length) raw = legacy;
      } catch (e) {}
    }
    if (raw && raw.length) {
      appState.conversations = raw.map((c) => ({ ...c, workdir: c.workdir ? stripWinPrefix(c.workdir) : "" }));
      appState.activeConvId = appState.conversations[0].id;
      saveConversations();
      return;
    }
    const fresh = makeConv(appState.workdir);
    appState.conversations = [fresh];
    appState.activeConvId = fresh.id;
  }

  function saveConversations() {
    try {
      localStorage.setItem(STORAGE_CONVS, JSON.stringify(appState.conversations));
    } catch (e) {}
    invoke("save_conversations", { list: appState.conversations }).catch(() => {});
  }

  function activeConv() {
    let c = appState.conversations.find((x) => x.id === appState.activeConvId);
    if (!c) {
      c = makeConv(appState.workdir);
      appState.conversations.unshift(c);
      appState.activeConvId = c.id;
    }
    return c;
  }

  function renderConversations() {
    const list = $("conv-list");
    const q = appState.searchQuery.trim().toLowerCase();
    const filtered = appState.conversations.filter((c) => !q || (c.title || "").toLowerCase().includes(q));
    list.innerHTML = "";
    for (const c of filtered) {
      const row = document.createElement("div");
      row.className = "conv-item" + (c.id === appState.activeConvId ? " is-active" : "");
      row.innerHTML = `
        <span class="conv-item__title" title="${esc(c.title)}">${esc(c.title || "新对话")}</span>
        <span class="conv-item__age">${esc(fmtAge(c.updatedAt))}</span>
        <button class="conv-item__del" type="button" title="删除对话">×</button>`;
      row.addEventListener("click", async (e) => {
        if (e.target.closest(".conv-item__del")) {
          e.stopPropagation();
          if (appState.busy) return;
          const confirmed = await appConfirm({
            title: "确认删除",
            msg: `确定要删除对话「${c.title || "新对话"}」吗？此操作不可恢复。`,
            okText: "删除",
            danger: true,
          });
          if (!confirmed) return;
          appState.conversations = appState.conversations.filter((x) => x.id !== c.id);
          if (!appState.conversations.length) appState.conversations.push(makeConv(appState.workdir));
          if (appState.activeConvId === c.id) await switchConversation(appState.conversations[0].id);
          else {
            saveConversations();
            renderConversations();
          }
          return;
        }
        if (c.id === appState.activeConvId) {
          switchTab("chat");
          return;
        }
        if (appState.busy) {
          switchTab("chat");
          return;
        }
        await switchConversation(c.id);
        switchTab("chat");
      });
      list.append(row);
    }
    $("topbar-conv-title").textContent = activeConv().title || "新对话";
  }

  function renderEmptyState() {
    const isKnowledge = (appState.settings.workspace_layout || "engineering") === "knowledge";
    const sub = isKnowledge
      ? "专注知识整理、深度调研、文档撰写与要点汇总，所有内容保留在你的本地电脑。"
      : "在本地工作区安心编写代码、审阅文件或自动测试网页，所有对话与运行数据保留在你的电脑上。";
    const starters = isKnowledge
      ? [
          { cmd: "/research ", title: "深度资料调研 (/research)", desc: "多源搜索梳理事实、对比观点并附来源链接" },
          { cmd: "请阅读当前工作区中的文档与笔记，提炼出结构化核心摘要与待办清单。", title: "整理工作区文档摘要", desc: "汇总关键结论、时间线与行动项" },
          { cmd: "/plan ", title: "梳理写作或研究提纲 (/plan)", desc: "先形成大纲与结构，确认后再展开成文" },
          { cmd: "请帮我润色以下文字，让逻辑更清晰、表达更自然精炼（可直接粘贴或附加文件）：", title: "文字润色与结构排版", desc: "优化行文结构、逻辑连贯性与可读性" },
        ]
      : [
          { cmd: "请浏览当前工作区目录与主要文件，简要总结项目结构和核心模块。", title: "探索工作区项目", desc: "快速梳理目录架构与核心代码" },
          { cmd: "/plan ", title: "先规划实现方案 (/plan)", desc: "只读分析需求，确认步骤后再修改" },
          { cmd: "帮我制作一个简洁美观的交互网页，并在完成后使用可视化浏览器检查排版与控制台报错。", title: "制作并自检网页", desc: "写完自动打开检查布局与报错" },
          { cmd: "/research ", title: "联网资料调研 (/research)", desc: "检索多个网页并附带来源链接总结" },
        ];
    $("chat-thread").innerHTML = `
      <div class="empty-state" id="empty-state">
        <div class="welcome-mark">
          <span></span><span></span>
        </div>
        <h2>你好，今天想推进什么？</h2>
        <p class="welcome-sub">${esc(sub)}</p>
        <div class="welcome-cards">
          ${starters.map((s) => `
            <button class="welcome-card" type="button" data-starter="${esc(s.cmd)}">
              <strong>${esc(s.title)}</strong>
              <span>${esc(s.desc)}</span>
            </button>`).join("")}
        </div>
      </div>`;
  }

  $("chat-thread").addEventListener("click", (e) => {
    const starterBtn = e.target.closest(".welcome-card[data-starter]");
    if (!starterBtn) return;
    const starter = starterBtn.dataset.starter || "";
    if (starter.endsWith(" ")) {
      $("prompt-input").value = starter;
      autoResizePrompt();
      $("prompt-input").focus();
    } else if (!appState.busy) {
      dispatchPromptSubmission(starter, []);
    }
  });

  function renderTodoStages(container, stages) {
    if (!Array.isArray(stages) || !stages.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const doneCnt = stages.filter((s) => s.status === "done").length;
    container.innerHTML = `
      <div class="todo-card__head">✓ 已完成 ${doneCnt} / ${stages.length} 个阶段</div>
      ${stages
        .map((s) => {
          const icon = s.status === "done" ? "✓" : s.status === "in_progress" ? "◐" : "○";
          return `<div class="todo-stage" data-status="${esc(s.status)}"><span>${icon}</span><span>${esc(s.title)}</span></div>`;
        })
        .join("")}`;
  }

  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (!b) return "";
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    return `${b} B`;
  }

  function upsertPreviewArtifact(wrap, info, storeArr = null) {
    const key = stripWinPrefix(info.abs_path || info.rel_path || info.title || "");
    if (Array.isArray(storeArr)) {
      const idx = storeArr.findIndex((p) => stripWinPrefix(p.abs_path || p.rel_path) === key);
      if (idx >= 0) {
        const prev = storeArr[idx];
        info = {
          ...prev,
          ...info,
          added_lines: (prev.added_lines || 0) + (info.added_lines || 0),
          removed_lines: (prev.removed_lines || 0) + (info.removed_lines || 0),
        };
        storeArr[idx] = info;
      } else {
        storeArr.push(info);
      }
    }

    let card = Array.from(wrap.children).find((el) => el.dataset?.fileKey === key);
    if (!card) {
      card = document.createElement("div");
      card.className = "preview-artifact";
      card.dataset.fileKey = key;
      wrap.append(card);
    }

    const sizeTxt = fmtBytes(info.size);
    const addTxt = info.added_lines > 0 ? `<span class="diff-add">+${info.added_lines}</span>` : "";
    const delTxt = info.removed_lines > 0 ? `<span class="diff-del">-${info.removed_lines}</span>` : "";
    const metaParts = [sizeTxt ? `<span>${esc(sizeTxt)}</span>` : "", addTxt, delTxt].filter(Boolean).join(" · ");
    const targetPath = stripWinPrefix(info.abs_path || info.rel_path || "");

    card.innerHTML = `
      <span class="preview-artifact__badge">${esc(info.ext || "file")}</span>
      <div class="preview-artifact__info">
        <span class="preview-artifact__name" title="${esc(targetPath)}">${esc(info.title || info.rel_path)}</span>
        ${metaParts ? `<div class="preview-artifact__meta">${metaParts}</div>` : `<div class="preview-artifact__meta">${esc(targetPath)}</div>`}
      </div>
      <div class="preview-artifact__actions">
        <button class="st-btn st-btn--sm" data-act="preview" type="button">预览</button>
        <div class="split-btn-group">
          <button type="button" data-act="open">打开</button>
          <button type="button" class="split-btn-group__more" data-act="more" title="更多操作"><svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5L6 8L9.5 4.5"/></svg></button>
        </div>
      </div>
      <div class="artifact-menu" hidden>
        <button type="button" data-menu="open">在默认应用中打开</button>
        <button type="button" data-menu="reveal">在文件管理器中显示</button>
        <button type="button" data-menu="copy">复制文件路径</button>
      </div>`;

    const doPreview = async () => {
      try {
        const res = await invoke("read_preview_file", { relPath: info.abs_path || info.rel_path });
        openPreviewDrawer({
          title: info.title || info.rel_path,
          url: stripWinPrefix(res.abs_path || targetPath),
          absPath: res.abs_path || targetPath,
          image: res.kind === "image" ? res.data_url : null,
          html: res.kind === "html" || res.kind === "svg" ? res.content : null,
          text: res.kind === "text" ? res.content : null,
          binary: res.kind === "binary",
        });
      } catch (e) {
        toast("预览失败: " + e);
      }
    };

    card.querySelector('[data-act="preview"]').addEventListener("click", doPreview);
    card.querySelector('[data-act="open"]').addEventListener("click", () => {
      invoke("open_file_external", { path: targetPath }).catch((e) => toast("打开失败: " + e));
    });
    const menu = card.querySelector(".artifact-menu");
    card.querySelector('[data-act="more"]').addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      document.querySelectorAll(".artifact-menu").forEach((m) => { m.hidden = true; });
      menu.hidden = !willOpen;
    });
    menu.addEventListener("click", (e) => {
      e.stopPropagation();
      const act = e.target.closest("button")?.dataset.menu;
      menu.hidden = true;
      if (act === "open") invoke("open_file_external", { path: targetPath }).catch((err) => toast("打开失败: " + err));
      else if (act === "reveal") invoke("reveal_in_explorer", { path: targetPath }).catch((err) => toast("打开目录失败: " + err));
      else if (act === "copy") navigator.clipboard?.writeText(targetPath);
    });
  }

  function appendCompactNoticeCard(info) {
    const empty = $("empty-state");
    if (empty) empty.remove();
    const box = document.createElement("div");
    box.className = "compact-card";
    const srcLabel = info.source === "model" ? "由本地模型归纳" : "本地结构化摘要";
    const pctText = info.before_pct !== undefined
      ? `（约从 ${info.before_pct}% 降至 ${info.after_pct}%）`
      : "";
    const msg = info.ok
      ? `已压缩较早的 ${info.summarized_count} 条消息${pctText} · ${srcLabel}`
      : (info.message || "暂无可压缩的消息");
    box.innerHTML = info.ok && info.summary
      ? `<div class="compact-card__title">🗜 ${esc(msg)}</div><details><summary>查看压缩摘要</summary><pre>${esc(info.summary)}</pre></details>`
      : `<div class="compact-card__title">🗜 ${esc(msg)}</div>`;
    $("chat-thread").append(box);
    scrollBottom();
  }

  function setPendingQuote(role, text) {
    const snippet = String(text || "").replace(/\s+/g, " ").trim();
    if (!snippet) return;
    appState.pendingQuote = { role, text: snippet.slice(0, 600) };
    $("quote-banner-text").textContent = snippet.length > 90 ? snippet.slice(0, 90) + "…" : snippet;
    $("quote-banner").hidden = false;
    $("prompt-input").focus();
  }

  function clearPendingQuote() {
    appState.pendingQuote = null;
    $("quote-banner").hidden = true;
    $("quote-banner-text").textContent = "";
  }

  $("quote-clear-btn").addEventListener("click", clearPendingQuote);

  async function branchConversationAt(entryIdx) {
    if (appState.busy) return;
    const cur = activeConv();
    const clonedEntries = JSON.parse(JSON.stringify((cur.entries || []).slice(0, entryIdx + 1)));
    const branched = makeConv(cur.workdir || appState.workdir);
    branched.title = `${(cur.title || "对话").slice(0, 18)} · 分支`;
    branched.entries = clonedEntries;
    branched.turns = clonedEntries.filter((e) => e.role === "user").length;
    branched.steps = 0;
    branched.sessionTokens = cur.sessionTokens || 0;
    appState.conversations.unshift(branched);
    await switchConversation(branched.id);
    switchTab("chat");
  }

  async function retryAssistantAt(entryIdx) {
    if (appState.busy) return;
    const conv = activeConv();
    let userIdx = -1;
    for (let i = entryIdx; i >= 0; i--) {
      if (conv.entries[i]?.role === "user") {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return;
    const promptText = conv.entries[userIdx].text || "";
    conv.entries = conv.entries.slice(0, userIdx);
    saveConversations();
    await switchConversation(conv.id);
    await dispatchPromptSubmission(promptText, []);
  }

  function buildMessageFooter(ent, idx) {
    const foot = document.createElement("div");
    foot.className = "msg-foot";
    const copySvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="6.5" y="6.5" width="9" height="10" rx="2"/><path d="M13.5 6.5V5a2 2 0 0 0-2-2H5.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1"/></svg>`;
    const retrySvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M16 10a6 6 0 1 1-1.7-4.2L16 7.5"/><path d="M16 3.5v4h-4"/></svg>`;
    const quoteSvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4.5 11.5h3v4h-3v-4c0-2.5 1-4.2 3-5.2M12 11.5h3v4h-3v-4c0-2.5 1-4.2 3-5.2"/></svg>`;
    const branchSvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="15" r="2"/><circle cx="14" cy="13" r="2"/><path d="M6 7v6M6 8c0 2.5 2 3 8 3"/></svg>`;

    const actions = document.createElement("div");
    actions.className = "msg-actions";
    if (ent.role === "assistant") {
      actions.innerHTML = `
        <button class="msg-act-btn" data-mact="copy" type="button" title="复制回答">${copySvg}</button>
        <button class="msg-act-btn" data-mact="retry" type="button" title="重新询问">${retrySvg}</button>
        <button class="msg-act-btn" data-mact="quote" type="button" title="引用回复">${quoteSvg}</button>
        <button class="msg-act-btn" data-mact="branch" type="button" title="从此处分支新对话">${branchSvg}</button>`;
    } else {
      actions.innerHTML = `
        <button class="msg-act-btn" data-mact="copy" type="button" title="复制消息">${copySvg}</button>
        <button class="msg-act-btn" data-mact="quote" type="button" title="引用该消息">${quoteSvg}</button>
        <button class="msg-act-btn" data-mact="branch" type="button" title="从此处分支新对话">${branchSvg}</button>`;
    }

    actions.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-mact]");
      if (!btn) return;
      const act = btn.dataset.mact;
      if (act === "copy") {
        navigator.clipboard?.writeText(ent.text || "");
        btn.classList.add("is-ok");
        setTimeout(() => btn.classList.remove("is-ok"), 1200);
      } else if (act === "quote") {
        setPendingQuote(ent.role, ent.text || "");
      } else if (act === "branch") {
        branchConversationAt(idx);
      } else if (act === "retry") {
        retryAssistantAt(idx);
      }
    });

    foot.append(actions);
    if (ent.role === "assistant" && (ent.statsSummary || ent.telemetryLine)) {
      const stat = document.createElement("span");
      stat.className = "telemetry-line";
      stat.textContent = ent.statsSummary || ent.telemetryLine || "";
      foot.append(stat);
    }
    return foot;
  }

  function renderConversationThread(conv) {
    const thread = $("chat-thread");
    thread.innerHTML = "";
    if (!conv.entries || !conv.entries.length) {
      renderEmptyState();
      return;
    }
    conv.entries.forEach((ent, idx) => {
      if (ent.role === "compact") {
        appendCompactNoticeCard(ent);
      } else if (ent.role === "user") {
        const userMsg = document.createElement("div");
        userMsg.className = "msg msg--user";
        const attHtml = Array.isArray(ent.attachments) && ent.attachments.length
          ? `<div class="msg__atts">${ent.attachments.map((a) => `<span class="msg__att-tag">${esc(a.name)}</span>`).join("")}</div>`
          : "";
        userMsg.innerHTML = `${attHtml}<div class="msg__bubble">${esc(ent.text || "")}</div>`;
        userMsg.append(buildMessageFooter(ent, idx));
        thread.append(userMsg);
      } else {
        const card = createAssistantCard();
        if (ent.thinking) {
          card.thinkingText = ent.thinking;
          card.thinkBody.hidden = false;
          card.thinkBody.textContent = ent.thinking;
        }
        if (Array.isArray(ent.tools)) {
          for (const t of ent.tools) {
            const tc = document.createElement("div");
            tc.className = "tool-card" + (t.ok === false ? " is-failed" : "");
            const argStr = JSON.stringify(t.args || {});
            const cls = t.ok === false ? "tool-badge--err" : "tool-badge--ok";
            const txt = t.ok === false ? "失败" : "成功";
            tc.innerHTML = `
              <div class="tool-card__head">
                <span class="tool-card__name">${esc(t.name)}</span>
                <span class="tool-card__preview">${esc(argStr)}</span>
                <span class="tool-badge ${cls}">${txt}</span>
              </div>
              <div class="tool-card__body">${esc("ARGS:\n" + argStr + "\n\nRESULT:\n" + JSON.stringify(t.result || {}, null, 2))}</div>`;
            card.toolsWrap.append(tc);
          }
        }
        if (Array.isArray(ent.todos) && ent.todos.length) renderTodoStages(card.todoEl, ent.todos);
        if (Array.isArray(ent.previews)) ent.previews.forEach((p) => upsertPreviewArtifact(card.previewsWrap, p));
        card.answerText = ent.text || "";
        card.mdEl.innerHTML = renderMarkdown(card.answerText);
        card.summaryLabel.textContent = ent.summaryText || `已工作 ${fmtSecs(ent.elapsedMs || 1000)}`;
        card.footEl.replaceWith(buildMessageFooter(ent, idx));
      }
    });
    scrollBottom();
  }

  function clearApprovalDock() {
    const dock = $("approval-dock");
    if (!dock) return;
    dock.innerHTML = "";
    dock.hidden = true;
  }

  async function switchConversation(convId) {
    stopLoopCommand(true);
    clearApprovalDock();
    appState.activeConvId = convId;
    const conv = activeConv();
    const turns = (conv.entries || [])
      .filter((e) => e.role === "user" || e.role === "compact" || (e.role === "assistant" && e.text))
      .map((e) => e.role === "compact"
        ? { role: "user", content: `<compacted-summary>\n${e.summary || ""}\n</compacted-summary>` }
        : { role: e.role, content: e.text || "" });
    try {
      await invoke("sync_conversation", {
        turns,
        workdir: conv.workdir || appState.workdir || null,
        turnCount: conv.turns || 0,
        stepCount: conv.steps || 0,
        sessionTokens: conv.sessionTokens || 0,
      });
    } catch (e) {}
    if (conv.workdir) updateWorkdirUI(conv.workdir);
    renderConversationThread(conv);
    renderConversations();
    updateTelemetryDisplays({});
    saveConversations();
  }

  // ---- Navigation & Sidebar ----
  function switchTab(tabName) {
    appState.activeTab = tabName;
    document.querySelectorAll(".sb-nav-item").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === tabName));
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("is-active"));
    const target = $("view-" + tabName);
    if (target) target.classList.add("is-active");

    if (appState.monTimer) {
      clearInterval(appState.monTimer);
      appState.monTimer = null;
    }
    if (appState.srvTimer) {
      clearInterval(appState.srvTimer);
      appState.srvTimer = null;
    }
    if (tabName === "workspace") loadWorkspaceFiles(appState.wsSubPath || ".");
    if (tabName === "monitor") {
      refreshMonitorDashboard().catch(() => {});
      appState.monTimer = setInterval(() => refreshMonitorDashboard().catch(() => {}), 1000);
    }
    if (tabName === "serving") {
      refreshServingView().catch(() => {});
      appState.srvTimer = setInterval(() => refreshServingView().catch(() => {}), 2500);
    }
  }

  document.querySelectorAll(".sb-nav-item[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll("[data-close-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.closeView || "chat"));
  });

  $("sb-model-open").addEventListener("click", () => switchTab("models"));
  $("topbar-conv-title").addEventListener("click", () => switchTab("chat"));
  $("topbar-model-chip").addEventListener("click", () => switchTab("models"));
  $("cs-ready-btn").addEventListener("click", () => switchTab("models"));
  $("ws-open-btn").addEventListener("click", () => {
    switchTab(appState.activeTab === "workspace" ? "chat" : "workspace");
  });
  $("ws-close-btn").addEventListener("click", () => switchTab("chat"));
  $("ws-preview-close").addEventListener("click", () => { $("ws-file-preview").hidden = true; });

  $("sidebar-collapse-btn").addEventListener("click", () => {
    $("app-shell").classList.add("is-collapsed");
    $("sidebar-expand-btn").hidden = false;
  });
  $("sidebar-expand-btn").addEventListener("click", () => {
    $("app-shell").classList.remove("is-collapsed");
    $("app-shell").classList.remove("is-focus");
    if (appState.settings.focus_mode) {
      appState.settings.focus_mode = false;
      if ($("set-focus-mode")) $("set-focus-mode").checked = false;
      invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
    }
    $("sidebar-expand-btn").hidden = true;
  });

  $("conv-search-toggle").addEventListener("click", () => {
    const wrap = $("conv-search-wrap");
    wrap.hidden = !wrap.hidden;
    if (!wrap.hidden) $("conv-search-input").focus();
    else {
      $("conv-search-input").value = "";
      appState.searchQuery = "";
      renderConversations();
    }
  });
  $("conv-search-input").addEventListener("input", (e) => {
    appState.searchQuery = e.target.value || "";
    renderConversations();
  });

  $("theme-btn").addEventListener("click", () => {
    const cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    const next = cur === "dark" ? "light" : "dark";
    appState.settings.theme = next;
    applyThemeChoice(next, true);
  });

  // ---- Popovers ----
  function closeAllPopovers() {
    ["plus-menu", "slash-menu", "effort-menu", "perm-menu"].forEach((id) => {
      const el = $(id);
      if (el) el.hidden = true;
    });
    $("effort-btn").classList.remove("is-open");
    $("perm-btn").classList.remove("is-open");
  }

  function togglePopover(menuId, btnId) {
    const menu = $(menuId);
    const wasOpen = !menu.hidden;
    closeAllPopovers();
    if (!wasOpen) {
      menu.hidden = false;
      if (btnId) $(btnId).classList.add("is-open");
    }
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".composer-shell")) closeAllPopovers();
  });

  $("plus-btn").addEventListener("click", (e) => { e.stopPropagation(); togglePopover("plus-menu"); });
  $("effort-btn").addEventListener("click", (e) => { e.stopPropagation(); togglePopover("effort-menu", "effort-btn"); });
  $("perm-btn").addEventListener("click", (e) => { e.stopPropagation(); togglePopover("perm-menu", "perm-btn"); });

  function updateEffortUI(effort) {
    appState.reasoningEffort = effort;
    $("effort-label").textContent = EFFORT_LABELS[effort] || effort;
    $("effort-menu").querySelectorAll(".popover-option").forEach((b) => b.classList.toggle("is-selected", b.dataset.effort === effort));
  }

  $("effort-menu").querySelectorAll(".popover-option").forEach((btn) => {
    btn.addEventListener("click", async () => {
      closeAllPopovers();
      updateEffortUI(await invoke("set_reasoning_effort", { effort: btn.dataset.effort }));
    });
  });

  function updatePermissionUI(mode) {
    appState.permissionMode = mode;
    $("perm-label").textContent = PERM_LABELS[mode] || mode;
    $("perm-menu").querySelectorAll(".popover-perm-item").forEach((b) => b.classList.toggle("is-selected", b.dataset.perm === mode));
  }

  $("perm-menu").querySelectorAll(".popover-perm-item").forEach((btn) => {
    btn.addEventListener("click", async () => {
      closeAllPopovers();
      updatePermissionUI(await invoke("set_permission_mode", { mode: btn.dataset.perm }));
    });
  });

  // ---- Attachments ----
  function renderAttachments() {
    const row = $("attachments-row");
    if (!appState.attachments.length) {
      row.hidden = true;
      row.innerHTML = "";
      return;
    }
    row.hidden = false;
    row.innerHTML = appState.attachments.map((a, idx) => {
      if (a.kind === "image" && a.data_url) {
        return `<span class="att-chip att-chip--img" title="${esc(a.path || a.name)}"><img class="att-chip__thumb" src="${esc(a.data_url)}" alt="${esc(a.name)}"><button class="att-chip__rm" type="button" data-idx="${idx}" title="移除">×</button></span>`;
      }
      return `<span class="att-chip" title="${esc(a.path || a.name)}"><span>${a.kind === "folder" ? "📁" : "📎"}</span><span>${esc(a.name)}</span><button class="att-chip__rm" type="button" data-idx="${idx}">×</button></span>`;
    }).join("");
  }

  $("attachments-row").addEventListener("click", (e) => {
    const rm = e.target.closest(".att-chip__rm");
    if (!rm) return;
    appState.attachments.splice(Number(rm.dataset.idx), 1);
    renderAttachments();
  });

  async function pickFilesAndAttach() {
    closeAllPopovers();
    if (!tauriDialog?.open) return;
    const picked = await tauriDialog.open({ directory: false, multiple: true });
    const paths = Array.isArray(picked) ? picked : (typeof picked === "string" && picked ? [picked] : []);
    for (const p of paths) {
      try {
        appState.attachments.push(await invoke("read_attachment_preview", { path: p }));
      } catch (err) {
        appState.attachments.push({ kind: "text", name: p.split(/[\\/]/).pop() || p, path: p, text: String(err) });
      }
    }
    renderAttachments();
    $("prompt-input").focus();
  }

  async function pickFolderForWorkdir(asAttachment = false) {
    closeAllPopovers();
    if (!tauriDialog?.open) return;
    try {
      const picked = await tauriDialog.open({ directory: true, multiple: false });
      if (typeof picked !== "string" || !picked) return;
      const resolved = stripWinPrefix(await invoke("set_workdir", { path: picked }));
      appState.wsSubPath = ".";
      updateWorkdirUI(resolved);
      if (asAttachment) {
        const folderName = resolved.split(/[\\/]/).filter(Boolean).pop() || resolved;
        appState.attachments.push({ kind: "folder", name: folderName, path: resolved });
        renderAttachments();
      }
      if (appState.activeTab === "workspace") loadWorkspaceFiles(".");
      $("prompt-input").focus();
    } catch (err) {
      toast("切换工作区失败: " + err);
    }
  }

  $("menu-add-file").addEventListener("click", pickFilesAndAttach);
  $("menu-add-folder").addEventListener("click", () => pickFolderForWorkdir(true));
  $("workdir-pick-btn").addEventListener("click", () => pickFolderForWorkdir(false));
  $("workdir-chip").addEventListener("click", () => pickFolderForWorkdir(false));
  $("ws-pick-btn2").addEventListener("click", () => pickFolderForWorkdir(false));

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      pickFilesAndAttach();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      if (!$("preview-drawer").hidden && appState.activeDockTab === "preview") closePreviewDrawer();
      else if (appState.lastBrowserFrame) openPreviewDrawer(appState.lastBrowserFrame);
      else openRightDock("preview");
    } else if (e.ctrlKey && e.key === ";") {
      e.preventDefault();
      if (!$("preview-drawer").hidden && appState.activeDockTab === "sidechat") closePreviewDrawer();
      else openRightDock("sidechat");
    } else if (e.ctrlKey && e.key === ",") {
      e.preventDefault();
      openSettingsModal();
    } else if (e.key === "Escape") {
      if (!$("connect-app-modal").hidden) $("connect-app-modal").hidden = true;
      else if (!$("settings-modal").hidden) closeSettingsModal();
      else if (!$("preview-drawer").hidden) closePreviewDrawer();
      else if (appState.activeTab !== "chat") switchTab("chat");
    }
  });

  const composerEl = $("composer");
  composerEl.addEventListener("dragover", (e) => { e.preventDefault(); composerEl.classList.add("is-dragover"); });
  composerEl.addEventListener("dragleave", () => composerEl.classList.remove("is-dragover"));
  composerEl.addEventListener("drop", async (e) => {
    e.preventDefault();
    composerEl.classList.remove("is-dragover");
    for (const f of Array.from(e.dataTransfer?.files || [])) {
      if (f.type.startsWith("image/") && f.size <= 4 * 1024 * 1024) {
        const dataUrl = await new Promise((res) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result || ""));
          r.readAsDataURL(f);
        });
        appState.attachments.push({ kind: "image", name: f.name, data_url: dataUrl });
      } else if (f.size <= 128 * 1024) {
        appState.attachments.push({ kind: "text", name: f.name, text: (await f.text()).slice(0, 40000) });
      }
    }
    renderAttachments();
  });

  async function attachPaths(paths) {
    for (const p of paths) {
      try {
        appState.attachments.push(await invoke("read_attachment_preview", { path: p }));
      } catch (err) {
        appState.attachments.push({ kind: "text", name: p.split(/[\\/]/).pop() || p, path: p, text: String(err) });
      }
    }
    renderAttachments();
    $("prompt-input").focus();
  }

  if (tauriEvent?.listen) {
    tauriEvent.listen("tauri://drag-enter", () => composerEl.classList.add("is-dragover"));
    tauriEvent.listen("tauri://drag-leave", () => composerEl.classList.remove("is-dragover"));
    tauriEvent.listen("tauri://drag-drop", async ({ payload }) => {
      composerEl.classList.remove("is-dragover");
      const paths = Array.isArray(payload?.paths) ? payload.paths : [];
      if (paths.length) await attachPaths(paths);
    });
  }

  // ---- Composer Auto-Resize & Slash Commands ----
  function autoResizePrompt() {
    const ta = $("prompt-input");
    if (!ta) return;
    ta.style.height = "auto";
    const maxH = Math.min(260, Math.max(140, Math.floor(window.innerHeight * 0.34)));
    const next = Math.min(maxH, Math.max(44, ta.scrollHeight));
    ta.style.height = `${next}px`;
    ta.style.overflowY = ta.scrollHeight > maxH ? "auto" : "hidden";
  }

  let slashCursor = 0;
  let activeLoop = null;

  function stopLoopCommand(silent = false) {
    if (activeLoop?.timer) {
      clearInterval(activeLoop.timer);
      activeLoop = null;
    }
    $("loop-banner").hidden = true;
    if (!silent) {
      appendCompactNoticeCard({ ok: false, message: "已停止 /loop 定时循环任务。" });
    }
  }

  $("loop-stop-btn").addEventListener("click", () => stopLoopCommand(false));

  function parseLoopSpec(rest) {
    const trimmed = String(rest || "").trim();
    if (!trimmed || /^stop$/i.test(trimmed)) return { stop: true };
    const m = /^(\d+)\s*([smh])\s+([\s\S]+)$/i.exec(trimmed);
    let intervalMs = 10 * 60 * 1000;
    let prompt = trimmed;
    if (m) {
      const n = Math.max(1, Number(m[1]));
      const unit = m[2].toLowerCase();
      intervalMs = unit === "s" ? Math.max(10_000, n * 1000) : unit === "h" ? n * 3600_000 : n * 60_000;
      prompt = m[3].trim();
    }
    return { stop: false, intervalMs, prompt };
  }

  function startLoopCommand(rest) {
    const spec = parseLoopSpec(rest);
    if (spec.stop) {
      stopLoopCommand(false);
      return;
    }
    stopLoopCommand(true);
    const labelMs = spec.intervalMs >= 60_000 ? `${Math.round(spec.intervalMs / 60_000)} 分钟` : `${Math.round(spec.intervalMs / 1000)} 秒`;
    $("loop-banner-text").textContent = `🔄 定时循环中（每 ${labelMs}）: ${spec.prompt}`;
    $("loop-banner").hidden = false;
    activeLoop = {
      prompt: spec.prompt,
      timer: setInterval(() => {
        if (!appState.busy) {
          dispatchPromptSubmission(spec.prompt, []);
        }
      }, spec.intervalMs),
    };
    if (!appState.busy) {
      dispatchPromptSubmission(spec.prompt, []);
    }
  }

  async function runCompactCommand() {
    if (appState.busy) {
      appendCompactNoticeCard({ ok: false, message: "当前正在生成回答，请等待完成后再执行 /compact。" });
      return;
    }
    try {
      const res = await invoke("compact_conversation", { maxContext: appState.maxContext || 262144 });
      if (!res?.ok) {
        appendCompactNoticeCard(res || { ok: false, message: "暂无可压缩的历史消息。" });
        return;
      }
      const conv = activeConv();
      conv.entries.push({
        role: "compact",
        ok: true,
        summarized_count: res.summarized_count,
        before_pct: res.before_pct,
        after_pct: res.after_pct,
        source: res.source,
        summary: res.summary,
      });
      conv.sessionTokens = res.after_tokens ?? conv.sessionTokens;
      conv.updatedAt = Date.now();
      saveConversations();
      appendCompactNoticeCard(res);
      updateTelemetryDisplays({
        turns: conv.turns,
        steps: conv.steps,
        prompt_tokens: res.after_tokens,
        session_tokens: conv.sessionTokens,
      });
    } catch (err) {
      appendCompactNoticeCard({ ok: false, message: "压缩失败：" + String(err) });
    }
  }

  async function pickPreviewLocalFile() {
    if (!tauriDialog?.open) return;
    const picked = await tauriDialog.open({ directory: false, multiple: false, defaultPath: appState.workdir || undefined });
    if (typeof picked !== "string" || !picked) return;
    try {
      const res = await invoke("read_preview_file", { relPath: picked });
      const clean = stripWinPrefix(res.abs_path || picked);
      openPreviewDrawer({
        title: clean.split(/[\\/]/).pop() || clean,
        url: clean,
        absPath: clean,
        image: res.kind === "image" ? res.data_url : null,
        html: res.kind === "html" || res.kind === "svg" ? res.content : null,
        text: res.kind === "text" ? res.content : null,
        binary: res.kind === "binary",
      });
    } catch (err) {
      toast("无法预览文件: " + err);
    }
  }

  async function openWebsitePreview(rawUrl = "") {
    let url = String(rawUrl || "").trim();
    if (!url) {
      url = (await appPrompt({
        title: "打开网页预览",
        msg: "请输入要在右侧预览栏打开的网址（例如 http://localhost:3000 或 https://...）：",
        defaultValue: "https://",
        okText: "打开",
      })) || "";
      url = url.trim();
    }
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const safeUrl = url;
    openPreviewDrawer({
      title: safeUrl.replace(/^https?:\/\//i, "").split("/")[0] || "网页预览",
      url: safeUrl,
      html: `<!doctype html><html><body style="margin:0;height:100vh;display:flex;flex-direction:column;font-family:sans-serif;background:#f8fafc;">
        <div style="padding:8px 12px;font-size:12px;color:#475569;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;">
          <span>若目标站点禁止内嵌iframe，请使用浏览器工具或点击外部打开</span>
          <a href="${esc(safeUrl)}" target="_blank" rel="noopener" style="color:#0284c7;text-decoration:none;font-weight:600;">在外部浏览器打开 ↗</a>
        </div>
        <iframe src="${esc(safeUrl)}" style="flex:1;border:none;width:100%;background:#fff;"></iframe>
      </body></html>`,
    });
  }

  async function exportActiveConversation() {
    const conv = activeConv();
    if (!conv?.entries?.length) {
      appendCompactNoticeCard({ ok: false, message: "当前对话还没有可导出的消息。" });
      return;
    }
    const md = [`# ${conv.title || "Strata 对话导出"}`, ""];
    for (const ent of conv.entries) {
      if (ent.role === "compact") {
        md.push(`> **[上下文压缩摘要]** 已浓缩 ${ent.summarized_count} 条历史消息\n\n${ent.summary || ""}\n`);
      } else if (ent.role === "user") {
        md.push(`## 用户\n\n${ent.text || ""}\n`);
      } else {
        md.push(`## 助手\n\n${ent.text || ""}\n`);
      }
    }
    const content = md.join("\n");
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(conv.title || "strata-chat").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  function showSlashHelpCard() {
    const cmds = buildSlashItems("");
    const lines = cmds.map((c) => `- **${c.cmd}**：${c.desc}`).join("\n");
    const empty = $("empty-state");
    if (empty) empty.remove();
    const box = document.createElement("div");
    box.className = "compact-card";
    box.innerHTML = `<div class="compact-card__title">⌘ 可用斜杠命令列表</div><div class="md-body">${renderMarkdown(lines)}</div>`;
    $("chat-thread").append(box);
    scrollBottom();
  }

  function buildSlashItems(filter = "") {
    const builtins = [
      { cmd: "/compact", desc: "压缩较早的对话消息以释放上下文空间", immediate: true, action: () => runCompactCommand() },
      { cmd: "/goal", desc: "设定长期目标并让助手持续执行直到完成", action: () => { $("prompt-input").value = "/goal "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/plan", desc: "先制定分步计划，确认后再开始修改文件", action: () => { $("prompt-input").value = "/plan "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/research", desc: "联网检索并整理带参考来源的深度回答", action: () => { $("prompt-input").value = "/research "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/time-skip", desc: "尝试替代方案并与当前实现进行对比验证", action: () => { $("prompt-input").value = "/time-skip "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/loop", desc: "按间隔定时自动执行（例如 /loop 10m 检查构建 或 /loop stop）", action: () => { $("prompt-input").value = "/loop 10m "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/website", desc: "在右侧预览栏打开网页 URL", immediate: true, action: () => openWebsitePreview("") },
      { cmd: "/preview", desc: "在右侧预览栏打开本地文件", immediate: true, action: () => pickPreviewLocalFile() },
      { cmd: "/new", desc: "开启新对话并保留当前对话记录", immediate: true, action: () => createNewConversation() },
      { cmd: "/clear", desc: "清空当前上下文并开启新对话", immediate: true, action: () => createNewConversation() },
      { cmd: "/stop", desc: "停止当前生成的回答或后台定时循环", immediate: true, action: async () => { stopLoopCommand(true); await invoke("stop_chat"); } },
      { cmd: "/export", desc: "将当前对话导出为 Markdown 文件", immediate: true, action: () => exportActiveConversation() },
      { cmd: "/model", desc: "打开本地模型与配置面板（/tune）", immediate: true, action: () => switchTab("models") },
      { cmd: "/serve", desc: "打开 API 服务网关与请求日志", immediate: true, action: () => switchTab("serving") },
      { cmd: "/monitor", desc: "打开 Strata 实时硬件与推理监控", immediate: true, action: () => switchTab("monitor") },
      { cmd: "/plugins", desc: "打开插件与 Strata 工具套件开关", immediate: true, action: () => switchTab("plugins") },
      { cmd: "/skills", desc: "查看并管理技能与自定义指令", immediate: true, action: () => openSettingsModal("tools") },
      { cmd: "/workdir", desc: "切换当前工作区文件夹", immediate: true, action: () => pickFolderForWorkdir(false) },
      { cmd: "/workspace", desc: "查看当前工作区文件目录", immediate: true, action: () => switchTab("workspace") },
      { cmd: "/prompt", desc: "查看或修改系统提示词", immediate: true, action: () => switchTab("models") },
      { cmd: "/theme", desc: "快速切换浅色 / 深色主题", immediate: true, action: () => $("theme-btn").click() },
      { cmd: "/focus", desc: "开启 / 退出专注对话模式（隐藏左侧边栏）", immediate: true, action: () => {
        const next = !appState.settings.focus_mode;
        appState.settings.focus_mode = next;
        applyAppearanceSettings(appState.settings);
        invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
      } },
      { cmd: "/settings", desc: "打开设置窗口 (外观 / 模型 / 上下文 / 工具 / 存储)", immediate: true, action: () => openSettingsModal("appearance") },
      { cmd: "/help", desc: "列出所有可用斜杠命令说明", immediate: true, action: () => showSlashHelpCard() },
    ];
    for (const p of appState.plugins) {
      if (p.manifest.enabled && Array.isArray(p.manifest.snippets)) {
        for (const s of p.manifest.snippets) {
          builtins.push({
            cmd: `/${s.label}`,
            desc: s.prompt,
            action: () => { $("prompt-input").value = s.prompt || ""; $("prompt-input").focus(); autoResizePrompt(); },
          });
        }
      }
    }
    // Custom slash commands discovered from OpenCode / Claude / Strata command folders.
    for (const c of (appState.harness?.commands || [])) {
      if (!c.name) continue;
      builtins.push({
        cmd: `/${c.name}`,
        desc: c.description || "自定义命令",
        action: () => {
          const input = $("prompt-input");
          const tpl = c.template || "";
          const idx = tpl.indexOf("$ARGUMENTS");
          input.value = idx >= 0 ? tpl.replace("$ARGUMENTS", "") : tpl;
          input.focus();
          autoResizePrompt();
          if (idx >= 0) {
            const pos = tpl.slice(0, idx).length;
            input.setSelectionRange(pos, pos);
          }
        },
      });
    }
    const q = filter.trim().toLowerCase();
    return builtins.filter((it) => !q || it.cmd.toLowerCase().includes(q) || it.desc.toLowerCase().includes(q));
  }

  function renderSlashHighlight(menu) {
    const btns = Array.from(menu.querySelectorAll(".popover-option"));
    btns.forEach((b, i) => b.classList.toggle("is-selected", i === slashCursor));
    btns[slashCursor]?.scrollIntoView({ block: "nearest" });
  }

  function openSlashMenu(filter = "") {
    const items = buildSlashItems(filter);
    const menu = $("slash-menu");
    if (!items.length) { menu.hidden = true; return; }
    slashCursor = 0;
    closeAllPopovers();
    menu.hidden = false;
    menu.innerHTML = `<div class="popover-head">斜杠命令与快捷指令</div>` + items.map((it, i) => `
      <button class="popover-option ${i === 0 ? "is-selected" : ""}" type="button" data-sidx="${i}">
        <span class="popover-option__main">${esc(it.cmd)}</span>
        <span class="popover-option__sub">${esc(it.desc)}</span>
      </button>`).join("");
    menu.querySelectorAll(".popover-option").forEach((btn) => {
      btn.addEventListener("mouseenter", () => {
        slashCursor = Number(btn.dataset.sidx);
        renderSlashHighlight(menu);
      });
      btn.addEventListener("click", () => {
        const picked = items[Number(btn.dataset.sidx)];
        closeAllPopovers();
        if ($("prompt-input").value.startsWith("/")) $("prompt-input").value = "";
        autoResizePrompt();
        picked?.action();
      });
    });
  }

  $("menu-slash-cmd").addEventListener("click", (e) => {
    e.stopPropagation();
    openSlashMenu("");
    $("prompt-input").focus();
  });

  $("prompt-input").addEventListener("input", (e) => {
    autoResizePrompt();
    const v = e.target.value;
    if (v.startsWith("/") && !/\s/.test(v) && !v.includes("\n")) openSlashMenu(v);
    else if (!$("slash-menu").hidden) $("slash-menu").hidden = true;
  });

  // ---- Configs & System Prompt ----
  function updateWorkdirUI(resolved) {
    const clean = stripWinPrefix(resolved);
    appState.workdir = clean;
    const leaf = clean ? clean.split(/[\\/]/).filter(Boolean).pop() || clean : "-";
    $("workdir-name").textContent = leaf;
    $("workdir-path-short").textContent = clean || "-";
    $("workdir-chip").title = clean || "-";
    $("workdir-input").value = clean || "";
    activeConv().workdir = clean || "";
    saveConversations();
    loadHarness(true);
    if ($("set-model-summary")) renderSettingsStorage();
  }

  // ---- Explorer integration: reveal files/folders in Windows Explorer ----
  async function revealPath(path) {
    if (!path) return;
    try {
      await invoke("reveal_in_explorer", { path });
    } catch (err) {
      toast("无法在资源管理器中定位: " + err);
    }
  }

  // ---- Harness compatibility layer (OpenCode / Claude / Codex / Gemini) ----
  async function loadHarness(force = false) {
    const wd = appState.workdir || "";
    if (!force && appState.harness && appState.harnessWorkdir === wd) return appState.harness;
    try {
      const info = await invoke("get_harness_info");
      appState.harness = info || null;
      appState.harnessWorkdir = wd;
    } catch (err) {
      appState.harness = null;
      appState.harnessWorkdir = wd;
    }
    if (!$("settings-modal").hidden && document.querySelector('.settings-nav__item.is-active')?.dataset.stab === "tools") {
      renderSettingsHarness();
    }
    return appState.harness;
  }

  function applyConfigToForm(cfg, idx) {
    appState.selectedConfig = cfg;
    if (typeof idx === "number") appState.selectedIdx = idx;
    if (!cfg) return;

    $("profile-select").value = String(appState.selectedIdx);
    $("composer-model-select").value = String(appState.selectedIdx);
    $("cfg-path-note").textContent = cfg.path;
    $("sb-model-title").textContent = cfg.id;
    $("sb-model-sub").textContent = cfg.model_name;
    $("topbar-model-name").textContent = cfg.id;

    const k = cfg.knobs || {};
    appState.maxContext = Number(k.max_context || 262144) || 262144;

    // 1. Context, VRAM & Expert Cache
    $("k-kv").value = k.kv || "q4_0";
    $("k-max-context").value = k.max_context || "262144";
    $("k-expert-cache").value = k.expert_cache || "960";
    $("k-vram-reserve-mib").value = k.vram_reserve_mib || "";
    $("k-conv-cache").value = k.conversation_cache_mib || "4096";
    $("k-conv-min-tokens").value = k.conversation_cache_min_tokens || "";
    $("k-kv-resident").value = k.kv_resident || "";
    $("k-kv-grow").checked = Boolean(k.kv_grow);
    $("k-expert-per-layer").checked = Boolean(k.expert_cache_per_layer);
    $("k-prompt-spread").checked = Boolean(k.prompt_cache_spread);
    $("k-vram-elastic").checked = k.vram_elastic !== false && k.vram_elastic !== null ? Boolean(k.vram_elastic) : false;

    // 2. Performance, Drafting & CPU
    $("k-drafting").value = k.drafting || (k.mtp_enabled ? "mtp" : "off");
    $("k-prefill").value = k.prefill || "2048";
    $("k-mtp-spec").value = k.mtp_spec || "";
    $("k-spec-min-p").value = k.spec_min_p || "";
    $("k-qwen4-mtp").value = k.qwen4_mtp_path || "";
    $("k-df2-spec").value = k.dflash2_spec || "";
    $("k-df2-conf").value = k.dflash2_conf || "";
    $("k-df2-tap").value = k.dflash2_tap || "";
    $("k-df2-model").value = k.dflash2_model || "";
    $("k-affinity").value = k.pool_affinity || "p-cores";
    $("k-host-core").value = k.host_core || "last";
    $("k-q4-loop").value = k.q4_loop || "off";
    $("k-batch-mtp").checked = Boolean(k.batch_mtp);
    updateDraftingModeUI();

    // 3. Responses, Thinking & Sampling
    $("k-thinking").value = k.thinking || "on";
    $("k-effort").value = k.effort || "high";
    $("k-reasoning-budget").value = k.reasoning_budget_tokens ?? "";
    $("k-effort-pos").value = k.effort_position || "";
    $("k-undeclared").value = k.undeclared_tool_calls || "call";
    $("k-anthropic-thinking").value = k.anthropic_thinking || "";
    $("k-fit-max-tokens").checked = k.fit_max_tokens !== false;
    $("k-s-temp").value = k.sample_temperature ?? "";
    $("k-s-top-p").value = k.sample_top_p ?? "";
    $("k-s-top-k").value = k.sample_top_k ?? "";
    $("k-s-min-p").value = k.sample_min_p ?? "";
    $("k-s-rep").value = k.sample_repetition_penalty ?? "";
    $("k-s-pres").value = k.sample_presence_penalty ?? "";
    $("k-s-freq").value = k.sample_frequency_penalty ?? "";
    $("k-s-seed").value = k.sample_seed ?? "";

    // 4. Serving & Tools
    $("k-port").value = k.port || cfg.port || 8080;
    $("k-aliases").value = Array.isArray(k.aliases) ? k.aliases.join(", ") : "";
    $("k-parallel").value = k.parallel ?? "";
    $("k-idle-unload").value = k.idle_unload_s ?? "";
    $("k-silence-s").value = k.engine_silence_s ?? "";
    $("k-mcp-timeout").value = k.mcp_timeout_s ?? "";
    $("k-mcp-rounds").value = k.mcp_max_rounds ?? "";
    $("k-mcp-chars").value = k.mcp_max_result_chars ?? "";
    $("k-lazy-load").checked = Boolean(k.lazy_load);
    $("k-api-monitor").checked = Boolean(k.api_monitor);

    // 5. Env Switches
    renderEnvRows(k.env || {});
    if (!$("cfg-json-box").hidden) loadRawJsonFromDisk().catch(() => {});

    renderKV($("api-info-list"), [
      ["OpenAI API 地址", `http://127.0.0.1:${appState.servingState?.port || 47831}/v1`],
      ["后端直连地址", `http://127.0.0.1:${cfg.port}/v1`],
      ["模型 ID", cfg.model_name],
      ["鉴权说明", appState.servingState?.api_key_set ? "已设置自定义 API 密钥" : "本机默认免密钥直连（可在 API 服务页面配置密钥）"],
    ]);
    updateTelemetryDisplays(appState.lastMetrics);
  }

  function renderProfileSelect() {
    $("profile-select").innerHTML = appState.configs
      .map((c, idx) => `<option value="${idx}">${esc(c.id)} (${esc(c.model_name)})</option>`)
      .join("");
    $("composer-model-select").innerHTML = appState.configs
      .map((c, idx) => `<option value="${idx}">${esc(c.id)}</option>`)
      .join("");
    if (appState.configs.length) {
      const idx = Math.min(appState.selectedIdx, appState.configs.length - 1);
      applyConfigToForm(appState.configs[idx], idx);
    }
  }

  async function selectConfigByIndex(idx) {
    const cfg = appState.configs[idx];
    if (!cfg) return;
    applyConfigToForm(cfg, idx);
    appState.settings.last_profile_id = cfg.id;
    invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
    try {
      await invoke("set_model_profile", { modelName: cfg.model_name, configPath: cfg.path, port: cfg.port });
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
    } catch (e) {}
  }

  $("profile-select").addEventListener("change", () => selectConfigByIndex(Number($("profile-select").value)));
  $("composer-model-select").addEventListener("change", () => selectConfigByIndex(Number($("composer-model-select").value)));

  function fillPromptPanel(pcfg) {
    $("builtin-prompt-input").value = pcfg.builtin_override || pcfg.builtin_default || "";
  }

  $("prompt-save-btn").addEventListener("click", async () => {
    await invoke("save_builtin_prompt_config", { builtin: $("builtin-prompt-input").value });
    const res = await invoke("save_system_prompt_config", { custom: $("custom-prompt-input").value });
    fillPromptPanel(res);
    toast("系统提示词已保存并生效");
  });

  $("builtin-prompt-reset-btn").addEventListener("click", async () => {
    const res = await invoke("save_builtin_prompt_config", { builtin: "" });
    fillPromptPanel(res);
  });

  // ---- Plugins (Fig 1 Collapsible Builtin Badge + Clear Descriptions) ----
  $("builtin-tools-toggle").addEventListener("click", () => {
    const list = $("builtin-plugin-list");
    const open = list.hidden;
    list.hidden = !open;
    $("builtin-tools-toggle").setAttribute("aria-expanded", String(open));
    $("builtin-tools-chev").textContent = open ? "▾ 点击收起" : "▸ 点击展开";
  });

  function renderPlugins() {
    const builtinList = $("builtin-plugin-list");
    const customList = $("custom-plugin-list");
    const enabledCount = appState.plugins.filter((p) => p.manifest.enabled).length;
    $("plugin-count-badge").textContent = String(enabledCount);

    const builtins = appState.plugins.filter((p) => p.manifest.id.startsWith("strata-"));
    const customs = appState.plugins.filter((p) => !p.manifest.id.startsWith("strata-"));
    const enabledBuiltins = builtins.filter((p) => p.manifest.enabled).length;
    $("builtin-tools-badge").textContent = `${enabledBuiltins} / ${builtins.length}`;

    const snippets = [];
    const buildItemRow = (p, showMetaIds) => {
      const m = p.manifest;
      if (m.enabled && Array.isArray(m.snippets)) snippets.push(...m.snippets);
      const row = document.createElement("div");
      row.className = "plugin-item";
      const subTitle = showMetaIds ? ` <span class="muted">(${esc(m.id)} · ${esc(m.version)})</span>` : "";
      const deleteBtn = showMetaIds
        ? `<button class="st-btn st-btn--sm st-btn--danger" data-plugin-del="${esc(m.id)}" data-plugin-name="${esc(m.name)}" type="button">删除</button>`
        : "";
      row.innerHTML = `
        <div>
          <div class="plugin-item__title">${esc(m.name)}${subTitle}</div>
          <div class="plugin-item__meta">${esc(m.description || "")}</div>
        </div>
        <label class="toggle-row">
          <input type="checkbox" ${m.enabled ? "checked" : ""}>
          <span>${m.enabled ? "已启用" : "未启用"}</span>
        </label>
        ${deleteBtn}`;
      row.querySelector("input").addEventListener("change", async (e) => {
        appState.plugins = await invoke("set_plugin_enabled", { id: m.id, enabled: e.target.checked });
        renderPlugins();
      });
      const delBtn = row.querySelector("[data-plugin-del]");
      if (delBtn) {
        delBtn.addEventListener("click", async () => {
          const confirmed = await appConfirm({
            title: "确认删除插件",
            msg: `确定要删除插件「${delBtn.dataset.pluginName}」吗？其插件目录将从磁盘移除，此操作不可恢复。`,
            okText: "删除",
            danger: true,
          });
          if (!confirmed) return;
          try {
            appState.plugins = await invoke("delete_plugin", { id: delBtn.dataset.pluginDel });
            renderPlugins();
          } catch (err) { toast(String(err)); }
        });
      }
      return row;
    };

    builtinList.innerHTML = "";
    builtins.forEach((p) => builtinList.append(buildItemRow(p, false)));

    customList.innerHTML = customs.length ? "" : `<div class="muted" style="padding:4px 2px;">暂无自定义扩展插件，可通过右上角“导入 .zip 插件”或在下方新建模板添加。</div>`;
    customs.forEach((p) => customList.append(buildItemRow(p, true)));

    const bar = $("snippet-bar");
    if (snippets.length) {
      bar.hidden = false;
      bar.innerHTML = snippets.map((s) => `<button class="snippet-chip" type="button" data-prompt="${esc(s.prompt)}">${esc(s.label)}</button>`).join("");
    } else {
      bar.hidden = true;
      bar.innerHTML = "";
    }
  }

  $("snippet-bar").addEventListener("click", (e) => {
    const btn = e.target.closest(".snippet-chip");
    if (!btn) return;
    $("prompt-input").value = btn.dataset.prompt || "";
    autoResizePrompt();
    $("prompt-input").focus();
  });

  // ---- MCP servers (Claude Code style tool extensions) ----
  $("mcp-new-kind").addEventListener("change", () => {
    const http = $("mcp-new-kind").value === "http";
    $("mcp-field-command").hidden = http;
    $("mcp-field-url").hidden = !http;
  });

  async function refreshMcpList() {
    try {
      appState.mcpServers = await invoke("get_mcp_servers");
    } catch (e) { /* keep previous list */ }
    renderMcpServers();
  }

  function renderMcpServers() {
    const list = $("mcp-server-list");
    if (!list) return;
    const servers = appState.mcpServers || [];
    $("mcp-count-badge").textContent = String(servers.filter((s) => s.enabled).length);
    list.innerHTML = "";
    if (!servers.length) {
      list.innerHTML = `<div class="muted" style="padding:4px 2px;">还没有 MCP 服务器。示例（stdio）：命令 npx，参数 -y @modelcontextprotocol/server-filesystem E:\\AI-work。</div>`;
      return;
    }
    servers.forEach((s) => {
      const row = document.createElement("div");
      row.className = "plugin-item";
      const status = s.connected
        ? `<span style="color:#2e7d32;">● 已连接</span>`
        : `<span class="muted">○ 未连接</span>`;
      const meta = [
        esc(s.kind || ""),
        s.kind === "http" ? esc(s.url || "") : esc(`${s.command || ""} ${(s.args || []).join(" ")}`.trim()),
        s.tool_count ? `${s.tool_count} 个工具` : "无工具",
        s.instructions ? `含 instructions` : "",
        Object.keys(s.env || {}).length ? `env: ${Object.keys(s.env).join(", ")}` : "",
      ].filter(Boolean).join(" · ");
      const toolNames = (s.tool_names || []).slice(0, 12).join(", ");
      const toolsLine = toolNames ? `<div class="plugin-item__meta muted">${esc(toolNames)}${(s.tool_names || []).length > 12 ? " …" : ""}</div>` : "";
      const errLine = s.last_error ? `<div class="plugin-item__meta" style="color:#c62828;">${esc(s.last_error)}</div>` : "";
      row.innerHTML = `
        <div style="min-width:0;flex:1;">
          <div class="plugin-item__title">${esc(s.name || s.id)} <span class="muted">(${esc(s.id)})</span> ${status}</div>
          <div class="plugin-item__meta">${meta}</div>
          ${toolsLine}${errLine}
        </div>
        <div class="row-gap">
          <button class="st-btn st-btn--sm" data-mcp-refresh="${esc(s.id)}" type="button">重连</button>
          <button class="st-btn st-btn--sm" data-mcp-remove="${esc(s.id)}" type="button">删除</button>
          <label class="toggle-row">
            <input type="checkbox" ${s.enabled ? "checked" : ""} data-mcp-toggle="${esc(s.id)}">
            <span>${s.enabled ? "已启用" : "未启用"}</span>
          </label>
        </div>`;
      list.append(row);
    });
  }

  $("mcp-server-list").addEventListener("click", async (e) => {
    const r = e.target.closest("[data-mcp-refresh]");
    const d = e.target.closest("[data-mcp-remove]");
    try {
      if (r) {
        r.disabled = true;
        r.textContent = "连接中…";
        try {
          await invoke("refresh_mcp_server", { id: r.dataset.mcpRefresh });
        } catch (err) {
          toast("重连失败: " + err);
        }
      } else if (d) {
        const confirmed = await appConfirm({
          title: "确认删除",
          msg: `确定要删除 MCP 服务器「${d.dataset.mcpRemove}」吗？其工具将从助手中移除。`,
          okText: "删除",
          danger: true,
        });
        if (confirmed) {
          appState.mcpServers = await invoke("remove_mcp_server", { id: d.dataset.mcpRemove });
        }
      }
    } catch (err) {
      toast(String(err));
    }
    await refreshMcpList();
  });

  $("mcp-server-list").addEventListener("change", async (e) => {
    const chk = e.target.closest("[data-mcp-toggle]");
    if (!chk) return;
    try {
      appState.mcpServers = await invoke("toggle_mcp_server", { id: chk.dataset.mcpToggle, enabled: chk.checked });
    } catch (err) {
      toast(String(err));
      chk.checked = !chk.checked;
    }
    renderMcpServers();
  });

  $("mcp-refresh-all-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, async () => {
    const enabled = (appState.mcpServers || []).filter((s) => s.enabled);
    for (const s of enabled) {
      try {
        await invoke("refresh_mcp_server", { id: s.id });
      } catch (e) { /* per-server errors shown in list */ }
    }
    await refreshMcpList();
  }));

  $("mcp-add-btn").addEventListener("click", async () => {
    const id = $("mcp-new-id").value.trim();
    if (!id) { toast("请填写服务器标识 (ID)"); return; }
    const kind = $("mcp-new-kind").value;
    const env = {};
    if (kind === "stdio") {
      $("mcp-new-env").value.split(/\r?\n/).forEach((line) => {
        const t = line.trim();
        if (!t) return;
        const i = t.indexOf("=");
        if (i <= 0) return;
        env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
      });
    }
    const server = {
      id,
      name: $("mcp-new-name").value.trim(),
      kind,
      enabled: true,
      command: kind === "stdio" ? $("mcp-new-command").value.trim() : "",
      args: kind === "stdio" ? $("mcp-new-args").value.trim().split(/\s+/).filter(Boolean) : [],
      env,
      headers: {},
      cwd: "",
      url: kind === "http" ? $("mcp-new-url").value.trim() : "",
    };
    try {
      appState.mcpServers = await invoke("add_mcp_server", { server });
      ["mcp-new-id", "mcp-new-name", "mcp-new-command", "mcp-new-url", "mcp-new-args", "mcp-new-env"].forEach((k) => { $(k).value = ""; });
    } catch (err) {
      toast(String(err));
      await refreshMcpList();
    }
    renderMcpServers();
  });

  // ---- Fig 3 Workspace Folder Explorer (Create / Rename / Move / Delete / Drag-Drop) ----
  function renderWsBreadcrumbs(relPath) {
    const box = $("ws-breadcrumbs");
    const parts = !relPath || relPath === "." ? [] : relPath.split("/").filter(Boolean);
    const crumbs = [`<button class="ws-crumb" type="button" data-cpath=".">工作区根目录</button>`];
    let acc = "";
    parts.forEach((p) => {
      acc = acc ? `${acc}/${p}` : p;
      crumbs.push(`<span class="muted">/</span><button class="ws-crumb" type="button" data-cpath="${esc(acc)}">${esc(p)}</button>`);
    });
    box.innerHTML = crumbs.join("");
    box.querySelectorAll(".ws-crumb").forEach((btn) => {
      btn.addEventListener("click", () => loadWorkspaceFiles(btn.dataset.cpath || "."));
      btn.addEventListener("dragover", (e) => { e.preventDefault(); btn.style.outline = "1px solid var(--st-accent)"; });
      btn.addEventListener("dragleave", () => { btn.style.outline = ""; });
      btn.addEventListener("drop", async (e) => {
        e.preventDefault();
        btn.style.outline = "";
        const srcRel = e.dataTransfer?.getData("text/strata-rel");
        if (!srcRel) return;
        try {
          await invoke("ws_move_entry", { srcRel, destDirRel: btn.dataset.cpath || "." });
          await loadWorkspaceFiles(appState.wsSubPath);
        } catch (err) {
          toast(String(err));
        }
      });
    });
  }

  async function openWorkspaceFilePreview(ent) {
    try {
      const res = await invoke("read_preview_file", { relPath: ent.rel_path });
      $("ws-file-preview").hidden = false;
      $("ws-preview-title").textContent = ent.name;
      $("ws-preview-path").textContent = stripWinPrefix(res.abs_path || ent.abs_path);
      const body = $("ws-preview-body");
      body.innerHTML = "";
      if (res.kind === "image" && res.data_url) {
        const img = document.createElement("img");
        img.className = "preview-frame-img";
        img.src = res.data_url;
        body.append(img);
      } else if (res.kind === "binary") {
        body.innerHTML = `<div class="muted" style="padding:8px 0;">二进制文件 (${esc(res.ext || "bin")}) · ${(Number(res.size || 0) / 1024).toFixed(1)} KB</div><button class="st-btn st-btn--sm st-btn--primary" type="button" id="ws-open-ext-btn">用系统默认程序打开</button>`;
        body.querySelector("#ws-open-ext-btn").addEventListener("click", () => {
          invoke("open_file_external", { path: res.abs_path || ent.abs_path }).catch((err) => toast(String(err)));
        });
      } else {
        body.append(buildCodePreviewEl(res.content || "", res.ext || ent.name));
      }
    } catch (err) {
      toast("无法预览文件: " + err);
    }
  }

  async function loadWorkspaceFiles(relPath = ".") {
    appState.wsSubPath = relPath || ".";
    renderWsBreadcrumbs(appState.wsSubPath);
    $("ws-up-btn").hidden = appState.wsSubPath === ".";
    $("ws-file-preview").hidden = true;
    const el = $("ws-file-list");
    try {
      const res = await invoke("list_workspace_entries", { relPath: appState.wsSubPath });
      const entries = res.entries || [];
      el.innerHTML = "";
      if (!entries.length) {
        el.innerHTML = `<div class="muted">当前文件夹为空，可点击上方“+ 新建文件夹”或“+ 新建文件”。</div>`;
        return;
      }
      for (const ent of entries) {
        const row = document.createElement("div");
        row.className = "ws-entry-row";
        row.draggable = true;
        row.innerHTML = `
          <button type="button" class="ws-entry-main ${ent.is_dir ? "ws-entry-main--dir" : ""}">
            <span>${ent.is_dir ? "📁" : "📄"}</span>
            <span class="ws-entry-name" title="${esc(ent.abs_path)}">${esc(ent.name)}</span>
          </button>
          <span class="ws-entry-size">${ent.is_dir ? "文件夹" : esc(fmtBytes(ent.size))}</span>
          <div class="ws-entry-ops">
            <button type="button" class="ws-op-btn" data-op="reveal">定位</button>
            <button type="button" class="ws-op-btn" data-op="rename">重命名</button>
            <button type="button" class="ws-op-btn" data-op="move">移动</button>
            <button type="button" class="ws-op-btn ws-op-btn--danger" data-op="delete">删除</button>
          </div>`;

        row.addEventListener("dragstart", (e) => {
          e.dataTransfer?.setData("text/strata-rel", ent.rel_path);
        });
        if (ent.is_dir) {
          row.addEventListener("dragover", (e) => { e.preventDefault(); row.classList.add("is-drop-target"); });
          row.addEventListener("dragleave", () => row.classList.remove("is-drop-target"));
          row.addEventListener("drop", async (e) => {
            e.preventDefault();
            row.classList.remove("is-drop-target");
            const srcRel = e.dataTransfer?.getData("text/strata-rel");
            if (!srcRel || srcRel === ent.rel_path) return;
            try {
              await invoke("ws_move_entry", { srcRel, destDirRel: ent.rel_path });
              await loadWorkspaceFiles(appState.wsSubPath);
            } catch (err) {
              toast(String(err));
            }
          });
        }

        row.querySelector(".ws-entry-main").addEventListener("click", () => {
          if (ent.is_dir) loadWorkspaceFiles(ent.rel_path);
          else openWorkspaceFilePreview(ent);
        });
        row.querySelector('[data-op="reveal"]').addEventListener("click", () => revealPath(ent.abs_path));
        row.querySelector('[data-op="rename"]').addEventListener("click", async () => {
          const nextName = await appPrompt({
            title: "重命名",
            msg: `请输入 "${ent.name}" 的新名称：`,
            defaultValue: ent.name,
            okText: "重命名",
          });
          if (!nextName || nextName.trim() === ent.name) return;
          try {
            await invoke("ws_rename_entry", { oldRel: ent.rel_path, newName: nextName.trim() });
            await loadWorkspaceFiles(appState.wsSubPath);
          } catch (err) { toast(String(err)); }
        });
        row.querySelector('[data-op="move"]').addEventListener("click", async () => {
          const dest = await appPrompt({
            title: "移动条目",
            msg: `将 "${ent.name}" 移动到工作区相对目录（根目录填 . ，或如 src/utils）：`,
            defaultValue: ".",
            okText: "移动",
          });
          if (dest === null) return;
          try {
            await invoke("ws_move_entry", { srcRel: ent.rel_path, destDirRel: dest.trim() || "." });
            await loadWorkspaceFiles(appState.wsSubPath);
          } catch (err) { toast(String(err)); }
        });
        row.querySelector('[data-op="delete"]').addEventListener("click", async () => {
          const confirmed = await appConfirm({
            title: "确认删除",
            msg: `确定要将 "${ent.name}" 移入回收站吗？${ent.is_dir ? "（文件夹内所有内容将一并移入回收站）" : ""}`,
            okText: "移入回收站",
            danger: true,
          });
          if (!confirmed) return;
          try {
            await invoke("ws_delete_entry", { relPath: ent.rel_path });
            await loadWorkspaceFiles(appState.wsSubPath);
          } catch (err) { toast(String(err)); }
        });
        el.append(row);
      }
    } catch (e) {
      el.innerHTML = `<div class="muted">${esc(String(e))}</div>`;
    }
  }

  $("ws-new-folder-btn").addEventListener("click", async () => {
    const name = await appPrompt({ title: "新建文件夹", msg: "请输入新建文件夹名称：", okText: "创建" });
    if (!name || !name.trim()) return;
    const base = appState.wsSubPath === "." ? "" : appState.wsSubPath + "/";
    try {
      await invoke("ws_create_folder", { relPath: base + name.trim() });
      await loadWorkspaceFiles(appState.wsSubPath);
    } catch (err) { toast(String(err)); }
  });

  $("ws-new-file-btn").addEventListener("click", async () => {
    const name = await appPrompt({ title: "新建文件", msg: "请输入新建文件名（例如 notes.md）：", okText: "创建" });
    if (!name || !name.trim()) return;
    const base = appState.wsSubPath === "." ? "" : appState.wsSubPath + "/";
    try {
      await invoke("ws_create_file", { relPath: base + name.trim(), content: "" });
      await loadWorkspaceFiles(appState.wsSubPath);
    } catch (err) { toast(String(err)); }
  });

  $("ws-up-btn").addEventListener("click", () => {
    const parts = (appState.wsSubPath || ".").split("/").filter(Boolean);
    parts.pop();
    loadWorkspaceFiles(parts.length ? parts.join("/") : ".");
  });

  // Live telemetry is rendered at most once per second so the chat header/footer
  // speed readouts share the same 1 Hz cadence as the monitor dashboard.
  let telemetryLastRender = 0;
  let telemetryPending = null;
  let telemetryTimer = null;

  function queueTelemetryDisplays(m) {
    telemetryPending = m;
    const now = performance.now();
    const wait = 1000 - (now - telemetryLastRender);
    if (wait <= 0) {
      if (telemetryTimer) { clearTimeout(telemetryTimer); telemetryTimer = null; }
      const latest = telemetryPending;
      telemetryPending = null;
      telemetryLastRender = now;
      updateTelemetryDisplays(latest);
    } else if (!telemetryTimer) {
      telemetryTimer = setTimeout(() => {
        telemetryTimer = null;
        if (!telemetryPending) return;
        const latest = telemetryPending;
        telemetryPending = null;
        telemetryLastRender = performance.now();
        updateTelemetryDisplays(latest);
      }, wait);
    }
  }

  function updateTelemetryDisplays(m = {}) {
    const conv = activeConv();
    const turns = m.turns ?? conv.turns ?? 0;
    const steps = m.steps ?? conv.steps ?? 0;
    const tokS = typeof m.tok_s === "number" ? m.tok_s : 0;
    const ppts = typeof m.prompt_tok_s === "number" ? m.prompt_tok_s : 0;
    const promptTokens = m.prompt_tokens ?? 0;
    const reusedTokens = m.reused_tokens ?? 0;
    const sessionTokens = m.session_tokens ?? conv.sessionTokens ?? 0;
    const cachePct = promptTokens > 0 ? Math.min(100, Math.round((reusedTokens / promptTokens) * 100)) : 0;
    const ctxLimit = appState.maxContext || 262144;
    const ctxPct = ctxLimit > 0 ? Math.min(100, (promptTokens / ctxLimit) * 100) : 0;
    const daily = loadDailyTokens();
    const isKnowledge = (appState.settings.workspace_layout || "engineering") === "knowledge";

    $("top-perf-speed").textContent = isKnowledge
      ? `${tokS.toFixed(1)} 词元/秒`
      : `${tokS.toFixed(1)} tok/s · ${Math.round(ppts)} ppts`;
    $("top-perf-ctx").textContent = `${fmtTokens(promptTokens)} / ${fmtTokens(ctxLimit)}`;
    $("top-ctx-fill").style.width = `${ctxPct.toFixed(1)}%`;

    $("cs-turns-text").textContent = isKnowledge
      ? `${turns} 轮对话 · ${tokS.toFixed(1)} 词元/秒`
      : `${turns} 轮 ${steps} 步 · ${tokS.toFixed(1)} tok/s`;
    $("cs-cache-text").textContent = `${fmtTokens(promptTokens)} · 缓存 ${cachePct}%`;
    $("cs-pct-text").textContent = `${ctxPct.toFixed(1)}%`;
    $("cs-ring-fg").style.strokeDashoffset = (31.42 - (31.42 * ctxPct) / 100).toFixed(2);
    $("cs-daily-text").textContent = `今日 ${fmtTokens(daily)} · 会话 ${fmtTokens(sessionTokens)}`;
  }

  async function refreshRuntime() {
    try {
      const [snap, sess] = await Promise.all([invoke("get_runtime_snapshot"), invoke("get_session_overview")]);
      const h = snap.health;
      appState.runningEngine = Boolean(snap.managed_pid || h);
      if (h?.max_context) appState.maxContext = Number(h.max_context);

      let state = "offline";
      let text = "引擎未启动";
      const live = snap.metrics?.live || {};
      const liveState = String(live.state || "");
      const engineActive = sess.busy || snap.status?.busy || liveState === "decoding" || liveState === "generating" || liveState === "reading";
      if (!h) {
        state = snap.managed_pid ? "busy" : "offline";
        text = snap.managed_pid ? "模型加载中…" : "引擎未启动";
      } else if (engineActive) {
        state = "busy";
        text = liveState === "reading" ? "读取提示词中" : "生成中";
      } else {
        state = "ready";
        text = "就绪";
      }

      ["sb-engine-dot", "topbar-status-dot", "cs-dot"].forEach((id) => { $(id).dataset.state = state; });
      $("cs-ready-text").textContent = text;
      if (h?.model) {
        $("topbar-model-name").textContent = h.model;
        $("sb-model-sub").textContent = `${text} · ${h.model}`;
      } else if (appState.selectedConfig) {
        $("sb-model-sub").textContent = `${text} · ${appState.selectedConfig.model_name}`;
      }

      $("engine-toggle-btn").textContent = snap.managed_pid ? "停止" : (h ? "外部运行" : "启动");
      $("engine-toggle-btn").disabled = Boolean(h && !snap.managed_pid);

      const hwMetrics = snap.metrics?.hardware || {};
      const latestReq = Array.isArray(snap.metrics?.requests) ? (snap.metrics.requests[0] || {}) : {};
      const baseM = (sess.last_metrics && Object.keys(sess.last_metrics).length ? sess.last_metrics : appState.lastMetrics) || {};
      const liveTokS = typeof live.tok_s === "number" && live.tok_s > 0
        ? live.tok_s
        : (typeof hwMetrics.tok_s === "number" && hwMetrics.tok_s > 0 ? hwMetrics.tok_s : (appState.liveMetrics?.stream_tok_s || latestReq.decode_tok_s || baseM.tok_s || 0));
      const livePpts = typeof live.prefill_tok_s_mean === "number" && live.prefill_tok_s_mean > 0
        ? live.prefill_tok_s_mean
        : (latestReq.prompt_tokens && latestReq.prompt_ms
            ? (latestReq.prompt_tokens / (latestReq.prompt_ms / 1000))
            : (baseM.prompt_tok_s || 0));
      const livePromptTok = live.prompt_tokens ?? latestReq.prompt_tokens ?? baseM.prompt_tokens ?? 0;
      const liveReused = live.reused ?? latestReq.reused ?? baseM.reused_tokens ?? 0;

      const merged = {
        ...baseM,
        turns: sess.turn_count ?? baseM.turns,
        steps: sess.step_count ?? baseM.steps,
        session_tokens: sess.session_tokens ?? baseM.session_tokens,
        tok_s: Number(liveTokS || 0),
        prompt_tok_s: Number(livePpts || 0),
        prompt_tokens: Number(livePromptTok || 0),
        reused_tokens: Number(liveReused || 0),
      };
      if (snap.metrics || Object.keys(merged).length) {
        appState.lastMetrics = merged;
        queueTelemetryDisplays(merged);
      }
    } catch (e) {}
  }

  // ---- Fig 2 Strata-Grade Monitor Dashboard ----
  let monitorRefreshInFlight = null;
  function refreshMonitorDashboard() {
    if (monitorRefreshInFlight) return monitorRefreshInFlight;
    monitorRefreshInFlight = refreshMonitorDashboardInner().finally(() => {
      monitorRefreshInFlight = null;
    });
    return monitorRefreshInFlight;
  }

  async function refreshMonitorDashboardInner() {
    try {
      const d = await invoke("get_monitor_snapshot", { allRequests: appState.monAllRequests });
      const hw = d.hardware || {};
      const hist = d.history || {};
      const eng = d.engine || {};
      const live = d.live || {};
      const reqs = Array.isArray(d.requests) ? d.requests : [];

      const modelId = eng.model || appState.selectedConfig?.model_name || "未加载模型";
      const ctxMax = eng.max_context || appState.maxContext || 262144;
      $("mon-model-heading").textContent = `${appState.selectedConfig?.shape_title || "Strata"} · ${modelId}`;
      $("mon-model-sub").textContent = `${fmtTokens(ctxMax)} 上下文 · ${new Date().toLocaleString("zh-CN")}`;

      const lastReq = reqs[0] || {};
      const decTokS = live.tok_s ?? lastReq.decode_tok_s ?? appState.lastMetrics?.tok_s ?? 0;
      const ppts = live.prefill_tok_s_mean ?? appState.lastMetrics?.prompt_tok_s ?? (lastReq.prompt_tokens && lastReq.prompt_ms ? (lastReq.prompt_tokens / (lastReq.prompt_ms / 1000)) : 0);

      const vramUsedGb = (hw.gpu_mem_used || 0) / (1024 ** 3);
      const vramTotalGb = Math.max(0.1, (hw.gpu_mem_total || 1) / (1024 ** 3));
      const ramUsedGb = (hw.ram_used || 0) / (1024 ** 3);
      const ramTotalGb = Math.max(0.1, (hw.ram_total || 1) / (1024 ** 3));
      const expSlots = eng.expert_slots ?? "-";

      const cards = [
        {
          title: "速度", badge: d.connected ? "实测" : "最近会话",
          big: `${Number(decTokS).toFixed(1)}`, unit: "词元/秒",
          rightBig: `${Math.round(ppts)}`, rightUnit: "词元/秒",
          sub: "上次请求的解码 · 右侧为预填充",
          spark: makeSparkline(hist.tok_s, "#10b981", "rgba(16,185,129,.16)"),
        },
        {
          title: "GPU 负载", badge: "实测",
          big: `${Math.round(hw.gpu_util || 0)}`, unit: "%",
          sub: hw.gpu_name || "GPU",
          spark: makeSparkline(hist.gpu_util, "#10b981", "rgba(16,185,129,.18)", 100),
        },
        {
          title: "显存", badge: "实测",
          big: `${vramUsedGb.toFixed(1)}`, unit: `/ ${vramTotalGb.toFixed(0)} GB`,
          sub: expSlots !== "-" ? `已缓存 ${expSlots} 个专家` : "GPU VRAM 已分配",
          spark: makeSparkline(hist.gpu_mem_used, "#14b8a6", "rgba(20,184,166,.18)", vramTotalGb),
        },
        {
          title: "GPU 温度", badge: "实测",
          big: `${Math.round(hw.gpu_temp || 0)}`, unit: "°C",
          sub: hw.gpu_name || "核心温度",
          spark: makeSparkline(hist.gpu_temp, "#f59e0b", "rgba(245,158,11,.15)", 95),
        },
        {
          title: "功率", badge: "实测",
          big: `${Math.round(hw.gpu_power || 0)}`, unit: "W",
          sub: hw.gpu_power_limit ? `/ ${Math.round(hw.gpu_power_limit)} W 上限` : "实时功耗",
          spark: makeSparkline(hist.gpu_power, "#10b981", "rgba(16,185,129,.15)", hw.gpu_power_limit || 300),
        },
        {
          title: "PCIe", badge: "实测",
          big: hw.gpu_pcie_gen ? `Gen${hw.gpu_pcie_gen}` : "-", unit: hw.gpu_pcie_width ? `x${hw.gpu_pcie_width}` : "",
          sub: `传输至 GPU ${Number(hw.gpu_pcie_rx_mb || 0).toFixed(1)} MB/s`,
          spark: makeSparkline(hist.gpu_pcie_rx_mb, "#3b82f6", "rgba(59,130,246,.16)"),
        },
        {
          title: "CPU", badge: "实测",
          big: `${Math.round(hw.cpu || 0)}`, unit: "%",
          sub: `${hw.cpu_name || "CPU"} · ${hw.cpu_threads || "-"} threads`,
          spark: makeSparkline(hist.cpu, "#10b981", "rgba(16,185,129,.16)", 100),
        },
        {
          title: "磁盘读取", badge: d.connected ? "实测" : "本地",
          big: `${Number(hw.disk_read_mb || 0).toFixed(1)}`, unit: "MB/s",
          sub: `写入 ${Number(hw.disk_write_mb || 0).toFixed(1)} MB/s`,
          spark: makeSparkline(hist.disk_read_mb, "#3b82f6", "rgba(59,130,246,.16)"),
        },
      ];

      $("mon-cards-grid").innerHTML = cards.map((c) => `
        <div class="mon-card">
          <div class="mon-card__top"><span>${esc(c.title)}</span><span class="mon-card__badge">${esc(c.badge)}</span></div>
          <div class="mon-card__vals">
            <div><span class="mon-card__big">${esc(c.big)}</span><span class="mon-card__unit">${esc(c.unit)}</span></div>
            ${c.rightBig ? `<div><span class="mon-card__big" style="font-size:20px;">${esc(c.rightBig)}</span><span class="mon-card__unit">${esc(c.rightUnit)}</span></div>` : ""}
          </div>
          <div class="mon-card__sub" title="${esc(c.sub)}">${esc(c.sub)}</div>
          ${c.spark}
        </div>`).join("");

      $("ms-energy").textContent = `${Number(hw.energy_wh || 0).toFixed(1)} Wh`;
      $("ms-cost").textContent = `¥${Number(hw.cost_rmb || 0).toFixed(2)}`;
      $("ms-fan").textContent = hw.gpu_fan != null ? `${Math.round(hw.gpu_fan)}%` : "-";
      $("ms-clock").textContent = hw.gpu_clock_mhz != null ? `${Math.round(hw.gpu_clock_mhz)} MHz` : "-";
      const stateMap = { idle: "空闲就绪", generating: "生成中", reading: "预填充提示词", unloaded: "模型未加载" };
      $("ms-state").textContent = d.connected ? (stateMap[live.state] || live.state || "运行中") : "引擎未连接";

      // Context Gauge + Experts + RAM
      const activePrompt = live.prompt_tokens ?? lastReq.prompt_tokens ?? appState.lastMetrics?.prompt_tokens ?? 0;
      const ctxPct = ctxMax > 0 ? Math.min(100, Math.round((activePrompt / ctxMax) * 100)) : 0;
      $("mon-ctx-pct").textContent = `${ctxPct}%`;
      $("mon-ctx-frac").textContent = `${fmtTokens(activePrompt)} / ${fmtTokens(ctxMax)}`;
      $("mon-ctx-arc").style.strokeDashoffset = (289.03 - (289.03 * ctxPct) / 100).toFixed(2);

      const expMib = eng.expert_cache_mib;
      const expFull = eng.expert_cache_full_mib;
      $("mon-experts-val").textContent = expSlots !== "-" && expMib != null ? `${expSlots} · ${(expMib / 1024).toFixed(1)} GB` : "-";
      const expPct = expFull ? Math.min(100, (expMib / expFull) * 100) : 0;
      $("mon-experts-bar").style.width = `${expPct.toFixed(1)}%`;

      const ramPct = Math.min(100, (ramUsedGb / ramTotalGb) * 100);
      $("mon-ram-val").textContent = `${ramUsedGb.toFixed(1)} / ${ramTotalGb.toFixed(0)} GB`;
      const ramBar = $("mon-ram-bar");
      ramBar.style.width = `${ramPct.toFixed(1)}%`;
      ramBar.classList.remove("mon-bar-fill--mid", "mon-bar-fill--danger");
      if (ramPct >= 85) ramBar.classList.add("mon-bar-fill--danger");
      else if (ramPct >= 70) ramBar.classList.add("mon-bar-fill--mid");

      $("mon-all-req-btn").textContent = appState.monAllRequests ? `仅看近期 (${d.requests_kept || reqs.length})` : `显示全部 (${d.requests_kept || reqs.length})`;

      if (!reqs.length) {
        $("mon-req-tbody").innerHTML = `<tr><td colspan="8" class="muted" style="text-align:center;padding:18px;">暂无引擎请求记录</td></tr>`;
        $("mon-req-foot").textContent = "等待本机 Strata 引擎收到 API 请求…";
      } else {
        $("mon-req-tbody").innerHTML = reqs.map((r) => {
          const ts = r.time ? new Date(r.time * 1000).toLocaleTimeString("zh-CN", { hour12: false }) : "-";
          const st = r.finish === "stop" ? "完成" : (r.finish || "-");
          const hit = r.hit_rate != null ? `${(r.hit_rate * 100).toFixed(1)}%` : "-";
          const pcie = r.pcie_share != null ? ` +${(r.pcie_share * 100).toFixed(1)}% PCIe` : "";
          const spd = r.decode_tok_s != null ? Number(r.decode_tok_s).toFixed(1) : "-";
          return `<tr>
            <td>${esc(ts)}</td>
            <td><span class="mon-status-chip">${esc(st)}</span></td>
            <td>${Number(r.prompt_tokens || 0).toLocaleString()}</td>
            <td>${Number(r.reused || 0).toLocaleString()}</td>
            <td>${Number(r.output_tokens || 0).toLocaleString()}</td>
            <td>${esc(spd)}</td>
            <td>${esc(hit + pcie)}</td>
            <td>${r.duration_s != null ? `${r.duration_s} s` : "-"}</td>
          </tr>`;
        }).join("");

        const tot = d.totals || {};
        const validSpd = reqs.filter((x) => typeof x.decode_tok_s === "number");
        const avgOut = validSpd.length ? validSpd.reduce((a, b) => a + b.decode_tok_s, 0) / validSpd.length : 0;
        const reusedTotal = tot.reused ?? reqs.reduce((a, b) => a + (b.reused || 0), 0);
        $("mon-req-foot").textContent = `在 ${reqs.length} 次请求中，平均输出速度为 ${avgOut.toFixed(1)} tok/s，累计复用 ${fmtTokens(reusedTotal)} 个词元`;
      }
    } catch (e) {
      const stateEl = $("ms-state");
      if (stateEl) stateEl.textContent = `刷新失败：${e}`;
      throw e;
    }
  }

  function currentLogPath() {
    const cfg = appState.selectedConfig;
    if (!cfg) return "";
    if (cfg.log_path) return cfg.log_path;
    return cfg.path ? String(cfg.path).replace(/\.json$/i, ".log") : "";
  }

  async function refreshLogTail() {
    const logPath = currentLogPath();
    if (!logPath) throw new Error("当前配置没有日志路径（JSON 中缺少 log 字段）");
    try {
      const text = await invoke("get_log_tail", { logPath });
      $("log-tail-box").textContent = text || "日志文件为空";
    } catch (e) {
      $("log-tail-box").textContent = String(e);
      throw e;
    }
  }

  $("mon-toggle-logs-btn").addEventListener("click", () => {
    const drawer = $("mon-log-drawer");
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) refreshLogTail();
  });
  $("mon-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, refreshMonitorDashboard));
  $("mon-all-req-btn").addEventListener("click", () => {
    appState.monAllRequests = !appState.monAllRequests;
    refreshMonitorDashboard();
  });
  $("log-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, refreshLogTail));
  $("ws-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, () => loadWorkspaceFiles(appState.wsSubPath || ".")));
  $("ws-open-explorer-btn").addEventListener("click", () => revealPath(appState.workdir));

  $("engine-toggle-btn").addEventListener("click", async () => {
    const snap = await invoke("get_runtime_snapshot");
    if (snap.managed_pid) await invoke("stop_engine");
    else if (appState.selectedConfig) {
      await invoke("start_engine", {
        configPath: appState.selectedConfig.path,
        port: appState.selectedConfig.port,
        modelName: appState.selectedConfig.model_name,
      });
    }
    await refreshRuntime();
  });

  function optFloat(id) {
    const raw = $(id)?.value?.trim() || "";
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function optInt(id) {
    const raw = $(id)?.value?.trim() || "";
    if (!raw) return null;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  }

  const ENV_HINTS = {
    STRATA_ARENA_PIN_GIB: "专家内存池锁页上限 (GiB)",
    STRATA_RESIDENT_HEADROOM_GIB: "为系统留出的空闲内存边界 (GiB)",
    STRATA_KV_GROW_FLOOR: "弹性 KV 最低保留余量",
    STRATA_GRAPH_PRIO: "CUDA 计算图流优先级调度 (1/0)",
    STRATA_EXPDEC: "专家快速融合解压内核 (1/0)",
    STRATA_PREFILL_WARM: "预填充前预热专家页 (1/0)",
    STRATA_ROUTE_TAIL_SKIP: "跳过极低权重尾部路由专家",
    STRATA_KVA: "Qwen 长提示词加速开关 (1/0)",
    STRATA_ROUTE_PRIOR: "小显存卡驻留优先路由偏置",
  };

  function addEnvRow(key = "", val = "") {
    const list = $("k-env-list");
    const row = document.createElement("div");
    row.className = "cfg-env-row";
    const hint = ENV_HINTS[key] || "自定义 STRATA_* 环境变量";
    row.innerHTML = `
      <input class="st-input st-input--sm" data-env="key" type="text" value="${esc(key)}" placeholder="变量名（如 STRATA_KVA）" title="${esc(hint)}">
      <input class="st-input st-input--sm" data-env="val" type="text" value="${esc(val)}" placeholder="值（如 1 / 0 / 10）" title="${esc(hint)}">
      <button class="st-btn st-btn--xs st-btn--danger" data-env="del" type="button">删除</button>`;
    row.querySelector('[data-env="del"]').addEventListener("click", () => row.remove());
    list.append(row);
  }

  function renderEnvRows(envObj = {}) {
    const list = $("k-env-list");
    list.innerHTML = "";
    const entries = Object.entries(envObj || {});
    if (!entries.length) {
      list.innerHTML = `<div class="muted" style="font-size:12px;">当前配置文件未写入自定义环境变量，点击下方按钮可添加。</div>`;
      return;
    }
    for (const [k, v] of entries) addEnvRow(k, v);
  }

  function collectEnvMap() {
    const out = {};
    $("k-env-list").querySelectorAll(".cfg-env-row").forEach((row) => {
      const k = row.querySelector('[data-env="key"]')?.value?.trim() || "";
      const v = row.querySelector('[data-env="val"]')?.value?.trim() || "";
      if (k) out[k] = v;
    });
    return out;
  }

  function updateDraftingModeUI() {
    const mode = $("k-drafting")?.value || "auto";
    const items = document.querySelectorAll("#cfg-form [data-draft-group]");
    items.forEach((el) => {
      const grp = el.dataset.draftGroup;
      let visible = false;
      if (mode === "dflash2") visible = grp === "dflash2";
      else if (mode === "mtp") visible = grp === "mtp";
      else if (mode === "auto") visible = grp === "mtp" || grp === "dflash2";
      el.hidden = !visible;
    });
    const banner = $("draft-mode-banner");
    if (banner) {
      if (mode === "dflash2") {
        banner.innerHTML = "当前为 <strong>DFlash2 模式</strong>：下方已切换为 DFlash2 专用参数（<code>--spec</code>、<code>--draft-conf</code>、<code>--draft-tap</code>、<code>--draft-model</code>）。原 MTP 专属参数已在后台保留，切回 <code>mtp</code> 时自动恢复；JSON 里的 <code>\"mtp\": true</code> 和 <code>\"qwen4_mtp_mode\": \"on\"</code> 属于草稿总闸，保持开启即可。";
      } else if (mode === "mtp") {
        banner.innerHTML = "当前为 <strong>MTP 模式</strong>：下方显示 MTP 草稿层专用参数（<code>qwen4_mtp_spec</code>、<code>--spec-min-p</code>、<code>qwen4_mtp</code>、<code>batchMtp</code>），DFlash2 专属参数已自动隐藏。";
      } else if (mode === "auto") {
        banner.innerHTML = "当前为 <strong>Auto 自动模式</strong>：启动时由 Strata 按显卡和模型自动在 DFlash2 与 MTP 之间择一加载，因此下方同时保留两组专属参数以供备用。";
      } else {
        banner.innerHTML = "当前已<strong>关闭神经草稿模型（off）</strong>：不会加载 MTP 或 DFlash2（节省全部草稿显存给专家缓存），引擎仅保留基础 <code>--spec</code> 文本前瞻。";
      }
    }
    const q = $("cfg-search-input")?.value || "";
    if (q) filterModelParams(q);
  }

  function filterModelParams(raw) {
    const q = String(raw || "").trim().toLowerCase();
    const groups = document.querySelectorAll("#cfg-form .cfg-group");
    groups.forEach((grp) => {
      const items = grp.querySelectorAll("[data-psearch]");
      if (!items.length) {
        grp.hidden = Boolean(q) && !grp.textContent.toLowerCase().includes(q);
        return;
      }
      let hits = 0;
      items.forEach((el) => {
        if (el.hidden) {
          el.style.display = "none";
          return;
        }
        const hay = `${el.dataset.psearch || ""} ${el.textContent || ""}`.toLowerCase();
        const show = !q || hay.includes(q);
        el.style.display = show ? "" : "none";
        if (show) hits += 1;
      });
      grp.hidden = q ? hits === 0 : false;
      if (q && hits > 0) grp.open = true;
    });
  }

  async function loadRawJsonFromDisk() {
    if (!appState.selectedConfig) return;
    const raw = await invoke("read_config_raw", { configPath: appState.selectedConfig.path });
    $("cfg-json-textarea").value = raw;
    $("cfg-json-status").textContent = `已载入 ${appState.selectedConfig.id}.json`;
  }

  async function openRawJsonEditor() {
    if (!appState.selectedConfig) return;
    $("cfg-json-box").hidden = false;
    await loadRawJsonFromDisk();
    $("cfg-json-box").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  async function openSelectedConfigFile() {
    if (!appState.selectedConfig?.path) return;
    try {
      await invoke("open_file_external", { path: appState.selectedConfig.path });
    } catch (err) {
      toast("无法用系统编辑器打开配置文件：" + err);
    }
  }

  $("k-env-add-btn").addEventListener("click", () => {
    const list = $("k-env-list");
    if (list.querySelector(".muted") && !list.querySelector(".cfg-env-row")) list.innerHTML = "";
    addEnvRow("STRATA_", "");
  });
  $("cfg-param-search").addEventListener("input", (e) => filterModelParams(e.target.value));
  $("cfg-open-file-top-btn").addEventListener("click", openSelectedConfigFile);
  $("cfg-open-file-btn").addEventListener("click", openSelectedConfigFile);
  $("cfg-reveal-file-btn").addEventListener("click", () => {
    if (appState.selectedConfig?.path) {
      invoke("reveal_in_explorer", { path: appState.selectedConfig.path }).catch((e) => toast("打开目录失败: " + e));
    }
  });
  $("cfg-toggle-json-btn").addEventListener("click", () => {
    if ($("cfg-json-box").hidden) openRawJsonEditor().catch((e) => toast("读取 JSON 失败: " + e));
    else $("cfg-json-box").hidden = true;
  });
  $("cfg-inline-json-btn").addEventListener("click", () => openRawJsonEditor().catch((e) => toast("读取 JSON 失败: " + e)));
  $("cfg-json-close-btn").addEventListener("click", () => { $("cfg-json-box").hidden = true; });
  $("cfg-json-reload-btn").addEventListener("click", () => loadRawJsonFromDisk().catch((e) => toast("重载失败: " + e)));
  $("cfg-json-format-btn").addEventListener("click", () => {
    try {
      const parsed = JSON.parse($("cfg-json-textarea").value);
      $("cfg-json-textarea").value = JSON.stringify(parsed, null, 2) + "\n";
      $("cfg-json-status").textContent = "JSON 语法校验通过";
    } catch (err) {
      $("cfg-json-status").textContent = "语法错误：" + err.message;
    }
  });
  $("cfg-json-save-btn").addEventListener("click", async () => {
    if (!appState.selectedConfig) return;
    try {
      const updated = await invoke("save_config_raw", {
        configPath: appState.selectedConfig.path,
        rawJson: $("cfg-json-textarea").value,
      });
      appState.configs[appState.selectedIdx] = updated;
      applyConfigToForm(updated, appState.selectedIdx);
      $("cfg-json-status").textContent = "已保存并生成 .bak 备份（下次启动模型生效）";
    } catch (err) {
      $("cfg-json-status").textContent = "保存失败：" + err;
      toast("保存 JSON 失败：\n" + err);
    }
  });

  $("cfg-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, async () => {
    const prevPath = appState.selectedConfig?.path;
    const configs = await invoke("list_configs");
    appState.configs = configs;
    const prevIdx = prevPath ? configs.findIndex((c) => c.path === prevPath) : -1;
    appState.selectedIdx = prevIdx >= 0
      ? prevIdx
      : Math.max(0, Math.min(appState.selectedIdx, configs.length - 1));
    renderProfileSelect();
    if (!$("cfg-json-box").hidden) await loadRawJsonFromDisk().catch(() => {});
  }));

  $("k-drafting").addEventListener("change", updateDraftingModeUI);

  $("cfg-save-btn").addEventListener("click", async () => {
    if (!appState.selectedConfig) return;
    const draftingVal = $("k-drafting").value;
    const aliasesList = $("k-aliases").value.split(",").map((s) => s.trim()).filter(Boolean);
    const knobs = {
      kv: $("k-kv").value,
      kv_grow: $("k-kv-grow").checked,
      kv_resident: $("k-kv-resident").value.trim() || null,
      expert_cache: $("k-expert-cache").value.trim(),
      expert_cache_per_layer: $("k-expert-per-layer").checked,
      prefill: $("k-prefill").value.trim(),
      max_context: $("k-max-context").value.trim(),
      conversation_cache_mib: $("k-conv-cache").value.trim(),
      conversation_cache_min_tokens: $("k-conv-min-tokens").value.trim(),
      vram_reserve_mib: $("k-vram-reserve-mib").value.trim(),
      prompt_cache_spread: $("k-prompt-spread").checked,
      vram_elastic: $("k-vram-elastic").checked,

      drafting: draftingVal,
      mtp_enabled: draftingVal !== "off",
      mtp_spec: $("k-mtp-spec").value.trim(),
      spec_min_p: $("k-spec-min-p").value.trim(),
      qwen4_mtp_path: $("k-qwen4-mtp").value.trim(),
      batch_mtp: $("k-batch-mtp").checked,
      dflash2_spec: $("k-df2-spec").value.trim(),
      dflash2_conf: $("k-df2-conf").value.trim(),
      dflash2_tap: $("k-df2-tap").value,
      dflash2_model: $("k-df2-model").value.trim(),
      q4_loop: $("k-q4-loop").value,
      pool_affinity: $("k-affinity").value.trim(),
      host_core: $("k-host-core").value,

      thinking: $("k-thinking").value,
      effort: $("k-effort").value,
      effort_position: $("k-effort-pos").value,
      reasoning_budget_tokens: optInt("k-reasoning-budget"),
      fit_max_tokens: $("k-fit-max-tokens").checked,
      anthropic_thinking: $("k-anthropic-thinking").value,
      undeclared_tool_calls: $("k-undeclared").value,

      sample_temperature: optFloat("k-s-temp"),
      sample_top_p: optFloat("k-s-top-p"),
      sample_top_k: optInt("k-s-top-k"),
      sample_min_p: optFloat("k-s-min-p"),
      sample_repetition_penalty: optFloat("k-s-rep"),
      sample_presence_penalty: optFloat("k-s-pres"),
      sample_frequency_penalty: optFloat("k-s-freq"),
      sample_seed: optInt("k-s-seed"),

      port: optInt("k-port") || appState.selectedConfig.port || 8080,
      aliases: aliasesList,
      parallel: optInt("k-parallel"),
      idle_unload_s: optInt("k-idle-unload"),
      lazy_load: $("k-lazy-load").checked,
      engine_silence_s: optInt("k-silence-s"),
      api_monitor: $("k-api-monitor").checked,
      mcp_timeout_s: optInt("k-mcp-timeout"),
      mcp_max_rounds: optInt("k-mcp-rounds"),
      mcp_max_result_chars: optInt("k-mcp-chars"),

      env: collectEnvMap(),
    };
    try {
      const updated = await invoke("save_config_knobs", { configPath: appState.selectedConfig.path, knobs });
      appState.configs[appState.selectedIdx] = updated;
      applyConfigToForm(updated, appState.selectedIdx);
      toast("已保存全部参数到当前 JSON（已自动生成 .bak 备份，下次启动模型生效）");
    } catch (err) {
      toast("保存配置失败: " + err);
    }
  });

  $("workdir-apply-btn").addEventListener("click", async () => {
    const val = $("workdir-input").value.trim();
    if (!val) return;
    try {
      const resolved = stripWinPrefix(await invoke("set_workdir", { path: val }));
      appState.wsSubPath = ".";
      updateWorkdirUI(resolved);
      loadWorkspaceFiles(".");
    } catch (err) {
      toast("切换工作区失败: " + err);
    }
  });

  async function createNewConversation() {
    if (appState.busy) return;
    stopLoopCommand(true);
    clearApprovalDock();
    await invoke("clear_chat");
    const defEff = appState.settings.default_reasoning_effort || "high";
    const defPerm = appState.settings.default_permission_mode || "default";
    try {
      updateEffortUI(await invoke("set_reasoning_effort", { effort: defEff }));
      updatePermissionUI(await invoke("set_permission_mode", { mode: defPerm }));
    } catch (e) {}
    const fresh = makeConv(appState.workdir);
    appState.conversations.unshift(fresh);
    appState.activeConvId = fresh.id;
    appState.lastMetrics = {};
    renderEmptyState();
    renderConversations();
    updateTelemetryDisplays({});
    saveConversations();
    switchTab("chat");
  }

  $("new-chat-btn").addEventListener("click", createNewConversation);
  $("conv-new-mini").addEventListener("click", createNewConversation);

  $("plugin-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, async () => {
    appState.plugins = await invoke("get_plugins");
    renderPlugins();
  }));

  $("plugin-create-btn").addEventListener("click", async () => {
    const id = $("new-plugin-id").value.trim();
    if (!id) return;
    appState.plugins = await invoke("create_plugin_template", {
      id,
      name: $("new-plugin-name").value.trim(),
      description: $("new-plugin-desc").value.trim(),
    });
    $("new-plugin-id").value = "";
    $("new-plugin-name").value = "";
    $("new-plugin-desc").value = "";
    renderPlugins();
  });

  $("plugin-import-btn").addEventListener("click", async () => {
    if (!tauriDialog?.open) return;
    const picked = await tauriDialog.open({ multiple: false, filters: [{ name: "Plugin Zip", extensions: ["zip"] }] });
    if (typeof picked === "string" && picked) {
      appState.plugins = await invoke("import_plugin_archive", { zipPath: picked });
      renderPlugins();
    }
  });

  $("send-btn").addEventListener("click", async (e) => {
    if (!appState.busy) return;
    e.preventDefault();
    await invoke("stop_chat");
  });

  $("chat-thread").addEventListener("click", (e) => {
    const copyBtn = e.target.closest(".copy-btn");
    if (copyBtn) {
      const code = copyBtn.closest("pre")?.querySelector("code")?.textContent || "";
      navigator.clipboard?.writeText(code);
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
      return;
    }
    const head = e.target.closest(".tool-card__head");
    if (head) head.closest(".tool-card").classList.toggle("is-open");
  });

  function scrollBottom() {
    const sc = $("chat-scroll");
    sc.scrollTop = sc.scrollHeight;
  }

  // ---- Fig 11 API Serving View ----
  function renderServingRequests() {
    const d = appState.servingState;
    if (!d) return;
    const reqs = Array.isArray(d.requests) ? d.requests : [];
    const q = ($("srv-req-search").value || "").trim().toLowerCase();
    const f = appState.servingFilter || "all";
    const filtered = reqs.filter((r) => {
      if (f === "active" && r.state !== "generating") return false;
      if (f === "done" && r.state !== "done") return false;
      if (f === "error" && r.state !== "error") return false;
      if (q && !`${r.client} ${r.model} ${r.id} ${r.endpoint}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const wrap = $("srv-req-list-wrap");
    if (!filtered.length) {
      wrap.innerHTML = `<div class="empty-state" style="margin:24px auto;"><p class="muted">暂无匹配的 API 请求记录。外部客户端通过上述地址调用时，会实时记录在这里。</p></div>`;
      return;
    }
    wrap.innerHTML = `
      <div class="mon-table-wrap">
        <table class="mon-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>客户端 / 端点</th>
              <th>模型</th>
              <th>状态</th>
              <th>输入 / 输出</th>
              <th>耗时</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.map((r) => `
              <tr>
                <td>${esc(new Date(r.at_ms).toLocaleTimeString("zh-CN"))}</td>
                <td>${esc(r.client)} <span class="muted">${esc(r.endpoint)}</span></td>
                <td>${esc(r.model)}</td>
                <td><span class="mon-status-chip">${esc(r.state === "done" ? "完成" : r.state === "generating" ? "生成中" : "错误")}</span></td>
                <td>${fmtTokens(r.tokens_in)} / ${fmtTokens(r.tokens_out)}</td>
                <td>${r.duration_ms ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-"}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  }

  let servingRefreshInFlight = null;
  function refreshServingView() {
    if (servingRefreshInFlight) return servingRefreshInFlight;
    servingRefreshInFlight = refreshServingViewInner().finally(() => {
      servingRefreshInFlight = null;
    });
    return servingRefreshInFlight;
  }

  async function refreshServingViewInner() {
    try {
      const d = await invoke("get_serving_state");
      appState.servingState = d;
      $("srv-base-url").textContent = d.local_url;
      $("srv-model-id").textContent = d.model_id || "尚未选择模型";
      $("srv-lan-row").hidden = !d.lan_sharing;
      $("srv-lan-url").textContent = d.lan_url || `http://<本机局域网IP>:${d.port}/v1`;
      $("srv-lan-toggle").textContent = d.lan_sharing ? "停止局域网共享" : "在局域网共享";
      $("srv-lan-hint").textContent = d.lan_sharing ? `监听 0.0.0.0:${d.port}（局域网设备可访问）` : "仅限本机访问 (127.0.0.1)";
      $("srv-pause-btn").textContent = d.pause_serving ? "恢复服务" : "暂停服务";

      const dot = $("srv-status-dot");
      if (!d.running || d.pause_serving) {
        dot.dataset.state = "offline";
        $("srv-status-text").textContent = d.pause_serving ? "API 已暂停接收新请求" : (d.last_error || "API 未启动");
      } else if (d.model_ready) {
        dot.dataset.state = "ready";
        $("srv-status-text").textContent = "API 正在监听 · 模型已就绪";
      } else {
        dot.dataset.state = "busy";
        $("srv-status-text").textContent = "API 正在监听 · 模型尚未启动";
      }

      $("srv-key-hint").textContent = d.api_key_set ? `已启用密钥鉴权（${d.api_key_hint || "****"}）` : "未设置（本机免密钥直连）";
      $("srv-key-clear-btn").hidden = !d.api_key_set;
      $("srv-req-summary").textContent = `${d.stats_running} 进行中 · ${d.stats_queued} 排队中 · ${d.stats_completed} 已完成`;
      renderServingRequests();
    } catch (e) {
      const dot = $("srv-status-dot");
      const text = $("srv-status-text");
      if (dot) dot.dataset.state = "offline";
      if (text) text.textContent = `刷新失败：${e}`;
      throw e;
    }
  }

  $("srv-copy-url").addEventListener("click", () => navigator.clipboard?.writeText($("srv-base-url").textContent || ""));
  $("srv-copy-lan").addEventListener("click", () => navigator.clipboard?.writeText($("srv-lan-url").textContent || ""));
  $("srv-copy-model").addEventListener("click", () => navigator.clipboard?.writeText($("srv-model-id").textContent || ""));
  $("srv-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, refreshServingView));
  $("srv-lan-toggle").addEventListener("click", async () => {
    const next = !(appState.servingState?.lan_sharing);
    await invoke("set_serving_config", { lanSharing: next });
    await refreshServingView().catch(() => {});
  });
  $("srv-pause-btn").addEventListener("click", async () => {
    const next = !(appState.servingState?.pause_serving);
    await invoke("set_serving_config", { pauseServing: next });
    await refreshServingView().catch(() => {});
  });
  $("srv-key-set-btn").addEventListener("click", async () => {
    const k = await appPrompt({
      title: "设置 API 访问密钥",
      msg: "请输入新的 Strata API 访问密钥（留空取消）：",
      defaultValue: "sk-strata-" + Math.random().toString(36).slice(2, 12),
      okText: "保存密钥",
    });
    if (!k || !k.trim()) return;
    await invoke("set_serving_config", { apiKey: k.trim() });
    await refreshServingView().catch(() => {});
  });
  $("srv-key-clear-btn").addEventListener("click", async () => {
    await invoke("set_serving_config", { clearKey: true });
    await refreshServingView().catch(() => {});
  });
  $("srv-filter-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sfilter]");
    if (!btn) return;
    appState.servingFilter = btn.dataset.sfilter;
    $("srv-filter-pills").querySelectorAll("button").forEach((b) => b.classList.toggle("is-active", b === btn));
    renderServingRequests();
  });
  $("srv-req-search").addEventListener("input", renderServingRequests);
  $("srv-connect-btn").addEventListener("click", () => {
    const baseUrl = appState.servingState?.local_url || "http://127.0.0.1:47831/v1";
    const mid = appState.servingState?.model_id || appState.selectedConfig?.model_name || "YOUR_MODEL_ID";
    $("ca-url").textContent = baseUrl;
    $("ca-model").textContent = mid;
    $("ca-snippet").textContent = `curl ${baseUrl}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  ${appState.servingState?.api_key_set ? '-H "Authorization: Bearer YOUR_API_KEY" \\\n  ' : ""}-d '${JSON.stringify({ model: mid, messages: [{ role: "user", content: "Hello" }] }, null, 2)}'`;
    $("connect-app-modal").hidden = false;
  });
  $("connect-app-close").addEventListener("click", () => { $("connect-app-modal").hidden = true; });
  $("connect-app-modal").addEventListener("click", (e) => { if (e.target === $("connect-app-modal")) $("connect-app-modal").hidden = true; });
  $("ca-copy-btn").addEventListener("click", () => {
    navigator.clipboard?.writeText($("ca-snippet").textContent || "");
    $("ca-copy-btn").textContent = "已复制";
    setTimeout(() => { $("ca-copy-btn").textContent = "复制配置命令"; }, 1200);
  });

  function createAssistantCard() {
    const card = document.createElement("div");
    card.className = "msg msg--assistant";

    // Collapsible work summary matching Fig 1 ("已工作 25 秒 >")
    const summaryEl = document.createElement("details");
    summaryEl.className = "work-summary";
    summaryEl.open = false;
    summaryEl.innerHTML = `
      <summary class="work-summary__head">
        <span class="work-summary__label">准备中…</span>
        <span class="work-summary__chev">›</span>
      </summary>
      <div class="work-summary__drawer">
        <div class="think-box__body" hidden></div>
        <div class="tools-wrap"></div>
      </div>`;

    const todoEl = document.createElement("div");
    todoEl.className = "todo-card";
    todoEl.hidden = true;

    const urgentWrap = document.createElement("div");
    urgentWrap.className = "urgent-prompts";

    const mdEl = document.createElement("div");
    mdEl.className = "md-body";

    const previewsWrap = document.createElement("div");
    previewsWrap.className = "preview-cards-wrap";

    const footEl = document.createElement("div");
    footEl.className = "msg-foot";
    const telEl = document.createElement("span");
    telEl.className = "telemetry-line";
    footEl.append(telEl);

    card.append(summaryEl, todoEl, urgentWrap, mdEl, previewsWrap, footEl);
    $("chat-thread").append(card);

    return {
      card,
      summaryEl,
      summaryLabel: summaryEl.querySelector(".work-summary__label"),
      thinkBody: summaryEl.querySelector(".think-box__body"),
      toolsWrap: summaryEl.querySelector(".tools-wrap"),
      todoEl,
      urgentWrap,
      mdEl,
      previewsWrap,
      footEl,
      telEl,
      thinkingText: "",
      answerText: "",
      telemetryLine: "",
      statsSummary: "",
      totalOutTokens: 0,
      lastTokS: 0,
      toolCards: new Map(),
      toolHistory: [],
      todos: [],
      previews: [],
      startedAt: Date.now(),
      ticker: null,
      activeToolName: "",
      lastStep: 0,
    };
  }

  function startWorkTicker(a) {
    a.ticker = setInterval(() => {
      const sec = Math.max(0, Math.round((Date.now() - a.startedAt) / 1000));
      const hint = a.activeToolName ? ` · 正在调用 ${a.activeToolName}` : " · 思考中";
      a.summaryLabel.textContent = `正在工作 ${sec} 秒${hint}`;
    }, 500);
  }

  function finishWorkSummary(a, elapsedMs) {
    if (a.ticker) {
      clearInterval(a.ticker);
      a.ticker = null;
    }
    const ms = elapsedMs ?? (Date.now() - a.startedAt);
    const toolCnt = a.toolHistory.length;
    const text = toolCnt > 0
      ? `已工作 ${fmtSecs(ms)} · 执行 ${toolCnt} 步操作`
      : `已工作 ${fmtSecs(ms)}`;
    a.summaryLabel.textContent = text;
    return { text, ms };
  }

  function setBusy(flag) {
    appState.busy = flag;
    const sendBtn = $("send-btn");
    sendBtn.classList.toggle("is-stop", flag);
    sendBtn.title = flag ? "停止生成" : "发送 (Enter)";
    sendBtn.querySelector(".send-icon").hidden = flag;
    sendBtn.querySelector(".stop-icon").hidden = !flag;
    if (appState.liveTimer) {
      clearInterval(appState.liveTimer);
      appState.liveTimer = null;
    }
    if (flag) {
      appState.liveMetrics = {};
      appState.liveTimer = setInterval(refreshRuntime, 1000);
      refreshRuntime();
    } else {
      appState.liveMetrics = null;
    }
  }

  function commitAssistantToConv(elapsedMs) {
    const a = appState.activeAssistant;
    if (!a) return;
    const { text: summaryText, ms } = finishWorkSummary(a, elapsedMs);
    const statParts = [];
    if (a.totalOutTokens > 0) statParts.push(`${fmtTokens(a.totalOutTokens)} 个词元`);
    if (a.lastTokS > 0) statParts.push(`${a.lastTokS.toFixed(1)} 词元/秒`);
    statParts.push(fmtSecs(ms));
    const statsSummary = statParts.join(" · ");

    const conv = activeConv();
    const ent = {
      role: "assistant",
      text: a.answerText,
      thinking: a.thinkingText,
      tools: a.toolHistory,
      todos: a.todos,
      previews: a.previews,
      summaryText,
      elapsedMs: ms,
      telemetryLine: a.telemetryLine,
      statsSummary,
    };
    const entIdx = conv.entries.push(ent) - 1;
    a.footEl.replaceWith(buildMessageFooter(ent, entIdx));
    conv.updatedAt = Date.now();
    saveConversations();
    renderConversations();
  }

  async function dispatchPromptSubmission(text, atts) {
    $("prompt-input").value = "";
    autoResizePrompt();
    appState.attachments = [];
    renderAttachments();
    closeAllPopovers();

    const trimmed = String(text || "").trim();
    if (trimmed.startsWith("/")) {
      const m = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
      const cmd = (m?.[1] || "").toLowerCase();
      const rest = (m?.[2] || "").trim();
      if (cmd === "/compact") { await runCompactCommand(); return; }
      if (cmd === "/new" || cmd === "/clear") { await createNewConversation(); return; }
      if (cmd === "/stop") { stopLoopCommand(true); await invoke("stop_chat"); return; }
      if (cmd === "/export") { await exportActiveConversation(); return; }
      if (cmd === "/settings") { openSettingsModal("appearance"); return; }
      if (cmd === "/model" || cmd === "/tune" || cmd === "/models") { switchTab("models"); return; }
      if (cmd === "/serve") { switchTab("serving"); return; }
      if (cmd === "/monitor") { switchTab("monitor"); return; }
      if (cmd === "/plugins") { switchTab("plugins"); return; }
      if (cmd === "/skills") { openSettingsModal("tools"); return; }
      if (cmd === "/workspace") { switchTab("workspace"); return; }
      if (cmd === "/workdir") { await pickFolderForWorkdir(false); return; }
      if (cmd === "/prompt") { switchTab("models"); return; }
      if (cmd === "/theme") { $("theme-btn").click(); return; }
      if (cmd === "/focus") {
        appState.settings.focus_mode = !appState.settings.focus_mode;
        applyAppearanceSettings(appState.settings);
        invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
        return;
      }
      if (cmd === "/preview") { await pickPreviewLocalFile(); return; }
      if (cmd === "/website") { openWebsitePreview(rest); return; }
      if (cmd === "/loop") { startLoopCommand(rest); return; }
      if (cmd === "/help") { showSlashHelpCard(); return; }
      if (["/goal", "/plan", "/research", "/time-skip"].includes(cmd) && !rest) {
        appendCompactNoticeCard({ ok: false, message: `请在 ${cmd} 后输入具体内容，例如：${cmd} 整理当前项目结构并验证构建` });
        return;
      }
      const customCmd = (appState.harness?.commands || [])
        .find((c) => c.name && `/${c.name}`.toLowerCase() === cmd);
      if (customCmd) {
        const expanded = (customCmd.template || "").replace(/\$ARGUMENTS/g, rest).trim();
        text = expanded || rest;
      }
    }

    let sendText = text;
    let displayText = trimmed;
    if (appState.pendingQuote) {
      const q = appState.pendingQuote;
      sendText = `> 引用(${q.role === "assistant" ? "助手" : "用户"}): ${q.text}\n\n${text}`;
      clearPendingQuote();
    }

    const empty = $("empty-state");
    if (empty) empty.remove();

    const conv = activeConv();
    if (conv.title === "新对话" && sendText && appState.settings.auto_chat_title !== false) {
      conv.title = (displayText || sendText).slice(0, 26);
    }
    const userEnt = {
      role: "user",
      text: displayText,
      attachments: atts.map((a) => ({ name: a.name, kind: a.kind })),
    };
    const userIdx = conv.entries.push(userEnt) - 1;
    conv.turns = (conv.turns || 0) + 1;
    conv.updatedAt = Date.now();
    saveConversations();
    renderConversations();

    const userMsg = document.createElement("div");
    userMsg.className = "msg msg--user";
    const attHtml = atts.length
      ? `<div class="msg__atts">${atts.map((a) => `<span class="msg__att-tag">${esc(a.name)}</span>`).join("")}</div>`
      : "";
    userMsg.innerHTML = `${attHtml}<div class="msg__bubble">${esc(displayText || "(已附加文件)")}</div>`;
    userMsg.append(buildMessageFooter(userEnt, userIdx));
    $("chat-thread").append(userMsg);

    appState.activeAssistant = createAssistantCard();
    startWorkTicker(appState.activeAssistant);
    setBusy(true);
    scrollBottom();

    try {
      await invoke("send_chat", { message: sendText, attachments: atts });
    } catch (err) {
      appState.activeAssistant.mdEl.innerHTML += `<p style="color:var(--st-danger)">${esc(err)}</p>`;
      commitAssistantToConv();
      appState.activeAssistant = null;
      setBusy(false);
    }
  }

  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("prompt-input").value.trim();
    const atts = appState.attachments.slice();
    if (!text && !atts.length) return;

    if (appState.busy) {
      const mode = appState.settings.while_busy || "wait";
      if (mode === "queue") {
        appState.queuedMessages.push({ text, atts });
        $("prompt-input").value = "";
        appState.attachments = [];
        renderAttachments();
        return;
      }
      if (mode === "interject") {
        appState.queuedMessages.unshift({ text, atts });
        $("prompt-input").value = "";
        appState.attachments = [];
        renderAttachments();
        await invoke("stop_chat");
        return;
      }
      return;
    }

    await dispatchPromptSubmission(text, atts);
  });

  async function applyWorkspaceLayout(layout, syncTools = false) {
    const mode = layout === "knowledge" ? "knowledge" : "engineering";
    document.body.dataset.layout = mode;
    const pill = $("layout-mode-btn");
    if (pill) {
      pill.textContent = mode === "knowledge" ? "📚 知识工作" : "🛠 软件工程";
    }
    if (mode === "knowledge") {
      if (appState.activeTab === "serving") switchTab("chat");
      if (!$("preview-drawer").hidden && (appState.activeDockTab === "terminal" || appState.activeDockTab === "changes")) {
        openRightDock("context");
      }
    }
    if (!activeConv().entries?.length && $("empty-state")) {
      renderEmptyState();
    }
    updateTelemetryDisplays(appState.lastMetrics);

    if (syncTools && appState.settings.layout_sync_tools && Array.isArray(appState.plugins)) {
      const targetEnabled = mode === "engineering";
      for (const id of ["strata-shell-jobs", "strata-visual-browser"]) {
        const p = appState.plugins.find((x) => x.manifest.id === id);
        if (p && p.manifest.enabled !== targetEnabled) {
          try {
            appState.plugins = await invoke("set_plugin_enabled", { id, enabled: targetEnabled });
          } catch (e) {}
        }
      }
      renderPlugins();
      if (!$("settings-modal").hidden) renderSettingsTools();
    }
  }

  $("layout-mode-btn").addEventListener("click", async () => {
    const next = (appState.settings.workspace_layout || "engineering") === "engineering" ? "knowledge" : "engineering";
    appState.settings.workspace_layout = next;
    await applyWorkspaceLayout(next, true);
    try {
      appState.settings = await invoke("save_app_settings", { settings: appState.settings });
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
    } catch (e) {}
  });

  // ---- Strata-Style Settings Modal ----
  function applyAppearanceSettings(cfg) {
    appState.settings = { ...appState.settings, ...cfg };
    document.documentElement.style.setProperty("--st-reading-size", `${cfg.reading_font_size || 14}px`);
    const widthMap = { comfortable: "760px", wide: "980px", full: "100%" };
    document.documentElement.style.setProperty("--st-reply-max", widthMap[cfg.reply_width] || "840px");
    document.documentElement.dataset.density = cfg.density || "comfortable";
    document.body.style.zoom = `${cfg.ui_scale || 100}%`;
    $("chat-thread").classList.toggle("hide-failed-tools", Boolean(cfg.hide_failed_tools));
    applyWorkspaceLayout(cfg.workspace_layout || "engineering", false);

    const isFocus = Boolean(cfg.focus_mode);
    $("app-shell").classList.toggle("is-focus", isFocus);
    $("sidebar-expand-btn").hidden = !(isFocus || $("app-shell").classList.contains("is-collapsed"));

    if ($("set-compact-hint")) {
      const pct = Number(cfg.compact_threshold_pct || 80);
      const limit = appState.maxContext || 262144;
      const trig = Math.round((limit * pct) / 100);
      $("set-compact-hint").textContent = `当前上限 ${fmtTokens(limit)} 词元：达到 ${pct}%（约 ${fmtTokens(trig)} 词元）时建议压缩历史消息。`;
    }
    if ($("set-model-summary")) {
      $("set-model-summary").textContent = appState.selectedConfig
        ? `${appState.selectedConfig.id} (${appState.selectedConfig.model_name}) · 端口 ${appState.selectedConfig.port}`
        : "尚未检测到本地配置";
    }
  }

  function populateSettingsForm() {
    const s = appState.settings;
    $("set-language").value = "zh-CN";
    $("set-while-busy").value = s.while_busy || "wait";
    $("set-done-sound").checked = Boolean(s.done_sound);
    $("set-approval-notify").checked = Boolean(s.approval_notify);
    $("set-minimize-tray").checked = Boolean(s.minimize_to_tray);
    $("set-autostart").checked = Boolean(s.auto_start);
    $("set-autoload-model").checked = Boolean(s.auto_load_model);
    $("set-auto-title").checked = s.auto_chat_title !== false;
    $("set-default-perm").value = s.default_permission_mode || "default";
    $("set-default-effort").value = s.default_reasoning_effort || "high";
    $("set-hide-failed").checked = Boolean(s.hide_failed_tools);
    $("set-elec-price").value = String(s.electricity_price ?? 0.55);
    $("set-theme").value = s.theme || "light";
    $("set-reading-size").value = String(s.reading_font_size || 14);
    $("set-reading-size-val").textContent = `${s.reading_font_size || 14} px`;
    $("set-ui-scale").value = String(s.ui_scale || 100);
    $("set-reply-width").value = s.reply_width || "comfortable";
    $("set-density").value = s.density || "comfortable";
    $("set-focus-mode").checked = Boolean(s.focus_mode);
    $("set-workspace-layout").value = s.workspace_layout || "engineering";
    $("set-layout-sync-tools").checked = s.layout_sync_tools !== false;
    $("set-compact-threshold").value = String(s.compact_threshold_pct || 80);
  }

  function renderSettingsTools() {
    const baseCard = $("settings-tools-base-card");
    const largeCard = $("settings-tools-large-card");
    if (!baseCard || !largeCard) return;

    const LARGE_TASK_IDS = new Set([
      "strata-subagent",
      "strata-goal",
      "strata-ask-user",
      "strata-todo",
      "strata-skills",
      "strata-present",
    ]);
    const LARGE_LABELS = {
      "strata-subagent": { title: "辅助助手", desc: "允许助手启动多个帮手，同时处理任务的不同部分。" },
      "strata-goal": { title: "目标", desc: "允许你用 /goal 设定目标。助手会一直工作直到完成。" },
      "strata-ask-user": { title: "向你提问", desc: "当助手需要你做决定时，可以暂停并向你提问，并给出可选的答案。" },
      "strata-todo": { title: "待办清单", desc: "允许助手在处理大任务时维护一份清单。" },
      "strata-skills": { title: "技能", desc: "当技能适合任务时，允许助手使用你保存的技能。" },
      "strata-present": { title: "显示结果", desc: "允许助手在聊天旁的预览中显示页面或文件。" },
    };

    const renderRow = (p, override = null) => {
      const m = p.manifest;
      const title = override?.title || m.name;
      const desc = override?.desc || m.description || "";
      return `
        <div class="setting-row" data-skeywords="工具 ${esc(title)} ${esc(m.name)} ${esc(m.id)}">
          <div class="setting-row__info">
            <div class="setting-row__title">${esc(title)}</div>
            <div class="setting-row__hint">${esc(desc)}</div>
          </div>
          <div class="setting-row__ctrl">
            <label class="st-switch">
              <input type="checkbox" data-setting-plugin="${esc(m.id)}" ${m.enabled ? "checked" : ""}>
              <span></span>
            </label>
          </div>
        </div>`;
    };

    baseCard.innerHTML = appState.plugins
      .filter((p) => !LARGE_TASK_IDS.has(p.manifest.id))
      .map((p) => renderRow(p))
      .join("");

    const orderedLarge = ["strata-subagent", "strata-goal", "strata-ask-user", "strata-todo", "strata-skills", "strata-present"]
      .map((id) => appState.plugins.find((p) => p.manifest.id === id))
      .filter(Boolean);
    largeCard.innerHTML = orderedLarge.map((p) => renderRow(p, LARGE_LABELS[p.manifest.id])).join("");

    [baseCard, largeCard].forEach((container) => {
      container.querySelectorAll("[data-setting-plugin]").forEach((chk) => {
        chk.addEventListener("change", async (e) => {
          appState.plugins = await invoke("set_plugin_enabled", { id: chk.dataset.settingPlugin, enabled: e.target.checked });
          renderPlugins();
        });
      });
    });
  }

  function renderSettingsHarness() {
    const box = $("settings-harness-card");
    if (!box) return;
    const h = appState.harness;
    const refreshBtn = `<div class="row-gap" style="justify-content:flex-end;margin-bottom:8px;">
      <button class="st-btn st-btn--sm" id="set-harness-refresh-btn" type="button">重新扫描</button>
    </div>`;
    if (!h) {
      box.innerHTML = `${refreshBtn}<div class="muted">正在读取本机 Harness 配置…</div>`;
      $("set-harness-refresh-btn")?.addEventListener("click", () => loadHarness(true).then(renderSettingsHarness));
      return;
    }
    const badge = (src) => `<span class="muted" style="font-size:11px;">· ${esc(src || "Strata")}</span>`;
    const fileRows = (h.instruction_files || []).map((p) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">指令文件</div>
          <div class="setting-row__hint">${esc(p)}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(p)}">定位</button></div>
      </div>`).join("");
    const configRows = (h.config_files || []).map((p) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">OpenCode 配置</div>
          <div class="setting-row__hint">${esc(p)}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(p)}">定位</button></div>
      </div>`).join("");
    const skillRows = (h.skills || []).map((s) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">${esc(s.name)} ${badge(s.source)}</div>
          <div class="setting-row__hint">${esc(s.description || s.id)}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(s.path)}">定位</button></div>
      </div>`).join("");
    const commandRows = (h.commands || []).map((c) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">/${esc(c.name)} ${badge(c.source)}</div>
          <div class="setting-row__hint">${esc(c.description || "自定义命令")}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(c.path)}">定位</button></div>
      </div>`).join("");
    const agentRows = (h.agents || []).map((a) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">${esc(a.name)} ${badge(a.source)}</div>
          <div class="setting-row__hint">${esc(a.description || a.mode || "命名代理")}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(a.path)}">定位</button></div>
      </div>`).join("");
    const section = (title, count, rows) => rows
      ? `<h4 style="margin:14px 0 4px;font-size:13px;">${title} (${count})</h4>${rows}`
      : "";
    const warn = (h.warnings || []).length
      ? `<div class="muted" style="margin-top:10px;">提示：${esc(h.warnings.join("；"))}</div>` : "";
    box.innerHTML = `${refreshBtn}
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">兼容目录 · ${esc(h.workdir || appState.workdir || "-")}</div>
          <div class="setting-row__hint">已读取 ${(h.instruction_files || []).length} 个指令文件、${(h.skills || []).length} 个技能、${(h.commands || []).length} 个自定义命令、${(h.agents || []).length} 个命名代理。</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(h.workdir || appState.workdir)}">打开工作区</button></div>
      </div>
      ${section("指令文件", (h.instruction_files || []).length, fileRows)}
      ${section("OpenCode 配置", (h.config_files || []).length, configRows)}
      ${section("技能", (h.skills || []).length, skillRows)}
      ${section("自定义命令", (h.commands || []).length, commandRows)}
      ${section("命名代理", (h.agents || []).length, agentRows)}
      ${warn}`;
    $("set-harness-refresh-btn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "扫描中…";
      await loadHarness(true);
      renderSettingsHarness();
    });
    box.querySelectorAll("[data-reveal-path]").forEach((btn) => {
      btn.addEventListener("click", () => revealPath(btn.dataset.revealPath));
    });
  }

  function renderSettingsStorage() {
    const box = $("settings-storage-card");
    if (!box) return;
    const convBytes = new Blob([localStorage.getItem(STORAGE_CONVS) || "[]"]).size;
    const paths = [
      { label: "Strata 本地模型配置目录", val: appState.dirs.install_dir },
      { label: "应用设置与数据目录", val: appState.dirs.data_dir },
      { label: "插件目录", val: appState.dirs.plugins_dir },
      { label: "当前工作区目录", val: appState.workdir },
    ].filter((x) => x.val);
    box.innerHTML = paths.map((item) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">${esc(item.label)}</div>
          <div class="setting-row__hint">${esc(item.val)}</div>
        </div>
        <div class="setting-row__ctrl">
          <button class="st-btn st-btn--sm" type="button" data-open-dir="${esc(item.val)}">打开目录</button>
        </div>
      </div>`).join("") + `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">本地对话缓存</div>
          <div class="setting-row__hint">当前共保存 ${appState.conversations.length} 个会话，占用约 ${(convBytes / 1024).toFixed(1)} KB。</div>
        </div>
        <div class="setting-row__ctrl">
          <button class="st-btn st-btn--sm st-btn--danger" id="set-clear-cache-btn" type="button">清空历史对话</button>
        </div>
      </div>`;
    box.querySelectorAll("[data-open-dir]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try { await invoke("open_in_explorer", { path: btn.dataset.openDir }); } catch (err) { toast("无法打开目录: " + err); }
      });
    });
    const clearBtn = $("set-clear-cache-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", async () => {
        if (appState.busy) return;
        const confirmed = await appConfirm({
          title: "清空历史对话",
          msg: `确定要删除全部 ${appState.conversations.length} 个历史对话吗？此操作不可恢复。`,
          okText: "全部删除",
          danger: true,
        });
        if (!confirmed) return;
        localStorage.removeItem(STORAGE_CONVS);
        appState.conversations = [];
        await createNewConversation();
        renderSettingsStorage();
      });
    }
  }

  async function persistSettingsFromForm() {
    const prevLayout = appState.settings.workspace_layout || "engineering";
    const nextLayout = $("set-workspace-layout").value === "knowledge" ? "knowledge" : "engineering";
    const next = {
      ...appState.settings,
      language: "zh-CN",
      while_busy: $("set-while-busy").value,
      done_sound: $("set-done-sound").checked,
      approval_notify: $("set-approval-notify").checked,
      minimize_to_tray: $("set-minimize-tray").checked,
      auto_start: $("set-autostart").checked,
      auto_load_model: $("set-autoload-model").checked,
      auto_chat_title: $("set-auto-title").checked,
      default_permission_mode: $("set-default-perm").value,
      default_reasoning_effort: $("set-default-effort").value,
      hide_failed_tools: $("set-hide-failed").checked,
      electricity_price: Math.max(0, Number($("set-elec-price").value || 0.55)),
      max_tool_rounds: 0,
      theme: $("set-theme").value,
      reading_font_size: Number($("set-reading-size").value || 14),
      ui_scale: Number($("set-ui-scale").value || 100),
      reply_width: $("set-reply-width").value,
      density: $("set-density").value,
      focus_mode: $("set-focus-mode").checked,
      workspace_layout: nextLayout,
      layout_sync_tools: $("set-layout-sync-tools").checked,
      compact_threshold_pct: Number($("set-compact-threshold").value || 80),
    };
    $("set-reading-size-val").textContent = `${next.reading_font_size} px`;
    applyAppearanceSettings(next);
    if (prevLayout !== nextLayout) {
      await applyWorkspaceLayout(nextLayout, true);
    }
    await applyThemeChoice(next.theme, true);
    try {
      appState.settings = await invoke("save_app_settings", { settings: next });
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
    } catch (err) {
      toast("保存设置失败: " + err);
    }
  }

  function openSettingsModal(tab = "appearance") {
    populateSettingsForm();
    renderSettingsTools();
    renderSettingsHarness();
    if (!appState.harness) loadHarness(true).then(() => renderSettingsHarness());
    renderSettingsStorage();
    applyAppearanceSettings(appState.settings);
    $("settings-search-input").value = "";
    $("settings-search-clear").hidden = true;
    filterSettingsSearch("");
    switchSettingsTab(tab);
    $("settings-modal").hidden = false;
  }

  function closeSettingsModal() {
    $("settings-modal").hidden = true;
  }

  function switchSettingsTab(tab) {
    document.querySelectorAll(".settings-nav__item").forEach((b) => b.classList.toggle("is-active", b.dataset.stab === tab));
    document.querySelectorAll(".settings-tabpanel").forEach((p) => p.classList.toggle("is-active", p.dataset.spanel === tab));
    $("settings-scroll").scrollTop = 0;
  }

  function filterSettingsSearch(query) {
    const q = query.trim().toLowerCase();
    $("settings-search-clear").hidden = !q;
    const panels = document.querySelectorAll(".settings-tabpanel");
    const rows = document.querySelectorAll(".settings-tabpanel .setting-row");
    if (!q) {
      rows.forEach((r) => { r.hidden = false; });
      const activeNav = document.querySelector(".settings-nav__item.is-active")?.dataset.stab || "appearance";
      switchSettingsTab(activeNav);
      return;
    }
    panels.forEach((p) => {
      let hits = 0;
      p.querySelectorAll(".setting-row").forEach((r) => {
        const hay = `${r.dataset.skeywords || ""} ${r.textContent || ""}`.toLowerCase();
        const match = hay.includes(q);
        r.hidden = !match;
        if (match) hits += 1;
      });
      p.classList.toggle("is-active", hits > 0);
    });
  }

  $("open-settings-btn").addEventListener("click", () => openSettingsModal("appearance"));
  $("settings-close-btn").addEventListener("click", closeSettingsModal);
  $("settings-modal").addEventListener("click", (e) => { if (e.target === $("settings-modal")) closeSettingsModal(); });
  document.querySelectorAll(".settings-nav__item").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("settings-search-input").value = "";
      filterSettingsSearch("");
      switchSettingsTab(btn.dataset.stab);
    });
  });
  $("settings-search-input").addEventListener("input", (e) => filterSettingsSearch(e.target.value));
  $("settings-search-clear").addEventListener("click", () => {
    $("settings-search-input").value = "";
    filterSettingsSearch("");
  });
  $("set-play-sound-btn").addEventListener("click", playDoneChime);
  $("set-edit-rules-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-goto-models-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-open-cfg-file-btn").addEventListener("click", openSelectedConfigFile);
  $("set-ctx-goto-models-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-goto-plugins-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("plugins"); });
  $("set-goto-monitor-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("monitor"); });
  [
    "set-language", "set-while-busy", "set-done-sound", "set-approval-notify",
    "set-minimize-tray", "set-autostart", "set-autoload-model", "set-auto-title",
    "set-default-perm", "set-default-effort", "set-hide-failed", "set-elec-price",
    "set-theme", "set-reading-size", "set-ui-scale",
    "set-reply-width", "set-density", "set-focus-mode", "set-workspace-layout", "set-layout-sync-tools", "set-compact-threshold",
  ].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener("change", persistSettingsFromForm);
    if (el.type === "range") {
      el.addEventListener("input", () => {
        $("set-reading-size-val").textContent = `${el.value} px`;
        document.documentElement.style.setProperty("--st-reading-size", `${el.value}px`);
      });
    }
  });

  $("prompt-input").addEventListener("keydown", (e) => {
    const slashOpen = !$("slash-menu").hidden;
    if (slashOpen) {
      const menu = $("slash-menu");
      const opts = Array.from(menu.querySelectorAll(".popover-option"));
      if (opts.length) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          slashCursor = (slashCursor + 1) % opts.length;
          renderSlashHighlight(menu);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          slashCursor = (slashCursor - 1 + opts.length) % opts.length;
          renderSlashHighlight(menu);
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
          e.preventDefault();
          opts[slashCursor]?.click();
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
    else if (e.key === "Escape") closeAllPopovers();
  });

  async function init() {
    if (tauriEvent?.listen) {
      await tauriEvent.listen("chat:reasoning", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.thinkBody.hidden = false;
        a.thinkingText += payload.delta || "";
        a.thinkBody.textContent = a.thinkingText;
        a.thinkBody.scrollTop = a.thinkBody.scrollHeight;
      });
      await tauriEvent.listen("chat:content", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.activeToolName = "";
        const step = payload.step || 0;
        if (step !== a.lastStep) {
          a.lastStep = step;
          if (a.answerText.trim()) a.answerText += "\n\n";
        }
        a.answerText += payload.delta || "";
        a.mdEl.innerHTML = renderMarkdown(a.answerText);
        scrollBottom();
      });
      await tauriEvent.listen("chat:tool_start", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.activeToolName = payload.name || "";
        const tc = document.createElement("div");
        tc.className = "tool-card";
        const argStr = JSON.stringify(payload.args || {});
        tc.innerHTML = `
          <div class="tool-card__head">
            <span class="tool-card__name">${esc(payload.name)}</span>
            <span class="tool-card__preview">${esc(argStr)}</span>
            <span class="tool-badge tool-badge--run">运行中</span>
          </div>
          <div class="tool-card__body">${esc("ARGS:\n" + argStr)}</div>`;
        a.toolsWrap.append(tc);
        a.toolCards.set(payload.id, { el: tc, name: payload.name, args: payload.args || {}, argStr });
      });
      await tauriEvent.listen("chat:tool_confirm", ({ payload }) => {
        notifyBackground("Strata 需要您的批准", `${payload.name || "工具"}: ${payload.reason || "请确认是否执行"}`);
        playDoneChime();
        const bar = document.createElement("div");
        bar.className = "confirm-bar";
        bar.innerHTML = `
          <div><strong>${esc(payload.reason || "需要确认执行该操作")}</strong> (${esc(payload.name)})</div>
          <div class="confirm-bar__cmd">${esc(JSON.stringify(payload.args || {}))}</div>
          <div class="confirm-bar__row">
            <button class="st-btn st-btn--sm st-btn--primary confirm-allow-btn" type="button">允许执行</button>
            <button class="st-btn st-btn--sm confirm-always-btn" type="button" title="本对话内同类操作不再询问">本对话内始终允许</button>
            <button class="st-btn st-btn--sm st-btn--danger confirm-deny-btn" type="button">拒绝</button>
          </div>`;
        const dock = $("approval-dock");
        const close = () => {
          bar.remove();
          if (!dock.children.length) dock.hidden = true;
        };
        bar.querySelector(".confirm-allow-btn").addEventListener("click", async () => {
          close();
          await invoke("resolve_tool_confirm", { confirmId: payload.confirm_id, approved: true });
        });
        bar.querySelector(".confirm-always-btn").addEventListener("click", async () => {
          close();
          await invoke("always_allow_tool", { confirmId: payload.confirm_id, toolName: payload.name || "" });
        });
        bar.querySelector(".confirm-deny-btn").addEventListener("click", async () => {
          close();
          await invoke("resolve_tool_confirm", { confirmId: payload.confirm_id, approved: false });
        });
        dock.hidden = false;
        dock.append(bar);
        dock.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
      await tauriEvent.listen("chat:ask_user", ({ payload }) => {
        notifyBackground("Strata 需要您的答复", payload.question || "请选择下一步方案");
        const dock = $("approval-dock");
        const box = document.createElement("div");
        box.className = "ask-card";
        const opts = Array.isArray(payload.options) ? payload.options : [];
        box.innerHTML = `
          <div><strong>需要你的决定：</strong>${esc(payload.question || "")}</div>
          <div class="ask-options">${opts.map((o) => `<button class="st-btn st-btn--sm" type="button">${esc(o)}</button>`).join("")}<button class="st-btn st-btn--sm ask-other-btn" type="button">其他…</button></div>
          <div class="ask-custom" hidden>
            <input class="st-input ask-custom-input" type="text" placeholder="输入自定义回答，回车提交…">
            <button class="st-btn st-btn--sm st-btn--primary ask-custom-send" type="button">提交</button>
          </div>`;
        const answer = async (ans) => {
          box.remove();
          if (!dock.children.length) dock.hidden = true;
          await invoke("resolve_ask_user", { askId: payload.ask_id, answer: ans });
        };
        box.querySelectorAll(".ask-options > button:not(.ask-other-btn)").forEach((btn) => {
          btn.addEventListener("click", () => answer(btn.textContent));
        });
        const customWrap = box.querySelector(".ask-custom");
        const customInput = box.querySelector(".ask-custom-input");
        box.querySelector(".ask-other-btn").addEventListener("click", () => {
          customWrap.hidden = false;
          customInput.focus();
        });
        const submitCustom = () => {
          const v = customInput.value.trim();
          if (v) answer(v);
        };
        box.querySelector(".ask-custom-send").addEventListener("click", submitCustom);
        customInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); submitCustom(); }
        });
        dock.hidden = false;
        dock.append(box);
        dock.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
      await tauriEvent.listen("chat:todo_update", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.todos = payload.stages || [];
        renderTodoStages(a.todoEl, a.todos);
        scrollBottom();
      });
      await tauriEvent.listen("chat:preview", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        upsertPreviewArtifact(a.previewsWrap, payload, a.previews);
        scrollBottom();
      });
      await tauriEvent.listen("chat:browser_frame", ({ payload }) => {
        appState.lastBrowserFrame = {
          title: payload.title || "实时浏览器自检",
          url: payload.url || "-",
          frame: payload.frame,
        };
        if (!$("preview-drawer").hidden || payload.tool === "browser_open" || payload.tool === "browser_update_html") {
          openPreviewDrawer(appState.lastBrowserFrame);
        }
      });
      await tauriEvent.listen("chat:tool_result", ({ payload }) => {
        const a = appState.activeAssistant;
        const entry = a?.toolCards.get(payload.id);
        if (!entry) return;
        a.activeToolName = "";
        const resObj = payload.result || {};
        if (!resObj.ok) entry.el.classList.add("is-failed");
        const badge = entry.el.querySelector(".tool-badge");
        badge.className = "tool-badge " + (resObj.ok ? "tool-badge--ok" : "tool-badge--err");
        badge.textContent = resObj.ok ? "成功" : "失败";
        entry.el.querySelector(".tool-card__body").textContent =
          `ARGS:\n${entry.argStr}\n\nRESULT:\n${JSON.stringify(resObj, null, 2)}`;
        a.toolHistory.push({ name: entry.name, args: entry.args, result: resObj, ok: Boolean(resObj.ok) });
      });
      await tauriEvent.listen("chat:live_stats", ({ payload }) => {
        appState.liveMetrics = payload;
        // Do not paint on every stream chunk (≈3x per second). refreshRuntime()
        // samples the engine's live metrics at 1 Hz and renders through the
        // shared telemetry queue, keeping chat and monitor views in sync.
      });
      await tauriEvent.listen("chat:telemetry", ({ payload }) => {
        appState.lastMetrics = payload;
        const conv = activeConv();
        conv.turns = payload.turns ?? conv.turns;
        conv.steps = payload.steps ?? conv.steps;
        conv.sessionTokens = payload.session_tokens ?? conv.sessionTokens;
        addDailyTokens((payload.prompt_tokens || 0) + (payload.completion_tokens || 0));
        queueTelemetryDisplays(payload);

        const a = appState.activeAssistant;
        if (!a) return;
        a.totalOutTokens = (a.totalOutTokens || 0) + Number(payload.completion_tokens || 0);
        if (typeof payload.tok_s === "number") a.lastTokS = payload.tok_s;
        const spd = typeof payload.tok_s === "number" ? ` · ${payload.tok_s.toFixed(1)} tok/s` : "";
        a.telemetryLine = `step ${payload.step}: prompt=${payload.prompt_tokens} (reused=${payload.reused_tokens}) · out=${payload.completion_tokens}${spd}`;
        a.telEl.textContent = a.telemetryLine;
        if (!$("preview-drawer").hidden && appState.activeDockTab === "context") refreshDockContext();
      });
      await tauriEvent.listen("chat:done", async ({ payload }) => {
        commitAssistantToConv(payload?.elapsed_ms);
        appState.activeAssistant = null;
        setBusy(false);
        if (appState.settings.done_sound) playDoneChime();
        refreshRuntime();
        if (appState.queuedMessages.length) {
          const nextMsg = appState.queuedMessages.shift();
          await dispatchPromptSubmission(nextMsg.text, nextMsg.atts);
        }
      });
      await tauriEvent.listen("chat:error", ({ payload }) => {
        const a = appState.activeAssistant;
        if (a) {
          a.mdEl.innerHTML += `<p style="color:var(--st-danger)">错误：${esc(payload.message)}</p>`;
          commitAssistantToConv();
          appState.activeAssistant = null;
        }
        setBusy(false);
        refreshRuntime();
      });
    }

    try {
      const boot = await invoke("get_bootstrap");
      appState.configs = boot.configs || [];
      appState.plugins = boot.plugins || [];
      appState.mcpServers = boot.mcp_servers || [];
      appState.workdir = stripWinPrefix(boot.workdir || "");
      appState.dirs = {
        install_dir: stripWinPrefix(boot.install_dir || ""),
        data_dir: stripWinPrefix(boot.data_dir || ""),
        plugins_dir: stripWinPrefix(boot.plugins_dir || ""),
      };
      if (boot.app_settings) appState.settings = { ...appState.settings, ...boot.app_settings };

      const savedId = appState.settings.last_profile_id;
      if (savedId) {
        const idx = appState.configs.findIndex((c) => c.id === savedId);
        if (idx >= 0) appState.selectedIdx = idx;
      }

      await applyThemeChoice(appState.settings.theme || "light", true);
      applyAppearanceSettings(appState.settings);
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        if (appState.settings.theme === "system") applyThemeChoice("system", true);
      });

      await loadConversations();
      updateWorkdirUI(appState.workdir);
      updateEffortUI(boot.reasoning_effort || "high");
      updatePermissionUI(boot.permission_mode || "default");
      $("plugins-dir-note").textContent = `自定义插件目录: ${appState.dirs.plugins_dir}`;
      renderProfileSelect();
      renderPlugins();
      renderMcpServers();

      try {
        const pcfg = await invoke("get_system_prompt_config");
        fillPromptPanel(pcfg);
        $("custom-prompt-input").value = pcfg.custom || "";
      } catch (e) {}

      if (activeConv().entries?.length) {
        await switchConversation(appState.activeConvId);
      } else {
        renderConversations();
        renderConversationThread(activeConv());
        updateTelemetryDisplays({});
      }
      await refreshRuntime();
      await refreshServingView().catch(() => {});
      if (appState.settings.auto_load_model && !appState.runningEngine && appState.selectedConfig) {
        try {
          await invoke("start_engine", {
            configPath: appState.selectedConfig.path,
            port: appState.selectedConfig.port,
            modelName: appState.selectedConfig.model_name,
          });
          await refreshRuntime();
        } catch (e) {}
      }
      setInterval(refreshRuntime, 4000);
    } catch (err) {
      $("cs-dot").dataset.state = "offline";
      $("cs-ready-text").textContent = String(err);
    }
  }

  function clampPaneWidths() {
    const totalW = window.innerWidth || document.documentElement.clientWidth || 1280;
    const collapsed = $("app-shell").classList.contains("is-collapsed") || $("app-shell").classList.contains("is-focus");
    const sbMax = Math.max(210, Math.min(360, Math.floor(totalW * 0.30)));
    const curSb = Number(localStorage.getItem("strata.lite.sidebar_w") || 268);
    const sbW = collapsed ? 0 : Math.min(sbMax, Math.max(210, curSb));
    if (!collapsed) document.documentElement.style.setProperty("--st-sidebar-w", `${sbW}px`);

    const pvDrawer = $("preview-drawer");
    if (pvDrawer && !pvDrawer.hidden) {
      const minChatW = totalW < 960 ? 340 : 460;
      const sbResizerW = collapsed ? 0 : 6;
      const maxPv = Math.max(280, Math.min(580, totalW - sbW - sbResizerW - minChatW - 14));
      const curPv = Number(localStorage.getItem("strata.lite.preview_w") || 420);
      const pvW = Math.min(maxPv, Math.max(280, curPv));
      document.documentElement.style.setProperty("--st-preview-w", `${pvW}px`);
    }
  }

  function initResizers() {
    clampPaneWidths();
    window.addEventListener("resize", () => {
      clampPaneWidths();
      autoResizePrompt();
    });

    const bindDrag = (handleEl, minW, getMaxW, getWidth, setWidth, storageKey, isFromRight) => {
      if (!handleEl) return;
      handleEl.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = getWidth();
        document.body.classList.add("is-resizing");
        handleEl.classList.add("is-dragging");
        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const maxW = Math.max(minW, getMaxW());
          const next = Math.min(maxW, Math.max(minW, isFromRight ? startW - dx : startW + dx));
          setWidth(next);
        };
        const onUp = () => {
          document.body.classList.remove("is-resizing");
          handleEl.classList.remove("is-dragging");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          try { localStorage.setItem(storageKey, String(Math.round(getWidth()))); } catch (err) {}
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });
    };

    bindDrag(
      $("sidebar-resizer"),
      210,
      () => Math.min(360, Math.floor((window.innerWidth || 1280) * 0.30)),
      () => $("st-sidebar").getBoundingClientRect().width || 268,
      (w) => {
        document.documentElement.style.setProperty("--st-sidebar-w", `${w}px`);
        localStorage.setItem("strata.lite.sidebar_w", String(Math.round(w)));
      },
      "strata.lite.sidebar_w",
      false,
    );
    bindDrag(
      $("preview-resizer"),
      280,
      () => {
        const totalW = window.innerWidth || document.documentElement.clientWidth || 1280;
        const collapsed = $("app-shell").classList.contains("is-collapsed") || $("app-shell").classList.contains("is-focus");
        const sbW = collapsed ? 0 : ($("st-sidebar").getBoundingClientRect().width || 268);
        const minChatW = totalW < 960 ? 340 : 460;
        return Math.min(580, Math.floor(totalW * 0.46), totalW - sbW - minChatW - 18);
      },
      () => $("preview-drawer").getBoundingClientRect().width || 420,
      (w) => {
        document.documentElement.style.setProperty("--st-preview-w", `${w}px`);
        localStorage.setItem("strata.lite.preview_w", String(Math.round(w)));
      },
      "strata.lite.preview_w",
      true,
    );
  }

  document.addEventListener("click", () => {
    document.querySelectorAll(".artifact-menu").forEach((m) => { m.hidden = true; });
  });

  initResizers();
  init();
})();
