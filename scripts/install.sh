#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${HOME}"
UID_NUM="$(id -u)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/${UID_NUM}}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/${UID_NUM}/bus}"

# Resolve real Node binary
NODE_BIN=""
if command -v asdf >/dev/null 2>&1; then
  NODE_BIN="$(asdf which node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "Error: node not found." >&2
  exit 1
fi

# Resolve Chrome binary
CHROME_BIN="${AGENT_BROWSER_BIN:-}"
if [ -z "$CHROME_BIN" ]; then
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
if [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; then
  echo "Error: Chrome binary not found. Set AGENT_BROWSER_BIN." >&2
  exit 1
fi

echo "Project: $PROJECT_DIR"
echo "Node:    $NODE_BIN"
echo "Chrome:  $CHROME_BIN"

# 1. Install playwright-core if missing
if [ ! -d "$PROJECT_DIR/node_modules/playwright-core" ]; then
  echo "Installing playwright-core..."
  (cd "$PROJECT_DIR" && NODE_OPTIONS=--dns-result-order=ipv4first PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev)
fi

chmod +x "$PROJECT_DIR/bin/agent-browser" "$PROJECT_DIR/tray/agent-browser-tray.py" "$PROJECT_DIR/scripts/install.sh"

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

# 3. Install SVG icons
ICON_DIR="$HOME_DIR/.local/share/icons/hicolor/scalable/apps"
mkdir -p "$ICON_DIR"
cp -f "$PROJECT_DIR/assets/agent-browser.svg" "$ICON_DIR/"
cp -f "$PROJECT_DIR/assets/agent-browser-active.svg" "$ICON_DIR/"
cp -f "$PROJECT_DIR/assets/agent-browser-idle.svg" "$ICON_DIR/"
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$HOME_DIR/.local/share/icons/hicolor" >/dev/null 2>&1 || true
fi
echo "Installed icons: $ICON_DIR"

# 4. Render & install systemd --user units
SYSTEMD_DIR="$HOME_DIR/.config/systemd/user"
mkdir -p "$SYSTEMD_DIR"
render_tmpl() {
  local src="$1" dst="$2"
  sed \
    -e "s|@PROJECT_DIR@|$PROJECT_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" \
    -e "s|@CHROME_BIN@|$CHROME_BIN|g" \
    -e "s|@BIN_WRAPPER@|$BIN_WRAPPER|g" \
    "$src" >"$dst"
}
render_tmpl "$PROJECT_DIR/systemd/agent-browser-chrome.service.tmpl" "$SYSTEMD_DIR/agent-browser-chrome.service"
render_tmpl "$PROJECT_DIR/systemd/agent-browser-daemon.service.tmpl" "$SYSTEMD_DIR/agent-browser-daemon.service"
render_tmpl "$PROJECT_DIR/systemd/agent-browser-tray.service.tmpl" "$SYSTEMD_DIR/agent-browser-tray.service"

systemctl --user daemon-reload
# Enable & start tray only; keep Chrome & Daemon on-demand
systemctl --user enable --now agent-browser-tray.service
systemctl --user restart agent-browser-tray.service
echo "Installed systemd units (tray enabled & running; chrome/daemon on-demand)"

# 5. Render & install .desktop launcher
APP_DIR="$HOME_DIR/.local/share/applications"
mkdir -p "$APP_DIR"
render_tmpl "$PROJECT_DIR/desktop/agent-browser.desktop.tmpl" "$APP_DIR/agent-browser.desktop"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
fi
echo "Installed desktop entry: $APP_DIR/agent-browser.desktop"

# 6. Symlink skill into Claude & Gemini skill directories
for skill_parent in "$HOME_DIR/.claude/skills" "$HOME_DIR/.gemini/config/skills"; do
  if [ -d "$skill_parent" ]; then
    ln -sfn "$PROJECT_DIR/skill/agent-browser" "$skill_parent/agent-browser"
    echo "Linked skill: $skill_parent/agent-browser -> $PROJECT_DIR/skill/agent-browser"
  fi
done

# 7. Ensure git repo initialized
if [ ! -d "$PROJECT_DIR/.git" ]; then
  git -C "$PROJECT_DIR" init -q
  echo "Initialized git repository in $PROJECT_DIR"
fi

echo "Done! Run 'agent-browser status' to check."
