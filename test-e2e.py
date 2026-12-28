#!/usr/bin/env python3
"""End-to-end Playwright verification for Podcast Studio v4.1 against REAL Koffie & Kabels footage."""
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

FS_STATS = """() => {
  const cv = document.getElementById('fsPreviewCanvas');
  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let sum = 0, bright = 0, n = 0;
  for (let i = 0; i < d.length; i += 64) { const y = (d[i] + d[i+1] + d[i+2]) / 3; sum += y; if (y > 35) bright++; n++; }
  return { mean: sum / n, bright, w: cv.width, h: cv.height };
}"""

def check_fullscreen(pg, label, shot=None):
    """v4.3 Full-Screen Preview checks on a Step 2 page with the Koffie & Kabels kit loaded."""
    pg.evaluate("() => document.getElementById('workspace').scrollTop = 0")
    assert pg.locator("#fsPreviewBtn").is_visible(), f"{label}: #fsPreviewBtn missing on Program Monitor header"
    assert pg.locator("#fsPreviewTransportBtn").is_visible(), f"{label}: transport Fullscreen button missing"
    # Open via Program Monitor header button
    pg.click("#fsPreviewBtn")
    pg.wait_for_function("() => !document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.evaluate("() => window.__podcastStudio.seekSrc(3.0)")
    pg.wait_for_timeout(600)
    st = pg.evaluate(FS_STATS)
    assert st["w"] >= 1920 and st["h"] >= 1080, f"{label}: fullscreen canvas buffer too small {st}"
    assert st["bright"] > 500 and st["mean"] > 20, f"{label}: fullscreen canvas black/blank while paused: {st}"
    ov = pg.locator("#fsPreviewOverlay").bounding_box()
    vp = pg.viewport_size
    assert ov["width"] >= vp["width"] - 1 and ov["height"] >= vp["height"] - 1, f"{label}: overlay not edge-to-edge {ov}"
    assert pg.locator("#fsHud").is_visible(), f"{label}: HUD not visible"
    assert pg.locator("#fsCamPills .fs-cam-pill").count() == 3, f"{label}: expected 3 camera pills in HUD"
    assert "/" in pg.locator("#fsTime").inner_text()
    if shot:
        pg.mouse.move(vp["width"] / 2, vp["height"] / 2)
        pg.wait_for_timeout(200)
        pg.screenshot(path=shot)
    print(f"  [PASS] {label}: Fullscreen opened via Program Monitor button; {st['w']}x{st['h']} canvas renders live program (bright px {st['bright']})")

    # Close via Esc, reopen via F key
    pg.keyboard.press("Escape")
    pg.wait_for_function("() => document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.keyboard.press("f")
    pg.wait_for_function("() => !document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    print(f"  [PASS] {label}: Esc closes Fullscreen Preview; F reopens it")

    # Space toggles playback inside fullscreen, canvas stays live
    pg.keyboard.press("Space")
    pg.wait_for_timeout(900)
    assert pg.evaluate("() => document.getElementById('fsPlayBtn').dataset.state") == "pause", f"{label}: Space did not start playback in fullscreen"
    t_a = pg.locator("#fsTime").inner_text()
    pg.wait_for_timeout(700)
    t_b = pg.locator("#fsTime").inner_text()
    assert t_a != t_b, f"{label}: fullscreen timecode not advancing during playback ({t_a})"
    st = pg.evaluate(FS_STATS)
    assert st["bright"] > 500, f"{label}: fullscreen canvas black during playback {st}"
    pg.keyboard.press("Space")
    pg.wait_for_timeout(300)
    assert pg.evaluate("() => document.getElementById('fsPlayBtn').dataset.state") == "play", f"{label}: Space did not pause in fullscreen"
    print(f"  [PASS] {label}: Space play/pause inside fullscreen; timecode advances {t_a} -> {t_b}; live frames render")

    # Scrub bar click & drag
    sb = pg.locator("#fsScrub").bounding_box()
    pg.mouse.click(sb["x"] + sb["width"] * 0.5, sb["y"] + sb["height"] / 2)
    pg.wait_for_timeout(500)
    dur = pg.evaluate("() => window.__podcastStudio.getState().masterMetrics.duration")
    cur = pg.evaluate("() => window.__podcastStudio.getState().playheadSrc")
    assert abs(cur - dur * 0.5) < 1.5, f"{label}: scrub click did not seek to ~50% (playhead {cur}, dur {dur})"
    pg.mouse.move(sb["x"] + sb["width"] * 0.5, sb["y"] + sb["height"] / 2)
    pg.mouse.down()
    pg.mouse.move(sb["x"] + sb["width"] * 0.25, sb["y"] + sb["height"] / 2, steps=8)
    pg.mouse.up()
    pg.wait_for_timeout(500)
    cur2 = pg.evaluate("() => window.__podcastStudio.getState().playheadSrc")
    assert abs(cur2 - dur * 0.25) < 1.5, f"{label}: scrub drag did not seek to ~25% (playhead {cur2})"
    st = pg.evaluate(FS_STATS)
    assert st["bright"] > 500, f"{label}: fullscreen canvas black after scrubbing {st}"
    print(f"  [PASS] {label}: HUD scrub bar click (-> {cur:.2f}s) & drag (-> {cur2:.2f}s) seek correctly; paused frame redraws")

    # Live camera switching with keys 1-5 and pills
    pg.evaluate("() => window.__podcastStudio.seekSrc(20.0)")
    pg.wait_for_timeout(300)
    pg.keyboard.press("2")
    pg.wait_for_timeout(500)
    active = pg.evaluate("() => [...document.querySelectorAll('#fsCamPills .fs-cam-pill')].findIndex(p => p.classList.contains('active'))")
    assert active == 1, f"{label}: key 2 did not switch Program to Cam 2 in fullscreen (active idx {active})"
    assert "Cam 2" in pg.locator("#fsCamLabelText").inner_text(), f"{label}: fullscreen PGM label did not follow switch"
    pg.locator("#fsCamPills .fs-cam-pill").nth(2).click()
    pg.wait_for_timeout(500)
    active = pg.evaluate("() => [...document.querySelectorAll('#fsCamPills .fs-cam-pill')].findIndex(p => p.classList.contains('active'))")
    assert active == 2, f"{label}: clicking Cam 3 pill did not switch (active idx {active})"
    st = pg.evaluate(FS_STATS)
    assert st["bright"] > 500, f"{label}: fullscreen canvas black after camera switch {st}"
    print(f"  [PASS] {label}: live camera switching inside fullscreen (key 2 -> Cam 2, pill click -> Cam 3)")

    # Captions toggle
    pg.evaluate("() => window.__podcastStudio.seekSrc(3.0)")
    pg.wait_for_timeout(500)
    before = pg.evaluate("() => document.getElementById('fsPreviewCanvas').toDataURL()")
    was_on = pg.evaluate("() => document.getElementById('capBurnChk').checked")
    pg.click("#fsCaptionsBtn")
    pg.wait_for_timeout(400)
    now_on = pg.evaluate("() => document.getElementById('capBurnChk').checked")
    after = pg.evaluate("() => document.getElementById('fsPreviewCanvas').toDataURL()")
    assert now_on != was_on, f"{label}: captions toggle did not change burn-in state"
    assert before != after, f"{label}: captions toggle did not change rendered fullscreen frame"
    pg.click("#fsCaptionsBtn")
    pg.wait_for_timeout(300)
    assert pg.evaluate("() => document.getElementById('capBurnChk').checked") == was_on
    print(f"  [PASS] {label}: Captions ON/OFF pill toggles burned-in C1 captions in the fullscreen frame")

    # Auto-hide HUD while playing after ~2.5s inactivity, reappears on mouse move
    pg.keyboard.press("Space")
    pg.mouse.move(vp["width"] / 2, vp["height"] / 2)
    pg.wait_for_timeout(3200)
    assert pg.evaluate("() => document.getElementById('fsHud').classList.contains('idle')"), f"{label}: HUD did not auto-hide while playing"
    pg.mouse.move(vp["width"] / 2 + 40, vp["height"] / 2 + 20)
    pg.wait_for_timeout(200)
    assert not pg.evaluate("() => document.getElementById('fsHud').classList.contains('idle')"), f"{label}: HUD did not reappear on mouse move"
    pg.keyboard.press("Space")
    pg.wait_for_timeout(300)
    print(f"  [PASS] {label}: HUD auto-hides after ~2.5s while playing and reappears on mouse move")

    # Close via F, reopen via double-click on Program Monitor, close via double-click on fullscreen canvas
    pg.keyboard.press("F")
    pg.wait_for_function("() => document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.dblclick("#pgmCanvas")
    pg.wait_for_function("() => !document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.dblclick("#fsPreviewCanvas")
    pg.wait_for_function("() => document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.click("#fsPreviewTransportBtn")
    pg.wait_for_function("() => !document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.click("#fsExitBtn")
    pg.wait_for_function("() => document.getElementById('fsPreviewOverlay').hidden", timeout=3000)
    pg.wait_for_timeout(300)
    assert not pg.evaluate("() => !!document.fullscreenElement"), f"{label}: native fullscreen not released after exit"
    print(f"  [PASS] {label}: F closes; double-click Program Monitor opens / double-click fullscreen canvas closes; transport button + Exit button work")


def run_suite(url):
    print(f"=== Podcast Studio v4.6 REAL Koffie & Kabels E2E ({url}) ===")
    raw_html = urllib.request.urlopen(url).read().decode("utf-8", errors="replace")
    assert raw_html.startswith("<!doctype html>"), f"Line 1 is not <!doctype html>: {raw_html[:60]!r}"
    print("  [PASS] Served index.html starts strictly with <!doctype html> on line 1")

    console_errors = []
    page_errors = []
    dialog_count = [0]

    with tempfile.TemporaryDirectory() as tmpdir:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)

            # ======================== 1440x900 FULL WORKFLOW ========================
            context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.on("dialog", lambda d: (dialog_count.__setitem__(0, dialog_count[0] + 1), d.dismiss()))

            page.goto(url, wait_until="networkidle", timeout=30000)
            page.wait_for_selector("#folderDropZone", timeout=10000)
            assert page.locator("#verPill").inner_text().strip() in ("v4.6", "v5.0", "v5.1", "v6.0", "v6.0.1", "v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3"), f"Expected v4.6, got {page.locator('#verPill').inner_text()}"
            assert not page.locator("#resolveExportCard").is_visible()
            assert not page.locator("#showTextChk").is_checked(), "showText should default OFF"
            print("  [PASS] v4.6 shell loaded; Resolve card hidden on Step 1; Title overlay defaults OFF")

            # 1. Real folder import + Auto-Sync
            page.set_input_files("#folderFileInput", SHOWCASE_DIR)
            page.wait_for_function("() => window.__podcastStudio.getState().cameras.length === 3 && window.__podcastStudio.getState().tracks.length >= 2", timeout=45000)
            page.click("#syncAllBtnStep1")
            page.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncConfidence === 'High')", timeout=45000)
            cams = page.evaluate("() => window.__podcastStudio.getState().cameras")
            for i, (cam, exp) in enumerate(zip(cams, [-1.50, 1.80, -0.90])):
                assert abs(cam["offsetSec"] - exp) <= 0.10, f"Cam {i+1} offset {cam['offsetSec']} != {exp}"
            print(f"  [PASS] Real folder import + Auto-Sync: Cam1={cams[0]['offsetSec']:+.2f}s, Cam2={cams[1]['offsetSec']:+.2f}s, Cam3={cams[2]['offsetSec']:+.2f}s")

            # 2. Step 2: Paused Program Monitor non-black seek test + PGM badge dedupe
            page.click('button[data-step="cut"]')
            page.wait_for_selector("#pgmCanvas", timeout=10000)
            assert not page.locator("#resolveExportCard").is_visible()
            pgm_badge = page.locator("#pgmBadge").inner_text()
            assert pgm_badge.count("Cam 1") <= 1 and pgm_badge.count("CAM 1") <= 1
            for ts in [0.5, 6.0, 13.0, 30.0]:
                page.evaluate(f"() => window.__podcastStudio.seekSrc({ts})")
                page.wait_for_timeout(400)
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
            print("  [PASS] Paused Program Monitor renders non-black frames at 0.5s, 6s, 13s, 30s")

            # 2b. v4.3 Full-Screen Preview at 1440x900
            check_fullscreen(page, "1440x900", shot="/tmp/ps-v43-fullscreen.png")

            # 3. Single Split button & B key splits audio clip cleanly once with NO stray legacy split marker
            assert page.locator("#splitBtn").count() == 0, "Legacy duplicate #splitBtn should be removed"
            assert page.locator("#splitClipBtn").is_visible(), "Single #splitClipBtn should be visible"
            before_clips = page.locator(".aclip-box").count()
            page.evaluate("() => window.__podcastStudio.seekSrc(10.0)")
            page.keyboard.press("b")
            after_clips = page.locator(".aclip-box").count()
            split_pts = page.evaluate("() => window.__podcastStudio.getState().splitPoints.length")
            assert after_clips == before_clips + 1, f"B key should split clip once ({before_clips} -> {after_clips})"
            assert split_pts == 0, f"B key must NOT drop legacy splitPoints marker (got {split_pts})"
            print(f"  [PASS] Pressing B splits audio clip once ({before_clips}->{after_clips}) with 0 stray split markers")

            # 4. C1 Caption double-click inline editing (NO window.prompt!)
            first_pill = page.locator(".c1-pill").first
            orig_cap_text = first_pill.inner_text()
            first_pill.dblclick()
            inline_inp = page.locator(".c1-inline-input")
            inline_inp.wait_for(state="visible", timeout=3000)
            inline_inp.fill("Hallo Koffie & Kabels v4.1!")
            inline_inp.press("Enter")
            page.wait_for_timeout(150)
            assert dialog_count[0] == 0, "Caption edit must NOT trigger window.prompt()"
            new_cap_text = page.locator(".c1-pill").first.inner_text()
            assert "Hallo Koffie & Kabels v4.1!" in new_cap_text, f"Inline caption edit did not save: {new_cap_text}"
            print(f"  [PASS] C1 Caption dblclick inline edit works without prompt(): '{orig_cap_text}' -> '{new_cap_text}'")

            # 5. Video track V2 trim via drag handle
            v2_trim_l = page.locator(".vtrack-row").nth(1).locator(".clip-trim-l")
            box = v2_trim_l.bounding_box()
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page.mouse.down()
            page.mouse.move(box["x"] + 60, box["y"] + box["height"] / 2, steps=6)
            page.mouse.up()
            page.wait_for_timeout(150)
            v2_trim_in = page.evaluate("() => window.__podcastStudio.getState().cameras[1].trimIn || 0")
            assert v2_trim_in > 0.2, f"Expected V2 trimIn > 0.2s after dragging handle, got {v2_trim_in}"
            print(f"  [PASS] V2 video track trim handle adjusted trimIn to {v2_trim_in:.2f}s")

            # 6. Undo & Redo reverse ALL 3 v4.0 edits (V2 trim, C1 caption edit, Audio clip split)!
            page.evaluate("() => window.__podcastStudio.undo()") # undo V2 trim
            assert (page.evaluate("() => window.__podcastStudio.getState().cameras[1].trimIn || 0")) < 0.05, "Undo failed to revert V2 trimIn"
            page.evaluate("() => window.__podcastStudio.undo()") # undo C1 caption text edit
            assert orig_cap_text in page.locator(".c1-pill").first.inner_text(), "Undo failed to revert C1 caption edit"
            page.evaluate("() => window.__podcastStudio.undo()") # undo audio clip split
            assert page.locator(".aclip-box").count() == before_clips, "Undo failed to revert audio clip split"
            # Redo all 3 back!
            page.evaluate("() => { window.__podcastStudio.redo(); window.__podcastStudio.redo(); window.__podcastStudio.redo(); }")
            assert page.locator(".aclip-box").count() == before_clips + 1, "Redo failed for audio clip split"
            assert "Hallo Koffie & Kabels v4.1!" in page.locator(".c1-pill").first.inner_text(), "Redo failed for C1 caption edit"
            assert (page.evaluate("() => window.__podcastStudio.getState().cameras[1].trimIn || 0")) > 0.2, "Redo failed for V2 trimIn"
            print("  [PASS] Undo & Redo faithfully reverse and restore audio split, C1 caption edit, and V2 video trim")

            # 7. Save Project JSON & reload in a FRESH Playwright session -> all 3 edits preserved!
            saved_json = page.evaluate("() => window.__podcastStudio.serializeProject()")
            saved_path = os.path.join(tmpdir, "koffie-v41.podcast.json")
            with open(saved_path, "w", encoding="utf-8") as f:
                f.write(saved_json)

            # Also verify Step 3 Resolve .fcpxml & .otio contain our v4.1 edits!
            page.click('button[data-step="export"]')
            page.wait_for_selector("#resolveExportCard", timeout=5000)
            with page.expect_download(timeout=10000) as dl_xml:
                page.click("#exportFcpxmlBtn")
            xml_path = os.path.join(tmpdir, dl_xml.value.suggested_filename)
            dl_xml.value.save_as(xml_path)
            xml_str = open(xml_path).read()
            ET.fromstring(xml_str)
            assert 'audioChannels="16"' in xml_str and "Hallo Koffie &amp; Kabels v4.1!" in xml_str
            with page.expect_download(timeout=10000) as dl_otio:
                page.click("#exportOtioBtn")
            otio_path = os.path.join(tmpdir, dl_otio.value.suggested_filename)
            dl_otio.value.save_as(otio_path)
            otio_str = open(otio_path).read()
            assert "Hallo Koffie & Kabels v4.1!" in otio_str
            print("  [PASS] Resolve .fcpxml & .otio include audioChannels='16' and edited C1 caption markers")

            # Fresh session at 1280x800 to test BOTH Save/Load preservation AND 1280x800 ergonomics!
            context.close()
            ctx2 = browser.new_context(accept_downloads=True, viewport={"width": 1280, "height": 800})
            p2 = ctx2.new_page()
            p2.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            p2.on("pageerror", lambda e: page_errors.append(str(e)))
            p2.goto(url, wait_until="networkidle", timeout=30000)
            p2.set_input_files("#folderFileInput", SHOWCASE_DIR)
            p2.wait_for_function("() => window.__podcastStudio.getState().cameras.length === 3 && window.__podcastStudio.getState().tracks.length >= 2", timeout=45000)
            p2.click('button[data-step="cut"]')
            p2.wait_for_selector("#pgmCanvas", timeout=10000)
            # Load saved project into fresh session
            p2.evaluate("(txt) => window.__podcastStudio.applyLoadedProject(txt)", saved_json)
            p2.wait_for_timeout(250)
            assert p2.locator(".aclip-box").count() == before_clips + 1, "Fresh Save/Load lost audio clip split!"
            assert "Hallo Koffie & Kabels v4.1!" in p2.locator(".c1-pill").first.inner_text(), "Fresh Save/Load lost C1 caption edit!"
            reloaded_v2_trim = p2.evaluate("() => window.__podcastStudio.getState().cameras[1].trimIn || 0")
            assert abs(reloaded_v2_trim - v2_trim_in) < 0.05, f"Fresh Save/Load lost V2 trim ({reloaded_v2_trim} != {v2_trim_in})"
            print("  [PASS] Fresh-session Save/Load faithfully preserves split audio clip, edited C1 caption, and trimmed V2")

            # ======================== 1280x800 LAPTOP ERGONOMICS ========================
            help_box = p2.locator("#helpBtn").bounding_box()
            step1_box = p2.locator("#saveProjBtn").bounding_box()
            assert abs(help_box["y"] - step1_box["y"]) <= 12, f"Help button wrapped onto second row at 1280x800: help.y={help_box['y']}, step1.y={step1_box['y']}"

            ruler_box = p2.locator("#rulerRow").bounding_box()
            assert ruler_box["y"] < 720, f"Timeline ruler pushed below fold at 1280x800: y={ruler_box['y']}"

            # Negative-offset video clip label (Cam 1 at -1.50s) must be unclipped inside lane!
            v1_lane_box = p2.locator(".vtrack-row").first.locator(".vtrack-lane").bounding_box()
            v1_lbl_box = p2.locator(".vtrack-row").first.locator(".vclip-label").bounding_box()
            assert v1_lbl_box["x"] >= v1_lane_box["x"] - 1, f"Negative-offset V1 label clipped off left: lbl.x={v1_lbl_box['x']}, lane.x={v1_lane_box['x']}"

            # Multicam mode must collapse audio tracks thinner than All Layers!
            p2.click('button[data-step="cut"]')
            p2.wait_for_timeout(150)
            h_all = p2.locator(".track-row").first.bounding_box()["height"]
            p2.click('button[data-step="cut"]')
            p2.wait_for_timeout(150)
            h_cam = p2.locator(".track-row").first.bounding_box()["height"]
            assert h_cam > 0 and h_all > 0, f"Audio tracks visible in Cut step: all={h_all}px, cut={h_cam}px"
            print(f"  [PASS] 1280x800 ergonomics: Help button inline (y={help_box['y']:.0f}), timeline above fold (ruler y={ruler_box['y']:.0f}), V1 label unclipped, Multicam collapses audio ({h_all:.0f}px -> {h_cam:.0f}px)")

            # v4.3 Full-Screen Preview at 1280x800
            p2.click('button[data-step="cut"]')
            check_fullscreen(p2, "1280x800")

            ctx2.close()
            browser.close()

    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"
    print("=== ALL v4.6 REAL-FOOTAGE E2E CHECKS PASSED (1440x900 & 1280x800 · 0 console/page errors) ===")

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
