# agent-browser

Shared persistent Chrome + lightweight Node/Playwright CDP daemon + authenticated Tailscale HTTP JSON-RPC + cross-platform Linux (`systemd --user`) & macOS (`launchd`) services + native macOS AppKit menu bar tray + optional authenticated web Remote Viewer + Agent Skill.

## Recommended Topology (macOS Browser Host + Headless Linux Agents over HTTP RPC)

```
┌──────────────────────────────────────────────────┐
│ macOS (mbp — visible screen, program-only)       │
│  • GUI Chrome (~/.mcp-profiles/agent)            │
│    CDP strictly on 127.0.0.1:<cdpPort>           │
│  • Playwright CDP Daemon (launchd)               │
│    - Local Unix socket (for macOS CLI & Tray)    │
│    - Authenticated HTTP RPC (127.0.0.1 +         │
│      Tailscale IP:<rpcPort>, Bearer token)       │
│  • Native AppKit Menu Bar Tray (launchd)         │
└──────────────────────▲───────────────────────────┘
                       │ HTTP POST /cmd + Bearer Token
                       │ over Tailscale (WireGuard encrypted)
┌──────────────────────┴───────────────────────────┐
│ Linux (headless server — zero background daemons)│
│  • agent-browser CLI only (no tunnel, no daemon) │
│  • Screenshots & snapshots saved locally         │
│  • File uploads read locally & sent over RPC     │
└──────────────────────────────────────────────────┘
```

- **Why this works cleanly**:
  - Chrome runs with a real GUI window on macOS, so you watch agents live and take over directly (login, 2FA, CAPTCHA) on your Mac screen.
  - **Zero background processes on Linux**: no SSH tunnel to drop on sleep/Wi-Fi switch, no second Playwright daemon, and unified tab/session ownership visible right in the macOS menu bar tray.
  - **Secure by default**: CDP (`127.0.0.1:<port>`) is never exposed on the network; HTTP RPC binds only `127.0.0.1` + Tailscale IPv4 (`100.64.0.0/10`), requires a `0600` Bearer token (`timingSafeEqual`), blocks cross-origin browser requests (`Origin` header rejected), rate-limits auth failures, and restricts remote clients from reading/writing server-local files.
  - `agent-browser screenshot /tmp/out.png`, `snapshot --out`, and `upload e25 /tmp/file.pdf` all read/write directly on Linux's local filesystem.

## Install

### 1. macOS (Browser Host — Apple Silicon `arm64`, Intel `x86_64`, or Universal)

You do **not** need a git checkout or source repo on macOS. Choose either **Option A (GitHub Release — no Xcode CLT required)** or **Option B (deploy over SSH from Linux)**:

#### Option A: Install from GitHub Releases (Prebuilt `arm64` / `x86_64` / `universal`)

Every `v*` tag automatically publishes macOS release bundles via GitHub Actions (`.github/workflows/release.yml`):
- `agent-browser-<tag>-darwin-arm64.tar.gz` — Apple Silicon (M1/M2/M3/M4, e.g. Mac mini)
- `agent-browser-<tag>-darwin-x86_64.tar.gz` — Intel Mac (e.g. Intel MacBook Pro)
- `agent-browser-<tag>-darwin-universal.tar.gz` — Universal binary (`arm64` + `x86_64`)
- Plus standalone tray binaries (`agent-browser-tray-<tag>-darwin-{arm64,x86_64,universal}`) and `SHA256SUMS.txt`

```bash
tar -xzf agent-browser-<tag>-darwin-universal.tar.gz
cd agent-browser-<tag>-darwin-universal
./install-macos.sh
```

> `install-macos.sh` installs the prebuilt tray binary (automatically clearing `com.apple.quarantine` if present), sets up the minimal runtime under `~/.local/libexec/agent-browser/`, enables authenticated HTTP RPC, and loads the `launchd` LaunchAgents.

#### Option B: Program-Only Deploy over SSH from Linux

From your Linux workspace, deploy directly to any Intel or Apple Silicon Mac (`mbp`, `mini`, etc.) — compiles the native tray on-host for that Mac's architecture and removes temporary source files:

