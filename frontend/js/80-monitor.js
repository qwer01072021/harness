// Personal Harness — telemetry, runtime refresh, monitor dashboard, log tail
import { activeConv } from "./30-conversations.js";
import { $, appState, esc, fmtTokens, invoke, loadDailyTokens, patchState, runRefresh } from "./00-core.js";
import { loadWorkspaceFiles } from "./70-workspace.js";
import { makeDualSparkline, makeSparkline } from "./10-highlight.js";
import { disconnectCloudMode, getActiveCloudMeta, revealPath, updateComposerModelUI } from "./50-configs-prompt.js";

  export let telemetryLastRender = 0;
  export let telemetryPending = null;
  export let telemetryTimer = null;

  export function queueTelemetryDisplays(m) {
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

  export function updateTelemetryDisplays(m = {}) {
    const conv = activeConv();
    const turns = m.turns ?? conv.turns ?? 0;
    const steps = m.steps ?? conv.steps ?? 0;
    const tokS = typeof m.tok_s === "number" ? m.tok_s : 0;
    const ppts = typeof m.prompt_tok_s === "number" ? m.prompt_tok_s : 0;
    const promptTokens = m.prompt_tokens ?? 0;
    const reusedTokens = m.reused_tokens ?? 0;
    const ctxUsedTokens = m.ctx_used_tokens ?? promptTokens;
    const sessionTokens = m.session_tokens ?? conv.sessionTokens ?? 0;
    const cachePct = promptTokens > 0 ? Math.min(100, Math.round((reusedTokens / promptTokens) * 100)) : 0;
    const ctxLimit = appState.maxContext || 262144;
    const ctxPct = ctxLimit > 0 ? Math.min(100, (ctxUsedTokens / ctxLimit) * 100) : 0;
    const daily = loadDailyTokens();
    const isKnowledge = (appState.settings.workspace_layout || "engineering") === "knowledge";

    const topPerfSpeed = $("top-perf-speed");
    if (topPerfSpeed) {
      topPerfSpeed.textContent = isKnowledge
        ? `${tokS.toFixed(1)} 词元/秒`
        : `${tokS.toFixed(1)} tok/s · ${Math.round(ppts)} ppts`;
    }
    const ctxLevel = ctxPct >= 88 ? "danger" : ctxPct >= 70 ? "warn" : "ok";
    const topPerfCtx = $("top-perf-ctx");
    if (topPerfCtx) topPerfCtx.textContent = `${fmtTokens(ctxUsedTokens)} / ${fmtTokens(ctxLimit)}`;
    const topCtxFill = $("top-ctx-fill");
    if (topCtxFill) {
      topCtxFill.style.width = `${ctxPct.toFixed(1)}%`;
      topCtxFill.dataset.level = ctxLevel;
    }

    $("cs-turns-text").textContent = isKnowledge
      ? `${turns} 轮对话 · ${tokS.toFixed(1)} 词元/秒`
      : `${turns} 轮 ${steps} 步 · ${tokS.toFixed(1)} tok/s`;
    $("cs-cache-text").textContent = `${fmtTokens(promptTokens)} · 缓存 ${cachePct}%`;
    $("cs-pct-text").textContent = `${ctxPct.toFixed(1)}%`;
    const csRingFg = $("cs-ring-fg");
    csRingFg.style.strokeDashoffset = (31.42 - (31.42 * ctxPct) / 100).toFixed(2);
    csRingFg.dataset.level = ctxLevel;
    $("cs-daily-text").textContent = `今日 ${fmtTokens(daily)} · 会话 ${fmtTokens(sessionTokens)}`;
  }

  // 预填充速率只应统计 GPU 真正新读取的词元：引擎的 prefill_tok_s_mean 以及
  // prompt_tokens/prompt_ms 兜底算法都把前缀缓存已复用的词元算进去，缓存命中时
  // 会得出几十万词元/秒的荒谬值。这里用 (prompt_tokens - reused) / prompt_s 修正。
  export function computePrefillInfo(live = {}, lastReq = {}, fallback = 0) {
    const liveState = String(live.state || "");
    const liveRate = () => {
      for (const k of ["prefill_tok_s", "prompt_tok_s", "prompt_per_second"]) {
        const v = Number(live[k]);
        if (Number.isFinite(v) && v > 0) return v;
      }
      const mean = Number(live.prefill_tok_s_mean);
      if (Number.isFinite(mean) && mean > 0) {
        const total = Number(live.prompt_tokens) || 0;
        const reused = Number(live.reused) || 0;
        return total > 0 ? mean * (Math.max(0, total - reused) / total) : mean;
      }
      return 0;
    };
    const reqRate = () => {
      const total = Number(lastReq.prompt_tokens) || 0;
      const reused = Number(lastReq.reused) || 0;
      const promptMs = Number(lastReq.prompt_ms) || 0;
      if (promptMs > 0 && total > 0) {
        return Math.max(0, total - reused) / (promptMs / 1000);
      }
      return null;
    };

    if (liveState === "reading") {
      const lv = liveRate();
      if (lv > 0) return { tokS: lv, isLive: true };
    }
    const rv = reqRate();
    if (rv !== null) return { tokS: rv, isLive: false };
    const lv = liveRate();
    if (lv > 0) return { tokS: lv, isLive: liveState === "reading" };
    return { tokS: Number(fallback) || 0, isLive: false };
  }

  export function effectivePrefillTokS(live = {}, lastReq = {}, fallback = 0) {
    return computePrefillInfo(live, lastReq, fallback).tokS;
  }

  export async function refreshRuntime() {
    try {
      const [snap, sess] = await Promise.all([invoke("get_runtime_snapshot"), invoke("get_session_overview")]);
      const h = snap.health;
      const cloudMeta = getActiveCloudMeta();
      const inCloud = Boolean(snap.cloud_mode || cloudMeta.active);
      patchState({ runningEngine: Boolean(snap.managed_pid || h || inCloud) });
      if (!inCloud && h?.max_context) patchState({ maxContext: Number(h.max_context) });
      if (inCloud) patchState({ maxContext: Number(cloudMeta.context || appState.settings.cloud_context || 131072) });

      let state = "offline";
      let text = "引擎未启动";
      const live = snap.metrics?.live || {};
      const liveState = String(live.state || "");
      const engineActive = sess.busy || snap.status?.busy || liveState === "decoding" || liveState === "generating" || liveState === "reading";
      const cloudModelName = String(snap.cloud_model || cloudMeta.model || "").trim();
      const sbCard = $("sb-model-card");
      const sbOpen = $("sb-model-open");
      const toggleBtn = $("engine-toggle-btn");

      if (inCloud) {
        state = engineActive ? "busy" : (cloudModelName ? "cloud" : "busy");
        text = engineActive
          ? `云端生成中 · ${cloudModelName || cloudMeta.providerName}`
          : (cloudModelName ? `云端连接中 · ${cloudModelName}` : "云端模式 · 请选择模型");
        if (sbCard) sbCard.classList.add("is-cloud");
        if (sbOpen) sbOpen.title = "点击打开云端 API 设置";
        $("sb-model-title").textContent = cloudModelName || cloudMeta.providerName || "云端 API";
        $("sb-model-sub").textContent = engineActive
          ? `云端生成中 · ${cloudMeta.providerName}`
          : (cloudModelName ? `云端连接中 · ${cloudMeta.providerName}` : `云端模式 · 点击添加/选择模型`);
        $("topbar-model-name").textContent = cloudModelName || cloudMeta.providerName || "云端 API";
        toggleBtn.textContent = "断开";
        toggleBtn.disabled = false;
        toggleBtn.title = "关闭云端 API 模式并切回本地模型";
      } else {
        if (sbCard) sbCard.classList.remove("is-cloud");
        if (sbOpen) sbOpen.title = "查看本地模型与只读配置";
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
        if (h?.model) {
          $("sb-model-title").textContent = h.model;
          $("topbar-model-name").textContent = h.model;
          $("sb-model-sub").textContent = `${text} · ${h.model}`;
        } else if (appState.selectedConfig) {
          $("sb-model-title").textContent = appState.selectedConfig.id;
          $("sb-model-sub").textContent = `${text} · ${appState.selectedConfig.model_name}`;
        }
        toggleBtn.textContent = snap.managed_pid ? "停止" : (h ? "外部运行" : "启动");
        toggleBtn.disabled = Boolean(h && !snap.managed_pid);
        toggleBtn.title = "";
      }

      ["sb-engine-dot", "topbar-status-dot", "cs-dot"].forEach((id) => { $(id).dataset.state = state; });
      $("cs-ready-text").textContent = text;
      updateComposerModelUI();

      const hwMetrics = snap.metrics?.hardware || {};
      const latestReq = Array.isArray(snap.metrics?.requests) ? (snap.metrics.requests[0] || {}) : {};
      const baseM = (sess.last_metrics && Object.keys(sess.last_metrics).length ? sess.last_metrics : appState.lastMetrics) || {};
      const liveTokS = typeof live.tok_s === "number" && live.tok_s > 0
        ? live.tok_s
        : (typeof hwMetrics.tok_s === "number" && hwMetrics.tok_s > 0 ? hwMetrics.tok_s : (appState.liveMetrics?.stream_tok_s || latestReq.decode_tok_s || baseM.tok_s || 0));
      const livePpts = effectivePrefillTokS(live, latestReq, baseM.prompt_tok_s || 0);
      // Avoid polluting active session context with engine-global quick_complete/sidechat requests.
      const sessBusy = Boolean(sess.busy);
      const sessPrompt = Number(baseM.prompt_tokens || 0);
      const livePromptTok = (sessBusy && Number(live.prompt_tokens || 0) > 0)
        ? Number(live.prompt_tokens)
        : (sessPrompt > 0 ? sessPrompt : Number(live.prompt_tokens ?? 0));
      const liveReused = (sessBusy && Number(live.prompt_tokens || 0) > 0)
        ? Number(live.reused ?? baseM.reused_tokens ?? 0)
        : Number(baseM.reused_tokens ?? 0);

      let ctxUsedTokens = Number(baseM.ctx_used_tokens || 0);
      if (!sessBusy) {
        try {
          const br = await invoke("get_context_breakdown", { maxContext: appState.maxContext || 262144 });
          if (br && typeof br.total_used === "number") ctxUsedTokens = Number(br.total_used);
        } catch {}
      }
      if (!ctxUsedTokens) ctxUsedTokens = livePromptTok;

      const merged = {
        ...baseM,
        turns: sess.turn_count ?? baseM.turns,
        steps: sess.step_count ?? baseM.steps,
        session_tokens: sess.session_tokens ?? baseM.session_tokens,
        tok_s: Number(liveTokS || 0),
        prompt_tok_s: Number(livePpts || 0),
        prompt_tokens: Number(livePromptTok || 0),
        reused_tokens: Number(liveReused || 0),
        ctx_used_tokens: Number(ctxUsedTokens || 0),
      };
      if (snap.metrics || Object.keys(merged).length) {
        patchState({ lastMetrics: merged });
        queueTelemetryDisplays(merged);
      }
    } catch (e) {}
  }

  // ---- Monitor Dashboard ----
  export let monitorRefreshInFlight = null;
  export function refreshMonitorDashboard() {
    if (monitorRefreshInFlight) return monitorRefreshInFlight;
    monitorRefreshInFlight = refreshMonitorDashboardInner().finally(() => {
      monitorRefreshInFlight = null;
    });
    return monitorRefreshInFlight;
  }

  export async function refreshMonitorDashboardInner() {
    try {
      const d = await invoke("get_monitor_snapshot", { allRequests: appState.monAllRequests });
      const hw = d.hardware || {};
      const hist = d.history || {};
      const eng = d.engine || {};
      const live = d.live || {};
      const reqs = Array.isArray(d.requests) ? d.requests : [];

      const modelId = eng.model || appState.selectedConfig?.model_name || "未加载模型";
      const ctxMax = eng.max_context || appState.maxContext || 262144;
      $("mon-model-heading").textContent = `${appState.selectedConfig?.shape_title || "本地模型"} · ${modelId}`;
      $("mon-model-sub").textContent = `${fmtTokens(ctxMax)} 上下文 · ${new Date().toLocaleString("zh-CN")}`;

      const lastReq = reqs[0] || {};
      const decTokS = live.tok_s ?? lastReq.decode_tok_s ?? appState.lastMetrics?.tok_s ?? 0;
      const pf = d.prefill && typeof d.prefill.tok_s === "number"
        ? { tokS: d.prefill.tok_s, isLive: Boolean(d.prefill.is_live) }
        : computePrefillInfo(live, lastReq, appState.lastMetrics?.prompt_tok_s || 0);
      const ppts = pf.tokS;
      const prefillTag = pf.isLive ? "实时" : "上次";
      const prefillTime = lastReq.time ? new Date(lastReq.time * 1000).toLocaleTimeString("zh-CN", { hour12: false }) : "";
      const prefillTitle = pf.isLive
        ? "正在读取提示词，显示实时预填充速度（仅计新读取词元）"
        : `预填充仅在读取提示词时刷新；当前显示最近一次已完成请求的速率${prefillTime ? `（${prefillTime}）` : ""}`;

      const vramUsedGb = (hw.gpu_mem_used || 0) / (1024 ** 3);
      const vramTotalGb = Math.max(0.1, (hw.gpu_mem_total || 1) / (1024 ** 3));
      const ramUsedGb = (hw.ram_used || 0) / (1024 ** 3);
      const ramTotalGb = Math.max(0.1, (hw.ram_total || 1) / (1024 ** 3));
      const vramInfo = eng.vram || {};
      const expSlotsNum = Number(eng.expert_slots ?? vramInfo.expert_slots ?? 0) || 0;
      const expTotalNum = Number(eng.experts ?? vramInfo.expert_slots_full ?? 0) || 0;
      const expMibNum = Number(eng.expert_cache_mib ?? vramInfo.expert_cache_mib ?? 0) || 0;
      const expFullNum = Number(eng.expert_cache_full_mib ?? vramInfo.expert_cache_full_mib ?? 0) || 0;
      const expSlots = expSlotsNum > 0 ? expSlotsNum : "-";

      const prefillHist = Array.isArray(hist.prefill_tok_s) && hist.prefill_tok_s.length
        ? hist.prefill_tok_s
        : [ppts, ppts];
      const cards = [
        {
          title: "速度", titleUnit: "词元/秒", badge: d.connected ? "实测" : "最近会话",
          big: `${Number(decTokS).toFixed(1)}`, unit: "",
          rightBig: `${Math.round(ppts)}`, rightUnit: "",
          subTitle: "左侧：解码速度 · 右侧：预填充速度（仅计新读取词元）",
          subHtml: `<div class="mon-card__legend" title="${esc(prefillTitle)}"><span class="mon-legend-item"><i class="mon-legend-dot" style="background:#10b981;"></i>解码</span><span class="mon-legend-item"><i class="mon-legend-dot" style="background:#3b82f6;"></i>预填充 · ${esc(prefillTag)}</span></div>`,
          spark: makeDualSparkline(hist.tok_s, prefillHist, {
            colorA: "#10b981", fillA: "rgba(16,185,129,.16)", labelA: "解码速度", unitA: "词元/秒", decA: 1,
            colorB: "#3b82f6", fillB: "rgba(59,130,246,.10)", labelB: "预填充速度", unitB: "词元/秒", decB: 0,
          }),
        },
        {
          title: "GPU 负载", badge: "实测",
          big: `${Math.round(hw.gpu_util || 0)}`, unit: "%",
          sub: hw.gpu_name || "GPU",
          spark: makeSparkline(hist.gpu_util, "#10b981", "rgba(16,185,129,.18)", 100, { unit: "%", decimals: 0, label: "GPU 利用率" }),
        },
        {
          title: "显存", badge: "实测",
          big: `${vramUsedGb.toFixed(1)}`, unit: `/ ${vramTotalGb.toFixed(0)} GB`,
          sub: expSlots !== "-" ? `已缓存 ${expSlots} 个专家` : "GPU VRAM 已分配",
          spark: makeSparkline(hist.gpu_mem_used, "#14b8a6", "rgba(20,184,166,.18)", vramTotalGb, { unit: "GB", decimals: 2, label: "显存占用" }),
        },
        {
          title: "GPU 温度", badge: "实测",
          big: `${Math.round(hw.gpu_temp || 0)}`, unit: "°C",
          sub: hw.gpu_name || "核心温度",
          spark: makeSparkline(hist.gpu_temp, "#f59e0b", "rgba(245,158,11,.15)", 95, { unit: "°C", decimals: 0, label: "GPU 温度" }),
        },
        {
          title: "功率", badge: "实测",
          big: `${Math.round(hw.gpu_power || 0)}`, unit: "W",
          sub: hw.gpu_power_limit ? `/ ${Math.round(hw.gpu_power_limit)} W 上限` : "实时功耗",
          spark: makeSparkline(hist.gpu_power, "#10b981", "rgba(16,185,129,.15)", hw.gpu_power_limit || 300, { unit: "W", decimals: 0, label: "功耗" }),
        },
        {
          title: "PCIe", badge: "实测",
          big: hw.gpu_pcie_gen ? `Gen${hw.gpu_pcie_gen}` : "-", unit: hw.gpu_pcie_width ? `x${hw.gpu_pcie_width}` : "",
          sub: `传输至 GPU ${Number(hw.gpu_pcie_rx_mb || 0).toFixed(1)} MB/s`,
          spark: makeSparkline(hist.gpu_pcie_rx_mb, "#3b82f6", "rgba(59,130,246,.16)", null, { unit: "MB/s", decimals: 1, label: "PCIe 接收" }),
        },
        {
          title: "CPU", badge: "实测",
          big: `${Math.round(hw.cpu || 0)}`, unit: "%",
          sub: `${hw.cpu_name || "CPU"} · ${hw.cpu_threads || "-"} threads`,
          spark: makeSparkline(hist.cpu, "#10b981", "rgba(16,185,129,.16)", 100, { unit: "%", decimals: 0, label: "CPU 利用率" }),
        },
        {
          title: "磁盘读取", badge: d.connected ? "实测" : "本地",
          big: `${Number(hw.disk_read_mb || 0).toFixed(1)}`, unit: "MB/s",
          sub: `写入 ${Number(hw.disk_write_mb || 0).toFixed(1)} MB/s`,
          spark: makeSparkline(hist.disk_read_mb, "#3b82f6", "rgba(59,130,246,.16)", null, { unit: "MB/s", decimals: 1, label: "磁盘读取" }),
        },
      ];

      $("mon-cards-grid").innerHTML = cards.map((c) => `
        <div class="mon-card">
          <div class="mon-card__top"><span class="mon-card__top-main">${esc(c.title)}${c.titleUnit ? `<span class="mon-card__top-unit">${esc(c.titleUnit)}</span>` : ""}</span><span class="mon-card__badge">${esc(c.badge)}</span></div>
          <div class="mon-card__vals">
            <div><span class="mon-card__big">${esc(c.big)}</span>${c.unit ? `<span class="mon-card__unit">${esc(c.unit)}</span>` : ""}</div>
            ${c.rightBig ? `<div><span class="mon-card__big" style="font-size:20px;">${esc(c.rightBig)}</span>${c.rightUnit ? `<span class="mon-card__unit">${esc(c.rightUnit)}</span>` : ""}</div>` : ""}
          </div>
          ${c.subHtml || `<div class="mon-card__sub" title="${esc(c.sub || "")}">${esc(c.sub || "")}</div>`}
          ${c.spark}
        </div>`).join("");

      $("ms-energy").textContent = `${Number(hw.energy_wh || 0).toFixed(1)} Wh`;
      $("ms-cost").textContent = `¥${Number(hw.cost_rmb || 0).toFixed(2)}`;
      $("ms-fan").textContent = hw.gpu_fan != null ? `${Math.round(hw.gpu_fan)}%` : "-";
      $("ms-clock").textContent = hw.gpu_clock_mhz != null ? `${Math.round(hw.gpu_clock_mhz)} MHz` : "-";
      const dwTotalMb = Number(hw.disk_write_total_mb || 0);
      $("ms-disk-write").textContent = dwTotalMb >= 1024 ? `${(dwTotalMb / 1024).toFixed(2)} GB` : `${dwTotalMb.toFixed(1)} MB`;
      const stateMap = { idle: "空闲就绪", generating: "生成中", reading: "预填充提示词", unloaded: "模型未加载" };
      $("ms-state").textContent = d.connected ? (stateMap[live.state] || live.state || "运行中") : "引擎未连接";

      // Context Gauge + Experts + RAM (prefer active session metrics over global latestReq)
      const activePrompt = Number(appState.lastMetrics?.ctx_used_tokens || appState.lastMetrics?.prompt_tokens || 0)
        || Number(live.prompt_tokens ?? 0);
      const ctxPct = ctxMax > 0 ? Math.min(100, Math.round((activePrompt / ctxMax) * 100)) : 0;
      $("mon-ctx-pct").textContent = `${ctxPct}%`;
      $("mon-ctx-frac").textContent = `${fmtTokens(activePrompt)} / ${fmtTokens(ctxMax)}`;
      $("mon-ctx-arc").style.strokeDashoffset = (289.03 - (289.03 * ctxPct) / 100).toFixed(2);

      if (expSlotsNum > 0 && expMibNum > 0) {
        const slotPart = expTotalNum > 0 ? `${expSlotsNum} / ${expTotalNum}` : `${expSlotsNum}`;
        $("mon-experts-val").textContent = `${slotPart} · ${(expMibNum / 1024).toFixed(1)} GB`;
      } else if (expSlotsNum > 0 && expTotalNum > 0) {
        $("mon-experts-val").textContent = `${expSlotsNum} / ${expTotalNum}`;
      } else if (expSlotsNum > 0) {
        $("mon-experts-val").textContent = `${expSlotsNum} 个`;
      } else if (expMibNum > 0) {
        $("mon-experts-val").textContent = `${(expMibNum / 1024).toFixed(1)} GB`;
      } else {
        $("mon-experts-val").textContent = "-";
      }
      // Match Strata monitor formula: expert_slots / experts, then elastic full MiB, then cache share of VRAM
      const expPct = (expSlotsNum > 0 && expTotalNum > 0)
        ? Math.min(100, (expSlotsNum / expTotalNum) * 100)
        : (expMibNum > 0 && expFullNum > 0)
          ? Math.min(100, (expMibNum / expFullNum) * 100)
          : (expMibNum > 0 && hw.gpu_mem_total > 0)
            ? Math.min(100, ((expMibNum * 1048576) / hw.gpu_mem_total) * 100)
            : 0;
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
        $("mon-req-foot").textContent = "等待本机推理引擎收到 API 请求…";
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

  export function currentLogPath() {
    const cfg = appState.selectedConfig;
    if (!cfg) return "";
    if (cfg.log_path) return cfg.log_path;
    return cfg.path ? String(cfg.path).replace(/\.json$/i, ".log") : "";
  }

  export async function refreshLogTail() {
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

  // 监控曲线悬停提示：显示曲线上对应时刻的数值（历史序列约每秒一个采样点）
  const sparkTip = document.createElement("div");
  sparkTip.className = "mon-spark-tip";
  sparkTip.style.display = "none";
  document.body.appendChild(sparkTip);
  document.addEventListener("mousemove", (e) => {
    const svg = e.target instanceof Element ? e.target.closest(".mon-spark") : null;
    if (!svg || !svg.dataset.series) { sparkTip.style.display = "none"; return; }
    const vals = svg.dataset.series.split(",").map(Number);
    if (!vals.length) { sparkTip.style.display = "none"; return; }
    const rect = svg.getBoundingClientRect();
    const frac = rect.width > 0 ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) : 0;
    const idx = Math.round(frac * (vals.length - 1));
    const v = vals[idx] ?? 0;
    const dec = Number(svg.dataset.dec ?? 1);
    const ago = vals.length - 1 - idx;
    const label = svg.dataset.label || "";
    const color = svg.dataset.color || "";
    let tipHtml = "";
    if (svg.dataset.series2) {
      const vals2 = svg.dataset.series2.split(",").map(Number);
      const idx2 = Math.round(frac * Math.max(0, vals2.length - 1));
      const v2 = vals2[idx2] ?? 0;
      const dec2 = Number(svg.dataset.dec2 ?? 0);
      const label2 = svg.dataset.label2 || "";
      const color2 = svg.dataset.color2 || "#3b82f6";
      tipHtml += `<div class="mon-spark-tip__row"><i class="mon-spark-tip__dot" style="background:${color || "#10b981"};"></i><b>${v.toFixed(dec)}${svg.dataset.unit ? " " + svg.dataset.unit : ""}</b>${label ? ` · ${label}` : ""}</div>`;
      tipHtml += `<div class="mon-spark-tip__row"><i class="mon-spark-tip__dot" style="background:${color2};"></i><b>${v2.toFixed(dec2)}${svg.dataset.unit2 ? " " + svg.dataset.unit2 : ""}</b>${label2 ? ` · ${label2}` : ""}</div>`;
      tipHtml += `<span class="mon-spark-tip__time">${ago === 0 ? "当前" : `约 ${ago} 秒前`}</span>`;
    } else {
      tipHtml = `<b>${v.toFixed(dec)}${svg.dataset.unit ? " " + svg.dataset.unit : ""}</b>`
        + (label ? ` · ${label}` : "")
        + `<br><span class="mon-spark-tip__time">${ago === 0 ? "当前" : `约 ${ago} 秒前`}</span>`;
    }
    sparkTip.innerHTML = tipHtml;
    sparkTip.style.display = "block";
    sparkTip.style.left = `${Math.min(window.innerWidth - 210, e.clientX + 14)}px`;
    sparkTip.style.top = `${e.clientY + 16}px`;
  });
  document.addEventListener("mouseleave", () => { sparkTip.style.display = "none"; }, true);
  $("mon-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, refreshMonitorDashboard));
  $("mon-all-req-btn").addEventListener("click", () => {
    patchState({ monAllRequests: !appState.monAllRequests });
    refreshMonitorDashboard();
  });
  $("log-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, refreshLogTail));
  $("ws-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, () => loadWorkspaceFiles(appState.wsSubPath || ".")));
  $("ws-open-explorer-btn").addEventListener("click", () => revealPath(appState.workdir));

  $("engine-toggle-btn").addEventListener("click", async () => {
    const snap = await invoke("get_runtime_snapshot");
    if (snap.cloud_mode || getActiveCloudMeta().active) {
      await disconnectCloudMode();
      return;
    }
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

