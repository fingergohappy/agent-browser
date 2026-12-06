import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const UID = typeof process.getuid === 'function' ? process.getuid() : 1000;
export const PLATFORM = process.platform;
export const IS_MAC = PLATFORM === 'darwin';
export const IS_LINUX = PLATFORM === 'linux';

export const CONFIG_DIR =
  process.env.AGENT_BROWSER_CONFIG_DIR || path.join(HOME, '.config', 'agent-browser');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const TOKEN_FILE = path.join(CONFIG_DIR, 'viewer-token');
export const RPC_TOKEN_FILE = path.join(CONFIG_DIR, 'rpc-token');

export function loadUserConfig(configPath = CONFIG_FILE) {
  try {
    if (!fs.existsSync(configPath)) return {};
    const raw = fs.readFileSync(configPath, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    console.error(`[agent-browser] Warning: failed to parse ${configPath}: ${err.message}`);
    return {};
  }
}

export const USER_CONFIG = loadUserConfig();

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function parsePort(value, fallback) {
  const n = Number(value);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return fallback;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveRuntimeDir() {
  if (process.env.XDG_RUNTIME_DIR) {
    return process.env.XDG_RUNTIME_DIR;
  }
  if (IS_LINUX) {
    const runUser = `/run/user/${UID}`;
    if (fs.existsSync(runUser)) return runUser;
    return path.join(os.tmpdir(), `agent-browser-rt-${UID}`);
  }
  // macOS: keep Unix socket path well below 104-byte sun_path limit.
  const homeRun = path.join(HOME, '.cache', 'agent-browser', 'run');
  if (Buffer.byteLength(path.join(homeRun, 'daemon.sock')) < 96) {
    return homeRun;
  }
  return `/tmp/ab-${UID}`;
}

export const RUNTIME_DIR = resolveRuntimeDir();
export const STATE_DIR = IS_LINUX
  ? path.join(RUNTIME_DIR, 'agent-browser')
  : RUNTIME_DIR;
export const SOCKET_PATH =
  process.env.AGENT_BROWSER_SOCKET ||
  USER_CONFIG.socketPath ||
  path.join(STATE_DIR, 'daemon.sock');
export const LOCK_PATH = path.join(STATE_DIR, 'start.lock');
export const LOCK_DIR = path.join(STATE_DIR, 'start.lock.d');

export const CACHE_DIR = path.join(HOME, '.cache', 'agent-browser');
export const SNAPSHOT_DIR = path.join(CACHE_DIR, 'snapshots');
export const SCREENSHOT_DIR = path.join(CACHE_DIR, 'screenshots');
export const DOWNLOAD_DIR =
  process.env.AGENT_BROWSER_DOWNLOAD_DIR ||
  USER_CONFIG.downloadDir ||
  path.join(CACHE_DIR, 'downloads');
export const UPLOAD_DIR = path.join(CACHE_DIR, 'uploads');

export const PROFILE_DIR =
  process.env.AGENT_BROWSER_PROFILE ||
  USER_CONFIG.profileDir ||
  path.join(HOME, '.mcp-profiles', 'agent');

export const CDP_HOST = String(
  process.env.AGENT_BROWSER_CDP_HOST || USER_CONFIG.cdpHost || '127.0.0.1'
).trim();
export const CDP_PORT = parsePort(
  process.env.AGENT_BROWSER_CDP_PORT ?? USER_CONFIG.cdpPort,
  9222
);
export const CDP_URL = String(
  process.env.AGENT_BROWSER_CDP_URL || USER_CONFIG.cdpUrl || `http://${CDP_HOST}:${CDP_PORT}`
).replace(/\/+$/, '');

// Remote SSH tunnel configuration (e.g. Linux agents driving Chrome running on macOS over ssh -L)
export const TUNNEL_HOST = String(
  process.env.AGENT_BROWSER_TUNNEL_HOST ?? USER_CONFIG.tunnelHost ?? ''
).trim();
export const TUNNEL_REMOTE_PORT = parsePort(
  process.env.AGENT_BROWSER_TUNNEL_REMOTE_PORT ?? USER_CONFIG.tunnelRemotePort,
  CDP_PORT
);
export const TUNNEL_REMOTE_HOST = String(
  process.env.AGENT_BROWSER_TUNNEL_REMOTE_HOST || USER_CONFIG.tunnelRemoteHost || '127.0.0.1'
).trim();
export const TUNNEL_SSH_ARGS = (() => {
  if (process.env.AGENT_BROWSER_SSH_ARGS) {
    return process.env.AGENT_BROWSER_SSH_ARGS.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(USER_CONFIG.sshArgs)) {
    return USER_CONFIG.sshArgs.map(String).filter(Boolean);
  }
  return [];
})();

// Authenticated HTTP JSON-RPC server (host side) & remote HTTP client configuration
export const RPC_ENABLED = parseBool(
  process.env.AGENT_BROWSER_RPC_ENABLED ?? USER_CONFIG.rpcEnabled,
  false
);
export const RPC_PORT = parsePort(
  process.env.AGENT_BROWSER_RPC_PORT ?? USER_CONFIG.rpcPort,
  9230
);
export const RPC_HOST_SPEC =
  process.env.AGENT_BROWSER_RPC_HOST || USER_CONFIG.rpcHosts || 'auto';
export const REMOTE_URL = String(
  process.env.AGENT_BROWSER_REMOTE_URL || USER_CONFIG.remoteUrl || ''
)
  .trim()
  .replace(/\/+$/, '');
export const REMOTE_TOKEN_FILE =
  process.env.AGENT_BROWSER_REMOTE_TOKEN_FILE ||
  USER_CONFIG.remoteTokenFile ||
  RPC_TOKEN_FILE;

export function resolveMode({ envMode, configMode, tunnelHost, remoteUrl } = {}) {
  const raw = String(envMode || configMode || '').trim().toLowerCase();
  if (raw === 'remote' || raw === 'local') return raw;
  return remoteUrl || tunnelHost ? 'remote' : 'local';
}

export function resolveRemoteTransport({
  mode = MODE,
  remoteUrl = REMOTE_URL,
  tunnelHost = TUNNEL_HOST,
} = {}) {
  if (mode !== 'remote') return 'local';
  if (remoteUrl) return 'http';
  if (tunnelHost) return 'ssh';
  return 'ssh';
}

export const MODE = resolveMode({
  envMode: process.env.AGENT_BROWSER_MODE,
  configMode: USER_CONFIG.mode,
  tunnelHost: TUNNEL_HOST,
  remoteUrl: REMOTE_URL,
});
export const IS_REMOTE_MODE = MODE === 'remote';
export const REMOTE_TRANSPORT = resolveRemoteTransport({
  mode: MODE,
  remoteUrl: REMOTE_URL,
  tunnelHost: TUNNEL_HOST,
});
export const IS_HTTP_REMOTE = MODE === 'remote' && Boolean(REMOTE_URL);
export const IS_SSH_REMOTE = MODE === 'remote' && !REMOTE_URL;

// Default to GUI Chrome on macOS (user views & interacts directly on screen),
// and headless=new on Linux servers (can be overridden via config/env).
export function defaultHeadlessForPlatform(platform = PLATFORM) {
  return platform !== 'darwin';
}

export const CHROME_HEADLESS = parseBool(
  process.env.AGENT_BROWSER_HEADLESS ?? USER_CONFIG.headless,
  defaultHeadlessForPlatform(PLATFORM)
);
export const CHROME_WINDOW_SIZE = String(
  process.env.AGENT_BROWSER_WINDOW_SIZE || USER_CONFIG.windowSize || '1440,900'
).trim();
export const CHROME_BIN =
  process.env.AGENT_BROWSER_BIN || USER_CONFIG.chromeBin || '';
export const CHROME_EXTRA_ARGS = (() => {
  if (process.env.AGENT_BROWSER_CHROME_ARGS) {
    return process.env.AGENT_BROWSER_CHROME_ARGS.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(USER_CONFIG.chromeArgs)) {
    return USER_CONFIG.chromeArgs.map(String).filter(Boolean);
  }
  return [];
})();

// Optional CDP web screencast viewer (disabled by default; enable via viewerEnabled: true)
export const VIEWER_ENABLED = parseBool(
  process.env.AGENT_BROWSER_VIEWER_ENABLED ?? USER_CONFIG.viewerEnabled,
  false
);
export const VIEWER_PORT = parsePort(
  process.env.AGENT_BROWSER_VIEWER_PORT ?? USER_CONFIG.viewerPort,
  9223
);
export const VIEWER_HOST_SPEC =
  process.env.AGENT_BROWSER_VIEWER_HOST ?? USER_CONFIG.viewerHosts ?? 'auto';
export const VIEWER_QUALITY = clampInt(
  process.env.AGENT_BROWSER_VIEWER_QUALITY ?? USER_CONFIG.viewerQuality,
  20,
  95,
  75
);

// Linux systemd unit names
export const CHROME_UNIT = 'agent-browser-chrome.service';
export const TUNNEL_UNIT = 'agent-browser-tunnel.service';
export const DAEMON_UNIT = 'agent-browser-daemon.service';
export const TRAY_UNIT = 'agent-browser-tray.service';

// macOS launchd labels & paths
export const CHROME_LABEL = 'com.agent-browser.chrome';
export const DAEMON_LABEL = 'com.agent-browser.daemon';
export const TRAY_LABEL = 'com.agent-browser.tray';
export const LAUNCH_AGENTS_DIR = path.join(HOME, 'Library', 'LaunchAgents');
export const CHROME_PLIST = path.join(LAUNCH_AGENTS_DIR, `${CHROME_LABEL}.plist`);
export const DAEMON_PLIST = path.join(LAUNCH_AGENTS_DIR, `${DAEMON_LABEL}.plist`);
export const TRAY_PLIST = path.join(LAUNCH_AGENTS_DIR, `${TRAY_LABEL}.plist`);
export const MAC_LOG_DIR = path.join(HOME, 'Library', 'Logs', 'agent-browser');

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
    if (IS_HTTP_REMOTE) {
      const shortHost = (os.hostname() || 'remote').split('.')[0];
      return `${shortHost}-pane-${raw}`;
    }
    return `pane-${raw}`;
  }
  return 'default';
}

