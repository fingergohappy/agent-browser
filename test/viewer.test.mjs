import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveChromeBinary } from '../src/config.mjs';
import { startViewerServer } from '../src/viewer.mjs';

test('Remote Viewer end-to-end: auth, JPEG screencast, click, Chinese input, tabs, dialog, file upload', async () => {
  const chromeBin = resolveChromeBinary('');
  assert.ok(chromeBin, 'Chrome binary must be installed to run E2E viewer test');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-viewer-e2e-'));
  const profileDir = path.join(tmpRoot, 'profile');
  const dlDir = path.join(tmpRoot, 'downloads');
  const ulDir = path.join(tmpRoot, 'uploads');
  fs.mkdirSync(profileDir, { recursive: true });

  const cdpPort = 19300 + Math.floor(Math.random() * 500);
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;

  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      '--window-size=1280,800',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      'about:blank',
    ],
    { env, stdio: 'ignore' }
  );

  let browser = null;
  let viewer = null;

  try {
    let cdpReady = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) {
          cdpReady = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(cdpReady, true, 'Headless Chrome CDP did not become ready');

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const context = browser.contexts()[0];
    const tabById = new Map();
    const idByTab = new WeakMap();
    let seq = 1;
    const registerPage = (p) => {
      if (idByTab.has(p)) return idByTab.get(p);
      const id = `t${seq++}`;
      tabById.set(id, p);
      idByTab.set(p, id);
      p.on('close', () => tabById.delete(id));
      return id;
    };
    for (const p of context.pages()) registerPage(p);
    context.on('page', registerPage);

    const listTabs = async () => {
      const out = [];
      for (const [tabId, p] of tabById.entries()) {
        if (p.isClosed()) continue;
        out.push({ tabId, url: p.url(), title: await p.title().catch(() => ''), owners: [] });
      }
      return out;
    };

    const page1 = context.pages()[0];
    await page1.setContent(`
      <html><body style="font-family:sans-serif;padding:24px">
        <h1>Viewer E2E</h1>
        <button id="btn" style="width:140px;height:44px" onclick="document.getElementById('status').textContent='BTN_CLICKED'">Click</button>
        <input id="txt" type="text" style="width:300px;height:36px;font-size:18px" />
        <button id="dlg" style="width:140px;height:44px" onclick="window.__dlgRes=prompt('Say hi:','init')">Prompt</button>
        <input id="file" type="file" style="width:200px;height:36px" onchange="document.getElementById('fname').textContent=this.files[0]?.name||''" />
        <div id="status">INIT</div>
        <div id="fname">NONE</div>
      </body></html>
    `);

    const token = 'test-secret-token-xyz-123456';
    viewer = await startViewerServer({
      browser,
      context,
      tabById,
      idByTab,
      registerPage,
      listTabs,
      port: 0,
      hostSpec: '127.0.0.1',
      token,
      downloadDir: dlDir,
      uploadDir: ulDir,
    });

    const baseUrl = `http://127.0.0.1:${viewer.port}`;

    // 1. Unauthenticated API calls must fail with 401
    const unauthInfo = await fetch(`${baseUrl}/api/info`);
    assert.equal(unauthInfo.status, 401);
    const unauthFrame = await fetch(`${baseUrl}/api/frame`);
    assert.equal(unauthFrame.status, 401);

    // 2. Magic URL ?token=... redirects to / and sets HttpOnly SameSite=Strict cookie
    const magicRes = await fetch(`${baseUrl}/?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
    });
    assert.equal(magicRes.status, 302);
    assert.equal(magicRes.headers.get('location'), '/');
    const setCookie = magicRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('ab_token='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));

    // 3. Authenticated /api/frame returns real JPEG bytes (FF D8 FF)
    const frameRes = await fetch(`${baseUrl}/api/frame`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers.get('content-type'), 'image/jpeg');
    const jpeg = Buffer.from(await frameRes.arrayBuffer());
    assert.ok(jpeg.length > 1000, `Expected JPEG > 1KB, got ${jpeg.length}`);
    assert.equal(jpeg[0], 0xff);
    assert.equal(jpeg[1], 0xd8);
    assert.equal(jpeg[2], 0xff);

    // 4. WebSocket connection: stream frame, click button, insert Chinese text, dialog, file upload, tabs
    const ws = new WebSocket(`ws://127.0.0.1:${viewer.port}/ws?token=${encodeURIComponent(token)}`);
    ws.binaryType = 'arraybuffer';

    const jsonMsgs = [];
    const binaryFrames = [];
    const waiters = [];
    const waitForMsg = (predicate, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const existing = jsonMsgs.find(predicate);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });

    ws.addEventListener('message', (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        const buf = Buffer.from(ev.data);
        const metaLen = buf.readUInt32BE(0);
        const meta = JSON.parse(buf.subarray(4, 4 + metaLen).toString('utf8'));
        const img = buf.subarray(4 + metaLen);
        binaryFrames.push({ meta, img });
      } else {
        const msg = JSON.parse(ev.data);
        jsonMsgs.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(msg)) {
            clearTimeout(waiters[i].timer);
            waiters[i].resolve(msg);
            waiters.splice(i, 1);
          }
        }
      }
    });

    await waitForMsg((m) => m.type === 'hello');
    await waitForMsg((m) => m.type === 'activeTab' && m.tabId === 't1');

    // Wait for at least 1 binary screencast JPEG frame
    const deadline = Date.now() + 5000;
    while (binaryFrames.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(binaryFrames.length >= 1, 'Expected at least 1 binary screencast frame over WS');
    assert.equal(binaryFrames[0].img[0], 0xff);
    assert.equal(binaryFrames[0].img[1], 0xd8);

    // Click button via WS
    const btnBox = await page1.locator('#btn').boundingBox();
    ws.send(
      JSON.stringify({
        type: 'click',
        x: Math.round(btnBox.x + btnBox.width / 2),
        y: Math.round(btnBox.y + btnBox.height / 2),
      })
    );
    await page1.waitForFunction(() => document.getElementById('status').textContent === 'BTN_CLICKED');

    // Click text input & type Chinese + ASCII via insertText
    const txtBox = await page1.locator('#txt').boundingBox();
    ws.send(
      JSON.stringify({
        type: 'click',
        x: Math.round(txtBox.x + 15),
        y: Math.round(txtBox.y + 15),
      })
    );
    await page1.waitForFunction(() => document.activeElement?.id === 'txt');
    ws.send(JSON.stringify({ type: 'insertText', text: '远程控制测试 OK' }));
    await page1.waitForFunction(() => document.getElementById('txt').value === '远程控制测试 OK');

    // Test JS prompt dialog over WS
    const dlgBox = await page1.locator('#dlg').boundingBox();
    ws.send(
      JSON.stringify({
        type: 'click',
        x: Math.round(dlgBox.x + 20),
        y: Math.round(dlgBox.y + 20),
      })
    );
    const dlgEv = await waitForMsg((m) => m.type === 'dialog');
    assert.equal(dlgEv.dialogType, 'prompt');
    ws.send(JSON.stringify({ type: 'dialogResponse', id: dlgEv.id, accept: true, promptText: 'hello-prompt' }));
    await page1.waitForFunction(() => window.__dlgRes === 'hello-prompt');

    // Test remote file upload via filechooser + /api/upload
    const fileBox = await page1.locator('#file').boundingBox();
    ws.send(
      JSON.stringify({
        type: 'click',
        x: Math.round(fileBox.x + 20),
        y: Math.round(fileBox.y + 15),
      })
    );
    const fcEv = await waitForMsg((m) => m.type === 'filechooser');
    const upRes = await fetch(`${baseUrl}/api/upload?id=${encodeURIComponent(fcEv.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        files: [{ name: 'demo-doc.txt', dataBase64: Buffer.from('remote upload content').toString('base64') }],
      }),
    });
    assert.equal(upRes.status, 200);
    await page1.waitForFunction(() => document.getElementById('fname').textContent === 'demo-doc.txt');

    // Test newTab and closeTab
    ws.send(JSON.stringify({ type: 'newTab' }));
    const active2 = await waitForMsg((m) => m.type === 'activeTab' && m.tabId === 't2');
    assert.equal(active2.tabId, 't2');
    ws.send(JSON.stringify({ type: 'closeTab', tabId: 't2' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(tabById.has('t2'), false);

    ws.close();
  } finally {
    if (viewer) await viewer.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    chrome.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
