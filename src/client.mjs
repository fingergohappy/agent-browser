import http from 'node:http';
import { CDP_URL, SOCKET_PATH } from './config.mjs';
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

export async function getHealth(timeoutMs = 1000) {
  try {
    const res = await requestUnix('GET', '/health', null, timeoutMs);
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
  const existing = await getHealth(1000);
  if (existing && existing.connected) return existing;

  if (!autoStart) {
    throw new Error('Agent Browser service is not running. Run "agent-browser start" first.');
  }

  return await startService();
}

export async function sendCommand(command, { session, tab, args = {}, timeout, autoStart = true } = {}) {
  await ensureRunning({ autoStart });
  const httpTimeout = Math.max(Number(timeout || 60000) + 10000, 30000);
  return await requestUnix('POST', '/cmd', { command, session, tab, args, timeout }, httpTimeout);
}
