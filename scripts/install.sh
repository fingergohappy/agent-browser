#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${HOME}"
OS_NAME="$(uname -s)"

# Optional CLI flags:
#   ./scripts/install.sh                                          (local mode, or respects existing config.json)
#   ./scripts/install.sh --remote-url <http://host:port> [--remote-token <token>]
#   ./scripts/install.sh --remote <ssh-host> [--remote-port <port>] [--cdp-port <port>]
#   ./scripts/install.sh --local [--rpc [--rpc-port <port>] [--rpc-hosts <spec>]]
#   ./scripts/install.sh --no-start
INSTALL_MODE=""
REMOTE_URL_ARG=""
REMOTE_TOKEN_ARG=""
REMOTE_HOST_ARG=""
REMOTE_PORT_ARG=""
CDP_PORT_ARG=""
RPC_ENABLED_ARG=""
RPC_PORT_ARG=""
RPC_HOSTS_ARG=""
NO_START=0
SKIP_SKILLS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --remote-url)
      INSTALL_MODE="remote"
      REMOTE_URL_ARG="${2:?--remote-url requires an HTTP(S) URL (e.g. http://100.109.186.41:9230)}"
      shift 2
      ;;
    --remote-token)
      REMOTE_TOKEN_ARG="${2:?--remote-token requires a bearer token}"
      shift 2
      ;;
    --remote)
      INSTALL_MODE="remote"
      REMOTE_HOST_ARG="${2:?--remote requires an SSH host alias (e.g. mbp)}"
      shift 2
      ;;
    --remote-port)
      REMOTE_PORT_ARG="${2:?--remote-port requires a port number}"
      shift 2
      ;;
    --cdp-port)
      CDP_PORT_ARG="${2:?--cdp-port requires a port number}"
      shift 2
      ;;
    --rpc)
      RPC_ENABLED_ARG="1"
      shift
      ;;
    --rpc-port)
      RPC_PORT_ARG="${2:?--rpc-port requires a port number}"
      shift 2
      ;;
    --rpc-hosts)
      RPC_HOSTS_ARG="${2:?--rpc-hosts requires a host spec (auto, tailscale, lan, localhost, or IPs)}"
      shift 2
      ;;
    --local)
      INSTALL_MODE="local"
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --skip-skills)
      SKIP_SKILLS=1
      shift
      ;;
    -h|--help)
      echo "Usage: ./scripts/install.sh [--local [--rpc] [--rpc-port <port>] [--rpc-hosts <spec>] | --remote-url <http://host:port> [--remote-token <token>] | --remote <ssh-host> [--remote-port <port>] [--cdp-port <port>]] [--no-start] [--skip-skills]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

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

CONFIG_DIR="${AGENT_BROWSER_CONFIG_DIR:-$HOME_DIR/.config/agent-browser}"
CONFIG_FILE="$CONFIG_DIR/config.json"
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

# If mode / remote / rpc / port flags were passed, persist them to config.json cleanly
if [ -n "$INSTALL_MODE" ] || [ -n "$REMOTE_URL_ARG" ] || [ -n "$REMOTE_HOST_ARG" ] || [ -n "$REMOTE_PORT_ARG" ] || [ -n "$CDP_PORT_ARG" ] || [ -n "$RPC_ENABLED_ARG" ] || [ -n "$RPC_PORT_ARG" ] || [ -n "$RPC_HOSTS_ARG" ]; then
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [cfgFile, mode, rurl, host, rport, cport, rpcEn, rpcPort, rpcHosts] = process.argv.slice(1);
    let cfg = {};
    try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) || {}; } catch {}
    if (mode) cfg.mode = mode;
    if (rurl) {
      cfg.remoteUrl = rurl.replace(/\/+$/, "");
      delete cfg.tunnelHost;
      delete cfg.tunnelRemotePort;
      delete cfg.tunnelRemoteHost;
    }
    if (host) {
      cfg.tunnelHost = host;
      delete cfg.remoteUrl;
    }
    if (rport) cfg.tunnelRemotePort = Number(rport);
    if (cport) cfg.cdpPort = Number(cport);
    if (rpcEn === "1") cfg.rpcEnabled = true;
    if (rpcPort) cfg.rpcPort = Number(rpcPort);
    if (rpcHosts) cfg.rpcHosts = rpcHosts;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(cfgFile, 0o600);
  ' "$CONFIG_FILE" "$INSTALL_MODE" "$REMOTE_URL_ARG" "$REMOTE_HOST_ARG" "$REMOTE_PORT_ARG" "$CDP_PORT_ARG" "$RPC_ENABLED_ARG" "$RPC_PORT_ARG" "$RPC_HOSTS_ARG"
