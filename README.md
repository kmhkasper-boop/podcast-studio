# Podcast Studio (v4.4)

Zero-install, volunteer-friendly browser podcast & multicam editor — built for RØDECaster Pro II PolyWAV recordings, stereo mixes, up to 5 cameras, Dutch text-based editing & captions, and clean transparent audio mastering.

**Live App:** https://kmhkasper-boop.github.io/podcast-studio/

## What's New in v4.4 — Multi-take shoots
Drop an unsorted shoot folder with several takes, several cameras and multitrack mics, and Podcast Studio now works it out instead of piling every file onto one timeline:
- **Takes are detected automatically** from RØDECaster recording folders (`Meta.xml`), take numbers in file names, or time gaps (BWF timestamps / file times). The **Grouping** menu in the Takes panel lets you override it (Auto, Recorder folders, Time gaps, One take).
- **One take open at a time.** Each take has its own tracks, cuts, captions and camera sync; switch in the **Takes** bar. Nothing from other takes plays.
- **Cameras that roll through the whole session are shared** by every take. They are synced once and the offset is carried to the other takes through the recorder's own clock (labelled *inherited* — verify with Auto-Sync). Camera clocks are never trusted.
- **Huge camera files are fine:** camera audio is read straight from the MP4/MOV (a few seconds around the take), so 20–40 GB clips are audio-synced without loading them into memory. If a camera file has no audio, it is synced by picture around the take.
- Save/Load stores all takes; exports are named per take (`Show - Take 3.fcpxml`). Old single-take folders behave exactly as before.
- Limitation: cameras split into 4 GB FAT32 chunks load the first part only (a note is shown).

## What's New in v3.0 (Phases 3 & 4)
- **Clean Transparent Limiter (Default):** `-1.0 dBTP` 8 ms lookahead brickwall true-peak limiter with optional 80 Hz HPF — bit-transparent below ceiling, zero hard clipping, no aggressive loudness distortion in both browser and local helper renders.
- **Text-Based Editing & Dutch Captions (Phase 3):**
  - Collapsible **📝 Transcript & Dutch Captions** panel with clickable word-level transcript, live playback highlight, inline Dutch spelling edit (double-click), and detected filler/blooper quick-select chips.
  - Highlight words and click **✂ Cut Selected Text** to create synced non-destructive ripple cuts across all audio tracks AND the Camera Cuts lane (with full Undo/Redo).
  - Automatic Dutch caption cue grouping (timestamps shift automatically on ripple cuts), 3 caption styles (`Studio Clean`, `Broadcast Bold`, `Minimal Subtitle`), live Program Monitor preview, burned-in MP4 export, and **Export `.srt` / `.vtt`**.
  - Both Audio-Only Demo and 3-Camera Multicam Demo include a built-in Dutch word-level transcript so volunteers can test immediately in 1 click.
- **Optional Local Mac Helper (Phase 3 — `http://127.0.0.1:8789`):**
  - Self-contained Apple-Silicon-native Mac companion (`dist/Podcast-Studio-Helper-Mac.zip`) using a `RunAtLoad: false` LaunchAgent (`com.lucascasca.podcaststudiohelper.plist`) and pure Python 3 stdlib + `ffmpeg`.
  - Enables **⚡ Generate 720p Proxies**, **🎙 Offline Dutch Whisper Transcription** (`mlx-whisper` / `faster-whisper` / `whisper` CLI), and **⚡ Fast Native 4K/1080p Render** (with Clean Limiter & caption burn-in).
  - 100% optional: when offline, Podcast Studio works completely in the browser with zero console errors.
- **Smart Stereo-Only Auto-Camera Switching (Phase 4):**
  - Pure-JS spectral voiceprint speaker diarization (`Speaker A`, `Speaker B`, etc.) for volunteers who only have a single stereo/mono audio file, with optional **Visual Motion Assist**, **🔊 Listen** 2-second speaker preview clips, and 1-click **Generate Camera Cuts**.
- **Reusable Show Presets (Phase 4):**
  - Save & apply full show configurations (logo, layout, Clean Limiter settings, caption style, camera names, speaker/mic mappings, resolution) via `localStorage` and portable `.podcast-preset.json` files. Ships with built-in `"Studio Talkshow (1080p · Clean Limiter)"`.
- **Backwards-Compatible `.podcast.json` (`podcast-studio-v3`):** Opens `v1`, `v2`, and `v3` project files seamlessly.

## Offline & Helper Kits
- **Offline Browser Kit:** `dist/Podcast Studio.html` (open directly in Chrome/Edge — no internet required)
- **Mac Local Helper Installer:** `dist/Podcast-Studio-Helper-Mac.zip` (see `helper/README.md`)

## Verification
```bash
node test-unit.js          # 14/14 pure-JS DSP, transcript, diarization, preset & schema tests
python3 test-e2e.py        # Full Playwright + ffprobe/ffmpeg E2E verification
```
