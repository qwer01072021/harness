// Personal Harness — optional local companion controller (no built-in assets)
// Only activates when the user manually places %APPDATA%/PersonalHarness/local-pet/pet.json.
import { $, appState, esc, invoke, tauriEvent, toast } from "./00-core.js";
import { attachPaths, renderAttachments } from "./40-nav-composer.js";
import { createNewConversation, dispatchPromptSubmission } from "./90-chat-serving.js";

let pack = null;
let petState = {
  mode: "desktop", // "desktop" | "window" | "off"
  size: 460,
  bubbles: true,
  alwaysOnTop: true,
  skipTaskbar: true,
  whisperAuto: true,
  x: null,
  y: null,
};

let blobUrls = new Map();
let avatarUrls = new Map();
let stickerUrls = new Map();
let avatarLoaded = false;
let loadingPromise = null;
let layerEl = null;
let cardEl = null;
let videoEl = null;
let bubbleEl = null;
let menuEl = null;
let bubbleTimer = 0;
let animState = "idle";
let activeBusy = false;
let lastThinkEmit = 0;

function pick(list) {
  if (!Array.isArray(list) || !list.length) return "";
  return String(list[Math.floor(Math.random() * list.length)] || "").trim();
}

function showInWindowBubble(text, ms = 3200) {
  if (!bubbleEl || !petState.bubbles || petState.mode !== "window" || !text) return;
  clearTimeout(bubbleTimer);
  bubbleEl.textContent = text;
  bubbleEl.hidden = false;
  bubbleTimer = setTimeout(() => { if (bubbleEl) bubbleEl.hidden = true; }, ms);
}

function hideInWindowBubble() {
  clearTimeout(bubbleTimer);
  if (bubbleEl) bubbleEl.hidden = true;
}

