// Personal Harness — 上下文洞察与管理（参考 dsh-context · 1+3 Indigo 双主题）
// 概览 · 洞察（首页合并） / 时间线 / 内容浏览 / 事件 / 文件活动 / 命令执行 + /context 命令
import { $, appState, esc, fmtTokens, invoke, toast, uiIcon } from "./00-core.js";
import { activeConv, switchConversation } from "./30-conversations.js";
import { renderMarkdown } from "./10-highlight.js";
import { buildTurnBars, computeEffectiveCap, fmtHitRate } from "./05-pure-helpers.js";

// 克制、低饱和且适配深/浅双主题的分类配色
const CAT_META = {
  system_prompt: { label: "系统提示词", color: "#d97706" },
  tool_definitions: { label: "工具定义", color: "#6366f1" },
  user_messages: { label: "用户消息", color: "#10b981" },
  injected_context: { label: "注入上下文", color: "#0ea5e9" },
  assistant_answers: { label: "助手回复", color: "#8b5cf6" },
  reasoning: { label: "思维链/推理", color: "#ec4899" },
  tool_calls: { label: "工具调用", color: "#e06c88" },
  tool_results: { label: "工具结果", color: "#14b8a6" },
  compacted_summary: { label: "压缩摘要", color: "#94a3b8" },
  unaccounted: { label: "分词/模板差异", color: "#64748b" },
};

// 全站内置工具中文简介与分类
const TOOL_CN_META = {
  // 文件与代码
  find_files: { cat: "文件", cls: "search", desc: "列出目录内容，或按通配符（如 *.html、src/**/*.rs）查找文件路径。" },
  list_dir: { cat: "文件", cls: "read", desc: "列出工作区目录中的文件与子文件夹。" },
  glob_files: { cat: "文件", cls: "search", desc: "按通配符（如 *.html、src/*.rs）在工作区查找文件路径。" },
  read_file: { cat: "文件", cls: "read", desc: "按行号读取文本文件（传 requests[] 可一次批量读取最多 12 处区间）。" },
  batch_read: { cat: "文件", cls: "read", desc: "一次并行读取多个文件的指定行范围，减少往返次数。" },
  file_outline: { cat: "文件", cls: "read", desc: "快速提取代码/Markdown/JSON 的符号与章节行号大纲，大文件先看大纲再按行读取。" },
  read_image: { cat: "文件", cls: "read", desc: "读取工作区本地图片（PNG/JPG/WebP/GIF）并提供给视觉模型查看。" },
  write_file: { cat: "文件", cls: "write", desc: "创建新文件或覆盖写入完整文件内容。" },
  edit_file: { cat: "文件", cls: "write", desc: "在已有文件中精确替换一处或多处唯一文本片段（支持批量 edits 与 replace_all）。" },
  delete_file: { cat: "文件", cls: "write", desc: "安全删除工作区内的文件（或指定 recursive 删除目录）。" },
  move_file: { cat: "文件", cls: "write", desc: "重命名或移动工作区内的文件与目录。" },
  search_text: { cat: "搜索", cls: "search", desc: "在工作区文件中跨文件搜索（支持字面/正则、忽略大小写、glob 与上下文行）。" },
  reveal_in_explorer: { cat: "文件", cls: "read", desc: "在系统文件资源管理器中定位并高亮显示路径。" },
  open_path: { cat: "文件", cls: "read", desc: "使用系统默认程序打开文件；传 reveal=true 时在资源管理器中定位高亮。" },
  // 终端与后台任务
  run_command: { cat: "终端", cls: "term", desc: "在工作区（或指定 cwd）执行 PowerShell 命令；background=true 后台运行并捕获日志。" },
  run_checks: { cat: "终端", cls: "term", desc: "并行运行多个构建/测试/检查命令，返回精简汇总与失败日志。" },
  job_status: { cat: "终端", cls: "term", desc: "查询后台命令状态、退出码与最近 stdout/stderr 日志。" },
  stop_job: { cat: "终端", cls: "term", desc: "终止指定的后台命令任务。" },
  // 联网与浏览器
  web_search: { cat: "搜索", cls: "search", desc: "免 Key 联网检索（Bing / DuckDuckGo Lite），返回标题、链接与摘要。" },
  fetch_url: { cat: "联网", cls: "read", desc: "抓取指定网页或接口 URL 的文本内容。" },
  browser_navigate: { cat: "浏览器", cls: "browser", desc: "打开 URL / 本地 HTML、直接渲染 HTML 或切换视口预设（desktop / tablet / mobile）。" },
  browser_interact: { cat: "浏览器", cls: "browser", desc: "对实时浏览器执行快照、点击、悬停、输入、按键、滚动或设计自检（inspect）。" },
  browser_open: { cat: "浏览器", cls: "browser", desc: "在内置无头浏览器中打开 URL、本地 HTML 或实时 HTML，并抓取快照与截图。" },
  browser_snapshot: { cat: "浏览器", cls: "browser", desc: "读取当前页面标题、URL、可交互元素 @ref 坐标、控制台报错与可见文本。" },
  browser_click: { cat: "浏览器", cls: "browser", desc: "平滑移动可见鼠标至 @ref 元素或 (x, y) 坐标并执行真实点击。" },
  browser_hover: { cat: "浏览器", cls: "browser", desc: "移动可见鼠标至 @ref 元素或坐标上，触发真实悬停态。" },
  browser_type: { cat: "浏览器", cls: "browser", desc: "聚焦输入框 @ref 并键入文本，可选自动按下回车。" },
  browser_press: { cat: "浏览器", cls: "browser", desc: "在实时浏览器中发送键盘按键（Enter、Tab、Escape、Space 等）。" },
  browser_scroll: { cat: "浏览器", cls: "browser", desc: "滚动浏览当前页面（向下 / 向上 / 顶部 / 底部）。" },
  browser_set_viewport: { cat: "浏览器", cls: "browser", desc: "在桌面端（1280×800）、平板（820×1080）与手机（390×844）视口间切换。" },
  browser_inspect_design: { cat: "浏览器", cls: "browser", desc: "自动体检页面：检查横向溢出、裂图、过小点击区、文字裁切与 JS 报错。" },
  browser_update_html: { cat: "浏览器", cls: "browser", desc: "将完整 HTML 直接渲染进实时浏览器、执行设计自检并更新预览。" },
  // 协作与交互
  todo_write: { cat: "协作", cls: "agent", desc: "维护 3–5 阶段的任务进度清单，便于多步骤任务跟踪。" },
  present_preview: { cat: "预览", cls: "browser", desc: "在内置预览卡片中展示工作区内的 HTML、SVG、代码、文本、图片或 PDF。" },
  ask_user: { cat: "交互", cls: "agent", desc: "弹出可点击的选项提问卡片，与用户确认方案与关键偏好。" },
  use_skill: { cat: "技能", cls: "mcp", desc: "按需加载指定技能的 SKILL.md 指令与工作流规则。" },
  subagent: { cat: "协作", cls: "agent", desc: "委派独立子助手执行只读/搜索/调研任务，并收回精简报告。" },
  run_subagent_task: { cat: "协作", cls: "agent", desc: "委派独立子助手执行子任务并收回精简报告。" },
  // 内置插件
  git: { cat: "Git", cls: "term", desc: "原生只读 Git 检查（action: status / diff / log）。" },
  git_status: { cat: "Git", cls: "term", desc: "原生只读查看当前工作区的精简 Git 状态（免弹窗）。" },
  git_diff: { cat: "Git", cls: "term", desc: "原生只读查看 Git 变更 diff（支持 stat_only、staged 与指定路径）。" },
  git_log: { cat: "Git", cls: "term", desc: "原生只读查看近期 Git 提交历史（单行精简格式）。" },
  git_diff_stat: { cat: "Git", cls: "term", desc: "查看变更文件统计摘要（git diff --stat）。" },
  clipboard: { cat: "系统", cls: "agent", desc: "读取或写入 Windows 系统剪贴板内容（安全 stdin 传输）。" },
  memory: { cat: "协作", cls: "agent", desc: "持久化保存/读取工作区或全局项目笔记（编译方式、约定、偏好）。" },
};

const FILE_KIND_META = {
  read: { label: "读取", cls: "read" },
  write: { label: "写入", cls: "write" },
  search: { label: "搜索", cls: "search" },
  other: { label: "其他", cls: "" },
};

const TL_COLORS = {
  reused: "#64748b",
  fresh: "#818cf8",
  out: "#2dd4bf",
  line: "#94a3b8",
  up: "#818cf8",
  down: "#2dd4bf",
};

const DEFAULT_PRICING = { inMiss: 1, inHit: 0.1, out: 2 }; // ¥ / 百万词元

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