fi

if [ -n "$REMOTE_TOKEN_ARG" ]; then
  RPC_TOKEN_FILE="$CONFIG_DIR/rpc-token"
  umask 077
  printf '%s\n' "$REMOTE_TOKEN_ARG" >"$RPC_TOKEN_FILE"
  chmod 600 "$RPC_TOKEN_FILE"
  echo "Saved remote RPC token to $RPC_TOKEN_FILE (0600)"
fi

# Determine effective mode and transport from env / config.json
read -r EFFECTIVE_MODE EFFECTIVE_TRANSPORT <<EOF
$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const cfgFile = process.argv[1];
  let cfg = {};
  try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) || {}; } catch {}
  const rurl = String(process.env.AGENT_BROWSER_REMOTE_URL || cfg.remoteUrl || "").trim();
  const thost = String(process.env.AGENT_BROWSER_TUNNEL_HOST || cfg.tunnelHost || "").trim();
  const mRaw = String(process.env.AGENT_BROWSER_MODE || cfg.mode || "").trim().toLowerCase();
  const mode = (mRaw === "remote" || mRaw === "local") ? mRaw : (rurl || thost ? "remote" : "local");
  const transport = mode !== "remote" ? "local" : (rurl ? "http" : "ssh");
  console.log(`${mode} ${transport}`);
' "$CONFIG_FILE")
EOF

