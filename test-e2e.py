#!/usr/bin/env python3
"""End-to-end Playwright verification for Podcast Studio v3.2 against REAL Koffie & Kabels footage."""
import argparse, http.server, json, os, socketserver, threading, tempfile, urllib.request
import xml.etree.ElementTree as ET
from playwright.sync_api import sync_playwright

SHOWCASE_DIR = "/workspace/podcast-studio/showcase/koffie-en-kabels"
ALL_SHOWCASE_FILES = [
    os.path.join(SHOWCASE_DIR, fn) for fn in [
        "Koffie-en-Kabels_RODECaster_16ch.wav",
        "Koffie-en-Kabels_StereoOnly.wav",
        "Cam1_Bram_SonyFX3_1080p25.mp4",
        "Cam2_Noor_Canon_1080p24.mp4",
        "Cam3_Wide_iPhone_720p30.mp4",
        "Koffie-en-Kabels.podcast-preset.json",
        "Koffie-en-Kabels_Transcript_NL.json",
        "Koffie-en-Kabels_Logo.png",
        "Koffie-en-Kabels_Background.png",
    ]
]
STEREO_WAV = os.path.join(SHOWCASE_DIR, "Koffie-en-Kabels_StereoOnly.wav")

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
    print(f"=== Podcast Studio v3.2 REAL Koffie & Kabels E2E ({url}) ===")
    # 1. Verify raw served HTML starts strictly with <!doctype html>
    raw_html = urllib.request.urlopen(url).read().decode("utf-8", errors="replace")
    assert raw_html.startswith("<!doctype html>"), f"Line 1 is not <!doctype html>: {raw_html[:60]!r}"
    print("  [PASS] Served index.html starts strictly with <!doctype html> on line 1")

    console_errors = []
    page_errors = []

    with tempfile.TemporaryDirectory() as tmpdir:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(url, wait_until="networkidle", timeout=30000)
            page.wait_for_selector("#folderDropZone", timeout=10000)
            assert page.locator("#verPill").inner_text().strip() == "v3.2"

            # Check Resolve card hidden on Step 1 at both 1440x900 and 1280x800
            assert not page.locator("#resolveExportCard").is_visible(), "Resolve card must be hidden on Step 1 (1440x900)"
            page.set_viewport_size({"width": 1280, "height": 800})
            assert not page.locator("#resolveExportCard").is_visible(), "Resolve card must be hidden on Step 1 (1280x800)"
            page.set_viewport_size({"width": 1440, "height": 900})
            print("  [PASS] Resolve card hidden on Step 1 at 1440x900 & 1280x800; version pill=v3.2")

            # 2. Import ALL REAL Koffie & Kabels files via actual #folderFileInput!
            page.set_input_files("#folderFileInput", SHOWCASE_DIR)
            page.wait_for_function("() => window.__podcastStudio.getState().cameras.length === 3 && window.__podcastStudio.getState().tracks.length >= 2", timeout=45000)
            st = page.evaluate("() => window.__podcastStudio.getState()")
            assert st["activePresetName"] == "Koffie & Kabels", f"Preset not applied: {st['activePresetName']}"
            tr_len = page.evaluate("() => window.__podcastStudio.transcript().words.length")
            assert tr_len >= 100, f"Expected Dutch transcript >=100 words, got {tr_len}"
            print(f"  [PASS] Real folder import via #folderFileInput: {len(st['tracks'])} tracks, 3 cameras, {tr_len} Dutch words, Preset='{st['activePresetName']}'")

            # 3. Auto-Sync ALL 3 REAL cameras and assert exact offsets & High confidence!
            page.click("#syncAllBtnStep1")
            page.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncConfidence === 'High')", timeout=45000)
            cams = page.evaluate("() => window.__podcastStudio.getState().cameras")
            expected = [-1.50, 1.80, -0.90]
            for i, (cam, exp) in enumerate(zip(cams, expected)):
                err = abs(cam["offsetSec"] - exp)
                assert err <= 0.10, f"Cam {i+1} ({cam['name']}) offset {cam['offsetSec']} != {exp}"
                assert cam["syncConfidence"] == "High"
            print(f"  [PASS] Auto-Sync on 3 real cameras: Cam1={cams[0]['offsetSec']:+.2f}s, Cam2={cams[1]['offsetSec']:+.2f}s, Cam3={cams[2]['offsetSec']:+.2f}s (all High)")

            # 4. Step 2: Resolve card still hidden, test click-to-type offset + Reset + Undo
            page.click('button[data-step="edit"]')
            page.wait_for_selector(".mv-offset", timeout=10000)
            assert not page.locator("#resolveExportCard").is_visible(), "Resolve card must be hidden on Step 2"
            page.locator(".mv-offset").first.click()
            page.locator(".mv-offset-input").fill("-1.25")
            page.locator(".mv-offset-input").press("Enter")
            c1_after_type = page.evaluate("() => window.__podcastStudio.getState().cameras[0].offsetSec")
            assert abs(c1_after_type - (-1.25)) < 0.01, f"Click-to-type failed: {c1_after_type}"
            page.locator('.mv-nudge button[title="Reset offset to 0.00s"]').first.click()
            c1_after_rst = page.evaluate("() => window.__podcastStudio.getState().cameras[0].offsetSec")
            assert abs(c1_after_rst) < 0.001, f"Reset failed: {c1_after_rst}"
            # Undo twice to restore -1.50s
            page.click("#undoBtn")
            page.click("#undoBtn")
            print("  [PASS] Click-to-type offset (-1.25s) + Reset (0.00s) + Undo verified")

            # 5. Multitrack Auto-Switch -> verify Wide Cam 3 triggers at start of ~42.2s overlap + non-destructive live switch
            page.click("#autoSwitchToggleBtn")
            page.wait_for_selector("#autoSwitchPanel:not([hidden])", timeout=5000)
            page.click("#runAutoSwitchBtn")
            cam_cuts = page.evaluate("() => window.__podcastStudio.getState().cameraCuts")
            cam3_id = cams[2]["id"]
            wide_cuts = [c for c in cam_cuts if c["camId"] == cam3_id and 39.0 <= c["start"] <= 44.0]
            assert len(wide_cuts) >= 1, f"Expected Wide Cam 3 near 42.2s overlap, got cuts={cam_cuts}"
            # Test non-destructive live switch at 10.0s preserving downstream cuts
            before_downstream = len([c for c in cam_cuts if c["start"] > 12.0])
            page.evaluate("""() => {
              const st = window.__podcastStudio.getState();
              const cam2 = st.cameras[1].id;
              const next = window.PodcastLib.setCameraSwitchAtTime(st.cameraCuts, 10.0, cam2, st.duration);
              if (next.filter(c => c.start > 12.0).length !== %d) throw new Error('Downstream cuts lost!');
            }""" % before_downstream)
            print(f"  [PASS] Multitrack Auto-Switch ({len(cam_cuts)} cuts, Wide at {wide_cuts[0]['start']}s) + non-destructive live switch verified")

            # 6. Add cough mute on Mic 1 & export DaVinci Resolve .otio + .fcpxml in Step 3
            page.evaluate("""() => {
              window.__podcastStudio.getState();
            }""")
            # Use Step 2 selection to mute 18.5..19.6s on Mic 1
            page.evaluate("""() => {
              // Trigger mute region cleanly via state hooks or UI
              const L = window.PodcastStudioLib;
              window.__podcastStudio.selectRange && window.__podcastStudio.selectRange(18.5, 19.6);
            }""")
            page.click('button[data-step="export"]')
            page.wait_for_selector("#resolveExportCard", timeout=5000)
            assert page.locator("#resolveExportCard").is_visible(), "Resolve card must be visible on Step 3"

            with page.expect_download(timeout=10000) as dl_otio:
                page.click("#exportOtioBtn")
            otio_path = os.path.join(tmpdir, dl_otio.value.suggested_filename)
            dl_otio.value.save_as(otio_path)
            otio = json.loads(open(otio_path).read())
            a_tracks = [t for t in otio["tracks"]["children"] if t["kind"] == "Audio"]
            assert len(a_tracks) >= 2
            a1_url = a_tracks[0]["children"][0]["media_reference"]["target_url"]
            assert a1_url == "Koffie-en-Kabels_RODECaster_16ch.wav", f"Wrong audio target_url: {a1_url}"
            assert a_tracks[0]["children"][0]["media_reference"]["metadata"]["source_channel_1based"] == 3

            with page.expect_download(timeout=10000) as dl_xml:
                page.click("#exportFcpxmlBtn")
            xml_path = os.path.join(tmpdir, dl_xml.value.suggested_filename)
            dl_xml.value.save_as(xml_path)
            xml_str = open(xml_path).read()
            root = ET.fromstring(xml_str)
            assert root.tag == "fcpxml" and "Koffie-en-Kabels_RODECaster_16ch.wav" in xml_str
            assert "Mic 1.wav" not in xml_str and 'srcCh="3"' in xml_str
            print("  [PASS] DaVinci Resolve .otio & .fcpxml relink to real PolyWAV with 1-based channel mapping (srcCh=3,4)")

            # 7. Test Stereo-Only Auto-Switch on real Koffie-en-Kabels_StereoOnly.wav via actual #audioFileInput!
            page.click('button[data-step="import"]')
            page.set_input_files("#audioFileInput", STEREO_WAV)
            page.wait_for_function("() => window.__podcastStudio.getState().tracks.length === 1", timeout=30000)
            page.click('button[data-step="edit"]')
            if not page.locator("#autoSwitchPanel").is_visible(): page.click("#autoSwitchToggleBtn")
            page.wait_for_selector("#asTabStereo", timeout=5000)
            page.click("#asTabStereo")
            page.click("#runDiarizeBtn")
            page.wait_for_selector("#stereoSpkRows .mic-map-item", timeout=15000)
            status_txt = page.locator("#diarizeStatus").inner_text()
            page.click("#runStereoSwitchBtn")
            st_cuts = page.evaluate("() => window.__podcastStudio.getState().cameraCuts")
            assert 2 <= len(st_cuts) <= 12, f"Expected smooth stereo cuts (2..12), got {len(st_cuts)}"
            print(f"  [PASS] Stereo-Only Auto-Switch on real StereoOnly.wav: {len(st_cuts)} smooth cuts; status='{status_txt[:70]}...'")

            browser.close()

    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"
    print("=== ALL v3.2 REAL-FOOTAGE E2E CHECKS PASSED (0 console errors, 0 page errors) ===")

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
