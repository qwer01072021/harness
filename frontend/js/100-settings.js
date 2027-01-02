// Personal Harness — settings modal
import { $, STORAGE_CONVS, appConfirm, appState, applyThemeChoice, esc, fmtTokens, invoke, patchState, playApprovalChime, playDoneChime, playQuestionChime, tauriDialog, toast } from "./00-core.js";
import { acceptSuggestion, applyWorkspaceLayout, createNewConversation, hasActiveSuggestion } from "./90-chat-serving.js";
import { closeAllPopovers, moveSlashCursor, selectSlashAtCursor, switchTab } from "./40-nav-composer.js";
import { fillPromptPanel, loadHarness, revealPath } from "./50-configs-prompt.js";
import { openSelectedConfigFile } from "./85-model-config.js";
import { renderPlugins } from "./60-plugins-mcp.js";
import { refreshRuntime, updateTelemetryDisplays } from "./80-monitor.js";
import { updateComposerModelUI } from "./50-configs-prompt.js";
import { getThemeEmblemCorner, getThemeFollowModel, getThemeFxEnabled, setThemeEmblemCorner, setThemeFollowModel, setThemeFxEnabled } from "./98-archon-themes.js";

// ---- Cloud API context length helpers (1K ~ 1M = 1,048,576 tokens) ----
const CLOUD_CTX_MIN = 1024;
const CLOUD_CTX_MAX = 1_048_576;

export function parseCloudContextInput(raw) {
  const cleaned = String(raw ?? "").trim().replace(/[,\s_]/g, "");
  if (!cleaned) return { value: 131072, clampedMax: false, clampedMin: false, valid: false };
  const m = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(cleaned);
  if (!m) return { value: 131072, clampedMax: false, clampedMin: false, valid: false };
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return { value: 131072, clampedMax: false, clampedMin: false, valid: false };
  const unit = (m[2] || "").toLowerCase();
  let val = unit === "m" ? Math.round(num * 1_048_576) : unit === "k" ? Math.round(num * 1024) : Math.round(num);
  let clampedMax = false;
  let clampedMin = false;
  if (val > CLOUD_CTX_MAX) { val = CLOUD_CTX_MAX; clampedMax = true; }
  if (val < CLOUD_CTX_MIN) { val = CLOUD_CTX_MIN; clampedMin = true; }
  return { value: val, clampedMax, clampedMin, valid: true };
}

export function formatCloudContextInput(n) {
  const v = Math.min(CLOUD_CTX_MAX, Math.max(CLOUD_CTX_MIN, Math.round(Number(n || 131072))));
  if (v === CLOUD_CTX_MAX || v === 1_000_000) return "1M";
  if (v % 1024 === 0 && v >= 1024) return `${v / 1024}K`;
  return String(v);
}

function updateCloudContextReadout(raw) {
  const el = $("set-cloud-context-readout");
  if (!el) return;
  const parsed = parseCloudContextInput(raw);
  if (!parsed.valid) {
    el.textContent = "格式无效";
    el.style.color = "var(--st-danger)";
    return;
  }
  el.style.color = parsed.clampedMax || parsed.clampedMin ? "var(--st-warn)" : "var(--st-ink-muted)";
  el.textContent = parsed.clampedMax
    ? `最大 ${CLOUD_CTX_MAX.toLocaleString("en-US")}`
    : `${parsed.value.toLocaleString("en-US")} tokens`;
}

// ---- Cloud API providers (multi-provider, multi-model) ----
let cloudProfiles = [];
let cloudActiveId = "";
let cloudModel = "";

function cloudActiveProfile() {
  return cloudProfiles.find((p) => p.id === cloudActiveId) || cloudProfiles[0] || null;
}

function newCloudProfile() {
  return {
    id: `p${Date.now().toString(36)}`,
    name: `服务商 ${cloudProfiles.length + 1}`,
    base_url: "",
    api_key: "",
    models: [],
    context: 131072,
  };
}

// Pull the currently visible provider fields back into the working list.
function syncCloudFromForm() {
  const p = cloudActiveProfile();
  if (!p) return;
  const nameEl = $("set-cloud-name");
  if (nameEl) p.name = nameEl.value.trim() || p.name;
  const urlEl = $("set-cloud-base-url");
  if (urlEl) p.base_url = urlEl.value.trim();
  const keyEl = $("set-cloud-api-key");
  if (keyEl) p.api_key = keyEl.value;
  const ctxEl = $("set-cloud-context");
  if (ctxEl) {
    const parsed = parseCloudContextInput(ctxEl.value);
    if (parsed.valid) p.context = parsed.value;
  }
}

