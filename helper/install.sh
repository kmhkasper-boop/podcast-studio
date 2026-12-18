#!/bin/bash
# Podcast Studio Helper (v4.0) — Self-Contained macOS Installer (Apple Silicon native)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_PARENT="${INSTALL_APP_DIR:-/Applications}"
APP_DST="$APP_PARENT/Podcast Studio Helper.app"

echo "Installing Podcast Studio Helper (v4.0)..."
if [ ! -d "$HERE/Podcast Studio Helper.app" ]; then
  echo "Error: Podcast Studio Helper.app not found next to install.sh" >&2
  exit 1
fi

mkdir -p "$APP_PARENT"
rm -rf "$APP_DST"
cp -R "$HERE/Podcast Studio Helper.app" "$APP_DST"

chmod +x \
  "$APP_DST/Contents/MacOS/PodcastStudioHelper" \
  "$APP_DST/Contents/Resources/launch.sh" \
  "$APP_DST/Contents/Resources/server.py"
echo "✓ Installed to $APP_DST"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Note: ffmpeg not found yet. Install with: brew install ffmpeg"
fi

if [ "${DRY_RUN_NO_LAUNCH:-0}" = "1" ]; then
  echo "✓ Dry-run install verified (skipping launchctl)."
  exit 0
fi

echo "Starting Podcast Studio Helper on http://127.0.0.1:8789 ..."
"$APP_DST/Contents/Resources/launch.sh"
echo "✓ Done! Podcast Studio Helper is running (only starts when you open the app; RunAtLoad is false)."
