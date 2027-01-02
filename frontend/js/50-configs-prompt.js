// Personal Harness — model configs, workdir UI, explorer, harness, prompt panel
import { activeConv, saveConversations } from "./30-conversations.js";
import { $, appState, applyThemeChoice, esc, invoke, patchState, stripWinPrefix, toast } from "./00-core.js";
import { getModelDisplayName, getThemeFollowModel, resolveArchonThemeForModel } from "./98-archon-themes.js";
import { loadRawJsonFromDisk, renderEnvRows, syncModelConfigWidgets, updateDraftingModeUI, updateEngineModeUI, updatePolyDraftModeUI } from "./85-model-config.js";
import { renderKV } from "./10-highlight.js";
import { renderSettingsHarness, renderSettingsStorage, openCloudApiSettings } from "./100-settings.js";
import { refreshRuntime, updateTelemetryDisplays } from "./80-monitor.js";
import { closeAllPopovers } from "./40-nav-composer.js";

  const ICON_LOCAL_MODEL = `<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="14" height="12" rx="3"/><path d="M7 9.5h.01M13 9.5h.01M7.5 13h5"/></svg>`;
  const ICON_CLOUD_MODEL = `<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6.2 14.5h8.1a3.2 3.2 0 0 0 .5-6.36A4.6 4.6 0 0 0 6 7.3a3.6 3.6 0 0 0 .2 7.2z"/></svg>`;

  export function getActiveCloudMeta(s = appState.settings) {
    const profiles = Array.isArray(s?.cloud_profiles) ? s.cloud_profiles : [];
    const profile = profiles.find((p) => p.id === s?.cloud_active_profile) || profiles[0] || null;
    const baseUrl = String(profile?.base_url || s?.cloud_base_url || "").trim();
    const active = Boolean(s?.cloud_enabled && baseUrl);
    const providerName = String(profile?.name || "云端 API").trim() || "云端 API";
    const model = String(s?.cloud_model || profile?.models?.[0] || "").trim();
    const context = Number(profile?.context || s?.cloud_context || 131072);
    return { active, profile, profiles, baseUrl, providerName, model, context };
  }

  export function isCloudModeActive(s = appState.settings) {
    return getActiveCloudMeta(s).active;
  }

  export function updateComposerModelUI() {
    const btn = $("composer-model-btn");
    const icon = $("composer-model-icon");
    const label = $("composer-model-label");
    if (!btn || !label) return;
    const cloud = getActiveCloudMeta();
    if (cloud.active) {
      btn.classList.add("is-cloud");
      if (icon) icon.innerHTML = ICON_CLOUD_MODEL;
      label.textContent = cloud.model || cloud.providerName || "未选择云端模型";
      btn.title = `云端 API · ${cloud.providerName}${cloud.model ? " · " + cloud.model : "（尚未选择模型）"}`;
      return;
    }
    btn.classList.remove("is-cloud");
    if (icon) icon.innerHTML = ICON_LOCAL_MODEL;
    const cfg = appState.selectedConfig;
    if (cfg) {
      const displayName = getModelDisplayName(cfg, appState.selectedIdx);
      label.textContent = displayName;
      btn.title = `${displayName} · 原始配置: ${cfg.id} (${cfg.model_name})`;
    } else {
      label.textContent = "未选择模型";
      btn.title = "切换本地或云端模型";
    }
  }

  export async function switchCloudModel(profileId, modelName) {
    const s = { ...appState.settings };
    const profiles = Array.isArray(s.cloud_profiles) ? s.cloud_profiles : [];
    const target = profiles.find((p) => p.id === profileId) || profiles[0];
    if (!target) {
      openCloudApiSettings();
      return;
    }
    const next = {
      ...s,
      cloud_enabled: true,
      cloud_active_profile: target.id,
      cloud_model: modelName || target.models?.[0] || "",
      cloud_context: Number(target.context || s.cloud_context || 131072),
    };
    try {
      const saved = await invoke("save_app_settings", { settings: next });
      patchState({ settings: saved, maxContext: Number(saved.cloud_context || next.cloud_context) });
      updateComposerModelUI();
      await refreshRuntime();
      updateTelemetryDisplays(appState.lastMetrics);
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
      toast(`已切换到云端模型：${next.cloud_model || target.name}`);
      if (getThemeFollowModel()) {
        const mapped = resolveArchonThemeForModel(next.cloud_model || target.name, -1);
        if (mapped) applyThemeChoice(mapped, true);
      }
    } catch (err) {
      toast("切换云端模型失败: " + err);
    }
  }

  export async function disconnectCloudMode() {
    const next = { ...appState.settings, cloud_enabled: false };
    try {
      const saved = await invoke("save_app_settings", { settings: next });
      patchState({ settings: saved });
      if (appState.selectedConfig) {
        const cfg = appState.selectedConfig;
        const k = cfg.knobs || {};
        const isPoly = (cfg.engine_kind || k.engine_kind) === "polystrata";
        patchState({ maxContext: Number(k.max_context || (isPoly ? 393216 : 262144)) || 262144 });
        try {
          await invoke("set_model_profile", { modelName: cfg.model_name, configPath: cfg.path, port: cfg.port });
          const pcfg = await invoke("get_system_prompt_config");
          fillPromptPanel(pcfg);
        } catch (e) {}
      }
      updateComposerModelUI();
      await refreshRuntime();
      updateTelemetryDisplays(appState.lastMetrics);
      toast("已断开云端模式，切回本地模型");
    } catch (err) {
      toast("切回本地模式失败: " + err);
    }
  }

  export function renderComposerModelMenu() {
    const menu = $("model-menu");
    if (!menu) return;
    menu.innerHTML = "";
    const cloud = getActiveCloudMeta();
    const profiles = cloud.profiles.filter((p) => String(p?.base_url || "").trim() || (p?.models || []).length > 0);

    const addHeader = (text) => {
      const h = document.createElement("div");
      h.className = "popover-head";
      h.textContent = text;
      menu.appendChild(h);
    };

    // Cloud providers & models
    addHeader("云端 API 模型");
    let hasCloudModels = false;
    profiles.forEach((p) => {
      const pName = String(p.name || "未命名服务商").trim();
      const models = Array.isArray(p.models) ? p.models : [];
      if (!models.length) {
        const emptyRow = document.createElement("button");
        emptyRow.type = "button";
        emptyRow.className = "popover-option";
        emptyRow.innerHTML = `<span class="popover-option__main">${esc(pName)}</span><span class="popover-option__sub">暂未添加模型，点击配置</span>`;
        emptyRow.addEventListener("click", () => { closeAllPopovers(); openCloudApiSettings(); });
        menu.appendChild(emptyRow);
        hasCloudModels = true;
        return;
      }
      if (profiles.length > 1) {
        const g = document.createElement("div");
        g.className = "model-menu__group";
        g.textContent = pName;
        menu.appendChild(g);
      }
      models.forEach((m) => {
        hasCloudModels = true;
        const selected = cloud.active && cloud.profile?.id === p.id && cloud.model === m;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `popover-option${selected ? " is-selected" : ""}`;
        btn.innerHTML = `<span class="model-menu__tag">云端</span><span class="popover-option__main" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(m)}</span>${profiles.length === 1 ? `<span class="popover-option__sub">${esc(pName)}</span>` : ""}<span class="popover-option__check">✓</span>`;
        btn.addEventListener("click", () => { closeAllPopovers(); switchCloudModel(p.id, m); });
        menu.appendChild(btn);
      });
    });
    if (!hasCloudModels) {
      const empty = document.createElement("div");
      empty.className = "model-menu__empty";
      empty.textContent = "尚未配置云端服务商或模型";
      menu.appendChild(empty);
    }

    // Local model configs
    if (appState.configs.length) {
      const sep1 = document.createElement("div");
      sep1.className = "model-menu__sep";
      menu.appendChild(sep1);
      addHeader("本地模型配置");
      appState.configs.forEach((c, idx) => {
        const selected = !cloud.active && idx === appState.selectedIdx;
        const displayName = getModelDisplayName(c, idx);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.title = `原始配置：${c.id} (${c.model_name})`;
        btn.className = `popover-option${selected ? " is-selected" : ""}`;
        btn.innerHTML = `<span class="model-menu__tag model-menu__tag--local">本地</span><span class="popover-option__main" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(displayName)}</span><span class="popover-option__sub">${esc(c.model_name)}</span><span class="popover-option__check">✓</span>`;
        btn.addEventListener("click", () => {
          closeAllPopovers();
          selectConfigByIndex(idx, { disableCloud: cloud.active });
        });
        menu.appendChild(btn);
      });
    }

    // Jump to Cloud API settings
    const sep2 = document.createElement("div");
    sep2.className = "model-menu__sep";
    menu.appendChild(sep2);
    const manageBtn = document.createElement("button");
    manageBtn.type = "button";
    manageBtn.className = "popover-item model-menu__action";
    manageBtn.innerHTML = `<span class="popover-item__icon">＋</span><span class="popover-item__label">云端 API 设置（添加服务商 / 模型）</span>`;
    manageBtn.addEventListener("click", () => { closeAllPopovers(); openCloudApiSettings(); });
    menu.appendChild(manageBtn);
  }

  // ---- Configs & System Prompt ----
  export function updateWorkdirUI(resolved) {
    const clean = stripWinPrefix(resolved);
    patchState({ workdir: clean });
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
  export async function revealPath(path) {
    if (!path) return;
    try {
      await invoke("reveal_in_explorer", { path });
    } catch (err) {
      toast("无法在资源管理器中定位: " + err);
    }
  }

  // ---- Local instruction / skill / command / agent discovery layer ----
  export async function loadHarness(force = false) {
    const wd = appState.workdir || "";
    if (!force && appState.harness && appState.harnessWorkdir === wd) return appState.harness;
    try {
      const info = await invoke("get_harness_info");
      patchState({ harness: info || null });
      patchState({ harnessWorkdir: wd });
    } catch (err) {
      patchState({ harness: null });
      patchState({ harnessWorkdir: wd });
    }
    if (!$("settings-modal").hidden && document.querySelector('.settings-nav__item.is-active')?.dataset.stab === "tools") {
      renderSettingsHarness();
    }
    return appState.harness;
  }

  export function applyConfigToForm(cfg, idx) {
    patchState({ selectedConfig: cfg });
    if (typeof idx === "number") patchState({ selectedIdx: idx });
    if (!cfg) return;

    $("profile-select").value = String(appState.selectedIdx);
    $("cfg-path-note").textContent = cfg.path;
    const cloudActive = isCloudModeActive();
    if (!cloudActive) {
      const displayName = getModelDisplayName(cfg, appState.selectedIdx);
      $("sb-model-title").textContent = displayName;
      $("sb-model-sub").textContent = cfg.model_name;
      $("topbar-model-name").textContent = displayName;
    }

    const k = cfg.knobs || {};
    const isPoly = (cfg.engine_kind || k.engine_kind) === "polystrata";
    if (!cloudActive) {
      patchState({ maxContext: Number(k.max_context || (isPoly ? 393216 : 262144)) || 262144 });
    }
    updateComposerModelUI();

    // 1. Context, VRAM & Expert Cache
    $("k-kv").value = k.kv || "q4_0";
    $("p-kv").value = ["f16", "q8_0", "int8", "int8k", "fp8"].includes(k.kv) ? k.kv : "q8_0";
    $("k-max-context").value = k.max_context || (isPoly ? "393216" : "262144");
    $("k-expert-cache").value = k.expert_cache || "960";
    $("k-vram-reserve-mib").value = k.vram_reserve_mib || "";
    $("p-kvmem-budget").value = k.kvmem_budget || "16384";
    $("p-kvmem-reserve").value = k.kvmem_gen_reserve || "2048";
    $("p-kvmem-host-mib").value = k.kvmem_host_mib || "12288";
    $("p-kvmem-block").value = k.kvmem_block_tokens === "64" ? "64" : "32";
    $("p-ram-experts-mib").value = k.ram_experts_mib || "-1";
    $("p-kvmem-sessions").value = k.kvmem_sessions || "4";
    $("p-kvmem-reuse").checked = Boolean(k.kvmem_history_reuse);
    $("p-kvmem-sample-think").checked = Boolean(k.kvmem_sample_thinking);
    $("k-conv-cache").value = k.conversation_cache_mib || "4096";
    $("k-conv-min-tokens").value = k.conversation_cache_min_tokens || "";
    $("k-kv-resident").value = k.kv_resident || "";
    $("k-kv-grow").checked = Boolean(k.kv_grow);
    $("k-expert-per-layer").checked = Boolean(k.expert_cache_per_layer);
    $("k-prompt-spread").checked = Boolean(k.prompt_cache_spread);
    $("k-vram-elastic").checked = k.vram_elastic !== false && k.vram_elastic !== null ? Boolean(k.vram_elastic) : false;

    // 2. Performance, Drafting & CPU
    $("p-draft-mode").value = k.poly_draft_mode || "mtp";
    $("p-window").value = k.poly_window || "2";
    $("p-prompt-batch").value = k.prompt_batch || "512";
    $("p-threads").value = k.poly_threads || "";
    $("p-expert-swaps").value = k.expert_swaps || "";
    $("p-expert-profile").value = k.expert_profile || "";
    $("p-elastic-experts").checked = Boolean(k.elastic_experts);
    $("p-dmtp-dir").value = k.dmtp_dir || "";
    $("p-dmtp-weights").value = k.dmtp_weights || "q8";
    $("p-dmtp-full-window").value = k.dmtp_full_window || "";
    $("p-dmtp-conf-cut").value = k.dmtp_conf_cut || "";
    $("p-tail-skip").value = k.tail_skip || "";
    $("p-defer-rank").value = k.defer_rank || "";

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
    updateEngineModeUI(isPoly);
    if (isPoly) updatePolyDraftModeUI();
    else updateDraftingModeUI();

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
    syncModelConfigWidgets();

    renderKV($("api-info-list"), [
      ["OpenAI API 地址", `http://127.0.0.1:${appState.servingState?.port || 47831}/v1`],
      ["后端直连地址", `http://127.0.0.1:${cfg.port}/v1`],
      ["模型 ID", cfg.model_name],
      ["鉴权说明", appState.servingState?.api_key_set ? "已设置自定义 API 密钥" : "本机默认免密钥直连（可在 API 服务页面配置密钥）"],
    ]);
    updateTelemetryDisplays(appState.lastMetrics);
  }

  export function renderProfileSelect() {
    $("profile-select").innerHTML = appState.configs
      .map((c, idx) => {
        return `<option value="${idx}">${esc(getModelDisplayName(c, idx))} (${esc(c.id)})</option>`;
      })
      .join("");
    if (appState.configs.length) {
      const idx = Math.min(appState.selectedIdx, appState.configs.length - 1);
      applyConfigToForm(appState.configs[idx], idx);
    } else {
      updateComposerModelUI();
    }
  }

  export async function selectConfigByIndex(idx, opts = {}) {
    const cfg = appState.configs[idx];
    if (!cfg) return;
    const nextSettings = { ...appState.settings, last_profile_id: cfg.id };
    if (opts.disableCloud) nextSettings.cloud_enabled = false;
    patchState({ settings: nextSettings });
    applyConfigToForm(cfg, idx);
    try {
      const saved = await invoke("save_app_settings", { settings: nextSettings });
      patchState({ settings: saved });
    } catch (e) {}
    try {
      await invoke("set_model_profile", { modelName: cfg.model_name, configPath: cfg.path, port: cfg.port });
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
    } catch (e) {}
    updateComposerModelUI();
    if (getThemeFollowModel()) {
      const mapped = resolveArchonThemeForModel(cfg.id, idx);
      if (mapped) await applyThemeChoice(mapped, true);
    }
    if (opts.disableCloud) {
      await refreshRuntime();
      updateTelemetryDisplays(appState.lastMetrics);
      toast(`已切回本地模型：${getModelDisplayName(cfg, idx)}`);
    }
  }

  $("profile-select").addEventListener("change", () => selectConfigByIndex(Number($("profile-select").value)));

  export function fillPromptPanel(pcfg) {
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

