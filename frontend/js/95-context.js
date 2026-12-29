// Personal Harness — 上下文洞察与管理
// 概览 · 洞察（首页合并） / 时间线 / 浏览器 / 事件 / 文件活动 / 命令执行 + /context 命令
import { $, appState, esc, fmtTokens, invoke, toast, uiIcon } from "./00-core.js";
import { activeConv, switchConversation } from "./30-conversations.js";
import { renderMarkdown } from "./10-highlight.js";

const CAT_META = {
  system_prompt: { label: "系统提示词", color: "#f59e0b" },
  tool_definitions: { label: "工具定义", color: "#3b82f6" },
  user_messages: { label: "用户消息", color: "#10b981" },
  injected_context: { label: "注入上下文", color: "#06b6d4" },
  assistant_answers: { label: "助手回复", color: "#8b5cf6" },
  tool_calls: { label: "工具调用", color: "#ec4899" },
  tool_results: { label: "工具结果", color: "#84cc16" },
  compacted_summary: { label: "压缩摘要", color: "#a855f7" },
};

const DEFAULT_PRICING = { inMiss: 1, inHit: 0.1, out: 2 }; // ¥ / 百万词元（DeepSeek 挂牌价量级）

function ctxPricing() {
  try {
    const p = JSON.parse(localStorage.getItem("personal.harness.ctx.pricing") || "null");
    return p && typeof p.inMiss === "number" ? p : { ...DEFAULT_PRICING };
  } catch {
    return { ...DEFAULT_PRICING };
  }
}

function costOf(req, pricing) {
  const p = Number(req.prompt_tokens || 0);
  const r = Math.min(p, Number(req.reused || 0));
  const o = Number(req.output_tokens || 0);
  return ((p - r) * pricing.inMiss + r * pricing.inHit + o * pricing.out) / 1e6;
}

function fmtDur(ms) {
  const s = Number(ms || 0) / 1000;
  if (s < 60) return `${s.toFixed(1)} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${Math.round(s % 60)} 秒`;
}

function fmtTs(ts) {
  return new Date(Number(ts || 0) * 1000).toLocaleString("zh-CN", { hour12: false });
}

let ctxData = null;
let ctxInsights = null;
let ctxTab = "overview";
let ctxTlMode = "total"; // total | delta
let ctxTlGran = "step"; // step | turn
let ctxPinned = null; // 固定的步骤索引
let ctxFileFilter = "all";
let ctxEventFilter = "all";
let ctxInsightRange = 7;
let ctxBrowserQuery = "";
let ctxAssistantKind = "";
let ctxSessQuery = "";
let ctxLastConvId = null;

async function syncConv() {
  const conv = activeConv();
  const id = String(conv?.id ?? conv?.cid ?? conv?.title ?? "default");
  if (id !== ctxLastConvId) {
    ctxLastConvId = id;
    await invoke("set_context_conv", { convId: id }).catch(() => {});
  }
}

export async function refreshContextView() {
  try {
    await syncConv();
    ctxData = await invoke("get_context_dashboard");
    renderCtxTab();
  } catch (e) {
    const body = $("ctx-body");
    if (body) body.innerHTML = `<div class="muted" style="padding:24px;">加载失败：${esc(String(e))}</div>`;
  }
}

function renderCtxTab() {
  const body = $("ctx-body");
  if (!body || !ctxData) return;
  const d = ctxData;
  if (ctxTab === "overview") renderOverviewInsights(body, d);
  else if (ctxTab === "timeline") renderTimeline(body, d);
  else if (ctxTab === "browser") renderBrowser(body, d);
  else if (ctxTab === "events") renderEvents(body, d);
  else if (ctxTab === "files") renderFiles(body, d);
  else if (ctxTab === "commands") renderCommands(body, d);
  const sub = $("ctx-sub");
  if (sub) sub.textContent = `${d.model || "未加载模型"} · ${d.workdir || ""}`;
}

// ---- 概览 · 洞察（合并首页） ----

function compPairs(d) {
  return (d.comp || []).map(([cat, tok]) => ({ cat, tok, ...(CAT_META[cat] || { label: cat, color: "#64748b" }) }));
}

