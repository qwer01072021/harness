// Personal Harness — Archon Five Themes (生 / 死 / 时 / 空 / 理)
// Full-window jewel-glass backdrops, true transparent-alpha emblems, and silky zero-flicker Canvas FX.

export const ARCHON_THEME_IDS = ["life", "death", "time", "space", "reason"];

export const ARCHON_THEMES = {
  life: {
    id: "life",
    char: "生",
    name: "生 · 纳贝里士",
    modelAlias: "PAIMON-生",
    swatch: "radial-gradient(circle at 82% 16%, rgba(92,218,244,0.65), transparent 55%), linear-gradient(150deg, #332b20, #473924, #5c4627)",
    primary: { src: "assets/themes/life_flower.webp", width: 94, opacity: 0.68 },
    secondary: { src: "assets/themes/life_eye.webp", width: 148, opacity: 0.60 },
  },
  death: {
    id: "death",
    char: "死",
    name: "死 · 若娜瓦",
    modelAlias: "PAIMON-死",
    swatch: "radial-gradient(circle at 82% 16%, rgba(226,72,98,0.72), transparent 55%), linear-gradient(160deg, #301d28, #422230, #542838)",
    primary: { src: "assets/themes/death.webp", width: 156, opacity: 0.64 },
    secondary: null,
  },
  time: {
    id: "time",
    char: "时",
    name: "时 · 伊斯塔露",
    modelAlias: "PAIMON-时",
    swatch: "radial-gradient(circle at 82% 16%, rgba(104,224,248,0.70), transparent 55%), linear-gradient(170deg, #2c2e60, #524a98, #6455a8)",
    primary: { src: "assets/themes/time.webp", width: 162, opacity: 0.68 },
    secondary: null,
  },
  space: {
    id: "space",
    char: "空",
    name: "空 · 阿斯莫代",
    modelAlias: "PAIMON-空",
    swatch: "radial-gradient(circle at 82% 16%, rgba(242,72,92,0.72), transparent 55%), linear-gradient(155deg, #2e1f36, #40243e, #522844)",
    primary: { src: "assets/themes/space.webp", width: 209, opacity: 0.68 },
    secondary: null,
  },
  reason: {
    id: "reason",
    char: "理",
    name: "理 · 耀光珍珠白",
    modelAlias: "PAIMON-理",
    swatch: "radial-gradient(circle at 50% 8%, rgba(255,255,255,0.78), transparent 55%), radial-gradient(circle at 18% 82%, rgba(128,232,255,0.55), transparent 55%), linear-gradient(168deg, #404c73, #61678f)",
    primary: { src: "assets/themes/reason.webp", width: 138, opacity: 0.66 },
    secondary: null,
  },
};

const STORE_FOLLOW = "personal.harness.themeFollowModel";
const STORE_FX = "personal.harness.themeFxEnabled";
const STORE_CORNER = "personal.harness.themeEmblemCorner";

export function isArchonTheme(id) {
  return ARCHON_THEME_IDS.includes(String(id || ""));
}

export function getThemeFollowModel() {
  try { return localStorage.getItem(STORE_FOLLOW) !== "0"; } catch { return true; }
}
export function setThemeFollowModel(on) {
  try { localStorage.setItem(STORE_FOLLOW, on ? "1" : "0"); } catch {}
}

export function getThemeFxEnabled() {
  try { return localStorage.getItem(STORE_FX) !== "0"; } catch { return true; }
}
export function setThemeFxEnabled(on) {
  try { localStorage.setItem(STORE_FX, on ? "1" : "0"); } catch {}
  syncArchonFxState();
}

export function getThemeEmblemCorner() {
  try {
    const v = localStorage.getItem(STORE_CORNER) || "tr";
    return ["tr", "tl", "br", "bl"].includes(v) ? v : "tr";
  } catch { return "tr"; }
}
export function setThemeEmblemCorner(corner) {
  const v = ["tr", "tl", "br", "bl"].includes(corner) ? corner : "tr";
  try { localStorage.setItem(STORE_CORNER, v); } catch {}
  syncArchonEmblems(document.documentElement.dataset.theme || "");
}

