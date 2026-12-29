// Personal Harness — preview drawer, right utility dock, side chat
import { $, appConfirm, appPrompt, appState, esc, fmtTokens, invoke, patchState, runRefresh, stripWinPrefix, toast, uiIcon } from "./00-core.js";
import { buildCodePreviewEl } from "./10-highlight.js";
import { clampPaneWidths } from "./110-init.js";
import { fmtBytes } from "./30-conversations.js";
import { revealPath } from "./50-configs-prompt.js";
import { runCompactCommand } from "./40-nav-composer.js";

  // ---- Preview Drawer (Visual Browser & Deliverable Preview) ----
  export const previewState = {
    title: "",
    url: "",
    frame: null,
    html: null,
    image: null,
    text: null,
    binary: false,
    absPath: "",
    truncated: false,
    rawMode: false,
    isBrowser: false,
    headed: false,
    action: "",
    cursor: null,
    viewport: { width: 1280, height: 800 },
  };
  let browserActionBusy = false;
  let browserWheelTimer = null;
  let browserWheelAccum = 0;

  function syncBrowserToolbar() {
    const bar = $("browser-toolbar");
    const urlLine = $("preview-drawer-url");
    const headedBtn = $("browser-headed-btn");
    const urlInput = $("browser-url-input");
    const showBar = Boolean(previewState.isBrowser || !previewState.absPath && !previewState.html && !previewState.text && !previewState.binary);
    if (bar) bar.hidden = !showBar;
    if (urlLine) urlLine.hidden = showBar;
    if (urlInput && document.activeElement !== urlInput && previewState.url && previewState.url !== "-") {
      urlInput.value = previewState.url;
    }
    if (headedBtn) {
      headedBtn.classList.toggle("is-headed", Boolean(previewState.headed));
      headedBtn.textContent = previewState.headed ? "窗口已开" : "独立窗口";
      headedBtn.title = previewState.headed
        ? "当前为真实独立浏览器窗口（同时镜像于此），点击切回内嵌实时镜像"
        : "点击弹出真实独立的 Edge/Chrome 可视化窗口";
    }
  }

  function updateBrowserStatusEl() {
    const body = $("preview-drawer-body");
    const pill = body?.querySelector(".browser-status-pill");
    if (!pill) return;
    const dot = pill.querySelector(".browser-status-pill__dot");
    const txt = pill.querySelector(".browser-status-pill__text");
    if (dot) dot.classList.toggle("is-headed", Boolean(previewState.headed));
    if (txt) {
      const modeTag = previewState.headed ? "独立窗口" : "实时光标";
      const coord = previewState.cursor ? `(${previewState.cursor.x}, ${previewState.cursor.y})` : "";
      txt.textContent = previewState.action
        ? `${modeTag} · ${previewState.action}`
        : `${modeTag}${coord ? " · " + coord : " · 点击画面可直接操作"}`;
    }
  }

  export function updateBrowserFrameInPlace(opts) {
    Object.assign(previewState, {
      title: opts.title || "实时浏览器",
      url: opts.url || previewState.url || "-",
      frame: opts.frame || previewState.frame,
      html: null,
      image: null,
      text: null,
      binary: false,
      absPath: "",
      rawMode: false,
      isBrowser: true,
      headed: typeof opts.headed === "boolean" ? opts.headed : previewState.headed,
      action: typeof opts.action === "string" ? opts.action : previewState.action,
      cursor: opts.cursor || previewState.cursor,
      viewport: opts.viewport?.width ? opts.viewport : previewState.viewport,
    });
    const drawer = $("preview-drawer");
    if (drawer.hidden || appState.activeDockTab !== "preview") {
      openRightDock("preview");
    }
    $("preview-drawer-title").textContent = previewState.title;
    $("preview-drawer-url").textContent = stripWinPrefix(previewState.url);
    syncBrowserToolbar();
    const existingImg = $("preview-drawer-body")?.querySelector(".preview-browser-viewport .preview-frame-img");
    if (existingImg && previewState.frame) {
      existingImg.src = previewState.frame;
      updateBrowserStatusEl();
      return;
    }
    renderPreviewDrawerBody();
  }

  export function renderPreviewDrawerBody() {
    const body = $("preview-drawer-body");
    const modeBtn = $("preview-mode-btn");
    const extBtn = $("preview-ext-btn");
    const canToggleRaw = Boolean(previewState.html);
    modeBtn.hidden = !canToggleRaw;
    if (canToggleRaw) modeBtn.textContent = previewState.rawMode ? "实时渲染" : "查看源码";
    extBtn.hidden = !previewState.absPath;
    syncBrowserToolbar();

    if (previewState.isBrowser && previewState.frame) {
      body.innerHTML = "";
      const stage = document.createElement("div");
      stage.className = "preview-browser-stage";
      const vpWrap = document.createElement("div");
      vpWrap.className = "preview-browser-viewport";
      const img = document.createElement("img");
      img.className = "preview-frame-img";
      img.draggable = false;
      img.src = previewState.frame;
      img.title = "点击画面可直接驱动浏览器真实光标点击；滚轮可滚动页面";
      img.addEventListener("click", async (e) => {
        if (!previewState.isBrowser || browserActionBusy) return;
        const rect = img.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const vpW = Number(previewState.viewport?.width || 1280);
        const vpH = Number(previewState.viewport?.height || 800);
        const x = Math.round(((e.clientX - rect.left) / rect.width) * vpW);
        const y = Math.round(((e.clientY - rect.top) / rect.height) * vpH);
        browserActionBusy = true;
        try {
          await invoke("browser_ui_action", { tool: "browser_click", args: { x, y } });
        } catch (err) {
          toast("浏览器点击失败: " + String(err));
        } finally {
          browserActionBusy = false;
        }
      });
      img.addEventListener("wheel", (e) => {
        if (!previewState.isBrowser) return;
        e.preventDefault();
        browserWheelAccum += e.deltaY;
        clearTimeout(browserWheelTimer);
        browserWheelTimer = setTimeout(async () => {
          const delta = browserWheelAccum;
          browserWheelAccum = 0;
          if (!delta || browserActionBusy) return;
          browserActionBusy = true;
          try {
            await invoke("browser_ui_action", {
              tool: "browser_scroll",
              args: { direction: delta > 0 ? "down" : "up", amount: Math.min(900, Math.max(160, Math.abs(Math.round(delta)))) },
            });
          } catch {} finally {
            browserActionBusy = false;
          }
        }, 90);
      }, { passive: false });
      vpWrap.append(img);
      const pill = document.createElement("div");
      pill.className = "browser-status-pill";
      pill.innerHTML = `<span class="browser-status-pill__dot"></span><span class="browser-status-pill__text"></span>`;
      stage.append(vpWrap, pill);
      body.append(stage);
      updateBrowserStatusEl();
      return;
    }

    body.innerHTML = "";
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
    } else if (!previewState.text && !previewState.html && !previewState.absPath) {
      const box = document.createElement("div");
      box.className = "empty-state";
      box.style.margin = "32px auto";
      box.innerHTML = `
        <h3 style="margin:0 0 8px;">实时可视化浏览器</h3>
        <p class="muted" style="margin-bottom:14px;">在上方输入网址或工作区 HTML 路径，或点击「演示」查看真实鼠标光标移动与点击。</p>
        <button class="st-btn st-btn--sm st-btn--primary" type="button" id="pd-start-demo">打开鼠标演示页</button>`;
      box.querySelector("#pd-start-demo").addEventListener("click", () => $("browser-demo-btn")?.click());
      body.append(box);
    } else {
      const codeStr = previewState.rawMode ? (previewState.html || "") : (previewState.text ?? "");
      const extHint = (previewState.absPath || previewState.url || "").split(".").pop() || (previewState.html ? "html" : "");
      const canEdit = Boolean(previewState.absPath && !previewState.binary);
      body.append(buildCodePreviewEl(codeStr, extHint, {
        editable: canEdit,
        truncated: Boolean(previewState.truncated),
        confirmDiscard: () => appConfirm({ title: "放弃未保存的更改？", msg: "当前文件有未保存的修改，确定返回预览吗？", okText: "放弃更改", cancelText: "继续编辑" }),
        onSave: async (nextContent) => {
          try {
            await invoke("save_preview_file", { path: previewState.absPath, content: nextContent });
            if (previewState.rawMode) previewState.html = nextContent;
            else previewState.text = nextContent;
            toast(`已保存：${previewState.title || previewState.absPath}`);
          } catch (err) {
            toast("保存失败: " + String(err));
            throw err;
          }
        },
      }));
    }
  }

  // ---- Unified Right Utility Dock ----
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
              truncated: Boolean(p.truncated),
            });
          } catch (err) {}
        });
        wrap.append(row);
      }
    } catch (e) {}
  }

  // ---- Workspace file tree (lazy-loaded, with change badges) ----
  const wsTree = {
    expanded: new Set(["."]),
    children: new Map(),
    changes: new Map(),
    // Files touched outside the workspace this session (abs path -> info).
    // Deliberately NOT cleared by refreshDockFiles.
    extFiles: new Map(),
  };

  export function isAbsPath(p) {
    return /^[A-Za-z]:[\\/]/.test(p || "") || (p || "").startsWith("/");
  }

  export function registerExternalFile(info) {
    const abs = stripWinPrefix(info.abs_path || info.rel_path || "");
    if (!abs || !isAbsPath(abs)) return;
    if (!wsTree.extFiles.has(abs)) {
      wsTree.extFiles.set(abs, {
        abs_path: abs,
        name: abs.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || abs,
        ext: (info.ext || abs.split(".").pop() || "").toLowerCase(),
        size: info.size || 0,
      });
    }
  }

  function normRel(p) {
    return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "") || ".";
  }

  async function wsTreeLoadChildren(relPath) {
    const key = normRel(relPath);
    if (wsTree.children.has(key)) return wsTree.children.get(key);
    try {
      const res = await invoke("list_workspace_entries", { relPath: key });
      const entries = (res.entries || []).map((e) => ({ ...e, rel_path: normRel(e.rel_path) }));
      entries.sort((a, b) => (Number(b.is_dir) - Number(a.is_dir)) || String(a.name).localeCompare(String(b.name), "zh"));
      wsTree.children.set(key, entries);
      return entries;
    } catch {
      return [];
    }
  }

  async function wsTreeLoadChanges() {
    try {
      const res = await invoke("get_workspace_changes");
      const map = new Map();
      for (const f of res.files || []) map.set(normRel(f.rel_path), f);
      wsTree.changes = map;
    } catch {
      wsTree.changes = new Map();
    }
  }

  function wsTreeExpandAncestors(rel) {
    const parts = rel.split("/").filter(Boolean);
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      wsTree.expanded.add(acc);
    }
  }

  function renderWsTree() {
    const wrap = $("dock-files-list");
    if (!wrap) return;
    wrap.innerHTML = "";
    // Virtual section: files touched outside the workspace this session.
    if (wsTree.extFiles.size) {
      const head = document.createElement("div");
      head.className = "ws-tree-section";
      head.innerHTML = `${uiIcon("globe", "ui-ico--muted")} 工作区外 <span class="ws-tree-section__count">${wsTree.extFiles.size}</span>`;
      wrap.append(head);
      for (const ent of wsTree.extFiles.values()) {
        const row = document.createElement("div");
        row.className = "ws-tree-row";
        row.dataset.abs = ent.abs_path;
        row.style.paddingLeft = "20px";
        row.innerHTML = `
          <span class="ws-tree-arrow ws-tree-arrow--leaf"></span>
          <span class="ws-tree-name" title="${esc(ent.abs_path)}">${uiIcon("file", "ui-ico--muted")} ${esc(ent.name)}</span>
          <button class="st-btn st-btn--xs ws-tree-reveal" type="button" title="在资源管理器中显示">定位</button>`;
        row.querySelector(".ws-tree-reveal").addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(ent.abs_path);
        });
        row.addEventListener("click", async () => {
          wrap.querySelectorAll(".ws-tree-row.is-selected").forEach((r) => r.classList.remove("is-selected"));
          row.classList.add("is-selected");
          try {
            const p = await invoke("read_preview_file_abs", { path: ent.abs_path });
            openPreviewDrawer({
              title: ent.name,
              url: stripWinPrefix(p.abs_path || ent.abs_path),
              absPath: p.abs_path || ent.abs_path,
              image: p.kind === "image" ? p.data_url : null,
              html: p.kind === "html" || p.kind === "svg" ? p.content : null,
              text: p.kind === "text" ? p.content : null,
              binary: p.kind === "binary",
              truncated: Boolean(p.truncated),
            });
          } catch (err) {
            toast("无法预览文件: " + err);
          }
        });
        wrap.append(row);
      }
    }
    const renderLevel = (dirRel, depth) => {
      const entries = wsTree.children.get(dirRel) || [];
      for (const ent of entries) {
        const isDir = Boolean(ent.is_dir);
        const expanded = wsTree.expanded.has(ent.rel_path);
        const chg = wsTree.changes.get(ent.rel_path);
        const row = document.createElement("div");
        row.className = "ws-tree-row";
        row.dataset.rel = ent.rel_path;
        row.style.paddingLeft = `${6 + depth * 14}px`;
        const diffTxt = chg
          ? `${chg.added ? `<span class="diff-add">+${chg.added}</span>` : ""}${chg.removed ? ` <span class="diff-del">-${chg.removed}</span>` : ""}`
          : "";
        row.innerHTML = `
          ${isDir ? `<span class="ws-tree-arrow${expanded ? " is-open" : ""}">▸</span>` : `<span class="ws-tree-arrow ws-tree-arrow--leaf"></span>`}
          <span class="ws-tree-name" title="${esc(ent.rel_path)}">${uiIcon(isDir ? "folder" : "file", "ui-ico--muted")} ${esc(ent.name)}</span>
          ${chg ? `<span class="ws-tree-dot" title="本会话/未提交更改"></span>` : ""}
          ${diffTxt ? `<span class="ws-tree-badge">${diffTxt}</span>` : ""}
          <button class="st-btn st-btn--xs ws-tree-reveal" type="button" title="在资源管理器中显示">定位</button>`;
        row.querySelector(".ws-tree-reveal").addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(ent.abs_path || ent.rel_path);
        });
        row.addEventListener("click", async () => {
          if (isDir) {
            if (wsTree.expanded.has(ent.rel_path)) wsTree.expanded.delete(ent.rel_path);
            else {
              await wsTreeLoadChildren(ent.rel_path);
              wsTree.expanded.add(ent.rel_path);
            }
            renderWsTree();
          } else {
            wrap.querySelectorAll(".ws-tree-row.is-selected").forEach((r) => r.classList.remove("is-selected"));
            row.classList.add("is-selected");
            try {
              const p = await invoke("read_preview_file", { relPath: ent.abs_path || ent.rel_path });
              openPreviewDrawer({
                title: ent.name,
                url: stripWinPrefix(p.abs_path || ent.abs_path),
                absPath: p.abs_path || ent.abs_path,
                image: p.kind === "image" ? p.data_url : null,
                html: p.kind === "html" || p.kind === "svg" ? p.content : null,
                text: p.kind === "text" ? p.content : null,
                binary: p.kind === "binary",
                truncated: Boolean(p.truncated),
              });
            } catch (err) {
              toast("无法预览文件: " + err);
            }
          }
        });
        wrap.append(row);
        if (isDir && expanded) renderLevel(ent.rel_path, depth + 1);
      }
    };
    renderLevel(".", 0);
  }

  export async function refreshDockFiles() {
    patchState({ dockFilesPath: "." });
    $("dock-files-path").textContent = ".";
    $("dock-files-up").hidden = true;
    wsTree.children.clear();
    wsTree.expanded = new Set(["."]);
    try {
      await Promise.all([wsTreeLoadChildren("."), wsTreeLoadChanges()]);
      for (const rel of wsTree.changes.keys()) wsTreeExpandAncestors(rel);
      renderWsTree();
    } catch (e) {
      toast("无法加载工作区文件: " + (e && e.message || e));
    }
  }

  // Jump from a chat summary bar: expand ancestors, scroll to the file, flash it.
  export async function revealFileInTree(relPath) {
    const raw = stripWinPrefix(String(relPath || ""));
    if (!raw) return;
    await openRightDock("files");
    if (isAbsPath(raw)) {
      // File outside the workspace: show it in the virtual section.
      registerExternalFile({ abs_path: raw, rel_path: raw });
      renderWsTree();
      const row = document.querySelector(`.ws-tree-row[data-abs="${CSS.escape(raw)}"]`);
      if (row) {
        row.scrollIntoView({ block: "center" });
        row.classList.add("is-flash");
        setTimeout(() => row.classList.remove("is-flash"), 1800);
      }
      return;
    }
    const rel = normRel(relPath);
    if (rel === ".") return;
    const parts = rel.split("/").filter(Boolean);
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      wsTree.expanded.add(acc);
      await wsTreeLoadChildren(acc);
    }
    renderWsTree();
    const row = document.querySelector(`.ws-tree-row[data-rel="${CSS.escape(rel)}"]`);
    if (row) {
      row.scrollIntoView({ block: "center" });
      row.classList.add("is-flash");
      setTimeout(() => row.classList.remove("is-flash"), 1800);
    }
  }

  document.addEventListener("strata:reveal-file", (e) => {
    revealFileInTree(e.detail || "").catch(() => {});
  });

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
    } else if (tabName === "preview") {
      syncBrowserToolbar();
      if (!previewState.frame && !previewState.html && !previewState.image && !previewState.text && !previewState.binary) {
        renderPreviewDrawerBody();
      }
    }
  }

  export function openPreviewDrawer(opts) {
    if (opts.isBrowser) {
      updateBrowserFrameInPlace(opts);
      return;
    }
    Object.assign(previewState, {
      title: opts.title || "实时预览",
      url: opts.url || "-",
      frame: opts.frame || null,
      html: opts.html || null,
      image: opts.image || null,
      text: opts.text ?? null,
      binary: Boolean(opts.binary),
      absPath: stripWinPrefix(opts.absPath || (opts.url && opts.url !== "-" && !/^https?:\/\//i.test(opts.url) ? opts.url : "")),
      truncated: Boolean(opts.truncated),
      rawMode: false,
      isBrowser: false,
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

  $("browser-toolbar")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = $("browser-url-input").value.trim();
    if (!url || browserActionBusy) return;
    browserActionBusy = true;
    try {
      await invoke("browser_ui_action", { tool: "browser_open", args: { url } });
    } catch (err) {
      toast("打开网址失败: " + String(err));
    } finally {
      browserActionBusy = false;
    }
  });
  $("browser-demo-btn")?.addEventListener("click", async () => {
    if (browserActionBusy) return;
    browserActionBusy = true;
    const btn = $("browser-demo-btn");
    btn.disabled = true;
    try {
      previewState.isBrowser = true;
      await invoke("browser_ui_action", { tool: "browser_demo", args: {} });
    } catch (err) {
      toast("鼠标演示失败: " + String(err));
    } finally {
      btn.disabled = false;
      browserActionBusy = false;
    }
  });
  $("browser-headed-btn")?.addEventListener("click", async () => {
    if (browserActionBusy) return;
    browserActionBusy = true;
    const btn = $("browser-headed-btn");
    btn.disabled = true;
    try {
      const nextHeaded = !previewState.headed;
      const res = await invoke("browser_ui_action", { tool: "browser_set_mode", args: { headed: nextHeaded } });
      previewState.headed = Boolean(res?.headed ?? nextHeaded);
      syncBrowserToolbar();
      updateBrowserStatusEl();
      toast(previewState.headed ? "已切换为独立可视化浏览器窗口" : "已切回内嵌实时镜像模式");
    } catch (err) {
      toast("切换窗口模式失败: " + String(err));
    } finally {
      btn.disabled = false;
      browserActionBusy = false;
    }
  });

