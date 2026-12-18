#!/usr/bin/env python3
"""Podcast Studio v1.0 — End-to-End Playwright + ffprobe/ffmpeg Verification Suite"""
import argparse, math, os, re, shutil, struct, subprocess, sys, tempfile, threading, time, zlib
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))

def write_png(path, w, h, fn):
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            r, g, b, a = fn(x, y, w, h)
            raw.extend((r, g, b, a))
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n')
        f.write(chunk(b'IHDR', ihdr))
        f.write(chunk(b'IDAT', zlib.compress(bytes(raw), 6)))
        f.write(chunk(b'IEND', b''))

def make_fixtures(tmpdir):
    # 1. Synthetic 16-channel 24-bit 48 kHz RØDECaster Pro II PolyWAV (5.0 s)
    wav_path = os.path.join(tmpdir, 'rodecaster-16ch-24bit.wav')
    gen_js = r"""
const fs = require('fs');
const L = require(process.argv[1]);
const outPath = process.argv[2];
const sr = 48000, dur = 5.0, frames = sr * dur;
const chs = Array.from({ length: 16 }, () => new Float32Array(frames));
for (let i = 0; i < frames; i++) {
  const t = i / sr;
  const syll1 = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.0 * t);
  const syll2 = 0.55 + 0.45 * Math.cos(2 * Math.PI * 2.6 * t);
  const mic1 = (t < 2.5 || t > 3.5) ? 0.14 * syll1 * (0.6 * Math.sin(2 * Math.PI * 180 * t) + 0.3 * Math.sin(2 * Math.PI * 540 * t)) : 0;
  const cough = (t >= 2.0 && t <= 2.8) ? 0.28 * Math.sin(2 * Math.PI * 310 * t) : 0;
  const mic2 = (t >= 1.5 && t <= 4.6) ? 0.08 * syll2 * (0.6 * Math.sin(2 * Math.PI * 240 * t) + 0.3 * Math.sin(2 * Math.PI * 720 * t)) : 0;
  chs[2][i] = mic1 + cough;
  chs[3][i] = mic2;
  chs[0][i] = chs[2][i] + chs[3][i];
  chs[1][i] = chs[2][i] + chs[3][i];
}
const buf = L.encodePolyWav(chs, sr, 24);
fs.writeFileSync(outPath, Buffer.from(buf));
"""
    subprocess.check_call(['node', '-e', gen_js, os.path.join(ROOT, 'lib.js'), wav_path])

    # 2. Synthetic Background PNG (320x180 warm sunset gradient)
    bg_path = os.path.join(tmpdir, 'studio-bg.png')
    write_png(bg_path, 320, 180, lambda x, y, w, h: (
        int(40 + 140 * x / w), int(25 + 60 * y / h), int(80 + 90 * (1 - x / w)), 255
    ))

    # 3. Synthetic Logo PNG (96x96 bright amber badge)
    logo_path = os.path.join(tmpdir, 'studio-logo.png')
    write_png(logo_path, 96, 96, lambda x, y, w, h: (
        (255, 184, 77, 255) if (x - 48) ** 2 + (y - 48) ** 2 < 42 ** 2 else (0, 0, 0, 0)
    ))
    return wav_path, bg_path, logo_path

def probe_media(path):
    out = subprocess.check_output([
        'ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', path
    ], text=True)
    import json
    return json.loads(out)

def measure_ebur128(path):
    p = subprocess.run([
        'ffmpeg', '-i', path, '-af', 'ebur128=peak=true', '-f', 'null', '-'
    ], capture_output=True, text=True)
    txt = p.stderr
    m_i = re.search(r'Integrated loudness:\s*\n\s*I:\s*([-\d.]+)\s*LUFS', txt)
    m_tp = re.search(r'True peak:\s*\n\s*Peak:\s*([-\d.]+)\s*dBFS', txt)
    return (float(m_i.group(1)) if m_i else None, float(m_tp.group(1)) if m_tp else None)

