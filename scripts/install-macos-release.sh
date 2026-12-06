#!/usr/bin/env bash
set -euo pipefail

# Self-contained macOS installer for prebuilt GitHub Release tarballs
# (requires Node.js >= 18 and Google Chrome/Chromium; does NOT require clang/Xcode CLT).
#
# Usage:
#   ./install-macos.sh [--cdp-port <port>] [--rpc-port <port>] [--no-rpc] [--no-start] [--skip-skills]

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: install-macos.sh is for macOS (Darwin) only." >&2
  exit 1
fi

RELEASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOME_DIR="$HOME"

CDP_PORT=""
RPC_PORT="9230"
ENABLE_RPC="1"
NO_START="0"
SKIP_SKILLS="0"

while [ $# -gt 0 ]; do
  case "$1" in
    --cdp-port)
      CDP_PORT="${2:?--cdp-port requires a port number}"
      shift 2
      ;;
    --rpc-port)
      RPC_PORT="${2:?--rpc-port requires a port number}"
      shift 2
      ;;
    --no-rpc)
      ENABLE_RPC="0"
      shift
      ;;
    --no-start)
      NO_START="1"
      shift
      ;;
    --skip-skills)
      SKIP_SKILLS="1"
      shift
      ;;
    -h|--help)
      echo "Usage: ./install-macos.sh [--cdp-port <port>] [--rpc-port <port>] [--no-rpc] [--no-start] [--skip-skills]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

export PATH="$HOME_DIR/.asdf/shims:$HOME_DIR/.asdf/bin:$HOME_DIR/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

# 1. Resolve real Node binary (supports asdf, mise, Apple Silicon Homebrew, Intel Homebrew, PATH)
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
  for cand in "$HOME_DIR"/.asdf/installs/nodejs/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$cand" ]; then
      NODE_BIN="$cand"
    fi
  done
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  CANDIDATE_NODE="$(command -v node 2>/dev/null || true)"
  if [ -n "$CANDIDATE_NODE" ] && [ -x "$CANDIDATE_NODE" ]; then
    NODE_BIN="$("$CANDIDATE_NODE" -e 'console.log(require("node:fs").realpathSync(process.execPath))' 2>/dev/null || echo "$CANDIDATE_NODE")"
  fi
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "Error: Node.js (>= 18) not found. Install Node.js via Homebrew, asdf, or mise first." >&2
  exit 1
fi

# 2. Resolve Chrome binary
CHROME_BIN="${AGENT_BROWSER_BIN:-}"
if [ -z "$CHROME_BIN" ]; then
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
fi
if [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; then
  echo "Error: Google Chrome / Chromium not found. Install Chrome or set AGENT_BROWSER_BIN." >&2
  exit 1
fi

LIBEXEC_DIR="$HOME_DIR/.local/libexec/agent-browser"
APP_DIR="$LIBEXEC_DIR/app"
TRAY_BIN="$LIBEXEC_DIR/agent-browser-tray"
LAUNCH_DIR="$HOME_DIR/Library/LaunchAgents"
LOG_DIR="$HOME_DIR/Library/Logs/agent-browser"
BIN_DIR="$HOME_DIR/.local/bin"
BIN_WRAPPER="$BIN_DIR/agent-browser"
CONFIG_DIR="$HOME_DIR/.config/agent-browser"
CONFIG_FILE="$CONFIG_DIR/config.json"

mkdir -p "$LIBEXEC_DIR" "$APP_DIR" "$LAUNCH_DIR" "$LOG_DIR" "$BIN_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

echo "Arch:    $(uname -m)"
echo "Node:    $NODE_BIN"
echo "Chrome:  $CHROME_BIN"
echo "Target:  $LIBEXEC_DIR"

# 3. Install prebuilt native menu bar tray binary (clear macOS download quarantine if present)
if [ -f "$RELEASE_DIR/bin/agent-browser-tray" ]; then
  cp -f "$RELEASE_DIR/bin/agent-browser-tray" "${TRAY_BIN}.new"
  chmod +x "${TRAY_BIN}.new"
  xattr -d com.apple.quarantine "${TRAY_BIN}.new" >/dev/null 2>&1 || true
  mv -f "${TRAY_BIN}.new" "$TRAY_BIN"
  echo "Installed menu bar tray: $TRAY_BIN"
else
  echo "Warning: prebuilt bin/agent-browser-tray not found in release bundle." >&2
fi

# 4. Install minimal runtime files (preserving existing node_modules if present)
rm -rf "$APP_DIR/bin" "$APP_DIR/src" "$APP_DIR/skill"
cp -R "$RELEASE_DIR/bin" "$APP_DIR/bin"
rm -f "$APP_DIR/bin/agent-browser-tray"
cp -R "$RELEASE_DIR/src" "$APP_DIR/src"
cp -R "$RELEASE_DIR/skill" "$APP_DIR/skill"
cp -f "$RELEASE_DIR/package.json" "$APP_DIR/package.json"
cp -f "$RELEASE_DIR/package-lock.json" "$APP_DIR/package-lock.json"
chmod +x "$APP_DIR/bin/agent-browser" "$APP_DIR/src/chrome-launcher.mjs" "$APP_DIR/src/tunnel-launcher.mjs"

if [ ! -d "$APP_DIR/node_modules/playwright-core" ]; then
  echo "Installing playwright-core in $APP_DIR..."
  NODE_DIR="$(dirname "$NODE_BIN")"
  (cd "$APP_DIR" && PATH="$NODE_DIR:$PATH" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev)
fi

# 5. Install CLI wrapper in ~/.local/bin/agent-browser
cat >"$BIN_WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$APP_DIR/bin/agent-browser" "\$@"
EOF
chmod +x "$BIN_WRAPPER"
echo "Installed CLI wrapper: $BIN_WRAPPER"

# 6. Link skill into Claude / Gemini skill dirs if present
if [ "$SKIP_SKILLS" = "0" ]; then
  for skill_parent in "$HOME_DIR/.claude/skills" "$HOME_DIR/.gemini/config/skills"; do
    if [ -d "$skill_parent" ]; then
      ln -sfn "$APP_DIR/skill/agent-browser" "$skill_parent/agent-browser"
      echo "Linked skill: $skill_parent/agent-browser -> $APP_DIR/skill/agent-browser"
    fi
  done
fi

# 7. Persist config.json and ensure RPC token
"$NODE_BIN" -e '
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");
  const [cfgFile, enableRpc, rpcPortRaw, cdpPortRaw] = process.argv.slice(1);
  let cfg = {};
  try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) || {}; } catch {}
  cfg.mode = "local";
  if (cdpPortRaw) cfg.cdpPort = Number(cdpPortRaw);
  if (cfg.headless === undefined) cfg.headless = false;
  if (cfg.viewerEnabled === undefined) cfg.viewerEnabled = false;
  cfg.rpcEnabled = enableRpc === "1";
  cfg.rpcPort = Number(rpcPortRaw || 9230);
  if (!cfg.rpcHosts) cfg.rpcHosts = "auto";
  delete cfg.remoteUrl;
  delete cfg.tunnelHost;
  delete cfg.tunnelRemotePort;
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
' "$CONFIG_FILE" "$ENABLE_RPC" "$RPC_PORT" "$CDP_PORT"

