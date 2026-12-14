// Strata Desktop Lite — new conversation, serving view, assistant card, chat dispatch
import { activeConv, appendCompactNoticeCard, buildMessageFooter, clearApprovalDock, clearPendingQuote, makeConv, renderConversations, renderEmptyState, saveConversations } from "./30-conversations.js";
import { $, appPrompt, appState, esc, fmtSecs, fmtTokens, invoke, patchState, runRefresh, tauriDialog } from "./00-core.js";
import { applyAppearanceSettings, openSettingsModal, renderSettingsTools } from "./100-settings.js";
import { autoResizePrompt, closeAllPopovers, exportActiveConversation, openWebsitePreview, pickFolderForWorkdir, pickPreviewLocalFile, renderAttachments, runCompactCommand, showSlashHelpCard, startLoopCommand, stopLoopCommand, switchTab, updateEffortUI, updatePermissionUI } from "./40-nav-composer.js";
import { fillPromptPanel } from "./50-configs-prompt.js";
import { openRightDock } from "./20-preview-dock.js";
import { refreshRuntime, updateTelemetryDisplays } from "./80-monitor.js";
import { renderPlugins } from "./60-plugins-mcp.js";

  export async function createNewConversation() {
    if (appState.busy) return;
    stopLoopCommand(true);
    clearApprovalDock();
    await invoke("clear_chat");
    const defEff = appState.settings.default_reasoning_effort || "high";
    const defPerm = appState.settings.default_permission_mode || "default";
    try {
      updateEffortUI(await invoke("set_reasoning_effort", { effort: defEff }));
      updatePermissionUI(await invoke("set_permission_mode", { mode: defPerm }));
    } catch (e) {}
    const fresh = makeConv(appState.workdir);
    appState.conversations.unshift(fresh);
    patchState({ activeConvId: fresh.id });
    patchState({ lastMetrics: {} });
    renderEmptyState();
    renderConversations();
    updateTelemetryDisplays({});
    saveConversations();
    switchTab("chat");
  }

  $("new-chat-btn").addEventListener("click", createNewConversation);
  $("conv-new-mini").addEventListener("click", createNewConversation);

  $("plugin-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, async () => {
    patchState({ plugins: await invoke("get_plugins") });
    renderPlugins();
  }));

  $("plugin-create-btn").addEventListener("click", async () => {
    const id = $("new-plugin-id").value.trim();
    if (!id) return;
    patchState({
      plugins: await invoke("create_plugin_template", {
        id,
        name: $("new-plugin-name").value.trim(),
        description: $("new-plugin-desc").value.trim(),
      }),
    });
    $("new-plugin-id").value = "";
    $("new-plugin-name").value = "";
    $("new-plugin-desc").value = "";
    renderPlugins();
  });

  $("plugin-import-btn").addEventListener("click", async () => {
    if (!tauriDialog?.open) return;
    const picked = await tauriDialog.open({ multiple: false, filters: [{ name: "Plugin Zip", extensions: ["zip"] }] });
    if (typeof picked === "string" && picked) {
      patchState({ plugins: await invoke("import_plugin_archive", { zipPath: picked }) });
      renderPlugins();
    }
  });

  $("send-btn").addEventListener("click", async (e) => {
    if (!appState.busy) return;
    e.preventDefault();
    await invoke("stop_chat");
  });

  $("chat-thread").addEventListener("click", (e) => {
    const copyBtn = e.target.closest(".copy-btn");
    if (copyBtn) {
      const code = copyBtn.closest("pre")?.querySelector("code")?.textContent || "";
      navigator.clipboard?.writeText(code);
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
      return;
    }
    const head = e.target.closest(".tool-card__head");
    if (head) head.closest(".tool-card").classList.toggle("is-open");
  });

  export function scrollBottom() {
    const sc = $("chat-scroll");
    sc.scrollTop = sc.scrollHeight;
  }

  // ---- Fig 11 API Serving View ----
  export function renderServingRequests() {
    const d = appState.servingState;
    if (!d) return;
    const reqs = Array.isArray(d.requests) ? d.requests : [];
    const q = ($("srv-req-search").value || "").trim().toLowerCase();
    const f = appState.servingFilter || "all";
    const filtered = reqs.filter((r) => {
      if (f === "active" && r.state !== "generating") return false;
      if (f === "done" && r.state !== "done") return false;
      if (f === "error" && r.state !== "error") return false;
      if (q && !`${r.client} ${r.model} ${r.id} ${r.endpoint}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const wrap = $("srv-req-list-wrap");
    if (!filtered.length) {
      wrap.innerHTML = `<div class="empty-state" style="margin:24px auto;"><p class="muted">暂无匹配的 API 请求记录。外部客户端通过上述地址调用时，会实时记录在这里。</p></div>`;
      return;
    }
    wrap.innerHTML = `
      <div class="mon-table-wrap">
        <table class="mon-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>客户端 / 端点</th>
              <th>模型</th>
              <th>状态</th>
              <th>输入 / 输出</th>
              <th>耗时</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.map((r) => `
              <tr>
                <td>${esc(new Date(r.at_ms).toLocaleTimeString("zh-CN"))}</td>
                <td>${esc(r.client)} <span class="muted">${esc(r.endpoint)}</span></td>
                <td>${esc(r.model)}</td>
                <td><span class="mon-status-chip">${esc(r.state === "done" ? "完成" : r.state === "generating" ? "生成中" : "错误")}</span></td>
                <td>${fmtTokens(r.tokens_in)} / ${fmtTokens(r.tokens_out)}</td>
                <td>${r.duration_ms ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-"}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  }

  export let servingRefreshInFlight = null;
  export function refreshServingView() {
    if (servingRefreshInFlight) return servingRefreshInFlight;
    servingRefreshInFlight = refreshServingViewInner().finally(() => {
      servingRefreshInFlight = null;
    });
    return servingRefreshInFlight;
  }

  export async function refreshServingViewInner() {
    try {
      const d = await invoke("get_serving_state");
      patchState({ servingState: d });
      $("srv-base-url").textContent = d.local_url;
      $("srv-model-id").textContent = d.model_id || "尚未选择模型";
      $("srv-lan-row").hidden = !d.lan_sharing;
      $("srv-lan-url").textContent = d.lan_url || `http://<本机局域网IP>:${d.port}/v1`;
      $("srv-lan-toggle").textContent = d.lan_sharing ? "停止局域网共享" : "在局域网共享";
      $("srv-lan-hint").textContent = d.lan_sharing ? `监听 0.0.0.0:${d.port}（局域网设备可访问）` : "仅限本机访问 (127.0.0.1)";
      $("srv-pause-btn").textContent = d.pause_serving ? "恢复服务" : "暂停服务";

      const dot = $("srv-status-dot");
      if (!d.running || d.pause_serving) {
        dot.dataset.state = "offline";
        $("srv-status-text").textContent = d.pause_serving ? "API 已暂停接收新请求" : (d.last_error || "API 未启动");
      } else if (d.model_ready) {
        dot.dataset.state = "ready";
        $("srv-status-text").textContent = "API 正在监听 · 模型已就绪";
      } else {
        dot.dataset.state = "busy";
        $("srv-status-text").textContent = "API 正在监听 · 模型尚未启动";
      }

      $("srv-key-hint").textContent = d.api_key_set ? `已启用密钥鉴权（${d.api_key_hint || "****"}）` : "未设置（本机免密钥直连）";
      $("srv-key-clear-btn").hidden = !d.api_key_set;
      $("srv-req-summary").textContent = `${d.stats_running} 进行中 · ${d.stats_queued} 排队中 · ${d.stats_completed} 已完成`;
      renderServingRequests();
    } catch (e) {
      const dot = $("srv-status-dot");
      const text = $("srv-status-text");
      if (dot) dot.dataset.state = "offline";
      if (text) text.textContent = `刷新失败：${e}`;
      throw e;
    }
  }

  $("srv-copy-url").addEventListener("click", () => navigator.clipboard?.writeText($("srv-base-url").textContent || ""));
  $("srv-copy-lan").addEventListener("click", () => navigator.clipboard?.writeText($("srv-lan-url").textContent || ""));
  $("srv-copy-model").addEventListener("click", () => navigator.clipboard?.writeText($("srv-model-id").textContent || ""));
  $("srv-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, refreshServingView));
  $("srv-lan-toggle").addEventListener("click", async () => {
    const next = !(appState.servingState?.lan_sharing);
    await invoke("set_serving_config", { lanSharing: next });
    await refreshServingView().catch(() => {});
  });
  $("srv-pause-btn").addEventListener("click", async () => {
    const next = !(appState.servingState?.pause_serving);
    await invoke("set_serving_config", { pauseServing: next });
    await refreshServingView().catch(() => {});
  });
  $("srv-key-set-btn").addEventListener("click", async () => {
    const k = await appPrompt({
      title: "设置 API 访问密钥",
      msg: "请输入新的 Strata API 访问密钥（留空取消）：",
      defaultValue: "sk-strata-" + Math.random().toString(36).slice(2, 12),
      okText: "保存密钥",
    });
    if (!k || !k.trim()) return;
    await invoke("set_serving_config", { apiKey: k.trim() });
    await refreshServingView().catch(() => {});
  });
  $("srv-key-clear-btn").addEventListener("click", async () => {
    await invoke("set_serving_config", { clearKey: true });
    await refreshServingView().catch(() => {});
  });
  $("srv-filter-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sfilter]");
    if (!btn) return;
    patchState({ servingFilter: btn.dataset.sfilter });
    $("srv-filter-pills").querySelectorAll("button").forEach((b) => b.classList.toggle("is-active", b === btn));
    renderServingRequests();
  });
  $("srv-req-search").addEventListener("input", renderServingRequests);
  $("srv-connect-btn").addEventListener("click", () => {
    const baseUrl = appState.servingState?.local_url || "http://127.0.0.1:47831/v1";
    const mid = appState.servingState?.model_id || appState.selectedConfig?.model_name || "YOUR_MODEL_ID";
    $("ca-url").textContent = baseUrl;
    $("ca-model").textContent = mid;
    $("ca-snippet").textContent = `curl ${baseUrl}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  ${appState.servingState?.api_key_set ? '-H "Authorization: Bearer YOUR_API_KEY" \\\n  ' : ""}-d '${JSON.stringify({ model: mid, messages: [{ role: "user", content: "Hello" }] }, null, 2)}'`;
    $("connect-app-modal").hidden = false;
  });
  $("connect-app-close").addEventListener("click", () => { $("connect-app-modal").hidden = true; });
  $("connect-app-modal").addEventListener("click", (e) => { if (e.target === $("connect-app-modal")) $("connect-app-modal").hidden = true; });
  $("ca-copy-btn").addEventListener("click", () => {
    navigator.clipboard?.writeText($("ca-snippet").textContent || "");
    $("ca-copy-btn").textContent = "已复制";
    setTimeout(() => { $("ca-copy-btn").textContent = "复制配置命令"; }, 1200);
  });

  export function createAssistantCard() {
    const card = document.createElement("div");
    card.className = "msg msg--assistant";

    // Collapsible work summary matching Fig 1 ("已工作 25 秒 >")
    const summaryEl = document.createElement("details");
    summaryEl.className = "work-summary";
    summaryEl.open = false;
    summaryEl.innerHTML = `
      <summary class="work-summary__head">
        <span class="work-summary__label">准备中…</span>
        <span class="work-summary__chev">›</span>
      </summary>
      <div class="work-summary__drawer">
        <div class="think-box__body" hidden></div>
        <div class="tools-wrap"></div>
      </div>`;

    const todoEl = document.createElement("div");
    todoEl.className = "todo-card";
    todoEl.hidden = true;

    const urgentWrap = document.createElement("div");
    urgentWrap.className = "urgent-prompts";

    const mdEl = document.createElement("div");
    mdEl.className = "md-body";

    const previewsWrap = document.createElement("div");
    previewsWrap.className = "preview-cards-wrap";

    const footEl = document.createElement("div");
    footEl.className = "msg-foot";
    const telEl = document.createElement("span");
    telEl.className = "telemetry-line";
    footEl.append(telEl);

    card.append(summaryEl, todoEl, urgentWrap, mdEl, previewsWrap, footEl);
    $("chat-thread").append(card);

    return {
      card,
      summaryEl,
      summaryLabel: summaryEl.querySelector(".work-summary__label"),
      thinkBody: summaryEl.querySelector(".think-box__body"),
      toolsWrap: summaryEl.querySelector(".tools-wrap"),
      todoEl,
      urgentWrap,
      mdEl,
      previewsWrap,
      footEl,
      telEl,
      thinkingText: "",
      answerText: "",
      telemetryLine: "",
      statsSummary: "",
      totalOutTokens: 0,
      lastTokS: 0,
      toolCards: new Map(),
      toolHistory: [],
      todos: [],
      previews: [],
      startedAt: Date.now(),
      ticker: null,
      activeToolName: "",
      lastStep: 0,
    };
  }

  export function startWorkTicker(a) {
    a.ticker = setInterval(() => {
      const sec = Math.max(0, Math.round((Date.now() - a.startedAt) / 1000));
      const hint = a.activeToolName ? ` · 正在调用 ${a.activeToolName}` : " · 思考中";
      a.summaryLabel.textContent = `正在工作 ${sec} 秒${hint}`;
    }, 500);
  }

  export function finishWorkSummary(a, elapsedMs) {
    if (a.ticker) {
      clearInterval(a.ticker);
      a.ticker = null;
    }
    const ms = elapsedMs ?? (Date.now() - a.startedAt);
    const toolCnt = a.toolHistory.length;
    const text = toolCnt > 0
      ? `已工作 ${fmtSecs(ms)} · 执行 ${toolCnt} 步操作`
      : `已工作 ${fmtSecs(ms)}`;
    a.summaryLabel.textContent = text;
    return { text, ms };
  }

  export function setBusy(flag) {
    patchState({ busy: flag });
    const sendBtn = $("send-btn");
    sendBtn.classList.toggle("is-stop", flag);
    sendBtn.title = flag ? "停止生成" : "发送 (Enter)";
    sendBtn.querySelector(".send-icon").hidden = flag;
    sendBtn.querySelector(".stop-icon").hidden = !flag;
    if (appState.liveTimer) {
      clearInterval(appState.liveTimer);
      patchState({ liveTimer: null });
    }
    if (flag) {
      patchState({ liveMetrics: {} });
      patchState({ liveTimer: setInterval(refreshRuntime, 1000) });
      refreshRuntime();
    } else {
      patchState({ liveMetrics: null });
    }
  }

  export function commitAssistantToConv(elapsedMs) {
    const a = appState.activeAssistant;
    if (!a) return;
    const { text: summaryText, ms } = finishWorkSummary(a, elapsedMs);
    const statParts = [];
    if (a.totalOutTokens > 0) statParts.push(`${fmtTokens(a.totalOutTokens)} 个词元`);
    if (a.lastTokS > 0) statParts.push(`${a.lastTokS.toFixed(1)} 词元/秒`);
    statParts.push(fmtSecs(ms));
    const statsSummary = statParts.join(" · ");

    const conv = activeConv();
    const ent = {
      role: "assistant",
      text: a.answerText,
      thinking: a.thinkingText,
      tools: a.toolHistory,
      todos: a.todos,
      previews: a.previews,
      summaryText,
      elapsedMs: ms,
      telemetryLine: a.telemetryLine,
      statsSummary,
    };
    const entIdx = conv.entries.push(ent) - 1;
    a.footEl.replaceWith(buildMessageFooter(ent, entIdx));
    conv.updatedAt = Date.now();
    saveConversations();
    renderConversations();
  }

  export async function dispatchPromptSubmission(text, atts) {
    $("prompt-input").value = "";
    autoResizePrompt();
    patchState({ attachments: [] });
    renderAttachments();
    closeAllPopovers();

    const trimmed = String(text || "").trim();
    if (trimmed.startsWith("/")) {
      const m = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
      const cmd = (m?.[1] || "").toLowerCase();
      const rest = (m?.[2] || "").trim();
      if (cmd === "/compact") { await runCompactCommand(); return; }
      if (cmd === "/new" || cmd === "/clear") { await createNewConversation(); return; }
      if (cmd === "/stop") { stopLoopCommand(true); await invoke("stop_chat"); return; }
      if (cmd === "/export") { await exportActiveConversation(); return; }
      if (cmd === "/settings") { openSettingsModal("appearance"); return; }
      if (cmd === "/model" || cmd === "/tune" || cmd === "/models") { switchTab("models"); return; }
      if (cmd === "/serve") { switchTab("serving"); return; }
      if (cmd === "/monitor") { switchTab("monitor"); return; }
      if (cmd === "/plugins") { switchTab("plugins"); return; }
      if (cmd === "/skills") { openSettingsModal("tools"); return; }
      if (cmd === "/workspace") { switchTab("workspace"); return; }
      if (cmd === "/workdir") { await pickFolderForWorkdir(false); return; }
      if (cmd === "/prompt") { switchTab("models"); return; }
      if (cmd === "/theme") { $("theme-btn").click(); return; }
      if (cmd === "/focus") {
        appState.settings.focus_mode = !appState.settings.focus_mode;
        applyAppearanceSettings(appState.settings);
        invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
        return;
      }
      if (cmd === "/preview") { await pickPreviewLocalFile(); return; }
      if (cmd === "/website") { openWebsitePreview(rest); return; }
      if (cmd === "/loop") { startLoopCommand(rest); return; }
      if (cmd === "/help") { showSlashHelpCard(); return; }
      if (["/goal", "/plan", "/research", "/time-skip"].includes(cmd) && !rest) {
        appendCompactNoticeCard({ ok: false, message: `请在 ${cmd} 后输入具体内容，例如：${cmd} 整理当前项目结构并验证构建` });
        return;
      }
      const customCmd = (appState.harness?.commands || [])
        .find((c) => c.name && `/${c.name}`.toLowerCase() === cmd);
      if (customCmd) {
        const expanded = (customCmd.template || "").replace(/\$ARGUMENTS/g, rest).trim();
        text = expanded || rest;
      }
    }

    let sendText = text;
    let displayText = trimmed;
    if (appState.pendingQuote) {
      const q = appState.pendingQuote;
      sendText = `> 引用(${q.role === "assistant" ? "助手" : "用户"}): ${q.text}\n\n${text}`;
      clearPendingQuote();
    }

    const empty = $("empty-state");
    if (empty) empty.remove();

    const conv = activeConv();
    if (conv.title === "新对话" && sendText && appState.settings.auto_chat_title !== false) {
      conv.title = (displayText || sendText).slice(0, 26);
    }
    const userEnt = {
      role: "user",
      text: displayText,
      attachments: atts.map((a) => ({ name: a.name, kind: a.kind })),
    };
    const userIdx = conv.entries.push(userEnt) - 1;
    conv.turns = (conv.turns || 0) + 1;
    conv.updatedAt = Date.now();
    saveConversations();
    renderConversations();

    const userMsg = document.createElement("div");
    userMsg.className = "msg msg--user";
    const attHtml = atts.length
      ? `<div class="msg__atts">${atts.map((a) => `<span class="msg__att-tag">${esc(a.name)}</span>`).join("")}</div>`
      : "";
    userMsg.innerHTML = `${attHtml}<div class="msg__bubble">${esc(displayText || "(已附加文件)")}</div>`;
    userMsg.append(buildMessageFooter(userEnt, userIdx));
    $("chat-thread").append(userMsg);

    patchState({ activeAssistant: createAssistantCard() });
    startWorkTicker(appState.activeAssistant);
    setBusy(true);
    scrollBottom();

    try {
      await invoke("send_chat", { message: sendText, attachments: atts });
    } catch (err) {
      appState.activeAssistant.mdEl.innerHTML += `<p style="color:var(--st-danger)">${esc(err)}</p>`;
      commitAssistantToConv();
      patchState({ activeAssistant: null });
      setBusy(false);
    }
  }

  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("prompt-input").value.trim();
    const atts = appState.attachments.slice();
    if (!text && !atts.length) return;

    if (appState.busy) {
      const mode = appState.settings.while_busy || "wait";
      if (mode === "queue") {
        appState.queuedMessages.push({ text, atts });
        $("prompt-input").value = "";
        patchState({ attachments: [] });
        renderAttachments();
        return;
      }
      if (mode === "interject") {
        appState.queuedMessages.unshift({ text, atts });
        $("prompt-input").value = "";
        patchState({ attachments: [] });
        renderAttachments();
        await invoke("stop_chat");
        return;
      }
      return;
    }

    await dispatchPromptSubmission(text, atts);
  });

  export async function applyWorkspaceLayout(layout, syncTools = false) {
    const mode = layout === "knowledge" ? "knowledge" : "engineering";
    document.body.dataset.layout = mode;
    const pill = $("layout-mode-btn");
    if (pill) {
      pill.textContent = mode === "knowledge" ? "📚 知识工作" : "🛠 软件工程";
    }
    if (mode === "knowledge") {
      if (appState.activeTab === "serving") switchTab("chat");
      if (!$("preview-drawer").hidden && (appState.activeDockTab === "terminal" || appState.activeDockTab === "changes")) {
        openRightDock("context");
      }
    }
    if (!activeConv().entries?.length && $("empty-state")) {
      renderEmptyState();
    }
    updateTelemetryDisplays(appState.lastMetrics);

    if (syncTools && appState.settings.layout_sync_tools && Array.isArray(appState.plugins)) {
      const targetEnabled = mode === "engineering";
      for (const id of ["strata-shell-jobs", "strata-visual-browser"]) {
        const p = appState.plugins.find((x) => x.manifest.id === id);
        if (p && p.manifest.enabled !== targetEnabled) {
          try {
            patchState({ plugins: await invoke("set_plugin_enabled", { id, enabled: targetEnabled }) });
          } catch (e) {}
        }
      }
      renderPlugins();
      if (!$("settings-modal").hidden) renderSettingsTools();
    }
  }

  $("layout-mode-btn").addEventListener("click", async () => {
    const next = (appState.settings.workspace_layout || "engineering") === "engineering" ? "knowledge" : "engineering";
    appState.settings.workspace_layout = next;
    await applyWorkspaceLayout(next, true);
    try {
      patchState({ settings: await invoke("save_app_settings", { settings: appState.settings }) });
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
    } catch (e) {}
  });

