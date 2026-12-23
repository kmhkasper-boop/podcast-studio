#!/usr/bin/env python3
"""Builds dist/Podcast-Studio-Helper-Mac.zip (v4.3.4) with the .app bundle layout install.sh expects."""
import zipfile, stat
from pathlib import Path
H = Path(__file__).resolve().parent
OUT = H.parent / 'dist' / 'Podcast-Studio-Helper-Mac.zip'
TOP = 'Podcast-Studio-Helper-Mac/'
APP = TOP + 'Podcast Studio Helper.app/Contents/'
plist = '''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>PodcastStudioHelper</string>
  <key>CFBundleIdentifier</key><string>com.lucascasca.podcaststudiohelper</string>
  <key>CFBundleName</key><string>Podcast Studio Helper</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>4.3.4</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
'''
launcher = '#!/bin/bash\nHERE="$(cd "$(dirname "$0")/../Resources" && pwd)"\nexec "$HERE/launch.sh"\n'
items = [
    (TOP + 'README.md', (H / 'README.md').read_bytes(), 0o644),
    (TOP + 'install.command', (H / 'install.sh').read_bytes(), 0o755),
    (TOP + 'install.sh', (H / 'install.sh').read_bytes(), 0o755),
    (TOP + 'copy-token.command', (H / 'copy-token.command').read_bytes(), 0o755),
    (APP + 'Info.plist', plist.encode(), 0o644),
    (APP + 'MacOS/PodcastStudioHelper', launcher.encode(), 0o755),
    (APP + 'Resources/launch.sh', (H / 'launch.sh').read_bytes(), 0o755),
    (APP + 'Resources/server.py', (H / 'server.py').read_bytes(), 0o755),
]
with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED) as z:
    for name, data, mode in items:
        zi = zipfile.ZipInfo(name, date_time=(2026, 12, 18, 12, 0, 0))
        zi.create_system = 3
        zi.external_attr = ((stat.S_IFREG | mode) << 16)
        zi.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(zi, data)
print('built', OUT, OUT.stat().st_size)
REL = H.parent / 'releases' / OUT.name
REL.parent.mkdir(exist_ok=True)
import shutil; shutil.copy2(OUT, REL); print('copied', REL, REL.stat().st_size)
