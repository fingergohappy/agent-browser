#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${HOME}"
OS_NAME="$(uname -s)"

# Resolve real Node binary (works on both Linux and macOS)
NODE_BIN=""
if command -v asdf >/dev/null 2>&1; then
  NODE_BIN="$(asdf which node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  if command -v mise >/dev/null 2>&1; then
    NODE_BIN="$(mise which node 2>/dev/null || true)"
  fi
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  CANDIDATE_NODE="$(command -v node 2>/dev/null || true)"
  if [ -z "$CANDIDATE_NODE" ] && [ "$OS_NAME" = "Darwin" ]; then
    for p in /opt/homebrew/bin/node /usr/local/bin/node; do
      if [ -x "$p" ]; then
        CANDIDATE_NODE="$p"
        break
      fi
    done
  fi
  if [ -n "$CANDIDATE_NODE" ] && [ -x "$CANDIDATE_NODE" ]; then
    NODE_BIN="$("$CANDIDATE_NODE" -e 'console.log(require("node:fs").realpathSync(process.execPath))' 2>/dev/null || echo "$CANDIDATE_NODE")"
  fi
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "Error: node not found. Install Node.js (>= 18) first." >&2
  exit 1
fi

# Resolve Chrome binary by platform
CHROME_BIN="${AGENT_BROWSER_BIN:-}"
if [ -z "$CHROME_BIN" ]; then
  if [ "$OS_NAME" = "Darwin" ]; then
    for c in \
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary" \
      "/Applications/Chromium.app/Contents/MacOS/Chromium" \
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
      "/opt/homebrew/bin/chromium" \
      "/usr/local/bin/chromium"; do
      if [ -x "$c" ]; then
        CHROME_BIN="$c"
        break
      fi
    done
  else
    for c in google-chrome google-chrome-stable chromium chromium-browser /usr/bin/google-chrome /opt/google/chrome/chrome; do
      if command -v "$c" >/dev/null 2>&1; then
        CHROME_BIN="$(command -v "$c")"
        break
      elif [ -x "$c" ]; then
        CHROME_BIN="$c"
        break
      fi
    done
  fi
