use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const VISUAL_BROWSER_RUNNER_JS: &str = r##"
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';

const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function findBrowserExe() {
  for (const p of BROWSER_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const SNAPSHOT_JS = `(() => {
  const clean = (s, max = 120) => String(s ?? '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  for (const old of document.querySelectorAll('[data-strata-ref]')) old.removeAttribute('data-strata-ref');
  const sel = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="tab"],[onclick]';
  const elements = [];
  let seq = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (el.id === '__strata_cursor_host' || el.closest?.('#__strata_cursor_host')) continue;
    if (elements.length >= 65) break;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.03) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const ref = 'e' + (++seq);
    el.setAttribute('data-strata-ref', ref);
    const label = clean(el.getAttribute('aria-label') || el.innerText || el.placeholder || el.value || el.getAttribute('title') || el.tagName);
    elements.push({
      ref,
      tag: el.tagName.toLowerCase(),
      name: label,
      inViewport: r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw,
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      href: el.href ? String(el.href).slice(0, 180) : undefined,
      value: 'value' in el && el.type !== 'password' && el.value ? clean(el.value, 80) : undefined,
    });
  }
  const text = clean(document.body?.innerText || '', 2600);
  return { title: document.title || '', url: location.href, viewport: { width: vw, height: vh }, elements, text };
})()`;

const DEMO_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>鼠标演示页</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 34px 36px;
    font-family: "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
    background: #f8fafc;
    color: #0f172a;
  }
  h1 {
    margin: 0 0 22px;
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .btn-row {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    align-items: center;
    margin-bottom: 26px;
  }
  .demo-btn {
    border: none;
    border-radius: 10px;
    background: #4f6ef7;
    color: #fff;
    padding: 12px 22px;
    font-size: 14.5px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(79, 110, 247, 0.25);
    transition: background 0.14s ease, transform 0.08s ease, box-shadow 0.14s ease;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .demo-btn:hover {
    background: #3b5be8;
    box-shadow: 0 4px 14px rgba(59, 91, 232, 0.35);
  }
  .demo-btn:active, .demo-btn.is-active {
    background: #2b49cf;
    transform: scale(0.985);
    box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.32);
  }
  .status {
    font-size: 15px;
    line-height: 1.9;
    color: #1e293b;
  }
  .status-last {
    font-size: 14px;
    color: #64748b;
  }
</style>
</head>
<body>
  <h1>鼠标演示页</h1>
  <div class="btn-row">
    <button class="demo-btn" id="btn-a" type="button">点我（按钮 A）</button>
    <button class="demo-btn" id="btn-b" type="button">点我（按钮 B）</button>
    <a class="demo-btn" id="demo-link" href="#clicked-link">链接</a>
  </div>
  <div class="status">点击次数：<span id="cnt">0</span></div>
  <div class="status-last" id="last">尚未点击任何按钮</div>
  <script>
    let count = 0;
    const cntEl = document.getElementById('cnt');
    const lastEl = document.getElementById('last');
    const buttons = document.querySelectorAll('.demo-btn');
    function mark(btn, label) {
      count += 1;
      cntEl.textContent = String(count);
      lastEl.textContent = '刚刚点击了：' + label;
      buttons.forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    }
    document.getElementById('btn-a').addEventListener('click', (e) => mark(e.currentTarget, '按钮 A'));
    document.getElementById('btn-b').addEventListener('click', (e) => mark(e.currentTarget, '按钮 B'));
    document.getElementById('demo-link').addEventListener('click', (e) => {
      e.preventDefault();
      mark(e.currentTarget, '链接');
    });
  </script>
</body>
</html>`;

const INSTALL_CURSOR_JS = `(() => {
  if (window.__strataCursor && document.getElementById('__strata_cursor_host')) return true;
  const old = document.getElementById('__strata_cursor_host');
  if (old) old.remove();
  const host = document.createElement('div');
  host.id = '__strata_cursor_host';
  host.style.cssText = 'position:fixed;inset:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = \`
    <style>
      .hl {
        position: fixed;
        left: 0; top: 0;
        border: 2px solid #2563eb;
        border-radius: 9px;
        box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.28);
        pointer-events: none;
        opacity: 0;
        box-sizing: border-box;
      }
      .ripple {
        position: fixed;
        left: 0; top: 0;
        width: 34px; height: 34px;
        border-radius: 999px;
        background: rgba(59, 130, 246, 0.30);
        border: 2px solid rgba(59, 130, 246, 0.85);
        box-shadow: 0 0 18px rgba(59, 130, 246, 0.45);
        pointer-events: none;
        transform: translate(-50%, -50%) scale(0.4);
        opacity: 0;
      }
      .cursor {
        position: fixed;
        left: 0; top: 0;
        width: 24px; height: 24px;
        pointer-events: none;
        transform-origin: 3px 2px;
        filter: drop-shadow(0 2px 5px rgba(15, 23, 42, 0.42));
        opacity: 0;
      }
      .label {
        position: fixed;
        left: 0; top: 0;
        max-width: 320px;
        padding: 5px 11px;
        border-radius: 999px;
        background: rgba(24, 28, 36, 0.92);
        color: #f8fafc;
        font-family: "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.3;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 6px 20px rgba(15, 23, 42, 0.38);
        border: 1px solid rgba(255, 255, 255, 0.14);
        pointer-events: none;
        opacity: 0;
      }
    </style>
    <div class="hl" id="hl"></div>
    <div class="ripple" id="ripple"></div>
    <div class="label" id="label"></div>
    <div class="cursor" id="cursor">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M4.2 2.4L4.6 19.6L9.1 15.3L12.7 21.8L15.4 20.3L11.8 13.8L18.1 13.4L4.2 2.4Z" fill="#0f172a" stroke="#ffffff" stroke-width="1.9" stroke-linejoin="round"/>
      </svg>
    </div>
  \`;
  (document.documentElement || document.body).appendChild(host);
  const hl = shadow.getElementById('hl');
  const ripple = shadow.getElementById('ripple');
  const label = shadow.getElementById('label');
  const cursor = shadow.getElementById('cursor');
  window.__strataCursor = {
    set(opts) {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const x = Number(opts.x ?? 0);
      const y = Number(opts.y ?? 0);
      const scale = opts.pressed ? 0.88 : 1;
      cursor.style.opacity = opts.visible === false ? '0' : '1';
      cursor.style.transform = \`translate3d(\${Math.round(x - 3)}px, \${Math.round(y - 2)}px, 0) scale(\${scale})\`;
      if (opts.rect && opts.rect.w > 0 && opts.rect.h > 0) {
        hl.style.opacity = '1';
        hl.style.left = Math.round(opts.rect.x - 3) + 'px';
        hl.style.top = Math.round(opts.rect.y - 3) + 'px';
        hl.style.width = Math.round(opts.rect.w + 6) + 'px';
        hl.style.height = Math.round(opts.rect.h + 6) + 'px';
      } else if (opts.rect === null) {
        hl.style.opacity = '0';
      }
      if (opts.label) {
        label.textContent = String(opts.label);
        label.style.opacity = '1';
        const lw = Math.min(320, Math.max(80, label.offsetWidth || 160));
        let lx = x + 14;
        let ly = y + 20;
        if (lx + lw + 10 > vw) lx = Math.max(8, x - lw - 12);
        if (ly + 34 > vh) ly = Math.max(8, y - 36);
        label.style.left = Math.round(lx) + 'px';
        label.style.top = Math.round(ly) + 'px';
      } else if (opts.label === '') {
        label.style.opacity = '0';
      }
      if (opts.rippleScale && opts.rippleScale > 0) {
        ripple.style.left = Math.round(x) + 'px';
        ripple.style.top = Math.round(y) + 'px';
        ripple.style.transform = \`translate(-50%, -50%) scale(\${opts.rippleScale})\`;
        ripple.style.opacity = String(opts.rippleOpacity ?? 0.9);
      } else if (opts.rippleScale === 0) {
        ripple.style.opacity = '0';
      }
    },
    hideExtras() {
      hl.style.opacity = '0';
      label.style.opacity = '0';
      ripple.style.opacity = '0';
    }
  };
  return true;
})()`;

const AUDIT_JS = `(() => {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const docOverflow = Math.max(0, (document.documentElement?.scrollWidth || vw) - vw);
  const brokenImages = Array.from(document.querySelectorAll('img')).filter(img => !img.complete || img.naturalWidth === 0).map(img => img.getAttribute('src') || '(img)').slice(0, 10);
  const smallTargets = [];
  for (const el of document.querySelectorAll('a[href],button,input:not([type="hidden"]),[role="button"]')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && (r.width < 22 || r.height < 22)) {
      smallTargets.push({ tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) });
      if (smallTargets.length >= 8) break;
    }
  }
  const clipped = [];
  for (const el of document.querySelectorAll('h1,h2,h3,p,button,a,span,div')) {
    if (el.children.length > 0) continue;
    const st = getComputedStyle(el);
    if ((st.overflowX === 'hidden' || st.overflowX === 'clip') && el.scrollWidth > el.clientWidth + 4) {
      clipped.push((el.innerText || '').trim().slice(0, 50));
      if (clipped.length >= 6) break;
    }
  }
  return {
    title: document.title || '',
    url: location.href,
    viewport: { width: vw, height: vh },
    horizontalOverflowPx: docOverflow,
    brokenImagesCount: brokenImages.length,
    brokenImages,
    smallTapTargetsCount: smallTargets.length,
    smallTargets,
    clippedTextSamples: clipped,
    bodyTextLength: (document.body?.innerText || '').trim().length,
  };
})()`;

let browserProc = null;
let profileDir = null;
let ws = null;
let msgSeq = 0;
const pending = new Map();
const consoleErrors = [];
const pageErrors = [];
let stageServer = null;
let stagePort = 0;
let currentWorkdir = process.cwd();
let stagedHtml = '<!doctype html><html><body><h2>Strata Visual Stage</h2></body></html>';
let viewport = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
let browserHeaded = false;
let lastUrl = '';
let cursorX = 240;
let cursorY = 180;
let pageTitleCache = '';
let pageUrlCache = '';

async function ensureStageServer() {
  if (stageServer) return stagePort;
  stageServer = createServer((req, res) => {
    const rawUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (rawUrl.pathname === '/__current__.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(stagedHtml);
      return;
    }
    if (rawUrl.pathname === '/__mouse_demo__.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(DEMO_PAGE_HTML);
      return;
    }
    const rel = decodeURIComponent(rawUrl.pathname).replace(/^\/+/, '');
    const candidate = resolve(currentWorkdir, rel || 'index.html');
    const rootResolved = resolve(currentWorkdir);
    if (!candidate.toLowerCase().startsWith(rootResolved.toLowerCase()) || !existsSync(candidate) || statSync(candidate).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = extname(candidate).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
    res.end(readFileSync(candidate));
  });
  await new Promise((res) => stageServer.listen(0, '127.0.0.1', res));
  stagePort = stageServer.address().port;
  return stagePort;
}

function cdp(method, params = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!ws || ws.readyState !== 1) return rejectPromise(new Error('CDP socket not open'));
    const id = ++msgSeq;
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectPromise(new Error(`CDP timeout: ${method}`));
    }, 25000);
    pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function closeBrowserOnly() {
  try { ws?.close(); } catch {}
  ws = null;
  pending.clear();
  try { browserProc?.kill('SIGKILL'); } catch {}
  browserProc = null;
  try { if (profileDir) rmSync(profileDir, { recursive: true, force: true }); } catch {}
  profileDir = null;
}

async function ensureBrowser() {
  if (ws && ws.readyState === 1) return;
  const exe = findBrowserExe();
  if (!exe) throw new Error('No Edge or Chrome browser found for visual inspection.');
  profileDir = mkdtempSync(join(tmpdir(), 'strata-lite-browser-'));
  const launchArgs = browserHeaded
    ? [
        `--app=about:blank`,
        `--window-size=${viewport.width + 20},${viewport.height + 64}`,
        '--disable-blink-features=AutomationControlled',
        '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
      ]
    : [
        '--headless=new',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ];
  browserProc = spawn(exe, launchArgs, { cwd: tmpdir(), stdio: ['ignore', 'ignore', 'pipe'] });

  let wsUrl = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !wsUrl) {
    const portFile = join(profileDir, 'DevToolsActivePort');
    if (existsSync(portFile)) {
      const lines = readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (/^\d+$/.test(lines[0] || '')) {
        const list = await fetch(`http://127.0.0.1:${lines[0]}/json/list`).then(r => r.json()).catch(() => []);
        const page = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl) || list[0];
        if (page?.webSocketDebuggerUrl) wsUrl = page.webSocketDebuggerUrl;
      }
    }
    if (!wsUrl) await sleep(150);
  }
  if (!wsUrl) throw new Error('Failed to start browser CDP endpoint.');

  ws = new globalThis.WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('CDP websocket error')), { once: true });
  });
  ws.addEventListener('message', (evt) => {
    let msg;
    try { msg = JSON.parse(String(evt.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const h = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(h.timer);
      if (msg.error) h.reject(new Error(msg.error.message || 'CDP error'));
      else h.resolve(msg.result || {});
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const txt = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      if (txt) consoleErrors.push(txt.slice(0, 300));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const ex = msg.params?.exceptionDetails;
      const txt = ex?.exception?.description || ex?.text || 'Uncaught exception';
      pageErrors.push(String(txt).slice(0, 300));
    }
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('DOM.enable');
  if (!browserHeaded) {
    await cdp('Emulation.setDeviceMetricsOverride', viewport);
  }
}

async function evalJson(expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Evaluation failed');
  return r.result?.value;
}

async function captureFrame(quality = 72) {
  const shot = await cdp('Page.captureScreenshot', { format: 'jpeg', quality });
  return shot?.data ? `data:image/jpeg;base64,${shot.data}` : null;
}

function emitLiveFrame(tool, meta, frame) {
  if (!frame) return;
  process.stdout.write(JSON.stringify({
    event: 'frame',
    tool,
    url: meta.url ?? pageUrlCache,
    title: meta.title ?? pageTitleCache,
    action: meta.action || '',
    cursor: meta.cursor || { x: Math.round(cursorX), y: Math.round(cursorY) },
    viewport: meta.viewport || { width: viewport.width, height: viewport.height },
    headed: browserHeaded,
    frame,
  }) + '\n');
}

async function ensureCursorOverlay() {
  try {
    await evalJson(INSTALL_CURSOR_JS);
  } catch {}
}

async function setCursorVisual(opts) {
  try {
    const jsonOpts = JSON.stringify(opts);
    await evalJson(`window.__strataCursor && window.__strataCursor.set(${jsonOpts})`);
  } catch {}
}

async function refreshPageMeta() {
  try {
    const m = await evalJson(`({ title: document.title || '', url: location.href || '', vw: window.innerWidth || 1280, vh: window.innerHeight || 800 })`);
    if (m) {
      pageTitleCache = m.title || '';
      pageUrlCache = m.url || '';
      return { width: m.vw, height: m.vh };
    }
  } catch {}
  return { width: viewport.width, height: viewport.height };
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

async function glideCursor(tool, targetX, targetY, opts = {}) {
  await ensureCursorOverlay();
  const vp = await refreshPageMeta();
  const startX = Number.isFinite(cursorX) ? cursorX : Math.round(vp.width / 2);
  const startY = Number.isFinite(cursorY) ? cursorY : Math.round(vp.height / 2);
  const dx = targetX - startX;
  const dy = targetY - startY;
  const dist = Math.hypot(dx, dy);
  const steps = opts.instant ? 1 : Math.max(8, Math.min(20, Math.round(dist / 32)));
  const label = opts.label || '';
  const rect = opts.rect || null;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = easeInOutCubic(t);
    const arc = steps > 4 ? Math.sin(t * Math.PI) * Math.min(18, dist * 0.04) : 0;
    const cx = startX + dx * e;
    const cy = startY + dy * e - arc;
    cursorX = cx;
    cursorY = cy;
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
    await setCursorVisual({
      x: cx,
      y: cy,
      visible: true,
      pressed: false,
      label: i >= Math.floor(steps * 0.45) || steps <= 3 ? label : '',
      rect: i >= Math.floor(steps * 0.65) || steps <= 3 ? rect : null,
      rippleScale: 0,
    });
    if (i === 1 || i === steps || i % 2 === 0) {
      const f = await captureFrame(66);
      emitLiveFrame(tool, { action: label, cursor: { x: Math.round(cx), y: Math.round(cy) }, viewport: vp }, f);
    }
    if (!opts.instant && i < steps) await sleep(22);
  }
  cursorX = targetX;
  cursorY = targetY;
  return vp;
}

async function resolveTarget(args) {
  if (args.ref) {
    const cleanRef = String(args.ref).replace(/^@/, '');
    const info = await evalJson(`(() => {
      const el = document.querySelector('[data-strata-ref="${cleanRef}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const name = String(el.getAttribute('aria-label') || el.innerText || el.placeholder || el.value || el.getAttribute('title') || el.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        name,
        ref: '${cleanRef}',
        tag: el.tagName.toLowerCase(),
      };
    })()`);
    if (!info) throw new Error(`Element @${cleanRef} not found; call browser_snapshot first.`);
    return info;
  }
  const x = Number(args.x), y = Number(args.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Provide element ref or valid (x, y) coordinates.');
  const info = await evalJson(`(() => {
    const el = document.elementFromPoint(${x}, ${y});
    if (!el || el.id === '__strata_cursor_host') return { x: ${x}, y: ${y}, rect: null, name: '', ref: '' };
    const hit = el.closest('a,button,input,textarea,select,[role="button"],[role="link"]') || el;
    const r = hit.getBoundingClientRect();
    const ref = hit.getAttribute('data-strata-ref') || '';
    const name = String(hit.getAttribute('aria-label') || hit.innerText || hit.placeholder || hit.value || hit.getAttribute('title') || hit.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
    return {
      x: ${x},
      y: ${y},
      rect: (r.width >= 6 && r.height >= 6 && r.width < window.innerWidth * 0.9) ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null,
      name,
      ref,
    };
  })()`);
  return info || { x, y, rect: null, name: '', ref: '' };
}

function formatActionLabel(verb, target) {
  if (target?.name && target?.ref) return `${verb} "${target.name}" · @${target.ref}`;
  if (target?.name) return `${verb} "${target.name}"`;
  if (target?.ref) return `${verb} @${target.ref}`;
  return `${verb} (${Math.round(target?.x ?? cursorX)}, ${Math.round(target?.y ?? cursorY)})`;
}

async function performAnimatedClick(tool, target) {
  const actionLabel = formatActionLabel('Clicking', target);
  const vp = await glideCursor(tool, target.x, target.y, { label: actionLabel, rect: target.rect });
  // Mouse press + visible click ripple
  await setCursorVisual({
    x: target.x,
    y: target.y,
    visible: true,
    pressed: true,
    label: actionLabel,
    rect: target.rect,
    rippleScale: 0.72,
    rippleOpacity: 0.92,
  });
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  emitLiveFrame(tool, { action: actionLabel, cursor: { x: Math.round(target.x), y: Math.round(target.y) }, viewport: vp }, await captureFrame(70));
  await sleep(105);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await setCursorVisual({
    x: target.x,
    y: target.y,
    visible: true,
    pressed: false,
    label: actionLabel,
    rect: target.rect,
    rippleScale: 1.15,
    rippleOpacity: 0.72,
  });
  await sleep(95);
  const vpAfter = await refreshPageMeta();
  const frameAfter = await captureFrame(75);
  emitLiveFrame(tool, { action: actionLabel, cursor: { x: Math.round(target.x), y: Math.round(target.y) }, viewport: vpAfter }, frameAfter);
  return { actionLabel, frame: frameAfter, viewport: vpAfter };
}

function isLikelyHtmlMarkup(str) {
  return /<[a-zA-Z!/]/.test(String(str || ''));
}

function findLatestWorkspaceHtml(dir) {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(html|htm)$/i.test(e.name))
      .map((e) => ({ name: e.name, mtime: statSync(join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return entries[0]?.name || null;
  } catch {
    return null;
  }
}

async function handleAction(req) {
  const { tool, args = {}, workdir } = req;
  if (workdir) currentWorkdir = workdir;
  await ensureBrowser();

  if (tool === 'browser_open' || tool === 'browser_update_html') {
    consoleErrors.length = 0;
    pageErrors.length = 0;
    let targetUrl = typeof args.url === 'string' ? args.url.trim() : '';
    const rawHtmlArg = typeof args.html === 'string' ? args.html.trim() : '';
    const filePathArg = typeof args.filePath === 'string' ? args.filePath.trim() : '';

    if (rawHtmlArg) {
      if (isLikelyHtmlMarkup(rawHtmlArg)) {
        stagedHtml = args.html;
        const port = await ensureStageServer();
        if (filePathArg) {
          const rel = filePathArg.replace(/^[/\\]+/, '').replace(/\\/g, '/');
          const dest = resolve(currentWorkdir, rel);
          const rootResolved = resolve(currentWorkdir);
          if (dest.toLowerCase().startsWith(rootResolved.toLowerCase())) {
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, args.html, 'utf8');
            targetUrl = `http://127.0.0.1:${port}/${rel}`;
          } else {
            targetUrl = `http://127.0.0.1:${port}/__current__.html`;
          }
        } else {
          targetUrl = `http://127.0.0.1:${port}/__current__.html`;
        }
      } else {
        // Model mistakenly passed a filename/URL (e.g. "pelican-cycling.html") in args.html
        const rel = rawHtmlArg.replace(/^[/\\]+/, '').replace(/\\/g, '/');
        const candidate = resolve(currentWorkdir, rel);
        const rootResolved = resolve(currentWorkdir);
        if (/^https?:\/\//i.test(rawHtmlArg)) {
          targetUrl = rawHtmlArg;
        } else if (candidate.toLowerCase().startsWith(rootResolved.toLowerCase()) && existsSync(candidate) && !statSync(candidate).isDirectory()) {
          try {
            if (/\.(html?|svg)$/i.test(candidate)) stagedHtml = readFileSync(candidate, 'utf8');
          } catch {}
          const port = await ensureStageServer();
          targetUrl = `http://127.0.0.1:${port}/${rel}`;
        } else if (targetUrl && targetUrl !== 'current_html') {
          if (!/^https?:\/\//i.test(targetUrl)) {
            const port = await ensureStageServer();
            targetUrl = `http://127.0.0.1:${port}/${targetUrl.replace(/^[/\\]+/, '').replace(/\\/g, '/')}`;
          }
        } else {
          throw new Error("Invalid 'html' argument: pass full HTML markup (<!doctype html>...), or pass a workspace relative .html path in 'url'.");
        }
      }
    } else if (targetUrl === 'current_html' || (!targetUrl && filePathArg)) {
      const port = await ensureStageServer();
      const targetRel = filePathArg ? filePathArg.replace(/^[/\\]+/, '').replace(/\\/g, '/') : '';
      if (targetRel) {
        targetUrl = `http://127.0.0.1:${port}/${targetRel}`;
      } else if (stagedHtml.includes('<h2>Strata Visual Stage</h2>')) {
        const latest = findLatestWorkspaceHtml(currentWorkdir);
        if (latest) {
          try { stagedHtml = readFileSync(join(currentWorkdir, latest), 'utf8'); } catch {}
          targetUrl = `http://127.0.0.1:${port}/${latest}`;
        } else {
          throw new Error("No HTML page staged yet. Pass 'url' (e.g. 'index.html') or full 'html' markup.");
        }
      } else {
        targetUrl = `http://127.0.0.1:${port}/__current__.html`;
      }
    } else if (targetUrl && !/^https?:\/\//i.test(targetUrl)) {
      const port = await ensureStageServer();
      const rel = targetUrl.replace(/^[/\\]+/, '').replace(/\\/g, '/');
      const candidate = resolve(currentWorkdir, rel);
      const rootResolved = resolve(currentWorkdir);
      if (candidate.toLowerCase().startsWith(rootResolved.toLowerCase()) && existsSync(candidate) && !statSync(candidate).isDirectory() && /\.(html?|svg)$/i.test(candidate)) {
        try { stagedHtml = readFileSync(candidate, 'utf8'); } catch {}
      }
      targetUrl = `http://127.0.0.1:${port}/${rel}`;
    }
    if (!targetUrl) throw new Error('Missing url or html');
    lastUrl = targetUrl;
    await cdp('Page.navigate', { url: targetUrl });
    await sleep(600);
    await ensureCursorOverlay();
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || targetUrl;
    const audit = tool === 'browser_update_html' ? await evalJson(AUDIT_JS) : undefined;
    const frame = await captureFrame(75);
    return {
      ok: true,
      snapshot: snap,
      audit,
      headed: browserHeaded,
      action: `Opened ${pageTitleCache || targetUrl}`,
      cursor: { x: Math.round(cursorX), y: Math.round(cursorY) },
      viewport: snap?.viewport || { width: viewport.width, height: viewport.height },
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame,
    };
  }

  if (tool === 'browser_set_mode') {
    const wantHeaded = Boolean(args.headed);
    if (wantHeaded !== browserHeaded) {
      closeBrowserOnly();
      browserHeaded = wantHeaded;
      await ensureBrowser();
      if (lastUrl) {
        await cdp('Page.navigate', { url: lastUrl });
        await sleep(600);
      }
      await ensureCursorOverlay();
    }
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || '';
    const frame = await captureFrame(75);
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      action: browserHeaded ? '已切换至独立可视化窗口' : '已切换至内嵌实时镜像',
      cursor: { x: Math.round(cursorX), y: Math.round(cursorY) },
      viewport: snap?.viewport || { width: viewport.width, height: viewport.height },
      frame,
    };
  }

  if (tool === 'browser_demo') {
    consoleErrors.length = 0;
    pageErrors.length = 0;
    const port = await ensureStageServer();
    lastUrl = `http://127.0.0.1:${port}/__mouse_demo__.html`;
    cursorX = 92;
    cursorY = 300;
    await cdp('Page.navigate', { url: lastUrl });
    await sleep(450);
    await ensureCursorOverlay();
    let snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '鼠标演示页';
    pageUrlCache = snap?.url || lastUrl;
    emitLiveFrame('browser_demo', { action: '已打开鼠标演示页', viewport: snap?.viewport }, await captureFrame(72));
    const tA = await resolveTarget({ ref: 'e1' });
    await performAnimatedClick('browser_demo', tA);
    await sleep(320);
    const tB = await resolveTarget({ ref: 'e2' });
    const clickB = await performAnimatedClick('browser_demo', tB);
    snap = await evalJson(SNAPSHOT_JS);
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      action: clickB.actionLabel,
      cursor: { x: Math.round(tB.x), y: Math.round(tB.y) },
      viewport: snap?.viewport || { width: viewport.width, height: viewport.height },
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame: clickB.frame,
    };
  }

  if (tool === 'browser_snapshot') {
    await ensureCursorOverlay();
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || '';
    const frame = await captureFrame(75);
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      viewport: snap?.viewport || { width: viewport.width, height: viewport.height },
      cursor: { x: Math.round(cursorX), y: Math.round(cursorY) },
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame,
    };
  }

  if (tool === 'browser_inspect_design') {
    const audit = await evalJson(AUDIT_JS);
    const frame = await captureFrame(75);
    return {
      ok: true,
      headed: browserHeaded,
      audit,
      viewport: audit?.viewport || { width: viewport.width, height: viewport.height },
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame,
    };
  }

  if (tool === 'browser_click' || tool === 'browser_hover') {
    await ensureCursorOverlay();
    const target = await resolveTarget(args);
    if (tool === 'browser_hover') {
      const actionLabel = formatActionLabel('Hovering', target);
      const vp = await glideCursor('browser_hover', target.x, target.y, { label: actionLabel, rect: target.rect });
      const snap = await evalJson(SNAPSHOT_JS);
      pageTitleCache = snap?.title || '';
      pageUrlCache = snap?.url || '';
      const frame = await captureFrame(75);
      return {
        ok: true,
        headed: browserHeaded,
        snapshot: snap,
        action: actionLabel,
        cursor: { x: Math.round(target.x), y: Math.round(target.y) },
        viewport: snap?.viewport || vp,
        consoleErrors: consoleErrors.slice(-15),
        pageErrors: pageErrors.slice(-15),
        frame,
      };
    }
    const clickRes = await performAnimatedClick('browser_click', target);
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || '';
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      action: clickRes.actionLabel,
      cursor: { x: Math.round(target.x), y: Math.round(target.y) },
      viewport: snap?.viewport || clickRes.viewport,
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame: clickRes.frame,
    };
  }

  if (tool === 'browser_type') {
    await ensureCursorOverlay();
    const target = await resolveTarget(args);
    const fullText = String(args.text || '');
    const preview = fullText.length > 22 ? fullText.slice(0, 22) + '…' : fullText;
    const actionLabel = formatActionLabel(`Typing "${preview}"`, { ...target, name: '' });
    await performAnimatedClick('browser_type', target);
    await evalJson(`(() => { const el = document.querySelector('[data-strata-ref="${target.ref || ''}"]'); if (el && el.focus) el.focus(); })()`);
    await setCursorVisual({ x: target.x, y: target.y, visible: true, pressed: false, label: actionLabel, rect: target.rect, rippleScale: 0 });
    if (fullText.length > 0 && fullText.length <= 28) {
      const chars = Array.from(fullText);
      for (let i = 0; i < chars.length; i += 2) {
        await cdp('Input.insertText', { text: chars.slice(i, i + 2).join('') });
        if (i % 4 === 0 || i + 2 >= chars.length) {
          emitLiveFrame('browser_type', { action: actionLabel }, await captureFrame(68));
        }
        await sleep(36);
      }
    } else if (fullText.length > 0) {
      await cdp('Input.insertText', { text: fullText });
    }
    if (args.submit) {
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13 });
      await sleep(220);
    } else {
      await sleep(160);
    }
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || '';
    const frame = await captureFrame(75);
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      action: actionLabel,
      cursor: { x: Math.round(target.x), y: Math.round(target.y) },
      viewport: snap?.viewport || { width: viewport.width, height: viewport.height },
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame,
    };
  }

  if (tool === 'browser_press') {
    const key = String(args.key || 'Enter');
    const actionLabel = `Pressing ${key}`;
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key });
    await sleep(220);
    await ensureCursorOverlay();
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || '';
    const frame = await captureFrame(75);
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      action: actionLabel,
      cursor: { x: Math.round(cursorX), y: Math.round(cursorY) },
      viewport: snap?.viewport || { width: viewport.width, height: viewport.height },
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame,
    };
  }

  if (tool === 'browser_scroll') {
    const dir = args.direction || 'down';
    const amt = Math.max(80, Math.min(2000, Number(args.amount || 520)));
    const actionLabel = `Scrolling ${dir}`;
    await ensureCursorOverlay();
    const vp = await refreshPageMeta();
    await setCursorVisual({ x: cursorX, y: cursorY, visible: true, pressed: false, label: actionLabel, rect: null, rippleScale: 0 });
    if (dir === 'top') {
      await evalJson('window.scrollTo(0, 0)');
    } else if (dir === 'bottom') {
      await evalJson('window.scrollTo(0, document.body.scrollHeight)');
    } else {
      const sign = dir === 'up' ? -1 : 1;
      const chunks = 4;
      const per = Math.round((amt / chunks) * sign);
      for (let i = 0; i < chunks; i++) {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(vp.width / 2), y: Math.round(vp.height / 2), deltaX: 0, deltaY: per });
        await sleep(55);
        if (i === 1) emitLiveFrame('browser_scroll', { action: actionLabel, viewport: vp }, await captureFrame(66));
      }
    }
    await sleep(160);
    const snap = await evalJson(SNAPSHOT_JS);
    pageTitleCache = snap?.title || '';
    pageUrlCache = snap?.url || '';
    const frame = await captureFrame(75);
    return {
      ok: true,
      headed: browserHeaded,
      snapshot: snap,
      action: actionLabel,
      cursor: { x: Math.round(cursorX), y: Math.round(cursorY) },
      viewport: snap?.viewport || vp,
      frame,
    };
  }

  if (tool === 'browser_set_viewport') {
    const p = args.preset || 'desktop';
    viewport = p === 'mobile'
      ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }
      : p === 'tablet'
      ? { width: 820, height: 1080, deviceScaleFactor: 1, mobile: true }
      : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
    await cdp('Emulation.setDeviceMetricsOverride', viewport);
    await new Promise(r => setTimeout(r, 250));
    const snap = await evalJson(SNAPSHOT_JS);
    const frame = await captureFrame();
    return { ok: true, snapshot: snap, frame };
  }

  if (tool === 'browser_search') {
    const query = String(args.query || '').trim();
    if (!query) throw new Error("Missing 'query'");
    const max = Math.min(Math.max(Number(args.max_results) || 6, 1), 15);
    const engine = String(args.engine || 'baidu');
    const url = engine === 'bing'
      ? 'https://www.bing.com/search?q=' + encodeURIComponent(query)
      : 'https://www.baidu.com/s?wd=' + encodeURIComponent(query);
    await cdp('Page.navigate', { url });
    let results = [];
    for (let attempt = 0; attempt < 4 && results.length === 0; attempt++) {
      await new Promise(r => setTimeout(r, 1500));
      results = await evalJson('(() => {' +
        'const isBaidu = location.hostname.indexOf("baidu.com") >= 0;' +
        'const out = [];' +
        'const boxes = document.querySelectorAll(isBaidu ? ".result.c-container" : "li.b_algo");' +
        'for (const box of boxes) {' +
        'if (out.length >= ' + max + ') break;' +
        'const a = box.querySelector("h3 a, h2 a");' +
        'if (!a) continue;' +
        'const title = (a.innerText || "").trim();' +
        'if (!title) continue;' +
        'let href = isBaidu ? (box.getAttribute("mu") || a.href) : a.href;' +
        'if (!href || href.indexOf("http") !== 0) continue;' +
        'let snippet = "";' +
        'const sn = box.querySelector(isBaidu ? ".c-abstract" : ".b_caption p");' +
        'if (sn) snippet = (sn.innerText || "").trim().slice(0, 200);' +
        'out.push({ title: title.slice(0, 120), url: href, snippet: snippet });' +
        '}' +
        'return out;' +
        '})()');
    }
    return {
      ok: results.length > 0,
      provider: 'edge-' + engine,
      results: results,
      error: results.length > 0 ? undefined : 'No results extracted (verification page or layout change)',
    };
  }

  throw new Error(`Unknown browser tool: ${tool}`);
}

