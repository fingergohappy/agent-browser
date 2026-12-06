import fs from 'node:fs';
import path from 'node:path';
import {
  CDP_HOST,
  CDP_PORT,
  CDP_URL,
  CHROME_HEADLESS,
  CONFIG_FILE,
  IS_HTTP_REMOTE,
  IS_REMOTE_MODE,
  MODE,
  PROFILE_DIR,
  REMOTE_TOKEN_FILE,
  REMOTE_TRANSPORT,
  REMOTE_URL,
  RPC_ENABLED,
  RPC_PORT,
  RPC_TOKEN_FILE,
  SCREENSHOT_DIR,
  SNAPSHOT_DIR,
  SOCKET_PATH,
  TOKEN_FILE,
  TUNNEL_HOST,
  TUNNEL_REMOTE_HOST,
  TUNNEL_REMOTE_PORT,
  VIEWER_ENABLED,
  VIEWER_PORT,
  ensureRpcToken,
  ensureViewerToken,
  getRemoteToken,
  getRpcToken,
  getViewerToken,
  loadUserConfig,
  normalizeRemotes,
  resolveRemoteTarget,
  resolveRpcBindHosts,
  resolveSessionName,
  resolveViewerBindHosts,
  rotateRpcToken,
  rotateViewerToken,
  saveUserConfig,
} from './config.mjs';
import {
  followLogs,
  getHealth,
  getLocalHealth,
  getServiceStates,
  isAnyServiceActive,
  isCdpReady,
  notify,
  probeRemoteHealth,
  requestRemoteHttp,
  restartDaemon,
  restartTunnel,
  sendCommand,
  startChrome,
  startService,
  stopServices,
} from './client.mjs';

const MAX_REMOTE_UPLOAD_BYTES = 45 * 1024 * 1024; // 45 MiB raw (~60 MiB base64)

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function guessMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.svg': return 'image/svg+xml';
    case '.pdf': return 'application/pdf';
    case '.txt':
    case '.log':
    case '.md': return 'text/plain; charset=utf-8';
    case '.csv': return 'text/csv; charset=utf-8';
    case '.json': return 'application/json';
    case '.html':
    case '.htm': return 'text/html; charset=utf-8';
    case '.xml': return 'application/xml';
    case '.zip': return 'application/zip';
    default: return 'application/octet-stream';
  }
}

const VALUE_FLAGS = new Set([
  '--session',
  '-s',
  '--remote',
  '-r',
  '--tab',
  '--timeout',
  '--wait',
  '--depth',
  '--out',
  '--max-chars',
  '--context',
  '--max',
  '--target',
  '--button',
  '--delay',
  '--amount',
  '--state',
  '--text',
  '--url',
  '--file',
  '--limit',
  '--level',
]);

