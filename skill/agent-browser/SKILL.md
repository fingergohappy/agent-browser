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
   - First inspect all configured browser hosts and local status (probes every entry in `config.json` `remotes` plus `local`):
     ```bash
     agent-browser remotes
     agent-browser status
     ```
   - If multiple remotes are configured (or the user hasn't specified which machine/mode, or the default host is unreachable):
     - **Ask the user first** using the live `agent-browser remotes` list (e.g., `mbp`, another remote Mac, local GUI on `ffl` via `NOOP-1` + `fvnc`, or local headless mode `--headless=new` if the user explicitly says "无头模式" / headless) instead of guessing or silently starting Chrome.
   - Target the chosen host cleanly:
     - **Per-command or per-session** (without overwriting global config):
       ```bash
       agent-browser --remote mbp open https://example.com
       # or set AGENT_BROWSER_REMOTE=mbp in this shell/pane
       # or switch default persistently:
       agent-browser use mbp      # or: agent-browser use local
       ```
     - If a remote Mac host is stopped, ask the user to start it from that Mac's menu bar tray (or run `ssh <host> 'agent-browser start'` if authorized).
     - If targeting an unlisted host ad-hoc:
       ```bash
       AGENT_BROWSER_REMOTE_URL=http://<tailscale-ip>:9230 agent-browser status
       ```
     - If running locally on Linux (`ffl`):
       ```bash
       # Local GUI (default when config.json has "headless": false)
       agent-browser --remote local start
       # Local headless (only when the user asks for "无头模式" / headless)
       AGENT_BROWSER_HEADLESS=true agent-browser --remote local start
       ```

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
   - When presenting captured screenshots to the user, pass the PNG path to `pix show` (if `pix` is installed) instead of replying with raw local filesystem paths.

5. **Troubleshooting remote connectivity (Linux remote HTTP mode)**
   - If the remote daemon is unreachable (e.g., the browser host slept or Chrome/Daemon stopped), run `agent-browser status`, confirm with the user which machine they want to use, and have them wake/start it from the menu bar tray (or run `ssh <host> 'agent-browser start'` if authorized).
   - If `401 Unauthorized` is reported, re-sync `~/.config/agent-browser/rpc-token` from that browser host.

## Rules for concurrent agents

- **Do not shut down the browser when finished**: the user controls closing the browser manually (via the macOS menu bar tray). **Never run `agent-browser stop`** unless the user explicitly asks, and do not automatically run `agent-browser close` at the end of a task (closing the last tab exits Chrome; only use `agent-browser close` if explicitly asked to close a specific extra tab).
- **Never overwrite another agent's tab**: use `open` / `new-tab` with your own session (default `TMUX_PANE`, or `--session <unique-name>`).
- **Avoid hard sleeps**: prefer `agent-browser wait <ref-or-selector>`, `wait --text "..."`, or `wait --url "..."`.
- **If the daemon ever glitches**: restart only the daemon on the **browser host** (via the macOS menu bar tray **重启 Daemon**, or `ssh <host> 'agent-browser restart-daemon'`; in local mode run `agent-browser restart-daemon`) — this preserves Chrome and all logged-in tabs.
- **If a page requires manual login/CAPTCHA/2FA**, run `agent-browser focus` to bring your tab forward on the user's browser window, then stop and ask the user to complete it directly on screen (or in the optional Remote Viewer if enabled via `agent-browser viewer`).