let shuttingDown = false;
function cleanupRunner() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { ws?.close(); } catch {}
  try { stageServer?.close(); } catch {}
  try { browserProc?.kill('SIGKILL'); } catch {}
  try { if (profileDir) rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => { cleanupRunner(); process.exit(0); });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.tool === '__shutdown') {
    cleanupRunner();
    process.exit(0);
  }
  try {
    const res = await handleAction(req);
    process.stdout.write(JSON.stringify({ id: req.id, ...res }) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: String(err?.message || err) }) + '\n');
  }
});

process.on('exit', cleanupRunner);
"##;

pub struct BrowserManager {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stdout: Option<BufReader<ChildStdout>>,
    seq: u64,
}

impl Default for BrowserManager {
    fn default() -> Self {
        Self {
            child: None,
            stdin: None,
            stdout: None,
            seq: 0,
        }
    }
}

impl BrowserManager {
    fn runner_path() -> PathBuf {
        let base = std::env::var("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."));
        base.join("StrataDesktopLite")
            .join("runtime")
            .join("visual-browser-runner.mjs")
    }

    fn ensure_alive(&mut self) -> Result<(), String> {
        if let Some(ch) = self.child.as_mut() {
            if matches!(ch.try_wait(), Ok(None)) {
                return Ok(());
            }
        }
        self.stop();
        let script_path = Self::runner_path();
        if let Some(parent) = script_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&script_path, VISUAL_BROWSER_RUNNER_JS)
            .map_err(|e| format!("Failed to write visual browser runner: {e}"))?;

        let mut cmd = Command::new("node");
        cmd.arg(&script_path)
            .current_dir(std::env::temp_dir())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start Node visual browser runner (ensure Node.js is installed): {e}"))?;
        let stdin = child.stdin.take().ok_or("Missing browser stdin")?;
        let stdout = child.stdout.take().ok_or("Missing browser stdout")?;
        self.child = Some(child);
        if let Some(ch) = self.child.as_ref() {
            crate::proc_registry::register(ch.id(), "node.exe", "browser");
        }
        self.stdin = Some(stdin);
        self.stdout = Some(BufReader::new(stdout));
        Ok(())
    }

    pub fn call(&mut self, tool: &str, args: &Value, workdir: &Path) -> Value {
        self.call_with_events(tool, args, workdir, |_| {})
    }

    pub fn call_with_events<F>(&mut self, tool: &str, args: &Value, workdir: &Path, mut on_event: F) -> Value
    where
        F: FnMut(&Value),
    {
        if let Err(e) = self.ensure_alive() {
            return json!({ "ok": false, "error": e });
        }
        self.seq += 1;
        let payload = json!({
            "id": self.seq,
            "tool": tool,
            "args": args,
            "workdir": workdir.to_string_lossy(),
        });
        let Some(stdin) = self.stdin.as_mut() else {
            return json!({ "ok": false, "error": "Browser runner stdin unavailable" });
        };
        if writeln!(stdin, "{}", payload).is_err() || stdin.flush().is_err() {
            self.stop();
            return json!({ "ok": false, "error": "Failed to send command to browser runner" });
        }
        let Some(stdout) = self.stdout.as_mut() else {
            return json!({ "ok": false, "error": "Browser runner stdout unavailable" });
        };
        let mut line = String::new();
        loop {
            line.clear();
            match stdout.read_line(&mut line) {
                Ok(0) | Err(_) => {
                    self.stop();
                    return json!({ "ok": false, "error": "Visual browser process exited unexpectedly." });
                }
                Ok(_) => match serde_json::from_str::<Value>(&line) {
                    Ok(val) if val.get("event").and_then(|v| v.as_str()) == Some("frame") => {
                        on_event(&val);
                    }
                    Ok(val) => return val,
                    Err(e) => return json!({ "ok": false, "error": format!("Invalid browser JSON: {e}") }),
                },
            }
        }
    }

    pub fn stop(&mut self) {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = writeln!(stdin, r#"{{"id":0,"tool":"__shutdown"}}"#);
            let _ = stdin.flush();
        }
        self.stdout = None;
        if let Some(mut ch) = self.child.take() {
            let pid = ch.id();
            crate::proc_registry::unregister(pid);
            std::thread::sleep(Duration::from_millis(120));
            crate::tools::kill_pid_tree(pid);
            let _ = ch.kill();
            let _ = ch.wait();
        }
    }
}