function renderOverviewInsights(body, d) {
  const pricing = ctxPricing();
  const reqs = d.requests || [];
  const sum = (k) => reqs.reduce((a, r) => a + Number(r[k] || 0), 0);
  const totalPrompt = sum("prompt_tokens");
  const totalReused = sum("reused");
  const cost = reqs.reduce((a, r) => a + costOf(r, pricing), 0);
  const hitRate = totalPrompt > 0 ? ((totalReused / totalPrompt) * 100).toFixed(1) : "0.0";
  const pairs = compPairs(d);
  const usedTok = pairs.reduce((a, p) => a + p.tok, 0);
  const maxCtx = appState.maxContext || 262144;
  const free = Math.max(0, maxCtx - usedTok);
  const outReserve = Math.min(32768, Math.round((maxCtx * 3) / 10));

  const kpis = [
    { label: "轮次", val: d.stats?.turns ?? 0 },
    { label: "步骤", val: d.stats?.steps ?? 0 },
    { label: "用户输入", val: d.stats?.user_msgs ?? 0 },
    { label: "工具调用", val: d.stats?.tool_calls ?? 0 },
    { label: "预估成本", val: `¥${cost.toFixed(2)}` },
    { label: "缓存命中率", val: `${hitRate}%` },
    { label: "总词元", val: "…", ph: true },
    { label: "会话数", val: "…", ph: true },
    { label: "模型请求", val: "…", ph: true },
  ];

  body.innerHTML = `
    <div class="ctx-sec-head"><span>本会话</span><span class="ctx-sec-head__sub">${esc(d.model || "未加载模型")}${d.workdir ? ` · ${esc(d.workdir)}` : ""}</span></div>
    <div class="ctx-kpis" id="ctx-ov-kpis">${kpis.map((k) => `<div class="ctx-kpi${k.ph ? " ctx-kpi--ph" : ""}"><span class="ctx-kpi__val">${esc(String(k.val))}</span><span class="ctx-kpi__label">${esc(k.label)}</span></div>`).join("")}</div>
    <div class="ctx-grid-2">
      <div class="ctx-card">
        <h4>Token 统计 <span class="muted">≈ 估算 · 服务商计费见时间线固定明细</span></h4>
        ${stackBar(pairs, usedTok, "tok")}
        <div class="ctx-legend">${pairs.map((p) => legendRow(p, usedTok)).join("")}</div>
      </div>
      <div class="ctx-card">
        <h4>当前上下文 <span class="muted">${fmtTokens(usedTok)} / ${fmtTokens(maxCtx)}</span></h4>
        ${stackBar([...pairs, { label: "自动压缩预留", color: "#64748b", tok: outReserve }, { label: "剩余空间", color: "rgba(148,163,184,.25)", tok: free }], maxCtx, "ctx")}
        <div class="ctx-legend">${[...pairs, { label: "自动压缩预留", color: "#64748b", tok: outReserve }, { label: "剩余空间", color: "rgba(148,163,184,.25)", tok: free }].map((p) => legendRow(p, maxCtx)).join("")}</div>
      </div>
      <div class="ctx-card">
        <h4>耗时统计</h4>
        <div class="ctx-legend">
          ${legendRow({ label: "模型调用", color: "#10b981", tok: d.timing?.model_ms ?? 0 }, 1, "ms")}
          ${legendRow({ label: "工具运行", color: "#3b82f6", tok: d.timing?.tool_ms ?? 0 }, 1, "ms")}
          <div class="ctx-legend-row"><span class="ctx-dot" style="background:#64748b;"></span><span class="ctx-legend-row__name">请求数 / 工具数</span><span class="ctx-legend-row__val">${reqs.length} / ${(d.tool_events || []).length}</span></div>
        </div>
      </div>
    </div>
    <div class="ctx-sec-head ctx-sec-head--spaced"><span>跨会话洞察</span><span class="ctx-sec-head__sub">近 ${ctxInsightRange} 天 · 全部会话</span></div>
    <div id="ctx-insights-sec"><div class="muted ctx-loading">加载洞察数据…</div></div>`;

  loadInsightsSection();
}

async function loadInsightsSection() {
  const sec = $("ctx-insights-sec");
  if (!sec) return;
  sec.innerHTML = '<div class="muted ctx-loading">加载洞察数据…</div>';
  try {
    ctxInsights = await invoke("get_context_insights", { days: ctxInsightRange });
  } catch (e) {
    const cur = $("ctx-insights-sec");
    if (cur) cur.innerHTML = `<div class="muted ctx-loading">洞察加载失败：${esc(String(e))}</div>`;
    return;
  }
  if (ctxTab !== "overview" || !$("ctx-insights-sec")) return; // 用户已切走标签
  fillInsightKpis();
  renderInsightsSection($("ctx-insights-sec"));
}

function fillInsightKpis() {
  const ins = ctxInsights;
  const kpis = $("ctx-ov-kpis");
  if (!ins || !kpis) return;
  const sessions = ins.sessions || [];
  const totalPrompt = sessions.reduce((a, s) => a + Number(s.prompt_tokens || 0), 0);
  const totalOut = sessions.reduce((a, s) => a + Number(s.output_tokens || 0), 0);
  const vals = [fmtTokens(totalPrompt + totalOut), String(sessions.length), String(sessions.reduce((a, s) => a + (s.requests || 0), 0))];
  kpis.querySelectorAll(".ctx-kpi--ph").forEach((c, i) => {
    c.classList.remove("ctx-kpi--ph");
    const v = c.querySelector(".ctx-kpi__val");
    if (v && vals[i] != null) v.textContent = vals[i];
  });
}

function stackBar(pairs, total, mode) {
  const t = Math.max(1, total);
  return `<div class="ctx-stackbar">${pairs
    .filter((p) => p.tok > 0)
    .map((p) => {
      const w = ((p.tok / t) * 100).toFixed(2);
      const tip = mode === "ms" ? `${p.label}: ${fmtDur(p.tok)}` : `${p.label}: ${fmtTokens(p.tok)} (${((p.tok / t) * 100).toFixed(1)}%)`;
      return `<div class="ctx-seg" style="width:${w}%;background:${p.color};" title="${esc(tip)}"></div>`;
    })
    .join("")}</div>`;
}

function legendRow(p, total, mode, valOverride) {
  const pct = total > 0 ? ((p.tok / total) * 100).toFixed(1) : "0.0";
  const val = valOverride ?? (mode === "ms" ? fmtDur(p.tok) : fmtTokens(p.tok));
  return `<div class="ctx-legend-row"><span class="ctx-dot" style="background:${p.color};"></span><span class="ctx-legend-row__name">${esc(p.label)}</span><span class="ctx-legend-row__val">${esc(val)}</span><span class="ctx-legend-row__pct">${mode === "ms" || valOverride ? "" : pct + "%"}</span></div>`;
}