function base64ToBlobUrl(b64, mime = "video/webm") {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

async function ensureClipUrl(file) {
  if (!file) return "";
  if (blobUrls.has(file)) return blobUrls.get(file);
  const res = await invoke("read_local_pet_asset", { file });
  if (!res?.ok || !res.data_base64) return "";
  const url = base64ToBlobUrl(res.data_base64, res.mime || "video/webm");
  blobUrls.set(file, url);
  return url;
}

function revokeAllBlobs() {
  for (const url of blobUrls.values()) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  blobUrls.clear();
}

async function emitToPet(eventName, payload) {
  try {
    if (tauriEvent?.emit) await tauriEvent.emit(eventName, payload);
  } catch {}
}

async function saveState(patch = {}) {
  petState = { ...petState, ...patch };
  try { await invoke("save_local_pet_state", { state: petState }); } catch {}
  syncSettingsUI();
}

function isSleeping() {
  return animState === "sleep_start" || animState === "sleep_loop";
}

function clampInWindowSize(w) {
  return Math.min(440, Math.max(180, Number(w) || 256));
}

function applyInWindowGeometry() {
  if (!cardEl) return;
  const w = clampInWindowSize(petState.size);
  cardEl.style.width = `${w}px`;
}

async function playInWindowState(nextState, { speak = false, force = false } = {}) {
  if (!pack || !videoEl || petState.mode !== "window") return;
  if (isSleeping() && !force && !["sleep_start", "sleep_loop", "sleep_end"].includes(nextState)) return;
  const file = pack.animations?.[nextState] || pack.animations?.idle;
  if (!file) return;
  const isLoop = ["idle", "thinking", "working", "result", "waiting", "sleep_loop"].includes(nextState);
  const changed = animState !== nextState;
  animState = nextState;
  const url = await ensureClipUrl(file);
  if (!url || petState.mode !== "window" || animState !== nextState) return;
  if (videoEl.getAttribute("data-clip") !== file) {
    videoEl.setAttribute("data-clip", file);
    videoEl.src = url;
  }
  videoEl.loop = isLoop;
  videoEl.onended = () => {
    if (petState.mode !== "window") return;
    if (animState === "sleep_start") playInWindowState("sleep_loop", { force: true });
    else if (animState === "sleep_end") playInWindowState("idle", { force: true });
    else if (animState === "success" || animState === "error") playInWindowState(activeBusy ? "thinking" : "idle", { force: true });
  };
  try { await videoEl.play(); } catch {}
  if (speak && changed) {
    const line = pick(pack.texts?.[nextState]);
    if (line) showInWindowBubble(line);
  }
}

function buildInWindowDom() {
  layerEl = $("local-pet-layer");
  if (!layerEl || layerEl.dataset.built === "1") return;
  layerEl.dataset.built = "1";
  layerEl.innerHTML = `
    <div class="local-pet-card" id="local-pet-card">
      <div class="local-pet-bubble" id="local-pet-bubble" hidden></div>
      <div class="local-pet-toolbar">
        <button type="button" class="local-pet-btn" data-pet-action="pop" title="切到桌面置顶窗">⧉</button>
        <button type="button" class="local-pet-btn" data-pet-action="sleep" title="睡觉 / 唤醒">☾</button>
        <button type="button" class="local-pet-btn" data-pet-action="close" title="隐藏桌面伙伴">×</button>
      </div>
      <video class="local-pet-video" id="local-pet-video" autoplay loop muted playsinline disablepictureinpicture></video>
    </div>
    <div class="local-pet-menu" id="local-pet-menu" hidden>
      <button type="button" data-pet-menu="desktop">切到桌面置顶窗</button>
      <button type="button" data-pet-menu="sleep">睡觉 / 唤醒</button>
      <button type="button" data-pet-menu="hide">隐藏桌面伙伴</button>
    </div>
  `;
  cardEl = $("local-pet-card");
  videoEl = $("local-pet-video");
  bubbleEl = $("local-pet-bubble");
  menuEl = $("local-pet-menu");

  layerEl.querySelector("[data-pet-action='pop']")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setPetMode("desktop");
  });
  layerEl.querySelector("[data-pet-action='sleep']")?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePetSleep();
  });
  layerEl.querySelector("[data-pet-action='close']")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setPetMode("off");
  });
  cardEl.addEventListener("dblclick", () => {
    if (isSleeping()) togglePetSleep();
  });
  cardEl.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!menuEl) return;
    menuEl.hidden = false;
    menuEl.style.left = `${Math.min(window.innerWidth - 156, e.clientX)}px`;
    menuEl.style.top = `${Math.min(window.innerHeight - 116, e.clientY)}px`;
  });
  menuEl.querySelector("[data-pet-menu='desktop']")?.addEventListener("click", () => {
    menuEl.hidden = true;
    setPetMode("desktop");
  });
  menuEl.querySelector("[data-pet-menu='sleep']")?.addEventListener("click", () => {
    menuEl.hidden = true;
    togglePetSleep();
  });
  menuEl.querySelector("[data-pet-menu='hide']")?.addEventListener("click", () => {
    menuEl.hidden = true;
    setPetMode("off");
  });
  document.addEventListener("click", () => { if (menuEl) menuEl.hidden = true; });

  // Simple in-window drag
  let dragging = false;
  let sx = 0, sy = 0, ox = 0, oy = 0;
  cardEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest?.(".local-pet-btn")) return;
    const r = cardEl.getBoundingClientRect();
    dragging = true;
    sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
    cardEl.classList.add("is-dragging");
    cardEl.setPointerCapture?.(e.pointerId);
  });
  cardEl.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    cardEl.style.left = `${Math.max(-80, Math.min(window.innerWidth - 180, ox + (e.clientX - sx)))}px`;
    cardEl.style.top = `${Math.max(20, Math.min(window.innerHeight - 140, oy + (e.clientY - sy)))}px`;
    cardEl.style.right = "auto";
    cardEl.style.bottom = "auto";
  });
  const stop = () => { dragging = false; cardEl?.classList.remove("is-dragging"); };
  cardEl.addEventListener("pointerup", stop);
  cardEl.addEventListener("pointercancel", stop);
}

function hideInWindowLayer() {
  hideInWindowBubble();
  if (layerEl) layerEl.hidden = true;
  if (videoEl) {
    videoEl.pause();
    videoEl.removeAttribute("src");
    videoEl.removeAttribute("data-clip");
    videoEl.load();
  }
  revokeAllBlobs();
}

