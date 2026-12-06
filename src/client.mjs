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
  { baseUrl = REMOTE_URL, token = getRemoteToken(), tokenFile = REMOTE_TOKEN_FILE } = {}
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
                `Ensure ${tokenFile} (or remoteToken / AGENT_BROWSER_REMOTE_TOKEN) matches the browser host.`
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

function resolveHttpArgs(target) {
  return {
    isHttpRemote: target?.isHttpRemote ?? IS_HTTP_REMOTE,
    baseUrl: target?.remoteUrl ?? REMOTE_URL,
    token: target ? target.remoteToken : getRemoteToken(),
    tokenFile: target?.remoteTokenFile ?? REMOTE_TOKEN_FILE,
  };
}

export function requestDaemon(method, reqPath, body = null, timeoutMs = 65000, target = null) {
  const httpArgs = resolveHttpArgs(target);
  if (httpArgs.isHttpRemote) {
    return requestRemoteHttp(method, reqPath, body, timeoutMs, httpArgs);
  }
  return requestUnix(method, reqPath, body, timeoutMs);
}

export async function getHealth(timeoutMs = 1500, target = null) {
  try {
    const res = await requestDaemon('GET', '/health', null, timeoutMs, target);
    return res && res.ok ? res : null;
  } catch {
    return null;
  }
}

export async function getLocalHealth(timeoutMs = 800) {
  try {
    const res = await requestUnix('GET', '/health', null, timeoutMs);
    return res && res.ok ? res : null;
  } catch {
    return null;
  }
}

export async function probeRemoteHealth(entry, timeoutMs = 2000) {
  const token =
    entry?.token ||
    getRemoteToken({
      envToken: '',
      rpcEnvToken: '',
      userConfig: {},
      tokenFile: entry?.tokenFile || REMOTE_TOKEN_FILE,
    });
  try {
    const health = await requestRemoteHttp('GET', '/health', null, timeoutMs, {
      baseUrl: entry.url,
      token,
      tokenFile: entry?.tokenFile || REMOTE_TOKEN_FILE,
    });
    return {
      ok: Boolean(health && health.ok),
      health: health || null,
      error: null,
      code: null,
      statusCode: null,
    };
  } catch (err) {
    return {
      ok: false,
      health: null,
      error: err?.message || String(err),
      code: err?.code || null,
      statusCode: err?.statusCode || null,
    };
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

export async function waitForHealth(maxSeconds = 20, target = null) {
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    const h = await getHealth(800, target);
    if (h && h.connected) return h;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

export async function startService(target = null) {
  const localOnlyTarget = target && !target.isHttpRemote ? target : null;
  return await startServices({
    getHealth: (ms) => getHealth(ms, localOnlyTarget),
    isCdpReady,
    waitForHealth: (sec) => waitForHealth(sec, localOnlyTarget),
    target,
  });
}

export async function restartDaemon(target = null) {
  const localOnlyTarget = target && !target.isHttpRemote ? target : null;
  return await restartDaemonOnly({
    isCdpReady,
    waitForHealth: (sec) => waitForHealth(sec, localOnlyTarget),
    target,
  });
}

export async function restartTunnel(target = null) {
  return await restartTunnelOnly({ isCdpReady, target });
}

export async function startChrome(target = null) {
  return await startChromeOnly({ isCdpReady, target });
}

// Backwards-compatible alias
export const startServiceViaSystemd = startService;

export async function ensureRunning({ autoStart = true, target = null } = {}) {
  const httpArgs = resolveHttpArgs(target);
  if (httpArgs.isHttpRemote) {
    const existing = await getHealth(2000, target);
    if (existing && existing.connected) return existing;
    throw new Error(
      `Remote agent-browser daemon at ${httpArgs.baseUrl} is not reachable or Chrome CDP is disconnected. ` +
        `Check the browser host (e.g. macOS menu bar tray) and Tailscale connectivity.`
    );
  }

  const existing = await getHealth(1000, target);
  if (existing && existing.connected) return existing;

  if (!autoStart) {
    throw new Error('Agent Browser service is not running. Run "agent-browser start" first.');
  }

  return await startService(target);
}

export async function sendCommand(
  command,
  { session, tab, args = {}, timeout, autoStart = true, target = null } = {}
) {
  const httpTimeout = Math.max(Number(timeout || 60000) + 10000, 30000);
  const httpArgs = resolveHttpArgs(target);
  if (httpArgs.isHttpRemote) {
    return await requestRemoteHttp(
      'POST',
      '/cmd',
      { command, session, tab, args, timeout },
      httpTimeout,
      httpArgs
    );
  }
  await ensureRunning({ autoStart, target });
  return await requestUnix('POST', '/cmd', { command, session, tab, args, timeout }, httpTimeout);
}
