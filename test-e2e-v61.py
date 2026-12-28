#!/usr/bin/env python3
"""Playwright E2E test suite for Podcast Studio v6.1 UX upgrades.
Verifies:
  1. Taller audio tracks by default (>= 104px, 112px default) with gain sliders visible
  2. Razor tool (C) toggles cleanly, splits audio track on click at clicked timestamp, Esc returns to Select, and NO inline × (.clip-del) near fade handles
  3. Sticky left track headers: horizontal scroll at high zoom keeps EVERY track header (ruler spacer, cam cuts, V1..Vn, C1, G1, Main Mix, Mic tracks) pinned at left:0
  4. Cmd/Ctrl + wheel zoom preserves vertical scrollTop (never snaps to 0)
  5. Classic vertical Audio Mixer renders compact vertical channel strips side-by-side with vertical faders + live activity meters + right-docked Master strip, and meters respond during playback
  6. Grade step renders all cameras side-by-side for live comparison, defaults to Cinematic Balanced, and Auto-Match stays within conservative cinematic bounds
  7. Captures 1440x900 screenshots (timeline, mixer, grade) and verifies 1920x1072 layout + 0 console/page errors
"""
import functools, http.server, os, socketserver, threading, sys
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))

class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args): pass

def start_server():
    handler = functools.partial(QuietHandler, directory=ROOT)
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port