def check_frame_non_blank(mp4_path, tmpdir):
    raw_path = os.path.join(tmpdir, 'frame.rgb')
    subprocess.check_call([
        'ffmpeg', '-y', '-v', 'error', '-ss', '1.0', '-i', mp4_path,
        '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw_path
    ])
    data = open(raw_path, 'rb').read()
    assert len(data) > 1000, 'Extracted frame too small'
    sample = data[::300]
    assert max(sample) - min(sample) > 40, 'Extracted video frame appears blank or uniform!'

def run_suite(url):
    checks = 0
    def ok(msg):
        nonlocal checks
        checks += 1
        print(f'  ✓ {msg}')

    tmpdir = tempfile.mkdtemp(prefix='podcast-e2e-')
    try:
        wav_path, bg_path, logo_path = make_fixtures(tmpdir)
        ok('Generated 16-ch 24-bit 48 kHz RØDECaster PolyWAV + PNG fixtures')

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(accept_downloads=True, viewport={'width': 1360, 'height': 900})
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)

            page.goto(url, wait_until='networkidle')
            assert 'Podcast Studio' in page.title()
            ok(f'Loaded {url} cleanly')

            # 1. Import 16-ch 24-bit RØDECaster Pro II PolyWAV
            page.set_input_files('#audioFileInput', wav_path)
            page.wait_for_selector('#importSummary:not([hidden])', timeout=15000)
            st = page.evaluate('window.__podcastStudio.getState()')
            assert '16-ch' in st['sourceInfo']['layoutName'], st['sourceInfo']
            assert st['sourceInfo']['activeCount'] == 2, st['sourceInfo']
            assert st['sourceInfo']['hiddenCount'] >= 7, st['sourceInfo']
            main_trk = next(t for t in st['tracks'] if t['isMainMix'])
            assert main_trk['muted'] is True, 'Main Mix should be auto-muted'
            ok('Imported 16-ch 24-bit PolyWAV (auto-hid unused channels, auto-muted Main Mix)')

            # 2. Step 2: Clean & Cut
            page.click('#goToEditBtn')
            page.wait_for_selector('#viewEdit:not([hidden])')
            visible_rows = page.locator('.track-row').count()
            assert visible_rows == 3, f'Expected 3 visible tracks (Main Mix + Mic 1 + Mic 2), got {visible_rows}'
            ok('Step 2 renders active tracks only (3 rows)')

            # Toggle Show unused
            page.check('#showUnusedChk')
            all_rows = page.locator('.track-row').count()
            assert all_rows == 10, f'Expected 10 tracks when showing unused, got {all_rows}'
            page.uncheck('#showUnusedChk')
            assert page.locator('.track-row').count() == 3
            ok('Show unused channels toggle reveals & hides silent tracks')

            # 3. Ripple Cut [0.5, 1.5]
            page.evaluate('window.__podcastStudio.setSelection(0.5, 1.5)')
            page.click('#cutBtn')
            st = page.evaluate('window.__podcastStudio.getState()')
            assert len(st['cuts']) == 1
            assert abs(st['masterMetrics']['duration'] - 4.0) < 0.05, st['masterMetrics']
            ok('Ripple cut removed 1.0s (duration 5.0s -> 4.0s)')

            # 4. Per-track cough mute on Mic 1 [2.0, 2.8]
            mic1 = next(t for t in st['tracks'] if t['name'] == 'Mic 1')
            page.evaluate('([s, e, id]) => window.__podcastStudio.setSelection(s, e, id)', [2.0, 2.8, mic1['id']])
            page.click('#muteRegBtn')
            st = page.evaluate('window.__podcastStudio.getState()')
            mic1 = next(t for t in st['tracks'] if t['name'] == 'Mic 1')
            assert len(mic1['regions']) == 1 and mic1['regions'][0]['depthDb'] == -60
            ok('Per-track mute silenced cough on Mic 1 (-60 dB)')

            # 5. Undo / Redo
            page.click('#undoBtn')
            st = page.evaluate('window.__podcastStudio.getState()')
            mic1 = next(t for t in st['tracks'] if t['name'] == 'Mic 1')
            assert len(mic1['regions']) == 0
            page.click('#redoBtn')
            st = page.evaluate('window.__podcastStudio.getState()')
            mic1 = next(t for t in st['tracks'] if t['name'] == 'Mic 1')
            assert len(mic1['regions']) == 1
            ok('Undo & Redo work cleanly')

            # 6. Step 3: Export — upload background + logo, verify loudness badge
            page.click('#goToExportBtn')
            page.wait_for_selector('#viewExport:not([hidden])')
            page.set_input_files('#bgFileInput', bg_path)
            page.set_input_files('#logoFileInput', logo_path)
            page.select_option('#mp4ResSel', '720') # 720p for fast CI export
            page.wait_for_timeout(300)
            lufs_out = page.evaluate('window.__podcastStudio.getState().masterMetrics.outputLufs')
            assert abs(lufs_out - (-16.0)) <= 0.6, f'Expected ~-16.0 LUFS, got {lufs_out}'
            ok(f'Loudness engine leveled podcast to {lufs_out:.1f} LUFS')

            # 7. Export WAV and verify with ffprobe + ffmpeg ebur128
            with page.expect_download(timeout=30000) as dl_wav:
                page.click('#exportWavBtn')
            wav_out = os.path.join(tmpdir, 'exported.wav')
            dl_wav.value.save_as(wav_out)
            wav_info = probe_media(wav_out)
            assert wav_info['streams'][0]['codec_name'] == 'pcm_s16le'
            assert abs(float(wav_info['format']['duration']) - 4.0) < 0.1
            wav_lufs, wav_tp = measure_ebur128(wav_out)
            assert wav_lufs is not None and abs(wav_lufs - (-16.0)) <= 1.2, f'WAV LUFS={wav_lufs}'
            assert wav_tp is not None and wav_tp <= -0.5, f'WAV TP={wav_tp}'
            ok(f'Exported WAV verified by ffprobe/ebur128 (48 kHz PCM, {float(wav_info["format"]["duration"]):.2f}s, {wav_lufs:.1f} LUFS, {wav_tp:.1f} dBTP)')

            # 8. Export MP4 and verify with ffprobe + ffmpeg ebur128 + non-blank frame
            with page.expect_download(timeout=60000) as dl_mp4:
                page.click('#exportMp4Btn')
            mp4_out = os.path.join(tmpdir, 'exported.mp4')
            dl_mp4.value.save_as(mp4_out)
            mp4_info = probe_media(mp4_out)
            v_streams = [s for s in mp4_info['streams'] if s['codec_type'] == 'video']
            a_streams = [s for s in mp4_info['streams'] if s['codec_type'] == 'audio']
            assert len(v_streams) == 1 and v_streams[0]['codec_name'] == 'h264', v_streams
            assert v_streams[0]['width'] == 1280 and v_streams[0]['height'] == 720
            assert len(a_streams) == 1 and a_streams[0]['codec_name'] in ('aac', 'opus'), a_streams
            mp4_dur = float(mp4_info['format']['duration'])
            assert abs(mp4_dur - 4.0) < 0.35, f'MP4 duration mismatch: {mp4_dur}'
            check_frame_non_blank(mp4_out, tmpdir)
            mp4_lufs, mp4_tp = measure_ebur128(mp4_out)
            assert mp4_lufs is not None and abs(mp4_lufs - (-16.0)) <= 1.5, f'MP4 LUFS={mp4_lufs}'
            ok(f'Exported MP4 verified by ffprobe/ffmpeg (H.264 1280×720 + {a_streams[0]["codec_name"]}, {mp4_dur:.2f}s, {mp4_lufs:.1f} LUFS, non-blank pixels)')

            # 9. Test Load Demo Episode on fresh reload + Help modal
            page.goto(url, wait_until='networkidle')
            page.click('#helpBtn')
            page.wait_for_selector('#helpModal:not([hidden])')
            page.click('#helpCloseBtn')
            page.click('#loadDemoBtn')
            page.wait_for_selector('#viewEdit:not([hidden])', timeout=15000)
            demo_st = page.evaluate('window.__podcastStudio.getState()')
            assert abs(demo_st['duration'] - 14.0) < 0.1 and demo_st['sourceInfo']['activeCount'] == 2
            ok('Demo Episode button & Volunteer Help modal work cleanly')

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
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        run_suite(f'http://127.0.0.1:{port}/')
    finally:
        srv.shutdown()

if __name__ == '__main__':
    main()
