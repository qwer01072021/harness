// Personal Harness — syntax highlighter, markdown render, sparkline
import { esc } from "./00-core.js";

  // ---- VS Code Dark+ Multi-Language Syntax Highlighter ----
  export const HL_CTRL = new Set([
    "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "default",
    "try", "catch", "finally", "throw", "return", "await", "yield", "import", "from", "export",
    "as", "match", "loop", "elif", "except", "raise", "with", "pass", "then", "elseif", "end",
  ]);
  export const HL_KW = new Set([
    "const", "let", "var", "function", "async", "class", "extends", "implements", "interface",
    "type", "enum", "new", "delete", "typeof", "instanceof", "void", "in", "of", "static",
    "public", "private", "protected", "internal", "extern", "override", "virtual", "abstract", "sealed", "using", "readonly", "get", "set", "declare", "namespace",
    "fn", "pub", "mut", "struct", "impl", "trait", "mod", "use", "crate", "where", "ref", "move", "unsafe",
    "def", "lambda", "global", "nonlocal", "local", "and", "or", "not", "is",
    "true", "false", "null", "undefined", "None", "True", "False", "nil", "this", "super", "self", "Self", "NaN", "Infinity",
  ]);
  export const HL_TYPES = new Set([
    "string", "number", "boolean", "object", "any", "unknown", "never", "symbol", "bigint",
    "Promise", "Array", "Map", "Set", "WeakMap", "WeakSet", "Record", "Date", "RegExp", "Error",
    "Math", "JSON", "Object", "Number", "String", "Boolean", "Symbol", "Function",
    "Vec", "Option", "Result", "Some", "Ok", "Err", "Box", "Rc", "Arc", "HashMap", "PathBuf", "Path", "Value",
    "i8", "i16", "i32", "i64", "isize", "u8", "u16", "u32", "u64", "usize", "f32", "f64", "bool", "str", "char",
    "int", "uint", "nint", "nuint", "long", "ulong", "short", "ushort", "double", "decimal", "byte", "sbyte", "dynamic", "float", "list", "dict", "tuple", "set", "bytes",
    "document", "window", "console", "navigator", "location", "localStorage",
  ]);
  export const HL_SQL_KW = /^(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|DROP|ALTER|TABLE|INDEX|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AS|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|DISTINCT|UNION|ALL|AND|OR|NOT|NULL|TRUE|FALSE|CASE|WHEN|THEN|ELSE|END|IN|IS|LIKE|EXISTS|COUNT|SUM|AVG|MIN|MAX)$/i;

  export const PLAIN_TEXT_LANGS = new Set([
    "md", "markdown", "mdx", "txt", "text", "log", "csv", "tsv", "rst", "adoc", "org", "plain", "plaintext",
  ]);
  export const CODE_LANGS = new Set([
    "js", "mjs", "cjs", "jsx", "ts", "tsx", "rs", "rust", "py", "python",
    "html", "htm", "xml", "svg", "css", "scss", "less", "sass",
    "json", "jsonc", "yaml", "yml", "toml", "ini", "conf", "env",
    "sh", "bash", "zsh", "ps1", "powershell", "bat", "cmd",
    "sql", "c", "h", "cpp", "hpp", "cc", "cs", "java", "kt", "go",
    "php", "rb", "lua", "r", "swift", "dart", "vue", "svelte",
  ]);

  export function isPlainTextLang(hint = "") {
    const clean = String(hint || "").toLowerCase().replace(/^.*\./, "").trim();
    if (!clean) return false;
    return PLAIN_TEXT_LANGS.has(clean) || !CODE_LANGS.has(clean);
  }

  export function detectCodeLang(hint = "", code = "") {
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

  export function highlightCss(src) {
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

  export function highlightHtmlTag(tag) {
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

  export function highlightHtml(src) {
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

  export function highlightCodeTokens(src, lang = "js") {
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

  export function highlightCodeHtml(code, langHint = "") {
    const src = String(code || "");
    if (isPlainTextLang(langHint)) return esc(src);
    const lang = detectCodeLang(langHint, src);
    if (isPlainTextLang(lang)) return esc(src);
    if (lang === "html" || lang === "htm" || lang === "xml" || lang === "svg") return highlightHtml(src);
    if (lang === "css" || lang === "scss" || lang === "less") return highlightCss(src);
    return highlightCodeTokens(src, lang);
  }

  export function buildCodePreviewEl(code, langHint = "", opts = {}) {
    let currentCode = String(code ?? "");
    const cleanHint = String(langHint || "").toLowerCase().replace(/^.*\./, "").trim();
    const isPlain = cleanHint ? isPlainTextLang(cleanHint) : false;
    const lang = cleanHint ? cleanHint : detectCodeLang("", currentCode);
    const labelPrefix = /^(?:md|markdown|mdx|rst|adoc|org)$/.test(lang)
      ? "文档预览"
      : isPlain
        ? "文本预览"
        : "代码预览";
    const editable = Boolean(opts.editable && typeof opts.onSave === "function");
    const truncated = Boolean(opts.truncated);

    const wrap = document.createElement("div");
    wrap.className = "code-preview-wrap";

    let editing = false;
    let dirty = false;
    let saving = false;

    const renderView = () => {
      const langTag = lang ? ` · ${esc(lang.toUpperCase())}` : "";
      const editTitle = truncated ? "文件超过 512 KB 已截断预览，请点击“打开”用外部编辑器修改" : "编辑此文件";
      const editBtnHtml = editable
        ? `<button class="st-btn st-btn--xs code-preview-btn" type="button" data-cp-edit ${truncated ? "disabled" : ""} title="${esc(editTitle)}">编辑</button>`
        : "";
      const truncHint = truncated
        ? `<div class="code-preview-hint">文件超过 512 KB，当前为只读截断预览，请使用外部编辑器修改。</div>`
        : "";
      wrap.innerHTML = `
        <div class="code-preview-head">
          <span class="code-preview-title">${labelPrefix}${langTag}</span>
          <div class="code-preview-actions">
            ${editBtnHtml}
            <button class="st-btn st-btn--xs code-preview-btn" type="button" data-cp-copy>${isPlain ? "复制" : "复制代码"}</button>
          </div>
        </div>
        ${truncHint}
        <pre class="code-preview${isPlain ? " code-preview--plain" : ""}"><code>${highlightCodeHtml(currentCode, isPlain ? lang : langHint)}</code></pre>`;
      const copyBtn = wrap.querySelector("[data-cp-copy]");
      copyBtn?.addEventListener("click", () => {
        navigator.clipboard?.writeText(currentCode);
        copyBtn.textContent = "已复制";
        setTimeout(() => { copyBtn.textContent = isPlain ? "复制" : "复制代码"; }, 1200);
      });
      wrap.querySelector("[data-cp-edit]")?.addEventListener("click", () => {
        if (truncated) return;
        editing = true;
        dirty = false;
        opts.onEditingChange?.(true);
        renderEditor();
      });
    };

    const renderEditor = () => {
      const langTag = lang ? ` · ${esc(lang.toUpperCase())}` : "";
      const editorBody = isPlain
        ? `<textarea class="code-editor code-editor--plain" spellcheck="false" data-cp-textarea></textarea>`
        : `<div class="code-editor-stage" data-cp-stage>
            <pre class="code-editor-highlight" aria-hidden="true" data-cp-highlight><code data-cp-hl-code></code></pre>
            <textarea class="code-editor code-editor--overlay" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" data-cp-textarea></textarea>
          </div>`;
      wrap.innerHTML = `
        <div class="code-preview-head">
          <span class="code-preview-title">编辑中${langTag}<span class="code-preview-dirty" data-cp-dirty hidden>• 未保存</span></span>
          <div class="code-preview-actions">
            <button class="st-btn st-btn--xs st-btn--primary" type="button" data-cp-save title="保存 (Ctrl+S)">保存</button>
            <button class="st-btn st-btn--xs code-preview-btn" type="button" data-cp-cancel>返回</button>
          </div>
        </div>
        ${editorBody}`;
      const ta = wrap.querySelector("[data-cp-textarea]");
      const hlPre = wrap.querySelector("[data-cp-highlight]");
      const hlCode = wrap.querySelector("[data-cp-hl-code]");
      const dirtyEl = wrap.querySelector("[data-cp-dirty]");
      const saveBtn = wrap.querySelector("[data-cp-save]");
      const cancelBtn = wrap.querySelector("[data-cp-cancel]");
      ta.value = currentCode;

      let hlTimer = null;
      const syncHighlightScroll = () => {
        if (!hlPre) return;
        hlPre.scrollTop = ta.scrollTop;
        hlPre.scrollLeft = ta.scrollLeft;
      };
      const paintHighlight = () => {
        if (!hlCode) return;
        const val = ta.value;
        const padded = val.endsWith("\n") ? `${val} ` : val;
        hlCode.innerHTML = highlightCodeHtml(padded, langHint);
        syncHighlightScroll();
      };
      const scheduleHighlight = () => {
        if (!hlCode) return;
        if (ta.value.length > 150000) {
          clearTimeout(hlTimer);
          hlTimer = setTimeout(paintHighlight, 60);
        } else {
          paintHighlight();
        }
      };
      paintHighlight();

      const syncDirty = () => {
        dirty = ta.value !== currentCode;
        if (dirtyEl) dirtyEl.hidden = !dirty;
      };

      const doSave = async () => {
        if (saving) return;
        saving = true;
        const nextVal = ta.value;
        saveBtn.disabled = true;
        saveBtn.textContent = "保存中…";
        try {
          await opts.onSave(nextVal);
          currentCode = nextVal;
          syncDirty();
          saveBtn.textContent = "已保存";
          setTimeout(() => {
            if (saveBtn.isConnected) saveBtn.textContent = "保存";
          }, 1200);
        } catch (err) {
          saveBtn.textContent = "保存";
        } finally {
          saving = false;
          if (saveBtn.isConnected) saveBtn.disabled = false;
        }
      };

      ta.addEventListener("input", () => {
        syncDirty();
        scheduleHighlight();
      });
      ta.addEventListener("scroll", syncHighlightScroll);
      ta.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          doSave();
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          ta.value = ta.value.slice(0, start) + "  " + ta.value.slice(end);
          ta.selectionStart = ta.selectionEnd = start + 2;
          syncDirty();
          scheduleHighlight();
        }
      });
      saveBtn.addEventListener("click", doSave);
      cancelBtn.addEventListener("click", async () => {
        clearTimeout(hlTimer);
        if (dirty && typeof opts.confirmDiscard === "function") {
          const ok = await opts.confirmDiscard();
          if (!ok) return;
        }
        editing = false;
        dirty = false;
        opts.onEditingChange?.(false);
        renderView();
      });
      ta.focus();
    };

    renderView();
    return wrap;
  }

  function splitTableRow(line) {
    let s = String(line || "").trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    const cells = [];
    let cur = "";
    let inCode = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < s.length && (s[i + 1] === "|" || s[i + 1] === "`" || s[i + 1] === "\\")) {
        cur += s[i + 1];
        i += 1;
        continue;
      }
      if (ch === "`") {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === "|" && !inCode) {
        cells.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableAlignments(headerLine, delimLine) {
    if (!headerLine || !delimLine || !headerLine.includes("|") || !delimLine.includes("|")) return null;
    const headerCells = splitTableRow(headerLine);
    const delimCells = splitTableRow(delimLine);
    if (headerCells.length < 1 || delimCells.length !== headerCells.length) return null;
    const aligns = [];
    for (const c of delimCells) {
      const t = c.trim();
      if (!/^:?-{1,}:?$/.test(t)) return null;
      if (t.startsWith(":") && t.endsWith(":")) aligns.push("center");
      else if (t.endsWith(":")) aligns.push("right");
      else aligns.push("left");
    }
    return { headerCells, aligns };
  }

  function looksLikeFilePath(text) {
    const t = String(text || "").trim();
    if (!t || /^(https?:|mailto:)/i.test(t)) return false;
    if (t.includes("\\")) return true;
    return /\.[A-Za-z0-9]{1,5}$/.test(t) && !t.includes(" ");
  }

  function renderInlineMarkdown(raw) {
    const codeSpans = [];
    let s = String(raw || "").replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeSpans.length;
      codeSpans.push(looksLikeFilePath(code)
        ? `<code class="md-file" data-path="${esc(code)}" title="点击预览文件或打开目录">${esc(code)}</code>`
        : `<code>${esc(code)}</code>`);
      return `\u0000CODE_${idx}\u0000`;
    });
    s = esc(s)
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    return s.replace(/\u0000CODE_(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || "");
  }

  function renderTableBlock(headerCells, aligns, bodyRows) {
    const alignAttr = (i) => (aligns[i] && aligns[i] !== "left" ? ` style="text-align:${aligns[i]}"` : "");
    const headHtml = `<tr>${headerCells
      .map((cell, i) => `<th${alignAttr(i)}>${renderInlineMarkdown(cell)}</th>`)
      .join("")}</tr>`;
    const bodyHtml = bodyRows
      .map((row) => {
        const padded = headerCells.map((_, i) => row[i] ?? "");
        return `<tr>${padded
          .map((cell, i) => `<td${alignAttr(i)}>${renderInlineMarkdown(cell)}</td>`)
          .join("")}</tr>`;
      })
      .join("");
    return `<div class="md-table-wrap"><table class="md-table"><thead>${headHtml}</thead><tbody>${bodyHtml}</tbody></table></div>`;
  }

  function buildStageSummaryCard(rawBody) {
    const lines = String(rawBody || "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return "";
    const pills = [];
    const hasDone = lines.some((l) => /完成|通过|成功|已确认/.test(l));
    const hasPit = lines.some((l) => /踩坑|原因|已排除|修复|回退/.test(l));
    const hasVerify = lines.some((l) => /验证|测试|构建/.test(l));
    const hasPending = lines.some((l) => /待你确认|未验证|待确认|需你/.test(l));
    if (hasDone) pills.push(`<span class="ss-pill ss-pill--ok">已完成</span>`);
    if (hasPit) pills.push(`<span class="ss-pill ss-pill--warn">原因/踩坑</span>`);
    if (hasVerify) pills.push(`<span class="ss-pill ss-pill--accent">验证</span>`);
    if (hasPending) pills.push(`<span class="ss-pill ss-pill--warn">待确认</span>`);
    const rowsHtml = lines
      .map((line) => {
        const clean = line.replace(/^[-*•]\s+/, "");
        const dotCls = /待你确认|未验证|待确认/.test(clean)
          ? "ss-dot--warn"
          : /踩坑|原因|已排除|失败/.test(clean)
            ? "ss-dot--amber"
            : /验证|测试|构建/.test(clean)
              ? "ss-dot--accent"
              : "ss-dot--ok";
        return `<div class="ss-row"><span class="ss-dot ${dotCls}"></span><span class="ss-row__txt">${renderInlineMarkdown(clean)}</span></div>`;
      })
      .join("");
    return `<details class="stage-summary-card"><summary class="stage-summary-card__head"><span class="stage-summary-card__chev">›</span><span class="stage-summary-card__title">阶段总结</span>${pills.slice(0, 3).join("")}<span class="stage-summary-card__hint">展开</span></summary><div class="stage-summary-card__body">${rowsHtml}</div></details>`;
  }

  export function renderMarkdown(raw) {
    const blocks = [];
    let text = String(raw || "").replace(/\r\n?/g, "\n").replace(/```([\w.-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.length;
      const langLbl = (lang || "").trim().toUpperCase() || "CODE";
      blocks.push(`<pre><div class="code-head"><span class="code-lang">${esc(langLbl)}</span><span class="code-head__acts"><button class="wrap-btn" type="button">换行</button><button class="copy-btn" type="button">复制</button></span></div><code>${highlightCodeHtml(code, lang)}</code></pre>`);
      return `\n\n\u0000BLOCK_${idx}\u0000\n\n`;
    });

    // Collapse [阶段总结] / 【阶段总结】 sections into compact expandable cards (default collapsed)
    text = text.replace(
      /(?:^|\n)(?:[\[【]阶段总结[\]】]|#{1,3}\s*阶段总结)[ \t]*\n((?:[ \t]*[-*•][^\n]*(?:\n|$))+)/g,
      (_, body) => {
        const card = buildStageSummaryCard(body);
        if (!card) return _;
        const idx = blocks.length;
        blocks.push(card);
        return `\n\n\u0000BLOCK_${idx}\u0000\n\n`;
      }
    );

    // Extract GFM tables before paragraph splitting so rows stay cleanly grouped
    const lines = text.split("\n");
    const rebuilt = [];
    let i = 0;
    while (i < lines.length) {
      const parsed = i + 1 < lines.length ? parseTableAlignments(lines[i], lines[i + 1]) : null;
      if (parsed) {
        const bodyRows = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j];
          if (!rowLine.trim() || !rowLine.includes("|") || /^\u0000BLOCK_\d+\u0000$/.test(rowLine.trim())) break;
          bodyRows.push(splitTableRow(rowLine));
          j += 1;
        }
        const idx = blocks.length;
        blocks.push(renderTableBlock(parsed.headerCells, parsed.aligns, bodyRows));
        rebuilt.push("", `\u0000BLOCK_${idx}\u0000`, "");
        i = j;
        continue;
      }
      rebuilt.push(lines[i]);
      i += 1;
    }

    text = rebuilt
      .join("\n")
      .split("\n")
      .map((line) => {
        if (/^\u0000BLOCK_\d+\u0000$/.test(line.trim())) return line.trim();
        const h3 = line.match(/^### (.+)$/);
        if (h3) return `<h4>${renderInlineMarkdown(h3[1])}</h4>`;
        const h2 = line.match(/^## (.+)$/);
        if (h2) return `<h3>${renderInlineMarkdown(h2[1])}</h3>`;
        const h1 = line.match(/^# (.+)$/);
        if (h1) return `<h2>${renderInlineMarkdown(h1[1])}</h2>`;
        return renderInlineMarkdown(line);
      })
      .join("\n");

    const paras = text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        if (/^\u0000BLOCK_\d+\u0000$/.test(p) || /^<h[2-4]>[\s\S]*<\/h[2-4]>$/.test(p)) return p;
        return `<p>${p.replace(/\n/g, "<br>")}</p>`;
      })
      .join("");
    return paras.replace(/\u0000BLOCK_(\d+)\u0000/g, (_, idx) => blocks[Number(idx)] || "");
  }

  export function renderKV(el, pairs) {
    el.innerHTML = pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? "-")}</dd>`).join("");
  }

  // ---- Sparkline SVG helper for Monitor ----
  // opts: { unit, decimals, label } — embedded as data attributes so the monitor can show
  // a hover tooltip with the value at each point of the history series.
  export function makeSparkline(values, strokeColor, fillColor, fixedMax = null, opts = {}) {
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
    const series = pts.map((v) => Number(v).toFixed(2)).join(",");
    return `
      <svg class="mon-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"
        data-series="${series}" data-unit="${esc(opts.unit || "")}" data-dec="${opts.decimals ?? 1}" data-label="${esc(opts.label || "")}">
        <polygon points="${area}" fill="${fillColor}" />
        <polyline points="${line}" fill="none" stroke="${strokeColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>`;
  }

  // Dual-series sparkline: each series normalizes against its own peak so a ~95 tok/s
  // decode line stays readable alongside a ~2000+ tok/s prefill line.
  export function makeDualSparkline(valuesA, valuesB, opts = {}) {
    const normPts = (arr) => {
      const a = Array.isArray(arr) && arr.length ? arr.map((v) => Math.max(0, Number(v || 0))) : [0, 0];
      return a.length === 1 ? [a[0], a[0]] : a;
    };
    const ptsA = normPts(valuesA);
    const ptsB = normPts(valuesB);
    const W = 220;
    const H = 34;
    const toCoords = (pts) => {
      const maxV = Math.max(1, ...pts) * 1.15;
      return pts.map((v, i) => {
        const x = ((i / Math.max(1, pts.length - 1)) * W).toFixed(1);
        const norm = Math.max(0, Math.min(1, v / Math.max(1e-6, maxV)));
        const y = (H - 3 - norm * (H - 6)).toFixed(1);
        return `${x},${y}`;
      }).join(" ");
    };
    const lineA = toCoords(ptsA);
    const lineB = toCoords(ptsB);
    const colorA = opts.colorA || "#10b981";
    const fillA = opts.fillA || "rgba(16,185,129,.16)";
    const colorB = opts.colorB || "#3b82f6";
    const fillB = opts.fillB || "rgba(59,130,246,.08)";
    const seriesA = ptsA.map((v) => Number(v).toFixed(2)).join(",");
    const seriesB = ptsB.map((v) => Number(v).toFixed(2)).join(",");
    return `
      <svg class="mon-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"
        data-series="${seriesA}" data-unit="${esc(opts.unitA || "")}" data-dec="${opts.decA ?? 1}" data-label="${esc(opts.labelA || "")}" data-color="${esc(colorA)}"
        data-series2="${seriesB}" data-unit2="${esc(opts.unitB || "")}" data-dec2="${opts.decB ?? 0}" data-label2="${esc(opts.labelB || "")}" data-color2="${esc(colorB)}">
        <polygon points="0,${H} ${lineB} ${W},${H}" fill="${fillB}" />
        <polygon points="0,${H} ${lineA} ${W},${H}" fill="${fillA}" />
        <polyline points="${lineB}" fill="none" stroke="${colorB}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="0.92" />
        <polyline points="${lineA}" fill="none" stroke="${colorA}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>`;
  }

