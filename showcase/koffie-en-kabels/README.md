# Koffie & Kabels — Multicam Podcast Showcase Test Kit

A complete, realistic **53.3-second Dutch 2-speaker podcast episode** (*Koffie & Kabels*, hosted by **Bram** with guest **Noor van Dijk**) engineered to let you test **every single feature** of **Podcast Studio v3.0** right out of the box.

---

## What's in This Kit

| File | Specs | Purpose |
|---|---|---|
| `Koffie-en-Kabels_RODECaster_16ch.wav` | 16-ch, 24-bit, 48 kHz PolyWAV (`53.28 s`) | Native RØDECaster Pro II multitrack (`ch 0–1` Main Mix, `ch 2` Mic 1 Bram, `ch 3` Mic 2 Noor, `ch 4–15` unused silent) |
| `Koffie-en-Kabels_StereoOnly.wav` | 2-ch, 24-bit, 48 kHz Stereo WAV (`53.28 s`) | Stereo-only mix for testing **Phase 4 Smart Speaker Diarization Auto-Switch** |
| `Cam1_Bram_SonyFX3_1080p25.mp4` | `1920×1080`, `25 fps`, H.264 + scratch audio (`54.78 s`) | Host close-up — starts **1.50 s BEFORE** RØDECaster audio (`offset = -1.50 s`) |
| `Cam2_Noor_Canon_1080p24.mp4` | `1920×1080`, `24 fps`, H.264 + scratch audio (`51.48 s`) | Guest close-up — starts **1.80 s AFTER** RØDECaster audio (`offset = +1.80 s`) |
| `Cam3_Wide_iPhone_720p30.mp4` | `1280×720`, `30 fps`, H.264 + scratch audio (`54.18 s`) | Wide 2-shot — starts **0.90 s BEFORE** RØDECaster audio (`offset = -0.90 s`) |
| `Koffie-en-Kabels_Transcript_NL.json` | Word-level Dutch JSON (`133 words`) | Import directly for **Text-Based Editing** & **Dutch Captions** |
| `Koffie-en-Kabels_Transcript_NL.srt` | SubRip Dutch subtitles (`34 cues`) | Ready-to-use `.srt` subtitle file |
| `Koffie-en-Kabels_Logo.png` | `512×512` transparent circular PNG | Corner watermark overlay |
| `Koffie-en-Kabels_Background.png` | `1920×1080` studio card PNG | Background image for **Audio-Only Visual Card MP4** export |
| `Koffie-en-Kabels.podcast-preset.json` | Podcast Studio v3.0 Show Preset | 1-click preset with embedded logo, Clean Limiter `-1.0 dBTP`, 80 Hz HPF, Studio Clean captions, 1080p 25fps |

---

## Episode Timeline & Built-In Test Moments

| Time (Audio) | Speaker / Track | What Happens | Feature to Test |
|---|---|---|---|
| `00:00.35 – 00:10.62` | **Bram** (Mic 1) | Introduces *Koffie & Kabels* and guest Noor van Dijk | Clean host turn (**Cam 1**) |
| `00:10.97 – 00:22.06` | **Noor** (Mic 2) | Explains her 3 AM timeline disaster | Clean guest turn (**Cam 2**) + quieter guest level (`~4 dB` below Bram) for **Gain / Auto-Level** |
| `00:15.96 – 00:16.76` | **Bram** (Mic 1 *only*) | Dry throat-clear / cough (*"Khm! Khm."*) during Noor's sentence | **Per-Track Mute/Duck (`M`)** on Mic 1 without touching Noor |
| `00:22.41 – 00:30.48` | **Bram** (Mic 1) | False start / blooper (*"…je hele podc— uh, wacht even, ik struikel helemaal. Laten we die zin opnieuw doen."*) | **Ripple Cut (`Delete`)** or **Text-Based Editing** (select & delete sentence in transcript) |
| `00:30.93 – 00:35.98` | **Bram** (Mic 1) | Clean retake (*"Het mooiste is dat je binnen vijf minuten…"*) | Clean cut join & retake (**Cam 1**) |
| `00:36.33 – 00:41.97` | **Noor** (Mic 2) | Espresso joke (*"Zolang niemand z'n espresso over het mengpaneel gooit…"*) | Clean turn (**Cam 2**) |
| `00:42.22 – 00:46.49` | **Bram + Noor** (Both!) | ~3.5 s simultaneous laughing & banter (*"tweeduizendvierentwintig!"* / *"havermelk!"*) with a natural peak around `-2 dBFS` | **Overlap → Wide Cam 3 Auto-Switch** + **Clean Transparent Limiter** peak control |
| `00:46.84 – 00:52.53` | **Bram** (Mic 1) | Friendly wrap-up | Clean closing (**Cam 1**) |

---

## Step-by-Step Volunteer Test Checklist