function fmtDurShort(ms) {
  const s = Number(ms || 0) / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

function fmtTs(ts) {
  return new Date(Number(ts || 0) * 1000).toLocaleString("zh-CN", { hour12: false });
}

function fmtTimeShort(ts) {
  if (!ts) return "";
  return new Date(Number(ts) * 1000).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function convTitleOf(convId) {
  const id = String(convId ?? "");
  const c = appState.conversations.find((x) => String(x.id) === id);
  return c?.title || `会话 ${id}`;
}

// 从工具名与（可能被截断的）JSON schema 提取中文说明与参数列表
function extractToolInfo(name, rawPreview) {
  const n = String(name || "").trim();
  const known = TOOL_CN_META[n];
  let parsed = null;
  if (rawPreview && rawPreview.trim().startsWith("{")) {
    try { parsed = JSON.parse(rawPreview); } catch { /* 截断时用正则兜底 */ }
  }
  const fnObj = parsed?.function || parsed || {};
  let fallbackDesc = typeof fnObj.description === "string" ? fnObj.description.trim() : "";
  if (!fallbackDesc && rawPreview) {
    const m = rawPreview.match(/"description"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (m) {
      try { fallbackDesc = JSON.parse(`"${m[1]}"`); } catch { fallbackDesc = m[1]; }
    }
  }
  let cat = known?.cat || "工具";
  let cls = known?.cls || "";
  let desc = known?.desc || "";
  if (!desc) {
    if (n.startsWith("mcp__")) {
      const parts = n.split("__");
      const srv = parts[1] || "MCP";
      cat = `MCP · ${srv}`;
      cls = "mcp";
      desc = fallbackDesc ? `外部 MCP 工具：${fallbackDesc}` : `来自 MCP 服务「${srv}」的扩展工具。`;
    } else if (fallbackDesc) {
      desc = fallbackDesc;
    } else {
      desc = "自定义扩展工具。";
    }
  }
  const params = [];
  const props = fnObj?.parameters?.properties;
  const required = new Set(Array.isArray(fnObj?.parameters?.required) ? fnObj.parameters.required : []);
  if (props && typeof props === "object") {
    for (const [k, v] of Object.entries(props)) {
      params.push({
        name: k,
        type: Array.isArray(v?.type) ? v.type.join("|") : String(v?.type || "any"),
        req: required.has(k),
        desc: String(v?.description || ""),
      });
    }
  }
  return { cat, cls, desc, params, parsed, rawDesc: fallbackDesc };
}

function getToolShortDesc(name) {
  const n = String(name || "").trim();
  if (TOOL_CN_META[n]) return TOOL_CN_META[n].desc;
  if (n.startsWith("mcp__")) {
    const srv = n.split("__")[1] || "MCP";
    return `来自 MCP 服务「${srv}」的扩展工具`;
  }
  return "";
}

let ctxData = null;
let ctxInsights = null;
let ctxTab = "overview";
let ctxTlMode = "dual"; // dual | total | delta
let ctxTlFit = "fit"; // fit | scroll
let ctxSelectedTurn = null; // 当前选中的轮次号
let ctxSelectedStepIdx = null; // 当前轮内选中的步索引
let ctxFileFilter = "all";
let ctxEventFilter = "all";
let ctxInsightRange = 7;
let ctxBrowserQuery = "";
let ctxAssistantKind = "";
let ctxSessQuery = "";
let ctxLastConvId = null;
const ctxOpenCats = new Set();

async function syncConv() {
  const conv = activeConv();
  const id = String(conv?.id ?? conv?.cid ?? conv?.title ?? "default");
  if (id !== ctxLastConvId) {
    ctxLastConvId = id;
    ctxSelectedTurn = null;
    ctxSelectedStepIdx = null;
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
  if (!body) return;
  if (ctxTab === "memory") {
    renderMemoryTab(body);
    return;
  }
  if (!ctxData) return;
  const d = ctxData;
  if (ctxTab === "overview") renderOverviewInsights(body, d);
  else if (ctxTab === "timeline") renderTimeline(body, d);
  else if (ctxTab === "browser") renderBrowser(body, d);
  else if (ctxTab === "events") renderEvents(body, d);
  else if (ctxTab === "files") renderFiles(body, d);
  else if (ctxTab === "commands") renderCommands(body, d);
  const sub = $("ctx-sub");
  if (sub) sub.textContent = `${d.model || "未加载模型"}${d.workdir ? ` · ${d.workdir}` : ""}`;
}

export async function openContextTab(tab) {
  const { switchTab } = await import("./40-nav-composer.js");
  ctxTab = tab || "overview";
  switchTab("context");
  document.querySelectorAll("[data-ctxtab]").forEach((x) => x.classList.toggle("is-active", x.dataset.ctxtab === ctxTab));
  if (ctxTab === "memory") {
    const body = $("ctx-body");
    if (body) renderMemoryTab(body);
  } else {
    renderCtxTab();
  }
}

async function renderMemoryTab(body) {
  body.innerHTML = `<div class="ctx-inner"><div class="ctx-card"><div class="muted" style="padding:18px;text-align:center;">正在加载项目笔记…</div></div></div>`;
  try {
    const res = await invoke("list_memory_notes");
    const wsNotes = Array.isArray(res?.workspace) ? res.workspace : [];
    const glNotes = Array.isArray(res?.global) ? res.global : [];
    const renderGroup = (title, scope, items) => `
      <div class="ctx-card">
        <div class="ctx-tl-head">
          <h4>${esc(title)} <span class="muted">共 ${items.length} 条</span></h4>
          <button class="st-btn st-btn--xs st-btn--primary" type="button" data-mem-new="${scope}">新建笔记</button>
        </div>
        ${items.length ? `<div class="mem-list">${items.map((it) => `
          <div class="mem-card" data-mem-scope="${scope}" data-mem-key="${esc(it.key)}">
            <div class="mem-card__head">
              <strong class="mem-card__key">${esc(it.key)}</strong>
              <span class="row-gap">
                <button class="st-btn st-btn--xs" type="button" data-mem-edit>编辑</button>
                <button class="st-btn st-btn--xs st-btn--danger" type="button" data-mem-del>删除</button>
              </span>
            </div>
            <pre class="mem-card__body">${esc(it.content)}</pre>
          </div>`).join("")}</div>` : `<div class="muted" style="font-size:12.5px;padding:10px 2px;">暂无笔记。模型调用 <code>memory</code> 工具保存后也会显示在这里。</div>`}
      </div>`;

    body.innerHTML = `<div class="ctx-inner">
      <div class="ctx-card mem-editor" id="mem-editor" hidden>
        <div class="ctx-tl-head">
          <h4 id="mem-editor-title">新建笔记</h4>
          <button class="st-btn st-btn--xs" type="button" id="mem-cancel-btn">取消</button>
        </div>
        <div class="row-gap" style="margin-bottom:8px;">
          <select class="st-input st-input--ctrl" id="mem-scope-input" style="width:130px;">
            <option value="workspace">当前工作区</option>
            <option value="global">全局偏好</option>
          </select>
          <input class="st-input" id="mem-key-input" type="text" placeholder="笔记键名（如 build_cmd / conventions）" style="flex:1;">
        </div>
        <textarea class="st-input" id="mem-content-input" rows="4" placeholder="输入希望助手跨会话记住的内容…" style="width:100%;resize:vertical;font-family:var(--st-mono);font-size:12.5px;"></textarea>
        <div class="row-gap" style="justify-content:flex-end;margin-top:8px;">
          <button class="st-btn st-btn--sm st-btn--primary" type="button" id="mem-save-btn">保存笔记</button>
        </div>
      </div>
      ${renderGroup("当前工作区笔记", "workspace", wsNotes)}
      ${renderGroup("全局偏好笔记", "global", glNotes)}
    </div>`;

    const editor = $("mem-editor");
    const scopeIn = $("mem-scope-input");
    const keyIn = $("mem-key-input");
    const contentIn = $("mem-content-input");
    const openEditor = (scope, key = "", content = "") => {
      editor.hidden = false;
      $("mem-editor-title").textContent = key ? `编辑笔记：${key}` : "新建笔记";
      scopeIn.value = scope;
      keyIn.value = key;
      keyIn.disabled = Boolean(key);
      contentIn.value = content;
      (key ? contentIn : keyIn).focus();
      editor.scrollIntoView({ behavior: "smooth", block: "nearest" });
    };
    $("mem-cancel-btn")?.addEventListener("click", () => { editor.hidden = true; });
    body.querySelectorAll("[data-mem-new]").forEach((btn) => {
      btn.addEventListener("click", () => openEditor(btn.dataset.memNew));
    });
    body.querySelectorAll("[data-mem-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const card = btn.closest(".mem-card");
        openEditor(card.dataset.memScope, card.dataset.memKey, card.querySelector(".mem-card__body")?.textContent || "");
      });
    });
    body.querySelectorAll("[data-mem-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".mem-card");
        const scope = card.dataset.memScope;
        const key = card.dataset.memKey;
        const r = await invoke("delete_memory_note", { scope, key });
        if (r?.ok) { toast(`已删除笔记：${key}`); renderMemoryTab(body); }
        else toast("删除失败：" + String(r?.error || "未知错误"));
      });
    });
    $("mem-save-btn")?.addEventListener("click", async () => {
      const scope = scopeIn.value;
      const key = keyIn.value.trim();
      const content = contentIn.value;
      if (!key) { toast("请填写笔记键名"); return; }
      const r = await invoke("save_memory_note", { scope, key, content });
      if (r?.ok) { toast(`已保存笔记：${key}`); renderMemoryTab(body); }
      else toast("保存失败：" + String(r?.error || "未知错误"));
    });
  } catch (e) {
    body.innerHTML = `<div class="ctx-inner"><div class="ctx-card"><div class="muted" style="padding:18px;">加载失败：${esc(String(e))}</div></div></div>`;
  }
}

// ---- 概览 · 洞察（合并首页） ----

function compPairs(d) {
  return (d.comp || []).map(([cat, tok]) => ({ cat, tok, ...(CAT_META[cat] || { label: cat, color: "#64748b" }) }));
}

function donutSvg(pairs, total, centerVal, centerLbl) {
  const t = Math.max(1, total);
  let acc = 0;
  const segs = pairs
    .filter((p) => p.tok > 0)
    .map((p) => {
      const frac = p.tok / t;
      const seg = `<circle r="15.9155" cx="21" cy="21" fill="none" stroke="${p.color}" stroke-width="4.4" stroke-dasharray="${(frac * 100).toFixed(2)} ${(100 - frac * 100).toFixed(2)}" stroke-dashoffset="${(-acc * 100).toFixed(2)}"><title>${esc(`${p.label}: ${fmtTokens(p.tok)} (${(frac * 100).toFixed(1)}%)`)}</title></circle>`;
      acc += frac;
      return seg;
    })
    .join("");
  return `<div class="ctx-donut">
    <svg viewBox="0 0 42 42"><circle r="15.9155" cx="21" cy="21" fill="none" stroke="var(--st-surface-2)" stroke-width="4.4"/>${segs}</svg>
    <div class="ctx-donut__center"><strong>${esc(centerVal)}</strong><span>${esc(centerLbl)}</span></div>
  </div>`;
}

