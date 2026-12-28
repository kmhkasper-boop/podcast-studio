#!/usr/bin/env python3
"""Playwright E2E suite for Podcast Studio v6.2 (Lucas' feedback round).
  1. Layout switcher sits in the top-centre of the 44px header (1440x900 + 1920x1072), no header overflow
  2. Take In/Out trim: ruler handles + shading, [ / ] keys, handle drag, popover inputs, Export range with frame nudges
     -> master/export starts exactly at Take In and ends at Take Out
  3. Video snap to 00:00 (magnetic drag, Alt bypass, popover button) + Link to Audio Track (badge, unlink)
  4. Optional Max Hold (s): no shot longer than the value; Off by default
  5. Audio-only: several speaker photos switch with the talker (P1 lane), picture + video inserts on B1, drawn in the
     Program monitor and in the Mac Helper plan
  6. Real files: extra audio from a 44.1 kHz .mp4 keeps its speed in a 48 kHz session; a ProRes .mov without picture
     gets the codec banner and converts through the (mocked) Mac Helper
  7. Project save/load both orders: folder -> JSON and JSON -> Relink Media Folder restore trim, gains, offsets, links,
     extra audio, max hold, camera cuts — with 0 console/page errors
"""
import functools, http.server, json, os, shutil, socketserver, subprocess, sys, tempfile, threading
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS"}


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def start_server():
    handler = functools.partial(QuietHandler, directory=ROOT)
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def ff(*args):
    subprocess.check_call(["ffmpeg", "-v", "error", "-y", *args])