function renderCloudModels() {
  const wrap = $("set-cloud-model-list");
  const sel = $("set-cloud-model");
  if (!wrap || !sel) return;
  const p = cloudActiveProfile();
  const models = p?.models || [];
  wrap.innerHTML = "";
  models.forEach((m) => {
    const chip = document.createElement("label");
    chip.className = "cloud-chip is-on";
    chip.title = `点击移除 ${m}`;
    chip.innerHTML = `<input type="checkbox" checked><span>${esc(m)}</span>`;
    chip.querySelector("input").addEventListener("change", () => {
      syncCloudFromForm();
      const prof = cloudActiveProfile();
      if (!prof) return;
      prof.models = prof.models.filter((x) => x !== m);
      if (cloudModel === m) cloudModel = prof.models[0] || "";
      renderCloudModels();
      persistSettingsFromForm();
    });
    wrap.appendChild(chip);
  });
  sel.innerHTML = "";
  models.forEach((m) => {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    sel.appendChild(opt);
  });
  if (cloudModel && !models.includes(cloudModel)) {
    const opt = document.createElement("option");
    opt.value = cloudModel;
    opt.textContent = `${cloudModel}（未在列表）`;
    sel.appendChild(opt);
  }
  if (sel.options.length) sel.value = models.includes(cloudModel) ? cloudModel : models[0];
}

