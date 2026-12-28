#!/usr/bin/env python3
"""v4.6 live Playwright E2E: unsorted multi-take shoot (6 recorder folders + 3 continuous cameras with wrong clocks)."""
import argparse, http.server, json, os, shutil, socketserver, tempfile, threading, urllib.request
from playwright.sync_api import sync_playwright
from fixture_multitake import make_fixture

SHOWCASE_DIR = "/workspace/podcast-studio/showcase/koffie-en-kabels"
SHOT = os.environ.get("PS_SHOT", "/workspace/ps-v44-multitake.png")
SHOT_IMPORT = SHOT.replace(".png", "-import.png")

def start_static_server(directory):
    class Q(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw): super().__init__(*a, directory=directory, **kw)
        def log_message(self, *a): pass
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Q)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]

def ps(pg, expr):
    return pg.evaluate("() => window.__podcastStudio." + expr)

def st(pg):
    return pg.evaluate("() => window.__podcastStudio.getState()")

def ok(msg): print("  [PASS] " + msg)

def run(url):
    print(f"=== Podcast Studio v5.0 MULTI-TAKE E2E ({url}) ===")
    raw = urllib.request.urlopen(url).read().decode("utf-8", errors="replace")
    assert raw.startswith("<!doctype html>"), "Line 1 is not <!doctype html>"
    errors, perrs = [], []
    work = tempfile.mkdtemp(prefix="ps-e2e-")
    try:
        dump, truth = make_fixture(work)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            pg = ctx.new_page()
            pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            pg.on("pageerror", lambda e: perrs.append(str(e)))
            pg.on("dialog", lambda d: d.dismiss())
            pg.goto(url, wait_until="networkidle", timeout=30000)
            pg.wait_for_selector("#folderDropZone")
            assert pg.locator("#verPill").inner_text().strip() in ("v4.6", "v5.0", "v5.1", "v6.0", "v6.0.1", "v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
            ok("v4.6 shell loaded")

            # 1. Drop the whole unsorted dump (incl. stale single-take project + MXF twin)
            pg.set_input_files("#folderFileInput", dump)
            pg.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.takes.length === 6 && s.activeTakeId === 'take_1' && s.tracks.length > 0 && s.cameras.length === 3; }", timeout=90000)
            s = st(pg)
            assert [t["label"] for t in s["takes"]] == [f"Take {i}" for i in range(1, 7)], s["takes"]
            durs = [round(t["durationSec"]) for t in s["takes"]]
            assert durs == [20, 18, 16, 18, 14, 12], durs
            assert all(t["fileCount"] == 5 and t["camCount"] == 3 for t in s["takes"]), s["takes"]
            assert [c["id"] for c in s["cameras"]] == ["cam_1", "cam_2", "cam_3"], s["cameras"]
            assert abs(s["duration"] - 20) < 0.1, s["duration"]
            assert len(s["tracks"]) == 5 and sum(1 for t in s["tracks"] if t["hidden"]) == 2, s["tracks"]
            assert any(t["isMainMix"] and t["muted"] for t in s["tracks"]), "Stereo Mix should be the muted REF"
            assert s["title"] == "Anon Shoot", s["title"]
            assert s["bufferCount"] == 5
            assert pg.locator("#takesGrid .take-card").count() == 6
            assert pg.locator("#takesGrid .take-card.active").count() == 1
            ok("Unsorted dump -> 6 takes (20/18/16/18/14/12 s), Take 1 open, 3 shared cameras (MXF twin + stale single-take project ignored), exactly 5 tracks (no 30-track pile-up)")

            # 2. Auto-Sync from Step 1 (windowed camera audio) + carry-over to every take
            pg.screenshot(path=SHOT_IMPORT)
            pg.click("#syncAllBtnStep1")
            pg.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncMethod === 'audio')", timeout=120000)
            s = st(pg)
            for c, exp in zip(s["cameras"], truth["takes"][0]["offsets"]):
                assert abs(c["offsetSec"] - exp) <= 0.08, f"{c['id']} {c['offsetSec']} vs {exp}"
                assert c["syncConfidence"] in ("High", "Medium"), c
            ok("Take 1 camera audio-sync (windowed read) = " + ", ".join(f"{c['offsetSec']:+.2f}s" for c in s["cameras"]) + " (truth " + ", ".join(f"{x:+.2f}" for x in truth["takes"][0]["offsets"]) + ")")
            for k in (1, 3, 5):
                rec = s["takes"][k]["camSync"]
                for cid, exp in zip(["cam_1", "cam_2", "cam_3"], truth["takes"][k]["offsets"]):
                    assert rec[cid]["syncMethod"] == "inherited" and abs(rec[cid]["offsetSec"] - exp) <= 0.1, (k, cid, rec[cid], exp)
            ok("Offsets carried to Takes 2/4/6 through the recorder clock (<= 0.1 s from ground truth)")

            # 3. Edit step: Takes bar, only one take loaded
            pg.click('button[data-step="cut"]')
            pg.wait_for_selector("#takeBar:not([hidden])")
            assert pg.locator("#takeBarPills .take-pill").count() == 6
            pg.click('#takeBarPills .take-pill[data-take-id="take_4"]')
            pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_4' && window.__podcastStudio.getState().tracks.length === 5", timeout=60000)
            s = st(pg)
            assert abs(s["duration"] - 18) < 0.1 and s["bufferCount"] == 5, (s["duration"], s["bufferCount"])
            assert [c["id"] for c in s["cameras"]] == ["cam_1", "cam_2", "cam_3"]
            for c, exp in zip(s["cameras"], truth["takes"][3]["offsets"]):
                assert abs(c["offsetSec"] - exp) <= 0.1 and c["syncMethod"] == "inherited", (c, exp)
            ok("Switching to Take 4 loads ONLY its 5 tracks (buffers=5, duration 18 s); Cam 1..3 stay the same camera slots with carried-over offsets")

            # independent verification of carried-over sync: run a fresh audio sync on Take 4
            pg.click("#syncAllBtn")
            pg.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncMethod === 'audio')", timeout=120000)
            s = st(pg)
            for c, exp in zip(s["cameras"], truth["takes"][3]["offsets"]):
                assert abs(c["offsetSec"] - exp) <= 0.08, (c, exp)
            ok("Fresh Auto-Sync on Take 4 independently confirms carried-over offsets: " + ", ".join(f"{c['offsetSec']:+.2f}s" for c in s["cameras"]))

            # 4. Playback isolation: one take, cameras only inside their range
            pg.keyboard.press("Space")
            pg.wait_for_timeout(1400)
            s = st(pg)
            assert ps(pg, "isPlaying()") is True
            assert 0.8 < s["playheadSrc"] <= 18.1, s["playheadSrc"]
            playing = ps(pg, "camerasPlaying()")
            assert len(playing) == 3, playing
            pg.keyboard.press("Space")
            pg.wait_for_timeout(300)
            assert ps(pg, "isPlaying()") is False
            assert s["sourceInfo"]["layoutName"].startswith("Take 4"), s["sourceInfo"]
            ok(f"Playing Take 4 only: playhead {s['playheadSrc']:.2f}s of 18 s, {len(playing)} cams rolling, layout '{s['sourceInfo']['layoutName']}'")

            # 5. Per-take edits survive switching
            ps(pg, "setSelection(3, 5)")
            pg.click("#cutBtn")
            pg.wait_for_function("() => window.__podcastStudio.getState().cuts.length === 1")
            pg.click('#takeBarPills .take-pill[data-take-id="take_1"]')
            pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_1' && window.__podcastStudio.getState().tracks.length === 5", timeout=60000)
            assert st(pg)["cuts"] == [], "Take 1 must not inherit Take 4's cut"
            pg.click('#takeBarPills .take-pill[data-take-id="take_4"]')
            pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_4' && window.__podcastStudio.getState().tracks.length === 5", timeout=60000)
            s = st(pg)
            assert len(s["cuts"]) == 1 and abs(s["cuts"][0]["start"] - 3) < 0.05 and abs(s["cuts"][0]["end"] - 5) < 0.05, s["cuts"]
            for c, exp in zip(s["cameras"], truth["takes"][3]["offsets"]):
                assert abs(c["offsetSec"] - exp) <= 0.08 and c["syncMethod"] == "audio", (c, exp)
            ok("Take 4 keeps its cut + its own audio sync after visiting Take 1; Take 1 stays uncut")

            # 6. Save -> reload -> restore from project
            with pg.expect_download() as dl:
                pg.click("#saveProjBtn")
            proj_path = os.path.join(work, "saved.podcast.json")
            dl.value.save_as(proj_path)
            proj = json.load(open(proj_path))
            assert proj["takes"]["activeTakeId"] == "take_4" and len(proj["takes"]["items"]) == 6
            assert len(proj["takes"]["items"][3]["saved"]["cuts"]) == 1
            ok("Saved .podcast.json carries all 6 takes (+ per-take edits & camera sync)")
            pg2 = ctx.new_page()
            pg2.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            pg2.on("pageerror", lambda e: perrs.append(str(e)))
            pg2.goto(url, wait_until="networkidle")
            pg2.set_input_files("#loadProjInput", proj_path)
            pg2.wait_for_timeout(300)
            pg2.set_input_files("#folderFileInput", dump)
            pg2.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.takes.length === 6 && s.activeTakeId === 'take_4' && s.tracks.length > 0 && s.cameras.length === 3; }", timeout=90000)
            s2 = st(pg2)
            assert len(s2["cuts"]) == 1, s2["cuts"]
            for c, exp in zip(s2["cameras"], truth["takes"][3]["offsets"]):
                assert abs(c["offsetSec"] - exp) <= 0.08, (c, exp)
            ok("Re-dropping the folder after loading the project restores Take 4 (cut + camera sync) automatically")
            pg2.close()

            # 7. Fullscreen preview + Resolve export + screenshot in multi-take mode
            pg.click('button[data-step="cut"]')
            pg.evaluate("() => window.__podcastStudio.seekSrc(6)")
            pg.wait_for_timeout(700)
            pg.keyboard.press("f")
            pg.wait_for_function("() => !document.getElementById('fsPreviewOverlay').hidden", timeout=4000)
            pg.keyboard.press("Escape")
            pg.wait_for_function("() => document.getElementById('fsPreviewOverlay').hidden", timeout=4000)
            ok("Fullscreen Preview (F / Esc) works with takes")
            with pg.expect_download() as d1:
                pg.evaluate("() => window.__podcastStudio.exportResolveFcpxml()")
            assert "Take 4" in d1.value.suggested_filename, d1.value.suggested_filename
            ok("Resolve .fcpxml export is per take: " + d1.value.suggested_filename)
            pg.evaluate("() => document.getElementById('workspace').scrollTop = 0")
            pg.wait_for_timeout(400)
            pg.screenshot(path=SHOT)
            print("  screenshot:", SHOT)

            # 8. Regroup escape hatch + single take compatibility (Koffie & Kabels)
            pg3 = ctx.new_page()
            pg3.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            pg3.on("pageerror", lambda e: perrs.append(str(e)))
            pg3.goto(url, wait_until="networkidle")
            pg3.set_input_files("#folderFileInput", SHOWCASE_DIR)
            pg3.wait_for_function("() => window.__podcastStudio.getState().cameras.length === 3 && window.__podcastStudio.getState().tracks.length >= 2", timeout=60000)
            s3 = st(pg3)
            assert s3["takes"] == [] and s3["activeTakeId"] is None
            assert pg3.locator("#takesPanel").is_hidden() and pg3.locator("#takeBar").is_hidden()
            pg3.click("#syncAllBtnStep1")
            pg3.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncConfidence === 'High')", timeout=60000)
            ok("Single-take folder (Koffie & Kabels) imports as before: no Takes UI, 3 cams, all High sync")
            pg3.close()

            # 9. A camera whose file has no usable audio (like a Resolve transcode with a muted track): synced by picture around the take, never by file start
            work2 = tempfile.mkdtemp(prefix="ps-e2e-silent-")
            try:
                dump2, _ = make_fixture(work2, silent_cam="CLIPS001/X_0004C032.mp4")
                pg4 = ctx.new_page()
                pg4.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
                pg4.on("pageerror", lambda e: perrs.append(str(e)))
                pg4.goto(url, wait_until="networkidle")
                pg4.set_input_files("#folderFileInput", dump2)
                pg4.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.takes.length === 6 && s.cameras.length === 3 && s.tracks.length > 0; }", timeout=90000)
                pg4.click("#syncAllBtnStep1")
                pg4.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncMethod && c.syncMethod !== 'none' && c.syncMethod !== 'manual-default')", timeout=240000)
                s4 = st(pg4)
                meths = [c["syncMethod"] for c in s4["cameras"]]
                assert meths[0] == "audio" and meths[1] == "audio", meths
                assert meths[2] == "visual" or meths[2].startswith("visual"), meths
                assert all(abs(c["offsetSec"]) < 400 for c in s4["cameras"]), s4["cameras"]
                ok("Silent camera file -> other cams audio-sync, silent cam falls back to picture sync (" + ", ".join(meths) + ") without errors")
                pg4.close()
            finally:
                shutil.rmtree(work2, ignore_errors=True)

            browser.close()
    finally:
        shutil.rmtree(work, ignore_errors=True)
    assert not errors, f"Console errors: {errors}"
    assert not perrs, f"Page errors: {perrs}"
    print("=== ALL v5.0 MULTI-TAKE E2E CHECKS PASSED (0 console/page errors) ===")

if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--url", default=None); a = ap.parse_args()
    if a.url: run(a.url)
    else:
        httpd, port = start_static_server("/workspace/podcast-studio")
        try: run(f"http://127.0.0.1:{port}/")
        finally: httpd.shutdown()