function renderOverviewInsights(body, d) {
  const pricing = ctxPricing();
  const reqs = d.requests || [];
  const sum = (k) => reqs.reduce((a, r) => a + Number(r[k] || 0), 0);
  const totalPrompt = sum("prompt_tokens");
  const totalReused = sum("reused");
  const cost = reqs.reduce((a, r) => a + costOf(r, pricing), 0);
  const hitRate = fmtHitRate(totalReused, totalPrompt);
  const pairs = compPairs(d);
  const estTok = pairs.reduce((a, p) => a + p.tok, 0);
  const usedTok = Math.max(estTok, Number(d.total_used || 0), Number(d.reported_prompt_tokens || 0));
  const maxCtx = Math.max(1, appState.maxContext || 262144);
  const compactPct = Math.min(98, Math.max(50, Number(d.compact_threshold_pct || appState.settings?.compact_threshold_pct || 80)));
  const compactTrigger = Math.round((maxCtx * compactPct) / 100);
  const reserveTotal = Math.max(0, maxCtx - compactTrigger);
  const freeTotal = Math.max(0, maxCtx - usedTok);
  const outReserve = Math.min(freeTotal, reserveTotal);
  const free = Math.max(0, freeTotal - outReserve);
  const usedPct = Math.min(100, (usedTok / maxCtx) * 100);

  const kpis = [
    { label: "当前占用", val: `${usedPct.toFixed(1)}%`, sub: `${fmtTokens(usedTok)} / ${fmtTokens(maxCtx)}`, accent: true },
    { label: "轮次 / 步骤", val: `${d.stats?.turns ?? 0} / ${d.stats?.steps ?? 0}`, sub: `${d.stats?.user_msgs ?? 0} 次用户输入` },
    { label: "工具调用", val: d.stats?.tool_calls ?? 0, sub: `${(d.files || []).length} 个文件` },
    { label: "缓存命中率", val: `${hitRate}%`, sub: `复用 ${fmtTokens(totalReused)}` },
    { label: "预估成本", val: `¥${cost.toFixed(2)}`, sub: `${reqs.length} 次请求` },
    { label: "近 7 天总词元", val: "…", ph: true, sub: "跨会话统计" },
  ];

  body.innerHTML = `<div class="ctx-inner">
    <div class="ctx-sec-head"><span>本会话</span><span class="ctx-sec-head__sub">${esc(d.model || "未加载模型")}${d.workdir ? ` · ${esc(d.workdir)}` : ""}</span></div>
    <div class="ctx-kpis" id="ctx-ov-kpis">${kpis.map((k) => `<div class="ctx-kpi${k.ph ? " ctx-kpi--ph" : ""}${k.accent ? " ctx-kpi--accent" : ""}"><span class="ctx-kpi__val">${esc(String(k.val))}</span><span class="ctx-kpi__label">${esc(k.label)}</span>${k.sub ? `<span class="ctx-kpi__sub">${esc(k.sub)}</span>` : ""}</div>`).join("")}</div>
    <div class="ctx-grid-3">
      <div class="ctx-card">
        <h4>Token 组成 <span class="muted">≈ 估算值</span></h4>
        ${stackBar(pairs, usedTok, "tok")}
        <div class="ctx-legend">${pairs.map((p) => legendRow(p, usedTok)).join("") || '<div class="muted">暂无数据</div>'}</div>
      </div>
      <div class="ctx-card">
        <h4>窗口空间占比 <span class="muted">${fmtTokens(usedTok)} / ${fmtTokens(maxCtx)}</span></h4>
        <div class="ctx-donut-wrap">
          ${donutSvg([...pairs, { label: "压缩预留", color: "#64748b", tok: outReserve }, { label: "剩余空间", color: "rgba(148,163,184,.22)", tok: free }], maxCtx, `${usedPct.toFixed(0)}%`, "已用")}
          <div class="ctx-legend" style="flex:1;margin-top:0;">
            ${legendRow({ label: "已用上下文", color: "#6366f1", tok: usedTok }, maxCtx)}
            ${legendRow({ label: `自动压缩预留 (${100 - compactPct}%)`, color: "#64748b", tok: outReserve }, maxCtx)}
            ${legendRow({ label: "剩余可用 (压缩前)", color: "rgba(148,163,184,.35)", tok: free }, maxCtx)}
          </div>
        </div>
      </div>
      <div class="ctx-card">
        <h4>耗时概览</h4>
        <div class="ctx-legend" style="margin-top:2px;">
          ${legendRow({ label: "模型推理", color: "#6366f1", tok: d.timing?.model_ms ?? 0 }, 1, "ms")}
          ${legendRow({ label: "工具运行", color: "#14b8a6", tok: d.timing?.tool_ms ?? 0 }, 1, "ms")}
          <div class="ctx-legend-row"><span class="ctx-dot" style="background:#94a3b8;"></span><span class="ctx-legend-row__name">模型请求次数</span><span class="ctx-legend-row__val">${reqs.length} 次</span></div>
          <div class="ctx-legend-row"><span class="ctx-dot" style="background:#94a3b8;"></span><span class="ctx-legend-row__name">工具执行次数</span><span class="ctx-legend-row__val">${(d.tool_events || []).length} 次</span></div>
        </div>
      </div>
    </div>
    <div class="ctx-sec-head ctx-sec-head--spaced"><span>跨会话洞察</span><span class="ctx-sec-head__sub">近 ${ctxInsightRange} 天 · 全部会话</span></div>
    <div id="ctx-insights-sec"><div class="muted ctx-loading">加载洞察数据…</div></div>
  </div>`;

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
  if (ctxTab !== "overview" || !$("ctx-insights-sec")) return;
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
  const totalReqs = sessions.reduce((a, s) => a + (s.requests || 0), 0);
  const ph = kpis.querySelector(".ctx-kpi--ph");
  if (ph) {
    ph.classList.remove("ctx-kpi--ph");
    const v = ph.querySelector(".ctx-kpi__val");
    const s = ph.querySelector(".ctx-kpi__sub");
    if (v) v.textContent = fmtTokens(totalPrompt + totalOut);
    if (s) s.textContent = `${sessions.length} 会话 · ${totalReqs} 请求`;
  }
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
  return `<div class="ctx-legend-row"><span class="ctx-dot" style="background:${p.color};"></span><span class="ctx-legend-row__name">${esc(p.label)}</span><span class="ctx-legend-row__val">${esc(val)}</span>${mode === "ms" || valOverride ? "" : `<span class="ctx-legend-row__pct">${pct}%</span>`}</div>`;
}

// ---- 时间线（响应式铺满 + 下方双栏明细/清单，避免长会话横向失控与底部留空） ----