export function renderCloudSection() {
  const sel = $("set-cloud-profile-select");
  if (!sel) return;
  sel.innerHTML = "";
  cloudProfiles.forEach((p) => {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.name || "未命名"}${p.models.length ? ` · ${p.models.length} 模型` : ""}`;
    sel.appendChild(opt);
  });
  const p = cloudActiveProfile();
  if (p) sel.value = p.id;
  $("set-cloud-name").value = p?.name || "";
  $("set-cloud-base-url").value = p?.base_url || "";
  $("set-cloud-api-key").value = p?.api_key || "";
  const ctxInput = $("set-cloud-context");
  const cv = Math.min(CLOUD_CTX_MAX, Math.max(CLOUD_CTX_MIN, Number(p?.context || 131072)));
  if (ctxInput) {
    ctxInput.value = formatCloudContextInput(cv);
    updateCloudContextReadout(ctxInput.value);
  }
  renderCloudModels();
}

function initCloudState(s) {
  cloudProfiles = Array.isArray(s.cloud_profiles)
    ? s.cloud_profiles.map((p) => ({ ...p, models: [...(p.models || [])] }))
    : [];
  if (!cloudProfiles.length && (s.cloud_base_url || "").trim()) {
    cloudProfiles = [{
      id: "p1",
      name: "默认服务商",
      base_url: s.cloud_base_url.trim(),
      api_key: s.cloud_api_key || "",
      models: s.cloud_model ? [s.cloud_model] : [],
      context: Number(s.cloud_context || 131072),
    }];
  }
  if (!cloudProfiles.length) cloudProfiles = [newCloudProfile()];
  cloudActiveId = cloudProfiles.some((p) => p.id === s.cloud_active_profile)
    ? s.cloud_active_profile
    : cloudProfiles[0].id;
  cloudModel = s.cloud_model || cloudProfiles[0].models[0] || "";
}

  // ---- Settings Modal ----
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
      const mode = cfg.auto_compact_mode || "auto";
      const actionText = mode === "auto" ? "将自动压缩较早历史消息" : mode === "manual" ? "建议使用 /compact 手动压缩" : "仅做空间提醒，不自动压缩";
      $("set-compact-hint").textContent = `当前上限 ${fmtTokens(limit)} 词元：达到 ${pct}%（约 ${fmtTokens(trig)} 词元）时${actionText}。`;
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
    if ($("set-next-suggestion")) $("set-next-suggestion").checked = Boolean(s.next_turn_suggestion);
    $("set-default-perm").value = s.default_permission_mode || "default";
    $("set-default-effort").value = s.default_reasoning_effort || "high";
    $("set-hide-failed").checked = Boolean(s.hide_failed_tools);
    $("set-elec-price").value = String(s.electricity_price ?? 0.55);
    $("set-theme").value = s.theme || "light";
    syncThemeCards(s.theme || "light");
    if ($("set-theme-follow-model")) $("set-theme-follow-model").checked = getThemeFollowModel();
    if ($("set-theme-fx-enabled")) $("set-theme-fx-enabled").checked = getThemeFxEnabled();
    if ($("set-theme-emblem-corner")) $("set-theme-emblem-corner").value = getThemeEmblemCorner();
    $("set-reading-size").value = String(s.reading_font_size || 14);
    $("set-reading-size-val").textContent = `${s.reading_font_size || 14} px`;
    $("set-ui-scale").value = String(s.ui_scale || 100);
    $("set-reply-width").value = s.reply_width || "comfortable";
    $("set-density").value = s.density || "comfortable";
    $("set-focus-mode").checked = Boolean(s.focus_mode);
    $("set-workspace-layout").value = s.workspace_layout || "engineering";
    $("set-layout-sync-tools").checked = s.layout_sync_tools !== false;

    // Background settings
    const bgPreview = $("bg-preview");
    const bgPreviewImg = $("bg-preview-img");
    const bgAdjustRow = $("bg-adjust-row");
    const bgOpacity = $("bg-opacity");
    const bgOpacityVal = $("bg-opacity-val");
    const bgBlur = $("bg-blur");
    const bgBlurVal = $("bg-blur-val");
    const bgFit = $("bg-fit");
    if (s.background_data_url) {
      if (bgPreview) bgPreview.hidden = false;
      if (bgPreviewImg) bgPreviewImg.src = s.background_data_url;
      if (bgAdjustRow) bgAdjustRow.hidden = false;
      if (bgOpacity) bgOpacity.value = String(s.background_opacity ?? 100);
      if (bgOpacityVal) bgOpacityVal.textContent = `${s.background_opacity ?? 100}%`;
      if (bgBlur) bgBlur.value = String(s.background_blur ?? 0);
      if (bgBlurVal) bgBlurVal.textContent = `${s.background_blur ?? 0} px`;
      if (bgFit) bgFit.value = s.background_fit || "cover";
    } else {
      if (bgPreview) bgPreview.hidden = true;
      if (bgAdjustRow) bgAdjustRow.hidden = true;
    }
    $("set-compact-threshold").value = String(s.compact_threshold_pct || 80);
    if ($("set-auto-compact-mode")) $("set-auto-compact-mode").value = s.auto_compact_mode || "auto";
    if ($("set-max-tool-rounds")) {
      const rawR = Number(s.max_tool_rounds || 25);
      const normR = rawR <= 0 ? 25 : Math.min(100, Math.max(1, rawR));
      const sel = $("set-max-tool-rounds");
      if (![...sel.options].some((o) => Number(o.value) === normR)) {
        const opt = document.createElement("option");
        opt.value = String(normR);
        opt.textContent = `${normR} 轮`;
        sel.appendChild(opt);
      }
      sel.value = String(normR);
    }

    // Cloud API settings
    if ($("set-cloud-enabled")) {
      $("set-cloud-enabled").checked = Boolean(s.cloud_enabled);
      initCloudState(s);
      renderCloudSection();
      const hint = $("set-cloud-test-hint");
      if (hint) hint.textContent = "使用当前服务商的地址与密钥请求 /models 接口验证。";
    }

    // Updater settings
    if ($("set-auto-check-update")) {
      $("set-auto-check-update").checked = s.auto_check_update !== false;
    }
    if ($("set-update-url")) {
      $("set-update-url").value = s.update_channel_url || "";
    }
    renderUpdateSection();
  }

  function formatBytesMB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  export function renderUpdateSection() {
    const titleEl = $("about-version-title");
    if (titleEl) {
      titleEl.textContent = appState.appVersion
        ? `Personal Harness v${appState.appVersion}`
        : "Personal Harness";
    }

    const us = appState.updateState || { status: "idle", info: null, progress: null, error: "" };
    const info = us.info;
    const skipped = appState.settings.skipped_update_version || "";
    const showDot = Boolean(us.status === "available" && info?.version && info.version !== skipped);
    const sbDot = $("settings-update-dot");
    const tabDot = $("about-update-dot");
    if (sbDot) sbDot.hidden = !showDot;
    if (tabDot) tabDot.hidden = !showDot;

    const hintEl = $("update-status-hint");
    const checkBtn = $("update-check-btn");
    const installBtn = $("update-install-btn");
    const skipBtn = $("update-skip-btn");
    const notesEl = $("update-notes-box");
    const progWrap = $("update-progress-wrap");
    const progBar = $("update-progress-bar");
    const progText = $("update-progress-text");
    if (!hintEl || !checkBtn) return;

    const busyUpdate = us.status === "checking" || us.status === "downloading" || us.status === "installing";
    checkBtn.disabled = busyUpdate;
    checkBtn.textContent = us.status === "checking" ? "检查中…" : "检查更新";

    if (installBtn) {
      installBtn.hidden = !(us.status === "available" || us.status === "downloading" || us.status === "installing");
      installBtn.disabled = us.status === "downloading" || us.status === "installing";
      installBtn.textContent = us.status === "downloading"
        ? "下载中…"
        : us.status === "installing"
          ? "正在安装…"
          : `下载并安装 v${info?.version || ""}`;
    }
    if (skipBtn) {
      skipBtn.hidden = !(us.status === "available" && info?.version && info.version !== skipped);
    }

    if (us.status === "checking") {
      hintEl.textContent = "正在向 GitHub Releases 检查更新…";
    } else if (us.status === "available" && info?.version) {
      const dateStr = info.date ? `（${info.date.slice(0, 10)}）` : "";
      const skipNote = info.version === skipped ? " · 已设为忽略启动提醒" : "";
      hintEl.textContent = `发现新版本 v${info.version}${dateStr}${skipNote}，当前版本 v${info.current_version || appState.appVersion || "-"}。`;
    } else if (us.status === "latest") {
      hintEl.textContent = `当前已是最新版本（v${info?.current_version || appState.appVersion || "-"}）。`;
    } else if (us.status === "downloading") {
      hintEl.textContent = `正在下载新版本 v${info?.version || ""}…`;
    } else if (us.status === "installing") {
      hintEl.textContent = "下载完成并已通过签名校验，正在退出并启动安装程序…";
    } else if (us.status === "error") {
      hintEl.innerHTML = `${esc(us.error || "检查更新失败，请稍后重试。")} <button class="st-btn st-btn--xs" type="button" id="set-open-release-manual" style="margin-left:6px;">手动打开 Release 页面</button>`;
      hintEl.querySelector("#set-open-release-manual")?.addEventListener("click", () => {
        invoke("open_file_external", { path: "https://github.com/qwer01072021/harness/releases/latest" }).catch(() => {});
      });
    } else {
      hintEl.textContent = "点击右侧按钮检查 GitHub Releases 是否有新版本。";
    }

    if (notesEl) {
      const body = (info?.body || "").trim();
      const showNotes = Boolean(body && (us.status === "available" || us.status === "downloading" || us.status === "installing"));
      notesEl.hidden = !showNotes;
      if (showNotes) notesEl.textContent = body;
    }

    if (progWrap && progBar && progText) {
      const showProg = us.status === "downloading" || us.status === "installing";
      progWrap.hidden = !showProg;
      if (showProg) {
        const p = us.progress || {};
        const pct = us.status === "installing" ? 100 : (typeof p.percent === "number" ? p.percent : 0);
        progBar.style.width = `${pct}%`;
        if (us.status === "installing") {
          progText.textContent = p.message || "正在启动安装程序…";
        } else if (p.total) {
          progText.textContent = `${pct}% · ${formatBytesMB(p.downloaded)} / ${formatBytesMB(p.total)}`;
        } else if (p.downloaded > 0) {
          progText.textContent = `已下载 ${formatBytesMB(p.downloaded)}…`;
        } else {
          progText.textContent = p.message || "正在连接下载服务器…";
        }
      }
    }
  }

  export async function runUpdateCheck({ silent = false } = {}) {
    const cur = appState.updateState?.status;
    if (cur === "checking" || cur === "downloading" || cur === "installing") return;
    patchState({ updateState: { ...(appState.updateState || {}), status: "checking", error: "" } });
    renderUpdateSection();
    try {
      const info = await invoke("check_app_update");
      if (info?.current_version && !appState.appVersion) {
        patchState({ appVersion: info.current_version });
      }
      if (info?.available) {
        patchState({ updateState: { status: "available", info, progress: null, error: "" } });
        renderUpdateSection();
        const skipped = appState.settings.skipped_update_version || "";
        if (silent && info.version !== skipped) {
          toast(`发现新版本 v${info.version}，可在「设置 → 关于」中更新`);
        }
      } else {
        patchState({ updateState: { status: "latest", info, progress: null, error: "" } });
        renderUpdateSection();
        if (!silent) toast(`当前已是最新版本 (v${info?.current_version || appState.appVersion || "-"})`);
      }
    } catch (err) {
      const msg = String(err || "未知错误");
      patchState({ updateState: { ...(appState.updateState || {}), status: "error", progress: null, error: msg } });
      renderUpdateSection();
      if (!silent) toast(msg);
    }
  }

  export function renderSettingsTools() {
    const baseCard = $("settings-tools-base-card");
    const largeCard = $("settings-tools-large-card");
    if (!baseCard || !largeCard) return;

    const LARGE_TASK_IDS = new Set([
      "ph-subagent",
      "ph-goal",
      "ph-ask-user",
      "ph-todo",
      "ph-skills",
      "ph-present",
    ]);
    const LARGE_LABELS = {
      "ph-subagent": { title: "辅助助手", desc: "启动多个帮手并行处理任务。" },
      "ph-goal": { title: "目标", desc: "用 /goal 设定持续推进的目标。" },
      "ph-ask-user": { title: "向你提问", desc: "需要决定时暂停并给出选项。" },
      "ph-todo": { title: "待办清单", desc: "处理大任务时维护清单。" },
      "ph-skills": { title: "技能", desc: "按需调用已保存的技能。" },
      "ph-present": { title: "显示结果", desc: "在右侧预览中展示页面或文件。" },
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

    const orderedLarge = ["ph-subagent", "ph-goal", "ph-ask-user", "ph-todo", "ph-skills", "ph-present"]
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
    const badge = (src) => `<span class="muted" style="font-size:11px;">· ${esc(src || "Personal Harness")}</span>`;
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
      { label: "本地模型配置目录", val: appState.dirs.install_dir },
      { label: "应用设置与数据目录", val: appState.dirs.data_dir },
      { label: "插件目录", val: appState.dirs.plugins_dir },
      { label: "专属技能目录 (skills)", val: appState.dirs.skills_dir },
      { label: "专属命名代理目录 (agents)", val: appState.dirs.agents_dir },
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
          <div class="setting-row__title">配置备份与迁移（不含密钥）</div>
          <div class="setting-row__hint">打包提示词、技能、代理与 MCP 清单。</div>
        </div>
        <div class="setting-row__ctrl row-gap">
          <button class="st-btn st-btn--sm" id="set-import-bundle-btn" type="button">导入备份</button>
          <button class="st-btn st-btn--sm st-btn--primary" id="set-export-bundle-btn" type="button">导出备份</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-row__info">
          <div class="setting-row__title">本地对话缓存</div>
          <div class="setting-row__hint">当前共保存 ${appState.conversations.length} 个会话，占用约 ${(convBytes / 1024).toFixed(1)} KB。</div>
        </div>
        <div class="setting-row__ctrl">
          <button class="st-btn st-btn--sm st-btn--danger" id="set-clear-cache-btn" type="button">清空历史对话</button>
        </div>
      </div>`;
    $("set-export-bundle-btn")?.addEventListener("click", async () => {
      try {
        const p = await invoke("export_config_bundle");
        toast(`已导出配置备份：${String(p).split(/[\\/]/).pop() || "backup.json"}`);
      } catch (err) { toast("导出备份失败: " + err); }
    });
    $("set-import-bundle-btn")?.addEventListener("click", async () => {
      try {
        const picked = await tauriDialog?.open?.({ multiple: false, filters: [{ name: "JSON", extensions: ["json"] }] });
        if (!picked || typeof picked !== "string") return;
        const r = await invoke("import_config_bundle", { path: picked });
        toast(`已恢复备份（笔记 ${r?.restored_notes ?? 0} · 技能 ${r?.restored_skills ?? 0} · 代理 ${r?.restored_agents ?? 0}）`);
        loadHarness(true);
      } catch (err) { toast("导入备份失败: " + err); }
    });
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
    syncCloudFromForm();
    const prevLayout = appState.settings.workspace_layout || "engineering";
    const nextLayout = $("set-workspace-layout").value === "knowledge" ? "knowledge" : "engineering";
    const ctxInputEl = $("set-cloud-context");
    const parsedCtx = parseCloudContextInput(ctxInputEl?.value);
    const activeProfBefore = cloudActiveProfile();
    const resolvedCloudCtx = parsedCtx.valid
      ? parsedCtx.value
      : Math.min(CLOUD_CTX_MAX, Math.max(CLOUD_CTX_MIN, Number(activeProfBefore?.context || appState.settings.cloud_context || 131072)));
    if (activeProfBefore) activeProfBefore.context = resolvedCloudCtx;
    if (parsedCtx.clampedMax) toast(`上下文长度最大支持 1M (${CLOUD_CTX_MAX.toLocaleString("en-US")} tokens)，已自动调整`);
    if (ctxInputEl) {
      ctxInputEl.value = formatCloudContextInput(resolvedCloudCtx);
      updateCloudContextReadout(ctxInputEl.value);
    }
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
      next_turn_suggestion: Boolean($("set-next-suggestion")?.checked),
      default_permission_mode: $("set-default-perm").value,
      default_reasoning_effort: $("set-default-effort").value,
      hide_failed_tools: $("set-hide-failed").checked,
      electricity_price: Math.max(0, Number($("set-elec-price").value || 0.55)),
      max_tool_rounds: Math.min(100, Math.max(1, Number($("set-max-tool-rounds")?.value || appState.settings.max_tool_rounds || 25))),
      theme: $("set-theme").value,
      reading_font_size: Number($("set-reading-size").value || 14),
      ui_scale: Number($("set-ui-scale").value || 100),
      reply_width: $("set-reply-width").value,
      density: $("set-density").value,
      focus_mode: $("set-focus-mode").checked,
      workspace_layout: nextLayout,
      layout_sync_tools: $("set-layout-sync-tools").checked,
      compact_threshold_pct: Number($("set-compact-threshold").value || 80),
      auto_compact_mode: $("set-auto-compact-mode")?.value || appState.settings.auto_compact_mode || "auto",
      background_data_url: appState.settings.background_data_url || "",
      background_name: appState.settings.background_name || "",
      background_opacity: Number(appState.settings.background_opacity ?? 100),
      background_blur: Number(appState.settings.background_blur ?? 0),
      background_fit: appState.settings.background_fit || "cover",
      cloud_enabled: Boolean($("set-cloud-enabled")?.checked),
      cloud_profiles: cloudProfiles,
      cloud_active_profile: cloudActiveId,
      cloud_model: $("set-cloud-model")?.value ?? cloudModel,
      cloud_context: resolvedCloudCtx,
      auto_check_update: $("set-auto-check-update") ? $("set-auto-check-update").checked : appState.settings.auto_check_update !== false,
      skipped_update_version: appState.settings.skipped_update_version || "",
      update_channel_url: $("set-update-url") ? $("set-update-url").value.trim() : (appState.settings.update_channel_url || ""),
    };
    if (next.cloud_enabled && !String(next.cloud_model || "").trim() && $("set-cloud-test-hint")) {
      $("set-cloud-test-hint").textContent = "尚未选择模型：请先“测试连接”或手动添加模型 ID，否则对话会失败。";
    }
    $("set-reading-size-val").textContent = `${next.reading_font_size} px`;    applyAppearanceSettings(next);
    if (prevLayout !== nextLayout) {
      await applyWorkspaceLayout(nextLayout, true);
    }
    await applyThemeChoice(next.theme, true);
    try {
      const saved = await invoke("save_app_settings", { settings: next });
      patchState({ settings: saved });
      if (saved && Array.isArray(saved.cloud_profiles)) {
        cloudProfiles = saved.cloud_profiles.map((p) => ({ ...p, models: [...(p.models || [])] }));
        cloudActiveId = saved.cloud_active_profile || cloudActiveId;
        cloudModel = saved.cloud_model || cloudModel;
        renderCloudSection();
      }
      if (saved?.cloud_enabled) {
        patchState({ maxContext: Number(saved.cloud_context || resolvedCloudCtx) });
      }
      updateComposerModelUI();
      await refreshRuntime();
      updateTelemetryDisplays(appState.lastMetrics);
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
    renderUpdateSection();
    applyAppearanceSettings(appState.settings);
    $("settings-search-input").value = "";
    $("settings-search-clear").hidden = true;
    filterSettingsSearch("");
    switchSettingsTab(tab);
    $("settings-modal").hidden = false;
  }

  export function openCloudApiSettings() {
    openSettingsModal("models");
    requestAnimationFrame(() => {
      const sec = $("settings-cloud-section");
      const card = $("settings-cloud-card");
      if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      if (card) {
        card.classList.remove("is-flash");
        void card.offsetWidth;
        card.classList.add("is-flash");
      }
    });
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
  function syncThemeCards(theme) {
    const val = theme || "light";
    document.querySelectorAll("#set-theme-cards [data-theme-pick]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.themePick === val);
    });
  }
  document.querySelectorAll("#set-theme-cards [data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = btn.dataset.themePick;
      if ($("set-theme")) $("set-theme").value = val;
      syncThemeCards(val);
      persistSettingsFromForm();
    });
  });
  $("set-theme-follow-model")?.addEventListener("change", (e) => {
    setThemeFollowModel(Boolean(e.target.checked));
  });
  $("set-theme-fx-enabled")?.addEventListener("change", (e) => {
    setThemeFxEnabled(Boolean(e.target.checked));
  });
  $("set-theme-emblem-corner")?.addEventListener("change", (e) => {
    setThemeEmblemCorner(String(e.target.value || "tr"));
  });
  $("set-cloud-key-eye")?.addEventListener("click", (e) => {
    const inp = $("set-cloud-api-key");
    if (!inp) return;
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    e.currentTarget.textContent = show ? "隐藏" : "显示";
  });

  $("set-play-sound-btn").addEventListener("click", playDoneChime);
  $("set-play-approval-btn")?.addEventListener("click", playApprovalChime);
  $("set-play-question-btn")?.addEventListener("click", playQuestionChime);
  $("set-cloud-test-btn")?.addEventListener("click", async () => {
    const hint = $("set-cloud-test-hint");
    syncCloudFromForm();
    const p = cloudActiveProfile();
    const base = (p?.base_url || "").trim();
    const key = (p?.api_key || "").trim();
    if (!base) {
      hint.textContent = "请先填写 API 地址";
      return;
    }
    hint.textContent = "正在测试…";
    try {
      const res = await invoke("test_cloud_connection", { baseUrl: base, apiKey: key });
      const fetched = Array.isArray(res.models) ? res.models : [];
      const prof = cloudActiveProfile();
      let added = 0;
      fetched.forEach((m) => {
        if (!prof.models.includes(m)) { prof.models.push(m); added += 1; }
      });
      if (!cloudModel && prof.models.length) cloudModel = prof.models[0];
      renderCloudModels();
      const list = fetched.slice(0, 5).join("、");
      hint.textContent = `连接成功，共 ${res.count} 个模型${added ? `（已加入 ${added} 个）` : ""}${list ? "：" + list : ""}`;
      await persistSettingsFromForm();
    } catch (err) {
      hint.textContent = "连接失败：" + err;
    }
  });
  $("set-cloud-profile-select")?.addEventListener("change", async (e) => {
    syncCloudFromForm();
    cloudActiveId = e.target.value;
    const p = cloudActiveProfile();
    cloudModel = p?.models[0] || "";
    renderCloudSection();
    await persistSettingsFromForm();
  });
  $("set-cloud-profile-add")?.addEventListener("click", async () => {
    syncCloudFromForm();
    const p = newCloudProfile();
    cloudProfiles.push(p);
    cloudActiveId = p.id;
    cloudModel = "";
    renderCloudSection();
    $("set-cloud-test-hint").textContent = "新服务商已创建，请填写地址与密钥后测试连接。";
    await persistSettingsFromForm();
  });
  $("set-cloud-profile-del")?.addEventListener("click", async () => {
    syncCloudFromForm();
    const p = cloudActiveProfile();
    if (!p) return;
    if (cloudProfiles.length <= 1) {
      $("set-cloud-test-hint").textContent = "至少保留一个服务商配置。";
      return;
    }
    const ok = await appConfirm({
      title: "删除服务商",
      msg: `确定删除「${p.name || "未命名"}」及其保存的密钥吗？`,
      okText: "删除",
      danger: true,
    });
    if (!ok) return;
    cloudProfiles = cloudProfiles.filter((x) => x.id !== p.id);
    cloudActiveId = cloudProfiles[0].id;
    cloudModel = cloudProfiles[0].models[0] || "";
    renderCloudSection();
    await persistSettingsFromForm();
  });
  const addCloudModel = async () => {
    const input = $("set-cloud-model-add");
    const val = (input?.value || "").trim();
    if (!val) return;
    syncCloudFromForm();
    const p = cloudActiveProfile();
    if (!p) return;
    if (!p.models.includes(val)) p.models.push(val);
    if (!cloudModel) cloudModel = val;
    input.value = "";
    renderCloudModels();
    await persistSettingsFromForm();
  };
  $("set-cloud-model-add-btn")?.addEventListener("click", addCloudModel);
  $("set-cloud-model-add")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addCloudModel(); }
  });
  $("set-edit-rules-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-goto-models-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-open-cfg-file-btn").addEventListener("click", openSelectedConfigFile);
  $("set-ctx-goto-models-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("models"); });
  $("set-goto-plugins-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("plugins"); });
  $("set-goto-monitor-btn").addEventListener("click", () => { closeSettingsModal(); switchTab("monitor"); });
  $("update-check-btn")?.addEventListener("click", () => runUpdateCheck({ silent: false }));
  $("update-skip-btn")?.addEventListener("click", async () => {
    const ver = appState.updateState?.info?.version;
    if (!ver) return;
    const next = { ...appState.settings, skipped_update_version: ver };
    patchState({ settings: next });
    renderUpdateSection();
    try {
      const saved = await invoke("save_app_settings", { settings: next });
      patchState({ settings: saved });
      toast(`已忽略 v${ver} 的启动提醒`);
    } catch (err) {
      toast("保存设置失败: " + err);
    }
  });
  $("update-install-btn")?.addEventListener("click", async () => {
    const ver = appState.updateState?.info?.version || "";
    const extra = appState.busy || appState.runningEngine
      ? "当前有正在运行的对话任务或本地推理引擎，安装前将自动停止并清理子进程。"
      : "下载并校验签名完成后，将自动退出并启动安装程序。";
    const ok = await appConfirm({
      title: `安装更新${ver ? ` v${ver}` : ""}`,
      msg: `${extra}\n对话历史、设置与插件均会完整保留。确定继续吗？`,
      okText: "下载并安装",
    });
    if (!ok) return;
    patchState({
      updateState: {
        ...(appState.updateState || {}),
        status: "downloading",
        progress: { stage: "downloading", downloaded: 0, total: null, percent: 0, message: "正在准备下载…" },
        error: "",
      },
    });
    renderUpdateSection();
    try {
      await invoke("install_app_update");
    } catch (err) {
      const msg = String(err || "更新安装失败");
      patchState({
        updateState: {
          ...(appState.updateState || {}),
          status: "error",
          progress: null,
          error: msg,
        },
      });
      renderUpdateSection();
      toast(msg);
    }
  });
  [
    "set-language", "set-while-busy", "set-done-sound", "set-approval-notify",
    "set-minimize-tray", "set-autostart", "set-autoload-model", "set-auto-title",
    "set-default-perm", "set-default-effort", "set-hide-failed", "set-elec-price",
    "set-theme", "set-reading-size", "set-ui-scale",
    "set-reply-width", "set-density", "set-focus-mode", "set-workspace-layout", "set-layout-sync-tools", "set-compact-threshold",
    "set-auto-compact-mode", "set-max-tool-rounds",
    "set-cloud-enabled", "set-cloud-name", "set-cloud-base-url", "set-cloud-api-key", "set-cloud-model", "set-cloud-context",
    "set-auto-check-update", "set-update-url",
  ].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener("change", persistSettingsFromForm);
    if (id === "set-cloud-context") {
      el.addEventListener("input", () => updateCloudContextReadout(el.value));
    }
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
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveSlashCursor(1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        moveSlashCursor(-1);
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        closeAllPopovers();
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
        e.preventDefault();
        selectSlashAtCursor();
        return;
      }
    }
    if (e.key === "Tab" && !e.shiftKey && !($("prompt-input").value || "").trim() && hasActiveSuggestion()) {
      e.preventDefault();
      acceptSuggestion();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
    else if (e.key === "Escape") closeAllPopovers();
  });

