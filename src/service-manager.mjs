import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CDP_URL,
  CHROME_LABEL,
  CHROME_PLIST,
  CHROME_UNIT,
  DAEMON_LABEL,
  DAEMON_PLIST,
  DAEMON_UNIT,
  IS_HTTP_REMOTE,
  IS_LINUX,
  IS_MAC,
  IS_REMOTE_MODE,
  LOCK_DIR,
  MAC_LOG_DIR,
  MODE,
  PLATFORM,
  REMOTE_URL,
  SOCKET_PATH,
  STATE_DIR,
  TRAY_LABEL,
  TRAY_UNIT,
  TUNNEL_HOST,
  TUNNEL_UNIT,
  UID,
  getSystemdEnv,
} from './config.mjs';

function remoteHttpServiceError(remoteUrl = REMOTE_URL) {
  return new Error(
    `agent-browser is configured in remote HTTP mode (${remoteUrl}); no local Chrome, tunnel, or daemon services are needed. ` +
      `Manage Chrome & Daemon on the remote browser host (e.g. via the macOS menu bar tray), or pass "--remote local" to manage local services.`
  );
}

function resolveTargetFlags(target) {
  return {
    isHttpRemote: target?.isHttpRemote ?? IS_HTTP_REMOTE,
    isRemoteMode: target?.isRemoteMode ?? IS_REMOTE_MODE,
    mode: target?.mode ?? MODE,
    remoteUrl: target?.remoteUrl ?? REMOTE_URL,
  };
}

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
      info = launchdJobInfo(label);
      if (!info.loaded) {
        const detail = (boot.stderr || boot.stdout || '').trim();
        throw new Error(`Failed to bootstrap ${label} into ${domain}: ${detail}`);
      }
    }
    info = launchdJobInfo(label);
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

export function getServiceStates(target = null) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) {
    return {
      manager: 'none (remote-http)',
      mode: t.mode,
      transport: 'http',
      chrome: `remote (${t.remoteUrl})`,
      tunnel: 'n/a',
      daemon: `remote (${t.remoteUrl})`,
      tray: 'n/a',
    };
  }
  if (IS_LINUX) {
    return {
      manager: 'systemd',
      mode: t.mode,
      chrome: t.isRemoteMode ? `remote (${TUNNEL_HOST || CDP_URL})` : unitState(CHROME_UNIT),
      tunnel: t.isRemoteMode && TUNNEL_HOST ? unitState(TUNNEL_UNIT) : 'n/a',
      daemon: unitState(DAEMON_UNIT),
      tray: unitState(TRAY_UNIT),
    };
  }
  if (IS_MAC) {
    return {
      manager: 'launchd',
      mode: t.mode,
      chrome: t.isRemoteMode ? `remote (${TUNNEL_HOST || CDP_URL})` : launchdJobInfo(CHROME_LABEL).state,
      tunnel: 'n/a',
      daemon: launchdJobInfo(DAEMON_LABEL).state,
      tray: launchdJobInfo(TRAY_LABEL).state,
    };
  }
  return {
    manager: PLATFORM,
    mode: t.mode,
    chrome: 'unsupported',
    tunnel: 'n/a',
    daemon: 'unsupported',
    tray: 'n/a',
  };
}

export function isAnyServiceActive(target = null) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) return false;
  if (IS_LINUX) {
    if (t.isRemoteMode) {
      return unitIsActive(DAEMON_UNIT) || (Boolean(TUNNEL_HOST) && unitIsActive(TUNNEL_UNIT));
    }
    return unitIsActive(CHROME_UNIT) || unitIsActive(DAEMON_UNIT);
  }
  if (IS_MAC) {
    if (t.isRemoteMode) return launchdJobInfo(DAEMON_LABEL).running;
    return launchdJobInfo(CHROME_LABEL).running || launchdJobInfo(DAEMON_LABEL).running;
  }
  return false;
}

export async function waitForCdp(isCdpReady, maxSeconds = 20) {
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    const info = await isCdpReady(800);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

export async function restartTunnelOnly({ isCdpReady, target = null }) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) {
    throw remoteHttpServiceError(t.remoteUrl);
  }
  if (!IS_LINUX) {
    throw new Error('systemd SSH tunnel management is only supported on Linux.');
  }
  if (!t.isRemoteMode || !TUNNEL_HOST) {
    throw new Error('SSH tunnel is not configured. Set "mode": "remote" and "tunnelHost" in config.json.');
  }
  const res = systemctlUser(['restart', TUNNEL_UNIT]);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`Failed to restart ${TUNNEL_UNIT}: ${detail}`);
  }
  const cdp = await waitForCdp(isCdpReady, 15);
  if (!cdp) {
    throw new Error(
      `${TUNNEL_UNIT} restarted, but remote Chrome CDP at ${CDP_URL} is not reachable.\n` +
        `Check tunnel logs: agent-browser logs tunnel\n` +
        `Check remote host: ssh ${TUNNEL_HOST} 'agent-browser status'`
    );
  }
  return cdp;
}

