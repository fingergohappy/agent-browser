# agent-browser

Shared persistent Chrome + lightweight Node/Playwright CDP daemon + cross-platform Linux (`systemd --user`) & macOS (`launchd`) services + native macOS AppKit menu bar tray + SSH tunnel remote-CDP mode + optional authenticated web Remote Viewer + Agent Skill.

## Recommended Topology (macOS Browser + Headless Linux Agents)

```
┌──────────────────────────────────────────────┐
│ macOS (mbp — visible screen)                 │
│  • GUI Chrome (~/.mcp-profiles/agent)        │
│    CDP strictly on 127.0.0.1:<cdpPort>       │
│  • Playwright CDP Daemon (launchd)           │
│  • Native AppKit Menu Bar Tray (launchd)     │
└──────────────────────▲───────────────────────┘
                       │ ssh -N -L 127.0.0.1:9222:127.0.0.1:<mbpPort> mbp
                       │ (agent-browser-tunnel.service, auto-reconnect)
┌──────────────────────┴───────────────────────┐
│ Linux (headless server — agents only)        │
│  • Playwright CDP Daemon (systemd --user)    │
│    connects to local 127.0.0.1:9222          │
│  • agent-browser CLI (unchanged for agents)  │
│  • Local agent-browser-chrome.service OFF    │
└──────────────────────────────────────────────┘
```

- **Why this works cleanly**:
  - Chrome runs with a real GUI window on macOS, so you watch agents live and take over directly (login, 2FA, CAPTCHA) on your Mac screen.
  - CDP (`127.0.0.1:<port>`) is **never exposed on Tailscale or LAN** — all cross-host traffic travels over an authenticated, encrypted SSH tunnel (`ssh -L`).
  - Linux runs its own Playwright daemon against the tunneled `127.0.0.1:9222`, so `agent-browser screenshot /tmp/out.png` and truncated `snapshot` files land directly on Linux's filesystem, and Linux agents keep using the exact same CLI commands.

## Install

### 1. macOS (Browser Host: Chrome + Daemon + Native Menu Bar Tray)

Requirements:
- Node.js >= 18 (`asdf`, `mise`, or Homebrew)
- Google Chrome (`/Applications/Google Chrome.app`) or Chromium
- Xcode Command Line Tools (`clang`, pre-installed or via `xcode-select --install`) for the native menu bar tray

```bash
./scripts/install.sh
```

