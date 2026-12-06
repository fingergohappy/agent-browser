#!/usr/bin/env bash
set -euo pipefail

# Self-contained Linux installer for GitHub Release tarballs (works on x86_64 and arm64).
# Installs runtime cleanly into ~/.local/libexec/agent-browser/app/ so the extracted
# tarball directory can be deleted right after installation.
#
# Usage:
#   ./install-linux.sh --remote-url <http://host:port> [--remote-token <token>]
#   ./install-linux.sh --local [--rpc] [--rpc-port <port>] [--rpc-hosts <spec>] [--cdp-port <port>]
#   ./install-linux.sh --remote <ssh-host> [--remote-port <port>] [--cdp-port <port>]
#   [--no-start] [--skip-skills]

if [ "$(uname -s)" != "Linux" ]; then
  echo "Error: install-linux.sh is for Linux only." >&2
  exit 1
fi

RELEASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOME_DIR="$HOME"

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
      echo "Usage: ./install-linux.sh [--local [--rpc] [--rpc-port <port>] [--rpc-hosts <spec>] [--cdp-port <port>] | --remote-url <http://host:port> [--remote-token <token>] | --remote <ssh-host> [--remote-port <port>] [--cdp-port <port>]] [--no-start] [--skip-skills]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

export PATH="$HOME_DIR/.asdf/shims:$HOME_DIR/.asdf/bin:$HOME_DIR/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

# 1. Resolve real Node binary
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
  if [ -n "$CANDIDATE_NODE" ] && [ -x "$CANDIDATE_NODE" ]; then
    NODE_BIN="$("$CANDIDATE_NODE" -e 'console.log(require("node:fs").realpathSync(process.execPath))' 2>/dev/null || echo "$CANDIDATE_NODE")"
  fi
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "Error: Node.js (>= 18) not found. Install Node.js first." >&2
  exit 1
fi

CONFIG_DIR="${AGENT_BROWSER_CONFIG_DIR:-$HOME_DIR/.config/agent-browser}"
CONFIG_FILE="$CONFIG_DIR/config.json"
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

# 2. Persist config.json & token if flags passed
if [ -n "$INSTALL_MODE" ] || [ -n "$REMOTE_URL_ARG" ] || [ -n "$REMOTE_HOST_ARG" ] || [ -n "$REMOTE_PORT_ARG" ] || [ -n "$CDP_PORT_ARG" ] || [ -n "$RPC_ENABLED_ARG" ] || [ -n "$RPC_PORT_ARG" ] || [ -n "$RPC_HOSTS_ARG" ]; then
  "$NODE_BIN" -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const path = require("node:path");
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

    if (cfg.rpcEnabled) {
      const tokFile = path.join(path.dirname(cfgFile), "rpc-token");
      if (!fs.existsSync(tokFile) || !fs.readFileSync(tokFile, "utf8").trim()) {
        const tok = crypto.randomBytes(24).toString("base64url");
        fs.writeFileSync(tokFile, tok + "\n", { mode: 0o600 });
        fs.chmodSync(tokFile, 0o600);
        console.log("Generated RPC token at " + tokFile);
      }
    }
  ' "$CONFIG_FILE" "$INSTALL_MODE" "$REMOTE_URL_ARG" "$REMOTE_HOST_ARG" "$REMOTE_PORT_ARG" "$CDP_PORT_ARG" "$RPC_ENABLED_ARG" "$RPC_PORT_ARG" "$RPC_HOSTS_ARG"
fi

if [ -n "$REMOTE_TOKEN_ARG" ]; then
  RPC_TOKEN_FILE="$CONFIG_DIR/rpc-token"
  umask 077
  printf '%s\n' "$REMOTE_TOKEN_ARG" >"$RPC_TOKEN_FILE"
  chmod 600 "$RPC_TOKEN_FILE"
  echo "Saved remote RPC token to $RPC_TOKEN_FILE (0600)"
fi

