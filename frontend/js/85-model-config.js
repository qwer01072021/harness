// Personal Harness — model config editor: 5 tabs, live summary, smart env switches, raw JSON editor
import { $, appState, esc, invoke, patchState, runRefresh, stripWinPrefix, toast } from "./00-core.js";
import { applyConfigToForm, renderProfileSelect, updateWorkdirUI } from "./50-configs-prompt.js";
import { loadWorkspaceFiles } from "./70-workspace.js";

const PKEY_STORAGE = "ph.cfgShowPkeys";
let activeCfgTab = "core";

export function optFloat(id) {
  const raw = $(id)?.value?.trim() || "";
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function optInt(id) {
  const raw = $(id)?.value?.trim() || "";
  if (!raw) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

// Known environment variables: type "bool" renders as a clean Switch card, "num" as compact input card
export const ENV_META = {
  STRATA_ARENA_PIN_GIB: { label: "锁页专家池上限 (GiB)", type: "num", def: "12" },
  STRATA_PARTIAL_PIN_GIB: { label: "部分锁页专家池上限 (GiB)", type: "num", def: "12" },
  STRATA_RESIDENT_HEADROOM_GIB: { label: "系统空闲内存安全边界 (GiB)", type: "num", def: "1" },
  STRATA_RAM_KEEP_GIB: { label: "常驻 RAM 保留额度 (GiB)", type: "num", def: "0" },
  STRATA_KV_GROW_FLOOR: { label: "弹性 KV 最低保留余量", type: "num", def: "0" },
  STRATA_PREFILL_CPU_SHARE: { label: "Prefill CPU 分担比例", type: "num", def: "0" },
  STRATA_ROUTE_TAIL_SKIP: { label: "尾部路由跳过阈值", type: "num", def: "0" },
  STRATA_GRAPH_PRIO: { label: "GPU 计算图流优先级", type: "bool", def: "1" },
  STRATA_KQP_CUDA: { label: "KQP CUDA 量化内核", type: "bool", def: "0" },
  STRATA_KQP_PARALLEL: { label: "KQP 并行计算", type: "bool", def: "0" },
  STRATA_KQ_VNNI: { label: "CPU VNNI 量化加速", type: "bool", def: "1" },
  STRATA_KV_GROW: { label: "环境变量弹性 KV 借槽", type: "bool", def: "0" },
  STRATA_PARTIAL_PIN: { label: "部分锁页专家池", type: "bool", def: "1" },
  STRATA_PREFILL_WARM: { label: "预填充前预热专家页", type: "bool", def: "0" },
  STRATA_EXPDEC: { label: "专家快速融合解压内核", type: "bool", def: "1" },
  STRATA_KVA: { label: "Qwen 长提示词加速", type: "bool", def: "1" },
  STRATA_ROUTE_PRIOR: { label: "小显存驻留优先路由偏置", type: "bool", def: "0" },
  STRATA_POLY_MIRROR: { label: "PolyStrata 显存镜像", type: "bool", def: "0" },
  STRATA_FATTN: { label: "PolyStrata 融合注意力", type: "bool", def: "1" },
  STRATA_FDEC: { label: "PolyStrata 融合解压", type: "bool", def: "1" },
  KVMEM_POLY_STORAGE_METRICS: { label: "上报 KVMem 存储指标", type: "bool", def: "0" },
  KVMEM_POLY_SESSION_METRICS: { label: "上报 KVMem 会话指标", type: "bool", def: "0" },
};

export const ENV_HINTS = Object.fromEntries(
  Object.entries(ENV_META).map(([k, v]) => [k, v.label])
);

function populateEnvPresetSelect(existingKeys = new Set()) {
  const sel = $("k-env-preset-sel");
  if (!sel) return;
  const opts = [`<option value="">快速添加常见变量…</option>`];
  Object.entries(ENV_META).forEach(([k, meta]) => {
    if (existingKeys.has(k)) return;
    opts.push(`<option value="${esc(k)}">${esc(meta.label)} (${esc(k)})</option>`);
  });
  sel.innerHTML = opts.join("");
}

function makeEnvCard(key = "", val = "") {
  const meta = ENV_META[key];
  const isBoolVal = val === "0" || val === "1" || val === "";
  if (meta && meta.type === "bool" && isBoolVal) {
    const card = document.createElement("div");
    card.className = "cfg-switch-card cfg-env-card";
    card.dataset.envKind = "bool";
    card.dataset.envKey = key;
    const checked = val === "1";
    card.innerHTML = `
      <div class="cfg-switch-card__info">
        <div class="cfg-switch-card__title">${esc(meta.label)} <code class="cfg-pkey">${esc(key)}</code></div>
      </div>
      <div class="row-gap-xs">
        <button class="env-del-btn" data-env="del" type="button" title="移除 ${esc(key)}">×</button>
        <label class="ui-switch">
          <input type="checkbox" data-env="bool" ${checked ? "checked" : ""}>
          <span class="ui-switch__track"></span>
        </label>
      </div>`;
    card.querySelector('[data-env="del"]').addEventListener("click", () => {
      card.remove();
      syncEnvPresetDropdown();
    });
    return { kind: "bool", el: card };
  }
  if (meta && meta.type === "num") {
    const card = document.createElement("div");
    card.className = "cfg-env-num-card cfg-env-card";
    card.dataset.envKind = "num";
    card.dataset.envKey = key;
    card.innerHTML = `
      <div class="cfg-env-num-head">
        <span class="cfg-env-num-label">${esc(meta.label)} <code class="cfg-pkey">${esc(key)}</code></span>
        <button class="env-del-btn" data-env="del" type="button" title="移除 ${esc(key)}">×</button>
      </div>
      <input class="st-input st-input--sm" data-env="val" type="text" value="${esc(val)}" placeholder="${esc(meta.def)}">`;
    card.querySelector('[data-env="del"]').addEventListener("click", () => {
      card.remove();
      syncEnvPresetDropdown();
    });
    return { kind: "num", el: card };
  }
  const row = document.createElement("div");
  row.className = "cfg-env-row cfg-env-card";
  row.dataset.envKind = "custom";
  row.innerHTML = `
    <input class="st-input st-input--sm" data-env="key" type="text" value="${esc(key)}" placeholder="变量名（如 STRATA_KVA）">
    <input class="st-input st-input--sm" data-env="val" type="text" value="${esc(val)}" placeholder="值（如 1 / 0 / 12）">
    <button class="env-del-btn" data-env="del" type="button" title="移除">×</button>`;
  row.querySelector('[data-env="del"]').addEventListener("click", () => {
    row.remove();
    syncEnvPresetDropdown();
  });
  return { kind: "custom", el: row };
}

function ensureEnvSections() {
  const list = $("k-env-list");
  if (!list) return {};
  let boolGrid = list.querySelector("[data-env-sec='bool']");
  let numGrid = list.querySelector("[data-env-sec='num']");
  let customBox = list.querySelector("[data-env-sec='custom']");
  if (!boolGrid || !numGrid || !customBox) {
    list.innerHTML = `
      <div class="cfg-env-sec" data-env-sec-wrap="bool" hidden>
        <div class="cfg-env-sec__title">加速与行为开关</div>
        <div class="cfg-switch-grid" data-env-sec="bool"></div>
      </div>
      <div class="cfg-env-sec" data-env-sec-wrap="num" hidden>
        <div class="cfg-env-sec__title">数值与内存边界</div>
        <div class="cfg-env-num-grid" data-env-sec="num"></div>
      </div>
      <div class="cfg-env-sec" data-env-sec-wrap="custom" hidden>
        <div class="cfg-env-sec__title">自定义环境变量</div>
        <div class="cfg-env-custom-list" data-env-sec="custom"></div>
      </div>
      <div class="muted cfg-env-empty" data-env-empty hidden>当前配置文件未写入环境变量，可使用右上角下拉菜单或「+ 添加环境变量」新增。</div>`;
    boolGrid = list.querySelector("[data-env-sec='bool']");
    numGrid = list.querySelector("[data-env-sec='num']");
    customBox = list.querySelector("[data-env-sec='custom']");
  }
  return {
    list,
    boolGrid,
    numGrid,
    customBox,
    boolWrap: list.querySelector("[data-env-sec-wrap='bool']"),
    numWrap: list.querySelector("[data-env-sec-wrap='num']"),
    customWrap: list.querySelector("[data-env-sec-wrap='custom']"),
    emptyEl: list.querySelector("[data-env-empty]"),
  };
}

function updateEnvSectionVisibility() {
  const s = ensureEnvSections();
  if (!s.list) return;
  const hasB = s.boolGrid.children.length > 0;
  const hasN = s.numGrid.children.length > 0;
  const hasC = s.customBox.children.length > 0;
  s.boolWrap.hidden = !hasB;
  s.numWrap.hidden = !hasN;
  s.customWrap.hidden = !hasC;
  s.emptyEl.hidden = hasB || hasN || hasC;
}

function syncEnvPresetDropdown() {
  const map = collectEnvMap();
  populateEnvPresetSelect(new Set(Object.keys(map)));
  updateEnvSectionVisibility();
}

export function addEnvRow(key = "", val = "") {
  const s = ensureEnvSections();
  if (!s.list) return;
  const { kind, el } = makeEnvCard(key, val);
  if (kind === "bool") s.boolGrid.append(el);
  else if (kind === "num") s.numGrid.append(el);
  else s.customBox.append(el);
  syncEnvPresetDropdown();
}

export function renderEnvRows(envObj = {}) {
  const list = $("k-env-list");
  if (!list) return;
  list.innerHTML = "";
  const s = ensureEnvSections();
  const entries = Object.entries(envObj || {});
  for (const [k, v] of entries) {
    const { kind, el } = makeEnvCard(k, String(v ?? ""));
    if (kind === "bool") s.boolGrid.append(el);
    else if (kind === "num") s.numGrid.append(el);
    else s.customBox.append(el);
  }
  syncEnvPresetDropdown();
}

export function collectEnvMap() {
  const out = {};
  const list = $("k-env-list");
  if (!list) return out;
  list.querySelectorAll(".cfg-env-card").forEach((card) => {
    const kind = card.dataset.envKind;
    if (kind === "bool") {
      const k = card.dataset.envKey || "";
      const chk = card.querySelector('[data-env="bool"]');
      if (k) out[k] = chk?.checked ? "1" : "0";
    } else if (kind === "num") {
      const k = card.dataset.envKey || "";
      const v = card.querySelector('[data-env="val"]')?.value?.trim() ?? "";
      if (k) out[k] = v;
    } else {
      const k = card.querySelector('[data-env="key"]')?.value?.trim() || "";
      const v = card.querySelector('[data-env="val"]')?.value?.trim() || "";
      if (k) out[k] = v;
    }
  });
  return out;
}

// ---- 5-Tab Switcher (Model first, Serving/Port last) ----
export function switchCfgTab(tab) {
  activeCfgTab = tab || "core";
  document.querySelectorAll("#cfg-tabs [data-cfg-tab]").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.cfgTab === activeCfgTab);
  });
  const q = ($("cfg-param-search")?.value || "").trim();
  if (q) {
    filterModelParams(q);
    return;
  }
  document.querySelectorAll("#cfg-form [data-cfg-panel]").forEach((p) => {
    const show = p.dataset.cfgPanel === activeCfgTab;
    p.hidden = !show;
    p.classList.toggle("is-active", show);
  });
}