function syncSettingsUI() {
  const row = $("pet-setting-row");
  if (!row) return;
  if (!pack) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  const titleEl = $("pet-setting-title");
  if (titleEl) titleEl.textContent = pack.name ? `桌面伙伴（${pack.name}）` : "桌面伙伴";
  const modeSel = $("pet-mode-select");
  if (modeSel) modeSel.value = petState.mode;
  const sizeInput = $("pet-size-input");
  const sizeVal = $("pet-size-val");
  if (sizeInput) sizeInput.value = String(clampInWindowSize(petState.size));
  if (sizeVal) sizeVal.textContent = `${clampInWindowSize(petState.size)} px`;
  const bt = $("pet-bubble-toggle");
  if (bt) bt.checked = Boolean(petState.bubbles);
  const wt = $("pet-whisper-toggle");
  if (wt) wt.checked = Boolean(petState.whisperAuto);
  const tt = $("pet-top-toggle");
  if (tt) tt.checked = Boolean(petState.alwaysOnTop);
}

function bindSettingsControls() {
  $("pet-mode-select")?.addEventListener("change", (e) => {
    setPetMode(String(e.target.value || "off"));
  });
  $("pet-size-input")?.addEventListener("input", (e) => {
    const w = clampInWindowSize(e.target.value);
    petState.size = w;
    const valEl = $("pet-size-val");
    if (valEl) valEl.textContent = `${w} px`;
    if (petState.mode === "window") applyInWindowGeometry();
    if (petState.mode === "desktop") emitToPet("pet:command", { cmd: "set_size", size: w });
  });
  $("pet-size-input")?.addEventListener("change", () => saveState({ size: petState.size }));
  $("pet-bubble-toggle")?.addEventListener("change", async (e) => {
    const val = Boolean(e.target.checked);
    await saveState({ bubbles: val });
    if (!val) hideInWindowBubble();
    emitToPet("pet:command", { cmd: "set_bubbles", bubbles: val });
  });
  $("pet-whisper-toggle")?.addEventListener("change", async (e) => {
    const val = Boolean(e.target.checked);
    await saveState({ whisperAuto: val });
    emitToPet("pet:command", { cmd: "set_whisper_auto", whisperAuto: val });
  });
  $("pet-top-toggle")?.addEventListener("change", async (e) => {
    const val = Boolean(e.target.checked);
    await saveState({ alwaysOnTop: val });
    emitToPet("pet:command", { cmd: "set_always_on_top", alwaysOnTop: val });
  });
  $("pet-whisper-btn")?.addEventListener("click", () => emitToPet("pet:command", { cmd: "whisper" }));
  $("pet-sleep-btn")?.addEventListener("click", togglePetSleep);
  $("pet-reset-btn")?.addEventListener("click", async () => {
    await saveState({ x: null, y: null });
    if (petState.mode === "desktop") {
      await invoke("reset_local_pet_position");
    } else if (cardEl) {
      cardEl.style.left = "auto";
      cardEl.style.top = "auto";
      cardEl.style.right = "14px";
      cardEl.style.bottom = "76px";
    }
  });
}

export async function setPetMode(nextMode) {
  if (!pack) return;
  const mode = ["desktop", "window", "off"].includes(nextMode) ? nextMode : "off";
  await saveState({ mode });

  if (mode === "off") {
    hideInWindowLayer();
    try { await invoke("close_local_pet_window"); } catch {}
    return;
  }
  if (mode === "desktop") {
    hideInWindowLayer();
    try {
      await invoke("open_local_pet_window");
      setTimeout(() => {
        emitToPet("pet:command", { cmd: "set_theme", theme: document.documentElement.dataset.theme || "light" });
      }, 350);
    } catch {
      // Fallback gracefully if standalone window fails
      await saveState({ mode: "window" });
      buildInWindowDom();
      if (layerEl) layerEl.hidden = false;
      applyInWindowGeometry();
      playInWindowState("idle", { force: true });
    }
    return;
  }
  // mode === "window"
  try { await invoke("close_local_pet_window"); } catch {}
  buildInWindowDom();
  if (layerEl) layerEl.hidden = false;
  applyInWindowGeometry();
  await playInWindowState(isSleeping() ? "sleep_loop" : "idle", { force: true });
}

