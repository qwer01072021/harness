// Standalone transparent desktop companion window (v3: weighted random pools, 4-way roaming,
// direct dispatch to Harness main chat + new conversation button, conversational drag-drop launcher,
// editable persona, mini todos, sleep relay, and smart time-of-day whispers).
const tauriCore = window.__TAURI__?.core;
const tauriEvent = window.__TAURI__?.event;
const tauriWindow = window.__TAURI__?.window;
const invoke = (cmd, args = {}) => tauriCore.invoke(cmd, args);
const currentWin = tauriWindow?.getCurrentWindow?.();
const $ = (id) => document.getElementById(id);

let pack = null;
let availableSet = new Set();
let persona = { name: "", userTitle: "", systemPrompt: "" };
let petState = {
  mode: "desktop",
  size: 256,
  bubbles: true,
  alwaysOnTop: true,
  skipTaskbar: true,
  whisperAuto: true,
  randomActions: true,
  roamEnabled: true,
  envWeather: true,
  stickersEnabled: true,
  x: null,
  y: null,
};
let todos = [];
let notes = [];
let pendingChatImages = [];
let editingNoteId = "";
let noteSaveTimer = 0;
let weatherInfo = null;
let weatherTimer = 0;
let todoCheckTimer = 0;
let busyStartedAt = 0;
let blobUrls = new Map();
let stickerUrls = new Map();
let stickerTimer = 0;
let stickerHideTimer = 0;

let currentClip = "";
let currentState = "idle"; // semantic state: idle | thinking | working | result | waiting | success | error | sleep_start | sleep_loop | sleep_end | fun | click | move
let activeSleepSet = null;
let lastRandomFile = "";
let activeBusy = false;
let lastThinkAt = 0;
let clickStreak = 0;
let lastClickAt = 0;

let bubbleTimer = 0;
let chatTitleTimer = 0;
let whisperTimer = 0;
let sleepTalkTimer = 0;
let randomTimer = 0;
let posSaveTimer = 0;
let roamRaf = 0;
let isRoaming = false;
let isHovering = false;
let isDragging = false;
let bubbleInteractive = false;

function hasFile(file) {
  return Boolean(file && (availableSet.size === 0 || availableSet.has(file)));
}

function pick(list) {
  if (!Array.isArray(list) || !list.length) return "";
  return String(list[Math.floor(Math.random() * list.length)] || "").trim();
}

function pickWeighted(items, avoidFile = "") {
  const valid = (Array.isArray(items) ? items : []).filter((it) => {
    const f = typeof it === "string" ? it : it?.file;
    return hasFile(f);
  });
  if (!valid.length) return null;
  let pool = valid.filter((it) => (typeof it === "string" ? it : it.file) !== avoidFile);
  if (!pool.length) pool = valid;

  const hour = new Date().getHours() + new Date().getMinutes() / 60;
  const isMeal = (hour >= 11.2 && hour <= 13.8) || (hour >= 17.5 && hour <= 19.8);
  const isAfternoon = hour >= 14.3 && hour <= 16.8;

  const weighted = pool.map((it) => {
    if (typeof it === "string") return { file: it, weight: 10, text: "" };
    let w = Number(it.weight || 10);
    const tags = Array.isArray(it.tags) ? it.tags : [];
    if (isMeal && tags.includes("meal")) w *= 2.4;
    if (isAfternoon && tags.includes("afternoon")) w *= 2.2;
    return { ...it, weight: Math.max(1, w) };
  });
  const total = weighted.reduce((acc, x) => acc + x.weight, 0);
  let r = Math.random() * total;
  for (const x of weighted) {
    r -= x.weight;
    if (r <= 0) return x;
  }
  return weighted[0];
}

function pickFromCategory(catList, fallbackFile = "") {
  const valid = (Array.isArray(catList) ? catList : []).filter(hasFile);
  if (valid.length) return valid[Math.floor(Math.random() * valid.length)];
  return hasFile(fallbackFile) ? fallbackFile : (pack?.animations?.idle || "");
}

function companionName() {
  return persona.name || pack?.name || "伙伴";
}

function userTitle() {
  return persona.userTitle || "你";
}

function getEnvSummary() {
  const now = new Date();
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const wd = weekdays[now.getDay()];
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  if (weatherInfo?.ok) {
    const city = weatherInfo.city ? `${weatherInfo.city} ` : "";
    const temp = Number.isFinite(weatherInfo.tempC) ? `${weatherInfo.tempC}°C ` : "";
    const desc = weatherInfo.desc || "";
    return `${wd} ${hh}:${mm} · ${city}${temp}${desc}`.trim();
  }
  return `${wd} ${hh}:${mm}${petState.envWeather === false ? " · 天气感知已关" : " · 离线环境"}`;
}

function updateEnvBadge() {
  const el = $("pet-env-badge");
  if (el) el.textContent = getEnvSummary();
}

async function refreshWeather(force = false) {
  if (petState.envWeather === false) {
    weatherInfo = null;
    updateEnvBadge();
    return;
  }
  try {
    const res = await invoke("get_local_pet_weather", { force });
    if (res?.ok) weatherInfo = res;
  } catch {}
  updateEnvBadge();
}

function pickWhisper() {
  const now = new Date();
  const h = now.getHours();
  const day = now.getDay();
  const isWeekend = day === 0 || day === 6;
  const ctxPool = [];
  if (weatherInfo?.ok) {
    const desc = String(weatherInfo.desc || "");
    const t = weatherInfo.tempC;
    const city = weatherInfo.city || "外面";
    if (/雨|雷|暴雨|阵雨|毛毛雨|rain|shower/i.test(desc)) {
      ctxPool.push(`${city}在下雨呢，${userTitle()}出门记得带伞呀~`);
    } else if (/雪|snow/i.test(desc)) {
      ctxPool.push(`哇，${city}下雪啦！好想出去玩雪~`);
    }
    if (Number.isFinite(t) && t <= 8) {
      ctxPool.push(`${city}只有 ${t}°C 哦，${userTitle()}快穿暖和点！`);
    } else if (Number.isFinite(t) && t >= 31) {
      ctxPool.push(`${t}°C 好热呀……好想喝冰冰的甜饮！`);
    } else if (Number.isFinite(t) && desc) {
      ctxPool.push(`今天${city}${desc} ${t}°C，挺适合慢慢做事的~`);
    }
  }
  if (isWeekend) {
    ctxPool.push(`周末也要这么努力呀，${userTitle()}记得歇会儿~`);
  }
  if (activeBusy && busyStartedAt > 0) {
    const mins = Math.floor((Date.now() - busyStartedAt) / 60000);
    if (mins >= 2) ctxPool.push(`这个任务已经忙了 ${mins} 分钟啦，再坚持一下！`);
  }
  if (ctxPool.length && Math.random() < 0.45) {
    return pick(ctxPool);
  }
  const w = pack?.texts?.whisper;
  if (!w) return pick(ctxPool);
  if (Array.isArray(w)) return pick(w);
  let bucket = "any";
  if (h >= 6 && h < 11) bucket = "morning";
  else if (h >= 11 && h < 14) bucket = "noon";
  else if (h >= 14 && h < 18) bucket = "afternoon";
  else if (h >= 18 && h < 23) bucket = "evening";
  else bucket = "night";
  return pick([...(w[bucket] || []), ...(w.any || []), ...ctxPool]);
}

function hideBubble() {
  clearTimeout(bubbleTimer);
  bubbleInteractive = false;
  const el = $("pet-bubble");
  if (!el) return;
  el.hidden = true;
  el.classList.remove("is-interactive");
  el.innerHTML = "";
}

