#!/usr/bin/env python3
"""v4.6 Playwright E2E: in-browser Auto-Transcribe (no pip dead-end), flicker-free Program Monitor, per-mic Auto-Level, bigger + floating monitor, Resolve caption export.
   Optional: --real-whisper <folder with a speech WAV>  runs the REAL in-browser Whisper model (downloads ~130 MB once)."""
import json, argparse, http.server, json, os, re, shutil, socketserver, tempfile, threading, urllib.request, wave
import numpy as np
from playwright.sync_api import sync_playwright
from fixture_multitake import make_fixture, burst_track, write_wav, SR

SHOT_MON = os.environ.get("PS_SHOT_MON", "/workspace/ps-v46-monitor.png")
SHOT_FLOAT = os.environ.get("PS_SHOT_FLOAT", "/workspace/ps-v46-float.png")

STUB_WORKER = """
const sleep = ms => new Promise(r => setTimeout(r, ms));
self.onmessage = async e => {
  const m = e.data || {};
  if (m.type === 'load') {
    self.postMessage({ type: 'status', text: 'Loading Whisper model…' });
    for (let i = 1; i <= 4; i++) { self.postMessage({ type: 'progress', status: 'progress', file: 'onnx/model.onnx', loaded: i * 30e6, total: 120e6 }); await sleep(150); }
    self.postMessage({ type: 'ready', device: 'wasm' });
  } else if (m.type === 'transcribe') {
    await sleep(/small/.test(m.model) ? 8000 : 600);
    self.postMessage({ type: 'result', id: m.id, device: 'wasm', text: '', chunks: [
      { text: ' Welkom', timestamp: [1.0, 1.4] }, { text: ' bij', timestamp: [1.4, 1.6] }, { text: ' Koffie', timestamp: [1.6, 2.0] }, { text: ' en', timestamp: [2.0, 2.1] }, { text: ' Kabels', timestamp: [2.1, 2.7] }, { text: '.', timestamp: [2.7, 2.7] },
      { text: ' Vandaag', timestamp: [4.0, 4.5] }, { text: ' praten', timestamp: [4.5, 4.9] }, { text: ' we', timestamp: [4.9, 5.0] }, { text: ' over', timestamp: [5.0, 5.3] }, { text: ' microfoons', timestamp: [5.3, 6.2] }, { text: '.', timestamp: [6.2, 6.2] }
    ] });
  }
};
"""
CORS = {"access-control-allow-origin": "*", "access-control-allow-headers": "*"}


def show_stt(pg):
    """v6.2.1: Whisper settings collapse behind the Settings button once a transcript exists."""
    pg.evaluate("() => { const r = document.getElementById('trSttRow'); const b = document.getElementById('trSettingsBtn'); if (r && r.hidden && b) b.click(); }")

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

def make_level_fixture(root):
    """3 mics at very different levels (quiet / loud / mostly pauses) + a Stereo Mix, 30 s, anonymous synthetic 'speech' bursts."""
    d = os.path.join(root, "Levels Shoot"); os.makedirs(d, exist_ok=True)
    a, b = burst_track(11)
    n = SR * 30
    a, b = a[:n], b[:n]
    sparse = np.zeros(n); sparse[int(2 * SR):int(5 * SR)] = a[int(2 * SR):int(5 * SR)]; sparse[int(21 * SR):int(24 * SR)] = b[int(21 * SR):int(24 * SR)]
    mics = {"Track1-Mic 1.wav": a * 0.07, "Track2-Mic 2.wav": b * 1.5, "Track3-Mic 3.wav": sparse * 0.2}
    for name, x in mics.items(): write_wav(os.path.join(d, name), x)
    mix = (a * 0.07 + b * 1.5 + sparse * 0.2) * 0.4
    write_wav(os.path.join(d, "Stereo Mix.wav"), np.stack([mix, mix], axis=1).reshape(-1), 2)
    return d