export function isPetLoaded() {
  return Boolean(pack);
}

export function isPetEnabled() {
  return Boolean(pack && petState.mode !== "off");
}

export function setPetEnabled(on) {
  return setPetMode(on ? (petState.mode === "off" ? "desktop" : petState.mode) : "off");
}

export function togglePetSleep() {
  if (!pack || petState.mode === "off") return;
  if (petState.mode === "desktop") {
    emitToPet("pet:command", { cmd: "toggle_sleep" });
    return;
  }
  playInWindowState(isSleeping() ? "sleep_end" : "sleep_start", { speak: true, force: true });
}

async function preloadCompanionAvatars() {
  const map = pack?.avatars;
  const stkStateMap = pack?.stickers?.byState;
  const fileCache = new Map();
  const loadImg = async (file) => {
    if (!file || typeof file !== "string") return "";
    if (fileCache.has(file)) return fileCache.get(file);
    const res = await invoke("read_local_pet_image", { file });
    if (res?.ok && res.data_base64) {
      const url = base64ToBlobUrl(res.data_base64, res.mime || "image/png");
      fileCache.set(file, url);
      return url;
    }
    return "";
  };

  if (map && typeof map === "object") {
    const entries = Object.entries(map).filter(([, f]) => typeof f === "string" && f.trim());
    await Promise.allSettled(entries.map(async ([key, file]) => {
      const url = await loadImg(file);
      if (url) avatarUrls.set(key, url);
    }));
  }
  if (stkStateMap && typeof stkStateMap === "object") {
    const allStkFiles = [...new Set(Object.values(stkStateMap).flat().filter((f) => typeof f === "string" && f.trim()))];
    await Promise.allSettled(allStkFiles.map(async (file) => {
      const url = await loadImg(file);
      if (url) stickerUrls.set(file, url);
    }));
  }
  if (avatarUrls.size > 0) {
    avatarLoaded = true;
    document.body.classList.add("has-pet-avatars");
    syncAllChatAvatars();
  }
}

function pickStickerForChat(state, textHint = "") {
  const cfg = pack?.stickers?.byState;
  if (!cfg || stickerUrls.size === 0) return "";
  let pool = [];
  if (textHint) {
    if (/截图|图片|照片|留影/.test(textHint)) pool = cfg.camera || [];
    else if (/摩拉|余额|预算|费用/.test(textHint)) pool = cfg.mora || [];
    else if (/吃饭|饿|午饭|晚饭|早餐|甜甜花/.test(textHint)) pool = cfg.meal || [];
    else if (/喝水|饮品|咖啡|奶茶|茶/.test(textHint)) pool = cfg.drink || [];
    else if (/抱抱|安慰|贴贴/.test(textHint)) pool = ["image (27).png"];
    else if (/睡|晚安|熬夜|休息/.test(textHint)) pool = cfg.sleep || [];
  }
  if (!pool.length) pool = cfg[state] || [];
  const valid = pool.filter((f) => stickerUrls.has(f));
  if (!valid.length) return "";
  return stickerUrls.get(valid[Math.floor(Math.random() * valid.length)]) || "";
}

function stampCardSticker(cardEl, state, textHint = "") {
  if (!cardEl || !stickerUrls.size) return;
  const bodyCol = cardEl.querySelector(".msg-body-col");
  if (!bodyCol) return;
  let badge = bodyCol.querySelector(".msg-sticker-stamp");
  const imgExisting = badge?.querySelector("img");
  // Prevent rapid flickering during streaming events in the same state (e.g. `thinking` tokens).
  if (badge && imgExisting?.getAttribute("src") && cardEl.dataset.stickerState === state && state !== "success") {
    return;
  }
  const url = pickStickerForChat(state, textHint);
  if (!url) return;
  if (!badge) {
    badge = document.createElement("button");
    badge.type = "button";
    badge.className = "msg-sticker-stamp";
    badge.title = "点一下换一张派蒙表情包";
    badge.innerHTML = `<img alt="" />`;
    badge.addEventListener("click", (e) => {
      e.stopPropagation();
      const all = [...stickerUrls.values()];
      if (!all.length) return;
      const next = all[Math.floor(Math.random() * all.length)];
      badge.querySelector("img").src = next;
      badge.classList.remove("is-pop");
      void badge.offsetWidth;
      badge.classList.add("is-pop");
    });
    bodyCol.appendChild(badge);
  }
  const img = badge.querySelector("img");
  if (img && img.src !== url) img.src = url;
  cardEl.dataset.stickerState = state;
  badge.classList.remove("is-pop");
  void badge.offsetWidth;
  badge.classList.add("is-pop");
}