### 1. Import & Mixed-Camera Auto-Sync (`1. Import`)
1. Drop **`Koffie-en-Kabels_RODECaster_16ch.wav`** into the Audio drop zone.
   - Verify it detects **16 channels**, auto-mutes the Main Mix reference track, shows **Mic 1 (Bram)** and **Mic 2 (Noor)**, and auto-hides the 12 unused silent channels (`ch 4–15`).
   - Rename Mic 1 → `Bram` and Mic 2 → `Noor`.
2. Drop all **3 camera MP4s** (`Cam1_Bram_SonyFX3_1080p25.mp4`, `Cam2_Noor_Canon_1080p24.mp4`, `Cam3_Wide_iPhone_720p30.mp4`) into the Cameras section.
   - Notice the mixed specs (`1080p25`, `1080p24`, `720p30`).
3. Click **Auto-Sync**.
   - Verify Podcast Studio aligns all 3 cameras automatically to within a frame of their true offsets:
     - **Cam 1 (Bram):** `≈ -1.50 s` (started early)
     - **Cam 2 (Noor):** `≈ +1.80 s` (started late)
     - **Cam 3 (Wide):** `≈ -0.90 s` (started early)
   - Hit **Check Sync** on any camera to verify crisp audio-video lock.

### 2. Clean & Cut (`2. Clean & Cut`)
4. **Per-Track Cough Mute:** Zoom in around `00:16.0` on **Mic 1 (Bram)**, drag-select Bram's cough (`00:15.96 – 00:16.76`), and press **`M`** (Mute/Duck). Play back and confirm Noor's voice stays completely untouched!
5. **Per-Track Gain / Auto-Level:** Notice Noor (Mic 2) is ~4 dB quieter than Bram (Mic 1). Bump Noor's Gain slider by `+3 dB` (or click **Auto-Level**) for balanced dialogue.
6. **Dutch Transcript & Text-Based Editing:**
   - Open the **Transcript** panel and import **`Koffie-en-Kabels_Transcript_NL.json`** (or run the local Dutch STT helper if connected).
   - Select Bram's blooper (*"Ja precies, en het mooiste is dat je dan in vijf seconden je hele podc— uh, wacht even, ik struikel helemaal. Laten we die zin opnieuw doen."*) and click **Delete Selection** (or drag-select `00:22.4 – 00:30.9` on the waveform and press **`Delete`**).
   - Verify the ripple cut trims audio, camera cuts, and captions cleanly together!
7. **Multitrack Auto-Switch + Overlap → Wide:**
   - Map **Mic 1 (Bram) → Cam 1**, **Mic 2 (Noor) → Cam 2**, and set **Wide / Safety Cam → Cam 3**.
   - Enable **Overlap → Wide** and click **Auto-Switch**.
   - Scrub to `00:42–00:46` (before cutting) / `00:34–00:38` (after cutting the blooper) and verify it automatically cuts to **Cam 3 (Wide)** during the simultaneous laugh!
8. **Live `1`–`3` Switching:** Press `Space` to play and tap keys **`1`**, **`2`**, **`3`** to punch manual angle overrides onto the Camera Cuts lane. Drag any cut edge to fine-trim, and test **Undo/Redo**.

### 3. Show Preset, Clean Limiter & Export (`3. Export`)
9. **Import Show Preset:** Open **Show Presets → Import** and select **`Koffie-en-Kabels.podcast-preset.json`**, then click **Apply**.
   - Verify it loads the **transparent circular logo** in the top-right corner, sets **Clean Transparent Limiter (`-1.0 dBTP`)**, **80 Hz Rumble Filter**, **Studio Clean** Dutch captions, and **1080p 25fps**.
10. **Test Clean Transparent Limiter:** Toggle between `-1.0 dBTP` and `-2.0 dBTP` (or nudge Gain up `+2 dB`) during the overlapping laugh peak to see clean peak control without harsh distortion.
11. **Export Deliverables:**
    - Export **Multicam MP4** (1080p or 720p, with corner logo & burned-in Dutch captions).
    - Export **Clean WAV** and **`.srt`** subtitles.
    - *(Optional)* Switch to **Visual Card** mode, load **`Koffie-en-Kabels_Background.png`**, and test **Audio-Only Visual Card MP4** export.

### 4. Bonus Test — Stereo-Only Speaker Diarization Auto-Switch (Phase 4)
12. Start a fresh project, drop **`Koffie-en-Kabels_StereoOnly.wav`** (just 2 channels, no separate mics!) plus the **3 camera MP4s**, click **Auto-Sync**, then run **Smart Stereo-Only Auto-Switch (Speaker Diarization)**.
    - Map Speaker 1 (Bram) → Cam 1, Speaker 2 (Noor) → Cam 2, Wide → Cam 3, and verify Podcast Studio automatically separates Bram and Noor from a single stereo mix!
