// Personal Harness — Windows-style Workspace Folder Explorer (Split View + Single-click Folder Enter / File Preview)
import { $, appConfirm, appPrompt, appState, esc, invoke, patchState, stripWinPrefix, toast, uiIcon } from "./00-core.js";
import { buildCodePreviewEl } from "./10-highlight.js";
import { fmtBytes } from "./30-conversations.js";
import { revealPath } from "./50-configs-prompt.js";

const WS_VIEW_STORAGE = "ph.wsViewMode";
let wsViewMode = localStorage.getItem(WS_VIEW_STORAGE) === "grid" ? "grid" : "list";
let wsSelectedRel = "";
let wsLastEntries = [];

function wsFileKind(name, isDir) {
  if (isDir) return { cls: "ws-ico--dir", icon: "folder" };
  const ext = (String(name || "").split(".").pop() || "").toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) return { cls: "ws-ico--img", icon: "image" };
  if (["md", "txt", "rst", "log"].includes(ext)) return { cls: "ws-ico--doc", icon: "file" };
  if (["js", "mjs", "ts", "tsx", "jsx", "py", "rs", "cs", "go", "java", "ps1", "bat", "sh", "json", "toml", "yaml", "yml", "html", "css"].includes(ext)) return { cls: "ws-ico--code", icon: "code" };
  return { cls: "ws-ico--other", icon: "file" };
}

function wsIconSvg(kind) {
  if (kind.icon === "image") return `<svg class="ui-ico ui-ico--md ${kind.cls}" viewBox="0 0 24 24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke="currentColor"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.6"/><path d="m21 15-4.5-4.5L6 21"/></svg>`;
  if (kind.icon === "code") return `<svg class="ui-ico ui-ico--md ${kind.cls}" viewBox="0 0 24 24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke="currentColor"><path d="m8 9-4 3 4 3M16 9l4 3-4 3M14 5l-4 14"/></svg>`;
  return `<span class="${kind.cls}">${uiIcon(kind.icon, "")}</span>`;
}

function setWsViewMode(mode) {
  wsViewMode = mode === "grid" ? "grid" : "list";
  try { localStorage.setItem(WS_VIEW_STORAGE, wsViewMode); } catch {}
  $("ws-view-list-btn")?.classList.toggle("is-active", wsViewMode === "list");
  $("ws-view-grid-btn")?.classList.toggle("is-active", wsViewMode === "grid");
  renderWsEntries(wsLastEntries);
}

function closeWsCtxMenu() {
  const m = $("ws-ctx-menu");
  if (m) m.hidden = true;
}

function showWsCtxMenu(e, ent) {
  const m = $("ws-ctx-menu");
  if (!m) return;
  e.preventDefault();
  m.innerHTML = `
    <button type="button" data-cm="open">${ent.is_dir ? "打开文件夹" : "预览文件"}</button>
    <button type="button" data-cm="reveal">在资源管理器中定位</button>
    <button type="button" data-cm="rename">重命名</button>
    <button type="button" data-cm="move">移动到…</button>
    <button type="button" class="is-danger" data-cm="delete">移入回收站</button>`;
  m.hidden = false;
  const x = Math.min(window.innerWidth - 180, e.clientX);
  const y = Math.min(window.innerHeight - 190, e.clientY);
  m.style.left = `${Math.max(8, x)}px`;
  m.style.top = `${Math.max(8, y)}px`;
  m.querySelector('[data-cm="open"]').addEventListener("click", () => {
    closeWsCtxMenu();
    if (ent.is_dir) loadWorkspaceFiles(ent.rel_path);
    else openWorkspaceFilePreview(ent);
  });
  m.querySelector('[data-cm="reveal"]').addEventListener("click", () => { closeWsCtxMenu(); revealPath(ent.abs_path); });
  m.querySelector('[data-cm="rename"]').addEventListener("click", () => { closeWsCtxMenu(); handleRename(ent); });
  m.querySelector('[data-cm="move"]').addEventListener("click", () => { closeWsCtxMenu(); handleMove(ent); });
  m.querySelector('[data-cm="delete"]').addEventListener("click", () => { closeWsCtxMenu(); handleDelete(ent); });
}

