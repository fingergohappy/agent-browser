import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DOWNLOAD_DIR,
  PLATFORM,
  TOKEN_FILE,
  UPLOAD_DIR,
  VIEWER_HOST_SPEC,
  VIEWER_PORT,
  VIEWER_QUALITY,
  ensureViewerToken,
  resolveViewerBindHosts,
} from './config.mjs';
import { acceptWebSocket } from './ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_UI_PATH = path.join(__dirname, 'viewer-ui.html');

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 20;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest();
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\-\u4e00-\u9fff ]+/g, '_');
  const trimmed = base.replace(/^\.+/, '').trim();
  return trimmed || 'file';
}

function packBinaryFrame(meta, jpegBuf) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const out = Buffer.allocUnsafe(4 + metaBuf.length + jpegBuf.length);
  out.writeUInt32BE(metaBuf.length, 0);
  metaBuf.copy(out, 4);
  jpegBuf.copy(out, 4 + metaBuf.length);
  return out;
}

function normalizeNavUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  if (/^localhost(:\d+)?(\/|$)/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(s)) {
    return `http://${s}`;
  }
  if (s.includes('.') && !s.includes(' ')) {
    return `https://${s}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Agent Browser — Sign In</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100dvh; display: grid; place-items: center;
    background: #0d1117; color: #e6edf3;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 20px;
  }
  .card {
    width: 100%; max-width: 400px; background: #161b22;
    border: 1px solid #30363d; border-radius: 12px; padding: 28px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.45);
  }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 0 0 20px; font-size: 13px; color: #8b949e; line-height: 1.5; }
  label { display: block; font-size: 12px; color: #8b949e; margin-bottom: 6px; }
  input {
    width: 100%; padding: 10px 12px; font-size: 14px; border-radius: 8px;
    border: 1px solid #30363d; background: #0d1117; color: #e6edf3;
    outline: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  input:focus { border-color: #58a6ff; }
  button {
    width: 100%; margin-top: 14px; padding: 10px 14px; font-size: 14px;
    font-weight: 600; border: 0; border-radius: 8px;
    background: #238636; color: #fff; cursor: pointer;
  }
  button:hover { background: #2ea043; }
  .err { margin-top: 12px; font-size: 13px; color: #f85149; min-height: 18px; }
  code { background: #0d1117; padding: 2px 5px; border-radius: 4px; font-size: 12px; }
</style>
</head>
<body>
  <form class="card" id="f">
    <h1>Agent Browser Remote View</h1>
    <p>Enter your viewer token (from <code>~/.config/agent-browser/viewer-token</code> or <code>agent-browser viewer --url</code>).</p>
    <label for="tok">Access Token</label>
    <input id="tok" name="token" type="password" autocomplete="current-password" autofocus required placeholder="Paste token..." />
    <button type="submit">Unlock</button>
    <div class="err" id="err"></div>
  </form>
  <script>
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('err');
      errEl.textContent = '';
      const token = document.getElementById('tok').value.trim();
      if (!token) return;
      try {
        const res = await fetch('/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        if (res.ok) {
          location.replace('/');
        } else {
          const data = await res.json().catch(() => ({}));
          errEl.textContent = data.error || 'Invalid token';
        }
      } catch (err) {
        errEl.textContent = err.message || 'Network error';
      }
    });
  </script>
</body>
</html>`;

function readBodyBuffer(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes);
  const raw = buf.toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw Object.assign(new Error(`Invalid JSON: ${err.message}`), { statusCode: 400 });
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

export async function startViewerServer({
  browser,
  context,
  tabById,
  idByTab,
  registerPage,
  listTabs,
  port = VIEWER_PORT,
  hostSpec = VIEWER_HOST_SPEC,
  token = null,
  defaultQuality = VIEWER_QUALITY,
  downloadDir = DOWNLOAD_DIR,
  uploadDir = UPLOAD_DIR,
} = {}) {
  const authToken = token || ensureViewerToken();
  const desiredHosts = resolveViewerBindHosts(hostSpec);

  fs.mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });

  const uiHtml = fs.readFileSync(VIEWER_UI_PATH, 'utf8');

  /** @type {Set<object>} */
  const clients = new Set();
  /** @type {Map<string, object>} tabId -> TabStream */
  const streams = new Map();
  /** @type {Map<string, { dialog: any, tabId: string, timeout: any }>} */
  const pendingDialogs = new Map();
  /** @type {Map<string, { fileChooser: any, tabId: string, timeout: any }>} */
  const pendingFileChoosers = new Map();
  /** @type {Map<string, object>} guid -> download info */
  const downloads = new Map();
  /** @type {WeakSet<any>} pages with viewer hooks attached */
  const hookedPages = new WeakSet();
  /** @type {Map<string, number[]>} ip -> failure timestamps */
  const authFailures = new Map();

  let browserCdp = null;
  let tabsBroadcastTimer = null;
  let tabsPollInterval = null;
  let pingInterval = null;
  let closed = false;

  function isRateLimited(ip) {
    const now = Date.now();
    const list = (authFailures.get(ip) || []).filter((t) => now - t < AUTH_WINDOW_MS);
    if (list.length === 0) {
      authFailures.delete(ip);
      return false;
    }
    authFailures.set(ip, list);
    return list.length >= AUTH_MAX_FAILURES;
  }

  function recordAuthFailure(ip) {
    const now = Date.now();
    const list = (authFailures.get(ip) || []).filter((t) => now - t < AUTH_WINDOW_MS);
    list.push(now);
    authFailures.set(ip, list);
  }

  function extractToken(req, parsedUrl) {
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return { token: authHeader.slice(7).trim(), via: 'header' };
    }
    if (req.headers['x-agent-browser-token']) {
      return { token: String(req.headers['x-agent-browser-token']).trim(), via: 'header' };
    }
    const qToken = parsedUrl.searchParams.get('token');
    if (qToken) {
      return { token: qToken.trim(), via: 'query' };
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.ab_token) {
      return { token: cookies.ab_token, via: 'cookie' };
    }
    return { token: '', via: 'none' };
  }

  function isOriginAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const originHost = new URL(origin).host;
      return originHost === req.headers.host;
    } catch {
      return false;
    }
  }

  function checkAuth(req, parsedUrl, { requireOriginForCookie = false } = {}) {
    const ip = req.socket?.remoteAddress || 'unknown';
    if (isRateLimited(ip)) {
      return { ok: false, status: 429, error: 'Too many failed auth attempts. Try again later.' };
    }
    const { token: candidate, via } = extractToken(req, parsedUrl);
    if (!candidate) {
      return { ok: false, status: 401, error: 'Authentication required' };
    }
    if (!tokensEqual(candidate, authToken)) {
      recordAuthFailure(ip);
      return { ok: false, status: 401, error: 'Invalid token' };
    }
    if (requireOriginForCookie && via === 'cookie' && !isOriginAllowed(req)) {
      return { ok: false, status: 403, error: 'Cross-origin request rejected' };
    }
    return { ok: true, via };
  }

  function broadcastJson(msg) {
    const text = JSON.stringify(msg);
    for (const c of clients) {
      if (c.ws.readyState === 1) {
        c.ws.sendText(text);
      }
    }
  }

  function listDownloadsSummary() {
    return [...downloads.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 30)
      .map((d) => ({
        id: d.id,
        filename: d.filename,
        state: d.state,
        totalBytes: d.totalBytes,
        receivedBytes: d.receivedBytes,
        url: d.state === 'completed' ? `/api/downloads/${d.id}` : null,
      }));
  }

  async function broadcastTabsNow() {
    if (clients.size === 0 || closed) return;
    try {
      const tabs = await listTabs();
      broadcastJson({ type: 'tabs', tabs });
    } catch {
      // ignore transient errors during page close
    }
  }

  function scheduleTabsBroadcast() {
    if (clients.size === 0 || closed) return;
    if (tabsBroadcastTimer) return;
    tabsBroadcastTimer = setTimeout(() => {
      tabsBroadcastTimer = null;
      broadcastTabsNow();
    }, 150);
  }

  function attachPageHooks(page) {
    if (hookedPages.has(page)) return;
    hookedPages.add(page);

    page.on('dialog', async (dialog) => {
      if (clients.size === 0 || closed) {
        await dialog.dismiss().catch(() => {});
        return;
      }
      const tabId = idByTab.get(page) || null;
      const id = crypto.randomUUID();
      const timeout = setTimeout(() => {
        if (pendingDialogs.delete(id)) {
          dialog.dismiss().catch(() => {});
          broadcastJson({ type: 'dialogClosed', id });
        }
      }, 5 * 60_000);
      pendingDialogs.set(id, { dialog, tabId, timeout });
      broadcastJson({
        type: 'dialog',
        id,
        tabId,
        dialogType: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
      });
    });

    page.on('filechooser', (fileChooser) => {
      if (clients.size === 0 || closed) return;
      const tabId = idByTab.get(page) || null;
      const id = crypto.randomUUID();
      const timeout = setTimeout(() => {
        if (pendingFileChoosers.delete(id)) {
          broadcastJson({ type: 'filechooserClosed', id });
        }
      }, 2 * 60_000);
      pendingFileChoosers.set(id, { fileChooser, tabId, timeout });
      broadcastJson({
        type: 'filechooser',
        id,
        tabId,
        isMultiple: fileChooser.isMultiple(),
      });
    });

    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        scheduleTabsBroadcast();
      }
    });

    page.on('close', () => {
      const tabId = idByTab.get(page);
      if (tabId) {
        handleTabClosed(tabId);
      }
      scheduleTabsBroadcast();
    });
  }

  for (const p of context.pages()) {
    attachPageHooks(p);
  }
  const onNewPage = (p) => {
    attachPageHooks(p);
    scheduleTabsBroadcast();
  };
  context.on('page', onNewPage);

  // Best-effort CDP download tracking
  async function initDownloadTracking() {
    if (!browser || typeof browser.newBrowserCDPSession !== 'function') return;
    try {
      browserCdp = await browser.newBrowserCDPSession();
      await browserCdp.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: downloadDir,
        eventsEnabled: true,
      });
      browserCdp.on('Browser.downloadWillBegin', (ev) => {
        const filename = sanitizeFilename(ev.suggestedFilename || `download-${ev.guid.slice(0, 8)}`);
        downloads.set(ev.guid, {
          id: ev.guid,
          filename,
          filePath: path.join(downloadDir, ev.guid),
          state: 'inProgress',
          totalBytes: 0,
          receivedBytes: 0,
          startedAt: Date.now(),
        });
        broadcastJson({ type: 'downloads', items: listDownloadsSummary() });
      });
      browserCdp.on('Browser.downloadProgress', (ev) => {
        const rec = downloads.get(ev.guid);
        if (!rec) return;
        rec.totalBytes = ev.totalBytes || rec.totalBytes;
        rec.receivedBytes = ev.receivedBytes || rec.receivedBytes;
        rec.state = ev.state;
        if (ev.state === 'completed') {
          // Rename GUID file to a readable unique name on disk
          const safeDest = path.join(downloadDir, `${ev.guid.slice(0, 8)}-${rec.filename}`);
          try {
            if (fs.existsSync(rec.filePath)) {
              fs.renameSync(rec.filePath, safeDest);
              rec.filePath = safeDest;
            }
          } catch {
            // keep original path
          }
        }
        broadcastJson({ type: 'downloads', items: listDownloadsSummary() });
      });
    } catch {
      // Optional; ignore if Chrome/Playwright version does not support browser-level downloads
      browserCdp = null;
    }
  }
  await initDownloadTracking();

  // --- Per-Tab Screencast Stream Management ---

  async function stopTabStream(tabId) {
    const stream = streams.get(tabId);
    if (!stream) return;
    streams.delete(tabId);
    stream.running = false;
    if (stream.initialShotTimer) {
      clearTimeout(stream.initialShotTimer);
      stream.initialShotTimer = null;
    }
    if (stream.cdp) {
      try {
        await stream.cdp.send('Page.stopScreencast');
      } catch {
        // ignore
      }
      try {
        await stream.cdp.detach();
      } catch {
        // ignore
      }
      stream.cdp = null;
    }
  }

  function handleTabClosed(tabId) {
    const stream = streams.get(tabId);
    const affectedClients = stream ? [...stream.clients] : [];
    stopTabStream(tabId).catch(() => {});
    if (affectedClients.length > 0) {
      const nextTabId = pickDefaultTabId();
      for (const client of affectedClients) {
        client.tabId = null;
        if (nextTabId) {
          switchClientTab(client, nextTabId).catch(() => {});
        } else {
          client.ws.sendText(JSON.stringify({ type: 'activeTab', tabId: null }));
        }
      }
    }
  }

  function pickDefaultTabId() {
    let last = null;
    let lastNonBlank = null;
    for (const [tid, page] of tabById.entries()) {
      if (page.isClosed()) continue;
      last = tid;
      if (page.url() !== 'about:blank') lastNonBlank = tid;
    }
    return lastNonBlank || last;
  }

  async function sendOneShotFrame(stream, targetClients = null) {
    if (!stream.running || !stream.cdp || stream.page.isClosed()) return;
    try {
      const { data } = await stream.cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: stream.quality,
      });
      if (!data || !stream.running) return;
      const metrics = await stream.page
        .evaluate(() => ({
          deviceWidth: window.innerWidth || 1440,
          deviceHeight: window.innerHeight || 900,
          pageScaleFactor: window.visualViewport?.scale || 1,
          scrollOffsetX: window.scrollX || 0,
          scrollOffsetY: window.scrollY || 0,
        }))
        .catch(() => ({
          deviceWidth: 1440,
          deviceHeight: 900,
          pageScaleFactor: 1,
          scrollOffsetX: 0,
          scrollOffsetY: 0,
        }));
      const jpegBuf = Buffer.from(data, 'base64');
      const meta = {
        tabId: stream.tabId,
        width: metrics.deviceWidth,
        height: metrics.deviceHeight,
        pageScaleFactor: metrics.pageScaleFactor,
        offsetTop: 0,
        scrollOffsetX: metrics.scrollOffsetX,
        scrollOffsetY: metrics.scrollOffsetY,
        ts: Date.now(),
      };
      stream.lastMeta = meta;
      stream.lastJpeg = jpegBuf;
      const packet = packBinaryFrame(meta, jpegBuf);
      const list = targetClients || stream.clients;
      for (const c of list) {
        if (c.ws.readyState === 1 && c.ws.bufferedAmount < 1_000_000) {
          c.ws.sendBinary(packet);
        }
      }
    } catch {
      // ignore if page navigated/closed mid-capture
    }
  }

  async function ensureTabStream(tabId, quality = defaultQuality) {
    const existing = streams.get(tabId);
    if (existing && existing.running) return existing;

    const page = tabById.get(tabId);
    if (!page || page.isClosed()) {
      throw new Error(`Tab "${tabId}" not found.`);
    }

    const stream = {
      tabId,
      page,
      cdp: null,
      clients: new Set(),
      quality,
      running: true,
      gotScreencastFrame: false,
      lastMeta: null,
      lastJpeg: null,
      initialShotTimer: null,
    };
    streams.set(tabId, stream);

    try {
      await page.bringToFront().catch(() => {});
      const cdp = await context.newCDPSession(page);
      if (!stream.running) {
        await cdp.detach().catch(() => {});
        return null;
      }
      stream.cdp = cdp;

      cdp.on('Page.screencastFrame', async (ev) => {
        if (!stream.running) return;
        stream.gotScreencastFrame = true;
        const jpegBuf = Buffer.from(ev.data, 'base64');
        const m = ev.metadata || {};
        const meta = {
          tabId,
          width: m.deviceWidth || 1440,
          height: m.deviceHeight || 900,
          pageScaleFactor: m.pageScaleFactor || 1,
          offsetTop: m.offsetTop || 0,
          scrollOffsetX: m.scrollOffsetX || 0,
          scrollOffsetY: m.scrollOffsetY || 0,
          ts: Date.now(),
        };
        stream.lastMeta = meta;
        stream.lastJpeg = jpegBuf;

        const packet = packBinaryFrame(meta, jpegBuf);
        let congested = false;
        for (const c of stream.clients) {
          if (c.ws.readyState !== 1) continue;
          if (c.ws.bufferedAmount > 1_000_000) {
            congested = true;
            continue;
          }
          if (c.ws.bufferedAmount > 256_000) {
            congested = true;
          }
          c.ws.sendBinary(packet);
        }

        if (congested) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (stream.running && stream.cdp) {
          await stream.cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
        }
      });

      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: stream.quality,
        maxWidth: 1600,
        maxHeight: 1200,
        everyNthFrame: 1,
      });

      // Fallback instant frame for static pages that don't immediately repaint
      stream.initialShotTimer = setTimeout(() => {
        stream.initialShotTimer = null;
        if (stream.running && !stream.gotScreencastFrame) {
          sendOneShotFrame(stream);
        }
      }, 150);

      return stream;
    } catch (err) {
      await stopTabStream(tabId);
      throw err;
    }
  }

  async function restartScreencastQuality(stream, quality) {
    const clamped = Math.max(20, Math.min(95, Math.round(Number(quality) || defaultQuality)));
    stream.quality = clamped;
    if (!stream.cdp || !stream.running) return;
    try {
      await stream.cdp.send('Page.stopScreencast');
      await stream.cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: clamped,
        maxWidth: 1600,
        maxHeight: 1200,
        everyNthFrame: 1,
      });
      await sendOneShotFrame(stream);
    } catch {
      // ignore
    }
  }

  async function detachClientFromTab(client) {
    if (!client.tabId) return;
    const prevId = client.tabId;
    client.tabId = null;
    const stream = streams.get(prevId);
    if (stream) {
      stream.clients.delete(client);
      if (stream.clients.size === 0) {
        await stopTabStream(prevId);
      }
    }
  }

  async function switchClientTab(client, tabId) {
    if (!tabId) {
      await detachClientFromTab(client);
      client.ws.sendText(JSON.stringify({ type: 'activeTab', tabId: null }));
      return;
    }
    const page = tabById.get(tabId);
    if (!page || page.isClosed()) {
      client.ws.sendText(JSON.stringify({ type: 'error', message: `Tab "${tabId}" not found` }));
      return;
    }
    if (client.tabId === tabId) {
      const existing = streams.get(tabId);
      if (existing) await sendOneShotFrame(existing, [client]);
      return;
    }

    await detachClientFromTab(client);
    const stream = await ensureTabStream(tabId, client.quality || defaultQuality);
    if (!stream) return;
    stream.clients.add(client);
    client.tabId = tabId;
    client.ws.sendText(JSON.stringify({ type: 'activeTab', tabId }));

    if (stream.lastJpeg && stream.lastMeta) {
      client.ws.sendBinary(packBinaryFrame(stream.lastMeta, stream.lastJpeg));
    } else {
      sendOneShotFrame(stream, [client]).catch(() => {});
    }
  }

  async function getCdpForTab(tabId) {
    const stream = streams.get(tabId);
    if (stream && stream.cdp) {
      return { page: stream.page, cdp: stream.cdp, temporary: false };
    }
    const page = tabById.get(tabId);
    if (!page || page.isClosed()) {
      throw new Error(`Tab "${tabId}" not found.`);
    }
    const cdp = await context.newCDPSession(page);
    return { page, cdp, temporary: true };
  }

  async function dispatchCdpAction(tabId, msg) {
    const targetId = tabId || pickDefaultTabId();
    if (!targetId) throw new Error('No open tabs.');
    const { page, cdp, temporary } = await getCdpForTab(targetId);

    try {
      switch (msg.type) {
        case 'mouse': {
          await cdp.send('Input.dispatchMouseEvent', {
            type: msg.eventType,
            x: Number(msg.x) || 0,
            y: Number(msg.y) || 0,
            button: msg.button || 'none',
            buttons: Number(msg.buttons ?? 0),
            clickCount: Number(msg.clickCount ?? 0),
            modifiers: Number(msg.modifiers ?? 0),
          });
          return { ok: true, tabId: targetId };
        }

        case 'click': {
          const x = Number(msg.x) || 0;
          const y = Number(msg.y) || 0;
          const button = msg.button || 'left';
          const clickCount = Number(msg.clickCount || 1);
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x,
            y,
            button,
            buttons: button === 'right' ? 2 : button === 'middle' ? 4 : 1,
            clickCount,
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x,
            y,
            button,
            buttons: 0,
            clickCount,
          });
          return { ok: true, tabId: targetId };
        }

        case 'wheel': {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: Number(msg.x) || 0,
            y: Number(msg.y) || 0,
            deltaX: Number(msg.deltaX) || 0,
            deltaY: Number(msg.deltaY) || 0,
            modifiers: Number(msg.modifiers ?? 0),
          });
          return { ok: true, tabId: targetId };
        }

        case 'key': {
          const params = {
            type: msg.eventType || 'keyDown',
            modifiers: Number(msg.modifiers ?? 0),
            key: String(msg.key || ''),
            code: String(msg.code || ''),
            windowsVirtualKeyCode: Number(msg.windowsVirtualKeyCode || 0),
            nativeVirtualKeyCode: Number(msg.windowsVirtualKeyCode || 0),
          };
          if (msg.text !== undefined && msg.text !== '') params.text = String(msg.text);
          if (msg.unmodifiedText !== undefined && msg.unmodifiedText !== '') {
            params.unmodifiedText = String(msg.unmodifiedText);
          }
          if (msg.autoRepeat) params.autoRepeat = true;
          if (Array.isArray(msg.commands) && msg.commands.length > 0) {
            params.commands = msg.commands;
          }
          await cdp.send('Input.dispatchKeyEvent', params);
          return { ok: true, tabId: targetId };
        }

        case 'insertText': {
          const text = String(msg.text ?? '');
          if (text) {
            await cdp.send('Input.insertText', { text });
          }
          return { ok: true, tabId: targetId };
        }

        case 'navigate': {
          const url = normalizeNavUrl(msg.url);
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          scheduleTabsBroadcast();
          return { ok: true, tabId: targetId, url: page.url() };
        }

        case 'back': {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
          scheduleTabsBroadcast();
          return { ok: true, tabId: targetId, url: page.url() };
        }

        case 'forward': {
          await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
          scheduleTabsBroadcast();
          return { ok: true, tabId: targetId, url: page.url() };
        }

        case 'reload': {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          scheduleTabsBroadcast();
          return { ok: true, tabId: targetId, url: page.url() };
        }

        case 'copySelection': {
          const selected = await page
            .evaluate(() => {
              const el = document.activeElement;
              if (
                el &&
                (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
                typeof el.selectionStart === 'number' &&
                typeof el.selectionEnd === 'number' &&
                el.selectionEnd > el.selectionStart
              ) {
                return el.value.slice(el.selectionStart, el.selectionEnd);
              }
              return window.getSelection ? window.getSelection().toString() : '';
            })
            .catch(() => '');
          return { ok: true, tabId: targetId, text: selected || '' };
        }

        default:
          throw new Error(`Unsupported viewer action: ${msg.type}`);
      }
    } finally {
      if (temporary) {
        await cdp.detach().catch(() => {});
      }
    }
  }

  async function handleClientMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    try {
      switch (msg.type) {
        case 'selectTab': {
          await switchClientTab(client, msg.tabId);
          return;
        }

        case 'newTab': {
          const page = await context.newPage();
          const newId = registerPage(page);
          attachPageHooks(page);
          if (msg.url) {
            await page
              .goto(normalizeNavUrl(msg.url), { waitUntil: 'domcontentloaded', timeout: 30_000 })
              .catch(() => {});
          }
          await broadcastTabsNow();
          await switchClientTab(client, newId);
          return;
        }

        case 'closeTab': {
          const targetId = msg.tabId || client.tabId;
          if (!targetId) return;
          const page = tabById.get(targetId);
          if (!page || page.isClosed()) return;
          // Never close the very last tab without opening a blank replacement,
          // otherwise Chrome exits and drops the persistent session.
          const openTabs = [...tabById.values()].filter((p) => !p.isClosed());
          if (openTabs.length <= 1) {
            const blank = await context.newPage();
            registerPage(blank);
            attachPageHooks(blank);
          }
          await page.close().catch(() => {});
          await broadcastTabsNow();
          return;
        }

        case 'quality': {
          const q = Math.max(20, Math.min(95, Math.round(Number(msg.quality) || defaultQuality)));
          client.quality = q;
          const stream = client.tabId ? streams.get(client.tabId) : null;
          if (stream) {
            await restartScreencastQuality(stream, q);
          }
          client.ws.sendText(JSON.stringify({ type: 'quality', quality: q }));
          return;
        }

        case 'refreshFrame': {
          const stream = client.tabId ? streams.get(client.tabId) : null;
          if (stream) {
            await sendOneShotFrame(stream, [client]);
          }
          return;
        }

        case 'dialogResponse': {
          const pending = pendingDialogs.get(msg.id);
          if (!pending) return;
          pendingDialogs.delete(msg.id);
          clearTimeout(pending.timeout);
          if (msg.accept) {
            await pending.dialog.accept(msg.promptText !== undefined ? String(msg.promptText) : undefined).catch(() => {});
          } else {
            await pending.dialog.dismiss().catch(() => {});
          }
          broadcastJson({ type: 'dialogClosed', id: msg.id });
          return;
        }

        case 'filechooserCancel': {
          const pending = pendingFileChoosers.get(msg.id);
          if (pending) {
            pendingFileChoosers.delete(msg.id);
            clearTimeout(pending.timeout);
            broadcastJson({ type: 'filechooserClosed', id: msg.id });
          }
          return;
        }

        case 'copySelection': {
          const res = await dispatchCdpAction(client.tabId, msg);
          client.ws.sendText(JSON.stringify({ type: 'clipboard', text: res.text }));
          return;
        }

        case 'mouse':
        case 'click':
        case 'wheel':
        case 'key':
        case 'insertText':
        case 'navigate':
        case 'back':
        case 'forward':
        case 'reload': {
          await dispatchCdpAction(client.tabId, msg);
          return;
        }

        default:
          return;
      }
    } catch (err) {
      if (client.ws.readyState === 1) {
        client.ws.sendText(
          JSON.stringify({ type: 'error', message: err?.message || String(err) })
        );
      }
    }
  }

  function startPeriodicSyncIfNeeded() {
    if (!tabsPollInterval) {
      tabsPollInterval = setInterval(() => {
        broadcastTabsNow();
      }, 2500);
    }
    if (!pingInterval) {
      pingInterval = setInterval(() => {
        const now = Date.now();
        for (const c of clients) {
          if (now - c.ws.lastPongAt > 75_000) {
            c.ws.terminate();
            continue;
          }
          c.ws.ping();
        }
      }, 25_000);
    }
  }

  function stopPeriodicSyncIfIdle() {
    if (clients.size > 0) return;
    if (tabsPollInterval) {
      clearInterval(tabsPollInterval);
      tabsPollInterval = null;
    }
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
    // Auto-dismiss any lingering dialogs so headless browser never stalls
    for (const [id, pending] of pendingDialogs.entries()) {
      clearTimeout(pending.timeout);
      pending.dialog.dismiss().catch(() => {});
      pendingDialogs.delete(id);
    }
    for (const [id, pending] of pendingFileChoosers.entries()) {
      clearTimeout(pending.timeout);
      pendingFileChoosers.delete(id);
    }
  }

  // --- HTTP & WS Request Handling ---

  async function handleHttpRequest(req, res) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;

    try {
      // Login / logout endpoints
      if (req.method === 'POST' && pathname === '/auth/login') {
        const ip = req.socket?.remoteAddress || 'unknown';
        if (isRateLimited(ip)) {
          return sendJson(res, 429, { ok: false, error: 'Too many failed auth attempts' });
        }
        const body = await readJsonBody(req, 16 * 1024);
        const candidate = String(body?.token || '').trim();
        if (!tokensEqual(candidate, authToken)) {
          recordAuthFailure(ip);
          return sendJson(res, 401, { ok: false, error: 'Invalid token' });
        }
        return sendJson(
          res,
          200,
          { ok: true },
          {
            'Set-Cookie': `ab_token=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Strict; Path=/`,
          }
        );
      }

      if (req.method === 'POST' && pathname === '/auth/logout') {
        return sendJson(
          res,
          200,
          { ok: true },
          {
            'Set-Cookie': 'ab_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
          }
        );
      }

      // Root viewer page (also handles magic ?token=... -> sets cookie & strips token from URL)
      if (req.method === 'GET' && pathname === '/') {
        const qToken = parsedUrl.searchParams.get('token');
        if (qToken) {
          const ip = req.socket?.remoteAddress || 'unknown';
          if (isRateLimited(ip)) {
            return sendHtml(res, 429, '<h1>429 Too Many Requests</h1>');
          }
          if (tokensEqual(qToken.trim(), authToken)) {
            res.writeHead(302, {
              Location: '/',
              'Set-Cookie': `ab_token=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Strict; Path=/`,
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
            });
            res.end();
            return;
          }
          recordAuthFailure(ip);
          return sendHtml(res, 401, LOGIN_HTML);
        }

        const auth = checkAuth(req, parsedUrl);
        if (!auth.ok) {
          return sendHtml(res, 200, LOGIN_HTML);
        }
        return sendHtml(res, 200, uiHtml);
      }

      // All /api/* routes require authentication
      if (pathname.startsWith('/api/')) {
        const isMutating = req.method !== 'GET' && req.method !== 'HEAD';
        const auth = checkAuth(req, parsedUrl, { requireOriginForCookie: isMutating });
        if (!auth.ok) {
          return sendJson(res, auth.status, { ok: false, error: auth.error });
        }

        if (req.method === 'GET' && pathname === '/api/info') {
          const tabs = await listTabs();
          return sendJson(res, 200, {
            ok: true,
            platform: PLATFORM,
            port: boundPort,
            hosts: boundHosts,
            quality: defaultQuality,
            clientsCount: clients.size,
            tabs,
            downloads: listDownloadsSummary(),
          });
        }

        if (req.method === 'GET' && pathname === '/api/frame') {
          const requestedTab = parsedUrl.searchParams.get('tab') || pickDefaultTabId();
          if (!requestedTab) {
            return sendJson(res, 404, { ok: false, error: 'No open tabs' });
          }
          const quality = Math.max(
            20,
            Math.min(95, Math.round(Number(parsedUrl.searchParams.get('quality')) || defaultQuality))
          );
          const { cdp, temporary } = await getCdpForTab(requestedTab);
          try {
            const { data } = await cdp.send('Page.captureScreenshot', {
              format: 'jpeg',
              quality,
            });
            const jpeg = Buffer.from(data, 'base64');
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Content-Length': jpeg.length,
              'X-Tab-Id': requestedTab,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(jpeg);
            return;
          } finally {
            if (temporary) await cdp.detach().catch(() => {});
          }
        }

        if (req.method === 'POST' && pathname === '/api/action') {
          const body = await readJsonBody(req, 512 * 1024);
          if (body.type === 'newTab') {
            const page = await context.newPage();
            const newId = registerPage(page);
            attachPageHooks(page);
            if (body.url) {
              await page.goto(normalizeNavUrl(body.url), { waitUntil: 'domcontentloaded', timeout: 30_000 });
            }
            scheduleTabsBroadcast();
            return sendJson(res, 200, { ok: true, tabId: newId, url: page.url() });
          }
          const result = await dispatchCdpAction(body.tabId, body);
          return sendJson(res, 200, result);
        }

        if (req.method === 'POST' && pathname === '/api/upload') {
          const id = parsedUrl.searchParams.get('id') || '';
          const pending = pendingFileChoosers.get(id);
          if (!pending) {
            return sendJson(res, 404, { ok: false, error: 'No active file chooser for this ID' });
          }
          const body = await readJsonBody(req, MAX_UPLOAD_BYTES);
          const files = Array.isArray(body?.files) ? body.files : [];
          if (files.length === 0) {
            return sendJson(res, 400, { ok: false, error: 'No files provided' });
          }
          const batchDir = path.join(uploadDir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
          fs.mkdirSync(batchDir, { recursive: true, mode: 0o700 });
          const savedPaths = [];
          for (const item of files) {
            const safeName = sanitizeFilename(item?.name || 'upload.bin');
            const rawBuf = Buffer.from(String(item?.dataBase64 || ''), 'base64');
            const fullPath = path.join(batchDir, safeName);
            fs.writeFileSync(fullPath, rawBuf, { mode: 0o600 });
            savedPaths.push(fullPath);
          }
          pendingFileChoosers.delete(id);
          clearTimeout(pending.timeout);
          await pending.fileChooser.setFiles(savedPaths);
          broadcastJson({ type: 'filechooserClosed', id });
          return sendJson(res, 200, {
            ok: true,
            uploaded: savedPaths.map((p) => path.basename(p)),
          });
        }

        if (req.method === 'GET' && pathname === '/api/downloads') {
          return sendJson(res, 200, { ok: true, downloads: listDownloadsSummary() });
        }

        if (req.method === 'GET' && pathname.startsWith('/api/downloads/')) {
          const id = decodeURIComponent(pathname.slice('/api/downloads/'.length));
          const rec = downloads.get(id);
          if (!rec || rec.state !== 'completed' || !fs.existsSync(rec.filePath)) {
            return sendJson(res, 404, { ok: false, error: 'Download not found' });
          }
          const stat = fs.statSync(rec.filePath);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': stat.size,
            'Content-Disposition': `attachment; filename="${rec.filename.replace(/"/g, '')}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          fs.createReadStream(rec.filePath).pipe(res);
          return;
        }
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const code = err?.statusCode || 500;
      return sendJson(res, code, { ok: false, error: err?.message || String(err) });
    }
  }

  function handleUpgrade(req, socket, head) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (parsedUrl.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = checkAuth(req, parsedUrl, { requireOriginForCookie: true });
    if (!auth.ok) {
      socket.write(`HTTP/1.1 ${auth.status} Unauthorized\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;

    const client = {
      id: crypto.randomUUID(),
      ws,
      tabId: null,
      quality: defaultQuality,
    };
    clients.add(client);
    startPeriodicSyncIfNeeded();

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      handleClientMessage(client, data.toString('utf8'));
    });

    ws.on('close', () => {
      clients.delete(client);
      detachClientFromTab(client).catch(() => {});
      stopPeriodicSyncIfIdle();
    });

    ws.on('error', () => {
      clients.delete(client);
      detachClientFromTab(client).catch(() => {});
      stopPeriodicSyncIfIdle();
    });

    // Send initial hello + tabs + start streaming default tab
    (async () => {
      try {
        const tabs = await listTabs();
        const requestedTab = parsedUrl.searchParams.get('tab');
        const initialTab =
          (requestedTab && tabById.has(requestedTab) ? requestedTab : null) || pickDefaultTabId();
        ws.sendText(
          JSON.stringify({
            type: 'hello',
            remotePlatform: PLATFORM,
            quality: client.quality,
            tabs,
            downloads: listDownloadsSummary(),
          })
        );
        if (initialTab) {
          await switchClientTab(client, initialTab);
        }
      } catch (err) {
        if (ws.readyState === 1) {
          ws.sendText(JSON.stringify({ type: 'error', message: err?.message || String(err) }));
        }
      }
    })();
  }

  // Bind one HTTP server per unique host (e.g. 127.0.0.1 and tailscale IP)
  const servers = [];
  const boundHosts = [];
  let boundPort = port;

  for (const host of desiredHosts) {
    const srv = http.createServer(handleHttpRequest);
    srv.on('upgrade', handleUpgrade);
    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => reject(err);
        srv.once('error', onErr);
        srv.listen(boundPort, host, () => {
          srv.off('error', onErr);
          resolve();
        });
      });
      const addr = srv.address();
      if (addr && typeof addr === 'object' && addr.port) {
        boundPort = addr.port;
      }
      servers.push(srv);
      boundHosts.push(host);
    } catch (err) {
      console.error(
        `[agent-browser-viewer] Warning: failed to bind ${host}:${boundPort}: ${err.message}`
      );
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
  }

  if (servers.length === 0) {
    throw new Error(
      `Remote viewer failed to bind on any host (${desiredHosts.join(', ')}) port ${port}`
    );
  }

  const urls = boundHosts.map((h) => `http://${h}:${boundPort}/`);
  console.log(
    `[agent-browser-viewer] listening on ${urls.join(', ')} (auth token: ${TOKEN_FILE})`
  );

  return {
    port: boundPort,
    hosts: boundHosts,
    urls,
    getStatus() {
      return {
        enabled: true,
        port: boundPort,
        hosts: boundHosts,
        urls,
        clientsCount: clients.size,
        activeStreams: streams.size,
        tokenFile: TOKEN_FILE,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      context.off('page', onNewPage);
      if (tabsBroadcastTimer) clearTimeout(tabsBroadcastTimer);
      if (tabsPollInterval) clearInterval(tabsPollInterval);
      if (pingInterval) clearInterval(pingInterval);

      for (const c of [...clients]) {
        c.ws.close(1001, 'Server shutting down');
      }
      clients.clear();

      for (const tabId of [...streams.keys()]) {
        await stopTabStream(tabId);
      }

      for (const [, pending] of pendingDialogs.entries()) {
        clearTimeout(pending.timeout);
        await pending.dialog.dismiss().catch(() => {});
      }
      pendingDialogs.clear();

      for (const [, pending] of pendingFileChoosers.entries()) {
        clearTimeout(pending.timeout);
      }
      pendingFileChoosers.clear();

      if (browserCdp) {
        await browserCdp.detach().catch(() => {});
        browserCdp = null;
      }

      await Promise.all(
        servers.map(
          (s) =>
            new Promise((resolve) => {
              s.close(() => resolve());
              s.closeAllConnections?.();
            })
        )
      );
    },
  };
}
