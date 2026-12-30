// Pure, DOM-free helper functions shared by UI modules and Node regression tests.

/**
 * Format cache hit rate consistently with 2 decimal places (e.g. "99.89").
 */
export function fmtHitRate(reused, prompt) {
  const p = Number(prompt || 0);
  if (p <= 0) return "0.00";
  const r = Math.min(p, Math.max(0, Number(reused || 0)));
  return ((r / p) * 100).toFixed(2);
}

/**
 * Compute visual Y-axis cap for effective token bars (`fresh + out`).
 * Caps extreme cache-miss spikes (> 2.5x P90) so normal steps stay readable.
 */
export function computeEffectiveCap(vals) {
  const arr = Array.isArray(vals) ? vals.map((v) => Number(v || 0)) : [];
  const rawMax = Math.max(...arr, 1);
  const pos = arr.filter((v) => v > 0).sort((a, b) => a - b);
  if (pos.length < 6) return { cap: rawMax, rawMax, isCapped: false };
  const p90 = pos[Math.min(pos.length - 1, Math.floor(pos.length * 0.9))];
  if (p90 > 0 && rawMax > p90 * 2.5) {
    return { cap: Math.max(1, Math.ceil(p90 * 2.2)), rawMax, isCapped: true };
  }
  return { cap: rawMax, rawMax, isCapped: false };
}

/**
 * Aggregate step-level request rows into turn-level summaries with `peakPrompt`.
 */
export function buildTurnBars(allSteps) {
  const byTurn = new Map();
  for (const r of allSteps || []) {
    const k = r.turn ?? 0;
    if (!byTurn.has(k)) {
      byTurn.set(k, {
        turn: k,
        prompt_tokens: 0,
        reused: 0,
        output_tokens: 0,
        model_ms: 0,
        model: r.model,
        step: r.step,
        ts: r.ts,
        count: 0,
        firstSeq: r.seq,
        lastSeq: r.seq,
        peakPrompt: 0,
      });
    }
    const t = byTurn.get(k);
    t.prompt_tokens += Number(r.prompt_tokens || 0);
    t.reused += Number(r.reused || 0);
    t.output_tokens += Number(r.output_tokens || 0);
    t.model_ms += Number(r.model_ms || 0);
    t.lastSeq = r.seq;
    t.peakPrompt = Math.max(t.peakPrompt, Number(r.prompt_tokens || 0));
    t.count += 1;
  }
  return [...byTurn.values()].sort((a, b) => a.turn - b.turn);
}

/**
 * Parse a unified diff string into structured render rows with old/new line numbers.
 */
export function parseUnifiedDiff(diffText) {
  const raw = String(diffText || "");
  if (!raw.trim()) return [];
  const rows = [];
  let oldLn = 0;
  let newLn = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff --git") || line.startsWith("index ")) {
      continue;
    }
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (m) {
      oldLn = Number(m[1]);
      newLn = Number(m[2]);
      rows.push({ kind: "hunk", oldLn: "", newLn: "", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "add", oldLn: "", newLn: newLn++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", oldLn: oldLn++, newLn: "", text: line.slice(1) });
    } else if (line.startsWith("\\")) {
      rows.push({ kind: "meta", oldLn: "", newLn: "", text: line });
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      if (oldLn === 0 && newLn === 0 && !content) continue;
      rows.push({ kind: "ctx", oldLn: oldLn++, newLn: newLn++, text: content });
    }
  }
  return rows;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function extractEntryText(ent) {
  if (!ent) return "";
  if (ent.role === "user") return String(ent.text ?? ent.content ?? "");
  if (ent.role === "assistant") {
    if (typeof ent.answerText === "string" && ent.answerText.trim()) return ent.answerText;
    if (Array.isArray(ent.segments)) {
      return ent.segments
        .filter((s) => s && s.type === "text" && s.text)
        .map((s) => s.text)
        .join("\n\n");
    }
    return String(ent.content ?? "");
  }
  if (ent.role === "compact") {
    return `[上下文已压缩] ${ent.summary || ""}`.trim();
  }
  return String(ent.text ?? ent.content ?? "");
}

export function sanitizeExportFilename(title, ext) {
  const base = String(title || "conversation")
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 60)
    .replace(/^_+|_+$/g, "");
  return `${base || "conversation"}.${ext}`;
}

