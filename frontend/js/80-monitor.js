// Strata Desktop Lite — telemetry, runtime refresh, monitor dashboard, log tail
import { activeConv } from "./30-conversations.js";
import { $, appState, esc, fmtTokens, invoke, loadDailyTokens, patchState, runRefresh } from "./00-core.js";
import { loadWorkspaceFiles } from "./70-workspace.js";
import { makeSparkline } from "./10-highlight.js";
import { revealPath } from "./50-configs-prompt.js";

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
    const sessionTokens = m.session_tokens ?? conv.sessionTokens ?? 0;
    const cachePct = promptTokens > 0 ? Math.min(100, Math.round((reusedTokens / promptTokens) * 100)) : 0;
    const ctxLimit = appState.maxContext || 262144;
    const ctxPct = ctxLimit > 0 ? Math.min(100, (promptTokens / ctxLimit) * 100) : 0;
    const daily = loadDailyTokens();
    const isKnowledge = (appState.settings.workspace_layout || "engineering") === "knowledge";

    $("top-perf-speed").textContent = isKnowledge
      ? `${tokS.toFixed(1)} 词元/秒`
      : `${tokS.toFixed(1)} tok/s · ${Math.round(ppts)} ppts`;
    $("top-perf-ctx").textContent = `${fmtTokens(promptTokens)} / ${fmtTokens(ctxLimit)}`;
    $("top-ctx-fill").style.width = `${ctxPct.toFixed(1)}%`;

    $("cs-turns-text").textContent = isKnowledge
      ? `${turns} 轮对话 · ${tokS.toFixed(1)} 词元/秒`
      : `${turns} 轮 ${steps} 步 · ${tokS.toFixed(1)} tok/s`;
    $("cs-cache-text").textContent = `${fmtTokens(promptTokens)} · 缓存 ${cachePct}%`;
    $("cs-pct-text").textContent = `${ctxPct.toFixed(1)}%`;
    $("cs-ring-fg").style.strokeDashoffset = (31.42 - (31.42 * ctxPct) / 100).toFixed(2);
    $("cs-daily-text").textContent = `今日 ${fmtTokens(daily)} · 会话 ${fmtTokens(sessionTokens)}`;
  }

  export async function refreshRuntime() {
    try {
      const [snap, sess] = await Promise.all([invoke("get_runtime_snapshot"), invoke("get_session_overview")]);
      const h = snap.health;
      patchState({ runningEngine: Boolean(snap.managed_pid || h) });
      if (h?.max_context) patchState({ maxContext: Number(h.max_context) });

      let state = "offline";
      let text = "引擎未启动";
      const live = snap.metrics?.live || {};
      const liveState = String(live.state || "");
      const engineActive = sess.busy || snap.status?.busy || liveState === "decoding" || liveState === "generating" || liveState === "reading";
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

      ["sb-engine-dot", "topbar-status-dot", "cs-dot"].forEach((id) => { $(id).dataset.state = state; });
      $("cs-ready-text").textContent = text;
      if (h?.model) {
        $("topbar-model-name").textContent = h.model;
        $("sb-model-sub").textContent = `${text} · ${h.model}`;
      } else if (appState.selectedConfig) {
        $("sb-model-sub").textContent = `${text} · ${appState.selectedConfig.model_name}`;
      }

      $("engine-toggle-btn").textContent = snap.managed_pid ? "停止" : (h ? "外部运行" : "启动");
      $("engine-toggle-btn").disabled = Boolean(h && !snap.managed_pid);

      const hwMetrics = snap.metrics?.hardware || {};
      const latestReq = Array.isArray(snap.metrics?.requests) ? (snap.metrics.requests[0] || {}) : {};
      const baseM = (sess.last_metrics && Object.keys(sess.last_metrics).length ? sess.last_metrics : appState.lastMetrics) || {};
      const liveTokS = typeof live.tok_s === "number" && live.tok_s > 0
        ? live.tok_s
        : (typeof hwMetrics.tok_s === "number" && hwMetrics.tok_s > 0 ? hwMetrics.tok_s : (appState.liveMetrics?.stream_tok_s || latestReq.decode_tok_s || baseM.tok_s || 0));
      const livePpts = typeof live.prefill_tok_s_mean === "number" && live.prefill_tok_s_mean > 0
        ? live.prefill_tok_s_mean
        : (latestReq.prompt_tokens && latestReq.prompt_ms
            ? (latestReq.prompt_tokens / (latestReq.prompt_ms / 1000))
            : (baseM.prompt_tok_s || 0));
      const livePromptTok = live.prompt_tokens ?? latestReq.prompt_tokens ?? baseM.prompt_tokens ?? 0;
      const liveReused = live.reused ?? latestReq.reused ?? baseM.reused_tokens ?? 0;

      const merged = {
        ...baseM,
        turns: sess.turn_count ?? baseM.turns,
        steps: sess.step_count ?? baseM.steps,
        session_tokens: sess.session_tokens ?? baseM.session_tokens,
        tok_s: Number(liveTokS || 0),
        prompt_tok_s: Number(livePpts || 0),
        prompt_tokens: Number(livePromptTok || 0),
        reused_tokens: Number(liveReused || 0),
      };
      if (snap.metrics || Object.keys(merged).length) {
        patchState({ lastMetrics: merged });
        queueTelemetryDisplays(merged);
      }
    } catch (e) {}
  }

  // ---- Fig 2 Strata-Grade Monitor Dashboard ----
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
      $("mon-model-heading").textContent = `${appState.selectedConfig?.shape_title || "Strata"} · ${modelId}`;
      $("mon-model-sub").textContent = `${fmtTokens(ctxMax)} 上下文 · ${new Date().toLocaleString("zh-CN")}`;

      const lastReq = reqs[0] || {};
      const decTokS = live.tok_s ?? lastReq.decode_tok_s ?? appState.lastMetrics?.tok_s ?? 0;
      const ppts = live.prefill_tok_s_mean ?? appState.lastMetrics?.prompt_tok_s ?? (lastReq.prompt_tokens && lastReq.prompt_ms ? (lastReq.prompt_tokens / (lastReq.prompt_ms / 1000)) : 0);

      const vramUsedGb = (hw.gpu_mem_used || 0) / (1024 ** 3);
      const vramTotalGb = Math.max(0.1, (hw.gpu_mem_total || 1) / (1024 ** 3));
      const ramUsedGb = (hw.ram_used || 0) / (1024 ** 3);
      const ramTotalGb = Math.max(0.1, (hw.ram_total || 1) / (1024 ** 3));
      const expSlots = eng.expert_slots ?? "-";

      const cards = [
        {
          title: "速度", badge: d.connected ? "实测" : "最近会话",
          big: `${Number(decTokS).toFixed(1)}`, unit: "词元/秒",
          rightBig: `${Math.round(ppts)}`, rightUnit: "词元/秒",
          sub: "上次请求的解码 · 右侧为预填充",
          spark: makeSparkline(hist.tok_s, "#10b981", "rgba(16,185,129,.16)"),
        },
        {
          title: "GPU 负载", badge: "实测",
          big: `${Math.round(hw.gpu_util || 0)}`, unit: "%",
          sub: hw.gpu_name || "GPU",
          spark: makeSparkline(hist.gpu_util, "#10b981", "rgba(16,185,129,.18)", 100),
        },
        {
          title: "显存", badge: "实测",
          big: `${vramUsedGb.toFixed(1)}`, unit: `/ ${vramTotalGb.toFixed(0)} GB`,
          sub: expSlots !== "-" ? `已缓存 ${expSlots} 个专家` : "GPU VRAM 已分配",
          spark: makeSparkline(hist.gpu_mem_used, "#14b8a6", "rgba(20,184,166,.18)", vramTotalGb),
        },
        {
          title: "GPU 温度", badge: "实测",
          big: `${Math.round(hw.gpu_temp || 0)}`, unit: "°C",
          sub: hw.gpu_name || "核心温度",
          spark: makeSparkline(hist.gpu_temp, "#f59e0b", "rgba(245,158,11,.15)", 95),
        },
        {
          title: "功率", badge: "实测",
          big: `${Math.round(hw.gpu_power || 0)}`, unit: "W",
          sub: hw.gpu_power_limit ? `/ ${Math.round(hw.gpu_power_limit)} W 上限` : "实时功耗",
          spark: makeSparkline(hist.gpu_power, "#10b981", "rgba(16,185,129,.15)", hw.gpu_power_limit || 300),
        },
        {
          title: "PCIe", badge: "实测",
          big: hw.gpu_pcie_gen ? `Gen${hw.gpu_pcie_gen}` : "-", unit: hw.gpu_pcie_width ? `x${hw.gpu_pcie_width}` : "",
          sub: `传输至 GPU ${Number(hw.gpu_pcie_rx_mb || 0).toFixed(1)} MB/s`,
          spark: makeSparkline(hist.gpu_pcie_rx_mb, "#3b82f6", "rgba(59,130,246,.16)"),
        },
        {
          title: "CPU", badge: "实测",
          big: `${Math.round(hw.cpu || 0)}`, unit: "%",
          sub: `${hw.cpu_name || "CPU"} · ${hw.cpu_threads || "-"} threads`,
          spark: makeSparkline(hist.cpu, "#10b981", "rgba(16,185,129,.16)", 100),
        },
        {
          title: "磁盘读取", badge: d.connected ? "实测" : "本地",
          big: `${Number(hw.disk_read_mb || 0).toFixed(1)}`, unit: "MB/s",
          sub: `写入 ${Number(hw.disk_write_mb || 0).toFixed(1)} MB/s`,
          spark: makeSparkline(hist.disk_read_mb, "#3b82f6", "rgba(59,130,246,.16)"),
        },
      ];

      $("mon-cards-grid").innerHTML = cards.map((c) => `
        <div class="mon-card">
          <div class="mon-card__top"><span>${esc(c.title)}</span><span class="mon-card__badge">${esc(c.badge)}</span></div>
          <div class="mon-card__vals">
            <div><span class="mon-card__big">${esc(c.big)}</span><span class="mon-card__unit">${esc(c.unit)}</span></div>
            ${c.rightBig ? `<div><span class="mon-card__big" style="font-size:20px;">${esc(c.rightBig)}</span><span class="mon-card__unit">${esc(c.rightUnit)}</span></div>` : ""}
          </div>
          <div class="mon-card__sub" title="${esc(c.sub)}">${esc(c.sub)}</div>
          ${c.spark}
        </div>`).join("");

      $("ms-energy").textContent = `${Number(hw.energy_wh || 0).toFixed(1)} Wh`;
      $("ms-cost").textContent = `¥${Number(hw.cost_rmb || 0).toFixed(2)}`;
      $("ms-fan").textContent = hw.gpu_fan != null ? `${Math.round(hw.gpu_fan)}%` : "-";
      $("ms-clock").textContent = hw.gpu_clock_mhz != null ? `${Math.round(hw.gpu_clock_mhz)} MHz` : "-";
      const stateMap = { idle: "空闲就绪", generating: "生成中", reading: "预填充提示词", unloaded: "模型未加载" };
      $("ms-state").textContent = d.connected ? (stateMap[live.state] || live.state || "运行中") : "引擎未连接";

      // Context Gauge + Experts + RAM
      const activePrompt = live.prompt_tokens ?? lastReq.prompt_tokens ?? appState.lastMetrics?.prompt_tokens ?? 0;
      const ctxPct = ctxMax > 0 ? Math.min(100, Math.round((activePrompt / ctxMax) * 100)) : 0;
      $("mon-ctx-pct").textContent = `${ctxPct}%`;
      $("mon-ctx-frac").textContent = `${fmtTokens(activePrompt)} / ${fmtTokens(ctxMax)}`;
      $("mon-ctx-arc").style.strokeDashoffset = (289.03 - (289.03 * ctxPct) / 100).toFixed(2);

      const expMib = eng.expert_cache_mib;
      const expFull = eng.expert_cache_full_mib;
      $("mon-experts-val").textContent = expSlots !== "-" && expMib != null ? `${expSlots} · ${(expMib / 1024).toFixed(1)} GB` : "-";
      const expPct = expFull ? Math.min(100, (expMib / expFull) * 100) : 0;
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
        $("mon-req-foot").textContent = "等待本机 Strata 引擎收到 API 请求…";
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

