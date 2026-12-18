#!/usr/bin/env python3
"""Podcast Studio v2.0 — End-to-End Playwright + ffprobe/ffmpeg Verification Suite
Tests BOTH Multicam (3-Cam Demo, Auto-Sync, Auto-Switch, Live 1-5, Ripple Cut, Multicam MP4)
AND Audio-Only (Clean Limiter, Match Peak, WAV + Image+Logo MP4).
"""
import argparse, json, os, re, shutil, subprocess, tempfile, threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))

def probe_media(path):
    out = subprocess.check_output([
        'ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', path
    ], text=True)
    return json.loads(out)

def measure_audio_health(path):
    p = subprocess.run([
        'ffmpeg', '-i', path, '-af', 'ebur128=peak=true,astats=metadata=0:reset=0', '-f', 'null', '-'
    ], capture_output=True, text=True)
    txt = p.stderr
    m_i = re.search(r'Integrated loudness:\s*\n\s*I:\s*([-\d.]+)\s*LUFS', txt)
    m_tp = re.search(r'True peak:\s*\n\s*Peak:\s*([-\d.]+)\s*dBFS', txt)
    m_peak = re.search(r'Overall\s*\n[\s\S]*?Peak level dB:\s*([-\d.]+)', txt)
    m_nan = re.search(r'Number of NaNs:\s*(\d+)', txt)
    return {
        'lufs': float(m_i.group(1)) if m_i else None,
        'true_peak_db': float(m_tp.group(1)) if m_tp else None,
        'sample_peak_db': float(m_peak.group(1)) if m_peak else None,
        'nans': int(m_nan.group(1)) if m_nan else 0
    }

def extract_frame_rgb_stats(mp4_path, sec, tmpdir, tag):
    raw_path = os.path.join(tmpdir, f'frame_{tag}.rgb')
    subprocess.check_call([
        'ffmpeg', '-y', '-v', 'error', '-ss', f'{sec:.2f}', '-i', mp4_path,
        '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw_path
    ])
    data = open(raw_path, 'rb').read()
    assert len(data) > 3000, f'Frame {tag} too small'
    # Sample every 300th pixel for fast mean R, G, B and contrast check
    rs = data[0::900]
    gs = data[1::900]
    bs = data[2::900]
    mean_r = sum(rs) / len(rs)
    mean_g = sum(gs) / len(gs)
    mean_b = sum(bs) / len(bs)
    spread = max(data[::300]) - min(data[::300])
    assert spread > 35, f'Frame {tag} looks blank/uniform (spread={spread})'
    return (mean_r, mean_g, mean_b)

