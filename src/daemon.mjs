#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import {
  CACHE_DIR,
  CDP_URL,
  DEFAULT_ACTION_TIMEOUT,
  DEFAULT_NAV_TIMEOUT,
  RPC_ENABLED,
  RPC_HOST_SPEC,
  RPC_PORT,
  RPC_TOKEN_FILE,
  SCREENSHOT_DIR,
  SNAPSHOT_DIR,
  SOCKET_PATH,
  STATE_DIR,
  VIEWER_ENABLED,
} from './config.mjs';
import { startRpcServer } from './rpc-server.mjs';
import { SessionStore } from './sessions.mjs';
import { startViewerServer } from './viewer.mjs';

const MAX_LOG_ENTRIES = 200;
const startedAt = Date.now();

let browser = null;
let context = null;
let server = null;
let viewer = null;
let rpcServer = null;
let shuttingDown = false;
let nextTabSeq = 1;

/** @type {Map<string, import('playwright-core').Page>} */
const tabById = new Map();
/** @type {WeakMap<import('playwright-core').Page, string>} */
const idByTab = new WeakMap();
/** @type {WeakMap<import('playwright-core').Page, Array<object>>} */
const consoleLogs = new WeakMap();
/** @type {WeakMap<import('playwright-core').Page, Array<object>>} */
const networkLogs = new WeakMap();
const sessionStore = new SessionStore();

function isLiveTab(tabId) {
  const p = tabById.get(tabId);
  return Boolean(p && !p.isClosed());
}

function ensureDirs() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

function pushBounded(arr, item) {
  arr.push(item);
  if (arr.length > MAX_LOG_ENTRIES) {
    arr.splice(0, arr.length - MAX_LOG_ENTRIES);
  }
}

function registerPage(page) {
  if (idByTab.has(page)) return idByTab.get(page);
  const tabId = `t${nextTabSeq++}`;
  tabById.set(tabId, page);
  idByTab.set(page, tabId);

  const cLogs = [];
  const nLogs = [];
  consoleLogs.set(page, cLogs);
  networkLogs.set(page, nLogs);

  page.on('console', (msg) => {
    pushBounded(cLogs, {
      ts: new Date().toISOString(),
      type: msg.type(),
      text: msg.text(),
    });
  });

  page.on('pageerror', (err) => {
    pushBounded(cLogs, {
      ts: new Date().toISOString(),
      type: 'pageerror',
      text: err?.stack || err?.message || String(err),
    });
  });

  page.on('response', (res) => {
    const req = res.request();
    pushBounded(nLogs, {
      ts: new Date().toISOString(),
      method: req.method(),
      url: res.url(),
      status: res.status(),
      ok: res.ok(),
      resourceType: req.resourceType(),
    });
  });

  page.on('requestfailed', (req) => {
    pushBounded(nLogs, {
      ts: new Date().toISOString(),
      method: req.method(),
      url: req.url(),
      status: 0,
      ok: false,
      resourceType: req.resourceType(),
      error: req.failure()?.errorText || 'failed',
    });
  });

  page.on('close', () => {
    tabById.delete(tabId);
    sessionStore.onTabClosed(tabId);
  });

  return tabId;
}

function ownersOfTab(tabId) {
  return sessionStore.ownersOfTab(tabId);
}

function isTabOwned(tabId) {
  return sessionStore.isTabOwned(tabId);
}

async function listTabs() {
  const result = [];
  for (const [tabId, page] of tabById.entries()) {
    if (page.isClosed()) {
      tabById.delete(tabId);
      continue;
    }
    let title = '';
    try {
      title = await page.title();
    } catch {
      title = '';
    }
    result.push({
      tabId,
      url: page.url(),
      title,
      owners: ownersOfTab(tabId),
    });
  }
  return result;
}