What this installs:
- `playwright-core` (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`; uses system Chrome)
- CLI wrapper at `~/.local/bin/agent-browser` (ensure `export PATH="$HOME/.local/bin:$PATH"` in `~/.zshrc`)
- Native macOS AppKit menu bar tray compiled locally in ~2s with `clang -fobjc-arc -O2 -framework Cocoa` to `~/.local/libexec/agent-browser/agent-browser-tray` (works natively on both Intel x86_64 and Apple Silicon; zero external dependencies, avoids Apple CLT `SwiftBridging` modulemap issues on older macOS installations)
- `launchd` LaunchAgents (`RunAtLoad=true`, auto-start on macOS login) in `~/Library/LaunchAgents/`:
  - `com.agent-browser.chrome.plist` — GUI Chrome with persistent `~/.mcp-profiles/agent`, CDP on `127.0.0.1` only
  - `com.agent-browser.daemon.plist` — Playwright CDP daemon
  - `com.agent-browser.tray.plist` — Menu bar status icon (Running / Stopped / Error, Chrome & Daemon status, tab & session count, Linux SSH tunnel indicator, Start/Stop/Restart, Open Logs, Open Viewer if enabled)
- Logs in `~/Library/Logs/agent-browser/` (`chrome.log`, `daemon.log`, `tray.log`)
- Skill symlinks at `~/.claude/skills/agent-browser` and `~/.gemini/config/skills/agent-browser`

> **Port conflict note**: Default CDP port is `9222`. If `9222` is already used by another Chrome profile on your Mac, set `"cdpPort": 9225` (or any free port) in `~/.config/agent-browser/config.json` before running `./scripts/install.sh`.
>
> **Gatekeeper note**: Because `install.sh` compiles `agent-browser-tray` locally with `clang`, macOS does not attach a quarantine flag and Gatekeeper will not block it. If you ever copy a precompiled binary from another machine and macOS blocks it, open **System Settings → Privacy & Security** and click **Allow Anyway** (or run `xattr -d com.apple.quarantine ~/.local/libexec/agent-browser/agent-browser-tray`).

### 2. Linux — Remote Mode (Headless Server Connecting to macOS via SSH Tunnel)

Requirements:
- Passwordless SSH access to your Mac (e.g. `ssh mbp` configured in `~/.ssh/config`, `BatchMode=yes` working).
- Node.js >= 18 (local Chrome is **not** required in remote mode).

```bash
# If macOS uses default CDP port 9222:
./scripts/install.sh --remote mbp

# If macOS uses a custom CDP port (e.g. 9225) while keeping Linux local port 9222:
./scripts/install.sh --remote mbp --remote-port 9225 --cdp-port 9222
```

What this installs:
- Persists `"mode": "remote"`, `"tunnelHost"`, `"tunnelRemotePort"`, `"cdpPort"` to `~/.config/agent-browser/config.json` (`0600`)
- Installs & enables `agent-browser-tunnel.service` (`ssh -N -T -L 127.0.0.1:<cdpPort>:127.0.0.1:<remotePort> <host>` with `Restart=always`, `StartLimitIntervalSec=0`, `ServerAliveInterval=15`)
- Installs & enables remote `agent-browser-daemon.service` (depends on `agent-browser-tunnel.service`, **not** local Chrome)
- Stops & disables local `agent-browser-chrome.service` so it never fails/restarts on a headless server
- Skips GTK tray when no `DISPLAY`/`WAYLAND_DISPLAY` is present

### 3. Linux — Local Mode (Optional: Standalone Headless or Desktop Chrome)

```bash
./scripts/install.sh --local
```
- Installs `agent-browser-chrome.service` (uses `--headless=new` by default on Linux; set `"headless": false` for desktop GUI), `agent-browser-daemon.service`, optional desktop tray, and `.desktop` launcher.

## Troubleshooting the SSH Tunnel (Linux ↔ macOS)

If an agent reports `Chrome CDP not ready` or `connection refused` on Linux:

1. **Check overall status on Linux**:
   ```bash
   agent-browser status
   ```
   Verify `Tunnel: active`, `CDP: http://127.0.0.1:9222 (ready - Chrome/...)`, and `Daemon: active`.
2. **Inspect tunnel & daemon logs**:
   ```bash
   agent-browser logs tunnel
   agent-browser logs daemon
   ```
3. **Check SSH connectivity & remote Chrome on macOS**:
   ```bash
   ssh -o BatchMode=yes mbp 'agent-browser status'
   ```
   - If `mbp` was asleep or SSH key wasn't loaded, wake `mbp` and let `agent-browser-tunnel.service` auto-reconnect (retries every 5s), or run:
     ```bash
     agent-browser restart-tunnel && agent-browser restart-daemon
     ```
   - If Chrome on `mbp` was quit manually, start it from the macOS menu bar tray (**启动服务**) or via `ssh mbp 'agent-browser start'`.

## Optional: Built-in Web Remote Viewer (CDP Screencast)

Disabled by default (`"viewerEnabled": false`) because macOS already provides a native screen. To enable remote viewing/control from a phone or another laptop via web browser, add to `~/.config/agent-browser/config.json`:

```json
{
  "viewerEnabled": true,
  "viewerPort": 9223,
  "viewerHosts": "auto"
}
```

Then restart the daemon (`agent-browser restart-daemon`) and run:
```bash
agent-browser viewer              # Show listening URLs and token file path
agent-browser viewer --print-url  # Print one-click login URL with ?token=...
```
- Defaults to binding `127.0.0.1` + Tailscale IPv4 only (never `0.0.0.0`).
- Auth token is auto-generated at `~/.config/agent-browser/viewer-token` (`0600`), validated in constant time, stored as an `HttpOnly; SameSite=Strict` cookie (302-stripping `?token=` from URL history), with per-IP rate limiting and Origin CSRF checks.

## Configuration & Defaults

Configured via `~/.config/agent-browser/config.json` or `AGENT_BROWSER_*` environment variables (env vars override `config.json`).

| Setting | Environment Variable | `config.json` key | Default |
|---|---|---|---|
| Operating mode | `AGENT_BROWSER_MODE` | `mode` | `remote` if `tunnelHost` set, else `local` |
| Persistent Chrome profile | `AGENT_BROWSER_PROFILE` | `profileDir` | `~/.mcp-profiles/agent` |
| Local CDP bind host | `AGENT_BROWSER_CDP_HOST` | `cdpHost` | `127.0.0.1` |
| Local CDP port | `AGENT_BROWSER_CDP_PORT` | `cdpPort` | `9222` |
| Full CDP URL override | `AGENT_BROWSER_CDP_URL` | `cdpUrl` | `http://<cdpHost>:<cdpPort>` |
| SSH tunnel target host | `AGENT_BROWSER_TUNNEL_HOST` | `tunnelHost` | `""` (unset) |
| Remote Chrome CDP port | `AGENT_BROWSER_TUNNEL_REMOTE_PORT` | `tunnelRemotePort` | Same as `cdpPort` (`9222`) |
| Extra SSH tunnel flags | `AGENT_BROWSER_SSH_ARGS` | `sshArgs` | `[]` |
| Headless Chrome (`--headless=new`) | `AGENT_BROWSER_HEADLESS` | `headless` | `false` on macOS (GUI), `true` on Linux |
| Initial Chrome window size | `AGENT_BROWSER_WINDOW_SIZE` | `windowSize` | `1440,900` |
| Chrome binary path | `AGENT_BROWSER_BIN` | `chromeBin` | Auto-detected per OS |
| Enable optional Remote Viewer | `AGENT_BROWSER_VIEWER_ENABLED` | `viewerEnabled` | `false` |
| Remote Viewer port | `AGENT_BROWSER_VIEWER_PORT` | `viewerPort` | `9223` |
| Remote Viewer bind hosts | `AGENT_BROWSER_VIEWER_HOST` | `viewerHosts` | `auto` (`127.0.0.1` + Tailscale IPv4) |
| Remote Viewer auth token | `AGENT_BROWSER_VIEWER_TOKEN` | `viewerToken` | `~/.config/agent-browser/viewer-token` (`0600`) |

## Common Commands

```bash
agent-browser status
agent-browser start | stop | restart | restart-daemon | restart-tunnel | chrome | toggle
agent-browser logs [chrome|tunnel|daemon|tray]
agent-browser viewer [--print-url | --token | --rotate-token]

agent-browser open https://example.com
agent-browser new-tab https://example.com
agent-browser tabs
agent-browser select t1 [--focus]
agent-browser focus
agent-browser snapshot [--depth N]
agent-browser find "Sign in"
agent-browser click e12
agent-browser fill e15 "hello"
agent-browser screenshot /tmp/out.png [--full-page]
agent-browser console --level error
agent-browser network --failed
agent-browser close
```
