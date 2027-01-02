// Personal Harness — new conversation, serving view, assistant card, chat dispatch
import { activeConv, appendCompactNoticeCard, buildMessageFooter, clearApprovalDock, clearPendingQuote, makeConv, renderConversations, renderEmptyState, renderTodoStages, renderUserQuoteHtml, saveConversations } from "./30-conversations.js";
import { $, appConfirm, appPrompt, appState, esc, fmtSecs, fmtTokens, invoke, patchState, runRefresh, stripWinPrefix, tauriDialog, toast, uiIcon } from "./00-core.js";
import { applyAppearanceSettings, openSettingsModal, renderSettingsTools } from "./100-settings.js";
import { autoResizePrompt, closeAllPopovers, exportActiveConversation, openWebsitePreview, pickFolderForWorkdir, pickPreviewLocalFile, renderAttachments, runCompactCommand, showSlashHelpCard, startLoopCommand, stopLoopCommand, switchTab, updateEffortUI, updatePermissionUI } from "./40-nav-composer.js";
import { fillPromptPanel } from "./50-configs-prompt.js";
import { openPreviewDrawer, openRightDock, isAbsPath, refreshDockChanges, registerExternalFile } from "./20-preview-dock.js";
import { refreshRuntime, updateTelemetryDisplays } from "./80-monitor.js";
import { renderPlugins } from "./60-plugins-mcp.js";

  // ---- Next-turn prediction suggestion & Auto concise Chinese title ----
  let activeSuggestionText = "";
  let suggestionSeq = 0;

  export function hasActiveSuggestion() {
    return Boolean(activeSuggestionText && !$("suggestion-bar")?.hidden);
  }

  export function clearSuggestion() {
    suggestionSeq += 1;
    activeSuggestionText = "";
    const bar = $("suggestion-bar");
    if (bar) bar.hidden = true;
    const txt = $("suggestion-text");
    if (txt) txt.textContent = "";
  }

  export function acceptSuggestion() {
    if (!activeSuggestionText) return false;
    const ta = $("prompt-input");
    if (!ta) return false;
    const text = activeSuggestionText;
    clearSuggestion();
    ta.value = text;
    autoResizePrompt();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    return true;
  }

  function cleanOneLine(s, maxLen = 40) {
    let out = String(s || "").replace(/\r?\n+/g, " ").trim();
    out = out.replace(/^(标题|工作标题|建议|下一句|下一步)[:：]\s*/i, "");
    out = out.replace(/^["'“”‘’`「」『』《》]+|["'“”‘’`「」『』《》]+$/g, "").trim();
    out = out.replace(/[。！!；;]+$/, "").trim();
    return out.slice(0, maxLen);
  }

  export async function maybeGenerateAutoTitle(conv) {
    if (!conv || conv.customTitle || !conv.autoTitlePending) return;
    if (appState.settings.auto_chat_title === false) {
      conv.autoTitlePending = false;
      return;
    }
    const entries = conv.entries || [];
    const firstUser = entries.find((e) => e.role === "user" && (e.text || "").trim());
    const firstAsst = entries.find((e) => e.role === "assistant" && (e.answer || e.text || "").trim());
    if (!firstUser || !firstAsst) return;
    conv.autoTitlePending = false;
    const targetId = conv.id;
    const uSnippet = String(firstUser.text || "").slice(0, 300);
    const aSnippet = String(firstAsst.answer || firstAsst.text || "").slice(0, 300);
    try {
      const raw = await invoke("quick_complete", {
        system: "你是会话标题助手。请根据用户的第一轮提问和助手回复，提炼一个 4 到 12 个字的简短中文工作标题（动词+对象，直观概括正在做的事情）。只输出标题本身，不要引号、标点或解释。",
        user: `用户：${uSnippet}\n助手：${aSnippet}`,
        maxTokens: 36,
      });
      const title = cleanOneLine(raw, 22);
      if (!title || title.length < 2) return;
      const target = appState.conversations.find((c) => c.id === targetId);
      if (!target || target.customTitle) return;
      target.title = title;
      saveConversations();
      renderConversations();
    } catch (e) {}
  }

  function extractSuggestionSnippet(text, maxChars = 560) {
    const s = String(text || "").trim();
    if (s.length <= maxChars) return s;
    const summaryIdx = s.search(/[\[【]阶段总结[\]】]|#{1,3}\s*阶段总结/);
    if (summaryIdx >= 0) {
      const fromSummary = s.slice(summaryIdx);
      if (fromSummary.length <= maxChars) return fromSummary;
      return `${fromSummary.slice(0, maxChars - 120)}\n…\n${fromSummary.slice(-120)}`;
    }
    const headLen = Math.floor(maxChars * 0.35);
    const tailLen = maxChars - headLen - 4;
    return `${s.slice(0, headLen)}\n…\n${s.slice(-tailLen)}`;
  }

  export async function maybeGenerateSuggestion(conv) {
    if (!conv || !appState.settings.next_turn_suggestion) return;
    const entries = conv.entries || [];
    const tail = entries.slice(-4).filter((e) => e.role === "user" || e.role === "assistant");
    if (tail.length < 2) return;
    const summary = tail
      .map((e) => {
        const raw = e.role === "user" ? (e.text || "") : (e.answer || e.text || "");
        const maxLen = e.role === "user" ? 220 : 600;
        return `${e.role === "user" ? "用户" : "助手"}：${extractSuggestionSnippet(raw, maxLen)}`;
      })
      .join("\n");
    const mySeq = ++suggestionSeq;
    const targetId = conv.id;
    try {
      const raw = await invoke("quick_complete", {
        system: "你是对话输入预测助手。请仔细阅读助手回复末尾（尤其是阶段总结/验证结果/待确认事项）。如果任务已经完全做完且没有后续待办、确认或待验证项，只输出 NONE；如果助手提出了明确待确认项（如是否删除临时文件、是否安装、重启验证）或仍有合理下一步，请预测用户最可能发出的下一句简短中文指令（不超过 28 个字，一句完整的话）。切勿再问“怎么修复”已解决的问题。只输出这句话本身或 NONE，不要引号、序号或解释。",
        user: summary,
        maxTokens: 64,
      });
      if (mySeq !== suggestionSeq || appState.busy || appState.activeConvId !== targetId) return;
      if (($("prompt-input")?.value || "").trim()) return;
      const text = cleanOneLine(raw, 48);
      if (!text || text.length < 2 || /^(none|null|无|无需|没有|已完成)$/i.test(text)) {
        clearSuggestion();
        return;
      }
      activeSuggestionText = text;
      const txtEl = $("suggestion-text");
      const bar = $("suggestion-bar");
      if (txtEl) txtEl.textContent = text;
      if (bar) bar.hidden = false;
    } catch (e) {}
  }

  $("suggestion-accept-btn")?.addEventListener("click", () => acceptSuggestion());
  $("suggestion-dismiss-btn")?.addEventListener("click", () => clearSuggestion());
  $("prompt-input")?.addEventListener("input", () => {
    if (activeSuggestionText && ($("prompt-input")?.value || "").length > 0) clearSuggestion();
  });

  export async function createNewConversation() {
    if (appState.busy) return;
    clearSuggestion();
    stopLoopCommand(true);
    clearApprovalDock();
    pendingSteers.clear();
    editingQueueId = null;
    editingQueueDraft = null;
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
    renderQueueDock();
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
      try {
        patchState({ plugins: await invoke("import_plugin_archive", { zipPath: picked }) });
        renderPlugins();
        toast("插件导入成功");
      } catch (err) { toast(String(err)); }
    }
  });

  $("send-btn").addEventListener("click", async (e) => {
    if (!appState.busy) return;
    e.preventDefault();
    await invoke("stop_chat");
  });

  $("chat-thread").addEventListener("click", async (e) => {
    const wrapBtn = e.target.closest(".wrap-btn");
    if (wrapBtn) {
      const pre = wrapBtn.closest("pre");
      const wrapped = pre?.classList.toggle("is-wrapped");
      wrapBtn.textContent = wrapped ? "不换行" : "换行";
      return;
    }
    const copyBtn = e.target.closest(".copy-btn");
    if (copyBtn) {
      const code = copyBtn.closest("pre")?.querySelector("code")?.textContent || "";
      navigator.clipboard?.writeText(code);
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
      return;
    }
    const tcDiffBtn = e.target.closest("[data-tc-diff]");
    if (tcDiffBtn) {
      e.preventDefault();
      e.stopPropagation();
      const snapId = tcDiffBtn.dataset.tcDiff;
      try {
        const d = await invoke("get_file_snapshot_diff", { id: snapId });
        openPreviewDrawer({
          title: `Diff · ${(d.rel_path || "").split(/[\\/]/).pop() || d.rel_path}`,
          url: stripWinPrefix(d.abs_path || d.rel_path),
          absPath: d.abs_path || "",
          diffText: d.diff || "",
          diffSnapshotId: snapId,
          diffAdded: d.added || 0,
          diffRemoved: d.removed || 0,
        });
      } catch (err) { toast("读取 Diff 失败：" + String(err)); }
      return;
    }
    const tcUndoBtn = e.target.closest("[data-tc-undo]");
    if (tcUndoBtn) {
      e.preventDefault();
      e.stopPropagation();
      const snapId = tcUndoBtn.dataset.tcUndo;
      const fname = tcUndoBtn.dataset.tcFile || "该文件";
      const ok = await appConfirm({ title: "撤销此次改动？", msg: `将恢复 ${fname} 到修改前的快照状态。`, okText: "确认撤销", cancelText: "取消" });
      if (!ok) return;
      try {
        await invoke("undo_file_snapshot", { id: snapId });
        toast(`已撤销：${fname}`);
        tcUndoBtn.remove();
        refreshDockChanges();
      } catch (err) { toast("撤销失败：" + String(err)); }
      return;
    }
    const fileChip = e.target.closest(".action-chip[data-reveal]");
    if (fileChip) {
      e.preventDefault();
      e.stopPropagation();
      const target = fileChip.dataset.reveal || "";
      if (target) {
        await openChatPath(target, fileChip);
      }
      return;
    }
    const mdFile = e.target.closest(".md-file[data-path]");
    if (mdFile) {
      e.preventDefault();
      e.stopPropagation();
      const target = mdFile.dataset.path || "";
      if (target) {
        await openChatPath(target, mdFile);
      }
      return;
    }
    const head = e.target.closest(".tool-card__head");
    if (head) head.closest(".tool-card").classList.toggle("is-open");
  });

  function extractAbsPathsFromText(text) {
    const out = [];
    const s = String(text || "");
    if (!s) return out;
    // Match Windows drive paths (stopping at whitespace, quotes, brackets, or CJK/fullwidth chars)
    const re = /[A-Za-z]:[\\/][^\s"'`<>()[\]{}|,;:\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uFF00-\uFFEF]+/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const cleaned = m[0].replace(/[.,;:!?\\\/]+$/, "");
      if (cleaned.length > 3) out.push(cleaned);
    }
    return out;
  }

  function pushDirWithAncestors(list, seen, rawPath, maxUp = 2) {
    const clean = stripWinPrefix(String(rawPath || "")).replace(/[\\/]+$/, "");
    if (!clean || !isAbsPath(clean)) return;
    let cur = clean;
    for (let i = 0; i <= maxUp; i++) {
      const key = cur.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(cur);
      }
      const sep = Math.max(cur.lastIndexOf("\\"), cur.lastIndexOf("/"));
      if (sep <= 2) break; // stop at drive root like C:\
      cur = cur.slice(0, sep);
      // Avoid overly broad roots like "C:\Users"
      if (/^[A-Za-z]:[\\/]Users$/i.test(cur)) break;
    }
  }

  function collectCandidateBaseDirs(sourceEl) {
    const out = [];
    const seen = new Set();
    const addFromTool = (t) => {
      if (!t || typeof t !== "object") return;
      const vals = [
        t.result?.path,
        t.result?.abs_path,
        t.result?.cwd,
        t.args?.path,
        t.args?.filePath,
        t.args?.cwd,
        t.args?.workdir,
        t.args?.dir,
        t.args?.directory,
      ];
      for (const v of vals) {
        if (typeof v === "string" && isAbsPath(stripWinPrefix(v))) {
          pushDirWithAncestors(out, seen, v, 2);
        }
      }
    };
    const addFromText = (txt) => {
      for (const p of extractAbsPathsFromText(txt)) {
        pushDirWithAncestors(out, seen, p, 1);
      }
    };

    // 1. Paths directly on the clicked action-group / message card DOM (highest priority)
    const card = sourceEl?.closest?.(".msg");
    if (card) {
      card.querySelectorAll(".action-chip[data-reveal]").forEach((el) => {
        const p = el.dataset.reveal || "";
        if (isAbsPath(stripWinPrefix(p))) pushDirWithAncestors(out, seen, p, 2);
      });
    }

    // 2. Active streaming assistant turn (if any)
    const act = appState.activeAssistant;
    if (act && Array.isArray(act.toolHistory)) {
      for (let i = act.toolHistory.length - 1; i >= 0; i--) addFromTool(act.toolHistory[i]);
    }

    // 3. Conversation entries (newest first: tools + text paths)
    const entries = activeConv()?.entries || [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const ent = entries[i];
      if (!ent) continue;
      if (Array.isArray(ent.tools)) {
        for (let j = ent.tools.length - 1; j >= 0; j--) addFromTool(ent.tools[j]);
      }
      if (Array.isArray(ent.previews)) {
        for (const pv of ent.previews) {
          if (pv?.abs_path) pushDirWithAncestors(out, seen, pv.abs_path, 2);
        }
      }
      if (ent.text) addFromText(ent.text);
      if (ent.thinking) addFromText(ent.thinking);
      if (out.length >= 36) break;
    }

    // 4. Current workspace as final fallback (resolve_existing_path also appends it)
    if (appState.workdir) pushDirWithAncestors(out, seen, appState.workdir, 0);
    return out.slice(0, 36);
  }

  function isPathInsideWorkdir(absPath) {
    const wd = stripWinPrefix(appState.workdir || "").replace(/[\\/]+$/, "").toLowerCase();
    const p = stripWinPrefix(absPath || "").replace(/[\\/]+$/, "").toLowerCase();
    if (!wd || !p) return false;
    return p === wd || p.startsWith(wd + "\\") || p.startsWith(wd + "/");
  }

  async function openFilePreviewInDock(absPath) {
    const clean = stripWinPrefix(absPath || "");
    if (!clean) return;
    const [p, snapRes] = await Promise.all([
      invoke("read_preview_file_abs", { path: clean }),
      invoke("list_file_snapshots").catch(() => ({ snapshots: [] })),
    ]);
    const resolved = stripWinPrefix(p.abs_path || clean);
    if (!isPathInsideWorkdir(resolved)) {
      registerExternalFile({ abs_path: resolved, rel_path: resolved });
    }
    const snaps = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : [];
    const normRes = resolved.replace(/\\/g, "/").toLowerCase();
    const matchSnap = snaps.find((s) => String(s.abs_path || "").replace(/\\/g, "/").toLowerCase() === normRes);
    let diffPayload = null;
    if (matchSnap) {
      diffPayload = await invoke("get_file_snapshot_diff", { id: matchSnap.id }).catch(() => null);
    }
    const hasDiff = Boolean(diffPayload && typeof diffPayload.diff === "string" && diffPayload.diff.trim());
    openPreviewDrawer({
      title: baseFileName(resolved) || resolved,
      url: resolved,
      absPath: resolved,
      image: p.kind === "image" ? p.data_url : null,
      html: p.kind === "html" || p.kind === "svg" ? p.content : null,
      text: p.kind === "text" ? p.content : null,
      binary: p.kind === "binary",
      truncated: Boolean(p.truncated),
      diffText: hasDiff ? diffPayload.diff : null,
      diffSnapshotId: hasDiff && matchSnap?.can_undo ? matchSnap.id : "",
      diffAdded: hasDiff ? Number(diffPayload.added || 0) : 0,
      diffRemoved: hasDiff ? Number(diffPayload.removed || 0) : 0,
      diffViewMode: hasDiff ? "diff" : "raw",
    });
  }

  async function openChatPath(target, sourceEl) {
    const raw = stripWinPrefix(String(target || "").trim());
    if (!raw) return;
    try {
      const candidates = collectCandidateBaseDirs(sourceEl);
      const res = await invoke("resolve_existing_path", { target: raw, candidates });
      if (!res?.ok || !res.path) {
        toast(`未找到路径：${raw}`);
        return;
      }
      if (res.is_dir) {
        await invoke("open_in_explorer", { path: res.path });
      } else {
        await openFilePreviewInDock(res.path);
      }
    } catch (err) {
      toast("打开路径失败: " + String(err));
    }
  }

  function baseFileName(rawPath) {
    const clean = stripWinPrefix(String(rawPath || "")).replace(/[\\/]+$/, "");
    if (!clean) return "";
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || clean;
  }

  function formatToolLabel(name, count, ok) {
    const n = String(name || "");
    if (n.startsWith("browser_")) {
      if (!ok) return "浏览器操作失败";
      return `浏览器已执行 ${count} 步`;
    }
    if (n.startsWith("mcp__")) {
      const short = n.split("__").slice(-1)[0] || n;
      if (!ok) return `MCP 失败 (${short})`;
      return count > 1 ? `已调用 MCP ${count} 次` : `已调用 ${short}`;
    }
    const map = {
      read_file: ["已读取文件", "已读取 {n} 个文件", "无法读取文件"],
      write_file: ["已写入文件", "已写入 {n} 个文件", "无法写入文件"],
      edit_file: ["已编辑文件", "已编辑 {n} 个文件", "无法编辑文件"],
      list_dir: ["已查看目录", "已查看 {n} 个目录", "无法查看目录"],
      glob_files: ["已查找文件", "已查找 {n} 次文件", "查找文件失败"],
      search_text: ["已搜索内容", "已搜索 {n} 次内容", "搜索失败"],
      run_command: ["已执行命令", "已执行 {n} 条命令", "命令执行失败"],
      job_status: ["已检查任务状态", "已检查 {n} 次任务", "检查任务失败"],
      stop_job: ["已停止后台任务", "已停止 {n} 个任务", "停止任务失败"],
      fetch_url: ["已访问网页", "已访问 {n} 个网页", "访问网页失败"],
      web_search: ["已联网搜索", "已搜索 {n} 次网页", "搜索失败"],
      present_preview: ["已展示预览", "已展示 {n} 个预览", "预览失败"],
      reveal_in_explorer: ["已在资源管理器定位", "已定位 {n} 个路径", "定位失败"],
      open_path: ["已打开文件", "已打开 {n} 个文件", "打开失败"],
      use_skill: ["已加载技能", "已加载 {n} 个技能", "加载技能失败"],
      subagent: ["已调用子助手", "已调用 {n} 次子助手", "子助手调用失败"],
      todo_write: ["已更新阶段清单", "已更新 {n} 次清单", "更新清单失败"],
      ask_user: ["已向你提问", "已提问 {n} 次", "提问失败"],
    };
    const spec = map[n];
    if (!spec) {
      if (!ok) return `${n} 失败`;
      return count > 1 ? `已执行 ${n} (${count})` : `已执行 ${n}`;
    }
    if (!ok) return spec[2];
    return count > 1 ? spec[1].replace("{n}", String(count)) : spec[0];
  }

  function formatRunningLabel(name, args) {
    const n = String(name || "");
    const f = baseFileName(args?.path || args?.filePath || "");
    if (n === "read_file") return f ? `正在读取 ${f}` : "正在读取文件";
    if (n === "write_file") return f ? `正在写入 ${f}` : "正在写入文件";
    if (n === "edit_file") return f ? `正在编辑 ${f}` : "正在编辑文件";
    if (n === "run_command") return "正在执行命令";
    if (n.startsWith("browser_")) return "浏览器操作中";
    if (n === "web_search" || n === "fetch_url") return "正在联网查询";
    if (n === "search_text" || n === "glob_files") return "正在搜索工作区";
    if (n === "list_dir") return "正在浏览目录";
    return `正在调用 ${n}`;
  }

  function formatToolCardMeta(name) {
    const n = String(name || "");
    if (n.startsWith("browser_")) return { icon: "globe", label: "浏览器操作" };
    if (n.startsWith("mcp__")) return { icon: "plug", label: n.split("__").slice(-1)[0] || "MCP" };
    const map = {
      run_command: { icon: "terminal", label: "执行命令" },
      read_file: { icon: "file", label: "读取文件" },
      write_file: { icon: "file", label: "写入文件" },
      edit_file: { icon: "file", label: "编辑文件" },
      list_dir: { icon: "folder", label: "浏览目录" },
      glob_files: { icon: "search", label: "查找文件" },
      search_text: { icon: "search", label: "搜索内容" },
      web_search: { icon: "globe", label: "联网搜索" },
      fetch_url: { icon: "globe", label: "读取网页" },
      job_status: { icon: "terminal", label: "检查任务" },
      stop_job: { icon: "terminal", label: "停止任务" },
      todo_write: { icon: "check", label: "更新清单" },
      ask_user: { icon: "circle", label: "等待确认" },
      subagent: { icon: "spark", label: "子助手" },
      use_skill: { icon: "spark", label: "加载技能" },
    };
    return map[n] || { icon: "terminal", label: n || "工具" };
  }

  export function buildToolCardElement(t) {
    const tc = document.createElement("div");
    const isRunning = t.status === "running";
    const isFailed = !isRunning && t.ok === false;
    tc.className = "tool-card" + (isFailed ? " is-failed" : "") + (isRunning ? " is-running" : "");
    const argStr = JSON.stringify(t.args || {});
    const meta = formatToolCardMeta(t.name);
    const exitCode = (!isRunning && t.result && typeof t.result.exit_code === "number" && t.result.exit_code !== 0)
      ? `<span class="tool-exit-tag">exit ${t.result.exit_code}</span>`
      : "";
    const statusIcon = isRunning
      ? `<span class="tool-status-ico tool-status-ico--run" aria-label="运行中"></span>`
      : isFailed
        ? `<span class="tool-status-ico tool-status-ico--err" title="失败">×</span>`
        : `<span class="tool-status-ico tool-status-ico--ok" title="成功">✓</span>`;
    const bodyTxt = isRunning
      ? `ARGS:\n${argStr}`
      : `ARGS:\n${argStr}\n\nRESULT:\n${JSON.stringify(t.result || {}, null, 2)}`;
    const fileLabel = baseFileName(t.args?.path || t.args?.filePath || "");
    const shortPreview = fileLabel
      ? fileLabel
      : (t.args?.command || t.args?.query || t.args?.url || t.args?.pattern || argStr);
    const snapId = !isRunning && t.result?.snapshot_id ? String(t.result.snapshot_id) : "";
    const snapBtns = snapId
      ? `<button class="st-btn st-btn--xs tool-snap-btn" type="button" data-tc-diff="${esc(snapId)}" title="查看逐行 Diff">Diff</button><button class="st-btn st-btn--xs tool-snap-btn" type="button" data-tc-undo="${esc(snapId)}" data-tc-file="${esc(String(fileLabel || ""))}" title="撤销此操作">撤销</button>`
      : "";
    tc.innerHTML = `
      <div class="tool-card__head" title="${esc(t.name)}">
        <span class="tool-card__ico">${uiIcon(meta.icon, "ui-ico--xs")}</span>
        <span class="tool-card__name">${esc(meta.label)}</span>
        <code class="tool-card__preview">${esc(String(shortPreview))}</code>
        ${exitCode}
        ${snapBtns}
        ${statusIcon}
      </div>
      <div class="tool-card__body">${esc(bodyTxt)}</div>`;
    return tc;
  }

  export function renderActionGroupHeader(group) {
    const items = group.items || [];
    const summaryEl = group.el.querySelector(".action-group__summary");
    if (!summaryEl) return;

    // Exclude noisy todo_write from summary text when other actions exist
    const visible = items.filter((it) => it.name !== "todo_write");
    const activeItems = visible.length ? visible : items;

    const runningItem = activeItems.find((it) => it.status === "running");
    const failedItems = activeItems.filter((it) => it.status !== "running" && it.ok === false);

    // Aggregate counts preserving first-seen order
    const buckets = [];
    const seen = new Map();
    for (const it of activeItems) {
      const key = it.name.startsWith("browser_") ? "browser_*" : it.name;
      const ok = it.status === "running" ? true : it.ok !== false;
      const bkey = `${key}:${ok ? "ok" : "err"}`;
      if (seen.has(bkey)) {
        seen.get(bkey).count += 1;
      } else {
        const entry = { name: key, ok, count: 1 };
        seen.set(bkey, entry);
        buckets.push(entry);
      }
    }

    let labelText = "";
    if (runningItem) {
      const prevDone = activeItems.filter((it) => it.status !== "running");
      if (prevDone.length) {
        const doneBuckets = [];
        const doneSeen = new Map();
        for (const it of prevDone) {
          const key = it.name.startsWith("browser_") ? "browser_*" : it.name;
          const ok = it.ok !== false;
          const bkey = `${key}:${ok ? "ok" : "err"}`;
          if (doneSeen.has(bkey)) doneSeen.get(bkey).count += 1;
          else {
            const entry = { name: key, ok, count: 1 };
            doneSeen.set(bkey, entry);
            doneBuckets.push(entry);
          }
        }
        const parts = doneBuckets.map((b) => formatToolLabel(b.name, b.count, b.ok));
        labelText = `${parts.join("，")}，${formatRunningLabel(runningItem.name, runningItem.args)}`;
      } else {
        labelText = formatRunningLabel(runningItem.name, runningItem.args);
      }
    } else if (buckets.length === 1 && !buckets[0].ok) {
      labelText = formatToolLabel(buckets[0].name, buckets[0].count, false);
    } else {
      labelText = buckets.map((b) => formatToolLabel(b.name, b.count, b.ok)).join("，");
    }

    // Collect compact file chips (prioritize write/edit/failed file ops)
    const chipMap = new Map();
    for (const it of activeItems) {
      const isFileOp = ["write_file", "edit_file", "read_file", "present_preview"].includes(it.name) || Boolean(it.args?.filePath);
      if (!isFileOp) continue;
      const rawP = it.result?.path || it.args?.path || it.args?.filePath || "";
      const name = baseFileName(rawP);
      if (!name) continue;
      // Avoid cluttering chip row with read-only files if there are written/edited/failed files
      const priority = (it.name === "write_file" || it.name === "edit_file" || it.ok === false) ? 2 : 1;
      const prev = chipMap.get(rawP);
      const snapId = !it.status || it.status !== "running" ? String(it.result?.snapshot_id || "") : "";
      if (!prev || priority > prev.priority) {
        chipMap.set(rawP, {
          raw: stripWinPrefix(rawP),
          name,
          priority,
          snapshotId: snapId || prev?.snapshotId || "",
          added: (prev?.added || 0) + Number(it.result?.added_lines || 0),
          removed: (prev?.removed || 0) + Number(it.result?.removed_lines || 0),
        });
      } else {
        if (snapId) prev.snapshotId = snapId;
        prev.added += Number(it.result?.added_lines || 0);
        prev.removed += Number(it.result?.removed_lines || 0);
      }
    }
    const allChips = Array.from(chipMap.values());
    const highChips = allChips.filter((c) => c.priority === 2);
    const chosenChips = (highChips.length ? highChips : (activeItems.length === 1 ? allChips : [])).slice(0, 3);

    const chipsHtml = chosenChips
      .map((c) => {
        const diffInner = `<span class="action-diff__add">+${c.added}</span> <span class="action-diff__rem">-${c.removed}</span>`;
        const diffHtml = (c.added > 0 || c.removed > 0)
          ? (c.snapshotId
            ? `<span class="action-diff action-diff--btn" data-tc-diff="${esc(c.snapshotId)}" title="在侧边栏查看 Diff">${diffInner}</span>`
            : `<span class="action-diff">${diffInner}</span>`)
          : "";
        return `<span class="action-chip" data-reveal="${esc(c.raw)}" title="在侧边栏预览：${esc(c.raw)}">${uiIcon("file", "ui-ico--xs ui-ico--muted")} ${esc(c.name)}</span>${diffHtml}`;
      })
      .join("");

    const failBadge = (!runningItem && failedItems.length > 0)
      ? `<span class="action-fail-tag">· × 失败${failedItems.length > 1 ? ` ${failedItems.length}` : ""}</span>`
      : "";
    const runDot = runningItem ? `<span class="action-run-dot"></span>` : "";

    group.el.classList.toggle("is-failed", !runningItem && failedItems.length > 0 && failedItems.length === activeItems.length);
    group.el.classList.toggle("is-running", Boolean(runningItem));
    summaryEl.innerHTML = `${runDot}<span class="action-group__chev">›</span><span class="action-group__text">${esc(labelText)}</span>${chipsHtml}${failBadge}`;
  }

  export function createActionGroupElement(items = []) {
    const el = document.createElement("details");
    el.className = "action-group";
    el.open = false;
    el.innerHTML = `
      <summary class="action-group__summary"></summary>
      <div class="action-group__drawer"></div>`;
    const drawer = el.querySelector(".action-group__drawer");
    const group = { type: "tools", el, drawer, items };
    for (const it of items) {
      const tc = buildToolCardElement(it);
      it._el = tc;
      drawer.append(tc);
    }
    renderActionGroupHeader(group);
    return group;
  }

  export function ensureTextSegment(a, renderMarkdownFn) {
    const last = a.segments[a.segments.length - 1];
    if (last && last.type === "text") return last;
    const el = document.createElement("div");
    el.className = "md-body timeline-text";
    a.timelineEl.append(el);
    const seg = { type: "text", text: "", el };
    a.segments.push(seg);
    a.activeTextSeg = seg;
    if (renderMarkdownFn) el.innerHTML = renderMarkdownFn("");
    return seg;
  }

  export function ensureToolGroupSegment(a) {
    const last = a.segments[a.segments.length - 1];
    if (last && last.type === "tools") return last;
    const group = createActionGroupElement([]);
    a.timelineEl.append(group.el);
    a.segments.push(group);
    a.activeTextSeg = null;
    return group;
  }

  export function scrollBottom() {
    const sc = $("chat-scroll");
    sc.scrollTop = sc.scrollHeight;
  }

  // ---- API Serving View ----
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

      $("srv-key-hint").textContent = d.api_key_set ? `已启用密钥鉴权（${d.api_key_hint || "****"}）` : "未设置密钥";
      $("srv-key-clear-btn").hidden = !d.api_key_set;
      if ($("srv-kpi-run")) $("srv-kpi-run").textContent = String(d.stats_running ?? 0);
      if ($("srv-kpi-queue")) $("srv-kpi-queue").textContent = String(d.stats_queued ?? 0);
      if ($("srv-kpi-done")) $("srv-kpi-done").textContent = String(d.stats_completed ?? 0);
      if ($("srv-lan-warn")) $("srv-lan-warn").hidden = !(d.lan_sharing && !d.api_key_set);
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
      msg: "请输入新的 Personal API 访问密钥（留空取消）：",
      defaultValue: "sk-ph-" + Math.random().toString(36).slice(2, 12),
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
  let caActiveSdk = "curl";
  function renderConnectSnippet() {
    const baseUrl = appState.servingState?.local_url || "http://127.0.0.1:47831/v1";
    const mid = appState.servingState?.model_id || appState.selectedConfig?.model_name || "YOUR_MODEL_ID";
    const hasKey = Boolean(appState.servingState?.api_key_set);
    const keyVal = hasKey ? "YOUR_API_KEY" : "sk-local";
    if ($("ca-url")) $("ca-url").textContent = baseUrl;
    if ($("ca-model")) $("ca-model").textContent = mid;
    let code = "";
    if (caActiveSdk === "python") {
      code = `import urllib.request, json\n\nreq = urllib.request.Request(\n    "${baseUrl}/chat/completions",\n    data=json.dumps({"model": "${mid}", "messages": [{"role": "user", "content": "你好"}]}).encode(),\n    headers={"Content-Type": "application/json"${hasKey ? `, "Authorization": "Bearer ${keyVal}"` : ""}},\n)\nprint(urllib.request.urlopen(req).read().decode())`;
    } else if (caActiveSdk === "openai") {
      code = `from openai import OpenAI\n\nclient = OpenAI(base_url="${baseUrl}", api_key="${keyVal}")\nresp = client.chat.completions.create(\n    model="${mid}",\n    messages=[{"role": "user", "content": "你好"}],\n)\nprint(resp.choices[0].message.content)`;
    } else if (caActiveSdk === "cherry") {
      code = `供应商类型：OpenAI 兼容\nAPI 地址：${baseUrl}\nAPI 密钥：${hasKey ? "填写你设置的密钥" : "任意填写（如 sk-local）"}\n模型 ID：${mid}`;
    } else {
      code = `curl ${baseUrl}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  ${hasKey ? '-H "Authorization: Bearer YOUR_API_KEY" \\\n  ' : ""}-d '${JSON.stringify({ model: mid, messages: [{ role: "user", content: "Hello" }] }, null, 2)}'`;
    }
    if ($("ca-snippet")) $("ca-snippet").textContent = code;
  }
  $("srv-connect-btn").addEventListener("click", () => {
    renderConnectSnippet();
    $("connect-app-modal").hidden = false;
  });
  $("ca-sdk-tabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ca-sdk]");
    if (!btn) return;
    caActiveSdk = btn.dataset.caSdk;
    $("ca-sdk-tabs").querySelectorAll("[data-ca-sdk]").forEach((b) => b.classList.toggle("is-active", b === btn));
    renderConnectSnippet();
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
    card.dataset.avatarState = "idle";

    const avatarCol = document.createElement("div");
    avatarCol.className = "msg-avatar-col";
    avatarCol.innerHTML = `
      <div class="msg-avatar-wrap">
        <img class="msg-avatar-img" alt="" />
        <span class="msg-avatar-dot" aria-hidden="true"></span>
      </div>`;

    const bodyCol = document.createElement("div");
    bodyCol.className = "msg-body-col";

    const senderName = document.createElement("div");
    senderName.className = "msg-sender-name";

    // Collapsible todo summary pill (matches Image 2 top bar when stages exist)
    const todoEl = document.createElement("details");
    todoEl.className = "todo-card";
    todoEl.hidden = true;

    // Slim header bar: 3-state animated status pill on left, collapsed thinking toggle on right
    const summaryBar = document.createElement("div");
    summaryBar.className = "work-bar";
    summaryBar.dataset.workState = "idle";
    summaryBar.innerHTML = `
      <div class="work-bar__main">
        <span class="work-bar__fx" aria-hidden="true">
          <span class="wb-orb"></span>
          <span class="wb-spinner"></span>
          <span class="wb-done-wrap">
            <span class="wb-ring wb-ring--1"></span>
            <span class="wb-ring wb-ring--2"></span>
            <span class="wb-done-badge">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path class="wb-check-path" d="M5 13l4 4L19 7"/></svg>
            </span>
          </span>
        </span>
        <span class="work-bar__label">准备中…</span>
        <span class="work-bar__meta-pill" hidden></span>
        <span class="work-bar__wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      </div>
      <span class="work-bar__beam" aria-hidden="true"></span>
      <details class="think-toggle-wrap" hidden>
        <summary class="think-toggle">
          <span class="think-toggle__label">思考过程</span>
          <span class="think-toggle__chev">›</span>
        </summary>
        <div class="think-box__body"></div>
      </details>`;

    const urgentWrap = document.createElement("div");
    urgentWrap.className = "urgent-prompts";

    // Interleaved chronological timeline: [action group] -> [text] -> [action group] -> [final answer]
    const timelineEl = document.createElement("div");
    timelineEl.className = "timeline";

    const previewsWrap = document.createElement("div");
    previewsWrap.className = "preview-cards-wrap";

    const footEl = document.createElement("div");
    footEl.className = "msg-foot";
    const telEl = document.createElement("span");
    telEl.className = "telemetry-line";
    footEl.append(telEl);

    bodyCol.append(senderName, todoEl, summaryBar, urgentWrap, timelineEl, previewsWrap, footEl);
    card.append(avatarCol, bodyCol);
    $("chat-thread").append(card);
    document.dispatchEvent(new CustomEvent("pet:sync_avatars"));

    return {
      card,
      summaryEl: summaryBar,
      summaryLabel: summaryBar.querySelector(".work-bar__label"),
      thinkWrap: summaryBar.querySelector(".think-toggle-wrap"),
      thinkLabel: summaryBar.querySelector(".think-toggle__label"),
      thinkBody: summaryBar.querySelector(".think-box__body"),
      todoEl,
      urgentWrap,
      timelineEl,
      previewsWrap,
      footEl,
      telEl,
      thinkingText: "",
      answerText: "",
      telemetryLine: "",
      statsSummary: "",
      totalOutTokens: 0,
      lastTokS: 0,
      segments: [],
      activeTextSeg: null,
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

  export function updateThinkingIndicator(a) {
    if (!a.thinkingText || !a.thinkingText.trim()) {
      a.thinkWrap.hidden = true;
      return;
    }
    a.thinkWrap.hidden = false;
    a.thinkBody.textContent = a.thinkingText;
    if (a.thinkWrap.open) {
      a.thinkBody.scrollTop = a.thinkBody.scrollHeight;
    }
    const chars = a.thinkingText.trim().length;
    a.thinkLabel.textContent = chars >= 100 ? `思考过程（${chars} 字）` : "思考过程";
  }

  export function startWorkTicker(a) {
    if (a.summaryEl) a.summaryEl.dataset.workState = "idle";
    a.ticker = setInterval(() => {
      const sec = Math.max(0, Math.round((Date.now() - a.startedAt) / 1000));
      let hint = " · 思考中";
      let isActive = false;
      if (a.activeToolName) {
        hint = ` · 正在执行 ${a.activeToolName}`;
        isActive = true;
      } else if (a.streamPhase === "calling_tool") {
        hint = " · 正在准备工具调用";
        isActive = true;
      } else if (a.streamPhase === "drafting") {
        hint = a.draftChars > 0 ? ` · 正在整理回复（${a.draftChars} 字）` : " · 正在整理回复";
        isActive = true;
      }
      if (a.summaryEl) {
        a.summaryEl.dataset.workState = isActive ? "running" : "idle";
      }
      a.summaryLabel.textContent = `正在工作 ${sec} 秒${hint}`;
      const todoTime = a.todoEl?.querySelector(".todo-card__time");
      if (todoTime && a.todos?.length) {
        const m = Math.floor(sec / 60);
        todoTime.textContent = m > 0 ? `${m}分 ${sec % 60}秒` : `${sec}秒`;
      }
    }, 500);
  }

  export function finishWorkSummary(a, elapsedMs, statusLabel = "已完成") {
    if (a.ticker) {
      clearInterval(a.ticker);
      a.ticker = null;
    }
    const ms = elapsedMs ?? (Date.now() - a.startedAt);
    const toolCnt = a.toolHistory.length;
    const text = toolCnt > 0
      ? `${statusLabel} · ${toolCnt} 步操作 · ${fmtSecs(ms)}`
      : `${statusLabel} · ${fmtSecs(ms)}`;
    a.summaryLabel.textContent = statusLabel;
    if (a.summaryEl) {
      a.summaryEl.dataset.workState = "done";
      a.summaryEl.classList.remove("is-settled");
      const metaPill = a.summaryEl.querySelector(".work-bar__meta-pill");
      if (metaPill) {
        metaPill.textContent = toolCnt > 0 ? `${toolCnt} 步 · ${fmtSecs(ms)}` : fmtSecs(ms);
        metaPill.hidden = false;
      }
      // After the completion glow finishes (~1.5s), settle into a calm static state
      setTimeout(() => a.summaryEl?.classList.add("is-settled"), 1550);
    }
    if (Array.isArray(a.todos) && a.todos.length) {
      renderTodoStages(a.todoEl, a.todos, ms, { finished: true });
    } else {
      const todoTime = a.todoEl?.querySelector(".todo-card__time");
      if (todoTime) todoTime.textContent = fmtSecs(ms);
    }
    return { text, ms };
  }

  export function setBusy(flag) {
    patchState({ busy: flag });
    const sendBtn = $("send-btn");
    sendBtn.classList.toggle("is-stop", flag);
    sendBtn.title = flag ? "停止生成" : "发送 (Enter)";
    const sendIcon = sendBtn.querySelector(".send-icon");
    const stopIcon = sendBtn.querySelector(".stop-icon");
    if (sendIcon) sendIcon.toggleAttribute("hidden", flag);
    if (stopIcon) stopIcon.toggleAttribute("hidden", !flag);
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
    renderQueueDock();
  }

  export function commitAssistantToConv(elapsedMs, opts = {}) {
    const a = appState.activeAssistant;
    if (!a) return;
    const { text: summaryText, ms } = finishWorkSummary(a, elapsedMs, opts.statusLabel || "已完成");
    const statParts = [];
    if (a.totalOutTokens > 0) statParts.push(`${fmtTokens(a.totalOutTokens)} 个词元`);
    if (a.lastTokS > 0) statParts.push(`${a.lastTokS.toFixed(1)} 词元/秒`);
    statParts.push(fmtSecs(ms));
    const statsSummary = statParts.join(" · ");

    const savedSegments = (a.segments || [])
      .map((seg) => {
        if (seg.type === "text") {
          return seg.text.trim() ? { type: "text", text: seg.text } : null;
        }
        if (seg.type === "tools") {
          const cleanItems = (seg.items || []).map(({ _el, status, ...rest }) => rest);
          return cleanItems.length ? { type: "tools", items: cleanItems } : null;
        }
        return null;
      })
      .filter(Boolean);

    const conv = activeConv();
    const ent = {
      role: "assistant",
      text: a.answerText,
      thinking: a.thinkingText,
      tools: a.toolHistory,
      segments: savedSegments,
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

  export async function dispatchPromptSubmission(text, atts, quoteOverride = undefined) {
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
    const activeQuote = quoteOverride !== undefined ? quoteOverride : appState.pendingQuote;
    const savedQuote = activeQuote && activeQuote.text
      ? { role: activeQuote.role || "assistant", text: String(activeQuote.text) }
      : null;
    if (savedQuote) {
      sendText = formatPromptWithQuote(text, savedQuote);
      if (quoteOverride === undefined) clearPendingQuote();
    }

    const empty = $("empty-state");
    if (empty) empty.remove();

    clearSuggestion();
    const conv = activeConv();
    if (conv.title === "新对话" && sendText && appState.settings.auto_chat_title !== false) {
      conv.title = (displayText || sendText).slice(0, 26);
      conv.autoTitlePending = true;
    }
    const userEnt = {
      role: "user",
      text: displayText,
      quote: savedQuote,
      attachments: atts.map((a) => ({ name: a.name, kind: a.kind })),
    };
    const userIdx = conv.entries.push(userEnt) - 1;
    conv.turns = (conv.turns || 0) + 1;
    conv.updatedAt = Date.now();
    saveConversations();
    renderConversations();

    appendUserBubbleToThread(userEnt, userIdx);

    patchState({ activeAssistant: createAssistantCard() });
    startWorkTicker(appState.activeAssistant);
    setBusy(true);
    scrollBottom();

    try {
      await invoke("send_chat", { message: sendText, attachments: atts });
    } catch (err) {
      const seg = ensureTextSegment(appState.activeAssistant);
      seg.text = `发送失败：${err}`;
      seg.el.innerHTML = `<p style="color:var(--st-danger)">${esc(err)}</p>`;
      commitAssistantToConv();
      patchState({ activeAssistant: null });
      setBusy(false);
    }
  }

  function appendUserBubbleToThread(userEnt, userIdx) {
    const userMsg = document.createElement("div");
    userMsg.className = "msg msg--user";
    const steerHtml = userEnt.interjected ? `<div class="msg__steer-tag">中途插话</div>` : "";
    const quoteHtml = renderUserQuoteHtml(userEnt.quote);
    const attHtml = Array.isArray(userEnt.attachments) && userEnt.attachments.length
      ? `<div class="msg__atts">${userEnt.attachments.map((a) => `<span class="msg__att-tag">${esc(a.name)}</span>`).join("")}</div>`
      : "";
    const bubbleHtml = (userEnt.text || userEnt.attachments?.length || !userEnt.quote)
      ? `<div class="msg__bubble">${esc(userEnt.text || "(已附加文件)")}</div>`
      : "";
    userMsg.innerHTML = `${steerHtml}${quoteHtml}${attHtml}${bubbleHtml}`;
    userMsg.append(buildMessageFooter(userEnt, userIdx));
    $("chat-thread").append(userMsg);
  }

  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("prompt-input").value.trim();
    const atts = appState.attachments.slice();
    const hasQuote = Boolean(appState.pendingQuote?.text);
    if (!text && !atts.length && !hasQuote) return;

    if (appState.busy) {
      const mode = appState.settings.while_busy || "queue";
      const capturedQuote = appState.pendingQuote ? { ...appState.pendingQuote } : null;
      if (capturedQuote) clearPendingQuote();
      $("prompt-input").value = "";
      patchState({ attachments: [] });
      renderAttachments();
      autoResizePrompt();
      closeAllPopovers();

      if (mode === "interject") {
        await steerMessageNow(text, atts, capturedQuote);
        return;
      }
      // "queue" auto-sends on turn completion; "wait" stays staged until manually sent.
      enqueueMessage(text, atts, { autoSend: mode === "queue", quote: capturedQuote });
      return;
    }

    await dispatchPromptSubmission(text, atts);
  });

  // ---- Unified queued messages & mid-task steering ----
  let queueSeq = 0;
  let editingQueueId = null;
  let editingQueueDraft = null;
  const pendingSteers = new Map();

  function makeQueueId() {
    queueSeq += 1;
    return `q_${Date.now()}_${queueSeq}`;
  }

  function getActiveQueueItems() {
    const cid = appState.activeConvId;
    return (appState.queuedMessages || []).filter((item) => item.convId === cid);
  }

  function updateQueueList(nextList) {
    patchState({ queuedMessages: nextList });
    renderQueueDock();
  }

  function enqueueMessage(text, atts = [], { autoSend = true, quote = null, prepend = false, id = null } = {}) {
    const item = {
      id: id || makeQueueId(),
      convId: appState.activeConvId,
      text: String(text || ""),
      atts: Array.isArray(atts) ? atts.slice() : [],
      quote: quote ? { ...quote } : null,
      autoSend: Boolean(autoSend),
      createdAt: Date.now(),
    };
    const cur = (appState.queuedMessages || []).slice();
    if (prepend) cur.unshift(item);
    else cur.push(item);
    updateQueueList(cur);
    return item;
  }

  export function popNextAutoQueuedMessage() {
    const list = (appState.queuedMessages || []).slice();
    const idx = list.findIndex((it) => it.convId === appState.activeConvId && it.autoSend);
    if (idx < 0) return null;
    const [item] = list.splice(idx, 1);
    if (editingQueueId === item.id) {
      editingQueueId = null;
      editingQueueDraft = null;
    }
    updateQueueList(list);
    return item;
  }

  function moveActiveQueueItem(id, delta) {
    const list = (appState.queuedMessages || []).slice();
    const cid = appState.activeConvId;
    const activeIndices = [];
    list.forEach((it, i) => {
      if (it.convId === cid) activeIndices.push(i);
    });
    const pos = activeIndices.findIndex((i) => list[i].id === id);
    const targetPos = pos + delta;
    if (pos < 0 || targetPos < 0 || targetPos >= activeIndices.length) return;
    const a = activeIndices[pos];
    const b = activeIndices[targetPos];
    [list[a], list[b]] = [list[b], list[a]];
    updateQueueList(list);
  }

  function removeQueueItem(id) {
    if (editingQueueId === id) {
      editingQueueId = null;
      editingQueueDraft = null;
    }
    const next = (appState.queuedMessages || []).filter((it) => it.id !== id);
    updateQueueList(next);
  }

  function clearActiveQueue() {
    const cid = appState.activeConvId;
    editingQueueId = null;
    editingQueueDraft = null;
    const next = (appState.queuedMessages || []).filter((it) => it.convId !== cid);
    updateQueueList(next);
  }

  function formatPromptWithQuote(text, quote) {
    if (!quote) return text;
    const roleLabel = quote.role === "assistant" ? "助手" : "用户";
    const body = String(text || "").trim();
    if (!body) {
      return `> 引用(${roleLabel}): ${quote.text}\n\n请按以上引用内容继续处理。`;
    }
    return `> 引用(${roleLabel}): ${quote.text}\n\n${body}`;
  }

  async function steerMessageNow(text, atts = [], quote = null, existingId = null) {
    const id = existingId || makeQueueId();
    const convId = appState.activeConvId;
    const sendText = formatPromptWithQuote(text, quote);

    pendingSteers.set(id, {
      id,
      convId,
      text,
      displayText: text,
      atts: Array.isArray(atts) ? atts.slice() : [],
      quote: quote ? { ...quote } : null,
    });

    try {
      const res = await invoke("inject_message", {
        id,
        text: sendText,
        displayText: text,
        attachments: atts,
        interrupt: true,
      });
      if (res?.status === "idle") {
        pendingSteers.delete(id);
        await dispatchPromptSubmission(text, atts, quote);
        return;
      }
      toast("已发送，正在通知模型调整当前工作…");
    } catch (err) {
      pendingSteers.delete(id);
      enqueueMessage(text, atts, { autoSend: false, quote, prepend: true, id });
      toast(`插话发送失败：${err}`);
    }
  }

  async function sendQueueItemNow(id) {
    const list = (appState.queuedMessages || []).slice();
    const idx = list.findIndex((it) => it.id === id);
    if (idx < 0) return;
    const [item] = list.splice(idx, 1);
    if (editingQueueId === id) {
      editingQueueId = null;
      editingQueueDraft = null;
    }
    updateQueueList(list);

    if (appState.busy) {
      await steerMessageNow(item.text, item.atts, item.quote, item.id);
    } else {
      await dispatchPromptSubmission(item.text, item.atts || [], item.quote || null);
    }
  }

  export function handleInterjectedEvent(payload) {
    const id = payload?.id;
    const meta = id ? pendingSteers.get(id) : null;
    if (id) pendingSteers.delete(id);
    if (meta && meta.convId !== appState.activeConvId) return;

    const text = String(payload?.text ?? meta?.displayText ?? "").trim();
    const quote = meta?.quote ?? payload?.quote ?? null;
    const atts = Array.isArray(payload?.attachments)
      ? payload.attachments
      : (meta?.atts || []).map((a) => ({ name: a.name, kind: a.kind }));

    const prev = appState.activeAssistant;
    if (prev) {
      const hasContent = Boolean(
        (prev.answerText && prev.answerText.trim()) ||
        (prev.thinkingText && prev.thinkingText.trim()) ||
        (prev.toolHistory && prev.toolHistory.length) ||
        (prev.segments && prev.segments.length)
      );
      if (hasContent) {
        commitAssistantToConv(undefined, { statusLabel: "已调整方向" });
      } else {
        if (prev.ticker) {
          clearInterval(prev.ticker);
          prev.ticker = null;
        }
        prev.card?.remove();
      }
      patchState({ activeAssistant: null });
    }

    const conv = activeConv();
    const userEnt = {
      role: "user",
      text,
      quote: quote && quote.text ? { role: quote.role || "assistant", text: String(quote.text) } : null,
      attachments: atts.map((a) => ({ name: a.name, kind: a.kind })),
      interjected: true,
    };
    const userIdx = conv.entries.push(userEnt) - 1;
    conv.updatedAt = Date.now();
    saveConversations();
    appendUserBubbleToThread(userEnt, userIdx);

    if (appState.busy) {
      const nextCard = createAssistantCard();
      patchState({ activeAssistant: nextCard });
      startWorkTicker(nextCard);
    }
    scrollBottom();
    toast("已送达，模型正在按新指令调整当前工作。");
  }

  export function handleSteerCancelledEvent(payload) {
    const items = Array.isArray(payload?.items) ? payload.items : [];
    if (!items.length) return;
    let restored = 0;
    for (const raw of items.slice().reverse()) {
      const id = raw?.id;
      const meta = id ? pendingSteers.get(id) : null;
      if (id) pendingSteers.delete(id);
      const targetConvId = meta?.convId ?? appState.activeConvId;
      if (targetConvId !== appState.activeConvId) continue;
      const text = meta?.text ?? raw?.text ?? "";
      const atts = meta?.atts ?? [];
      const quote = meta?.quote ?? null;
      if (!text && !atts.length) continue;
      enqueueMessage(text, atts, { autoSend: false, quote, prepend: true, id: id || undefined });
      restored += 1;
    }
    if (restored > 0) {
      toast(`${restored} 条未送达的插话已退回排队框。`);
    }
  }

  export function renderQueueDock() {
    const dock = $("staging-dock");
    if (!dock) return;
    const items = getActiveQueueItems();
    if (!items.length) {
      dock.innerHTML = "";
      dock.hidden = true;
      return;
    }
    dock.hidden = false;
    dock.innerHTML = "";

    const hasMulti = items.length >= 2;
    if (hasMulti) {
      const head = document.createElement("div");
      head.className = "queue-head";
      head.innerHTML = `
        <span class="queue-head__title">排队中 · ${items.length} 条</span>
        <button type="button" class="queue-clear-btn" title="清空当前对话的排队消息">清空</button>`;
      head.querySelector(".queue-clear-btn")?.addEventListener("click", clearActiveQueue);
      dock.append(head);
    }

    const listEl = document.createElement("div");
    listEl.className = "queue-list";

    items.forEach((item, idx) => {
      const isEditing = editingQueueId === item.id;
      const card = document.createElement("div");
      card.className = "queue-item" + (isEditing ? " is-editing" : "");

      if (isEditing) {
        const editorEl = document.createElement("textarea");
        editorEl.className = "queue-item__editor";
        editorEl.value = editingQueueDraft ?? item.text;
        editorEl.placeholder = "修改消息内容…";
        editorEl.addEventListener("input", () => {
          editingQueueDraft = editorEl.value;
        });

        const footer = document.createElement("div");
        footer.className = "queue-item__footer";
        const footHint = document.createElement("span");
        footHint.className = "queue-item__hint";
        footHint.textContent = "Enter 保存 · Shift+Enter 换行 · Esc 取消";

        const actions = document.createElement("div");
        actions.className = "queue-item__actions";
        const saveEdit = () => {
          const nextText = editorEl.value.trim();
          if (!nextText && !item.atts?.length) {
            toast("消息内容不能为空（如需移除请点击删除）。");
            editorEl.focus();
            return;
          }
          const nextList = (appState.queuedMessages || []).map((it) =>
            it.id === item.id ? { ...it, text: nextText } : it
          );
          editingQueueId = null;
          editingQueueDraft = null;
          updateQueueList(nextList);
        };
        const cancelEdit = () => {
          editingQueueId = null;
          editingQueueDraft = null;
          renderQueueDock();
        };
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "queue-btn";
        cancelBtn.textContent = "取消";
        cancelBtn.addEventListener("click", cancelEdit);

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "queue-btn queue-btn--send";
        saveBtn.textContent = "保存";
        saveBtn.addEventListener("click", saveEdit);

        editorEl.addEventListener("keydown", (e) => {
          if (e.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            cancelEdit();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            saveEdit();
          }
        });

        actions.append(cancelBtn, saveBtn);
        footer.append(footHint, actions);
        card.append(editorEl, footer);
        listEl.append(card);
        requestAnimationFrame(() => {
          editorEl.focus();
          const len = editorEl.value.length;
          editorEl.setSelectionRange(len, len);
        });
        return;
      }

      const row = document.createElement("div");
      row.className = "queue-row";

      const tag = document.createElement("span");
      tag.className = "queue-tag" + (item.autoSend && appState.busy ? " is-auto" : "");
      const dot = document.createElement("i");
      dot.className = "queue-head__dot" + (appState.busy ? " is-live" : "");
      const tagTxt = document.createElement("span");
      tagTxt.textContent = appState.busy ? (item.autoSend ? "排队" : "暂存") : "待发";
      tag.title = appState.busy
        ? (item.autoSend ? "回答完成后自动发送，也可点击插话立即调整" : "已暂存，可点击插话立即发送")
        : "当前已就绪，点击发送即可继续";
      tag.append(dot, tagTxt);

      const content = document.createElement("div");
      content.className = "queue-row__content";
      const textEl = document.createElement("span");
      textEl.className = "queue-item__text";
      textEl.textContent = item.text || "(已附加文件)";
      textEl.title = item.text || "";
      content.append(textEl);
      if (item.quote?.text) {
        const qEl = document.createElement("span");
        qEl.className = "queue-item__quote";
        qEl.textContent = `引用`;
        qEl.title = item.quote.text;
        content.append(qEl);
      }
      if (item.atts?.length) {
        item.atts.forEach((a) => {
          const attTag = document.createElement("span");
          attTag.className = "queue-item__att";
          attTag.innerHTML = `${uiIcon("paperclip", "ui-ico--xs ui-ico--muted")} <span>${esc(a.name || "附件")}</span>`;
          content.append(attTag);
        });
      }

      const actions = document.createElement("div");
      actions.className = "queue-item__actions";
      if (hasMulti) {
        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "queue-btn queue-btn--icon";
        upBtn.textContent = "↑";
        upBtn.title = "上移";
        upBtn.disabled = idx === 0;
        upBtn.addEventListener("click", () => moveActiveQueueItem(item.id, -1));

        const downBtn = document.createElement("button");
        downBtn.type = "button";
        downBtn.className = "queue-btn queue-btn--icon";
        downBtn.textContent = "↓";
        downBtn.title = "下移";
        downBtn.disabled = idx === items.length - 1;
        downBtn.addEventListener("click", () => moveActiveQueueItem(item.id, 1));
        actions.append(upBtn, downBtn);
      }

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "queue-btn queue-btn--ghost";
      editBtn.textContent = "编辑";
      editBtn.title = "编辑这条消息（不影响下方输入框草稿）";
      editBtn.addEventListener("click", () => {
        editingQueueId = item.id;
        editingQueueDraft = item.text;
        renderQueueDock();
      });

      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "queue-btn queue-btn--send";
      sendBtn.textContent = appState.busy ? "立即插话" : "发送";
      sendBtn.title = appState.busy
        ? "立即打断当前思考并送达模型，马上调整工作进程"
        : "立即发送这条消息";
      sendBtn.addEventListener("click", () => sendQueueItemNow(item.id));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "queue-btn queue-btn--icon queue-btn--danger";
      delBtn.textContent = "×";
      delBtn.title = "删除这条排队消息";
      delBtn.addEventListener("click", () => removeQueueItem(item.id));

      actions.append(editBtn, sendBtn, delBtn);
      row.append(tag, content, actions);
      card.append(row);
      listEl.append(card);
    });

    dock.append(listEl);
  }

  export async function applyWorkspaceLayout(layout, syncTools = false) {
    const mode = layout === "knowledge" ? "knowledge" : "engineering";
    document.body.dataset.layout = mode;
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
      for (const id of ["ph-shell-jobs", "ph-visual-browser"]) {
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

