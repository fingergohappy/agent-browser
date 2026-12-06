# agent-browser

Shared persistent Chrome (`--headless=new`) + lightweight Node/Playwright CDP daemon + authenticated web **Remote Viewer** + Linux `systemd --user` & macOS `launchd` services + optional Linux desktop tray icon + Agent Skill.

## Why

- **No `@playwright/mcp` layer**: One thin Node daemon holds a single `chromium.connectOverCDP` connection over a local Unix socket, avoiding zombie MCP sessions, memory bloat, `127.0.0.1` Host-header 403s, and `.playwright-mcp/` repo pollution.
- **Headless & monitor-free**: Chrome runs with `--headless=new` using your persistent profile (`~/.mcp-profiles/agent`), so it runs reliably on headless Linux servers and silently in the background on macOS without needing X11/Wayland or popping up desktop windows.
- **Remote View & Control (desktop + mobile)**: Built-in CDP screencast viewer (`Page.startScreencast` + `Input.dispatch*`) lets you watch agents work and take over anytime (login, 2FA, CAPTCHA, clicking, scrolling, Chinese/IME typing, tab switching, copy/paste, file upload/download, JS dialogs) from a laptop or phone over Tailscale/LAN.
- **Survives agent exit**: Chrome and Daemon run as independent `systemd --user` units (Linux) or `launchd` LaunchAgents (macOS). First CLI call starts them on demand, detached from the calling agent's shell/tmux pane.
- **Multi-agent tab isolation**: Each agent session (defaulting to `TMUX_PANE` or `--session <name>`) binds to its own `Page` reference (`t1`, `t2`, ...). Closing one tab does not shift other agents' bindings.

## Install

### Linux (headless server or desktop)

Requires Node.js >= 18 and Google Chrome / Chromium.

```bash
./scripts/install.sh
```

