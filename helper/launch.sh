#!/bin/bash
# Podcast Studio Helper — Detached macOS LaunchAgent Launcher (RunAtLoad: false)
# Starts the Python helper via launchctl so macOS LaunchServices never kills it when the .app exits.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
SUPPORT_DIR="$HOME/Library/Application Support/PodcastStudioHelper"
LOG_FILE="$HOME/Library/Logs/PodcastStudioHelper.log"
PLIST_PATH="$HOME/Library/LaunchAgents/com.lucascasca.podcaststudiohelper.plist"
LABEL="com.lucascasca.podcaststudiohelper"
UID_NUM="$(id -u)"

mkdir -p "$SUPPORT_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cp "$APP_DIR/server.py" "$SUPPORT_DIR/server.py"

PYTHON_BIN="$(command -v python3 || echo /usr/bin/python3)"
PATH_VAL="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${PYTHON_BIN}</string>
    <string>${SUPPORT_DIR}/server.py</string>
    <string>--port</string>
    <string>8789</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${PATH_VAL}</string>
  </dict>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -s http://127.0.0.1:8789/api/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done

open "https://kmhkasper-boop.github.io/podcast-studio/?helper=1" 2>/dev/null || true
