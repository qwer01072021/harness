// Personal Harness — init(), resizers, boot
import { activeConv, appendCompactNoticeCard, loadConversations, renderConversationThread, renderConversations, renderTodoStages, saveConversations, switchConversation, upsertPreviewArtifact } from "./30-conversations.js";
import { $, addDailyTokens, appState, applyThemeChoice, esc, invoke, notifyBackground, patchState, playApprovalChime, playDoneChime, playQuestionChime, stripWinPrefix, tauriEvent, toast } from "./00-core.js";
import { applyAppearanceSettings, renderUpdateSection, runUpdateCheck } from "./100-settings.js";
import { autoResizePrompt, updateEffortUI, updatePermissionUI } from "./40-nav-composer.js";
import { buildToolCardElement, commitAssistantToConv, dispatchPromptSubmission, ensureTextSegment, ensureToolGroupSegment, handleInterjectedEvent, handleSteerCancelledEvent, maybeGenerateAutoTitle, maybeGenerateSuggestion, popNextAutoQueuedMessage, refreshServingView, renderActionGroupHeader, renderQueueDock, scrollBottom, setBusy, updateThinkingIndicator } from "./90-chat-serving.js";
import { fillPromptPanel, renderProfileSelect, updateWorkdirUI } from "./50-configs-prompt.js";
import { refreshDockContext, registerExternalFile, isAbsPath, updateBrowserFrameInPlace } from "./20-preview-dock.js";
import { queueTelemetryDisplays, refreshRuntime, updateTelemetryDisplays } from "./80-monitor.js";
import { renderMarkdown } from "./10-highlight.js";
import { renderMcpServers, renderPlugins } from "./60-plugins-mcp.js";
import { initContextModule } from "./95-context.js";
import { initPalette } from "./105-palette.js";
import { applyBackground, bindBackgroundControls, restoreBackground } from "./96-background.js";
import { initLocalPet, onPetEvent } from "./97-local-pet.js";
import { initArchonThemes } from "./98-archon-themes.js";

  // ---- Reasoning Prune Light Banner (triggered when old reasoning >= 32K chars) ----
  const mutedPruneThresholdByConv = new Map();
  let lastPrunePayload = null;
  function hideReasoningPruneBar() {
    const bar = $("reasoning-prune-bar");
    if (bar) bar.hidden = true;
  }
  function showReasoningPruneBar(payload) {
    const bar = $("reasoning-prune-bar");
    const titleEl = $("reasoning-prune-title");
    if (!bar || !payload) return;
    const convId = appState.activeConvId || "";
    const chars = Number(payload.chars || 0);
    const mutedUntil = mutedPruneThresholdByConv.get(convId) || 0;
    if (chars > 0 && mutedUntil > 0 && chars < mutedUntil) return;
    lastPrunePayload = payload;
    const estTok = Number(payload.est_tokens || Math.round(chars / 3.2));
    const kChars = (chars / 1000).toFixed(1);
    const kTok = (estTok / 1000).toFixed(1);
    if (titleEl) {
      titleEl.textContent = `较早 ${payload.count || ""} 条思考链已达 ${kChars}K 字符（约 ${kTok}K 词元）`;
    }
    bar.hidden = false;
  }
  $("reasoning-prune-skip-btn")?.addEventListener("click", () => {
    const convId = appState.activeConvId || "";
    const chars = Number(lastPrunePayload?.chars || 32000);
    mutedPruneThresholdByConv.set(convId, chars + 16000);
    hideReasoningPruneBar();
    toast("已保留旧思考链，暂不触发重新预填充");
  });
  $("reasoning-prune-close-btn")?.addEventListener("click", () => {
    const convId = appState.activeConvId || "";
    const chars = Number(lastPrunePayload?.chars || 32000);
    mutedPruneThresholdByConv.set(convId, chars + 16000);
    hideReasoningPruneBar();
  });
  $("reasoning-prune-confirm-btn")?.addEventListener("click", async () => {
    const btn = $("reasoning-prune-confirm-btn");
    if (btn) btn.disabled = true;
    try {
      const res = await invoke("prune_old_reasoning");
      hideReasoningPruneBar();
      const cleared = Number(res?.cleared || 0);
      const estTok = Number(res?.est_tokens || 0);
      if (cleared > 0) {
        toast(`已清理 ${cleared} 条旧思考链，释放约 ${(estTok / 1000).toFixed(1)}K 词元`);
      } else {
        toast("当前没有需要清理的旧思考链");
      }
      refreshDockContext();
      refreshRuntime();
    } catch (err) {
      toast(String(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  export async function init() {
    initContextModule();
    initPalette();
    if (tauriEvent?.listen) {
      await tauriEvent.listen("chat:reasoning", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.thinkingText += payload.delta || "";
        updateThinkingIndicator(a);
        onPetEvent("thinking");
      });
      let streamRenderRaf = 0;
      let pendingStreamSeg = null;
      const flushStreamRender = () => {
        if (streamRenderRaf) {
          cancelAnimationFrame(streamRenderRaf);
          streamRenderRaf = 0;
        }
        if (pendingStreamSeg && pendingStreamSeg.el) {
          pendingStreamSeg.el.innerHTML = renderMarkdown(pendingStreamSeg.text);
          if (pendingStreamSeg.text) pendingStreamSeg.el.hidden = false;
          pendingStreamSeg = null;
          scrollBottom();
        }
      };
      await tauriEvent.listen("chat:retrying", ({ payload }) => {
        if (!payload) return;
        toast(`请求遇到 ${payload.reason || "短暂波动"}，正在第 ${payload.attempt}/${payload.max_retries} 次重试（${payload.delay_secs || 2}s 后）…`);
      });
      await tauriEvent.listen("chat:content", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.activeToolName = "";
        const delta = payload.delta || "";
        const step = payload.step || 0;
        const isNewStep = step !== a.lastStep;
        if (isNewStep) {
          flushStreamRender();
          a.lastStep = step;
          if (a.answerText.trim()) a.answerText += "\n\n";
          if (a.activeTextSeg && a.activeTextSeg.text.trim()) a.activeTextSeg.text += "\n\n";
        }
        a.answerText += delta;
        if (delta.trim() || a.activeTextSeg) {
          const seg = ensureTextSegment(a);
          seg.text += delta;
          pendingStreamSeg = seg;
          if (!streamRenderRaf) {
            streamRenderRaf = requestAnimationFrame(() => {
              streamRenderRaf = 0;
              if (pendingStreamSeg && pendingStreamSeg.el) {
                pendingStreamSeg.el.innerHTML = renderMarkdown(pendingStreamSeg.text);
                if (pendingStreamSeg.text) pendingStreamSeg.el.hidden = false;
                pendingStreamSeg = null;
                scrollBottom();
              }
            });
          }
        }
      });
      await tauriEvent.listen("chat:step_think_flush", ({ payload }) => {
        flushStreamRender();
        const a = appState.activeAssistant;
        if (!a) return;
        const moved = String(payload.moved || "");
        if (!moved) return;
        const stripTailMatch = (str) => {
          if (str.endsWith(moved)) return str.slice(0, -moved.length).replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trimEnd();
          const idx = str.lastIndexOf(moved);
          if (idx === -1) return str;
          return (str.slice(0, idx) + str.slice(idx + moved.length)).replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trimEnd();
        };
        a.answerText = stripTailMatch(a.answerText);
        const seg = a.activeTextSeg;
        if (seg && seg.type === "text") {
          seg.text = stripTailMatch(seg.text);
          seg.el.innerHTML = renderMarkdown(seg.text);
          seg.el.hidden = !seg.text;
        }
        if (a.thinkingText.trim()) a.thinkingText += "\n\n";
        a.thinkingText += moved;
        updateThinkingIndicator(a);
      });
      await tauriEvent.listen("chat:narration_reclassify", ({ payload }) => {
        flushStreamRender();
        const a = appState.activeAssistant;
        if (!a) return;
        const paras = Array.isArray(payload.paras) ? payload.paras : [];
        for (const p of paras) {
          if (!p) continue;
          a.answerText = a.answerText.split(p).join("");
          for (const seg of a.segments) {
            if (seg.type !== "text") continue;
            if (seg.text.includes(p)) {
              seg.text = seg.text.split(p).join("").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trim();
              seg.el.innerHTML = renderMarkdown(seg.text);
              seg.el.hidden = !seg.text;
            }
          }
        }
        a.answerText = a.answerText.replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trim();
        for (const p of paras) {
          if (!p) continue;
          if (a.thinkingText.trim()) a.thinkingText += "\n\n";
          a.thinkingText += p;
        }
        updateThinkingIndicator(a);
      });
      await tauriEvent.listen("chat:tool_start", ({ payload }) => {
        const a = appState.activeAssistant;
        if (!a) return;
        a.activeToolName = payload.name || "";
        onPetEvent("working", { toolName: payload.name || "" });
        const group = ensureToolGroupSegment(a);
        const item = {
          id: payload.id,
          name: payload.name || "",
          args: payload.args || {},
          result: null,
          ok: true,
          status: "running",
        };
        const tc = buildToolCardElement(item);
        item._el = tc;
        group.items.push(item);
        group.drawer.append(tc);
        renderActionGroupHeader(group);
        a.toolCards.set(payload.id, { group, item, el: tc, name: item.name, args: item.args, argStr: JSON.stringify(item.args) });
        scrollBottom();
      });
      await tauriEvent.listen("chat:tool_confirm", ({ payload }) => {
        onPetEvent("waiting");
        notifyBackground("Personal Harness 需要您的批准", `${payload.name || "工具"}: ${payload.reason || "请确认是否执行"}`);
        if (appState.settings.done_sound) playApprovalChime();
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
        onPetEvent("waiting");
        notifyBackground("Personal Harness 需要您的答复", payload.question || "请选择下一步方案");
        if (appState.settings.done_sound) playQuestionChime();
        const dock = $("approval-dock");
        const box = document.createElement("div");
        box.className = "ask-card";
        const formatAskOption = (o) => {
          if (typeof o === "string") return o.trim();
          if (o && typeof o === "object") {
            const main = o.label ?? o.title ?? o.text ?? o.name ?? o.value ?? o.option ?? o.choice ?? "";
            const desc = o.description ?? o.desc ?? o.detail ?? o.summary ?? o.hint ?? "";
            const m = String(main ?? "").trim();
            const d = String(desc ?? "").trim();
            if (m && d && !m.includes(d)) return `${m}：${d}`;
            if (m) return m;
            if (d) return d;
            try { return JSON.stringify(o); } catch { return ""; }
          }
          return o == null ? "" : String(o).trim();
        };
        const opts = (Array.isArray(payload.options) ? payload.options : []).map(formatAskOption).filter(Boolean);
        const isMulti = Boolean(payload.multi_select);
        const selected = new Set();
        box.innerHTML = `
          <div><strong>需要你的决定：</strong>${esc(payload.question || "")}${isMulti ? ' <span class="muted" style="font-size:12px;">（可多选）</span>' : ""}</div>
          <div class="ask-options">${opts.map((o, idx) => `<button class="st-btn st-btn--sm" type="button" data-ask-opt="${idx}">${esc(o)}</button>`).join("")}${isMulti ? '<button class="st-btn st-btn--sm st-btn--primary ask-multi-send" type="button" disabled>确认选择</button>' : ""}<button class="st-btn st-btn--sm ask-other-btn" type="button">其他…</button></div>
          <div class="ask-custom" hidden>
            <input class="st-input ask-custom-input" type="text" placeholder="输入自定义回答，回车提交…">
            <button class="st-btn st-btn--sm st-btn--primary ask-custom-send" type="button">提交</button>
          </div>`;
        const answer = async (ans) => {
          box.remove();
          if (!dock.children.length) dock.hidden = true;
          await invoke("resolve_ask_user", { askId: payload.ask_id, answer: ans });
        };
        const multiBtn = box.querySelector(".ask-multi-send");
        box.querySelectorAll(".ask-options > button[data-ask-opt]").forEach((btn) => {
          btn.addEventListener("click", () => {
            if (!isMulti) {
              answer(btn.textContent);
              return;
            }
            const label = btn.textContent;
            if (selected.has(label)) {
              selected.delete(label);
              btn.classList.remove("is-selected");
            } else {
              selected.add(label);
              btn.classList.add("is-selected");
            }
            if (multiBtn) {
              multiBtn.disabled = selected.size === 0;
              multiBtn.textContent = selected.size > 0 ? `确认选择 (${selected.size})` : "确认选择";
            }
          });
        });
        multiBtn?.addEventListener("click", () => {
          if (selected.size > 0) answer([...selected].join("、"));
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
        // Option A: relocate the single live task card to the current timeline frontier
        if (a.timelineEl && a.todoEl) {
          a.timelineEl.appendChild(a.todoEl);
          // Break current text segment so subsequent streamed text appears cleanly below the card
          a.activeTextSeg = null;
        }
        renderTodoStages(a.todoEl, a.todos, Date.now() - a.startedAt, { autoExpand: true });
        scrollBottom();
      });
      await tauriEvent.listen("chat:preview", ({ payload }) => {
        // Backend emits rel_path = absolute path for files outside the workspace.
        if (isAbsPath(payload.rel_path)) registerExternalFile(payload);
        const a = appState.activeAssistant;
        if (!a) return;
        upsertPreviewArtifact(a.previewsWrap, payload, a.previews);
        scrollBottom();
      });
      await tauriEvent.listen("chat:browser_frame", ({ payload }) => {
        const frameObj = {
          title: payload.title || "实时浏览器",
          url: payload.url || "-",
          frame: payload.frame,
          action: payload.action || "",
          cursor: payload.cursor || null,
          viewport: payload.viewport || null,
          headed: Boolean(payload.headed),
          isBrowser: payload.is_browser !== false,
        };
        patchState({ lastBrowserFrame: frameObj });
        const autoOpenTools = new Set([
          "browser_open",
          "browser_update_html",
          "browser_click",
          "browser_hover",
          "browser_type",
          "browser_scroll",
          "browser_press",
          "browser_demo",
          "browser_set_mode",
        ]);
        if (!$("preview-drawer").hidden || autoOpenTools.has(payload.tool)) {
          updateBrowserFrameInPlace(frameObj);
        }
      });
      await tauriEvent.listen("chat:tool_result", ({ payload }) => {
        const a = appState.activeAssistant;
        const entry = a?.toolCards.get(payload.id);
        if (!entry) return;
        a.activeToolName = "";
        const resObj = payload.result || {};
        entry.item.result = resObj;
        entry.item.ok = Boolean(resObj.ok);
        entry.item.status = "done";
        const updatedEl = buildToolCardElement(entry.item);
        entry.el.replaceWith(updatedEl);
        entry.el = updatedEl;
        entry.item._el = updatedEl;
        renderActionGroupHeader(entry.group);
        a.toolHistory.push({ name: entry.name, args: entry.args, result: resObj, ok: Boolean(resObj.ok) });
        onPetEvent("result");
      });
      await tauriEvent.listen("chat:live_stats", ({ payload }) => {
        patchState({ liveMetrics: payload });
        const a = appState.activeAssistant;
        if (a && payload?.phase) {
          a.streamPhase = payload.phase;
          a.draftChars = Number(payload.draft_chars || 0);
        }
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
        const spd = typeof payload.tok_s === "number" ? ` · ${payload.tok_s.toFixed(1)} 词元/秒` : "";
        const promptTok = Number(payload.prompt_tokens || 0).toLocaleString("zh-CN");
        const reusedTok = Number(payload.reused_tokens || 0).toLocaleString("zh-CN");
        const outTok = Number(payload.completion_tokens || 0).toLocaleString("zh-CN");
        a.telemetryLine = `第 ${payload.step} 步：提示词 ${promptTok}（复用 ${reusedTok}）· 输出 ${outTok}${spd}`;
        a.telEl.textContent = a.telemetryLine;
        if (!$("preview-drawer").hidden && appState.activeDockTab === "context") refreshDockContext();
      });
      await tauriEvent.listen("chat:compacted", ({ payload }) => {
        if (!payload?.ok) return;
        const conv = activeConv();
        conv.entries.push({
          role: "compact",
          ok: true,
          auto: Boolean(payload.auto),
          summarized_count: payload.summarized_count,
          before_pct: payload.before_pct,
          after_pct: payload.after_pct,
          source: payload.source,
          summary: payload.summary,
        });
        conv.sessionTokens = payload.after_tokens ?? conv.sessionTokens;
        conv.updatedAt = Date.now();
        saveConversations();
        appendCompactNoticeCard(payload);
        updateTelemetryDisplays({
          turns: conv.turns,
          steps: conv.steps,
          prompt_tokens: payload.after_tokens,
          session_tokens: conv.sessionTokens,
        });
      });
      await tauriEvent.listen("chat:interjected", ({ payload }) => {
        handleInterjectedEvent(payload);
      });
      await tauriEvent.listen("chat:steer_cancelled", ({ payload }) => {
        handleSteerCancelledEvent(payload);
      });
      await tauriEvent.listen("chat:reasoning_prune_prompt", ({ payload }) => {
        showReasoningPruneBar(payload);
      });
      await tauriEvent.listen("chat:done", async ({ payload }) => {
        flushStreamRender();
        commitAssistantToConv(payload?.elapsed_ms);
        onPetEvent("success");
        patchState({ activeAssistant: null });
        setBusy(false);
        if (appState.settings.done_sound) playDoneChime();
        refreshRuntime();
        const hardStop = ["max_steps", "max_tool_calls", "no_progress"].includes(payload?.finish_reason);
        const finishedConv = activeConv();
        maybeGenerateAutoTitle(finishedConv);
        let dispatchedQueued = false;
        if (!hardStop) {
          const nextMsg = popNextAutoQueuedMessage();
          if (nextMsg) {
            dispatchedQueued = true;
            const targetConvId = nextMsg.convId;
            setTimeout(() => {
              if (appState.busy || appState.activeConvId !== targetConvId) {
                patchState({ queuedMessages: [nextMsg, ...(appState.queuedMessages || [])] });
                renderQueueDock();
                return;
              }
              dispatchPromptSubmission(nextMsg.text, nextMsg.atts, nextMsg.quote || null);
            }, 60);
          }
        }
        if (!hardStop && !dispatchedQueued && appState.settings.next_turn_suggestion) {
          maybeGenerateSuggestion(finishedConv);
        }
      });
      await tauriEvent.listen("chat:error", ({ payload }) => {
        const a = appState.activeAssistant;
        if (a) {
          const seg = ensureTextSegment(a);
          seg.text += `${seg.text.trim() ? "\n\n" : ""}错误：${payload.message}`;
          seg.el.innerHTML = renderMarkdown(seg.text);
          seg.el.style.color = "var(--st-danger)";
          commitAssistantToConv();
          onPetEvent("error");
          patchState({ activeAssistant: null });
        }
        setBusy(false);
        renderQueueDock();
        refreshRuntime();
      });
      await tauriEvent.listen("update:progress", ({ payload }) => {
        if (!payload) return;
        const nextStatus = payload.stage === "error"
          ? "error"
          : payload.stage === "installing"
            ? "installing"
            : payload.stage === "checking"
              ? "checking"
              : "downloading";
        patchState({
          updateState: {
            ...(appState.updateState || {}),
            status: nextStatus,
            progress: payload,
            error: payload.stage === "error" ? (payload.message || "更新失败") : "",
          },
        });
        renderUpdateSection();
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
          skills_dir: stripWinPrefix(boot.skills_dir || ""),
          agents_dir: stripWinPrefix(boot.agents_dir || ""),
        },
      });
      if (boot.app_settings) patchState({ settings: { ...appState.settings, ...boot.app_settings } });
      if (boot.app_version) patchState({ appVersion: boot.app_version });
      renderUpdateSection();

      const savedId = appState.settings.last_profile_id;
      if (savedId) {
        const idx = appState.configs.findIndex((c) => c.id === savedId);
        if (idx >= 0) patchState({ selectedIdx: idx });
      }

      await applyThemeChoice(appState.settings.theme || "light", true);
      initArchonThemes();
      applyAppearanceSettings(appState.settings);
      bindBackgroundControls();
      applyBackground();
      restoreBackground();
      initLocalPet();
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
      setInterval(() => {
        if (!document.hidden) refreshRuntime();
      }, 4000);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
          refreshRuntime();
          if (appState.activeTab === "monitor") refreshMonitorDashboard().catch(() => {});
        }
      });
      if (appState.settings.auto_check_update !== false) {
        setTimeout(() => {
          runUpdateCheck({ silent: true });
        }, 3500);
      }
    } catch (err) {
      $("cs-dot").dataset.state = "offline";
      $("cs-ready-text").textContent = String(err);
    }
  }

  export function clampPaneWidths() {
    const totalW = window.innerWidth || document.documentElement.clientWidth || 1280;
    const collapsed = $("app-shell").classList.contains("is-collapsed") || $("app-shell").classList.contains("is-focus");
    const sbMax = Math.max(210, Math.min(360, Math.floor(totalW * 0.30)));
    const curSb = Number(localStorage.getItem("personal.harness.sidebar_w") || 268);
    const sbW = collapsed ? 0 : Math.min(sbMax, Math.max(210, curSb));
    if (!collapsed) document.documentElement.style.setProperty("--st-sidebar-w", `${sbW}px`);

    const pvDrawer = $("preview-drawer");
    if (pvDrawer && !pvDrawer.hidden) {
      const minChatW = totalW < 960 ? 340 : 460;
      const sbResizerW = collapsed ? 0 : 6;
      const maxPv = Math.max(280, Math.min(580, totalW - sbW - sbResizerW - minChatW - 14));
      const curPv = Number(localStorage.getItem("personal.harness.preview_w") || 420);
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
        localStorage.setItem("personal.harness.sidebar_w", String(Math.round(w)));
      },
      "personal.harness.sidebar_w",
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
        localStorage.setItem("personal.harness.preview_w", String(Math.round(w)));
      },
      "personal.harness.preview_w",
      true,
    );
  }

  document.addEventListener("click", () => {
    document.querySelectorAll(".artifact-menu").forEach((m) => { m.hidden = true; });
  });

  initResizers();
  init();