function buildTimelineSvg(bars, {
  isTurn = false,
  selectedIdx = -1,
  chartH = 190,
  isScroll = false,
  compacts = [],
  dataAttr = "data-tl-step",
} = {}) {
  const padL = 48;
  const padR = ctxTlMode === "dual" ? 52 : 14;
  const padT = isTurn ? 22 : 18;
  const padB = 26;
  const plotH = chartH - padT - padB;
  const base = padT + plotH;

  const viewW = isScroll ? Math.max(760, padL + padR + bars.length * 32) : 960;
  const plotW = viewW - padL - padR;
  const slotW = plotW / Math.max(1, bars.length);
  const barW = Math.max(4, Math.min(isTurn ? 38 : 22, slotW * (isTurn ? 0.50 : 0.48)));
  const labelEvery = Math.max(1, Math.ceil(bars.length / (isScroll ? 40 : 14)));

  const effVals = bars.map((b) => {
    const p = Number(b.prompt_tokens || 0);
    const reused = Math.min(p, Number(b.reused || 0));
    return (p - reused) + Number(b.output_tokens || 0);
  });
  const effCapInfo = computeEffectiveCap(effVals);
  const lineVals = bars.map((b) => Number(isTurn ? (b.peakPrompt || b.prompt_tokens || 0) : (b.prompt_tokens || 0)));
  const maxLine = Math.max(...lineVals, 1);

  const totals = bars.map((b) => Number(b.prompt_tokens || 0) + Number(b.output_tokens || 0));
  const deltas = bars.map((b, j) => Number(b.prompt_tokens || 0) - (j > 0 ? Number(bars[j - 1].prompt_tokens || 0) : 0));
  const maxTotal = Math.max(...totals, 1);
  const maxAbsDelta = Math.max(...deltas.map((v) => Math.abs(v)), 1);
  const midY = padT + plotH / 2;

  let svg = `<svg class="ctx-timeline" viewBox="0 0 ${viewW} ${chartH}" ${isScroll ? `style="width:${viewW}px;height:${chartH}px;"` : `preserveAspectRatio="xMidYMid meet" style="width:100%;height:auto;max-height:${chartH + 20}px;"`}>`;

  if (ctxTlMode === "dual") {
    for (const frac of [0, 0.5, 1]) {
      const y = base - plotH * frac;
      svg += `<line class="${frac === 0 ? "ctx-tl-axis" : "ctx-tl-grid"}" x1="${padL}" y1="${y.toFixed(1)}" x2="${viewW - padR}" y2="${y.toFixed(1)}"/>`;
      svg += `<text class="ctx-tl-label" x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(fmtTokens(effCapInfo.cap * frac))}</text>`;
      svg += `<text class="ctx-tl-label" x="${viewW - padR + 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="start" style="fill:${TL_COLORS.line};opacity:.72;">${esc(fmtTokens(maxLine * frac))}</text>`;
    }
  } else if (ctxTlMode === "total") {
    for (const frac of [0, 0.5, 1]) {
      const y = base - plotH * frac;
      svg += `<line class="${frac === 0 ? "ctx-tl-axis" : "ctx-tl-grid"}" x1="${padL}" y1="${y.toFixed(1)}" x2="${viewW - padR}" y2="${y.toFixed(1)}"/>`;
      svg += `<text class="ctx-tl-label" x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(fmtTokens(maxTotal * frac))}</text>`;
    }
  } else {
    for (const [frac, val] of [[1, maxAbsDelta], [0.5, 0], [0, -maxAbsDelta]]) {
      const y = base - plotH * frac;
      svg += `<line class="${frac === 0.5 ? "ctx-tl-axis" : "ctx-tl-grid"}" x1="${padL}" y1="${y.toFixed(1)}" x2="${viewW - padR}" y2="${y.toFixed(1)}"/>`;
      const txt = val === 0 ? "0" : `${val > 0 ? "+" : ""}${fmtTokens(val)}`;
      svg += `<text class="ctx-tl-label" x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(txt)}</text>`;
    }
  }

  // 先确定要显示的横轴标签，防止末位标签与前一个重叠
  const showLabel = new Set();
  let lastX = -Infinity;
  for (let i = 0; i < bars.length; i++) {
    const cx = padL + slotW * i + slotW / 2;
    if (i % labelEvery === 0 && cx - lastX >= 36) {
      showLabel.add(i);
      lastX = cx;
    }
  }
  if (bars.length > 0) {
    const lastIdx = bars.length - 1;
    const lastCx = padL + slotW * lastIdx + slotW / 2;
    for (const prev of [...showLabel]) {
      if (prev !== lastIdx && Math.abs(lastCx - (padL + slotW * prev + slotW / 2)) < 36) {
        showLabel.delete(prev);
      }
    }
    showLabel.add(lastIdx);
  }
  if (selectedIdx >= 0 && selectedIdx < bars.length) {
    const selCx = padL + slotW * selectedIdx + slotW / 2;
    for (const prev of [...showLabel]) {
      if (prev !== selectedIdx && Math.abs(selCx - (padL + slotW * prev + slotW / 2)) < 34) {
        showLabel.delete(prev);
      }
    }
    showLabel.add(selectedIdx);
  }

  // 方案 A：在柱体后方绘制柔和的雾面底影面积 + 细折线，避免硬切柱子
  if (ctxTlMode === "dual" && bars.length > 0) {
    const pts = bars.map((b, i) => {
      const cx = padL + slotW * i + slotW / 2;
      const y = base - (lineVals[i] / maxLine) * plotH;
      return { cx, y };
    });
    if (pts.length > 1) {
      const areaD = `M ${pts[0].cx.toFixed(1)},${base} ` +
        pts.map((pt) => `L ${pt.cx.toFixed(1)},${pt.y.toFixed(1)}`).join(" ") +
        ` L ${pts[pts.length - 1].cx.toFixed(1)},${base} Z`;
      svg += `<path d="${areaD}" fill="${TL_COLORS.line}" opacity="0.10" style="pointer-events:none;"/>`;
      svg += `<polyline points="${pts.map((pt) => `${pt.cx.toFixed(1)},${pt.y.toFixed(1)}`).join(" ")}" fill="none" stroke="${TL_COLORS.line}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" opacity="0.52" style="pointer-events:none;"/>`;
    }
    pts.forEach((pt, i) => {
      const isSel = i === selectedIdx;
      if (isSel || isTurn) {
        svg += `<circle cx="${pt.cx.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${isSel ? 3.5 : 2.2}" fill="${TL_COLORS.line}" opacity="${isSel ? 0.9 : 0.6}" style="pointer-events:none;"/>`;
      }
    });
  }

  bars.forEach((r, i) => {
    const cx = padL + slotW * i + slotW / 2;
    const x = cx - barW / 2;
    const p = Number(r.prompt_tokens || 0);
    const reused = Math.min(p, Number(r.reused || 0));
    const fresh = p - reused;
    const out = Number(r.output_tokens || 0);
    const isSel = i === selectedIdx;
    const hitPct = fmtHitRate(reused, p);
    const stepLbl = isTurn ? `T${r.turn}` : `#${r.seq ?? r.step}`;
    const effTotal = fresh + out;
    const isCappedBar = ctxTlMode === "dual" && effCapInfo.isCapped && effTotal > effCapInfo.cap;
    const tipBase = isTurn
      ? `第 ${r.turn} 轮（共 ${r.count} 步：#${r.firstSeq}~#${r.lastSeq}） · 峰值上下文 ${fmtTokens(r.peakPrompt || p)} · 累计新读 ${fmtTokens(fresh)} · 累计输出 ${fmtTokens(out)}（复用 ${fmtTokens(reused)} / ${hitPct}%）`
      : `${stepLbl}（轮 ${r.turn}） · 提示词 ${fmtTokens(p)}（复用 ${fmtTokens(reused)} / ${hitPct}%，新读 ${fmtTokens(fresh)}） · 输出 ${fmtTokens(out)}`;
    const tip = isCappedBar ? `${tipBase} · [柱高已封顶，实际有效消耗 ${fmtTokens(effTotal)}]` : tipBase;
    const clickVal = isTurn ? r.turn : i;

    if (isSel) {
      svg += `<rect class="ctx-tl-sel" x="${(cx - slotW / 2 + 1).toFixed(1)}" y="${padT - 4}" width="${Math.max(6, slotW - 2).toFixed(1)}" height="${plotH + 8}" rx="4"/>`;
    }

    if (ctxTlMode === "dual") {
      const cap = effCapInfo.cap;
      const ratio = effTotal > cap ? cap / Math.max(1, effTotal) : 1;
      const drawFresh = fresh * ratio;
      const drawOut = out * ratio;
      const scale = plotH / cap;
      let y = base;
      const segs = [
        [drawFresh, TL_COLORS.fresh],
        [drawOut, TL_COLORS.out],
      ];
      const topIdx = segs.reduce((last, s, idx) => (s[0] > 0 ? idx : last), -1);
      segs.forEach(([v, color], sIdx) => {
        if (v <= 0) return;
        const rawH = Math.max(1.5, v * scale);
        const h = sIdx === 1 && segs[0][0] > 0 && rawH > 2.5 ? rawH - 1 : rawH;
        y -= rawH;
        const rad = !isCappedBar && sIdx === topIdx && barW >= 4 ? Math.min(2.5, barW / 3) : 1;
        svg += `<rect class="ctx-tl-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="${rad}" fill="${color}" ${dataAttr}="${clickVal}" opacity="${isSel ? 0.96 : 0.72}"><title>${esc(tip)}</title></rect>`;
      });
      if (isCappedBar) {
        const capY = padT + 1;
        svg += `<line x1="${(x - 1).toFixed(1)}" y1="${capY.toFixed(1)}" x2="${(x + barW + 1).toFixed(1)}" y2="${capY.toFixed(1)}" stroke="var(--st-ink, #e5e7eb)" stroke-width="1.5" stroke-dasharray="2 1.5" opacity="0.72"><title>${esc(tip)}</title></line>`;
      }
    } else if (ctxTlMode === "total") {
      const scale = plotH / maxTotal;
      let y = base;
      const segs = [
        [reused, TL_COLORS.reused],
        [fresh, TL_COLORS.fresh],
        [out, TL_COLORS.out],
      ];
      const topIdx = segs.reduce((last, s, idx) => (s[0] > 0 ? idx : last), -1);
      segs.forEach(([v, color], sIdx) => {
        if (v <= 0) return;
        const h = Math.max(1.5, v * scale);
        y -= h;
        const rad = sIdx === topIdx && barW >= 5 ? Math.min(3, barW / 3) : 0;
        svg += `<rect class="ctx-tl-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="${rad}" fill="${color}" ${dataAttr}="${clickVal}" opacity="${isSel ? 1 : 0.85}"><title>${esc(tip)}</title></rect>`;
      });
    } else {
      const delta = deltas[i];
      const scale = (plotH / 2 - 4) / maxAbsDelta;
      const h = Math.max(2, Math.abs(delta) * scale);
      const y = delta >= 0 ? midY - h : midY;
      const color = delta >= 0 ? TL_COLORS.up : TL_COLORS.down;
      svg += `<rect class="ctx-tl-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="${barW >= 5 ? 2 : 0}" fill="${color}" ${dataAttr}="${clickVal}" opacity="${isSel ? 1 : 0.85}"><title>${esc(`${stepLbl} · Δ 提示词 ${delta >= 0 ? "+" : ""}${fmtTokens(delta)}`)}</title></rect>`;
    }

    svg += `<rect x="${(padL + slotW * i).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH + 20}" fill="transparent" style="cursor:pointer;" ${dataAttr}="${clickVal}"><title>${esc(tip)}</title></rect>`;

    if (!isTurn && compacts.length) {
      const near = compacts.find((c) => Number(c.ts) >= Number(r.ts) - 1 && Number(c.ts) <= Number(r.ts) + 60);
      if (near) {
        svg += `<line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${base}" stroke="#a855f7" stroke-dasharray="3 3" stroke-width="1"/>`;
        svg += `<text class="ctx-tl-flag-txt" x="${cx.toFixed(1)}" y="${padT - 5}" text-anchor="middle">压缩</text>`;
      }
    }

    if (showLabel.has(i)) {
      svg += `<text class="ctx-tl-label" x="${cx.toFixed(1)}" y="${base + 15}" text-anchor="middle"${isSel ? ' style="fill:var(--st-accent-text);font-weight:700;"' : ""}>${stepLbl}</text>`;
    }
  });

  svg += `</svg>`;
  return { svg, maxTotal, effCapInfo };
}

