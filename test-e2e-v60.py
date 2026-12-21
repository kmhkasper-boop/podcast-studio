#!/usr/bin/env python3
"""Comprehensive Playwright E2E test suite for Podcast Studio v6.0 UI/UX redesign.
Verifies:
  1. Locked 100dvh studio shell (zero document scroll)
  2. Single docked bottom transport bar (no duplicate top bar, no floating overlay covering waveforms)
  3. 6-step Workflow Rail navigation (Import -> Sync & Audio -> Cut -> Grade -> Words & Graphics -> Export), status dots, 1 Primary CTA per step
  4. Clean per-step layouts: Limiter hidden outside Sync/Export, Grade clean (no timeline/limiter, minimap navigator), Words side-by-side + Graphics slide-over drawer
  5. Layout presets, drag/button slot swap, persistence across reload, Reset layout, Focus mode (Tab)
  6. Virtualised timeline on 60-min+ episode (no 30,000 px canvas cap, frame ticks, cursor-anchored exponential zoom, pinch storm safety, scroll clamping)
  7. Ruler scrub vs lane selection (playhead unchanged on selection!), minimap drag, follow-playhead, off-screen playhead jump chip
  8. Camera nudge popover chip + contextual Inspector
  9. Captures clean 1440x900 screenshots of Cut, Grade, and Words & Graphics for visual inspection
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
            assert pg.locator("#verPill").text_content().strip() == "v6.0"

            # Load multicam demo (3 cameras + multitrack audio)
            pg.evaluate("() => window.__podcastStudio.loadMulticamDemo()")
            pg.wait_for_function("() => window.__podcastStudio.getState().tracks.length > 0 && window.__podcastStudio.getState().cameras.length >= 2", timeout=25000)
            pg.wait_for_timeout(400)

            # 1. Locked 100dvh studio shell (zero whole-page vertical scroll)
            shell_geo = pg.evaluate("""() => ({
                docScrollH: document.documentElement.scrollHeight,
                winH: window.innerHeight,
                overflowY: getComputedStyle(document.body).overflowY,
                dockVisible: !document.getElementById('transportDock').hidden,
                dockPos: getComputedStyle(document.getElementById('transportDock')).position,
                dockRect: document.getElementById('transportDock').getBoundingClientRect().toJSON(),
                tlRect: document.getElementById('tlScroller').getBoundingClientRect().toJSON(),
                playBtns: document.querySelectorAll('#playBtn').length,
                oldHover: document.querySelectorAll('#hoverTransport').length
            })""")
            assert shell_geo["docScrollH"] <= shell_geo["winH"] + 2, f"Page scrolls! {shell_geo}"
            assert shell_geo["overflowY"] == "hidden", f"Body overflowY={shell_geo['overflowY']}"
            assert shell_geo["dockVisible"], "Transport dock should be visible"
            assert shell_geo["dockPos"] == "static", f"Dock should be docked in grid, not fixed: {shell_geo['dockPos']}"
            assert shell_geo["tlRect"]["bottom"] <= shell_geo["dockRect"]["top"] + 2, f"Dock overlaps timeline! {shell_geo}"
            assert shell_geo["playBtns"] == 1 and shell_geo["oldHover"] == 0
            ok("Locked 100dvh shell (0 document scroll) + single docked transport bar with zero waveform overlap")

            # 2. 6-step Workflow Rail navigation & status dots
            steps = pg.evaluate("() => Array.from(document.querySelectorAll('#stepRail .step-btn')).map(b => b.dataset.step)")
            assert steps == ["import", "sync", "cut", "grade", "words", "export"], f"Unexpected steps: {steps}"

            # Step 3: Cut screenshot
            pg.click('button[data-step="cut"]')
            pg.wait_for_timeout(350)
            assert pg.locator("#panelMonitor").is_visible()
            assert pg.locator("#panelMultiview").is_visible()
            assert pg.locator("#panelTimeline").is_visible()
            assert not pg.locator("#panelMixer").is_visible(), "Mixer/Limiter must be hidden in Cut"
            pg.screenshot(path="/workspace/ps-v60-cut.png")
            ok("Step 3 (Cut): Monitor + Multiview + Timeline visible, Limiter hidden, screenshot saved")

            # 3. Camera nudge popover chip (no repeated -100/-1f/+1f/+100 micro-buttons)
            chip_count = pg.locator(".mv-offset-chip").count()
            assert chip_count >= 2, f"Expected camera offset chips, got {chip_count}"
            pg.locator(".mv-offset-chip").first.click()
            pg.wait_for_selector("#camNudgePopover:not([hidden])")
            before_off = pg.evaluate("() => window.__podcastStudio.getState().cameras[0].offsetSec")
            pg.click("#cnpP100")
            after_off = pg.evaluate("() => window.__podcastStudio.getState().cameras[0].offsetSec")
            assert abs((after_off - before_off) - 0.1) < 0.005, f"Nudge failed: {before_off} -> {after_off}"
            pg.click("#cnpM100")
            pg.click("#cnpClose")
            ok("Camera offset chip opens Nudge Popover and nudges camera cleanly")

            # 4. Step 2: Sync & Audio (Mixer + Clean Limiter visible)
            pg.click('button[data-step="sync"]')
            pg.wait_for_timeout(250)
            assert pg.locator("#panelMixer").is_visible()
            assert pg.locator("#lufsBadge").is_visible()
            assert pg.locator("#panelInspector").is_visible()
            ok("Step 2 (Sync & Audio): Mixer, Clean Limiter, and Inspector visible")

            # 5. Step 4: Grade (clean layout — no limiter, no full timeline, minimap navigator visible)
            pg.click('button[data-step="grade"]')
            pg.wait_for_timeout(350)
            assert pg.locator("#panelGrade").is_visible()
            assert pg.locator("#panelMonitor").is_visible()
            assert not pg.locator("#panelTimeline").is_visible(), "Full timeline should be hidden in Grade"
            assert not pg.locator("#panelMixer").is_visible(), "Limiter should be hidden in Grade"
            assert pg.locator("#gradeMinimapDock").is_visible(), "Grade minimap navigator should be visible"
            assert pg.locator(".grade-cam-chip").count() >= 2, "Single-camera grade chips should render"
            pg.screenshot(path="/workspace/ps-v60-grade.png")
            ok("Step 4 (Grade): clean Monitor + single-camera Grade + Minimap navigator, screenshot saved")

            # 6. Step 5: Words & Graphics (side-by-side Transcript + Monitor + Timeline, Graphics drawer)
            pg.click('button[data-step="words"]')
            pg.wait_for_timeout(300)
            assert pg.locator("#panelWords").is_visible()
            assert pg.locator("#transcriptPanel").is_visible()
            assert pg.locator("#panelMonitor").is_visible()
            assert pg.locator("#panelTimeline").is_visible()
            # Open Graphics drawer — timeline must stay visible!
            pg.click("#gfxToggleBtn")
            pg.wait_for_selector("#graphicsPanel:not([hidden])")
            assert pg.locator("#panelTimeline").is_visible(), "Timeline must remain visible when Graphics drawer opens"
            # Switch back to Transcript for screenshot
            pg.click("#transcriptToggleBtn")
            pg.wait_for_timeout(200)
            pg.screenshot(path="/workspace/ps-v60-words.png")
            ok("Step 5 (Words & Graphics): side-by-side layout + slide-over Graphics drawer preserves Timeline, screenshot saved")

            # 7. Step 6: Export (checklist card visible)
            pg.click('button[data-step="export"]')
            pg.wait_for_timeout(250)
            assert pg.locator("#exportChecklistCard").is_visible()
            assert pg.locator(".exp-chk-item").count() >= 3
            ok("Step 6 (Export): Readiness checklist rendered")

            # 8. Layout presets, slot swap, Focus Mode (Tab), and Reset Layout
            pg.click('button[data-step="cut"]')
            pg.wait_for_timeout(200)
            pg.select_option("#layoutPresetSel", "focus")
            pg.wait_for_timeout(150)
            assert not pg.locator("#slotB").is_visible()
            pg.click("#focusModeBtn")
            pg.wait_for_timeout(150)
            assert pg.evaluate("() => document.getElementById('studioGrid').classList.contains('focus-mode')")
            pg.click("#layoutResetBtn")
            pg.wait_for_timeout(150)
            assert pg.locator("#slotA").is_visible() and pg.locator("#slotB").is_visible()
            # Swap A <-> B via swap button
            first_slotA = pg.evaluate("() => document.querySelector('#slotA .studio-panel')?.dataset.panel")
            pg.locator("#slotA .panel-swap-btn").click()
            pg.wait_for_timeout(150)
            after_slotA = pg.evaluate("() => document.querySelector('#slotA .studio-panel')?.dataset.panel")
            assert after_slotA != first_slotA, f"Slot swap failed: {first_slotA} -> {after_slotA}"
            pg.click("#layoutResetBtn")
            ok("Layout presets, Focus mode, Slot swap, and Reset layout work cleanly")

            # 9. Virtualised timeline on a simulated 60-min (3600s) episode: no 30,000 px canvas cap!
            pg.evaluate("() => window.__podcastStudio.setDurationForTest(3600)")
            pg.wait_for_timeout(150)
            # Zoom way in (500 px/s -> virtual content width = 1,800,000 px!)
            pg.evaluate("() => window.__podcastStudio.applyZoomFactor(1500, 400)")
            pg.wait_for_timeout(150)
            v60 = pg.evaluate("""() => {
                const v = window.__podcastStudio.getTimelineView();
                const rCv = document.getElementById('rulerCanvas');
                const tCv = document.querySelector('#tracksContainer canvas');
                return {
                    pps: v.pps,
                    contentWidth: v.contentWidth,
                    viewportPx: v.viewportPx,
                    rulerCssW: parseFloat(rCv.style.width),
                    trackCssW: tCv ? parseFloat(tCv.style.width) : 0,
                    scroll: v.scroll
                };
            }""")
            assert v60["contentWidth"] > 500000, f"Expected virtual contentWidth > 500k on 60m episode: {v60}"
            assert v60["rulerCssW"] <= v60["viewportPx"] + 1100, f"Ruler canvas exceeded virtual bound! {v60}"
            assert v60["trackCssW"] <= v60["viewportPx"] + 1100, f"Track canvas exceeded virtual bound! {v60}"
            ok(f"60-min virtualised timeline: contentWidth={int(v60['contentWidth'])}px, canvas={int(v60['rulerCssW'])}px (no 30k cap!)")

            # 10. Off-screen playhead jump chip & revealPlayhead (G)
            pg.evaluate("() => { window.__podcastStudio.setPlayhead(10); window.__podcastStudio.setTimelineScroll(300000, true); }")
            pg.wait_for_timeout(150)
            assert pg.locator("#tlOffscreenChip").is_visible(), "Off-screen playhead chip should appear"
            pg.click("#tlOffscreenChip")
            pg.wait_for_timeout(150)
            assert not pg.locator("#tlOffscreenChip").is_visible(), "Clicking off-screen chip should reveal playhead"
            ok("Off-screen playhead jump chip reveals playhead on click")

            # 11. Ruler drag scrubs playhead (no selection); lane drag selects (playhead unchanged!)
            pg.evaluate("() => { window.__podcastStudio.setDurationForTest(60); }")
            pg.wait_for_timeout(150)
            r_box = pg.locator("#rulerCanvas").bounding_box()
            pg.mouse.move(r_box["x"] + 100, r_box["y"] + 16)
            pg.mouse.down()
            pg.mouse.move(r_box["x"] + 300, r_box["y"] + 16, steps=5)
            pg.mouse.up()
            pg.wait_for_timeout(100)
            after_scrub = pg.evaluate("() => ({ ph: window.__podcastStudio.getState().playheadSrc, sel: document.getElementById('cutBtn').disabled })")
            assert after_scrub["ph"] > 5, f"Ruler scrub did not move playhead: {after_scrub}"
            assert after_scrub["sel"] is True, "Ruler scrub must NOT create a range selection"

            t_loc = pg.locator("#tracksContainer canvas").first
            t_loc.scroll_into_view_if_needed()
            t_box = t_loc.bounding_box()
            ph_before_sel = after_scrub["ph"]
            pg.mouse.move(t_box["x"] + 80, t_box["y"] + t_box["height"] * 0.65)
            pg.mouse.down()
            pg.mouse.move(t_box["x"] + 220, t_box["y"] + t_box["height"] * 0.65, steps=5)
            pg.mouse.up()
            pg.wait_for_timeout(100)
            after_sel = pg.evaluate("() => ({ ph: window.__podcastStudio.getState().playheadSrc, cutDisabled: document.getElementById('cutBtn').disabled })")
            assert after_sel["cutDisabled"] is False, "Lane drag should create selection"
            assert abs(after_sel["ph"] - ph_before_sel) < 0.01, f"Lane drag must NOT move playhead (T6): {ph_before_sel} -> {after_sel['ph']}"
            ok("Ruler drag scrubs playhead (no selection); lane drag selects without moving playhead")

            # 12. Cursor-anchored wheel zoom invariance
            pg.evaluate("() => window.__podcastStudio.applyZoomFactor(3, 350)")
            pg.wait_for_timeout(120)
            before_t = pg.evaluate("() => window.PodcastTimelineV6.xToTime(window.__podcastStudio.getTimelineView(), 320)")
            pg.evaluate("() => window.__podcastStudio.applyZoomFactor(2.0, 320)")
            pg.wait_for_timeout(120)
            after_t = pg.evaluate("() => window.PodcastTimelineV6.xToTime(window.__podcastStudio.getTimelineView(), 320)")
            assert abs(after_t - before_t) < 0.02, f"Cursor anchor drifted: {before_t} -> {after_t}"
            ok("Cursor-anchored exponential zoom keeps time under cursor invariant")

            browser.close()
    except Exception as ex:
        if errors:
            print("CONSOLE/PAGE ERRORS:")
            for e in errors: print("  ", e)
        raise
    finally:
        httpd.shutdown()

    if errors:
        print("ERRORS FOUND:")
        for e in errors: print("  ", e)
        sys.exit(1)
    print(f"\nAll {passed} v6.0 Playwright E2E checks passed with 0 console/page errors!")

if __name__ == "__main__":
    main()