# 8. Render LaunchAgents
NODE_DIR="$(dirname "$NODE_BIN")"
LAUNCHD_PATH="${NODE_DIR}:$HOME_DIR/.asdf/shims:$HOME_DIR/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
render_tmpl() {
  local src="$1" dst="$2"
  sed \
    -e "s|@PROJECT_DIR@|$APP_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" \
    -e "s|@CHROME_BIN@|$CHROME_BIN|g" \
    -e "s|@BIN_WRAPPER@|$BIN_WRAPPER|g" \
    -e "s|@TRAY_BIN@|$TRAY_BIN|g" \
    -e "s|@HOME_DIR@|$HOME_DIR|g" \
    -e "s|@LOG_DIR@|$LOG_DIR|g" \
    -e "s|@LAUNCHD_PATH@|$LAUNCHD_PATH|g" \
    "$src" >"$dst"
}

render_tmpl "$RELEASE_DIR/launchd/com.agent-browser.chrome.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.chrome.plist"
render_tmpl "$RELEASE_DIR/launchd/com.agent-browser.daemon.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.daemon.plist"
if [ -x "$TRAY_BIN" ]; then
  render_tmpl "$RELEASE_DIR/launchd/com.agent-browser.tray.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.tray.plist"
fi

# 9. Bootstrap LaunchAgents
if [ "$NO_START" = "0" ]; then
  UID_NUM="$(id -u)"
  DOMAIN="gui/${UID_NUM}"
  if launchctl print "$DOMAIN" >/dev/null 2>&1; then
    launchctl bootout "${DOMAIN}/com.agent-browser.daemon" >/dev/null 2>&1 || true
    launchctl bootout "${DOMAIN}/com.agent-browser.chrome" >/dev/null 2>&1 || true
    launchctl bootout "${DOMAIN}/com.agent-browser.tray" >/dev/null 2>&1 || true
    sleep 1
    launchctl bootstrap "$DOMAIN" "$LAUNCH_DIR/com.agent-browser.chrome.plist"
    launchctl bootstrap "$DOMAIN" "$LAUNCH_DIR/com.agent-browser.daemon.plist"
    if [ -x "$TRAY_BIN" ]; then
      launchctl bootstrap "$DOMAIN" "$LAUNCH_DIR/com.agent-browser.tray.plist"
    fi
    echo "Loaded LaunchAgents into $DOMAIN"
  else
    echo "Note: $DOMAIN not active; LaunchAgents will start on next macOS GUI login."
  fi
fi

case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\" in ~/.zshrc)."
    ;;
esac

echo "Done! Run 'agent-browser status' to check."