function renderTimeline(body, d) {
  const allSteps = (d.requests || []).map((r, idx) => ({ ...r, seq: idx + 1, turn_step: r.step }));
  const pricing = ctxPricing();

  if (!allSteps.length) {
    body.innerHTML = `<div class="ctx-inner"><div class="ctx-card"><div class="muted" style="padding:24px;text-align:center;">暂无请求记录，发起对话后此处会显示轮级与步级的上下文演进时间线。</div></div></div>`;
    return;
  }

  const allTurns = buildTurnBars(allSteps);
  if (ctxSelectedTurn == null || !allTurns.some((t) => t.turn === ctxSelectedTurn)) {
    ctxSelectedTurn = allTurns[allTurns.length - 1].turn;
  }
  const selectedTurnIdx = allTurns.findIndex((t) => t.turn === ctxSelectedTurn);
  const selectedTurnObj = allTurns[selectedTurnIdx];
  const turnSteps = allSteps.filter((r) => (r.turn ?? 0) === ctxSelectedTurn);
  if (ctxSelectedStepIdx == null || ctxSelectedStepIdx < 0 || ctxSelectedStepIdx >= turnSteps.length) {
    ctxSelectedStepIdx = Math.max(0, turnSteps.length - 1);
  }

  const compacts = (d.other_events || []).filter((e) => e.kind === "compact");
  const isScroll = ctxTlFit === "scroll" && turnSteps.length > 24;
  const turnLegendHtml = ctxTlMode === "dual"
    ? `<span><i class="ctx-dot" style="background:${TL_COLORS.fresh};"></i>本轮新读取</span><span><i class="ctx-dot" style="background:${TL_COLORS.out};"></i>本轮输出</span><span><i class="ctx-line-swatch" style="background:${TL_COLORS.line};"></i>峰值上下文（右轴）</span>`
    : ctxTlMode === "total"
      ? `<span><i class="ctx-dot" style="background:${TL_COLORS.reused};"></i>已复用缓存</span><span><i class="ctx-dot" style="background:${TL_COLORS.fresh};"></i>新读取</span><span><i class="ctx-dot" style="background:${TL_COLORS.out};"></i>模型输出</span>`
      : `<span><i class="ctx-dot" style="background:${TL_COLORS.up};"></i>上下文增加</span><span><i class="ctx-dot" style="background:${TL_COLORS.down};"></i>上下文回落/压缩</span>`;
  const stepLegendHtml = ctxTlMode === "dual"
    ? `<span><i class="ctx-dot" style="background:${TL_COLORS.fresh};"></i>新读取</span><span><i class="ctx-dot" style="background:${TL_COLORS.out};"></i>模型输出</span><span><i class="ctx-line-swatch" style="background:${TL_COLORS.line};"></i>总上下文（右轴）</span>`
    : turnLegendHtml;

  const { svg: turnSvg, effCapInfo: turnCapInfo } = buildTimelineSvg(allTurns, {
    isTurn: true,
    selectedIdx: selectedTurnIdx,
    chartH: 146,
    isScroll: false,
    dataAttr: "data-tl-turn",
  });
  const { svg: stepSvg, effCapInfo: stepCapInfo } = buildTimelineSvg(turnSteps, {
    isTurn: false,
    selectedIdx: ctxSelectedStepIdx,
    chartH: 186,
    isScroll,
    compacts,
    dataAttr: "data-tl-step",
  });

  const pinned = turnSteps[ctxSelectedStepIdx] || null;
  const prevPinned = ctxSelectedStepIdx > 0 ? turnSteps[ctxSelectedStepIdx - 1] : null;
  const listEffCap = Math.max(1, stepCapInfo.cap);

  const rowsHtml = turnSteps
    .map((r, i) => ({ r, i }))
    .reverse()
    .map(({ r, i }) => {
      const p = Number(r.prompt_tokens || 0);
      const reused = Math.min(p, Number(r.reused || 0));
      const fresh = p - reused;
      const out = Number(r.output_tokens || 0);
      const effTotal = fresh + out;
      const isRowCapped = stepCapInfo.isCapped && effTotal > listEffCap;
      const scaleRatio = isRowCapped ? listEffCap / Math.max(1, effTotal) : 1;
      const fw = ((fresh * scaleRatio) / listEffCap) * 100;
      const ow = ((out * scaleRatio) / listEffCap) * 100;
      const hitPct = fmtHitRate(reused, p);
      const stepLbl = `#${r.seq ?? r.step}`;
      const rowTip = `${stepLbl} · 提示词 ${fmtTokens(p)}（复用 ${fmtTokens(reused)} / ${hitPct}%，新读 ${fmtTokens(fresh)}） · 输出 ${fmtTokens(out)}${isRowCapped ? " · 进度条已封顶" : ""}`;
      return `<button type="button" class="ctx-step-row${i === ctxSelectedStepIdx ? " is-selected" : ""}" data-tl-row="${i}" title="${esc(rowTip)}">
        <span class="ctx-step-row__id">${stepLbl}</span>
        <span class="ctx-step-row__bar${isRowCapped ? " is-capped" : ""}">
          ${fresh > 0 ? `<span style="width:${fw.toFixed(1)}%;background:${TL_COLORS.fresh};"></span>` : ""}
          ${out > 0 ? `<span style="width:${ow.toFixed(1)}%;background:${TL_COLORS.out};"></span>` : ""}
        </span>
        <span class="ctx-step-row__nums">${fmtTokens(p)} / ${fmtTokens(out)}</span>
        <span class="ctx-step-row__hit">${hitPct}%</span>
        <span class="ctx-step-row__dur">${fmtDurShort(r.model_ms)}</span>
      </button>`;
    })
    .join("");

  const rangeTag = selectedTurnObj
    ? (selectedTurnObj.firstSeq === selectedTurnObj.lastSeq
      ? `#${selectedTurnObj.firstSeq}`
      : `#${selectedTurnObj.firstSeq} ~ #${selectedTurnObj.lastSeq}`)
    : "";
  const turnCapNote = ctxTlMode === "dual" && turnCapInfo.isCapped ? " · 尖峰已封顶" : "";
  const stepCapNote = ctxTlMode === "dual" && stepCapInfo.isCapped ? " · 尖峰已封顶" : "";

  body.innerHTML = `<div class="ctx-inner">
    <div class="ctx-toolbar">
      <div class="ctx-pills">
        <button data-tl-mode="dual" class="${ctxTlMode === "dual" ? "is-active" : ""}">双层叠加</button>
        <button data-tl-mode="total" class="${ctxTlMode === "total" ? "is-active" : ""}">含缓存全量</button>
        <button data-tl-mode="delta" class="${ctxTlMode === "delta" ? "is-active" : ""}">逐次增量</button>
      </div>
      ${turnSteps.length > 24 ? `<div class="ctx-pills">
        <button data-tl-fit="fit" class="${ctxTlFit === "fit" ? "is-active" : ""}">适应宽度</button>
        <button data-tl-fit="scroll" class="${ctxTlFit === "scroll" ? "is-active" : ""}">舒展滚动</button>
      </div>` : ""}
      <span class="muted" style="font-size:12px;margin-left:auto;">共 ${allTurns.length} 轮 · ${allSteps.length} 步</span>
    </div>

    <div class="ctx-card">
      <div class="ctx-tl-head">
        <h4>轮级演进曲线 <span class="muted">共 ${allTurns.length} 轮 · 点击某轮在下方展开该轮全部步骤${turnCapNote}</span></h4>
        <div class="ctx-tl-legend">${turnLegendHtml}</div>
      </div>
      ${turnSvg}
    </div>

    <div class="ctx-card">
      <div class="ctx-tl-head">
        <h4>第 ${ctxSelectedTurn} 轮 · 步级演进曲线 <span class="muted">共 ${turnSteps.length} 步（${rangeTag}）· 点击柱条切换明细${stepCapNote}</span></h4>
        <div class="ctx-tl-legend">${stepLegendHtml}</div>
      </div>
      <div class="${isScroll ? "ctx-scroll" : ""}">${stepSvg}</div>
    </div>

    <div class="ctx-tl-bottom">
      ${pinned ? pinnedDetail(pinned, pricing, prevPinned) : ""}
      <div class="ctx-card">
        <h4>第 ${ctxSelectedTurn} 轮请求清单 <span class="muted">进度条=新读取+输出${stepCapInfo.isCapped ? "（已封顶）" : ""}</span></h4>
        <div class="ctx-step-list" id="ctx-step-list">
          <div class="ctx-step-head">
            <span>步骤</span>
            <span>有效消耗</span>
            <span class="ctx-step-head__nums">提示词 / 输出</span>
            <span class="ctx-step-head__hit">命中率</span>
            <span class="ctx-step-head__dur">耗时</span>
          </div>
          ${rowsHtml}
        </div>
      </div>
    </div>
  </div>`;

  body.querySelectorAll("[data-tl-mode]").forEach((b) => b.addEventListener("click", () => { ctxTlMode = b.dataset.tlMode; renderCtxTab(); }));
  body.querySelectorAll("[data-tl-fit]").forEach((b) => b.addEventListener("click", () => { ctxTlFit = b.dataset.tlFit; renderCtxTab(); }));
  body.querySelectorAll("[data-tl-turn]").forEach((el) => el.addEventListener("click", () => {
    const t = Number(el.dataset.tlTurn);
    if (t === ctxSelectedTurn) return;
    ctxSelectedTurn = t;
    ctxSelectedStepIdx = null;
    renderCtxTab();
  }));
  const onSelectStep = (idx) => { ctxSelectedStepIdx = idx; renderCtxTab(); };
  body.querySelectorAll("[data-tl-step]").forEach((el) => el.addEventListener("click", () => onSelectStep(Number(el.dataset.tlStep))));
  body.querySelectorAll("[data-tl-row]").forEach((el) => el.addEventListener("click", () => onSelectStep(Number(el.dataset.tlRow))));
}

