#!/usr/bin/env bash
set -euo pipefail

# Deploy ONLY the compiled tray binary + minimal runtime app to a macOS host
# under ~/.local/libexec/agent-browser/ (no git repo or source checkout needed on macOS).
#
# Usage:
#   ./scripts/deploy-macos.sh <ssh-host> [--rpc-port 9230] [--cdp-port 9225] [--remove-legacy-repo]

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ $# -lt 1 ]; then
  echo "Usage: ./scripts/deploy-macos.sh <ssh-host> [--rpc-port <port>] [--cdp-port <port>] [--remove-legacy-repo]" >&2
  exit 1
fi

SSH_HOST="$1"
shift

RPC_PORT="9230"
CDP_PORT=""
REMOVE_LEGACY_REPO="0"

while [ $# -gt 0 ]; do
  case "$1" in
    --rpc-port)
      RPC_PORT="${2:?--rpc-port requires a port number}"
      shift 2
      ;;
    --cdp-port)
      CDP_PORT="${2:?--cdp-port requires a port number}"
      shift 2
      ;;
    --remove-legacy-repo)
      REMOVE_LEGACY_REPO="1"
      shift
      ;;
    -h|--help)
      echo "Usage: ./scripts/deploy-macos.sh <ssh-host> [--rpc-port <port>] [--cdp-port <port>] [--remove-legacy-repo]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

echo "Packaging runtime bundle from $PROJECT_DIR for macOS host '$SSH_HOST'..."

REMOTE_TAR="/tmp/agent-browser-bundle-$$.tar.gz"

tar -C "$PROJECT_DIR" -czf - \
  bin/agent-browser \
  src \
  package.json \
  package-lock.json \
  launchd \
  skill/agent-browser/SKILL.md \
  tray/macos/AgentBrowserTray.m \
| ssh -o ConnectTimeout=10 -o BatchMode=yes "$SSH_HOST" "cat > '$REMOTE_TAR'"

ssh -o ConnectTimeout=10 -o BatchMode=yes "$SSH_HOST" \
  "REMOTE_TAR='$REMOTE_TAR' RPC_PORT='$RPC_PORT' CDP_PORT='$CDP_PORT' REMOVE_LEGACY_REPO='$REMOVE_LEGACY_REPO' bash -s" <<'REMOTE_EOF'
set -euo pipefail

HOME_DIR="$HOME"
export PATH="$HOME_DIR/.asdf/shims:$HOME_DIR/.asdf/bin:$HOME_DIR/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-browser-deploy.XXXXXX")"
trap 'rm -rf "$STAGE_DIR" "$REMOTE_TAR"' EXIT

# Resolve real Node binary on macOS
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
  echo "Error: node not found on macOS host." >&2
  exit 1
fi

# Resolve Chrome binary on macOS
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
  echo "Error: Chrome/Chromium binary not found on macOS host." >&2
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
LEGACY_REPO="$HOME_DIR/code/mycode/agent-browser"

mkdir -p "$LIBEXEC_DIR" "$APP_DIR" "$LAUNCH_DIR" "$LOG_DIR" "$BIN_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

tar -xzf "$REMOTE_TAR" -C "$STAGE_DIR"

# 1. Compile native macOS menu bar tray binary (no .m source left in runtime dir)
if command -v clang >/dev/null 2>&1; then
  echo "Compiling native macOS menu bar tray -> $TRAY_BIN"
  clang -fobjc-arc -O2 -Wall -Wextra -framework Cocoa \
    "$STAGE_DIR/tray/macos/AgentBrowserTray.m" -o "${TRAY_BIN}.new"
  chmod +x "${TRAY_BIN}.new"
  mv -f "${TRAY_BIN}.new" "$TRAY_BIN"
else
  echo "Warning: clang not found; skipping tray compilation." >&2
fi

# 2. Update minimal runtime files in ~/.local/libexec/agent-browser/app (preserving node_modules)
rm -rf "$APP_DIR/bin" "$APP_DIR/src" "$APP_DIR/skill" "$APP_DIR/launchd" "$APP_DIR/tray"
cp -R "$STAGE_DIR/bin" "$APP_DIR/bin"
cp -R "$STAGE_DIR/src" "$APP_DIR/src"
cp -R "$STAGE_DIR/skill" "$APP_DIR/skill"
cp -f "$STAGE_DIR/package.json" "$APP_DIR/package.json"
cp -f "$STAGE_DIR/package-lock.json" "$APP_DIR/package-lock.json"
chmod +x "$APP_DIR/bin/agent-browser" "$APP_DIR/src/chrome-launcher.mjs" "$APP_DIR/src/tunnel-launcher.mjs"