export function getCompanionName() {
  return pack?.name || "伙伴";
}

export function getCompanionAvatarUrl(state = "default") {
  if (!avatarLoaded) return "";
  return avatarUrls.get(state) || avatarUrls.get("default") || avatarUrls.get("idle") || "";
}

export function applyAvatarToAssistantCard(cardEl, state = "idle") {
  if (!cardEl || !avatarLoaded) return;
  const url = getCompanionAvatarUrl(state);
  if (!url) return;
  cardEl.dataset.avatarState = state;
  const img = cardEl.querySelector(".msg-avatar-img");
  if (img && img.src !== url) img.src = url;
  const nameEl = cardEl.querySelector(".msg-sender-name");
  if (nameEl) nameEl.textContent = getCompanionName();
}

export function syncAllChatAvatars() {
  if (!avatarLoaded) return;
  document.querySelectorAll(".msg--assistant").forEach((el) => {
    const st = el.dataset.avatarState || "idle";
    applyAvatarToAssistantCard(el, st);
  });
  const welcomeImg = document.querySelector("#empty-state .welcome-mark img");
  const wUrl = getCompanionAvatarUrl("welcome") || getCompanionAvatarUrl("default");
  if (welcomeImg && wUrl) {
    welcomeImg.src = wUrl;
    welcomeImg.closest(".welcome-mark")?.classList.add("is-pet-avatar");
  }
}

function updateActiveAssistantAvatar(eventName, extra = {}) {
  if (!avatarLoaded) return;
  const activeCard = appState.activeAssistant?.card;
  if (!activeCard) return;
  let state = "idle";
  if (eventName === "thinking") state = "thinking";
  else if (eventName === "working") {
    const tool = String(extra?.toolName || "").toLowerCase();
    state = /read|search|glob|list|grep|browser|fetch/.test(tool) ? "search" : "working";
  } else if (eventName === "result") state = "result";
  else if (eventName === "waiting") state = "waiting";
  else if (eventName === "success") state = "success";
  else if (eventName === "error") state = "error";
  if (state === "thinking" && activeCard.dataset.avatarState === "thinking") return;
  applyAvatarToAssistantCard(activeCard, state);
  if (["thinking", "waiting", "success", "error"].includes(state)) {
    const hint = state === "success" ? (appState.activeAssistant?.answerText || "") : "";
    stampCardSticker(activeCard, state, hint);
  }
}

export function onPetEvent(eventName, extra = {}) {
  updateActiveAssistantAvatar(eventName, extra);
  if (!pack || petState.mode === "off") return;
  if (petState.mode === "desktop") {
    emitToPet("pet:event", { state: eventName, ...extra });
    return;
  }
  if (eventName === "thinking") {
    activeBusy = true;
    const now = Date.now();
    if (animState === "thinking" && now - lastThinkEmit < 6000) return;
    lastThinkEmit = now;
    playInWindowState("thinking", { speak: true });
  } else if (eventName === "working" || eventName === "result" || eventName === "waiting") {
    activeBusy = true;
    playInWindowState(eventName, { speak: eventName !== "result" });
  } else if (eventName === "success" || eventName === "error") {
    activeBusy = false;
    playInWindowState(eventName, { speak: true });
  }
}

