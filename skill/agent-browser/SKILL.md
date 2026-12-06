---
name: agent-browser
description: Control the shared persistent Chrome browser via the `agent-browser` CLI (running GUI Chrome on macOS or local Linux, bridged to headless Linux agents over an auto-reconnecting SSH CDP tunnel). Use whenever you need to browse web pages with persistent login state (e.g., SaaS dashboards, admin consoles, authenticated web apps), inspect UI, take screenshots, or run web automation across multiple concurrent agents using isolated tabs.
---

# agent-browser: shared persistent Chrome via CLI

`agent-browser` drives a real system Chrome (`~/.mcp-profiles/agent`, persistent logins) through a lightweight Playwright CDP daemon.

- **Topology**:
  - **macOS (`mbp`)**: Runs visible GUI Chrome + Playwright CDP daemon + native AppKit menu bar tray managed by `launchd` (auto-starts on login). Chrome CDP binds strictly to `127.0.0.1`.
  - **Linux (headless server)**: Runs `agent-browser-tunnel.service` (persistent `ssh -L` tunnel to macOS's loopback CDP port) + local `agent-browser-daemon.service` managed by `systemd --user`. All agent CLI commands (`open`, `snapshot`, `click`, `screenshot`, etc.) work identically and save screenshots/snapshots to Linux's local filesystem.
- **Multi-agent tab isolation**: Sessions automatically default to your `TMUX_PANE` (or set `--session <name>` if multiple subagents share a pane). Each session binds to its own tab (`t1`, `t2`, ...).

## Standard workflow

1. **Open or attach to a tab**
   - Open a URL in your own tab (automatically creates a new tab if unbound, never clobbering another agent's page):
     ```bash
     agent-browser open https://example.com
     ```
   - Or explicitly open a fresh tab:
     ```bash
     agent-browser new-tab https://example.com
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
   - Note on `upload` in remote-CDP mode: Chrome runs on the remote macOS host, so file paths passed to `upload` must exist on the browser host (or ask the user to select the file directly in Chrome on macOS).

4. **Screenshots & diagnostics**
   ```bash
   agent-browser screenshot /tmp/page.png
   agent-browser screenshot /tmp/full.png --full-page
   agent-browser console --level error
   agent-browser network --failed
   ```
   - When showing screenshots to the user, present them via the `pix` / image gallery skill instead of printing raw local paths.

5. **Checking & recovering the SSH tunnel (Linux remote mode)**
   - If Chrome CDP is unreachable (e.g., `mbp` slept or network switched):
     ```bash
     agent-browser status           # Check Tunnel, CDP, and Daemon state
     agent-browser logs tunnel      # Inspect SSH tunnel errors
     agent-browser restart-tunnel   # Bounce SSH tunnel
     agent-browser restart-daemon   # Reconnect Playwright daemon (preserves Chrome & tabs)
     ```
   - If `mbp`'s Chrome itself is stopped, ask the user to start it from the macOS menu bar tray (or run `ssh mbp 'agent-browser start'` if authorized).

## Rules for concurrent agents

- **Do not shut down the browser when finished**: the user controls closing the browser manually (via the macOS menu bar tray). **Never run `agent-browser stop`** unless the user explicitly asks, and do not automatically run `agent-browser close` at the end of a task (closing the last tab exits Chrome; only use `agent-browser close` if explicitly asked to close a specific extra tab).
- **Never overwrite another agent's tab**: use `open` / `new-tab` with your own session (default `TMUX_PANE`, or `--session <unique-name>`).
- **Avoid hard sleeps**: prefer `agent-browser wait <ref-or-selector>`, `wait --text "..."`, or `wait --url "..."`.
- **If the daemon ever glitches**, run `agent-browser restart-daemon` — this restarts only the Node daemon while preserving Chrome and all logged-in tabs.
- **If a page requires manual login/CAPTCHA/2FA**, run `agent-browser focus` to bring your tab forward on the user's macOS Chrome window, then stop and ask the user to complete it directly on screen (or in the optional Remote Viewer if enabled via `agent-browser viewer`).
