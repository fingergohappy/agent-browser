# agent-browser

Shared persistent Chrome + lightweight Node/Playwright CDP daemon + `systemd --user` services + GTK3/Noctalia system tray icon + `.desktop` launcher + Agent Skill.

## Why

- **No `@playwright/mcp` layer**: One thin Node daemon holds a single `chromium.connectOverCDP` connection over Unix socket (`$XDG_RUNTIME_DIR/agent-browser/daemon.sock`), avoiding zombie MCP sessions, memory bloat, `127.0.0.1` Host-header 403s, and `.playwright-mcp/` repo pollution.
- **Survives agent exit**: Chrome and Daemon run as independent `systemd --user` services (`agent-browser-chrome.service`, `agent-browser-daemon.service`). First CLI call starts them via `flock` + `systemctl --user start`, completely detached from the calling agent's cgroup/tmux pane.
- **Multi-agent tab isolation**: Each agent session (defaulting to `TMUX_PANE` or `--session <name>`) binds to its own `Page` reference (`t1`, `t2`, ...). Closing one tab does not shift other agents' bindings, and normal actions do not fight for window focus.
- **Manual desktop control**: Always-on lightweight tray icon (`agent-browser-tray.service`, ~15 MB) + `.desktop` launcher (`Agent Browser`) let you see live status/tab count and start/stop/restart anytime. Chrome & Daemon are **not** enabled on boot.

## Install

```bash
./scripts/install.sh
```

This installs:
- `playwright-core` (no bundled Chromium download; uses system `/usr/bin/google-chrome` with `~/.mcp-profiles/agent`)
- CLI wrapper at `~/.local/bin/agent-browser`
- SVG icons in `~/.local/share/icons/hicolor/scalable/apps/`
- `systemd --user` units in `~/.config/systemd/user/` (enables & starts tray only)
- Desktop launcher at `~/.local/share/applications/agent-browser.desktop`
- Skill symlinks at `~/.claude/skills/agent-browser` and `~/.gemini/config/skills/agent-browser`

## Common Commands

```bash
agent-browser status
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
