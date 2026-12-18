#!/bin/bash
# Podcast Studio Helper — Self-Contained macOS Installer (Apple Silicon native)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DST="/Applications/Podcast Studio Helper.app"

echo "Installing Podcast Studio Helper (v3.0)..."
if [ -d "$HERE/Podcast Studio Helper.app" ]; then
  rm -rf "$APP_DST"
  cp -R "$HERE/Podcast Studio Helper.app" "$APP_DST"
  chmod +x "$APP_DST/Contents/MacOS/PodcastStudioHelper" "$APP_DST/Contents/Resources/launch.sh" "$APP_DST/Contents/Resources/server.py"
  echo "✓ Installed to $APP_DST"
else
  echo "Error: Podcast Studio Helper.app not found next to install.sh" >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Note: ffmpeg not found yet. Install with: brew install ffmpeg"
fi

echo "Starting Podcast Studio Helper on http://127.0.0.1:8789 ..."
"$APP_DST/Contents/Resources/launch.sh"
echo "✓ Done! Podcast Studio Helper is running (only starts when you open the app; RunAtLoad is false)."
