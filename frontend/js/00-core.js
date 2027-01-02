// Personal Harness — core: state, $, invoke, dialogs, toast, utilities
import { applyArchonThemeVisuals } from "./98-archon-themes.js";

  export const tauriCore = window.__TAURI__?.core;
  export const tauriEvent = window.__TAURI__?.event;
  export const tauriDialog = window.__TAURI__?.dialog;
  export const $ = (id) => document.getElementById(id);

  export async function invoke(cmd, args = {}) {
    if (!tauriCore?.invoke) {
      throw new Error("请在 Tauri 桌面环境中运行此客户端");
    }
    return tauriCore.invoke(cmd, args);
  }

  // Adds visible feedback to every refresh button: 刷新中… → 已刷新 / 刷新失败.
  export async function runRefresh(btn, fn, { busyText = "刷新中…", doneText = "已刷新", failText = "刷新失败" } = {}) {
    if (!btn || btn.dataset.refreshBusy === "1") return;
    const original = btn.textContent;
    btn.dataset.refreshBusy = "1";
    btn.disabled = true;
    btn.textContent = busyText;
    btn.title = "";
    let ok = false;
    try {
      await fn();
      ok = true;
    } catch (err) {
      btn.title = String(err || "未知错误");
    } finally {
      btn.textContent = ok ? doneText : failText;
      setTimeout(() => {
        btn.textContent = original;
        btn.disabled = false;
        btn.dataset.refreshBusy = "";
      }, ok ? 900 : 1800);
    }
  }

  export const STORAGE_CONVS = "personal.harness.conversations.v1";
  export const STORAGE_DAILY = "personal.harness.daily_tokens.v1";
  export const EFFORT_LABELS = { xhigh: "深度", high: "高", medium: "中", low: "低", off: "关闭" };
  export const PERM_LABELS = { ask_all: "请求", default: "默认", auto: "自动", guard: "护航", full: "极速" };

  export const appState = {
    configs: [],
    selectedIdx: 0,
    selectedConfig: null,
    plugins: [],
    mcpServers: [],
    harness: null,
    harnessWorkdir: "",
    workdir: "",
    busy: false,
    reasoningEffort: "high",
    permissionMode: "default",
    attachments: [],
    conversations: [],
    activeConvId: null,
    activeAssistant: null,
    activeTab: "chat",
    runningEngine: false,
    maxContext: 262144,
    lastMetrics: {},
    searchQuery: "",
    monAllRequests: false,
    monTimer: null,
    lastBrowserFrame: null,
    wsSubPath: ".",
    activeDockTab: null,
    dockFilesPath: ".",
    termCwd: "",
    termHistory: [],
    termHistIdx: -1,
    sideChatMessages: [],
    pendingQuote: null,
    servingState: null,
    servingFilter: "all",
    srvTimer: null,
    liveTimer: null,
    queuedMessages: [],
    appVersion: "",
    updateState: { status: "idle", info: null, progress: null, error: "" },
    dirs: { install_dir: "", data_dir: "", plugins_dir: "" },
    settings: {
      language: "zh-CN",
      theme: "light",
      while_busy: "wait",
      done_sound: false,
      approval_notify: true,
      minimize_to_tray: false,
      auto_start: false,
      auto_load_model: false,
      auto_chat_title: true,
      next_turn_suggestion: true,
      hide_failed_tools: false,
      number_quotes: false,
      font_mode: "roman_cn",
      reading_font_size: 14,
      ui_scale: 100,
      reply_width: "comfortable",
      density: "comfortable",
      focus_mode: false,
      workspace_layout: "engineering",
      layout_sync_tools: true,
      default_permission_mode: "default",
      default_reasoning_effort: "high",
      compact_threshold_pct: 80,
      auto_compact_mode: "auto",
      electricity_price: 0.55,
      max_tool_rounds: 25,
      last_profile_id: "",
      background_data_url: "",
      background_name: "",
      background_opacity: 100,
      background_blur: 0,
      background_fit: "cover",
      auto_check_update: true,
      skipped_update_version: "",
      update_channel_url: "",
    },
  };

  // 全局状态的唯一写入口：所有对 appState 的修改都必须经过这里，
  // 便于集中做持久化、日志与不变量校验。
  export function patchState(updates) {
    Object.assign(appState, updates);
  }

  // ---- In-App Safe Modal Dialog (replaces native window.confirm / window.prompt) ----
  export function openAppDialog({ title = "确认", msg = "", withInput = false, defaultValue = "", okText = "确定", danger = false }) {
    return new Promise((resolve) => {
      const modal = $("app-dialog-modal");
      const titleEl = $("app-dialog-title");
      const msgEl = $("app-dialog-msg");
      const inputEl = $("app-dialog-input");
      const okBtn = $("app-dialog-ok");
      const cancelBtn = $("app-dialog-cancel");
      const closeBtn = $("app-dialog-close");

      titleEl.textContent = title;
      msgEl.textContent = msg;
      inputEl.hidden = !withInput;
      inputEl.value = withInput ? String(defaultValue ?? "") : "";
      okBtn.textContent = okText;
      okBtn.className = danger ? "st-btn st-btn--sm st-btn--danger" : "st-btn st-btn--sm st-btn--primary";
      modal.hidden = false;

      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        modal.hidden = true;
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        closeBtn.removeEventListener("click", onCancel);
        modal.removeEventListener("click", onBackdrop);
        window.removeEventListener("keydown", onKey, true);
        resolve(val);
      };
      const onOk = () => done(withInput ? inputEl.value : true);
      const onCancel = () => done(withInput ? null : false);
      const onBackdrop = (e) => { if (e.target === modal) onCancel(); };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onCancel(); }
        else if (e.key === "Enter" && withInput && document.activeElement === inputEl) { e.preventDefault(); onOk(); }
      };

      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      closeBtn.addEventListener("click", onCancel);
      modal.addEventListener("click", onBackdrop);
      window.addEventListener("keydown", onKey, true);
      setTimeout(() => {
        if (withInput) { inputEl.focus(); inputEl.select(); }
        else cancelBtn.focus();
      }, 20);
    });
  }
  export const appConfirm = (opts) => openAppDialog({ ...opts, withInput: false });
  export const appPrompt = (opts) => openAppDialog({ ...opts, withInput: true });

  export function toast(msg, type) {
    let wrap = $("toast-wrap");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = "toast-wrap";
      document.body.append(wrap);
    }
    if (!type) type = /失败|错误|无法|拒绝/.test(String(msg)) ? "error" : "info";
    const el = document.createElement("div");
    el.className = "toast toast--" + type;
    el.textContent = String(msg);
    wrap.append(el);
    requestAnimationFrame(() => el.classList.add("is-show"));
    setTimeout(() => {
      el.classList.remove("is-show");
      setTimeout(() => el.remove(), 250);
    }, type === "error" ? 5000 : 3200);
  }

  export function stripWinPrefix(p) {
    return String(p || "").replace(/^\\\\\?\\UNC\\/, "\\\\").replace(/^\\\\\?\\/, "");
  }

  function playToneSequence(notes, wave = "sine", peak = 0.11) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const now = ctx.currentTime;
      notes.forEach(([freq, delay, dur]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = wave;
        osc.frequency.setValueAtTime(freq, now + delay);
        gain.gain.setValueAtTime(0.0001, now + delay);
        gain.gain.exponentialRampToValueAtTime(peak, now + delay + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + delay);
        osc.stop(now + delay + dur + 0.025);
      });
    } catch (e) {}
  }

  export function playDoneChime() {
    // Warm ascending triad (C5 -> E5 -> G5)
    playToneSequence([[523.25, 0, 0.13], [659.25, 0.1, 0.13], [783.99, 0.2, 0.24]], "sine", 0.11);
  }

  export function playApprovalChime() {
    // Alert double-ping for tool permission elevation (F5 -> Bb5 -> Bb5)
    playToneSequence([[698.46, 0, 0.09], [932.33, 0.13, 0.15], [932.33, 0.33, 0.16]], "triangle", 0.085);
  }

  export function playQuestionChime() {
    // Gentle rising inquisitive chime for user decisions (A4 -> D5 -> E5)
    playToneSequence([[440, 0, 0.11], [587.33, 0.13, 0.11], [659.25, 0.26, 0.2]], "sine", 0.1);
  }

  export function notifyBackground(title, body) {
    try {
      if (!appState.settings.approval_notify) return;
      if (!document.hidden && document.hasFocus()) return;
      if ("Notification" in window) {
        if (Notification.permission === "granted") {
          new Notification(title, { body });
        } else if (Notification.permission !== "denied") {
          Notification.requestPermission().then((perm) => {
            if (perm === "granted") new Notification(title, { body });
          });
        }
      }
    } catch (e) {}
  }

  export async function applyThemeChoice(choice, syncBackend = true) {
    const allowed = ["light", "dark", "starlight", "life", "death", "time", "space", "reason", "system"];
    const mode = allowed.includes(choice) ? choice : "light";
    const resolved = mode === "system"
      ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : mode;
    document.documentElement.dataset.theme = resolved;
    try { localStorage.setItem("personal.harness.theme", mode); } catch (e) {}
    if ($("set-theme")) $("set-theme").value = mode;
    try { applyArchonThemeVisuals(resolved); } catch (e) {}
    if (syncBackend) {
      try { await invoke("set_window_theme", { theme: mode }); } catch (e) {}
    }
  }

  export function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  export function loadDailyTokens() {
    try {
      const obj = JSON.parse(localStorage.getItem(STORAGE_DAILY) || "{}");
      if (obj.date === todayKey() && typeof obj.tokens === "number") return obj.tokens;
    } catch (e) {}
    return 0;
  }

  export function addDailyTokens(delta) {
    if (!delta || delta <= 0) return loadDailyTokens();
    const next = loadDailyTokens() + delta;
    try {
      localStorage.setItem(STORAGE_DAILY, JSON.stringify({ date: todayKey(), tokens: next }));
    } catch (e) {}
    return next;
  }

  export function fmtTokens(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  export function fmtAge(ts) {
    if (!ts) return "";
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  export function fmtSecs(ms) {
    const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m} 分 ${r} 秒`;
    }
    return `${s} 秒`;
  }

  // Crisp monochrome Lucide-style inline SVG icon set
  const UI_ICON_PATHS = {
    folder: `<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>`,
    file: `<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>`,
    globe: `<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>`,
    compact: `<path d="M4 14h16"/><path d="M4 10h16"/><path d="m9 5 3 3 3-3"/><path d="m9 19 3-3 3 3"/>`,
    paperclip: `<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>`,
    repeat: `<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>`,
    check: `<path d="M20 6 9 17l-5-5"/>`,
    circle: `<circle cx="12" cy="12" r="9"/>`,
    loader: `<path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="M12 18v4"/><path d="m4.9 19.1 2.9-2.9"/><path d="M2 12h4"/><path d="m4.9 4.9 2.9 2.9"/>`,
    inject: `<path d="M12 5v14"/><path d="M5 12h14"/>`,
    shuffle: `<path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/>`,
    timer: `<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2"/><path d="M5 3 2 6"/><path d="m22 6-3-3"/><path d="M12 2v3"/>`,
    trending: `<path d="M22 7 13.5 15.5 8.5 10.5 2 17"/><path d="M16 7h6v6"/>`,
    monitor: `<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>`,
    plus: `<path d="M12 5v14"/><path d="M5 12h14"/>`,
    x: `<path d="M18 6 6 18"/><path d="m6 6 12 12"/>`,
    chevronDown: `<path d="m6 9 6 6 6-6"/>`,
    chevronRight: `<path d="m9 18 6-6-6-6"/>`,
    pin: `<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>`,
    moreVertical: `<circle cx="12" cy="5" r="1.35"/><circle cx="12" cy="12" r="1.35"/><circle cx="12" cy="19" r="1.35"/>`,
    edit: `<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>`,
    archive: `<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="m9.5 13 2.5 2.5 2.5-2.5"/><path d="M12 10.5v5"/>`,
    unarchive: `<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="m9.5 13 2.5-2.5 2.5 2.5"/><path d="M12 16v-5.5"/>`,
    trash: `<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6M14 11v6"/>`,
    copy: `<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>`,
    gitFork: `<circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9"/><path d="M12 12v3"/>`,
    download: `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>`,
    messageDot: `<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4c0-1.1.9-2 2-2h8"/><circle cx="19" cy="5" r="3"/>`,
    panelRight: `<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>`,
    terminal: `<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>`,
    diff: `<path d="M12 3v14"/><path d="M5 10h14"/><path d="M5 21h14"/>`,
    sidechat: `<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>`,
    arrowLeft: `<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>`,
    folderOpen: `<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>`,
    search: `<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>`,
    plug: `<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>`,
    spark: `<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>`,
    layers: `<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>`,
  };
  export function uiIcon(name, cls = "") {
    const body = UI_ICON_PATHS[name] || UI_ICON_PATHS.circle;
    return `<svg class="ui-ico${cls ? " " + cls : ""}" viewBox="0 0 24 24" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  export function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

