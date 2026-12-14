// Strata Desktop Lite — conversation persistence, thread rendering
import { $, STORAGE_CONVS, appConfirm, appState, esc, fmtAge, fmtSecs, invoke, patchState, stripWinPrefix, toast } from "./00-core.js";
import { autoResizePrompt, stopLoopCommand, switchTab } from "./40-nav-composer.js";
import { createAssistantCard, dispatchPromptSubmission, scrollBottom } from "./90-chat-serving.js";
import { openPreviewDrawer } from "./20-preview-dock.js";
import { renderMarkdown } from "./10-highlight.js";
import { updateTelemetryDisplays } from "./80-monitor.js";
import { updateWorkdirUI } from "./50-configs-prompt.js";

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

  export function renderConversations() {
    const list = $("conv-list");
    const q = appState.searchQuery.trim().toLowerCase();
    const filtered = appState.conversations.filter((c) => !q || (c.title || "").toLowerCase().includes(q));
    list.innerHTML = "";
    for (const c of filtered) {
      const row = document.createElement("div");
      row.className = "conv-item" + (c.id === appState.activeConvId ? " is-active" : "");
      row.innerHTML = `
        <span class="conv-item__title" title="${esc(c.title)}">${esc(c.title || "新对话")}</span>
        <span class="conv-item__age">${esc(fmtAge(c.updatedAt))}</span>
        <button class="conv-item__del" type="button" title="删除对话">×</button>`;
      row.addEventListener("click", async (e) => {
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
    }
    $("topbar-conv-title").textContent = activeConv().title || "新对话";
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
        <div class="welcome-mark">
          <span></span><span></span>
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

  export function renderTodoStages(container, stages) {
    if (!Array.isArray(stages) || !stages.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const doneCnt = stages.filter((s) => s.status === "done").length;
    container.innerHTML = `
      <div class="todo-card__head">✓ 已完成 ${doneCnt} / ${stages.length} 个阶段</div>
      ${stages
        .map((s) => {
          const icon = s.status === "done" ? "✓" : s.status === "in_progress" ? "◐" : "○";
          return `<div class="todo-stage" data-status="${esc(s.status)}"><span>${icon}</span><span>${esc(s.title)}</span></div>`;
        })
        .join("")}`;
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

    let card = Array.from(wrap.children).find((el) => el.dataset?.fileKey === key);
    if (!card) {
      card = document.createElement("div");
      card.className = "preview-artifact";
      card.dataset.fileKey = key;
      wrap.append(card);
    }

    const sizeTxt = fmtBytes(info.size);
    const addTxt = info.added_lines > 0 ? `<span class="diff-add">+${info.added_lines}</span>` : "";
    const delTxt = info.removed_lines > 0 ? `<span class="diff-del">-${info.removed_lines}</span>` : "";
    const metaParts = [sizeTxt ? `<span>${esc(sizeTxt)}</span>` : "", addTxt, delTxt].filter(Boolean).join(" · ");
    const targetPath = stripWinPrefix(info.abs_path || info.rel_path || "");

    card.innerHTML = `
      <span class="preview-artifact__badge">${esc(info.ext || "file")}</span>
      <div class="preview-artifact__info">
        <span class="preview-artifact__name" title="${esc(targetPath)}">${esc(info.title || info.rel_path)}</span>
        ${metaParts ? `<div class="preview-artifact__meta">${metaParts}</div>` : `<div class="preview-artifact__meta">${esc(targetPath)}</div>`}
      </div>
      <div class="preview-artifact__actions">
        <button class="st-btn st-btn--sm" data-act="preview" type="button">预览</button>
        <div class="split-btn-group">
          <button type="button" data-act="open">打开</button>
          <button type="button" class="split-btn-group__more" data-act="more" title="更多操作"><svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5L6 8L9.5 4.5"/></svg></button>
        </div>
      </div>
      <div class="artifact-menu" hidden>
        <button type="button" data-menu="open">在默认应用中打开</button>
        <button type="button" data-menu="reveal">在文件管理器中显示</button>
        <button type="button" data-menu="copy">复制文件路径</button>
      </div>`;

    const doPreview = async () => {
      try {
        const res = await invoke("read_preview_file", { relPath: info.abs_path || info.rel_path });
        openPreviewDrawer({
          title: info.title || info.rel_path,
          url: stripWinPrefix(res.abs_path || targetPath),
          absPath: res.abs_path || targetPath,
          image: res.kind === "image" ? res.data_url : null,
          html: res.kind === "html" || res.kind === "svg" ? res.content : null,
          text: res.kind === "text" ? res.content : null,
          binary: res.kind === "binary",
        });
      } catch (e) {
        toast("预览失败: " + e);
      }
    };

    card.querySelector('[data-act="preview"]').addEventListener("click", doPreview);
    card.querySelector('[data-act="open"]').addEventListener("click", () => {
      invoke("open_file_external", { path: targetPath }).catch((e) => toast("打开失败: " + e));
    });
    const menu = card.querySelector(".artifact-menu");
    card.querySelector('[data-act="more"]').addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      document.querySelectorAll(".artifact-menu").forEach((m) => { m.hidden = true; });
      menu.hidden = !willOpen;
    });
    menu.addEventListener("click", (e) => {
      e.stopPropagation();
      const act = e.target.closest("button")?.dataset.menu;
      menu.hidden = true;
      if (act === "open") invoke("open_file_external", { path: targetPath }).catch((err) => toast("打开失败: " + err));
      else if (act === "reveal") invoke("reveal_in_explorer", { path: targetPath }).catch((err) => toast("打开目录失败: " + err));
      else if (act === "copy") navigator.clipboard?.writeText(targetPath);
    });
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
      ? `<div class="compact-card__title">🗜 ${esc(msg)}</div><details><summary>查看压缩摘要</summary><pre>${esc(info.summary)}</pre></details>`
      : `<div class="compact-card__title">🗜 ${esc(msg)}</div>`;
    $("chat-thread").append(box);
    scrollBottom();
  }

  export function setPendingQuote(role, text) {
    const snippet = String(text || "").replace(/\s+/g, " ").trim();
    if (!snippet) return;
    patchState({ pendingQuote: { role, text: snippet.slice(0, 600) } });
    $("quote-banner-text").textContent = snippet.length > 90 ? snippet.slice(0, 90) + "…" : snippet;
    $("quote-banner").hidden = false;
    $("prompt-input").focus();
  }

  export function clearPendingQuote() {
    patchState({ pendingQuote: null });
    $("quote-banner").hidden = true;
    $("quote-banner-text").textContent = "";
  }

  $("quote-clear-btn").addEventListener("click", clearPendingQuote);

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
    conv.entries = conv.entries.slice(0, userIdx);
    saveConversations();
    await switchConversation(conv.id);
    await dispatchPromptSubmission(promptText, []);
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
      actions.innerHTML = `
        <button class="msg-act-btn" data-mact="copy" type="button" title="复制消息">${copySvg}</button>
        <button class="msg-act-btn" data-mact="quote" type="button" title="引用该消息">${quoteSvg}</button>
        <button class="msg-act-btn" data-mact="branch" type="button" title="从此处分支新对话">${branchSvg}</button>`;
    }

    actions.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-mact]");
      if (!btn) return;
      const act = btn.dataset.mact;
      if (act === "copy") {
        navigator.clipboard?.writeText(ent.text || "");
        btn.classList.add("is-ok");
        setTimeout(() => btn.classList.remove("is-ok"), 1200);
      } else if (act === "quote") {
        setPendingQuote(ent.role, ent.text || "");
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
        const attHtml = Array.isArray(ent.attachments) && ent.attachments.length
          ? `<div class="msg__atts">${ent.attachments.map((a) => `<span class="msg__att-tag">${esc(a.name)}</span>`).join("")}</div>`
          : "";
        userMsg.innerHTML = `${attHtml}<div class="msg__bubble">${esc(ent.text || "")}</div>`;
        userMsg.append(buildMessageFooter(ent, idx));
        thread.append(userMsg);
      } else {
        const card = createAssistantCard();
        if (ent.thinking) {
          card.thinkingText = ent.thinking;
          card.thinkBody.hidden = false;
          card.thinkBody.textContent = ent.thinking;
        }
        if (Array.isArray(ent.tools)) {
          for (const t of ent.tools) {
            const tc = document.createElement("div");
            tc.className = "tool-card" + (t.ok === false ? " is-failed" : "");
            const argStr = JSON.stringify(t.args || {});
            const cls = t.ok === false ? "tool-badge--err" : "tool-badge--ok";
            const txt = t.ok === false ? "失败" : "成功";
            tc.innerHTML = `
              <div class="tool-card__head">
                <span class="tool-card__name">${esc(t.name)}</span>
                <span class="tool-card__preview">${esc(argStr)}</span>
                <span class="tool-badge ${cls}">${txt}</span>
              </div>
              <div class="tool-card__body">${esc("ARGS:\n" + argStr + "\n\nRESULT:\n" + JSON.stringify(t.result || {}, null, 2))}</div>`;
            card.toolsWrap.append(tc);
          }
        }
        if (Array.isArray(ent.todos) && ent.todos.length) renderTodoStages(card.todoEl, ent.todos);
        if (Array.isArray(ent.previews)) ent.previews.forEach((p) => upsertPreviewArtifact(card.previewsWrap, p));
        card.answerText = ent.text || "";
        card.mdEl.innerHTML = renderMarkdown(card.answerText);
        card.summaryLabel.textContent = ent.summaryText || `已工作 ${fmtSecs(ent.elapsedMs || 1000)}`;
        card.footEl.replaceWith(buildMessageFooter(ent, idx));
      }
    });
    scrollBottom();
  }

  export function clearApprovalDock() {
    const dock = $("approval-dock");
    if (!dock) return;
    dock.innerHTML = "";
    dock.hidden = true;
  }

  export async function switchConversation(convId) {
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
    updateTelemetryDisplays({});
    saveConversations();
  }