async function resolvePageForSession(sessionName, explicitTabId, mode = 'read') {
  if (explicitTabId) {
    const p = tabById.get(explicitTabId);
    if (!p || p.isClosed()) {
      throw new Error(`Tab "${explicitTabId}" not found. Run "agent-browser tabs" to list open tabs.`);
    }
    return { tabId: explicitTabId, page: p };
  }

  const boundId = sessionStore.getActiveTab(sessionName, isLiveTab);
  if (boundId) {
    const p = tabById.get(boundId);
    if (p && !p.isClosed()) {
      return { tabId: boundId, page: p };
    }
    sessionStore.onTabClosed(boundId);
  }

  // Unbound session
  if (mode === 'open') {
    // Claim an unbound about:blank tab if one exists; otherwise open a fresh tab
    for (const [tabId, p] of tabById.entries()) {
      if (!p.isClosed() && !isTabOwned(tabId) && p.url() === 'about:blank') {
        sessionStore.bind(sessionName, tabId);
        return { tabId, page: p };
      }
    }
    const page = await context.newPage();
    const tabId = registerPage(page);
    sessionStore.bind(sessionName, tabId);
    return { tabId, page };
  }

  // Read / interact mode for an unbound session:
  // Prefer the most recently opened unbound tab (e.g., a page the user opened manually).
  const unbound = [];
  for (const [tabId, p] of tabById.entries()) {
    if (!p.isClosed() && !isTabOwned(tabId)) {
      unbound.push({ tabId, page: p });
    }
  }
  if (unbound.length > 0) {
    // Prefer a non-blank unbound tab if present, else the most recent unbound tab
    const nonBlank = unbound.filter((x) => x.page.url() !== 'about:blank');
    const chosen = nonBlank.length > 0 ? nonBlank[nonBlank.length - 1] : unbound[unbound.length - 1];
    sessionStore.bind(sessionName, chosen.tabId);
    return chosen;
  }

  const tabs = await listTabs();
  const summary = tabs.map((t) => `${t.tabId} [${t.owners.join(',') || '-'}] ${t.url}`).join('\n  ');
  throw new Error(
    `Session "${sessionName}" has no bound tab and all open tabs belong to other sessions.\n` +
      `Run "agent-browser new-tab [url]" or "agent-browser select <tabId>".\n` +
      (summary ? `Open tabs:\n  ${summary}` : 'No open tabs.')
  );
}

function resolveLocator(page, target) {
  if (!target || typeof target !== 'string') {
    throw new Error('Target ref or selector is required.');
  }
  const trimmed = target.trim();
  if (/^e\d+$/.test(trimmed)) {
    return typeof page.getByRef === 'function'
      ? page.getByRef(trimmed)
      : page.locator(`aria-ref=${trimmed}`);
  }
  if (trimmed.startsWith('ref=')) {
    const ref = trimmed.slice(4);
    return typeof page.getByRef === 'function'
      ? page.getByRef(ref)
      : page.locator(`aria-ref=${ref}`);
  }
  return page.locator(trimmed);
}

