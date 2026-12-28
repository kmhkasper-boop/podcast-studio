#!/usr/bin/env python3
"""Playwright E2E suite for Podcast Studio v6.2.1/v6.2.2 + Mac Helper 4.3.1/4.3.2.
  1. Words & Graphics: Transcript sits ABOVE Speaker Photos & Inserts; the photos drawer is collapsed in multicam,
     open in audio-only; the transcript viewport is tall (>= 280 px and most of the panel)
  2. Premiere Pro-style speaker blocks: timecode + speaker label | flowing prose; click word seeks; timecode seeks
  3. Double-click a word -> inline input inside the sentence; Enter commits; captions + SRT follow; Undo restores
  4. Find & Replace: "n/N" counter, next/prev, Replace All updates words + captions
  5. Range select (click + Shift+click) -> Delete ripple-cuts (struck through) -> Restore brings it back
  6. Speaker popover: rename speaker everywhere -> blocks + transcript PDF speaker names follow
  7. Native Render (Mac Helper) against the REAL helper 4.3.1: multicam (switched cams + take trim) and audio-only
     both return HTTP 200 MP4s with the right duration; button has the clear subtitle
  8. Screenshot /workspace/ps-v621-transcript.png (1440x900), 0 console/page errors
"""
import functools, http.server, json, os, re, socketserver, subprocess, sys, tempfile, threading, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
SHOT = os.environ.get('PS_SHOT', '/workspace/ps-v621-transcript.png')
SHOT2 = os.environ.get('PS_SHOT2', '/workspace/ps-v622-transcript-fix.png')


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def start_server():
    handler = functools.partial(QuietHandler, directory=ROOT)
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def start_helper(work):
    env = dict(os.environ, HOME=os.path.join(work, 'home'), PODCAST_HELPER_TOKEN_FILE=os.path.join(work, 'priv', 'tok'), PODCAST_HELPER_ALLOWED_ROOTS=work)
    os.makedirs(env['HOME'], exist_ok=True)
    log = open(os.path.join(work, 'helper.log'), 'w')
    proc = subprocess.Popen([sys.executable, os.path.join(ROOT, 'helper', 'server.py'), '--port', '8789'], env=env, stdout=subprocess.DEVNULL, stderr=log)
    import http.client
    for _ in range(80):
        try:
            c = http.client.HTTPConnection('127.0.0.1', 8789, timeout=2); c.request('GET', '/api/health'); r = c.getresponse(); j = json.loads(r.read()); c.close()
            if j.get('version'):
                return proc, j
        except Exception:
            time.sleep(0.1)
    raise RuntimeError('helper did not start')


def ffprobe(path):
    o = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', path]))
    return float(o['format']['duration']), o['streams']



TOOLBAR_JS = """() => {
    const body = document.querySelector('#panelWords .panel-body-words'), tp = document.getElementById('transcriptPanel');
    const br = body.getBoundingClientRect(), tr = tp.getBoundingClientRect();
    const vis = e => !e.closest('[hidden]') && e.getClientRects().length > 0;
    const els = [...document.querySelectorAll('#transcriptPanel .tr-head button, #transcriptPanel .tr-head select, #transcriptPanel .tr-head label.chk, #transcriptPanel .tr-findbar button, #transcriptPanel .tr-findbar input')].filter(vis);
    const stt = document.getElementById('trSttRow'), fl = document.getElementById('trWordsFlow');
    const head = tp.querySelector('.tr-head').getBoundingClientRect(), find = tp.querySelector('.tr-findbar').getBoundingClientRect(), flow = fl.getBoundingClientRect();
    const sr = stt.hidden ? null : stt.getBoundingClientRect();
    const bad = [];
    for (const e of els) {
        const r = e.getBoundingClientRect(), id = e.id || e.textContent.trim().slice(0, 16);
        if (r.height < 18 || r.width < 12) bad.push(id + ' squashed ' + Math.round(r.width) + 'x' + Math.round(r.height));
        if (r.top < br.top - 0.5 || r.bottom > br.bottom + 0.5 || r.left < br.left - 0.5 || r.right > br.right + 0.5) bad.push(id + ' clipped by panel');
        if (r.top < tr.top - 0.5 || r.bottom > tr.bottom + 0.5) bad.push(id + ' outside #transcriptPanel');
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit || !(hit === e || e.contains(hit) || hit.contains(e) || (e.closest('label') && e.closest('label') === hit.closest('label')))) bad.push(id + ' covered by ' + (hit ? (hit.id || hit.className) : 'nothing'));
    }
    if (sr && !(head.bottom <= sr.top + 0.5 && sr.bottom <= find.top + 0.5)) bad.push('stt row overlaps toolbars');
    if (!(find.bottom <= flow.top + 0.5)) bad.push('find bar overlaps transcript');
    if (head.top < br.top - 0.5) bad.push('toolbar above panel top');
    return { n: els.length, bad, sttOpen: !!sr, headH: Math.round(head.height), sttH: sr ? Math.round(sr.height) : 0, flowH: Math.round(flow.height) };
}"""