export function getPetPaletteActions() {
  if (!pack) return [];
  const label = pack.name ? `桌面伙伴（${pack.name}）` : "桌面伙伴";
  const items = [
    {
      group: "桌面伙伴",
      title: petState.mode === "off" ? `开启${label}（桌面置顶）` : `关闭${label}`,
      hint: "本地可选",
      run: () => setPetMode(petState.mode === "off" ? "desktop" : "off"),
    },
  ];
  if (petState.mode !== "off") {
    items.push(
      {
        group: "桌面伙伴",
        title: `${label}：对话派活`,
        hint: "C",
        run: () => emitToPet("pet:command", { cmd: "chat" }),
      },
      {
        group: "桌面伙伴",
        title: `${label}：人设与偏好`,
        hint: "P",
        run: () => emitToPet("pet:command", { cmd: "persona" }),
      },
      {
        group: "桌面伙伴",
        title: petState.mode === "desktop" ? `切回主窗口内显示` : `弹出为桌面置顶窗`,
        hint: "切换模式",
        run: () => setPetMode(petState.mode === "desktop" ? "window" : "desktop"),
      },
      {
        group: "桌面伙伴",
        title: `${label}：碎碎念一句`,
        hint: "T",
        run: () => emitToPet("pet:command", { cmd: "whisper" }),
      },
      {
        group: "桌面伙伴",
        title: `${label}：快捷待办`,
        hint: "D",
        run: () => emitToPet("pet:command", { cmd: "todo" }),
      },
      {
        group: "桌面伙伴",
        title: `${label}：同步便签`,
        hint: "N",
        run: () => emitToPet("pet:command", { cmd: "notes" }),
      },
      {
        group: "桌面伙伴",
        title: `${label}：睡觉 / 唤醒`,
        hint: "Z",
        run: () => togglePetSleep(),
      },
    );
  }
  return items;
}

export async function initLocalPet() {
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    try {
      const res = await invoke("get_local_pet_pack");
      if (!res?.ok || !res.pack?.animations) {
        pack = null;
        syncSettingsUI();
        return;
      }
      pack = res.pack;
      const saved = await invoke("get_local_pet_state");
      if (saved?.ok && saved.state) {
        petState = { ...petState, ...saved.state };
      } else {
        petState.size = Number(pack.defaultSize || 460);
        petState.mode = pack.defaultMode || "desktop";
      }

      bindSettingsControls();
      syncSettingsUI();

      // Listen for hide/mode changes & task dispatch from standalone desktop pet window
      if (tauriEvent?.listen) {
        await tauriEvent.listen("pet:sync_state", ({ payload }) => {
          if (payload?.mode) {
            petState.mode = payload.mode;
            syncSettingsUI();
          }
        });
        await tauriEvent.listen("pet:dispatch_task", async ({ payload }) => {
          if (!payload) return;
          try {
            if (payload.newConv) {
              await createNewConversation();
            }
            if (Array.isArray(payload.files) && payload.files.length) {
              await attachPaths(payload.files);
            }
            if (Array.isArray(payload.images) && payload.images.length) {
              for (const img of payload.images) {
                if (img?.data_url) {
                  appState.attachments.push({ kind: "image", name: img.name || "桌宠贴图.png", data_url: img.data_url });
                }
              }
              renderAttachments();
            }
            const text = String(payload.text || "").trim();
            if (!text && !appState.attachments.length) return;
            // Auto-start local engine if offline and cloud isn't enabled
            if (!appState.settings?.cloud_enabled && !appState.runningEngine && appState.selectedConfig) {
              try {
                await invoke("start_engine", {
                  configPath: appState.selectedConfig.path,
                  port: appState.selectedConfig.port,
                  modelName: appState.selectedConfig.model_name,
                });
              } catch {}
            }
            await dispatchPromptSubmission(text || "请帮我看看这张图片", appState.attachments || []);
          } catch (err) {
            emitToPet("pet:event", { state: "error" });
          }
        });
      }

      // Sync theme changes to standalone pet window
      const observer = new MutationObserver(() => {
        if (petState.mode === "desktop") {
          emitToPet("pet:command", { cmd: "set_theme", theme: document.documentElement.dataset.theme || "light" });
        }
      });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

      initPetNotesDock();
      preloadCompanionAvatars().catch(() => {});

      if (petState.mode === "desktop") {
        await setPetMode("desktop");
      } else if (petState.mode === "window") {
        await setPetMode("window");
      }
    } catch {
      pack = null;
      syncSettingsUI();
    }
  })();
  return loadingPromise;
}

