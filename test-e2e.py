#!/usr/bin/env python3
"""End-to-end Playwright + ffprobe/ffmpeg verification for Podcast Studio v3.0."""
import argparse, http.server, json, os, re, socketserver, subprocess, sys, tempfile, threading
from playwright.sync_api import sync_playwright

def start_static_server(directory):
    class QuietHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=directory, **kw)
        def log_message(self, *a):
            pass
    httpd = socketserver.TCPServer(("127.0.0.1", 0), QuietHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port

def run_suite(url):
    print(f"=== Podcast Studio v3.0 E2E Verification ({url}) ===")
    console_errors = []
    page_errors = []

    with tempfile.TemporaryDirectory() as tmpdir:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            # 1. Load app & verify Helper pill + zero console errors while offline
            page.goto(url, wait_until="networkidle", timeout=30000)
            page.wait_for_selector("#loadMulticamDemoBtn", timeout=10000)
            helper_txt = page.locator("#helperBtn").inner_text()
            assert "Local Helper" in helper_txt, f"Unexpected helper pill: {helper_txt}"
            print(f"  [PASS] Loaded v3.0 shell cleanly; helper pill='{helper_txt}'")

            # 2. Load 3-Cam Multicam Demo + verify Dutch Transcript & Text-Based Ripple Cutting
            page.click("#loadMulticamDemoBtn")
            page.wait_for_selector("#transcriptPanel:not([hidden])", timeout=15000)
            page.wait_for_selector(".tr-word", timeout=10000)
            word_count = page.locator(".tr-word").count()
            assert word_count >= 25, f"Expected >=25 transcript words, got {word_count}"

            # Click detected filler/blooper chip & cut selected text
            filler_chips = page.locator(".filler-chip")
            assert filler_chips.count() >= 1, "Expected detected blooper filler chip"
            filler_chips.first.click()
            page.click("#trCutBtn")
            cut_words = page.locator(".tr-word.cut").count()
            assert cut_words >= 2, f"Expected >=2 struck-through cut words, got {cut_words}"
            srt_text = page.evaluate("() => window.__podcastStudio.getExportSrt()")
            assert "Welkom" in srt_text and "wacht" not in srt_text.lower(), "SRT did not omit cut blooper!"
            print(f"  [PASS] Text-based editing: {word_count} Dutch words, cut {cut_words} blooper words, SRT shifted cleanly")

            # 3. Phase 4: Smart Stereo-Only Auto-Switch (Diarization)
            page.click("#autoSwitchToggleBtn")
            page.wait_for_selector("#autoSwitchPanel:not([hidden])", timeout=5000)
            page.click("#asTabStereo")
            page.click("#runDiarizeBtn")
            page.wait_for_selector("#stereoSpkRows .mic-map-item", timeout=10000)
            spk_rows = page.locator("#stereoSpkRows .mic-map-item").count()
            assert spk_rows >= 2, f"Expected >=2 diarized speakers, got {spk_rows}"
            page.click("#runStereoSwitchBtn")
            cam_cuts = page.evaluate("() => window.__podcastStudio.getState().cameraCuts.length")
            assert cam_cuts >= 2, f"Expected >=2 stereo camera cuts, got {cam_cuts}"
            print(f"  [PASS] Stereo diarization: {spk_rows} speakers detected -> {cam_cuts} Camera Cuts generated")

            # 4. Phase 4: Reusable Show Presets (save, apply, export JSON)
            page.click("#presetsBtn")
            page.wait_for_selector("#presetsModal:not([hidden])", timeout=5000)
            page.fill("#presetNameInput", "Vrijwilligers Talkshow")
            page.click("#savePresetBtn")
            assert "Vrijwilligers Talkshow" in page.locator("#presetsList").inner_text()
            with page.expect_download(timeout=10000) as dl_preset:
                page.click("#exportPresetBtn")
            preset_path = os.path.join(tmpdir, dl_preset.value.suggested_filename)
            dl_preset.value.save_as(preset_path)
            preset_json = json.loads(open(preset_path).read())
            assert preset_json["schema"] == "podcast-studio-preset-v1"
            page.click("#presetsCloseBtn")
            print(f"  [PASS] Show Presets: saved, listed, and exported '{dl_preset.value.suggested_filename}'")

            # 5. Step 3 Export: Clean Limiter default + SRT download + Multicam MP4 with burned-in Dutch captions
            page.click('button[data-step="export"]')
            page.wait_for_selector("#exportMp4Btn", timeout=5000)
            master_mode = page.evaluate("() => window.__podcastStudio.getState().mastering.masterMode")
            ceiling = page.evaluate("() => window.__podcastStudio.getState().mastering.truePeakCeilingDb")
            assert master_mode == "limiter" and ceiling == -1.0, f"Clean Limiter default broken: {master_mode} {ceiling}"
            assert page.locator("#exportBurnChk").is_checked(), "Burn Captions should default to checked"

            with page.expect_download(timeout=10000) as dl_srt:
                page.click("#exportSrtBtn")
            srt_path = os.path.join(tmpdir, dl_srt.value.suggested_filename)
            dl_srt.value.save_as(srt_path)
            assert "-->" in open(srt_path).read(), "Invalid SRT file"

            # Export 720p Multicam MP4 with burned-in Dutch captions
            page.select_option("#mp4ResSel", "720")
            with page.expect_download(timeout=90000) as dl_mp4:
                page.click("#exportMp4Btn")
            mp4_path = os.path.join(tmpdir, dl_mp4.value.suggested_filename)
            dl_mp4.value.save_as(mp4_path)
            browser.close()

        # Verify MP4 with ffprobe & ffmpeg Clean Limiter peak check
        probe = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", mp4_path
        ]))
        v_streams = [s for s in probe["streams"] if s["codec_type"] == "video"]
        a_streams = [s for s in probe["streams"] if s["codec_type"] == "audio"]
        assert len(v_streams) == 1 and v_streams[0]["width"] == 1280 and v_streams[0]["height"] == 720
        assert len(a_streams) == 1
        dur = float(probe["format"]["duration"])
        assert 8.0 <= dur <= 14.5, f"Unexpected duration: {dur}"

        eb = subprocess.run(
            ["ffmpeg", "-i", mp4_path, "-af", "ebur128=peak=true", "-f", "null", "-"],
            capture_output=True, text=True
        ).stderr
        peaks = re.findall(r"Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS", eb)
        tp = float(peaks[-1]) if peaks else -99.0
        assert tp <= -0.5, f"True peak exceeded Clean Limiter ceiling: {tp} dBFS"
        print(f"  [PASS] Multicam MP4 w/ burned Dutch captions: 1280x720, {dur:.2f}s, Clean Limiter peak {tp:.1f} dBFS")

    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"
    print("=== ALL v3.0 E2E CHECKS PASSED (0 console errors, 0 page errors) ===")

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=None)
    args = ap.parse_args()
    if args.url:
        run_suite(args.url)
    else:
        httpd, port = start_static_server("/workspace/podcast-studio")
        try:
            run_suite(f"http://127.0.0.1:{port}/")
        finally:
            httpd.shutdown()