function anyPanelCardOpen() {
  return !($("pet-chat").hidden && $("pet-todo").hidden && $("pet-notes").hidden && $("pet-persona").hidden);
}

function anyCardOpen() {
  return anyPanelCardOpen() || bubbleInteractive;
}

function flashChatTitle(text, ms = 2600) {
  const el = $("pet-chat-title");
  if (!el || !text) return;
  clearTimeout(chatTitleTimer);
  el.textContent = text;
  chatTitleTimer = setTimeout(() => {
    chatTitleTimer = 0;
    updateLabels();
  }, ms);
}

function showBubble(text, ms = 3800) {
  const el = $("pet-bubble");
  if (!el || !petState.bubbles || !text) return;
  // Never stack a speech bubble beneath an open card (prevents pushing UI out of the window top)
  if (anyPanelCardOpen()) return;
  clearTimeout(bubbleTimer);
  bubbleInteractive = false;
  el.classList.remove("is-interactive");
  el.textContent = text;
  el.hidden = false;
  bubbleTimer = setTimeout(hideBubble, ms);
}

function showBubbleChoice(message, buttons) {
  const el = $("pet-bubble");
  if (!el) return;
  closeCards();
  clearTimeout(bubbleTimer);
  bubbleInteractive = true;
  el.classList.add("is-interactive");
  el.innerHTML = "";
  const txt = document.createElement("div");
  txt.textContent = message;
  const row = document.createElement("div");
  row.className = "pet-bubble__actions";
  for (const b of buttons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `pet-chip${b.primary ? " is-primary" : ""}${b.danger ? " is-danger" : ""}`;
    btn.textContent = b.label;
    btn.onclick = async (e) => {
      e.stopPropagation();
      hideBubble();
      await b.onClick?.();
    };
    row.appendChild(btn);
  }
  el.append(txt, row);
  el.hidden = false;
  bubbleTimer = setTimeout(hideBubble, 18000);
}

function closeCards(exceptId = "") {
  for (const id of ["pet-chat", "pet-todo", "pet-notes", "pet-persona"]) {
    if (id !== exceptId) $(id).hidden = true;
  }
}

