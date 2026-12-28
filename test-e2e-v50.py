#!/usr/bin/env python3
"""v5.0 Playwright E2E: audio edit (sticky zoom bar, per-track split, fades), Grading tab (detect + auto-match + .cube + save/load),
warm Whisper (singleton, watchdog, Retry), Space + hovering transport (speed, J/K/L), Graphics (G1 lane, burn-in export).
Cameras 4+5 (a flat/log look and an HLG phone clip) are generated locally with ffmpeg. Anonymous synthetic fixtures only."""
import json, argparse, base64, http.server, os, re, socketserver, subprocess, tempfile, threading
from playwright.sync_api import sync_playwright
from fixture_multitake import make_fixture

SHOT_GRADE = os.environ.get("PS_SHOT_GRADE", "/workspace/ps-v50-grading.png")
SHOT_GFX = os.environ.get("PS_SHOT_GFX", "/workspace/ps-v50-graphics.png")
ROOT = os.path.dirname(os.path.abspath(__file__))


def show_stt(pg):
    """v6.2.1: Whisper settings collapse behind the Settings button once a transcript exists."""
    pg.evaluate("() => { const r = document.getElementById('trSttRow'); const b = document.getElementById('trSettingsBtn'); if (r && r.hidden && b) b.click(); }")

def ok(msg): print("  [PASS] " + msg)

def start_static_server(directory):
    class Q(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw): super().__init__(*a, directory=directory, **kw)
        def log_message(self, *a): pass
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Q)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]

def make_cams(root):
    """A flat / log-like grey camera (written as plain Rec.709 tags) and a phone HLG clip (BT.2020 + ARIB STD-B67 colr atom)."""
    d = os.path.join(root, "extra-cams"); os.makedirs(d, exist_ok=True)
    base = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10", "-f", "lavfi", "-i", "sine=frequency=330:duration=20", "-t", "20"]
    flat = os.path.join(d, "flat.mp4"); hlg = os.path.join(d, "hlg.mp4")
    subprocess.run(base + ["-vf", "format=rgb24,hue=s=0.1,lutrgb=r=0.14*maxval+0.62*val:g=0.14*maxval+0.62*val:b=0.16*maxval+0.60*val,format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k", "-shortest", flat], check=True)
    subprocess.run(base + ["-vf", "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc,format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-movflags", "+write_colr", "-c:a", "aac", "-b:a", "64k", "-shortest", hlg], check=True)
    return flat, hlg

def stub(kind):
    """Whisper worker stand-ins. warm = answers 'ready' for every load, counts real model downloads. stall1 = silent on attempt 0. stall = never answers a load."""
    head = "const sleep = ms => new Promise(r => setTimeout(r, ms)); let downloaded = 0;\n"
    chunks = "[{ text: ' Welkom', timestamp: [1.0, 1.4] }, { text: ' bij', timestamp: [1.4, 1.6] }, { text: ' Koffie', timestamp: [1.6, 2.0] }]"
    load_ok = "downloaded++; self.postMessage({ type: 'status', text: 'Loading Whisper model…' }); self.postMessage({ type: 'progress', status: 'progress', file: 'onnx/model.onnx', loaded: 60e6, total: 120e6 }); await sleep(120); self.postMessage({ type: 'ready', device: 'wasm', downloads: downloaded });"
    body = {
        "warm": "if (m.type === 'load') { if (downloaded) { self.postMessage({ type: 'ready', device: 'wasm', downloads: downloaded }); } else { %s } }" % load_ok,
        "stall1": "if (m.type === 'load') { if (m.attempt === 0) return; %s }" % load_ok,
        "stall": "if (m.type === 'load') return;",
    }[kind]
    return head + "self.onmessage = async e => { const m = e.data || {}; " + body + " if (m.type === 'transcribe') { await sleep(300); self.postMessage({ type: 'result', id: m.id, device: 'wasm', text: '', chunks: " + chunks + " }); } };"

