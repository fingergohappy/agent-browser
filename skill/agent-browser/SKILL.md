---
name: agent-browser
description: Control the shared persistent Chrome browser via the `agent-browser` CLI (backed by headless Chrome + lightweight Playwright CDP daemon + authenticated Remote Viewer on Linux systemd and macOS launchd). Use whenever you need to browse web pages with persistent login state (e.g., SaaS dashboards, admin consoles, authenticated web apps), inspect UI, take screenshots, or run web automation across multiple concurrent agents using isolated tabs.
---

# agent-browser: shared persistent Chrome via CLI + Remote Viewer

`agent-browser` drives a real system Chrome (`~/.mcp-profiles/agent`, persistent logins) through a lightweight Playwright CDP daemon managed by `systemd --user` on Linux or `launchd` on macOS.

- **Headless by default + Remote Viewer**: Chrome runs with `--headless=new` so no physical monitor or X11/Wayland server is required. The daemon also hosts an authenticated web **Remote Viewer** (default port `9223`, bound to `127.0.0.1` and Tailscale IPv4 when present) so the user can watch and interact with the browser (click, scroll, type/Chinese IME, switch tabs, upload files, handle dialogs) from a laptop or phone.
- **Auto-start & persistence**: The first CLI call starts Chrome and Daemon via `systemd --user` (Linux) or `launchd` (macOS). Because the OS service manager owns the processes, they stay alive after you exit until the user stops them (`agent-browser stop`).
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

4. **Screenshots & diagnostics**
   ```bash
   agent-browser screenshot /tmp/page.png
   agent-browser screenshot /tmp/full.png --full-page
   agent-browser console --level error
   agent-browser network --failed
   ```
   - When showing screenshots to the user, present them via the `pix` / image gallery skill instead of printing raw local paths.

5. **Remote Viewer (human supervision & handoff)**
   - Check viewer URLs (safe to run; does not print the raw token):
     ```bash
     agent-browser viewer
     ```
   - If the user asks for a direct one-click login link or token, they can run `agent-browser viewer --print-url` (or read `~/.config/agent-browser/viewer-token`). **Do not paste raw tokens into public logs or shared channels.**
   - In the viewer, the user sees all open tabs (`t1`, `t2`, ... along with each tab's session owner badge), can switch tabs, navigate, click, scroll, type English/Chinese (via the `Input` bar on mobile or direct keyboard/IME on desktop), paste/copy text, upload files, and respond to JS `alert`/`confirm`/`prompt` dialogs.

## Rules for concurrent agents

- **Do not shut down the browser when finished**: the user controls closing the browser manually. **Never run `agent-browser stop`** unless the user explicitly asks, and do not automatically run `agent-browser close` at the end of a task (closing the last tab exits Chrome; only use `agent-browser close` if explicitly asked to close a specific extra tab).
- **Never overwrite another agent's tab**: use `open` / `new-tab` with your own session (default `TMUX_PANE`, or `--session <unique-name>`).
- **Avoid hard sleeps**: prefer `agent-browser wait <ref-or-selector>`, `wait --text "..."`, or `wait --url "..."`.
- **If the daemon ever glitches**, run `agent-browser restart-daemon` — this restarts only the Node daemon (and remote viewer) while preserving Chrome and all logged-in tabs.
- **If a page requires manual login/CAPTCHA/2FA**, run `agent-browser focus` to bring your tab forward, then stop and ask the user to complete it in the **Remote Viewer** (share the tab ID and non-secret viewer URL from `agent-browser viewer`, e.g. `http://<tailscale-ip>:9223/`).
