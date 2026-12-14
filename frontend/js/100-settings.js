// Strata Desktop Lite — settings modal
import { $, STORAGE_CONVS, appConfirm, appState, applyThemeChoice, esc, fmtTokens, invoke, patchState, playDoneChime, toast } from "./00-core.js";
import { applyWorkspaceLayout, createNewConversation } from "./90-chat-serving.js";
import { closeAllPopovers, renderSlashHighlight, slashCursor, switchTab } from "./40-nav-composer.js";
import { fillPromptPanel, loadHarness, revealPath } from "./50-configs-prompt.js";
import { openSelectedConfigFile } from "./85-model-config.js";
import { renderPlugins } from "./60-plugins-mcp.js";

  // ---- Strata-Style Settings Modal ----
  export function applyAppearanceSettings(cfg) {
    patchState({ settings: { ...appState.settings, ...cfg } });
    document.documentElement.style.setProperty("--st-reading-size", `${cfg.reading_font_size || 14}px`);
    const widthMap = { comfortable: "760px", wide: "980px", full: "100%" };
    document.documentElement.style.setProperty("--st-reply-max", widthMap[cfg.reply_width] || "840px");
    document.documentElement.dataset.density = cfg.density || "comfortable";
    document.body.style.zoom = `${cfg.ui_scale || 100}%`;
    $("chat-thread").classList.toggle("hide-failed-tools", Boolean(cfg.hide_failed_tools));
    applyWorkspaceLayout(cfg.workspace_layout || "engineering", false);

    const isFocus = Boolean(cfg.focus_mode);
    $("app-shell").classList.toggle("is-focus", isFocus);
    $("sidebar-expand-btn").hidden = !(isFocus || $("app-shell").classList.contains("is-collapsed"));

    if ($("set-compact-hint")) {
      const pct = Number(cfg.compact_threshold_pct || 80);
      const limit = appState.maxContext || 262144;
      const trig = Math.round((limit * pct) / 100);
      $("set-compact-hint").textContent = `当前上限 ${fmtTokens(limit)} 词元：达到 ${pct}%（约 ${fmtTokens(trig)} 词元）时建议压缩历史消息。`;
    }
    if ($("set-model-summary")) {
      $("set-model-summary").textContent = appState.selectedConfig
        ? `${appState.selectedConfig.id} (${appState.selectedConfig.model_name}) · 端口 ${appState.selectedConfig.port}`
        : "尚未检测到本地配置";
    }
  }

  export function populateSettingsForm() {
    const s = appState.settings;
    $("set-language").value = "zh-CN";
    $("set-while-busy").value = s.while_busy || "wait";
    $("set-done-sound").checked = Boolean(s.done_sound);
    $("set-approval-notify").checked = Boolean(s.approval_notify);
    $("set-minimize-tray").checked = Boolean(s.minimize_to_tray);
    $("set-autostart").checked = Boolean(s.auto_start);
    $("set-autoload-model").checked = Boolean(s.auto_load_model);
    $("set-auto-title").checked = s.auto_chat_title !== false;
    $("set-default-perm").value = s.default_permission_mode || "default";
    $("set-default-effort").value = s.default_reasoning_effort || "high";
    $("set-hide-failed").checked = Boolean(s.hide_failed_tools);
    $("set-elec-price").value = String(s.electricity_price ?? 0.55);
    $("set-theme").value = s.theme || "light";
    $("set-reading-size").value = String(s.reading_font_size || 14);
    $("set-reading-size-val").textContent = `${s.reading_font_size || 14} px`;
    $("set-ui-scale").value = String(s.ui_scale || 100);
    $("set-reply-width").value = s.reply_width || "comfortable";
    $("set-density").value = s.density || "comfortable";
    $("set-focus-mode").checked = Boolean(s.focus_mode);
    $("set-workspace-layout").value = s.workspace_layout || "engineering";
    $("set-layout-sync-tools").checked = s.layout_sync_tools !== false;
    $("set-compact-threshold").value = String(s.compact_threshold_pct || 80);
  }

  export function renderSettingsTools() {
    const baseCard = $("settings-tools-base-card");
    const largeCard = $("settings-tools-large-card");
    if (!baseCard || !largeCard) return;

    const LARGE_TASK_IDS = new Set([
      "strata-subagent",
      "strata-goal",
      "strata-ask-user",
      "strata-todo",
      "strata-skills",
      "strata-present",
    ]);
    const LARGE_LABELS = {
      "strata-subagent": { title: "辅助助手", desc: "允许助手启动多个帮手，同时处理任务的不同部分。" },
      "strata-goal": { title: "目标", desc: "允许你用 /goal 设定目标。助手会一直工作直到完成。" },
      "strata-ask-user": { title: "向你提问", desc: "当助手需要你做决定时，可以暂停并向你提问，并给出可选的答案。" },
      "strata-todo": { title: "待办清单", desc: "允许助手在处理大任务时维护一份清单。" },
      "strata-skills": { title: "技能", desc: "当技能适合任务时，允许助手使用你保存的技能。" },
      "strata-present": { title: "显示结果", desc: "允许助手在聊天旁的预览中显示页面或文件。" },
    };

    const renderRow = (p, override = null) => {
      const m = p.manifest;
      const title = override?.title || m.name;
      const desc = override?.desc || m.description || "";
      return `
        <div class="setting-row" data-skeywords="工具 ${esc(title)} ${esc(m.name)} ${esc(m.id)}">
          <div class="setting-row__info">
            <div class="setting-row__title">${esc(title)}</div>
            <div class="setting-row__hint">${esc(desc)}</div>
          </div>
          <div class="setting-row__ctrl">
            <label class="st-switch">
              <input type="checkbox" data-setting-plugin="${esc(m.id)}" ${m.enabled ? "checked" : ""}>
              <span></span>
            </label>
          </div>
        </div>`;
    };

    baseCard.innerHTML = appState.plugins
      .filter((p) => !LARGE_TASK_IDS.has(p.manifest.id))
      .map((p) => renderRow(p))
      .join("");

    const orderedLarge = ["strata-subagent", "strata-goal", "strata-ask-user", "strata-todo", "strata-skills", "strata-present"]
      .map((id) => appState.plugins.find((p) => p.manifest.id === id))
      .filter(Boolean);
    largeCard.innerHTML = orderedLarge.map((p) => renderRow(p, LARGE_LABELS[p.manifest.id])).join("");

    [baseCard, largeCard].forEach((container) => {
      container.querySelectorAll("[data-setting-plugin]").forEach((chk) => {
        chk.addEventListener("change", async (e) => {
          patchState({ plugins: await invoke("set_plugin_enabled", { id: chk.dataset.settingPlugin, enabled: e.target.checked }) });
          renderPlugins();
        });
      });
    });
  }

  export function renderSettingsHarness() {
    const box = $("settings-harness-card");
    if (!box) return;
    const h = appState.harness;
    const refreshBtn = `<div class="row-gap" style="justify-content:flex-end;margin-bottom:8px;">
      <button class="st-btn st-btn--sm" id="set-harness-refresh-btn" type="button">重新扫描</button>
    </div>`;
    if (!h) {
      box.innerHTML = `${refreshBtn}<div class="muted">正在读取本机 Harness 配置…</div>`;
      $("set-harness-refresh-btn")?.addEventListener("click", () => loadHarness(true).then(renderSettingsHarness));
      return;
    }
    const badge = (src) => `<span class="muted" style="font-size:11px;">· ${esc(src || "Strata")}</span>`;
    const fileRows = (h.instruction_files || []).map((p) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">指令文件</div>
          <div class="setting-row__hint">${esc(p)}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(p)}">定位</button></div>
      </div>`).join("");
    const configRows = (h.config_files || []).map((p) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">OpenCode 配置</div>
          <div class="setting-row__hint">${esc(p)}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(p)}">定位</button></div>
      </div>`).join("");
    const skillRows = (h.skills || []).map((s) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">${esc(s.name)} ${badge(s.source)}</div>
          <div class="setting-row__hint">${esc(s.description || s.id)}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(s.path)}">定位</button></div>
      </div>`).join("");
    const commandRows = (h.commands || []).map((c) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">/${esc(c.name)} ${badge(c.source)}</div>
          <div class="setting-row__hint">${esc(c.description || "自定义命令")}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(c.path)}">定位</button></div>
      </div>`).join("");
    const agentRows = (h.agents || []).map((a) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">${esc(a.name)} ${badge(a.source)}</div>
          <div class="setting-row__hint">${esc(a.description || a.mode || "命名代理")}</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(a.path)}">定位</button></div>
      </div>`).join("");
    const section = (title, count, rows) => rows
      ? `<h4 style="margin:14px 0 4px;font-size:13px;">${title} (${count})</h4>${rows}`
      : "";
    const warn = (h.warnings || []).length
      ? `<div class="muted" style="margin-top:10px;">提示：${esc(h.warnings.join("；"))}</div>` : "";
    box.innerHTML = `${refreshBtn}
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">兼容目录 · ${esc(h.workdir || appState.workdir || "-")}</div>
          <div class="setting-row__hint">已读取 ${(h.instruction_files || []).length} 个指令文件、${(h.skills || []).length} 个技能、${(h.commands || []).length} 个自定义命令、${(h.agents || []).length} 个命名代理。</div>
        </div>
        <div class="setting-row__ctrl"><button class="st-btn st-btn--sm" type="button" data-reveal-path="${esc(h.workdir || appState.workdir)}">打开工作区</button></div>
      </div>
      ${section("指令文件", (h.instruction_files || []).length, fileRows)}
      ${section("OpenCode 配置", (h.config_files || []).length, configRows)}
      ${section("技能", (h.skills || []).length, skillRows)}
      ${section("自定义命令", (h.commands || []).length, commandRows)}
      ${section("命名代理", (h.agents || []).length, agentRows)}
      ${warn}`;
    $("set-harness-refresh-btn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "扫描中…";
      await loadHarness(true);
      renderSettingsHarness();
    });
    box.querySelectorAll("[data-reveal-path]").forEach((btn) => {
      btn.addEventListener("click", () => revealPath(btn.dataset.revealPath));
    });
  }

  export function renderSettingsStorage() {
    const box = $("settings-storage-card");
    if (!box) return;
    const convBytes = new Blob([localStorage.getItem(STORAGE_CONVS) || "[]"]).size;
    const paths = [
      { label: "Strata 本地模型配置目录", val: appState.dirs.install_dir },
      { label: "应用设置与数据目录", val: appState.dirs.data_dir },
      { label: "插件目录", val: appState.dirs.plugins_dir },
      { label: "当前工作区目录", val: appState.workdir },
    ].filter((x) => x.val);
    box.innerHTML = paths.map((item) => `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">${esc(item.label)}</div>
          <div class="setting-row__hint">${esc(item.val)}</div>
        </div>
        <div class="setting-row__ctrl">
          <button class="st-btn st-btn--sm" type="button" data-open-dir="${esc(item.val)}">打开目录</button>
        </div>
      </div>`).join("") + `
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">本地对话缓存</div>
          <div class="setting-row__hint">当前共保存 ${appState.conversations.length} 个会话，占用约 ${(convBytes / 1024).toFixed(1)} KB。</div>
        </div>
        <div class="setting-row__ctrl">
          <button class="st-btn st-btn--sm st-btn--danger" id="set-clear-cache-btn" type="button">清空历史对话</button>
        </div>
      </div>`;
    box.querySelectorAll("[data-open-dir]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try { await invoke("open_in_explorer", { path: btn.dataset.openDir }); } catch (err) { toast("无法打开目录: " + err); }
      });
    });
    const clearBtn = $("set-clear-cache-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", async () => {
        if (appState.busy) return;
        const confirmed = await appConfirm({
          title: "清空历史对话",
          msg: `确定要删除全部 ${appState.conversations.length} 个历史对话吗？此操作不可恢复。`,
          okText: "全部删除",
          danger: true,
        });
        if (!confirmed) return;
        localStorage.removeItem(STORAGE_CONVS);
        patchState({ conversations: [] });
        await createNewConversation();
        renderSettingsStorage();
      });
    }
  }

  export async function persistSettingsFromForm() {
    const prevLayout = appState.settings.workspace_layout || "engineering";
    const nextLayout = $("set-workspace-layout").value === "knowledge" ? "knowledge" : "engineering";
    const next = {
      ...appState.settings,
      language: "zh-CN",
      while_busy: $("set-while-busy").value,
      done_sound: $("set-done-sound").checked,
      approval_notify: $("set-approval-notify").checked,
      minimize_to_tray: $("set-minimize-tray").checked,
      auto_start: $("set-autostart").checked,
      auto_load_model: $("set-autoload-model").checked,
      auto_chat_title: $("set-auto-title").checked,
      default_permission_mode: $("set-default-perm").value,
      default_reasoning_effort: $("set-default-effort").value,
      hide_failed_tools: $("set-hide-failed").checked,
      electricity_price: Math.max(0, Number($("set-elec-price").value || 0.55)),
      max_tool_rounds: 0,
      theme: $("set-theme").value,
      reading_font_size: Number($("set-reading-size").value || 14),
      ui_scale: Number($("set-ui-scale").value || 100),
      reply_width: $("set-reply-width").value,
      density: $("set-density").value,
      focus_mode: $("set-focus-mode").checked,
      workspace_layout: nextLayout,
      layout_sync_tools: $("set-layout-sync-tools").checked,
      compact_threshold_pct: Number($("set-compact-threshold").value || 80),
    };
    $("set-reading-size-val").textContent = `${next.reading_font_size} px`;
    applyAppearanceSettings(next);
    if (prevLayout !== nextLayout) {
      await applyWorkspaceLayout(nextLayout, true);
    }
    await applyThemeChoice(next.theme, true);
    try {
      patchState({ settings: await invoke("save_app_settings", { settings: next }) });
      const pcfg = await invoke("get_system_prompt_config");
      fillPromptPanel(pcfg);
    } catch (err) {
      toast("保存设置失败: " + err);
    }
  }

  export function openSettingsModal(tab = "appearance") {
    populateSettingsForm();
    renderSettingsTools();
    renderSettingsHarness();
    if (!appState.harness) loadHarness(true).then(() => renderSettingsHarness());
    renderSettingsStorage();
    applyAppearanceSettings(appState.settings);
    $("settings-search-input").value = "";
    $("settings-search-clear").hidden = true;
    filterSettingsSearch("");
    switchSettingsTab(tab);
    $("settings-modal").hidden = false;
  }

  export function closeSettingsModal() {
    $("settings-modal").hidden = true;
  }

  export function switchSettingsTab(tab) {
    document.querySelectorAll(".settings-nav__item").forEach((b) => b.classList.toggle("is-active", b.dataset.stab === tab));
    document.querySelectorAll(".settings-tabpanel").forEach((p) => p.classList.toggle("is-active", p.dataset.spanel === tab));
    $("settings-scroll").scrollTop = 0;
  }

  export function filterSettingsSearch(query) {
    const q = query.trim().toLowerCase();
    $("settings-search-clear").hidden = !q;
    const panels = document.querySelectorAll(".settings-tabpanel");
    const rows = document.querySelectorAll(".settings-tabpanel .setting-row");
    if (!q) {
      rows.forEach((r) => { r.hidden = false; });
      const activeNav = document.querySelector(".settings-nav__item.is-active")?.dataset.stab || "appearance";
      switchSettingsTab(activeNav);
      return;
    }
    panels.forEach((p) => {
      let hits = 0;
      p.querySelectorAll(".setting-row").forEach((r) => {
        const hay = `${r.dataset.skeywords || ""} ${r.textContent || ""}`.toLowerCase();
        const match = hay.includes(q);
        r.hidden = !match;
        if (match) hits += 1;
      });
      p.classList.toggle("is-active", hits > 0);
    });
  }

  $("open-settings-btn").addEventListener("click", () => openSettingsModal("appearance"));
  $("settings-close-btn").addEventListener("click", closeSettingsModal);
  $("settings-modal").addEventListener("click", (e) => { if (e.target === $("settings-modal")) closeSettingsModal(); });
  document.querySelectorAll(".settings-nav__item").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("settings-search-input").value = "";
      filterSettingsSearch("");
      switchSettingsTab(btn.dataset.stab);
    });
  });
  $("settings-search-input").addEventListener("input", (e) => filterSettingsSearch(e.target.value));
  $("settings-search-clear").addEventListener("click", () => {
    $("settings-search-input").value = "";
    filterSettingsSearch("");
  });
  $("set-play-sound-btn").addEventListener("click", playDoneChime);
  $("set-edit-rules-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-goto-models-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-open-cfg-file-btn").addEventListener("click", openSelectedConfigFile);
  $("set-ctx-goto-models-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-goto-plugins-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("plugins"); });
  $("set-goto-monitor-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("monitor"); });
  [
    "set-language", "set-while-busy", "set-done-sound", "set-approval-notify",
    "set-minimize-tray", "set-autostart", "set-autoload-model", "set-auto-title",
    "set-default-perm", "set-default-effort", "set-hide-failed", "set-elec-price",
    "set-theme", "set-reading-size", "set-ui-scale",
    "set-reply-width", "set-density", "set-focus-mode", "set-workspace-layout", "set-layout-sync-tools", "set-compact-threshold",
  ].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener("change", persistSettingsFromForm);
    if (el.type === "range") {
      el.addEventListener("input", () => {
        $("set-reading-size-val").textContent = `${el.value} px`;
        document.documentElement.style.setProperty("--st-reading-size", `${el.value}px`);
      });
    }
  });

  $("prompt-input").addEventListener("keydown", (e) => {
    const slashOpen = !$("slash-menu").hidden;
    if (slashOpen) {
      const menu = $("slash-menu");
      const opts = Array.from(menu.querySelectorAll(".popover-option"));
      if (opts.length) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          slashCursor = (slashCursor + 1) % opts.length;
          renderSlashHighlight(menu);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          slashCursor = (slashCursor - 1 + opts.length) % opts.length;
          renderSlashHighlight(menu);
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
          e.preventDefault();
          opts[slashCursor]?.click();
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
    else if (e.key === "Escape") closeAllPopovers();
  });