const BOOL_FLAGS = new Set([
  '--json',
  '--no-auto-start',
  '--notify',
  '--focus',
  '--mine',
  '--regex',
  '--full-page',
  '--dblclick',
  '--force',
  '--clear',
  '--failed',
  '--token',
  '--rotate-token',
  '--print-url',
  '--help',
  '-h',
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (VALUE_FLAGS.has(tok)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Flag ${tok} requires a value.`);
      }
      const key = tok === '-s' ? 'session' : tok === '-r' ? 'remote' : tok.replace(/^--/, '');
      flags[key] = next;
      i += 2;
      continue;
    }
    if (tok.startsWith('--') && tok.includes('=')) {
      const idx = tok.indexOf('=');
      const name = tok.slice(0, idx);
      const val = tok.slice(idx + 1);
      if (VALUE_FLAGS.has(name)) {
        flags[name.slice(2)] = val;
        i += 1;
        continue;
      }
    }
    if (BOOL_FLAGS.has(tok)) {
      const key = tok === '-h' ? 'help' : tok.replace(/^--/, '');
      flags[key] = true;
      i += 1;
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') {
      throw new Error(`Unknown flag: ${tok}`);
    }
    positional.push(tok);
    i += 1;
  }
  return { flags, positional };
}

function printHelp() {
  console.log(`agent-browser — shared persistent Chrome + lightweight Playwright CDP daemon

Usage:
  agent-browser [global-flags] <command> [args...]

Global flags:
  --remote, -r <name>    Target remote host from config.json "remotes" (or "local" / http URL)
  --session, -s <name>   Session name (default: $AGENT_BROWSER_SESSION > $TMUX_PANE > default)
  --tab <tabId>          Target a specific tab ID (e.g. t1) without changing session binding
  --timeout <ms>         Override action/navigation timeout
  --json                 Print raw JSON output
  --no-auto-start        Do not auto-start systemd service if stopped
  --notify               Send desktop notification on service actions

Service commands (managed via systemd --user on Linux, launchd on macOS):
  start                  Start Chrome + Daemon (or Tunnel + Daemon in remote mode)
  stop                   Stop Daemon + Chrome (or Daemon + Tunnel in remote mode)
  restart                Restart services
  restart-daemon         Restart Daemon only (preserves Chrome & login state)
  restart-tunnel         Restart SSH tunnel only (remote mode on Linux)
  chrome                 Start local Chrome only (local mode)
  toggle                 Toggle service on/off (with desktop notification)
  status                 Show mode, Chrome/Tunnel, Daemon, RPC, Viewer, CDP, and tab status
  remotes                List and probe all configured browser remotes plus local mode
  use <name|local>       Switch default target in config.json (named remote or "local")
  rpc [--token] [--rotate-token]
                         Show HTTP JSON-RPC server URLs / auth token / rotate token
  viewer [--print-url] [--token] [--rotate-token]
                         Show optional remote viewer URLs / auth token / rotate token
  logs [chrome|tunnel|daemon|tray]  Follow service logs

Tab & session commands:
  tabs [--mine]          List open tabs and session owners (--mine: only current session's tabs)
  new-tab [url]          Open a new tab and bind current session to it (keeps prior owned tabs)
  select <tabId> [--focus]   Bind current session to an existing tab
  focus                  Bring current session's tab to front
  close [tabId]          Close current session's tab (or specified tab)

Navigation & inspection:
  open <url> [--wait load|domcontentloaded|networkidle|commit]
  back | forward | reload | url | title
  snapshot [--depth N] [--out FILE] [--max-chars N]
  find <query> [--regex] [--context N] [--max N]
  text [target]
  screenshot [outPath] [--full-page] [--target REF_OR_SEL]

Interaction (target accepts ref like e12, ref=e12, or any CSS/Playwright selector):
  click <target> [--button left|right|middle] [--dblclick] [--force]
  fill <target> <value>
  type <target> <text> [--delay ms]
  press <key> [--target REF_OR_SEL]
  hover <target>
  check <target> | uncheck <target>
  select-option <target> <value...>
  upload <target> <filePath...>
  scroll <up|down|left|right|top|bottom> [--amount px] [--target REF_OR_SEL]
  wait <target-or-ms> [--text STR] [--url PATTERN] [--state visible|hidden|attached|detached]

Diagnostics:
  eval <jsExpression | -> [--file PATH]
  console [--level all|warning|error] [--limit N] [--clear]
  network [--failed] [--limit N] [--clear]`);
}

function output(flags, data, formatter) {
  if (flags.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    formatter(data);
  }
}

async function cmdRemotes(flags) {
  const userCfg = loadUserConfig(CONFIG_FILE);
  const remotes = normalizeRemotes(userCfg);
  const legacyUrl = String(userCfg?.remoteUrl || '').trim().replace(/\/+$/, '');

  let activeDefault = null;
  try {
    const resolved = resolveRemoteTarget({ envRemote: '', envRemoteUrl: '', envMode: '', userConfig: userCfg });
    activeDefault = resolved.isHttpRemote ? resolved.remoteName || '(default)' : 'local';
  } catch {
    activeDefault = null;
  }

  const entries = Object.values(remotes);
  if (legacyUrl && !entries.some((e) => e.url === legacyUrl)) {
    entries.unshift({
      name: 'default',
      url: legacyUrl,
      tokenFile: userCfg?.remoteTokenFile ? String(userCfg.remoteTokenFile) : REMOTE_TOKEN_FILE,
      token: userCfg?.remoteToken || null,
      description: 'legacy remoteUrl',
      legacy: true,
    });
  }

  const [probedRemotes, localHealth, localCdp] = await Promise.all([
    Promise.all(
      entries.map(async (entry) => {
        const probe = await probeRemoteHealth(entry, 2000);
        return {
          name: entry.name,
          url: entry.url,
          tokenFile: entry.tokenFile,
          description: entry.description || '',
          isDefault: Boolean(activeDefault === entry.name || (entry.legacy && activeDefault === '(default)')),
          reachable: probe.ok,
          connected: Boolean(probe.health?.connected),
          hostname: probe.health?.hostname || null,
          tabsCount: probe.health?.tabsCount ?? null,
          sessionsCount: probe.health?.sessionsCount ?? null,
          error: probe.error,
        };
      })
    ),
    getLocalHealth(600),
    isCdpReady(600),
  ]);

  const localInfo = {
    name: 'local',
    mode: CHROME_HEADLESS ? 'headless=new' : 'gui',
    isDefault: activeDefault === 'local',
    reachable: Boolean(localHealth && localHealth.ok),
    cdpReady: Boolean(localCdp),
    tabsCount: localHealth?.tabsCount ?? null,
  };

  const data = {
    ok: true,
    configFile: CONFIG_FILE,
    defaultTarget: activeDefault,
    remotes: probedRemotes,
    local: localInfo,
  };

  return output(flags, data, () => {
    if (!probedRemotes.length) {
      console.log('(no named remotes configured in config.json)');
    } else {
      for (const r of probedRemotes) {
        const mark = r.isDefault ? '*' : ' ';
        const desc = r.description ? ` (${r.description})` : '';
        if (r.reachable) {
          const host = r.hostname ? `${r.hostname}, ` : '';
          console.log(
            `${mark} ${r.name}	${r.url}	reachable (${host}tabs: ${r.tabsCount}, CDP: ${r.connected ? 'ready' : 'disconnected'})${desc}`
          );
        } else {
          console.log(`${mark} ${r.name}	${r.url}	unreachable (${r.error || 'no response'})${desc}`);
        }
      }
    }
    const lMark = localInfo.isDefault ? '*' : ' ';
    const lState = localInfo.reachable
      ? `running (tabs: ${localInfo.tabsCount})`
      : localInfo.cdpReady
        ? 'cdp ready (daemon stopped)'
        : 'stopped (start with: agent-browser --remote local start)';
    console.log(`${lMark} local	${localInfo.mode}	${lState}`);
  });
}

async function cmdUse(name, flags) {
  if (!name) {
    throw new Error('Usage: agent-browser use <remoteName|local>');
  }
  const targetName = String(name).trim();
  const userCfg = loadUserConfig(CONFIG_FILE);
  const remotes = normalizeRemotes(userCfg);
  const nextCfg = { ...userCfg };

  if (targetName.toLowerCase() === 'local') {
    nextCfg.mode = 'local';
    saveUserConfig(nextCfg, CONFIG_FILE);
    return output(
      flags,
      { ok: true, mode: 'local', defaultTarget: 'local', configFile: CONFIG_FILE },
      () => console.log(`Default target switched to local (${CHROME_HEADLESS ? 'headless=new' : 'gui'}) in ${CONFIG_FILE}`)
    );
  }

  if (!remotes[targetName]) {
    const available = [...Object.keys(remotes), 'local'].join(', ');
    throw new Error(`Unknown remote "${targetName}". Available: ${available}`);
  }

  nextCfg.mode = 'remote';
  nextCfg.defaultRemote = targetName;
  nextCfg.remoteUrl = remotes[targetName].url;
  saveUserConfig(nextCfg, CONFIG_FILE);
  return output(
    flags,
    {
      ok: true,
      mode: 'remote',
      defaultRemote: targetName,
      remoteUrl: remotes[targetName].url,
      configFile: CONFIG_FILE,
    },
    () => console.log(`Default target switched to ${targetName} (${remotes[targetName].url}) in ${CONFIG_FILE}`)
  );
}

async function cmdStatus(flags, target) {
  if (target.isHttpRemote) {
    let health = null;
    let healthError = null;
    try {
      health = await requestRemoteHttp('GET', '/health', null, 2500, {
        baseUrl: target.remoteUrl,
        token: target.remoteToken,
        tokenFile: target.remoteTokenFile,
      });
    } catch (err) {
      healthError = err?.message || String(err);
    }
    const tokenConfigured = Boolean(target.remoteToken);
    const info = {
      ok: true,
      manager: 'none (remote-http)',
      mode: target.mode,
      transport: target.transport,
      configFile: CONFIG_FILE,
      remoteName: target.remoteName,
      remoteUrl: target.remoteUrl,
      remoteTokenFile: target.remoteTokenFile,
      remotes: Object.keys(target.remotes || {}),
      tokenConfigured,
      reachable: Boolean(health && health.ok),
      error: healthError,
      daemon: health || null,
      viewer: health?.viewer || { enabled: false },
    };

    return output(flags, info, () => {
      const nameTag = target.remoteName ? ` [${target.remoteName}]` : '';
      console.log(`mode:    remote-http${nameTag} (${target.remoteUrl})`);
      console.log(`auth:    ${tokenConfigured ? `token configured (${target.remoteTokenFile})` : `NOT configured (${target.remoteTokenFile})`}`);
      if (health && health.ok) {
        const hostTag = health.hostname ? ` on ${health.hostname}` : '';
        console.log(
          `Daemon:  reachable${hostTag} (pid ${health.pid}, tabs: ${health.tabsCount}, sessions: ${health.sessionsCount}, uptime: ${health.uptimeSec}s)`
        );
        console.log(`CDP:     ${health.connected ? 'ready' : 'disconnected'} (remote: ${health.cdpUrl})`);
        if (health.viewer?.enabled) {
          console.log(`Viewer:  listening (${health.viewer.clientsCount} clients) — ${(health.viewer.urls || []).join(', ')}`);
        } else {
          console.log('Viewer:  disabled (optional)');
        }
      } else {
        console.log(`Daemon:  unreachable (${healthError || 'no response'})`);
      }
      if (info.remotes.length > 0) {
        const listed = info.remotes.map((r) => (r === target.remoteName ? `${r}*` : r));
        listed.push('local');
        console.log(`remotes: ${listed.join(', ')} (run "agent-browser remotes" to probe all)`);
      }
    });
  }

  const states = getServiceStates(target);
  const cdp = await isCdpReady(800);
  const health = await getHealth(800, target);

  const info = {
    ok: true,
    manager: states.manager,
    mode: target.mode,
    transport: target.transport,
    headless: CHROME_HEADLESS,
    profile: PROFILE_DIR,
    configFile: CONFIG_FILE,
    cdpUrl: CDP_URL,
    tunnel: target.isRemoteMode
      ? {
          host: TUNNEL_HOST || null,
          forward: TUNNEL_HOST
            ? `${CDP_HOST}:${CDP_PORT} -> ${TUNNEL_HOST} (${TUNNEL_REMOTE_HOST}:${TUNNEL_REMOTE_PORT})`
            : null,
          state: states.tunnel,
        }
      : null,
    socket: SOCKET_PATH,
    units: {
      chrome: states.chrome,
      tunnel: states.tunnel,
      daemon: states.daemon,
      tray: states.tray,
    },
    cdpReady: Boolean(cdp),
    browser: cdp?.Browser || null,
    daemon: health || null,
    rpc: health?.rpc || {
      enabled: RPC_ENABLED,
      port: RPC_PORT,
      hosts: resolveRpcBindHosts(),
      tokenFile: RPC_TOKEN_FILE,
    },
    viewer: health?.viewer || {
      enabled: VIEWER_ENABLED,
      port: VIEWER_PORT,
      hosts: resolveViewerBindHosts(),
      tokenFile: TOKEN_FILE,
    },
  };

  output(flags, info, () => {
    const modeDesc = target.isRemoteMode
      ? `remote (${TUNNEL_HOST ? `ssh -> ${TUNNEL_HOST}:${TUNNEL_REMOTE_PORT}` : CDP_URL})`
      : `local (${CHROME_HEADLESS ? 'headless=new' : 'gui'})`;
    console.log(`manager: ${info.manager} | mode: ${modeDesc}`);
    if (!target.isRemoteMode) {
      console.log(`profile: ${info.profile}`);
    }
    console.log(`CDP:     ${info.cdpUrl} (${info.cdpReady ? `ready - ${info.browser}` : 'not ready'})`);
    console.log(`socket:  ${info.socket}`);
    if (target.isRemoteMode) {
      console.log(`Tunnel:  ${states.tunnel}${info.tunnel?.forward ? ` (${info.tunnel.forward})` : ''}`);
      console.log(`Chrome:  ${states.chrome}`);
    } else {
      console.log(`Chrome:  ${states.chrome}`);
    }
    console.log(
      `Daemon:  ${states.daemon}` +
        (health ? ` (pid ${health.pid}, tabs: ${health.tabsCount}, sessions: ${health.sessionsCount})` : '')
    );
    if (info.rpc?.enabled) {
      const rUrls = info.rpc.urls || (info.rpc.hosts || []).map((h) => `http://${h}:${info.rpc.port}`);
      const rLive = health?.rpc?.enabled
        ? `listening (requests: ${health.rpc.requestsCount ?? 0}, recent clients: ${health.rpc.recentClientsCount ?? 0})`
        : 'configured (daemon stopped)';
      console.log(`RPC:     ${rLive} — ${rUrls.join(', ')}`);
    } else {
      console.log('RPC:     disabled');
    }
    if (info.viewer?.enabled) {
      const urls = info.viewer.urls || (info.viewer.hosts || []).map((h) => `http://${h}:${info.viewer.port}/`);
      const live = health?.viewer?.enabled ? `listening (${health.viewer.clientsCount} clients)` : 'configured (daemon stopped)';
      console.log(`Viewer:  ${live} — ${urls.join(', ')}`);
      console.log(`Token:   ${TOKEN_FILE} (run "agent-browser viewer --print-url" for login URL)`);
    } else {
      console.log('Viewer:  disabled (optional)');
    }
    console.log(`Tray:    ${states.tray}`);
  });
}