# Resolve Chrome binary (required only in local mode)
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
if [ "$EFFECTIVE_MODE" = "local" ] && { [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; }; then
  echo "Error: Chrome/Chromium binary not found. Set AGENT_BROWSER_BIN or use --remote <ssh-host>." >&2
  exit 1
fi

echo "OS:        $OS_NAME"
echo "Mode:      $EFFECTIVE_MODE ($EFFECTIVE_TRANSPORT)"
echo "Project:   $PROJECT_DIR"
echo "Node:      $NODE_BIN"
if [ -n "$CHROME_BIN" ]; then
  echo "Chrome:    $CHROME_BIN"
fi

# 1. Install playwright-core if needed (not required for thin HTTP remote CLI)
if [ "$EFFECTIVE_TRANSPORT" != "http" ] && [ ! -d "$PROJECT_DIR/node_modules/playwright-core" ]; then
  echo "Installing playwright-core..."
  (cd "$PROJECT_DIR" && NODE_OPTIONS=--dns-result-order=ipv4first PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev)
fi

chmod +x \
  "$PROJECT_DIR/bin/agent-browser" \
  "$PROJECT_DIR/src/chrome-launcher.mjs" \
  "$PROJECT_DIR/src/tunnel-launcher.mjs" \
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

render_tmpl() {
  local src="$1" dst="$2"
  local node_dir
  node_dir="$(dirname "$NODE_BIN")"
  local launchd_path="${node_dir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  sed \
    -e "s|@PROJECT_DIR@|$PROJECT_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" \
    -e "s|@CHROME_BIN@|${CHROME_BIN:-/usr/bin/google-chrome}|g" \
    -e "s|@BIN_WRAPPER@|$BIN_WRAPPER|g" \
    -e "s|@TRAY_BIN@|${TRAY_BIN:-}|g" \
    -e "s|@HOME_DIR@|$HOME_DIR|g" \
    -e "s|@LOG_DIR@|${LOG_DIR:-}|g" \
    -e "s|@LAUNCHD_PATH@|$launchd_path|g" \
    "$src" >"$dst"
}

if [ "$OS_NAME" = "Linux" ]; then
  UID_NUM="$(id -u)"
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/${UID_NUM}}"
  export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/${UID_NUM}/bus}"

  if [ "$EFFECTIVE_TRANSPORT" = "http" ]; then
    # Remote HTTP RPC mode: zero background services needed on Linux!
    for u in agent-browser-daemon.service agent-browser-tunnel.service agent-browser-chrome.service agent-browser-tray.service; do
      systemctl --user disable --now "$u" >/dev/null 2>&1 || true
      systemctl --user reset-failed "$u" >/dev/null 2>&1 || true
    done
    echo "Configured Linux in remote HTTP RPC mode (zero background services; tunnel/daemon/chrome disabled)"
  else
    # 3a. Install SVG icons
    ICON_DIR="$HOME_DIR/.local/share/icons/hicolor/scalable/apps"
    mkdir -p "$ICON_DIR"
    cp -f "$PROJECT_DIR/assets/agent-browser.svg" "$ICON_DIR/"
    cp -f "$PROJECT_DIR/assets/agent-browser-active.svg" "$ICON_DIR/"
    cp -f "$PROJECT_DIR/assets/agent-browser-idle.svg" "$ICON_DIR/"
    if command -v gtk-update-icon-cache >/dev/null 2>&1; then
      gtk-update-icon-cache -f -t "$HOME_DIR/.local/share/icons/hicolor" >/dev/null 2>&1 || true
    fi

    # 3b. Render & install systemd --user units
    SYSTEMD_DIR="$HOME_DIR/.config/systemd/user"
    mkdir -p "$SYSTEMD_DIR"
    render_tmpl "$PROJECT_DIR/systemd/agent-browser-chrome.service.tmpl" "$SYSTEMD_DIR/agent-browser-chrome.service"
    render_tmpl "$PROJECT_DIR/systemd/agent-browser-tunnel.service.tmpl" "$SYSTEMD_DIR/agent-browser-tunnel.service"
    render_tmpl "$PROJECT_DIR/systemd/agent-browser-tray.service.tmpl" "$SYSTEMD_DIR/agent-browser-tray.service"

    if [ "$EFFECTIVE_MODE" = "remote" ]; then
      render_tmpl "$PROJECT_DIR/systemd/agent-browser-daemon-remote.service.tmpl" "$SYSTEMD_DIR/agent-browser-daemon.service"
    else
      render_tmpl "$PROJECT_DIR/systemd/agent-browser-daemon.service.tmpl" "$SYSTEMD_DIR/agent-browser-daemon.service"
    fi

    systemctl --user daemon-reload

    if [ "$EFFECTIVE_MODE" = "remote" ]; then
      # Legacy SSH remote mode: disable local Chrome, enable persistent SSH tunnel & daemon
      systemctl --user disable --now agent-browser-chrome.service >/dev/null 2>&1 || true
      systemctl --user reset-failed agent-browser-chrome.service >/dev/null 2>&1 || true
      systemctl --user enable agent-browser-tunnel.service agent-browser-daemon.service >/dev/null 2>&1 || true
      if [ "$NO_START" -eq 0 ]; then
        systemctl --user restart agent-browser-tunnel.service || true
        systemctl --user restart agent-browser-daemon.service || true
      fi
      echo "Installed systemd units (remote SSH mode: tunnel + daemon enabled; local chrome disabled)"
    else
      systemctl --user disable --now agent-browser-tunnel.service >/dev/null 2>&1 || true
      echo "Installed systemd units (local mode: chrome + daemon on-demand)"
    fi

    # Enable tray only if a graphical session is available; never fail headless installs.
    if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
      systemctl --user enable --now agent-browser-tray.service >/dev/null 2>&1 || true
      systemctl --user restart agent-browser-tray.service >/dev/null 2>&1 || true
    else
      systemctl --user disable --now agent-browser-tray.service >/dev/null 2>&1 || true
    fi

    # 3c. Render & install .desktop launcher
    APP_DIR="$HOME_DIR/.local/share/applications"
    mkdir -p "$APP_DIR"
    render_tmpl "$PROJECT_DIR/desktop/agent-browser.desktop.tmpl" "$APP_DIR/agent-browser.desktop"
    if command -v update-desktop-database >/dev/null 2>&1; then
      update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
    fi
  fi