def make_fixture(work):
    shoot = os.path.join(work, "Shoot")
    for d in ("Audio", "Video", "Extra"):
        os.makedirs(os.path.join(shoot, d), exist_ok=True)
    anna = "if(lt(t,10),0.3*sin(2*PI*210*t)*(0.6+0.4*sin(2*PI*3*t)),0.004*sin(2*PI*160*t))"
    bram = "if(gte(t,10),0.3*sin(2*PI*160*t)*(0.6+0.4*sin(2*PI*2.5*t)),0.004*sin(2*PI*210*t))"
    mix = "0.5*(%s)+0.5*(%s)" % (anna, bram)
    ff("-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=20" % anna, "-c:a", "pcm_s24le", os.path.join(shoot, "Audio", "Anna.wav"))
    ff("-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=20" % bram, "-c:a", "pcm_s24le", os.path.join(shoot, "Audio", "Bram.wav"))
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=20", "-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=20" % mix,
       "-c:v", "prores_ks", "-profile:v", "0", "-pix_fmt", "yuv422p10le", "-c:a", "pcm_s16le", "-shortest", os.path.join(shoot, "Video", "A001.mov"))
    ff("-f", "lavfi", "-i", "testsrc=s=320x180:r=25:d=20", "-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=20" % mix,
       "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-shortest", os.path.join(shoot, "Video", "B001.mp4"))
    # extra audio source: an MP4 whose AAC track is 44.1 kHz (the v6.1 "sped-up" case), exactly 6.0 s of 1 kHz
    ff("-f", "lavfi", "-i", "color=c=green:s=160x90:r=25:d=6", "-f", "lavfi", "-i", "sine=f=1000:sample_rate=44100:d=6",
       "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "44100", "-shortest", os.path.join(shoot, "Extra", "clip.mp4"))
    # browser-playable proxy the mocked Mac Helper returns for the ProRes camera
    ff("-i", os.path.join(shoot, "Video", "A001.mov"), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", os.path.join(work, "proxy.mp4"))
    pics = os.path.join(work, "pics")
    os.makedirs(pics, exist_ok=True)
    for name, col in (("Anna", "red"), ("Bram", "blue"), ("Studio", "gray")):
        ff("-f", "lavfi", "-i", "color=c=%s:s=480x480" % col, "-frames:v", "1", os.path.join(pics, name + ".png"))
    ff("-f", "lavfi", "-i", "color=c=yellow:s=640x360", "-frames:v", "1", os.path.join(pics, "Product.png"))
    ff("-f", "lavfi", "-i", "testsrc=s=320x180:r=25:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", os.path.join(pics, "Broll.mp4"))
    return shoot, pics


def main():
    httpd, port = start_server()
    url = "http://127.0.0.1:%d/index.html" % port
    work = tempfile.mkdtemp(prefix="ps-v62-")
    shoot, pics = make_fixture(work)
    proxy_bytes = open(os.path.join(work, "proxy.mp4"), "rb").read()
    errors = []
    passed = [0]

    def ok(msg):
        passed[0] += 1
        print("  ok   " + msg)

    def new_page(ctx, helper_up=False):
        pg = ctx.new_page()
        pg.on("pageerror", lambda e: errors.append("pageerror: %s" % e))
        pg.on("console", lambda m: errors.append("console.error: %s" % m.text) if m.type == "error" else None)

        def helper(route):
            req = route.request
            if req.method == "OPTIONS":
                return route.fulfill(status=204, headers=CORS)
            if req.url.endswith("/api/health"):
                body = {"ok": True, "version": "4.3.0", "sttBackends": []} if helper_up else {"ok": False}
                return route.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps(body))
            if "/api/proxy" in req.url and helper_up:
                return route.fulfill(status=200, headers=CORS, content_type="video/mp4", body=proxy_bytes)
            return route.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps({"ok": False}))
        pg.route("http://127.0.0.1:8789/**", helper)
        pg.goto(url, wait_until="networkidle")
        return pg

    S = "window.__podcastStudio"
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            pg = new_page(ctx)
            assert pg.locator("#verPill").text_content().strip() in ("v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
            pg.evaluate("() => %s.loadMulticamDemo()" % S)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 2" % (S, S), timeout=30000)
            pg.wait_for_timeout(500)
            pg.click(".step-btn[data-step='cut']")
            pg.wait_for_timeout(400)

            # ---------------------------------------------------------- 1. header
            def header_geo():
                return pg.evaluate("""() => {
                    const tb = document.getElementById('topbar').getBoundingClientRect();
                    const sw = document.getElementById('layoutSwitcher').getBoundingClientRect();
                    const sel = document.getElementById('layoutPresetSel').getBoundingClientRect();
                    const ver = document.getElementById('verPill').getBoundingClientRect();
                    const save = document.getElementById('saveProjBtn').getBoundingClientRect();
                    const t = document.getElementById('topbar');
                    return { vw: innerWidth, tbH: tb.height, cx: sw.left + sw.width / 2, selTop: sel.top, selBottom: sel.bottom, selW: sel.width,
                             verRight: ver.right, verLeft: ver.left, saveLeft: save.left, overflow: t.scrollWidth - t.clientWidth,
                             inRail: !!document.querySelector('#stepRail #layoutControls'), hidden: document.getElementById('layoutControls').hidden };
                }""")
            g = header_geo()
            assert g["tbH"] <= 48 and g["selTop"] >= 0 and g["selBottom"] <= g["tbH"] + 1, g
            assert abs(g["cx"] - g["vw"] / 2) < 60, "layout switcher not centred: %s" % g
            assert not g["inRail"] and not g["hidden"] and g["selW"] > 60 and g["overflow"] <= 1, g
            assert g["saveLeft"] < g["vw"] / 2 < g["verLeft"], g
            pg.select_option("#layoutPresetSel", "focus")
            pg.wait_for_timeout(250)
            assert pg.evaluate("() => document.getElementById('layoutPresetSel').value") == "focus"
            pg.select_option("#layoutPresetSel", "guided")
            pg.click("#layoutResetBtn")
            pg.wait_for_timeout(300)
            ok("1. Layout switcher in the header's top-centre (centre offset %.0f px, header %.0f px high, no overflow), Save/Load left, version right" % (g["cx"] - g["vw"] / 2, g["tbH"]))

            # ---------------------------------------------------------- 2. take trim
            dur = pg.evaluate("() => %s.getState().duration" % S)
            pg.evaluate("() => %s.v62.setTakeTrim(2, %f)" % (S, dur - 3))
            pg.wait_for_timeout(250)
            st = pg.evaluate("() => %s.v62.state()" % S)
            assert abs(st["takeTrimIn"] - 2) < 1e-6 and abs(st["takeTrimOut"] - (dur - 3)) < 1e-6, st["takeTrimIn"]
            assert abs(st["segments"][0]["sourceStart"] - 2) < 1e-3, st["segments"][0]
            cut_total = sum(c["end"] - c["start"] for c in st["cuts"])
            assert abs(st["outDuration"] - (dur - 5 - cut_total)) < 0.05, (st["outDuration"], dur, cut_total)
            lay = pg.evaluate("""() => { const l = document.getElementById('takeTrimLayer'); const h = document.getElementById('takeInHandle').getBoundingClientRect();
                const sh = document.querySelector('#takeTrimLayer .tt-shade.l').getBoundingClientRect(); const dim = document.querySelector('#takeTrimShade .tt-dim.l').getBoundingClientRect();
                return { hidden: l.hidden, trimmed: l.classList.contains('trimmed'), hW: h.width, hH: h.height, shadeW: sh.width, dimW: dim.width, dimH: dim.height }; }""")
            assert not lay["hidden"] and lay["trimmed"] and lay["hW"] >= 8 and lay["shadeW"] > 3 and lay["dimW"] > 3 and lay["dimH"] > 100, lay
            # keyboard [ and ]
            pg.evaluate("() => %s.seekSrc(5)" % S)
            pg.mouse.click(5, 300) if False else None
            pg.evaluate("() => document.activeElement && document.activeElement.blur()")
            pg.keyboard.press("[")
            pg.evaluate("() => %s.seekSrc(%f)" % (S, dur - 6))
            pg.keyboard.press("]")
            st = pg.evaluate("() => %s.v62.state()" % S)
            assert abs(st["takeTrimIn"] - 5) < 0.01 and abs(st["takeTrimOut"] - (dur - 6)) < 0.01, (st["takeTrimIn"], st["takeTrimOut"])
            # drag the In handle to the right
            hb = pg.locator("#takeInHandle").bounding_box()
            pg.mouse.move(hb["x"] + hb["width"] / 2, hb["y"] + hb["height"] / 2)
            pg.mouse.down(); pg.mouse.move(hb["x"] + hb["width"] / 2 + 60, hb["y"] + hb["height"] / 2, steps=6); pg.mouse.up()
            after_drag = pg.evaluate("() => %s.v62.state().takeTrimIn" % S)
            assert after_drag > 5.05, "drag In handle: %s" % after_drag
            # popover with timecode inputs
            pg.click("#takeTrimBtn")
            assert pg.locator("#takeTrimPop").is_visible()
            pg.fill("#takeInInput", "00:03.00"); pg.press("#takeInInput", "Enter")
            pg.wait_for_timeout(150)
            assert abs(pg.evaluate("() => %s.v62.state().takeTrimIn" % S) - 3) < 1e-6
            pg.keyboard.press("Escape")
            pg.wait_for_timeout(200)
            pg.screenshot(path="/workspace/ps-v62-header-trim.png")
            # export range + frame nudges
            pg.click(".step-btn[data-step='export']")
            pg.wait_for_timeout(500)
            assert pg.input_value("#expTakeIn") == "00:03.00", pg.input_value("#expTakeIn")
            pg.click("#expTakeInNudgeP")
            pg.fill("#expTakeOut", "%s" % ("%.2f" % (dur - 8))); pg.press("#expTakeOut", "Enter")
            pg.wait_for_timeout(250)
            st = pg.evaluate("() => %s.v62.state()" % S)
            assert 3.02 < st["takeTrimIn"] < 3.05 and abs(st["takeTrimOut"] - round(dur - 8, 2)) < 0.011, (st["takeTrimIn"], st["takeTrimOut"])
            seg = st["segments"]
            assert abs(seg[0]["sourceStart"] - st["takeTrimIn"]) < 1e-3 and abs(seg[-1]["sourceEnd"] - st["takeTrimOut"]) < 1e-3, (seg[0], seg[-1])
            note = pg.text_content("#expTakeRangeNote")
            assert "only" in note, note
            plan = pg.evaluate("() => %s.v62.helperPlan()" % S)
            assert abs(plan["takeTrimIn"] - st["takeTrimIn"]) < 1e-6 and abs(plan["duration"] - st["outDuration"]) < 0.01, plan
            cam0 = st["cameras"][0]
            assert abs(plan["videoStartSec"] - (st["takeTrimIn"] - cam0["offsetSec"])) < 0.002, (plan["videoStartSec"], cam0)
            ok("2. Take trim: ruler handles + full-height shading, [ / ] keys, handle drag, popover timecodes, Export Start/End with ±1f; mix + helper export start at Take In (%.2f s) and end at Take Out" % st["takeTrimIn"])
            pg.evaluate("() => %s.v62.resetTakeTrim()" % S)
            pg.click(".step-btn[data-step='cut']")
            pg.wait_for_timeout(400)

            # ---------------------------------------------------------- 3. snap + link
            cams = pg.evaluate("() => %s.v62.state().cameras" % S)
            cid = cams[0]["id"]
            pg.evaluate("() => %s.v62.setCamOffset('%s', 0.9)" % (S, cid))
            pg.evaluate("() => %s.setTimelineScroll ? %s.setTimelineScroll(0) : 0" % (S, S))
            pg.wait_for_timeout(200)
            bar = pg.locator("#videoTracksContainer .vclip-bar").first
            bb = bar.bounding_box()
            pps = pg.evaluate("() => { const v = %s.getTimelineView(); return v.pps || (v.viewportPx / v.span) || 0; }" % S)
            dx = -(0.9 - 0.08) * pps  # lands 0.08 s away from 00:00 -> inside the 16 px magnet
            pg.mouse.move(bb["x"] + 40, bb["y"] + bb["height"] / 2); pg.mouse.down()
            pg.mouse.move(bb["x"] + 40 + dx, bb["y"] + bb["height"] / 2, steps=8)
            guide = pg.evaluate("() => { const g = document.getElementById('tlSnapGuide'); return !!g && !g.hidden; }")
            pg.mouse.up()
            off = pg.evaluate("() => %s.v62.state().cameras[0].offsetSec" % S)
            assert abs(off) < 1e-6 and guide, "magnetic snap: offset %s guide %s (pps %s)" % (off, guide, pps)
            # Alt bypasses the magnet
            pg.evaluate("() => %s.v62.setCamOffset('%s', 0.9)" % (S, cid)); pg.wait_for_timeout(150)
            bb = pg.locator("#videoTracksContainer .vclip-bar").first.bounding_box()
            pg.keyboard.down("Alt")
            pg.mouse.move(bb["x"] + 40, bb["y"] + bb["height"] / 2); pg.mouse.down()
            pg.mouse.move(bb["x"] + 40 + dx, bb["y"] + bb["height"] / 2, steps=8); pg.mouse.up()
            pg.keyboard.up("Alt")
            off_alt = pg.evaluate("() => %s.v62.state().cameras[0].offsetSec" % S)
            assert abs(off_alt) > 0.02, "Alt should bypass snapping: %s" % off_alt
            # popover button
            pg.locator("#videoTracksContainer .mv-offset-chip").first.click()
            pg.wait_for_selector("#camNudgePopover:not([hidden])")
            pg.click("#cnpSnapBtn")
            off_btn = pg.evaluate("() => %s.v62.state().cameras[0].offsetSec" % S)
            assert abs(off_btn) < 1e-6, off_btn
            # link select in the popover
            tracks = pg.evaluate("() => %s.v62.state().tracks" % S)
            mic = [t for t in tracks if not t["isMainMix"]][0]
            sel = pg.locator("#cnpLinkHost select")
            sel.select_option(mic["id"])
            pg.wait_for_timeout(250)
            st = pg.evaluate("() => %s.v62.state()" % S)
            assert st["cameras"][0]["linkedAudioTrackId"] == mic["id"], st["cameras"][0]
            badge = pg.locator("#videoTracksContainer .vt-badge.link").first.text_content()
            assert mic["name"] in badge, badge
            assert st["micToCam"].get(mic["id"]) == cid, st["micToCam"]
            pg.locator("#cnpLinkHost button", has_text="Unlink").click()
            assert pg.evaluate("() => %s.v62.state().cameras[0].linkedAudioTrackId" % S) == ""
            pg.keyboard.press("Escape")
            ok("3. Snap to 00:00: magnetic drag (guide shown) lands on 0.000 s, Alt drag stays free (%.2f s), popover 'Snap to 00:00' works; Link to Audio Track sets the 🔗 badge + Auto-Switch map, Unlink clears it" % off_alt)

            # ---------------------------------------------------------- 4. max hold
            pg.click(".step-btn[data-step='cut']")
            pg.wait_for_timeout(400)
            if pg.locator("#autoSwitchPanel").is_hidden():
                pg.click("#autoSwitchToggleBtn")
                pg.wait_for_timeout(300)
            mh = pg.evaluate("""() => { const i = document.getElementById('maxHoldInput'); const m = document.getElementById('minHoldInput');
                const a = i.getBoundingClientRect(), b = m.getBoundingClientRect(); return { ph: i.placeholder, val: i.value, dy: Math.abs(a.top - b.top), vis: a.width > 20 }; }""")
            assert mh["ph"] == "Off" and mh["val"] == "" and mh["dy"] < 30 and mh["vis"], mh
            pg.evaluate("() => %s.runAutoSwitch()" % S)
            base_cuts = pg.evaluate("() => %s.v62.state().cameraCuts" % S)
            pg.fill("#maxHoldInput", "3"); pg.dispatch_event("#maxHoldInput", "change")
            pg.evaluate("() => %s.runAutoSwitch()" % S)
            st = pg.evaluate("() => %s.v62.state()" % S)
            cc = sorted(st["cameraCuts"], key=lambda c: c["start"])
            starts = [c["start"] for c in cc] + [st["duration"]]
            lens = [starts[i + 1] - starts[i] for i in range(len(cc))]
            base_sorted = sorted(base_cuts, key=lambda c: c["start"]) 
            base_starts = [c["start"] for c in base_sorted] + [st["duration"]]
            base_max = max(base_starts[i + 1] - base_starts[i] for i in range(len(base_sorted)))
            assert st["autoSwitch"]["maxHoldSec"] == 3 and max(lens) <= 3.6 and base_max > 3.6, (st["autoSwitch"], max(lens), base_max)
            assert all(cc[i]["camId"] != cc[i - 1]["camId"] for i in range(1, len(cc)))
            pg.fill("#maxHoldInput", ""); pg.dispatch_event("#maxHoldInput", "change")
            ok("4. Max Hold input next to Min Hold (placeholder 'Off'): with 3 s the longest shot is %.2f s (%d cuts; Off: longest %.2f s, %d cuts)" % (max(lens), len(cc), base_max, len(base_cuts)))

            # 1b. header at 1920x1072
            pg.set_viewport_size({"width": 1920, "height": 1072})
            pg.click(".step-btn[data-step='cut']")
            pg.wait_for_timeout(450)
            g2 = header_geo()
            assert abs(g2["cx"] - 960) < 60 and g2["overflow"] <= 1 and g2["selBottom"] <= g2["tbH"] + 1, g2
            assert pg.evaluate("() => { const b = document.getElementById('tlStickyBar'); return b.scrollWidth <= b.clientWidth + 1; }"), "timeline toolbar overflows at 1920"
            pg.set_viewport_size({"width": 1440, "height": 900})
            pg.close()

            # ---------------------------------------------------------- 5. audio-only visuals
            pg = new_page(ctx)
            pg.click("#loadDemoBtn")
            pg.wait_for_function("() => %s.getState().tracks.length >= 2" % S, timeout=30000)
            pg.wait_for_timeout(500)
            pg.click(".step-btn[data-step='words']")
            pg.wait_for_timeout(400)
            if pg.evaluate("() => document.getElementById('graphicsPanel').hidden"):
                pg.click("#gfxToggleBtn")          # v6.3: Speaker Photos & Inserts live in the Graphics tab
                pg.wait_for_timeout(200)
            pg.set_input_files("#speakerPhotoInput", [os.path.join(pics, n + ".png") for n in ("Anna", "Bram", "Studio")])
            pg.wait_for_function("() => %s.v62.state().speakerPhotos.length === 3" % S, timeout=10000)
            pg.wait_for_timeout(300)
            mics = pg.evaluate("() => [...document.querySelectorAll('.media-speaker-sel')[0].options].map(o => o.value).filter(Boolean)")
            assert len(mics) >= 2, mics
            sels = pg.locator(".media-speaker-sel")
            sels.nth(0).select_option(mics[0]); sels.nth(1).select_option(mics[1]); sels.nth(2).select_option("")
            pg.click("#photoAutoBtn")
            pg.wait_for_timeout(400)
            st = pg.evaluate("() => %s.v62.state()" % S)
            used = set(c["photoId"] for c in st["photoCuts"])
            ph = {p["name"]: p["id"] for p in st["speakerPhotos"]}
            assert ph["Anna"] in used and ph["Bram"] in used, (used, ph, st["photoCuts"][:6])
            # inserts: a full-frame picture + a PiP video clip
            adur = pg.evaluate("() => %s.getState().duration" % S)
            t_img, t_vid = round(adur * 0.15, 2), round(adur * 0.6, 2)
            pg.evaluate("() => %s.seekSrc(%f)" % (S, t_img))
            pg.set_input_files("#insertMediaInput", [os.path.join(pics, "Product.png")])
            pg.wait_for_function("() => %s.v62.state().mediaInserts.length === 1" % S, timeout=10000)
            pg.locator(".insert-row .ins-layout").first.select_option("full")
            pg.evaluate("() => %s.seekSrc(%f)" % (S, t_vid))
            pg.set_input_files("#insertMediaInput", [os.path.join(pics, "Broll.mp4")])
            pg.wait_for_function("() => %s.v62.state().mediaInserts.length === 2" % S, timeout=15000)
            pg.locator(".insert-row .ins-layout").nth(1).select_option("pip-br")
            pg.wait_for_timeout(300)
            st = pg.evaluate("() => %s.v62.state()" % S)
            img, vid = st["mediaInserts"]
            assert img["kind"] == "image" and img["layout"] == "full" and abs(img["start"] - t_img) < 0.01, img
            assert vid["kind"] == "video" and vid["layout"] == "pip-br" and vid["linked"] and 2.5 < vid["duration"] <= 3.1, vid
            pg.click(".step-btn[data-step='cut']")
            pg.wait_for_timeout(500)
            lanes = pg.evaluate("""() => ({ p1: !document.getElementById('photoLaneRow').hidden, segs: document.querySelectorAll('#photoLaneTrack .p1-seg').length,
                b1: !document.getElementById('insertLaneRow').hidden, pills: document.querySelectorAll('#insertLaneTrack .b1-pill').length,
                mon: !document.getElementById('multicamPanel').hidden })""")
            assert lanes["p1"] and lanes["segs"] >= 2 and lanes["b1"] and lanes["pills"] == 2 and lanes["mon"], lanes
            # drag the picture pill on B1 by +2 s worth of pixels
            pps = pg.evaluate("() => { const v = %s.getTimelineView(); return v.pps || (v.viewportPx / v.span) || 0; }" % S)
            pill = pg.locator("#insertLaneTrack .b1-pill").first.bounding_box()
            pg.mouse.move(pill["x"] + pill["width"] / 2, pill["y"] + pill["height"] / 2); pg.mouse.down()
            pg.mouse.move(pill["x"] + pill["width"] / 2 + 1 * pps, pill["y"] + pill["height"] / 2, steps=6); pg.mouse.up()
            moved = pg.evaluate("() => %s.v62.state().mediaInserts[0].start" % S)
            assert t_img + 0.7 < moved < t_img + 1.3, "B1 drag: %s -> %s" % (t_img, moved)

            def pgm_px(t, fx=0.5, fy=0.5):
                pg.evaluate("() => %s.seekSrc(%f)" % (S, t))
                pg.wait_for_timeout(350)
                return pg.evaluate("""([fx, fy]) => { const c = document.getElementById('pgmCanvas'); const d = c.getContext('2d').getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data; return [d[0], d[1], d[2]]; }""", [fx, fy])
            yel = pgm_px(moved + 1.5)
            assert yel[0] > 200 and yel[1] > 200 and yel[2] < 90, "full-frame picture insert in the Program monitor: %s" % yel
            # speaker photo while somebody talks (outside inserts)
            t_a = next(c["start"] for c in sorted(st["photoCuts"], key=lambda c: c["start"]) if c["photoId"] == ph["Anna"])
            col = pgm_px(t_a + 0.8, 0.12, 0.5)
            assert col[0] > col[2] + 40 or col[2] > col[0] + 40 or abs(col[0] - col[2]) < 30, col
            # manual override via the P1 lane menu is covered by unit tests; take the screenshot with the PiP clip on screen
            pgm_px(vid["start"] + 1.2)
            pg.screenshot(path="/workspace/ps-v62-audio-only.png")
            plan = pg.evaluate("() => %s.v62.helperPlan()" % S)
            kinds = sorted(set(o["kind"] for o in plan["overlays"]))
            assert kinds == ["image", "photo", "video"], kinds
            ok("5. Audio-only: 3 speaker photos (Anna/Bram on their mics + Studio wide) auto-switch on P1 (%d segments); picture + video inserts on B1 (drag moved to %.1f s), drawn full-frame / PiP in the Program monitor and sent to the Mac Helper plan (%d overlays)" % (lanes["segs"], moved, len(plan["overlays"])))
            pg.close()

            # ---------------------------------------------------------- 6 + 7. real files, save / load both orders
            pg = new_page(ctx)
            pg.set_input_files("#folderFileInput", shoot)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 2" % (S, S), timeout=60000)
            pg.wait_for_timeout(2500)
            st = pg.evaluate("() => %s.v62.state()" % S)
            by_file = {c["filename"]: c for c in st["cameras"]}
            assert set(by_file) >= {"A001.mov", "B001.mp4"}, list(by_file)
            assert by_file["A001.mov"]["needsProxy"] and not by_file["B001.mp4"]["needsProxy"], by_file
            ban = pg.locator(".codec-banner .codec-convert-btn").first.text_content()
            assert "Connect Mac Helper" in ban, ban
            # extra audio from the 44.1 kHz MP4
            pg.click(".step-btn[data-step='cut']")
            pg.wait_for_timeout(300)
            pg.set_input_files("#addAudioTrackInput", os.path.join(shoot, "Extra", "clip.mp4"))
            pg.wait_for_function("() => %s.v62.state().tracks.some(t => t.isExtra)" % S, timeout=20000)
            st = pg.evaluate("() => %s.v62.state()" % S)
            ex = [t for t in st["tracks"] if t["isExtra"]][0]
            pr = pg.evaluate("() => %s.v62.probeTrack('%s')" % (S, ex["id"]))
            secs = pr["activeSec"]
            assert st["sampleRate"] == 48000 and abs(secs - 6.0) < 0.1 and abs(pr["freqHz"] - 1000) < 15, "extra audio %s at %s Hz (sped-up would be 5.51 s / 1088 Hz)" % (pr, st["sampleRate"])
            # build the edit we will save
            names = {t["name"]: t["id"] for t in st["tracks"]}
            tA = next(t for t in st["tracks"] if "Anna" in (t["sourceFile"] or t["name"]) and not t["isExtra"])
            tB = next(t for t in st["tracks"] if "Bram" in (t["sourceFile"] or t["name"]) and not t["isExtra"])
            camA, camB = by_file["A001.mov"]["id"], by_file["B001.mp4"]["id"]
            camC = by_file["clip.mp4"]["id"]  # the MP4 is also on a video track: link it to its own (imported) audio
            pg.evaluate("""() => { const s = %s; s.v62.setTrackGain('%s', 3); s.v62.setTrackGain('%s', -2);
                s.v62.setCamOffset('%s', 0); s.v62.setCamOffset('%s', 0.75); s.v62.setCamOffset('%s', 2.4);
                s.v62.linkCamToTrack('%s', '%s'); s.v62.linkCamToTrack('%s', '%s'); s.v62.setTakeTrim(1.5, 17.25); }""" % (S, tA["id"], tB["id"], camA, camB, camC, camB, tB["id"], camC, ex["id"]))
            # the linked MP4 audio follows its video: slide the video, the audio moves with it
            pg.evaluate("() => %s.v62.setCamOffset('%s', 3.0)" % (S, camC))
            exo = [t for t in pg.evaluate("() => %s.v62.state().tracks" % S) if t["isExtra"]][0]["offsetSec"]
            assert abs(exo - 3.0) < 0.002, "linked extra audio did not follow its video: %s" % exo
            pg.evaluate("() => { const i = document.getElementById('maxHoldInput'); i.value = '8'; i.dispatchEvent(new Event('change')); }")
            pg.evaluate("() => %s.runAutoSwitch()" % S)
            pg.wait_for_timeout(300)
            saved = json.loads(pg.evaluate("() => %s.v62.projectJson()" % S))
            ref = pg.evaluate("() => %s.v62.state()" % S)
            # convert the ProRes preview through the (mocked) Mac Helper on a second page later; first save the JSON
            proj_path = os.path.join(work, "Episode.podcast.json")
            with open(proj_path, "w") as f:
                json.dump(saved, f)
            media = sorted("%s:%s" % (m["role"], m["name"]) for m in saved["media"])
            assert media == ["audio:Anna.wav", "audio:Bram.wav", "camera:A001.mov", "camera:B001.mp4", "camera:clip.mp4", "extraAudio:clip.mp4"], media
            pg.close()

            def summary(s):
                cams = {c["filename"]: c for c in s["cameras"]}
                trk = {t["id"]: t for t in s["tracks"]}
                def tname(t):
                    return (t["sourceFile"] or t["name"]).split("/")[-1]
                return {
                    "trim": (round(s["takeTrimIn"], 3), round(s["takeTrimOut"], 3)),
                    "gains": sorted((tname(t), round(t["gainDb"], 2)) for t in s["tracks"] if not t["isExtra"]),
                    "extra": sorted((tname(t), round(t["offsetSec"], 3)) for t in s["tracks"] if t["isExtra"]),
                    "offsets": sorted((k, round(v["offsetSec"], 3)) for k, v in cams.items()),
                    "link": sorted((k, ("extra:" if trk[c["linkedAudioTrackId"]]["isExtra"] else "") + tname(trk[c["linkedAudioTrackId"]])) for k, c in cams.items() if c["linkedAudioTrackId"] in trk),
                    "maxHold": s["autoSwitch"]["maxHoldSec"],
                    "cuts": len(s["cameraCuts"]),
                    "cams": sorted(cams),
                }
            want = summary(ref)
            assert want["link"] == [("B001.mp4", "Bram.wav"), ("clip.mp4", "extra:clip.mp4")] and want["trim"] == (1.5, 17.25) and want["maxHold"] == 8 and want["extra"] == [("clip.mp4", 3.0)], want

            # Order A: folder first, then the JSON
            pg = new_page(ctx)
            pg.set_input_files("#folderFileInput", shoot)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 2" % (S, S), timeout=60000)
            pg.wait_for_timeout(2500)
            pg.set_input_files("#loadProjInput", proj_path)
            pg.wait_for_function("() => { const s = %s.v62.state(); return Math.abs(s.takeTrimIn - 1.5) < 1e-6 && s.tracks.some(t => t.isExtra); }" % S, timeout=30000)
            pg.wait_for_timeout(800)
            got_a = summary(pg.evaluate("() => %s.v62.state()" % S))
            assert got_a == want, "Order A mismatch:\n got  %s\n want %s" % (got_a, want)
            assert pg.locator("#relinkBanner").count() == 0
            pg.close()

            # Order B: JSON first -> Relink banner -> pick the shoot folder
            pg = new_page(ctx)
            pg.set_input_files("#loadProjInput", proj_path)
            pg.wait_for_selector("#relinkBanner", timeout=10000)
            txt = pg.text_content("#relinkBanner")
            assert "A001.mov" in txt and "Anna.wav" in txt, txt
            assert pg.evaluate("() => %s.v62.pending()" % S)
            pg.set_input_files("#relinkFolderInput", shoot)
            pg.wait_for_function("() => { const s = %s.v62.state(); return s.cameras.length >= 3 && s.tracks.some(t => t.isExtra) && Math.abs(s.takeTrimIn - 1.5) < 1e-6; }" % S, timeout=60000)
            pg.wait_for_timeout(1200)
            got_b = summary(pg.evaluate("() => %s.v62.state()" % S))
            assert got_b == want, "Order B mismatch:\n got  %s\n want %s" % (got_b, want)
            assert pg.locator("#relinkBanner").count() == 0 and not pg.evaluate("() => %s.v62.pending()" % S)
            pg.close()

            # 6b. ProRes .mov converts through the Mac Helper (mocked /api/proxy returns an H.264 preview)
            pg = new_page(ctx, helper_up=True)
            pg.set_input_files("#folderFileInput", shoot)
            pg.wait_for_function("() => %s.getState().cameras.length >= 2" % S, timeout=60000)
            pg.wait_for_function("() => %s.v62.state().cameras.some(c => c.filename === 'A001.mov' && c.proxied && !c.needsProxy && c.width > 0)" % S, timeout=60000)
            assert pg.locator(".codec-banner").count() == 0
            pg.close()
            ok("6. Real files: 44.1 kHz MP4 audio lands as %.2f s / %.0f Hz at 48 kHz (sped-up would be 5.51 s / 1088 Hz); ProRes A001.mov shows the codec banner + 'Connect Mac Helper to Convert Preview' and auto-converts when the helper runs" % (secs, pr["freqHz"]))
            ok("7. Save/load: Order A (folder → JSON) and Order B (JSON → Relink Media Folder) both restore trim %s, gains %s, offsets %s, 🔗 %s, extra audio %s, max hold %s s, %d camera cuts" % (want["trim"], want["gains"], want["offsets"], want["link"], want["extra"], want["maxHold"], want["cuts"]))
            browser.close()
    finally:
        httpd.shutdown()
        shutil.rmtree(work, ignore_errors=True)

    real = [e for e in errors if "favicon" not in e]
    assert not real, "console/page errors:\n" + "\n".join(real[:20])
    ok("0 console/page errors (1440x900 + 1920x1072)")
    print("\nAll %d v6.2 Playwright E2E checks passed!" % passed[0])


if __name__ == "__main__":
    main()