// ---- 时间线 ----

function renderTimeline(body, d) {
  const reqs = d.requests || [];
  const pricing = ctxPricing();
  let bars = reqs;
  if (ctxTlGran === "turn") {
    const byTurn = new Map();
    for (const r of reqs) {
      const k = r.turn ?? 0;
      if (!byTurn.has(k)) byTurn.set(k, { turn: k, prompt_tokens: 0, reused: 0, output_tokens: 0, model_ms: 0, model: r.model, step: r.step, ts: r.ts });
      const t = byTurn.get(k);
      t.prompt_tokens += Number(r.prompt_tokens || 0);
      t.reused += Number(r.reused || 0);
      t.output_tokens += Number(r.output_tokens || 0);
      t.model_ms += Number(r.model_ms || 0);
    }
    bars = [...byTurn.values()].sort((a, b) => a.turn - b.turn);
  }
  const compacts = (d.other_events || []).filter((e) => e.kind === "compact");
  const W = Math.max(640, bars.length * 30 + 40);
  const H = 240;
  const base = 200;

  let svg = `<svg class="ctx-timeline" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMin meet" style="width:${W}px;height:${H}px;">`;
  let prevPrompt = 0;
  bars.forEach((r, i) => {
    const x = 20 + i * 30;
    const p = Number(r.prompt_tokens || 0);
    const reused = Math.min(p, Number(r.reused || 0));
    const fresh = p - reused;
    const out = Number(r.output_tokens || 0);
    if (ctxTlMode === "total") {
      const maxV = Math.max(...bars.map((b) => Number(b.prompt_tokens || 0) + Number(b.output_tokens || 0)), 1);
      const scale = 170 / maxV;
      let y = base;
      for (const [v, color, label] of [[reused, "#475569", "已复用"], [fresh, "#10b981", "新读取"], [out, "#8b5cf6", "输出"]]) {
        const h = Math.max(v > 0 ? 1 : 0, v * scale);
        y -= h;
        svg += `<rect x="${x}" y="${y}" width="20" height="${h}" fill="${color}" data-tl="${i}" opacity="0.9"><title>${esc(`${label}: ${fmtTokens(v)}`)}</title></rect>`;
      }
    } else {
      const delta = p - prevPrompt;
      const maxV = Math.max(...bars.map((b, j) => Math.abs((Number(b.prompt_tokens || 0)) - (j > 0 ? Number(bars[j - 1].prompt_tokens || 0) : 0))), 1);
      const scale = 80 / maxV;
      const h = Math.abs(delta) * scale;
      const y = delta >= 0 ? base - h : base;
      svg += `<rect x="${x}" y="${y}" width="20" height="${Math.max(1, h)}" fill="${delta >= 0 ? "#10b981" : "#ef4444"}" data-tl="${i}"><title>${esc(`Δ prompt: ${delta >= 0 ? "+" : ""}${fmtTokens(delta)}`)}</title></rect>`;
    }
    prevPrompt = p;
    // 事件旗标：压缩
    if (compacts.length) {
      const near = compacts.find((c) => Number(c.ts) >= Number(r.ts) - 1 && Number(c.ts) <= Number(r.ts) + 60);
      if (near) {
        svg += `<line x1="${x + 10}" y1="14" x2="${x + 10}" y2="${base}" stroke="#a855f7" stroke-dasharray="3 3" stroke-width="1"/>`;
        svg += `<text x="${x + 10}" y="11" fill="#a855f7" font-size="10" text-anchor="middle">⚑压缩</text>`;
      }
    }
    svg += `<text x="${x + 10}" y="${base + 14}" fill="#8b98ab" font-size="9" text-anchor="middle">${ctxTlGran === "turn" ? `T${r.turn}` : `#${r.step}`}</text>`;
  });
  svg += `<line x1="10" y1="${base}" x2="${W - 10}" y2="${base}" stroke="rgba(148,163,184,.3)"/></svg>`;

  const pinned = ctxPinned != null ? bars[ctxPinned] : null;
  const prevPinned = ctxPinned != null && ctxPinned > 0 ? bars[ctxPinned - 1] : null;
  body.innerHTML = `
    <div class="ctx-toolbar">
      <div class="ctx-pills">
        <button data-tl-gran="step" class="${ctxTlGran === "step" ? "is-active" : ""}">Step</button>
        <button data-tl-gran="turn" class="${ctxTlGran === "turn" ? "is-active" : ""}">Turn</button>
      </div>
      <div class="ctx-pills">
        <button data-tl-mode="total" class="${ctxTlMode === "total" ? "is-active" : ""}">Total（累计组成）</button>
        <button data-tl-mode="delta" class="${ctxTlMode === "delta" ? "is-active" : ""}">Delta（逐次变化）</button>
      </div>
      <span class="muted">悬停查看读数 · 点击固定明细（含服务商实际值）</span>
    </div>
    <div class="ctx-scroll">${svg}</div>
    ${pinned ? pinnedDetail(pinned, pricing, prevPinned) : '<div class="muted" style="padding:8px;">点击柱条固定该步骤的完整明细。</div>'}`;

  body.querySelectorAll("[data-tl-gran]").forEach((b) => b.addEventListener("click", () => { ctxTlGran = b.dataset.tlGran; ctxPinned = null; renderCtxTab(); }));
  body.querySelectorAll("[data-tl-mode]").forEach((b) => b.addEventListener("click", () => { ctxTlMode = b.dataset.tlMode; ctxPinned = null; renderCtxTab(); }));
  body.querySelectorAll("[data-tl]").forEach((rect) => {
    rect.style.cursor = "pointer";
    rect.addEventListener("click", () => { ctxPinned = Number(rect.dataset.tl); renderCtxTab(); });
  });
}

