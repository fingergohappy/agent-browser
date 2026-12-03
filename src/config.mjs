import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const UID = typeof process.getuid === 'function' ? process.getuid() : 1000;
export const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${UID}`;
export const STATE_DIR = path.join(RUNTIME_DIR, 'agent-browser');
export const SOCKET_PATH = process.env.AGENT_BROWSER_SOCKET || path.join(STATE_DIR, 'daemon.sock');
export const LOCK_PATH = path.join(STATE_DIR, 'start.lock');

export const CACHE_DIR = path.join(HOME, '.cache', 'agent-browser');
export const SNAPSHOT_DIR = path.join(CACHE_DIR, 'snapshots');
export const SCREENSHOT_DIR = path.join(CACHE_DIR, 'screenshots');

export const PROFILE_DIR = process.env.AGENT_BROWSER_PROFILE || path.join(HOME, '.mcp-profiles', 'agent');
export const CDP_PORT = Number(process.env.AGENT_BROWSER_CDP_PORT || 9222);
export const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

export const CHROME_UNIT = 'agent-browser-chrome.service';
export const DAEMON_UNIT = 'agent-browser-daemon.service';
export const TRAY_UNIT = 'agent-browser-tray.service';

export const DEFAULT_ACTION_TIMEOUT = 15000;
export const DEFAULT_NAV_TIMEOUT = 60000;

export function getSystemdEnv() {
  const env = { ...process.env };
  if (!env.XDG_RUNTIME_DIR) {
    env.XDG_RUNTIME_DIR = `/run/user/${UID}`;
  }
  if (!env.DBUS_SESSION_BUS_ADDRESS) {
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${UID}/bus`;
  }
  return env;
}

export function resolveSessionName(explicit) {
  if (explicit && String(explicit).trim()) {
    return String(explicit).trim();
  }
  if (process.env.AGENT_BROWSER_SESSION && process.env.AGENT_BROWSER_SESSION.trim()) {
    return process.env.AGENT_BROWSER_SESSION.trim();
  }
  if (process.env.TMUX_PANE && process.env.TMUX_PANE.trim()) {
    const raw = process.env.TMUX_PANE.trim().replace(/^%/, '');
    return `pane-${raw}`;
  }
  return 'default';
}
