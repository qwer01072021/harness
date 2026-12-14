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

const VISUAL_BROWSER_RUNNER_JS: &str = r#"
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

async function ensureStageServer() {
  if (stageServer) return stagePort;
  stageServer = createServer((req, res) => {
    const rawUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (rawUrl.pathname === '/__current__.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(stagedHtml);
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

async function ensureBrowser() {
  if (ws && ws.readyState === 1) return;
  const exe = findBrowserExe();
  if (!exe) throw new Error('No Edge or Chrome browser found for visual inspection.');
  profileDir = mkdtempSync(join(tmpdir(), 'strata-lite-browser-'));
  browserProc = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { cwd: tmpdir(), stdio: ['ignore', 'ignore', 'pipe'] });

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
    if (!wsUrl) await new Promise(r => setTimeout(r, 150));
  }
  if (!wsUrl) throw new Error('Failed to start headless browser CDP endpoint.');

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
  await cdp('Emulation.setDeviceMetricsOverride', viewport);
}

async function evalJson(expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Evaluation failed');
  return r.result?.value;
}

async function captureFrame() {
  const shot = await cdp('Page.captureScreenshot', { format: 'jpeg', quality: 75 });
  return shot?.data ? `data:image/jpeg;base64,${shot.data}` : null;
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
    await cdp('Page.navigate', { url: targetUrl });
    await new Promise(r => setTimeout(r, 700));
    const snap = await evalJson(SNAPSHOT_JS);
    const audit = tool === 'browser_update_html' ? await evalJson(AUDIT_JS) : undefined;
    const frame = await captureFrame();
    return {
      ok: true,
      snapshot: snap,
      audit,
      consoleErrors: consoleErrors.slice(-15),
      pageErrors: pageErrors.slice(-15),
      frame,
    };
  }

  if (tool === 'browser_snapshot') {
    const snap = await evalJson(SNAPSHOT_JS);
    const frame = await captureFrame();
    return { ok: true, snapshot: snap, consoleErrors: consoleErrors.slice(-15), pageErrors: pageErrors.slice(-15), frame };
  }

  if (tool === 'browser_inspect_design') {
    const audit = await evalJson(AUDIT_JS);
    const frame = await captureFrame();
    return { ok: true, audit, consoleErrors: consoleErrors.slice(-15), pageErrors: pageErrors.slice(-15), frame };
  }

  if (tool === 'browser_click' || tool === 'browser_hover') {
    let x = Number(args.x), y = Number(args.y);
    if (args.ref) {
      const cleanRef = String(args.ref).replace(/^@/, '');
      const rect = await evalJson(`(() => { const el = document.querySelector('[data-strata-ref="${cleanRef}"]'); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
      if (!rect) throw new Error(`Element @${cleanRef} not found; call browser_snapshot first.`);
      x = rect.x; y = rect.y;
    }
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    if (tool === 'browser_click') {
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await new Promise(r => setTimeout(r, 350));
    }
    const snap = await evalJson(SNAPSHOT_JS);
    const frame = await captureFrame();
    return { ok: true, snapshot: snap, consoleErrors: consoleErrors.slice(-15), pageErrors: pageErrors.slice(-15), frame };
  }

  if (tool === 'browser_type') {
    const cleanRef = String(args.ref || '').replace(/^@/, '');
    const rect = await evalJson(`(() => { const el = document.querySelector('[data-strata-ref="${cleanRef}"]'); if (!el) return null; el.scrollIntoView({block:'center'}); el.focus(); const r = el.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    if (!rect) throw new Error(`Element @${cleanRef} not found.`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    await cdp('Input.insertText', { text: String(args.text || '') });
    if (args.submit) {
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13 });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13 });
    }
    await new Promise(r => setTimeout(r, 300));
    const snap = await evalJson(SNAPSHOT_JS);
    const frame = await captureFrame();
    return { ok: true, snapshot: snap, consoleErrors: consoleErrors.slice(-15), pageErrors: pageErrors.slice(-15), frame };
  }

  if (tool === 'browser_press') {
    const key = String(args.key || 'Enter');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key });
    await new Promise(r => setTimeout(r, 250));
    const snap = await evalJson(SNAPSHOT_JS);
    const frame = await captureFrame();
    return { ok: true, snapshot: snap, consoleErrors: consoleErrors.slice(-15), pageErrors: pageErrors.slice(-15), frame };
  }

  if (tool === 'browser_scroll') {
    const dir = args.direction || 'down';
    const amt = Number(args.amount || 520);
    await evalJson(`(() => {
      if ('${dir}' === 'top') window.scrollTo(0, 0);
      else if ('${dir}' === 'bottom') window.scrollTo(0, document.body.scrollHeight);
      else if ('${dir}' === 'up') window.scrollBy(0, -${amt});
      else window.scrollBy(0, ${amt});
    })()`);
    await new Promise(r => setTimeout(r, 200));
    const snap = await evalJson(SNAPSHOT_JS);
    const frame = await captureFrame();
    return { ok: true, snapshot: snap, frame };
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
"#;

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
        self.stdin = Some(stdin);
        self.stdout = Some(BufReader::new(stdout));
        Ok(())
    }

    pub fn call(&mut self, tool: &str, args: &Value, workdir: &Path) -> Value {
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
        match stdout.read_line(&mut line) {
            Ok(0) | Err(_) => {
                self.stop();
                json!({ "ok": false, "error": "Visual browser process exited unexpectedly." })
            }
            Ok(_) => serde_json::from_str::<Value>(&line)
                .unwrap_or_else(|e| json!({ "ok": false, "error": format!("Invalid browser JSON: {e}") })),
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
                "description": "Click an element by @ref (e.g. 'e2') from browser_snapshot or (x, y) coordinates.",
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
                    let href = block
                        .split(r#"<a "#)
                        .nth(1)
                        .and_then(|s| s.split(r#"href=""#).nth(1))
                        .and_then(|s| s.split('"').next())
                        .unwrap_or("");
                    let title_raw = block
                        .split(r#"<a "#)
                        .nth(1)
                        .and_then(|s| s.split('>').nth(1))
                        .and_then(|s| s.split("</a>").next())
                        .unwrap_or("");
                    let snippet_raw = block
                        .split("<p")
                        .nth(1)
                        .and_then(|s| s.split('>').nth(1))
                        .and_then(|s| s.split("</p>").next())
                        .unwrap_or("");
                    let title = strip_tags(title_raw);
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

    let ddg_url = format!("https://lite.duckduckgo.com/lite/?q={}", percent_encode(q));
    match client.get(&ddg_url).send().await {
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
