# Podcast Studio Helper (v3.0 — Optional Local Companion)

Adds fast local **ffmpeg** 720p CFR video proxies, native **1080p/4K MP4** rendering (using the same transparent **Clean Limiter** — no loudnorm distortion), and optional local **Dutch Speech-to-Text** to [Podcast Studio](https://kmhkasper-boop.github.io/podcast-studio/).

Everything stays 100% local on `http://127.0.0.1:8789`.

## Quick Install (macOS — Apple Silicon Native)
1. Unzip `Podcast-Studio-Helper-Mac.zip`.
2. Double-click `install.command` (or run `./install.sh` in Terminal).
3. It copies **Podcast Studio Helper.app** into `/Applications`, configures a `RunAtLoad: false` LaunchAgent (`com.lucascasca.podcaststudiohelper`) so macOS never kills the server when the launcher exits, and opens Podcast Studio in your browser.
4. Look for the green **Helper: Connected** pill in Podcast Studio's top bar!

## Optional: Enable Local Dutch Speech-to-Text
On Apple Silicon Macs (recommended, ~13× real-time):
```bash
pip3 install mlx-whisper
```
On Intel Macs / Windows / Linux:
```bash
pip3 install faster-whisper
```
Restart Podcast Studio Helper after installing and click **Transcribe Dutch** in Step 2!

## Running Manually (macOS / Linux / Windows)
```bash
python3 server.py --port 8789
```
