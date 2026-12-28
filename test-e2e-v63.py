#!/usr/bin/env python3
"""Playwright E2E for Podcast Studio v6.3 (+ the REAL Mac Helper 4.5.0) — all 12 requested upgrades + exports.
  1. Responsive playback: mute / solo / fader / razor while playing react in < 50 ms (streaming live engine, same graph)
  2. Dot-and-curve fades: drag the corner dot -> raised-cosine curve over the waveform; double-click resets
  3. Master default = YouTube -14 LUFS (with the clean -1.0 dBTP limiter)
  4. Picture & Video Inserts live in the Graphics tab (+ Lower Third .mov button), not in the transcript
  5. Transcribe pops out into a floating, draggable, resizable window that survives step changes; Dock puts it back
  6. Transcription progress sits INSIDE the transcript box and disappears after success; errors are dismissible
  7. Transcript clustered in lines; double-click edits the whole line (captions follow)
  8. Editing a caption on the timeline (C1) rewrites the transcript
  9. Captions lane is the top lane of the timeline
 10. Second Screen: popup with a live duplicate of the program preview, the small preview keeps running
 11. Pre-rendered transparent lower third (ProRes 4444 .mov): helper alpha proxy (VP9 webm), see-through in the monitor,
     sent to Native Render as a transparent overlay
 12. Export tab: transcript .txt / plain / .json; Adobe Premiere Pro FCP7 XML (+ .srt) parses and is picture-only
     for cameras. Screenshots + 0 console errors.
Synthetic media only (built-in multicam demo + ffmpeg lavfi), never real recordings.
"""
import importlib.util, json, os, subprocess, sys, tempfile, time
import xml.etree.ElementTree as ET
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("e2e621", os.path.join(ROOT, "test-e2e-v621.py"))
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)
SHOTS = os.environ.get("PS_SHOTS", "/workspace/podcast-studio-work/shots")
S = "window.__podcastStudio"


def make_lower_third(path):
    # transparent 1280x720 ProRes 4444 with a green bar in the lower third (alpha built with geq: bar opaque, rest clear)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "color=c=lime:s=1280x720:r=25:d=4,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(between(X,80,799)*between(Y,520,659),255,0)'",
                    "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", path], check=True)


