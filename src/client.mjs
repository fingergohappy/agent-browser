import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import {
  CDP_URL,
  CHROME_UNIT,
  DAEMON_UNIT,
  LOCK_PATH,
  SOCKET_PATH,
  STATE_DIR,
  getSystemdEnv,
} from './config.mjs';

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
          } catch (e) {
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

export function systemctlUser(args, { inherit = false } = {}) {
  const res = spawnSync('systemctl', ['--user', ...args], {
    env: getSystemdEnv(),
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
  });
  return res;
}

export function unitIsActive(unit) {
  const res = systemctlUser(['is-active', unit]);
  return res.status === 0 && (res.stdout || '').trim() === 'active';
}

export function unitState(unit) {
  const res = systemctlUser(['is-active', unit]);
  return (res.stdout || res.stderr || 'unknown').trim() || 'unknown';
}

export function notify(title, body, urgency = 'normal') {
  try {
    spawnSync(
      'notify-send',
      ['-a', 'Agent Browser', '-i', 'agent-browser', '-u', urgency, title, body],
      { env: getSystemdEnv(), stdio: 'ignore', timeout: 3000 }
    );
  } catch {
    // best effort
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

export async function startServiceViaSystemd() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  // Double-checked locking via flock so concurrent agents don't race on startup.
  const lockCmd = [
    LOCK_PATH,
    'bash',
    '-c',
    `systemctl --user is-active --quiet ${DAEMON_UNIT} || systemctl --user start ${DAEMON_UNIT}`,
  ];
  const res = spawnSync('flock', lockCmd, {
    env: getSystemdEnv(),
    encoding: 'utf8',
    stdio: 'pipe',
  });

  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(
      `Failed to start ${DAEMON_UNIT} via systemd --user.${detail ? `\n${detail}` : ''}\n` +
        `Check logs: journalctl --user -u ${CHROME_UNIT} -u ${DAEMON_UNIT} -n 30 --no-pager`
    );
  }

  const health = await waitForHealth(20);
  if (!health) {
    throw new Error(
      `${DAEMON_UNIT} started, but daemon socket ${SOCKET_PATH} did not become healthy in time.\n` +
        `Check logs: journalctl --user -u ${DAEMON_UNIT} -n 30 --no-pager`
    );
  }
  return health;
}

export async function ensureRunning({ autoStart = true } = {}) {
  const existing = await getHealth(1000);
  if (existing && existing.connected) return existing;

  if (!autoStart) {
    throw new Error('Agent Browser service is not running. Run "agent-browser start" first.');
  }

  return await startServiceViaSystemd();
}

export async function sendCommand(command, { session, tab, args = {}, timeout, autoStart = true } = {}) {
  await ensureRunning({ autoStart });
  const httpTimeout = Math.max(Number(timeout || 60000) + 10000, 30000);
  return await requestUnix('POST', '/cmd', { command, session, tab, args, timeout }, httpTimeout);
}