# 3. Ensure playwright-core is installed in $APP_DIR/node_modules
if [ ! -d "$APP_DIR/node_modules/playwright-core" ]; then
  if [ -d "$LEGACY_REPO/node_modules/playwright-core" ]; then
    echo "Migrating playwright-core node_modules from legacy directory..."
    cp -R "$LEGACY_REPO/node_modules" "$APP_DIR/node_modules"
  else
    echo "Installing playwright-core in $APP_DIR..."
    NODE_DIR="$(dirname "$NODE_BIN")"
    (cd "$APP_DIR" && PATH="$NODE_DIR:$PATH" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev)
  fi
fi

# 4. Install CLI wrapper in ~/.local/bin/agent-browser
cat >"$BIN_WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$APP_DIR/bin/agent-browser" "\$@"
EOF
chmod +x "$BIN_WRAPPER"

# 5. Update skill symlinks to point to runtime skill directory
for skill_parent in "$HOME_DIR/.claude/skills" "$HOME_DIR/.gemini/config/skills"; do
  if [ -d "$skill_parent" ]; then
    ln -sfn "$APP_DIR/skill/agent-browser" "$skill_parent/agent-browser"
  fi
done

# 6. Update config.json (enable HTTP RPC, preserve cdpPort/headless/viewerEnabled) & ensure rpc-token
"$NODE_BIN" -e '
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");
  const [cfgFile, rpcPortRaw, cdpPortRaw] = process.argv.slice(1);
  let cfg = {};
  try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) || {}; } catch {}
  cfg.mode = "local";
  if (cdpPortRaw) cfg.cdpPort = Number(cdpPortRaw);
  if (cfg.headless === undefined) cfg.headless = false;
  if (cfg.viewerEnabled === undefined) cfg.viewerEnabled = false;
  cfg.rpcEnabled = true;
  cfg.rpcPort = Number(rpcPortRaw || 9230);
  if (!cfg.rpcHosts) cfg.rpcHosts = "auto";
  delete cfg.remoteUrl;
  delete cfg.tunnelHost;
  delete cfg.tunnelRemotePort;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(cfgFile, 0o600);

  const tokFile = path.join(path.dirname(cfgFile), "rpc-token");
  if (!fs.existsSync(tokFile) || !fs.readFileSync(tokFile, "utf8").trim()) {
    const tok = crypto.randomBytes(24).toString("base64url");
    fs.writeFileSync(tokFile, tok + "\n", { mode: 0o600 });
    fs.chmodSync(tokFile, 0o600);
    console.log("Generated new RPC token at " + tokFile);
  }
' "$CONFIG_FILE" "$RPC_PORT" "$CDP_PORT"

# 7. Render LaunchAgents pointing to $APP_DIR and $TRAY_BIN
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

render_tmpl "$STAGE_DIR/launchd/com.agent-browser.chrome.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.chrome.plist"
render_tmpl "$STAGE_DIR/launchd/com.agent-browser.daemon.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.daemon.plist"
if [ -x "$TRAY_BIN" ]; then
  render_tmpl "$STAGE_DIR/launchd/com.agent-browser.tray.plist.tmpl" "$LAUNCH_DIR/com.agent-browser.tray.plist"
fi

# 8. Reload LaunchAgents cleanly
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
fi

# Wait briefly for Chrome + Daemon + RPC to come up
for _ in $(seq 1 30); do
  if "$BIN_WRAPPER" status --json 2>/dev/null | "$NODE_BIN" -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    process.exit(d.cdpReady && d.daemon?.connected && d.daemon?.rpc?.enabled ? 0 : 1);
  ' >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo "=== macOS agent-browser status ==="
"$BIN_WRAPPER" status

# 9. Verify healthy before optionally removing legacy source directory
if [ "$REMOVE_LEGACY_REPO" = "1" ] && [ -d "$LEGACY_REPO" ]; then
  if [ -d "$LEGACY_REPO/.git" ]; then
    echo "Skipping removal of $LEGACY_REPO because it is a git repository."
  else
    if "$BIN_WRAPPER" status --json 2>/dev/null | "$NODE_BIN" -e '
      const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.exit(d.cdpReady && d.daemon?.connected && d.daemon?.rpc?.enabled ? 0 : 1);
    ' >/dev/null 2>&1; then
      rm -rf "$LEGACY_REPO"
      echo "Removed legacy source directory: $LEGACY_REPO"
    else
      echo "Warning: services not fully healthy yet; keeping $LEGACY_REPO for safety." >&2
    fi
  fi
fi
REMOTE_EOF

echo "macOS program-only deployment to '$SSH_HOST' complete."