def main():
    httpd, port = start_server()
    url = f"http://127.0.0.1:{port}/index.html"
    errors = []
    passed = 0

    def ok(msg):
        nonlocal passed
        passed += 1
        print(f"  ok   {msg}")

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
            pg.on("console", lambda m: errors.append(f"console.error: {m.text}") if m.type == "error" else None)

            pg.goto(url, wait_until="networkidle")
            assert pg.locator("#verPill").text_content().strip() in ("v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3"), "Expected v6.1+ badge"

            # Load multicam demo (cameras + multitrack audio)
            pg.evaluate("() => window.__podcastStudio.loadMulticamDemo()")
            pg.wait_for_function("() => window.__podcastStudio.getState().tracks.length >= 2 && window.__podcastStudio.getState().cameras.length >= 2", timeout=25000)
            pg.wait_for_timeout(450)

            # Go to Cut step
            pg.locator(".step-btn[data-step='cut']").click()
            pg.wait_for_timeout(350)

            # 1. Default audio track height >= 104px (112px default) and gain sliders visible
            th_info = pg.evaluate("""() => {
                const h = window.__podcastStudio.trackHeight();
                const row = document.querySelector('#tracksContainer .track-row');
                const gain = row ? row.querySelector('.track-gain input') : null;
                return {
                    h,
                    rowH: row ? row.getBoundingClientRect().height : 0,
                    gainVisible: gain ? (getComputedStyle(gain).display !== 'none' && gain.getBoundingClientRect().height > 0) : false
                };
            }""")
            assert th_info["h"] >= 104, f"Expected default trackHeight >= 104, got {th_info}"
            assert th_info["rowH"] >= 104, f"Expected rendered track-row height >= 104, got {th_info}"
            assert th_info["gainVisible"], f"Expected gain slider visible at default height: {th_info}"
            ok(f"1. Taller default audio tracks ({th_info['h']}px, rendered {th_info['rowH']:.0f}px, gain slider visible)")

            # 2. Razor tool (C) toggles cleanly, splits audio track on click, Esc returns to Select, and NO .clip-del (×) near fade handles
            del_count = pg.locator("#tracksContainer .clip-del").count()
            assert del_count == 0, f"Expected 0 inline .clip-del buttons on audio clips, found {del_count}"
            fade_r_count = pg.locator("#tracksContainer .clip-fade-r").count()
            assert fade_r_count >= 1, "Expected fade-out handles on audio clips"

            pg.keyboard.press("c")
            pg.wait_for_timeout(100)
            assert pg.evaluate("() => window.__podcastStudio.tlTool()") == "razor", "Pressing C should activate razor tool"
            assert pg.locator("#toolRazorBtn").get_attribute("aria-pressed") == "true"

            # Click middle of first audio track canvas to split with Razor
            first_cv = pg.locator("#tracksContainer .track-row").first.locator("canvas")
            box = first_cv.bounding_box()
            before_clips = pg.evaluate("() => { const t = window.__podcastStudio.getState().tracks.find(x => !x.hidden); return (t.clips || []).length || 1; }")
            pg.mouse.move(box["x"] + box["width"] * 0.45, box["y"] + box["height"] * 0.5)
            pg.wait_for_timeout(80)
            guide_vis = pg.locator("#tlRazorGuide").is_visible()
            assert guide_vis, "Razor vertical guide should appear on hover"
            pg.mouse.click(box["x"] + box["width"] * 0.45, box["y"] + box["height"] * 0.5)
            pg.wait_for_timeout(200)
            after_clips = pg.evaluate("() => { const t = window.__podcastStudio.getState().tracks.find(x => !x.hidden); return (t.clips || []).length; }")
            assert after_clips == before_clips + 1, f"Razor click should split track: {before_clips} -> {after_clips}"
            assert pg.locator("#tracksContainer .clip-del").count() == 0, "Still 0 inline × delete buttons after split"

            pg.keyboard.press("Escape")
            pg.wait_for_timeout(80)
            assert pg.evaluate("() => window.__podcastStudio.tlTool()") == "select", "Escape should return to Select tool"
            ok(f"2. Razor tool (C) splits audio track ({before_clips}->{after_clips} clips), Esc returns to Select, 0 inline × buttons")

            # 3. Horizontal scroll at high zoom keeps EVERY track header pinned at left:0
            for _ in range(5):
                pg.locator("#zoomInBtn").click()
            pg.wait_for_timeout(120)
            pg.evaluate("""() => {
                const sc = document.getElementById('tlScroller');
                sc.scrollLeft = Math.round(sc.scrollWidth * 0.45);
            }""")
            pg.wait_for_timeout(200)
            sticky_check = pg.evaluate("""() => {
                const sc = document.getElementById('tlScroller');
                const scLeft = sc.getBoundingClientRect().left;
                const sels = '.track-head-spacer, .cam-lane-head, .vtrack-head, .caption-lane-head, .gfx-lane-head, .track-head';
                const heads = [...sc.querySelectorAll(sels)].filter(el => el.offsetParent !== null);
                const bad = [];
                for (const el of heads) {
                    const l = el.getBoundingClientRect().left;
                    if (Math.abs(l - scLeft) > 1.5) bad.push({ cls: el.className, left: l, scLeft });
                }
                return { scrollLeft: sc.scrollLeft, count: heads.length, bad };
            }""")
            assert sticky_check["scrollLeft"] > 200, f"Expected zoomed horizontal scroll > 200, got {sticky_check}"
            assert sticky_check["count"] >= 4, f"Expected >= 4 visible track headers, got {sticky_check}"
            assert len(sticky_check["bad"]) == 0, f"Non-sticky headers found: {sticky_check['bad']}"
            ok(f"3. All {sticky_check['count']} track headers (video + audio) stay pinned at left:0 at scrollLeft={sticky_check['scrollLeft']}")

            # Capture Timeline screenshot (showing taller audio tracks, Razor tool, split clip with safe fade handles, sticky headers while scrolled)
            pg.screenshot(path="/workspace/ps-v61-timeline.png")

            # 4. Vertical scrollTop preserved on Ctrl/Meta + wheel zoom
            pg.evaluate("""() => {
                const sc = document.getElementById('tlScroller');
                sc.scrollTop = Math.min(220, sc.scrollHeight - sc.clientHeight);
            }""")
            pg.wait_for_timeout(120)
            st_before = pg.evaluate("() => document.getElementById('tlScroller').scrollTop")
            assert st_before > 40, f"Expected sc.scrollTop > 40 before zoom, got {st_before}"
            tl_box = pg.locator("#tlScroller").bounding_box()
            pg.mouse.move(tl_box["x"] + tl_box["width"] * 0.6, tl_box["y"] + tl_box["height"] * 0.65)
            pg.evaluate("""() => {
                const wrap = document.getElementById('timelineWrap');
                const rect = wrap.getBoundingClientRect();
                for (let i = 0; i < 4; i++) {
                    wrap.dispatchEvent(new WheelEvent('wheel', {
                        deltaY: -120, ctrlKey: true, clientX: rect.left + rect.width * 0.6, clientY: rect.top + rect.height * 0.65,
                        bubbles: true, cancelable: true
                    }));
                }
            }""")
            pg.wait_for_timeout(250)
            st_after = pg.evaluate("() => document.getElementById('tlScroller').scrollTop")
            assert abs(st_after - st_before) <= 4, f"scrollTop snapped during Ctrl+wheel zoom! before={st_before}, after={st_after}"
            ok(f"4. Ctrl/Cmd + wheel zoom preserves scrollTop ({st_before:.0f}px -> {st_after:.0f}px)")

            # 5. Classic vertical Audio Mixer (Sync & Audio step) + live activity meters
            pg.locator(".step-btn[data-step='sync']").click()
            pg.wait_for_timeout(350)
            mx_info = pg.evaluate("""() => {
                const strips = [...document.querySelectorAll('#mixerStripsGrid .mx-strip')];
                const master = document.getElementById('mixerMasterStrip');
                const rects = strips.map(s => s.getBoundingClientRect());
                const sideBySide = rects.length >= 2 && rects[1].left > rects[0].left && Math.abs(rects[1].top - rects[0].top) < 8;
                const vertical = rects.length >= 1 && rects[0].height > rects[0].width;
                const hasMeters = strips.every(s => !!s.querySelector('.mx-meter-col .mx-meter-fill'));
                const hasFaders = strips.every(s => !!s.querySelector('.mx-fader-wrap .mx-fader-thumb'));
                return {
                    count: strips.length,
                    sideBySide,
                    vertical,
                    hasMeters,
                    hasFaders,
                    masterVisible: master ? master.getBoundingClientRect().width > 120 : false,
                    stripW: rects[0] ? Math.round(rects[0].width) : 0,
                    stripH: rects[0] ? Math.round(rects[0].height) : 0,
                };
            }""")
            assert mx_info["count"] >= 2, f"Expected >= 2 mixer strips, got {mx_info}"
            assert mx_info["sideBySide"], f"Expected vertical channel strips arranged side-by-side: {mx_info}"
            assert mx_info["vertical"], f"Expected taller-than-wide vertical strips: {mx_info}"
            assert mx_info["hasMeters"] and mx_info["hasFaders"], f"Missing faders or meters: {mx_info}"
            assert mx_info["masterVisible"], f"Master strip not visible: {mx_info}"

            # Seek to active speech moment and trigger meter update
            pg.evaluate("""() => {
                const st = window.__podcastStudio.getState();
                st.playheadSrc = Math.min(3.5, st.duration * 0.4);
                window.__podcastStudio.updateMixerMeters();
            }""")
            pg.wait_for_timeout(150)
            meter_max = pg.evaluate("""() => {
                const fills = [...document.querySelectorAll('#mixerStripsGrid .mx-meter-fill, #mxMasterMeterFill')];
                return Math.max(0, ...fills.map(f => parseFloat(f.style.height) || 0));
            }""")
            assert meter_max > 0, f"Expected live meter activity > 0%, got {meter_max}"
            ok(f"5. Classic vertical Audio Mixer ({mx_info['count']} strips {mx_info['stripW']}x{mx_info['stripH']}px side-by-side + Master strip, live meter {meter_max:.1f}%)")

            pg.screenshot(path="/workspace/ps-v61-mixer.png")

            # 6. Grade step: side-by-side multi-camera comparison + Cinematic Balanced default + Auto-Match guardrails
            pg.locator(".step-btn[data-step='grade']").click()
            pg.wait_for_timeout(500)
            gr_info = pg.evaluate("""() => {
                const tiles = [...document.querySelectorAll('#gradeCompareGrid .grade-cmp-tile')];
                const rects = tiles.map(t => t.getBoundingClientRect());
                const sideBySide = rects.length >= 2 && rects[1].left > rects[0].left && Math.abs(rects[1].top - rects[0].top) < 12;
                const refVal = document.getElementById('gradeRefSel').value;
                return { count: tiles.length, sideBySide, refVal };
            }""")
            assert gr_info["count"] >= 2, f"Expected >= 2 side-by-side camera tiles, got {gr_info}"
            assert gr_info["sideBySide"], f"Expected cameras displayed side-by-side in Grade: {gr_info}"
            assert gr_info["refVal"] == "cinematic", f"Expected default Grade target 'cinematic', got {gr_info['refVal']}"

            # Run Auto-Match All Cameras and verify conservative cinematic bounds
            pg.evaluate("() => window.__podcastStudio.autoMatchAll()")
            pg.wait_for_timeout(700)
            bounds_ok = pg.evaluate("""() => {
                const cams = window.__podcastStudio.getState().cameras;
                return cams.map(c => {
                    const g = c.grade || {};
                    return {
                        id: c.id,
                        exp: g.exposure || 0,
                        temp: g.temperature || 0,
                        tint: g.tint || 0,
                        con: g.contrast || 0,
                        sat: g.saturation || 0,
                        ok: Math.abs(g.exposure || 0) <= 0.46 && Math.abs(g.temperature || 0) <= 18.5 && Math.abs(g.tint || 0) <= 18.5
                    };
                });
            }""")
            assert all(b["ok"] for b in bounds_ok), f"Auto-Match exceeded conservative cinematic bounds: {bounds_ok}"
            ok(f"6. Grade side-by-side comparison ({gr_info['count']} cams), Cinematic Balanced default, Auto-Match within conservative bounds")

            pg.screenshot(path="/workspace/ps-v61-grade.png")

            # 7. Check 1920x1072 layout has 0 document scroll
            pg.set_viewport_size({"width": 1920, "height": 1072})
            pg.wait_for_timeout(200)
            doc_h = pg.evaluate("() => ({ sh: document.documentElement.scrollHeight, ih: window.innerHeight })")
            assert doc_h["sh"] <= doc_h["ih"] + 2, f"Expected locked 100dvh at 1920x1072, got {doc_h}"
            ok("7. 1920x1072 viewport stays cleanly locked at 100dvh")

            assert not errors, f"Console/page errors: {errors}"
            ok("8. Zero console/page errors")
            browser.close()
    finally:
        httpd.shutdown()

    print(f"\nAll {passed} v6.1 Playwright E2E checks passed!")

if __name__ == "__main__":
    main()