function pinnedDetail(r, pricing, prev) {
  const p = Number(r.prompt_tokens || 0);
  const reused = Math.min(p, Number(r.reused || 0));
  const fresh = p - reused;
  const o = Number(r.output_tokens || 0);
  const hitRate = fmtHitRate(reused, p);
  const tps = Number(r.model_ms || 0) > 0 && o > 0 ? (o / (Number(r.model_ms) / 1000)).toFixed(1) : null;
  let diffHtml = "";
  if (prev) {
    const dp = p - Number(prev.prompt_tokens || 0);
    diffHtml = `<span class="ctx-diff ${dp >= 0 ? "ctx-diff--up" : "ctx-diff--down"}">较上步 ${dp >= 0 ? "+" : ""}${fmtTokens(dp)}</span>`;
  }
  const denom = Math.max(1, p + o);
  const titleLbl = `步骤 #${r.seq ?? r.step} · 第 ${r.turn} 轮（本轮第 ${r.turn_step ?? r.step} 步）`;
  return `<div class="ctx-card">
    <h4><span>${esc(titleLbl)}</span>${diffHtml}</h4>
    <div class="muted" style="font-size:11.5px;margin:-4px 0 10px;">${esc(r.model || "未知模型")} · ${esc(fmtTimeShort(r.ts))}</div>
    <div class="ctx-pinned-metrics">
      <div class="ctx-metric-mini"><span>提示词（实际）</span><strong>${fmtTokens(p)}</strong></div>
      <div class="ctx-metric-mini"><span>模型输出</span><strong>${fmtTokens(o)}${tps ? ` <small class="muted" style="font-weight:500;">${tps} 词元/秒</small>` : ""}</strong></div>
      <div class="ctx-metric-mini"><span>缓存命中率</span><strong>${hitRate}%</strong></div>
      <div class="ctx-metric-mini"><span>耗时 / 预估费用</span><strong>${fmtDurShort(r.model_ms)} · ¥${costOf(r, pricing).toFixed(3)}</strong></div>
    </div>
    <div class="ctx-detail-bar"><span style="width:52px;" class="muted">已复用</span><div class="ctx-detail-bar__track"><div class="ctx-detail-bar__fill" style="width:${((reused / denom) * 100).toFixed(1)}%;background:${TL_COLORS.reused};"></div></div><strong style="width:52px;text-align:right;font-variant-numeric:tabular-nums;">${fmtTokens(reused)}</strong></div>
    <div class="ctx-detail-bar"><span style="width:52px;" class="muted">新读取</span><div class="ctx-detail-bar__track"><div class="ctx-detail-bar__fill" style="width:${((fresh / denom) * 100).toFixed(1)}%;background:${TL_COLORS.fresh};"></div></div><strong style="width:52px;text-align:right;font-variant-numeric:tabular-nums;">${fmtTokens(fresh)}</strong></div>
    <div class="ctx-detail-bar"><span style="width:52px;" class="muted">输出</span><div class="ctx-detail-bar__track"><div class="ctx-detail-bar__fill" style="width:${((o / denom) * 100).toFixed(1)}%;background:${TL_COLORS.out};"></div></div><strong style="width:52px;text-align:right;font-variant-numeric:tabular-nums;">${fmtTokens(o)}</strong></div>
  </div>`;
}

// ---- 内容浏览（原「浏览器」，工具定义增加中文说明与参数表） ----

function renderBrowser(body, d) {
  const cats = d.browser?.categories || [];
  const q = ctxBrowserQuery.trim().toLowerCase();
  const totalCatTok = cats.reduce((a, c) => a + Number(c.tokens || 0), 0);

  let html = `<div class="ctx-inner"><div class="ctx-toolbar">
    <input class="ctx-search" id="ctx-browser-search" type="search" placeholder="筛选内容、工具名、中文说明或消息…" value="${esc(ctxBrowserQuery)}">
    <div class="ctx-pills" id="ctx-kind-pills">
      <button data-kind="" class="${ctxAssistantKind === "" ? "is-active" : ""}">全部回复</button>
      <button data-kind="thinking" class="${ctxAssistantKind === "thinking" ? "is-active" : ""}">思考过程</button>
      <button data-kind="tools" class="${ctxAssistantKind === "tools" ? "is-active" : ""}">工具调用</button>
      <button data-kind="answer" class="${ctxAssistantKind === "answer" ? "is-active" : ""}">最终回答</button>
    </div>
  </div>`;

  let renderedCount = 0;
  for (const c of cats) {
    const meta = CAT_META[c.cat] || { label: c.label, color: "#64748b" };
    let items = c.items || [];
    if (q) {
      items = items.filter((it) => {
        const hay = JSON.stringify(it).toLowerCase();
        if (hay.includes(q)) return true;
        if (it.schema || it.tool) {
          const desc = getToolShortDesc(it.name || it.tool).toLowerCase();
          if (desc.includes(q)) return true;
        }
        return false;
      });
    }
    if (ctxAssistantKind && c.cat === "assistant_answers") items = items.filter((it) => it.kind === ctxAssistantKind);
    if (q && !items.length) continue;
    items = [...items].sort((a, b) => (b.tokens || 0) - (a.tokens || 0));
    const share = totalCatTok > 0 ? ((Number(c.tokens || 0) / totalCatTok) * 100).toFixed(1) : "0.0";
    const isOpen = q ? true : ctxOpenCats.has(c.cat);
    renderedCount += 1;

    html += `<div class="ctx-card ctx-cat${isOpen ? " is-open" : ""}" data-cat="${esc(c.cat)}">
      <button class="ctx-cat__head" type="button" aria-expanded="${isOpen}">
        <span class="ctx-dot" style="background:${meta.color};"></span>
        <strong>${esc(meta.label)}</strong>
        <span class="muted">${items.length} 项</span>
        <span class="ctx-cat__meta">
          <span class="ctx-cat__pct">${share}%</span>
          <span class="ctx-cat__tok">${esc(fmtTokens(c.tokens))}</span>
          <span class="ctx-caret">${uiIcon("chevronDown", "ui-ico--xs")}</span>
        </span>
      </button>
      <div class="ctx-cat__bar"><span style="width:${share}%;background:${meta.color};"></span></div>
      <div class="ctx-cat__items"${isOpen ? "" : " hidden"}>
        ${items.map((it) => browserItem(it)).join("") || '<div class="muted" style="padding:12px;">无匹配项</div>'}
      </div>
    </div>`;
  }
  if (!renderedCount) html += `<div class="ctx-card"><div class="muted" style="padding:18px;text-align:center;">暂无匹配的上下文内容</div></div>`;
  html += `</div>`;
  body.innerHTML = html;

  body.querySelectorAll(".ctx-cat__head").forEach((h) => h.addEventListener("click", () => {
    const card = h.closest(".ctx-cat");
    const cat = card?.dataset.cat;
    const itemsEl = card?.querySelector(".ctx-cat__items");
    if (!itemsEl) return;
    const nextOpen = itemsEl.hidden;
    itemsEl.hidden = !nextOpen;
    card.classList.toggle("is-open", nextOpen);
    h.setAttribute("aria-expanded", String(nextOpen));
    if (cat) {
      if (nextOpen) ctxOpenCats.add(cat);
      else ctxOpenCats.delete(cat);
    }
  }));
  const search = $("ctx-browser-search");
  if (search) search.addEventListener("input", (e) => {
    ctxBrowserQuery = e.target.value;
    renderCtxTab();
    const s = $("ctx-browser-search");
    if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
  });
  body.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => { ctxAssistantKind = b.dataset.kind; renderCtxTab(); }));
}

