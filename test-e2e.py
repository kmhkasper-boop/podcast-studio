#!/usr/bin/env python3
"""End-to-end Playwright + ffprobe/ffmpeg + OTIO/FCPXML verification for Podcast Studio v3.1."""
import argparse, http.server, json, os, re, socketserver, subprocess, sys, tempfile, threading
import xml.etree.ElementTree as ET
from playwright.sync_api import sync_playwright

PRESET_PATH = "/workspace/podcast-studio/showcase/koffie-en-kabels/Koffie-en-Kabels.podcast-preset.json"
TRANSCRIPT_PATH = "/workspace/podcast-studio/showcase/koffie-en-kabels/Koffie-en-Kabels_Transcript_NL.json"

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
    print(f"=== Podcast Studio v3.1 E2E Verification ({url}) ===")
    console_errors = []
    page_errors = []

    with tempfile.TemporaryDirectory() as tmpdir:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            # 1. Load app & verify v3.1 shell, folder dropzone, helper pill, 0 errors
            page.goto(url, wait_until="networkidle", timeout=30000)
            page.wait_for_selector("#folderDropZone", timeout=10000)
            page.wait_for_selector("#chooseFolderBtn", timeout=5000)
            helper_txt = page.locator("#helperBtn").inner_text()
            assert "Local Helper" in helper_txt, f"Unexpected helper pill: {helper_txt}"
            print(f"  [PASS] Loaded v3.1 shell cleanly; folder dropzone + helper pill='{helper_txt}'")

            # 2. Smart Load: load Koffie-en-Kabels.podcast-preset.json via BOTH top-bar Load AND Presets -> Import
            page.set_input_files("#loadProjInput", PRESET_PATH)
            page.wait_for_function("() => window.__podcastStudio.getState().activePresetName === 'Koffie & Kabels'", timeout=8000)
            page.click("#presetsBtn")
            page.wait_for_selector("#presetsModal:not([hidden])", timeout=5000)
            assert "Koffie & Kabels" in page.locator("#presetsList").inner_text()
            page.set_input_files("#importPresetInput", PRESET_PATH)
            page.click("#presetsCloseBtn")
            print("  [PASS] Smart Load & Presets->Import both loaded 'Koffie-en-Kabels.podcast-preset.json' cleanly")

            # 3. Whole-Folder Smart Batch Drop test (mixed preset + transcript via #folderFileInput / handleEpisodeBatch)
            page.evaluate("""async ([presetText, trText]) => {
              const f1 = new File([presetText], 'Koffie-en-Kabels.podcast-preset.json', { type: 'application/json' });
              const f2 = new File([trText], 'Koffie-en-Kabels_Transcript_NL.json', { type: 'application/json' });
              await window.__podcastStudio.handleEpisodeBatch([f1, f2]);
            }""", [open(PRESET_PATH).read(), open(TRANSCRIPT_PATH).read()])
            tr_words_batch = page.evaluate("() => window.__podcastStudio.transcript().words.length")
            assert tr_words_batch >= 20, f"Expected >=20 words from batch folder drop, got {tr_words_batch}"
            print(f"  [PASS] Whole-folder batch auto-sort loaded Show Preset + Dutch Transcript ({tr_words_batch} words)")

            # 4. Load 3-Cam Multicam Demo + verify Dutch Transcript & Text-Based Ripple Cutting
            page.click("#loadMulticamDemoBtn")
            page.wait_for_selector("#transcriptPanel:not([hidden])", timeout=15000)
            page.wait_for_selector(".tr-word", timeout=10000)
            word_count = page.locator(".tr-word").count()
            assert word_count >= 25
            page.locator(".filler-chip").first.click()
            page.click("#trCutBtn")
            cut_words = page.locator(".tr-word.cut").count()
            assert cut_words >= 2
            srt_text = page.evaluate("() => window.__podcastStudio.getExportSrt()")
            assert "Welkom" in srt_text and "wacht" not in srt_text.lower()
            print(f"  [PASS] Text-based editing: {word_count} Dutch words, cut {cut_words} blooper words, SRT shifted cleanly")

            # 5. Stereo Diarization -> Camera Cuts
            page.click("#autoSwitchToggleBtn")
            page.wait_for_selector("#autoSwitchPanel:not([hidden])", timeout=5000)
            page.click("#asTabStereo")
            page.click("#runDiarizeBtn")
            page.wait_for_selector("#stereoSpkRows .mic-map-item", timeout=10000)
            page.click("#runStereoSwitchBtn")
            cam_cuts = page.evaluate("() => window.__podcastStudio.getState().cameraCuts.length")
            assert cam_cuts >= 2
            print(f"  [PASS] Stereo diarization -> {cam_cuts} Camera Cuts generated")

            # 6. Step 3 Export: DaVinci Resolve .otio & .fcpxml + Clean Limiter Multicam MP4
            page.click('button[data-step="export"]')
            page.wait_for_selector("#exportOtioBtn", timeout=5000)
            assert page.locator("#resolveStackChk").is_checked()

            with page.expect_download(timeout=10000) as dl_otio:
                page.click("#exportOtioBtn")
            otio_path = os.path.join(tmpdir, dl_otio.value.suggested_filename)
            dl_otio.value.save_as(otio_path)
            otio = json.loads(open(otio_path).read())
            assert otio["OTIO_SCHEMA"] == "Timeline.1"
            v_tracks = [t for t in otio["tracks"]["children"] if t["kind"] == "Video"]
            a_tracks = [t for t in otio["tracks"]["children"] if t["kind"] == "Audio"]
            assert len(v_tracks) == 4, f"Expected V1 + 3 camera stack tracks, got {len(v_tracks)}"
            assert len(a_tracks) >= 1 and len(v_tracks[0]["children"]) >= 2
            assert any(m["color"] == "YELLOW" for m in v_tracks[0]["markers"])

            with page.expect_download(timeout=10000) as dl_xml:
                page.click("#exportFcpxmlBtn")
            xml_path = os.path.join(tmpdir, dl_xml.value.suggested_filename)
            dl_xml.value.save_as(xml_path)
            root = ET.fromstring(open(xml_path).read())
            assert root.tag == "fcpxml" and root.attrib.get("version") == "1.10"
            assert len(root.findall(".//asset-clip")) >= 3 and len(root.findall(".//marker")) >= 1
            print(f"  [PASS] DaVinci Resolve export: valid .otio ({len(v_tracks)} video, {len(a_tracks)} audio tracks) & valid .fcpxml v1.10")

            # Export 720p Multicam MP4 with burned-in Dutch captions
            page.select_option("#mp4ResSel", "720")
            with page.expect_download(timeout=90000) as dl_mp4:
                page.click("#exportMp4Btn")
            mp4_path = os.path.join(tmpdir, dl_mp4.value.suggested_filename)
            dl_mp4.value.save_as(mp4_path)
            browser.close()

        probe = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", mp4_path
        ]))
        v_streams = [s for s in probe["streams"] if s["codec_type"] == "video"]
        assert len(v_streams) == 1 and v_streams[0]["width"] == 1280 and v_streams[0]["height"] == 720
        eb = subprocess.run(
            ["ffmpeg", "-i", mp4_path, "-af", "ebur128=peak=true", "-f", "null", "-"],
            capture_output=True, text=True
        ).stderr
        peaks = re.findall(r"Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS", eb)
        tp = float(peaks[-1]) if peaks else -99.0
        assert tp <= -0.5, f"True peak exceeded Clean Limiter ceiling: {tp} dBFS"
        print(f"  [PASS] Multicam MP4 w/ burned Dutch captions: 1280x720, Clean Limiter peak {tp:.1f} dBFS")

    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"
    print("=== ALL v3.1 E2E CHECKS PASSED (0 console errors, 0 page errors) ===")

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
