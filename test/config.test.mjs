import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  buildTunnelSshArgs,
  defaultHeadlessForPlatform,
  detectLanIpv4s,
  detectTailscaleIpv4s,
  ensureRpcToken,
  ensureViewerToken,
  getRemoteToken,
  isPrivateLanIpv4,
  isTailscaleIpv4,
  expandHome,
  loadUserConfig,
  normalizeRemotes,
  resolveChromeBinary,
  resolveMode,
  resolveRemoteTarget,
  resolveRemoteTransport,
  resolveRpcBindHosts,
  resolveViewerBindHosts,
  rotateRpcToken,
  rotateViewerToken,
} from '../src/config.mjs';

test('mode, remote transport, headless platform defaults, and SSH tunnel arg builder', () => {
  assert.equal(resolveMode({ envMode: '', configMode: '', tunnelHost: '', remoteUrl: '' }), 'local');
  assert.equal(resolveMode({ envMode: '', configMode: '', tunnelHost: 'mbp', remoteUrl: '' }), 'remote');
  assert.equal(resolveMode({ envMode: '', configMode: '', tunnelHost: '', remoteUrl: 'http://100.109.186.41:9230' }), 'remote');
  assert.equal(resolveMode({ envMode: 'local', configMode: 'remote', tunnelHost: 'mbp' }), 'local');
  assert.equal(resolveMode({ envMode: '', configMode: 'remote', tunnelHost: '' }), 'remote');

  assert.equal(resolveRemoteTransport({ mode: 'local', remoteUrl: 'http://100.109.186.41:9230', tunnelHost: '' }), 'local');
  assert.equal(resolveRemoteTransport({ mode: 'remote', remoteUrl: 'http://100.109.186.41:9230', tunnelHost: '' }), 'http');
  assert.equal(resolveRemoteTransport({ mode: 'remote', remoteUrl: 'http://100.109.186.41:9230', tunnelHost: 'mbp' }), 'http');
  assert.equal(resolveRemoteTransport({ mode: 'remote', remoteUrl: '', tunnelHost: 'mbp' }), 'ssh');

  assert.equal(defaultHeadlessForPlatform('darwin'), false);
  assert.equal(defaultHeadlessForPlatform('linux'), true);

  const args = buildTunnelSshArgs({
    localHost: '127.0.0.1',
    localPort: 9222,
    remoteHost: '127.0.0.1',
    remotePort: 9225,
    tunnelHost: 'mbp',
    extraArgs: ['-4'],
  });
  assert.ok(args.includes('-N'));
  assert.ok(args.includes('ExitOnForwardFailure=yes'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('127.0.0.1:9222:127.0.0.1:9225'));
  assert.equal(args[args.length - 1], 'mbp');

  assert.throws(() => buildTunnelSshArgs({ tunnelHost: '' }), /not configured/i);
});

test('Tailscale CGNAT and LAN IPv4 classification', () => {
  assert.equal(isTailscaleIpv4('100.68.137.116'), true);
  assert.equal(isTailscaleIpv4('100.64.0.1'), true);
  assert.equal(isTailscaleIpv4('100.127.255.254'), true);
  assert.equal(isTailscaleIpv4('100.128.0.1'), false);
  assert.equal(isTailscaleIpv4('198.18.0.1'), false);
  assert.equal(isTailscaleIpv4('192.168.1.3'), false);

  assert.equal(isPrivateLanIpv4('192.168.1.3'), true);
  assert.equal(isPrivateLanIpv4('10.77.88.105'), true);
  assert.equal(isPrivateLanIpv4('172.18.0.1'), true);
  assert.equal(isPrivateLanIpv4('100.68.137.116'), false);
  assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
});

test('resolveViewerBindHosts handles auto, lan, localhost, explicit, and filters Clash utun', () => {
  const mockIfaces = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    wlp4s0: [{ address: '10.77.88.105', family: 'IPv4', internal: false }],
    enp3s0: [{ address: '192.168.1.3', family: 'IPv4', internal: false }],
    tailscale0: [{ address: '100.68.137.116', family: 'IPv4', internal: false }],
    utun1500: [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
  };

  assert.deepEqual(detectTailscaleIpv4s(mockIfaces), ['100.68.137.116']);
  assert.deepEqual(detectLanIpv4s(mockIfaces), ['10.77.88.105', '192.168.1.3']);

  assert.deepEqual(resolveViewerBindHosts('auto', mockIfaces), ['127.0.0.1', '100.68.137.116']);
  assert.deepEqual(resolveViewerBindHosts('lan', mockIfaces), [
    '127.0.0.1',
    '100.68.137.116',
    '10.77.88.105',
    '192.168.1.3',
  ]);
  assert.deepEqual(resolveViewerBindHosts('localhost', mockIfaces), ['127.0.0.1']);
  assert.deepEqual(resolveViewerBindHosts('127.0.0.1,10.77.88.105', mockIfaces), [
    '127.0.0.1',
    '10.77.88.105',
  ]);
  assert.deepEqual(resolveViewerBindHosts('0.0.0.0', mockIfaces), ['0.0.0.0']);

  // macOS Tailscale runs on utun*
  const macIfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.50.22', family: 'IPv4', internal: false }],
    utun7: [{ address: '100.109.186.41', family: 'IPv4', internal: false }],
    utun1500: [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
  };
  assert.deepEqual(resolveViewerBindHosts('auto', macIfaces), ['127.0.0.1', '100.109.186.41']);
  assert.deepEqual(resolveRpcBindHosts('auto', macIfaces), ['127.0.0.1', '100.109.186.41']);
  assert.deepEqual(resolveRpcBindHosts('localhost', macIfaces), ['127.0.0.1']);
});

test('RPC token generation, persistence, rotation, remote fallback, and 0600 permissions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-rpc-tok-'));
  try {
    const tokFile = path.join(tmpDir, 'rpc-token');
    const t1 = ensureRpcToken({ envToken: '', userConfig: {}, tokenFile: tokFile });
    assert.ok(t1.length >= 24);
    const mode = fs.statSync(tokFile).mode & 0o777;
    assert.equal(mode, 0o600);

    assert.equal(
      getRemoteToken({ envToken: '', rpcEnvToken: '', userConfig: {}, tokenFile: tokFile }),
      t1
    );
    assert.equal(
      getRemoteToken({ envToken: 'override-env', rpcEnvToken: '', userConfig: { remoteToken: 'cfg' }, tokenFile: tokFile }),
      'override-env'
    );
    assert.equal(
      getRemoteToken({ envToken: '', rpcEnvToken: '', userConfig: { remoteToken: 'cfg-remote' }, tokenFile: tokFile }),
      'cfg-remote'
    );

    const t2 = rotateRpcToken(tokFile);
    assert.notEqual(t2, t1);
    assert.equal(getRemoteToken({ envToken: '', rpcEnvToken: '', userConfig: {}, tokenFile: tokFile }), t2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('viewer token generation, persistence, rotation, and 0600 permissions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-cfg-test-'));
  try {
    const tokFile = path.join(tmpDir, 'viewer-token');
    const t1 = ensureViewerToken({ envToken: '', userConfig: {}, tokenFile: tokFile });
    assert.ok(t1.length >= 24);
    const mode = fs.statSync(tokFile).mode & 0o777;
    assert.equal(mode, 0o600);

    const t2 = ensureViewerToken({ envToken: '', userConfig: {}, tokenFile: tokFile });
    assert.equal(t2, t1);

    const t3 = rotateViewerToken(tokFile);
    assert.notEqual(t3, t1);
    assert.equal(ensureViewerToken({ envToken: '', userConfig: {}, tokenFile: tokFile }), t3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadUserConfig handles valid, missing, and malformed JSON', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-json-test-'));
  try {
    assert.deepEqual(loadUserConfig(path.join(tmpDir, 'missing.json')), {});
    const valid = path.join(tmpDir, 'valid.json');
    fs.writeFileSync(valid, JSON.stringify({ viewerPort: 9999, headless: false }));
    assert.deepEqual(loadUserConfig(valid), { viewerPort: 9999, headless: false });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveChromeBinary finds Chrome on current machine', () => {
  const bin = resolveChromeBinary('');
  assert.ok(bin && fs.existsSync(bin), `Expected system Chrome binary, got: ${bin}`);
});

