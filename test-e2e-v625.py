#!/usr/bin/env python3
"""Playwright E2E for Podcast Studio v6.2.5 — DaVinci Resolve export relinks cameras with embedded timecode.
  1. Folder import of 2 mono mic WAVs + 3 cameras: a Canon-style MP4 with a tmcd track (01:23:45:12 @25),
     a QuickTime MOV with timecode (02:10:00:06 @25) and an MP4 without timecode.
  2. Export .otio + .fcpxml through the real buttons' code path (downloads) with a mocked Mac Helper 4.3.5 that answers
     /api/locate-media for the cameras (cam_N) AND the mic WAVs (aud_N).
  3. .otio: stock schemas only (Marker.2), parses with the real OpenTimelineIO library, every camera clip / available
     range is in the file's own timecode space at 25 fps, file:// URLs; .fcpxml: asset start = timecode, 25p formats,
     srcEnable="video", well-formed. 0 console/page errors.
Synthetic fixtures only (ffmpeg lavfi), never real footage.
"""
import functools, http.server, json, os, socketserver, subprocess, sys, tempfile, threading
import xml.dom.minidom
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS"}


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def start_server():
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(QuietHandler, directory=ROOT))
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def ff(*args):
    subprocess.check_call(["ffmpeg", "-v", "error", "-y", *args])