This installs:
- `playwright-core` (with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`; uses system Chrome)
- CLI wrapper at `~/.local/bin/agent-browser`
- Auto-generated remote viewer token at `~/.config/agent-browser/viewer-token` (`0600`)
- `systemd --user` units in `~/.config/systemd/user/` (`chrome` & `daemon` on-demand; `tray` only enabled when a graphical display is present and exits cleanly without affecting Chrome/Daemon on headless hosts)
- SVG icons and `.desktop` launcher
- Skill symlinks at `~/.claude/skills/agent-browser` and `~/.gemini/config/skills/agent-browser`

### macOS (Apple Silicon / Intel)

Requires Node.js >= 18 (e.g. `brew install node` or `asdf`/`mise`) and Google Chrome (`/Applications/Google Chrome.app`) or Chromium.

```bash
./scripts/install.sh
```

This installs:
- `playwright-core` (no bundled Chromium download)
- CLI wrapper at `~/.local/bin/agent-browser` (make sure `~/.local/bin` is in your `PATH`, e.g. `export PATH="$HOME/.local/bin:$PATH"` in `~/.zshrc`)
- Auto-generated remote viewer token at `~/.config/agent-browser/viewer-token` (`0600`)
- `launchd` LaunchAgents in `~/Library/LaunchAgents/`:
  - `com.agent-browser.chrome.plist` (on-demand)
  - `com.agent-browser.daemon.plist` (on-demand, auto-restarts on unexpected exit)
- Logs directory at `~/Library/Logs/agent-browser/` (`agent-browser logs [chrome|daemon]`)
- Skill symlinks at `~/.claude/skills/agent-browser` and `~/.gemini/config/skills/agent-browser`

> Note: On macOS, no system tray service is installed (`agent-browser status` reports `Tray: n/a (macOS)`). Use `agent-browser start|stop|status|viewer` or open the Remote Viewer web UI instead.

## Remote Viewer

Start the browser & daemon (or let any agent command auto-start it):

```bash
agent-browser start
agent-browser viewer            # Show listening URLs and token file path
agent-browser viewer --print-url  # Print one-click URL with ?token=...
```

Open the URL from your MacBook or phone (over Tailscale or configured LAN IP):
- Opening `http://<host>:9223/?token=<TOKEN>` validates the token, stores an `HttpOnly; SameSite=Strict` session cookie, and immediately redirects to `/` so the token is stripped from browser history.
- Opening `http://<host>:9223/` without a cookie shows a token login page.
- **Controls**:
  - Top tab bar shows all open tabs (`t1`, `t2`, ...) with agent session owner badges, `+` new tab, and `×` close tab (closing the last tab automatically opens a fresh `about:blank` tab so Chrome stays alive).
  - Address bar + Back / Forward / Reload.
  - **Chinese / IME & Mobile keyboard**: On desktop, click the canvas and type directly (supports CJK IME composition and `Ctrl/Cmd+V` paste, `Ctrl/Cmd+C` copy, `Ctrl/Cmd+A/X/Z`). On mobile (or when preferred), tap **`⌨ Input`** to open the inline text/IME bar + quick keys (`Enter`, `Bksp`, `Tab`, `Esc`, `Paste`).
  - **Touch**: Tap to click, long-press for right-click, swipe to scroll; toggle **`Scroll` / `Drag`** for dragging sliders or text selection.
  - **File upload & download**: Clicking `<input type="file">` opens a remote upload modal; browser downloads appear under the `⇩` Downloads button.
  - **JS dialogs**: `alert` / `confirm` / `prompt` appear as interactive modals when a viewer is connected (and continue auto-dismissing when no viewer is connected).

### Known limitations of CDP Screencast
- Streams page viewports only (not Chrome's native DevTools or extension popups).
- Native OS `<select>` dropdown popups may not render in the compositor stream (DOM-based selects and keyboard navigation work normally).
- Audio is not streamed.

## Configuration & Defaults

Settings can be configured via `~/.config/agent-browser/config.json` or environment variables (env vars take precedence over `config.json`).

Example `~/.config/agent-browser/config.json`:
```json
{
  "headless": true,
  "cdpPort": 9222,
  "windowSize": "1440,900",
  "viewerEnabled": true,
  "viewerPort": 9223,
  "viewerHosts": "auto",
  "viewerQuality": 75
}
```

| Setting | Environment Variable | `config.json` key | Default |
|---|---|---|---|
| Persistent profile dir | `AGENT_BROWSER_PROFILE` | `profileDir` | `~/.mcp-profiles/agent` |
| Chrome CDP port (`127.0.0.1` only) | `AGENT_BROWSER_CDP_PORT` | `cdpPort` | `9222` |
| Headless mode (`--headless=new`) | `AGENT_BROWSER_HEADLESS` | `headless` | `true` (`1`) |
| Initial Chrome window size | `AGENT_BROWSER_WINDOW_SIZE` | `windowSize` | `1440,900` |
| Chrome binary path | `AGENT_BROWSER_BIN` | `chromeBin` | Auto-detected per OS |
| Extra Chrome flags | `AGENT_BROWSER_CHROME_ARGS` | `chromeArgs` | `[]` |
| Enable Remote Viewer | `AGENT_BROWSER_VIEWER_ENABLED` | `viewerEnabled` | `true` (`1`) |
| Remote Viewer port | `AGENT_BROWSER_VIEWER_PORT` | `viewerPort` | `9223` |
| Remote Viewer bind hosts | `AGENT_BROWSER_VIEWER_HOST` | `viewerHosts` | `auto` (`127.0.0.1` + Tailscale IPv4) |
| Remote Viewer auth token | `AGENT_BROWSER_VIEWER_TOKEN` | `viewerToken` | `~/.config/agent-browser/viewer-token` (auto-generated, `0600`) |
| Stream JPEG quality (20–95) | `AGENT_BROWSER_VIEWER_QUALITY` | `viewerQuality` | `75` |
| Download staging dir | `AGENT_BROWSER_DOWNLOAD_DIR` | `downloadDir` | `~/.cache/agent-browser/downloads` |
| Config directory | `AGENT_BROWSER_CONFIG_DIR` | — | `~/.config/agent-browser` |

`viewerHosts` / `AGENT_BROWSER_VIEWER_HOST` values:
- `auto` (default): binds `127.0.0.1` + auto-detected Tailscale IPv4 (`100.64.0.0/10` on `tailscale*`/`utun*`). Never binds `0.0.0.0` by default.
- `lan`: binds `127.0.0.1` + Tailscale IPv4 + private LAN IPv4s (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`).
- `localhost`: binds `127.0.0.1` only.
- Explicit IP(s): comma-separated string or JSON array, e.g. `"127.0.0.1,10.77.88.105"`.

## Security Model

- **CDP (`127.0.0.1:9222`)** always binds loopback only.
- **Daemon Unix socket** is `0600` inside a `0700` user runtime directory.
- **Remote Viewer** defaults to `127.0.0.1` + Tailscale interface only (never `0.0.0.0` unless explicitly configured), requires the random secret token in `~/.config/agent-browser/viewer-token` (`0600`, never committed to git), compares tokens in constant time, rate-limits failed auth attempts per IP, uses `HttpOnly; SameSite=Strict` cookies, and rejects cross-origin WebSocket/POST requests.
- Rotate the token anytime with:
  ```bash
  agent-browser viewer --rotate-token && agent-browser restart-daemon
  ```

## Common Commands

```bash
agent-browser status
agent-browser viewer [--print-url | --token | --rotate-token]
agent-browser start | stop | restart | restart-daemon | chrome | toggle
agent-browser logs [chrome|daemon|tray]

agent-browser open https://example.com
agent-browser new-tab https://example.com
agent-browser tabs
agent-browser select t1 [--focus]
agent-browser snapshot [--depth N]
agent-browser find "Sign in"
agent-browser click e12
agent-browser fill e15 "hello"
agent-browser screenshot /tmp/out.png [--full-page]
agent-browser console --level error
agent-browser network --failed
agent-browser close
```
