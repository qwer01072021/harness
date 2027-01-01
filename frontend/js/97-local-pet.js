// Personal Harness — optional local companion controller (no built-in assets)
// Only activates when the user manually places %APPDATA%/PersonalHarness/local-pet/pet.json.
import { $, appState, invoke, tauriEvent } from "./00-core.js";
import { attachPaths } from "./40-nav-composer.js";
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

export function onPetEvent(eventName, extra = {}) {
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
            const text = String(payload.text || "").trim();
            if (!text) return;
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
            await dispatchPromptSubmission(text, appState.attachments || []);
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