document.addEventListener("click", closeWsCtxMenu);

async function handleRename(ent) {
  const nextName = await appPrompt({
    title: "重命名",
    msg: `请输入 "${ent.name}" 的新名称：`,
    defaultValue: ent.name,
    okText: "重命名",
  });
  if (!nextName || nextName.trim() === ent.name) return;
  try {
    await invoke("ws_rename_entry", { oldRel: ent.rel_path, newName: nextName.trim() });
    await loadWorkspaceFiles(appState.wsSubPath);
  } catch (err) { toast(String(err)); }
}

async function handleMove(ent) {
  const dest = await appPrompt({
    title: "移动条目",
    msg: `将 "${ent.name}" 移动到工作区相对目录（根目录填 . ，或如 src/utils）：`,
    defaultValue: ".",
    okText: "移动",
  });
  if (dest === null) return;
  try {
    await invoke("ws_move_entry", { srcRel: ent.rel_path, destDirRel: dest.trim() || "." });
    await loadWorkspaceFiles(appState.wsSubPath);
  } catch (err) { toast(String(err)); }
}

async function handleDelete(ent) {
  const confirmed = await appConfirm({
    title: "确认删除",
    msg: `确定要将 "${ent.name}" 移入回收站吗？${ent.is_dir ? "（文件夹内所有内容将一并移入回收站）" : ""}`,
    okText: "移入回收站",
    danger: true,
  });
  if (!confirmed) return;
  try {
    await invoke("ws_delete_entry", { relPath: ent.rel_path });
    if (wsSelectedRel === ent.rel_path) wsSelectedRel = "";
    await loadWorkspaceFiles(appState.wsSubPath);
  } catch (err) { toast(String(err)); }
}

export function renderWsBreadcrumbs(relPath) {
  const box = $("ws-breadcrumbs");
  if (!box) return;
  const parts = !relPath || relPath === "." ? [] : relPath.split("/").filter(Boolean);
  const crumbs = [`<button class="ws-crumb" type="button" data-cpath=".">工作区根目录</button>`];
  let acc = "";
  parts.forEach((p) => {
    acc = acc ? `${acc}/${p}` : p;
    crumbs.push(`<span class="muted">/</span><button class="ws-crumb" type="button" data-cpath="${esc(acc)}">${esc(p)}</button>`);
  });
  box.innerHTML = crumbs.join("");
  box.querySelectorAll(".ws-crumb").forEach((btn) => {
    btn.addEventListener("click", () => loadWorkspaceFiles(btn.dataset.cpath || "."));
    btn.addEventListener("dragover", (e) => { e.preventDefault(); btn.style.outline = "1px solid var(--st-accent)"; });
    btn.addEventListener("dragleave", () => { btn.style.outline = ""; });
    btn.addEventListener("drop", async (e) => {
      e.preventDefault();
      btn.style.outline = "";
      const srcRel = e.dataTransfer?.getData("text/ph-rel");
      if (!srcRel) return;
      try {
        await invoke("ws_move_entry", { srcRel, destDirRel: btn.dataset.cpath || "." });
        await loadWorkspaceFiles(appState.wsSubPath);
      } catch (err) {
        toast(String(err));
      }
    });
  });
}

