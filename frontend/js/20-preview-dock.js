// Strata Desktop Lite — preview drawer, right utility dock, side chat
import { $, appPrompt, appState, esc, fmtTokens, invoke, patchState, runRefresh, stripWinPrefix, toast } from "./00-core.js";
import { buildCodePreviewEl } from "./10-highlight.js";
import { clampPaneWidths } from "./110-init.js";
import { fmtBytes } from "./30-conversations.js";
import { revealPath } from "./50-configs-prompt.js";
import { runCompactCommand } from "./40-nav-composer.js";

  // ---- Preview Drawer (Visual Browser & Deliverable Preview) ----
  export const previewState = { title: "", url: "", frame: null, html: null, image: null, text: null, binary: false, absPath: "", rawMode: false };

  export function renderPreviewDrawerBody() {
    const body = $("preview-drawer-body");
    body.innerHTML = "";
    const modeBtn = $("preview-mode-btn");
    const extBtn = $("preview-ext-btn");
    const canToggleRaw = Boolean(previewState.html);
    modeBtn.hidden = !canToggleRaw;
    if (canToggleRaw) modeBtn.textContent = previewState.rawMode ? "实时渲染" : "查看源码";
    extBtn.hidden = !previewState.absPath;

    if (previewState.frame || previewState.image) {
      const img = document.createElement("img");
      img.className = "preview-frame-img";
      img.src = previewState.frame || previewState.image;
      body.append(img);
    } else if (previewState.html && !previewState.rawMode) {
      const iframe = document.createElement("iframe");
      iframe.className = "preview-iframe";
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.srcdoc = previewState.html;
      body.append(iframe);
    } else if (previewState.binary) {
      const box = document.createElement("div");
      box.className = "empty-state";
      box.style.margin = "32px auto";
      box.innerHTML = `
        <h3 style="margin:0 0 8px;">无法直接内嵌预览此类文件</h3>
        <p class="muted" style="margin-bottom:14px;">${esc(previewState.absPath || previewState.url)}</p>
        <div class="row-gap" style="justify-content:center;">
          <button class="st-btn st-btn--sm st-btn--primary" type="button" id="pd-open-ext">用默认程序打开</button>
          <button class="st-btn st-btn--sm" type="button" id="pd-reveal">在文件夹中显示</button>
        </div>`;
      box.querySelector("#pd-open-ext").addEventListener("click", () => {
        invoke("open_file_external", { path: previewState.absPath }).catch((e) => toast(String(e)));
      });
      box.querySelector("#pd-reveal").addEventListener("click", () => {
        invoke("reveal_in_explorer", { path: previewState.absPath }).catch((e) => toast(String(e)));
      });
      body.append(box);
    } else {
      const codeStr = previewState.rawMode ? (previewState.html || "") : (previewState.text || "无内容");
      const extHint = (previewState.absPath || previewState.url || "").split(".").pop() || (previewState.html ? "html" : "");
      body.append(buildCodePreviewEl(codeStr, extHint));
    }
  }

  // ---- Unified Right Utility Dock (Fig 6-9) ----
  export const DOCK_TITLES = {
    context: "环境与上下文",
    terminal: "PowerShell 终端",
    changes: "工作区更改",
    preview: "实时预览",
    files: "工作区文件",
    sidechat: "侧聊",
  };

  export function updateDockTabHighlight() {
    const visible = !$("preview-drawer").hidden;
    document.querySelectorAll(".dock-icon-btn").forEach((btn) => {
      btn.classList.toggle("is-active", visible && btn.dataset.dock === appState.activeDockTab);
    });
  }

  export async function refreshDockContext() {
    try {
      const d = await invoke("get_context_breakdown", { maxContext: appState.maxContext || 262144 });
      $("dock-env-workdir").textContent = stripWinPrefix(d.workdir || appState.workdir || "-");
      const used = Number(d.total_used || 0);
      const maxC = Number(d.max_context || 262144);
      const pct = maxC > 0 ? Math.min(100, Math.round((used / maxC) * 100)) : 0;
      $("dock-ctx-nums").textContent = `已使用 ${pct}% · ${fmtTokens(used)} / ${fmtTokens(maxC)}`;
      $("dock-ctx-tools-cnt").textContent = `${d.enabled_tools_count ?? 0} 个`;
      $("dock-ctx-skills-cnt").textContent = `${d.skills_count ?? 0} 个`;

      const buckets = [
        { name: "系统提示词", val: Number(d.system_tokens || 0), color: "#f59e0b" },
        { name: "工具定义", val: Number(d.tool_tokens || 0), color: "#3b82f6" },
        { name: "对话消息", val: Number(d.history_tokens || 0), color: "#10b981" },
        { name: "压缩摘要", val: Number(d.summary_tokens || 0), color: "#8b5cf6" },
        { name: "自动压缩预留", val: Number(d.compact_reserve || 0), color: "#64748b" },
        { name: "剩余可用空间", val: Number(d.free_space || 0), color: "rgba(148,163,184,0.28)" },
      ];
      $("dock-ctx-bar").innerHTML = buckets
        .filter((b) => b.val > 0)
        .map((b) => `<div class="ctx-seg" style="width:${((b.val / Math.max(1, maxC)) * 100).toFixed(2)}%;background:${b.color};" title="${esc(b.name)}: ${fmtTokens(b.val)}"></div>`)
        .join("");
      $("dock-ctx-legend").innerHTML = buckets
        .map((b) => {
          const bp = ((b.val / Math.max(1, maxC)) * 100).toFixed(1);
          return `<div class="ctx-legend-row"><span class="ctx-dot" style="background:${b.color};"></span><span class="ctx-legend-row__name">${esc(b.name)}</span><span class="ctx-legend-row__val">${fmtTokens(b.val)}</span><span class="ctx-legend-row__pct">${bp}%</span></div>`;
        })
        .join("");
    } catch (e) {}
  }

  export async function refreshDockChanges() {
    try {
      const res = await invoke("get_workspace_changes");
      const files = res.files || [];
      $("dock-changes-summary").textContent = files.length
        ? `${res.is_git ? "Git 仓库 + 本会话" : "本会话修改"} · 共 ${files.length} 个文件`
        : "当前工作区暂无未提交或本会话修改的文件";
      const wrap = $("dock-changes-list");
      wrap.innerHTML = "";
      for (const f of files) {
        const row = document.createElement("div");
        row.className = "dock-item-row";
        const diffTxt = (f.added || f.removed)
          ? `<span class="diff-add">+${f.added}</span> <span class="diff-del">-${f.removed}</span>`
          : `<span class="muted">${esc(f.status || "M")}</span>`;
        row.innerHTML = `<span class="dock-item-row__name" title="${esc(f.abs_path)}">${esc(f.rel_path)}</span><span class="row-gap"><span>${diffTxt}</span><button class="st-btn st-btn--xs" type="button" data-dock-reveal title="在资源管理器中定位">定位</button></span>`;
        row.querySelector("[data-dock-reveal]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(f.abs_path || f.rel_path);
        });
        row.addEventListener("click", async () => {
          try {
            const p = await invoke("read_preview_file", { relPath: f.abs_path || f.rel_path });
            openPreviewDrawer({
              title: f.rel_path.split(/[\\/]/).pop() || f.rel_path,
              url: stripWinPrefix(p.abs_path || f.abs_path),
              absPath: p.abs_path || f.abs_path,
              image: p.kind === "image" ? p.data_url : null,
              html: p.kind === "html" || p.kind === "svg" ? p.content : null,
              text: p.kind === "text" ? p.content : null,
              binary: p.kind === "binary",
            });
          } catch (err) {}
        });
        wrap.append(row);
      }
    } catch (e) {}
  }

  export async function refreshDockFiles(relPath = appState.dockFilesPath || ".") {
    patchState({ dockFilesPath: relPath || "." });
    $("dock-files-path").textContent = appState.dockFilesPath;
    $("dock-files-up").hidden = appState.dockFilesPath === ".";
    try {
      const res = await invoke("list_workspace_entries", { relPath: appState.dockFilesPath });
      const wrap = $("dock-files-list");
      wrap.innerHTML = "";
      for (const ent of res.entries || []) {
        const row = document.createElement("div");
        row.className = "dock-item-row";
        row.innerHTML = `<span class="dock-item-row__name">${ent.is_dir ? "📁 " : "📄 "}${esc(ent.name)}</span><span class="row-gap"><span class="muted">${ent.is_dir ? "文件夹" : fmtBytes(ent.size)}</span><button class="st-btn st-btn--xs" type="button" data-dock-reveal title="在资源管理器中定位">定位</button></span>`;
        row.querySelector("[data-dock-reveal]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(ent.abs_path);
        });
        row.addEventListener("click", async () => {
          if (ent.is_dir) {
            await refreshDockFiles(ent.rel_path);
          } else {
            const p = await invoke("read_preview_file", { relPath: ent.abs_path || ent.rel_path });
            openPreviewDrawer({
              title: ent.name,
              url: stripWinPrefix(p.abs_path || ent.abs_path),
              absPath: p.abs_path || ent.abs_path,
              image: p.kind === "image" ? p.data_url : null,
              html: p.kind === "html" || p.kind === "svg" ? p.content : null,
              text: p.kind === "text" ? p.content : null,
              binary: p.kind === "binary",
            });
          }
        });
        wrap.append(row);
      }
    } catch (e) {}
  }

  export async function openRightDock(tabName) {
    patchState({ activeDockTab: tabName });
    $("preview-drawer").hidden = false;
    $("preview-resizer").hidden = false;
    clampPaneWidths();
    $("preview-drawer-title").textContent = DOCK_TITLES[tabName] || "右侧工具栏";
    ["context", "terminal", "changes", "preview", "files", "sidechat"].forEach((t) => {
      const el = $(`dock-pane-${t}`);
      if (el) el.hidden = t !== tabName;
    });
    const isPrev = tabName === "preview";
    $("preview-mode-btn").hidden = !(isPrev && previewState.html);
    $("preview-ext-btn").hidden = !(isPrev && previewState.absPath);
    $("preview-reveal-btn").hidden = !(isPrev && previewState.absPath);
    $("dock-refresh-btn").hidden = tabName === "sidechat" || tabName === "terminal";
    updateDockTabHighlight();

    if (tabName === "context") await refreshDockContext();
    else if (tabName === "changes") await refreshDockChanges();
    else if (tabName === "files") await refreshDockFiles(appState.dockFilesPath || ".");
    else if (tabName === "terminal") {
      $("dock-term-cwd").textContent = `PS ${stripWinPrefix(appState.termCwd || appState.workdir || "-")}>`;
      $("dock-term-input").focus();
    } else if (tabName === "sidechat") {
      $("dock-sidechat-input").focus();
    }
  }

  export function openPreviewDrawer(opts) {
    Object.assign(previewState, {
      title: opts.title || "实时预览",
      url: opts.url || "-",
      frame: opts.frame || null,
      html: opts.html || null,
      image: opts.image || null,
      text: opts.text ?? null,
      binary: Boolean(opts.binary),
      absPath: stripWinPrefix(opts.absPath || (opts.url && opts.url !== "-" && !/^https?:\/\//i.test(opts.url) ? opts.url : "")),
      rawMode: false,
    });
    openRightDock("preview");
    $("preview-drawer-title").textContent = previewState.title;
    $("preview-drawer-url").textContent = stripWinPrefix(previewState.url);
    renderPreviewDrawerBody();
  }

  export function closePreviewDrawer() {
    $("preview-drawer").hidden = true;
    $("preview-resizer").hidden = true;
    patchState({ activeDockTab: null });
    updateDockTabHighlight();
  }

  document.querySelectorAll(".dock-icon-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.dock;
      if (!$("preview-drawer").hidden && appState.activeDockTab === tab) closePreviewDrawer();
      else openRightDock(tab);
    });
  });

  $("dock-refresh-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, () => {
    if (appState.activeDockTab === "context") return refreshDockContext();
    if (appState.activeDockTab === "changes") return refreshDockChanges();
    if (appState.activeDockTab === "files") return refreshDockFiles(appState.dockFilesPath || ".");
    if (appState.activeDockTab === "preview" && appState.lastBrowserFrame) openPreviewDrawer(appState.lastBrowserFrame);
    return Promise.resolve();
  }));
  $("dock-compact-btn").addEventListener("click", async () => {
    await runCompactCommand();
    await refreshDockContext();
  });
  $("dock-files-up").addEventListener("click", () => {
    const parts = (appState.dockFilesPath || ".").split("/").filter(Boolean);
    parts.pop();
    refreshDockFiles(parts.length ? parts.join("/") : ".");
  });
  $("dock-files-newfolder").addEventListener("click", async () => {
    const name = await appPrompt({ title: "新建文件夹", msg: "请输入新文件夹名称：", okText: "创建" });
    if (!name || !name.trim()) return;
    const base = appState.dockFilesPath === "." ? "" : appState.dockFilesPath + "/";
    await invoke("ws_create_folder", { relPath: base + name.trim() });
    refreshDockFiles(appState.dockFilesPath);
  });

  $("dock-term-clear").addEventListener("click", () => { $("dock-term-output").innerHTML = ""; });
  $("dock-term-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cmd = $("dock-term-input").value.trim();
    if (!cmd) return;
    $("dock-term-input").value = "";
    appState.termHistory.unshift(cmd);
    patchState({ termHistIdx: -1 });
    const outBox = $("dock-term-output");
    const cmdEl = document.createElement("div");
    cmdEl.className = "term-entry__cmd";
    cmdEl.textContent = `PS ${stripWinPrefix(appState.termCwd || appState.workdir || ".")}> ${cmd}`;
    outBox.append(cmdEl);
    outBox.scrollTop = outBox.scrollHeight;
    try {
      const res = await invoke("run_terminal_command", { command: cmd, cwd: appState.termCwd || appState.workdir || null });
      if (res.cwd) {
        patchState({ termCwd: stripWinPrefix(res.cwd) });
        $("dock-term-cwd").textContent = `PS ${appState.termCwd}>`;
      }
      if (res.stdout) {
        const pre = document.createElement("div");
        pre.textContent = res.stdout;
        outBox.append(pre);
      }
      if (res.stderr) {
        const err = document.createElement("div");
        err.className = "term-entry__err";
        err.textContent = res.stderr;
        outBox.append(err);
      }
    } catch (err) {
      const errEl = document.createElement("div");
      errEl.className = "term-entry__err";
      errEl.textContent = String(err);
      outBox.append(errEl);
    }
    outBox.scrollTop = outBox.scrollHeight;
  });
  $("dock-term-input").addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && appState.termHistory.length) {
      e.preventDefault();
      patchState({ termHistIdx: Math.min(appState.termHistory.length - 1, appState.termHistIdx + 1) });
      $("dock-term-input").value = appState.termHistory[appState.termHistIdx];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      patchState({ termHistIdx: Math.max(-1, appState.termHistIdx - 1) });
      $("dock-term-input").value = appState.termHistIdx >= 0 ? appState.termHistory[appState.termHistIdx] : "";
    }
  });

  export function renderSideChat() {
    const thread = $("dock-sidechat-thread");
    if (!appState.sideChatMessages.length) {
      thread.innerHTML = `<div class="muted" style="text-align:center;padding:24px 8px;">在这里快速向本地模型提问、翻译或解释代码，主对话记录保持干净。</div>`;
      return;
    }
    thread.innerHTML = appState.sideChatMessages
      .map((m) => `<div class="sidechat-msg sidechat-msg--${m.role === "user" ? "user" : "assistant"}">${esc(m.content)}</div>`)
      .join("");
    thread.scrollTop = thread.scrollHeight;
  }
  $("dock-sidechat-clear").addEventListener("click", () => {
    patchState({ sideChatMessages: [] });
    renderSideChat();
  });
  $("dock-sidechat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("dock-sidechat-form").requestSubmit();
    }
  });
  $("dock-sidechat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("dock-sidechat-input").value.trim();
    if (!q) return;
    $("dock-sidechat-input").value = "";
    appState.sideChatMessages.push({ role: "user", content: q });
    renderSideChat();
    $("dock-sidechat-send").disabled = true;
    try {
      const res = await invoke("run_side_chat", { messages: appState.sideChatMessages });
      appState.sideChatMessages.push({ role: "assistant", content: res.reply || "(无回复)" });
    } catch (err) {
      appState.sideChatMessages.push({ role: "assistant", content: `错误：${String(err)}` });
    } finally {
      $("dock-sidechat-send").disabled = false;
      renderSideChat();
    }
  });

  $("preview-mode-btn").addEventListener("click", () => {
    previewState.rawMode = !previewState.rawMode;
    renderPreviewDrawerBody();
  });
  $("preview-ext-btn").addEventListener("click", () => {
    if (previewState.absPath) invoke("open_file_external", { path: previewState.absPath }).catch((e) => toast(String(e)));
  });
  $("preview-reveal-btn").addEventListener("click", () => {
    if (previewState.absPath) revealPath(previewState.absPath);
  });
  $("preview-drawer-close").addEventListener("click", closePreviewDrawer);