async function captureAiSnapshot(page, { depth, timeout } = {}) {
  const opts = { mode: 'ai' };
  if (depth !== undefined && depth !== null) opts.depth = Number(depth);
  if (timeout) opts.timeout = timeout;

  if (typeof page.ariaSnapshot === 'function') {
    return await page.ariaSnapshot(opts);
  }
  return await page.locator(':root').ariaSnapshot(opts);
}

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function handleCommand(body, ctx = {}) {
  const { command, session = 'default', tab, args = {}, timeout } = body || {};
  const isRemoteRpc = Boolean(ctx?.remoteRpc);
  const actionTimeout = Number(timeout || DEFAULT_ACTION_TIMEOUT);
  const navTimeout = Number(timeout || DEFAULT_NAV_TIMEOUT);

  if (!browser || !context) {
    throw new Error('Daemon is not connected to Chrome CDP.');
  }

  switch (command) {
    case 'tabs': {
      let tabs = await listTabs();
      const currentTab = sessionStore.getActiveTab(session, isLiveTab);
      const ownedTabs = sessionStore.getOwnedTabs(session, isLiveTab);
      if (args.mine) {
        const mineSet = new Set(ownedTabs);
        tabs = tabs.filter((t) => mineSet.has(t.tabId));
      }
      return { ok: true, session, currentTab, ownedTabs, tabs };
    }

    case 'new-tab': {
      const page = await context.newPage();
      const tabId = registerPage(page);
      sessionStore.bind(session, tabId);
      if (args.url) {
        await page.goto(args.url, {
          waitUntil: args.wait || 'domcontentloaded',
          timeout: navTimeout,
        });
      }
      const title = await page.title().catch(() => '');
      return {
        ok: true,
        session,
        tabId,
        ownedTabs: sessionStore.getOwnedTabs(session, isLiveTab),
        url: page.url(),
        title,
      };
    }

    case 'select': {
      const targetTabId = args.targetTabId;
      const p = tabById.get(targetTabId);
      if (!p || p.isClosed()) {
        throw new Error(`Tab "${targetTabId}" not found.`);
      }
      sessionStore.bind(session, targetTabId);
      if (args.focus) {
        await p.bringToFront();
      }
      const title = await p.title().catch(() => '');
      return {
        ok: true,
        session,
        tabId: targetTabId,
        ownedTabs: sessionStore.getOwnedTabs(session, isLiveTab),
        url: p.url(),
        title,
      };
    }

    case 'focus': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await page.bringToFront();
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'close': {
      const targetTabId = args.targetTabId || tab || sessionStore.getActiveTab(session, isLiveTab);
      if (!targetTabId) {
        return { ok: true, session, closed: null, message: `Session "${session}" has no bound tab.` };
      }
      const p = tabById.get(targetTabId);
      if (!p || p.isClosed()) {
        tabById.delete(targetTabId);
        sessionStore.onTabClosed(targetTabId);
        return {
          ok: true,
          session,
          closed: targetTabId,
          currentTab: sessionStore.getActiveTab(session, isLiveTab),
          ownedTabs: sessionStore.getOwnedTabs(session, isLiveTab),
          message: 'Tab was already closed.',
        };
      }
      const url = p.url();
      await p.close();
      tabById.delete(targetTabId);
      sessionStore.onTabClosed(targetTabId);
      return {
        ok: true,
        session,
        closed: targetTabId,
        url,
        currentTab: sessionStore.getActiveTab(session, isLiveTab),
        ownedTabs: sessionStore.getOwnedTabs(session, isLiveTab),
      };
    }

    case 'open': {
      if (!args.url) throw new Error('open requires a URL.');
      const { tabId, page } = await resolvePageForSession(session, tab, 'open');
      await page.goto(args.url, {
        waitUntil: args.wait || 'domcontentloaded',
        timeout: navTimeout,
      });
      const title = await page.title().catch(() => '');
      return { ok: true, session, tabId, url: page.url(), title };
    }

    case 'back': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await page.goBack({ waitUntil: args.wait || 'domcontentloaded', timeout: navTimeout });
      return { ok: true, session, tabId, url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'forward': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await page.goForward({ waitUntil: args.wait || 'domcontentloaded', timeout: navTimeout });
      return { ok: true, session, tabId, url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'reload': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await page.reload({ waitUntil: args.wait || 'domcontentloaded', timeout: navTimeout });
      return { ok: true, session, tabId, url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'url': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'title': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      return { ok: true, session, tabId, url: page.url(), title: await page.title() };
    }

    case 'snapshot': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const snap = await captureAiSnapshot(page, { depth: args.depth, timeout: actionTimeout });
      const title = await page.title().catch(() => '');
      const inline = isRemoteRpc || Boolean(args.inline);

      if (inline) {
        return {
          ok: true,
          session,
          tabId,
          url: page.url(),
          title,
          truncated: false,
          totalChars: snap.length,
          snapshot: snap,
        };
      }

      const maxChars = Number(args.maxChars || 30000);

      if (args.out) {
        const outPath = path.resolve(args.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, snap, 'utf8');
        return {
          ok: true,
          session,
          tabId,
          url: page.url(),
          title,
          file: outPath,
          totalChars: snap.length,
          truncated: false,
        };
      }

      if (snap.length > maxChars) {
        const file = path.join(SNAPSHOT_DIR, `${tabId}-${timestampSlug()}.yaml`);
        fs.writeFileSync(file, snap, 'utf8');
        return {
          ok: true,
          session,
          tabId,
          url: page.url(),
          title,
          truncated: true,
          file,
          totalChars: snap.length,
          snapshot: snap.slice(0, maxChars),
        };
      }

      return {
        ok: true,
        session,
        tabId,
        url: page.url(),
        title,
        truncated: false,
        totalChars: snap.length,
        snapshot: snap,
      };
    }

    case 'find': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      if (!args.query) throw new Error('find requires a query.');
      const snap = await captureAiSnapshot(page, { timeout: actionTimeout });
      const lines = snap.split('\n');
      const ctx = Number(args.context ?? 2);
      const max = Number(args.max ?? 30);

      let matcher;
      if (args.regex) {
        const re = new RegExp(args.query, 'i');
        matcher = (line) => re.test(line);
      } else {
        const needle = String(args.query).toLowerCase();
        matcher = (line) => line.toLowerCase().includes(needle);
      }

      const matched = [];
      for (let i = 0; i < lines.length; i++) {
        if (matcher(lines[i])) matched.push(i);
      }

      const windows = [];
      for (const idx of matched.slice(0, max)) {
        const start = Math.max(0, idx - ctx);
        const end = Math.min(lines.length - 1, idx + ctx);
        const block = [];
        for (let j = start; j <= end; j++) {
          const mark = j === idx ? '>' : ' ';
          block.push(`${mark}${j + 1}: ${lines[j]}`);
        }
        windows.push(block.join('\n'));
      }

      return {
        ok: true,
        session,
        tabId,
        url: page.url(),
        totalMatches: matched.length,
        shownMatches: windows.length,
        matches: windows,
      };
    }

    case 'text': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const text = args.target
        ? await resolveLocator(page, args.target).innerText({ timeout: actionTimeout })
        : await page.locator('body').innerText({ timeout: actionTimeout });
      return { ok: true, session, tabId, url: page.url(), text };
    }

    case 'screenshot': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const returnBase64 = isRemoteRpc || Boolean(args.returnBase64);
      if (returnBase64) {
        const imgType = args.type === 'jpeg' ? 'jpeg' : 'png';
        const buf = args.target
          ? await resolveLocator(page, args.target).screenshot({
              type: imgType,
              timeout: actionTimeout,
            })
          : await page.screenshot({
              type: imgType,
              fullPage: Boolean(args.fullPage),
              timeout: actionTimeout,
            });
        return {
          ok: true,
          session,
          tabId,
          url: page.url(),
          mimeType: imgType === 'jpeg' ? 'image/jpeg' : 'image/png',
          dataBase64: buf.toString('base64'),
        };
      }

      const outPath = args.out
        ? path.resolve(args.out)
        : path.join(SCREENSHOT_DIR, `${tabId}-${timestampSlug()}.png`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      if (args.target) {
        await resolveLocator(page, args.target).screenshot({ path: outPath, timeout: actionTimeout });
      } else {
        await page.screenshot({
          path: outPath,
          fullPage: Boolean(args.fullPage),
          timeout: actionTimeout,
        });
      }
      return { ok: true, session, tabId, url: page.url(), path: outPath };
    }

    case 'click': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const loc = resolveLocator(page, args.target);
      const opts = {
        timeout: actionTimeout,
        force: Boolean(args.force),
        button: args.button || 'left',
      };
      if (args.dblclick) {
        await loc.dblclick(opts);
      } else {
        await loc.click(opts);
      }
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'fill': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await resolveLocator(page, args.target).fill(String(args.value ?? ''), { timeout: actionTimeout });
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'type': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const loc = resolveLocator(page, args.target);
      await loc.click({ timeout: actionTimeout });
      await loc.pressSequentially(String(args.text ?? ''), {
        delay: Number(args.delay || 20),
        timeout: actionTimeout,
      });
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'press': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      if (!args.key) throw new Error('press requires a key.');
      if (args.target) {
        await resolveLocator(page, args.target).press(args.key, { timeout: actionTimeout });
      } else {
        await page.keyboard.press(args.key);
      }
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'hover': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await resolveLocator(page, args.target).hover({ timeout: actionTimeout });
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'check': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await resolveLocator(page, args.target).check({ timeout: actionTimeout });
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'uncheck': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      await resolveLocator(page, args.target).uncheck({ timeout: actionTimeout });
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'select-option': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const selected = await resolveLocator(page, args.target).selectOption(args.values || [], {
        timeout: actionTimeout,
      });
      return { ok: true, session, tabId, url: page.url(), selected };
    }

    case 'upload': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      if (Array.isArray(args.filePayloads) && args.filePayloads.length > 0) {
        const payloads = args.filePayloads.map((p) => ({
          name: path.basename(String(p?.name || 'file')),
          mimeType: String(p?.mimeType || 'application/octet-stream'),
          buffer: Buffer.from(String(p?.dataBase64 || ''), 'base64'),
        }));
        await resolveLocator(page, args.target).setInputFiles(payloads, { timeout: actionTimeout });
        return { ok: true, session, tabId, url: page.url(), files: payloads.map((p) => p.name) };
      }
      if (isRemoteRpc) {
        throw new Error('Remote HTTP upload requires filePayloads instead of server-local file paths.');
      }
      const files = (args.files || []).map((f) => path.resolve(f));
      await resolveLocator(page, args.target).setInputFiles(files, { timeout: actionTimeout });
      return { ok: true, session, tabId, url: page.url(), files };
    }

    case 'scroll': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const dir = args.direction || 'down';
      const amount = Number(args.amount || 600);
      if (args.target) {
        await resolveLocator(page, args.target).scrollIntoViewIfNeeded({ timeout: actionTimeout });
      } else {
        await page.evaluate(
          ({ dir: d, amount: a }) => {
            if (d === 'top') window.scrollTo(0, 0);
            else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
            else if (d === 'up') window.scrollBy(0, -a);
            else if (d === 'down') window.scrollBy(0, a);
            else if (d === 'left') window.scrollBy(-a, 0);
            else if (d === 'right') window.scrollBy(a, 0);
            else throw new Error(`Unknown scroll direction: ${d}`);
          },
          { dir, amount }
        );
      }
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'wait': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      if (args.url) {
        await page.waitForURL(args.url, { timeout: navTimeout });
      } else if (args.text) {
        await page.getByText(args.text).first().waitFor({
          state: args.state || 'visible',
          timeout: actionTimeout,
        });
      } else if (args.target) {
        await resolveLocator(page, args.target).waitFor({
          state: args.state || 'visible',
          timeout: actionTimeout,
        });
      } else if (args.ms !== undefined) {
        await page.waitForTimeout(Number(args.ms));
      } else {
        throw new Error('wait requires a target, --text, --url, or milliseconds.');
      }
      return { ok: true, session, tabId, url: page.url() };
    }

    case 'eval': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      if (!args.expression) throw new Error('eval requires a JS expression.');
      const expr = String(args.expression);
      const value = await page.evaluate((code) => {
        const evaluated = (0, eval)(`(${code})`);
        return typeof evaluated === 'function' ? evaluated() : evaluated;
      }, expr);
      return { ok: true, session, tabId, url: page.url(), value };
    }

    case 'console': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const logs = consoleLogs.get(page) || [];
      let items = logs.slice();
      if (args.level && args.level !== 'all') {
        if (args.level === 'error') {
          items = items.filter((l) => l.type === 'error' || l.type === 'pageerror');
        } else if (args.level === 'warning') {
          items = items.filter((l) => l.type === 'warning' || l.type === 'error' || l.type === 'pageerror');
        }
      }
      const limit = Number(args.limit || 50);
      items = items.slice(-limit);
      if (args.clear) logs.length = 0;
      return { ok: true, session, tabId, url: page.url(), entries: items };
    }

    case 'network': {
      const { tabId, page } = await resolvePageForSession(session, tab, 'read');
      const logs = networkLogs.get(page) || [];
      let items = logs.slice();
      if (args.failed) {
        items = items.filter((l) => !l.ok || l.status >= 400);
      }
      const limit = Number(args.limit || 50);
      items = items.slice(-limit);
      if (args.clear) logs.length = 0;
      return { ok: true, session, tabId, url: page.url(), entries: items };
    }

    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

