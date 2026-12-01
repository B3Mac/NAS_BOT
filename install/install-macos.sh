#!/bin/bash
# NAS_BOT installer for macOS (Apple Silicon and Intel).
# Safe to re-run: it updates the app and never touches your data in ~/NAS_BOT.
# Read SECURITY.md first. Hobby use only.
set -euo pipefail

REPO="B3Mac/NAS_BOT"
ELECTRON_VER="45.5.0"
APP_DIR="$HOME/Applications"
APP="$APP_DIR/NAS_BOT.app"

say() { printf '\033[1;33m%s\033[0m\n' "$*"; }

# 1. Find the source: the repo this script lives in, or download it (for curl | bash installs)
SRC=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
if [ -z "$SRC" ] || [ ! -f "$SRC/app/main.js" ]; then
  say "Downloading NAS_BOT from github.com/$REPO ..."
  TMP_SRC="$(mktemp -d)"
  curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.zip" -o "$TMP_SRC/src.zip"
  ditto -x -k "$TMP_SRC/src.zip" "$TMP_SRC"
  SRC="$(find "$TMP_SRC" -maxdepth 1 -type d -name 'NAS_BOT-*' | head -1)"
  [ -f "$SRC/app/main.js" ] || { echo "Couldn't unpack the NAS_BOT source."; exit 1; }
fi

# 2. Electron runtime for this Mac's CPU (cached, ~100 MB, one time)
case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "Unsupported CPU: $(uname -m)"; exit 1 ;;
esac
CACHE="$HOME/Library/Caches/NAS_BOT"
ZIP="$CACHE/electron-v$ELECTRON_VER-darwin-$ARCH.zip"
mkdir -p "$CACHE" "$APP_DIR"
if [ ! -s "$ZIP" ]; then
  say "Downloading Electron $ELECTRON_VER ($ARCH)..."
  curl -fL --progress-bar -o "$ZIP.part" "https://github.com/electron/electron/releases/download/v$ELECTRON_VER/electron-v$ELECTRON_VER-darwin-$ARCH.zip"
  mv "$ZIP.part" "$ZIP"
fi

# 3. Build NAS_BOT.app next to the old one, then swap
say "Building NAS_BOT.app..."
osascript -e 'tell application "NAS_BOT" to quit' >/dev/null 2>&1 || true
pkill -f "NAS_BOT.app/Contents/MacOS/" >/dev/null 2>&1 || true
WORK="$(mktemp -d)"
ditto -x -k "$ZIP" "$WORK"
NEW="$WORK/Electron.app"
RES="$NEW/Contents/Resources"
rm -f "$RES/default_app.asar"
ditto "$SRC/app" "$RES/app"
cp "$SRC/app/icon.icns" "$RES/electron.icns"
PLIST="$NEW/Contents/Info.plist"
plutil -replace CFBundleName -string "NAS_BOT" "$PLIST"
plutil -replace CFBundleDisplayName -string "NAS_BOT" "$PLIST"
plutil -replace CFBundleIdentifier -string "io.github.nasbot" "$PLIST"
# Changing the bundle breaks Electron's signature; re-sign it locally (ad-hoc) so macOS will run it.
xattr -cr "$NEW"
codesign --force --deep --sign - "$NEW" >/dev/null 2>&1
rm -rf "$APP"
mv "$NEW" "$APP"
rm -rf "$WORK"
touch "$APP"   # nudge Finder/Dock to refresh the icon

# 4. Checks
if ! command -v ssh >/dev/null 2>&1; then echo "Warning: ssh not found."; fi
if ! command -v claude >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/claude" ]; then
  echo "Note: Claude Code isn't installed. Install it, or pick another agent in NAS_BOT's Settings."
fi

say "Done. NAS_BOT is in $APP_DIR. Your data lives in ~/NAS_BOT. Opening it now..."
open "$APP"
