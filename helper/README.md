# Podcast Studio Helper (v4.5.0 — Optional Local Companion)

Adds fast local **ffmpeg** 720p video proxies (keeping the source frame rate), native **1080p/4K MP4** rendering straight from local files (using the same transparent **Clean Limiter** — no loudnorm distortion, camera scratch audio never mixed in), one-click **Storyboard Studio previews** (`_previews/<name>.preview.mp4`), and optional local **Dutch Speech-to-Text** to [Podcast Studio](https://kmhkasper-boop.github.io/podcast-studio/) and [Storyboard Studio](https://kmhkasper-boop.github.io/storyboard-studio/).

Everything stays 100% local on `http://127.0.0.1:8789`. Nothing is uploaded.

## Quick Install (macOS — Apple Silicon Native)
1. Unzip `Podcast-Studio-Helper-Mac.zip`.
2. Double-click `install.command` (or run `./install.sh` in Terminal).
3. It copies **Podcast Studio Helper.app** into `/Applications`, configures a `RunAtLoad: false` LaunchAgent (`com.lucascasca.podcaststudiohelper`) so macOS never kills the server when the launcher exits, and opens Podcast Studio in your browser.
4. Look for the green **Helper: Connected** pill in Podcast Studio's top bar!

## Helper Token (v4.1 — paste once)
Local-file features (proxies/renders from disk, Storyboard Studio **Make Previews**) need a secret token, so that other websites can't use the helper.
The token lives in `~/Library/Application Support/PodcastStudioHelper/token` (readable only by you).

- Show it: `cat ~/Library/Application\ Support/PodcastStudioHelper/token`
- Or double-click `copy-token.command` (the installer also copies it to the clipboard).
- Paste it once into Storyboard Studio → **☰ → 🎬 Make Previews…** (saved in that browser).

## Security (v4.1)
- Only `https://kmhkasper-boop.github.io` and pages on `http://localhost` / `http://127.0.0.1` may talk to the helper (exact match; `Origin: null` is refused).
- Requests that change things or read local files need the `X-Helper-Token` header and `Content-Type: application/json`.
- Local paths must be inside your home folder (not `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config`, `~/.kube`, `~/Library/Keychains`) or on `/Volumes`. Renders only write `.mp4`/`.mov`/`.wav` and never overwrite an existing file unless asked, and only inside an output/export/render/cache/project folder.

## Transparent lower thirds (v4.5.0)
- `POST /api/proxy` with the form field `alpha=auto` probes the upload with ffprobe. When the video has an alpha channel (ProRes 4444, PNG/QTRLE, VP9 alpha, …) the helper returns a transparent **VP9 `.webm` (yuva420p)** preview that Chrome plays see-through. Opaque files still get the 720p H.264 proxy.
- Native Render: inserts with the `overlay` layout are scaled to fit, padded with fully transparent pixels and composited with their alpha (no black box).
- Health `capabilities` adds `alpha_proxy` and `alpha_overlay`.

## Storyboard Studio — Reveal in Finder (v4.4.1)
Storyboard Studio's right-side panel has a **📂 Finder** button on every picture and clip. It calls `POST /api/reveal` (token required) with either
`{ "path": "/abs/path" }` or `{ "name": "clip.mp4", "size": 12345, "relPath": "Clips 1080p/clip.mp4", "folderName": "Project Folder" }`
(a browser only knows the name, byte size and path inside the opened folder). The helper finds that exact file — the project folder it found before, then Spotlight by exact name, then a bounded walk of `/Volumes` for drives Spotlight does not index (exFAT T7) — accepting only exact byte-size matches inside your home folder, `/Volumes` or `/tmp`, prefers the one whose folder path matches, and runs `open -R` so Finder shows it selected. Nothing is moved, copied or uploaded.

## Storyboard Studio previews
Storyboard Studio → **🎬 Make Previews** calls `POST /api/storyboard-previews` with `{ "folderPath": "/Volumes/T7/…/Project", "width": 640 }` and polls `GET /api/job/<jobId>`. For every video in the folder it writes `<clip folder>/_previews/<name>.preview.mp4` (640 px wide, H.264, no sound), skipping previews that are already newer than their clip.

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


## v4.4.0 — Large / 4K caption exports from Storyboard Studio

- `POST /api/captions-prores4444` also accepts the caption frames as binary `multipart/form-data`
  (part `meta` = JSON with title, fps, outputDir and frameOrder, plus one PNG part per unique frame), streamed
  straight to disk. Storyboard Studio v5.7.1 uses this for large / 4K ProRes 4444 caption exports, which used to
  fail in the browser with "Invalid string length" (one giant base64 JSON upload). `/api/health` reports
  `capabilities.captions_prores4444_binary: true`. The old JSON upload (128 MB limit) still works for older app versions.

## v4.3.5 — DaVinci Resolve export finds your mic WAVs too (Podcast Studio v6.2.5)

- /api/locate-media also accepts aud_N keys, so the app can write absolute file:// paths for the mic WAVs
  (not only the cameras) into the .otio / .fcpxml it exports for DaVinci Resolve. Read-only: name + byte-size lookup.

## v4.3.4 — Native Render stays in sync over the whole video (Podcast Studio v6.2.4)

- **Fixed audio/video drifting apart in multicam Native Render.** Canon camera files (MVI_*.MP4) carry a timecode track.
  The helper copied it into every rendered camera shot, and when the shots were joined, ffmpeg pushed some of the following shots
  about 2 frames later. The final pass filled those gaps with repeated frames, so the picture fell further behind the audio after
  every camera switch (about 0.6 s late after 7 minutes / 48 switches).
- Each shot is now rendered as pure video (no timecode or data track), joined with its exact length, and every frame of the
  switched program is placed on the exact output frame grid (frame N at N / fps). So there is no cumulative drift, however many
  camera switches there are, and this also works at 23.976 / 29.97 / 59.94 fps.
- Tested with 40 camera switches of fractional lengths (0.29–3.07 s) at 24 and 29.97 fps, with libx264 and Apple Silicon
  h264_videotoolbox: every switch lands on its planned frame and video length = audio length within 1 frame.

## v4.3.3 — Burned-in captions + T7 drives (Podcast Studio v6.2.3)

- **Native Render with burned-in captions works again.** Homebrew's ffmpeg has no libass "subtitles" filter, so the caption step failed with HTTP 500. Podcast Studio now draws each caption as a transparent image, exactly like the preview, and the helper lays them over the video with plain ffmpeg. If an older page sends only an SRT, the helper uses libass when available and otherwise returns a clear message.
- **Camera files on external drives are used in place.** Spotlight does not index exFAT drives like the T7, so the helper now also does a quick search of /Volumes (exact file name and size, max 5 folders deep, max 5 seconds, skipping system and trash folders).
- **A full disk is a clear message, not a 500.** If the disk fills up during an upload or render, the helper stops, deletes the partial upload and returns "No space left on device" (HTTP 507).

## v4.3.2 — Correct disk space + no more copying camera files (Podcast Studio v6.2.2)

- **Disk space now matches Finder.** macOS keeps "purgeable" space (iCloud/Photos caches, local snapshots) that it frees by itself when an app writes. The old check (statvfs, like Terminal's df) left that out, so it reported about 34–39 GB free while Finder showed about 94 GB. The helper now asks macOS for the same "available" number Finder shows.
- **Realistic space estimate.** A render needs the upload once plus room for the H.264 MP4: 25% of the upload, at least 2 GiB and at most 8 GiB. The error now says what is needed and what is available.
- **Zero-copy Native Render.** The browser used to send every camera original (e.g. 79 GB) to the helper, which copied it into a temp folder first; that copy is what needed the space. Helper 4.3.2 finds the originals already on your Mac with Spotlight (exact file name and byte size, only in your home folder and /Volumes) and reads them in place, so only the master audio and small images are sent. If a file cannot be found it falls back to the upload.
- **Leftover temp folders are cleaned up** at startup and before each render (folders left by a crashed or stopped render; never one that is still in use).

## v4.3.1 — Native Render fix (Podcast Studio v6.2.1)
- **Fixed HTTP 500 on Native Render (Helper).** The upload (master WAV + original camera files) was read from the
  socket in one single call; for multi-GB camera files macOS refuses that read (OSError: [Errno 22] Invalid argument).
  Uploads are now streamed to a temp folder in 1 MiB chunks (no RAM spike, no size limit beyond free disk space).
- **Multicam Native Render now follows your camera switches** (every camera cut, take In/Out and ripple cut), instead of
  rendering camera 1 only. Each shot is rendered on the output frame grid and joined losslessly.
- Uses the Apple Silicon hardware H.264 encoder (h264_videotoolbox) when it works on this Mac, with automatic libx264 fallback.
- Every failure now returns a clear JSON error message (shown in Podcast Studio) instead of a bare 500.
- Updating: double-click **install.command** (if macOS blocks it: right-click → Open). It replaces the old helper and
  restarts it; check http://127.0.0.1:8789/api/health shows "version": "4.4.0".

## v4.3.0 — Podcast Studio v6.2 renders

`POST /api/render` now honours the trimmed take (`videoStartSec`, `duration`) and draws timed `overlays` (speaker photos for audio-only episodes and picture/video inserts, full-frame or PiP, with alpha fades) sent as `media_<id>` files. `/api/proxy` also makes browser previews of ProRes/HEVC `.mov` files.

## v4.2.0 — ProRes 4444 Alpha captions (Storyboard Studio)

`POST /api/captions-prores4444` (token + exact origin + JSON required, body up to 128 MB) turns Storyboard Studio's alpha
captions into a DaVinci Resolve-ready **ProRes 4444 `.mov` with alpha** (`prores_ks`, profile 4444, `yuva444p10le`).

- Storyboard Studio sends deduplicated frames: `{title, fps, outputDir?, uniqueFrames: {id: base64 PNG}, frameOrder: [id, ...]}`.
  Each unique PNG is written once to a private temp folder; the sequence is built from symlinks (no duplicate copies).
- Or convert an exported, unzipped PNG folder: `{pngDir: "/path/Title_Captions_24fps", fps: 24, outputDir?}`.
- Saves to `~/Desktop` by default as `<Title> - Captions Alpha (<fps>fps).mov` (never overwrites; adds " (2)" etc).
- Background job: poll `GET /api/job/<id>` for `progress` (0..1); when done it has `outputPath`, `frames`,
  `uniqueFrames`, `fps`, `sizeBytes` (also under `result`). Temp files are always removed.

Manual equivalent: `ffmpeg -framerate 24 -i caption_%06d.png -c:v prores_ks -profile:v 4444 -pix_fmt yuva444p10le -vendor apl0 captions_alpha.mov`
