import crypto from 'node:crypto';
import http from 'node:http';
import {
  RPC_HOST_SPEC,
  RPC_PORT,
  RPC_TOKEN_FILE,
  detectTailscaleIpv4s,
  ensureRpcToken,
  resolveRpcBindHosts,
} from './config.mjs';

const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 20;
const RECENT_CLIENT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB

function sha256(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest();
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function normalizeIp(addr) {
  if (!addr) return 'unknown';
  const s = String(addr);
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function extractToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = auth.match(/^\s*Bearer\s+(.+?)\s*$/i);
    if (m && m[1]) return m[1];
  }
  const alt = req.headers['x-agent-browser-token'];
  if (typeof alt === 'string' && alt.trim()) {
    return alt.trim();
  }
  return '';
}

function readJsonBodyBounded(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Request body exceeds ${maxBytes} bytes limit`);
        err.statusCode = 413;
        fail(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        const parseErr = new Error(`Invalid JSON body: ${err.message}`);
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });

    req.on('error', fail);
  });
}

function specWantsTailscale(spec) {
  if (Array.isArray(spec)) {
    return spec.some((t) => {
      const low = String(t).trim().toLowerCase();
      return low === 'auto' || low === 'tailscale' || low === 'lan';
    });
  }
  const s = String(spec || 'auto').trim().toLowerCase();
  return s.split(',').some((tok) => {
    const low = tok.trim();
    return low === 'auto' || low === 'tailscale' || low === 'lan';
  });
}

export async function startRpcServer({
  handleHealth,
  handleCommand,
  port = RPC_PORT,
  hostSpec = RPC_HOST_SPEC,
  token = null,
  tokenFile = RPC_TOKEN_FILE,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  watchTailscale = true,
} = {}) {
  if (typeof handleHealth !== 'function' || typeof handleCommand !== 'function') {
    throw new Error('startRpcServer requires handleHealth and handleCommand functions.');
  }

  const expectedToken = token || ensureRpcToken({ tokenFile });
  const desiredHosts = resolveRpcBindHosts(hostSpec);

  /** @type {Map<string, number[]>} ip -> failure timestamps */
  const authFailures = new Map();
  /** @type {Map<string, number>} ip -> lastSeenMs */
  const recentClients = new Map();

  let requestsCount = 0;
  let lastRequestAt = null;
  let lastRemoteIp = null;
  let closed = false;

  function isRateLimited(ip) {
    const now = Date.now();
    const list = (authFailures.get(ip) || []).filter((ts) => now - ts < AUTH_WINDOW_MS);
    if (list.length === 0) {
      authFailures.delete(ip);
      return false;
    }
    authFailures.set(ip, list);
    return list.length >= AUTH_MAX_FAILURES;
  }

  function recordAuthFailure(ip) {
    const now = Date.now();
    const list = (authFailures.get(ip) || []).filter((ts) => now - ts < AUTH_WINDOW_MS);
    list.push(now);
    authFailures.set(ip, list);
  }

  function pruneRecentClients(now = Date.now()) {
    for (const [ip, ts] of recentClients.entries()) {
      if (now - ts > RECENT_CLIENT_TTL_MS) {
        recentClients.delete(ip);
      }
    }
  }

  function recordClientActivity(ip) {
    const now = Date.now();
    requestsCount += 1;
    lastRequestAt = new Date(now).toISOString();
    if (ip && ip !== 'unknown') {
      recentClients.set(ip, now);
      if (ip !== '127.0.0.1' && ip !== '::1') {
        lastRemoteIp = ip;
      } else if (!lastRemoteIp) {
        lastRemoteIp = ip;
      }
    }
    pruneRecentClients(now);
  }

  async function handleHttpRequest(req, res) {
    try {
      // Block browser cross-origin / DNS-rebinding requests; CLI clients never send Origin.
      if (req.headers.origin) {
        return sendJson(res, 403, { ok: false, error: 'Cross-origin RPC requests are forbidden' });
      }

      const remoteIp = normalizeIp(req.socket?.remoteAddress);
      if (isRateLimited(remoteIp)) {
        return sendJson(res, 429, { ok: false, error: 'Too many authentication failures; try again later' });
      }

      const provided = extractToken(req);
      if (!tokensEqual(provided, expectedToken)) {
        recordAuthFailure(remoteIp);
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      recordClientActivity(remoteIp);

      const urlPath = (req.url || '/').split('?')[0];

      if (req.method === 'GET' && urlPath === '/health') {
        const health = await handleHealth();
        return sendJson(res, 200, health);
      }

      if (req.method === 'POST' && urlPath === '/cmd') {
        const body = await readJsonBodyBounded(req, maxBodyBytes);
        const result = await handleCommand(body, { remoteRpc: true, remoteIp });
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, code, { ok: false, error: err?.message || String(err) });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  /** @type {http.Server[]} */
  const servers = [];
  /** @type {string[]} */
  const boundHosts = [];
  let boundPort = port;

  async function tryBindHost(host) {
    if (boundHosts.includes(host) || boundHosts.includes('0.0.0.0')) return false;
    const srv = http.createServer(handleHttpRequest);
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
      return true;
    } catch (err) {
      console.error(
        `[agent-browser-rpc] Warning: failed to bind ${host}:${boundPort}: ${err.message}`
      );
      try {
        srv.close();
      } catch {
        // ignore
      }
      return false;
    }
  }

  for (const host of desiredHosts) {
    await tryBindHost(host);
  }

  if (servers.length === 0) {
    throw new Error(
      `HTTP RPC server failed to bind on any host (${desiredHosts.join(', ')}) port ${port}`
    );
  }

  let tailscaleWatchTimer = null;
  if (watchTailscale && specWantsTailscale(hostSpec) && !boundHosts.includes('0.0.0.0')) {
    tailscaleWatchTimer = setInterval(() => {
      if (closed) return;
      const tsIps = detectTailscaleIpv4s();
      for (const ip of tsIps) {
        if (!boundHosts.includes(ip)) {
          tryBindHost(ip).then((ok) => {
            if (ok) {
              console.log(`[agent-browser-rpc] dynamically bound Tailscale interface http://${ip}:${boundPort}`);
            }
          });
        }
      }
    }, 10_000);
    if (typeof tailscaleWatchTimer.unref === 'function') {
      tailscaleWatchTimer.unref();
    }
  }

  const getUrls = () => boundHosts.map((h) => `http://${h}:${boundPort}`);

  console.log(
    `[agent-browser-rpc] listening on ${getUrls().join(', ')} (auth token: ${tokenFile})`
  );

  return {
    port: boundPort,
    hosts: boundHosts,
    get urls() {
      return getUrls();
    },
    token: expectedToken,
    getStatus() {
      pruneRecentClients();
      return {
        enabled: true,
        port: boundPort,
        hosts: [...boundHosts],
        urls: getUrls(),
        tokenFile,
        requestsCount,
        lastRequestAt,
        lastRemoteIp,
        recentClientsCount: recentClients.size,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      if (tailscaleWatchTimer) {
        clearInterval(tailscaleWatchTimer);
        tailscaleWatchTimer = null;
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