function pinnedDetail(r, pricing, prev) {
  const p = Number(r.prompt_tokens || 0);
  const reused = Math.min(p, Number(r.reused || 0));
  const o = Number(r.output_tokens || 0);
  let diffHtml = "";
  if (prev) {
    const dp = p - Number(prev.prompt_tokens || 0);
    const dc = costOf(r, pricing) - costOf(prev, pricing);
    diffHtml = `<span class="ctx-diff ${dp >= 0 ? "ctx-diff--up" : "ctx-diff--down"}" title="提示词较上一步变化">vs 上一步 ${dp >= 0 ? "+" : ""}${fmtTokens(dp)}</span>`
      + `<span class="ctx-diff ${dc >= 0 ? "ctx-diff--up" : "ctx-diff--down"}" title="成本较上一步变化">¥${dc >= 0 ? "+" : ""}${dc.toFixed(3)}</span>`;
  }
  return `<div class="ctx-card ctx-pinned">
    <h4>步骤 #${esc(String(r.step))} · 轮 ${esc(String(r.turn))} · ${esc(r.model || "")} <span class="muted">${esc(fmtTs(r.ts))}</span>${diffHtml}</h4>
    <div class="ctx-legend">
      ${legendRow({ label: "提示词（服务商实际）", color: "#10b981", tok: p }, 1)}
      ${legendRow({ label: "已复用（缓存）", color: "#475569", tok: reused }, 1)}
      ${legendRow({ label: "新读取", color: "#06b6d4", tok: p - reused }, 1)}
      ${legendRow({ label: "输出（服务商实际）", color: "#8b5cf6", tok: o }, 1)}
      ${legendRow({ label: "预估成本", color: "#f59e0b", tok: 0 }, 1, "cost", `¥${costOf(r, pricing).toFixed(3)}`)}
      <div class="ctx-legend-row"><span class="ctx-dot" style="background:#64748b;"></span><span class="ctx-legend-row__name">模型耗时</span><span class="ctx-legend-row__val">${esc(fmtDur(r.model_ms))}</span></div>
    </div>
  </div>`;
}

// ---- 浏览器 ----

function renderBrowser(body, d) {
  const cats = d.browser?.categories || [];
  const q = ctxBrowserQuery.trim().toLowerCase();
  const totalCatTok = cats.reduce((a, c) => a + Number(c.tokens || 0), 0);
  let html = `<div class="ctx-toolbar">
    <input class="ctx-search" id="ctx-browser-search" type="search" placeholder="筛选内容、工具或消息…" value="${esc(ctxBrowserQuery)}">
    <div class="ctx-pills" id="ctx-kind-pills">
      <button data-kind="" class="${ctxAssistantKind === "" ? "is-active" : ""}">全部回复</button>
      <button data-kind="thinking" class="${ctxAssistantKind === "thinking" ? "is-active" : ""}">Thinking</button>
      <button data-kind="tools" class="${ctxAssistantKind === "tools" ? "is-active" : ""}">Tools</button>
      <button data-kind="answer" class="${ctxAssistantKind === "answer" ? "is-active" : ""}">Answer</button>
    </div>
  </div>`;

  for (const c of cats) {
    const meta = CAT_META[c.cat] || { label: c.label, color: "#64748b" };
    let items = c.items || [];
    if (q) items = items.filter((it) => JSON.stringify(it).toLowerCase().includes(q));
    if (ctxAssistantKind && c.cat === "assistant_answers") items = items.filter((it) => it.kind === ctxAssistantKind);
    if (q && !items.length) continue;
    items = [...items].sort((a, b) => (b.tokens || 0) - (a.tokens || 0));
    html += `<div class="ctx-card ctx-cat" data-cat="${esc(c.cat)}">
      <button class="ctx-cat__head" type="button">
        <span class="ctx-dot" style="background:${meta.color};"></span>
        <strong>${esc(meta.label)}</strong>
        <span class="muted">${(c.items || []).length} 项</span>
        <span class="row-gap"></span>
        <span>${esc(fmtTokens(c.tokens))}</span>
        <span class="ctx-caret">▾</span>
      </button>
      <div class="ctx-cat__bar"><span style="width:${totalCatTok > 0 ? ((Number(c.tokens || 0) / totalCatTok) * 100).toFixed(1) : 0}%;background:${meta.color};"></span></div>
      <div class="ctx-cat__items" hidden>
        ${items.map((it, i) => browserItem(it, i)).join("") || '<div class="muted" style="padding:8px;">无匹配项</div>'}
      </div>
    </div>`;
  }
  body.innerHTML = html || '<div class="muted" style="padding:24px;">暂无上下文数据</div>';

  body.querySelectorAll(".ctx-cat__head").forEach((h) => h.addEventListener("click", () => {
    const items = h.parentElement.querySelector(".ctx-cat__items");
    items.hidden = !items.hidden;
    h.querySelector(".ctx-caret").textContent = items.hidden ? "▾" : "▴";
  }));
  const search = $("ctx-browser-search");
  if (search) search.addEventListener("input", (e) => { ctxBrowserQuery = e.target.value; renderCtxTab(); const s = $("ctx-browser-search"); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } });
  body.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => { ctxAssistantKind = b.dataset.kind; renderCtxTab(); }));
}

