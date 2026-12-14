// Strata Desktop Lite — init(), resizers, boot
import { activeConv, loadConversations, renderConversationThread, renderConversations, renderTodoStages, switchConversation, upsertPreviewArtifact } from "./30-conversations.js";
import { $, addDailyTokens, appState, applyThemeChoice, esc, invoke, notifyBackground, patchState, playDoneChime, stripWinPrefix, tauriEvent } from "./00-core.js";
import { applyAppearanceSettings } from "./100-settings.js";
import { autoResizePrompt, updateEffortUI, updatePermissionUI } from "./40-nav-composer.js";
import { commitAssistantToConv, dispatchPromptSubmission, refreshServingView, scrollBottom, setBusy } from "./90-chat-serving.js";
import { fillPromptPanel, renderProfileSelect, updateWorkdirUI } from "./50-configs-prompt.js";
import { openPreviewDrawer, refreshDockContext } from "./20-preview-dock.js";
import { queueTelemetryDisplays, refreshRuntime, updateTelemetryDisplays } from "./80-monitor.js";
import { renderMarkdown } from "./10-highlight.js";
import { renderMcpServers, renderPlugins } from "./60-plugins-mcp.js";

  export async function init() {
    if (tauriEvent?.listen) {
      await tauriEvent.listen("chat:reasoning", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.thinkBody.hidden = false;
        a.thinkingText += payload.delta || "";
        a.thinkBody.textContent = a.thinkingText;
        a.thinkBody.scrollTop = a.thinkBody.scrollHeight;
      });
      await tauriEvent.listen("chat:content", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.activeToolName = "";
        const step = payload.step || 0;
        if (step !== a.lastStep) {
          a.lastStep = step;
          if (a.answerText.trim()) a.answerText += "\n\n";
        }
        a.answerText += payload.delta || "";
        a.mdEl.innerHTML = renderMarkdown(a.answerText);
        scrollBottom();
      });
      await tauriEvent.listen("chat:tool_start", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.activeToolName = payload.name || "";
        const tc = document.createElement("div");
        tc.className = "tool-card";
        const argStr = JSON.stringify(payload.args || {});
        tc.innerHTML = `
          <div class="tool-card__head">
            <span class="tool-card__name">${esc(payload.name)}</span>
            <span class="tool-card__preview">${esc(argStr)}</span>
            <span class="tool-badge tool-badge--run">运行中</span>
          </div>
          <div class="tool-card__body">${esc("ARGS:\n" + argStr)}</div>`;
        a.toolsWrap.append(tc);
        a.toolCards.set(payload.id, { el: tc, name: payload.name, args: payload.args || {}, argStr });
      });
      await tauriEvent.listen("chat:tool_confirm", ({ payload }) => {
        notifyBackground("Strata 需要您的批准", `${payload.name || "工具"}: ${payload.reason || "请确认是否执行"}`);
        playDoneChime();
        const bar = document.createElement("div");
        bar.className = "confirm-bar";
        bar.innerHTML = `
          <div><strong>${esc(payload.reason || "需要确认执行该操作")}</strong> (${esc(payload.name)})</div>
          <div class="confirm-bar__cmd">${esc(JSON.stringify(payload.args || {}))}</div>
          <div class="confirm-bar__row">
            <button class="st-btn st-btn--sm st-btn--primary confirm-allow-btn" type="button">允许执行</button>
            <button class="st-btn st-btn--sm confirm-always-btn" type="button" title="本对话内同类操作不再询问">本对话内始终允许</button>
            <button class="st-btn st-btn--sm st-btn--danger confirm-deny-btn" type="button">拒绝</button>
          </div>`;
        const dock = $("approval-dock");
        const close = () => {
          bar.remove();
          if (!dock.children.length) dock.hidden = true;
        };
        bar.querySelector(".confirm-allow-btn").addEventListener("click", async () => {
          close();
          await invoke("resolve_tool_confirm", { confirmId: payload.confirm_id, approved: true });
        });
        bar.querySelector(".confirm-always-btn").addEventListener("click", async () => {
          close();
          await invoke("always_allow_tool", { confirmId: payload.confirm_id, toolName: payload.name || "" });
        });
        bar.querySelector(".confirm-deny-btn").addEventListener("click", async () => {
          close();
          await invoke("resolve_tool_confirm", { confirmId: payload.confirm_id, approved: false });
        });
        dock.hidden = false;
        dock.append(bar);
        dock.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
      await tauriEvent.listen("chat:ask_user", ({ payload }) => {
        notifyBackground("Strata 需要您的答复", payload.question || "请选择下一步方案");
        const dock = $("approval-dock");
        const box = document.createElement("div");
        box.className = "ask-card";
        const opts = Array.isArray(payload.options) ? payload.options : [];
        box.innerHTML = `
          <div><strong>需要你的决定：</strong>${esc(payload.question || "")}</div>
          <div class="ask-options">${opts.map((o) => `<button class="st-btn st-btn--sm" type="button">${esc(o)}</button>`).join("")}<button class="st-btn st-btn--sm ask-other-btn" type="button">其他…</button></div>
          <div class="ask-custom" hidden>
            <input class="st-input ask-custom-input" type="text" placeholder="输入自定义回答，回车提交…">
            <button class="st-btn st-btn--sm st-btn--primary ask-custom-send" type="button">提交</button>
          </div>`;
        const answer = async (ans) => {
          box.remove();
          if (!dock.children.length) dock.hidden = true;
          await invoke("resolve_ask_user", { askId: payload.ask_id, answer: ans });
        };
        box.querySelectorAll(".ask-options > button:not(.ask-other-btn)").forEach((btn) => {
          btn.addEventListener("click", () => answer(btn.textContent));
        });
        const customWrap = box.querySelector(".ask-custom");
        const customInput = box.querySelector(".ask-custom-input");
        box.querySelector(".ask-other-btn").addEventListener("click", () => {
          customWrap.hidden = false;
          customInput.focus();
        });
        const submitCustom = () => {
          const v = customInput.value.trim();
          if (v) answer(v);
        };
        box.querySelector(".ask-custom-send").addEventListener("click", submitCustom);
        customInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); submitCustom(); }
        });
        dock.hidden = false;
        dock.append(box);
        dock.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
      await tauriEvent.listen("chat:todo_update", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.todos = payload.stages || [];
        renderTodoStages(a.todoEl, a.todos);
        scrollBottom();
      });
      await tauriEvent.listen("chat:preview", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        upsertPreviewArtifact(a.previewsWrap, payload, a.previews);
        scrollBottom();
      });
      await tauriEvent.listen("chat:browser_frame", ({ payload }) => {
        patchState({
          lastBrowserFrame: {
            title: payload.title || "实时浏览器自检",
            url: payload.url || "-",
            frame: payload.frame,
          },
        });
        if (!$("preview-drawer").hidden || payload.tool === "browser_open" || payload.tool === "browser_update_html") {
          openPreviewDrawer(appState.lastBrowserFrame);
        }
      });
      await tauriEvent.listen("chat:tool_result", ({ payload }) => {
        const a = appState.activeAssistant;
        const entry = a?.toolCards.get(payload.id);
        if (!entry) return;
        a.activeToolName = "";
        const resObj = payload.result || {};
        if (!resObj.ok) entry.el.classList.add("is-failed");
        const badge = entry.el.querySelector(".tool-badge");
        badge.className = "tool-badge " + (resObj.ok ? "tool-badge--ok" : "tool-badge--err");
        badge.textContent = resObj.ok ? "成功" : "失败";
        entry.el.querySelector(".tool-card__body").textContent =
          `ARGS:\n${entry.argStr}\n\nRESULT:\n${JSON.stringify(resObj, null, 2)}`;
        a.toolHistory.push({ name: entry.name, args: entry.args, result: resObj, ok: Boolean(resObj.ok) });
      });
      await tauriEvent.listen("chat:live_stats", ({ payload }) => {
        patchState({ liveMetrics: payload });
        // Do not paint on every stream chunk (≈3x per second). refreshRuntime()
        // samples the engine's live metrics at 1 Hz and renders through the
        // shared telemetry queue, keeping chat and monitor views in sync.
      });
      await tauriEvent.listen("chat:telemetry", ({ payload }) => {
        patchState({ lastMetrics: payload });
        const conv = activeConv();
        conv.turns = payload.turns ?? conv.turns;
        conv.steps = payload.steps ?? conv.steps;
        conv.sessionTokens = payload.session_tokens ?? conv.sessionTokens;
        addDailyTokens((payload.prompt_tokens || 0) + (payload.completion_tokens || 0));
        queueTelemetryDisplays(payload);

        const a = appState.activeAssistant;
        if (!a) return;
        a.totalOutTokens = (a.totalOutTokens || 0) + Number(payload.completion_tokens || 0);
        if (typeof payload.tok_s === "number") a.lastTokS = payload.tok_s;
        const spd = typeof payload.tok_s === "number" ? ` · ${payload.tok_s.toFixed(1)} tok/s` : "";
        a.telemetryLine = `step ${payload.step}: prompt=${payload.prompt_tokens} (reused=${payload.reused_tokens}) · out=${payload.completion_tokens}${spd}`;
        a.telEl.textContent = a.telemetryLine;
        if (!$("preview-drawer").hidden && appState.activeDockTab === "context") refreshDockContext();
      });
      await tauriEvent.listen("chat:done", async ({ payload }) => {
        commitAssistantToConv(payload?.elapsed_ms);
        patchState({ activeAssistant: null });
        setBusy(false);
        if (appState.settings.done_sound) playDoneChime();
        refreshRuntime();
        if (appState.queuedMessages.length) {
          const nextMsg = appState.queuedMessages.shift();
          await dispatchPromptSubmission(nextMsg.text, nextMsg.atts);
        }
      });
      await tauriEvent.listen("chat:error", ({ payload }) => {
        const a = appState.activeAssistant;
        if (a) {
          a.mdEl.innerHTML += `<p style="color:var(--st-danger)">错误：${esc(payload.message)}</p>`;
          commitAssistantToConv();
          patchState({ activeAssistant: null });
        }
        setBusy(false);
        refreshRuntime();
      });
    }

    try {
      const boot = await invoke("get_bootstrap");
      patchState({ configs: boot.configs || [] });
      patchState({ plugins: boot.plugins || [] });
      patchState({ mcpServers: boot.mcp_servers || [] });
      patchState({ workdir: stripWinPrefix(boot.workdir || "") });
      patchState({
        dirs: {
          install_dir: stripWinPrefix(boot.install_dir || ""),
          data_dir: stripWinPrefix(boot.data_dir || ""),
          plugins_dir: stripWinPrefix(boot.plugins_dir || ""),
        },
      });
      if (boot.app_settings) patchState({ settings: { ...appState.settings, ...boot.app_settings } });

      const savedId = appState.settings.last_profile_id;
      if (savedId) {
        const idx = appState.configs.findIndex((c) => c.id === savedId);
        if (idx >= 0) patchState({ selectedIdx: idx });
      }

      await applyThemeChoice(appState.settings.theme || "light", true);
      applyAppearanceSettings(appState.settings);
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        if (appState.settings.theme === "system") applyThemeChoice("system", true);
      });

      await loadConversations();
      updateWorkdirUI(appState.workdir);
      updateEffortUI(boot.reasoning_effort || "high");
      updatePermissionUI(boot.permission_mode || "default");
      $("plugins-dir-note").textContent = `自定义插件目录: ${appState.dirs.plugins_dir}`;
      renderProfileSelect();
      renderPlugins();
      renderMcpServers();

      try {
        const pcfg = await invoke("get_system_prompt_config");
        fillPromptPanel(pcfg);
        $("custom-prompt-input").value = pcfg.custom || "";
      } catch (e) {}

      if (activeConv().entries?.length) {
        await switchConversation(appState.activeConvId);
      } else {
        renderConversations();
        renderConversationThread(activeConv());
        updateTelemetryDisplays({});
      }
      await refreshRuntime();
      await refreshServingView().catch(() => {});
      if (appState.settings.auto_load_model && !appState.runningEngine && appState.selectedConfig) {
        try {
          await invoke("start_engine", {
            configPath: appState.selectedConfig.path,
            port: appState.selectedConfig.port,
            modelName: appState.selectedConfig.model_name,
          });
          await refreshRuntime();
        } catch (e) {}
      }
      setInterval(refreshRuntime, 4000);
    } catch (err) {
      $("cs-dot").dataset.state = "offline";
      $("cs-ready-text").textContent = String(err);
    }
  }

  export function clampPaneWidths() {
    const totalW = window.innerWidth || document.documentElement.clientWidth || 1280;
    const collapsed = $("app-shell").classList.contains("is-collapsed") || $("app-shell").classList.contains("is-focus");
    const sbMax = Math.max(210, Math.min(360, Math.floor(totalW * 0.30)));
    const curSb = Number(localStorage.getItem("strata.lite.sidebar_w") || 268);
    const sbW = collapsed ? 0 : Math.min(sbMax, Math.max(210, curSb));
    if (!collapsed) document.documentElement.style.setProperty("--st-sidebar-w", `${sbW}px`);

    const pvDrawer = $("preview-drawer");
    if (pvDrawer && !pvDrawer.hidden) {
      const minChatW = totalW < 960 ? 340 : 460;
      const sbResizerW = collapsed ? 0 : 6;
      const maxPv = Math.max(280, Math.min(580, totalW - sbW - sbResizerW - minChatW - 14));
      const curPv = Number(localStorage.getItem("strata.lite.preview_w") || 420);
      const pvW = Math.min(maxPv, Math.max(280, curPv));
      document.documentElement.style.setProperty("--st-preview-w", `${pvW}px`);
    }
  }

  export function initResizers() {
    clampPaneWidths();
    window.addEventListener("resize", () => {
      clampPaneWidths();
      autoResizePrompt();
    });

    const bindDrag = (handleEl, minW, getMaxW, getWidth, setWidth, storageKey, isFromRight) => {
      if (!handleEl) return;
      handleEl.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = getWidth();
        document.body.classList.add("is-resizing");
        handleEl.classList.add("is-dragging");
        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const maxW = Math.max(minW, getMaxW());
          const next = Math.min(maxW, Math.max(minW, isFromRight ? startW - dx : startW + dx));
          setWidth(next);
        };
        const onUp = () => {
          document.body.classList.remove("is-resizing");
          handleEl.classList.remove("is-dragging");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          try { localStorage.setItem(storageKey, String(Math.round(getWidth()))); } catch (err) {}
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });
    };

    bindDrag(
      $("sidebar-resizer"),
      210,
      () => Math.min(360, Math.floor((window.innerWidth || 1280) * 0.30)),
      () => $("st-sidebar").getBoundingClientRect().width || 268,
      (w) => {
        document.documentElement.style.setProperty("--st-sidebar-w", `${w}px`);
        localStorage.setItem("strata.lite.sidebar_w", String(Math.round(w)));
      },
      "strata.lite.sidebar_w",
      false,
    );
    bindDrag(
      $("preview-resizer"),
      280,
      () => {
        const totalW = window.innerWidth || document.documentElement.clientWidth || 1280;
        const collapsed = $("app-shell").classList.contains("is-collapsed") || $("app-shell").classList.contains("is-focus");
        const sbW = collapsed ? 0 : ($("st-sidebar").getBoundingClientRect().width || 268);
        const minChatW = totalW < 960 ? 340 : 460;
        return Math.min(580, Math.floor(totalW * 0.46), totalW - sbW - minChatW - 18);
      },
      () => $("preview-drawer").getBoundingClientRect().width || 420,
      (w) => {
        document.documentElement.style.setProperty("--st-preview-w", `${w}px`);
        localStorage.setItem("strata.lite.preview_w", String(Math.round(w)));
      },
      "strata.lite.preview_w",
      true,
    );
  }

  document.addEventListener("click", () => {
    document.querySelectorAll(".artifact-menu").forEach((m) => { m.hidden = true; });
  });

  initResizers();
  init();