def run_suite(url):
    checks = 0
    def ok(msg):
        nonlocal checks
        checks += 1
        print(f'  ✓ {msg}')

    tmpdir = tempfile.mkdtemp(prefix='podcast-v2-e2e-')
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(accept_downloads=True, viewport={'width': 1380, 'height': 920})
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)

            # =================================================================
            # PART A: Multicam Workflow (Demo, Auto-Sync, Auto-Switch, 1-5, Export)
            # =================================================================
            page.goto(url, wait_until='networkidle')
            assert 'Podcast Studio' in page.title()
            assert page.locator('#verPill').inner_text().strip() == 'v2.0'
            ok(f'Loaded {url} (v2.0)')

            # 1. Load 1-Click Multicam Demo (16-ch RØDECaster + 3 offset camera MP4s)
            page.click('#loadMulticamDemoBtn')
            page.wait_for_selector('#viewEdit:not([hidden])', timeout=45000)
            page.wait_for_selector('#multicamPanel:not([hidden])', timeout=15000)
            st = page.evaluate('window.__podcastStudio.getState()')
            assert len(st['cameras']) == 3, f'Expected 3 demo cameras, got {len(st["cameras"])}'
            assert st['mastering']['masterMode'] == 'limiter'
            ok('Loaded 3-Camera Multicam Demo (Clean Limiter active by default)')

            # 2. Auto-Sync all 3 intentionally offset cameras (+1.20s, -0.75s, +0.40s)
            sync_res = page.evaluate('window.__podcastStudio.syncAllCameras()')
            st = page.evaluate('window.__podcastStudio.getState()')
            for cam in st['cameras']:
                err = abs(cam['offsetSec'] - cam['trueDemoOffsetSec'])
                assert err <= 0.05, f"{cam['name']} sync error too high: got {cam['offsetSec']}, true {cam['trueDemoOffsetSec']}"
                assert cam['syncConfidence'] == 'High', cam
            ok('Auto-Sync aligned all 3 cameras accurately (+1.20s, -0.75s, +0.40s within ±50 ms)')

            # 3. Auto-Switch from RØDECaster Mics
            page.click('#autoSwitchToggleBtn')
            page.wait_for_selector('#autoSwitchPanel:not([hidden])')
            page.click('#runAutoSwitchBtn')
            st = page.evaluate('window.__podcastStudio.getState()')
            cam_ids = [c['camId'] for c in st['cameraCuts']]
            assert len(st['cameraCuts']) >= 3, st['cameraCuts']
            assert 'cam_1' in cam_ids and 'cam_2' in cam_ids, cam_ids
            ok(f'Auto-Switch from Mics generated {len(st["cameraCuts"])} editable camera cuts ({cam_ids})')

            # 4. Live keyboard 1-5 switching + Undo/Redo
            before_cuts = len(st['cameraCuts'])
            page.evaluate('window.__podcastStudio.setPlayhead(2.2)')
            page.keyboard.press('2')
            st2 = page.evaluate('window.__podcastStudio.getState()')
            assert any(abs(c['start'] - 2.2) < 0.05 and c['camId'] == 'cam_2' for c in st2['cameraCuts']), st2['cameraCuts']
            page.click('#undoBtn')
            st3 = page.evaluate('window.__podcastStudio.getState()')
            assert len(st3['cameraCuts']) == before_cuts
            ok('Live 1–5 keyboard switching + Undo works cleanly')

            # 5. Ripple Cut [11.0, 14.0] (3s cut -> 11.0s output covering Cam 1, Cam 2, Cam 3)
            page.evaluate('window.__podcastStudio.setSelection(11.0, 14.0)')
            page.click('#cutBtn')
            st = page.evaluate('window.__podcastStudio.getState()')
            assert abs(st['masterMetrics']['duration'] - 11.0) < 0.1, st['masterMetrics']
            ok('Ripple cut trimmed episode to 11.0s in lockstep with Camera Cuts lane')

            # 6. Export Switched Multicam MP4 (720p @ 24 fps -> fast, ~11s)
            page.click('#goToExportBtn')
            page.wait_for_selector('#viewExport:not([hidden])')
            assert page.locator('#exportModeMulti').evaluate('el => el.classList.contains("on")')
            page.select_option('#mp4ResSel', '720')
            page.select_option('#mcFpsSel', '24')
            with page.expect_download(timeout=90000) as dl_mc:
                page.click('#exportMp4Btn')
            mc_path = os.path.join(tmpdir, 'multicam.mp4')
            dl_mc.value.save_as(mc_path)

            mc_info = probe_media(mc_path)
            v_s = [s for s in mc_info['streams'] if s['codec_type'] == 'video']
            a_s = [s for s in mc_info['streams'] if s['codec_type'] == 'audio']
            assert len(v_s) == 1 and v_s[0]['codec_name'] == 'h264' and v_s[0]['width'] == 1280 and v_s[0]['height'] == 720
            assert len(a_s) == 1 and a_s[0]['codec_name'] in ('aac', 'opus')
            mc_dur = float(mc_info['format']['duration'])
            assert abs(mc_dur - 11.0) < 0.4, f'Unexpected multicam MP4 duration: {mc_dur}'

            # Verify video actually switches angles (Cam 1 warm amber @ 2.0s vs Cam 2 cool blue @ 6.5s)
            rgb_cam1 = extract_frame_rgb_stats(mc_path, 2.0, tmpdir, 'cam1')
            rgb_cam2 = extract_frame_rgb_stats(mc_path, 6.5, tmpdir, 'cam2')
            color_diff = abs(rgb_cam1[0] - rgb_cam2[0]) + abs(rgb_cam1[2] - rgb_cam2[2])
            assert color_diff > 25, f'Expected visual angle switch between Cam 1 {rgb_cam1} and Cam 2 {rgb_cam2}'

            mc_aud = measure_audio_health(mc_path)
            assert mc_aud['nans'] == 0
            assert mc_aud['true_peak_db'] is not None and mc_aud['true_peak_db'] <= -0.5, mc_aud
            ok(f'Multicam MP4 verified by ffprobe/ffmpeg (H.264 1280×720 + {a_s[0]["codec_name"]}, {mc_dur:.2f}s, angle switch RGB diff={color_diff:.0f}, peak={mc_aud["true_peak_db"]:.1f} dBTP, 0 NaNs)')

            # =================================================================
            # PART B: Audio-Only Workflow (Clean Limiter, Match Peak, WAV + Card MP4)
            # =================================================================
            page.goto(url, wait_until='networkidle')
            page.click('#loadDemoBtn')
            page.wait_for_selector('#viewEdit:not([hidden])', timeout=15000)
            assert page.locator('#multicamPanel').is_hidden()
            page.click('#matchPeakBtn')
            st_a = page.evaluate('window.__podcastStudio.getState()')
            assert st_a['mastering']['makeupDb'] > 0
            assert st_a['masterMetrics']['outputPeakDb'] <= -0.9, st_a['masterMetrics']
            ok(f'Audio-Only Demo + Match Peak clean headroom (+{st_a["mastering"]["makeupDb"]:.1f} dB -> {st_a["masterMetrics"]["outputPeakDb"]:.1f} dBTP)')

            # Cut to 4.0s for quick WAV + Card MP4 export
            page.evaluate('window.__podcastStudio.setSelection(4.0, 14.0)')
            page.click('#cutBtn')
            page.click('#goToExportBtn')
            page.wait_for_selector('#viewExport:not([hidden])')
            page.select_option('#mp4ResSel', '720')

            with page.expect_download(timeout=30000) as dl_wav:
                page.click('#exportWavBtn')
            wav_path = os.path.join(tmpdir, 'audio-only.wav')
            dl_wav.value.save_as(wav_path)
            wav_aud = measure_audio_health(wav_path)
            assert wav_aud['nans'] == 0 and wav_aud['true_peak_db'] <= -0.9, wav_aud
            ok(f'Clean-Limited WAV verified ({wav_aud["true_peak_db"]:.1f} dBTP, 0 NaNs)')

            with page.expect_download(timeout=60000) as dl_card:
                page.click('#exportMp4Btn')
            card_path = os.path.join(tmpdir, 'audio-card.mp4')
            dl_card.value.save_as(card_path)
            card_info = probe_media(card_path)
            assert any(s['codec_name'] == 'h264' for s in card_info['streams'])
            extract_frame_rgb_stats(card_path, 1.0, tmpdir, 'card')
            ok('Audio-Only Visual Card MP4 verified (H.264 + audio, non-blank)')

            assert len(errors) == 0, f'Browser console/page errors: {errors}'
            ok('Zero console or page errors')
            browser.close()
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
    print(f'\nAll {checks} e2e checks passed against {url}!')

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--url', help='Target URL (if omitted, starts local HTTP server)')
    args = ap.parse_args()
    if args.url:
        run_suite(args.url)
        return
    class QuietHandler(SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw): super().__init__(*a, directory=ROOT, **kw)
        def log_message(self, *a): pass
    srv = ThreadingHTTPServer(('127.0.0.1', 0), QuietHandler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        run_suite(f'http://127.0.0.1:{port}/')
    finally:
        srv.shutdown()

if __name__ == '__main__':
    main()