pub fn visual_browser_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "browser_open",
                "description": "Open a URL, a workspace relative .html path (via 'url'), or 'current_html' in the headless live browser and capture DOM snapshot + screenshot.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string", "description": "http(s) URL, workspace relative .html file path (e.g. 'index.html'), or 'current_html'." },
                        "html": { "type": "string", "description": "Optional raw HTML document markup starting with <!doctype html> or <html>. Do NOT pass a filename here; use 'url' for files." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_snapshot",
                "description": "Read current page title, URL, @e1..@eN interactive element coordinates, console errors, and visible text.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_click",
                "description": "Smoothly move the visible mouse cursor to an element by @ref (e.g. 'e2') or (x, y) coordinates and perform a real click with ripple & tooltip.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "ref": { "type": "string", "description": "Element ref from browser_snapshot, e.g. 'e1'." },
                        "x": { "type": "number" },
                        "y": { "type": "number" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_hover",
                "description": "Smoothly move the visible mouse cursor onto an element by @ref or (x, y) coordinates to trigger real hover states.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "ref": { "type": "string", "description": "Element ref from browser_snapshot, e.g. 'e1'." },
                        "x": { "type": "number" },
                        "y": { "type": "number" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_type",
                "description": "Focus input @ref, type text, and optionally press Enter.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "ref": { "type": "string" },
                        "text": { "type": "string" },
                        "submit": { "type": "boolean" }
                    },
                    "required": ["ref", "text"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_press",
                "description": "Press a keyboard key in the live browser (Enter, Tab, Escape, ArrowDown, Space).",
                "parameters": {
                    "type": "object",
                    "properties": { "key": { "type": "string" } },
                    "required": ["key"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_scroll",
                "description": "Scroll the browser page (down, up, top, bottom).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "direction": { "type": "string", "enum": ["down", "up", "top", "bottom"] },
                        "amount": { "type": "number" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_set_viewport",
                "description": "Switch browser viewport between desktop (1280x800), tablet (820x1080), and mobile (390x844).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "preset": { "type": "string", "enum": ["desktop", "tablet", "mobile"] }
                    },
                    "required": ["preset"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_inspect_design",
                "description": "Self-audit open page for horizontal overflow, broken images, small tap targets, text clipping, and JS console errors.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_update_html",
                "description": "Render complete HTML markup directly in browser, run design audit, and update preview.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "html": { "type": "string", "description": "Complete <!doctype html>...</html> HTML document markup (NEVER pass a filename here)." },
                        "title": { "type": "string" },
                        "filePath": { "type": "string", "description": "Optional workspace-relative .html path to also save this HTML." }
                    },
                    "required": ["html"]
                }
            }
        }),
    ]
}