# 3. Determine effective mode and transport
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

# 4. Resolve Chrome binary (required only in local mode)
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
if [ "$EFFECTIVE_MODE" = "local" ] && { [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; }; then
  echo "Error: Chrome/Chromium binary not found. Set AGENT_BROWSER_BIN or use --remote-url <http://host:port>." >&2
  exit 1
fi

LIBEXEC_DIR="$HOME_DIR/.local/libexec/agent-browser"
APP_DIR="$LIBEXEC_DIR/app"
BIN_DIR="$HOME_DIR/.local/bin"
BIN_WRAPPER="$BIN_DIR/agent-browser"

mkdir -p "$APP_DIR" "$BIN_DIR"

echo "OS:        Linux ($(uname -m))"
echo "Mode:      $EFFECTIVE_MODE ($EFFECTIVE_TRANSPORT)"
echo "Node:      $NODE_BIN"
echo "Target:    $APP_DIR"
if [ -n "$CHROME_BIN" ]; then
  echo "Chrome:    $CHROME_BIN"
fi

# 5. Copy minimal runtime into ~/.local/libexec/agent-browser/app (preserving node_modules)
rm -rf "$APP_DIR/bin" "$APP_DIR/src" "$APP_DIR/skill" "$APP_DIR/assets" "$APP_DIR/tray" "$APP_DIR/systemd" "$APP_DIR/desktop"
cp -R "$RELEASE_DIR/bin" "$APP_DIR/bin"
cp -R "$RELEASE_DIR/src" "$APP_DIR/src"
cp -R "$RELEASE_DIR/skill" "$APP_DIR/skill"
cp -R "$RELEASE_DIR/assets" "$APP_DIR/assets"
cp -R "$RELEASE_DIR/tray" "$APP_DIR/tray"
cp -R "$RELEASE_DIR/systemd" "$APP_DIR/systemd"
cp -R "$RELEASE_DIR/desktop" "$APP_DIR/desktop"
cp -f "$RELEASE_DIR/package.json" "$APP_DIR/package.json"
cp -f "$RELEASE_DIR/package-lock.json" "$APP_DIR/package-lock.json"
chmod +x "$APP_DIR/bin/agent-browser" "$APP_DIR/src/chrome-launcher.mjs" "$APP_DIR/src/tunnel-launcher.mjs" "$APP_DIR/tray/agent-browser-tray.py"

# 6. Install playwright-core if needed (skipped in thin HTTP remote mode)
if [ "$EFFECTIVE_TRANSPORT" != "http" ] && [ ! -d "$APP_DIR/node_modules/playwright-core" ]; then
  echo "Installing playwright-core in $APP_DIR..."
  NODE_DIR="$(dirname "$NODE_BIN")"
  (cd "$APP_DIR" && PATH="$NODE_DIR:$PATH" NODE_OPTIONS=--dns-result-order=ipv4first PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev)
fi

# 7. Install CLI wrapper in ~/.local/bin/agent-browser
cat >"$BIN_WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$APP_DIR/bin/agent-browser" "\$@"
EOF
chmod +x "$BIN_WRAPPER"
echo "Installed CLI wrapper: $BIN_WRAPPER"

# 8. Configure systemd --user services
UID_NUM="$(id -u)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/${UID_NUM}}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/${UID_NUM}/bus}"

render_tmpl() {
  local src="$1" dst="$2"
  sed \
    -e "s|@PROJECT_DIR@|$APP_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" \
    -e "s|@CHROME_BIN@|${CHROME_BIN:-/usr/bin/google-chrome}|g" \
    -e "s|@BIN_WRAPPER@|$BIN_WRAPPER|g" \
    -e "s|@HOME_DIR@|$HOME_DIR|g" \
    "$src" >"$dst"
}

if [ "$EFFECTIVE_TRANSPORT" = "http" ]; then
  if command -v systemctl >/dev/null 2>&1; then
    for u in agent-browser-daemon.service agent-browser-tunnel.service agent-browser-chrome.service agent-browser-tray.service; do
      systemctl --user disable --now "$u" >/dev/null 2>&1 || true
      systemctl --user reset-failed "$u" >/dev/null 2>&1 || true
    done
  fi
  echo "Configured Linux in remote HTTP RPC mode (zero background services)"
else
  ICON_DIR="$HOME_DIR/.local/share/icons/hicolor/scalable/apps"
  mkdir -p "$ICON_DIR"
  cp -f "$APP_DIR/assets/agent-browser.svg" "$ICON_DIR/"
  cp -f "$APP_DIR/assets/agent-browser-active.svg" "$ICON_DIR/"
  cp -f "$APP_DIR/assets/agent-browser-idle.svg" "$ICON_DIR/"
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t "$HOME_DIR/.local/share/icons/hicolor" >/dev/null 2>&1 || true
  fi

  SYSTEMD_DIR="$HOME_DIR/.config/systemd/user"
  mkdir -p "$SYSTEMD_DIR"
  render_tmpl "$APP_DIR/systemd/agent-browser-chrome.service.tmpl" "$SYSTEMD_DIR/agent-browser-chrome.service"
  render_tmpl "$APP_DIR/systemd/agent-browser-tunnel.service.tmpl" "$SYSTEMD_DIR/agent-browser-tunnel.service"
  render_tmpl "$APP_DIR/systemd/agent-browser-tray.service.tmpl" "$SYSTEMD_DIR/agent-browser-tray.service"
  if [ "$EFFECTIVE_MODE" = "remote" ]; then
    render_tmpl "$APP_DIR/systemd/agent-browser-daemon-remote.service.tmpl" "$SYSTEMD_DIR/agent-browser-daemon.service"
  else
    render_tmpl "$APP_DIR/systemd/agent-browser-daemon.service.tmpl" "$SYSTEMD_DIR/agent-browser-daemon.service"
  fi

  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload || true
    if [ "$EFFECTIVE_MODE" = "remote" ]; then
      systemctl --user disable --now agent-browser-chrome.service >/dev/null 2>&1 || true
      systemctl --user reset-failed agent-browser-chrome.service >/dev/null 2>&1 || true
      systemctl --user enable agent-browser-tunnel.service agent-browser-daemon.service >/dev/null 2>&1 || true
      if [ "$NO_START" -eq 0 ]; then
        systemctl --user restart agent-browser-tunnel.service || true
        systemctl --user restart agent-browser-daemon.service || true
      fi
    else
      systemctl --user disable --now agent-browser-tunnel.service >/dev/null 2>&1 || true
    fi

    if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
      systemctl --user enable --now agent-browser-tray.service >/dev/null 2>&1 || true
      systemctl --user restart agent-browser-tray.service >/dev/null 2>&1 || true
    else
      systemctl --user disable --now agent-browser-tray.service >/dev/null 2>&1 || true
    fi
  fi

  APP_DESKTOP_DIR="$HOME_DIR/.local/share/applications"
  mkdir -p "$APP_DESKTOP_DIR"
  render_tmpl "$APP_DIR/desktop/agent-browser.desktop.tmpl" "$APP_DESKTOP_DIR/agent-browser.desktop"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APP_DESKTOP_DIR" >/dev/null 2>&1 || true
  fi
fi

# 9. Link skill into Claude & Gemini skill directories
if [ "$SKIP_SKILLS" -eq 0 ]; then
  for skill_parent in "$HOME_DIR/.claude/skills" "$HOME_DIR/.gemini/config/skills"; do
    if [ -d "$skill_parent" ]; then
      ln -sfn "$APP_DIR/skill/agent-browser" "$skill_parent/agent-browser"
      echo "Linked skill: $skill_parent/agent-browser -> $APP_DIR/skill/agent-browser"
    fi
  done
fi

case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")."
    ;;
esac

echo "Done! Run 'agent-browser status' to check."