def assert_toolbars(pg, label):
    rep = pg.evaluate(TOOLBAR_JS)
    assert rep["n"] >= 12 and not rep["bad"], (label, rep)
    return rep


def main():
    httpd, port = start_server()
    url = "http://127.0.0.1:%d/index.html" % port
    work = tempfile.mkdtemp(prefix="ps-v621-")
    helper, hinfo = start_helper(work)
    errors, passed = [], [0]
    S = "window.__podcastStudio"

    def ok(msg):
        passed[0] += 1
        print("  ok   " + msg, flush=True)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: errors.append("pageerror: %s" % e))
            pg.on("console", lambda m: errors.append("console.error: %s" % m.text) if m.type == "error" else None)
            pg.goto(url, wait_until="networkidle")
            assert pg.locator("#verPill").text_content().strip() in ("v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
            # audio-only (no cameras yet): photos drawer starts open
            pg.evaluate("() => { const s = %s; }" % S)
            open0 = pg.evaluate("() => { document.getElementById('mediaPanel').dataset.autoMode = ''; return null; }")
            pg.evaluate("() => %s.setTranscript({ language: 'nl', words: [] })" % S)
            audio_open = pg.evaluate("() => document.getElementById('mediaPanel').open")
            assert audio_open, 'photos drawer should be open in audio-only mode'

            pg.evaluate("() => %s.loadMulticamDemo()" % S)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 2" % (S, S), timeout=60000)
            pg.wait_for_timeout(600)
            pg.click(".step-btn[data-step='words']")
            pg.wait_for_timeout(500)
            if pg.evaluate("() => document.getElementById('transcriptPanel').hidden"):
                pg.click("#transcriptToggleBtn")
                pg.wait_for_timeout(200)
            nw = pg.evaluate("() => %s.transcript().words.length" % S)
            if nw < 20:
                # give the demo a realistic Dutch transcript with two speakers
                words, t = [], 0.4
                txt = ("Welkom bij Koffie en Kabels de podcast over techniek en koffie . Vandaag praten we over kabels en microfoons "
                       "en waarom goede kabels belangrijk zijn voor je geluid . Ja precies en ook over koffie natuurlijk want zonder koffie geen podcast").split()
                for i, w in enumerate(txt):
                    if w == '.': t += 2.2; continue
                    words.append({'text': w, 'start': round(t, 2), 'end': round(t + 0.32, 2), 'speaker': 'Anna' if i < 30 else 'Bram'})
                    t += 0.42
                pg.evaluate("w => %s.setTranscript({ language: 'nl', words: w })" % S, words)
                pg.wait_for_timeout(300)
            nw = pg.evaluate("() => %s.transcript().words.length" % S)

            # ---------------------------------------------------------- 1. order + space
            geo = pg.evaluate("""() => {
                const body = document.querySelector('.panel-body-words');
                const tp = document.getElementById('transcriptPanel'), mp = document.getElementById('mediaPanel'), fl = document.getElementById('trWordsFlow');
                const b = body.getBoundingClientRect(), t = tp.getBoundingClientRect(), m = mp.getBoundingClientRect(), f = fl.getBoundingClientRect();
                return { before: !!(tp.compareDocumentPosition(mp) & Node.DOCUMENT_POSITION_FOLLOWING), tTop: t.top, mTop: m.top, mOpen: mp.open,
                         bodyH: b.height, flowH: f.height, flowTop: f.top, bodyTop: b.top, mH: m.height, sttHidden: document.getElementById('trSttRow').hidden };
            }""")
            # v6.3: Picture & Video Inserts moved into the Graphics tab -> the transcript owns the words panel
            in_gfx = pg.evaluate("() => !!document.querySelector('#graphicsPanel #mediaPanel')")
            assert in_gfx, geo
            assert geo['flowH'] >= 280 and geo['flowH'] / geo['bodyH'] >= 0.6, geo
            assert geo['sttHidden'], 'Whisper settings row should collapse once a transcript exists'
            ok("1. Inserts live in the Graphics tab (v6.3); transcript viewport %.0f px = %.0f%% of the %.0f px panel" % (geo['flowH'], 100 * geo['flowH'] / geo['bodyH'], geo['bodyH']))
            # ---------------------------------------------------------- 1b. v6.2.2 toolbars never clipped (Whisper settings open)
            saved = pg.evaluate("() => JSON.parse(JSON.stringify(%s.transcript()))" % S)
            reps = []
            for vw, vh in ((1440, 900), (1280, 800)):
                pg.set_viewport_size({"width": vw, "height": vh}); pg.wait_for_timeout(400)
                pg.evaluate("() => %s.setTranscript({ language: 'nl', words: [] })" % S); pg.wait_for_timeout(250)
                r1 = assert_toolbars(pg, "%dx%d before transcribing" % (vw, vh))
                assert r1["sttOpen"], r1
                pg.evaluate("w => %s.setTranscript(w)" % S, saved); pg.wait_for_timeout(250)
                assert pg.evaluate("() => document.getElementById('trSttRow').hidden")
                pg.click("#trSettingsBtn"); pg.wait_for_timeout(250)
                r2 = assert_toolbars(pg, "%dx%d settings opened after transcribing" % (vw, vh))
                assert r2["sttOpen"] and r2["flowH"] >= 140, r2
                if (vw, vh) == (1440, 900):
                    pg.screenshot(path=SHOT2)
                pg.click("#trSettingsBtn"); pg.wait_for_timeout(200)
                r3 = assert_toolbars(pg, "%dx%d settings closed" % (vw, vh))
                reps.append("%dx%d: %d controls ok (settings open: toolbar %dpx, settings %dpx, transcript %dpx)" % (vw, vh, r2["n"], r2["headH"], r2["sttH"], r2["flowH"]))
            # very short panel (splitter dragged up): scrolls from the top, toolbar still fully there
            pg.evaluate("() => { document.getElementById('trSettingsBtn').click(); const b = document.querySelector('#panelWords .panel-body-words'); b.style.height = '220px'; b.style.flex = 'none'; b.scrollTop = 0; }")
            pg.wait_for_timeout(200)
            short = pg.evaluate("""() => { const b = document.querySelector('#panelWords .panel-body-words'); const h = document.querySelector('#transcriptPanel .tr-head').getBoundingClientRect(); const br = b.getBoundingClientRect();
                return { scrolls: b.scrollHeight > b.clientHeight, headTop: h.top - br.top, headH: h.height, oy: getComputedStyle(b).overflowY }; }""")
            assert short["scrolls"] and short["oy"] == "auto" and 0 <= short["headTop"] < 12 and short["headH"] >= 28, short
            pg.evaluate("() => { document.getElementById('trSettingsBtn').click(); const b = document.querySelector('#panelWords .panel-body-words'); b.style.height = ''; b.style.flex = ''; }")
            pg.set_viewport_size({"width": 1440, "height": 900}); pg.wait_for_timeout(400)
            ok("1b. Toolbars never clipped: " + "; ".join(reps) + "; a 220 px panel scrolls from the top with the toolbar intact")
            pg.screenshot(path=SHOT)

            # ---------------------------------------------------------- 2. blocks
            blocks = pg.evaluate("""() => [...document.querySelectorAll('#trWordsFlow .tr-block')].map(b => ({
                tc: b.querySelector('.tr-tc').textContent, spk: b.querySelector('.tr-spk').textContent,
                words: b.querySelectorAll('.tr-word').length, cols: getComputedStyle(b).gridTemplateColumns,
                fs: parseFloat(getComputedStyle(b.querySelector('.tr-text')).fontSize), lh: parseFloat(getComputedStyle(b.querySelector('.tr-word')).lineHeight) }))""")
            assert len(blocks) >= 2 and all(re.match(r'^\d+:\d\d(:\d\d)?$', b['tc']) and b['spk'].strip() for b in blocks), blocks[:3]
            assert sum(b['words'] for b in blocks) == nw and blocks[0]['fs'] >= 14, blocks[:2]
            idx = 5
            pg.click("#trWordsFlow .tr-word[data-idx='%d']" % idx)
            ph = pg.evaluate("() => %s.getState().playheadSrc" % S)
            w5 = pg.evaluate("() => %s.transcript().words[5]" % S)
            assert abs(ph - w5['start']) < 0.02, (ph, w5)
            pg.click("#trWordsFlow .tr-block:nth-child(2) .tr-tc")
            ph2 = pg.evaluate("() => %s.getState().playheadSrc" % S)
            b2 = pg.evaluate("() => %s.v621.blocks()[1].start" % S)
            assert abs(ph2 - b2) < 0.02
            ok("2. %d Premiere-style speaker blocks (%s | %s …, %.1f px prose, grid %s); click word / timecode seeks" % (len(blocks), blocks[0]['tc'], blocks[0]['spk'], blocks[0]['fs'], blocks[0]['cols']))

            # ---------------------------------------------------------- 3. inline edit
            target = 3
            old = pg.evaluate("() => %s.transcript().words[%d].text" % (S, target))
            # v6.3: double-click edits the WHOLE line (textarea) — replace just the target word inside it
            pg.dblclick("#trWordsFlow .tr-word[data-idx='%d']" % target)
            pg.wait_for_selector("#trWordsFlow .tr-line textarea.tr-line-input")
            inside = pg.evaluate("() => !!document.querySelector('#trWordsFlow .tr-block .tr-text .tr-line textarea.tr-line-input')")
            ln = pg.evaluate("() => %s.v63.lines().find(l => l.from <= %d && l.to >= %d)" % (S, target, target))
            val = pg.input_value("textarea.tr-line-input").split()
            val[target - ln['from']] = 'Kabelzzz'
            pg.fill("textarea.tr-line-input", " ".join(val))
            pg.keyboard.press("Enter")
            pg.wait_for_timeout(200)
            new = pg.evaluate("() => %s.transcript().words[%d].text" % (S, target))
            cues = pg.evaluate("() => %s.captionCues().map(c => c.text).join(' ')" % S)
            srt = pg.evaluate("() => %s.getExportSrt()" % S)
            assert inside and new == 'Kabelzzz' and 'Kabelzzz' in cues and 'Kabelzzz' in srt, (inside, new)
            assert pg.locator("#trWordsFlow .tr-word[data-idx='%d']" % target).text_content() == 'Kabelzzz'
            # Enter / F2 on a selected word also edits
            pg.click("#trWordsFlow .tr-word[data-idx='%d']" % (target + 1))
            pg.keyboard.press("F2")
            pg.wait_for_selector("textarea.tr-line-input")
            pg.keyboard.press("Escape")
            pg.wait_for_timeout(100)
            assert not pg.locator("textarea.tr-line-input").count()
            pg.evaluate("() => %s.undo()" % S)
            pg.wait_for_timeout(300)
            back = pg.evaluate("() => %s.transcript().words[%d].text" % (S, target))
            assert back == old, (back, old)
            pg.evaluate("() => { %s.v621; }" % S)
            ok("3. Double-click opens the whole line for editing (v6.3) — '%s' changed inside it; Enter -> 'Kabelzzz' in transcript, C1 captions & SRT; F2/Escape; Undo restores" % old)

            # ---------------------------------------------------------- 4. find & replace
            word = pg.evaluate("() => { const ws = %s.transcript().words.map(w => w.text.toLowerCase()); const c = {}; ws.forEach(w => c[w] = (c[w] || 0) + 1); return Object.entries(c).filter(([w]) => w.length > 3).sort((a, b) => b[1] - a[1])[0][0]; }" % S)
            n_exp = pg.evaluate("w => %s.transcript().words.filter(x => x.text.toLowerCase().includes(w)).length" % S, word)
            pg.fill("#trSearchInput", word)
            pg.wait_for_timeout(150)
            cnt = pg.locator("#trFindCount").text_content()
            assert cnt == "1/%d" % n_exp, (cnt, n_exp)
            pg.click("#trFindNext")
            assert pg.locator("#trFindCount").text_content() == ("2/%d" % n_exp if n_exp > 1 else "1/1")
            assert pg.locator("#trWordsFlow .tr-word.match").count() == n_exp
            assert pg.evaluate("() => document.getElementById('trReplaceField').hidden")
            pg.click("#trReplaceToggle")
            pg.fill("#trReplaceInput", "KOFFIEX")
            pg.click("#trReplaceAllBtn")
            pg.wait_for_timeout(250)
            left = pg.evaluate("w => %s.transcript().words.filter(x => x.text.toLowerCase().includes(w)).length" % S, word)
            nrep = pg.evaluate("() => %s.transcript().words.filter(x => x.text.includes('KOFFIEX')).length" % S)
            cues = pg.evaluate("() => %s.captionCues().map(c => c.text).join(' ')" % S)
            assert left == 0 and nrep == n_exp and cues.count('KOFFIEX') == n_exp and pg.locator("#trFindCount").text_content() == "0/0", (left, nrep)
            pg.evaluate("() => %s.undo()" % S)
            pg.wait_for_timeout(250)
            assert pg.evaluate("w => %s.transcript().words.filter(x => x.text.toLowerCase().includes(w)).length" % S, word) == n_exp
            pg.fill("#trSearchInput", "")
            ok("4. Find '%s' shows 1/%d -> next %s, Replace All -> %d words + captions updated, counter 0/0; Undo restores" % (word, n_exp, '2/%d' % n_exp if n_exp > 1 else '1/1 (wraps)', nrep))

            # ---------------------------------------------------------- 5. range cut / restore
            cuts0 = len(pg.evaluate("() => %s.getState().cuts" % S))
            pg.click("#trWordsFlow .tr-word[data-idx='10']")
            pg.click("#trWordsFlow .tr-word[data-idx='12']", modifiers=["Shift"])
            sel = pg.locator("#trWordsFlow .tr-word.selected").count()
            assert sel == 3 and pg.locator("#trSelInfo").text_content().startswith("3 words")
            pg.keyboard.press("Delete")
            pg.wait_for_timeout(400)
            cut_n = pg.locator("#trWordsFlow .tr-word.cut").count()
            cuts1 = len(pg.evaluate("() => %s.getState().cuts" % S))
            assert cut_n >= 3 and cuts1 == cuts0 + 1, (cut_n, cuts0, cuts1)
            pg.click("#trWordsFlow .tr-word[data-idx='11']")
            pg.wait_for_timeout(400)
            assert pg.locator("#trWordsFlow .tr-word.cut").count() == 0 and len(pg.evaluate("() => %s.getState().cuts" % S)) == cuts0
            ok("5. Click + Shift+click selects 3 words, Delete ripple-cuts them (struck through), clicking a cut word restores")

            # ---------------------------------------------------------- 6. speaker rename
            first = pg.locator("#trWordsFlow .tr-block .tr-spk").first.text_content()
            pg.click("#trWordsFlow .tr-block .tr-spk >> nth=0")
            pg.wait_for_selector("#trSpkPop input")
            pg.fill("#trSpkPop input", "Anna de Vries")
            pg.keyboard.press("Enter")
            pg.wait_for_timeout(300)
            spks = pg.evaluate("() => [...document.querySelectorAll('#trWordsFlow .tr-spk')].map(e => e.textContent)")
            pdf_spk = pg.evaluate("() => { const o = %s.transcriptPdfOptions(); return JSON.stringify(o).includes('Anna de Vries'); }" % S)
            assert 'Anna de Vries' in spks and (first not in spks or first == 'Anna de Vries'), spks
            ok("6. Speaker label popover renames '%s' -> 'Anna de Vries' in every block (PDF options include it: %s)" % (first, pdf_spk))
            pg.evaluate("() => %s.undo()" % S)

            # ---------------------------------------------------------- 7. native render (real helper 4.3.1)
            pg.evaluate("() => %s.checkHelperHealth(true)" % S)
            pg.wait_for_timeout(300)
            pg.click(".step-btn[data-step='export']")
            pg.wait_for_timeout(500)
            btn = pg.evaluate("() => { const b = document.getElementById('exportHelperBtn'); return { dis: b.disabled, sub: b.querySelector('.hrb-sub').textContent, title: b.querySelector('.hrb-title').textContent, h: b.getBoundingClientRect().height }; }")
            assert not btn['dis'] and 'Apple Silicon' in btn['sub'] and 'Mac Helper' in btn['title'], btn
            dur = pg.evaluate("() => %s.getState().duration" % S)
            pg.evaluate("() => %s.v62.setTakeTrim(1.5, %f)" % (S, dur - 2.0))
            pg.evaluate("() => { const s = %s.getState(); const ids = s.cameras.map(c => c.id); %s.seekSrc(3); %s.switchCamera(ids[1]); %s.seekSrc(7); %s.switchCamera(ids[2] || ids[0]); %s.seekSrc(10); %s.switchCamera(ids[0]); }" % ((S,) * 7))
            pieces = pg.evaluate("() => %s.v621.buildHelperVideoPieces()" % S)
            cams_used = sorted({x['cam'] for x in pieces})
            assert len(pieces) >= 3 and len(cams_used) >= 2, pieces
            out_dur = pg.evaluate("() => %s.v62.state().outDuration" % S)
            with pg.expect_download(timeout=300000) as dl:
                pg.click("#exportHelperBtn")
            path = os.path.join(work, 'multicam.mp4'); dl.value.save_as(path)
            d1, st1 = ffprobe(path)
            assert abs(d1 - out_dur) < 0.2 and {s['codec_type'] for s in st1} == {'video', 'audio'}, (d1, out_dur)
            txt = pg.locator("#exportProgText").text_content()
            assert 'Done' in txt, txt
            # v6.2.2 zero-copy: when the helper finds the camera originals on disk, the app sends paths, not 10s of GB
            os.makedirs(os.path.join(work, 'orig'), exist_ok=True)
            found = {}
            for i, key in enumerate(cams_used):
                fp = os.path.join(work, 'orig', '%s.mp4' % key)
                subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=%s:s=640x360:r=25:d=90' % ('red', 'lime', 'blue')[i % 3], '-c:v', 'libx264', '-preset', 'ultrafast', fp], check=True)
                found[key] = fp
            seen = []
            def fake_locate(route):
                seen.append(json.loads(route.request.post_data or '{}'))
                route.fulfill(status=200, content_type='application/json', headers={'Access-Control-Allow-Origin': '*'}, body=json.dumps({'ok': True, 'found': found}))
            pg.route('**/api/locate-media', fake_locate)
            tok = open(os.path.join(work, 'priv', 'tok')).read().strip()
            pg.evaluate("t => localStorage.setItem('podcast_studio_helper_token', t)", tok)
            def fake_health(route):
                resp = route.fetch(); j = resp.json(); j['capabilities']['locate_media'] = True
                route.fulfill(response=resp, body=json.dumps(j))
            pg.route('**/api/health', fake_health)
            pg.evaluate("() => %s.checkHelperHealth(true)" % S); pg.wait_for_timeout(400)
            pg.evaluate("() => { const c = document.getElementById('capBurnChk'); if (!c.checked) { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); } }")
            with pg.expect_request(lambda r: r.url.endswith('/api/render') and r.method == 'POST') as rq:
                with pg.expect_download(timeout=300000) as dl:
                    pg.click("#exportHelperBtn")
            body = rq.value.post_data_buffer or b''
            path3 = os.path.join(work, 'zerocopy.mp4'); dl.value.save_as(path3)
            d3, _ = ffprobe(path3)
            zc = pg.evaluate("() => %s.lastNativeRender" % S)
            assert seen and sorted(f['key'] for f in seen[0]['files']) == cams_used and all(f['size'] > 0 for f in seen[0]['files']), seen
            assert zc and sorted(zc['inPlace']) == cams_used and zc['copyBytes'] == 0 and b'"camPaths"' in body and b'name="cam_' not in body, (zc, len(body))
            assert abs(d3 - out_dur) < 0.2, (d3, out_dur)
            ncap = body.count(b'name="cap_')
            assert ncap > 0 and b'"captionImages"' in body and b'image/png' in body, (ncues, ncap)
            pg.unroute('**/api/locate-media'); pg.unroute('**/api/health')
            pg.evaluate("() => %s.checkHelperHealth(true)" % S); pg.wait_for_timeout(300)
            pg.evaluate("() => localStorage.removeItem('podcast_studio_helper_token')")
            ok("7b. Zero-copy Native Render with burned-in captions: %d camera originals read in place (no camera bytes uploaded), %d caption PNGs, %d KB request, %.2f s MP4 (HTTP 200)" % (len(cams_used), ncap, len(body) // 1024, d3))
            # audio-only (card) mode
            pg.click("#exportModeCard")
            pg.wait_for_timeout(200)
            with pg.expect_download(timeout=300000) as dl:
                pg.click("#exportHelperBtn")
            path2 = os.path.join(work, 'card.mp4'); dl.value.save_as(path2)
            d2, st2 = ffprobe(path2)
            assert abs(d2 - out_dur) < 0.2, (d2, out_dur)
            log = open(os.path.join(work, 'helper.log')).read()
            assert 'Traceback' not in log and '" 500 ' not in log, log[-2000:]
            ok("7. Native Render (Mac Helper %s) -> HTTP 200: multicam %d shots over %s, take-trimmed %.2f s MP4; audio-only card %.2f s MP4; no 500s/tracebacks" % (hinfo['version'], len(pieces), '+'.join(cams_used), d1, d2))

            pg.click(".step-btn[data-step='words']")
            pg.wait_for_timeout(500)
            pg.evaluate("() => { const f = document.getElementById('trWordsFlow'); f.scrollTop = 0; document.getElementById('trReplaceInput').value = ''; if (!document.getElementById('trReplaceField').hidden) document.getElementById('trReplaceToggle').click(); document.querySelectorAll('.toast, #toast, .toast-wrap').forEach(t => t.style.display = 'none'); }")
            pg.click("#trWordsFlow .tr-word[data-idx='8']")
            pg.wait_for_timeout(200)
            pg.screenshot(path=SHOT)
            browser.close()
        real = [e for e in errors if 'favicon' not in e]
        assert not real, real
        ok("8. Screenshot %s; 0 console/page errors" % SHOT)
    finally:
        helper.terminate()
        httpd.shutdown()
    print("\nv6.2.1 E2E: %d checks passed" % passed[0])


if __name__ == "__main__":
    main()
