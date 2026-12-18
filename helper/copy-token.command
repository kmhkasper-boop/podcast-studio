#!/bin/bash
# Podcast Studio Helper v4.1 — copy the helper token to the clipboard (macOS).
TOKEN_FILE="$HOME/Library/Application Support/PodcastStudioHelper/token"
if [ ! -s "$TOKEN_FILE" ]; then
  echo "No helper token yet. Open \"Podcast Studio Helper\" once (or run install.sh) to create it."
  read -r -p "Press Return to close." _ 2>/dev/null || true
  exit 1
fi
if command -v pbcopy >/dev/null 2>&1; then
  tr -d '\n' < "$TOKEN_FILE" | pbcopy
  echo "✓ Helper token copied to the clipboard."
  echo "  Paste it into Storyboard Studio → 🎬 Make Previews → Helper Token (only needed once)."
else
  echo "Your helper token:"
  cat "$TOKEN_FILE"
fi
read -r -p "Press Return to close." _ 2>/dev/null || true