async function cmdRpc(flags) {
  if (flags['rotate-token']) {
    const newToken = rotateRpcToken();
    const out = {
      ok: true,
      rotated: true,
      tokenFile: RPC_TOKEN_FILE,
      ...(flags.token ? { token: newToken } : {}),
    };
    return output(flags, out, () => {
      console.log(`Rotated RPC token at ${RPC_TOKEN_FILE}`);
      if (flags.token) console.log(newToken);
      console.log('Run "agent-browser restart-daemon" and copy the new token to remote clients.');
    });
  }

  const health = await getHealth(1000);
  const token = flags.token ? ensureRpcToken() : getRpcToken();
  const hosts = health?.rpc?.hosts || resolveRpcBindHosts();
  const port = health?.rpc?.port || RPC_PORT;
  const urls = health?.rpc?.urls || hosts.map((h) => `http://${h}:${port}`);
  const preferredUrl = urls.find((u) => !u.includes('127.0.0.1') && !u.includes('::1')) || urls[0] || `http://127.0.0.1:${port}`;

  if (flags.token && !flags.json) {
    console.log(token);
    return;
  }

  const data = {
    ok: true,
    enabled: RPC_ENABLED,
    running: Boolean(health?.rpc?.enabled),
    port,
    hosts,
    urls,
    preferredUrl,
    tokenFile: RPC_TOKEN_FILE,
    tokenConfigured: Boolean(token),
    requestsCount: health?.rpc?.requestsCount ?? 0,
    recentClientsCount: health?.rpc?.recentClientsCount ?? 0,
    lastRemoteIp: health?.rpc?.lastRemoteIp ?? null,
    lastRequestAt: health?.rpc?.lastRequestAt ?? null,
    ...(flags.token ? { token } : {}),
  };

  output(flags, data, () => {
    console.log(`RPC:       ${data.running ? 'listening' : 'not running'} (enabled=${data.enabled})`);
    for (const u of urls) {
      console.log(`URL:       ${u}`);
    }
    console.log(`Token:     ${RPC_TOKEN_FILE}${data.tokenConfigured ? '' : ' (will be generated on start)'}`);
    if (data.running) {
      console.log(
        `Activity:  requests=${data.requestsCount}, recentClients=${data.recentClientsCount}` +
          (data.lastRemoteIp ? `, lastIp=${data.lastRemoteIp}` : '')
      );
    }
  });
}

