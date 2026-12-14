// Strata Desktop Lite — model config editor: env rows, raw JSON editor
import { $, appState, esc, invoke, patchState, runRefresh, stripWinPrefix, toast } from "./00-core.js";
import { applyConfigToForm, renderProfileSelect, updateWorkdirUI } from "./50-configs-prompt.js";
import { loadWorkspaceFiles } from "./70-workspace.js";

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

  export const ENV_HINTS = {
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

  export function addEnvRow(key = "", val = "") {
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

  export function renderEnvRows(envObj = {}) {
    const list = $("k-env-list");
    list.innerHTML = "";
    const entries = Object.entries(envObj || {});
    if (!entries.length) {
      list.innerHTML = `<div class="muted" style="font-size:12px;">当前配置文件未写入自定义环境变量，点击下方按钮可添加。</div>`;
      return;
    }
    for (const [k, v] of entries) addEnvRow(k, v);
  }

  export function collectEnvMap() {
    const out = {};
    $("k-env-list").querySelectorAll(".cfg-env-row").forEach((row) => {
      const k = row.querySelector('[data-env="key"]')?.value?.trim() || "";
      const v = row.querySelector('[data-env="val"]')?.value?.trim() || "";
      if (k) out[k] = v;
    });
    return out;
  }

  export function updateDraftingModeUI() {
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

  export function filterModelParams(raw) {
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
      patchState({ wsSubPath: "." });
      updateWorkdirUI(resolved);
      loadWorkspaceFiles(".");
    } catch (err) {
      toast("切换工作区失败: " + err);
    }
  });

