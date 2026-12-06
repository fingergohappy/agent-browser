#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  CDP_HOST,
  CDP_PORT,
  TUNNEL_HOST,
  TUNNEL_REMOTE_HOST,
  TUNNEL_REMOTE_PORT,
  buildTunnelSshArgs,
} from './config.mjs';

function launchTunnel() {
  const sshBin = process.env.AGENT_BROWSER_SSH_BIN || 'ssh';
  let args;
  try {
    args = buildTunnelSshArgs();
  } catch (err) {
    console.error(`[agent-browser-tunnel] ${err.message}`);
    process.exit(1);
  }

  console.log(
    `[agent-browser-tunnel] forwarding ${CDP_HOST}:${CDP_PORT} -> ${TUNNEL_HOST} (${TUNNEL_REMOTE_HOST}:${TUNNEL_REMOTE_PORT})`
  );

  const child = spawn(sshBin, args, {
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
    console.error(`[agent-browser-tunnel] failed to spawn ${sshBin}: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal && !terminating) {
      console.error(`[agent-browser-tunnel] ssh exited by signal ${signal}`);
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

launchTunnel();