```bash
./scripts/deploy-macos.sh mbp    # Intel x86_64
./scripts/deploy-macos.sh mini   # Apple Silicon arm64
```

What either option installs on macOS:
- Minimal runtime under `~/.local/libexec/agent-browser/app/` (`bin/`, `src/`, `skill/`, `playwright-core`)
- Native macOS AppKit menu bar tray at `~/.local/libexec/agent-browser/agent-browser-tray` (no `.m` source left behind)
- CLI wrapper at `~/.local/bin/agent-browser`
- `launchd` LaunchAgents (`RunAtLoad=true`, auto-start on macOS login) in `~/Library/LaunchAgents/`:
  - `com.agent-browser.chrome.plist` — GUI Chrome with persistent `~/.mcp-profiles/agent`, CDP on `127.0.0.1` only
  - `com.agent-browser.daemon.plist` — Playwright CDP daemon + authenticated HTTP JSON-RPC (`127.0.0.1` + Tailscale IP, default port `9230`)
  - `com.agent-browser.tray.plist` — Menu bar status icon (Running / Stopped / Error, Chrome & Daemon status, tab & session count, HTTP RPC status, Start/Stop/Restart, Open Logs, Open Viewer if enabled)
- Auto-generated RPC token at `~/.config/agent-browser/rpc-token` (`0600`)
- Logs in `~/Library/Logs/agent-browser/` (`chrome.log`, `daemon.log`, `tray.log`)
- Skill symlinks at `~/.claude/skills/agent-browser` and `~/.gemini/config/skills/agent-browser`

> **Port conflict note**: Default CDP port is `9222` (pass `--cdp-port 9225` if `9222` is used by another Chrome profile) and default HTTP RPC port is `9230` (override via `--rpc-port`).
>
> **Building releases locally**: Run `./scripts/build-macos-release.sh --version v0.1.1 --out dist` on macOS (for `arm64`/`x86_64`/`universal`) or `./scripts/build-linux-release.sh --version v0.1.1 --out dist` on Linux. Pushing a tag (`git tag v0.1.1 && git push origin v0.1.1`) triggers GitHub Actions to test, build both Linux & macOS releases, and publish them automatically.
>
> **Direct macOS install from checkout**: Run `./scripts/install.sh --local --rpc`.

### 2. Linux — Remote HTTP Mode (Recommended, Zero Daemons)

#### Option A: Install from GitHub Releases (Linux `x86_64` & `arm64`, no git checkout needed)

Download `agent-browser-<tag>-linux.tar.gz` from GitHub Releases:

```bash
tar -xzf agent-browser-<tag>-linux.tar.gz
cd agent-browser-<tag>-linux
./install-linux.sh --remote-url http://<host-tailscale-ip>:9230
# (or pass --remote-token <token>, or copy ~/.config/agent-browser/rpc-token from the browser host)
```

> `install-linux.sh` installs the runtime cleanly into `~/.local/libexec/agent-browser/app/` so you can delete the extracted directory afterward. For a standalone Linux browser host with GTK tray + HTTP RPC, run `./install-linux.sh --local --rpc`.

#### Option B: Install from Source Checkout

1. Copy the RPC token from macOS to Linux (`0600`):
   ```bash
   mkdir -p ~/.config/agent-browser && chmod 700 ~/.config/agent-browser
   ssh mbp 'cat ~/.config/agent-browser/rpc-token' > ~/.config/agent-browser/rpc-token
   chmod 600 ~/.config/agent-browser/rpc-token
   ```
2. Configure Linux CLI to talk to macOS over Tailscale HTTP RPC:
   ```bash
   ./scripts/install.sh --remote-url http://<mbp-tailscale-ip>:9230
   ```

What this installs:
- Persists `"mode": "remote"`, `"remoteUrl"` to `~/.config/agent-browser/config.json` (`0600`)
- Installs `~/.local/bin/agent-browser` CLI wrapper and skill symlinks
- Stops & disables all local systemd services (`chrome`, `tunnel`, `daemon`, `tray`) — **zero background processes on Linux**