function browserItem(it, i) {
  const name = it.name || it.tool || (it.role === "assistant" ? (it.kind === "thinking" ? "推理" : it.kind === "tools" ? "工具调用" : "回复") : it.role);
  const preview = (it.preview || "").slice(0, 140);
  const kindChip = it.kind ? `<span class="ctx-chip">${esc(it.kind)}</span>` : "";
  return `<div class="ctx-item" data-item="${esc(JSON.stringify(it))}">
    <div class="ctx-item__row">
      <span class="muted">#${esc(String(it.idx ?? ""))}</span>
      <strong>${esc(name)}</strong> ${kindChip}
      <span class="row-gap"></span>
      <span class="muted">${esc(fmtTokens(it.tokens || 0))}</span>
    </div>
    <div class="ctx-item__preview muted">${esc(preview)}${it.truncated ? "…" : ""}</div>
    <div class="ctx-item__full" hidden></div>
  </div>`;
}

// 展开内容由事件委托处理（见 bindCtxDelegates）

// ---- 事件 ----

function renderEvents(body, d) {
  const reqs = d.requests || [];
  const evs = [];
  for (const e of d.other_events || []) evs.push(e);
  // 派生事件：模型切换、最长步骤、新增最多
  for (let i = 1; i < reqs.length; i++) {
    if (reqs[i].model && reqs[i - 1].model && reqs[i].model !== reqs[i - 1].model) {
      evs.push({ kind: "model_switch", ts: reqs[i].ts, from: reqs[i - 1].model, to: reqs[i].model, step: reqs[i].step });
    }
  }
  if (reqs.length) {
    const longest = reqs.reduce((a, b) => (Number(b.model_ms || 0) > Number(a.model_ms || 0) ? b : a));
    evs.push({ kind: "longest", ts: longest.ts, step: longest.step, model_ms: longest.model_ms });
    let mostAdd = reqs[0];
    for (let i = 1; i < reqs.length; i++) {
      if (Number(reqs[i].prompt_tokens || 0) - Number(reqs[i - 1].prompt_tokens || 0) > Number(mostAdd.prompt_tokens || 0) - Number(reqs[i - 1].prompt_tokens || 0)) mostAdd = reqs[i];
    }
    evs.push({ kind: "most_added", ts: mostAdd.ts, step: mostAdd.step, delta: Number(mostAdd.prompt_tokens || 0) - Number(reqs[Math.max(0, reqs.indexOf(mostAdd) - 1)]?.prompt_tokens || 0) });
  }
  evs.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  const filters = [["all", "全部"], ["compact", "压缩"], ["inject", "注入"], ["model_switch", "模型切换"]];
  const shown = ctxEventFilter === "all" ? evs : evs.filter((e) => e.kind === ctxEventFilter);
  const icons = { compact: uiIcon("compact", "ui-ico--muted"), inject: uiIcon("inject", "ui-ico--muted"), model_switch: uiIcon("shuffle", "ui-ico--muted"), longest: uiIcon("timer", "ui-ico--muted"), most_added: uiIcon("trending", "ui-ico--muted") };
  const typeMeta = { compact: ["压缩", "#818cf8"], inject: ["注入", "#38bdf8"], model_switch: ["模型切换", "#f59e0b"], longest: ["最长步骤", "#60a5fa"], most_added: ["新增最多", "#10b981"] };
  body.innerHTML = `
    <div class="ctx-toolbar"><div class="ctx-pills">${filters.map(([k, l]) => `<button data-evf="${k}" class="${ctxEventFilter === k ? "is-active" : ""}">${l}</button>`).join("")}</div></div>
    <div class="ctx-card">${shown.length ? shown.map((e) => `
      <div class="ctx-event">
        <span>${icons[e.kind] || "•"}</span>
        <div>
          <div>${typeMeta[e.kind] ? `<span class="ctx-chip" style="background:${typeMeta[e.kind][1]}22;color:${typeMeta[e.kind][1]};">${esc(typeMeta[e.kind][0])}</span> ` : ""}${esc(eventText(e))}</div>
          <div class="muted">${esc(fmtTs(e.ts))}${e.step != null ? ` · 步骤 #${esc(String(e.step))}` : ""}</div>
        </div>
      </div>`).join("") : '<div class="muted" style="padding:12px;">暂无事件</div>'}</div>`;
  body.querySelectorAll("[data-evf]").forEach((b) => b.addEventListener("click", () => { ctxEventFilter = b.dataset.evf; renderCtxTab(); }));
}

function eventText(e) {
  switch (e.kind) {
    case "compact": return `自动/手动压缩：${fmtTokens(e.before_tokens)} → ${fmtTokens(e.after_tokens)}（浓缩 ${e.summarized} 条，${e.source === "model" ? "模型摘要" : "抽取式摘要"}）`;
    case "inject": return `注入动态上下文（技能目录 / MCP 说明，${e.chars} 字符，${e.action === "insert" ? "新增" : "更新"}）`;
    case "model_switch": return `模型切换：${e.from} → ${e.to}`;
    case "longest": return `耗时最长的步骤：${fmtDur(e.model_ms)}`;
    case "most_added": return `新增上下文最多的步骤：+${fmtTokens(e.delta)}`;
    default: return e.kind;
  }
}

// ---- 文件活动 ----