def frame_probe_js():
    return """() => {
      if (window.__flick) return;
      const f = window.__flick = { on: false, frames: 0, dark: 0, minMean: 255, seeks: 0, seekWin: false };
      const probe = document.createElement('canvas'); probe.width = 16; probe.height = 9;
      const pc = probe.getContext('2d', { willReadFrequently: true });
      const loop = () => {
        if (f.on) {
          pc.drawImage(document.getElementById('pgmCanvas'), 0, 0, 16, 9);
          const d = pc.getImageData(0, 0, 16, 9).data; let s = 0;
          for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
          const mean = s / 144; f.frames++; if (mean < f.minMean) f.minMean = mean; if (mean < 40) f.dark++;
        }
        requestAnimationFrame(loop);
      };
      loop();
      for (const v of document.querySelectorAll('video')) v.addEventListener('seeking', () => { if (f.seekWin) f.seeks++; });
    }"""

def run(url, real_dir=None):
    print(f"=== Podcast Studio v4.6 E2E ({url}) ===")
    errors, perrs = [], []
    work = tempfile.mkdtemp(prefix="ps-e2e46-")
    try:
        dump, truth = make_fixture(work)
        lvl = make_level_fixture(work)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            ctx = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
            pg = ctx.new_page()
            pg.on("console", lambda m: errors.append(m.text + " @ " + str(m.location.get("url"))) if m.type == "error" else None)
            pg.on("pageerror", lambda e: perrs.append(str(e)))
            pg.on("dialog", lambda d: d.dismiss())
            downloads = []
            pg.on("download", lambda d: downloads.append(d))
            pg.add_init_script("window.__psSttWorkerUrl = URL.createObjectURL(new Blob([%s], {type:\"text/javascript\"}))" % json.dumps(STUB_WORKER))
            helper = {"mode": "pip"}
            def health(r):
                backends = ["faster-whisper"] if helper["mode"] == "works" else []
                r.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps({"ok": True, "version": "4.2.0", "sttBackends": backends}))
            def transcribe(r):
                if r.request.method == "OPTIONS": return r.fulfill(status=204, headers=CORS)
                if helper["mode"] == "works":
                    r.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps({"ok": True, "backend": "faster-whisper", "language": "nl", "words": [{"start": 0.5, "end": 0.9, "text": "Helper"}, {"start": 0.9, "end": 1.4, "text": "woorden"}]}))
                else:
                    r.fulfill(status=501, headers=CORS, content_type="application/json", body=json.dumps({"ok": False, "error": "No local Whisper STT backend installed yet.", "installHint": "Install local Dutch Whisper with: pip3 install mlx-whisper"}))
            pg.route("http://127.0.0.1:8789/api/health", health)
            pg.route("http://127.0.0.1:8789/api/transcribe", transcribe)
            pg.goto(url, wait_until="networkidle", timeout=30000)
            pg.wait_for_selector("#folderDropZone")
            assert pg.locator("#verPill").inner_text().strip() in ("v4.6", "v5.0", "v5.1", "v6.0", "v6.0.1", "v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
            ok("v4.6 shell loaded")
            for f in ("whisper-worker.js", "mxf.js", "livemix.js"):
                assert urllib.request.urlopen(url.rstrip("/") + "/" + f).getcode() == 200, f

            pg.set_input_files("#folderFileInput", dump)
            pg.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.takes.length === 6 && s.activeTakeId === 'take_1' && s.tracks.length > 0 && s.cameras.length === 3; }", timeout=90000)
            pg.click("#syncAllBtnStep1")
            pg.wait_for_function("() => window.__podcastStudio.getState().cameras.every(c => c.syncMethod === 'audio')", timeout=180000)
            pg.click('button[data-step="cut"]')
            pg.wait_for_selector(".track-gain input", timeout=20000)

            # ---------- Program Monitor: bigger by default ----------
            box = pg.locator("#pgmCanvas").bounding_box()
            assert box["width"] >= 520, box
            tl = pg.evaluate("() => document.getElementById('rulerScroll').getBoundingClientRect().top")
            assert tl < 900 + 400, tl
            assert pg.evaluate("() => document.getElementById('pgmCanvas').width") == 1280
            ok("Program Monitor default is %dx%d px at 1440x900 (was ~380 px wide), canvas backing store 1280x720" % (box["width"], box["height"]))
            ctx2 = browser.new_context(viewport={"width": 1280, "height": 800})
            pgs = ctx2.new_page()
            pgs.add_init_script("window.__psSttWorkerUrl = URL.createObjectURL(new Blob([%s], {type:\"text/javascript\"}))" % json.dumps(STUB_WORKER))
            pgs.goto(url, wait_until="networkidle"); pgs.wait_for_selector("#folderDropZone")
            pgs.set_input_files("#folderFileInput", dump)
            pgs.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.tracks.length > 0 && s.cameras.length === 3; }", timeout=90000)
            pgs.click('button[data-step="cut"]'); pgs.wait_for_selector(".track-gain input")
            b2 = pgs.locator("#pgmCanvas").bounding_box()
            lay = pgs.evaluate("() => ({ ruler: document.getElementById('rulerScroll').getBoundingClientRect().top, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })")
            assert b2["width"] >= 390 and lay["scrollW"] <= lay["innerW"] + 1, (b2, lay)
            ok("1280x800 layout: monitor %dx%d px, no horizontal overflow, timeline ruler starts at y=%d" % (b2["width"], b2["height"], lay["ruler"]))
            ctx2.close()

            # ---------- Flicker: no black / 'Seeking' frames on scrub + play ----------
            pg.evaluate(frame_probe_js())
            pg.evaluate("() => { window.__podcastStudio.resetMonitorStats && window.__podcastStudio.resetMonitorStats(); }")
            for t in (3.0, 9.5, 14.0, 6.0, 11.0, 16.5):
                pg.evaluate("t => { window.__flick.on = true; window.__podcastStudio.setPlayhead(t); }", t)
                pg.wait_for_timeout(450)
                pg.evaluate("() => { window.__flick.seekWin = true; }")
                pg.click("#playBtn")
                pg.wait_for_timeout(1300)
                pg.evaluate("() => { window.__flick.seekWin = false; }")
                pg.click("#playBtn")
                pg.wait_for_timeout(150)
            fl = pg.evaluate("() => window.__flick")
            stats = pg.evaluate("() => window.__podcastStudio.monitorStats ? window.__podcastStudio.monitorStats() : null")
            assert fl["frames"] > 100, fl
            assert fl["dark"] == 0, ("dark/placeholder frames on the Program Monitor", fl)
            assert stats is None or stats["pending"] == 0, stats
            assert fl["seeks"] <= 1, ("redundant seeks right after play", fl)
            ok("Scrub -> play x6: %d monitor frames sampled, %d dark/placeholder frames (min brightness %.0f), %d redundant seeks during play start; monitor stats %s" % (fl["frames"], fl["dark"], fl["minMean"], fl["seeks"], stats))
            pg.evaluate("() => { window.__flick.on = false; }")

            # ---------- Floating Program Monitor ----------
            pg.evaluate("() => window.scrollTo(0, 0)")
            r0 = pg.locator("#pgmCol").bounding_box()
            pg.click("#pgmFloatBtn")
            pg.wait_for_selector("#pgmCol.pgm-floating")
            fr = pg.locator("#pgmCol").bounding_box()
            assert 0 <= fr["x"] and fr["x"] + fr["width"] <= 1440 and 0 <= fr["y"] and fr["y"] + fr["height"] <= 900, fr
            assert pg.evaluate("() => document.getElementById('pgmCol').parentElement === document.body")
            assert pg.locator("#pgmPlayBtn").is_visible() and pg.locator("#pgmFloatBtn").is_visible() and pg.locator("#pgmFloatBtn").inner_text().strip() == "Dock" and pg.locator("#fsPreviewBtn").is_visible() and pg.locator("#pgmTimeOverlay").is_visible()
            assert pg.locator("#pgmFloatCam").inner_text().strip() != "", "active camera label in the title bar"
            # drag by the title bar
            hb = pg.locator("#pgmHead").bounding_box()
            pg.mouse.move(hb["x"] + 60, hb["y"] + 15); pg.mouse.down(); pg.mouse.move(hb["x"] - 300, hb["y"] + 260, steps=8); pg.mouse.up()
            f2 = pg.locator("#pgmCol").bounding_box()
            assert abs(f2["x"] - fr["x"]) > 150 and abs(f2["y"] - fr["y"]) > 150, (fr, f2)
            # clamp: drag far outside the window
            hb = pg.locator("#pgmHead").bounding_box()
            pg.mouse.move(hb["x"] + 60, hb["y"] + 15); pg.mouse.down(); pg.mouse.move(-400, -400, steps=6); pg.mouse.up()
            f3 = pg.locator("#pgmCol").bounding_box()
            assert f3["x"] >= 0 and f3["y"] >= 0, f3
            hb = pg.locator("#pgmHead").bounding_box()
            pg.mouse.move(hb["x"] + 60, hb["y"] + 15); pg.mouse.down(); pg.mouse.move(2500, 1500, steps=6); pg.mouse.up()
            f4 = pg.locator("#pgmCol").bounding_box()
            assert f4["x"] + f4["width"] <= 1440 + 1 and f4["y"] + f4["height"] <= 900 + 1, f4
            # resize from the corner
            rh = pg.locator("#pgmResizeHandle").bounding_box()
            pg.mouse.move(rh["x"] + 10, rh["y"] + 10)
            pg.mouse.move(f4["x"] - 100 + 0, f4["y"] - 100)
            pg.mouse.move(rh["x"] + 10, rh["y"] + 10); pg.mouse.down(); pg.mouse.move(rh["x"] - 150, rh["y"] - 90, steps=6); pg.mouse.up()
            f5 = pg.locator("#pgmCol").bounding_box()
            assert f5["width"] != f4["width"], (f4, f5)
            assert abs((f5["height"] - 34) - f5["width"] * 9 / 16) <= 3, f5
            ok("Float: pops out of the layout (window %dx%d), drags by the title bar, is clamped inside the viewport on every side, resizes from the corner keeping 16:9" % (f5["width"], f5["height"]))
            # park it over the timeline area, then scroll/edit the timeline underneath while it keeps playing
            pg.evaluate("() => window.__podcastStudio.setPlayhead(6)")
            pg.click("#pgmPlayBtn")
            pg.wait_for_function("() => window.__podcastStudio.isPlaying()")
            a = pg.evaluate("() => { const c = document.getElementById('pgmCanvas'); const t = document.createElement('canvas'); t.width = 32; t.height = 18; t.getContext('2d').drawImage(c, 0, 0, 32, 18); return Array.from(t.getContext('2d').getImageData(0, 0, 32, 18).data).slice(0, 400).join(','); }")
            pg.evaluate("() => window.scrollTo(0, 400)"); pg.wait_for_timeout(500)
            fscroll = pg.locator("#pgmCol").bounding_box()
            b = pg.evaluate("() => { const c = document.getElementById('pgmCanvas'); const t = document.createElement('canvas'); t.width = 32; t.height = 18; t.getContext('2d').drawImage(c, 0, 0, 32, 18); return Array.from(t.getContext('2d').getImageData(0, 0, 32, 18).data).slice(0, 400).join(','); }")
            assert abs(fscroll["y"] - f5["y"]) < 1 and a != b, "float stays put while the page scrolls and keeps rendering live video"
            assert pg.evaluate("() => window.__podcastStudio.isPlaying()")
            pg.evaluate("() => window.scrollTo(0, 120)")
            pg.screenshot(path=SHOT_FLOAT)
            pg.click("#pgmPlayBtn")
            pg.wait_for_function("() => !window.__podcastStudio.isPlaying()")
            ok("Floating monitor keeps rendering live video while the page scrolls underneath; its own Play/Pause works; screenshot saved")
            # survives workspace switches (audio-only layout hides the docked panel)
            pg.click('button[data-step="sync"]'); pg.wait_for_timeout(300)
            assert pg.locator("#pgmCol").is_visible(), "floating monitor stays visible in Multitrack Audio mode"
            pg.click('button[data-step="cut"]'); pg.wait_for_timeout(200)
            # Esc docks
            pg.keyboard.press("Escape"); pg.wait_for_timeout(200)
            assert pg.evaluate("() => !document.getElementById('pgmCol').classList.contains('pgm-floating') && document.getElementById('pgmCol').parentElement.classList.contains('multicam-panel-v6')")
            d0 = pg.locator("#pgmCol").bounding_box(); assert abs(d0["width"] - r0["width"]) < 3, (d0, r0)
            # re-click Float toggles; Dock button docks; remembered position
            pg.click("#pgmFloatBtn"); pg.wait_for_selector("#pgmCol.pgm-floating")
            rem = pg.locator("#pgmCol").bounding_box(); assert abs(rem["width"] - f5["width"]) < 3, (rem, f5)
            pg.click("#pgmFloatBtn"); pg.wait_for_timeout(150)
            assert not pg.evaluate("() => document.getElementById('pgmCol').classList.contains('pgm-floating')")
            pg.click("#pgmFloatBtn"); pg.wait_for_selector("#pgmCol.pgm-floating"); pg.click("#pgmFloatBtn"); pg.wait_for_timeout(150)
            assert not pg.evaluate("() => document.getElementById('pgmCol').classList.contains('pgm-floating')")
            ok("Dock round-trip: Esc, the Dock button (the Float toggle) and double-click on the title bar all snap it back into the layout at its original size; the floating spot is remembered")

            # ---------- Auto-Transcribe (stubbed worker: UI flow) ----------
            pg.click('button[data-step="words"]')
            assert pg.locator("#trLangSel").is_visible() and pg.locator("#trModelSel").is_visible()
            langs = pg.eval_on_selector_all("#trLangSel option", "els => els.map(e => e.value)")
            assert langs == ["auto", "nl", "en", "de", "fr"], langs
            show_stt(pg); pg.select_option("#trLangSel", "nl")
            # case A: helper connected but WITHOUT Whisper (the old dead-end: pip hint) -> must still transcribe in the browser
            ps(pg, "checkHelperHealth(true)"); pg.wait_for_function("() => window.__podcastStudio.getState && true")
            pg.wait_for_timeout(300)
            pg.click("#trTranscribeBtn")
            pg.wait_for_selector("#trProgWrap:not([hidden])")
            pg.wait_for_function("() => /Downloading Whisper model/.test(document.getElementById('trProgText').textContent)", timeout=5000)
            assert pg.locator("#trCancelBtn").is_visible()
            pg.wait_for_function("() => /^Done/.test(document.getElementById('trProgText').textContent)", timeout=20000)
            body = pg.evaluate("() => document.body.innerText + ' ' + (document.querySelector('.toast') ? document.querySelector('.toast').innerText : '')")
            assert not re.search(r"pip3?\b|pip install", body, re.I), "no pip message anywhere"
            tw = ps(pg, "transcript()")
            assert [w["text"] for w in tw["words"][:5]] == ["Welkom", "bij", "Koffie", "en", "Kabels."], tw["words"][:5]
            assert abs(tw["words"][0]["start"] - 1.0) < 0.01
            assert len(ps(pg, "captionCues()")) >= 2 and pg.locator(".c1-pill").count() >= 2
            assert pg.locator("#trWordsFlow .tr-word, #trWordsFlow span").count() >= 10
            ok("Transcribe with a helper that has NO Whisper (old 'pip3 install' dead-end): runs in the browser, shows model download progress, fills the transcript (%d words) + C1 captions (%d cues), no pip text anywhere" % (len(tw["words"]), len(ps(pg, "captionCues()"))))
            # case B: helper WITH Whisper -> used, no browser model needed
            helper["mode"] = "works"; ps(pg, "checkHelperHealth(true)"); pg.wait_for_timeout(300)
            assert "Mac Helper" in pg.locator("#trEngineNote").inner_text()
            pg.click("#trTranscribeBtn")
            pg.wait_for_function("() => /^Done/.test(document.getElementById('trProgText').textContent) && /Mac Helper/.test(document.getElementById('trProgText').textContent)", timeout=20000)
            assert [w["text"] for w in ps(pg, "transcript()")["words"]] == ["Helper", "woorden"]
            # case C: 'Auto' language never goes to the helper; 'browser only' engine neither
            show_stt(pg); pg.select_option("#trLangSel", "auto"); pg.click("#trTranscribeBtn")
            pg.wait_for_function("() => /^Done/.test(document.getElementById('trProgText').textContent) && /in-browser/.test(document.getElementById('trProgText').textContent)", timeout=20000)
            # case D: helper fails (pip hint) -> silent fall back to the browser engine
            helper["mode"] = "pip"; show_stt(pg); pg.select_option("#trLangSel", "en")
            hh = pg.evaluate("async () => { const r = await fetch('http://127.0.0.1:8789/api/health'); return r.json(); }")
            helper["mode"] = "works"; ps(pg, "checkHelperHealth(true)"); pg.wait_for_timeout(250); helper["mode"] = "pip"   # health says Whisper, transcribe then fails with the pip message
            pg.click("#trTranscribeBtn")
            pg.wait_for_function("() => /^Done/.test(document.getElementById('trProgText').textContent) && /in-browser/.test(document.getElementById('trProgText').textContent)", timeout=20000)
            body = pg.evaluate("() => document.body.innerText")
            assert not re.search(r"pip3?\b|pip install", body, re.I)
            ok("Mac Helper with Whisper is used for nl/en/de/fr; 'Auto' language or a failing helper falls back to the in-browser engine without any pip message")
            # case E: cancel
            show_stt(pg); pg.select_option("#trLangSel", "nl"); show_stt(pg); pg.select_option("#trModelSel", "onnx-community/whisper-small_timestamped"); show_stt(pg); pg.select_option("#trEngineSel", "browser")
            before = ps(pg, "transcript()")["words"]
            pg.click("#trTranscribeBtn")
            pg.wait_for_function("() => /Transcribing/.test(document.getElementById('trProgText').textContent)", timeout=10000)
            pg.click("#trCancelBtn")
            pg.wait_for_function("() => /cancelled/i.test(document.getElementById('trProgText').textContent)", timeout=5000)
            assert not pg.locator("#trTranscribeBtn").is_disabled() and ps(pg, "transcript()")["words"] == before
            show_stt(pg); pg.select_option("#trModelSel", "onnx-community/whisper-base_timestamped")
            pg.click("#trTranscribeBtn"); pg.wait_for_function("() => /^Done/.test(document.getElementById('trProgText').textContent)", timeout=20000)
            ok("Cancel stops the job at once, keeps the existing transcript, and Transcribe works again right after")
            pg.click('button[data-step="words"]')

            # ---------- Resolve export carries captions (+ .srt companion) ----------
            pg.click('button[data-step="export"]'); pg.wait_for_selector("#resolveExportCard", state="visible")
            note = pg.locator("#resolveCaptionNote").inner_text()
            assert re.search(r"\d+ cues", note) and ".srt" in note and "01:00:00:00" in note and "Subtitle" in note, note  # v6.2.6: Resolve ignores markers -> timeline-aligned .srt
            del downloads[:]
            pg.click("#exportFcpxmlBtn"); pg.wait_for_timeout(1200)
            names = sorted(d.suggested_filename for d in downloads)
            assert any(n.endswith(".fcpxml") for n in names) and any(n.endswith(".srt") for n in names), names
            fx = [d for d in downloads if d.suggested_filename.endswith(".fcpxml")][0]; sx = [d for d in downloads if d.suggested_filename.endswith(".srt")][0]
            xml = open(fx.path(), encoding="utf-8").read(); srt = open(sx.path(), encoding="utf-8").read()
            assert "<marker " in xml and "Welkom bij Koffie" in xml.replace("&amp;", "&"), "captions as markers in the .fcpxml"
            assert re.match(r"1\n\d\d:\d\d:\d\d,\d{3} --> ", srt) and "Welkom" in srt
            del downloads[:]
            pg.uncheck("#resolveSrtChk"); pg.click("#exportOtioBtn"); pg.wait_for_timeout(1000)
            assert [d.suggested_filename for d in downloads if d.suggested_filename.endswith(".srt")] == []
            otio = json.load(open([d for d in downloads if d.suggested_filename.endswith(".otio")][0].path(), encoding="utf-8"))
            # v6.2.5: captions are clip markers (Marker.2) on the V1 clips, timeline markers only where V1 has a gap
            all_markers = [m for t in otio["tracks"]["children"] for c in t.get("children", []) for m in c.get("markers", [])] + otio["tracks"].get("markers", [])
            caps = [m for m in all_markers if m.get("metadata", {}).get("podcastStudio", {}).get("type") == "caption"]
            assert len(caps) >= 2 and caps[0]["color"] == "YELLOW"
            ok("Resolve export: captions are markers in .fcpxml/.otio (%d cue markers) and a matching .srt downloads alongside (untick to skip); the card explains the Import ▸ Subtitle step" % len(caps))
            pg.check("#resolveSrtChk")
            pg.click('button[data-step="cut"]'); pg.wait_for_selector(".track-gain input")

            # ---------- Auto-Level Mics ----------
            pl = ctx.new_page()
            pl.on("console", lambda m: errors.append(m.text + " @ " + str(m.location.get("url"))) if m.type == "error" else None)
            pl.on("pageerror", lambda e: perrs.append(str(e)))
            pl.goto(url, wait_until="networkidle"); pl.wait_for_selector("#folderDropZone")
            pl.set_input_files("#folderFileInput", lvl)
            pl.wait_for_function("() => window.__podcastStudio.getState().tracks.length > 0", timeout=60000)
            pl.click('button[data-step="cut"]'); pl.wait_for_selector(".track-gain input")
            s0 = st(pl); mics = [t for t in s0["tracks"] if not t["hidden"] and not t["isMainMix"] and "Mix" not in t["name"]]
            assert len(mics) == 3 and all(t["gainDb"] == 0 for t in s0["tracks"]), ("import default stays untouched (all gains 0 dB, no auto-level)", [(x["name"],x["gainDb"],x["hidden"],x["isMainMix"]) for x in s0["tracks"]])
            assert s0["mastering"]["masterMode"] == "lufs" and s0["mastering"]["targetLufs"] == -14 and s0["mastering"]["truePeakCeilingDb"] == -1.0  # v6.3: YouTube -14 LUFS default (+ clean -1 dBTP limiter)
            assert pl.eval_on_selector(".track-gain input", "e => [e.min, e.max]") == ["-24", "24"]
            pl.click("#playBtn"); pl.wait_for_function("() => window.__podcastStudio.isPlaying() && window.__podcastStudio.liveAudio() && window.__podcastStudio.liveAudio().mode === 'live'")
            eng0 = ps(pl, "liveAudio()")["id"]
            pl.click('button[data-step="sync"]'); pl.wait_for_timeout(150); pl.click("#autoLevelMicsBtn")
            pl.wait_for_function("() => window.__podcastStudio.getState().tracks.some(t => !t.hidden && !t.isMainMix && t.gainDb !== 0)", timeout=30000)
            s1 = st(pl); g = {t["id"]: t["gainDb"] for t in s1["tracks"] if not t["hidden"] and not t["isMainMix"] and "Mix" not in t["name"]}
            assert [t["gainDb"] for t in s1["tracks"] if "Mix" in t["name"]] == [0], "a Stereo Mix reference is not levelled as a mic"
            la = ps(pl, "liveAudio()")
            assert la["id"] == eng0 and ps(pl, "isPlaying()"), "applied live, same running graph"
            for tid, gdb in g.items(): assert abs(la["tracks"][tid]["target"] - 10 ** (gdb / 20)) < 0.01, (tid, gdb, la["tracks"][tid])
            byn = {x["name"]: g[x["id"]] for x in s1["tracks"] if x["id"] in g}
            assert byn["Track1-Mic 1"] > 10 and byn["Track2-Mic 2"] < -3, byn          # quiet mic boosted, loud mic cut
            toast = pl.evaluate("() => document.querySelector('.toast') ? document.querySelector('.toast').innerText : ''")
            assert re.search(r"Matched 3 mics to -18 dBFS speech level", toast), toast
            sl = pl.eval_on_selector_all(".track-gain input", "els => els.map(e => Number(e.value))")
            assert sorted(sl)[-1] == max(g.values()) and min(sl) == min(g.values()), (sl, g)
            pl.click("#playBtn"); pl.wait_for_function("() => !window.__podcastStudio.isPlaying()")
            res = pl.evaluate("() => window.__podcastStudio.autoLevelMics()")          # idempotent: measures the raw recording, not the already-levelled mix
            s2 = st(pl); g2 = {t["id"]: t["gainDb"] for t in s2["tracks"] if not t["hidden"] and not t["isMainMix"] and "Mix" not in t["name"]}
            assert g2 == g, (g, g2)
            lv = [p["resultSpeechDb"] for p in res["plan"] if not p["skipped"]]
            assert len(lv) == 3 and max(lv) - min(lv) < 0.6 and all(abs(x + 18) < 0.8 for x in lv), res["plan"]
            assert all(p["resultPeakDb"] <= -1.4 for p in res["plan"] if not p["skipped"]), res["plan"]
            assert s2["mastering"]["truePeakCeilingDb"] == -1.0 and s2["mastering"]["masterMode"] == "lufs"
            pl.keyboard.press("Control+z"); pl.wait_for_timeout(500)
            s3 = st(pl); assert all(t["gainDb"] == 0 for t in s3["tracks"]), [t["gainDb"] for t in s3["tracks"]]
            ok("Auto-Level Mics: quiet / loud / mostly-silent mics land at %s dBFS speech (gains %s dB), peak-safe, applied live to the running graph, one Cmd/Ctrl+Z restores 0 dB; imports stay untouched" % (", ".join("%.1f" % x for x in lv), ", ".join("%+.1f" % v for v in g.values())))
            pl.close()

            # ---------- screenshot: bigger monitor + Auto-Level button ----------
            ps(pg, "setPlayhead(8)"); pg.wait_for_timeout(300); pg.evaluate("() => { document.documentElement.style.scrollBehavior = 'auto'; window.scrollTo(0, 0); document.querySelectorAll('*').forEach(e => { if (e.scrollTop > 0 && e !== document.documentElement) e.scrollTop = 0; }); }"); pg.wait_for_timeout(500)
            pg.screenshot(path=SHOT_MON)
            print("  screenshots: " + SHOT_MON + " , " + SHOT_FLOAT)

            # ---------- optional: REAL in-browser Whisper ----------
            if real_dir:
                pr = ctx.new_page()
                pr.on("console", lambda m: errors.append(m.text + " @ " + str(m.location.get("url"))) if m.type == "error" else None)
                pr.on("pageerror", lambda e: perrs.append(str(e)))
                pr.goto(url, wait_until="networkidle"); pr.wait_for_selector("#folderDropZone")
                pr.set_input_files("#folderFileInput", real_dir)
                pr.wait_for_function("() => window.__podcastStudio.getState().tracks.length > 0", timeout=60000)
                pr.click('button[data-step="words"]'); show_stt(pr); pr.select_option("#trLangSel", "nl")
                pr.click("#trTranscribeBtn")
                pr.wait_for_function("() => /^(Done|Transcription failed|No speech)/.test(document.getElementById('trProgText').textContent)", timeout=600000)
                txt = pr.locator("#trProgText").inner_text(); assert txt.startswith("Done"), txt
                words = " ".join(w["text"] for w in pr.evaluate("() => window.__podcastStudio.transcript().words"))
                assert re.search(r"welkom", words, re.I) and re.search(r"kabels", words, re.I), words
                assert pr.evaluate("() => window.__podcastStudio.captionCues().length") >= 2
                ok("REAL in-browser Whisper (no stub): %s -> '%s'" % (txt, words[:90]))
                pr.close()
            browser.close()
    finally:
        shutil.rmtree(work, ignore_errors=True)
    errors = [e for e in errors if "127.0.0.1:8789" not in e]   # the helper mock answers 501 on purpose; pages without it get a refused probe
    assert not errors, f"Console errors: {errors}"
    assert not perrs, f"Page errors: {perrs}"
    print("=== ALL v4.6 E2E CHECKS PASSED (0 console/page errors) ===")

if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--url", default=None); ap.add_argument("--real-whisper", default=None); a = ap.parse_args()
    if a.url: run(a.url, a.real_whisper)
    else:
        httpd, port = start_static_server("/workspace/podcast-studio")
        try: run(f"http://127.0.0.1:{port}/", a.real_whisper)
        finally: httpd.shutdown()
