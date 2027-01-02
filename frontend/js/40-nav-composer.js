// Personal Harness — navigation, popovers, attachments, composer, slash commands
import { $, EFFORT_LABELS, PERM_LABELS, appPrompt, appState, applyThemeChoice, esc, invoke, patchState, stripWinPrefix, tauriDialog, tauriEvent, toast, uiIcon } from "./00-core.js";
import { activeConv, appendCompactNoticeCard, renderConversations, saveConversations, toggleArchiveConversation, togglePinConversation } from "./30-conversations.js";
import { applyAppearanceSettings, closeSettingsModal, openCloudApiSettings, openSettingsModal } from "./100-settings.js";
import { closePreviewDrawer, openPreviewDrawer, openRightDock } from "./20-preview-dock.js";
import { createNewConversation, dispatchPromptSubmission, refreshServingView, scrollBottom } from "./90-chat-serving.js";
import { loadWorkspaceFiles } from "./70-workspace.js";
import { refreshMonitorDashboard, updateTelemetryDisplays } from "./80-monitor.js";
import { openContextModal, refreshContextView } from "./95-context.js";
import { renderMarkdown } from "./10-highlight.js";
import { isCloudModeActive, renderComposerModelMenu, updateWorkdirUI } from "./50-configs-prompt.js";

  // ---- Navigation & Sidebar ----
  export function switchTab(tabName) {
    patchState({ activeTab: tabName });
    document.querySelectorAll(".sb-nav-item").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === tabName));
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("is-active"));
    const target = $("view-" + tabName);
    if (target) target.classList.add("is-active");

    if (appState.monTimer) {
      clearInterval(appState.monTimer);
      patchState({ monTimer: null });
    }
    if (appState.srvTimer) {
      clearInterval(appState.srvTimer);
      patchState({ srvTimer: null });
    }
    if (tabName === "workspace") loadWorkspaceFiles(appState.wsSubPath || ".");
    if (tabName === "monitor") {
      refreshMonitorDashboard().catch(() => {});
      patchState({
        monTimer: setInterval(() => {
          if (!document.hidden && appState.activeTab === "monitor") {
            refreshMonitorDashboard().catch(() => {});
          }
        }, 1000),
      });
    }
    if (tabName === "context") {
      refreshContextView().catch(() => {});
    }
    if (tabName === "serving") {
      // Refresh once when opening the API Serving view (no continuous background polling).
      refreshServingView().catch(() => {});
    }
  }

  document.querySelectorAll(".sb-nav-item[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll("[data-close-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.closeView || "chat"));
  });

  const openActiveModelSettings = () => {
    if (isCloudModeActive()) openCloudApiSettings();
    else switchTab("models");
  };
  $("sb-model-open").addEventListener("click", openActiveModelSettings);
  $("topbar-conv-title").addEventListener("click", () => switchTab("chat"));
  $("topbar-model-chip").addEventListener("click", openActiveModelSettings);
  $("cs-ready-btn").addEventListener("click", openActiveModelSettings);
  // 底边栏状态项点击跳转到上下文面板
  ["cs-turns-steps", "cs-ctx-cache", "cs-ctx-ring", "cs-usage-daily"].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.classList.add("cs-item--clickable");
    el.title = "点击查看上下文面板";
    el.addEventListener("click", () => switchTab("context"));
  });
  $("ws-open-btn").addEventListener("click", () => {
    switchTab(appState.activeTab === "workspace" ? "chat" : "workspace");
  });
  $("ws-close-btn").addEventListener("click", () => switchTab("chat"));
  $("ws-preview-close").addEventListener("click", () => {
    $("ws-file-preview").hidden = true;
    if ($("ws-preview-empty")) $("ws-preview-empty").hidden = false;
    document.querySelectorAll("#ws-file-list .ws-entry-row.is-active").forEach((el) => el.classList.remove("is-active"));
  });

  $("sidebar-collapse-btn").addEventListener("click", () => {
    $("app-shell").classList.add("is-collapsed");
    $("sidebar-expand-btn").hidden = false;
  });
  $("sidebar-expand-btn").addEventListener("click", () => {
    $("app-shell").classList.remove("is-collapsed");
    $("app-shell").classList.remove("is-focus");
    if (appState.settings.focus_mode) {
      appState.settings.focus_mode = false;
      if ($("set-focus-mode")) $("set-focus-mode").checked = false;
      invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
    }
    $("sidebar-expand-btn").hidden = true;
  });

  $("conv-search-toggle").addEventListener("click", () => {
    const wrap = $("conv-search-wrap");
    wrap.hidden = !wrap.hidden;
    if (!wrap.hidden) $("conv-search-input").focus();
    else {
      $("conv-search-input").value = "";
      patchState({ searchQuery: "" });
      renderConversations();
    }
  });
  $("conv-search-input").addEventListener("input", (e) => {
    patchState({ searchQuery: e.target.value || "" });
    renderConversations();
  });

  $("theme-btn").addEventListener("click", () => {
    const cycle = ["light", "dark", "starlight", "life", "death", "time", "space", "reason"];
    const cur = document.documentElement.dataset.theme || "light";
    const i = cycle.indexOf(cur);
    const next = cycle[(i + 1) % cycle.length];
    appState.settings.theme = next;
    applyThemeChoice(next, true);
  });

  // ---- Popovers ----
  export function closeAllPopovers() {
    ["plus-menu", "slash-menu", "effort-menu", "perm-menu", "model-menu"].forEach((id) => {
      const el = $(id);
      if (el) el.hidden = true;
    });
    $("effort-btn").classList.remove("is-open");
    $("perm-btn").classList.remove("is-open");
    $("composer-model-btn")?.classList.remove("is-open");
  }

  export function togglePopover(menuId, btnId) {
    const menu = $(menuId);
    const wasOpen = !menu.hidden;
    closeAllPopovers();
    if (!wasOpen) {
      menu.hidden = false;
      if (btnId) $(btnId).classList.add("is-open");
    }
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".composer-shell")) closeAllPopovers();
  });

  $("plus-btn").addEventListener("click", (e) => { e.stopPropagation(); togglePopover("plus-menu"); });
  $("composer-model-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    renderComposerModelMenu();
    togglePopover("model-menu", "composer-model-btn");
  });
  $("effort-btn").addEventListener("click", (e) => { e.stopPropagation(); togglePopover("effort-menu", "effort-btn"); });
  $("perm-btn").addEventListener("click", (e) => { e.stopPropagation(); togglePopover("perm-menu", "perm-btn"); });

  export function updateEffortUI(effort) {
    patchState({ reasoningEffort: effort });
    $("effort-label").textContent = EFFORT_LABELS[effort] || effort;
    $("effort-menu").querySelectorAll(".popover-option").forEach((b) => b.classList.toggle("is-selected", b.dataset.effort === effort));
  }

  $("effort-menu").querySelectorAll(".popover-option").forEach((btn) => {
    btn.addEventListener("click", async () => {
      closeAllPopovers();
      updateEffortUI(await invoke("set_reasoning_effort", { effort: btn.dataset.effort }));
    });
  });

  const PERM_ICONS = {
    ask_all: '<path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z"/><circle cx="10" cy="10" r="2.2"/>',
    default: '<rect x="4.5" y="9" width="11" height="8" rx="2"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9"/>',
    auto: '<path d="M10 2.5 16 5v4.8c0 3.7-2.6 6.8-6 7.7-3.4-.9-6-4-6-7.7V5l6-2.5z"/>',
    guard: '<path d="M10 2.5 16 5v4.8c0 3.7-2.6 6.8-6 7.7-3.4-.9-6-4-6-7.7V5l6-2.5z"/><path d="M10 7.2v3.6M10 13.2h.01" stroke-linecap="round"/>',
    full: '<path d="M11 2.5 4.5 11h5l-1 6.5L15.5 9h-5l.5-6.5z"/>',
  };

  export function updatePermissionUI(mode) {
    patchState({ permissionMode: mode });
    $("perm-label").textContent = PERM_LABELS[mode] || mode;
    const icon = $("perm-icon");
    if (icon) icon.innerHTML = PERM_ICONS[mode] || PERM_ICONS.default;
    $("perm-menu").querySelectorAll(".popover-perm-item").forEach((b) => b.classList.toggle("is-selected", b.dataset.perm === mode));
  }

  $("perm-menu").querySelectorAll(".popover-perm-item").forEach((btn) => {
    btn.addEventListener("click", async () => {
      closeAllPopovers();
      updatePermissionUI(await invoke("set_permission_mode", { mode: btn.dataset.perm }));
    });
  });

  // ---- Attachments ----
  export function renderAttachments() {
    const row = $("attachments-row");
    if (!appState.attachments.length) {
      row.hidden = true;
      row.innerHTML = "";
      return;
    }
    row.hidden = false;
    row.innerHTML = appState.attachments.map((a, idx) => {
      if (a.kind === "image" && a.data_url) {
        return `<span class="att-chip att-chip--img" title="${esc(a.path || a.name)}"><img class="att-chip__thumb" src="${esc(a.data_url)}" alt="${esc(a.name)}"><button class="att-chip__rm" type="button" data-idx="${idx}" title="移除">${uiIcon("x", "ui-ico--xs")}</button></span>`;
      }
      return `<span class="att-chip" title="${esc(a.path || a.name)}"><span>${uiIcon(a.kind === "folder" ? "folder" : "paperclip", "ui-ico--xs ui-ico--muted")}</span><span>${esc(a.name)}</span><button class="att-chip__rm" type="button" data-idx="${idx}" title="移除">${uiIcon("x", "ui-ico--xs")}</button></span>`;
    }).join("");
  }

  $("attachments-row").addEventListener("click", (e) => {
    const rm = e.target.closest(".att-chip__rm");
    if (!rm) return;
    appState.attachments.splice(Number(rm.dataset.idx), 1);
    renderAttachments();
  });

  export async function pickFilesAndAttach() {
    closeAllPopovers();
    if (!tauriDialog?.open) return;
    const picked = await tauriDialog.open({ directory: false, multiple: true });
    const paths = Array.isArray(picked) ? picked : (typeof picked === "string" && picked ? [picked] : []);
    for (const p of paths) {
      try {
        appState.attachments.push(await invoke("read_attachment_preview", { path: p }));
      } catch (err) {
        appState.attachments.push({ kind: "text", name: p.split(/[\\/]/).pop() || p, path: p, text: String(err) });
      }
    }
    renderAttachments();
    $("prompt-input").focus();
  }

  export async function pickFolderForWorkdir(asAttachment = false) {
    closeAllPopovers();
    if (!tauriDialog?.open) return;
    try {
      const picked = await tauriDialog.open({ directory: true, multiple: false });
      if (typeof picked !== "string" || !picked) return;
      const resolved = stripWinPrefix(await invoke("set_workdir", { path: picked }));
      patchState({ wsSubPath: "." });
      updateWorkdirUI(resolved);
      if (asAttachment) {
        const folderName = resolved.split(/[\\/]/).filter(Boolean).pop() || resolved;
        appState.attachments.push({ kind: "folder", name: folderName, path: resolved });
        renderAttachments();
      }
      if (appState.activeTab === "workspace") loadWorkspaceFiles(".");
      $("prompt-input").focus();
    } catch (err) {
      toast("切换工作区失败: " + err);
    }
  }

  // ---- Frameless Window Controls ----
  (function initWindowControls() {
    const getWin = () => {
      try {
        return window.__TAURI__?.window?.getCurrentWindow?.() || null;
      } catch {
        return null;
      }
    };
    const syncMaximized = async () => {
      const win = getWin();
      if (!win?.isMaximized) return;
      try {
        const maxed = await win.isMaximized();
        document.body.classList.toggle("is-maximized", Boolean(maxed));
        const maxBtn = $("win-max-btn");
        if (maxBtn) {
          maxBtn.title = maxed ? "还原" : "最大化";
          maxBtn.setAttribute("aria-label", maxBtn.title);
        }
      } catch {}
    };
    $("win-min-btn")?.addEventListener("click", () => {
      const win = getWin();
      if (win?.minimize) win.minimize().catch(() => {});
      else invoke("plugin:window|minimize").catch(() => {});
    });
    $("win-max-btn")?.addEventListener("click", async () => {
      const win = getWin();
      if (win?.toggleMaximize) await win.toggleMaximize().catch(() => {});
      else await invoke("plugin:window|toggle_maximize").catch(() => {});
      syncMaximized();
    });
    $("win-close-btn")?.addEventListener("click", () => {
      const win = getWin();
      if (win?.close) win.close().catch(() => {});
      else invoke("plugin:window|close").catch(() => {});
    });
    // Double-click empty topbar area to maximize / restore
    document.querySelector(".st-topbar")?.addEventListener("dblclick", async (e) => {
      if (e.target.closest("button, input, select, a, .topbar-title, .topbar-model-chip")) return;
      const win = getWin();
      if (win?.toggleMaximize) await win.toggleMaximize().catch(() => {});
      syncMaximized();
    });
    syncMaximized();
    const win = getWin();
    if (win?.onResized) {
      win.onResized(() => { syncMaximized(); }).catch(() => {});
    }
    window.addEventListener("resize", () => { syncMaximized(); });
  })();

  $("menu-add-file").addEventListener("click", pickFilesAndAttach);
  $("menu-add-folder").addEventListener("click", () => pickFolderForWorkdir(true));
  $("workdir-pick-btn").addEventListener("click", () => pickFolderForWorkdir(false));
  $("workdir-chip").addEventListener("click", () => pickFolderForWorkdir(false));
  $("ws-pick-btn2").addEventListener("click", () => pickFolderForWorkdir(false));

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      pickFilesAndAttach();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      if (!$("preview-drawer").hidden && appState.activeDockTab === "preview") closePreviewDrawer();
      else if (appState.lastBrowserFrame) openPreviewDrawer(appState.lastBrowserFrame);
      else openRightDock("preview");
    } else if (e.ctrlKey && e.key === ";") {
      e.preventDefault();
      if (!$("preview-drawer").hidden && appState.activeDockTab === "sidechat") closePreviewDrawer();
      else openRightDock("sidechat");
    } else if (e.ctrlKey && e.key === ",") {
      e.preventDefault();
      openSettingsModal();
    } else if (e.altKey && e.shiftKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      togglePinConversation();
    } else if (e.ctrlKey && e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      toggleArchiveConversation();
    } else if (e.key === "Escape") {
      if (!$("connect-app-modal").hidden) $("connect-app-modal").hidden = true;
      else if (!$("settings-modal").hidden) closeSettingsModal();
      else if (!$("preview-drawer").hidden) closePreviewDrawer();
      else if (appState.activeTab !== "chat") switchTab("chat");
    }
  });

  export const composerEl = $("composer");
  composerEl.addEventListener("dragover", (e) => { e.preventDefault(); composerEl.classList.add("is-dragover"); });
  composerEl.addEventListener("dragleave", () => composerEl.classList.remove("is-dragover"));

  async function attachFilesFromDataTransfer(files) {
    let added = 0;
    for (const f of Array.from(files || [])) {
      if (f.type.startsWith("image/") && f.size <= 4 * 1024 * 1024) {
        const dataUrl = await new Promise((res) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result || ""));
          r.readAsDataURL(f);
        });
        const rawName = String(f.name || "").trim();
        const name = rawName && rawName !== "image.png"
          ? rawName
          : `剪贴板图片_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`;
        appState.attachments.push({ kind: "image", name, data_url: dataUrl });
        added++;
      } else if (f.size <= 128 * 1024) {
        appState.attachments.push({ kind: "text", name: f.name || "剪贴板文本", text: (await f.text()).slice(0, 40000) });
        added++;
      } else {
        toast(`文件「${f.name || "未命名"}」暂不支持作为附件（图片需 ≤4MB，其他文件需 ≤128KB）`);
      }
    }
    if (added) renderAttachments();
    return added;
  }

  composerEl.addEventListener("drop", async (e) => {
    e.preventDefault();
    composerEl.classList.remove("is-dragover");
    await attachFilesFromDataTransfer(e.dataTransfer?.files);
  });

  // 粘贴附件：支持粘贴截图/复制的图片，以及从资源管理器复制的文件
  $("prompt-input").addEventListener("paste", async (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files = Array.from(dt.files || []);
    if (!files.length) return; // 纯文本粘贴保持默认行为
    e.preventDefault();
    await attachFilesFromDataTransfer(files);
  });

  export async function attachPaths(paths) {
    for (const p of paths) {
      try {
        appState.attachments.push(await invoke("read_attachment_preview", { path: p }));
      } catch (err) {
        appState.attachments.push({ kind: "text", name: p.split(/[\\/]/).pop() || p, path: p, text: String(err) });
      }
    }
    renderAttachments();
    $("prompt-input").focus();
  }

  // Scope native drag-drop strictly to the main webview so drops on local-pet never upload into Harness
  const currentWebview = window.__TAURI__?.webview?.getCurrentWebview?.();
  if (currentWebview?.onDragDropEvent) {
    currentWebview.onDragDropEvent(async (event) => {
      const p = event?.payload;
      if (!p) return;
      if (p.type === "enter") {
        composerEl.classList.add("is-dragover");
      } else if (p.type === "leave") {
        composerEl.classList.remove("is-dragover");
      } else if (p.type === "drop") {
        composerEl.classList.remove("is-dragover");
        const paths = Array.isArray(p.paths) ? p.paths : [];
        if (paths.length) await attachPaths(paths);
      }
    });
  } else if (tauriEvent?.listen) {
    const label = window.__TAURI__?.window?.getCurrentWindow?.()?.label || "main";
    const targetOpts = { target: { kind: "Webview", label } };
    tauriEvent.listen("tauri://drag-enter", () => composerEl.classList.add("is-dragover"), targetOpts);
    tauriEvent.listen("tauri://drag-leave", () => composerEl.classList.remove("is-dragover"), targetOpts);
    tauriEvent.listen("tauri://drag-drop", async ({ payload }) => {
      composerEl.classList.remove("is-dragover");
      const paths = Array.isArray(payload?.paths) ? payload.paths : [];
      if (paths.length) await attachPaths(paths);
    }, targetOpts);
  }

  // ---- Composer Auto-Resize & Slash Commands ----
  export function autoResizePrompt() {
    const ta = $("prompt-input");
    if (!ta) return;
    ta.style.height = "auto";
    const maxH = Math.min(260, Math.max(140, Math.floor(window.innerHeight * 0.34)));
    const next = Math.min(maxH, Math.max(44, ta.scrollHeight));
    ta.style.height = `${next}px`;
    ta.style.overflowY = ta.scrollHeight > maxH ? "auto" : "hidden";
  }

  export let slashCursor = 0;
  export let activeLoop = null;

  export function moveSlashCursor(delta) {
    const menu = $("slash-menu");
    if (!menu || menu.hidden) return;
    const opts = Array.from(menu.querySelectorAll(".popover-option"));
    if (!opts.length) return;
    slashCursor = (slashCursor + delta + opts.length) % opts.length;
    renderSlashHighlight(menu);
  }

  export function selectSlashAtCursor() {
    const menu = $("slash-menu");
    if (!menu || menu.hidden) return false;
    const opts = Array.from(menu.querySelectorAll(".popover-option"));
    const picked = opts[slashCursor];
    if (!picked) return false;
    picked.click();
    return true;
  }

  export function stopLoopCommand(silent = false) {
    if (activeLoop?.timer) {
      clearInterval(activeLoop.timer);
      activeLoop = null;
    }
    $("loop-banner").hidden = true;
    if (!silent) {
      appendCompactNoticeCard({ ok: false, message: "已停止 /loop 定时循环任务。" });
    }
  }

  $("loop-stop-btn").addEventListener("click", () => stopLoopCommand(false));

  export function parseLoopSpec(rest) {
    const trimmed = String(rest || "").trim();
    if (!trimmed || /^stop$/i.test(trimmed)) return { stop: true };
    const m = /^(\d+)\s*([smh])\s+([\s\S]+)$/i.exec(trimmed);
    let intervalMs = 10 * 60 * 1000;
    let prompt = trimmed;
    if (m) {
      const n = Math.max(1, Number(m[1]));
      const unit = m[2].toLowerCase();
      intervalMs = unit === "s" ? Math.max(10_000, n * 1000) : unit === "h" ? n * 3600_000 : n * 60_000;
      prompt = m[3].trim();
    }
    return { stop: false, intervalMs, prompt };
  }

  export function startLoopCommand(rest) {
    const spec = parseLoopSpec(rest);
    if (spec.stop) {
      stopLoopCommand(false);
      return;
    }
    stopLoopCommand(true);
    const labelMs = spec.intervalMs >= 60_000 ? `${Math.round(spec.intervalMs / 60_000)} 分钟` : `${Math.round(spec.intervalMs / 1000)} 秒`;
    $("loop-banner-text").textContent = `定时循环中（每 ${labelMs}）：${spec.prompt}`;
    $("loop-banner").hidden = false;
    activeLoop = {
      prompt: spec.prompt,
      timer: setInterval(() => {
        if (!appState.busy) {
          dispatchPromptSubmission(spec.prompt, []);
        }
      }, spec.intervalMs),
    };
    if (!appState.busy) {
      dispatchPromptSubmission(spec.prompt, []);
    }
  }

  export async function runCompactCommand() {
    if (appState.busy) {
      appendCompactNoticeCard({ ok: false, message: "当前正在生成回答，请等待完成后再执行 /compact。" });
      return;
    }
    try {
      const res = await invoke("compact_conversation", { maxContext: appState.maxContext || 262144 });
      if (!res?.ok) {
        appendCompactNoticeCard(res || { ok: false, message: "暂无可压缩的历史消息。" });
        return;
      }
      const conv = activeConv();
      conv.entries.push({
        role: "compact",
        ok: true,
        summarized_count: res.summarized_count,
        before_pct: res.before_pct,
        after_pct: res.after_pct,
        source: res.source,
        summary: res.summary,
      });
      conv.sessionTokens = res.after_tokens ?? conv.sessionTokens;
      conv.updatedAt = Date.now();
      saveConversations();
      appendCompactNoticeCard(res);
      updateTelemetryDisplays({
        turns: conv.turns,
        steps: conv.steps,
        prompt_tokens: res.after_tokens,
        session_tokens: conv.sessionTokens,
      });
    } catch (err) {
      appendCompactNoticeCard({ ok: false, message: "压缩失败：" + String(err) });
    }
  }

  export async function pickPreviewLocalFile() {
    if (!tauriDialog?.open) return;
    const picked = await tauriDialog.open({ directory: false, multiple: false, defaultPath: appState.workdir || undefined });
    if (typeof picked !== "string" || !picked) return;
    try {
      const res = await invoke("read_preview_file", { relPath: picked });
      const clean = stripWinPrefix(res.abs_path || picked);
      openPreviewDrawer({
        title: clean.split(/[\\/]/).pop() || clean,
        url: clean,
        absPath: clean,
        image: res.kind === "image" ? res.data_url : null,
        html: res.kind === "html" || res.kind === "svg" ? res.content : null,
        text: res.kind === "text" ? res.content : null,
        binary: res.kind === "binary",
        truncated: Boolean(res.truncated),
      });
    } catch (err) {
      toast("无法预览文件: " + err);
    }
  }

  export async function openWebsitePreview(rawUrl = "") {
    let url = String(rawUrl || "").trim();
    if (!url) {
      url = (await appPrompt({
        title: "打开网页预览",
        msg: "请输入要在右侧预览栏打开的网址（例如 http://localhost:3000 或 https://...）：",
        defaultValue: "https://",
        okText: "打开",
      })) || "";
      url = url.trim();
    }
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const safeUrl = url;
    openPreviewDrawer({
      title: safeUrl.replace(/^https?:\/\//i, "").split("/")[0] || "网页预览",
      url: safeUrl,
      html: `<!doctype html><html><body style="margin:0;height:100vh;display:flex;flex-direction:column;font-family:sans-serif;background:#f8fafc;">
        <div style="padding:8px 12px;font-size:12px;color:#475569;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;">
          <span>若目标站点禁止内嵌iframe，请使用浏览器工具或点击外部打开</span>
          <a href="${esc(safeUrl)}" target="_blank" rel="noopener" style="color:#0284c7;text-decoration:none;font-weight:600;">在外部浏览器打开 ↗</a>
        </div>
        <iframe src="${esc(safeUrl)}" style="flex:1;border:none;width:100%;background:#fff;"></iframe>
      </body></html>`,
    });
  }

  export async function exportActiveConversation() {
    const conv = activeConv();
    if (!conv?.entries?.length) {
      appendCompactNoticeCard({ ok: false, message: "当前对话还没有可导出的消息。" });
      return;
    }
    const md = [`# ${conv.title || "Personal Harness 对话导出"}`, ""];
    for (const ent of conv.entries) {
      if (ent.role === "compact") {
        md.push(`> **[上下文压缩摘要]** 已浓缩 ${ent.summarized_count} 条历史消息\n\n${ent.summary || ""}\n`);
      } else if (ent.role === "user") {
        md.push(`## 用户\n\n${ent.text || ""}\n`);
      } else {
        md.push(`## 助手\n\n${ent.text || ""}\n`);
      }
    }
    const content = md.join("\n");
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(conv.title || "harness-chat").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  export function showSlashHelpCard() {
    const cmds = buildSlashItems("");
    const lines = cmds.map((c) => `- **${c.cmd}**：${c.desc}`).join("\n");
    const empty = $("empty-state");
    if (empty) empty.remove();
    const box = document.createElement("div");
    box.className = "compact-card";
    box.innerHTML = `<div class="compact-card__title">⌘ 可用斜杠命令列表</div><div class="md-body">${renderMarkdown(lines)}</div>`;
    $("chat-thread").append(box);
    scrollBottom();
  }

  export function buildSlashItems(filter = "") {
    const builtins = [
      { cmd: "/compact", desc: "压缩较早的对话消息以释放上下文空间", immediate: true, action: () => runCompactCommand() },
      { cmd: "/goal", desc: "设定长期目标并让助手持续执行直到完成", action: () => { $("prompt-input").value = "/goal "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/plan", desc: "先制定分步计划，确认后再开始修改文件", action: () => { $("prompt-input").value = "/plan "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/grill", desc: "通过交互式选项提问访谈，与我对齐方案设计再动手（interview）", action: () => { $("prompt-input").value = "/grill "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/learn", desc: "回顾近期的成功经验或纠偏记录，沉淀可复用的技能或规则", action: () => { $("prompt-input").value = "/learn "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/research", desc: "联网检索并整理带参考来源的深度回答", action: () => { $("prompt-input").value = "/research "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/time-skip", desc: "尝试替代方案并与当前实现进行对比验证", action: () => { $("prompt-input").value = "/time-skip "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/loop", desc: "按间隔定时自动执行（例如 /loop 10m 检查构建 或 /loop stop）", action: () => { $("prompt-input").value = "/loop 10m "; $("prompt-input").focus(); autoResizePrompt(); } },
      { cmd: "/website", desc: "在右侧预览栏打开网页 URL", immediate: true, action: () => openWebsitePreview("") },
      { cmd: "/preview", desc: "在右侧预览栏打开本地文件", immediate: true, action: () => pickPreviewLocalFile() },
      { cmd: "/new", desc: "开启新对话并保留当前对话记录", immediate: true, action: () => createNewConversation() },
      { cmd: "/clear", desc: "清空当前上下文并开启新对话", immediate: true, action: () => createNewConversation() },
      { cmd: "/stop", desc: "停止当前生成的回答或后台定时循环", immediate: true, action: async () => { stopLoopCommand(true); await invoke("stop_chat"); } },
      { cmd: "/export", desc: "将当前对话导出为 Markdown 文件", immediate: true, action: () => exportActiveConversation() },
      { cmd: "/model", desc: "打开本地模型与配置面板（/tune）", immediate: true, action: () => switchTab("models") },
      { cmd: "/serve", desc: "打开 API 服务网关与请求日志", immediate: true, action: () => switchTab("serving") },
      { cmd: "/monitor", desc: "打开实时硬件与推理监控", immediate: true, action: () => switchTab("monitor") },
      { cmd: "/plugins", desc: "打开插件与内置工具套件开关", immediate: true, action: () => switchTab("plugins") },
      { cmd: "/skills", desc: "查看并管理技能与自定义指令", immediate: true, action: () => openSettingsModal("tools") },
      { cmd: "/workdir", desc: "切换当前工作区文件夹", immediate: true, action: () => pickFolderForWorkdir(false) },
      { cmd: "/workspace", desc: "查看当前工作区文件目录", immediate: true, action: () => switchTab("workspace") },
      { cmd: "/prompt", desc: "查看或修改系统提示词", immediate: true, action: () => switchTab("models") },
      { cmd: "/theme", desc: "快速切换浅色 / 深色主题", immediate: true, action: () => $("theme-btn").click() },
      { cmd: "/focus", desc: "开启 / 退出专注对话模式（隐藏左侧边栏）", immediate: true, action: () => {
        const next = !appState.settings.focus_mode;
        appState.settings.focus_mode = next;
        applyAppearanceSettings(appState.settings);
        invoke("save_app_settings", { settings: appState.settings }).catch(() => {});
      } },
      { cmd: "/settings", desc: "打开设置窗口 (外观 / 模型 / 上下文 / 工具 / 存储)", immediate: true, action: () => openSettingsModal("appearance") },
      { cmd: "/context", desc: "查看当前上下文组成、占用率与预估成本", immediate: true, action: () => openContextModal() },
      { cmd: "/help", desc: "列出所有可用斜杠命令说明", immediate: true, action: () => showSlashHelpCard() },
    ];
    for (const p of appState.plugins) {
      if (p.manifest.enabled && Array.isArray(p.manifest.snippets)) {
        for (const s of p.manifest.snippets) {
          builtins.push({
            cmd: `/${s.label}`,
            desc: s.prompt,
            action: () => { $("prompt-input").value = s.prompt || ""; $("prompt-input").focus(); autoResizePrompt(); },
          });
        }
      }
    }
    // Custom slash commands discovered from user and workspace command folders.
    for (const c of (appState.harness?.commands || [])) {
      if (!c.name) continue;
      builtins.push({
        cmd: `/${c.name}`,
        desc: c.description || "自定义命令",
        action: () => {
          const input = $("prompt-input");
          const tpl = c.template || "";
          const idx = tpl.indexOf("$ARGUMENTS");
          input.value = idx >= 0 ? tpl.replace("$ARGUMENTS", "") : tpl;
          input.focus();
          autoResizePrompt();
          if (idx >= 0) {
            const pos = tpl.slice(0, idx).length;
            input.setSelectionRange(pos, pos);
          }
        },
      });
    }
    const q = filter.trim().toLowerCase();
    return builtins.filter((it) => !q || it.cmd.toLowerCase().includes(q) || it.desc.toLowerCase().includes(q));
  }

  export function renderSlashHighlight(menu) {
    const btns = Array.from(menu.querySelectorAll(".popover-option"));
    btns.forEach((b, i) => b.classList.toggle("is-selected", i === slashCursor));
    btns[slashCursor]?.scrollIntoView({ block: "nearest" });
  }

  export function openSlashMenu(filter = "") {
    const items = buildSlashItems(filter);
    const menu = $("slash-menu");
    if (!items.length) { menu.hidden = true; return; }
    slashCursor = 0;
    closeAllPopovers();
    menu.hidden = false;
    menu.innerHTML = `<div class="popover-head">斜杠命令与快捷指令</div>` + items.map((it, i) => `
      <button class="popover-option ${i === 0 ? "is-selected" : ""}" type="button" data-sidx="${i}">
        <span class="popover-option__main">${esc(it.cmd)}</span>
        <span class="popover-option__sub">${esc(it.desc)}</span>
      </button>`).join("");
    menu.querySelectorAll(".popover-option").forEach((btn) => {
      btn.addEventListener("mouseenter", () => {
        slashCursor = Number(btn.dataset.sidx);
        renderSlashHighlight(menu);
      });
      btn.addEventListener("click", () => {
        const picked = items[Number(btn.dataset.sidx)];
        closeAllPopovers();
        if ($("prompt-input").value.startsWith("/")) $("prompt-input").value = "";
        autoResizePrompt();
        picked?.action();
      });
    });
  }

  $("menu-slash-cmd").addEventListener("click", (e) => {
    e.stopPropagation();
    openSlashMenu("");
    $("prompt-input").focus();
  });

  $("prompt-input").addEventListener("input", (e) => {
    autoResizePrompt();
    const v = e.target.value;
    if (v.startsWith("/") && !/\s/.test(v) && !v.includes("\n")) openSlashMenu(v);
    else if (!$("slash-menu").hidden) $("slash-menu").hidden = true;
  });

