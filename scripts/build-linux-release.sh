#!/usr/bin/env bash
set -euo pipefail

# Build architecture-independent Linux release tarball (works on Linux x86_64 and arm64).
#
# Usage:
#   ./scripts/build-linux-release.sh [--version <vX.Y.Z>] [--out <dist-dir>]

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION=""
OUT_DIR="$PROJECT_DIR/dist"

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      VERSION="${2:?--version requires a version string (e.g. v0.1.1)}"
      shift 2
      ;;
    --out)
      OUT_DIR="${2:?--out requires an output directory}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: ./scripts/build-linux-release.sh [--version <vX.Y.Z>] [--out <dist-dir>]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [ -z "$VERSION" ]; then
  PKG_VER="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$PROJECT_DIR/package.json" | head -n 1)"
  VERSION="v${PKG_VER:-0.1.0}"
fi

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-browser-linux-release.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

PKG_NAME="agent-browser-${VERSION}-linux"
STAGE="$WORK_DIR/${PKG_NAME}"

mkdir -p "$STAGE/bin" "$STAGE/tray" "$STAGE/skill/agent-browser"
cp -f "$PROJECT_DIR/bin/agent-browser" "$STAGE/bin/agent-browser"
cp -R "$PROJECT_DIR/src" "$STAGE/src"
cp -R "$PROJECT_DIR/systemd" "$STAGE/systemd"
cp -R "$PROJECT_DIR/desktop" "$STAGE/desktop"
cp -R "$PROJECT_DIR/assets" "$STAGE/assets"
cp -f "$PROJECT_DIR/tray/agent-browser-tray.py" "$STAGE/tray/agent-browser-tray.py"
cp -f "$PROJECT_DIR/skill/agent-browser/SKILL.md" "$STAGE/skill/agent-browser/SKILL.md"
cp -f "$PROJECT_DIR/package.json" "$STAGE/package.json"
cp -f "$PROJECT_DIR/package-lock.json" "$STAGE/package-lock.json"
cp -f "$PROJECT_DIR/scripts/install-linux-release.sh" "$STAGE/install-linux.sh"

chmod +x \
  "$STAGE/bin/agent-browser" \
  "$STAGE/src/chrome-launcher.mjs" \
  "$STAGE/src/tunnel-launcher.mjs" \
  "$STAGE/tray/agent-browser-tray.py" \
  "$STAGE/install-linux.sh"

ARCHIVE="$OUT_DIR/${PKG_NAME}.tar.gz"
tar -C "$WORK_DIR" -czf "$ARCHIVE" "$PKG_NAME"
echo "Packaged: $ARCHIVE"

(
  cd "$OUT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${PKG_NAME}.tar.gz" > SHA256SUMS-linux.txt
  else
    shasum -a 256 "${PKG_NAME}.tar.gz" > SHA256SUMS-linux.txt
  fi
)

echo "Generated checksums: $OUT_DIR/SHA256SUMS-linux.txt"
