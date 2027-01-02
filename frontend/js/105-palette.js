// Personal Harness — Ctrl+K Command Palette
import { $, appState, esc, invoke, tauriDialog, toast } from "./00-core.js";
import { activeConv, exportConversation, makeConv, renderConversations, switchConversation } from "./30-conversations.js";
import { openContextTab } from "./95-context.js";
import { applyThemeChoice } from "./00-core.js";
import { openRightDock, refreshDockChanges } from "./20-preview-dock.js";
import { getPetPaletteActions } from "./97-local-pet.js";
import { ARCHON_THEMES, ARCHON_THEME_IDS } from "./98-archon-themes.js";

let paletteOpen = false;
let paletteIdx = 0;
let paletteItems = [];

function buildPaletteItems(query) {
  const q = String(query || "").trim().toLowerCase();
  const actions = [
    { group: "快捷操作", title: "新建对话", hint: "Ctrl+N", run: async () => { const c = makeConv(appState.workdir); appState.conversations.unshift(c); await switchConversation(c.id); renderConversations(); } },
    { group: "快捷操作", title: "打开上下文洞察", hint: "时间线 / 占用", run: () => openContextTab("overview") },
    { group: "快捷操作", title: "打开项目笔记 (Memory)", hint: "管理工作区与全局笔记", run: () => openContextTab("memory") },
    { group: "快捷操作", title: "压缩当前上下文 (/compact)", hint: "节省 Token", run: async () => {
      try {
        await invoke("compact_conversation", { maxContext: appState.maxContext || 262144 });
        toast("已完成上下文压缩");
      } catch (e) { toast("压缩失败: " + String(e)); }
    } },
    { group: "快捷操作", title: "导出当前对话为 Markdown (.md)", hint: "保存到下载目录", run: () => exportConversation("md") },
    { group: "快捷操作", title: "导出当前对话为 HTML (.html)", hint: "保存到下载目录", run: () => exportConversation("html") },
    { group: "快捷操作", title: "导出当前对话为 JSON (.json)", hint: "保存到下载目录", run: () => exportConversation("json") },
    { group: "快捷操作", title: "导出配置备份（不含密钥）", hint: "提示词 / 笔记 / 技能 / 代理 / MCP", run: async () => {
      const p = await invoke("export_config_bundle");
      toast(`已导出配置备份：${p.split(/[\\/]/).pop() || "backup.json"}`);
    } },
    { group: "快捷操作", title: "导入配置备份", hint: "恢复提示词、笔记、技能与代理", run: async () => {
      const picked = await tauriDialog?.open?.({ multiple: false, filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!picked || typeof picked !== "string") return;
      const r = await invoke("import_config_bundle", { path: picked });
      toast(`已恢复备份（笔记 ${r?.restored_notes ?? 0} · 技能 ${r?.restored_skills ?? 0} · 代理 ${r?.restored_agents ?? 0}）`);
    } },
    { group: "快捷操作", title: "刷新改动文件与快照", hint: "Diff / 撤销", run: () => { openRightDock("changes"); refreshDockChanges(); } },
    { group: "快捷操作", title: "打开设置", hint: "Ctrl+,", run: () => $("open-settings-btn")?.click() },
    { group: "快捷操作", title: "切换深色 / 浅色主题", hint: "外观", run: () => {
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      applyThemeChoice(next, true);
    } },
    ...ARCHON_THEME_IDS.map((id) => ({
      group: "生死时空理主题",
      title: `切换主题：${ARCHON_THEMES[id].name}`,
      hint: ARCHON_THEMES[id].modelAlias,
      run: () => {
        appState.settings.theme = id;
        applyThemeChoice(id, true);
      },
    })),
  ];

  const convs = (appState.conversations || []).slice(0, 20).map((c) => ({
    group: "历史对话",
    title: c.title || "未命名对话",
    hint: c.id === appState.activeConvId ? "当前" : (c.workdir ? c.workdir.split(/[\\/]/).pop() : ""),
    run: () => switchConversation(c.id),
  }));

  const all = [...actions, ...getPetPaletteActions(), ...convs];
  if (!q) return all;
  return all.filter((it) => `${it.title} ${it.group} ${it.hint}`.toLowerCase().includes(q));
}

function renderPaletteList() {
  const listEl = $("palette-list");
  if (!listEl) return;
  if (!paletteItems.length) {
    listEl.innerHTML = `<div class="muted" style="padding:18px;text-align:center;font-size:13px;">未找到匹配的指令或对话</div>`;
    return;
  }
  let lastGroup = "";
  const html = [];
  paletteItems.forEach((it, idx) => {
    if (it.group !== lastGroup) {
      lastGroup = it.group;
      html.push(`<div class="palette-group">${esc(it.group)}</div>`);
    }
    html.push(`<button type="button" class="palette-item${idx === paletteIdx ? " is-active" : ""}" data-pal-idx="${idx}">
      <span class="palette-item__title">${esc(it.title)}</span>
      <span class="palette-item__hint">${esc(it.hint || "")}</span>
    </button>`);
  });
  listEl.innerHTML = html.join("");
  listEl.querySelectorAll("[data-pal-idx]").forEach((btn) => {
    btn.addEventListener("mouseenter", () => {
      paletteIdx = Number(btn.dataset.palIdx);
      listEl.querySelectorAll(".palette-item").forEach((el, i) => el.classList.toggle("is-active", i === paletteIdx));
    });
    btn.addEventListener("click", () => runPaletteItem(Number(btn.dataset.palIdx)));
  });
  listEl.querySelector(".palette-item.is-active")?.scrollIntoView({ block: "nearest" });
}

async function runPaletteItem(idx) {
  const item = paletteItems[idx];
  if (!item) return;
  closePalette();
  try {
    await item.run();
  } catch (e) {
    toast("执行失败: " + String(e));
  }
}

export function openPalette() {
  const modal = $("palette-modal");
  const input = $("palette-input");
  if (!modal || !input) return;
  paletteOpen = true;
  modal.hidden = false;
  input.value = "";
  paletteIdx = 0;
  paletteItems = buildPaletteItems("");
  renderPaletteList();
  setTimeout(() => input.focus(), 10);
}

export function closePalette() {
  const modal = $("palette-modal");
  if (!modal) return;
  paletteOpen = false;
  modal.hidden = true;
}

export function initPalette() {
  const modal = $("palette-modal");
  const input = $("palette-input");
  if (!modal || !input) return;

  modal.querySelectorAll("[data-pal-close]").forEach((el) => el.addEventListener("click", closePalette));
  modal.addEventListener("click", (e) => { if (e.target === modal) closePalette(); });
  $("open-palette-btn")?.addEventListener("click", openPalette);

  input.addEventListener("input", () => {
    paletteIdx = 0;
    paletteItems = buildPaletteItems(input.value);
    renderPaletteList();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (paletteItems.length) paletteIdx = (paletteIdx + 1) % paletteItems.length;
      renderPaletteList();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (paletteItems.length) paletteIdx = (paletteIdx - 1 + paletteItems.length) % paletteItems.length;
      renderPaletteList();
    } else if (e.key === "Enter") {
      e.preventDefault();
      runPaletteItem(paletteIdx);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closePalette();
    }
  });

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (paletteOpen) closePalette();
      else openPalette();
    } else if (e.key === "Escape" && paletteOpen) {
      closePalette();
    }
  });

  // Wire topbar export button (quick dropdown menu)
  const expBtn = $("export-conv-btn");
  const expMenu = $("export-conv-menu");
  if (expBtn && expMenu) {
    expBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      expMenu.hidden = !expMenu.hidden;
    });
    expMenu.querySelectorAll("[data-export-fmt]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        expMenu.hidden = true;
        if (!activeConv()?.entries?.length) {
          toast("当前对话为空，暂无可导出内容");
          return;
        }
        await exportConversation(btn.dataset.exportFmt);
      });
    });
    document.addEventListener("click", () => { expMenu.hidden = true; });
  }
}