export function formatConversationMarkdown(conv) {
  const title = conv?.title || "未命名对话";
  const lines = [`# ${title}`, ""];
  if (conv?.workdir) lines.push(`> 工作区：\`${conv.workdir}\``);
  if (conv?.updatedAt) lines.push(`> 更新时间：${new Date(conv.updatedAt).toISOString()}`);
  lines.push("", "---", "");
  for (const ent of conv?.entries || []) {
    if (ent.role === "user") {
      lines.push("## 用户", "", extractEntryText(ent), "");
    } else if (ent.role === "assistant") {
      lines.push("## 助手", "");
      if (ent.thinkingText && ent.thinkingText.trim()) {
        lines.push("<details><summary>思考过程</summary>", "", ent.thinkingText.trim(), "", "</details>", "");
      }
      lines.push(extractEntryText(ent) || "*(无正文)*", "");
    } else if (ent.role === "compact") {
      lines.push(`> ${extractEntryText(ent)}`, "");
    }
  }
  return lines.join("\n");
}

export function formatConversationHtml(conv) {
  const title = escapeHtml(conv?.title || "未命名对话");
  const blocks = (conv?.entries || []).map((ent) => {
    const body = escapeHtml(extractEntryText(ent)).replace(/\n/g, "<br>");
    if (ent.role === "user") {
      return `<article class="msg user"><div class="role">用户</div><div class="body">${body}</div></article>`;
    }
    if (ent.role === "assistant") {
      const think = ent.thinkingText && ent.thinkingText.trim()
        ? `<details><summary>思考过程</summary><pre>${escapeHtml(ent.thinkingText.trim())}</pre></details>`
        : "";
      return `<article class="msg assistant"><div class="role">助手</div>${think}<div class="body">${body}</div></article>`;
    }
    return `<div class="note">${body}</div>`;
  }).join("\n");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1219;color:#e5e7eb;max-width:860px;margin:32px auto;padding:0 20px;line-height:1.65;}
h1{font-size:22px;margin:0 0 8px;} .meta{color:#9ca3af;font-size:13px;margin-bottom:24px;}
.msg{border:1px solid #262c3a;border-radius:12px;padding:14px 16px;margin-bottom:14px;background:#161b26;}
.msg.user{background:#1b2233;border-color:#2e3a54;} .role{font-size:12px;font-weight:700;color:#93c5fd;margin-bottom:6px;}
.msg.assistant .role{color:#6ee7b7;} details{margin-bottom:8px;font-size:13px;color:#9ca3af;}
pre{white-space:pre-wrap;background:#0d1017;padding:10px;border-radius:8px;overflow-x:auto;}
.note{font-size:12.5px;color:#9ca3af;padding:8px 12px;border-left:3px solid #6366f1;margin-bottom:12px;}
</style></head>
<body><h1>${title}</h1><div class="meta">${escapeHtml(conv?.workdir || "")}</div>${blocks}</body></html>\n`;
}

export function formatConversationJson(conv) {
  return JSON.stringify({
    exported_at: new Date().toISOString(),
    title: conv?.title || "未命名对话",
    workdir: conv?.workdir || "",
    turns: conv?.turns || 0,
    steps: conv?.steps || 0,
    sessionTokens: conv?.sessionTokens || 0,
    entries: conv?.entries || [],
  }, null, 2);
}

/**
 * Build the turn list sent to `sync_conversation` when opening or switching
 * conversations, preserving saved assistant thinking as `reasoning_content`.
 */
export function buildSyncTurns(entries) {
  return (entries || [])
    .filter((e) => e && (e.role === "user" || e.role === "compact" || (e.role === "assistant" && e.text)))
    .map((e) => {
      if (e.role === "compact") {
        return { role: "user", content: `<compacted-summary>\n${e.summary || ""}\n</compacted-summary>` };
      }
      const turn = { role: e.role, content: e.text || "" };
      if (e.role === "assistant" && typeof e.thinking === "string" && e.thinking.trim()) {
        turn.reasoning_content = e.thinking;
      }
      return turn;
    });
}
