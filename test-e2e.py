#!/usr/bin/env python3
"""End-to-end Playwright verification for Podcast Studio v4.0 against REAL Koffie & Kabels footage."""
import argparse, http.server, json, os, socketserver, threading, tempfile, urllib.request
import xml.etree.ElementTree as ET
from playwright.sync_api import sync_playwright

SHOWCASE_DIR = "/workspace/podcast-studio/showcase/koffie-en-kabels"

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
    print(f"=== Podcast Studio v4.0 REAL Koffie & Kabels E2E ({url}) ===")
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
            assert page.locator("#verPill").inner_text().strip() == "v4.0"
            assert not page.locator("#resolveExportCard").is_visible()
            assert not page.locator("#showTextChk").is_checked(), "showText should default OFF"
            print("  [PASS] v4.0 shell loaded; Resolve card hidden on Step 1; Title overlay defaults OFF")

            # 1. Real folder import + Auto-Sync
            page.set_input_files("#folderFileInput", SHOWCASE_DIR)
            page.wait_for_function("() => window.__podcastStudio.getState().cameras.length === 3 && window.__podcastStudio.getState().tracks.length >= 2", timeout=45000)
            page.click("#syncAllBtnStep1")
            page.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncConfidence === 'High')", timeout=45000)
            cams = page.evaluate("() => window.__podcastStudio.getState().cameras")
            for i, (cam, exp) in enumerate(zip(cams, [-1.50, 1.80, -0.90])):
                assert abs(cam["offsetSec"] - exp) <= 0.10, f"Cam {i+1} offset {cam['offsetSec']} != {exp}"
            print(f"  [PASS] Real folder import + Auto-Sync: Cam1={cams[0]['offsetSec']:+.2f}s, Cam2={cams[1]['offsetSec']:+.2f}s, Cam3={cams[2]['offsetSec']:+.2f}s (all High)")

            # 2. Step 2: Paused Program Monitor non-black seek test at 0s, 6s, 13s, 30s + PGM badge dedupe
            page.click('button[data-step="edit"]')
            page.wait_for_selector("#pgmCanvas", timeout=10000)
            assert not page.locator("#resolveExportCard").is_visible()
            pgm_badge = page.locator("#pgmBadge").inner_text()
            assert pgm_badge.count("Cam 1") <= 1 and pgm_badge.count("CAM 1") <= 1, f"Doubled Cam label in PGM badge: {pgm_badge}"
            for ts in [0.5, 6.0, 13.0, 30.0]:
                page.evaluate(f"() => window.__podcastStudio.seekSrc({ts})")
                page.wait_for_timeout(450)
                stats = page.evaluate("""() => {
                  const cv = document.getElementById('pgmCanvas');
                  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
                  let sum = 0, bright = 0;
                  for (let i = 0; i < d.length; i += 64) {
                    const y = (d[i] + d[i+1] + d[i+2]) / 3;
                    sum += y;
                    if (y > 35) bright++;
                  }
                  return { mean: sum / (d.length / 64), bright };
                }""")
                assert stats["bright"] > 100 and stats["mean"] > 20, f"Paused PGM black/blank at {ts}s: {stats}"
            print(f"  [PASS] Paused Program Monitor renders non-black video frames at 0.5s, 6s, 13s, 30s; PGM badge='{pgm_badge}'")

            # 3. Pro NLE Workspace Mode Switcher + Visible Video Tracks V1-V3 + Audio Split + C1 Caption Track
            assert page.locator(".vtrack-row").count() == 3, "Expected 3 visible video tracks V1-V3"
            page.click("#syncWaveToggleBtn")
            page.click("#wsModeAudio")
            assert not page.locator("#multicamPanel").is_visible(), "Multitrack Audio mode should hide video monitor"
            assert not page.locator("#videoTracksContainer").is_visible(), "Multitrack Audio mode should hide V1-V3"
            page.click("#wsModeCam")
            assert page.locator("#multicamPanel").is_visible()
            page.click("#wsModeAll")
            assert page.locator(".vtrack-row").count() == 3

            # Split audio clip at 10s
            before_clips = page.locator(".aclip-box").count()
            page.evaluate("() => window.__podcastStudio.seekSrc(10.0)")
            page.click("#splitClipBtn")
            after_clips = page.locator(".aclip-box").count()
            assert after_clips == before_clips + 1, f"Expected split clip count {before_clips+1}, got {after_clips}"

            # C1 Caption Track
            c1_before = page.locator(".c1-pill").count()
            assert c1_before >= 10, f"Expected >=10 C1 caption pills, got {c1_before}"
            page.click("#addCaptionCueBtn")
            assert page.locator(".c1-pill").count() == c1_before + 1
            print(f"  [PASS] Pro NLE Timeline: All/Audio/Multicam modes, 3 Video Tracks V1-V3, Audio Split ({before_clips}->{after_clips}), C1 Captions ({c1_before}->{c1_before+1})")

            # 4. Step 3: Export .ass + .fcpxml (audioChannels="16")
            page.click('button[data-step="export"]')
            page.wait_for_selector("#resolveExportCard", timeout=5000)
            assert page.locator("#resolveExportCard").is_visible()
            with page.expect_download(timeout=10000) as dl_ass:
                page.click("#exportAssBtn")
            ass_path = os.path.join(tmpdir, dl_ass.value.suggested_filename)
            dl_ass.value.save_as(ass_path)
            ass_txt = open(ass_path).read()
            assert "[Script Info]" in ass_txt and "Dialogue:" in ass_txt

            with page.expect_download(timeout=10000) as dl_xml:
                page.click("#exportFcpxmlBtn")
            xml_path = os.path.join(tmpdir, dl_xml.value.suggested_filename)
            dl_xml.value.save_as(xml_path)
            xml_str = open(xml_path).read()
            root = ET.fromstring(xml_str)
            assert root.tag == "fcpxml" and 'audioChannels="16"' in xml_str and 'srcCh="3"' in xml_str
            print("  [PASS] Step 3 Export: valid .ass subtitles & .fcpxml with audioChannels='16' + srcCh='3'")

            browser.close()

    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"
    print("=== ALL v4.0 REAL-FOOTAGE E2E CHECKS PASSED (0 console errors, 0 page errors) ===")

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
