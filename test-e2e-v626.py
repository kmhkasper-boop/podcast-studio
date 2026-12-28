#!/usr/bin/env python3
"""Playwright E2E for Podcast Studio v6.2.6 — DaVinci Resolve: A/V sync (timeline = camera rate), native Multicam
FCPXML, OTIO plain paths, timeline-aligned .srt, per-camera .cube grades.
  1. Folder import: 2 mono mic WAVs + 3 cameras @25p (two with embedded timecode); render fps stays the default 24.
  2. Take trim 1 s -> 11 s, a grade on one camera, one caption.
  3. Export .fcpxml (Multicam on by default): 25p sequence (not 24p -> no Resolve conform drift), <multicam> with 3
     angles + <mc-clip>s, video-only camera assets, 10 s program, DTD-valid when the FCPXML 1.10 DTD is available;
     companion "- Resolve subtitles.srt" from 01:00:00:00 and "<file> - Cam N grade.cube" (33^3, byte-identical
     to grade.js) for the graded camera only.
  4. .otio: plain absolute target_url paths (no %20 / file://), 25 fps, parses with OpenTimelineIO.
  5. Flat FCPXML when Multicam is unticked; forcing 24 fps reports the 3 conformed cameras. 6. 0 console errors.
Synthetic fixtures only (ffmpeg lavfi), never real footage.
"""
import importlib.util, json, os, re, subprocess, sys, tempfile
import xml.dom.minidom
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("e2e625", os.path.join(ROOT, "test-e2e-v625.py"))
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)
DTD = os.environ.get("FCPXML_DTD", "")


def dtd_valid(xml_text):
    if not (DTD and os.path.exists(DTD)):
        return None
    from lxml import etree
    d = etree.DTD(open(DTD))
    ok = d.validate(etree.fromstring(xml_text.encode()))
    assert ok, [str(e) for e in d.error_log][:3]
    return True