function renderFiles(body, d) {
  const files = d.files || [];
  const filters = [["all", "全部"], ["read", "读取"], ["write", "写入"], ["search", "搜索"], ["other", "其他"]];
  const shown = ctxFileFilter === "all" ? files : files.filter((f) => f.kind === ctxFileFilter);
  body.innerHTML = `
    <div class="ctx-toolbar"><div class="ctx-pills">${filters.map(([k, l]) => `<button data-ff="${k}" class="${ctxFileFilter === k ? "is-active" : ""}">${l}</button>`).join("")}</div>
    <span class="muted">${shown.length} 个文件 · ${files.reduce((a, f) => a + (f.ops_count || 0), 0)} 次操作</span></div>
    <div class="ctx-card">${shown.length ? shown.map((f, i) => `
      <div class="ctx-file" data-fi="${i}">
        <div class="ctx-file__row">
          <span class="ctx-chip ctx-chip--${esc(f.kind)}">${esc(f.kind)}</span>
          <strong title="${esc(f.path)}">${esc(f.path.split(/[\\/]/).pop())}</strong>
          <span class="muted">${esc(f.path)}</span>
          <span class="row-gap"></span>
          <span>${f.ops_count} 次操作</span>
          <span class="ctx-caret">▾</span>
        </div>
        <div class="ctx-file__ops" hidden>
          ${(f.ops || []).map((op) => `<div class="ctx-op"><span class="${op.ok ? "ok" : "err"}">${op.ok ? "OK" : "错误"}</span> <strong>${esc(op.tool)}</strong> <span class="muted">${esc(fmtDur(op.duration_ms))}</span><div class="muted ctx-op__args">${esc(op.args_preview || "")}</div></div>`).join("")}
        </div>
      </div>`).join("") : '<div class="muted" style="padding:12px;">暂无文件操作记录</div>'}</div>`;
  body.querySelectorAll("[data-ff]").forEach((b) => b.addEventListener("click", () => { ctxFileFilter = b.dataset.ff; renderCtxTab(); }));
  body.querySelectorAll(".ctx-file__row").forEach((row) => row.addEventListener("click", () => {
    const ops = row.parentElement.querySelector(".ctx-file__ops");
    ops.hidden = !ops.hidden;
  }));
}

// ---- 命令执行 ----

function renderCommands(body, d) {
  const cmds = d.commands || [];
  body.innerHTML = `<div class="ctx-card">${cmds.length ? cmds.map((c) => `
    <div class="ctx-cmd">
      <span class="ctx-chip ${c.ok ? "ok" : "err"}">${c.ok ? "成功" : "失败"}</span>
      <strong>${esc(c.program || c.tool)}</strong>
      <span class="muted">${esc(fmtDur(c.duration_ms))}</span>
      <span class="row-gap"></span>
      <span class="muted">${esc(fmtTs(c.ts))}</span>
      <div class="muted ctx-op__args">${esc(c.args_preview || "")}</div>
    </div>`).join("") : '<div class="muted" style="padding:12px;">暂无命令执行记录</div>'}</div>`;
}

// ---- 洞察（跨会话，嵌入概览首页） ----