pub fn web_search_tool_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "Search the web without an API key (Bing / DuckDuckGo Lite) and return top titles, URLs, and snippets.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query keywords." },
                    "max_results": { "type": "integer", "description": "Maximum results (default 6)." }
                },
                "required": ["query"]
            }
        }
    })
}

fn strip_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn percent_encode(input: &str) -> String {
    let mut out = String::new();
    for b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn parse_so_results(html: &str, max_results: usize) -> Vec<Value> {
    let mut results = Vec::new();
    for block in html.split(r#"<li class="res-list""#).skip(1) {
        if results.len() >= max_results {
            break;
        }
        let href = block
            .split("data-mdurl=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .filter(|s| s.starts_with("http"))
            .or_else(|| {
                block
                    .split("href=\"")
                    .skip(1)
                    .map(|s| s.split('"').next().unwrap_or(""))
                    .find(|s| s.starts_with("http"))
            })
            .unwrap_or("");
        let title = strip_tags(
            block
                .split("<h3")
                .nth(1)
                .and_then(|s| s.split_once('>').map(|(_, rest)| rest))
                .and_then(|s| s.split("</h3>").next())
                .unwrap_or(""),
        );
        let snippet = strip_tags(
            block
                .split("res-desc")
                .nth(1)
                .and_then(|s| s.split_once('>').map(|(_, rest)| rest))
                .and_then(|s| s.split("</p>").next())
                .unwrap_or(""),
        );
        if href.starts_with("http") && !title.is_empty() {
            results.push(json!({ "title": title, "url": href, "snippet": snippet }));
        }
    }
    results
}

pub async fn run_web_search(query: &str, max_results: usize) -> Value {
    let q = query.trim();
    if q.is_empty() {
        return json!({ "ok": false, "error": "Empty search query." });
    }
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36")
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": format!("HTTP error: {e}") }),
    };

    // Try Bing plain HTML search first, then DuckDuckGo Lite
    let bing_url = format!("https://www.bing.com/search?q={}", percent_encode(q));
    if let Ok(resp) = client.get(&bing_url).send().await {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                let mut results = Vec::new();
                for block in html.split(r#"<li class="b_algo""#).skip(1) {
                    if results.len() >= max_results {
                        break;
                    }
                    let h2_part = block.split("<h2").nth(1).unwrap_or("");
                    let href = h2_part
                        .split("href=\"")
                        .skip(1)
                        .map(|s| s.split('"').next().unwrap_or(""))
                        .find(|s| s.starts_with("http"))
                        .unwrap_or("");
                    let title = strip_tags(
                        h2_part
                            .split_once('>')
                            .map(|(_, rest)| rest)
                            .and_then(|s| s.split("</h2>").next())
                            .unwrap_or(""),
                    );
                    let snippet_raw = block
                        .split("<p")
                        .nth(1)
                        .and_then(|s| s.split('>').nth(1))
                        .and_then(|s| s.split("</p>").next())
                        .unwrap_or("");
                    let snippet = strip_tags(snippet_raw);
                    if href.starts_with("http") && !title.is_empty() {
                        results.push(json!({ "title": title, "url": href, "snippet": snippet }));
                    }
                }
                if !results.is_empty() {
                    return json!({ "ok": true, "provider": "bing", "results": results });
                }
            }
        }
    }

    // 360 Search fallback — stable and reachable in mainland China
    let so_url = format!("https://www.so.com/s?q={}", percent_encode(q));
    if let Ok(resp) = client.get(&so_url).send().await {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                let results = parse_so_results(&html, max_results);
                if !results.is_empty() {
                    return json!({ "ok": true, "provider": "so.com", "results": results });
                }
            }
        }
    }

    let ddg_url = format!("https://lite.duckduckgo.com/lite/?q={}", percent_encode(q));
    let ddg_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36")
        .build()
        .unwrap_or(client);
    match ddg_client.get(&ddg_url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let html = resp.text().await.unwrap_or_default();
            let mut results = Vec::new();
            for chunk in html.split(r#"class='result-link'"#).skip(1) {
                if results.len() >= max_results {
                    break;
                }
                let href = chunk.split(r#"href=""#).nth(1).and_then(|s| s.split('"').next())
                    .or_else(|| chunk.split("href='").nth(1).and_then(|s| s.split('\'').next()))
                    .unwrap_or("");
                let title_raw = chunk.split('>').nth(1).and_then(|s| s.split("</a>").next()).unwrap_or("");
                let title = strip_tags(title_raw);
                if href.starts_with("http") && !title.is_empty() {
                    results.push(json!({ "title": title, "url": href }));
                }
            }
            json!({ "ok": !results.is_empty(), "provider": "duckduckgo-lite", "results": results })
        }
        Ok(resp) => json!({ "ok": false, "error": format!("Search HTTP {}", resp.status()) }),
        Err(e) => json!({ "ok": false, "error": format!("Web search unreachable: {e}") }),
    }
}

#[cfg(test)]
mod web_search_tests {
    #[tokio::test]
    async fn live_web_search_returns_results() {
        let res = super::run_web_search("rust lang", 5).await;
        println!("web_search result: {res}");
        assert_eq!(
            res.get("ok").and_then(|v| v.as_bool()),
            Some(true),
            "web_search failed: {res}"
        );
    }

    #[tokio::test]
    #[ignore = "so.com rate-limits frequent requests; run manually with --ignored"]
    async fn live_so_search_returns_results() {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            .build()
            .unwrap();
        let resp = client
            .get("https://www.so.com/s?q=rust+lang")
            .send()
            .await
            .expect("so.com unreachable");
        let html = resp.text().await.unwrap_or_default();
        let results = super::parse_so_results(&html, 5);
        println!("so.com results: {results:?}");
        assert!(!results.is_empty(), "so.com parsed 0 results");
        assert!(
            results[0].get("url").and_then(|v| v.as_str()).unwrap_or("").starts_with("http"),
            "so.com result missing url"
        );
    }
}
