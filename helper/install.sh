#!/bin/bash
# Podcast Studio Helper (v4.3.4) — Self-Contained macOS Installer (Apple Silicon native)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_PARENT="${INSTALL_APP_DIR:-/Applications}"
APP_DST="$APP_PARENT/Podcast Studio Helper.app"
TOKEN_FILE="$HOME/Library/Application Support/PodcastStudioHelper/token"

echo "Installing Podcast Studio Helper (v4.3.4)..."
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

# v4.1.0: per-install secret token. Create it now (0600) so it can be copied right away;
# the helper reuses it on startup.
mkdir -p "$(dirname "$TOKEN_FILE")"
if [ ! -s "$TOKEN_FILE" ]; then
  OLD_UMASK="$(umask)"; umask 077
  python3 -c 'import secrets,sys; open(sys.argv[1],"w").write(secrets.token_urlsafe(32)+"\n")' "$TOKEN_FILE" 2>/dev/null \
    || { LC_ALL=C tr -dc 'A-Za-z0-9_-' < /dev/urandom | head -c 43 > "$TOKEN_FILE"; echo >> "$TOKEN_FILE"; }
  umask "$OLD_UMASK"
fi
chmod 600 "$TOKEN_FILE"

copy_token_note() {
  echo ""
  echo "🔑 Helper token (v4.1): stored in ~/Library/Application Support/PodcastStudioHelper/token"
  echo "   Show it with:   cat ~/Library/Application\\ Support/PodcastStudioHelper/token"
  echo "   Or double-click copy-token.command to copy it to the clipboard, then paste it once into"
  echo "   Storyboard Studio (🎬 Make Previews) — it is saved there, so you only paste it once."
}

if [ "${DRY_RUN_NO_LAUNCH:-0}" = "1" ]; then
  echo "✓ Dry-run install verified (skipping launchctl)."
  copy_token_note
  exit 0
fi

echo "Starting Podcast Studio Helper on http://127.0.0.1:8789 ..."
"$APP_DST/Contents/Resources/launch.sh"
if command -v pbcopy >/dev/null 2>&1 && [ -s "$TOKEN_FILE" ]; then
  tr -d '\n' < "$TOKEN_FILE" | pbcopy && echo "✓ Helper token copied to the clipboard (paste it into Storyboard Studio → 🎬 Make Previews)."
fi
copy_token_note
echo "✓ Done! Podcast Studio Helper is running (only starts when you open the app; RunAtLoad is false)."
