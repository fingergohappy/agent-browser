import http from 'node:http';
import https from 'node:https';
import {
  CDP_URL,
  IS_HTTP_REMOTE,
  REMOTE_TOKEN_FILE,
  REMOTE_URL,
  SOCKET_PATH,
  getRemoteToken,
} from './config.mjs';
import {
  followLogs,
  getServiceStates,
  isAnyServiceActive,
  notify,
  restartDaemonOnly,
  restartTunnelOnly,
  startChromeOnly,
  startServices,
  stopServices,
  systemctlUser,
  unitIsActive,
  unitState,
} from './service-manager.mjs';

export {
  followLogs,
  getServiceStates,
  isAnyServiceActive,
  notify,
  stopServices,
  systemctlUser,
  unitIsActive,
  unitState,
};

export function requestUnix(method, reqPath, body = null, timeoutMs = 65000) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        socketPath: SOCKET_PATH,
        path: reqPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = text ? JSON.parse(text) : {};
            if (res.statusCode >= 400 || parsed.ok === false) {
              const err = new Error(parsed.error || `HTTP ${res.statusCode}: ${text}`);
              err.statusCode = res.statusCode;
              err.payload = parsed;
              return reject(err);
            }
            resolve(parsed);
          } catch {
            reject(new Error(`Invalid daemon response (${res.statusCode}): ${text.slice(0, 300)}`));
          }
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`Daemon request timed out after ${timeoutMs}ms`));
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export function requestRemoteHttp(
  method,
  reqPath,
  body = null,
  timeoutMs = 65000,
  { baseUrl = REMOTE_URL, token = getRemoteToken() } = {}
) {
  return new Promise((resolve, reject) => {
    if (!baseUrl) {
      return reject(new Error('Remote HTTP URL is not configured (set remoteUrl in config.json or AGENT_BROWSER_REMOTE_URL).'));
    }

    let url;
    try {
      const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
      const normalizedPath = String(reqPath || '/').replace(/^\/+/, '');
      url = new URL(normalizedPath, normalizedBase);
    } catch (err) {
      return reject(new Error(`Invalid remoteUrl "${baseUrl}": ${err.message}`));
    }

    const transport = url.protocol === 'https:' ? https : http;
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401) {
            const err = new Error(
              `Remote RPC authentication failed (401) at ${baseUrl}. ` +
                `Ensure ${REMOTE_TOKEN_FILE} (or remoteToken / AGENT_BROWSER_REMOTE_TOKEN) matches the browser host.`
            );
            err.statusCode = 401;
            return reject(err);
          }
          try {
            const parsed = text ? JSON.parse(text) : {};
            if (res.statusCode >= 400 || parsed.ok === false) {
              const err = new Error(parsed.error || `HTTP ${res.statusCode}: ${text}`);
              err.statusCode = res.statusCode;
              err.payload = parsed;
              return reject(err);
            }
            resolve(parsed);
          } catch {
            reject(new Error(`Invalid remote RPC response (${res.statusCode}): ${text.slice(0, 300)}`));
          }
        });
      }
    );

    req.on('error', (err) => {
      const code = err?.code || '';
      if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET'].includes(code)) {
        const wrapped = new Error(
          `Cannot reach remote agent-browser daemon at ${baseUrl} (${code}). ` +
            `Ensure Chrome + Daemon are running on the browser host (check macOS menu bar tray) and Tailscale is connected.`
        );
        wrapped.code = code;
        return reject(wrapped);
      }
      reject(err);
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Remote RPC request to ${baseUrl} timed out after ${timeoutMs}ms`));
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export function requestDaemon(method, reqPath, body = null, timeoutMs = 65000) {
  if (IS_HTTP_REMOTE) {
    return requestRemoteHttp(method, reqPath, body, timeoutMs);
  }
  return requestUnix(method, reqPath, body, timeoutMs);
}

export async function getHealth(timeoutMs = 1500) {
  try {
    const res = await requestDaemon('GET', '/health', null, timeoutMs);
    return res && res.ok ? res : null;
  } catch {
    return null;
  }
}

export async function isCdpReady(timeoutMs = 1000) {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function waitForHealth(maxSeconds = 20) {
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    const h = await getHealth(800);
    if (h && h.connected) return h;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

export async function startService() {
  return await startServices({ getHealth, isCdpReady, waitForHealth });
}

export async function restartDaemon() {
  return await restartDaemonOnly({ isCdpReady, waitForHealth });
}

export async function restartTunnel() {
  return await restartTunnelOnly({ isCdpReady });
}

export async function startChrome() {
  return await startChromeOnly({ isCdpReady });
}

// Backwards-compatible alias
export const startServiceViaSystemd = startService;

export async function ensureRunning({ autoStart = true } = {}) {
  if (IS_HTTP_REMOTE) {
    const existing = await getHealth(2000);
    if (existing && existing.connected) return existing;
    throw new Error(
      `Remote agent-browser daemon at ${REMOTE_URL} is not reachable or Chrome CDP is disconnected. ` +
        `Check the browser host (e.g. macOS menu bar tray) and Tailscale connectivity.`
    );
  }

  const existing = await getHealth(1000);
  if (existing && existing.connected) return existing;

  if (!autoStart) {
    throw new Error('Agent Browser service is not running. Run "agent-browser start" first.');
  }

  return await startService();
}

export async function sendCommand(command, { session, tab, args = {}, timeout, autoStart = true } = {}) {
  const httpTimeout = Math.max(Number(timeout || 60000) + 10000, 30000);
  if (IS_HTTP_REMOTE) {
    return await requestRemoteHttp('POST', '/cmd', { command, session, tab, args, timeout }, httpTimeout);
  }
  await ensureRunning({ autoStart });
  return await requestUnix('POST', '/cmd', { command, session, tab, args, timeout }, httpTimeout);
}