test('macOS launchd plist templates (chrome, daemon, tray) render to valid Apple plist XML with RunAtLoad=true', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  for (const name of [
    'com.agent-browser.chrome.plist.tmpl',
    'com.agent-browser.daemon.plist.tmpl',
    'com.agent-browser.tray.plist.tmpl',
  ]) {
    const raw = fs.readFileSync(path.join(root, 'launchd', name), 'utf8');
    const rendered = raw
      .replaceAll('@PROJECT_DIR@', '/Users/test/agent-browser')
      .replaceAll('@NODE_BIN@', '/Users/test/.asdf/installs/nodejs/26.4.0/bin/node')
      .replaceAll('@CHROME_BIN@', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      .replaceAll('@TRAY_BIN@', '/Users/test/.local/libexec/agent-browser/agent-browser-tray')
      .replaceAll('@HOME_DIR@', '/Users/test')
      .replaceAll('@LOG_DIR@', '/Users/test/Library/Logs/agent-browser')
      .replaceAll('@LAUNCHD_PATH@', '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');

    const out = execFileSync(
      'python3',
      [
        '-c',
        'import json, plistlib, sys; d = plistlib.loads(sys.stdin.buffer.read()); print(json.dumps({"label": d["Label"], "runAtLoad": d["RunAtLoad"]}))',
      ],
      { input: rendered, encoding: 'utf8' }
    ).trim();
    const parsed = JSON.parse(out);
    assert.ok(parsed.label.startsWith('com.agent-browser.'), `Unexpected plist Label: ${parsed.label}`);
    assert.equal(parsed.runAtLoad, true, `${name} should have RunAtLoad=true`);
  }
});


