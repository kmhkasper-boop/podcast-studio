# Podcast Studio (`v1.0`)

A volunteer-friendly, 100% client-side browser PWA for editing **RØDECaster Pro II** multitrack podcasts and regular stereo/mono episodes — with broadcast **-16 LUFS** loudness leveling, non-destructive ripple cuts, per-track cough/bleed muting, and **MP4 + WAV** export.

**Live App:** https://kmhkasper-boop.github.io/podcast-studio/

## Features (Phase 1 — `v1.0`)

- **3-Step Volunteer Workflow:** `1. Import` → `2. Clean & Cut` → `3. Export`, plus a 1-page `? Help` quick-start overlay and a built-in **Demo Episode** generator.
- **Native RØDECaster Pro II PolyWAV Demuxer (`lib.js`):**
  - Pure-JS RIFF WAV & RF64 parser supporting 1–32 channels, 8/16/24/32-bit PCM & 32/64-bit IEEE Float (including `WAVE_FORMAT_EXTENSIBLE`).
  - Automatically recognizes **14-ch / 16-ch** layouts (`Main Mix`, `Mic 1–4`, `Bluetooth`, `SMART Pads`, `USB`) and **20-ch firmware 1.7.3+** layouts (`Main Mix`, `Fader 1–9` with automatic dual-mono collapse).
  - Auto-hides silent/unused channels (below `-70 dBFS`) with a `Show unused` toggle, and auto-mutes `Main Mix` when individual mic tracks are active so audio never doubles up.
  - Also supports dropping multiple individual mic WAVs at once, or regular stereo/mono WAV, MP3, M4A, FLAC, and OGG files.
- **Non-Destructive Editing:**
  - **Ripple Cut (`Delete` / `Backspace`):** removes mistakes and dead air across all tracks with smooth 10 ms click-free crossfades.
  - **Split Markers (`B`):** drop split points at the playhead and double-click between markers to select a segment.
  - **Per-Track Mute / Duck (`M`):** silence (`-60 dB`) or soft-duck (`-18 dB`) coughs and mic bleed on a single track with smooth 25 ms ramps while other speakers keep talking.
  - Per-track rename, Mute, Solo, Gain trim (`-12 dB` to `+12 dB`), and speaker **Auto-Level**, plus full Undo/Redo (`⌘Z` / `⌘⇧Z`).
- **Broadcast Loudness Engine (ITU-R BS.1770-4 / EBU R128):**
  - Real K-weighted gated integrated LUFS measurement + optional **80 Hz Rumble High-Pass** + gentle **Speech Leveler** + **5 ms lookahead true-peak limiter (`-1.0 dBTP`)**.
  - Target presets: `-16 LUFS` (Podcast Stereo, default), `-14 LUFS` (YouTube), `-19 LUFS` (Podcast Mono).
- **MP4 (Image + Logo) & WAV Export:**
  - Visual 16:9 card builder: upload background image (cover/fit) or pick a studio gradient, add logo with corner placement/size/opacity, episode title & subtitle, and optional real-time animated audio waveform.
  - Fast client-side **MP4** export (1080p / 720p H.264 + AAC/Opus via WebCodecs + vendored `mp4-muxer`) and **16/24-bit 48 kHz WAV** export.
- **Project Save / Load (`.podcast.json`):** Save and restore all cuts, mute/duck regions, track settings, loudness targets, and visual card layouts.

## Privacy
100% client-side in your browser. Audio files never leave your computer.

## Local Testing
```bash
node test-unit.js          # Pure-JS engine unit tests
python3 test-e2e.py        # Full Playwright + ffprobe/ffmpeg e2e suite (local)
python3 test-e2e.py --url https://kmhkasper-boop.github.io/podcast-studio/  # Live verification
```

## Roadmap
- **Phase 2:** Multicam video import, waveform auto-sync, live `1`–`5` camera switching, multitrack mic→cam auto-switch, multicam MP4 export.
- **Phase 3:** Optional local companion helper (`ffmpeg` 720p CFR proxies + native 4K render + Dutch STT via Whisper `large-v3-turbo` / Parakeet v3 + text-based editing).
- **Phase 4:** Smart stereo speaker diarization + voice-to-camera mapping & reusable show presets.
