# Podcast Studio (v6.3)

Zero-install, volunteer-friendly browser podcast & multicam editor — built for RØDECaster Pro II PolyWAV recordings, stereo mixes, up to 5 cameras, Dutch text-based editing & captions, and clean transparent audio mastering.

**Live App:** https://kmhkasper-boop.github.io/podcast-studio/

## What's New in v6.3 — instant controls while playing, curved fades, pop-out transcript, second screen, alpha lower thirds, Premiere export
- **Instant response during playback:** mute, solo, arm, faders, the makeup slider, clip fades and razor cuts no longer freeze the screen. Playback now streams each mic through its own Web Audio gain node, rendered in short chunks just ahead of the playhead (no 1.6 GB limit on long episodes), so a mute or fader move is heard right away. The full mastered mix is rebuilt quietly when you stop, and only the changed track rows are redrawn.
- **Dot-and-curve audio fades:** every audio clip has a fade dot at its top-left and top-right corner. Drag a dot inward for a smooth (raised-cosine) fade curve drawn over the waveform, with a live length tooltip. Double-click a dot to remove the fade.
- **YouTube loudness is the Master default:** new projects use *Loudness Target -14 LUFS (YouTube · standard)*, with the transparent **-1.0 dBTP clean limiter** always on. *Clean Limiter only* is still one click away, and older projects keep their saved setting.
- **Picture & Video Inserts moved to the Graphics tab**, together with the new **＋ Lower Third (.mov alpha)** button.
- **Pre-rendered lower thirds with transparency:** load a ProRes 4444 `.mov` (or WebM with alpha). It sits on B1 as a *Transparent overlay*: no black box, its own length, no extra fade. The Mac Helper (v4.5.0) makes a transparent VP9 preview so Chrome shows it see-through, and Native Render composites the original file with its alpha.
- **Pop-out Transcribe panel:** **⧉ Pop out** turns the transcript into a floating window. Drag it by the title bar and resize it from any edge or corner; **⤓ Dock** puts it back. It stays open across Cut, Mix and Graphics.
- **Progress inside the transcript box:** the transcription progress bar sits at the top of the transcript box and disappears when the job succeeds. Errors stay as a small banner with Retry and ×.
- **Transcript in lines, edit a whole line:** words are clustered into caption-length lines. Double-click a line (or press Enter/F2 on a selection) to edit the whole line: Enter saves, Esc cancels and Tab moves to the next line. Word timings are redistributed when the number of words changes.
- **Timeline caption edits update the transcript:** changing a caption on the C1 lane (inline or in the Inspector) rewrites the matching transcript words.
- **Captions lane on top** of the timeline track stack.
- **🖥 Second Screen:** opens a live duplicate of the program preview in its own window. Drag it to your other display and press **F** for fullscreen (Space = play/pause). The small preview in the editor keeps running. With Chrome's window-management permission it can jump straight to the other screen.
- **Export tab, Transcript & Captions card:** transcript `.txt` (speakers and timestamps optional), plain `.txt` and word-level `.json`, next to `.srt`, `.vtt`, `.ass` and the PDF. Everything is timed on the edited episode.
- **Adobe Premiere Pro export:** an FCP7 XML (xmeml v5) sequence. V1 is the switched program and every synced camera angle sits on a track above it (turned off). Cameras are picture-only, so camera scratch audio is never included. The mic WAVs go on A1… (stereo split into L/R), captions come as markers plus an `.srt` from 00:00:00:00, and camera grades come as `.cube` LUTs for Lumetri ▸ Input LUT. Full file paths are included when the Mac Helper is running.