export async function openWorkspaceFilePreview(ent) {
  wsSelectedRel = ent.rel_path;
  document.querySelectorAll("#ws-file-list .ws-entry-row").forEach((row) => {
    row.classList.toggle("is-active", row.dataset.relPath === wsSelectedRel);
  });
  try {
    const res = await invoke("read_preview_file", { relPath: ent.rel_path });
    if ($("ws-preview-empty")) $("ws-preview-empty").hidden = true;
    $("ws-file-preview").hidden = false;
    $("ws-preview-title").textContent = ent.name;
    $("ws-preview-path").textContent = stripWinPrefix(res.abs_path || ent.abs_path);
    const body = $("ws-preview-body");
    body.innerHTML = "";
    if (res.kind === "image" && res.data_url) {
      const img = document.createElement("img");
      img.className = "preview-frame-img";
      img.src = res.data_url;
      body.append(img);
    } else if (res.kind === "binary") {
      body.innerHTML = `<div class="muted" style="padding:8px 0;">二进制文件 (${esc(res.ext || "bin")}) · ${(Number(res.size || 0) / 1024).toFixed(1)} KB</div><button class="st-btn st-btn--sm st-btn--primary" type="button" id="ws-open-ext-btn">用系统默认程序打开</button>`;
      body.querySelector("#ws-open-ext-btn").addEventListener("click", () => {
        invoke("open_file_external", { path: res.abs_path || ent.abs_path }).catch((err) => toast(String(err)));
      });
    } else {
      const targetPath = stripWinPrefix(res.abs_path || ent.abs_path || "");
      body.append(buildCodePreviewEl(res.content ?? "", res.ext || ent.name, {
        editable: Boolean(targetPath),
        truncated: Boolean(res.truncated),
        confirmDiscard: () => appConfirm({ title: "放弃未保存的更改？", msg: "当前文件有未保存的修改，确定返回预览吗？", okText: "放弃更改", cancelText: "继续编辑" }),
        onSave: async (nextContent) => {
          try {
            await invoke("save_preview_file", { path: targetPath, content: nextContent });
            toast(`已保存：${ent.name}`);
          } catch (err) {
            toast("保存失败: " + String(err));
            throw err;
          }
        },
      }));
    }
  } catch (err) {
    toast("无法预览文件: " + err);
  }
}

function renderWsEntries(entries) {
  const el = $("ws-file-list");
  if (!el) return;
  el.classList.toggle("is-grid", wsViewMode === "grid");
  el.innerHTML = "";
  if (!entries.length) {
    el.innerHTML = `<div class="muted" style="padding:18px 8px;">当前文件夹为空，可点击上方“+ 新建文件夹”或“+ 新建文件”。</div>`;
    return;
  }
  for (const ent of entries) {
    const kind = wsFileKind(ent.name, ent.is_dir);
    const row = document.createElement("div");
    row.className = `ws-entry-row${ent.rel_path === wsSelectedRel ? " is-active" : ""}`;
    row.dataset.relPath = ent.rel_path;
    row.draggable = true;
    row.title = ent.abs_path || ent.name;
    row.innerHTML = `
      <div class="ws-entry-main ${ent.is_dir ? "ws-entry-main--dir" : ""}">
        <span class="ws-entry-ico">${wsIconSvg(kind)}</span>
        <span class="ws-entry-name">${esc(ent.name)}</span>
      </div>
      <div class="ws-entry-right">
        <div class="ws-entry-ops">
          <button type="button" class="ws-ico-btn" data-op="reveal" title="在资源管理器中定位">↗</button>
          <button type="button" class="ws-ico-btn" data-op="rename" title="重命名">✎</button>
          <button type="button" class="ws-ico-btn" data-op="move" title="移动">⇄</button>
          <button type="button" class="ws-ico-btn ws-ico-btn--danger" data-op="delete" title="移入回收站">×</button>
        </div>
        <span class="ws-entry-size">${ent.is_dir ? "文件夹" : esc(fmtBytes(ent.size))}</span>
      </div>`;

    row.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/ph-rel", ent.rel_path);
    });
    if (ent.is_dir) {
      row.addEventListener("dragover", (e) => { e.preventDefault(); row.classList.add("is-drop-target"); });
      row.addEventListener("dragleave", () => row.classList.remove("is-drop-target"));
      row.addEventListener("drop", async (e) => {
        e.preventDefault();
        row.classList.remove("is-drop-target");
        const srcRel = e.dataTransfer?.getData("text/ph-rel");
        if (!srcRel || srcRel === ent.rel_path) return;
        try {
          await invoke("ws_move_entry", { srcRel, destDirRel: ent.rel_path });
          await loadWorkspaceFiles(appState.wsSubPath);
        } catch (err) { toast(String(err)); }
      });
    }

    // Whole row single-click: folders enter, files preview in right split pane
    row.addEventListener("click", (e) => {
      if (e.target.closest(".ws-entry-ops")) return;
      if (ent.is_dir) loadWorkspaceFiles(ent.rel_path);
      else openWorkspaceFilePreview(ent);
    });
    row.addEventListener("contextmenu", (e) => showWsCtxMenu(e, ent));
    row.querySelector('[data-op="reveal"]').addEventListener("click", (e) => { e.stopPropagation(); revealPath(ent.abs_path); });
    row.querySelector('[data-op="rename"]').addEventListener("click", (e) => { e.stopPropagation(); handleRename(ent); });
    row.querySelector('[data-op="move"]').addEventListener("click", (e) => { e.stopPropagation(); handleMove(ent); });
    row.querySelector('[data-op="delete"]').addEventListener("click", (e) => { e.stopPropagation(); handleDelete(ent); });
    el.append(row);
  }
}