function browserItem(it) {
  // 工具定义：展示分类徽标 + 中文介绍 + 工具标识 + Token 徽章（告别裸 JSON 预览）
  if (it.schema) {
    const info = extractToolInfo(it.name, it.preview);
    return `<div class="ctx-item" data-item="${esc(JSON.stringify(it))}">
      <div class="ctx-item__row">
        <span class="ctx-chip${info.cls ? ` ctx-chip--${esc(info.cls)}` : ""}">${esc(info.cat)}</span>
        <span class="ctx-item__code">${esc(it.name || "?")}</span>
        <span class="ctx-item__tok">${esc(fmtTokens(it.tokens || 0))} tok</span>
      </div>
      <div class="ctx-item__desc">${esc(info.desc)}</div>
      <div class="ctx-item__full" hidden></div>
    </div>`;
  }

  const kindMap = { thinking: "思考过程", tools: "工具调用", answer: "最终回答" };
  const roleName = it.role === "assistant"
    ? (kindMap[it.kind] || "助手回复")
    : it.role === "user" ? "用户消息"
    : it.role === "system" ? "系统提示"
    : it.role === "tool" ? (it.tool || "工具结果")
    : (it.name || it.role || "消息");
  const toolDesc = it.role === "tool" && it.tool ? getToolShortDesc(it.tool) : "";
  const preview = (it.preview || "").replace(/\s+/g, " ").slice(0, 150);
  const kindChip = it.kind && kindMap[it.kind] ? `<span class="ctx-chip">${esc(kindMap[it.kind])}</span>` : "";

  return `<div class="ctx-item" data-item="${esc(JSON.stringify(it))}">
    <div class="ctx-item__row">
      ${it.idx != null ? `<span class="muted">#${esc(String(it.idx))}</span>` : ""}
      <span class="ctx-item__name">${esc(roleName)}</span>
      ${kindChip}
      ${toolDesc ? `<span class="muted" style="font-size:11.5px;">· ${esc(toolDesc)}</span>` : ""}
      <span class="ctx-item__tok">${esc(fmtTokens(it.tokens || 0))} tok</span>
    </div>
    <div class="ctx-item__preview">${esc(preview)}${it.truncated ? "…" : ""}</div>
    <div class="ctx-item__full" hidden></div>
  </div>`;
}

// ---- 事件 ----

function renderEvents(body, d) {
  const reqs = d.requests || [];
  const evs = [];
  for (const e of d.other_events || []) evs.push(e);
  for (let i = 1; i < reqs.length; i++) {
    if (reqs[i].model && reqs[i - 1].model && reqs[i].model !== reqs[i - 1].model) {
      evs.push({ kind: "model_switch", ts: reqs[i].ts, from: reqs[i - 1].model, to: reqs[i].model, step: reqs[i].step });
    }
  }
  if (reqs.length) {
    const longest = reqs.reduce((a, b) => (Number(b.model_ms || 0) > Number(a.model_ms || 0) ? b : a));
    evs.push({ kind: "longest", ts: longest.ts, step: longest.step, model_ms: longest.model_ms });
    let mostAdd = reqs[0];
    let bestDelta = Number(reqs[0].prompt_tokens || 0);
    for (let i = 1; i < reqs.length; i++) {
      const dd = Number(reqs[i].prompt_tokens || 0) - Number(reqs[i - 1].prompt_tokens || 0);
      if (dd > bestDelta) { bestDelta = dd; mostAdd = reqs[i]; }
    }
    evs.push({ kind: "most_added", ts: mostAdd.ts, step: mostAdd.step, delta: bestDelta });
  }
  evs.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  const filters = [["all", "全部"], ["compact", "压缩"], ["inject", "注入"], ["model_switch", "模型切换"]];
  const shown = ctxEventFilter === "all" ? evs : evs.filter((e) => e.kind === ctxEventFilter);
  const icons = {
    compact: uiIcon("compact", "ui-ico--xs"),
    inject: uiIcon("inject", "ui-ico--xs"),
    model_switch: uiIcon("shuffle", "ui-ico--xs"),
    longest: uiIcon("timer", "ui-ico--xs"),
    most_added: uiIcon("trending", "ui-ico--xs"),
  };
  const typeMeta = {
    compact: ["压缩", "#8b5cf6"],
    inject: ["注入", "#0ea5e9"],
    model_switch: ["模型切换", "#d97706"],
    longest: ["最长步骤", "#6366f1"],
    most_added: ["新增最多", "#10b981"],
  };
  body.innerHTML = `<div class="ctx-inner">
    <div class="ctx-toolbar">
      <div class="ctx-pills">${filters.map(([k, l]) => `<button data-evf="${k}" class="${ctxEventFilter === k ? "is-active" : ""}">${l}</button>`).join("")}</div>
      <span class="muted">共 ${shown.length} 条记录 · 点击关联步骤的事件可跳转至时间线</span>
    </div>
    <div class="ctx-card">${shown.length ? shown.map((e) => {
      const tm = typeMeta[e.kind];
      const hasStep = e.step != null;
      return `<div class="ctx-event${hasStep ? " is-clickable" : ""}"${hasStep ? ` data-jump-step="${esc(String(e.step))}"` : ""}>
        <span class="ctx-event__ico" style="${tm ? `color:${tm[1]};` : ""}">${icons[e.kind] || "•"}</span>
        <div class="ctx-event__body">
          <div>${tm ? `<span class="ctx-chip" style="background:${tm[1]}1f;color:${tm[1]};margin-right:6px;">${esc(tm[0])}</span>` : ""}${esc(eventText(e))}</div>
          <div class="ctx-event__meta">${esc(fmtTs(e.ts))}${hasStep ? ` · 步骤 #${esc(String(e.step))}` : ""}</div>
        </div>
        ${hasStep ? `<span class="ctx-event__jump">定位 →</span>` : ""}
      </div>`;
    }).join("") : '<div class="muted" style="padding:18px;text-align:center;">暂无事件记录</div>'}</div>
  </div>`;

  body.querySelectorAll("[data-evf]").forEach((b) => b.addEventListener("click", () => { ctxEventFilter = b.dataset.evf; renderCtxTab(); }));
  body.querySelectorAll("[data-jump-step]").forEach((row) => row.addEventListener("click", () => {
    const stepNo = Number(row.dataset.jumpStep);
    const reqIdx = (ctxData?.requests || []).findIndex((r) => Number(r.step) === stepNo);
    ctxTab = "timeline";
    ctxTlGran = "step";
    ctxTlRange = "all";
    ctxPinned = reqIdx >= 0 ? reqIdx : null;
    document.querySelectorAll("[data-ctxtab]").forEach((x) => x.classList.toggle("is-active", x.dataset.ctxtab === "timeline"));
    renderCtxTab();
  }));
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
  body.innerHTML = `<div class="ctx-inner">
    <div class="ctx-toolbar">
      <div class="ctx-pills">${filters.map(([k, l]) => `<button data-ff="${k}" class="${ctxFileFilter === k ? "is-active" : ""}">${l}</button>`).join("")}</div>
      <span class="muted">${shown.length} 个文件 · ${files.reduce((a, f) => a + (f.ops_count || 0), 0)} 次操作</span>
    </div>
    <div class="ctx-card">${shown.length ? shown.map((f, i) => {
      const km = FILE_KIND_META[f.kind] || { label: f.kind, cls: "" };
      const leaf = f.path.split(/[\\/]/).pop();
      return `<div class="ctx-file" data-fi="${i}">
        <div class="ctx-file__row">
          <span class="ctx-chip${km.cls ? ` ctx-chip--${km.cls}` : ""}">${esc(km.label)}</span>
          <strong title="${esc(f.path)}">${esc(leaf)}</strong>
          <span class="ctx-file__path" title="${esc(f.path)}">${esc(f.path)}</span>
          <span class="muted" style="flex:none;">${f.ops_count} 次</span>
          <span class="ctx-caret">${uiIcon("chevronDown", "ui-ico--xs")}</span>
        </div>
        <div class="ctx-file__ops" hidden>
          ${(f.ops || []).map((op) => {
            const desc = getToolShortDesc(op.tool);
            return `<div class="ctx-op">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span class="ctx-chip ${op.ok ? "ok" : "err"}">${op.ok ? "成功" : "失败"}</span>
                <code style="font-family:var(--st-mono);font-size:11.5px;font-weight:600;">${esc(op.tool)}</code>
                ${desc ? `<span class="muted" style="font-size:11.5px;">${esc(desc)}</span>` : ""}
                <span class="muted" style="margin-left:auto;font-size:11px;">${esc(fmtDur(op.duration_ms))}</span>
              </div>
              ${op.args_preview ? `<div class="ctx-op__args">${esc(op.args_preview)}</div>` : ""}
            </div>`;
          }).join("")}
        </div>
      </div>`;
    }).join("") : '<div class="muted" style="padding:18px;text-align:center;">暂无文件操作记录</div>'}</div>
  </div>`;
  body.querySelectorAll("[data-ff]").forEach((b) => b.addEventListener("click", () => { ctxFileFilter = b.dataset.ff; renderCtxTab(); }));
  body.querySelectorAll(".ctx-file__row").forEach((row) => row.addEventListener("click", () => {
    const ops = row.parentElement.querySelector(".ctx-file__ops");
    if (!ops) return;
    ops.hidden = !ops.hidden;
    const chev = row.querySelector(".ctx-caret");
    if (chev) chev.style.transform = ops.hidden ? "" : "rotate(180deg)";
  }));
}

// ---- 命令执行 ----

function renderCommands(body, d) {
  const cmds = d.commands || [];
  body.innerHTML = `<div class="ctx-inner">
    <div class="ctx-card">${cmds.length ? cmds.map((c) => {
      const desc = getToolShortDesc(c.tool);
      return `<div class="ctx-cmd">
        <div class="ctx-cmd__head">
          <span class="ctx-chip ${c.ok ? "ok" : "err"}">${c.ok ? "成功" : "失败"}</span>
          <strong style="font-family:var(--st-mono);font-size:12.5px;">${esc(c.program || c.tool)}</strong>
          ${desc ? `<span class="muted" style="font-size:11.5px;">${esc(desc)}</span>` : ""}
          <span class="muted" style="margin-left:auto;font-size:11.5px;font-variant-numeric:tabular-nums;">${esc(fmtDur(c.duration_ms))} · ${esc(fmtTs(c.ts))}</span>
        </div>
        ${c.args_preview ? `<div class="ctx-op__args">${esc(c.args_preview)}</div>` : ""}
      </div>`;
    }).join("") : '<div class="muted" style="padding:18px;text-align:center;">暂无命令执行记录</div>'}</div>
  </div>`;
}

// ---- 洞察（跨会话，嵌入概览首页） ----

function renderInsightsSection(sec) {
  const ins = ctxInsights;
  const pricing = ctxPricing();
  const byDay = ins.by_day || [];
  const existingConvIds = new Set(appState.conversations.map((c) => String(c.id)));
  const sessions = (ins.sessions || []).filter((s) => existingConvIds.has(String(s.conv || "")));

  // 每日柱状图（响应式 + 网格线 + 靛蓝配色）
  const maxTok = Math.max(1, ...byDay.map((d2) => Number(d2.prompt_tokens || 0) + Number(d2.output_tokens || 0)));
  const chartW = Math.max(360, byDay.length * 48 + 46);
  const slot = (chartW - 52) / Math.max(1, byDay.length);
  const bw = Math.min(28, Math.max(8, slot * 0.58));
  const barsSvg = byDay.length
    ? `<svg class="ctx-chart" viewBox="0 0 ${chartW} 152" preserveAspectRatio="xMidYMid meet" style="width:100%;height:auto;max-height:170px;">
      ${[0, 0.5, 1].map((f) => {
        const y = 122 - f * 102;
        return `<line class="${f === 0 ? "ctx-tl-axis" : "ctx-tl-grid"}" x1="42" y1="${y}" x2="${chartW - 10}" y2="${y}"/>
          <text class="ctx-tl-label" x="36" y="${y + 3.5}" text-anchor="end">${esc(fmtTokens(maxTok * f))}</text>`;
      }).join("")}
      ${byDay.map((d2, i) => {
        const cx = 42 + slot * i + slot / 2;
        const tot = Number(d2.prompt_tokens || 0) + Number(d2.output_tokens || 0);
        const h = Math.max(tot > 0 ? 2 : 0, (tot / maxTok) * 102);
        const hr = (Math.min(tot, Number(d2.reused || 0)) / maxTok) * 102;
        return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${(122 - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${TL_COLORS.fresh}" opacity="0.88"><title>${esc(`${d2.day}: ${fmtTokens(tot)} 词元 · ${d2.requests} 请求`)}</title></rect>
          ${hr > 0 ? `<rect x="${(cx - bw / 2).toFixed(1)}" y="${(122 - hr).toFixed(1)}" width="${bw.toFixed(1)}" height="${hr.toFixed(1)}" rx="2" fill="${TL_COLORS.reused}" opacity="0.9"><title>${esc(`已复用 ${fmtTokens(Number(d2.reused || 0))}`)}</title></rect>` : ""}
          <text class="ctx-tl-label" x="${cx.toFixed(1)}" y="138" text-anchor="middle">${esc(d2.day.slice(5))}</text>`;
      }).join("")}
    </svg>`
    : '<div class="muted" style="padding:20px 0;text-align:center;">暂无每日用量记录</div>';

  // 热力图（靛蓝渐变 + 小时标尺）
  const heat = ins.heat || [];
  const heatDays = [...new Set(heat.map((h) => h[0]))].sort();
  const maxHeat = Math.max(1, ...heat.flatMap((h) => h[1]));
  const heatHtml = heatDays.length
    ? `<div class="ctx-heat">${heatDays
        .map((day) => {
          const row = heat.find((h) => h[0] === day);
          const cells = row[1].map((v, hh) => {
            const bg = v === 0 ? "var(--st-surface-2)" : `rgba(99,102,241,${(0.18 + 0.82 * (v / maxHeat)).toFixed(2)})`;
            return `<span class="ctx-heat-cell" style="background:${bg};" title="${esc(`${day} ${hh}:00 · ${v} 请求`)}"></span>`;
          }).join("");
          return `<div class="ctx-heat-row"><span class="ctx-heat-label">${esc(day.slice(5))}</span>${cells}</div>`;
        })
        .join("")}
        <div class="ctx-heat-hours">${Array.from({ length: 24 }, (_, h) => `<span>${h === 0 || h === 6 || h === 12 || h === 18 || h === 23 ? h : ""}</span>`).join("")}</div>
      </div>`
    : '<div class="muted">暂无数据</div>';

  // 组成环形图
  const comp = (ins.comp || []).map(([cat, tok]) => ({ cat, tok, ...(CAT_META[cat] || { label: cat, color: "#64748b" }) }));
  const compTotal = comp.reduce((a, p) => a + p.tok, 0);

  const q = ctxSessQuery.trim().toLowerCase();
  const shownSessions = q
    ? sessions.filter((s) => `${convTitleOf(s.conv)} ${s.conv || ""} ${s.model || ""}`.toLowerCase().includes(q))
    : sessions;

  sec.innerHTML = `
    <div class="ctx-toolbar" style="margin-bottom:10px;">
      <div class="ctx-pills">
        <button data-range="1" class="${ctxInsightRange === 1 ? "is-active" : ""}">今天</button>
        <button data-range="7" class="${ctxInsightRange === 7 ? "is-active" : ""}">7 天</button>
        <button data-range="30" class="${ctxInsightRange === 30 ? "is-active" : ""}">30 天</button>
      </div>
      <input class="ctx-search" id="ctx-sess-search" type="search" placeholder="筛选会话标题或模型…" value="${esc(ctxSessQuery)}">
      <div class="ctx-price-group">
        <span>定价（¥/M）：输入</span><input class="ctx-price" data-price="inMiss" type="number" step="0.1" value="${pricing.inMiss}">
        <span>缓存</span><input class="ctx-price" data-price="inHit" type="number" step="0.01" value="${pricing.inHit}">
        <span>输出</span><input class="ctx-price" data-price="out" type="number" step="0.1" value="${pricing.out}">
      </div>
    </div>
    <div class="ctx-grid-2" style="margin-bottom:12px;">
      <div class="ctx-card">
        <h4>每日词元与请求 <span class="muted">靛蓝=总量 · 灰蓝=已复用</span></h4>
        ${barsSvg}
      </div>
      <div class="ctx-card">
        <h4>组成汇总 <span class="muted">各会话最新上下文</span></h4>
        <div class="ctx-donut-wrap">
          ${donutSvg(comp, Math.max(1, compTotal), fmtTokens(compTotal), "总词元")}
          <div class="ctx-legend" style="flex:1;margin-top:0;">${comp.map((p) => legendRow(p, Math.max(1, compTotal))).join("") || '<div class="muted">暂无数据</div>'}</div>
        </div>
      </div>
    </div>
    <div class="ctx-card" style="margin-bottom:12px;">
      <h4>活动热力图 <span class="muted">请求数 / 小时</span></h4>
      ${heatHtml}
    </div>
    <div class="ctx-sec-head ctx-sec-head--spaced"><span>会话（${shownSessions.length}）</span><span class="ctx-sec-head__sub">点击卡片跳转到对应会话</span></div>
    <div class="ctx-sessions" style="margin-top:10px;">${shownSessions
      .sort((a, b) => Number(b.last_ts || 0) - Number(a.last_ts || 0))
      .map((s) => {
        const sc = ((Number(s.prompt_tokens || 0) - Number(s.reused || 0)) * pricing.inMiss + Number(s.reused || 0) * pricing.inHit + Number(s.output_tokens || 0) * pricing.out) / 1e6;
        const isCur = s.conv === ctxData?.conv;
        const title = convTitleOf(s.conv);
        return `<div class="ctx-session${isCur ? " ctx-session--cur" : ""}" data-sess="${esc(s.conv)}" title="点击跳转到该会话">
          <div class="ctx-session__top"><strong>${esc(title)}</strong>${isCur ? '<span class="ctx-session__badge">当前</span>' : ""}</div>
          <span class="muted" style="font-size:11.5px;">${esc(s.model || "未知模型")}</span>
          <div class="muted" style="font-size:11.5px;font-variant-numeric:tabular-nums;">${s.requests} 请求 · ${s.turns} 轮 · ${fmtTokens(Number(s.prompt_tokens || 0) + Number(s.output_tokens || 0))} tok · ¥${sc.toFixed(2)}</div>
          <div class="muted" style="font-size:11px;">最近活动 ${esc(fmtTs(s.last_ts))}</div>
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
        <div class="ctx-kpi ctx-kpi--accent"><span class="ctx-kpi__val">${fmtTokens(usedTok)}</span><span class="ctx-kpi__label">已用上下文</span></div>
        <div class="ctx-kpi"><span class="ctx-kpi__val">${((usedTok / maxCtx) * 100).toFixed(1)}%</span><span class="ctx-kpi__label">占用率</span></div>
        <div class="ctx-kpi"><span class="ctx-kpi__val">${d.stats?.turns ?? 0} 轮 / ${d.stats?.steps ?? 0} 步</span><span class="ctx-kpi__label">进度</span></div>
        <div class="ctx-kpi"><span class="ctx-kpi__val">¥${cost.toFixed(2)}</span><span class="ctx-kpi__label">预估成本</span></div>
      </div>
      ${stackBar(pairs, usedTok, "tok")}
      <div class="ctx-legend" style="margin-top:8px;">${pairs.map((p) => legendRow(p, usedTok)).join("")}</div>
      <div class="muted" style="margin-top:10px;">最近请求：${reqs.length ? `${fmtTokens(reqs[reqs.length - 1].prompt_tokens)} 提示词 / ${fmtTokens(reqs[reqs.length - 1].output_tokens)} 输出 · ${esc(reqs[reqs.length - 1].model || "")}` : "暂无"}</div>`;
  } catch (e) {
    body.innerHTML = `<div class="muted" style="padding:16px;">加载失败：${esc(String(e))}</div>`;
  }
}

// ---- 初始化 ----

export function initContextModule() {
  document.querySelectorAll("[data-ctxtab]").forEach((b) => b.addEventListener("click", () => {
    ctxTab = b.dataset.ctxtab;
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
  setInterval(() => {
    if (document.hidden) return;
    if (appState.activeTab === "context" || ($("ctx-cmd-modal") && !$("ctx-cmd-modal").hidden)) {
      syncConv().catch(() => {});
    }
  }, 4000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && appState.activeTab === "context") {
      refreshContextView().catch(() => {});
    }
  });

  // 内容浏览条目点击展开（事件委托）
  $("ctx-body")?.addEventListener("click", (e) => {
    // 防止点击展开区内部的 <details> / 选择文本时误收起
    if (e.target.closest(".ctx-item__full")) return;
    const item = e.target.closest(".ctx-item");
    if (!item) return;
    const full = item.querySelector(".ctx-item__full");
    if (!full) return;
    if (!full.hidden) { full.hidden = true; return; }
    full.hidden = false;
    if (!full.dataset.loaded) {
      let it = {};
      try { it = JSON.parse(item.dataset.item || "{}"); } catch { /* 忽略 */ }
      if (it.schema) {
        const info = extractToolInfo(it.name, it.preview);
        let pretty = it.preview || "";
        try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch { /* 保持原样 */ }
        const paramHtml = info.params.length
          ? `<div class="ctx-param-list">${info.params.map((pm) => `<div class="ctx-param-row"><code>${esc(pm.name)}${pm.req ? "*" : ""}</code><span class="ctx-param-type">${esc(pm.type)}</span><span>${esc(pm.desc || "-")}</span></div>`).join("")}</div>`
          : "";
        full.innerHTML = `${info.rawDesc && info.rawDesc !== info.desc ? `<div class="muted" style="margin-bottom:8px;font-size:11.5px;">英文原说明：${esc(info.rawDesc)}</div>` : ""}
          ${paramHtml}
          <details class="ctx-raw-toggle"${info.params.length ? "" : " open"}><summary>查看原始 Schema JSON${it.truncated ? "（已截断）" : ""}</summary><pre class="ctx-code">${esc(pretty)}</pre></details>`;
      } else {
        const content = it.reasoning ? `[推理]\n${it.reasoning}\n\n[回复]\n${it.preview || ""}` : it.preview || "";
        const calls = it.calls?.length ? `\n\n[工具调用]\n${it.calls.map((cl) => `${cl.name}(${cl.arguments})`).join("\n")}` : "";
        full.innerHTML = `<div class="ctx-md">${renderMarkdown(content + calls)}</div>`;
      }
      full.dataset.loaded = "1";
    }
  });
}
