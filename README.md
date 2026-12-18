# Podcast Studio (`v2.0`)

A volunteer-friendly, 100% client-side browser PWA for editing **RØDECaster Pro II** multitrack audio and **Multicam Video** podcasts — with a transparent **Clean Lookahead Limiter**, waveform **Auto-Sync**, live **`1`–`5` switching**, **Auto-Switch from Mics**, and client-side **Multicam MP4 / Audio Card MP4 / WAV** export.

**Live App:** https://kmhkasper-boop.github.io/podcast-studio/

## What's New in `v2.0` (Phase 2)

### 1. Transparent Clean Limiter (Default Master Dynamics)
- Replaced aggressive auto-loudness / speech-leveler with a **transparent 8 ms lookahead brickwall true-peak limiter (`-1.0 dBTP`)** using smooth pre-attack gain ramps and 150 ms release — leaving low-level inputs 100% bit-transparent and authentic with zero hard clipping or distortion.
- Includes clean **Gain** trim (`-12` to `+18 dB`), 1-click **Match Peak**, configurable ceiling (`-0.5` / `-1.0` / `-2.0 dBTP`), **80 Hz HPF**, live **Peak / Gain Reduction / LUFS** metering, and opt-in `Gentle Peak Normalize` or `LUFS Target` modes (capped at `+12 dB` max boost).

### 2. Multicam Video Sync, Live `1`–`5` Switching & Auto-Switch from Mics
- **Up to 5 Camera Angles:** Drop mixed HD/4K MP4, MOV, or WebM clips (Sony FX3, Canon, iPhone) with per-camera `Cover`/`Fit` 16:9 framing.
- **Automatic Audio-Waveform Sync:** Two-stage cross-correlation (200 Hz envelope + 4 kHz fine waveform) aligns every camera's scratch audio to the master track (positive or negative offsets), plus manual `-100ms`/`-1f`/`+1f`/`+100ms` nudge and **"🔊 Check Sync"** by ear.
- **Live Multicam Monitor & `1`–`5` Switching:** Program Monitor + synced Multiview Grid with red tally border; press `1`–`5` while playing or paused to record cuts onto the editable **Camera Cuts** lane (which ripples automatically in lockstep with audio ripple cuts).
- **Multitrack Auto-Switch from Mics:** Assign RØDECaster mics to cameras + Wide safety cam, with configurable **Min Hold** (default `2.5 s`), **Activity Threshold**, and **Overlap → Wide** detection.
- **Client-Side Multicam MP4 Export:** Switched 720p/1080p @ 24/25/30 fps H.264 + AAC/Opus MP4 with optional corner logo & title overlay and clean-limited master audio.
- **1-Click Multicam Demo:** Synthesizes 3 offset camera MP4s + 16-ch RØDECaster audio in-browser to test Auto-Sync, Auto-Switch, live `1`–`5`, and Multicam MP4 export immediately.

## Local & Live Testing
```bash
node test-unit.js          # 11 pure-JS unit tests (PolyWAV, Clean Limiter, Sync, Auto-Switch, v1/v2 JSON)
python3 test-e2e.py        # 11 Playwright + ffprobe/ffmpeg e2e checks (local)
python3 test-e2e.py --url https://kmhkasper-boop.github.io/podcast-studio/  # Live verification
```