function renderInsightsSection(sec) {
  const ins = ctxInsights;
  const pricing = ctxPricing();
  const byDay = ins.by_day || [];
  // 只保留仍存在的会话（已删除的会话不再展示卡片）
  const existingConvIds = new Set(appState.conversations.map((c) => String(c.id)));
  const sessions = (ins.sessions || []).filter((s) => existingConvIds.has(String(s.conv || "")));
  const totalPrompt = byDay.reduce((a, d2) => a + Number(d2.prompt_tokens || 0), 0);
  const totalOut = byDay.reduce((a, d2) => a + Number(d2.output_tokens || 0), 0);
  const totalReq = byDay.reduce((a, d2) => a + Number(d2.requests || 0), 0);
  const cost = byDay.reduce((a, d2) => a + ((Number(d2.prompt_tokens || 0) - Number(d2.reused || 0)) * pricing.inMiss + Number(d2.reused || 0) * pricing.inHit + Number(d2.output_tokens || 0) * pricing.out) / 1e6, 0);

  // 每日柱状图
  const maxTok = Math.max(1, ...byDay.map((d2) => Number(d2.prompt_tokens || 0) + Number(d2.output_tokens || 0)));
  const barsSvg = `<svg class="ctx-chart" viewBox="0 0 ${Math.max(320, byDay.length * 42)} 140" style="width:100%;height:140px;">${byDay
    .map((d2, i) => {
      const x = 10 + i * 42;
      const h = ((Number(d2.prompt_tokens || 0) + Number(d2.output_tokens || 0)) / maxTok) * 100;
      const hr = (Number(d2.reused || 0) / maxTok) * 100;
      return `<rect x="${x}" y="${120 - h}" width="26" height="${h}" fill="#10b981" opacity="0.85"><title>${esc(`${d2.day}: ${fmtTokens(Number(d2.prompt_tokens || 0) + Number(d2.output_tokens || 0))} 词元 · ${d2.requests} 请求`)}</title></rect>
      <rect x="${x}" y="${120 - hr}" width="26" height="${hr}" fill="#475569"><title>${esc(`已复用 ${fmtTokens(Number(d2.reused || 0))}`)}</title></rect>
      <text x="${x + 13}" y="134" fill="#8b98ab" font-size="9" text-anchor="middle">${esc(d2.day.slice(5))}</text>`;
    })
    .join("")}</svg>`;

  // 热力图（最近 N 天 × 24 小时）
  const heat = ins.heat || [];
  const heatDays = [...new Set(heat.map((h) => h[0]))].sort();
  const maxHeat = Math.max(1, ...heat.flatMap((h) => h[1]));
  const heatHtml = `<div class="ctx-heat">${heatDays
    .map((day) => {
      const row = heat.find((h) => h[0] === day);
      const cells = row[1].map((v, hh) => {
        const a = v === 0 ? 0.06 : 0.15 + 0.85 * (v / maxHeat);
        return `<span class="ctx-heat-cell" style="background:rgba(16,185,129,${a.toFixed(2)});" title="${esc(`${day} ${hh}:00 · ${v} 请求`)}"></span>`;
      }).join("");
      return `<div class="ctx-heat-row"><span class="ctx-heat-label">${esc(day.slice(5))}</span>${cells}</div>`;
    })
    .join("")}</div>`;

  // 组成环形图
  const comp = (ins.comp || []).map(([cat, tok]) => ({ cat, tok, ...(CAT_META[cat] || { label: cat, color: "#64748b" }) }));
  const compTotal = Math.max(1, comp.reduce((a, p) => a + p.tok, 0));
  let acc = 0;
  const donut = comp.map((p) => {
    const frac = p.tok / compTotal;
    const seg = `<circle r="15.9155" cx="21" cy="21" fill="none" stroke="${p.color}" stroke-width="5" stroke-dasharray="${(frac * 100).toFixed(2)} ${(100 - frac * 100).toFixed(2)}" stroke-dashoffset="${(-acc * 100).toFixed(2)}"><title>${esc(`${p.label}: ${fmtTokens(p.tok)} (${(frac * 100).toFixed(1)}%)`)}</title></circle>`;
    acc += frac;
    return seg;
  }).join("");

  const q = ctxSessQuery.trim().toLowerCase();
  const shownSessions = q ? sessions.filter((s) => `${s.conv || ""} ${s.model || ""}`.toLowerCase().includes(q)) : sessions;

  sec.innerHTML = `
    <div class="ctx-toolbar">
      <div class="ctx-pills">
        <button data-range="1" class="${ctxInsightRange === 1 ? "is-active" : ""}">今天</button>
        <button data-range="7" class="${ctxInsightRange === 7 ? "is-active" : ""}">7 天</button>
        <button data-range="30" class="${ctxInsightRange === 30 ? "is-active" : ""}">30 天</button>
      </div>
      <input class="ctx-search" id="ctx-sess-search" type="search" placeholder="筛选会话…" value="${esc(ctxSessQuery)}">
      <span class="muted">定价（¥/百万词元）：输入
        <input class="ctx-price" data-price="inMiss" type="number" step="0.1" value="${pricing.inMiss}"> 缓存
        <input class="ctx-price" data-price="inHit" type="number" step="0.01" value="${pricing.inHit}"> 输出
        <input class="ctx-price" data-price="out" type="number" step="0.1" value="${pricing.out}"></span>
    </div>
    <div class="ctx-grid-2">
      <div class="ctx-card"><h4>每日词元与请求</h4>${barsSvg}</div>
      <div class="ctx-card"><h4>组成汇总（各会话最新上下文）</h4>
        <div style="display:flex;gap:14px;align-items:center;">
          <svg viewBox="0 0 42 42" style="width:96px;height:96px;transform:rotate(-90deg);"><circle r="15.9155" cx="21" cy="21" fill="none" stroke="rgba(148,163,184,.15)" stroke-width="5"/>${donut}</svg>
          <div class="ctx-legend" style="flex:1;">${comp.map((p) => legendRow(p, compTotal)).join("")}</div>
        </div>
      </div>
    </div>
    <div class="ctx-card"><h4>活动热力图（请求数 / 小时）</h4>${heatHtml || '<div class="muted">暂无数据</div>'}</div>
    <div class="ctx-sec-head ctx-sec-head--spaced"><span>会话（${shownSessions.length}）</span><span class="ctx-sec-head__sub">点击卡片跳转到对应会话</span></div>
    <div class="ctx-sessions">${shownSessions
      .sort((a, b) => Number(b.last_ts || 0) - Number(a.last_ts || 0))
      .map((s) => {
        const sc = ((Number(s.prompt_tokens || 0) - Number(s.reused || 0)) * pricing.inMiss + Number(s.reused || 0) * pricing.inHit + Number(s.output_tokens || 0) * pricing.out) / 1e6;
        const isCur = s.conv === ctxData?.conv;
        return `<div class="ctx-session${isCur ? " ctx-session--cur" : ""}" data-sess="${esc(s.conv)}" title="点击跳转到该会话">
          <div class="ctx-session__top"><strong>${esc(s.conv)}</strong>${isCur ? '<span class="ctx-session__badge">当前</span>' : ""}</div>
          <span class="muted">${esc(s.model || "")}</span>
          <div class="muted">${s.requests} 请求 · ${s.turns} 轮 · ${fmtTokens(Number(s.prompt_tokens || 0) + Number(s.output_tokens || 0))} 词元 · ¥${sc.toFixed(2)}</div>
          <div class="muted">最近活动 ${esc(fmtTs(s.last_ts))}</div>
        </div>`;
      })
      .join("") || '<div class="muted">暂无会话记录</div>'}</div>`;

  sec.querySelectorAll("[data-range]").forEach((b) => b.addEventListener("click", () => { ctxInsightRange = Number(b.dataset.range); loadInsightsSection(); }));
  const sessSearch = $("ctx-sess-search");
  if (sessSearch) sessSearch.addEventListener("input", (e) => {
    ctxSessQuery = e.target.value;
    renderInsightsSection(sec);
    const s2 = $("ctx-sess-search");
    if (s2) { s2.focus(); s2.setSelectionRange(s2.value.length, s2.value.length); }
  });
  sec.querySelectorAll("[data-price]").forEach((inp) => inp.addEventListener("change", () => {
    const p = ctxPricing();
    p[inp.dataset.price] = Number(inp.value) || 0;
    localStorage.setItem("personal.harness.ctx.pricing", JSON.stringify(p));
    renderCtxTab();
  }));
  sec.querySelectorAll("[data-sess]").forEach((card) => card.addEventListener("click", async () => {
    const id = card.dataset.sess;
    const conv = appState.conversations.find((c) => String(c.id) === id);
    if (!conv) { toast("未找到该会话，可能已被删除"); return; }
    if (String(appState.activeConvId) !== id) await switchConversation(id);
    document.querySelector('.sb-nav-item[data-tab="chat"]')?.click();
  }));
}

