#!/usr/bin/env bash
set -euo pipefail

# Build macOS release artifacts for Apple Silicon (arm64), Intel (x86_64), and Universal (arm64 + x86_64).
# Must be run on macOS with clang and lipo (Xcode Command Line Tools).
#
# Usage:
#   ./scripts/build-macos-release.sh [--version <vX.Y.Z>] [--out <dist-dir>]

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: build-macos-release.sh must run on macOS (Darwin)." >&2
  exit 1
fi

for tool in clang lipo tar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Error: required tool '$tool' not found (install Xcode Command Line Tools)." >&2
    exit 1
  fi
done

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION=""
OUT_DIR="$PROJECT_DIR/dist"

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      VERSION="${2:?--version requires a version string (e.g. v0.1.0)}"
      shift 2
      ;;
    --out)
      OUT_DIR="${2:?--out requires an output directory}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: ./scripts/build-macos-release.sh [--version <vX.Y.Z>] [--out <dist-dir>]"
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

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-browser-release.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

TRAY_SRC="$PROJECT_DIR/tray/macos/AgentBrowserTray.m"
BIN_ARM64="$OUT_DIR/agent-browser-tray-${VERSION}-darwin-arm64"
BIN_X86_64="$OUT_DIR/agent-browser-tray-${VERSION}-darwin-x86_64"
BIN_UNIVERSAL="$OUT_DIR/agent-browser-tray-${VERSION}-darwin-universal"

echo "Building macOS tray binaries (${VERSION})..."
clang -arch arm64 -mmacosx-version-min=12.0 -fobjc-arc -O2 -Wall -Wextra -framework Cocoa \
  "$TRAY_SRC" -o "$BIN_ARM64"
clang -arch x86_64 -mmacosx-version-min=12.0 -fobjc-arc -O2 -Wall -Wextra -framework Cocoa \
  "$TRAY_SRC" -o "$BIN_X86_64"
lipo -create "$BIN_ARM64" "$BIN_X86_64" -output "$BIN_UNIVERSAL"
chmod +x "$BIN_ARM64" "$BIN_X86_64" "$BIN_UNIVERSAL"

# Verify Mach-O architectures
ARCHS_ARM64="$(lipo -archs "$BIN_ARM64")"
ARCHS_X86_64="$(lipo -archs "$BIN_X86_64")"
ARCHS_UNI="$(lipo -archs "$BIN_UNIVERSAL")"
echo "  arm64:     $ARCHS_ARM64"
echo "  x86_64:    $ARCHS_X86_64"
echo "  universal: $ARCHS_UNI"

case " $ARCHS_ARM64 " in *" arm64 "*) ;; *) echo "Error: arm64 binary missing arm64 slice ($ARCHS_ARM64)" >&2; exit 1 ;; esac
case " $ARCHS_X86_64 " in *" x86_64 "*) ;; *) echo "Error: x86_64 binary missing x86_64 slice ($ARCHS_X86_64)" >&2; exit 1 ;; esac
case " $ARCHS_UNI " in *" arm64 "*) ;; *) echo "Error: universal binary missing arm64 slice ($ARCHS_UNI)" >&2; exit 1 ;; esac
case " $ARCHS_UNI " in *" x86_64 "*) ;; *) echo "Error: universal binary missing x86_64 slice ($ARCHS_UNI)" >&2; exit 1 ;; esac

package_arch() {
  local arch="$1"
  local tray_bin="$2"
  local pkg_name="agent-browser-${VERSION}-darwin-${arch}"
  local stage="$WORK_DIR/${pkg_name}"

  rm -rf "$stage"
  mkdir -p "$stage/bin" "$stage/skill/agent-browser"
  cp -f "$PROJECT_DIR/bin/agent-browser" "$stage/bin/agent-browser"
  cp -f "$tray_bin" "$stage/bin/agent-browser-tray"
  chmod +x "$stage/bin/agent-browser" "$stage/bin/agent-browser-tray"

  cp -R "$PROJECT_DIR/src" "$stage/src"
  cp -R "$PROJECT_DIR/launchd" "$stage/launchd"
  cp -f "$PROJECT_DIR/skill/agent-browser/SKILL.md" "$stage/skill/agent-browser/SKILL.md"
  cp -f "$PROJECT_DIR/package.json" "$stage/package.json"
  cp -f "$PROJECT_DIR/package-lock.json" "$stage/package-lock.json"
  cp -f "$PROJECT_DIR/scripts/install-macos-release.sh" "$stage/install-macos.sh"
  chmod +x "$stage/install-macos.sh" "$stage/src/chrome-launcher.mjs" "$stage/src/tunnel-launcher.mjs"

  local archive="$OUT_DIR/${pkg_name}.tar.gz"
  COPYFILE_DISABLE=1 tar -C "$WORK_DIR" -czf "$archive" "$pkg_name"
  echo "Packaged: $archive"
}

package_arch "arm64" "$BIN_ARM64"
package_arch "x86_64" "$BIN_X86_64"
package_arch "universal" "$BIN_UNIVERSAL"

# Generate SHA256SUMS.txt
(
  cd "$OUT_DIR"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 \
      "agent-browser-${VERSION}-darwin-arm64.tar.gz" \
      "agent-browser-${VERSION}-darwin-x86_64.tar.gz" \
      "agent-browser-${VERSION}-darwin-universal.tar.gz" \
      "agent-browser-tray-${VERSION}-darwin-arm64" \
      "agent-browser-tray-${VERSION}-darwin-x86_64" \
      "agent-browser-tray-${VERSION}-darwin-universal" > SHA256SUMS.txt
  else
    sha256sum \
      "agent-browser-${VERSION}-darwin-arm64.tar.gz" \
      "agent-browser-${VERSION}-darwin-x86_64.tar.gz" \
      "agent-browser-${VERSION}-darwin-universal.tar.gz" \
      "agent-browser-tray-${VERSION}-darwin-arm64" \
      "agent-browser-tray-${VERSION}-darwin-x86_64" \
      "agent-browser-tray-${VERSION}-darwin-universal" > SHA256SUMS.txt
  fi
)

echo "Generated checksums: $OUT_DIR/SHA256SUMS.txt"
