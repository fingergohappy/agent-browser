---
name: agent-browser
description: Control the shared persistent Chrome browser via the `agent-browser` CLI (running GUI Chrome on a macOS or Linux desktop host, accessed locally or from headless Linux agents over authenticated Tailscale HTTP JSON-RPC). Use whenever you need to browse web pages with persistent login state (e.g., SaaS dashboards, admin consoles, authenticated web apps), inspect UI, take screenshots, or run web automation across multiple concurrent agents using isolated tabs.
---

# agent-browser: shared persistent Chrome via CLI

`agent-browser` drives a real system Chrome (`~/.mcp-profiles/agent`, persistent logins) through a lightweight Playwright CDP daemon.

- **Topology**:
  - **Browser host (macOS / desktop, e.g. MacBook / Mac mini)**: Runs visible GUI Chrome + Playwright CDP daemon (exposing authenticated HTTP JSON-RPC on `127.0.0.1` + Tailscale IP) + native AppKit menu bar tray managed by `launchd` (auto-starts on login). Chrome CDP binds strictly to `127.0.0.1`.
  - **Headless Linux agents**: Run the thin `agent-browser` CLI only (zero background services), sending Bearer-authenticated HTTP JSON-RPC requests to the browser host over Tailscale. All agent CLI commands (`open`, `snapshot`, `click`, `screenshot`, `upload`, etc.) work identically and read/write files directly on Linux's local filesystem.
- **Multi-agent tab isolation (1-to-N ownership)**: Sessions automatically default to your `TMUX_PANE` (prefixed with hostname in remote HTTP mode, or set `--session <name>` if multiple subagents share a pane). Each session can own **multiple tabs** simultaneously (`new-tab` keeps previously opened tabs locked under your session so other agents cannot steal them), with one active default tab (`*`) and other owned tabs (`+`). Use `--tab <tabId>` for one-off commands on another tab or `select <tabId>` to switch your default tab.

## Standard workflow

0. **Check / choose which machine runs the browser**
   - First check if the configured browser host is already reachable:
     ```bash
     agent-browser status
     ```
   - If the configured host is reachable (`Daemon: reachable`), use it directly.
   - **If the configured host is unreachable, no browser host is running, or the user asks to start `agent-browser` without specifying which machine**:
     - **Ask the user which machine they are currently using / want to run the browser on** (e.g., their MacBook, Mac mini, or another desktop host) instead of guessing or silently starting a random host.
     - Once the user confirms the machine:
       - If it is the default host and its service is stopped, ask the user to start it from that Mac's menu bar tray (or run `ssh <host> 'agent-browser start'` if authorized).
       - If it is a different host, target it per-command / per-session without overwriting global config:
         ```bash
         AGENT_BROWSER_REMOTE_URL=http://<tailscale-ip>:9230 agent-browser status
         # (add AGENT_BROWSER_REMOTE_TOKEN_FILE=... or AGENT_BROWSER_REMOTE_TOKEN=... if that host uses a separate token)
         ```
         Or update `remoteUrl` in `~/.config/agent-browser/config.json` (and sync `~/.config/agent-browser/rpc-token`) if the user wants to switch the default host.

1. **Open or attach to a tab**
   - Open a URL in your own tab (automatically creates a new tab if unbound, never clobbering another agent's page):
     ```bash
     agent-browser open https://example.com
     ```
   - Or explicitly open additional tabs owned by your session (keeps prior tabs owned by you; use `--tab <tabId>` to target any of them without switching your default):
     ```bash
     agent-browser new-tab https://example.com
     agent-browser tabs --mine
     agent-browser --tab t1 snapshot
     ```
   - To inspect a page the user opened manually, list tabs and bind to it:
     ```bash
     agent-browser tabs
     agent-browser select t1
     ```

2. **Inspect with AI snapshot + `find` (prefer over blind guesses)**
   ```bash
   agent-browser snapshot
   agent-browser find "Submit"
   ```
   - `snapshot` outputs the accessibility tree with stable refs like `[ref=e12]`. Very large snapshots automatically save to `~/.cache/agent-browser/snapshots/` and print the path.
   - `find <query>` searches the snapshot with context lines and refs — cheap on large pages.

3. **Interact by ref (`e12`) or Playwright/CSS selector**
   ```bash
   agent-browser click e12
   agent-browser fill e15 "hello"
   agent-browser type e15 "123456" --delay 30
   agent-browser press Enter
   agent-browser select-option e20 "option-value"
   agent-browser upload e25 /path/to/file.pdf
   agent-browser wait --text "Saved"
   agent-browser eval "() => document.title"
   ```
   - `upload` works directly with local Linux file paths in remote HTTP RPC mode (files are streamed to the remote browser automatically).

4. **Screenshots & diagnostics**
   ```bash
   agent-browser screenshot /tmp/page.png
   agent-browser screenshot /tmp/full.png --full-page
   agent-browser console --level error
   agent-browser network --failed
   ```

5. **Troubleshooting remote connectivity (Linux remote HTTP mode)**
   - If the remote daemon is unreachable (e.g., the browser host slept or Chrome/Daemon stopped), run `agent-browser status`, confirm with the user which machine they want to use, and have them wake/start it from the menu bar tray (or run `ssh <host> 'agent-browser start'` if authorized).
   - If `401 Unauthorized` is reported, re-sync `~/.config/agent-browser/rpc-token` from that browser host.

## Rules for concurrent agents

- **Do not shut down the browser when finished**: the user controls closing the browser manually (via the macOS menu bar tray). **Never run `agent-browser stop`** unless the user explicitly asks, and do not automatically run `agent-browser close` at the end of a task (closing the last tab exits Chrome; only use `agent-browser close` if explicitly asked to close a specific extra tab).
- **Never overwrite another agent's tab**: use `open` / `new-tab` with your own session (default `TMUX_PANE`, or `--session <unique-name>`).
- **Avoid hard sleeps**: prefer `agent-browser wait <ref-or-selector>`, `wait --text "..."`, or `wait --url "..."`.
- **If the daemon ever glitches**: restart only the daemon on the **browser host** (via the macOS menu bar tray **重启 Daemon**, or `ssh <host> 'agent-browser restart-daemon'`; in local mode run `agent-browser restart-daemon`) — this preserves Chrome and all logged-in tabs.
- **If a page requires manual login/CAPTCHA/2FA**, run `agent-browser focus` to bring your tab forward on the user's browser window, then stop and ask the user to complete it directly on screen (or in the optional Remote Viewer if enabled via `agent-browser viewer`).
