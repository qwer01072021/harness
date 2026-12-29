// Personal Harness — core: state, $, invoke, dialogs, toast, utilities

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
  export const PERM_LABELS = { ask_all: "请求", default: "默认", auto: "自动", full: "极速" };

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
      next_turn_suggestion: false,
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

  export function playDoneChime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const now = ctx.currentTime;
      [[587.33, 0, 0.14], [880, 0.11, 0.22]].forEach(([freq, delay, dur]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + delay);
        gain.gain.setValueAtTime(0.0001, now + delay);
        gain.gain.exponentialRampToValueAtTime(0.11, now + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + delay);
        osc.stop(now + delay + dur + 0.02);
      });
    } catch (e) {}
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
    const mode = choice === "dark" || choice === "system" ? choice : "light";
    const resolved = mode === "system"
      ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : mode;
    document.documentElement.dataset.theme = resolved;
    try { localStorage.setItem("personal.harness.theme", mode); } catch (e) {}
    if ($("set-theme")) $("set-theme").value = mode;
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