// Resolve theme id from a local config id / cloud model name (supports explicit keywords + fallback index order)
export function resolveArchonThemeForModel(rawName = "", idx = -1) {
  const s = String(rawName || "").toLowerCase();
  if (/paimon-生|生之执政|naberius|\blife\b/.test(s)) return "life";
  if (/paimon-死|死之执政|ronova|\bdeath\b/.test(s)) return "death";
  if (/paimon-时|时之执政|istaroth|\btime\b/.test(s)) return "time";
  if (/paimon-空|空之执政|asmoday|\bspace\b/.test(s)) return "space";
  if (/paimon-理|原初之理|phanes|heavenly|\breason\b/.test(s)) return "reason";
  if (idx >= 0 && idx < ARCHON_THEME_IDS.length) return ARCHON_THEME_IDS[idx];
  return null;
}

export function getModelDisplayName(cfg, idx = -1) {
  if (!cfg) return "未选择模型";
  const mapped = resolveArchonThemeForModel(cfg.id, idx);
  if (mapped && ARCHON_THEMES[mapped]) {
    const badge = cfg.engine_kind === "polystrata" ? "[Poly] " : "";
    return `${badge}${ARCHON_THEMES[mapped].modelAlias}`;
  }
  const badge = cfg.engine_kind === "polystrata" ? "[Poly] " : "";
  return `${badge}${cfg.id}`;
}

// ---- Runtime FX & Emblem Controller ----
let initialized = false;
let canvasEl = null;
let ctx = null;
let opalEl = null;
let emb1El = null;
let emb2El = null;
let rafId = 0;
let activeTheme = "";
let items = [];
let tSec = 0;
let lastTs = 0;

const featherImg = new Image();
featherImg.src = "assets/themes/death_feather.png";

function rand(a, b) { return a + Math.random() * (b - a); }
function smoothFade(p) {
  const s = Math.sin(Math.max(0, Math.min(1, p)) * Math.PI);
  return s * s; // C1 continuous raised-cosine: zero flicker at start & end
}

function oppositeCorner(slot) {
  if (slot === "tr") return "tl";
  if (slot === "tl") return "tr";
  if (slot === "br") return "bl";
  return "br";
}

function placeEmblem(el, slot, width, opacity) {
  if (!el) return;
  el.style.width = `${width}px`;
  el.style.setProperty("--emb-op", String(opacity));
  el.style.top = "auto";
  el.style.bottom = "auto";
  el.style.left = "auto";
  el.style.right = "auto";
  if (slot === "tr") { el.style.top = "52px"; el.style.right = "20px"; }
  else if (slot === "tl") { el.style.top = "52px"; el.style.left = "20px"; }
  else if (slot === "br") { el.style.bottom = "112px"; el.style.right = "20px"; }
  else { el.style.bottom = "112px"; el.style.left = "20px"; }
}

function syncArchonEmblems(themeId) {
  if (!emb1El || !emb2El) return;
  if (!isArchonTheme(themeId)) {
    emb1El.hidden = true;
    emb2El.hidden = true;
    return;
  }
  const meta = ARCHON_THEMES[themeId];
  const corner = getThemeEmblemCorner();
  emb1El.src = meta.primary.src;
  placeEmblem(emb1El, corner, meta.primary.width, meta.primary.opacity);
  emb1El.hidden = false;

  if (meta.secondary) {
    emb2El.src = meta.secondary.src;
    placeEmblem(emb2El, oppositeCorner(corner), meta.secondary.width, meta.secondary.opacity);
    emb2El.hidden = false;
  } else {
    emb2El.hidden = true;
  }
}