export function isTailscaleIpv4(address) {
  if (typeof address !== 'string') return false;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  // Tailscale uses CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isPrivateLanIpv4(address) {
  if (typeof address !== 'string') return false;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

export function detectTailscaleIpv4s(ifaces = os.networkInterfaces()) {
  const preferred = [];
  const fallback = [];
  for (const [name, entries] of Object.entries(ifaces || {})) {
    for (const entry of entries || []) {
      const fam = entry.family === 'IPv4' || entry.family === 4;
      if (!fam || entry.internal) continue;
      if (!isTailscaleIpv4(entry.address)) continue;
      if (/^(tailscale|utun|wg)/i.test(name)) {
        preferred.push(entry.address);
      } else {
        fallback.push(entry.address);
      }
    }
  }
  return [...new Set(preferred.length > 0 ? preferred : fallback)];
}

export function detectLanIpv4s(ifaces = os.networkInterfaces()) {
  const result = [];
  for (const [name, entries] of Object.entries(ifaces || {})) {
    if (/^(lo|docker|br-|veth|virbr|utun|tailscale|tun|tap)/i.test(name)) continue;
    for (const entry of entries || []) {
      const fam = entry.family === 'IPv4' || entry.family === 4;
      if (!fam || entry.internal) continue;
      if (isPrivateLanIpv4(entry.address)) {
        result.push(entry.address);
      }
    }
  }
  return [...new Set(result)];
}

export function resolveBindHosts(spec = 'auto', ifaces = os.networkInterfaces()) {
  let rawTokens = [];
  if (Array.isArray(spec)) {
    rawTokens = spec.map((s) => String(s).trim()).filter(Boolean);
  } else if (typeof spec === 'string') {
    rawTokens = spec
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (rawTokens.length === 0) {
    rawTokens = ['auto'];
  }

  const hosts = [];
  for (const tok of rawTokens) {
    const low = tok.toLowerCase();
    if (low === 'auto' || low === 'tailscale') {
      hosts.push('127.0.0.1', ...detectTailscaleIpv4s(ifaces));
    } else if (low === 'lan') {
      hosts.push('127.0.0.1', ...detectTailscaleIpv4s(ifaces), ...detectLanIpv4s(ifaces));
    } else if (low === 'localhost' || low === 'loopback') {
      hosts.push('127.0.0.1');
    } else {
      hosts.push(tok);
    }
  }

  const deduped = [...new Set(hosts)];
  if (deduped.includes('0.0.0.0')) {
    return ['0.0.0.0'];
  }
  return deduped.length > 0 ? deduped : ['127.0.0.1'];
}

export function resolveViewerBindHosts(spec = VIEWER_HOST_SPEC, ifaces = os.networkInterfaces()) {
  return resolveBindHosts(spec, ifaces);
}

export function resolveRpcBindHosts(spec = RPC_HOST_SPEC, ifaces = os.networkInterfaces()) {
  return resolveBindHosts(spec, ifaces);
}

export function generateSecretToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function writeSecretToken(token, tokenFile) {
  const dir = path.dirname(tokenFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {
    // ignore
  }
  return token;
}

function readTokenFile(tokenFile) {
  try {
    if (tokenFile && fs.existsSync(tokenFile)) {
      const content = fs.readFileSync(tokenFile, 'utf8').trim();
      if (content) return content;
    }
  } catch {
    // ignore
  }
  return null;
}

export function getViewerToken({
  envToken = process.env.AGENT_BROWSER_VIEWER_TOKEN,
  userConfig = USER_CONFIG,
  tokenFile = TOKEN_FILE,
} = {}) {
  if (envToken && String(envToken).trim()) {
    return String(envToken).trim();
  }
  if (userConfig?.viewerToken && String(userConfig.viewerToken).trim()) {
    return String(userConfig.viewerToken).trim();
  }
  return readTokenFile(tokenFile);
}

export function generateViewerToken() {
  return generateSecretToken();
}

export function writeViewerToken(token, tokenFile = TOKEN_FILE) {
  return writeSecretToken(token, tokenFile);
}

export function ensureViewerToken(opts = {}) {
  const existing = getViewerToken(opts);
  if (existing) return existing;
  const token = generateSecretToken();
  return writeSecretToken(token, opts.tokenFile || TOKEN_FILE);
}

export function rotateViewerToken(tokenFile = TOKEN_FILE) {
  const token = generateSecretToken();
  return writeSecretToken(token, tokenFile);
}

export function getRpcToken({
  envToken = process.env.AGENT_BROWSER_RPC_TOKEN,
  userConfig = USER_CONFIG,
  tokenFile = RPC_TOKEN_FILE,
} = {}) {
  if (envToken && String(envToken).trim()) {
    return String(envToken).trim();
  }
  if (userConfig?.rpcToken && String(userConfig.rpcToken).trim()) {
    return String(userConfig.rpcToken).trim();
  }
  return readTokenFile(tokenFile);
}

export function ensureRpcToken(opts = {}) {
  const existing = getRpcToken(opts);
  if (existing) return existing;
  const token = generateSecretToken();
  return writeSecretToken(token, opts.tokenFile || RPC_TOKEN_FILE);
}

export function rotateRpcToken(tokenFile = RPC_TOKEN_FILE) {
  const token = generateSecretToken();
  return writeSecretToken(token, tokenFile);
}

export function getRemoteToken({
  envToken = process.env.AGENT_BROWSER_REMOTE_TOKEN,
  rpcEnvToken = process.env.AGENT_BROWSER_RPC_TOKEN,
  userConfig = USER_CONFIG,
  tokenFile = REMOTE_TOKEN_FILE,
} = {}) {
  if (envToken && String(envToken).trim()) {
    return String(envToken).trim();
  }
  if (userConfig?.remoteToken && String(userConfig.remoteToken).trim()) {
    return String(userConfig.remoteToken).trim();
  }
  if (rpcEnvToken && String(rpcEnvToken).trim()) {
    return String(rpcEnvToken).trim();
  }
  if (userConfig?.rpcToken && String(userConfig.rpcToken).trim()) {
    return String(userConfig.rpcToken).trim();
  }
  return readTokenFile(tokenFile);
}

export function buildTunnelSshArgs({
  localHost = CDP_HOST,
  localPort = CDP_PORT,
  remoteHost = TUNNEL_REMOTE_HOST,
  remotePort = TUNNEL_REMOTE_PORT,
  tunnelHost = TUNNEL_HOST,
  extraArgs = TUNNEL_SSH_ARGS,
} = {}) {
  if (!tunnelHost) {
    throw new Error(
      'SSH tunnel host is not configured. Set "tunnelHost" in ~/.config/agent-browser/config.json or AGENT_BROWSER_TUNNEL_HOST.'
    );
  }
  // Always bind local end to loopback unless explicitly configured otherwise
  const bindHost = localHost || '127.0.0.1';
  const targetHost = remoteHost || '127.0.0.1';
  return [
    '-N',
    '-T',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'BatchMode=yes',
    '-L',
    `${bindHost}:${localPort}:${targetHost}:${remotePort}`,
    ...extraArgs,
    tunnelHost,
  ];
}

export function resolveChromeBinary(override = CHROME_BIN, platform = PLATFORM) {
  if (override && fs.existsSync(override)) {
    return override;
  }

  const candidates =
    platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/opt/homebrew/bin/chromium',
          '/usr/local/bin/chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/opt/google/chrome/chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
        ];

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep trying
    }
  }

  // Fallback: search PATH
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names =
    platform === 'darwin'
      ? ['google-chrome', 'chromium']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // keep trying
      }
    }
  }

  return null;
}