elif [ "$OS_NAME" = "Darwin" ]; then
  # 3. Build native macOS menu bar tray (AppKit/Cocoa via clang, zero external dependencies)
  LAUNCH_DIR="$HOME_DIR/Library/LaunchAgents"
  LOG_DIR="$HOME_DIR/Library/Logs/agent-browser"
  LIBEXEC_DIR="$HOME_DIR/.local/libexec/agent-browser"
  TRAY_BIN="$LIBEXEC_DIR/agent-browser-tray"
  TRAY_INSTALLED=0
  mkdir -p "$LAUNCH_DIR" "$LOG_DIR" "$LIBEXEC_DIR"

  if command -v clang >/dev/null 2>&1; then
    echo "Building native macOS menu bar tray ($TRAY_BIN)..."
    if clang -fobjc-arc -O2 -Wall -Wextra -framework Cocoa \
      "$PROJECT_DIR/tray/macos/AgentBrowserTray.m" -o "$TRAY_BIN"; then
      chmod +x "$TRAY_BIN"
      render_tmpl "$PROJECT_DIR/launchd/com.agent-browser.tray.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.tray.plist"
      TRAY_INSTALLED=1
      echo "Built menu bar tray: $TRAY_BIN"
    else
      echo "Warning: clang build failed; continuing without menu bar tray." >&2
    fi
  elif [ -f "$PROJECT_DIR/bin/agent-browser-tray" ]; then
    echo "Installing prebuilt macOS menu bar tray ($TRAY_BIN)..."
    cp -f "$PROJECT_DIR/bin/agent-browser-tray" "$TRAY_BIN"
    chmod +x "$TRAY_BIN"
    xattr -d com.apple.quarantine "$TRAY_BIN" >/dev/null 2>&1 || true
    render_tmpl "$PROJECT_DIR/launchd/com.agent-browser.tray.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.tray.plist"
    TRAY_INSTALLED=1
    echo "Installed prebuilt menu bar tray: $TRAY_BIN"
  else
    echo "Warning: clang not found; skipping macOS menu bar tray (install Xcode Command Line Tools via 'xcode-select --install' or use a GitHub Release tarball)." >&2
  fi

  # 4. Render & install macOS LaunchAgents (auto-start on login via RunAtLoad=true)
  render_tmpl "$PROJECT_DIR/launchd/com.agent-browser.chrome.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.chrome.plist"
  render_tmpl "$PROJECT_DIR/launchd/com.agent-browser.daemon.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.daemon.plist"
  echo "Installed LaunchAgents (RunAtLoad=true): $LAUNCH_DIR/com.agent-browser.{chrome,daemon}.plist"
  echo "Logs directory: $LOG_DIR"

  if [ "$NO_START" -eq 0 ]; then
    UID_NUM="$(id -u)"
    DOMAIN="gui/${UID_NUM}"
    if launchctl print "$DOMAIN" >/dev/null 2>&1; then
      launchctl bootout "${DOMAIN}/com.agent-browser.daemon" >/dev/null 2>&1 || true
      launchctl bootout "${DOMAIN}/com.agent-browser.chrome" >/dev/null 2>&1 || true
      if [ "$TRAY_INSTALLED" -eq 1 ]; then
        launchctl bootout "${DOMAIN}/com.agent-browser.tray" >/dev/null 2>&1 || true
      fi
      sleep 1
      launchctl bootstrap "$DOMAIN" "$LAUNCH_DIR/com.agent-browser.chrome.plist"
      launchctl bootstrap "$DOMAIN" "$LAUNCH_DIR/com.agent-browser.daemon.plist"
      if [ "$TRAY_INSTALLED" -eq 1 ]; then
        launchctl bootstrap "$DOMAIN" "$LAUNCH_DIR/com.agent-browser.tray.plist"
        echo "Loaded LaunchAgents into $DOMAIN (Chrome + Daemon + Menu Bar Tray starting)"
      else
        echo "Loaded LaunchAgents into $DOMAIN (Chrome + Daemon starting)"
      fi
    else
      echo "Note: $DOMAIN not active right now; LaunchAgents will start on next macOS GUI login."
    fi
  fi

  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\" in ~/.zshrc)."
      ;;
  esac
else
  echo "Warning: unsupported OS '$OS_NAME'; skipped service manager installation." >&2
fi

# 4. Symlink skill into Claude & Gemini skill directories
if [ "$SKIP_SKILLS" -eq 0 ]; then
  for skill_parent in "$HOME_DIR/.claude/skills" "$HOME_DIR/.gemini/config/skills"; do
    if [ -d "$skill_parent" ]; then
      ln -sfn "$PROJECT_DIR/skill/agent-browser" "$skill_parent/agent-browser"
      echo "Linked skill: $skill_parent/agent-browser -> $PROJECT_DIR/skill/agent-browser"
    fi
  done
fi

echo "Done! Run 'agent-browser status' to check."