// ---- Live Summary Pill Bar + Segmented Controls + Sliders ----
function fmtCtxShort(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return raw || "-";
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}K`;
  return `${Math.round(n / 1000)}K`;
}

export function refreshCfgSummaryBar() {
  const isPoly = appState.selectedConfig?.engine_kind === "polystrata";
  const ctxVal = $("k-max-context")?.value?.trim() || "";
  const kvVal = isPoly ? ($("p-kv")?.value || "q8_0") : ($("k-kv")?.value || "q4_0");
  const draftVal = isPoly ? ($("p-draft-mode")?.value || "mtp") : ($("k-drafting")?.value || "auto");
  const effVal = $("k-effort")?.value || "high";
  const thinkVal = $("k-thinking")?.value || "on";
  const tempVal = $("k-s-temp")?.value?.trim();
  const portVal = $("k-port")?.value?.trim() || "8080";
  if ($("cfg-sum-ctx")) $("cfg-sum-ctx").textContent = fmtCtxShort(ctxVal);
  if ($("cfg-sum-kv")) $("cfg-sum-kv").textContent = kvVal;
  if ($("cfg-sum-draft")) $("cfg-sum-draft").textContent = draftVal === "off" ? "关闭" : draftVal;
  if ($("cfg-sum-think")) $("cfg-sum-think").textContent = thinkVal === "off" || effVal === "off" ? "关闭" : effVal;
  if ($("cfg-sum-temp")) $("cfg-sum-temp").textContent = tempVal ? Number(tempVal).toFixed(2) : "默认";
  if ($("cfg-sum-port")) $("cfg-sum-port").textContent = `:${portVal}`;
}

function syncThinkSegFromSelects() {
  const t = $("k-thinking")?.value || "on";
  const e = $("k-effort")?.value || "high";
  const effective = t === "off" ? "off" : (e || "high");
  document.querySelectorAll("#k-think-seg [data-think-val]").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.thinkVal === effective);
  });
}

function syncCtxPresets() {
  const cur = $("k-max-context")?.value?.trim() || "";
  document.querySelectorAll("#k-ctx-presets [data-ctx-val]").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.ctxVal === cur);
  });
}

function syncSliderPair(numId, rangeId, readoutId, fmt) {
  const num = $(numId);
  const rng = $(rangeId);
  const ro = $(readoutId);
  if (!num || !rng) return;
  const raw = num.value.trim();
  if (raw === "") {
    if (ro) ro.textContent = "默认";
    return;
  }
  const n = Number(raw);
  if (Number.isFinite(n)) {
    rng.value = String(Math.min(Number(rng.max), Math.max(Number(rng.min), n)));
    if (ro) ro.textContent = fmt(n);
  }
}

export function syncModelConfigWidgets() {
  syncThinkSegFromSelects();
  syncCtxPresets();
  syncSliderPair("k-s-temp", "k-s-temp-range", "k-s-temp-val", (n) => n.toFixed(2));
  syncSliderPair("k-s-top-p", "k-s-top-p-range", "k-s-top-p-val", (n) => n.toFixed(2));
  syncSliderPair("k-s-top-k", "k-s-top-k-range", "k-s-top-k-val", (n) => String(Math.round(n)));
  syncSliderPair("k-s-min-p", "k-s-min-p-range", "k-s-min-p-val", (n) => n.toFixed(2));
  refreshCfgSummaryBar();
}

export function updateEngineModeUI(isPoly) {
  const target = isPoly ? "polystrata" : "strata";
  document.querySelectorAll("#cfg-form [data-engine-group]").forEach((el) => {
    const match = el.dataset.engineGroup === target;
    el.hidden = !match;
    el.style.display = match ? "" : "none";
  });
  const lbl = $("cfg-engine-label");
  const tag = $("cfg-engine-tag");
  const hint = $("cfg-engine-hint");
  const grp2Sub = $("cfg-grp2-sub");
  if (lbl) lbl.textContent = isPoly ? "Poly (KVMem)" : "Personal 引擎";
  if (tag) {
    tag.textContent = isPoly ? "分页" : "标准";
    tag.className = `mode-tag ${isPoly ? "mode-tag--poly" : "mode-tag--mtp"}`;
  }
  if (hint) {
    hint.textContent = isPoly
      ? "已切换为 KVMem 分页引擎专属参数面板。"
      : "已切换为标准 Personal 引擎参数面板。";
  }
  if (grp2Sub) {
    grp2Sub.textContent = isPoly
      ? "管理 KVMem MTP/DMTP 投机窗口、CPU 线程、专家换入与可选近似提速"
      : "管理 MTP/DFlash2 投机解码、预填充批大小与核心绑定";
  }
  const q = $("cfg-param-search")?.value || "";
  if (q) filterModelParams(q);
  refreshCfgSummaryBar();
}

export function updatePolyDraftModeUI() {
  const isPoly = appState.selectedConfig?.engine_kind === "polystrata";
  if (!isPoly) return;
  const mode = $("p-draft-mode")?.value || "mtp";
  document.querySelectorAll("#cfg-form [data-poly-draft]").forEach((el) => {
    const show = el.dataset.polyDraft === mode;
    el.hidden = !show;
    el.style.display = show ? "" : "none";
  });
  const q = $("cfg-param-search")?.value || "";
  if (q) filterModelParams(q);
  refreshCfgSummaryBar();
}

export function updateDraftingModeUI() {
  const isPoly = appState.selectedConfig?.engine_kind === "polystrata";
  if (isPoly) {
    updatePolyDraftModeUI();
    return;
  }
  const mode = $("k-drafting")?.value || "auto";
  const items = document.querySelectorAll("#cfg-form [data-draft-group]");
  items.forEach((el) => {
    if (el.dataset.engineGroup && el.dataset.engineGroup !== "strata") {
      el.hidden = true;
      el.style.display = "none";
      return;
    }
    const grp = el.dataset.draftGroup;
    let visible = false;
    if (mode === "dflash2") visible = grp === "dflash2";
    else if (mode === "mtp") visible = grp === "mtp";
    else if (mode === "auto") visible = grp === "mtp" || grp === "dflash2";
    el.hidden = !visible;
    el.style.display = visible ? "" : "none";
  });
  const banner = $("draft-mode-banner");
  if (banner) {
    if (mode === "dflash2") {
      banner.innerHTML = "当前为 <strong>DFlash2 模式</strong>：显示 DFlash2 专用参数；原 MTP 专属路径（<code>qwen4_mtp</code>）已自动保留，切回 <code>mtp</code> 即恢复。";
    } else if (mode === "mtp") {
      banner.innerHTML = "当前为 <strong>MTP 模式</strong>：显示 MTP 草稿层专用参数，DFlash2 参数已自动隐藏。";
    } else if (mode === "auto") {
      banner.innerHTML = "当前为 <strong>Auto 模式</strong>：由引擎自动在 DFlash2 与 MTP 间择一加载，因此保留两组参数备用。";
    } else {
      banner.innerHTML = "当前已<strong>关闭神经草稿模型（off）</strong>：节省全部草稿显存给专家缓存。";
    }
  }
  const q = $("cfg-param-search")?.value || "";
  if (q) filterModelParams(q);
  refreshCfgSummaryBar();
}

export function filterModelParams(raw) {
  const q = String(raw || "").trim().toLowerCase();
  const panels = document.querySelectorAll("#cfg-form [data-cfg-panel]");
  if (!q) {
    document.querySelectorAll("#cfg-form [data-psearch]").forEach((el) => {
      if (!el.hidden) el.style.display = "";
    });
    panels.forEach((p) => {
      const show = p.dataset.cfgPanel === activeCfgTab;
      p.hidden = !show;
      p.classList.toggle("is-active", show);
    });
    return;
  }
  panels.forEach((grp) => {
    const items = grp.querySelectorAll("[data-psearch]");
    if (!items.length) {
      const hit = grp.textContent.toLowerCase().includes(q);
      grp.hidden = !hit;
      return;
    }
    let hits = 0;
    items.forEach((el) => {
      if (el.hidden) {
        el.style.display = "none";
        return;
      }
      const hay = `${el.dataset.psearch || ""} ${el.textContent || ""}`.toLowerCase();
      const show = hay.includes(q);
      el.style.display = show ? "" : "none";
      if (show) hits += 1;
    });
    grp.hidden = hits === 0;
  });
}

export async function loadRawJsonFromDisk() {
  if (!appState.selectedConfig) return;
  const raw = await invoke("read_config_raw", { configPath: appState.selectedConfig.path });
  $("cfg-json-textarea").value = raw;
  $("cfg-json-status").textContent = `已载入 ${appState.selectedConfig.id}.json`;
}

export async function openRawJsonEditor() {
  if (!appState.selectedConfig) return;
  $("cfg-json-box").hidden = false;
  await loadRawJsonFromDisk();
  $("cfg-json-box").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

export async function openSelectedConfigFile() {
  if (!appState.selectedConfig?.path) return;
  try {
    await invoke("open_file_external", { path: appState.selectedConfig.path });
  } catch (err) {
    toast("无法用系统编辑器打开配置文件：" + err);
  }
}

// ---- Wire Events ----
document.querySelectorAll("#cfg-tabs [data-cfg-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if ($("cfg-param-search")) $("cfg-param-search").value = "";
    switchCfgTab(btn.dataset.cfgTab);
  });
});

// Show/hide underlying parameter names (CLI --xxx + JSON keys + STRATA_* env)
const showPkeysChk = $("cfg-show-pkeys");
if (showPkeysChk) {
  const saved = localStorage.getItem(PKEY_STORAGE) === "1";
  showPkeysChk.checked = saved;
  $("view-models")?.classList.toggle("show-cfg-pkeys", saved);
  showPkeysChk.addEventListener("change", () => {
    $("view-models")?.classList.toggle("show-cfg-pkeys", showPkeysChk.checked);
    try { localStorage.setItem(PKEY_STORAGE, showPkeysChk.checked ? "1" : "0"); } catch {}
  });
}

// Segmented Thinking + Effort sync
document.querySelectorAll("#k-think-seg [data-think-val]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const val = btn.dataset.thinkVal;
    if ($("k-thinking")) $("k-thinking").value = val === "off" ? "off" : "on";
    if ($("k-effort")) $("k-effort").value = val;
    syncThinkSegFromSelects();
    refreshCfgSummaryBar();
  });
});

// Context quick presets
document.querySelectorAll("#k-ctx-presets [data-ctx-val]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if ($("k-max-context")) $("k-max-context").value = btn.dataset.ctxVal;
    syncCtxPresets();
    refreshCfgSummaryBar();
  });
});
$("k-max-context")?.addEventListener("input", () => { syncCtxPresets(); refreshCfgSummaryBar(); });

// Sampling presets & live sliders
const SAMPLE_PRESETS = {
  code: { temp: "0.2", topP: "0.9", topK: "20", minP: "0.05" },
  balanced: { temp: "0.6", topP: "0.95", topK: "30", minP: "0" },
  creative: { temp: "1.0", topP: "0.98", topK: "50", minP: "0" },
};
document.querySelectorAll("[data-sample-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const p = SAMPLE_PRESETS[btn.dataset.samplePreset];
    if (!p) return;
    $("k-s-temp").value = p.temp;
    $("k-s-top-p").value = p.topP;
    $("k-s-top-k").value = p.topK;
    $("k-s-min-p").value = p.minP;
    syncModelConfigWidgets();
  });
});

[
  ["k-s-temp", "k-s-temp-range", "k-s-temp-val", (n) => n.toFixed(2)],
  ["k-s-top-p", "k-s-top-p-range", "k-s-top-p-val", (n) => n.toFixed(2)],
  ["k-s-top-k", "k-s-top-k-range", "k-s-top-k-val", (n) => String(Math.round(n))],
  ["k-s-min-p", "k-s-min-p-range", "k-s-min-p-val", (n) => n.toFixed(2)],
].forEach(([numId, rangeId, roId, fmt]) => {
  const num = $(numId);
  const rng = $(rangeId);
  if (!num || !rng) return;
  rng.addEventListener("input", () => {
    num.value = rng.value;
    syncSliderPair(numId, rangeId, roId, fmt);
    refreshCfgSummaryBar();
  });
  num.addEventListener("input", () => {
    syncSliderPair(numId, rangeId, roId, fmt);
    refreshCfgSummaryBar();
  });
});

["k-kv", "p-kv", "k-port"].forEach((id) => {
  $(id)?.addEventListener("input", refreshCfgSummaryBar);
  $(id)?.addEventListener("change", refreshCfgSummaryBar);
});

// Env add & preset dropdown
$("k-env-add-btn")?.addEventListener("click", () => addEnvRow("STRATA_", ""));
$("k-env-preset-sel")?.addEventListener("change", (e) => {
  const key = e.target.value;
  if (!key) return;
  const meta = ENV_META[key];
  addEnvRow(key, meta?.def ?? "0");
  e.target.value = "";
});

$("cfg-param-search")?.addEventListener("input", (e) => filterModelParams(e.target.value));
$("cfg-open-file-top-btn")?.addEventListener("click", openSelectedConfigFile);
$("cfg-open-file-btn")?.addEventListener("click", openSelectedConfigFile);
$("cfg-reveal-file-btn")?.addEventListener("click", () => {
  if (appState.selectedConfig?.path) {
    invoke("reveal_in_explorer", { path: appState.selectedConfig.path }).catch((e) => toast("打开目录失败: " + e));
  }
});
$("cfg-toggle-json-btn")?.addEventListener("click", () => {
  if ($("cfg-json-box").hidden) openRawJsonEditor().catch((e) => toast("读取 JSON 失败: " + e));
  else $("cfg-json-box").hidden = true;
});
$("cfg-inline-json-btn")?.addEventListener("click", () => openRawJsonEditor().catch((e) => toast("读取 JSON 失败: " + e)));
$("cfg-json-close-btn")?.addEventListener("click", () => { $("cfg-json-box").hidden = true; });
$("cfg-json-reload-btn")?.addEventListener("click", () => loadRawJsonFromDisk().catch((e) => toast("重载失败: " + e)));
$("cfg-json-format-btn")?.addEventListener("click", () => {
  try {
    const parsed = JSON.parse($("cfg-json-textarea").value);
    $("cfg-json-textarea").value = JSON.stringify(parsed, null, 2) + "\n";
    $("cfg-json-status").textContent = "JSON 语法校验通过";
  } catch (err) {
    $("cfg-json-status").textContent = "语法错误：" + err.message;
  }
});
$("cfg-json-save-btn")?.addEventListener("click", async () => {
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

$("cfg-refresh-btn")?.addEventListener("click", (e) => runRefresh(e.currentTarget, async () => {
  const prevPath = appState.selectedConfig?.path;
  const configs = await invoke("list_configs");
  patchState({ configs: configs });
  const prevIdx = prevPath ? configs.findIndex((c) => c.path === prevPath) : -1;
  patchState({
    selectedIdx: prevIdx >= 0
      ? prevIdx
      : Math.max(0, Math.min(appState.selectedIdx, configs.length - 1)),
  });
  renderProfileSelect();
  if (!$("cfg-json-box").hidden) await loadRawJsonFromDisk().catch(() => {});
}));

$("k-drafting")?.addEventListener("change", updateDraftingModeUI);
$("p-draft-mode")?.addEventListener("change", updatePolyDraftModeUI);

document.querySelectorAll("[data-poly-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.polyPreset;
    $("p-kv").value = "q8_0";
    $("k-max-context").value = "393216";
    $("p-kvmem-budget").value = "16384";
    $("p-kvmem-reserve").value = "2048";
    $("p-kvmem-host-mib").value = "12288";
    $("p-kvmem-block").value = "32";
    $("p-prompt-batch").value = "512";
    $("p-threads").value = "14";
    $("p-expert-swaps").value = "128";
    $("p-elastic-experts").checked = true;
    $("k-vram-reserve-mib").value = "256";
    $("p-tail-skip").value = "";
    $("p-defer-rank").value = "";
    if (preset === "dmtp7") {
      $("p-draft-mode").value = "dmtp";
      $("p-window").value = "7";
      $("p-dmtp-weights").value = "q8";
      $("p-dmtp-full-window").value = "512";
      $("p-dmtp-conf-cut").value = "";
      toast($("p-dmtp-dir").value.trim() ? "已填入 DMTP w=7 预设，请点“保存配置”。" : "已填入 DMTP w=7 预设（请补填 DMTP 目录后再保存）。");
    } else if (preset === "ts6") {
      $("p-draft-mode").value = "mtp";
      $("p-window").value = "2";
      $("p-tail-skip").value = "6";
      toast("已填入 MTP-1 + --tail-skip 6 预设，请点“保存配置”。");
    } else if (preset === "def0") {
      $("p-draft-mode").value = "mtp";
      $("p-window").value = "2";
      $("p-defer-rank").value = "0";
      toast("已填入 MTP-1 + --defer-rank 0 预设，请点“保存配置”。");
    } else {
      $("p-draft-mode").value = "mtp";
      $("p-window").value = "2";
      toast("已填入 MTP-1 无损 384K 推荐预设，请点“保存配置”。");
    }
    updatePolyDraftModeUI();
    syncModelConfigWidgets();
  });
});

$("cfg-save-btn")?.addEventListener("click", async () => {
  if (!appState.selectedConfig) return;
  const isPoly = appState.selectedConfig.engine_kind === "polystrata";
  const draftingVal = $("k-drafting").value;
  const aliasesList = $("k-aliases").value.split(",").map((s) => s.trim()).filter(Boolean);
  const effortVal = $("k-effort").value;
  const thinkingVal = effortVal === "off" ? "off" : $("k-thinking").value;
  const knobs = {
    kv: isPoly ? $("p-kv").value : $("k-kv").value,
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

    thinking: thinkingVal,
    effort: thinkingVal === "off" ? "off" : effortVal,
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

    engine_kind: isPoly ? "polystrata" : "strata",
    kvmem_budget: $("p-kvmem-budget").value.trim(),
    kvmem_gen_reserve: $("p-kvmem-reserve").value.trim(),
    kvmem_host_mib: $("p-kvmem-host-mib").value.trim(),
    kvmem_block_tokens: $("p-kvmem-block").value,
    prompt_batch: $("p-prompt-batch").value.trim(),
    poly_threads: $("p-threads").value.trim(),
    expert_swaps: $("p-expert-swaps").value.trim(),
    elastic_experts: $("p-elastic-experts").checked,
    expert_profile: $("p-expert-profile").value.trim(),
    ram_experts_mib: $("p-ram-experts-mib").value.trim(),
    poly_draft_mode: $("p-draft-mode").value,
    poly_window: $("p-window").value.trim(),
    dmtp_dir: $("p-dmtp-dir").value.trim(),
    dmtp_weights: $("p-dmtp-weights").value,
    dmtp_full_window: $("p-dmtp-full-window").value.trim(),
    dmtp_conf_cut: $("p-dmtp-conf-cut").value.trim(),
    tail_skip: $("p-tail-skip").value.trim(),
    defer_rank: $("p-defer-rank").value.trim(),
    kvmem_sessions: $("p-kvmem-sessions").value.trim(),
    kvmem_history_reuse: $("p-kvmem-reuse").checked,
    kvmem_sample_thinking: $("p-kvmem-sample-think").checked,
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

$("workdir-apply-btn")?.addEventListener("click", async () => {
  const val = $("workdir-input").value.trim();
  if (!val) return;
  try {
    const resolved = stripWinPrefix(await invoke("set_workdir", { path: val }));
    patchState({ wsSubPath: "." });
    updateWorkdirUI(resolved);
    loadWorkspaceFiles(".");
  } catch (err) {
    toast("切换工作区失败: " + err);
  }
});