export async function loadWorkspaceFiles(relPath = ".") {
  patchState({ wsSubPath: relPath || "." });
  renderWsBreadcrumbs(appState.wsSubPath);
  $("ws-up-btn").hidden = appState.wsSubPath === ".";
  $("ws-file-preview").hidden = true;
  if ($("ws-preview-empty")) $("ws-preview-empty").hidden = false;
  wsSelectedRel = "";
  const el = $("ws-file-list");
  try {
    const res = await invoke("list_workspace_entries", { relPath: appState.wsSubPath });
    wsLastEntries = res.entries || [];
    $("ws-view-list-btn")?.classList.toggle("is-active", wsViewMode === "list");
    $("ws-view-grid-btn")?.classList.toggle("is-active", wsViewMode === "grid");
    renderWsEntries(wsLastEntries);
  } catch (e) {
    wsLastEntries = [];
    el.innerHTML = `<div class="muted">${esc(String(e))}</div>`;
  }
}

$("ws-view-list-btn")?.addEventListener("click", () => setWsViewMode("list"));
$("ws-view-grid-btn")?.addEventListener("click", () => setWsViewMode("grid"));

$("ws-new-folder-btn")?.addEventListener("click", async () => {
  const name = await appPrompt({ title: "新建文件夹", msg: "请输入新建文件夹名称：", okText: "创建" });
  if (!name || !name.trim()) return;
  const base = appState.wsSubPath === "." ? "" : appState.wsSubPath + "/";
  try {
    await invoke("ws_create_folder", { relPath: base + name.trim() });
    await loadWorkspaceFiles(appState.wsSubPath);
  } catch (err) { toast(String(err)); }
});

$("ws-new-file-btn")?.addEventListener("click", async () => {
  const name = await appPrompt({ title: "新建文件", msg: "请输入新建文件名（例如 notes.md）：", okText: "创建" });
  if (!name || !name.trim()) return;
  const base = appState.wsSubPath === "." ? "" : appState.wsSubPath + "/";
  try {
    await invoke("ws_create_file", { relPath: base + name.trim(), content: "" });
    await loadWorkspaceFiles(appState.wsSubPath);
  } catch (err) { toast(String(err)); }
});

$("ws-up-btn")?.addEventListener("click", () => {
  const parts = (appState.wsSubPath || ".").split("/").filter(Boolean);
  parts.pop();
  loadWorkspaceFiles(parts.length ? parts.join("/") : ".");
});
