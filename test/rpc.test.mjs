import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { requestRemoteHttp } from '../src/client.mjs';
import { startRpcServer } from '../src/rpc-server.mjs';

const execFileAsync = promisify(execFile);
const BIN_PATH = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../bin/agent-browser');

function rawHttpRequest(port, { method = 'GET', reqPath = '/health', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('HTTP RPC server enforces Bearer auth, Origin CSRF block, body limit, rate limit, and activity tracking', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-rpc-srv-'));
  const token = 'test-secret-rpc-token-1234567890';
  const receivedCalls = [];

  const rpc = await startRpcServer({
    port: 0,
    hostSpec: 'localhost',
    token,
    tokenFile: path.join(tmpDir, 'rpc-token'),
    maxBodyBytes: 512,
    watchTailscale: false,
    handleHealth: () => ({
      ok: true,
      pid: process.pid,
      connected: true,
      tabsCount: 2,
      sessionsCount: 1,
      cdpUrl: 'http://127.0.0.1:9225',
      uptimeSec: 10,
      rpc: rpc.getStatus(),
    }),
    handleCommand: (body, ctx) => {
      receivedCalls.push({ body, ctx });
      return { ok: true, echo: body.command, remoteRpc: ctx.remoteRpc };
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${rpc.port}`;

    // 1. Missing token -> 401
    const rUnauth = await rawHttpRequest(rpc.port, { reqPath: '/health' });
    assert.equal(rUnauth.statusCode, 401);

    // 2. Wrong token via requestRemoteHttp -> helpful 401 error
    await assert.rejects(
      () => requestRemoteHttp('GET', '/health', null, 3000, { baseUrl, token: 'wrong-token' }),
      /authentication failed \(401\)/i
    );

    // 3. Cross-origin browser request -> 403 even with valid token
    const rOrigin = await rawHttpRequest(rpc.port, {
      reqPath: '/health',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
    });
    assert.equal(rOrigin.statusCode, 403);

    // 4. Valid GET /health and POST /cmd
    const health = await requestRemoteHttp('GET', '/health', null, 3000, { baseUrl, token });
    assert.equal(health.ok, true);
    assert.equal(health.tabsCount, 2);

    const cmdRes = await requestRemoteHttp(
      'POST',
      '/cmd',
      { command: 'tabs', session: 'linux-pane-1', args: {} },
      3000,
      { baseUrl, token }
    );
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.echo, 'tabs');
    assert.equal(cmdRes.remoteRpc, true);
    assert.equal(receivedCalls.length, 1);
    assert.equal(receivedCalls[0].ctx.remoteRpc, true);

    const st = rpc.getStatus();
    assert.equal(st.enabled, true);
    assert.equal(st.requestsCount, 2);
    assert.equal(st.recentClientsCount, 1);
    assert.ok(st.lastRequestAt);

    // 5. Oversized body -> 413 (or connection reset after 413)
    const bigPayload = JSON.stringify({ command: 'eval', args: { expression: 'x'.repeat(2048) } });
    try {
      const rBig = await rawHttpRequest(rpc.port, {
        method: 'POST',
        reqPath: '/cmd',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bigPayload),
        },
        body: bigPayload,
      });
      assert.equal(rBig.statusCode, 413);
    } catch (err) {
      assert.ok(['ECONNRESET', 'EPIPE'].includes(err?.code), `Unexpected error for oversized body: ${err}`);
    }

    // 6. Rate limiting after 20 auth failures -> 429
    let got429 = false;
    for (let i = 0; i < 25; i++) {
      const r = await rawHttpRequest(rpc.port, {
        reqPath: '/health',
        headers: { Authorization: 'Bearer nope' },
      });
      if (r.statusCode === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'Expected 429 rate limit after repeated auth failures');
  } finally {
    await rpc.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('requestRemoteHttp reports clear connection error when remote daemon is down', async () => {
  // Bind and immediately close an ephemeral port to guarantee ECONNREFUSED
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));

  await assert.rejects(
    () => requestRemoteHttp('GET', '/health', null, 2000, { baseUrl: `http://127.0.0.1:${port}`, token: 'tok' }),
    /Cannot reach remote agent-browser daemon.*ECONNREFUSED/i
  );
});

test('Remote HTTP CLI handles screenshot, snapshot (--out & truncation), upload, and status locally', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-cli-http-'));
  const cfgDir = path.join(tmpDir, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const token = 'cli-e2e-token-abcdef123456';
  fs.writeFileSync(path.join(cfgDir, 'rpc-token'), `${token}\n`, { mode: 0o600 });

  // Minimal valid 1x1 PNG bytes
  const fakePng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
  const longSnap = Array.from({ length: 40 }, (_, i) => `- button "Item ${i}" [ref=e${i + 1}]`).join('\n');
  let lastUploadPayload = null;

  const rpc = await startRpcServer({
    port: 0,
    hostSpec: 'localhost',
    token,
    tokenFile: path.join(cfgDir, 'rpc-token'),
    watchTailscale: false,
    handleHealth: () => ({
      ok: true,
      pid: 4242,
      hostname: 'mbp-mock',
      cdpUrl: 'http://127.0.0.1:9225',
      connected: true,
      tabsCount: 1,
      sessionsCount: 1,
      uptimeSec: 99,
      viewer: { enabled: false },
      rpc: rpc.getStatus(),
    }),
    handleCommand: (body, ctx) => {
      assert.equal(ctx.remoteRpc, true);
      if (body.command === 'screenshot') {
        assert.equal(body.args.returnBase64, true);
        return {
          ok: true,
          session: body.session,
          tabId: 't1',
          url: 'https://example.com',
          mimeType: 'image/png',
          dataBase64: fakePng.toString('base64'),
        };
      }
      if (body.command === 'snapshot') {
        assert.equal(body.args.inline, true);
        return {
          ok: true,
          session: body.session,
          tabId: 't1',
          url: 'https://example.com',
          title: 'Example',
          truncated: false,
          totalChars: longSnap.length,
          snapshot: longSnap,
        };
      }
      if (body.command === 'upload') {
        lastUploadPayload = body.args.filePayloads;
        return {
          ok: true,
          session: body.session,
          tabId: 't1',
          url: 'https://example.com',
          files: (body.args.filePayloads || []).map((f) => f.name),
        };
      }
      throw new Error(`Unexpected command: ${body.command}`);
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${rpc.port}`;
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ mode: 'remote', remoteUrl: baseUrl }),
      { mode: 0o600 }
    );

    const env = {
      ...process.env,
      AGENT_BROWSER_CONFIG_DIR: cfgDir,
      AGENT_BROWSER_REMOTE_URL: '',
      AGENT_BROWSER_REMOTE_TOKEN: '',
      AGENT_BROWSER_MODE: '',
    };

    // 1. status --json
    const stRes = await execFileAsync(process.execPath, [BIN_PATH, 'status', '--json'], { env });
    const stJson = JSON.parse(stRes.stdout);
    assert.equal(stJson.transport, 'http');
    assert.equal(stJson.reachable, true);
    assert.equal(stJson.daemon.hostname, 'mbp-mock');

    // 2. screenshot writes locally & strips dataBase64 from --json
    const shotOut = path.join(tmpDir, 'shots', 'verify.png');
    const shotRes = await execFileAsync(process.execPath, [BIN_PATH, 'screenshot', shotOut, '--json'], { env });
    const shotJson = JSON.parse(shotRes.stdout);
    assert.equal(shotJson.path, shotOut);
    assert.equal(shotJson.dataBase64, undefined);
    assert.deepEqual(fs.readFileSync(shotOut), fakePng);

    // 3. snapshot --out writes locally
    const snapOut = path.join(tmpDir, 'snap.yaml');
    const snapOutRes = await execFileAsync(process.execPath, [BIN_PATH, 'snapshot', '--out', snapOut, '--json'], { env });
    const snapOutJson = JSON.parse(snapOutRes.stdout);
    assert.equal(snapOutJson.file, snapOut);
    assert.equal(fs.readFileSync(snapOut, 'utf8'), longSnap);

    // 4. snapshot --max-chars truncates locally and saves full file
    const snapTruncRes = await execFileAsync(process.execPath, [BIN_PATH, 'snapshot', '--max-chars', '80', '--json'], { env });
    const snapTruncJson = JSON.parse(snapTruncRes.stdout);
    assert.equal(snapTruncJson.truncated, true);
    assert.equal(snapTruncJson.snapshot.length, 80);
    assert.ok(fs.existsSync(snapTruncJson.file));
    assert.equal(fs.readFileSync(snapTruncJson.file, 'utf8'), longSnap);
    fs.rmSync(snapTruncJson.file, { force: true });

    // 5. upload reads local file and transmits filePayloads
    const uploadFile = path.join(tmpDir, 'hello.txt');
    fs.writeFileSync(uploadFile, 'hello remote browser!', 'utf8');
    const upRes = await execFileAsync(process.execPath, [BIN_PATH, 'upload', 'e10', uploadFile, '--json'], { env });
    const upJson = JSON.parse(upRes.stdout);
    assert.deepEqual(upJson.files, ['hello.txt']);
    assert.equal(lastUploadPayload.length, 1);
    assert.equal(lastUploadPayload[0].name, 'hello.txt');
    assert.equal(lastUploadPayload[0].mimeType, 'text/plain; charset=utf-8');
    assert.equal(Buffer.from(lastUploadPayload[0].dataBase64, 'base64').toString('utf8'), 'hello remote browser!');
  } finally {
    await rpc.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