async function cmdViewer(flags) {
  if (flags['rotate-token']) {
    const newToken = rotateViewerToken();
    const out = {
      ok: true,
      rotated: true,
      tokenFile: TOKEN_FILE,
      ...(flags.token ? { token: newToken } : {}),
    };
    return output(flags, out, () => {
      console.log(`Rotated viewer token at ${TOKEN_FILE}`);
      if (flags.token) console.log(newToken);
      console.log('Run "agent-browser restart-daemon" for the running viewer to pick up the new token.');
    });
  }

  const health = await getHealth(800);
  const token = flags['print-url'] || flags.token ? ensureViewerToken() : getViewerToken();
  const hosts = health?.viewer?.hosts || resolveViewerBindHosts();
  const port = health?.viewer?.port || VIEWER_PORT;
  const urls = hosts.map((h) => `http://${h}:${port}/`);
  const preferredHost = hosts.find((h) => h !== '127.0.0.1' && h !== '::1') || hosts[0] || '127.0.0.1';
  const magicUrl = token ? `http://${preferredHost}:${port}/?token=${encodeURIComponent(token)}` : null;

  if (flags.token && !flags.json) {
    console.log(token);
    return;
  }
  if (flags['print-url'] && !flags.json) {
    console.log(magicUrl);
    return;
  }

  const data = {
    ok: true,
    enabled: VIEWER_ENABLED,
    running: Boolean(health?.viewer?.enabled),
    port,
    hosts,
    urls,
    tokenFile: TOKEN_FILE,
    tokenConfigured: Boolean(token),
    ...(flags.token ? { token } : {}),
    ...(flags['print-url'] ? { magicUrl } : {}),
  };

  output(flags, data, () => {
    console.log(`Viewer:  ${data.running ? 'running' : 'not running'} (enabled=${data.enabled})`);
    for (const u of urls) {
      console.log(`URL:     ${u}`);
    }
    console.log(`Token:   ${TOKEN_FILE}${data.tokenConfigured ? '' : ' (will be generated on start)'}`);
    console.log('Tip:     run "agent-browser viewer --print-url" to print a one-click login URL.');
  });
}

