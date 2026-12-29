// Personal Harness — conversation persistence, thread rendering
import { $, STORAGE_CONVS, appConfirm, appPrompt, appState, esc, fmtAge, fmtSecs, invoke, patchState, stripWinPrefix, toast, uiIcon } from "./00-core.js";
import { autoResizePrompt, stopLoopCommand, switchTab } from "./40-nav-composer.js";
import { clearSuggestion, createActionGroupElement, createAssistantCard, dispatchPromptSubmission, renderQueueDock, scrollBottom, updateThinkingIndicator } from "./90-chat-serving.js";
import { openPreviewDrawer } from "./20-preview-dock.js";
import { renderMarkdown } from "./10-highlight.js";
import { updateTelemetryDisplays } from "./80-monitor.js";
import { updateWorkdirUI } from "./50-configs-prompt.js";
import { formatConversationHtml, formatConversationJson, formatConversationMarkdown, sanitizeExportFilename } from "./05-pure-helpers.js";

  export async function exportConversation(fmt = "md") {
    const conv = activeConv();
    if (!conv || !conv.entries?.length) {
      toast("当前对话为空，暂无可导出内容");
      return;
    }
    const ext = fmt === "html" ? "html" : fmt === "json" ? "json" : "md";
    const content = ext === "html"
      ? formatConversationHtml(conv)
      : ext === "json"
        ? formatConversationJson(conv)
        : formatConversationMarkdown(conv);
    const filename = sanitizeExportFilename(conv.title, ext);
    try {
      const savedPath = await invoke("export_text_to_downloads", { filename, content });
      toast(`已导出到下载目录：${savedPath.split(/[\\/]/).pop() || filename}`);
    } catch (e) {
      toast("导出失败：" + String(e));
    }
  }

  // ---- Conversations Persistence ----
  export function makeConv(workdir) {
    return {
      id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: "新对话",
      updatedAt: Date.now(),
      workdir: workdir || appState.workdir || "",
      turns: 0,
      steps: 0,
      sessionTokens: 0,
      entries: [],
    };
  }

  export async function loadConversations() {
    let raw = null;
    try {
      const stored = await invoke("load_conversations");
      if (Array.isArray(stored) && stored.length) raw = stored;
    } catch (e) {}
    if (!raw) {
      try {
        const legacy = JSON.parse(localStorage.getItem(STORAGE_CONVS) || "[]");
        if (Array.isArray(legacy) && legacy.length) raw = legacy;
      } catch (e) {}
    }
    if (raw && raw.length) {
      patchState({ conversations: raw.map((c) => ({ ...c, workdir: c.workdir ? stripWinPrefix(c.workdir) : "" })) });
      patchState({ activeConvId: appState.conversations[0].id });
      saveConversations();
      return;
    }
    const fresh = makeConv(appState.workdir);
    patchState({ conversations: [fresh] });
    patchState({ activeConvId: fresh.id });
  }

  export function saveConversations() {
    try {
      localStorage.setItem(STORAGE_CONVS, JSON.stringify(appState.conversations));
    } catch (e) {}
    invoke("save_conversations", { list: appState.conversations }).catch(() => {});
  }

  export function activeConv() {
    let c = appState.conversations.find((x) => x.id === appState.activeConvId);
    if (!c) {
      c = makeConv(appState.workdir);
      appState.conversations.unshift(c);
      patchState({ activeConvId: c.id });
    }
    return c;
  }

  let showArchivedConvs = false;

  export function renderConversations() {
    const list = $("conv-list");
    const q = appState.searchQuery.trim().toLowerCase();
    const matches = appState.conversations.filter((c) => !q || (c.title || "").toLowerCase().includes(q));
    const sortFn = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    const activeList = matches.filter((c) => !c.archived).sort(sortFn);
    const archivedList = matches.filter((c) => c.archived).sort(sortFn);
    list.innerHTML = "";

    const renderRow = (c) => {
      const row = document.createElement("div");
      row.className = "conv-item" + (c.id === appState.activeConvId ? " is-active" : "") + (c.pinned ? " is-pinned" : "");
      row.innerHTML = `
        <span class="conv-item__title" title="${esc(c.title)}（双击重命名）">${c.pinned ? "📌 " : ""}${esc(c.title || "新对话")}</span>
        <span class="conv-item__age">${esc(fmtAge(c.updatedAt))}</span>
        <button class="conv-item__act conv-item__pin" type="button" title="${c.pinned ? "取消置顶" : "置顶对话"}">${c.pinned ? "★" : "☆"}</button>
        <button class="conv-item__act conv-item__arch" type="button" title="${c.archived ? "取消归档" : "归档对话"}">${c.archived ? "↩" : "▤"}</button>
        <button class="conv-item__del" type="button" title="删除对话">${uiIcon("x", "ui-ico--xs")}</button>`;
      const titleSpan = row.querySelector(".conv-item__title");
      titleSpan?.addEventListener("dblclick", async (e) => {
        e.stopPropagation();
        const next = await appPrompt({
          title: "重命名对话",
          msg: "请输入新的工作标题：",
          defaultValue: c.title || "新对话",
          okText: "保存",
        });
        if (!next || !next.trim()) return;
        c.title = next.trim().slice(0, 40);
        c.customTitle = true;
        c.autoTitlePending = false;
        saveConversations();
        renderConversations();
      });
      row.addEventListener("click", async (e) => {
        if (e.target.closest(".conv-item__pin")) {
          e.stopPropagation();
          c.pinned = !c.pinned;
          saveConversations();
          renderConversations();
          return;
        }
        if (e.target.closest(".conv-item__arch")) {
          e.stopPropagation();
          c.archived = !c.archived;
          if (c.archived) c.pinned = false;
          saveConversations();
          renderConversations();
          return;
        }
        if (e.target.closest(".conv-item__del")) {
          e.stopPropagation();
          if (appState.busy) return;
          const confirmed = await appConfirm({
            title: "确认删除",
            msg: `确定要删除对话「${c.title || "新对话"}」吗？此操作不可恢复。`,
            okText: "删除",
            danger: true,
          });
          if (!confirmed) return;
          patchState({ conversations: appState.conversations.filter((x) => x.id !== c.id) });
          if (!appState.conversations.length) appState.conversations.push(makeConv(appState.workdir));
          if (appState.activeConvId === c.id) await switchConversation(appState.conversations[0].id);
          else {
            saveConversations();
            renderConversations();
          }
          return;
        }
        if (c.id === appState.activeConvId) {
          switchTab("chat");
          return;
        }
        if (appState.busy) {
          switchTab("chat");
          return;
        }
        await switchConversation(c.id);
        switchTab("chat");
      });
      list.append(row);
    };

    for (const c of activeList) renderRow(c);
    if (archivedList.length) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "conv-archive-toggle";
      toggle.textContent = `${showArchivedConvs ? "▾" : "▸"} 已归档 (${archivedList.length})`;
      toggle.addEventListener("click", () => {
        showArchivedConvs = !showArchivedConvs;
        renderConversations();
      });
      list.append(toggle);
      if (showArchivedConvs) {
        for (const c of archivedList) renderRow(c);
      }
    }
    const topTitle = $("topbar-conv-title");
    if (topTitle) {
      topTitle.textContent = activeConv().title || "新对话";
      topTitle.title = "双击重命名当前对话工作标题";
      if (!topTitle.dataset.renameBound) {
        topTitle.dataset.renameBound = "1";
        topTitle.addEventListener("dblclick", async () => {
          const cur = activeConv();
          const next = await appPrompt({
            title: "重命名当前对话",
            msg: "请输入当前任务的工作标题：",
            defaultValue: cur.title || "新对话",
            okText: "保存",
          });
          if (!next || !next.trim()) return;
          cur.title = next.trim().slice(0, 40);
          cur.customTitle = true;
          cur.autoTitlePending = false;
          saveConversations();
          renderConversations();
        });
      }
    }
  }

  export function renderEmptyState() {
    const isKnowledge = (appState.settings.workspace_layout || "engineering") === "knowledge";
    const sub = isKnowledge
      ? "专注知识整理、深度调研、文档撰写与要点汇总，所有内容保留在你的本地电脑。"
      : "在本地工作区安心编写代码、审阅文件或自动测试网页，所有对话与运行数据保留在你的电脑上。";
    const starters = isKnowledge
      ? [
          { cmd: "/research ", title: "深度资料调研 (/research)", desc: "多源搜索梳理事实、对比观点并附来源链接" },
          { cmd: "请阅读当前工作区中的文档与笔记，提炼出结构化核心摘要与待办清单。", title: "整理工作区文档摘要", desc: "汇总关键结论、时间线与行动项" },
          { cmd: "/plan ", title: "梳理写作或研究提纲 (/plan)", desc: "先形成大纲与结构，确认后再展开成文" },
          { cmd: "请帮我润色以下文字，让逻辑更清晰、表达更自然精炼（可直接粘贴或附加文件）：", title: "文字润色与结构排版", desc: "优化行文结构、逻辑连贯性与可读性" },
        ]
      : [
          { cmd: "请浏览当前工作区目录与主要文件，简要总结项目结构和核心模块。", title: "探索工作区项目", desc: "快速梳理目录架构与核心代码" },
          { cmd: "/plan ", title: "先规划实现方案 (/plan)", desc: "只读分析需求，确认步骤后再修改" },
          { cmd: "帮我制作一个简洁美观的交互网页，并在完成后使用可视化浏览器检查排版与控制台报错。", title: "制作并自检网页", desc: "写完自动打开检查布局与报错" },
          { cmd: "/research ", title: "联网资料调研 (/research)", desc: "检索多个网页并附带来源链接总结" },
        ];
    $("chat-thread").innerHTML = `
      <div class="empty-state" id="empty-state">
        <div class="welcome-mark" aria-hidden="true">
          <img src="favicon.svg" alt="" width="54" height="54">
        </div>
        <h2>你好，今天想推进什么？</h2>
        <p class="welcome-sub">${esc(sub)}</p>
        <div class="welcome-cards">
          ${starters.map((s) => `
            <button class="welcome-card" type="button" data-starter="${esc(s.cmd)}">
              <strong>${esc(s.title)}</strong>
              <span>${esc(s.desc)}</span>
            </button>`).join("")}
        </div>
      </div>`;
  }

  $("chat-thread").addEventListener("click", (e) => {
    const starterBtn = e.target.closest(".welcome-card[data-starter]");
    if (!starterBtn) return;
    const starter = starterBtn.dataset.starter || "";
    if (starter.endsWith(" ")) {
      $("prompt-input").value = starter;
      autoResizePrompt();
      $("prompt-input").focus();
    } else if (!appState.busy) {
      dispatchPromptSubmission(starter, []);
    }
  });

  export function renderTodoStages(container, stages, elapsedMs = null, opts = {}) {
    if (!Array.isArray(stages) || !stages.length) {
      container.hidden = true;
      return;
    }
    const finished = Boolean(opts.finished);
    const doneCnt = stages.filter((s) => s.status === "done").length;
    const allDone = doneCnt === stages.length;
    const activeStage = stages.find((s) => s.status === "in_progress") || null;
    const incompleteFinished = finished && !allDone;
    // Keep expanded while working; preserve user toggle once done
    if (opts.autoExpand && !finished) container.open = true;
    else if (container.hidden) container.open = !allDone;
    container.hidden = false;
    container.dataset.incomplete = incompleteFinished ? "true" : "false";
    container.dataset.state = allDone ? "done" : (finished ? "stopped" : "running");

    const timeText = elapsedMs ? fmtSecs(elapsedMs) : "";
    const statusLine = allDone
      ? `已完成全部 ${stages.length} 个阶段`
      : activeStage && !finished
        ? activeStage.title
        : incompleteFinished
          ? `阶段清单 · 已标记完成 ${doneCnt} / ${stages.length}`
          : `已完成 ${doneCnt} / ${stages.length} 个阶段`;
    const headTitle = incompleteFinished
      ? "本轮任务已结束，但模型未通过 todo_write 更新全部阶段状态"
      : "";
    const liveIcon = allDone
      ? `<span class="todo-ico todo-ico--done">${uiIcon("check", "ui-ico--xs")}</span>`
      : activeStage && !finished
        ? `<span class="todo-spinner" aria-hidden="true"></span>`
        : `<span class="todo-ico todo-ico--pending">${uiIcon("circle", "ui-ico--xs")}</span>`;

    container.innerHTML = `
      <div class="todo-card__list">
        ${stages
          .map((s) => {
            const isStuck = finished && s.status === "in_progress";
            const status = isStuck ? "stopped" : s.status;
            const icon = s.status === "done"
              ? `<span class="todo-ico todo-ico--done">${uiIcon("check", "ui-ico--xs")}</span>`
              : s.status === "in_progress"
                ? (finished
                    ? `<span class="todo-ico todo-ico--stopped" title="任务已结束但未标完成"></span>`
                    : `<span class="todo-spinner" aria-hidden="true"></span>`)
                : `<span class="todo-ico todo-ico--pending">${uiIcon("circle", "ui-ico--xs")}</span>`;
            const tip = isStuck ? ' title="任务已结束，模型未更新此阶段状态"' : "";
            return `<div class="todo-stage" data-status="${esc(status)}"${tip}>${icon}<span class="todo-stage__title">${esc(s.title)}</span></div>`;
          })
          .join("")}
      </div>
      <summary class="todo-card__head"${headTitle ? ` title="${esc(headTitle)}"` : ""}>
        ${liveIcon}
        <span class="todo-card__title">${esc(statusLine)}</span>
        <span class="todo-card__progress">${doneCnt}/${stages.length}</span>
        <span class="todo-card__time">${esc(timeText)}</span>
        <span class="todo-card__chev">›</span>
      </summary>`;
  }

  export function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (!b) return "";
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    return `${b} B`;
  }

  export function upsertPreviewArtifact(wrap, info, storeArr = null) {
    const key = stripWinPrefix(info.abs_path || info.rel_path || info.title || "");
    if (Array.isArray(storeArr)) {
      const idx = storeArr.findIndex((p) => stripWinPrefix(p.abs_path || p.rel_path) === key);
      if (idx >= 0) {
        const prev = storeArr[idx];
        info = {
          ...prev,
          ...info,
          added_lines: (prev.added_lines || 0) + (info.added_lines || 0),
          removed_lines: (prev.removed_lines || 0) + (info.removed_lines || 0),
        };
        storeArr[idx] = info;
      } else {
        storeArr.push(info);
      }
    }

    // Compact single-line summary bar: details live in the right sidebar tree.
    const items = Array.isArray(storeArr) && storeArr.length ? storeArr : [info];
    let bar = wrap.querySelector(".artifact-summary");
    if (!bar) {
      bar = document.createElement("button");
      bar.type = "button";
      bar.className = "artifact-summary";
      wrap.append(bar);
    }
    const names = items
      .map((it) => stripWinPrefix(it.rel_path || it.abs_path || it.title || "").split(/[\\/]/).pop())
      .filter(Boolean);
    const shown = names.slice(0, 3).join("、") + (names.length > 3 ? ` 等 ${names.length} 项` : "");
    bar.innerHTML = `${uiIcon("folder", "ui-ico--muted")} 本轮修改 · ${names.length} 个文件<span class="artifact-summary__names">${esc(shown)}</span><span class="artifact-summary__go">在侧栏查看 ›</span>`;
    bar.onclick = () => {
      // 派发所有文件路径，让树依次登记并展开
      for (const it of items) {
        const rel = stripWinPrefix(it.rel_path || it.abs_path || "");
        if (rel) {
          document.dispatchEvent(new CustomEvent("strata:reveal-file", { detail: rel }));
        }
      }
    };
  }

  export function appendCompactNoticeCard(info) {
    const empty = $("empty-state");
    if (empty) empty.remove();
    const box = document.createElement("div");
    box.className = "compact-card";
    const srcLabel = info.source === "model" ? "由本地模型归纳" : "本地结构化摘要";
    const pctText = info.before_pct !== undefined
      ? `（约从 ${info.before_pct}% 降至 ${info.after_pct}%）`
      : "";
    const msg = info.ok
      ? `已压缩较早的 ${info.summarized_count} 条消息${pctText} · ${srcLabel}`
      : (info.message || "暂无可压缩的消息");
    box.innerHTML = info.ok && info.summary
      ? `<div class="compact-card__title">${uiIcon("compact", "ui-ico--muted")} ${esc(msg)}</div><details><summary>查看压缩摘要</summary><pre>${esc(info.summary)}</pre></details>`
      : `<div class="compact-card__title">${uiIcon("compact", "ui-ico--muted")} ${esc(msg)}</div>`;
    $("chat-thread").append(box);
    scrollBottom();
  }

  export function renderUserQuoteHtml(quote) {
    if (!quote || !quote.text) return "";
    const roleLabel = quote.role === "assistant" ? "助手" : "用户";
    return `<div class="msg__quote" title="点击展开 / 收起引用内容"><span class="msg__quote-tag">引用${roleLabel}</span><span class="msg__quote-text">${esc(quote.text)}</span></div>`;
  }

  function getSelectedTextWithin(container) {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
    const text = String(sel.toString() || "").trim();
    if (!text) return "";
    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const node = common && common.nodeType === 1 ? common : common?.parentElement;
    if (!container || !node || !container.contains(node)) return "";
    return text;
  }

  export function setPendingQuote(role, text) {
    const raw = String(text || "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!raw) return;
    const stored = raw.slice(0, 1200);
    const preview = raw.replace(/\s+/g, " ");
    patchState({ pendingQuote: { role, text: stored } });
    $("quote-banner-text").textContent = preview.length > 90 ? preview.slice(0, 90) + "…" : preview;
    $("quote-banner").hidden = false;
    $("prompt-input").focus();
  }

  export function clearPendingQuote() {
    patchState({ pendingQuote: null });
    $("quote-banner").hidden = true;
    $("quote-banner-text").textContent = "";
  }

  $("quote-clear-btn").addEventListener("click", clearPendingQuote);

  // Floating "引用选中" button when user selects text inside any chat message
  (() => {
    const thread = $("chat-thread");
    if (!thread) return;
    let pop = null;
    let activeSel = null;

    const ensurePop = () => {
      if (pop) return pop;
      pop = document.createElement("button");
      pop.type = "button";
      pop.className = "quote-sel-popover";
      pop.hidden = true;
      pop.innerHTML = `<span>“</span><span>引用选中</span>`;
      pop.addEventListener("mousedown", (e) => {
        // Keep browser text selection alive until click fires
        e.preventDefault();
      });
      pop.addEventListener("click", (e) => {
        e.stopPropagation();
        if (activeSel && activeSel.text) {
          setPendingQuote(activeSel.role, activeSel.text);
        }
        window.getSelection?.()?.removeAllRanges();
        hidePop();
      });
      document.body.append(pop);
      return pop;
    };

    const hidePop = () => {
      activeSel = null;
      if (pop) pop.hidden = true;
    };

    const updateFromSelection = () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        hidePop();
        return;
      }
      const text = String(sel.toString() || "").trim();
      if (!text) {
        hidePop();
        return;
      }
      const range = sel.getRangeAt(0);
      const startEl = range.startContainer?.nodeType === 1 ? range.startContainer : range.startContainer?.parentElement;
      const msgEl = startEl?.closest?.("#chat-thread .msg");
      if (!msgEl || !thread.contains(msgEl)) {
        hidePop();
        return;
      }
      // Do not offer selection quote from inside our own quote block / footer buttons
      if (startEl?.closest?.(".msg-foot")) {
        hidePop();
        return;
      }
      const role = msgEl.classList.contains("msg--user") ? "user" : "assistant";
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hidePop();
        return;
      }
      const btn = ensurePop();
      activeSel = { role, text };
      const top = Math.max(46, rect.top - 8);
      const left = Math.min(window.innerWidth - 64, Math.max(64, rect.left + rect.width / 2));
      btn.style.top = `${top}px`;
      btn.style.left = `${left}px`;
      btn.hidden = false;
    };

    thread.addEventListener("mouseup", () => setTimeout(updateFromSelection, 0));
    thread.addEventListener("keyup", () => setTimeout(updateFromSelection, 0));
    thread.addEventListener("scroll", hidePop, { passive: true });
    thread.addEventListener("click", (e) => {
      const q = e.target.closest?.(".msg__quote");
      if (q && !String(window.getSelection?.()?.toString() || "").trim()) {
        q.classList.toggle("is-expanded");
      }
    });
    document.addEventListener("mousedown", (e) => {
      if (pop && !pop.hidden && !pop.contains(e.target)) hidePop();
    });
    window.addEventListener("resize", hidePop);
  })();

  export async function branchConversationAt(entryIdx) {
    if (appState.busy) return;
    const cur = activeConv();
    const clonedEntries = JSON.parse(JSON.stringify((cur.entries || []).slice(0, entryIdx + 1)));
    const branched = makeConv(cur.workdir || appState.workdir);
    branched.title = `${(cur.title || "对话").slice(0, 18)} · 分支`;
    branched.entries = clonedEntries;
    branched.turns = clonedEntries.filter((e) => e.role === "user").length;
    branched.steps = 0;
    branched.sessionTokens = cur.sessionTokens || 0;
    appState.conversations.unshift(branched);
    await switchConversation(branched.id);
    switchTab("chat");
  }

  export async function retryAssistantAt(entryIdx) {
    if (appState.busy) return;
    const conv = activeConv();
    let userIdx = -1;
    for (let i = entryIdx; i >= 0; i--) {
      if (conv.entries[i]?.role === "user") {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return;
    const promptText = conv.entries[userIdx].text || "";
    const promptQuote = conv.entries[userIdx].quote || null;
    conv.entries = conv.entries.slice(0, userIdx);
    saveConversations();
    await switchConversation(conv.id);
    await dispatchPromptSubmission(promptText, [], promptQuote);
  }

  export function buildMessageFooter(ent, idx) {
    const foot = document.createElement("div");
    foot.className = "msg-foot";
    const copySvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="6.5" y="6.5" width="9" height="10" rx="2"/><path d="M13.5 6.5V5a2 2 0 0 0-2-2H5.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1"/></svg>`;
    const retrySvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M16 10a6 6 0 1 1-1.7-4.2L16 7.5"/><path d="M16 3.5v4h-4"/></svg>`;
    const quoteSvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4.5 11.5h3v4h-3v-4c0-2.5 1-4.2 3-5.2M12 11.5h3v4h-3v-4c0-2.5 1-4.2 3-5.2"/></svg>`;
    const branchSvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="15" r="2"/><circle cx="14" cy="13" r="2"/><path d="M6 7v6M6 8c0 2.5 2 3 8 3"/></svg>`;

    const actions = document.createElement("div");
    actions.className = "msg-actions";
    if (ent.role === "assistant") {
      actions.innerHTML = `
        <button class="msg-act-btn" data-mact="copy" type="button" title="复制回答">${copySvg}</button>
        <button class="msg-act-btn" data-mact="retry" type="button" title="重新询问">${retrySvg}</button>
        <button class="msg-act-btn" data-mact="quote" type="button" title="引用回复">${quoteSvg}</button>
        <button class="msg-act-btn" data-mact="branch" type="button" title="从此处分支新对话">${branchSvg}</button>`;
    } else {
      const editSvg = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M13.5 3.5 16.5 6.5 7 16H4v-3l9.5-9.5Z"/></svg>`;
      actions.innerHTML = `
        <button class="msg-act-btn" data-mact="copy" type="button" title="复制消息">${copySvg}</button>
        <button class="msg-act-btn" data-mact="edit" type="button" title="编辑并重发">${editSvg}</button>
        <button class="msg-act-btn" data-mact="quote" type="button" title="引用该消息">${quoteSvg}</button>
        <button class="msg-act-btn" data-mact="branch" type="button" title="从此处分支新对话">${branchSvg}</button>`;
    }

    actions.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-mact]");
      if (!btn) return;
      const act = btn.dataset.mact;
      if (act === "copy") {
        navigator.clipboard?.writeText(ent.text || "");
        btn.classList.add("is-ok");
        setTimeout(() => btn.classList.remove("is-ok"), 1200);
      } else if (act === "edit") {
        if (appState.busy) return;
        const edited = await appPrompt({
          title: "编辑并重发消息",
          msg: "修改内容后，将从此条消息起重新生成后续回复：",
          defaultValue: ent.text || "",
          okText: "重发",
        });
        if (!edited || !edited.trim()) return;
        const conv = activeConv();
        conv.entries = (conv.entries || []).slice(0, idx);
        saveConversations();
        await switchConversation(conv.id);
        await dispatchPromptSubmission(edited.trim(), ent.attachments || [], ent.quote || null);
      } else if (act === "quote") {
        const msgEl = foot.closest(".msg");
        const selected = getSelectedTextWithin(msgEl);
        setPendingQuote(ent.role, selected || ent.text || "");
      } else if (act === "branch") {
        branchConversationAt(idx);
      } else if (act === "retry") {
        retryAssistantAt(idx);
      }
    });

    foot.append(actions);
    if (ent.role === "assistant" && (ent.statsSummary || ent.telemetryLine)) {
      const stat = document.createElement("span");
      stat.className = "telemetry-line";
      stat.textContent = ent.statsSummary || ent.telemetryLine || "";
      foot.append(stat);
    }
    return foot;
  }

  export function renderConversationThread(conv) {
    const thread = $("chat-thread");
    thread.innerHTML = "";
    if (!conv.entries || !conv.entries.length) {
      renderEmptyState();
      return;
    }
    conv.entries.forEach((ent, idx) => {
      if (ent.role === "compact") {
        appendCompactNoticeCard(ent);
      } else if (ent.role === "user") {
        const userMsg = document.createElement("div");
        userMsg.className = "msg msg--user";
        const steerHtml = ent.interjected ? `<div class="msg__steer-tag">中途插话</div>` : "";
        const quoteHtml = renderUserQuoteHtml(ent.quote);
        const attHtml = Array.isArray(ent.attachments) && ent.attachments.length
          ? `<div class="msg__atts">${ent.attachments.map((a) => `<span class="msg__att-tag">${esc(a.name)}</span>`).join("")}</div>`
          : "";
        userMsg.innerHTML = `${steerHtml}${quoteHtml}${attHtml}<div class="msg__bubble">${esc(ent.text || "(已附加文件)")}</div>`;
        userMsg.append(buildMessageFooter(ent, idx));
        thread.append(userMsg);
      } else {
        const card = createAssistantCard();
        if (ent.thinking) {
          card.thinkingText = ent.thinking;
          updateThinkingIndicator(card);
        }
        if (Array.isArray(ent.segments) && ent.segments.length) {
          for (const seg of ent.segments) {
            if (seg.type === "tools" && Array.isArray(seg.items) && seg.items.length) {
              const group = createActionGroupElement(seg.items.map((it) => ({ ...it, status: "done" })));
              card.timelineEl.append(group.el);
            } else if (seg.type === "text" && seg.text) {
              const el = document.createElement("div");
              el.className = "md-body timeline-text";
              el.innerHTML = renderMarkdown(seg.text);
              card.timelineEl.append(el);
            }
          }
        } else {
          // Backward compatibility for older saved conversations without segments
          if (Array.isArray(ent.tools) && ent.tools.length) {
            const group = createActionGroupElement(ent.tools.map((it) => ({ ...it, status: "done" })));
            card.timelineEl.append(group.el);
          }
          if (ent.text) {
            const el = document.createElement("div");
            el.className = "md-body timeline-text";
            el.innerHTML = renderMarkdown(ent.text);
            card.timelineEl.append(el);
          }
        }
        if (Array.isArray(ent.todos) && ent.todos.length) renderTodoStages(card.todoEl, ent.todos, ent.elapsedMs || null, { finished: true });
        if (Array.isArray(ent.previews)) ent.previews.forEach((p) => upsertPreviewArtifact(card.previewsWrap, p, ent.previews));
        card.answerText = ent.text || "";
        card.summaryLabel.textContent = ent.summaryText || `已完成 · ${fmtSecs(ent.elapsedMs || 1000)}`;
        card.footEl.replaceWith(buildMessageFooter(ent, idx));
      }
    });
    renderTurnNavigator(conv);
    scrollBottom();
  }

  function renderTurnNavigator() {
    const scrollWrap = $("chat-scroll");
    if (!scrollWrap) return;
    scrollWrap.querySelector(".turn-nav")?.remove();
    const userEls = [...scrollWrap.querySelectorAll(".msg--user")];
    if (userEls.length < 3) return;
    const nav = document.createElement("div");
    nav.className = "turn-nav";
    userEls.forEach((el, i) => {
      const txt = (el.querySelector(".msg__bubble")?.textContent || "").trim().slice(0, 48);
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "turn-nav__dot";
      dot.title = `第 ${i + 1} 轮：${txt}`;
      dot.addEventListener("click", () => el.scrollIntoView({ behavior: "smooth", block: "center" }));
      nav.append(dot);
    });
    scrollWrap.append(nav);
  }

  export function clearApprovalDock() {
    const dock = $("approval-dock");
    if (!dock) return;
    dock.innerHTML = "";
    dock.hidden = true;
  }

  export async function switchConversation(convId) {
    clearSuggestion();
    stopLoopCommand(true);
    clearApprovalDock();
    patchState({ activeConvId: convId });
    const conv = activeConv();
    const turns = (conv.entries || [])
      .filter((e) => e.role === "user" || e.role === "compact" || (e.role === "assistant" && e.text))
      .map((e) => e.role === "compact"
        ? { role: "user", content: `<compacted-summary>\n${e.summary || ""}\n</compacted-summary>` }
        : { role: e.role, content: e.text || "" });
    try {
      await invoke("sync_conversation", {
        turns,
        workdir: conv.workdir || appState.workdir || null,
        turnCount: conv.turns || 0,
        stepCount: conv.steps || 0,
        sessionTokens: conv.sessionTokens || 0,
      });
    } catch (e) {}
    if (conv.workdir) updateWorkdirUI(conv.workdir);
    renderConversationThread(conv);
    renderConversations();
    renderQueueDock();
    updateTelemetryDisplays({});
    saveConversations();
  }

