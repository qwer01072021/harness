// Personal Harness — workspace folder explorer
import { $, appConfirm, appPrompt, appState, esc, invoke, patchState, stripWinPrefix, toast, uiIcon } from "./00-core.js";
import { buildCodePreviewEl } from "./10-highlight.js";
import { fmtBytes } from "./30-conversations.js";
import { revealPath } from "./50-configs-prompt.js";

  // ---- Workspace Folder Explorer (Create / Rename / Move / Delete / Drag-Drop) ----
  export function renderWsBreadcrumbs(relPath) {
    const box = $("ws-breadcrumbs");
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
    try {
      const res = await invoke("read_preview_file", { relPath: ent.rel_path });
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

  export async function loadWorkspaceFiles(relPath = ".") {
    patchState({ wsSubPath: relPath || "." });
    renderWsBreadcrumbs(appState.wsSubPath);
    $("ws-up-btn").hidden = appState.wsSubPath === ".";
    $("ws-file-preview").hidden = true;
    const el = $("ws-file-list");
    try {
      const res = await invoke("list_workspace_entries", { relPath: appState.wsSubPath });
      const entries = res.entries || [];
      el.innerHTML = "";
      if (!entries.length) {
        el.innerHTML = `<div class="muted">当前文件夹为空，可点击上方“+ 新建文件夹”或“+ 新建文件”。</div>`;
        return;
      }
      for (const ent of entries) {
        const row = document.createElement("div");
        row.className = "ws-entry-row";
        row.draggable = true;
        row.innerHTML = `
          <button type="button" class="ws-entry-main ${ent.is_dir ? "ws-entry-main--dir" : ""}">
            <span>${uiIcon(ent.is_dir ? "folder" : "file", ent.is_dir ? "" : "ui-ico--muted")}</span>
            <span class="ws-entry-name" title="${esc(ent.abs_path)}">${esc(ent.name)}</span>
          </button>
          <span class="ws-entry-size">${ent.is_dir ? "文件夹" : esc(fmtBytes(ent.size))}</span>
          <div class="ws-entry-ops">
            <button type="button" class="ws-op-btn" data-op="reveal">定位</button>
            <button type="button" class="ws-op-btn" data-op="rename">重命名</button>
            <button type="button" class="ws-op-btn" data-op="move">移动</button>
            <button type="button" class="ws-op-btn ws-op-btn--danger" data-op="delete">删除</button>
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
            } catch (err) {
              toast(String(err));
            }
          });
        }

        row.querySelector(".ws-entry-main").addEventListener("click", () => {
          if (ent.is_dir) loadWorkspaceFiles(ent.rel_path);
          else openWorkspaceFilePreview(ent);
        });
        row.querySelector('[data-op="reveal"]').addEventListener("click", () => revealPath(ent.abs_path));
        row.querySelector('[data-op="rename"]').addEventListener("click", async () => {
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
        });
        row.querySelector('[data-op="move"]').addEventListener("click", async () => {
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
        });
        row.querySelector('[data-op="delete"]').addEventListener("click", async () => {
          const confirmed = await appConfirm({
            title: "确认删除",
            msg: `确定要将 "${ent.name}" 移入回收站吗？${ent.is_dir ? "（文件夹内所有内容将一并移入回收站）" : ""}`,
            okText: "移入回收站",
            danger: true,
          });
          if (!confirmed) return;
          try {
            await invoke("ws_delete_entry", { relPath: ent.rel_path });
            await loadWorkspaceFiles(appState.wsSubPath);
          } catch (err) { toast(String(err)); }
        });
        el.append(row);
      }
    } catch (e) {
      el.innerHTML = `<div class="muted">${esc(String(e))}</div>`;
    }
  }

  $("ws-new-folder-btn").addEventListener("click", async () => {
    const name = await appPrompt({ title: "新建文件夹", msg: "请输入新建文件夹名称：", okText: "创建" });
    if (!name || !name.trim()) return;
    const base = appState.wsSubPath === "." ? "" : appState.wsSubPath + "/";
    try {
      await invoke("ws_create_folder", { relPath: base + name.trim() });
      await loadWorkspaceFiles(appState.wsSubPath);
    } catch (err) { toast(String(err)); }
  });

  $("ws-new-file-btn").addEventListener("click", async () => {
    const name = await appPrompt({ title: "新建文件", msg: "请输入新建文件名（例如 notes.md）：", okText: "创建" });
    if (!name || !name.trim()) return;
    const base = appState.wsSubPath === "." ? "" : appState.wsSubPath + "/";
    try {
      await invoke("ws_create_file", { relPath: base + name.trim(), content: "" });
      await loadWorkspaceFiles(appState.wsSubPath);
    } catch (err) { toast(String(err)); }
  });

  $("ws-up-btn").addEventListener("click", () => {
    const parts = (appState.wsSubPath || ".").split("/").filter(Boolean);
    parts.pop();
    loadWorkspaceFiles(parts.length ? parts.join("/") : ".");
  });

  // Live telemetry is rendered at most once per second so the chat header/footer
  // speed readouts share the same 1 Hz cadence as the monitor dashboard.