fi
if [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; then
  echo "Error: Chrome/Chromium binary not found. Set AGENT_BROWSER_BIN." >&2
  exit 1
fi

echo "OS:      $OS_NAME"
echo "Project: $PROJECT_DIR"
echo "Node:    $NODE_BIN"
echo "Chrome:  $CHROME_BIN"

# 1. Install playwright-core if missing
if [ ! -d "$PROJECT_DIR/node_modules/playwright-core" ]; then
  echo "Installing playwright-core..."
  (cd "$PROJECT_DIR" && NODE_OPTIONS=--dns-result-order=ipv4first PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev)
fi

chmod +x \
  "$PROJECT_DIR/bin/agent-browser" \
  "$PROJECT_DIR/src/chrome-launcher.mjs" \
  "$PROJECT_DIR/tray/agent-browser-tray.py" \
  "$PROJECT_DIR/scripts/install.sh"

# 2. Install CLI wrapper in ~/.local/bin/agent-browser
BIN_DIR="$HOME_DIR/.local/bin"
BIN_WRAPPER="$BIN_DIR/agent-browser"
mkdir -p "$BIN_DIR"
cat >"$BIN_WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$PROJECT_DIR/bin/agent-browser" "\$@"
EOF
chmod +x "$BIN_WRAPPER"
echo "Installed CLI wrapper: $BIN_WRAPPER"

# 3. Ensure remote viewer token exists in ~/.config/agent-browser/viewer-token (0600)
CONFIG_DIR="${AGENT_BROWSER_CONFIG_DIR:-$HOME_DIR/.config/agent-browser}"
TOKEN_FILE="$CONFIG_DIR/viewer-token"
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"
if [ ! -s "$TOKEN_FILE" ]; then
  "$NODE_BIN" -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const token = crypto.randomBytes(24).toString("base64url");
    fs.writeFileSync(process.argv[1], token + "\n", { mode: 0o600 });
    fs.chmodSync(process.argv[1], 0o600);
  ' "$TOKEN_FILE"
  echo "Generated viewer auth token: $TOKEN_FILE (mode 0600)"
else
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
  echo "Using existing viewer auth token: $TOKEN_FILE"
fi

render_tmpl() {
  local src="$1" dst="$2"
  local node_dir
  node_dir="$(dirname "$NODE_BIN")"
  local launchd_path="${node_dir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  sed \
    -e "s|@PROJECT_DIR@|$PROJECT_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" \
    -e "s|@CHROME_BIN@|$CHROME_BIN|g" \
    -e "s|@BIN_WRAPPER@|$BIN_WRAPPER|g" \
    -e "s|@HOME_DIR@|$HOME_DIR|g" \
    -e "s|@LOG_DIR@|${LOG_DIR:-}|g" \
    -e "s|@LAUNCHD_PATH@|$launchd_path|g" \
    "$src" >"$dst"
}

if [ "$OS_NAME" = "Linux" ]; then
  UID_NUM="$(id -u)"
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/${UID_NUM}}"
  export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/${UID_NUM}/bus}"

  # 4a. Install SVG icons
  ICON_DIR="$HOME_DIR/.local/share/icons/hicolor/scalable/apps"
  mkdir -p "$ICON_DIR"
  cp -f "$PROJECT_DIR/assets/agent-browser.svg" "$ICON_DIR/"
  cp -f "$PROJECT_DIR/assets/agent-browser-active.svg" "$ICON_DIR/"
  cp -f "$PROJECT_DIR/assets/agent-browser-idle.svg" "$ICON_DIR/"
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t "$HOME_DIR/.local/share/icons/hicolor" >/dev/null 2>&1 || true
  fi
  echo "Installed icons: $ICON_DIR"

  # 4b. Render & install systemd --user units
  SYSTEMD_DIR="$HOME_DIR/.config/systemd/user"
  mkdir -p "$SYSTEMD_DIR"
  render_tmpl "$PROJECT_DIR/systemd/agent-browser-chrome.service.tmpl" "$SYSTEMD_DIR/agent-browser-chrome.service"
  render_tmpl "$PROJECT_DIR/systemd/agent-browser-daemon.service.tmpl" "$SYSTEMD_DIR/agent-browser-daemon.service"
  render_tmpl "$PROJECT_DIR/systemd/agent-browser-tray.service.tmpl" "$SYSTEMD_DIR/agent-browser-tray.service"

  systemctl --user daemon-reload
  # Enable tray only if a graphical session is available; never fail headless installs.
  if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    systemctl --user enable --now agent-browser-tray.service >/dev/null 2>&1 || true
    systemctl --user restart agent-browser-tray.service >/dev/null 2>&1 || true
    echo "Installed systemd units (chrome/daemon on-demand; tray enabled for graphical session)"
  else
    systemctl --user disable agent-browser-tray.service >/dev/null 2>&1 || true
    echo "Installed systemd units (headless mode: chrome/daemon on-demand; tray skipped)"
  fi

  # 4c. Render & install .desktop launcher
  APP_DIR="$HOME_DIR/.local/share/applications"
  mkdir -p "$APP_DIR"
  render_tmpl "$PROJECT_DIR/desktop/agent-browser.desktop.tmpl" "$APP_DIR/agent-browser.desktop"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
  fi
  echo "Installed desktop entry: $APP_DIR/agent-browser.desktop"

elif [ "$OS_NAME" = "Darwin" ]; then
  # 4. Render & install macOS LaunchAgents
  LAUNCH_DIR="$HOME_DIR/Library/LaunchAgents"
  LOG_DIR="$HOME_DIR/Library/Logs/agent-browser"
  mkdir -p "$LAUNCH_DIR" "$LOG_DIR"

  render_tmpl "$PROJECT_DIR/launchd/com.agent-browser.chrome.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.chrome.plist"
  render_tmpl "$PROJECT_DIR/launchd/com.agent-browser.daemon.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.daemon.plist"
  echo "Installed LaunchAgents: $LAUNCH_DIR/com.agent-browser.{chrome,daemon}.plist"
  echo "Logs directory:         $LOG_DIR"

  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\" in ~/.zshrc)."
      ;;
  esac
else
  echo "Warning: unsupported OS '$OS_NAME'; skipped service manager installation." >&2
fi

# 5. Symlink skill into Claude & Gemini skill directories
for skill_parent in "$HOME_DIR/.claude/skills" "$HOME_DIR/.gemini/config/skills"; do
  if [ -d "$skill_parent" ]; then
    ln -sfn "$PROJECT_DIR/skill/agent-browser" "$skill_parent/agent-browser"
    echo "Linked skill: $skill_parent/agent-browser -> $PROJECT_DIR/skill/agent-browser"
  fi
done

echo "Done! Run 'agent-browser start' then 'agent-browser viewer' to open the remote viewer."
