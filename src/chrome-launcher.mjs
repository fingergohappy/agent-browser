#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  CDP_PORT,
  CDP_URL,
  CHROME_BIN,
  CHROME_EXTRA_ARGS,
  CHROME_HEADLESS,
  CHROME_WINDOW_SIZE,
  PROFILE_DIR,
  resolveChromeBinary,
} from './config.mjs';

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCdpReady(maxSeconds = 25) {
  const mainPid = process.env.MAINPID ? Number(process.env.MAINPID) : null;
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    if (mainPid && !isPidAlive(mainPid)) {
      console.error(`[agent-browser-chrome] main process ${mainPid} exited before CDP became ready.`);
      process.exit(1);
    }
    try {
      const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        process.exit(0);
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  console.error(`[agent-browser-chrome] CDP not ready at ${CDP_URL} after ${maxSeconds}s.`);
  process.exit(1);
}

function launchChrome() {
  const chromeBin = resolveChromeBinary(CHROME_BIN);
  if (!chromeBin) {
    console.error(
      '[agent-browser-chrome] Chrome/Chromium binary not found. Set AGENT_BROWSER_BIN or config.json "chromeBin".'
    );
    process.exit(1);
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  const args = [];
  if (CHROME_HEADLESS) {
    args.push('--headless=new');
  }
  args.push(
    `--user-data-dir=${PROFILE_DIR}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    `--window-size=${CHROME_WINDOW_SIZE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    ...CHROME_EXTRA_ARGS,
    'about:blank'
  );

  console.log(
    `[agent-browser-chrome] starting ${chromeBin} (${CHROME_HEADLESS ? 'headless=new' : 'gui'}, profile=${PROFILE_DIR}, cdp=127.0.0.1:${CDP_PORT}, window=${CHROME_WINDOW_SIZE})`
  );

  const child = spawn(chromeBin, args, {
    stdio: 'inherit',
    env: process.env,
  });

  let terminating = false;
  const forwardSignal = (sig) => {
    if (terminating) return;
    terminating = true;
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };

  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGHUP', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    console.error(`[agent-browser-chrome] failed to spawn Chrome: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal && !terminating) {
      console.error(`[agent-browser-chrome] Chrome killed by signal ${signal}`);
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

if (process.argv.includes('--wait-cdp')) {
  const idx = process.argv.indexOf('--wait-cdp');
  const sec = Number(process.argv[idx + 1]) || 25;
  waitForCdpReady(sec);
} else {
  launchChrome();
}