function base64ToBlobUrl(b64, mime = "video/webm") {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

async function ensureClipUrl(file) {
  if (!file || !hasFile(file)) return "";
  if (blobUrls.has(file)) return blobUrls.get(file);
  const res = await invoke("read_local_pet_asset", { file });
  if (!res?.ok || !res.data_base64) return "";
  const url = base64ToBlobUrl(res.data_base64, res.mime || "video/webm");
  blobUrls.set(file, url);
  return url;
}

async function preloadInitial() {
  const core = Object.values(pack?.animations || {}).filter((v) => typeof v === "string" && hasFile(v));
  const extra = [...availableSet].slice(0, 18);
  await Promise.allSettled([...new Set([...core, ...extra])].map((f) => ensureClipUrl(f)));
}

function isSleeping() {
  return currentState === "sleep_start" || currentState === "sleep_loop";
}

function setVideoTransform(mirrorX = false, tiltDeg = 0) {
  const v = $("pet-video");
  if (!v) return;
  const sx = mirrorX ? -1 : 1;
  v.style.transform = `translate(-50%, -50%) scaleX(${sx}) rotate(${tiltDeg}deg)`;
}

async function ensureStickerUrl(file) {
  if (!file) return "";
  if (stickerUrls.has(file)) return stickerUrls.get(file);
  try {
    const res = await invoke("read_local_pet_image", { file });
    if (!res?.ok || !res.data_base64) return "";
    const url = base64ToBlobUrl(res.data_base64, res.mime || "image/png");
    stickerUrls.set(file, url);
    return url;
  } catch {
    return "";
  }
}

function hideSticker() {
  const el = $("pet-sticker");
  if (!el || el.hidden) return;
  clearTimeout(stickerTimer);
  clearTimeout(stickerHideTimer);
  el.classList.add("is-leaving");
  stickerHideTimer = setTimeout(() => {
    el.hidden = true;
    el.classList.remove("is-leaving");
  }, 260);
}

async function showSticker(file, ms = 3400) {
  if (petState.stickersEnabled === false || !file) return;
  const el = $("pet-sticker");
  const img = $("pet-sticker-img");
  if (!el || !img) return;
  const url = await ensureStickerUrl(file);
  if (!url || petState.stickersEnabled === false) return;
  clearTimeout(stickerTimer);
  clearTimeout(stickerHideTimer);
  el.classList.remove("is-leaving");
  img.src = url;
  // Retrigger pop animation smoothly
  el.hidden = true;
  void el.offsetWidth;
  el.hidden = false;
  stickerTimer = setTimeout(hideSticker, ms);
}

function pickStickerForClip(clipFile, semanticState) {
  const cfg = pack?.stickers;
  if (!cfg) return "";
  if (clipFile && cfg.byClip?.[clipFile]) return cfg.byClip[clipFile];
  if (semanticState && Array.isArray(cfg.byState?.[semanticState])) {
    return pick(cfg.byState[semanticState]);
  }
  return "";
}

function pickStickerForWhisper(text) {
  const cfg = pack?.stickers?.byState;
  if (!cfg || !text) return "";
  if (/饿|吃|饭|甜甜花|鸡|果冻/.test(text)) return pick(cfg.meal);
  if (/喝|饮|水|茶|奶|热/.test(text)) return pick(cfg.drink);
  if (/摩拉|钱包|钱/.test(text)) return pick(cfg.mora);
  if (/拍|留影|图|照片/.test(text)) return pick(cfg.camera);
  if (/困|睡|熬夜|早安|晚安/.test(text)) return pick(cfg.sleep);
  if (/生气|欺负|哼|应急食品/.test(text)) return pick(cfg.angry);
  if (/下雨|雨|雪|冷/.test(text)) return pick(cfg.waiting);
  return Math.random() < 0.55 ? pick(cfg.fun) : "";
}

async function playClip(file, semanticState, { loop = false, text = "", force = false, mirrorX = false, tiltDeg = 0 } = {}) {
  if (!pack || !file) return;
  if (isSleeping() && !force && !["sleep_start", "sleep_loop", "sleep_end"].includes(semanticState)) return;
  const url = await ensureClipUrl(file);
  if (!url) return;

  currentClip = file;
  currentState = semanticState;
  updateLabels();
  setVideoTransform(mirrorX, tiltDeg);

  const video = $("pet-video");
  if (video.getAttribute("data-clip") !== file) {
    video.setAttribute("data-clip", file);
    video.src = url;
  }
  video.loop = loop;
  video.onended = () => {
    if (isRoaming) return;
    if (currentState === "sleep_start") {
      const loopFile = activeSleepSet?.loop || pack?.animations?.sleep_loop;
      playClip(loopFile, "sleep_loop", { loop: true, force: true });
    } else if (currentState === "sleep_end") {
      activeSleepSet = null;
      playIdle();
    } else if (["success", "error", "fun", "click", "move"].includes(currentState)) {
      if (activeBusy) playWorkState("thinking", false);
      else playIdle();
    }
  };
  try { await video.play(); } catch {}
  if (text) showBubble(text);
  // Pop matching Paimon sticker beside character for expressive clips (skip quiet idle/fly)
  if (file !== pack?.animations?.idle && semanticState !== "move" && !isRoaming) {
    const stk = pickStickerForClip(file, semanticState);
    if (stk) showSticker(stk, loop ? 4200 : 3400);
  }
}

function playIdle() {
  stopRoam();
  setVideoTransform(false, 0);
  const baseIdle = pack?.animations?.idle || "daiji-idle.webm";
  playClip(baseIdle, "idle", { loop: true, force: true });
}

function playWorkState(kind, speak = true) {
  stopRoam();
  const workCat = pack?.categories?.work;
  let file = "";
  if (workCat?.[kind]) file = pickFromCategory(workCat[kind], pack?.animations?.[kind] || pack?.animations?.working);
  else file = pack?.animations?.[kind] || pack?.animations?.working || pack?.animations?.idle;
  const line = speak ? pick(pack?.texts?.[kind] || pack?.texts?.working) : "";
  const loop = ["thinking", "working", "coding", "search", "write", "result", "waiting"].includes(kind);
  playClip(file, kind, { loop, text: line });
}

function triggerBoing() {
  const video = $("pet-video");
  video.classList.remove("is-boing");
  void video.offsetWidth;
  video.classList.add("is-boing");
}

function pickSleepSet() {
  const sets = (pack?.categories?.sleep || []).filter((s) => hasFile(s?.start) && hasFile(s?.loop) && hasFile(s?.end));
  if (sets.length) return sets[Math.floor(Math.random() * sets.length)];
  return {
    start: pack?.animations?.sleep_start,
    loop: pack?.animations?.sleep_loop,
    end: pack?.animations?.sleep_end,
  };
}

function toggleSleep() {
  stopRoam();
  if (isSleeping()) {
    const endFile = activeSleepSet?.end || pack?.animations?.sleep_end;
    playClip(endFile, "sleep_end", { loop: false, text: pick(pack?.texts?.sleep_end), force: true });
  } else {
    activeSleepSet = pickSleepSet();
    playClip(activeSleepSet.start, "sleep_start", { loop: false, text: pick(pack?.texts?.sleep_start), force: true });
  }
}

function doWhisper() {
  closeCards();
  if (isSleeping()) {
    showBubble(pick(pack?.texts?.sleep_refuse) || "我在睡觉……");
    return;
  }
  const line = pickWhisper();
  if (line) {
    showBubble(line, 5200);
    const stk = pickStickerForWhisper(line);
    if (stk) showSticker(stk, 4200);
  }
}

// ---------- 4-Direction Desktop Roaming ----------
function stopRoam() {
  if (roamRaf) {
    cancelAnimationFrame(roamRaf);
    roamRaf = 0;
  }
  if (isRoaming) {
    isRoaming = false;
    setVideoTransform(false, 0);
  }
}

async function startRoam4Way() {
  if (!petState.roamEnabled || isSleeping() || activeBusy || isHovering || isDragging || anyCardOpen()) return;
  let info;
  try { info = await invoke("get_local_pet_bounds"); } catch { return; }
  if (!info?.ok) return;

  const { win, mon } = info;
  const minX = mon.x + 8;
  const maxX = Math.max(minX, mon.x + mon.w - win.w - 8);
  const minY = mon.y + 8;
  const maxY = Math.max(minY, mon.y + mon.h - win.h - 42);

  // Pick a random target in up/down/left/right/diagonal (biased to move noticeably)
  const scale = Number(mon.scale || 1);
  const maxStepX = 320 * scale;
  const maxStepY = 220 * scale;
  const dirAngle = Math.random() * Math.PI * 2;
  const distX = Math.cos(dirAngle) * (120 * scale + Math.random() * maxStepX);
  const distY = Math.sin(dirAngle) * (80 * scale + Math.random() * maxStepY);
  const targetX = Math.round(Math.min(maxX, Math.max(minX, win.x + distX)));
  const targetY = Math.round(Math.min(maxY, Math.max(minY, win.y + distY)));

  const dx = targetX - win.x;
  const dy = targetY - win.y;
  const totalDist = Math.hypot(dx, dy);
  if (totalDist < 60 * scale) return;

  const movingRight = dx > 16;
  const pitch = Math.max(-10, Math.min(10, (dy / Math.max(totalDist, 1)) * 12));
  const moveCfg = pack?.categories?.move || {};
  const flyFile = hasFile(moveCfg.left) ? moveCfg.left : (moveCfg.fallback || pack?.animations?.idle);
  const mirrorX = Boolean(moveCfg.mirrorRight && movingRight && hasFile(moveCfg.left));

  isRoaming = true;
  await playClip(flyFile, "move", { loop: true, mirrorX, tiltDeg: mirrorX ? -pitch : pitch });

  const speedPxPerSec = 105 * scale;
  const durationMs = Math.max(1200, Math.min(4800, (totalDist / speedPxPerSec) * 1000));
  const startTime = performance.now();
  const sx = win.x;
  const sy = win.y;
  let lastSent = 0;

  const step = async (now) => {
    if (!isRoaming || isSleeping() || activeBusy || isHovering || isDragging || anyCardOpen()) {
      stopRoam();
      if (!isSleeping() && !activeBusy) playIdle();
      return;
    }
    const t = Math.min(1, (now - startTime) / durationMs);
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const nx = Math.round(sx + dx * ease);
    const ny = Math.round(sy + dy * ease);
    if (now - lastSent > 28 || t >= 1) {
      lastSent = now;
      invoke("move_local_pet_window", { x: nx, y: ny }).catch(() => {});
    }
    if (t >= 1) {
      stopRoam();
      persistState({ x: targetX, y: targetY });
      playIdle();
      return;
    }
    roamRaf = requestAnimationFrame(step);
  };
  roamRaf = requestAnimationFrame(step);
}

// ---------- Weighted Random Action Scheduler ----------
function scheduleNextRandom() {
  clearTimeout(randomTimer);
  const range = Array.isArray(pack?.randomActionIntervalSec) ? pack.randomActionIntervalSec : [22, 48];
  const minMs = Math.max(12, Number(range[0] || 22)) * 1000;
  const maxMs = Math.max(minMs + 4000, Number(range[1] || 48) * 1000);
  const wait = minMs + Math.random() * (maxMs - minMs);
  randomTimer = setTimeout(runRandomStep, wait);
}

function runRandomStep() {
  scheduleNextRandom();
  if (!petState.randomActions || isSleeping() || activeBusy || isHovering || isDragging || isRoaming || anyCardOpen()) return;
  const roll = Math.random();
  if (petState.roamEnabled && roll < 0.28) {
    startRoam4Way();
    return;
  }
  const funItems = pack?.categories?.fun || [];
  const idleItems = pack?.categories?.idle || [];
  const useFun = roll < 0.65 && funItems.some((it) => hasFile(typeof it === "string" ? it : it?.file));
  const chosen = useFun ? pickWeighted(funItems, lastRandomFile) : pickWeighted(idleItems, lastRandomFile);
  if (!chosen || !chosen.file || chosen.file === pack?.animations?.idle) return;
  lastRandomFile = chosen.file;
  playClip(chosen.file, "fun", { loop: false, text: chosen.text || "" });
}

function restartTimers() {
  clearInterval(whisperTimer);
  clearInterval(sleepTalkTimer);
  const wSec = Math.max(40, Number(pack?.whisperIntervalSec || 210));
  const sSec = Math.max(25, Number(pack?.sleepTalkIntervalSec || 90));
  whisperTimer = setInterval(() => {
    if (!petState.whisperAuto || isSleeping() || activeBusy || anyCardOpen()) return;
    const line = pickWhisper();
    if (line) showBubble(line, 4600);
  }, wSec * 1000);
  sleepTalkTimer = setInterval(() => {
    if (!isSleeping() || !petState.bubbles) return;
    const line = pick(pack?.texts?.sleep_talk);
    if (line) showBubble(line, 4200);
  }, sSec * 1000);
  scheduleNextRandom();
}

function updateLabels() {
  const sleeping = isSleeping();
  const sleepBtn = $("btn-sleep");
  if (sleepBtn) {
    sleepBtn.textContent = sleeping ? "☀" : "☾";
    sleepBtn.title = sleeping ? "唤醒 (Z)" : "睡觉 (Z)";
  }
  $("menu-sleep-label").textContent = sleeping ? "唤醒" : "睡觉";
  $("menu-top-label").textContent = `窗口置顶：${petState.alwaysOnTop ? "开" : "关"}`;
  $("menu-roam-label").textContent = `自由飞翔：${petState.roamEnabled ? "开" : "关"}`;
  if (!chatTitleTimer) {
    $("pet-chat-title").textContent = `跟${companionName()}说一句 · 发进主对话`;
  }
  $("pet-todo-title").textContent = `${companionName()} · 快捷待办`;
  const nt = $("pet-notes-title");
  if (nt) nt.textContent = `${companionName()} · 同步便签`;
  updateEnvBadge();
}

async function persistState(patch = {}) {
  petState = { ...petState, ...patch };
  try { await invoke("save_local_pet_state", { state: petState }); } catch {}
  updateLabels();
}

async function resizePet(nextW) {
  const w = Math.min(440, Math.max(180, Math.round(Number(nextW) || 256)));
  const h = Math.round(w * 0.78) + 240;
  try {
    await invoke("set_local_pet_window_opts", { width: w, height: h, alwaysOnTop: null, skipTaskbar: null });
  } catch {}
  await persistState({ size: w });
  reportHitRects();
}

// Compute tight interactive rects so transparent side margins ("red box" areas) pass clicks 100% through to Windows!
let hitRectTimer = 0;
function reportHitRects() {
  const rects = [];
  const stage = $("pet-stage");
  if (stage) {
    const r = stage.getBoundingClientRect();
    // Companion's actual visible silhouette spans ~44% of the stage width centered horizontally
    const padX = r.width * 0.28;
    const padTop = r.height * 0.08;
    rects.push({
      x: r.left + padX,
      y: r.top + padTop,
      w: Math.max(88, r.width - padX * 2),
      h: Math.max(100, r.height - padTop),
    });
  }
  const addRect = (el, pad = 6) => {
    if (!el || el.hidden) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      rects.push({ x: r.left - pad, y: r.top - pad, w: r.width + pad * 2, h: r.height + pad * 2 });
    }
  };
  // Toolbar is clickable when hovered or when any card/bubble is open
  const tb = document.querySelector(".pet-toolbar");
  if (tb && (isHovering || anyCardOpen())) addRect(tb, 8);
  // Expand hover corridor between feet and bottom pill so mouse never drops off between them
  if (tb && stage && isHovering) {
    const sr = stage.getBoundingClientRect();
    const tr = tb.getBoundingClientRect();
    if (tr.width > 0) {
      rects.push({ x: tr.left - 8, y: sr.bottom - 12, w: tr.width + 16, h: tr.bottom - sr.bottom + 20 });
    }
  }
  addRect($("pet-chat"), 6);
  addRect($("pet-todo"), 6);
  addRect($("pet-notes"), 6);
  addRect($("pet-persona"), 6);
  addRect($("pet-menu"), 6);
  if (bubbleInteractive) addRect($("pet-bubble"), 6);
  invoke("set_local_pet_hit_rects", { rects }).catch(() => {});
}