## What's New in v6.2.6 — Resolve: picture in sync, native Multicam, grades as LUTs, subtitles that land on time
- **Audio/video sync in Resolve fixed:** the Resolve timeline now runs at the cameras' own frame rate (read from the file header; *Timeline fps* in the Resolve card, default *Match cameras*). Before, 25p cameras went onto a 24p timeline and Resolve conformed them frame-for-frame — the picture played 4% slow and drifted away from the mic WAVs (about 1 s per 25 s). A toast warns when a camera still differs from the timeline rate.
- **Native Resolve Multicam clip (.fcpxml):** every camera is an angle of one `<multicam>` (synced on the program clock) and V1 is your cut as `<mc-clip>` edits picking the angle — open Resolve's Multicam viewer and switch angles on the fly. The mic WAVs stay synced audio tracks under it. Untick *.fcpxml as a Multicam clip* for the flat stacked timeline. Validated against the FCPXML 1.10 DTD.
- **.otio mic WAVs link:** `target_url` is now the plain absolute path. Resolve's OTIO reader does not decode `%20`, so `file:///Volumes/My%20Drive/.../Mic%201.wav` could not be opened.
- **No camera scratch audio in Resolve:** camera assets are declared video-only (Resolve ignored `srcEnable="video"`).
- **Take In/Out** trims the Resolve timeline exactly like the app's own renders.
- **Grades to Resolve:** one 33³ `.cube` per graded camera (`<camera file> - Cam N grade.cube`, the exact grade.js math). In Resolve copy them into the LUT folder (Project Settings ▸ Color Management ▸ Open LUT Folder ▸ Update Lists), then Media Pool ▸ right-click the camera clip ▸ **3D LUT** — every cut and multicam angle of that camera gets the grade. (Resolve imports no grades from FCPXML/OTIO except a subset of Final Cut's colour board.)
- **Captions:** Resolve imports neither OTIO/FCPXML markers nor FCPXML caption cards as subtitles, so the export adds `<name> - Resolve subtitles.srt`, timed on the exported timeline from **01:00:00:00** — right-click it in the Media Pool ▸ *Insert Selected Subtitles to Timeline Using Timecode*.
- Tests: `node test-v626.js` (11) and `python3 test-e2e-v626.py` (6 checks; set `FCPXML_DTD=/path/FCPXMLv1_10.dtd` for full DTD validation).

## What's New in v6.2.5 — DaVinci Resolve import fixed (.otio loads, Canon cameras relink)
- **.otio loads in Resolve again:** markers are written as the stock OpenTimelineIO `Marker.2` schema. The old `Marker.1` label made OTIO's upgrader look for a legacy `range` key, every marker range became empty and Resolve stopped with "failed to import OTIO timeline".
- **Cameras with embedded timecode relink (.fcpxml and .otio):** the app reads each camera's start timecode and frame rate straight from the file header (MP4/MOV `tmcd` track, MXF timecode component — a few hundred KB, never the media) and writes every source time in that timecode space (e.g. a Canon MP4 that starts at 01:23:45:12). Before, clips said "starts at 00:00:00:00" and Resolve refused to link them ("Mismatch between specified target timecodes … and located file timecodes").
- Each camera gets its own FCPXML format (e.g. 25p on a 24p timeline), asset names are the real file names, V1 sits on the exact timeline frame grid (no 1-frame overlaps), camera clips are video-only (scratch audio never exported), mono mic WAVs carry no bogus channel mapping, captions are clip markers.
- With the Mac Helper (v4.3.5) running, `.otio`/`.fcpxml` carry absolute `file://` paths to the camera originals and mic WAVs.
- Tests: `node test-v625.js` (9, incl. synthetic MP4/MOV/MXF timecode fixtures and a parse with the real OpenTimelineIO library).

## What's New in v6.2 — take length, linked audio, speaker pictures, reliable save/load
- **Take length (In/Out):** yellow IN/OUT handles on the ruler (dimmed outside), `[`/`]` set In/Out at the playhead, the ⟦⟧ button left of the ruler opens exact timecodes, and Export has Start/End with ±1-frame nudges. Browser export, captions and Mac Helper renders start exactly at Take In. (Collapse panel B moved to `}`.)
- **Extra audio from .mp4/.mov keeps its speed:** decoded at the session rate (48 kHz) and resampled when needed (44.1 ↔ 48 kHz).
- **Link to Audio Track** per camera (offset popover + Inspector): 🔗 badge; a linked imported track moves with its video; mic links feed Auto-Switch; Unlink anytime.
- **.mov without picture (ProRes / HEVC 10-bit):** a banner explains it and the Mac Helper converts a browser preview automatically when it runs (the original stays for export).
- **Snap to 00:00:** magnetic drag (16 px, hold Alt to slide freely) with a guide line, plus a Snap to 00:00 button in the offset popover and Inspector.
- **Auto-Switch accuracy:** Main Mix, muted, silent and unmapped tracks never compete; each mic is judged against its own noise floor and speech level, so a hot mic's bleed no longer wins; optional **Max Hold (s)** forces a change after N seconds.
- **Audio-only pictures:** several speaker photos switch with whoever talks (P1 lane, right-click to override) and picture/video **inserts** (B-roll) on the B1 lane with Start, Duration, Layout (full / PiP / side) and Fade — in preview, browser export and Mac Helper export.
- **Layout switcher** now sits in the top-centre of the header.
- **Save/load fixed:** projects store a media manifest (names, folders, sizes). Load the folder then the .json, or the .json first and click **Relink Media Folder** — tracks, cameras, extra audio, inserts and every edit land on the right files.
- Tests: `node test-v62.js` (14) and `python3 test-e2e-v62.py` (8 checks incl. both load orders with real ProRes / H.264 / WAV / 44.1 kHz MP4 fixtures).

## Earlier: v5.1 — Dialogue Transcript PDF
- **📄 Transcript PDF** (Transcript panel and Export panel): one click downloads `<episode>-transcript.pdf` — a readable dialogue (speaker name + flowing paragraphs, no timecodes), cut / deleted words left out, long monologues split into paragraphs at sentence ends, header (title, subtitle / take, speakers, date) and footer (title, Page X of Y). Speakers come from the speaker mic stems (loudest mic per word, labelled by track name), else stereo diarization names, else the transcript is one flowing block.
- 100% offline pure JS (`transcript-pdf.js`): real A4 PDF-1.4 with built-in Helvetica fonts and WinAnsi encoding (é ë ï ó ö ü ç € – — “ ” render correctly). No popup, no CDN.
- Tests: `node test-v51.js` (13 tests incl. pdfinfo/pdftotext when poppler is installed), `python3 test-e2e-v51.py`.

## Earlier: v5.0 — Audio edit like Resolve, Grading tab, graphics, hovering transport
- **Audio edit**: sticky timeline bar with horizontal zoom (Fit take / Fit all cams; Ctrl/Cmd + wheel) and a track-height slider 48-180 px (Alt/Option + wheel). Per-track ✂ split (`B` splits only the selected track, Split All splits everything), delete / trim / move clips, per-clip fade handles + numeric fades + quick buttons (baked into live playback and every export). Undo/Redo and Save/Load keep clips and fades.
- **Grading tab** (`grade.js`): auto-detects each camera's profile (container colour tag + frame statistics: Rec.709, Flat / Log, Phone HDR HLG/PQ), **Auto-Match All Cameras** to Cam 1 or a Natural Podcast Target, per-camera input profile + exposure / contrast / highlights / shadows / temperature / tint / saturation / vibrance / lift-gamma-gain, Before/After, Copy/Paste, Reset, `.cube` LUT export (17³ / 33³). Live in the Program Monitor, Floating Monitor, Fullscreen preview and the 4K/1080p export (WebGL with a Canvas2D fallback).
- **Whisper**: the in-browser model stays warm across takes (no more stuck "Loading Whisper" on take 2), a 25 s load-stall watchdog retries once and then offers Retry, clearer statuses. Native Apple-silicon transcription via the Mac Helper stays optional: one `pip3 install mlx-whisper`.
- **Spacebar + hovering transport bar**: Space is always Play/Pause (never scrolls the page); floating bar with ⏮, -5 s, -1 frame, Play/Pause, +1 frame, +5 s, speed 0.5 / 1 / 1.25 / 1.5 / 2x (really changes audio + video speed) and J / K / L shuttle.
- **Graphics** (`graphics.js`): lower thirds (5 presets, animated slide in/out), timed text, logo / watermark, QR code overlay at any position, on a G1 lane beside C1; rendered in the monitors, preview and the burned-in 4K/1080p export; saved in `.podcast.json`.
- Tests: `node test-unit.js && node test-takes.js && node test-mxf.js && node test-v45.js && node test-v46.js && node test-grade.js && node test-graphics.js && node test-v50.js`, then `python3 test-e2e-v50.py`.

## Earlier: v4.6 — 1-click Transcribe, Auto-Level Mics, floating monitor
- **Transcribe works out of the box**: Whisper (Transformers.js, `whisper-worker.js`) runs 100% in your browser — Auto / Dutch / English / German / French, Base (~150 MB) or Small (~500 MB) model cached after the first download, progress bar + Cancel, fills the transcript and the C1 caption timeline. The Mac Helper is optional (used only when it has Whisper and the language is fixed); there is no `pip` dead end any more.
- **DaVinci Resolve**: `.fcpxml` / `.otio` carry captions as *timeline markers* (one per cue, named with the text). They also download a matching `.srt` (untick to skip) — in Resolve use File > Import > Subtitle... to get real subtitles.
- **Preview flicker fix**: the Program Monitor holds the last good frame, skips redundant seeks and coalesces scrub seeks, so play start and scrub-resume no longer flash.
- **Auto-Level Mics** (Multitrack Audio toolbar): measures gated speech loudness per mic, sets each gain so speech sits at about -18 dBFS (+-24 dB range, peak-safe), applies live, one Undo. Imports stay clean (Clean Limiter -1.0 dBTP, 0 dB gains).
- **Bigger Program Monitor + Float**: larger by default; Float pops it out into a draggable, resizable window (title bar: active camera, play/pause, timecode, Dock, Fullscreen). Dock with the button, Esc, or a double-click on the title bar.

## What's New in v4.5 — Zoom, live mix, better Cam sync
- **Zoom out always fits.** Zoom 1 now shows the whole take at any length (1–2 h podcasts included; no fixed 500 px floor). New **Fit take / Fit all cams** buttons: *Fit all* stretches the timeline over the full length of long continuous camera clips (e.g. 60 min around an 8 min take) so you can position a camera. Ruler (hh:mm:ss, labels thin out down to ~0.05 px/s), waveforms, video bars and drags are all mapped through one view model; the canvas is capped at 30 000 px.
- **Live audio adjustments while playing.** Every track plays through its own Web Audio GainNode into a master chain (80 Hz high-pass → make-up gain → safety limiter at the ceiling). Gain, mute, solo, Multitrack ↔ Main Mix and mastering controls apply instantly (8 ms ramp, no pause, no restart). Structural edits (cuts, clips, Auto-Level) re-seat the graph at the current position. The offline master used for export/loudness stays the exact lookahead Clean Limiter (-1.0 dBTP by default); the live safety limiter is an approximation of it. Camera scratch audio is never exported. Very large shoots (stems > ~1.6 GB) fall back to the pre-mixed master.
- **Cam sync for silent cameras.** (a) A same-name `.MXF` next to a silent `.mp4` is kept as an *audio sidecar*: `mxf.js` is a pure-JS OP1a reader that reads only the sound bytes of the window being synced (no whole-file read) and Auto-Sync correlates that against the mics. (b) Cameras with no sound at all are matched by picture change-energy against the mics **and** against an already-synced camera. (c) **⌖ Match Playhead** is now side-by-side with a synced reference camera, a full-length scrubber, ±1f/±1s/±10s nudges and a **Play 3 s** preview.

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
- v4.6: `node test-unit.js && node test-takes.js && node test-mxf.js && node test-v45.js && node test-v46.js`, then `python3 test-e2e-v46.py [--real-whisper <folder>]`, `python3 test-e2e-v45.py`, `python3 test-e2e-multitake.py`, `python3 test-e2e.py`.
- v4.5: `node test-unit.js && node test-takes.js && node test-mxf.js && node test-v45.js`, then `python3 test-e2e-v45.py` (zoom/Fit, live mix, MXF sidecar, Match Playhead), `python3 test-e2e-multitake.py`, `python3 test-e2e.py`.
```bash
node test-unit.js          # 14/14 pure-JS DSP, transcript, diarization, preset & schema tests
python3 test-e2e.py        # Full Playwright + ffprobe/ffmpeg E2E verification
```