def main():
    os.makedirs(SHOTS, exist_ok=True)
    httpd, port = E.start_server()
    url = "http://127.0.0.1:%d/index.html" % port
    work = tempfile.mkdtemp(prefix="ps-v63-")
    helper, hinfo = E.start_helper(work)
    assert hinfo.get("version") == "4.5.0", hinfo
    lt_path = os.path.join(work, "Lower third Anna.mov")
    make_lower_third(lt_path)
    errors, passed = [], [0]
    downloads = []
    shots = []

    def ok(msg):
        passed[0] += 1
        print("  ok   " + msg, flush=True)

    def ev(js, arg=None):
        return pg.evaluate(js, arg) if arg is not None else pg.evaluate(js)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: errors.append("pageerror: %s" % e))
            pg.on("console", lambda m: errors.append("console.error: %s" % m.text) if m.type == "error" else None)
            pg.on("download", lambda d: downloads.append(d))
            pg.goto(url, wait_until="networkidle")
            assert pg.locator("#verPill").text_content().strip() == "v6.3"
            tok = open(os.path.join(work, "priv", "tok")).read().strip()
            ev("t => localStorage.setItem('podcast_studio_helper_token', t)", tok)
            ev("() => %s.loadMulticamDemo()" % S)
            pg.wait_for_function("() => %s.getState().tracks.length >= 2 && %s.getState().cameras.length >= 2" % (S, S), timeout=60000)
            pg.wait_for_timeout(600)
            words, t = [], 0.4
            txt = ("Welkom bij Koffie en Kabels de podcast over techniek en koffie . Vandaag praten we over kabels en microfoons "
                   "en waarom goede kabels belangrijk zijn voor je geluid . Ja precies en ook over koffie natuurlijk want zonder koffie geen podcast").split()
            for i, w in enumerate(txt):
                if w == '.':
                    t += 2.2
                    continue
                words.append({'text': w, 'start': round(t, 2), 'end': round(t + 0.32, 2), 'speaker': 'Anna' if i < 30 else 'Bram'})
                t += 0.42
            ev("w => %s.setTranscript({ language: 'nl', words: w })" % S, words)
            pg.click(".step-btn[data-step='words']")
            pg.wait_for_timeout(500)
            if ev("() => document.getElementById('transcriptPanel').hidden"):
                pg.click("#transcriptToggleBtn")
                pg.wait_for_timeout(200)
            assert ev("() => %s.v63.checkHelper()" % S)

            # ------------------------------------------------------------ 1. responsive playback
            full_ms = ev("""() => { const S = window.__podcastStudio; const id = S.getState().tracks.find(t => !t.hidden && !t.isMainMix).id;
                const t = performance.now(); S.v62.setTrackGain(id, 0.5); const ms = performance.now() - t; S.v62.setTrackGain(id, 0); return ms; }""")
            pg.click("#playBtn")
            pg.wait_for_function("() => %s.isPlaying() && %s.v63.streaming()" % (S, S), timeout=10000)
            pg.wait_for_function("() => %s.getState().playheadSrc > 0.6" % S, timeout=10000)
            eng0 = ev("() => %s.liveAudio().id" % S)
            timing = ev("""async () => {
                const S = window.__podcastStudio, out = {};
                const frame = () => new Promise(r => requestAnimationFrame(() => r()));
                const vis = S.getState().tracks.filter(t => !t.hidden);
                const mics = vis.filter(t => !t.isMainMix);
                const rowOf = id => vis.findIndex(t => t.id === id);
                const measure = async (name, fn) => { await frame(); const t = performance.now(); fn(); out[name] = performance.now() - t; await frame(); out[name + 'Frame'] = performance.now() - t; };
                await measure('mute', () => document.querySelectorAll("button.trk-btn[title='Mute track']")[rowOf(mics[0].id)].click());
                out.muteTarget = S.liveAudio().tracks[mics[0].id].target;
                await measure('solo', () => document.querySelectorAll("button.trk-btn[title='Solo track']")[rowOf(mics[1].id)].click());
                out.soloTargets = [S.liveAudio().tracks[mics[0].id].target, S.liveAudio().tracks[mics[1].id].target];
                await measure('unsolo', () => document.querySelectorAll("button.trk-btn[title='Solo track']")[rowOf(mics[1].id)].click());
                await measure('unmute', () => document.querySelectorAll("button.trk-btn[title='Mute track']")[rowOf(mics[0].id)].click());
                const fader = document.querySelectorAll('.track-gain input')[rowOf(mics[1].id)];
                await measure('fader', () => { fader.value = '6'; fader.dispatchEvent(new Event('input', { bubbles: true })); });
                await frame(); await frame();
                out.faderTarget = S.liveAudio().tracks[mics[1].id].target;
                const clipsBefore = S.v62.state().tracks.reduce((n, t) => n + (t.clips ? t.clips.length : 1), 0);
                await measure('razor', () => document.getElementById('splitClipBtn').click());
                out.clipsAdded = S.v62.state().tracks.reduce((n, t) => n + (t.clips ? t.clips.length : 1), 0) - clipsBefore;
                out.toast = document.querySelector('.toast') ? document.querySelector('.toast').innerText : '';
                out.ph = S.getState().playheadSrc;
                out.engine = S.liveAudio().id; out.playing = S.isPlaying(); out.pending = S.masterPending ? S.masterPending() : null;
                return out;
            }""")
            assert timing["muteTarget"] == 0 and timing["soloTargets"][0] == 0 and timing["soloTargets"][1] > 0.99, timing
            assert abs(timing["faderTarget"] - 1.9953) < 0.01, timing
            assert timing["clipsAdded"] >= 1 and timing["playing"] and timing["engine"] == eng0, timing
            worst = max(timing[k] for k in ("mute", "solo", "unsolo", "unmute", "fader", "razor"))
            assert worst < 50, timing
            assert max(timing[k + "Frame"] for k in ("mute", "solo", "fader", "razor")) < 120, timing
            pg.click("#playBtn")
            pg.wait_for_function("() => !%s.isPlaying()" % S)
            ok("1. While playing: mute %.1f ms, solo %.1f ms, fader %.1f ms, razor %.1f ms (worst %.1f ms < 50; next frame <= %.0f ms) on the SAME streaming graph #%s — a full offline re-render costs %.0f ms here (that is what froze the screen before)"
               % (timing["mute"], timing["solo"], timing["fader"], timing["razor"], worst, max(timing[k + "Frame"] for k in ("mute", "solo", "fader", "razor")), eng0, full_ms))
            ev("() => %s.undo()" % S)
            pg.wait_for_timeout(300)

            # ------------------------------------------------------------ 2. dot + curve fades
            box = pg.locator(".aclip-box").first
            box.scroll_into_view_if_needed()
            dot = box.locator(".clip-fade-l.fade-dot")
            db = dot.bounding_box()
            assert db, "fade dot missing"
            pg.mouse.move(db["x"] + db["width"] / 2, db["y"] + db["height"] / 2)
            pg.mouse.down()
            for k in range(1, 9):
                pg.mouse.move(db["x"] + db["width"] / 2 + k * 10, db["y"] + db["height"] / 2)
            tip = ev("() => { const t = document.querySelector('.aclip-box .fade-tip:not([hidden])'); return t ? t.textContent : ''; }")
            pg.mouse.up()
            pg.wait_for_timeout(300)
            fade = ev("""() => { const S = window.__podcastStudio; for (const t of S.v62.state().tracks) for (const c of (t.clips || [])) if (c.fadeIn > 0) return { tid: t.id, fadeIn: c.fadeIn }; return null; }""")
            path_d = ev("() => { const p = document.querySelector('.aclip-box .clip-fade-svg .fade-line'); return p ? p.getAttribute('d') : ''; }")
            assert fade and fade["fadeIn"] > 0.05 and path_d.count("L") >= 20 and "Fade in" in tip, (fade, path_d[:60], tip)
            ys = [float(seg.split()[1]) for seg in path_d[1:].split("L")]
            mid = ys[len(ys) // 2]
            assert ys[0] > 99 and ys[-1] < 1 and 40 < mid < 60 and abs(ys[1] - ys[0]) < abs(ys[len(ys) // 2 + 1] - ys[len(ys) // 2]), ys[:5]
            dot_set = ev("() => document.querySelector('.aclip-box .clip-fade-l.fade-dot').classList.contains('set')")
            pg.locator(".aclip-box").first.locator(".clip-fade-l.fade-dot").dblclick()
            pg.wait_for_timeout(250)
            fade2 = ev("""() => { for (const t of window.__podcastStudio.v62.state().tracks) for (const c of (t.clips || [])) if (c.fadeIn > 0) return c.fadeIn; return 0; }""")
            assert dot_set and fade2 == 0
            ok("2. Dragged the corner dot: fade-in %.2f s ('%s'), raised-cosine curve (%d points, slow-fast-slow) drawn over the waveform; double-click reset it" % (fade["fadeIn"], tip, len(ys)))

            # ------------------------------------------------------------ 3. master default
            m = ev("() => %s.getState().mastering" % S)
            sel = ev("() => [document.getElementById('masterModeSel').value, document.getElementById('targetLufsSel').value, document.getElementById('targetLufsWrap').hidden]")
            assert m["masterMode"] == "lufs" and m["targetLufs"] == -14 and m["truePeakCeilingDb"] == -1.0 and sel[0] == "lufs" and sel[1] == "-14" and not sel[2], (m, sel)
            ok("3. Master default: Loudness Target -14 LUFS (YouTube), clean limiter ceiling -1.0 dBTP")

            # ------------------------------------------------------------ 4. inserts in Graphics
            assert ev("() => !document.querySelector('#transcriptPanel #mediaPanel') && !document.querySelector('#transcriptPanel #addInsertBtn')")
            pg.click("#gfxToggleBtn")
            pg.wait_for_timeout(300)
            g = ev("""() => { const gp = document.getElementById('graphicsPanel'), mp = document.getElementById('mediaPanel');
                const vis = e => !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
                return { inGfx: gp.contains(mp), open: mp.open, ins: vis(document.getElementById('addInsertBtn')), lt: vis(document.getElementById('addLowerThirdMovBtn')), head: vis(document.getElementById('gfxAddLtMov')) }; }""")
            assert g["inGfx"] and g["ins"] and g["lt"] and g["head"], g
            ev("() => document.getElementById('mediaPanel').scrollIntoView({ block: 'center' })")
            pg.wait_for_timeout(150)
            shot = os.path.join(SHOTS, "v63-graphics-tab.png"); pg.screenshot(path=shot); shots.append(shot)
            pg.click("#gfxToggleBtn")
            pg.wait_for_timeout(200)
            ok("4. Picture & Video Inserts + '＋ Lower Third (.mov alpha)' live in the Graphics tab; the transcript has none")

            # ------------------------------------------------------------ 6. progress inside the transcript box
            ev("() => %s.v63.sttBusy(true, 'Transcribing… 40%%', 0.4)" % S)
            pr = ev("""() => { const w = document.getElementById('trProgWrap'), f = document.getElementById('trWordsFlow');
                return { inBox: document.getElementById('trBox').contains(w), vis: !w.hidden && w.getClientRects().length > 0, above: w.getBoundingClientRect().bottom <= f.getBoundingClientRect().top + 1,
                         h: w.getBoundingClientRect().height, flowH: f.getBoundingClientRect().height }; }""")
            assert pr["inBox"] and pr["vis"] and pr["above"] and pr["h"] < 60 and pr["flowH"] > 200, pr
            ev("() => %s.v63.sttBusy(false, 'Done — %d words', 1, 'done')" % (S, len(words)))
            gone = ev("() => %s.v63.sttProgress()" % S)
            assert gone["hidden"], gone
            ev("() => %s.v63.sttBusy(false, 'Transcription failed: test error', 0, 'error')" % S)
            err = ev("() => { const w = document.getElementById('trProgWrap'); return { vis: !w.hidden, cls: w.className, x: !document.getElementById('trProgDismiss').hidden }; }")
            assert err["vis"] and "error" in err["cls"] and err["x"], err
            pg.click("#trProgDismiss")
            assert ev("() => %s.v63.sttProgress().hidden" % S)
            ok("6. Progress bar sits inside the transcript box (%.0f px tall, transcript %.0f px below it) and disappears after success; errors show a dismissible banner" % (pr["h"], pr["flowH"]))

            # ------------------------------------------------------------ 7. lines + whole-line edit
            lines = ev("() => %s.v63.lines()" % S)
            n_dom = ev("() => document.querySelectorAll('#trWordsFlow .tr-line').length")
            assert len(lines) == n_dom and len(lines) >= 5 and all(l["to"] - l["from"] < 8 for l in lines), (len(lines), n_dom)
            li = 2
            first_idx = lines[li]["from"]
            pg.dblclick("#trWordsFlow .tr-word[data-idx='%d']" % first_idx)
            pg.wait_for_selector("#trWordsFlow .tr-line[data-line='%d'] textarea.tr-line-input" % li)
            val = pg.input_value("textarea.tr-line-input")
            assert val == lines[li]["text"], (val, lines[li])
            nwords_before = len(ev("() => %s.transcript().words" % S))
            pg.fill("textarea.tr-line-input", "Nieuwe regel helemaal anders")
            pg.keyboard.press("Enter")
            pg.wait_for_timeout(300)
            tw = ev("() => %s.transcript().words.map(w => w.text).join(' ')" % S)
            cues = ev("() => %s.captionCues().map(c => c.text).join(' | ')" % S)
            nwords_after = len(ev("() => %s.transcript().words" % S))
            assert "Nieuwe regel helemaal anders" in tw and "Nieuwe regel helemaal anders" in cues.replace(" | ", " "), (tw[:200], cues[:200])
            assert nwords_after == nwords_before - (lines[li]["to"] - lines[li]["from"] + 1) + 4
            ok("7. %d transcript lines; double-click opened line %d ('%s') as one text field; replaced -> transcript + captions updated (%d -> %d words)" % (len(lines), li, val, nwords_before, nwords_after))

            # ------------------------------------------------------------ 9. captions lane on top
            lane = ev("""() => { const c = document.getElementById('captionLaneRow'), cam = document.getElementById('camLaneRow'), tr = document.querySelector('#tracksContainer .track-row');
                return { vis: !c.hidden, order: !!(c.compareDocumentPosition(cam) & Node.DOCUMENT_POSITION_FOLLOWING), cTop: c.getBoundingClientRect().top, camTop: cam.hidden ? 1e9 : cam.getBoundingClientRect().top, trTop: tr ? tr.getBoundingClientRect().top : 1e9 }; }""")
            assert lane["vis"] and lane["order"] and lane["cTop"] < lane["camTop"] and lane["cTop"] < lane["trTop"], lane
            ok("9. Captions lane (C1) is the top lane of the timeline (y=%.0f, above camera lane and audio tracks)" % lane["cTop"])

            # ------------------------------------------------------------ 8. caption edit -> transcript
            pills = pg.locator("#captionLaneRow .c1-pill")
            assert pills.count() >= 3
            target_pill = pills.nth(1)
            target_pill.scroll_into_view_if_needed()
            target_pill.dblclick()
            pg.wait_for_selector("input.c1-inline-input")
            pg.fill("input.c1-inline-input", "Koffie maakt alles beter")
            pg.keyboard.press("Enter")
            pg.wait_for_timeout(300)
            tw2 = ev("() => %s.transcript().words.map(w => w.text).join(' ')" % S)
            sync = ev("() => %s.v63.lastCueSync()" % S)
            dom_has = ev("() => document.getElementById('trWordsFlow').textContent.includes('Koffie maakt alles beter')")
            assert "Koffie maakt alles beter" in tw2 and sync and dom_has, (tw2[:300], sync)
            ok("8. Edited a caption on the C1 timeline lane -> transcript words %d..%d rewritten to 'Koffie maakt alles beter' (transcript panel updated)" % (sync["from"], sync["to"]))
            shot = os.path.join(SHOTS, "v63-timeline.png"); pg.screenshot(path=shot); shots.append(shot)

            # ------------------------------------------------------------ 5. pop-out transcript
            pg.click("#trPopBtn")
            pg.wait_for_timeout(250)
            f0 = ev("() => %s.v63.trFloat()" % S)
            pos = ev("() => getComputedStyle(document.getElementById('transcriptPanel')).position")
            assert f0["on"] and pos == "fixed" and ev("() => !!document.getElementById('trSlot')"), (f0, pos)
            bar = pg.locator("#trFloatBar").bounding_box()
            pg.mouse.move(bar["x"] + 160, bar["y"] + bar["height"] / 2); pg.mouse.down()
            pg.mouse.move(bar["x"] + 60, bar["y"] + bar["height"] / 2 + 60, steps=6); pg.mouse.up()
            f1 = ev("() => %s.v63.trFloat()" % S)
            se = pg.locator("#transcriptPanel .tr-rz-se").bounding_box()
            pg.mouse.move(se["x"] + 7, se["y"] + 7); pg.mouse.down()
            pg.mouse.move(se["x"] + 7 - 80, se["y"] + 7 - 60, steps=6); pg.mouse.up()
            f2 = ev("() => %s.v63.trFloat()" % S)
            assert abs((f1["rect"]["x"] - f0["rect"]["x"]) + 100) < 3 and abs((f1["rect"]["y"] - f0["rect"]["y"]) - 60) < 3, (f0, f1)
            assert abs((f2["rect"]["w"] - f1["rect"]["w"]) + 80) < 3 and abs((f2["rect"]["h"] - f1["rect"]["h"]) + 60) < 3, (f1, f2)
            shot = os.path.join(SHOTS, "v63-transcribe-popout.png"); pg.screenshot(path=shot); shots.append(shot)
            pg.click(".step-btn[data-step='sync']")
            pg.wait_for_timeout(300)
            vis_other = ev("() => { const r = document.getElementById('transcriptPanel').getBoundingClientRect(); return getComputedStyle(document.getElementById('transcriptPanel')).display !== 'none' && r.width > 300; }")
            assert vis_other
            pg.click(".step-btn[data-step='words']")
            pg.wait_for_timeout(200)
            pg.click("#trDockBtn")
            pg.wait_for_timeout(250)
            docked = ev("() => !!document.querySelector('.panel-body-words #transcriptPanel') && !document.getElementById('trSlot') && !%s.v63.trFloat().on" % S)
            assert docked
            ok("5. ⧉ Pop out: floating transcript window, dragged (-100,+60 px) and resized (-80x-60 px) by its corner, stays open on another step; ⤓ Dock puts it back")

            # ------------------------------------------------------------ 10. second screen
            with ctx.expect_page() as pinfo:
                pg.click("#secondScreenBtn")
            pop = pinfo.value
            pop.wait_for_function("() => { const v = document.getElementById('mon'); return v && v.srcObject && v.videoWidth > 0; }", timeout=10000)
            dims = pop.evaluate("() => { const v = document.getElementById('mon'); return [v.videoWidth, v.videoHeight, document.title]; }")
            ss = ev("() => %s.v63.secondScreen()" % S)
            pg.click("#playBtn")
            pg.wait_for_function("() => %s.isPlaying()" % S)
            t1 = pop.evaluate("() => document.getElementById('mon').currentTime")
            pg.wait_for_timeout(900)
            t2 = pop.evaluate("() => document.getElementById('mon').currentTime")
            small = ev("() => { const c = document.getElementById('pgmCanvas'); const r = c.getBoundingClientRect(); return r.width > 100 && r.height > 50 && !c.closest('[hidden]'); }")
            pg.click("#playBtn")
            assert ss["open"] and ss["tracks"] == 1 and t2 > t1 and small, (ss, t1, t2, small)
            pg.click("#secondScreenBtn")
            pg.wait_for_timeout(300)
            assert pop.is_closed() and not ev("() => %s.v63.secondScreen().open" % S)
            ok("10. 🖥 Second Screen: popup '%s' shows the live program at %dx%d (stream advanced %.2f s while playing) and the small preview keeps running; clicking again closes it" % (dims[2], dims[0], dims[1], t2 - t1))

            # ------------------------------------------------------------ 11. transparent lower third
            ev("() => %s.seekSrc(3)" % S)
            pg.set_input_files("#lowerThirdMovInput", lt_path)
            pg.wait_for_function("() => %s.v62.state().mediaInserts.some(i => i.alpha && i.linked)" % S, timeout=60000)
            ins = ev("() => %s.v62.state().mediaInserts.find(i => i.alpha)" % S)
            asset = ev("id => %s.v63.insertAsset(id)" % S, ins["id"])
            assert ins["layout"] == "overlay" and ins["lowerThird"] and abs(ins["duration"] - 4) < 0.2 and ins["fade"] == "cut", ins
            assert asset and asset["proxied"] and asset["alphaPreview"] and asset["ok"], asset
            ev("() => %s.seekSrc(%f)" % (S, ins["start"] + 1.0))
            pg.wait_for_timeout(1200)
            px = ev("""() => { const c = document.getElementById('pgmCanvas'), x = c.getContext('2d'); const W = c.width, H = c.height;
                const at = (fx, fy) => Array.from(x.getImageData(Math.round(fx * W), Math.round(fy * H), 1, 1).data);
                return { bar: at(0.3, 0.82), top: at(0.5, 0.25), W, H }; }""")
            bar_c, top_c = px["bar"], px["top"]
            assert bar_c[1] > 170 and bar_c[0] < 110 and bar_c[2] < 110, px
            assert not (top_c[1] > 170 and top_c[0] < 110 and top_c[2] < 110) and max(top_c[:3]) > 25, px
            plan = ev("() => %s.v62.helperPlan()" % S)
            ov = [o for o in plan["overlays"] if o.get("ref") == ins["id"]]
            assert ov and ov[0]["layout"] == "overlay" and ov[0]["alpha"] is True, plan["overlays"]
            ok("11. ProRes 4444 lower third: helper made a transparent VP9 preview, B1 insert 'overlay' (%.1f s, no fade); monitor shows the green bar %s over the picture %s (no black box); Native Render plan carries it as an alpha overlay" % (ins["duration"], bar_c[:3], top_c[:3]))

            # ------------------------------------------------------------ 12. exports
            pg.click(".step-btn[data-step='export']")
            pg.wait_for_timeout(500)
            card = ev("""() => { const c = document.getElementById('transcriptExportCard'); const ids = ['exportTxtBtn','exportTxtPlainBtn','exportTrJsonBtn','exportSrtBtn','exportVttBtn','exportAssBtn','exportPdfBtn'];
                return ids.every(id => c.contains(document.getElementById(id))) && !!document.getElementById('premiereExportCard') && c.getClientRects().length > 0; }""")
            assert card
            def grab(btn, n=1, timeout=15000):
                start = len(downloads)
                pg.click(btn)
                t0 = time.time()
                while len(downloads) < start + n and time.time() - t0 < timeout / 1000:
                    pg.wait_for_timeout(100)
                got = downloads[start:]
                res = {}
                for d in got:
                    pth = os.path.join(work, d.suggested_filename); d.save_as(pth); res[d.suggested_filename] = open(pth, encoding="utf-8").read()
                return res
            tx = grab("#exportTxtBtn")
            (txn, txv), = tx.items()
            assert txn.endswith("transcript.txt") and "Anna:" in txv and "Koffie maakt alles beter" in txv and "[00:0" in txv, txv[:200]
            pl = grab("#exportTxtPlainBtn")
            (pln, plv), = pl.items()
            assert "Anna:" not in plv and "[" not in plv and "Nieuwe regel helemaal anders" in plv, plv[:200]
            js = grab("#exportTrJsonBtn")
            (jsn, jsv), = js.items()
            jj = json.loads(jsv)
            assert jj["words"] and all("start" in w and "srcStart" in w for w in jj["words"]), jsv[:200]
            pr_files = grab("#exportPremiereBtn", n=2, timeout=20000)
            xml_name = [k for k in pr_files if k.endswith("Premiere.xml")][0]
            srt_name = [k for k in pr_files if k.endswith(".srt")]
            root = ET.fromstring(pr_files[xml_name].encode("utf-8"))
            seq = root.find("sequence")
            vt = seq.findall("media/video/track"); at = seq.findall("media/audio/track")
            cam_audio = sum(1 for t in vt for c in t.findall("clipitem") if c.find("file/media/audio") is not None)
            v1 = vt[0].findall("clipitem")
            dur = int(seq.findtext("duration"))
            assert root.tag == "xmeml" and root.get("version") == "5" and len(vt) >= 2 and len(at) >= 1 and cam_audio == 0, (len(vt), len(at), cam_audio)
            ends = [(int(c.findtext("start")), int(c.findtext("end"))) for c in v1]
            assert ends[0][0] == 0 and 0 < ends[-1][1] <= dur and all(ends[i][0] >= ends[i - 1][1] for i in range(1, len(ends))), (dur, ends)
            assert [t.findtext("enabled") for t in vt[1:]] == ["FALSE"] * (len(vt) - 1)
            assert srt_name and "-->" in pr_files[srt_name[0]]
            lp = ev("() => %s.v63.lastPremiere()" % S)
            assert lp and lp["file"] == xml_name
            ok("12. Export tab: %s, %s, %s; Premiere: %s (xmeml v5, %s fps, V1 program + %d angle tracks off, %d audio tracks, cameras picture-only) + %s" % (txn, pln, jsn, xml_name, seq.findtext("rate/timebase"), len(vt) - 1, len(at), srt_name[0]))

            pg.click(".step-btn[data-step='words']")
            pg.wait_for_timeout(300)
            assert not errors, errors[:5]
            ok("13. Screenshots: %s; 0 console/page errors" % ", ".join(shots))
            browser.close()
    finally:
        helper.terminate()
        httpd.shutdown()
    print("\nv6.3 E2E: %d checks passed" % passed[0])


if __name__ == "__main__":
    main()