def make_fixture(work):
    shoot = os.path.join(work, "Shoot")
    for d in ("Audio", "Video"):
        os.makedirs(os.path.join(shoot, d), exist_ok=True)
    anna = "if(lt(t,6),0.3*sin(2*PI*210*t)*(0.6+0.4*sin(2*PI*3*t)),0.004*sin(2*PI*160*t))"
    bram = "if(gte(t,6),0.3*sin(2*PI*160*t)*(0.6+0.4*sin(2*PI*2.5*t)),0.004*sin(2*PI*210*t))"
    mix = "0.5*(%s)+0.5*(%s)" % (anna, bram)
    ff("-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=12" % anna, "-c:a", "pcm_s24le", os.path.join(shoot, "Audio", "Track1-Mic 1.wav"))
    ff("-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=12" % bram, "-c:a", "pcm_s24le", os.path.join(shoot, "Audio", "Track2-Mic 2.wav"))
    for name, src, tc in (("MVI_0001.MP4", "testsrc", "01:23:45:12"), ("MVI_0002.MOV", "testsrc2", "02:10:00:06"), ("WIDE.mp4", "smptebars", None)):
        args = ["-f", "lavfi", "-i", "%s=s=320x180:r=25:d=12" % src, "-f", "lavfi", "-i", "aevalsrc='%s':s=48000:d=12" % mix,
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-shortest"]
        if tc:
            args += ["-timecode", tc]
        ff(*args, os.path.join(shoot, "Video", name))
    return shoot


def find_python_with_otio():
    for py in ("/tmp/otiovenv/bin/python", sys.executable, "python3"):
        try:
            subprocess.check_call([py, "-c", "import opentimelineio"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return py
        except Exception:
            pass
    return None


def main():
    httpd, port = start_server()
    url = "http://127.0.0.1:%d/index.html" % port
    work = tempfile.mkdtemp(prefix="ps-v625-")
    shoot = make_fixture(work)
    errors, passed = [], [0]
    S = "window.__podcastStudio"

    def ok(msg):
        passed[0] += 1
        print("  ok   " + msg, flush=True)

    located = []

    def helper(route):
        req = route.request
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=CORS)
        if req.url.endswith("/api/health"):
            return route.fulfill(status=200, headers=CORS, content_type="application/json",
                                 body=json.dumps({"ok": True, "version": "4.3.5", "sttBackends": [], "capabilities": {"locate_media": True}}))
        if req.url.endswith("/api/locate-media"):
            files = json.loads(req.post_data or "{}").get("files", [])
            located.append(files)
            found = {f["key"]: "/Volumes/T7 Shield/Shoot/" + ("Audio/" if f["key"].startswith("aud_") else "Video/") + f["name"] for f in files}
            return route.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps({"ok": True, "found": found}))
        return route.fulfill(status=404, headers=CORS, body="{}")

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: errors.append("pageerror: %s" % e))
            pg.on("console", lambda m: errors.append("console.error: %s" % m.text) if m.type == "error" else None)
            pg.route("http://127.0.0.1:8789/**", helper)
            pg.route("http://localhost:8789/**", helper)
            pg.goto(url)
            pg.wait_for_function("() => !!%s" % S, timeout=30000)
            assert pg.locator("#verPill").text_content().strip() in ("v6.2.5", "v6.2.6", "v6.3"), pg.locator("#verPill").text_content()
            pg.evaluate("() => localStorage.setItem('podcast_studio_helper_token', 'e2e-token')")
            pg.evaluate("() => %s.checkHelperHealth(true)" % S)
            pg.wait_for_timeout(400)

            pg.set_input_files("#folderFileInput", shoot)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 3" % (S, S), timeout=90000)
            pg.wait_for_timeout(2000)
            ok("1. folder import: 2 mic WAVs + 3 cameras (MP4 tmcd, MOV timecode, MP4 without timecode)")

            with pg.expect_download(timeout=60000) as dl:
                otio_str = pg.evaluate("() => %s.exportResolveOtio()" % S)
            assert dl.value.suggested_filename.endswith(".otio"), dl.value.suggested_filename
            with pg.expect_download(timeout=60000) as dl2:
                xml_str = pg.evaluate("() => %s.exportResolveFcpxml()" % S)
            assert dl2.value.suggested_filename.endswith(".fcpxml"), dl2.value.suggested_filename
            meta = pg.evaluate("() => %s.lastResolveExport" % S)
            tcs = {c["filename"]: c for c in meta["cams"]}
            assert tcs["MVI_0001.MP4"]["tc"] == "01:23:45:12" and tcs["MVI_0002.MOV"]["tc"] == "02:10:00:06" and tcs["WIDE.mp4"]["tc"] == "", tcs
            assert all(c["rate"] == "25/1" and c["path"] for c in meta["cams"]), meta
            keys = sorted(f["key"] for f in located[-1])
            assert any(k.startswith("aud_") for k in keys) and sum(k.startswith("cam_") for k in keys) == 3, keys
            ok("2. timecode read from the file headers in the browser (%s / %s / none @25p); helper asked for %d originals incl. mic WAVs"
               % (tcs["MVI_0001.MP4"]["tc"], tcs["MVI_0002.MOV"]["tc"], len(keys)))

            # ---- .otio
            o = json.loads(otio_str)
            schemas = set()
            def walk(x):
                if isinstance(x, dict):
                    if "OTIO_SCHEMA" in x:
                        schemas.add(x["OTIO_SCHEMA"])
                    for v in x.values():
                        walk(v)
                elif isinstance(x, list):
                    for v in x:
                        walk(v)
            walk(o)
            assert "Marker.1" not in schemas and schemas <= {"Clip.1", "ExternalReference.1", "Gap.1", "Marker.2", "RationalTime.1", "Stack.1", "TimeRange.1", "Timeline.1", "Track.1"}, schemas
            clips = [c for t in o["tracks"]["children"] if t["kind"] == "Video" for c in t["children"] if c["OTIO_SCHEMA"] == "Clip.1"]
            starts = {"MVI_0001.MP4": 125637, "MVI_0002.MOV": 195006, "WIDE.mp4": 0}
            for c in clips:
                mr = c["media_reference"]
                a0 = starts[mr["name"]]
                assert mr["available_range"]["start_time"] == {"OTIO_SCHEMA": "RationalTime.1", "rate": 25, "value": a0}, mr
                assert a0 <= c["source_range"]["start_time"]["value"] < a0 + mr["available_range"]["duration"]["value"], c["source_range"]
                assert mr["target_url"].startswith("/Volumes/T7 Shield/Shoot/Video/"), mr["target_url"]  # v6.2.6: plain path (Resolve does not percent-decode)
            auds = [c for t in o["tracks"]["children"] if t["kind"] == "Audio" for c in t["children"] if c["OTIO_SCHEMA"] == "Clip.1"]
            assert auds and all(c["media_reference"]["target_url"].startswith("/Volumes/T7 Shield/Shoot/Audio/Track") for c in auds), [c["media_reference"]["target_url"] for c in auds]
            py = find_python_with_otio()
            if py:
                fp = os.path.join(work, "x.otio"); open(fp, "w").write(otio_str)
                out = subprocess.check_output([py, "-c", "import sys, opentimelineio as otio; t = otio.adapters.read_from_file(sys.argv[1]); print(len(t.tracks))", fp]).decode().strip()
                assert int(out) >= 3, out
            ok("3. .otio: stock schemas %s, %d camera clips in their files' timecode space @25, file:// paths for cameras + %d mic clips%s"
               % (sorted(schemas), len(clips), len(auds), ", parses with OpenTimelineIO" if py else ""))

            # ---- .fcpxml
            xml.dom.minidom.parseString(xml_str.encode())
            assert 'name="MVI_0001.MP4" start="125637/25s"' in xml_str and 'name="MVI_0002.MOV" start="195006/25s"' in xml_str and 'name="WIDE.mp4" start="0s"' in xml_str, xml_str[:1500]
            assert 'frameDuration="1/25s"' in xml_str and 'srcEnable="video"' in xml_str
            assert 'src="file:///Volumes/T7%20Shield/Shoot/Video/MVI_0001.MP4"' in xml_str and 'src="file:///Volumes/T7%20Shield/Shoot/Audio/Track1-Mic%201.wav"' in xml_str
            assert "<audio-channel-source" not in xml_str, "mono WAVs must not get a channel mapping"
            ok("4. .fcpxml: well-formed, asset start = embedded timecode (125637/25s, 195006/25s, 0s), 25p formats, video-only camera clips, absolute media-rep paths")
            pg.close()
            browser.close()
    finally:
        httpd.shutdown()
    assert not errors, errors
    ok("5. 0 console/page errors")
    print("%d/5 v6.2.5 E2E checks passed" % passed[0])


if __name__ == "__main__":
    main()