function scheduleHitRects() {
  clearTimeout(hitRectTimer);
  hitRectTimer = setTimeout(reportHitRects, 20);
}

function closeMenu() {
  $("pet-menu").hidden = true;
  $("pet-actions-sub").hidden = true;
}

function openChatBar() {
  if (isSleeping()) {
    showBubble(pick(pack?.texts?.sleep_refuse) || "我在睡觉……");
    return;
  }
  stopRoam();
  closeCards("pet-chat");
  $("pet-chat").hidden = false;
  hideBubble();
  setTimeout(() => $("pet-chat-input").focus(), 20);
}

function toggleTodo() {
  stopRoam();
  const nextShow = $("pet-todo").hidden;
  closeCards(nextShow ? "pet-todo" : "");
  $("pet-todo").hidden = !nextShow;
  if (nextShow) {
    hideBubble();
    renderTodos();
    setTimeout(() => $("pet-todo-input").focus(), 20);
  }
}

function openPersonaCard() {
  stopRoam();
  closeCards("pet-persona");
  $("pf-name").value = persona.name || pack?.name || "";
  $("pf-user").value = persona.userTitle || "";
  $("pf-prompt").value = persona.systemPrompt || pack?.defaultPersona?.systemPrompt || "";
  $("pf-random").checked = Boolean(petState.randomActions);
  $("pf-roam").checked = Boolean(petState.roamEnabled);
  $("pf-whisper").checked = Boolean(petState.whisperAuto);
  $("pf-bubbles").checked = Boolean(petState.bubbles);
  $("pf-weather").checked = petState.envWeather !== false;
  $("pf-stickers").checked = petState.stickersEnabled !== false;
  $("pf-top").checked = Boolean(petState.alwaysOnTop);
  updateEnvBadge();
  $("pet-persona").hidden = false;
  hideBubble();
}

function showInlineAlert(msg) {
  const targets = [$("pet-chat-alert"), $("pet-todo-alert")];
  for (const el of targets) {
    if (!el) continue;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 6500);
  }
}

function formatDueBadge(dueAt, done) {
  if (!dueAt || done) return { text: "", overdue: false };
  const diffMs = dueAt - Date.now();
  if (diffMs <= 0) return { text: "已到期", overdue: true };
  const mins = Math.ceil(diffMs / 60000);
  if (mins < 60) return { text: `剩${mins}分`, overdue: false };
  const d = new Date(dueAt);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return { text: `${hh}:${mm}`, overdue: false };
}

function renderTodos() {
  const listEl = $("pet-todo-list");
  if (!todos.length) {
    listEl.innerHTML = `<div class="pet-todo__empty">还没有待办，在上面记一条吧~</div>`;
    return;
  }
  const sorted = [...todos].sort((a, b) => {
    if (Number(a.done) !== Number(b.done)) return Number(a.done) - Number(b.done);
    return Number(a.dueAt || Infinity) - Number(b.dueAt || Infinity);
  });
  listEl.innerHTML = "";
  for (const it of sorted) {
    const row = document.createElement("div");
    row.className = `pet-todo__item${it.done ? " is-done" : ""}`;
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(it.done);
    chk.onchange = async () => { it.done = chk.checked; await saveTodos(); renderTodos(); };
    const span = document.createElement("span");
    span.className = "pet-todo__txt";
    span.textContent = it.text || "";
    span.title = it.text || "";
    row.append(chk, span);
    const dueInfo = formatDueBadge(it.dueAt, it.done);
    if (dueInfo.text) {
      const badge = document.createElement("span");
      badge.className = `pet-todo__due${dueInfo.overdue ? " is-overdue" : ""}`;
      badge.textContent = dueInfo.text;
      row.appendChild(badge);
    }
    const del = document.createElement("button");
    del.type = "button";
    del.className = "pet-todo__del";
    del.textContent = "×";
    del.onclick = async () => { todos = todos.filter((x) => x.id !== it.id); await saveTodos(); renderTodos(); };
    row.appendChild(del);
    listEl.appendChild(row);
  }
}