function resizeCanvas() {
  if (!canvasEl || !ctx) return;
  const w = window.innerWidth || 1280;
  const h = window.innerHeight || 720;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvasEl.width = Math.max(1, Math.floor(w * dpr));
  canvasEl.height = Math.max(1, Math.floor(h * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function spawnItem(themeId, w, h, stagger = false) {
  if (themeId === "space") {
    const maxLife = rand(3.6, 5.0);
    return {
      x: rand(36, w - 36), y: rand(36, h - 46), s: rand(11, 20),
      vx: rand(-6, 6), vy: rand(-14, -5),
      ax: rand(0, 6.28), ay: rand(0, 6.28), vax: rand(-0.55, 0.55), vay: rand(0.45, 0.85),
      age: stagger ? rand(0, maxLife) : 0, wait: stagger ? 0 : rand(0.2, 1.0), maxLife,
    };
  }
  if (themeId === "life") {
    const maxLife = rand(3.2, 4.8);
    return {
      x: rand(26, w - 26), y: rand(26, h - 30), s: rand(10, 23),
      vx: rand(-4, 4), vy: rand(-15, -7),
      hue: Math.random() < 0.74 ? "cyan" : "gold",
      age: stagger ? rand(0, maxLife) : 0, wait: stagger ? 0 : rand(0.15, 0.9), maxLife,
    };
  }
  if (themeId === "death") {
    const maxLife = rand(2.8, 3.6);
    return {
      x: rand(24, w - 24), y: rand(14, h * 0.74), w: rand(20, 32),
      vx: rand(-8, 8), vy: rand(24, 40),
      swayAmp: rand(15, 28), swayFreq: rand(1.1, 1.7), swayPhase: rand(0, 6.28),
      rot: rand(-0.45, 0.45), rotAmp: rand(0.26, 0.46),
      flipSpeed: rand(0.9, 1.45), flipPhase: rand(0, 6.28),
      maxOp: rand(0.56, 0.80),
      age: stagger ? rand(0, maxLife) : 0, wait: stagger ? 0 : rand(0.1, 0.6), maxLife,
    };
  }
  if (themeId === "time") {
    const maxLife = rand(2.8, 4.4);
    return {
      x: rand(20, w - 20), y: rand(-20, h * 0.72),
      len: rand(20, 46), w: rand(2.0, 3.2), vy: rand(34, 62),
      hasBeam: Math.random() < 0.52,
      age: stagger ? rand(0, maxLife) : 0, wait: stagger ? 0 : rand(0.1, 0.8), maxLife,
    };
  }
  const maxLife = rand(3.0, 5.4);
  return {
    x: rand(20, w - 20), y: rand(20, h - 20), s: rand(2.8, 7.2),
    vy: rand(-5, -1.2), hue: Math.random(),
    age: stagger ? rand(0, maxLife) : 0, wait: stagger ? 0 : rand(0.1, 0.8), maxLife,
  };
}

function seedItems() {
  if (!isArchonTheme(activeTheme)) { items = []; return; }
  const w = window.innerWidth || 1280;
  const h = window.innerHeight || 720;
  const counts = { life: 13, space: 10, death: 9, time: 18, reason: 28 };
  items = Array.from({ length: counts[activeTheme] || 10 }, () => spawnItem(activeTheme, w, h, true));
}

function drawSingleDiagonalDNA(w, h) {
  const x0 = -w * 0.04, y0 = h * 0.36;
  const x1 = w * 1.04, y1 = h * 1.02;
  const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len;
  const steps = 104, freq = 2.65, amp = 36;
  const pts1 = [], pts2 = [];
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const bend = Math.sin(u * Math.PI * 1.35 + 0.35) * 34;
    const cx = x0 + dx * u + nx * bend;
    const cy = y0 + dy * u + ny * bend;
    const persp = 0.72 + 0.50 * u;
    const ph = u * freq * Math.PI * 2 + tSec * 0.52;
    const off = Math.sin(ph) * amp * persp;
    const depth = Math.cos(ph);
    pts1.push({ x: cx + nx * off, y: cy + ny * off, depth, u });
    pts2.push({ x: cx - nx * off, y: cy - ny * off, depth: -depth, u });
  }
  ctx.save();
  for (let i = 0; i <= steps; i += 2) {
    const a = pts1[i], b = pts2[i];
    const edge = Math.sin(a.u * Math.PI);
    const ra = (0.14 + 0.30 * (1 - Math.abs(a.depth))) * edge;
    if (ra < 0.02) continue;
    ctx.strokeStyle = `rgba(232,180,74,${ra.toFixed(3)})`;
    ctx.lineWidth = 0.9;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.fillStyle = `rgba(255,232,152,${(ra * 1.5).toFixed(3)})`;
    ctx.beginPath(); ctx.arc(a.x, a.y, 1.25, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(b.x, b.y, 1.15, 0, Math.PI * 2); ctx.fill();
  }
  const rail = (pts, col, lw) => {
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.lineCap = "round"; ctx.stroke();
  };
  rail(pts1, "rgba(222,166,62,0.22)", 5.2);
  rail(pts2, "rgba(206,146,48,0.17)", 4.6);
  rail(pts1, "rgba(255,224,136,0.56)", 1.5);
  rail(pts2, "rgba(246,206,112,0.44)", 1.35);
  ctx.restore();
}

function drawPrismSilk(w, h) {
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const arcs = [
    { yBase: h * 0.88, amp: 26, freq: 0.0055, spd: 0.32, lw: 2.2, alpha: 0.28 },
    { yBase: h * 0.90, amp: 20, freq: 0.0072, spd: -0.25, lw: 1.5, alpha: 0.22 },
    { yBase: h * 0.12, amp: 16, freq: 0.0050, spd: 0.20, lw: 1.2, alpha: 0.15 },
  ];
  arcs.forEach((a, i) => {
    const g = ctx.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, "rgba(132,232,255,0)");
    g.addColorStop(0.22, `rgba(132,232,255,${a.alpha})`);
    g.addColorStop(0.46, `rgba(255,255,255,${a.alpha * 1.4})`);
    g.addColorStop(0.70, `rgba(246,168,255,${a.alpha})`);
    g.addColorStop(0.86, `rgba(255,230,162,${a.alpha * 0.85})`);
    g.addColorStop(1, "rgba(255,230,162,0)");
    ctx.strokeStyle = g;
    ctx.lineWidth = a.lw * 5;
    ctx.globalAlpha = 0.20;
    ctx.beginPath();
    for (let x = 0; x <= w; x += 18) {
      const y = a.yBase + Math.sin(x * a.freq + tSec * a.spd + i * 1.8) * a.amp;
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.globalAlpha = 0.82;
    ctx.lineWidth = a.lw;
    ctx.stroke();
  });
  ctx.restore();
}

function drawNeonCube(p, env) {
  const s = p.s * 0.5 * (0.84 + 0.16 * Math.sqrt(env));
  const verts = [[-s,-s,-s],[s,-s,-s],[s,s,-s],[-s,s,-s],[-s,-s,s],[s,-s,s],[s,s,s],[-s,s,s]];
  const cx = Math.cos(p.ax), sx = Math.sin(p.ax), cy = Math.cos(p.ay), sy = Math.sin(p.ay);
  const pts = verts.map(([vx, vy, vz]) => {
    const x1 = vx * cy - vz * sy, z1 = vx * sy + vz * cy;
    const y2 = vy * cx - z1 * sx, z2 = vy * sx + z1 * cx;
    const k = 120 / (120 + z2);
    return { x: p.x + x1 * k, y: p.y + y2 * k, z: z2 };
  });
  const faces = [[0,1,2,3],[4,5,6,7],[0,1,5,4],[2,3,7,6],[1,2,6,5],[0,3,7,4]];
  const ordered = faces.map((f) => ({ f, z: f.reduce((a, i) => a + pts[i].z, 0) / 4 })).sort((a, b) => b.z - a.z);
  ctx.save();
  ctx.globalAlpha = env * 0.86;
  for (const { f } of ordered) {
    ctx.beginPath();
    ctx.moveTo(pts[f[0]].x, pts[f[0]].y);
    for (let k = 1; k < 4; k++) ctx.lineTo(pts[f[k]].x, pts[f[k]].y);
    ctx.closePath();
    ctx.fillStyle = "rgba(38,4,10,0.82)"; ctx.fill();
    ctx.strokeStyle = "rgba(255,24,46,0.30)"; ctx.lineWidth = 4.2; ctx.lineJoin = "round"; ctx.stroke();
    ctx.strokeStyle = "rgba(255,36,56,0.96)"; ctx.lineWidth = 1.25; ctx.stroke();
  }
  ctx.restore();
}

function drawDotSquare(p, env) {
  const s = p.s * (0.90 + 0.10 * Math.sqrt(env));
  const isCyan = p.hue === "cyan";
  ctx.save();
  ctx.globalAlpha = env * (isCyan ? 0.36 : 0.28);
  ctx.fillStyle = isCyan ? "rgba(86,232,255,0.20)" : "rgba(244,206,108,0.18)";
  ctx.fillRect(p.x - 3, p.y - 3, s + 6, s + 6);
  ctx.fillStyle = isCyan ? "rgba(104,242,255,0.82)" : "rgba(246,214,118,0.80)";
  ctx.fillRect(p.x, p.y, s, s);
  ctx.strokeStyle = isCyan ? "rgba(220,255,255,0.82)" : "rgba(255,244,198,0.78)";
  ctx.lineWidth = 0.85; ctx.strokeRect(p.x + 0.4, p.y + 0.4, s - 0.8, s - 0.8);
  if (isCyan && s >= 14) {
    ctx.fillStyle = "rgba(255,255,255,0.42)";
    for (let gx = 3; gx < s - 2; gx += 4)
      for (let gy = 3; gy < s - 2; gy += 4)
        ctx.fillRect(p.x + gx, p.y + gy, 1.05, 1.05);
  }
  ctx.restore();
}

function drawFeather(p, env) {
  if (!featherImg.complete || !featherImg.naturalWidth) return;
  const swayX = Math.sin(p.age * p.swayFreq + p.swayPhase) * p.swayAmp;
  const rotZ = p.rot + Math.sin(p.age * p.swayFreq * 0.92 + p.swayPhase) * p.rotAmp;
  const fc = Math.cos(p.age * p.flipSpeed + p.flipPhase);
  const sx = (Math.sign(fc) || 1) * (0.38 + 0.62 * Math.abs(fc));
  const h = p.w * (featherImg.naturalHeight / featherImg.naturalWidth);
  ctx.save();
  ctx.translate(p.x + swayX, p.y);
  ctx.rotate(rotZ);
  ctx.scale(sx, 1);
  ctx.globalAlpha = env * p.maxOp;
  ctx.drawImage(featherImg, -p.w / 2, -h / 2, p.w, h);
  ctx.restore();
}

function drawTimeStreak(p, env) {
  ctx.save();
  ctx.globalAlpha = env * 0.88;
  if (p.hasBeam) {
    const beam = ctx.createLinearGradient(p.x, p.y - p.len * 3.8, p.x, p.y + p.len * 1.15);
    beam.addColorStop(0, "rgba(176,162,255,0)");
    beam.addColorStop(0.72, "rgba(208,188,255,0.14)");
    beam.addColorStop(1, "rgba(255,224,152,0.18)");
    ctx.fillStyle = beam;
    ctx.fillRect(p.x - p.w * 2.2, p.y - p.len * 3.8, p.w * 4.4, p.len * 4.95);
  }
  const halo = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.len);
  halo.addColorStop(0, "rgba(255,198,92,0)");
  halo.addColorStop(0.28, "rgba(255,206,108,0.36)");
  halo.addColorStop(0.78, "rgba(255,200,96,0.34)");
  halo.addColorStop(1, "rgba(255,184,72,0)");
  ctx.fillStyle = halo;
  ctx.fillRect(p.x - p.w * 1.6, p.y, p.w * 3.2, p.len);
  const core = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.len);
  core.addColorStop(0, "rgba(255,232,162,0)");
  core.addColorStop(0.22, "rgba(255,250,228,0.96)");
  core.addColorStop(0.78, "rgba(255,240,186,0.92)");
  core.addColorStop(1, "rgba(255,204,108,0)");
  ctx.fillStyle = core;
  ctx.fillRect(p.x - 0.85, p.y, 1.7, p.len);
  ctx.restore();
}

function drawReasonStar(p, env) {
  const s = p.s;
  const col = p.hue < 0.42 ? "255,255,255" : p.hue < 0.68 ? "152,238,255" : p.hue < 0.88 ? "246,184,255" : "255,232,168";
  const a = env * 0.84;
  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.globalCompositeOperation = "lighter";
  const rg = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 2.2);
  rg.addColorStop(0, `rgba(${col},${(a * 0.55).toFixed(3)})`);
  rg.addColorStop(1, `rgba(${col},0)`);
  ctx.fillStyle = rg;
  ctx.beginPath(); ctx.arc(0, 0, s * 2.2, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = `rgba(${col},${a.toFixed(3)})`;
  ctx.beginPath();
  ctx.moveTo(0, -s); ctx.quadraticCurveTo(s * 0.12, -s * 0.12, s, 0);
  ctx.quadraticCurveTo(s * 0.12, s * 0.12, 0, s);
  ctx.quadraticCurveTo(-s * 0.12, s * 0.12, -s, 0);
  ctx.quadraticCurveTo(-s * 0.12, -s * 0.12, 0, -s);
  ctx.fill();
  ctx.restore();
}

function stopLoop() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  if (ctx && canvasEl) ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
}