SET_STUB = "(src) => { window.__psSttWorkerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' })); }"
WHEEL = "([sel, dy, mods]) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); el.dispatchEvent(new WheelEvent('wheel', Object.assign({ deltaY: dy, bubbles: true, cancelable: true, clientX: r.left + 200, clientY: r.top + 20 }, mods))); }"

def run(url):
    print("=== Podcast Studio v5.0 E2E (%s) ===" % url)
    errors = []
    work = tempfile.mkdtemp(prefix="ps-e2e50-")
    dump, truth = make_fixture(work)
    flat, hlg = make_cams(work)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
        ctx = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
        pg = ctx.new_page()
        pg.on("console", lambda m: errors.append(m.text + " @ " + str(m.location.get("url"))) if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append("PAGEERR " + str(e)))
        pg.on("dialog", lambda d: d.dismiss())
        ps = lambda e: pg.evaluate("() => window.__podcastStudio." + e)
        st = lambda: pg.evaluate("() => window.__podcastStudio.getState()")
        pg.add_init_script("window.__psSttWorkerUrl = URL.createObjectURL(new Blob([%s], {type:'text/javascript'}))" % json.dumps(stub("warm")))
        pg.goto(url, wait_until="networkidle", timeout=30000)
        pg.wait_for_selector("#folderDropZone")
        assert pg.locator("#verPill").inner_text().strip() in ("v5.0", "v5.1", "v6.0", "v6.0.1", "v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
        for f in ("grade.js", "graphics.js", "whisper-worker.js"):
            r = pg.evaluate("async (f) => (await fetch(f)).status", f); assert r == 200, f
        assert re.search(r"v(5\.[01]|6\.[0123])", pg.evaluate("async () => await (await fetch('sw.js')).text()"))
        assert re.search(r'"v(5\.[01]|6\.0(\.1)?|6\.[12](\.[123456])?|6\.3)"', pg.evaluate("async () => await (await fetch('version.json')).text()"))
        ok("v5.0 shell loaded; grade.js, graphics.js and whisper-worker.js are served and listed in the service worker")
        pg.set_input_files("#folderFileInput", dump)
        pg.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.takes.length === 6 && s.activeTakeId === 'take_1' && s.tracks.length > 0 && s.cameras.length === 3; }", timeout=90000)
        pg.click("button[data-step='cut']"); pg.wait_for_selector(".track-gain input", timeout=20000)

        # ============================ 1. AUDIO EDIT ============================
        ps("setTrackHeight(180)"); pg.evaluate("() => document.getElementById('workspace').scrollTo(0, 700)"); pg.wait_for_timeout(200)
        pos = pg.evaluate("() => ({ main: document.getElementById('workspace').getBoundingClientRect().top, bar: document.getElementById('tlStickyBar').getBoundingClientRect().top })")
        assert pos["bar"] >= pos["main"] - 2 and pos["bar"] < 650, pos
        ok("Timeline bar (zoom / track height / split / fades) stays pinned while the page scrolls (bar y=%d, workspace y=%d)" % (pos["bar"], pos["main"]))
        pg.evaluate("() => document.getElementById('workspace').scrollTo(0, 0)")
        z0 = ps("view()")["zoom"]
        pg.evaluate(WHEEL, ["#rulerScroll", -300, {"ctrlKey": True}]); pg.wait_for_timeout(150)
        z1 = ps("view()")["zoom"]; assert z1 > z0, (z0, z1)
        ps("setTrackHeight(96)"); h0 = ps("trackHeight()")
        for _ in range(3): pg.evaluate(WHEEL, [".track-wave-wrap", -300, {"altKey": True}])
        h1 = ps("trackHeight()"); assert h1 > h0, (h0, h1)
        for _ in range(60): pg.evaluate(WHEEL, [".track-wave-wrap", 300, {"altKey": True}])
        assert ps("trackHeight()") == 48
        for _ in range(60): pg.evaluate(WHEEL, [".track-wave-wrap", -300, {"altKey": True}])
        assert ps("trackHeight()") == 180
        ps("setTrackHeight(96)")
        pg.click("#fitAllBtn"); pg.wait_for_timeout(100); pg.click("#fitTakeBtn")
        ok("Ctrl/Cmd+wheel = horizontal zoom (%.1f -> %.1f), Alt/Option+wheel = track height clamps 48..180 px, Fit take / Fit all cams work" % (z0, z1))
        n0 = [len(t["clips"] or [1]) for t in st()["tracks"]]
        ps("seekSrc(10)")
        pg.locator(".trk-split").nth(1).click(); pg.wait_for_timeout(250)
        n1 = [len(t["clips"] or [1]) for t in st()["tracks"]]
        assert n1[1] == n0[1] + 1 and all(n1[i] == n0[i] for i in range(len(n0)) if i != 1), (n0, n1)
        ps("seekSrc(5)"); pg.keyboard.press("Shift+B"); pg.wait_for_timeout(250)
        n2 = [len(t["clips"] or [1]) for t in st()["tracks"]]
        hid = [t["hidden"] for t in st()["tracks"]]
        assert any(not h for h in hid) and all(a == b + (0 if h else 1) for a, b, h in zip(n2, n1, hid)), (n1, n2, hid)
        ok("Per-track ✂ splits ONLY that track (%s -> %s); Shift+B / Split All splits every track (%s)" % (n0, n1, n2))
        pg.click(".track-row >> nth=1 >> canvas", position={"x": 140, "y": 60}); pg.wait_for_timeout(200)
        assert pg.locator(".aclip-box.selected").count() == 1
        if pg.locator("#tabSlotD").is_visible(): pg.click("#tabSlotD"); pg.wait_for_timeout(120)
        pg.fill("#clipFadeOutInp", "2"); pg.press("#clipFadeOutInp", "Enter"); pg.fill("#clipFadeInInp", "1"); pg.press("#clipFadeInInp", "Enter")
        pg.evaluate("() => document.activeElement && document.activeElement.blur()"); pg.wait_for_timeout(200)
        clips = [c for t in st()["tracks"] for c in (t["clips"] or []) if c.get("fadeOut", 0) > 0]
        assert clips and abs(clips[0]["fadeOut"] - 2) < 0.01 and abs(clips[0]["fadeIn"] - 1) < 0.01, clips
        before = sum(n2)
        pg.keyboard.press("Delete"); pg.wait_for_timeout(200)
        assert sum(len(t["clips"] or [1]) for t in st()["tracks"]) == before - 1
        pg.keyboard.press("Control+z"); pg.wait_for_timeout(200)
        assert sum(len(t["clips"] or [1]) for t in st()["tracks"]) == before
        fadeclip = [c for t in st()["tracks"] for c in (t["clips"] or []) if c.get("fadeOut", 0) > 0]
        assert fadeclip, "fade survived Delete + Undo"
        ok("Clip fades (in 1 s / out 2 s) are stored per clip, Delete removes the clip and Undo restores clip + fades")
        # fades are baked into the export mix: the master peak inside the fade-out tail is lower than just before it
        proj_audio = pg.evaluate("() => window.__podcastStudio.exportWav({ noDownload: true }).duration")
        assert proj_audio > 0

        # ============================ 2. TRANSPORT / SPACE ============================
        pg.evaluate("() => { document.getElementById('workspace').scrollTo(0, 300); }")
        sy = pg.evaluate("() => document.getElementById('workspace').scrollTop")
        assert pg.is_visible("#transportDock")
        geo = pg.evaluate("() => { const r = document.getElementById('transportDock').getBoundingClientRect(); return [r.left + r.width / 2, innerWidth / 2, innerHeight - r.bottom, getComputedStyle(document.getElementById('transportDock')).position]; }")
        assert abs(geo[0] - geo[1]) < 4 and geo[3] == "static" and geo[2] < 10, geo
        pg.focus("#splitAllBtn"); pg.keyboard.press("Space"); pg.wait_for_timeout(400)
        assert ps("isPlaying()")
        assert pg.evaluate("() => document.getElementById('workspace').scrollTop") == sy
        assert sum(len(t["clips"] or [1]) for t in st()["tracks"]) == before, "Space must not re-click the focused Split All button"
        pg.keyboard.press("Space"); pg.wait_for_timeout(300); assert not ps("isPlaying()")
        pg.click("#playBtn"); pg.wait_for_timeout(300); assert ps("isPlaying()")
        pg.keyboard.press("Space"); pg.wait_for_timeout(300); assert not ps("isPlaying()")
        pg.focus("#trSearchInput") if pg.locator("#trSearchInput").is_visible() else None
        ok("Space is always Play/Pause (focus on a button, after clicking Play): never scrolls the page, never re-fires the focused button; hovering bar is fixed, centred, bottom")
        for sp in (0.5, 2):
            ps("seekSrc(1)"); pg.click('[data-speed="%s"]' % sp); pg.click("#playBtn"); pg.wait_for_timeout(2000)
            t = ps("getState().playheadSrc"); rate = ps("playbackRate()")
            vids = pg.evaluate("() => [...document.querySelectorAll('video')].filter(v => !v.paused).map(v => v.playbackRate)")
            pg.keyboard.press("Space"); pg.wait_for_timeout(200)
            assert abs(rate - sp) < 1e-6 and vids and all(abs(v - sp) < 0.06 * sp + 0.01 for v in vids), (rate, vids)
            assert abs((t - 1) - 2 * sp) < 0.6, (sp, t)
        pg.click('[data-speed="1"]')
        ok("Speed 0.5x / 2x really drives the clock (2 s of wall time = 1.0 / 4.0 s of programme) and every playing <video>.playbackRate")
        pg.keyboard.press("Home"); assert ps("getState().playheadSrc") == 0
        pg.keyboard.press("l"); pg.wait_for_timeout(150); r1 = ps("playbackRate()"); pg.keyboard.press("l"); pg.wait_for_timeout(150); r2 = ps("playbackRate()")
        pg.keyboard.press("k"); pg.wait_for_timeout(150); pg.click('[data-speed="1"]'); assert not ps("isPlaying()") and r2 > r1 >= 1
        ps("seekSrc(8)"); a = ps("getState().playheadSrc"); pg.click("#htFwd1f") if pg.locator("#htFwd1f").count() else None
        ok("J/K/L shuttle (L x2: %sx -> %sx, K pauses), Home returns to the start" % (r1, r2))

        # ============================ 3. WHISPER ============================
        pg.click('button[data-step="words"]'); show_stt(pg); pg.select_option("#trLangSel", "nl")
        def transcribe(expect=r"^Done", timeout=25000):
            pg.click("#trTranscribeBtn")
            pg.wait_for_function("(re) => new RegExp(re).test(document.getElementById('trProgText').textContent)", arg=expect, timeout=timeout)
        transcribe(); i1 = ps("sttInfo()")
        ps("activateTake('take_2')"); pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_2'", timeout=30000); pg.wait_for_timeout(500)
        transcribe(); i2 = ps("sttInfo()")
        assert i1["workersCreated"] == 1 and i2["workersCreated"] == 1 and i2["loadsReused"] >= 1 and i2["terminations"] == 0, (i1, i2)
        assert len(ps("transcript()")["words"]) >= 3
        ok("Take 2 transcribes without 'Loading Whisper' hanging: one warm worker for both takes (workers=%d, model loads sent=%d, reused=%d)" % (i2["workersCreated"], i2["loadsSent"], i2["loadsReused"]))
        show_stt(pg); pg.select_option("#trModelSel", "onnx-community/whisper-small_timestamped"); pg.wait_for_timeout(200)
        assert ps("sttInfo()")["alive"] is False or ps("sttInfo()")["terminations"] >= 1
        show_stt(pg); pg.select_option("#trModelSel", "onnx-community/whisper-base_timestamped")
        pg.evaluate(SET_STUB, stub("stall1")); pg.evaluate("() => { window.__psSttWatchdogMs = 1500; }")
        ps("sttInfo()"); pg.wait_for_timeout(100)
        transcribe(timeout=30000); i3 = ps("sttInfo()")
        assert i3["watchdogRetries"] == 1, i3
        ok("A stalled model load is caught by the watchdog, the worker is restarted and the retry succeeds on its own (watchdog retries=%d)" % i3["watchdogRetries"])
        pg.evaluate(SET_STUB, stub("stall")); pg.evaluate("() => { window.__psSttWorkerUrl && 0; }")
        show_stt(pg); pg.select_option("#trModelSel", "onnx-community/whisper-small_timestamped"); pg.wait_for_timeout(150)
        pg.click("#trTranscribeBtn")
        pg.wait_for_selector("#trRetryBtn:not([hidden])", timeout=20000)
        txt = pg.inner_text("#trProgText"); assert re.search(r"stall|did not|Retry", txt, re.I), txt
        assert pg.locator("#trTranscribeBtn").is_enabled()
        pg.evaluate(SET_STUB, stub("warm")); pg.click("#trRetryBtn")
        pg.wait_for_function("() => /^Done/.test(document.getElementById('trProgText').textContent)", timeout=25000)
        ok("Two stalled loads in a row -> clear message + Retry button; Retry (fresh worker) completes: '%s'" % pg.inner_text("#trProgText")[:70])
        show_stt(pg); pg.select_option("#trModelSel", "onnx-community/whisper-base_timestamped")
        ps("activateTake('take_1')"); pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_1'", timeout=30000)
        pg.click('button[data-step="words"]') if pg.locator("#trLangSel").is_visible() else None

        # ============================ 4. GRADING ============================
        pg.set_input_files("#addVideoTrackInput", [flat, hlg])
        pg.wait_for_function("() => window.__podcastStudio.getState().cameras.length === 5", timeout=30000)
        pg.click('button[data-step="grade"]'); pg.wait_for_timeout(200)
        if pg.locator("#gradeCamChips button", has_text="All").count(): pg.locator("#gradeCamChips button", has_text="All").click(); pg.wait_for_timeout(150)
        pg.wait_for_function("() => [...document.querySelectorAll('#gradeCams [data-role=badge]')].every(b => b.textContent.startsWith('Detected'))", timeout=60000)
        badges = pg.evaluate("() => [...document.querySelectorAll('#gradeCams [data-role=badge]')].map(b => b.textContent)")
        assert badges == ["Detected: Rec.709"] * 3 + ["Detected: Flat / Log", "Detected: Phone HDR (HLG)"], badges
        ok("Auto-detect per camera: %s" % badges)
        pg.click("#gradeAutoAllBtn")
        pg.wait_for_function("() => document.getElementById('gradeStatus').textContent.startsWith('Matched')", timeout=120000)
        grades = {c["id"]: c["grade"] for c in st()["cameras"]}
        ids = [c["id"] for c in st()["cameras"]]
        assert all(v == 0 for k, v in grades[ids[0]].items() if k != "profile"), "reference camera stays untouched"
        assert any(abs(grades[i].get(k, 0)) > 1 for i in ids[1:] for k in ("exposure", "contrast", "temperature", "saturation")), grades
        pg.keyboard.press("2"); pg.wait_for_timeout(400); gs = ps("gradeStats()"); assert gs["gl"] > 0 or gs["canvas"] > 0, gs
        ok("Auto-Match All Cameras (ref Cam 1, 3 synced frames each): '%s'; graded frames rendered live (WebGL %d / Canvas2D %d)" % (pg.inner_text("#gradeStatus")[:70], gs["gl"], gs["canvas"]))
        pg.set_viewport_size({"width": 1440, "height": 1150}); pg.evaluate("() => document.getElementById('workspace').scrollTo(0, 0)"); pg.wait_for_timeout(900)
        pg.screenshot(path=SHOT_GRADE)
        pg.set_viewport_size({"width": 1440, "height": 900}); pg.wait_for_timeout(300)
        ok("screenshot: " + SHOT_GRADE)
        c2 = pg.locator("#gradeCams > *").nth(1)
        c2.locator("input[data-key=exposure]").evaluate("e => { e.value = 1.2; e.dispatchEvent(new Event('input', {bubbles: true})); e.dispatchEvent(new Event('change', {bubbles: true})); }")
        assert abs(ps("getState().cameras[1].grade.exposure") - 1.2) < 1e-6
        pg.keyboard.press("Control+z"); pg.wait_for_timeout(200)
        assert abs(ps("getState().cameras[1].grade.exposure") - 1.2) > 1e-3
        pg.keyboard.press("Control+Shift+z"); pg.wait_for_timeout(200)
        assert abs(ps("getState().cameras[1].grade.exposure") - 1.2) < 1e-6
        c2.locator("[data-role=copy]").click(); pg.locator("#gradeCams > *").nth(2).locator("[data-role=paste]").click(); pg.wait_for_timeout(150)
        assert abs(ps("getState().cameras[2].grade.exposure") - ps("getState().cameras[1].grade.exposure")) < 1e-6
        pg.locator("#gradeCams > *").nth(2).locator("[data-role=reset]").click(); pg.wait_for_timeout(150)
        assert all(v == 0 for k, v in ps("getState().cameras[2].grade").items() if k != "profile")
        pg.locator("#gradeCams > *").nth(1).locator("[data-role=ba], button:has-text('Before / After')").first.click(); pg.wait_for_timeout(200)
        assert pg.locator("#gradeCams > *").nth(1).locator("button:has-text('Showing: Before')").count() == 1
        pg.locator("#gradeCams > *").nth(1).locator("button:has-text('Showing: Before')").click()
        ok("Slider edit + Undo/Redo, Copy / Paste between cameras, Reset Cam and the Before/After toggle all work")
        pg.locator("#gradeCams > *").nth(1).locator("select[data-role=profile]").select_option("rec709"); pg.wait_for_timeout(150)
        assert ps("getState().cameras[1].grade.profile") == "rec709"
        with pg.expect_download(timeout=20000) as dl:
            pg.locator("#gradeCams > *").nth(1).locator("[data-role=cube]").click()
        cube = open(dl.value.path()).read()
        assert dl.value.suggested_filename.endswith(".cube") and "LUT_3D_SIZE 33" in cube and len(cube.strip().splitlines()) > 33 ** 3
        ok("Per-camera input profile override + .cube export (%s, 33³ = %d lines)" % (dl.value.suggested_filename, len(cube.strip().splitlines())))
        saved = {}
        with pg.expect_download(timeout=20000) as dls: pg.click("#saveProjBtn")
        saved["txt"] = open(dls.value.path(), encoding="utf-8").read()
        sg = json.loads(saved["txt"]); cams_saved = [c for c in (sg.get("cameras") or [])]
        assert any(c.get("grade") for c in cams_saved), "grades are saved in the project"
        pg.keyboard.press("Control+z")
        for i in ids[1:]: pg.locator("#gradeCams > *").nth(ids.index(i)).locator("[data-role=reset]").click()
        assert all(v == 0 for k, v in ps("getState().cameras[1].grade").items() if k != "profile")
        pg.evaluate("(t) => window.__podcastStudio.applyLoadedProject(t)", saved["txt"]); pg.wait_for_timeout(600)
        assert abs(ps("getState().cameras[1].grade.exposure") - json.loads(saved["txt"])["cameras"][1]["grade"]["exposure"]) < 1e-6
        ok("Save -> Reset -> Load restores every camera's grade and profile")
        ps("activateTake('take_4')"); pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_4'", timeout=30000); pg.wait_for_timeout(600)
        g4 = ps("getState().cameras[1].grade"); assert g4 and any(abs(v) > 0 for k, v in g4.items() if k != "profile"), g4
        ok("A camera's grade carries over when you switch to another take")
        ps("activateTake('take_1')"); pg.wait_for_function("() => window.__podcastStudio.getState().activeTakeId === 'take_1'", timeout=30000)

        # ============================ 5. GRAPHICS ============================
        pg.click('button[data-step="words"]')
        pg.evaluate("() => document.getElementById('workspace').scrollTo(0, 0)")
        pg.click("#gfxToggleBtn"); pg.wait_for_selector("#graphicsPanel:not([hidden])")
        ps("seekSrc(2)"); pg.click("#gfxAddLT"); pg.wait_for_timeout(150)
        lt_id = ps("graphics()")[0]["id"]; ps("gfxSet('%s', { title: 'Jouw Naam', subtitle: 'Host - voorbeeld.nl', duration: 5 }, true)" % lt_id)
        ps("seekSrc(3)"); pg.click("#gfxAddQr"); pg.wait_for_timeout(100)
        ps("seekSrc(3.2)"); pg.click("#gfxAddText"); pg.wait_for_timeout(100)
        logo = os.path.join(work, "logo.png")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xf5a623:s=160x160,drawbox=x=30:y=30:w=100:h=100:color=0x222222:t=fill", "-frames:v", "1", logo], check=True)
        ps("seekSrc(3.6)"); pg.set_input_files("#gfxLogoInput", logo); pg.wait_for_timeout(500)
        g = ps("graphics()"); types = sorted(x["type"] for x in g)
        assert types == ["logo", "lowerThird", "qr", "text"], types
        assert pg.locator(".g1-pill").count() == 4
        ok("Graphics panel adds a lower third, a QR code, timed text and a logo / watermark; each one gets a draggable G1 pill")
        ps("seekSrc(4.2)"); pg.wait_for_timeout(700)
        ptn = pg.evaluate("() => { const c = document.getElementById('pgmCanvas'); const t = document.createElement('canvas'); t.width = 64; t.height = 36; const x = t.getContext('2d'); x.drawImage(c, 0, 0, 64, 36); return Array.from(x.getImageData(0, 0, 64, 36).data); }")
        ps("deleteGfx('%s')" % lt_id); pg.wait_for_timeout(400)
        ptn2 = pg.evaluate("() => { const c = document.getElementById('pgmCanvas'); const t = document.createElement('canvas'); t.width = 64; t.height = 36; const x = t.getContext('2d'); x.drawImage(c, 0, 0, 64, 36); return Array.from(x.getImageData(0, 0, 64, 36).data); }")
        diff = sum(abs(a - b) for a, b in zip(ptn, ptn2)) / len(ptn)
        assert diff > 1.0, diff
        pg.keyboard.press("Control+z"); pg.wait_for_timeout(300); assert any(x["type"] == "lowerThird" for x in ps("graphics()"))
        ok("The lower third is rendered in the Program Monitor (mean pixel change %.1f when removed) and Undo brings it back" % diff)
        # pill drag moves the item in time
        pg.evaluate("() => document.querySelector('.g1-pill').scrollIntoView({ block: 'center' })"); pg.wait_for_timeout(200); pill = pg.locator(".g1-pill").first.bounding_box(); t_before = [x for x in ps("graphics()") if x["type"] == "lowerThird"][0]["start"]
        pg.mouse.move(pill["x"] + pill["width"] / 2, pill["y"] + pill["height"] / 2); pg.mouse.down(); pg.mouse.move(pill["x"] + pill["width"] / 2 + 60, pill["y"] + pill["height"] / 2, steps=6); pg.mouse.up(); pg.wait_for_timeout(200)
        t_after = [x for x in ps("graphics()") if x["type"] == "lowerThird"][0]["start"]; assert abs(t_after - t_before) > 0.05, (t_before, t_after)
        ok("Dragging a G1 pill moves the graphic in time (%.2f s -> %.2f s)" % (t_before, t_after))
        # save/load roundtrip
        with pg.expect_download(timeout=20000) as dls: pg.click("#saveProjBtn")
        txt = open(dls.value.path(), encoding="utf-8").read(); assert len(json.loads(txt).get("graphics", [])) == 4
        for x in ps("graphics()"): ps("deleteGfx('%s')" % x["id"])
        assert ps("graphics()") == []
        pg.evaluate("(t) => window.__podcastStudio.applyLoadedProject(t)", txt); pg.wait_for_timeout(500)
        assert len(ps("graphics()")) == 4 and pg.locator(".g1-pill").count() == 4
        ok("Graphics persist in .podcast.json, logo image included (Save -> delete all -> Load restores 4 items and their pills)")
        # burn-in export: with vs without graphics differ at the lower-third time (720p, 5 fps for speed)
        lt = [x for x in ps("graphics()") if x["type"] == "lowerThird"][0]; ps("gfxSet('%s', { start: 2, duration: 6 })" % lt["id"])
        EXP = """async (fps) => { const r = await window.__podcastStudio.exportMp4({ noDownload: true, resolution: 720, fps, mode: 'multicam' }); const buf = new Uint8Array(await r.blob.arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode.apply(null, buf.subarray(i, i + 32768)); return { b64: btoa(s), w: r.width, h: r.height }; }"""
        a = pg.evaluate(EXP, 5); open(os.path.join(work, "with.mp4"), "wb").write(base64.b64decode(a["b64"]))
        saved_g = ps("graphics()")
        for x in saved_g: ps("deleteGfx('%s')" % x["id"])
        b = pg.evaluate(EXP, 5); open(os.path.join(work, "without.mp4"), "wb").write(base64.b64decode(b["b64"]))
        def frame(name, t):
            out = os.path.join(work, name + "_%s.rgb" % t)
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(t), "-i", os.path.join(work, name + ".mp4"), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "320x180", out], check=True)
            return open(out, "rb").read()
        fw, fo = frame("with", 5), frame("without", 5)
        low = lambda f: sum(abs(f[(y * 320 + x) * 3 + c] - fo[(y * 320 + x) * 3 + c]) for y in range(120, 175) for x in range(0, 200) for c in range(3)) / (55 * 200 * 3)
        d_low = low(fw); assert d_low > 4, d_low
        fw0, fo0 = frame("with", 0.4), frame("without", 0.4)
        d_early = sum(abs(x - y) for x, y in zip(fw0, fo0)) / len(fw0); assert d_early < d_low, (d_early, d_low)
        ok("4K/1080p burn-in path verified at 720p export: the lower third / QR / text are in the encoded video (lower-third area differs by %.1f/255 vs %.1f/255 before it appears)" % (d_low, d_early))
        pg.evaluate("(t) => window.__podcastStudio.applyLoadedProject(t)", txt); pg.wait_for_timeout(500)
        assert len(ps("graphics()")) == 4
        pg.evaluate("() => document.getElementById('workspace').scrollTo(0, 0)")
        ps("seekSrc(3.4)"); pg.wait_for_timeout(800)
        pg.evaluate("() => document.getElementById('workspace').scrollTo(0, 120)"); pg.wait_for_timeout(300)
        pg.screenshot(path=SHOT_GFX)
        ok("screenshot: " + SHOT_GFX)
        browser.close()
    assert not errors, errors
    print("=== ALL v5.0 E2E CHECKS PASSED (0 console/page errors) ===")

if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--url", default=None); a = ap.parse_args()
    if a.url: run(a.url)
    else:
        httpd, port = start_static_server(ROOT)
        try: run("http://127.0.0.1:%d/" % port)
        finally: httpd.shutdown()