// ---------- Synced Pet Notes & Todos Right-Dock Pane ----------
let dockNotes = [];
let dockTodos = [];
let dockEditingNoteId = "";
let dockBound = false;

function formatDockDue(dueAt, done) {
  if (!dueAt || done) return "";
  const diffMs = dueAt - Date.now();
  if (diffMs <= 0) return "已到期";
  const mins = Math.ceil(diffMs / 60000);
  if (mins < 60) return `剩${mins}分`;
  const d = new Date(dueAt);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function renderDockNotes() {
  const wrap = $("pn-notes-list");
  if (!wrap) return;
  if (!dockNotes.length) {
    wrap.innerHTML = `<div class="muted" style="font-size:12px;padding:10px 4px;text-align:center;">暂无便签，新建或从桌面伙伴录入后会实时同步。</div>`;
    return;
  }
  const sorted = [...dockNotes].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  });
  wrap.innerHTML = sorted.map((n) => `
    <div class="pn-card${n.pinned ? " is-pinned" : ""}" data-pn-id="${esc(n.id)}">
      <div class="pn-card__head">
        <strong class="pn-card__title">${n.pinned ? "📌 " : ""}${esc(n.title || (n.body || "").split("\n")[0]?.slice(0, 28) || "无标题便签")}</strong>
        <div class="row-gap-xs">
          <button class="st-btn st-btn--xs" type="button" data-pn-act="send" title="填入主对话">发送</button>
          <button class="st-btn st-btn--xs" type="button" data-pn-act="mem" title="存入全局记忆">存记忆</button>
          <button class="st-btn st-btn--xs" type="button" data-pn-act="edit">编辑</button>
          <button class="st-btn st-btn--xs st-btn--danger" type="button" data-pn-act="del">删</button>
        </div>
      </div>
      ${n.body ? `<div class="pn-card__body">${esc(n.body.slice(0, 240))}</div>` : ""}
    </div>`).join("");

  wrap.querySelectorAll("[data-pn-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.closest(".pn-card")?.dataset.pnId;
      const n = dockNotes.find((x) => x.id === id);
      if (!n) return;
      const act = btn.dataset.pnAct;
      if (act === "edit") {
        dockEditingNoteId = id;
        $("pn-note-title").value = n.title || "";
        $("pn-note-body").value = n.body || "";
        $("pn-note-pin").checked = Boolean(n.pinned);
        $("pn-note-editor").hidden = false;
        $("pn-note-body").focus();
      } else if (act === "del") {
        dockNotes = dockNotes.filter((x) => x.id !== id);
        await invoke("save_local_pet_notes", { notes: dockNotes });
        renderDockNotes();
      } else if (act === "send") {
        const text = [n.title ? `【${n.title}】` : "", n.body || ""].filter(Boolean).join("\n").trim();
        const ta = $("prompt-input");
        if (ta && text) {
          ta.value = ta.value ? `${ta.value}\n\n${text}` : text;
          ta.focus();
          toast("已填入主对话输入框");
        }
      } else if (act === "mem") {
        const key = (n.title || `pet_note_${n.id.slice(-6)}`).replace(/[^\w\u4e00-\u9fa5_-]+/g, "_").slice(0, 32);
        const r = await invoke("save_memory_note", { scope: "global", key, content: n.body || "" });
        if (r?.ok) toast(`已写入长期记忆：${key}`);
        else toast(`写入失败：${r?.error || "未知错误"}`);
      }
    });
  });
}