// ---- /context 命令模态框 ----

export async function openContextModal() {
  const modal = $("ctx-cmd-modal");
  if (!modal) return;
  modal.hidden = false;
  const body = $("ctx-cmd-body");
  body.innerHTML = '<div class="muted" style="padding:16px;">加载中…</div>';
  try {
    await syncConv();
    const d = await invoke("get_context_dashboard");
    const pairs = compPairs(d);
    const usedTok = pairs.reduce((a, p) => a + p.tok, 0);
    const maxCtx = appState.maxContext || 262144;
    const reqs = d.requests || [];
    const pricing = ctxPricing();
    const cost = reqs.reduce((a, r) => a + costOf(r, pricing), 0);
    body.innerHTML = `
      <div class="ctx-kpis" style="margin-bottom:10px;">
        <div class="ctx-kpi"><span class="ctx-kpi__val">${fmtTokens(usedTok)}</span><span class="ctx-kpi__label">已用上下文</span></div>
        <div class="ctx-kpi"><span class="ctx-kpi__val">${((usedTok / maxCtx) * 100).toFixed(1)}%</span><span class="ctx-kpi__label">占用率</span></div>
        <div class="ctx-kpi"><span class="ctx-kpi__val">${d.stats?.turns ?? 0} 轮 / ${d.stats?.steps ?? 0} 步</span><span class="ctx-kpi__label">进度</span></div>
        <div class="ctx-kpi"><span class="ctx-kpi__val">¥${cost.toFixed(2)}</span><span class="ctx-kpi__label">预估成本</span></div>
      </div>
      ${stackBar(pairs, usedTok, "tok")}
      <div class="ctx-legend" style="margin-top:8px;">${pairs.map((p) => legendRow(p, usedTok)).join("")}</div>
      <div class="muted" style="margin-top:10px;">最近请求：${reqs.length ? `${reqs[reqs.length - 1].prompt_tokens} 提示词 / ${reqs[reqs.length - 1].output_tokens} 输出 · ${esc(reqs[reqs.length - 1].model || "")}` : "暂无"}</div>`;
  } catch (e) {
    body.innerHTML = `<div class="muted" style="padding:16px;">加载失败：${esc(String(e))}</div>`;
  }
}

// ---- 初始化 ----

export function initContextModule() {
  document.querySelectorAll("[data-ctxtab]").forEach((b) => b.addEventListener("click", () => {
    ctxTab = b.dataset.ctxtab;
    ctxPinned = null;
    document.querySelectorAll("[data-ctxtab]").forEach((x) => x.classList.toggle("is-active", x === b));
    renderCtxTab();
  }));
  $("ctx-refresh-btn")?.addEventListener("click", () => refreshContextView());
  document.querySelectorAll("[data-ctx-close]").forEach((b) => b.addEventListener("click", () => { $("ctx-cmd-modal").hidden = true; }));
  $("ctx-cmd-open-full")?.addEventListener("click", async () => {
    $("ctx-cmd-modal").hidden = true;
    const { switchTab } = await import("./40-nav-composer.js");
    switchTab("context");
  });
  // 会话切换后保持后端事件归属正确（低频轮询，开销可忽略）
  setInterval(() => { syncConv().catch(() => {}); }, 4000);
  // 浏览器条目点击展开（事件委托，渲染后无需重绑）
  $("ctx-body")?.addEventListener("click", (e) => {
    const item = e.target.closest(".ctx-item");
    if (!item) return;
    const full = item.querySelector(".ctx-item__full");
    if (!full) return;
    if (!full.hidden) { full.hidden = true; return; }
    full.hidden = false;
    if (!full.dataset.loaded) {
      let it = {};
      try { it = JSON.parse(item.dataset.item || "{}"); } catch { /* 忽略损坏数据 */ }
      const content = it.reasoning ? `[推理]\n${it.reasoning}\n\n[回复]\n${it.preview || ""}` : it.preview || "";
      const calls = it.calls?.length ? `\n\n[工具调用]\n${it.calls.map((cl) => `${cl.name}(${cl.arguments})`).join("\n")}` : "";
      const text = content + calls;
      if (it.schema) {
        let pretty = text;
        try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 保持原样 */ }
        full.innerHTML = `<pre class="ctx-code">${esc(pretty)}</pre>`;
      } else {
        full.innerHTML = `<div class="ctx-md">${renderMarkdown(text)}</div>`;
      }
      full.dataset.loaded = "1";
    }
  });
}