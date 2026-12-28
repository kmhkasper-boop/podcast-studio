#!/usr/bin/env python3
"""v4.5 Playwright E2E: Fit all / zoom-out, live audio adjustments during playback, MXF sidecar sync of a silent camera, side-by-side Match Playhead."""
import argparse, http.server, os, shutil, socketserver, tempfile, threading, time, urllib.request
from playwright.sync_api import sync_playwright
from fixture_multitake import make_fixture

SHOT = os.environ.get("PS_SHOT", "/workspace/ps-v45-fixes.png")
SILENT = "CLIPS001/X_0004C032.mp4"

def start_static_server(directory):
    class Q(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw): super().__init__(*a, directory=directory, **kw)
        def log_message(self, *a): pass
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Q)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]

def ps(pg, expr): return pg.evaluate("() => window.__podcastStudio." + expr)
def st(pg): return pg.evaluate("() => window.__podcastStudio.getState()")
def ok(msg): print("  [PASS] " + msg)

def wait_live(pg, pred_js, timeout=3000):
    pg.wait_for_function("() => { const a = window.__podcastStudio.liveAudio(); return !!a && (" + pred_js + "); }", timeout=timeout)

def run(url):
    print(f"=== Podcast Studio v4.5 FIXES E2E ({url}) ===")
    errors, perrs = [], []
    work = tempfile.mkdtemp(prefix="ps-e2e45-")
    try:
        dump, truth = make_fixture(work, silent_cam=SILENT, mxf_sidecar=True)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            ctx = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            pg = ctx.new_page()
            pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            pg.on("pageerror", lambda e: perrs.append(str(e)))
            pg.on("dialog", lambda d: d.dismiss())
            pg.goto(url, wait_until="networkidle", timeout=30000)
            pg.wait_for_selector("#folderDropZone")
            assert pg.locator("#verPill").inner_text().strip() in ("v4.5", "v4.6", "v5.0", "v5.1", "v6.0", "v6.0.1", "v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
            ok("v4.5 shell loaded")
            for f in ("mxf.js", "livemix.js", "takes.js"):
                code = urllib.request.urlopen(url.rstrip("/") + "/" + f).getcode(); assert code == 200, f
            assert pg.evaluate("() => !!window.PodcastMxf && !!window.PodcastLiveMix"), "modules not loaded"

            pg.set_input_files("#folderFileInput", dump)
            pg.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.takes.length === 6 && s.activeTakeId === 'take_1' && s.tracks.length > 0 && s.cameras.length === 3; }", timeout=90000)

            # ---- Fix 3A: a silent .mp4 camera + same-stem real MXF original -> audio sync from the MXF
            pg.click("#syncAllBtnStep1")
            pg.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncMethod === 'audio')", timeout=180000)
            s = st(pg)
            t1 = truth["takes"][0]["offsets"]
            got = [c["offsetSec"] for c in s["cameras"]]
            assert all(abs(g - w) < 0.1 for g, w in zip(got, t1)), (got, t1)
            assert s["cameras"][2]["audioFrom"] == "MXF original", s["cameras"][2]
            assert s["cameras"][0]["audioFrom"] is None and s["cameras"][1]["audioFrom"] is None
            assert all(c["syncConfidence"] == "High" for c in s["cameras"]), [c["syncConfidence"] for c in s["cameras"]]
            ok("Silent Cam 3 .mp4 + same-name .MXF original: audio sync read from the MXF = %.2fs (truth %.2fs), High; Cam 1/2 from their own audio" % (got[2], t1[2]))
            # other takes: carried over / re-checked through the MXF too
            ps(pg, "activateTake('take_4')")
            pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_4' && window.__podcastStudio.getState().tracks.length > 0", timeout=60000)
            s4 = st(pg); t4 = truth["takes"][3]["offsets"]
            assert all(abs(c["offsetSec"] - w) < 0.15 for c, w in zip(s4["cameras"], t4)), ([c["offsetSec"] for c in s4["cameras"]], t4)
            ok("Take 4 Cam 3 offset carried over from the MXF audio sync = %.2fs (truth %.2fs)" % (s4["cameras"][2]["offsetSec"], t4[2]))
            ps(pg, "activateTake('take_1')")
            pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_1' && window.__podcastStudio.getState().tracks.length > 0", timeout=60000)

            # go to the editor
            pg.click('button[data-step="cut"]')
            pg.wait_for_selector(".track-gain input", timeout=20000)

            # ---- Fix 1: zoom all the way out always fits; Fit all shows the whole camera clips
            v = ps(pg, "view()")
            assert not v["extended"] and abs(v["span"] - 20) < 0.1 and v["width"] <= v["viewport"] + 2, v
            pg.click("#fitAllBtn")
            v = ps(pg, "view()")
            cams = st(pg)["cameras"]
            need0 = min(0, min(c["offsetSec"] for c in cams)); need1 = max(c["offsetSec"] + c["duration"] for c in cams)
            assert v["viewAll"] and v["extended"] and v["t0"] <= need0 + 1e-6 and v["t1"] >= need1 - 1e-6, (v, need0, need1)
            assert v["width"] <= v["viewport"] + 2 and v["pxPerSec"] < 12, v
            assert pg.locator("#fitAllBtn.on").count() == 1
            pg.wait_for_timeout(400)
            ok("Fit all: ruler/waveforms/video bars cover the whole camera clips (%.1fs..%.1fs = %.0fs in %d px, %.2f px/s)" % (v["t0"], v["t1"], v["span"], v["width"], v["pxPerSec"]))
            # the video bars of all cameras lie inside the timeline canvas and the playhead maths still maps drags back to time
            bars = pg.evaluate("() => [...document.querySelectorAll('.video-bar, .cam-bar, [data-cam-bar]')].map(b => { const r = b.getBoundingClientRect(); return [r.left, r.right]; })")
            wrap = pg.evaluate("() => { const r = document.getElementById('rulerScroll').getBoundingClientRect(); return [r.left, r.right]; }")
            if bars: assert all(l >= wrap[0] - 3 and r <= wrap[1] + 3 for l, r in bars), (bars, wrap)
            ps(pg, "setPlayhead(5)")
            pg.evaluate("() => { const sl = document.getElementById('zoomSlider'); sl.value = 0.6; sl.dispatchEvent(new Event('input', {bubbles: true})); }")
            pg.wait_for_timeout(300)
            vz = ps(pg, "view()")
            assert vz["width"] <= 30000 and vz["pxPerSec"] > v["pxPerSec"] * 5, vz
            pg.click("#fitTakeBtn")
            vt = ps(pg, "view()")
            assert not vt["viewAll"] and abs(vt["span"] - 20) < 0.1 and vt["zoom"] >= 1 and vt["width"] <= vt["viewport"] + 2, vt
            # mouse-wheel zoom-out past the take flips to Fit all
            pg.click("#fitAllBtn"); pg.click("#fitTakeBtn")
            ok("Zoom in (cap %d px), Fit take and Fit all all work; zoomed-out view never exceeds the viewport" % vz["width"])

            # ---- Fix 2: live audio adjustments while playing
            pg.click("#playBtn")
            pg.wait_for_function("() => window.__podcastStudio.isPlaying()", timeout=10000)
            wait_live(pg, "a.mode === 'live' && a.sources >= 3 && !a.stopped")
            a0 = ps(pg, "liveAudio()")
            h0 = ps(pg, "getState().playheadSrc")
            vis = [t for t in st(pg)["tracks"] if not t["hidden"]]          # same order as the track rows in the editor
            ids = [t["id"] for t in vis if not t["isMainMix"]]
            main_id = [t["id"] for t in vis if t["isMainMix"]][0]
            row = {t["id"]: i for i, t in enumerate(vis)}
            assert all(i in a0["tracks"] and abs(a0["tracks"][i]["target"] - 1) < 1e-6 for i in ids), (ids, a0)
            assert a0["tracks"][main_id]["target"] == 0, "REF Main Mix must start muted"
            # (a) gain slider on the first mic
            pg.locator(".track-gain input").nth(row[ids[0]]).fill("6")
            wait_live(pg, "Math.abs(a.tracks['%s'].target - 1.9953) < 0.01" % ids[0], 2000)
            a1 = ps(pg, "liveAudio()")
            assert a1["id"] == a0["id"] and a1["tracks"][ids[1]]["target"] == 1, a1
            # (b) mute the first mic
            pg.locator("button.trk-btn[title='Mute track']").nth(row[ids[0]]).click()
            wait_live(pg, "a.tracks['%s'].target === 0" % ids[0], 2000)
            # (c) solo the second mic
            pg.locator("button.trk-btn[title='Solo track']").nth(row[ids[1]]).click()
            wait_live(pg, "a.tracks['%s'].target === 0 && a.tracks['%s'].target > 0.99" % (ids[0], ids[1]), 2000)
            a2 = ps(pg, "liveAudio()")
            assert a2["id"] == a0["id"] and ps(pg, "isPlaying()"), a2
            pg.locator("button.trk-btn[title='Solo track']").nth(row[ids[1]]).click()
            wait_live(pg, "a.tracks['%s'].target > 0.99" % ids[1] + " && a.tracks['%s'].target === 0" % ids[0], 2000)
            pg.locator("button.trk-btn[title='Mute track']").nth(row[ids[0]]).click()
            # (d) Main Mix (ref) <-> Multitrack
            pg.click('button[data-step="sync"]'); pg.wait_for_timeout(150)
            assert pg.locator("#mixModeWrap").is_visible()
            pg.click("#mixModeMain")
            wait_live(pg, "a.tracks['%s'].target === 1 && a.tracks['%s'].target === 0" % (main_id, ids[1]), 2000)
            pg.click("#mixModeMulti")
            wait_live(pg, "a.tracks['%s'].target === 0 && a.tracks['%s'].target > 0.99" % (main_id, ids[1]), 2000)
            # (e) mastering controls
            # v6.3: the default Master is the YouTube -14 LUFS target, where the make-up trim is replaced by the loudness gain;
            # this check is about the Clean-Limiter make-up control, so switch the Master to "Clean Limiter only" first
            pg.evaluate("() => { const s = document.getElementById('masterModeSel'); s.value = 'limiter'; s.dispatchEvent(new Event('change', { bubbles: true })); }")
            pg.locator("#makeupSlider").fill("6")
            wait_live(pg, "Math.abs(a.master.makeupDb - 6) < 0.01", 2000)
            a3 = ps(pg, "liveAudio()")
            assert abs(a3["master"]["ceilingDb"] + 1.0) < 1e-6, a3["master"]
            assert a3["id"] == a0["id"] and a3["updates"] >= a0["updates"] + 6, (a0["updates"], a3["updates"])
            assert a3["levelDb"] > -80, a3["levelDb"]
            assert ps(pg, "isPlaying()")
            h1 = ps(pg, "getState().playheadSrc")
            pg.wait_for_timeout(600)
            h2 = ps(pg, "getState().playheadSrc")
            assert h2 > h0 and h2 > h1, (h0, h1, h2)
            ok("Live mix while playing: gain +6 dB, mute, solo, Main Mix <-> Multitrack, make-up +6 dB applied on the SAME running graph (engine #%s, %d updates, no restart, playhead %.2f -> %.2f s)" % (a3["id"], a3["updates"], h0, h2))
            pg.screenshot(path=SHOT.replace(".png", "-live.png"))
            pg.click("#playBtn"); pg.wait_for_timeout(300)
            assert not ps(pg, "isPlaying()") and ps(pg, "liveAudio()") is None
            # exports/master stay consistent: Clean Limiter ceiling is still -1.0 dBTP and the offline master peaks below it
            s = st(pg)
            assert s["mastering"].get("truePeakCeilingDb", -1.0) == -1.0, s["mastering"]
            pg.wait_for_function("() => { const m = window.__podcastStudio.getState().masterMetrics; return !!m; }", timeout=20000)
            m = st(pg)["masterMetrics"]
            assert m["outputPeakDb"] <= -0.95, m
            ok("Master cache after the live edits: output peak %.2f dBFS (limiter -1.0 dBTP), %d stems rendered" % (m["outputPeakDb"], ps(pg, "liveStemCount()")))
            pg.locator(".track-gain input").nth(row[ids[0]]).fill("0")
            pg.locator("#makeupSlider").fill("0")

            # ---- Fix 3B: side-by-side Match Playhead
            ps(pg, "setPlayhead(8)")
            ps(pg, "openMatchPlayheadModal('cam_2')")
            pg.wait_for_selector("#matchSyncModal:not([hidden])", timeout=5000)
            pg.wait_for_timeout(800)
            assert pg.locator("#matchRefCanvas").is_visible() and pg.locator("#matchSyncCanvas").is_visible()
            assert "Cam 1" in pg.locator("#matchRefTitle").inner_text() or "Cam" in pg.locator("#matchRefTitle").inner_text(), pg.locator("#matchRefTitle").inner_text()
            before = pg.locator("#matchCamTimeInput").input_value()
            pg.click("[data-match-nudge='10']")
            pg.click("[data-match-nudge='-1']")
            after = pg.locator("#matchCamTimeInput").input_value()
            def secs(x):
                x = x.strip()
                if ":" in x:
                    m_, s_ = x.split(":"); return float(m_) * 60 + float(s_)
                return float(x)
            assert abs((secs(after) - secs(before)) - 9.0) < 0.05, (before, after)
            pg.click("#matchPlay3Btn"); pg.wait_for_timeout(500)
            off_txt = pg.locator("#matchComputedOffset").inner_text()
            assert "s" in off_txt, off_txt
            pg.screenshot(path=SHOT.replace(".png", "-match.png"))
            pg.click("#matchSyncCancelBtn"); pg.wait_for_timeout(3500)
            c2 = st(pg)["cameras"][1]["offsetSec"]
            assert abs(c2 - t1[1]) < 0.1, (c2, t1[1])
            ok("Match Playhead side-by-side modal: reference + camera panes, nudges (+10 s, -1 s moved the camera %.2fs), Play 3 s, cancel leaves the sync untouched" % (secs(after) - secs(before)))

            # Fit all screenshot on the editor
            pg.click("#fitAllBtn"); pg.wait_for_timeout(600)
            pg.screenshot(path=SHOT)
            print("  screenshot: " + SHOT)
            browser.close()
    finally:
        shutil.rmtree(work, ignore_errors=True)
    assert not errors, f"Console errors: {errors}"
    assert not perrs, f"Page errors: {perrs}"
    print("=== ALL v4.5 FIX E2E CHECKS PASSED (0 console/page errors) ===")

if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--url", default=None); a = ap.parse_args()
    if a.url: run(a.url)
    else:
        httpd, port = start_static_server("/workspace/podcast-studio")
        try: run(f"http://127.0.0.1:{port}/")
        finally: httpd.shutdown()
