import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHROME_LABEL,
  CHROME_PLIST,
  CHROME_UNIT,
  DAEMON_LABEL,
  DAEMON_PLIST,
  DAEMON_UNIT,
  IS_LINUX,
  IS_MAC,
  LOCK_DIR,
  MAC_LOG_DIR,
  PLATFORM,
  SOCKET_PATH,
  STATE_DIR,
  TRAY_UNIT,
  UID,
  getSystemdEnv,
} from './config.mjs';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function withStartLock(fn, timeoutMs = 30000) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  const pidFile = path.join(LOCK_DIR, 'pid');

  while (true) {
    try {
      fs.mkdirSync(LOCK_DIR, { mode: 0o700 });
      fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      // Check if existing lock owner died or lock is stale
      let stale = false;
      try {
        const raw = fs.readFileSync(pidFile, 'utf8').trim();
        const ownerPid = Number(raw);
        if (ownerPid && !isPidAlive(ownerPid)) {
          stale = true;
        }
      } catch {
        try {
          const stat = fs.statSync(LOCK_DIR);
          if (Date.now() - stat.mtimeMs > 5000) stale = true;
        } catch {
          // disappeared
        }
      }
      if (stale) {
        fs.rmSync(LOCK_DIR, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for startup lock at ${LOCK_DIR}`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(LOCK_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

// --- Linux (systemd --user) ---

export function systemctlUser(args, { inherit = false } = {}) {
  return spawnSync('systemctl', ['--user', ...args], {
    env: getSystemdEnv(),
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
  });
}

export function unitIsActive(unit) {
  if (!IS_LINUX) return false;
  const res = systemctlUser(['is-active', unit]);
  return res.status === 0 && (res.stdout || '').trim() === 'active';
}

export function unitState(unit) {
  if (!IS_LINUX) return 'n/a';
  const res = systemctlUser(['is-active', unit]);
  return (res.stdout || res.stderr || 'unknown').trim() || 'unknown';
}

// --- macOS (launchd) ---

let cachedLaunchDomain = null;

function getLaunchDomain() {
  if (cachedLaunchDomain) return cachedLaunchDomain;
  const gui = `gui/${UID}`;
  const res = spawnSync('launchctl', ['print', gui], { encoding: 'utf8', stdio: 'pipe' });
  if (res.status === 0) {
    cachedLaunchDomain = gui;
    return gui;
  }
  const user = `user/${UID}`;
  const res2 = spawnSync('launchctl', ['print', user], { encoding: 'utf8', stdio: 'pipe' });
  if (res2.status === 0) {
    cachedLaunchDomain = user;
    return user;
  }
  cachedLaunchDomain = gui;
  return gui;
}

function launchctl(args, { inherit = false } = {}) {
  return spawnSync('launchctl', args, {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
  });
}

export function launchdJobInfo(label) {
  const domain = getLaunchDomain();
  const res = launchctl(['print', `${domain}/${label}`]);
  if (res.status !== 0) {
    return { loaded: false, running: false, pid: null, state: 'inactive' };
  }
  const out = res.stdout || '';
  const stateMatch = out.match(/\bstate\s*=\s*([^\n]+)/);
  const pidMatch = out.match(/\bpid\s*=\s*(\d+)/);
  const rawState = stateMatch ? stateMatch[1].trim() : '';
  const pid = pidMatch ? Number(pidMatch[1]) : null;
  const running = rawState === 'running' || Boolean(pid && isPidAlive(pid));
  return {
    loaded: true,
    running,
    pid,
    state: running ? 'active' : 'loaded (idle)',
  };
}

function ensureLaunchdStarted(label, plistPath, { restart = false } = {}) {
  if (!fs.existsSync(plistPath)) {
    throw new Error(
      `LaunchAgent plist not found: ${plistPath}\nRun "./scripts/install.sh" first to install macOS LaunchAgents.`
    );
  }
  const domain = getLaunchDomain();
  let info = launchdJobInfo(label);
  if (!info.loaded) {
    const boot = launchctl(['bootstrap', domain, plistPath]);
    if (boot.status !== 0) {
      // Retry check in case of concurrent bootstrap
      info = launchdJobInfo(label);
      if (!info.loaded) {
        const detail = (boot.stderr || boot.stdout || '').trim();
        throw new Error(`Failed to bootstrap ${label} into ${domain}: ${detail}`);
      }
    }
  }
  const kickArgs = restart ? ['kickstart', '-k', `${domain}/${label}`] : ['kickstart', `${domain}/${label}`];
  if (restart || !info.running) {
    const kick = launchctl(kickArgs);
    if (kick.status !== 0) {
      const detail = (kick.stderr || kick.stdout || '').trim();
      throw new Error(`Failed to kickstart ${label}: ${detail}`);
    }
  }
}

function bootoutLaunchd(label) {
  const domain = getLaunchDomain();
  const info = launchdJobInfo(label);
  if (!info.loaded) return;
  launchctl(['bootout', `${domain}/${label}`]);
}

// --- Unified Cross-Platform Operations ---

export function notify(title, body, urgency = 'normal') {
  try {
    if (IS_LINUX) {
      spawnSync(
        'notify-send',
        ['-a', 'Agent Browser', '-i', 'agent-browser', '-u', urgency, title, body],
        { env: getSystemdEnv(), stdio: 'ignore', timeout: 3000 }
      );
    } else if (IS_MAC) {
      spawnSync(
        'osascript',
        [
          '-e',
          'on run argv',
          '-e',
          'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e',
          'end run',
          '--',
          String(title),
          String(body),
        ],
        { stdio: 'ignore', timeout: 3000 }
      );
    }
  } catch {
    // best effort
  }
}

export function getServiceStates() {
  if (IS_LINUX) {
    return {
      manager: 'systemd',
      chrome: unitState(CHROME_UNIT),
      daemon: unitState(DAEMON_UNIT),
      tray: unitState(TRAY_UNIT),
    };
  }
  if (IS_MAC) {
    return {
      manager: 'launchd',
      chrome: launchdJobInfo(CHROME_LABEL).state,
      daemon: launchdJobInfo(DAEMON_LABEL).state,
      tray: 'n/a (macOS)',
    };
  }
  return {
    manager: PLATFORM,
    chrome: 'unsupported',
    daemon: 'unsupported',
    tray: 'n/a',
  };
}

export function isAnyServiceActive() {
  if (IS_LINUX) {
    return unitIsActive(CHROME_UNIT) || unitIsActive(DAEMON_UNIT);
  }
  if (IS_MAC) {
    return launchdJobInfo(CHROME_LABEL).running || launchdJobInfo(DAEMON_LABEL).running;
  }
  return false;
}

export async function startChromeOnly({ isCdpReady }) {
  if (IS_LINUX) {
    const res = systemctlUser(['start', CHROME_UNIT]);
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Failed to start ${CHROME_UNIT}: ${detail}`);
    }
    return;
  }

  if (IS_MAC) {
    ensureLaunchdStarted(CHROME_LABEL, CHROME_PLIST);
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (await isCdpReady(800)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(
      `${CHROME_LABEL} started, but Chrome CDP did not become ready in time.\nCheck logs: agent-browser logs chrome`
    );
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}

export async function startServices({ getHealth, isCdpReady, waitForHealth }) {
  return await withStartLock(async () => {
    const existing = await getHealth(800);
    if (existing && existing.connected) return existing;

    if (IS_LINUX) {
      const res = systemctlUser(['start', DAEMON_UNIT]);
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

    if (IS_MAC) {
      if (!(await isCdpReady(800))) {
        await startChromeOnly({ isCdpReady });
      }
      ensureLaunchdStarted(DAEMON_LABEL, DAEMON_PLIST);
      const health = await waitForHealth(20);
      if (!health) {
        throw new Error(
          `${DAEMON_LABEL} started, but daemon socket ${SOCKET_PATH} did not become healthy in time.\n` +
            `Check logs: agent-browser logs daemon`
        );
      }
      return health;
    }

    throw new Error(`Unsupported platform: ${PLATFORM}`);
  });
}

export async function stopServices() {
  if (IS_LINUX) {
    const res = systemctlUser(['stop', DAEMON_UNIT, CHROME_UNIT]);
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Failed to stop services: ${detail}`);
    }
    return;
  }

  if (IS_MAC) {
    bootoutLaunchd(DAEMON_LABEL);
    bootoutLaunchd(CHROME_LABEL);
    // Give processes a brief moment to release port/socket
    await new Promise((r) => setTimeout(r, 400));
    return;
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}

export async function restartDaemonOnly({ isCdpReady, waitForHealth }) {
  if (IS_LINUX) {
    const res = systemctlUser(['restart', DAEMON_UNIT]);
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Failed to restart ${DAEMON_UNIT}: ${detail}`);
    }
    const health = await waitForHealth(20);
    if (!health) {
      throw new Error(`${DAEMON_UNIT} restarted but socket did not become healthy.`);
    }
    return health;
  }

  if (IS_MAC) {
    if (!(await isCdpReady(800))) {
      await startChromeOnly({ isCdpReady });
    }
    ensureLaunchdStarted(DAEMON_LABEL, DAEMON_PLIST, { restart: true });
    const health = await waitForHealth(20);
    if (!health) {
      throw new Error(`${DAEMON_LABEL} restarted but socket did not become healthy.`);
    }
    return health;
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}

export function followLogs(target) {
  if (IS_LINUX) {
    let units = [CHROME_UNIT, DAEMON_UNIT];
    if (target === 'chrome') units = [CHROME_UNIT];
    else if (target === 'daemon') units = [DAEMON_UNIT];
    else if (target === 'tray') units = [TRAY_UNIT];
    else if (target && target !== 'all') {
      throw new Error(`Unknown log target "${target}". Use: chrome, daemon, tray, or all.`);
    }
    const args = ['--user', '-n', '50', '-f'];
    for (const u of units) args.push('-u', u);
    const res = spawnSync('journalctl', args, { env: getSystemdEnv(), stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }

  if (IS_MAC) {
    fs.mkdirSync(MAC_LOG_DIR, { recursive: true });
    const chromeLog = path.join(MAC_LOG_DIR, 'chrome.log');
    const daemonLog = path.join(MAC_LOG_DIR, 'daemon.log');
    let files = [chromeLog, daemonLog];
    if (target === 'chrome') files = [chromeLog];
    else if (target === 'daemon') files = [daemonLog];
    else if (target === 'tray') {
      throw new Error('Tray service is not used on macOS.');
    } else if (target && target !== 'all') {
      throw new Error(`Unknown log target "${target}". Use: chrome, daemon, or all.`);
    }
    for (const f of files) {
      if (!fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
    }
    const res = spawnSync('tail', ['-n', '50', '-f', ...files], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}