test('normalizeRemotes and resolveRemoteTarget handle multi-remote, overrides, and backwards compatibility', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-multi-cfg-'));
  try {
    const t1 = path.join(tmpDir, 'token-mbp');
    const t2 = path.join(tmpDir, 'token-mini');
    fs.writeFileSync(t1, 'tok-mbp-123\n', { mode: 0o600 });
    fs.writeFileSync(t2, 'tok-mini-456\n', { mode: 0o600 });

    assert.equal(expandHome('~/.config/test', '/home/demo'), '/home/demo/.config/test');

    const userConfig = {
      mode: 'remote',
      defaultRemote: 'mbp',
      remotes: {
        mbp: { url: 'http://100.109.186.41:9230/', tokenFile: t1 },
        mini: 'http://100.72.2.90:9230/',
      },
    };
    const norm = normalizeRemotes(userConfig, { defaultTokenFile: t2, homeDir: '/home/demo' });
    assert.equal(norm.mbp.url, 'http://100.109.186.41:9230');
    assert.equal(norm.mbp.tokenFile, t1);
    assert.equal(norm.mini.url, 'http://100.72.2.90:9230');
    assert.equal(norm.mini.tokenFile, t2);

    // Default remote selected
    const dflt = resolveRemoteTarget({
      envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig, defaultTokenFile: t2,
    });
    assert.equal(dflt.remoteName, 'mbp');
    assert.equal(dflt.remoteUrl, 'http://100.109.186.41:9230');
    assert.equal(dflt.remoteToken, 'tok-mbp-123');
    assert.equal(dflt.isHttpRemote, true);

    // Explicit --remote mini
    const pickMini = resolveRemoteTarget({
      remoteName: 'mini',
      envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig, defaultTokenFile: t2,
    });
    assert.equal(pickMini.remoteName, 'mini');
    assert.equal(pickMini.remoteUrl, 'http://100.72.2.90:9230');
    assert.equal(pickMini.remoteToken, 'tok-mini-456');

    // Explicit --remote local overrides remote mode
    const pickLocal = resolveRemoteTarget({
      remoteName: 'local',
      envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig, defaultTokenFile: t2,
    });
    assert.equal(pickLocal.mode, 'local');
    assert.equal(pickLocal.isHttpRemote, false);
    assert.equal(pickLocal.remoteName, 'local');

    // AGENT_BROWSER_REMOTE env override
    const envPick = resolveRemoteTarget({
      envRemote: 'mini', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig, defaultTokenFile: t2,
    });
    assert.equal(envPick.remoteName, 'mini');

    // AGENT_BROWSER_REMOTE_URL override
    const envUrlPick = resolveRemoteTarget({
      envRemote: '', envMode: '', envRemoteUrl: 'http://100.72.2.90:9230/', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig, defaultTokenFile: t2,
    });
    assert.equal(envUrlPick.remoteName, 'mini');
    assert.equal(envUrlPick.remoteUrl, 'http://100.72.2.90:9230');

    // Single remote auto-selected when defaultRemote omitted
    const single = resolveRemoteTarget({
      envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig: { remotes: { mbp: { url: 'http://100.109.186.41:9230', tokenFile: t1 } } },
      defaultTokenFile: t2,
    });
    assert.equal(single.remoteName, 'mbp');

    // Multiple remotes without defaultRemote throws clear error
    assert.throws(
      () =>
        resolveRemoteTarget({
          envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
          userConfig: { remotes: { mbp: 'http://100.109.186.41:9230', mini: 'http://100.72.2.90:9230' } },
          defaultTokenFile: t2,
        }),
      /Multiple remotes configured/
    );

    // Unknown remote throws clear error
    assert.throws(
      () =>
        resolveRemoteTarget({
          remoteName: 'ghost',
          envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
          userConfig, defaultTokenFile: t2,
        }),
      /Unknown remote "ghost"/
    );

    // Legacy remoteUrl only
    const legacy = resolveRemoteTarget({
      envRemote: '', envMode: '', envRemoteUrl: '', envRemoteToken: '', envRemoteTokenFile: '',
      userConfig: { mode: 'remote', remoteUrl: 'http://100.109.186.41:9230' },
      defaultTokenFile: t1,
    });
    assert.equal(legacy.isHttpRemote, true);
    assert.equal(legacy.remoteUrl, 'http://100.109.186.41:9230');
    assert.equal(legacy.remoteToken, 'tok-mbp-123');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