async function saveTodos() {
  try { await invoke("save_local_pet_todos", { todos }); } catch {}
}

async function checkTodoReminders() {
  const now = Date.now();
  const dueItem = todos.find((it) => !it.done && !it.reminded && Number(it.dueAt) > 0 && Number(it.dueAt) <= now);
  if (!dueItem) return;
  dueItem.reminded = true;
  await saveTodos();
  renderTodos();
  const msg = `⏰ 待办到期啦：${dueItem.text}`;
  if (anyPanelCardOpen()) {
    showInlineAlert(msg);
    return;
  }
  stopRoam();
  if (!isSleeping()) playWorkState("waiting", false);
  showBubbleChoice(msg, [
    {
      label: "已完成",
      primary: true,
      onClick: async () => {
        dueItem.done = true;
        await saveTodos();
        renderTodos();
        playWorkState("success", false);
        showBubble("棒棒的！又划掉一项啦~", 2800);
      },
    },
    {
      label: "延后10分",
      onClick: async () => {
        dueItem.dueAt = Date.now() + 10 * 60000;
        dueItem.reminded = false;
        await saveTodos();
        renderTodos();
        showBubble("好嘞，10 分钟后再提醒你！", 2600);
      },
    },
    { label: "知道了", onClick: () => {} },
  ]);
}

// ---------- Synced Lightweight Notes ----------
function toggleNotes() {
  stopRoam();
  const nextShow = $("pet-notes").hidden;
  closeCards(nextShow ? "pet-notes" : "");
  $("pet-notes").hidden = !nextShow;
  if (nextShow) {
    hideBubble();
    showNotesList();
  }
}

function showNotesList() {
  editingNoteId = "";
  $("pet-note-editor").hidden = true;
  $("pet-notes-list").hidden = false;
  renderNotesList();
}

function renderNotesList() {
  const listEl = $("pet-notes-list");
  if (!notes.length) {
    listEl.innerHTML = `<div class="pet-todo__empty">还没有便签，点右上角新建吧~</div>`;
    return;
  }
  const sorted = [...notes].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  });
  listEl.innerHTML = "";
  for (const n of sorted) {
    const item = document.createElement("div");
    item.className = `pet-note__item${n.pinned ? " is-pinned" : ""}`;
    const main = document.createElement("div");
    main.className = "pet-note__main";
    const t = document.createElement("div");
    t.className = "pet-note__title";
    t.textContent = (n.pinned ? "📌 " : "") + (n.title || n.body?.split("\n")[0]?.slice(0, 22) || "无标题便签");
    const snip = document.createElement("div");
    snip.className = "pet-note__snip";
    snip.textContent = (n.body || "").replace(/\s+/g, " ").slice(0, 40) || "点击编辑内容…";
    main.append(t, snip);
    main.onclick = () => openNoteEditor(n.id);

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "pet-note__mini";
    pinBtn.textContent = n.pinned ? "📍" : "📌";
    pinBtn.title = n.pinned ? "取消置顶" : "置顶";
    pinBtn.onclick = async (e) => {
      e.stopPropagation();
      n.pinned = !n.pinned;
      n.updatedAt = Date.now();
      await saveNotes();
      renderNotesList();
    };

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "pet-note__mini";
    sendBtn.textContent = "↗";
    sendBtn.title = "发进主对话";
    sendBtn.onclick = async (e) => {
      e.stopPropagation();
      const text = [n.title ? `【${n.title}】` : "", n.body || ""].filter(Boolean).join("\n");
      if (!text.trim()) return;
      $("pet-notes").hidden = true;
      if (tauriEvent?.emit) await tauriEvent.emit("pet:dispatch_task", { text, newConv: false });
      playWorkState("thinking", false);
      showBubble("便签已交给主对话啦~", 2800);
    };

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "pet-note__mini";
    delBtn.textContent = "×";
    delBtn.title = "删除";
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      notes = notes.filter((x) => x.id !== n.id);
      await saveNotes();
      renderNotesList();
    };

    item.append(main, pinBtn, sendBtn, delBtn);
    listEl.appendChild(item);
  }
}

function openNoteEditor(id) {
  const n = notes.find((x) => x.id === id);
  if (!n) return;
  editingNoteId = id;
  $("pet-notes-list").hidden = true;
  $("pet-note-editor").hidden = false;
  $("pet-note-title-in").value = n.title || "";
  $("pet-note-body-in").value = n.body || "";
  $("pet-note-pin-in").checked = Boolean(n.pinned);
  setTimeout(() => $("pet-note-body-in").focus(), 20);
}

async function flushNoteEditor() {
  if (!editingNoteId) return;
  const n = notes.find((x) => x.id === editingNoteId);
  if (!n) return;
  n.title = $("pet-note-title-in").value.trim();
  n.body = $("pet-note-body-in").value;
  n.pinned = $("pet-note-pin-in").checked;
  n.updatedAt = Date.now();
  await saveNotes();
}

function scheduleNoteSave() {
  clearTimeout(noteSaveTimer);
  noteSaveTimer = setTimeout(() => { flushNoteEditor(); }, 450);
}

async function saveNotes() {
  try { await invoke("save_local_pet_notes", { notes }); } catch {}
}

// ---------- Multimodal Image Attachments in Pet Chat ----------
function renderPetChatAtts() {
  const wrap = $("pet-chat-atts");
  if (!wrap) return;
  wrap.innerHTML = "";
  if (!pendingChatImages.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  pendingChatImages.forEach((img, idx) => {
    const chip = document.createElement("div");
    chip.className = "pet-chat__att";
    const el = document.createElement("img");
    el.src = img.data_url;
    el.alt = img.name;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.textContent = "×";
    rm.onclick = () => {
      pendingChatImages.splice(idx, 1);
      renderPetChatAtts();
    };
    chip.append(el, rm);
    wrap.appendChild(chip);
  });
}

async function addChatImageFiles(fileList) {
  let added = 0;
  for (const f of Array.from(fileList || [])) {
    if (!f.type?.startsWith("image/")) continue;
    if (f.size > 4 * 1024 * 1024) {
      showInlineAlert(`图片「${f.name || "未命名"}」超过 4MB`);
      continue;
    }
    const dataUrl = await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ""));
      r.readAsDataURL(f);
    });
    const rawName = String(f.name || "").trim();
    const name = rawName && rawName !== "image.png"
      ? rawName
      : `桌宠贴图_${new Date().toISOString().slice(11, 19).replace(/:/g, "-")}.png`;
    pendingChatImages.push({ kind: "image", name, data_url: dataUrl });
    added++;
  }
  if (added) renderPetChatAtts();
}

function populateActionsMenu() {
  const sub = $("pet-actions-sub");
  sub.innerHTML = "";
  const labels = pack?.actionLabels || {};
  for (const file of availableSet) {
    if (["sleep-start.webm", "sleep-loop.webm", "sleep-end.webm"].includes(file)) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = labels[file] || file.replace(/\.webm$/i, "");
    btn.onclick = (e) => {
      e.stopPropagation();
      closeMenu();
      stopRoam();
      activeBusy = false;
      const isIdle = file === pack?.animations?.idle;
      playClip(file, isIdle ? "idle" : "fun", { loop: isIdle, force: true });
    };
    sub.appendChild(btn);
  }
}