async function cmdStart(flags, target) {
  const health = await startService(target);
  if (flags.notify) {
    notify('Agent Browser 已启动', `Chrome + Daemon 就绪（当前 ${health.tabsCount} 个标签页）`);
  }
  output(flags, { ok: true, action: 'start', health }, () => {
    const vUrls = health?.viewer?.urls?.length ? `, viewer: ${health.viewer.urls.join(', ')}` : '';
    console.log(`Agent Browser 已启动 (daemon pid ${health.pid}, tabs: ${health.tabsCount}${vUrls})`);
  });
}

async function cmdStop(flags, target) {
  try {
    await stopServices(target);
  } catch (err) {
    if (flags.notify) notify('Agent Browser 停止失败', err.message, 'critical');
    throw err;
  }
  if (flags.notify) {
    notify('Agent Browser 已停止', 'Chrome 与 Daemon 均已关闭');
  }
  output(flags, { ok: true, action: 'stop' }, () => {
    console.log('Agent Browser 已停止');
  });
}

async function cmdRestart(flags, target) {
  await cmdStop({ ...flags, notify: false, json: false }, target);
  const health = await startService(target);
  if (flags.notify) {
    notify('Agent Browser 已重启', `Chrome + Daemon 就绪（${health.tabsCount} 个标签页）`);
  }
  output(flags, { ok: true, action: 'restart', health }, () => {
    const vUrls = health?.viewer?.urls?.length ? `, viewer: ${health.viewer.urls.join(', ')}` : '';
    console.log(`Agent Browser 已重启 (daemon pid ${health.pid}, tabs: ${health.tabsCount}${vUrls})`);
  });
}

async function cmdRestartDaemon(flags, target) {
  let health;
  try {
    health = await restartDaemon(target);
  } catch (err) {
    if (flags.notify) notify('Daemon 重启失败', err.message, 'critical');
    throw err;
  }
  if (flags.notify) {
    notify('Daemon 已重启', `Chrome 登录态已保留（当前 ${health.tabsCount} 个标签页）`);
  }
  output(flags, { ok: true, action: 'restart-daemon', health }, () => {
    console.log(`Daemon 已重启 (pid ${health.pid}, Chrome 登录态保留, tabs: ${health.tabsCount})`);
  });
}

async function cmdRestartTunnel(flags, target) {
  const cdp = await restartTunnel(target);
  output(flags, { ok: true, action: 'restart-tunnel', cdpUrl: CDP_URL, browser: cdp.Browser }, () => {
    console.log(`SSH 隧道已重启 (CDP ready: ${CDP_URL} - ${cdp.Browser})`);
  });
}

