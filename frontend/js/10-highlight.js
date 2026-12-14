// Strata Desktop Lite — syntax highlighter, markdown render, sparkline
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
    "public", "private", "protected", "readonly", "get", "set", "declare", "namespace",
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
    "int", "float", "list", "dict", "tuple", "set", "bytes",
    "document", "window", "console", "navigator", "location", "localStorage",
  ]);
  export const HL_SQL_KW = /^(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|DROP|ALTER|TABLE|INDEX|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AS|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|DISTINCT|UNION|ALL|AND|OR|NOT|NULL|TRUE|FALSE|CASE|WHEN|THEN|ELSE|END|IN|IS|LIKE|EXISTS|COUNT|SUM|AVG|MIN|MAX)$/i;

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
    const lang = detectCodeLang(langHint, src);
    if (lang === "html" || lang === "htm" || lang === "xml" || lang === "svg") return highlightHtml(src);
    if (lang === "css" || lang === "scss" || lang === "less") return highlightCss(src);
    return highlightCodeTokens(src, lang);
  }

  export function buildCodePreviewEl(code, langHint = "") {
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

  export function renderMarkdown(raw) {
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

  export function renderKV(el, pairs) {
    el.innerHTML = pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? "-")}</dd>`).join("");
  }

  // ---- Sparkline SVG helper for Fig 2 Monitor ----
  export function makeSparkline(values, strokeColor, fillColor, fixedMax = null) {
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