export async function startChromeOnly({ isCdpReady, target = null }) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) {
    throw remoteHttpServiceError(t.remoteUrl);
  }
  if (t.isRemoteMode) {
    throw new Error(
      `agent-browser is in remote mode (${TUNNEL_HOST || CDP_URL}); Chrome runs on the remote host, not locally.\n` +
        (TUNNEL_HOST ? `To start Chrome on ${TUNNEL_HOST}: ssh ${TUNNEL_HOST} 'agent-browser chrome'` : '')
    );
  }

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
    const cdp = await waitForCdp(isCdpReady, 25);
    if (!cdp) {
      throw new Error(
        `${CHROME_LABEL} started, but Chrome CDP did not become ready at ${CDP_URL} in time.\nCheck logs: agent-browser logs chrome`
      );
    }
    return;
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}

export async function startServices({ getHealth, isCdpReady, waitForHealth, target = null }) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) {
    throw remoteHttpServiceError(t.remoteUrl);
  }
  return await withStartLock(async () => {
    const existing = await getHealth(800);
    if (existing && existing.connected) return existing;

    if (IS_LINUX) {
      if (t.isRemoteMode) {
        if (TUNNEL_HOST) {
          const tRes = systemctlUser(['start', TUNNEL_UNIT]);
          if (tRes.status !== 0) {
            const detail = (tRes.stderr || tRes.stdout || '').trim();
            throw new Error(
              `Failed to start ${TUNNEL_UNIT}.${detail ? `\n${detail}` : ''}\n` +
                `Check logs: agent-browser logs tunnel`
            );
          }
          const cdp = await waitForCdp(isCdpReady, 15);
          if (!cdp) {
            throw new Error(
              `${TUNNEL_UNIT} is running, but remote Chrome CDP is not reachable at ${CDP_URL}.\n` +
                `1) Check tunnel logs: agent-browser logs tunnel\n` +
                `2) Check SSH & Chrome on ${TUNNEL_HOST}: ssh ${TUNNEL_HOST} 'agent-browser status'`
            );
          }
        }
        const res = systemctlUser(['start', DAEMON_UNIT]);
        if (res.status !== 0) {
          const detail = (res.stderr || res.stdout || '').trim();
          throw new Error(
            `Failed to start ${DAEMON_UNIT}.${detail ? `\n${detail}` : ''}\n` +
              `Check logs: agent-browser logs daemon`
          );
        }
        const health = await waitForHealth(20);
        if (!health) {
          throw new Error(
            `${DAEMON_UNIT} started, but daemon socket ${SOCKET_PATH} did not become healthy.\n` +
              `Check logs: agent-browser logs daemon`
          );
        }
        return health;
      }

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
      if (!t.isRemoteMode && !(await isCdpReady(800))) {
        await startChromeOnly({ isCdpReady, target });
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

export async function stopServices(target = null) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) {
    throw remoteHttpServiceError(t.remoteUrl);
  }
  if (IS_LINUX) {
    const units = t.isRemoteMode
      ? [DAEMON_UNIT, ...(TUNNEL_HOST ? [TUNNEL_UNIT] : [])]
      : [DAEMON_UNIT, CHROME_UNIT];
    const res = systemctlUser(['stop', ...units]);
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Failed to stop services: ${detail}`);
    }
    return;
  }

  if (IS_MAC) {
    bootoutLaunchd(DAEMON_LABEL);
    if (!t.isRemoteMode) {
      bootoutLaunchd(CHROME_LABEL);
    }
    await new Promise((r) => setTimeout(r, 400));
    return;
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}

export async function restartDaemonOnly({ isCdpReady, waitForHealth, target = null }) {
  const t = resolveTargetFlags(target);
  if (t.isHttpRemote) {
    throw remoteHttpServiceError(t.remoteUrl);
  }
  if (IS_LINUX) {
    if (t.isRemoteMode && TUNNEL_HOST && !unitIsActive(TUNNEL_UNIT)) {
      systemctlUser(['start', TUNNEL_UNIT]);
      await waitForCdp(isCdpReady, 10);
    }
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
    if (!t.isRemoteMode && !(await isCdpReady(800))) {
      await startChromeOnly({ isCdpReady, target });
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

export function followLogs(target, remoteTarget = null) {
  const t = resolveTargetFlags(remoteTarget);
  if (t.isHttpRemote) {
    throw remoteHttpServiceError(t.remoteUrl);
  }
  if (IS_LINUX) {
    let units = t.isRemoteMode
      ? [TUNNEL_UNIT, DAEMON_UNIT]
      : [CHROME_UNIT, DAEMON_UNIT];
    if (target === 'chrome') units = [CHROME_UNIT];
    else if (target === 'tunnel') units = [TUNNEL_UNIT];
    else if (target === 'daemon') units = [DAEMON_UNIT];
    else if (target === 'tray') units = [TRAY_UNIT];
    else if (target && target !== 'all') {
      throw new Error(`Unknown log target "${target}". Use: chrome, tunnel, daemon, tray, or all.`);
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
    const trayLog = path.join(MAC_LOG_DIR, 'tray.log');
    let files = [chromeLog, daemonLog];
    if (target === 'chrome') files = [chromeLog];
    else if (target === 'daemon') files = [daemonLog];
    else if (target === 'tray') files = [trayLog];
    else if (target === 'tunnel') {
      throw new Error('tunnel logs are only used in Linux remote mode.');
    } else if (target && target !== 'all') {
      throw new Error(`Unknown log target "${target}". Use: chrome, daemon, tray, or all.`);
    }
    for (const f of files) {
      if (!fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
    }
    const res = spawnSync('tail', ['-n', '50', '-f', ...files], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }

  throw new Error(`Unsupported platform: ${PLATFORM}`);
}