async function cmdChromeOnly(flags, target) {
  try {
    await startChrome(target);
  } catch (err) {
    if (flags.notify) notify('Chrome 启动失败', err.message, 'critical');
    throw err;
  }
  if (flags.notify) {
    notify('Agent Chrome 已启动', '仅启动浏览器，Daemon 未启动');
  }
  output(flags, { ok: true, action: 'chrome', cdpUrl: CDP_URL }, () => {
    console.log(`Agent Chrome 已启动 (CDP: ${CDP_URL})`);
  });
}

async function cmdToggle(flags, target) {
  if (isAnyServiceActive(target)) {
    await cmdStop({ ...flags, notify: true }, target);
  } else {
    await cmdStart({ ...flags, notify: true }, target);
  }
}

function cmdLogs(logTarget, target) {
  followLogs(logTarget, target);
}

export async function run(argv) {
  const { flags, positional } = parseArgs(argv);
  const cmd = positional[0];
  const rest = positional.slice(1);

  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === 'remotes') {
    return await cmdRemotes(flags);
  }
  if (cmd === 'use') {
    return await cmdUse(rest[0], flags);
  }

  const target = resolveRemoteTarget({ remoteName: flags.remote });

  // Service commands
  switch (cmd) {
    case 'status':
      return await cmdStatus(flags, target);
    case 'rpc':
      return await cmdRpc(flags);
    case 'viewer':
      return await cmdViewer(flags);
    case 'start':
      return await cmdStart(flags, target);
    case 'stop':
      return await cmdStop(flags, target);
    case 'restart':
      return await cmdRestart(flags, target);
    case 'restart-daemon':
      return await cmdRestartDaemon(flags, target);
    case 'restart-tunnel':
      return await cmdRestartTunnel(flags, target);
    case 'chrome':
      return await cmdChromeOnly(flags, target);
    case 'toggle':
      return await cmdToggle(flags, target);
    case 'logs':
    case 'log':
      return cmdLogs(rest[0], target);
  }

  const session = resolveSessionName(flags.session, { isHttpRemote: target.isHttpRemote });
  const common = {
    session,
    tab: flags.tab,
    timeout: flags.timeout ? Number(flags.timeout) : undefined,
    autoStart: !flags['no-auto-start'],
    target,
  };

  switch (cmd) {
    case 'tabs': {
      const data = await sendCommand('tabs', {
        ...common,
        args: { mine: Boolean(flags.mine) },
      });
      return output(flags, data, (d) => {
        if (!d.tabs.length) {
          console.log(flags.mine ? '(no tabs owned by current session)' : '(no open tabs)');
          return;
        }
        const ownedSet = new Set(d.ownedTabs || []);
        for (const t of d.tabs) {
          const mark = t.tabId === d.currentTab ? '*' : ownedSet.has(t.tabId) ? '+' : ' ';
          const owners = t.owners.length ? `[${t.owners.join(',')}]` : '[-]';
          console.log(`${mark} ${t.tabId}\t${owners}\t${t.url}\t${t.title}`);
        }
      });
    }

    case 'new-tab': {
      const data = await sendCommand('new-tab', {
        ...common,
        args: { url: rest[0], wait: flags.wait },
      });
      return output(flags, data, (d) => {
        console.log(`${d.tabId} (${d.session}) -> ${d.url}${d.title ? ` — ${d.title}` : ''}`);
      });
    }

    case 'select': {
      if (!rest[0]) throw new Error('Usage: agent-browser select <tabId> [--focus]');
      const data = await sendCommand('select', {
        ...common,
        args: { targetTabId: rest[0], focus: Boolean(flags.focus) },
      });
      return output(flags, data, (d) => {
        console.log(`session ${d.session} -> ${d.tabId} (${d.url})`);
      });
    }

    case 'focus': {
      const data = await sendCommand('focus', common);
      return output(flags, data, (d) => {
        console.log(`focused ${d.tabId} (${d.url})`);
      });
    }

    case 'close': {
      const data = await sendCommand('close', {
        ...common,
        args: { targetTabId: rest[0] },
      });
      return output(flags, data, (d) => {
        console.log(d.closed ? `closed ${d.closed}${d.url ? ` (${d.url})` : ''}` : d.message);
      });
    }

    case 'open': {
      if (!rest[0]) throw new Error('Usage: agent-browser open <url>');
      const data = await sendCommand('open', {
        ...common,
        args: { url: rest[0], wait: flags.wait },
      });
      return output(flags, data, (d) => {
        console.log(`${d.tabId} (${d.session}) -> ${d.url}${d.title ? ` — ${d.title}` : ''}`);
      });
    }

    case 'back':
    case 'forward':
    case 'reload': {
      const data = await sendCommand(cmd, { ...common, args: { wait: flags.wait } });
      return output(flags, data, (d) => {
        console.log(`${d.tabId} -> ${d.url}${d.title ? ` — ${d.title}` : ''}`);
      });
    }

    case 'url': {
      const data = await sendCommand('url', common);
      return output(flags, data, (d) => console.log(d.url));
    }

    case 'title': {
      const data = await sendCommand('title', common);
      return output(flags, data, (d) => console.log(d.title));
    }

    case 'snapshot': {
      const maxChars = Number(flags['max-chars'] !== undefined ? flags['max-chars'] : 30000);
      let data = await sendCommand('snapshot', {
        ...common,
        args: target.isHttpRemote
          ? {
              depth: flags.depth !== undefined ? Number(flags.depth) : undefined,
              inline: true,
            }
          : {
              depth: flags.depth !== undefined ? Number(flags.depth) : undefined,
              out: flags.out,
              maxChars,
            },
      });

      if (target.isHttpRemote && typeof data.snapshot === 'string') {
        const snap = data.snapshot;
        if (flags.out) {
          const outPath = path.resolve(flags.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, snap, 'utf8');
          data = {
            ok: true,
            session: data.session,
            tabId: data.tabId,
            url: data.url,
            title: data.title,
            file: outPath,
            totalChars: snap.length,
            truncated: false,
          };
        } else if (snap.length > maxChars) {
          fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
          const file = path.join(SNAPSHOT_DIR, `${data.tabId}-${timestampSlug()}.yaml`);
          fs.writeFileSync(file, snap, 'utf8');
          data = {
            ok: true,
            session: data.session,
            tabId: data.tabId,
            url: data.url,
            title: data.title,
            truncated: true,
            file,
            totalChars: snap.length,
            snapshot: snap.slice(0, maxChars),
          };
        }
      }

      return output(flags, data, (d) => {
        console.log(`# ${d.tabId} | ${d.url}${d.title ? ` | ${d.title}` : ''}`);
        if (d.file && !d.snapshot) {
          console.log(`Saved snapshot (${d.totalChars} chars) to ${d.file}`);
          return;
        }
        console.log(d.snapshot);
        if (d.truncated) {
          console.log(`\n[truncated at ${d.snapshot.length}/${d.totalChars} chars; full snapshot saved to ${d.file}]`);
        }
      });
    }

    case 'find': {
      if (!rest[0]) throw new Error('Usage: agent-browser find <query> [--regex] [--context N] [--max N]');
      const data = await sendCommand('find', {
        ...common,
        args: {
          query: rest.join(' '),
          regex: Boolean(flags.regex),
          context: flags.context !== undefined ? Number(flags.context) : undefined,
          max: flags.max !== undefined ? Number(flags.max) : undefined,
        },
      });
      return output(flags, data, (d) => {
        console.log(`# ${d.tabId} | ${d.url} | matches: ${d.shownMatches}/${d.totalMatches}`);
        if (!d.matches.length) {
          console.log('(no matches)');
          return;
        }
        console.log(d.matches.join('\n---\n'));
      });
    }

    case 'text': {
      const data = await sendCommand('text', { ...common, args: { target: rest[0] } });
      return output(flags, data, (d) => console.log(d.text));
    }

    case 'screenshot': {
      const requestedOut = rest[0] || flags.out;
      if (target.isHttpRemote) {
        const isJpeg = /\.(jpe?g)$/i.test(requestedOut || '');
        const imgType = isJpeg ? 'jpeg' : 'png';
        const raw = await sendCommand('screenshot', {
          ...common,
          args: {
            fullPage: Boolean(flags['full-page']),
            target: flags.target,
            returnBase64: true,
            type: imgType,
          },
        });
        if (!raw.dataBase64) {
          throw new Error('Remote daemon did not return screenshot image data.');
        }
        const ext = imgType === 'jpeg' ? 'jpg' : 'png';
        const outPath = requestedOut
          ? path.resolve(requestedOut)
          : path.join(SCREENSHOT_DIR, `${raw.tabId}-${timestampSlug()}.${ext}`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(raw.dataBase64, 'base64'));
        const cleaned = {
          ok: true,
          session: raw.session,
          tabId: raw.tabId,
          url: raw.url,
          path: outPath,
        };
        return output(flags, cleaned, (d) => console.log(d.path));
      }

      const data = await sendCommand('screenshot', {
        ...common,
        args: {
          out: requestedOut,
          fullPage: Boolean(flags['full-page']),
          target: flags.target,
        },
      });
      return output(flags, data, (d) => console.log(d.path));
    }

    case 'click': {
      if (!rest[0]) throw new Error('Usage: agent-browser click <target>');
      const data = await sendCommand('click', {
        ...common,
        args: {
          target: rest[0],
          button: flags.button,
          dblclick: Boolean(flags.dblclick),
          force: Boolean(flags.force),
        },
      });
      return output(flags, data, (d) => console.log(`clicked ${rest[0]} (${d.tabId}: ${d.url})`));
    }

    case 'fill': {
      if (rest.length < 2) throw new Error('Usage: agent-browser fill <target> <value>');
      const data = await sendCommand('fill', {
        ...common,
        args: { target: rest[0], value: rest.slice(1).join(' ') },
      });
      return output(flags, data, (d) => console.log(`filled ${rest[0]} (${d.tabId})`));
    }

    case 'type': {
      if (rest.length < 2) throw new Error('Usage: agent-browser type <target> <text>');
      const data = await sendCommand('type', {
        ...common,
        args: {
          target: rest[0],
          text: rest.slice(1).join(' '),
          delay: flags.delay !== undefined ? Number(flags.delay) : undefined,
        },
      });
      return output(flags, data, (d) => console.log(`typed into ${rest[0]} (${d.tabId})`));
    }

    case 'press': {
      if (!rest[0]) throw new Error('Usage: agent-browser press <key> [--target REF_OR_SEL]');
      const data = await sendCommand('press', {
        ...common,
        args: { key: rest[0], target: flags.target },
      });
      return output(flags, data, (d) => console.log(`pressed ${rest[0]} (${d.tabId})`));
    }

    case 'hover':
    case 'check':
    case 'uncheck': {
      if (!rest[0]) throw new Error(`Usage: agent-browser ${cmd} <target>`);
      const data = await sendCommand(cmd, { ...common, args: { target: rest[0] } });
      return output(flags, data, (d) => console.log(`${cmd} ${rest[0]} (${d.tabId})`));
    }

    case 'select-option': {
      if (rest.length < 2) throw new Error('Usage: agent-browser select-option <target> <value...>');
      const data = await sendCommand('select-option', {
        ...common,
        args: { target: rest[0], values: rest.slice(1) },
      });
      return output(flags, data, (d) => console.log(`selected ${JSON.stringify(d.selected)} (${d.tabId})`));
    }

    case 'upload': {
      if (rest.length < 2) throw new Error('Usage: agent-browser upload <target> <filePath...>');
      if (target.isHttpRemote) {
        let totalBytes = 0;
        const filePayloads = rest.slice(1).map((f) => {
          const abs = path.resolve(f);
          const buf = fs.readFileSync(abs);
          totalBytes += buf.length;
          if (totalBytes > MAX_REMOTE_UPLOAD_BYTES) {
            throw new Error(
              `Upload payload exceeds ${Math.round(MAX_REMOTE_UPLOAD_BYTES / (1024 * 1024))} MiB limit.`
            );
          }
          return {
            name: path.basename(abs),
            mimeType: guessMimeType(abs),
            dataBase64: buf.toString('base64'),
          };
        });
        const data = await sendCommand('upload', {
          ...common,
          args: { target: rest[0], filePayloads },
        });
        return output(flags, data, (d) => console.log(`uploaded ${d.files.join(', ')} (${d.tabId})`));
      }
      const data = await sendCommand('upload', {
        ...common,
        args: { target: rest[0], files: rest.slice(1) },
      });
      return output(flags, data, (d) => console.log(`uploaded ${d.files.join(', ')} (${d.tabId})`));
    }

    case 'scroll': {
      const direction = rest[0] || 'down';
      const data = await sendCommand('scroll', {
        ...common,
        args: {
          direction,
          amount: flags.amount !== undefined ? Number(flags.amount) : undefined,
          target: flags.target,
        },
      });
      return output(flags, data, (d) => console.log(`scrolled ${direction} (${d.tabId})`));
    }

    case 'wait': {
      const waitArgs = { state: flags.state, text: flags.text, url: flags.url };
      if (!waitArgs.text && !waitArgs.url) {
        if (!rest[0]) throw new Error('Usage: agent-browser wait <target-or-ms> | --text STR | --url PATTERN');
        if (/^\d+$/.test(rest[0])) waitArgs.ms = Number(rest[0]);
        else waitArgs.target = rest[0];
      }
      const data = await sendCommand('wait', { ...common, args: waitArgs });
      return output(flags, data, (d) => console.log(`ready (${d.tabId}: ${d.url})`));
    }

    case 'eval': {
      let expression;
      if (flags.file) {
        expression = fs.readFileSync(flags.file, 'utf8');
      } else if (rest[0] === '-') {
        expression = fs.readFileSync(0, 'utf8');
      } else if (rest.length > 0) {
        expression = rest.join(' ');
      } else {
        throw new Error('Usage: agent-browser eval <jsExpression | -> [--file PATH]');
      }
      const data = await sendCommand('eval', { ...common, args: { expression } });
      return output(flags, data, (d) => {
        if (typeof d.value === 'string') console.log(d.value);
        else console.log(JSON.stringify(d.value, null, 2));
      });
    }

    case 'console': {
      const data = await sendCommand('console', {
        ...common,
        args: {
          clear: Boolean(flags.clear),
          limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
          level: flags.level,
        },
      });
      return output(flags, data, (d) => {
        if (!d.entries.length) {
          console.log('(no console messages)');
          return;
        }
        for (const e of d.entries) {
          console.log(`[${e.ts}] [${e.type}] ${e.text}`);
        }
      });
    }

    case 'network': {
      const data = await sendCommand('network', {
        ...common,
        args: {
          clear: Boolean(flags.clear),
          limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
          failed: Boolean(flags.failed),
        },
      });
      return output(flags, data, (d) => {
        if (!d.entries.length) {
          console.log('(no network entries)');
          return;
        }
        for (const e of d.entries) {
          const err = e.error ? ` (${e.error})` : '';
          console.log(`[${e.status}] ${e.method} ${e.url}${err}`);
        }
      });
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run "agent-browser --help" for usage.`);
  }
}
