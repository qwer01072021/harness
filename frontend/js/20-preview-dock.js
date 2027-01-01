// Personal Harness — preview drawer, right utility dock, side chat
import { $, appConfirm, appPrompt, appState, esc, fmtTokens, invoke, patchState, runRefresh, stripWinPrefix, toast, uiIcon } from "./00-core.js";
import { buildCodePreviewEl } from "./10-highlight.js";
import { parseUnifiedDiff } from "./05-pure-helpers.js";
import { clampPaneWidths } from "./110-init.js";
import { activeConv, exportConversation, fmtBytes } from "./30-conversations.js";
import { revealPath } from "./50-configs-prompt.js";
import { runCompactCommand, switchTab } from "./40-nav-composer.js";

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
    diffText: null,
    diffSnapshotId: "",
    diffAdded: 0,
    diffRemoved: 0,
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
    if (previewState.diffText !== null) {
      const wrap = document.createElement("div");
      wrap.className = "diff-viewer";
      const rows = parseUnifiedDiff(previewState.diffText);
      const toolbar = document.createElement("div");
      toolbar.className = "diff-viewer__bar";
      toolbar.innerHTML = `
        <span class="diff-viewer__stats">
          <span class="diff-add">+${previewState.diffAdded || 0}</span>
          <span class="diff-del">-${previewState.diffRemoved || 0}</span>
        </span>
        <span class="row-gap">
          ${previewState.absPath ? `<button class="st-btn st-btn--xs" type="button" id="dv-open-file">打开文件</button>` : ""}
          ${previewState.diffSnapshotId ? `<button class="st-btn st-btn--xs st-btn--danger" type="button" id="dv-undo-snap">撤销改动</button>` : ""}
        </span>`;
      toolbar.querySelector("#dv-open-file")?.addEventListener("click", async () => {
        try {
          const p = isAbsPath(previewState.absPath)
            ? await invoke("read_preview_file_abs", { path: previewState.absPath })
            : await invoke("read_preview_file", { relPath: previewState.absPath });
          openPreviewDrawer({
            title: previewState.title.replace(/^Diff · /, ""),
            url: stripWinPrefix(p.abs_path || previewState.absPath),
            absPath: p.abs_path || previewState.absPath,
            image: p.kind === "image" ? p.data_url : null,
            html: p.kind === "html" || p.kind === "svg" ? p.content : null,
            text: p.kind === "text" ? p.content : null,
            binary: p.kind === "binary",
            truncated: Boolean(p.truncated),
          });
        } catch (err) { toast("打开文件失败：" + String(err)); }
      });
      toolbar.querySelector("#dv-undo-snap")?.addEventListener("click", async () => {
        const ok = await appConfirm({ title: "撤销此文件改动？", msg: `将恢复 ${previewState.title.replace(/^Diff · /, "")} 到修改前的快照状态。`, okText: "确认撤销", cancelText: "取消" });
        if (!ok) return;
        try {
          await invoke("undo_file_snapshot", { id: previewState.diffSnapshotId });
          toast("已撤销文件改动");
          previewState.diffSnapshotId = "";
          previewState.diffText = "";
          await refreshDockChanges();
          renderPreviewDrawerBody();
        } catch (err) { toast("撤销失败：" + String(err)); }
      });
      wrap.append(toolbar);
      if (!rows.length) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.style.padding = "20px 14px";
        empty.textContent = "当前没有可显示的逐行差异（可能文件内容已一致或为二进制文件）。";
        wrap.append(empty);
      } else {
        const table = document.createElement("div");
        table.className = "diff-viewer__lines";
        table.innerHTML = rows.map((r) => {
          const sign = r.kind === "add" ? "+" : r.kind === "del" ? "-" : r.kind === "hunk" ? "@@" : " ";
          return `<div class="diff-line diff-line--${r.kind}">
            <span class="diff-line__ln">${r.oldLn === "" ? "" : r.oldLn}</span>
            <span class="diff-line__ln">${r.newLn === "" ? "" : r.newLn}</span>
            <span class="diff-line__sign">${r.kind === "hunk" ? "" : sign}</span>
            <span class="diff-line__code">${esc(r.text)}</span>
          </div>`;
        }).join("");
        wrap.append(table);
      }
      body.append(wrap);
      return;
    }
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
    hub: "快捷面板",
    context: "环境与上下文",
    terminal: "PowerShell 终端",
    changes: "工作区更改",
    preview: "实时预览",
    files: "工作区文件",
    sidechat: "侧聊",
  };

  export function updateDockTabHighlight() {
    const visible = !$("preview-drawer").hidden;
    const toggleBtn = $("right-dock-toggle-btn");
    if (toggleBtn) {
      toggleBtn.classList.toggle("is-active", visible);
      toggleBtn.title = visible ? "收起右侧边栏" : "打开右侧边栏";
    }
    document.querySelectorAll(".dock-icon-btn[data-dock]").forEach((btn) => {
      btn.classList.toggle("is-active", visible && btn.dataset.dock === appState.activeDockTab);
    });
  }

  export async function refreshDockHub() {
    // Context percentage badge
    try {
      const d = await invoke("get_context_breakdown", { maxContext: appState.maxContext || 262144 });
      const used = Number(d.total_used || 0);
      const maxC = Number(d.max_context || 262144);
      const pct = maxC > 0 ? Math.min(100, Math.round((used / maxC) * 100)) : 0;
      const ctxEl = $("hub-ctx-pct");
      if (ctxEl) ctxEl.textContent = `${pct}%`;
    } catch {
      const ctxEl = $("hub-ctx-pct");
      if (ctxEl) ctxEl.textContent = "-";
    }
    // Workspace changes count badge
    try {
      const res = await invoke("get_workspace_changes");
      const cnt = Array.isArray(res?.files) ? res.files.length : 0;
      const chgEl = $("hub-changes-cnt");
      if (chgEl) chgEl.textContent = String(cnt);
    } catch {
      const chgEl = $("hub-changes-cnt");
      if (chgEl) chgEl.textContent = "0";
    }
    // Current conversation artifacts
    const sec = $("hub-artifacts-sec");
    const listEl = $("hub-artifacts-list");
    const cntEl = $("hub-artifacts-cnt");
    if (sec && listEl && cntEl) {
      const conv = activeConv();
      const artifacts = [];
      const seen = new Set();
      for (const ent of conv?.entries || []) {
        if (!Array.isArray(ent.previews)) continue;
        for (const p of ent.previews) {
          const key = p.absPath || p.url || p.title || "";
          if (!key || seen.has(key)) continue;
          seen.add(key);
          artifacts.push(p);
        }
      }
      if (!artifacts.length) {
        sec.hidden = true;
        listEl.innerHTML = "";
        cntEl.textContent = "0";
      } else {
        sec.hidden = false;
        cntEl.textContent = String(artifacts.length);
        listEl.innerHTML = "";
        for (const p of artifacts.slice(-8).reverse()) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "hub-item";
          btn.innerHTML = `
            <span class="hub-item__ico">${uiIcon("file")}</span>
            <span class="hub-item__label" title="${esc(p.url || p.title || "")}">${esc(p.title || "产物")}</span>`;
          btn.addEventListener("click", () => openPreviewDrawer(p));
          listEl.append(btn);
        }
      }
    }
  }

  export async function refreshDockContext() {
    try {
      const d = await invoke("get_context_breakdown", { maxContext: appState.maxContext || 262144 });
      $("dock-env-workdir").textContent = stripWinPrefix(d.workdir || appState.workdir || "-");
      const used = Number(d.total_used || 0);
      const maxC = Math.max(1, Number(d.max_context || 262144));
      const pct = Math.min(100, Math.round((used / maxC) * 100));
      const aligned = Number(d.reported_prompt_tokens || 0) > 0;
      const pctLabel = `${pct}%`;
      $("dock-ctx-nums").textContent = `已使用 ${pctLabel} · ${fmtTokens(used)} / ${fmtTokens(maxC)}`;
      $("dock-ctx-nums").title = aligned
        ? `总计已按引擎实测 prompt_tokens (${fmtTokens(d.reported_prompt_tokens)}) 对齐；本地各分项估算合计 ${fmtTokens(d.estimated_used_tokens || 0)}`
        : "当前尚未收到引擎实测 prompt_tokens，全部为本地估算值";
      $("dock-ctx-tools-cnt").textContent = `${d.enabled_tools_count ?? 0} 个`;
      $("dock-ctx-skills-cnt").textContent = `${d.skills_count ?? 0} 个`;

      const compactPct = Number(d.compact_threshold_pct || 80);
      const reserveLabel = `自动压缩预留 (${Math.max(0, 100 - compactPct)}%)`;
      const buckets = [
        { name: "系统提示词", val: Number(d.system_tokens || 0), color: "#f59e0b" },
        { name: "注入上下文", val: Number(d.injected_tokens || 0), color: "#0ea5e9", hideIfZero: true },
        { name: "工具定义", val: Number(d.tool_tokens || 0), color: "#3b82f6" },
        { name: "对话消息", val: Number(d.history_tokens || 0), color: "#10b981" },
        { name: "思维链/推理", val: Number(d.reasoning_tokens || 0), color: "#ec4899", hideIfZero: true },
        { name: "压缩摘要", val: Number(d.summary_tokens || 0), color: "#8b5cf6" },
        { name: "分词/模板差异", val: Number(d.unaccounted_tokens || 0), color: "#94a3b8", hideIfZero: true },
        { name: reserveLabel, val: Number(d.compact_reserve || 0), color: "#64748b" },
        { name: "剩余可用 (压缩前)", val: Number(d.free_space || 0), color: "rgba(148,163,184,0.28)" },
      ].filter((b) => !(b.hideIfZero && b.val <= 0));
      $("dock-ctx-bar").innerHTML = buckets
        .filter((b) => b.val > 0)
        .map((b) => `<div class="ctx-seg" style="width:${((b.val / maxC) * 100).toFixed(2)}%;background:${b.color};" title="${esc(b.name)}: ${fmtTokens(b.val)} (${((b.val / maxC) * 100).toFixed(1)}%)"></div>`)
        .join("");
      $("dock-ctx-legend").innerHTML = buckets
        .map((b) => {
          const bp = ((b.val / maxC) * 100).toFixed(1);
          return `<div class="ctx-legend-row"><span class="ctx-dot" style="background:${b.color};"></span><span class="ctx-legend-row__name">${esc(b.name)}</span><span class="ctx-legend-row__val">${fmtTokens(b.val)}</span><span class="ctx-legend-row__pct">${bp}%</span></div>`;
        })
        .join("");
    } catch (e) {}
  }

  export async function refreshDockChanges() {
    try {
      const [res, snapRes] = await Promise.all([
        invoke("get_workspace_changes"),
        invoke("list_file_snapshots").catch(() => ({ snapshots: [] })),
      ]);
      const files = res.files || [];
      const snaps = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : [];
      const snapByRel = new Map();
      const snapByAbs = new Map();
      for (const s of snaps) {
        const relKey = String(s.rel_path || "").replace(/\\/g, "/").toLowerCase();
        const absKey = String(s.abs_path || "").toLowerCase();
        if (relKey && !snapByRel.has(relKey)) snapByRel.set(relKey, s);
        if (absKey && !snapByAbs.has(absKey)) snapByAbs.set(absKey, s);
      }

      const undoableCount = snaps.filter((s) => s.can_undo).length;
      $("dock-changes-summary").innerHTML = files.length
        ? `${res.is_git ? "Git 仓库 + 本会话" : "本会话修改"} · 共 ${files.length} 个文件${undoableCount ? ` · <button class="st-btn st-btn--xs" type="button" id="dock-undo-latest-btn">撤销最近</button>` : ""}`
        : (undoableCount ? `可撤销快照 ${undoableCount} 条 · <button class="st-btn st-btn--xs" type="button" id="dock-undo-latest-btn">撤销最近</button>` : "当前工作区暂无未提交或本会话修改的文件");
      $("dock-undo-latest-btn")?.addEventListener("click", async () => {
        const latest = snaps.find((s) => s.can_undo);
        if (!latest) return;
        const ok = await appConfirm({ title: "撤销最近一次文件改动？", msg: `将恢复 ${latest.rel_path}（${latest.op}）至改动前状态。`, okText: "确认撤销", cancelText: "取消" });
        if (!ok) return;
        try {
          await invoke("undo_file_snapshot", { id: latest.id });
          toast(`已撤销：${latest.rel_path}`);
          refreshDockChanges();
        } catch (err) { toast("撤销失败：" + String(err)); }
      });

      const wrap = $("dock-changes-list");
      wrap.innerHTML = "";
      for (const f of files) {
        const row = document.createElement("div");
        row.className = "dock-item-row";
        const snap = snapByRel.get(String(f.rel_path || "").replace(/\\/g, "/").toLowerCase())
          || snapByAbs.get(String(f.abs_path || "").toLowerCase())
          || null;
        const diffTxt = (f.added || f.removed)
          ? `<span class="diff-add">+${f.added}</span> <span class="diff-del">-${f.removed}</span>`
          : `<span class="muted">${esc(f.status || "M")}</span>`;
        row.innerHTML = `<span class="dock-item-row__name" title="${esc(f.abs_path)}">${esc(f.rel_path)}</span><span class="row-gap" style="gap:4px;"><span>${diffTxt}</span><button class="st-btn st-btn--xs" type="button" data-dock-diff title="查看逐行 Diff">Diff</button>${snap?.can_undo ? `<button class="st-btn st-btn--xs" type="button" data-dock-undo title="撤销此文件改动">撤销</button>` : ""}<button class="st-btn st-btn--xs" type="button" data-dock-reveal title="在资源管理器中定位">定位</button></span>`;
        row.querySelector("[data-dock-diff]")?.addEventListener("click", async (e) => {
          e.stopPropagation();
          try {
            const d = snap
              ? await invoke("get_file_snapshot_diff", { id: snap.id })
              : await invoke("get_git_file_diff", { relPath: f.rel_path });
            openPreviewDrawer({
              title: `Diff · ${f.rel_path.split(/[\\/]/).pop() || f.rel_path}`,
              url: stripWinPrefix(f.abs_path || f.rel_path),
              absPath: f.abs_path || "",
              diffText: d?.diff ?? "",
              diffSnapshotId: snap?.can_undo ? snap.id : "",
              diffAdded: d?.added ?? f.added ?? 0,
              diffRemoved: d?.removed ?? f.removed ?? 0,
            });
          } catch (err) { toast("无法读取 Diff：" + String(err)); }
        });
        row.querySelector("[data-dock-undo]")?.addEventListener("click", async (e) => {
          e.stopPropagation();
          if (!snap) return;
          const ok = await appConfirm({ title: "撤销此文件改动？", msg: `将恢复 ${f.rel_path} 至修改前快照状态。`, okText: "确认撤销", cancelText: "取消" });
          if (!ok) return;
          try {
            await invoke("undo_file_snapshot", { id: snap.id });
            toast(`已撤销：${f.rel_path}`);
            refreshDockChanges();
          } catch (err) { toast("撤销失败：" + String(err)); }
        });
        row.querySelector("[data-dock-reveal]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          revealPath(f.abs_path || f.rel_path);
        });
        row.addEventListener("click", async () => {
          try {
            const targetP = f.abs_path || f.rel_path;
            const p = isAbsPath(targetP)
              ? await invoke("read_preview_file_abs", { path: targetP })
              : await invoke("read_preview_file", { relPath: targetP });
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
              const targetP = ent.abs_path || ent.rel_path;
              const p = isAbsPath(targetP)
                ? await invoke("read_preview_file_abs", { path: targetP })
                : await invoke("read_preview_file", { relPath: targetP });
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
    if (appState.activeTab !== "chat") switchTab("chat");
    patchState({ activeDockTab: tabName });
    $("preview-drawer").hidden = false;
    $("preview-resizer").hidden = false;
    clampPaneWidths();
    $("preview-drawer-title").textContent = DOCK_TITLES[tabName] || "快捷面板";
    ["hub", "context", "terminal", "changes", "preview", "files", "sidechat"].forEach((t) => {
      const el = $(`dock-pane-${t}`);
      if (el) el.hidden = t !== tabName;
    });
    const backBtn = $("dock-back-btn");
    if (backBtn) backBtn.hidden = tabName === "hub";
    const isPrev = tabName === "preview";
    $("preview-mode-btn").hidden = !(isPrev && previewState.html);
    $("preview-ext-btn").hidden = !(isPrev && previewState.absPath);
    $("preview-reveal-btn").hidden = !(isPrev && previewState.absPath);
    $("dock-refresh-btn").hidden = tabName === "hub" || tabName === "sidechat" || tabName === "terminal";
    updateDockTabHighlight();

    if (tabName === "hub") await refreshDockHub();
    else if (tabName === "context") await refreshDockContext();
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
      diffText: opts.diffText !== undefined ? opts.diffText : null,
      diffSnapshotId: opts.diffSnapshotId || "",
      diffAdded: Number(opts.diffAdded || 0),
      diffRemoved: Number(opts.diffRemoved || 0),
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

  $("right-dock-toggle-btn")?.addEventListener("click", () => {
    if (appState.activeTab === "chat" && !$("preview-drawer").hidden) closePreviewDrawer();
    else openRightDock("hub");
  });
  $("dock-back-btn")?.addEventListener("click", () => openRightDock("hub"));
  $("hub-export-toggle")?.addEventListener("click", () => {
    const row = $("hub-export-row");
    if (row) row.hidden = !row.hidden;
  });
  document.querySelectorAll("[data-hub-export]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await exportConversation(btn.dataset.hubExport);
    });
  });
  document.querySelectorAll("[data-dock-launch]").forEach((btn) => {
    btn.addEventListener("click", () => openRightDock(btn.dataset.dockLaunch));
  });
  document.querySelectorAll('[data-dock-action="open-workspace"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      closePreviewDrawer();
      switchTab("workspace");
    });
  });
  document.querySelectorAll(".dock-icon-btn[data-dock]").forEach((btn) => {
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