async function waitForCdp(maxSeconds = 25) {
  const deadline = Date.now() + maxSeconds * 1000;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return await res.json();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Chrome CDP not ready at ${CDP_URL} after ${maxSeconds}s: ${lastErr?.message || 'timeout'}`);
}

function probeExistingSocket(sockPath) {
  return new Promise((resolve) => {
    if (!fs.existsSync(sockPath)) return resolve(false);
    const req = http.request({ socketPath: sockPath, path: '/health', method: 'GET', timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[agent-browser-daemon] shutting down (${signal})...`);

  if (rpcServer) {
    try {
      await rpcServer.close();
    } catch {
      // ignore
    }
    rpcServer = null;
  }
  if (viewer) {
    try {
      await viewer.close();
    } catch {
      // ignore
    }
    viewer = null;
  }
  if (server) {
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  try {
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    // ignore
  }
  // CRITICAL: Only call browser.close() (disconnects CDP WebSocket without killing external Chrome).
  // NEVER call context.close().
  try {
    if (browser) await browser.close();
  } catch {
    // ignore
  }
  process.exit(exitCode);
}

async function main() {
  ensureDirs();

  if (await probeExistingSocket(SOCKET_PATH)) {
    console.error(`[agent-browser-daemon] Another daemon is already listening on ${SOCKET_PATH}`);
    process.exit(1);
  }
  try {
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    // ignore
  }

  console.log(`[agent-browser-daemon] waiting for Chrome CDP at ${CDP_URL}...`);
  const versionInfo = await waitForCdp(25);
  console.log(`[agent-browser-daemon] CDP ready: ${versionInfo.Browser || 'Chrome'}`);

  browser = await chromium.connectOverCDP(CDP_URL);
  context = browser.contexts()[0];
  if (!context) {
    throw new Error('Connected to Chrome CDP, but no default browser context was found.');
  }

  for (const p of context.pages()) {
    registerPage(p);
  }
  context.on('page', async (p) => {
    const tabId = registerPage(p);
    try {
      const opener = await p.opener();
      if (!opener || sessionStore.isTabOwned(tabId)) return;
      const openerTabId = idByTab.get(opener);
      if (!openerTabId) return;
      for (const owner of sessionStore.ownersOfTab(openerTabId)) {
        sessionStore.claimOnly(owner, tabId);
      }
    } catch {
      // ignore if popup closed immediately
    }
  });

  browser.on('disconnected', () => {
    browser = null;
    context = null;
    if (!shuttingDown) {
      console.error('[agent-browser-daemon] Chrome CDP disconnected.');
      shutdown('cdp-disconnected', 1);
    }
  });

  if (VIEWER_ENABLED) {
    try {
      viewer = await startViewerServer({
        browser,
        context,
        tabById,
        idByTab,
        registerPage,
        listTabs,
      });
    } catch (err) {
      console.error(`[agent-browser-daemon] Warning: remote viewer failed to start: ${err?.message || err}`);
      viewer = null;
    }
  }

  function buildHealthPayload() {
    const liveTabs = [...tabById.values()].filter((p) => !p.isClosed()).length;
    return {
      ok: true,
      pid: process.pid,
      hostname: os.hostname(),
      cdpUrl: CDP_URL,
      connected: Boolean(browser && context),
      tabsCount: liveTabs,
      sessionsCount: sessionStore.size,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      viewer: viewer ? viewer.getStatus() : { enabled: false },
      rpc: rpcServer ? rpcServer.getStatus() : { enabled: false },
    };
  }

  if (RPC_ENABLED) {
    try {
      rpcServer = await startRpcServer({
        handleHealth: buildHealthPayload,
        handleCommand,
        port: RPC_PORT,
        hostSpec: RPC_HOST_SPEC,
        tokenFile: RPC_TOKEN_FILE,
      });
    } catch (err) {
      console.error(`[agent-browser-daemon] Warning: HTTP RPC server failed to start: ${err?.message || err}`);
      rpcServer = null;
    }
  }

  server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') {
        return sendJson(res, 200, buildHealthPayload());
      }

      if (req.method === 'POST' && req.url === '/cmd') {
        const body = await readJsonBody(req);
        const result = await handleCommand(body, { remoteRpc: false });
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SOCKET_PATH, () => resolve());
  });
  fs.chmodSync(SOCKET_PATH, 0o600);
  console.log(`[agent-browser-daemon] listening on ${SOCKET_PATH} (tabs: ${tabById.size})`);

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
}

main().catch((err) => {
  console.error(`[agent-browser-daemon] fatal: ${err?.stack || err?.message || err}`);
  process.exit(1);
});