// ---------- Natural Conversational Drag-Drop Handler ----------
async function handleDroppedPaths(paths) {
  if (!paths || !paths.length) return;
  stopRoam();
  const targetPath = String(paths[0] || "");
  const name = targetPath.split(/[\\/]/).pop() || targetPath;
  const lower = name.toLowerCase();
  const isScript = /\.(bat|cmd|ps1|vbs|vbe|jse|msi|reg)$/.test(lower);
  const isAppOrFolder = /\.(exe|lnk|url|appref-ms)$/.test(lower) || !name.includes(".");

  if (isAppOrFolder) {
    const res = await invoke("open_dropped_path", { path: targetPath, force: false });
    if (res?.ok) {
      playWorkState("result", false);
      showBubble(`好嘞，帮${userTitle()}打开「${name}」啦！`, 3400);
    } else {
      showBubble(`咦，没能打开「${name}」：${res?.error || "未知原因"}`, 4200);
    }
    return;
  }

  if (isScript) {
    showBubbleChoice(`诶，「${name}」是个脚本文件哦，${userTitle()}确定要直接运行吗？`, [
      {
        label: "确认运行",
        danger: true,
        onClick: async () => {
          const res = await invoke("open_dropped_path", { path: targetPath, force: true });
          if (res?.ok) showBubble(`已帮${userTitle()}启动「${name}」啦！`);
          else showBubble(`启动失败：${res?.error || ""}`);
        },
      },
      { label: "算了", onClick: () => showBubble("嗯嗯，安全第一！") },
    ]);
    return;
  }

  // Documents / code / images -> friendly conversational two-button choice inside bubble
  showBubbleChoice(`拿到「${name}」啦！${userTitle()}想让${companionName()}怎么处理呀？`, [
    {
      label: "直接打开",
      primary: true,
      onClick: async () => {
        const res = await invoke("open_dropped_path", { path: targetPath, force: false });
        if (res?.ok) {
          playWorkState("result", false);
          showBubble(`已打开「${name}」咯~`);
        } else {
          showBubble(`打开失败：${res?.error || ""}`);
        }
      },
    },
    {
      label: "发给主对话",
      onClick: async () => {
        if (tauriEvent?.emit) {
          await tauriEvent.emit("pet:dispatch_task", { text: `请帮我看看这个文件：${name}`, files: paths, newConv: false });
        }
        playWorkState("thinking", false);
        showBubble(`收到！把「${name}」交给主对话啦~`);
      },
    },
  ]);
}