def main():
    httpd, port = E.start_server()
    url = "http://127.0.0.1:%d/index.html" % port
    work = tempfile.mkdtemp(prefix="ps-v626-")
    shoot = E.make_fixture(work)
    errors, passed = [], [0]
    S = "window.__podcastStudio"

    def ok(msg):
        passed[0] += 1
        print("  ok   " + msg, flush=True)

    def helper(route):
        req = route.request
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=E.CORS)
        if req.url.endswith("/api/health"):
            return route.fulfill(status=200, headers=E.CORS, content_type="application/json",
                                 body=json.dumps({"ok": True, "version": "4.3.5", "sttBackends": [], "capabilities": {"locate_media": True}}))
        if req.url.endswith("/api/locate-media"):
            files = json.loads(req.post_data or "{}").get("files", [])
            found = {f["key"]: "/Volumes/T7 Shield/Shoot/" + ("Audio/" if f["key"].startswith("aud_") else "Video/") + f["name"] for f in files}
            return route.fulfill(status=200, headers=E.CORS, content_type="application/json", body=json.dumps({"ok": True, "found": found}))
        return route.fulfill(status=404, headers=E.CORS, body="{}")

    downloads = []

    def on_dl(d):
        p = os.path.join(work, "dl-%d-%s" % (len(downloads), d.suggested_filename))
        d.save_as(p)
        downloads.append((d.suggested_filename, p))

    def export(js, expect_n):
        start = len(downloads)
        res = pg.evaluate(js)
        pg.wait_for_timeout(300)
        for _ in range(60):
            if len(downloads) - start >= expect_n:
                break
            pg.wait_for_timeout(250)
        pg.wait_for_timeout(600)
        return res, downloads[start:]

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: errors.append("pageerror: %s" % e))
            pg.on("console", lambda m: errors.append("console.error: %s" % m.text) if m.type == "error" else None)
            pg.on("download", on_dl)
            pg.route("http://127.0.0.1:8789/**", helper)
            pg.route("http://localhost:8789/**", helper)
            pg.goto(url)
            pg.wait_for_function("() => !!%s" % S, timeout=30000)
            assert pg.locator("#verPill").text_content().strip() in ("v6.2.6", "v6.3"), pg.locator("#verPill").text_content()
            pg.evaluate("() => localStorage.setItem('podcast_studio_helper_token', 'e2e-token')")
            pg.evaluate("() => %s.checkHelperHealth(true)" % S)
            pg.wait_for_timeout(400)
            pg.set_input_files("#folderFileInput", shoot)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 3" % (S, S), timeout=90000)
            pg.wait_for_timeout(2000)
            cams = pg.evaluate("() => %s.v62.state().cameras" % S)
            cam1 = next(c for c in cams if c["filename"] == "MVI_0001.MP4")
            ok("1. folder import: 2 mic WAVs + 3 cameras @25p (render fps default 24)")

            pg.evaluate("() => %s.v62.setTakeTrim(1, 11)" % S)
            assert pg.evaluate("(id) => %s.v626.setCamGrade(id, { exposure: 0.3, contrast: 10, saturation: 8, temperature: 5 })" % S, cam1["id"])
            pg.evaluate("() => %s.v621.setCustomCues([{ id: 'c1', start: 2, end: 3.5, text: 'Hallo daar' }])" % S)
            pg.wait_for_timeout(300)
            ok("2. take trim 1 s -> 11 s, grade on %s, one caption" % cam1["id"])

            _, got = export("() => %s.exportResolveFcpxml()" % S, 3)
            names = [n for n, _ in got]
            fx = next(pth for n, pth in got if n.endswith("(Multicam).fcpxml"))
            srt = next(pth for n, pth in got if n.endswith("- Resolve subtitles.srt"))
            cubes = [(n, pth) for n, pth in got if n.endswith(".cube")]
            assert len(cubes) == 1 and cubes[0][0] == "MVI_0001 - Cam %s grade.cube" % cam1["id"].split("_")[1], names
            x = open(fx).read()
            xml.dom.minidom.parseString(x.encode())
            assert 'name="FFVideoFormat1080p25" frameDuration="1/25s"' in x or re.search(r'<format id="r1" name="FFVideoFormat\d+p25" frameDuration="1/25s"', x), x[:600]
            assert x.count("<mc-angle ") == 3 and "<multicam format=\"r1\" tcStart=\"0s\" tcFormat=\"NDF\">" in x
            assert x.count("<mc-clip ") >= 1 and 'srcEnable="video"/>' in x
            assert 'hasAudio="1"' in x and all('hasAudio="0"' in a for a in re.findall(r'<asset [^>]*hasVideo="1"[^>]*>', x))
            assert 'duration="10s" audioLayout' in x, "program = take 1..11 s"
            assert re.search(r'lane="-1" offset="0s"[^>]*start="1s"', x), "mic starts at the take In point"
            v = dtd_valid(x)
            meta = pg.evaluate("() => %s.lastResolveExport" % S)
            assert meta["rate"] == "25/1" and meta["multicam"] and meta["mixedRates"] == [], meta
            s = open(srt).read()
            assert s.startswith("1\n01:00:0") and "Hallo daar" in s, s
            cube = open(cubes[0][1]).read()
            exp = pg.evaluate("""(id) => { const G = window.PodcastGrade, st = %s.getState(); const cam = %s.v62.state().cameras.find(c => c.id === id);
                const g = Object.assign(G.defaultGrade(), cam.grade); const pid = G.resolveProfile(g.profile || 'auto', null);
                return G.toCube(G.buildLut3D(G.compileGrade(g, pid, 'file'), 33), 33, 'x'); }""" % (S, S), cam1["id"])
            strip = lambda t: [l for l in t.splitlines() if l and l[0] in "-0123456789"]
            assert "LUT_3D_SIZE 33" in cube and len(strip(cube)) == 33 ** 3 and strip(cube) == strip(exp)
            ok("3. .fcpxml Multicam: 25p sequence, 3 angles + %d mc-clips, video-only cameras, 10 s program%s; .srt from 01:00:00:00; %s (33^3, = grade.js)"
               % (x.count("<mc-clip "), ", FCPXML 1.10 DTD-valid" if v else "", cubes[0][0]))

            o, _ = export("() => %s.exportResolveOtio()" % S, 1)
            oj = json.loads(o)
            assert "%20" not in o and "file://" not in o
            urls = [c["media_reference"]["target_url"] for t in oj["tracks"]["children"] for c in t["children"] if c["OTIO_SCHEMA"] == "Clip.1"]
            assert "/Volumes/T7 Shield/Shoot/Audio/Track1-Mic 1.wav" in urls and "/Volumes/T7 Shield/Shoot/Video/MVI_0001.MP4" in urls, urls
            assert oj["global_start_time"]["rate"] == 25
            py = E.find_python_with_otio()
            if py:
                fp = os.path.join(work, "x.otio"); open(fp, "w").write(o)
                out = subprocess.check_output([py, "-c", "import sys, opentimelineio as otio; t = otio.adapters.read_from_file(sys.argv[1]); print(t.duration().rate, t.duration().value)", fp]).decode().split()
                assert float(out[0]) == 25 and float(out[1]) == 250, out
            ok("4. .otio: plain absolute paths (cameras + mic WAVs), 25 fps, 250 frames%s" % (", parses with OpenTimelineIO" if py else ""))

            pg.evaluate("() => { document.getElementById('resolveMulticamChk').checked = false; }")
            _, got2 = export("() => %s.exportResolveFcpxml()" % S, 1)
            flat = next(pth for n, pth in got2 if n.endswith(".fcpxml") and "(Multicam)" not in n)
            fl = open(flat).read()
            assert "<mc-clip" not in fl and 'lane="1"' in fl
            dtd_valid(fl)
            pg.evaluate("() => { const s = document.getElementById('resolveFpsSel'); s.value = '24'; s.dispatchEvent(new Event('change')); }")
            _, got3 = export("() => %s.exportResolveFcpxml()" % S, 1)
            meta = pg.evaluate("() => %s.lastResolveExport" % S)
            assert meta["rate"] == "24/1" and len(meta["mixedRates"]) == 3, meta
            assert "24 fps" in pg.evaluate("() => %s.v626.captionNote()" % S)
            ok("5. flat .fcpxml when Multicam is unticked; forced 24 fps reports the 3 cameras Resolve would conform")
            pg.close()
            browser.close()
    finally:
        httpd.shutdown()
    assert not errors, errors
    ok("6. 0 console/page errors")
    print("%d/6 v6.2.6 E2E checks passed" % passed[0])


if __name__ == "__main__":
    main()