function startLoop() {
  if (rafId || !canvasEl || !ctx || !isArchonTheme(activeTheme) || !getThemeFxEnabled()) return;
  lastTs = performance.now();
  const tick = (ts) => {
    if (!isArchonTheme(activeTheme) || !getThemeFxEnabled()) { stopLoop(); return; }
    const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
    lastTs = ts;
    tSec += dt;
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    ctx.clearRect(0, 0, w, h);

    if (activeTheme === "life") drawSingleDiagonalDNA(w, h);
    if (activeTheme === "reason") drawPrismSilk(w, h);

    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      if (p.wait > 0) { p.wait -= dt; continue; }
      p.age += dt;
      const prog = p.age / p.maxLife;
      if (prog >= 1) { items[i] = spawnItem(activeTheme, w, h, false); continue; }
      const env = smoothFade(prog);
      if (activeTheme === "space") { p.x += p.vx * dt; p.y += p.vy * dt; p.ax += p.vax * dt; p.ay += p.vay * dt; drawNeonCube(p, env); }
      else if (activeTheme === "life") { p.x += p.vx * dt; p.y += p.vy * dt; drawDotSquare(p, env); }
      else if (activeTheme === "death") { p.x += p.vx * dt; p.y += p.vy * dt; drawFeather(p, env); }
      else if (activeTheme === "time") { p.y += p.vy * dt; drawTimeStreak(p, env); }
      else if (activeTheme === "reason") { p.y += p.vy * dt; drawReasonStar(p, env); }
    }
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

export function syncArchonFxState() {
  if (!initialized) return;
  const themeId = document.documentElement.dataset.theme || "";
  const isArch = isArchonTheme(themeId);
  if (opalEl) opalEl.hidden = !(themeId === "reason");
  if (canvasEl) canvasEl.hidden = !(isArch && getThemeFxEnabled());
  if (isArch && getThemeFxEnabled()) {
    if (activeTheme !== themeId || !items.length) {
      activeTheme = themeId;
      seedItems();
    }
    startLoop();
  } else {
    activeTheme = themeId;
    stopLoop();
  }
}

export function applyArchonThemeVisuals(themeId) {
  if (!initialized) initArchonThemes();
  activeTheme = themeId || document.documentElement.dataset.theme || "";
  syncArchonEmblems(activeTheme);
  if (opalEl) opalEl.hidden = activeTheme !== "reason";
  if (isArchonTheme(activeTheme) && getThemeFxEnabled()) {
    seedItems();
    if (canvasEl) canvasEl.hidden = false;
    stopLoop();
    startLoop();
  } else {
    stopLoop();
    if (canvasEl) canvasEl.hidden = true;
  }
}

export function initArchonThemes() {
  if (initialized) return;
  initialized = true;
  opalEl = document.getElementById("archon-opal-layer");
  canvasEl = document.getElementById("archon-fx-canvas");
  emb1El = document.getElementById("archon-emblem-primary");
  emb2El = document.getElementById("archon-emblem-secondary");
  if (canvasEl) ctx = canvasEl.getContext("2d");
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);
  applyArchonThemeVisuals(document.documentElement.dataset.theme || "");
}