function bindUI() {
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.onclick = () => { $(btn.dataset.close).hidden = true; };
  });

  $("pet-root").addEventListener("mouseenter", () => { isHovering = true; stopRoam(); scheduleHitRects(); });
  $("pet-root").addEventListener("mouseleave", () => { isHovering = false; scheduleHitRects(); });

  $("btn-chat").onclick = (e) => { e.stopPropagation(); openChatBar(); };
  $("btn-whisper").onclick = (e) => { e.stopPropagation(); doWhisper(); };
  $("btn-todo").onclick = (e) => { e.stopPropagation(); toggleTodo(); };
  $("btn-notes").onclick = (e) => { e.stopPropagation(); toggleNotes(); };
  $("btn-sleep").onclick = (e) => { e.stopPropagation(); toggleSleep(); };
  $("btn-hide").onclick = async (e) => {
    e.stopPropagation();
    stopRoam();
    await persistState({ mode: "off" });
    await invoke("close_local_pet_window");
    if (tauriEvent?.emit) await tauriEvent.emit("pet:sync_state", { mode: "off" });
  };

  // Multimodal image paste & picker inside pet chat
  $("pet-chat-img-btn").onclick = () => $("pet-chat-file").click();
  $("pet-chat-file").onchange = async (e) => {
    await addChatImageFiles(e.target.files);
    e.target.value = "";
  };
  $("pet-chat-input").addEventListener("paste", async (e) => {
    const files = Array.from(e.clipboardData?.files || []).filter((f) => f.type?.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    await addChatImageFiles(files);
  });

  // Dispatch directly to main Harness conversation (text + optional images)
  $("pet-chat-form").onsubmit = async (e) => {
    e.preventDefault();
    const input = $("pet-chat-input");
    const text = input.value.trim();
    const images = pendingChatImages.slice();
    if (!text && !images.length) return;
    input.value = "";
    pendingChatImages = [];
    renderPetChatAtts();
    $("pet-chat").hidden = true;
    activeBusy = true;
    busyStartedAt = Date.now();
    playWorkState("thinking", false);
    showBubble(images.length ? `收到图文消息！交给主对话啦~` : `收到！马上让模型开始干活啦~`, 3200);
    if (tauriEvent?.emit) {
      await tauriEvent.emit("pet:dispatch_task", {
        text: text || "请帮我看看这张图片",
        images,
        newConv: false,
      });
    }
  };
  $("pet-new-conv-btn").onclick = async () => {
    if (tauriEvent?.emit) {
      await tauriEvent.emit("pet:dispatch_task", { text: "", newConv: true });
    }
    flashChatTitle("已开好新会话！说点什么吧~", 2600);
    $("pet-chat-input").focus();
  };
  $("pet-open-main-btn").onclick = () => invoke("show_main_window");

  // Todo form + due reminder preset
  $("pet-todo-due-preset").onchange = () => {
    $("pet-todo-due-custom").hidden = $("pet-todo-due-preset").value !== "custom";
  };
  $("pet-todo-form").onsubmit = async (e) => {
    e.preventDefault();
    const input = $("pet-todo-input");
    const text = input.value.trim();
    if (!text) return;
    const preset = $("pet-todo-due-preset").value;
    let dueAt = null;
    if (preset === "custom") {
      const raw = $("pet-todo-due-custom").value;
      if (raw) {
        const ts = Date.parse(raw);
        if (Number.isFinite(ts)) dueAt = ts;
      }
    } else if (preset) {
      dueAt = Date.now() + Number(preset) * 60000;
    }
    todos.unshift({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      text,
      done: false,
      dueAt,
      reminded: false,
    });
    input.value = "";
    $("pet-todo-due-preset").value = "";
    $("pet-todo-due-custom").hidden = true;
    await saveTodos();
    renderTodos();
  };

  // Synced notes events
  $("pet-note-new-btn").onclick = async () => {
    const id = `n-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    notes.unshift({ id, title: "", body: "", pinned: false, updatedAt: Date.now() });
    await saveNotes();
    openNoteEditor(id);
  };
  $("pet-note-back-btn").onclick = async () => {
    clearTimeout(noteSaveTimer);
    await flushNoteEditor();
    showNotesList();
  };
  $("pet-note-title-in").addEventListener("input", scheduleNoteSave);
  $("pet-note-body-in").addEventListener("input", scheduleNoteSave);
  $("pet-note-pin-in").addEventListener("change", () => flushNoteEditor());
  $("pet-note-send-btn").onclick = async () => {
    clearTimeout(noteSaveTimer);
    await flushNoteEditor();
    const n = notes.find((x) => x.id === editingNoteId);
    const text = [n?.title ? `【${n.title}】` : "", n?.body || ""].filter(Boolean).join("\n").trim();
    if (!text) return;
    $("pet-notes").hidden = true;
    if (tauriEvent?.emit) await tauriEvent.emit("pet:dispatch_task", { text, newConv: false });
    playWorkState("thinking", false);
    showBubble("便签已交给主对话啦~", 2800);
  };
  $("pet-note-mem-btn").onclick = async () => {
    clearTimeout(noteSaveTimer);
    await flushNoteEditor();
    const n = notes.find((x) => x.id === editingNoteId);
    if (!n || !String(n.body || "").trim()) return;
    const key = (n.title || `pet_note_${n.id.slice(-6)}`).replace(/[^\w\u4e00-\u9fa5_-]+/g, "_").slice(0, 32);
    try {
      const r = await invoke("save_memory_note", { scope: "global", key, content: n.body });
      if (r?.ok) {
        $("pet-notes").hidden = true;
        showBubble(`已存进长期记忆「${key}」啦！`, 3000);
      } else {
        showBubble(`存记忆失败：${r?.error || "未知原因"}`, 3400);
      }
    } catch (err) {
      showBubble(`存记忆失败：${String(err)}`, 3400);
    }
  };

  // Persona form + weather badge refresh
  $("pet-env-badge").onclick = async () => {
    $("pet-env-badge").textContent = "刷新天气中…";
    await refreshWeather(true);
  };
  $("pf-save-btn").onclick = async () => {
    persona = {
      name: $("pf-name").value.trim() || pack?.name || "伙伴",
      userTitle: $("pf-user").value.trim() || "你",
      systemPrompt: $("pf-prompt").value.trim(),
    };
    await invoke("save_local_pet_persona", { persona });
    const nextTop = $("pf-top").checked;
    const nextWeather = $("pf-weather").checked;
    const nextStickers = $("pf-stickers").checked;
    await invoke("set_local_pet_window_opts", { width: null, height: null, alwaysOnTop: nextTop, skipTaskbar: null });
    await persistState({
      randomActions: $("pf-random").checked,
      roamEnabled: $("pf-roam").checked,
      whisperAuto: $("pf-whisper").checked,
      bubbles: $("pf-bubbles").checked,
      envWeather: nextWeather,
      stickersEnabled: nextStickers,
      alwaysOnTop: nextTop,
    });
    if (!nextStickers) hideSticker();
    if (nextWeather) refreshWeather(false);
    else { weatherInfo = null; updateEnvBadge(); }
    if (!petState.roamEnabled) stopRoam();
    if (!petState.bubbles) hideBubble();
    $("pet-persona").hidden = true;
    showBubble(`记好啦，${userTitle()}！以后我都按新人设陪你~`, 3200);
  };
  $("pf-reset-btn").onclick = () => {
    const def = pack?.defaultPersona || {};
    $("pf-name").value = def.name || pack?.name || "";
    $("pf-user").value = def.userTitle || "";
    $("pf-prompt").value = def.systemPrompt || "";
  };

  // Distinguish clean click vs drag (calling startDragging on pointerdown swallows click events on WebView2!)
  const stage = $("pet-stage");
  let downPos = null;
  let dragStarted = false;

  const handleTap = () => {
    if (isSleeping()) {
      showBubble(pick(pack?.texts?.sleep_refuse) || "我在睡觉……");
      return;
    }
    const now = Date.now();
    clickStreak = now - lastClickAt < 1800 ? clickStreak + 1 : 1;
    lastClickAt = now;
    triggerBoing();

    if (clickStreak >= 4) {
      clickStreak = 0;
      const angryFile = pickFromCategory(pack?.categories?.angry, "");
      if (angryFile && angryFile !== pack?.animations?.idle) {
        playClip(angryFile, "click", { loop: false, text: pick(pack?.texts?.angry) });
      } else {
        showBubble(pick(pack?.texts?.angry) || "再戳就要生气啦！");
      }
      return;
    }
    const clickPool = pack?.categories?.click || [];
    if (!activeBusy && clickPool.length) {
      const chosen = pickWeighted(clickPool, lastRandomFile);
      if (chosen?.file) {
        lastRandomFile = chosen.file;
        playClip(chosen.file, "click", { loop: false, text: chosen.text || pick(pack?.texts?.click) });
        return;
      }
    }
    showBubble(pick(pack?.texts?.click) || "嗯哼？", 2800);
  };

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest?.(".pet-toolbar")) return;
    stopRoam();
    closeMenu();
    downPos = { x: e.screenX, y: e.screenY };
    dragStarted = false;
    isDragging = false;
  });
  stage.addEventListener("pointermove", async (e) => {
    if (!downPos || dragStarted || (e.buttons & 1) === 0) return;
    const dist = Math.hypot(e.screenX - downPos.x, e.screenY - downPos.y);
    if (dist < 6) return;
    dragStarted = true;
    isDragging = true;
    downPos = null;
    try {
      await currentWin?.startDragging?.();
    } catch {}
    setTimeout(() => { isDragging = false; }, 120);
  });
  stage.addEventListener("pointerup", (e) => {
    if (e.button !== 0) return;
    const wasTap = Boolean(downPos) && !dragStarted;
    downPos = null;
    dragStarted = false;
    isDragging = false;
    if (wasTap) handleTap();
  });
  stage.addEventListener("pointercancel", () => {
    downPos = null;
    dragStarted = false;
    isDragging = false;
  });
  stage.addEventListener("dblclick", (e) => {
    if (e.target.closest?.(".pet-toolbar")) return;
    if (isSleeping()) toggleSleep();
  });

  // Ctrl + wheel resize
  window.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    resizePet(petState.size + (e.deltaY < 0 ? 30 : -30));
  }, { passive: false });

  // Right-click menu
  stage.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    stopRoam();
    const menu = $("pet-menu");
    updateLabels();
    menu.hidden = false;
    menu.style.left = `${Math.min(window.innerWidth - 172, Math.max(6, e.clientX))}px`;
    menu.style.top = `${Math.min(window.innerHeight - 280, Math.max(6, e.clientY))}px`;
  });
  $("pet-menu").addEventListener("click", async (e) => {
    const btn = e.target.closest?.("button[data-m]");
    if (!btn) return;
    const action = btn.dataset.m;
    if (action === "actions") { $("pet-actions-sub").hidden = !$("pet-actions-sub").hidden; return; }
    closeMenu();
    if (action === "chat") openChatBar();
    else if (action === "newconv") {
      if (tauriEvent?.emit) await tauriEvent.emit("pet:dispatch_task", { text: "", newConv: true });
      showBubble("已帮你创建新会话啦！", 2800);
    } else if (action === "whisper") doWhisper();
    else if (action === "todo") toggleTodo();
    else if (action === "notes") toggleNotes();
    else if (action === "sleep") toggleSleep();
    else if (action === "roam") {
      const next = !petState.roamEnabled;
      await persistState({ roamEnabled: next });
      if (!next) stopRoam();
      showBubble(next ? "好耶，可以到处飞咯！" : "收到，乖乖待在这里~");
    } else if (action === "persona") openPersonaCard();
    else if (action === "top") {
      const next = !petState.alwaysOnTop;
      await invoke("set_local_pet_window_opts", { width: null, height: null, alwaysOnTop: next, skipTaskbar: null });
      await persistState({ alwaysOnTop: next });
    } else if (action === "reset") {
      stopRoam();
      await persistState({ x: null, y: null });
      await invoke("reset_local_pet_position");
    } else if (action === "main") await invoke("show_main_window");
    else if (action === "hide") $("btn-hide").click();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.("#pet-menu")) closeMenu();
  });

  const menu = $("pet-menu");
  const menuObs = new MutationObserver(scheduleHitRects);
  for (const id of ["pet-menu", "pet-chat", "pet-todo", "pet-notes", "pet-persona", "pet-bubble"]) {
    const el = $(id);
    if (el) menuObs.observe(el, { attributes: true, attributeFilter: ["hidden", "class"] });
  }
  window.addEventListener("resize", scheduleHitRects);

  // Shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") {
      if (e.key === "Escape") closeCards();
      return;
    }
    const k = e.key.toLowerCase();
    if (k === "c") openChatBar();
    else if (k === "t") doWhisper();
    else if (k === "d") toggleTodo();
    else if (k === "n") toggleNotes();
    else if (k === "p") openPersonaCard();
    else if (k === "z") toggleSleep();
    else if (k === "h") $("btn-hide").click();
    else if (e.key === "Escape") { closeMenu(); closeCards(); hideBubble(); }
  });

  // Persist dragged position
  if (currentWin?.onMoved) {
    currentWin.onMoved(({ payload }) => {
      if (isRoaming) return;
      clearTimeout(posSaveTimer);
      posSaveTimer = setTimeout(() => {
        if (payload && Number.isFinite(payload.x) && Number.isFinite(payload.y)) {
          persistState({ x: Math.round(payload.x), y: Math.round(payload.y) });
        }
      }, 300);
    });
  }
}

async function bindEvents() {
  if (!tauriEvent?.listen) return;
  const stage = $("pet-stage");
  // Use current Webview-scoped drag-drop listener so drops on other windows never bleed here
  const currentWebview = window.__TAURI__?.webview?.getCurrentWebview?.();
  const onDragEnter = () => {
    stopRoam();
    stage.classList.add("is-dragover");
    showBubble(`松手就能交给${companionName()}啦！`, 6000);
  };
  const onDragLeave = () => {
    stage.classList.remove("is-dragover");
    if (!bubbleInteractive) hideBubble();
  };
  const onDragDrop = (paths) => {
    stage.classList.remove("is-dragover");
    handleDroppedPaths(Array.isArray(paths) ? paths : []);
  };
  if (currentWebview?.onDragDropEvent) {
    await currentWebview.onDragDropEvent((event) => {
      const p = event?.payload;
      if (!p) return;
      if (p.type === "enter") onDragEnter();
      else if (p.type === "leave") onDragLeave();
      else if (p.type === "drop") onDragDrop(p.paths);
    });
  } else {
    const label = currentWin?.label || "local-pet";
    const targetOpts = { target: { kind: "Webview", label } };
    tauriEvent.listen("tauri://drag-enter", onDragEnter, targetOpts);
    tauriEvent.listen("tauri://drag-leave", onDragLeave, targetOpts);
    tauriEvent.listen("tauri://drag-drop", ({ payload }) => onDragDrop(payload?.paths), targetOpts);
  }

  await tauriEvent.listen("pet:event", ({ payload }) => {
    const ev = payload?.state;
    if (!ev) return;
    if (ev === "thinking") {
      if (!activeBusy) busyStartedAt = Date.now();
      activeBusy = true;
      const now = Date.now();
      if (currentState === "thinking" && now - lastThinkAt < 6000) return;
      lastThinkAt = now;
      playWorkState("thinking", true);
    } else if (ev === "working") {
      if (!activeBusy) busyStartedAt = Date.now();
      activeBusy = true;
      const tool = String(payload?.toolName || "").toLowerCase();
      let sub = "working";
      if (/read|search|glob|list|grep|browser|fetch/.test(tool)) sub = "search";
      else if (/edit|write|run_command|shell|terminal|patch/.test(tool)) sub = "coding";
      else if (/memory|note|todo/.test(tool)) sub = "write";
      playWorkState(sub, true);
    } else if (ev === "result") {
      activeBusy = true;
      playWorkState("result", false);
    } else if (ev === "waiting") {
      activeBusy = true;
      playWorkState("waiting", true);
    } else if (ev === "success") {
      activeBusy = false;
      busyStartedAt = 0;
      playWorkState("success", true);
    } else if (ev === "error") {
      activeBusy = false;
      busyStartedAt = 0;
      playWorkState("error", true);
    }
  });

  // Live bidirectional sync from Harness main window
  await tauriEvent.listen("pet:todos_updated", ({ payload }) => {
    if (Array.isArray(payload)) {
      todos = payload;
      if (!$("pet-todo").hidden) renderTodos();
    }
  });
  await tauriEvent.listen("pet:notes_updated", ({ payload }) => {
    if (Array.isArray(payload)) {
      notes = payload;
      if (!$("pet-notes").hidden && !editingNoteId) renderNotesList();
    }
  });

  await tauriEvent.listen("pet:command", async ({ payload }) => {
    const cmd = payload?.cmd;
    if (cmd === "sleep" || cmd === "wake" || cmd === "toggle_sleep") toggleSleep();
    else if (cmd === "chat") openChatBar();
    else if (cmd === "persona") openPersonaCard();
    else if (cmd === "whisper") doWhisper();
    else if (cmd === "todo") toggleTodo();
    else if (cmd === "notes") toggleNotes();
    else if (cmd === "set_size" && payload.size) await resizePet(payload.size);
    else if (cmd === "set_bubbles") {
      await persistState({ bubbles: Boolean(payload.bubbles) });
      if (!petState.bubbles) hideBubble();
    } else if (cmd === "set_whisper_auto") await persistState({ whisperAuto: Boolean(payload.whisperAuto) });
    else if (cmd === "set_always_on_top") {
      const top = Boolean(payload.alwaysOnTop);
      await invoke("set_local_pet_window_opts", { width: null, height: null, alwaysOnTop: top, skipTaskbar: null });
      await persistState({ alwaysOnTop: top });
    } else if (cmd === "set_theme") {} // Keep cute cream-white & rose-gold bubble readable in both themes
    else if (cmd === "reset_pos") {
      stopRoam();
      await persistState({ x: null, y: null });
      await invoke("reset_local_pet_position");
    }
  });
}

async function init() {
  try {
    const res = await invoke("get_local_pet_pack");
    if (!res?.ok || !res.pack) return;
    pack = res.pack;
    availableSet = new Set(Array.isArray(res.availableFiles) ? res.availableFiles : []);

    const defP = pack.defaultPersona || {};
    persona = { name: defP.name || pack.name || "", userTitle: defP.userTitle || "", systemPrompt: defP.systemPrompt || "" };
    const pRes = await invoke("get_local_pet_persona");
    if (pRes?.ok && pRes.persona) persona = { ...persona, ...pRes.persona };

    const saved = await invoke("get_local_pet_state");
    if (saved?.ok && saved.state) petState = { ...petState, ...saved.state };
    else petState.size = Number(pack.defaultSize || 256);

    const todoRes = await invoke("get_local_pet_todos");
    if (todoRes?.ok && Array.isArray(todoRes.todos)) todos = todoRes.todos;

    const noteRes = await invoke("get_local_pet_notes");
    if (noteRes?.ok && Array.isArray(noteRes.notes)) notes = noteRes.notes;

    populateActionsMenu();
    bindUI();
    await bindEvents();
    updateLabels();
    restartTimers();
    playIdle();
    scheduleHitRects();
    setTimeout(reportHitRects, 180);
    setInterval(reportHitRects, 500);
    clearInterval(todoCheckTimer);
    todoCheckTimer = setInterval(checkTodoReminders, 15000);
    setTimeout(checkTodoReminders, 2500);
    refreshWeather(false);
    clearInterval(weatherTimer);
    weatherTimer = setInterval(() => refreshWeather(false), 30 * 60 * 1000);
    preloadInitial().catch(() => {});
  } catch {}
}

init();