function renderDockTodos() {
  const wrap = $("pn-todos-list");
  if (!wrap) return;
  if (!dockTodos.length) {
    wrap.innerHTML = `<div class="muted" style="font-size:12px;padding:10px 4px;text-align:center;">暂无待办。</div>`;
    return;
  }
  const sorted = [...dockTodos].sort((a, b) => {
    if (Number(a.done) !== Number(b.done)) return Number(a.done) - Number(b.done);
    return Number(a.dueAt || Infinity) - Number(b.dueAt || Infinity);
  });
  wrap.innerHTML = sorted.map((it) => {
    const dueTxt = formatDockDue(it.dueAt, it.done);
    const overdue = it.dueAt && !it.done && it.dueAt <= Date.now();
    return `
      <div class="pn-todo${it.done ? " is-done" : ""}" data-td-id="${esc(it.id)}">
        <input type="checkbox" ${it.done ? "checked" : ""} data-td-chk />
        <span class="pn-todo__txt">${esc(it.text || "")}</span>
        ${dueTxt ? `<span class="pn-todo__due${overdue ? " is-overdue" : ""}">${esc(dueTxt)}</span>` : ""}
        <button class="st-btn st-btn--xs" type="button" data-td-del>×</button>
      </div>`;
  }).join("");

  wrap.querySelectorAll("[data-td-chk]").forEach((chk) => {
    chk.addEventListener("change", async () => {
      const id = chk.closest(".pn-todo")?.dataset.tdId;
      const it = dockTodos.find((x) => x.id === id);
      if (!it) return;
      it.done = chk.checked;
      await invoke("save_local_pet_todos", { todos: dockTodos });
      renderDockTodos();
    });
  });
  wrap.querySelectorAll("[data-td-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.closest(".pn-todo")?.dataset.tdId;
      dockTodos = dockTodos.filter((x) => x.id !== id);
      await invoke("save_local_pet_todos", { todos: dockTodos });
      renderDockTodos();
    });
  });
}

async function refreshPetNotesDock() {
  try {
    const [nr, tr] = await Promise.all([
      invoke("get_local_pet_notes"),
      invoke("get_local_pet_todos"),
    ]);
    dockNotes = Array.isArray(nr?.notes) ? nr.notes : [];
    dockTodos = Array.isArray(tr?.todos) ? tr.todos : [];
    renderDockNotes();
    renderDockTodos();
  } catch {}
}

function initPetNotesDock() {
  if (dockBound) return;
  dockBound = true;
  document.addEventListener("pet:refresh_dock", refreshPetNotesDock);
  document.addEventListener("pet:sync_avatars", syncAllChatAvatars);

  $("pn-note-new-btn")?.addEventListener("click", () => {
    dockEditingNoteId = "";
    $("pn-note-title").value = "";
    $("pn-note-body").value = "";
    $("pn-note-pin").checked = false;
    $("pn-note-editor").hidden = false;
    $("pn-note-body").focus();
  });
  $("pn-note-cancel")?.addEventListener("click", () => {
    dockEditingNoteId = "";
    $("pn-note-editor").hidden = true;
  });
  $("pn-note-save")?.addEventListener("click", async () => {
    const title = $("pn-note-title").value.trim();
    const body = $("pn-note-body").value;
    const pinned = $("pn-note-pin").checked;
    if (!title && !body.trim()) { toast("请输入标题或正文"); return; }
    if (dockEditingNoteId) {
      const n = dockNotes.find((x) => x.id === dockEditingNoteId);
      if (n) { n.title = title; n.body = body; n.pinned = pinned; n.updatedAt = Date.now(); }
    } else {
      dockNotes.unshift({
        id: `n-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        title,
        body,
        pinned,
        updatedAt: Date.now(),
      });
    }
    dockEditingNoteId = "";
    $("pn-note-editor").hidden = true;
    await invoke("save_local_pet_notes", { notes: dockNotes });
    renderDockNotes();
    toast("便签已同步到桌面伙伴");
  });

  $("pn-todo-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("pn-todo-input");
    const text = input.value.trim();
    if (!text) return;
    const mins = Number($("pn-todo-due").value || 0);
    dockTodos.unshift({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      text,
      done: false,
      dueAt: mins > 0 ? Date.now() + mins * 60000 : null,
      reminded: false,
    });
    input.value = "";
    $("pn-todo-due").value = "";
    await invoke("save_local_pet_todos", { todos: dockTodos });
    renderDockTodos();
  });

  if (tauriEvent?.listen) {
    tauriEvent.listen("pet:notes_updated", ({ payload }) => {
      if (Array.isArray(payload)) { dockNotes = payload; renderDockNotes(); }
    });
    tauriEvent.listen("pet:todos_updated", ({ payload }) => {
      if (Array.isArray(payload)) { dockTodos = payload; renderDockTodos(); }
    });
  }
}
