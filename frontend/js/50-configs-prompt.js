// Strata Desktop Lite — model configs, workdir UI, explorer, harness, prompt panel
import { activeConv, saveConversations } from "./30-conversations.js";
import { $, appState, esc, invoke, patchState, stripWinPrefix, toast } from "./00-core.js";
import { loadRawJsonFromDisk, renderEnvRows, updateDraftingModeUI, updateEngineModeUI, updatePolyDraftModeUI } from "./85-model-config.js";
import { renderKV } from "./10-highlight.js";
import { renderSettingsHarness, renderSettingsStorage } from "./100-settings.js";
import { updateTelemetryDisplays } from "./80-monitor.js";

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

  // ---- Harness compatibility layer (OpenCode / Claude / Codex / Gemini) ----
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
    $("composer-model-select").value = String(appState.selectedIdx);
    $("cfg-path-note").textContent = cfg.path;
    $("sb-model-title").textContent = cfg.id;
    $("sb-model-sub").textContent = cfg.model_name;
    $("topbar-model-name").textContent = cfg.id;

    const k = cfg.knobs || {};
    const isPoly = (cfg.engine_kind || k.engine_kind) === "polystrata";
    patchState({ maxContext: Number(k.max_context || (isPoly ? 393216 : 262144)) || 262144 });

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
        const badge = c.engine_kind === "polystrata" ? "[Poly] " : "";
        return `<option value="${idx}">${badge}${esc(c.id)} (${esc(c.model_name)})</option>`;
      })
      .join("");
    $("composer-model-select").innerHTML = appState.configs
      .map((c, idx) => {
        const badge = c.engine_kind === "polystrata" ? "[Poly] " : "";
        return `<option value="${idx}">${badge}${esc(c.id)}</option>`;
      })
      .join("");
    if (appState.configs.length) {
      const idx = Math.min(appState.selectedIdx, appState.configs.length - 1);
      applyConfigToForm(appState.configs[idx], idx);
    }
  }

  export async function selectConfigByIndex(idx) {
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