### 2b. Multiple Remote Hosts (Optional)

You can register multiple browser hosts in `~/.config/agent-browser/config.json` and switch between them at any time:

```json
{
  "mode": "remote",
  "defaultRemote": "mbp",
  "remotes": {
    "mbp":  { "url": "http://100.109.186.41:9230", "tokenFile": "~/.config/agent-browser/rpc-token-mbp" },
    "mini": { "url": "http://100.72.2.90:9230",    "tokenFile": "~/.config/agent-browser/rpc-token-mini" }
  },
  "headless": false
}
```

```bash
agent-browser remotes                  # Probe all configured remotes + local status
agent-browser --remote mini open ...   # Target a specific remote for one command (or AGENT_BROWSER_REMOTE=mini)
agent-browser --remote local status    # Target local Chrome/Daemon on this machine
agent-browser use mini                 # Switch defaultTarget persistently in config.json (or "use local")
```

### 3. Linux — Local Mode (Optional: Standalone Headless or Desktop Chrome)

```bash
./scripts/install.sh --local
```
- Installs `agent-browser-chrome.service` (uses `--headless=new` by default on Linux; set `"headless": false` for desktop GUI), `agent-browser-daemon.service`, optional desktop tray, and `.desktop` launcher.
- Legacy SSH CDP tunnel mode (`./scripts/install.sh --remote mbp`) remains supported as a fallback if you prefer tunneling raw CDP over SSH instead of HTTP RPC.

## Troubleshooting Remote HTTP RPC (Linux ↔ macOS)

If an agent reports `Cannot reach remote agent-browser daemon` or `401` on Linux:

1. **Check status on Linux**:
   ```bash
   agent-browser status
   ```
   Verify `mode: remote-http`, `auth: token configured`, and `Daemon: reachable`.
2. **Check macOS host & RPC status**:
   - Check the macOS menu bar tray icon (green dot = Chrome + Daemon + RPC running).
   - Or via SSH:
     ```bash
     ssh mbp 'agent-browser status && agent-browser rpc'
     ```
3. **If you get `401 Unauthorized`**:
   - Re-sync `~/.config/agent-browser/rpc-token` from `mbp` (or rotate with `agent-browser rpc --rotate-token` on `mbp`, restart daemon, and copy to Linux).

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
| Operating mode | `AGENT_BROWSER_MODE` | `mode` | `remote` if `remoteUrl`/`tunnelHost` set, else `local` |
| Named remote target | `AGENT_BROWSER_REMOTE` (`--remote`/`-r`) | `defaultRemote` | `""` (auto if 1 remote) |
| Named remote registry | — | `remotes` | `{}` |
| Remote HTTP RPC URL (client) | `AGENT_BROWSER_REMOTE_URL` | `remoteUrl` | `""` (unset) |
| Remote HTTP RPC token (client) | `AGENT_BROWSER_REMOTE_TOKEN` | `remoteToken` | `~/.config/agent-browser/rpc-token` (`0600`) |
| Enable HTTP RPC server (host) | `AGENT_BROWSER_RPC_ENABLED` | `rpcEnabled` | `false` (`true` on macOS deploy) |
| HTTP RPC server port (host) | `AGENT_BROWSER_RPC_PORT` | `rpcPort` | `9230` |
| HTTP RPC bind hosts (host) | `AGENT_BROWSER_RPC_HOST` | `rpcHosts` | `auto` (`127.0.0.1` + Tailscale IPv4) |
| HTTP RPC auth token (host) | `AGENT_BROWSER_RPC_TOKEN` | `rpcToken` | `~/.config/agent-browser/rpc-token` (`0600`) |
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
agent-browser rpc [--token | --rotate-token]
agent-browser start | stop | restart | restart-daemon | restart-tunnel | chrome | toggle
agent-browser logs [chrome|tunnel|daemon|tray]
agent-browser viewer [--print-url | --token | --rotate-token]

agent-browser open https://example.com
agent-browser new-tab https://example.com
agent-browser tabs [--mine]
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
