#!/usr/bin/env python3
"""Helper v4.3.1-4.3.5 tests: zero cumulative A/V drift over many camera switches, caption PNG burn-in, ENOSPC -> 507, /Volumes walk fallback, Finder-accurate disk space, realistic space estimate, orphan cleanup, zero-copy render, streamed multipart uploads + /api/render (audio-only, photos/inserts, multicam switching,
take-trim offsets, >2 GiB upload without RAM spike, clean JSON errors)."""
import http.client, json, os, subprocess, sys, tempfile, time, importlib.util, uuid
from pathlib import Path
HELPER = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent / 'server.py')
PORT = int(os.environ.get('HELPER_TEST_PORT', 8797))
BIG = os.environ.get('HELPER_TEST_BIG', '1') == '1'
results = []
def check(c, m):
    results.append(bool(c)); print(('PASS ' if c else 'FAIL ') + m, flush=True)

spec = importlib.util.spec_from_file_location('srv', HELPER); srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
check(tuple(map(int, srv.VERSION.split('.'))) >= (4, 4, 0), 'VERSION is 4.4.0 or newer (%s)' % srv.VERSION)
G = 1 << 30
check(srv.render_space_needed(79 * 10**9) == 79 * 10**9 + 8 * G and srv.render_space_needed(10**9) == 10**9 + 2 * G and srv.render_space_needed(20 * G) == 25 * G,
      'render_space_needed = upload x1.0 + MP4 room (25%%, 2..8 GiB), not 2x: 79 GB upload -> %.1f GB' % (srv.render_space_needed(79 * 10**9) / 1e9))
import shutil as _sh
check(srv.disk_free_bytes(tempfile.gettempdir()) >= _sh.disk_usage(tempfile.gettempdir()).free, 'disk_free_bytes >= statvfs free (adds APFS purgeable space on macOS)')
pp = srv.plan_program_pieces([
    {'cam': 'cam_0', 'camStart': 1.0, 'outStart': 0, 'outEnd': 2},
    {'cam': 'cam_0', 'camStart': 3.0, 'outStart': 2, 'outEnd': 4},      # contiguous -> merged
    {'cam': 'cam_1', 'camStart': 0.0, 'outStart': 5, 'outEnd': 6},      # gap 4..5 -> black
    {'cam': 'cam_9', 'camStart': 0.0, 'outStart': 6, 'outEnd': 7},      # unknown camera -> ignored (black)
], {'cam_0', 'cam_1'}, 25, 8.0)
check(pp == [(0, 100, 'cam_0', 1.0), (100, 125, None, 0.0), (125, 150, 'cam_1', 0.0), (150, 200, None, 0.0)], 'plan_program_pieces merges, fills gaps, covers every frame: %r' % (pp,))
check(sum(b - a for a, b, _, _ in pp) == 200, 'pieces sum to exactly round(dur*fps) frames')
check(srv._cd_param('form-data; name="cam_0"; filename="A001 \\"x\\".mov"', 'name') == 'cam_0', '_cd_param name does not match filename=')

base = Path(tempfile.mkdtemp(prefix='helper431-'))
def ff(*a): subprocess.run(['ffmpeg', '-v', 'error', '-y', *a], check=True)
cams = {}
for k, (col, fps) in {'cam_0': ('red', 30), 'cam_1': ('lime', 25), 'cam_2': ('blue', 24)}.items():
    p = base / f'{k}.mp4'; ff('-f', 'lavfi', '-i', f'color=c={col}:s=640x360:r={fps}:d=30', '-f', 'lavfi', '-i', 'sine=f=440:d=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', str(p)); cams[k] = p
wav = base / 'master.wav'; ff('-f', 'lavfi', '-i', 'sine=f=330:d=20:sample_rate=48000', '-ac', '2', '-c:a', 'pcm_s16le', str(wav))
photo = base / 'p1.jpg'; ff('-f', 'lavfi', '-i', 'color=c=yellow:s=400x400', '-frames:v', '1', str(photo))
ins = base / 'i1.jpg'; ff('-f', 'lavfi', '-i', 'color=c=magenta:s=640x360', '-frames:v', '1', str(ins))

env = dict(os.environ, HOME=str(base / 'home'), PODCAST_HELPER_TOKEN_FILE=str(base / 'priv' / 'tok'), PODCAST_HELPER_ALLOWED_ROOTS=str(base))
(base / 'home').mkdir(); (base / 'priv').mkdir()
proc = subprocess.Popen([sys.executable, str(HELPER), '--port', str(PORT)], env=env, stdout=subprocess.DEVNULL, stderr=open(base / 'helper.log', 'w'))
GH = 'https://kmhkasper-boop.github.io'
TMPROOT = Path(tempfile.gettempdir())
ORPHAN = TMPROOT / ('ps-render-orphan' + uuid.uuid4().hex[:6]); ORPHAN.mkdir(); (ORPHAN / '.ps-owner-999999').touch(); (ORPHAN / 'upload-1.mov').write_bytes(b'x' * 1000)
LIVE = TMPROOT / ('ps-render-live' + uuid.uuid4().hex[:6]); LIVE.mkdir(); (LIVE / ('.ps-owner-%d' % os.getpid())).touch()
PRE = set(Path(tempfile.gettempdir()).glob('ps-render-*'))

HDR_EXTRA = {}
def mp_post(path, fields, files, timeout=900):
    """Stream a multipart body like the browser does (never builds it in RAM)."""
    b = '----WebKitFormBoundary' + uuid.uuid4().hex[:16]
    parts = []
    for k, v in fields.items():
        parts.append((f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n'.encode(), v.encode(), None))
    for k, (fn, p) in files.items():
        parts.append((f'--{b}\r\nContent-Disposition: form-data; name="{k}"; filename="{fn}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode(), None, p))
    tail = f'\r\n--{b}--\r\n'.encode()
    total = 0
    for i, (h, data, p) in enumerate(parts):
        total += (2 if i else 0) + len(h) + (len(data) if data is not None else os.path.getsize(p))
    total += len(tail)
    def gen():
        for i, (h, data, p) in enumerate(parts):
            if i: yield b'\r\n'
            yield h
            if data is not None: yield data
            else:
                with open(p, 'rb') as f:
                    while True:
                        c = f.read(4 << 20)
                        if not c: break
                        yield c
        yield tail
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=timeout)
    c.putrequest('POST', path)
    for k, v in {'Origin': GH, 'Content-Type': f'multipart/form-data; boundary={b}', 'Content-Length': str(total), **HDR_EXTRA}.items(): c.putheader(k, v)
    c.endheaders()
    for chunk in gen(): c.send(chunk)
    r = c.getresponse(); data = r.read(); ct = r.getheader('Content-Type', ''); c.close()
    return r.status, ct, data

def get(path):
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=10); c.request('GET', path, headers={'Origin': GH}); r = c.getresponse(); d = r.read(); c.close(); return r.status, d

def rgb_at(p, t):
    out = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', str(p), '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
    return tuple(out[:3])
def color_name(rgb):
    r, g, b = rgb
    if max(rgb) < 40: return 'black'
    if r > 180 and g < 80 and b < 80: return 'red'
    if g > 180 and r < 80 and b < 80: return 'green'
    if b > 180 and r < 80 and g < 80: return 'blue'
    if r > 180 and g > 180 and b < 90: return 'yellow'
    if r > 180 and b > 180 and g < 90: return 'magenta'
    return 'other%r' % (rgb,)
def probe(p):
    o = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate', '-of', 'json', str(p)]))
    return float(o['format']['duration']), o['streams']

try:
    for i in range(80):
        try: s, d = get('/api/health'); break
        except Exception: time.sleep(0.1)
    check(s == 200 and json.loads(d)['version'] == srv.VERSION and json.loads(d).get('diskFreeBytes', 0) > 0, 'health reports %s + diskFreeBytes' % srv.VERSION)

    # 1. audio-only, no photos/inserts
    plan = {'resolution': 720, 'fps': 25, 'ceilingDb': -1.0, 'highPass80': False, 'makeupDb': 0, 'duration': 20.0, 'videoPieces': [], 'overlays': []}
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan)}, {'audio': ('master.wav', wav)})
    out = base / 'a.mp4'; out.write_bytes(d) if s == 200 else None
    check(s == 200 and ct == 'video/mp4', f'1. audio-only render -> {s} {ct} {d[:200] if s != 200 else ""}')
    if s == 200:
        dur, st = probe(out)
        check(abs(dur - 20.0) < 0.15 and {x['codec_type'] for x in st} == {'video', 'audio'}, f'1. audio-only MP4 {dur:.2f}s with video+audio')

    # 2. audio-only with a speaker photo + picture insert
    plan2 = dict(plan, overlays=[
        {'kind': 'photo', 'ref': 'p1', 'layout': 'full', 'outStart': 0, 'outEnd': 20, 'fadeSec': 0, 'mediaStart': 0},
        {'kind': 'image', 'ref': 'i1', 'layout': 'full', 'outStart': 10, 'outEnd': 14, 'fadeSec': 0, 'mediaStart': 0}])
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan2)}, {'audio': ('master.wav', wav), 'media_p1': ('p1.jpg', photo), 'media_i1': ('i1.jpg', ins)})
    check(s == 200, f'2. audio-only + photo + insert -> {s} {d[:300] if s != 200 else ""}')
    if s == 200:
        out = base / 'b.mp4'; out.write_bytes(d)
        c5, c12 = color_name(rgb_at(out, 5)), color_name(rgb_at(out, 12))
        check(c5 == 'yellow' and c12 == 'magenta', f'2. speaker photo at 5s ({c5}) and insert at 12s ({c12})')

    # 3. multicam: 3 cameras, switches, take-trim style offsets, negative camStart (camera starts late)
    pieces = [
        {'cam': 'cam_0', 'camStart': 2.0, 'outStart': 0, 'outEnd': 4},
        {'cam': 'cam_1', 'camStart': 6.0, 'outStart': 4, 'outEnd': 9},
        {'cam': 'cam_2', 'camStart': -1.0, 'outStart': 9, 'outEnd': 12},
        {'cam': 'cam_0', 'camStart': 15.0, 'outStart': 12, 'outEnd': 20}]
    plan3 = dict(plan, resolution=1080, videoPieces=pieces, takeTrimIn=2.0, takeTrimOut=22.0, srt=('1\n00:00:01,000 --> 00:00:03,000\nHallo daar\n' if srv.ffmpeg_has_filter('subtitles') else ''))
    t0 = time.time()
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan3)}, {'audio': ('master.wav', wav), 'cam_0': ('A.mp4', cams['cam_0']), 'cam_1': ('B.mp4', cams['cam_1']), 'cam_2': ('C.MOV', cams['cam_2'])})
    check(s == 200, f'3. multicam render -> {s} in {time.time()-t0:.1f}s {d[:300] if s != 200 else ""}')
    if s == 200:
        out = base / 'c.mp4'; out.write_bytes(d)
        dur, st = probe(out)
        v = [x for x in st if x['codec_type'] == 'video'][0]
        check(abs(dur - 20.0) < 0.15 and v['width'] == 1920 and v['height'] == 1080, f'3. multicam MP4 1920x1080 {dur:.2f}s')
        got = {t: color_name(rgb_at(out, t)) for t in (2.0, 6.5, 9.4, 10.5, 16.0, 19.8)}
        want = {2.0: 'red', 6.5: 'green', 9.4: 'black', 10.5: 'blue', 16.0: 'red', 19.8: 'red'}
        check(got == want, f'3. program follows camera switches: {got}')

    # 10. v4.3.4: ZERO cumulative A/V drift over many camera switches. Cameras with a timecode track (Canon MVI_*.MP4 style)
    #     used to add a tmcd stream to every piece; the concat step then pushed later pieces ~2 frames each -> drift.
    def mkcam(name, col, rate, tc):
        p = base / name
        ff('-f', 'lavfi', '-i', f'color=c={col}:s=320x180:r={rate}:d=60', '-f', 'lavfi', '-i', 'sine=f=220:d=60',
           *(['-timecode', '10:00:00:00'] if tc else []), '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-bf', '2', '-c:a', 'aac', '-shortest', str(p))
        return p
    dcams = {'cam_0': mkcam('MVI_0001.MP4', 'red', 25, True), 'cam_1': mkcam('MVI_0002.MOV', 'lime', '30000/1001', True), 'cam_2': mkcam('C0003.mp4', 'blue', 24, False)}
    longwav = base / 'master45.wav'; ff('-f', 'lavfi', '-i', 'sine=f=330:d=45.5:sample_rate=48000', '-ac', '2', '-c:a', 'pcm_s16le', str(longwav))
    durs = [0.37, 1.13, 0.71, 2.29, 0.53, 1.87, 0.41, 3.07, 0.66, 1.51, 0.29, 0.97]
    dpieces, t, i = [], 0.0, 0
    while t < 44.0:
        d = durs[i % len(durs)]
        if t + d > 45.0: d = 45.0 - t
        dpieces.append({'cam': 'cam_%d' % (i % 3), 'camStart': round(3.0 + t * 0.5, 3), 'outStart': round(t, 3), 'outEnd': round(t + d, 3)}); t += d; i += 1
    DUR = round(t, 3)
    COLS = {'cam_0': 'red', 'cam_1': 'green', 'cam_2': 'blue'}
    def frame_colors(p, w=8, h=4):
        raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(p), '-an', '-vf', f'scale={w}:{h}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
        n = w * h * 3
        return [color_name(tuple(raw[k * n + (n // 2) - (n // 2) % 3: k * n + (n // 2) - (n // 2) % 3 + 3])) for k in range(len(raw) // n)]
    def stream_durs(p):
        o = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,duration,nb_read_packets,avg_frame_rate', '-of', 'json', str(p)]))
        return {x['codec_type']: x for x in o['streams']}
    def check_drift(out, fps_num, fps_den, label):
        fr = fps_num / fps_den
        cols = frame_colors(out)
        sd = stream_durs(out)
        vdur, adur = float(sd['video']['duration']), float(sd['audio']['duration'])
        check(abs(vdur - adur) < 1.0 / fr and abs(vdur - DUR) < 1.0 / fr and 'data' not in sd,
              f'10. {label}: video {vdur:.4f}s vs audio {adur:.4f}s vs plan {DUR:.3f}s (< 1 frame), frames={len(cols)}, no tmcd/data stream')
        errs = []
        for k in range(1, len(dpieces)):
            want = round(dpieces[k]['outStart'] * fr)
            exp_col = COLS[dpieces[k]['cam']]
            got = next((f for f in range(max(0, want - 12), min(len(cols), want + 12)) if cols[f] == exp_col and (f == 0 or cols[f - 1] != exp_col)), None)
            errs.append(99 if got is None else got - want)
        n = len(errs)
        first, mid, last = errs[:3], errs[n // 2 - 1:n // 2 + 2], errs[-3:]
        check(all(abs(e) <= 1 for e in errs) and max(abs(e) for e in errs) * 1000 / fr < 42,
              f'10. {label}: all {n} camera switches on their planned frame (err frames start {first} mid {mid} end {last}, max {max(abs(e) for e in errs)})')
        return errs
    for fps_plan, (fn, fd) in ((24, (24, 1)), (29.97, (30000, 1001))):
        pl = dict(plan, resolution=720, fps=fps_plan, duration=DUR, videoPieces=dpieces)
        t0 = time.time()
        s, ct, d = mp_post('/api/render', {'plan': json.dumps(pl)}, {'audio': ('master45.wav', longwav), **{k: (v.name, v) for k, v in dcams.items()}})
        check(s == 200, f'10. {len(dpieces)}-switch multicam render @ {fps_plan} fps ({srv.pick_video_encoder(1280, 720)}) -> {s} in {time.time()-t0:.1f}s {d[:300] if s != 200 else ""}')
        if s == 200:
            out = base / f'drift-{fps_plan}.mp4'; out.write_bytes(d)
            check_drift(out, fn, fd, f'HTTP {fps_plan} fps {srv.pick_video_encoder(1280, 720)}')
    # the camera-piece program itself, per encoder (libx264 everywhere, h264_videotoolbox on a Mac that has it)
    kinds = ['libx264'] + (['videotoolbox'] if srv.pick_video_encoder(1280, 720) == 'videotoolbox' else [])
    for kind in kinds:
        td = Path(tempfile.mkdtemp(prefix='ps-drift-', dir=base))
        prog = srv.render_program_pieces(dpieces, {k: str(v) for k, v in dcams.items()}, str(td), 1280, 720, 30000 / 1001 if kind == 'libx264' else 24, DUR, kind)
        fnum, fden = (30000, 1001) if kind == 'libx264' else (24, 1)
        pts = sorted(float(x.split(',')[0]) for x in subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', prog], text=True).split())
        fr = fnum / fden
        gaps = [k for k in range(len(pts) - 1) if abs((pts[k + 1] - pts[k]) * fr - 1) > 0.02]
        total = round(DUR * fr)
        sd = stream_durs(prog)
        check(len(pts) == total and not gaps and abs(pts[-1] - (total - 1) / fr) < 0.002 and set(sd) == {'video'},
              f'10. program.mp4 ({kind} @ {fnum}/{fden}): {len(pts)}/{total} frames, {len(gaps)} timestamp gaps, last frame at {pts[-1]:.4f}s (want {(total - 1) / fr:.4f}s), streams {sorted(sd)}')

    # 4. errors are clean JSON, never a bare 500
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan)}, {})
    check(s == 400 and 'json' in ct and 'audio' in json.loads(d)['error'], f'4. missing audio -> 400 JSON: {d[:120]}')
    s, ct, d = mp_post('/api/render', {'plan': '{not json'}, {'audio': ('master.wav', wav)})
    check(s == 400 and 'JSON' in json.loads(d)['error'], f'4. bad plan -> 400 JSON: {d[:120]}')
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(dict(plan, videoPieces=pieces))}, {'audio': ('master.wav', wav)})
    check(s == 400 and 'camera' in json.loads(d)['error'], f'4. pieces without camera files -> 400 JSON: {d[:120]}')
    s, d = get('/api/health')
    check(s == 200, '4. connection/server healthy after error responses')

    # 6. v4.3.2: realistic 507 message, orphan cleanup, zero-copy render from camera files in place
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=20); c.putrequest('POST', '/api/render')
    for k, v in {'Origin': GH, 'Content-Type': 'multipart/form-data; boundary=zz', 'Content-Length': str(10**15)}.items(): c.putheader(k, v)
    c.endheaders(); rr = c.getresponse(); d = rr.read(); c.close()
    check(rr.status == 507 and 'needs about' in json.loads(d)['error'] and 'available' in json.loads(d)['error'], f'6. too-big upload -> 507 with need/available: {d[:160]}')
    check(not ORPHAN.exists() and LIVE.exists(), '6. orphaned job folder (dead helper) purged, folder of a running helper kept')
    tok = (base / 'priv' / 'tok').read_text().strip()
    def post_json(path, body, token=tok):
        c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=30); h = {'Origin': GH, 'Content-Type': 'application/json'}
        if token: h['X-Helper-Token'] = token
        c.request('POST', path, body=json.dumps(body), headers=h); r = c.getresponse(); dd = r.read(); c.close(); return r.status, json.loads(dd)
    s, j = post_json('/api/locate-media', {'files': [{'key': 'cam_0', 'name': 'A.mp4', 'size': 123}, {'key': 'x', 'name': "a'b", 'size': 1}]})
    check(s == 200 and j['ok'] and isinstance(j['found'], dict), f'6. /api/locate-media answers {s} {j}')
    s, j = post_json('/api/locate-media', {'files': []}, token='')
    check(s == 401, '6. /api/locate-media requires the token')
    plan6 = dict(plan, resolution=720, videoPieces=pieces[:2], duration=9.0, camPaths={'cam_0': str(cams['cam_0']), 'cam_1': str(cams['cam_1'])})
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan6)}, {'audio': ('master.wav', wav)})
    check(s == 401, f'6. in-place camera paths without token -> {s}')
    HDR_EXTRA['X-Helper-Token'] = tok
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan6)}, {'audio': ('master.wav', wav)})
    HDR_EXTRA.clear()
    if s == 200:
        out = base / 'z.mp4'; out.write_bytes(d)
        got = {t: color_name(rgb_at(out, t)) for t in (2.0, 6.5)}
    check(s == 200 and got == {2.0: 'red', 6.5: 'green'}, f'6. zero-copy render reads cameras in place (no camera upload) -> {s} {d[:200] if s != 200 else got}')
    HDR_EXTRA['X-Helper-Token'] = tok
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(dict(plan6, camPaths={'cam_0': '/etc/passwd'}))}, {'audio': ('master.wav', wav)})
    HDR_EXTRA.clear()
    check(s == 403, f'6. camera path outside the allowed folders -> {s}')

    # 7. v4.3.3: burned-in captions as PNG images (no libass needed), audio-only + multicam, and libass SRT with a nasty path
    cap1 = base / 'cap1.png'; ff('-f', 'lavfi', '-i', 'color=c=white:s=1280x720,format=rgba', '-vf', "geq=r=255:g=255:b=255:a='if(between(Y,560,680),255,0)'", '-frames:v', '1', str(cap1))
    cap2 = base / 'cap2.png'; ff('-f', 'lavfi', '-i', 'color=c=white:s=1280x720,format=rgba', '-vf', "geq=r=255:g=255:b=0:a='if(between(Y,560,680),255,0)'", '-frames:v', '1', str(cap2))
    def px(p, t, y):
        out = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', str(p), '-frames:v', '1', '-vf', f'crop=40:20:620:{y},scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
        return color_name(tuple(out[:3])) if max(out[:3]) < 200 or min(out[:3]) < 150 else 'white'
    capplan = [{'key': 'cap_0', 'start': 1.0, 'end': 3.0}, {'key': 'cap_1', 'start': 5.0, 'end': 7.5}]
    capfiles = {'cap_0': ('cap_0.png', cap1), 'cap_1': ('cap_1.png', cap2)}
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(dict(plan, captionImages=capplan, srt='1\n00:00:01,000 --> 00:00:03,000\nHoi\n'))}, {'audio': ('master.wav', wav), **capfiles})
    if s == 200:
        out = base / 'cap-a.mp4'; out.write_bytes(d)
        got = {t: px(out, t, 610) for t in (0.5, 2.0, 4.0, 6.0, 9.0)}
    check(s == 200 and got == {0.5: 'black', 2.0: 'white', 4.0: 'black', 6.0: 'yellow', 9.0: 'black'}, f'7. audio-only burned-in caption images -> {s} {d[:200] if s != 200 else got}')
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(dict(plan3, resolution=720, captionImages=capplan))}, {'audio': ('master.wav', wav), 'cam_0': ('A.mp4', cams['cam_0']), 'cam_1': ('B.mp4', cams['cam_1']), 'cam_2': ('C.MOV', cams['cam_2']), **capfiles})
    if s == 200:
        out = base / 'cap-m.mp4'; out.write_bytes(d)
        got = {t: px(out, t, 610) for t in (2.0, 6.0, 16.0)}; under = px(out, 2.0, 100)
    check(s == 200 and got == {2.0: 'white', 6.0: 'yellow', 16.0: 'red'} and under == 'red', f'7. multicam burned-in caption images over camera switches -> {s} {d[:200] if s != 200 else (got, under)}')
    if srv.ffmpeg_has_filter('subtitles'):
        s, ct, d = mp_post('/api/render', {'plan': json.dumps(dict(plan, srt="1\n00:00:01,000 --> 00:00:03,000\nHallo, daar: [test] 'quote'\n"))}, {'audio': ('master.wav', wav)})
        check(s == 200, f'7. libass SRT fallback (escaped filename=/force_style=) -> {s} {d[:200] if s != 200 else ""}')
    else:
        s, ct, d = mp_post('/api/render', {'plan': json.dumps(dict(plan, srt='1\n00:00:01,000 --> 00:00:03,000\nHoi\n'))}, {'audio': ('master.wav', wav)})
        check(s == 422 and 'v6.2.3' in json.loads(d)['error'], f'7. SRT-only from an old page on an ffmpeg without libass -> clean {s}, not 500')
    fe = srv.ff_escape("/T7 Shield/a:b'c,d[e];f.srt")
    check(fe == "/T7 Shield/a\\\\:b\\\\\\'c\\,d\\[e\\]\\;f.srt", f'7. ff_escape escapes option + graph level: {fe}')

    # 5. > 2 GiB upload (the case that crashed v4.3.0 on macOS): streamed, low memory, HTTP 200
    if BIG:
        pad = base / 'big.mov'
        with open(pad, 'wb') as f: f.truncate((2 << 30) + (150 << 20))
        t0 = time.time()
        s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan)}, {'audio': ('master.wav', wav), 'unused_big': ('big.mov', pad)})
        hwm = 0
        for line in open(f'/proc/{proc.pid}/status'):
            if line.startswith('VmHWM'): hwm = int(line.split()[1]) // 1024
        check(s == 200 and ct == 'video/mp4', f'5. 2.15 GiB upload -> {s} in {time.time()-t0:.1f}s')
        check(hwm < 400, f'5. helper peak RSS {hwm} MB (< 400 MB, upload streamed to disk)')
        pad.unlink()
    time.sleep(1.5)
    leftovers = [p for p in Path(tempfile.gettempdir()).glob('ps-render-*') if p not in PRE]
    check(not leftovers, f'temp render folders cleaned up ({len(leftovers)} left)')
finally:
    proc.terminate(); proc.wait(5)
    import shutil as _s2; _s2.rmtree(LIVE, ignore_errors=True); _s2.rmtree(ORPHAN, ignore_errors=True)

# 8. ENOSPC while streaming the upload -> clean 507 (no traceback), partial upload removed
import io, errno as _errno
class FakeH:
    def __init__(self, body, b):
        self.headers = {'Content-Type': 'multipart/form-data; boundary=' + b, 'Content-Length': str(len(body))}
        self.rfile = io.BytesIO(body); self.close_connection = False; self._body_read = False
b = 'XyZb'
body = (f'--{b}\r\nContent-Disposition: form-data; name="cam_0"; filename="A.mov"\r\n\r\n').encode() + b'x' * 3000000 + f'\r\n--{b}--\r\n'.encode()
class Full:
    def __init__(self, *a, **k): self.n = 0
    def write(self, d):
        self.n += len(d)
        if self.n > 1000000: raise OSError(_errno.ENOSPC, 'No space left on device')
    def close(self): pass
    def __enter__(self): return self
    def __exit__(self, *a): return False
td = Path(tempfile.mkdtemp(prefix='enospc-'))
real_open = srv.__dict__.get('open'); srv.open = lambda p, m='r', *a, **k: Full() if 'w' in m else open(p, m, *a, **k)
try:
    srv.parse_multipart_to_dir(FakeH(body, b), str(td)); code = 200
except srv.HttpError as e:
    code, msg = e.code, e.msg
finally:
    del srv.open
check(code == 507 and 'No space left' in msg and not list(td.glob('upload-*')), f'8. ENOSPC mid-upload -> HTTP {code} JSON error, partial upload removed')

# 9. locate_media_files: Spotlight-less walk over /Volumes-style roots (exFAT T7), exact name + size, skips .Trashes, depth-bounded
vol = base / 'Volumes' / 'T7 Shield'; deep = vol / 'Shoots' / '2026-12-20' / 'CAM A' / 'CLIPS'; deep.mkdir(parents=True)
(deep / "C0001 'take'.MP4").write_bytes(b'v' * 12345)
(vol / '.Trashes').mkdir(); (vol / '.Trashes' / 'C0002.MP4').write_bytes(b'v' * 999)
(vol / 'Other').mkdir(); (vol / 'Other' / 'C0003.MP4').write_bytes(b'v' * 50)
far = vol / '1' / '2' / '3' / '4' / '5' / '6' / '7'; far.mkdir(parents=True); (far / 'C0004.MP4').write_bytes(b'v' * 10)
os.environ['PODCAST_HELPER_WALK_ROOTS'] = str(base / 'Volumes' / 'T7 Shield'); os.environ['PODCAST_HELPER_ALLOWED_ROOTS'] = str(base)
t0 = time.time()
fnd = srv.locate_media_files([{'key': 'cam_0', 'name': "C0001 'take'.MP4", 'size': 12345}, {'key': 'cam_1', 'name': 'C0002.MP4', 'size': 999},
                               {'key': 'cam_2', 'name': 'C0003.MP4', 'size': 51}, {'key': 'cam_3', 'name': 'C0004.MP4', 'size': 10}])
check(fnd == {'cam_0': os.path.realpath(deep / "C0001 'take'.MP4")} and time.time() - t0 < 5, f'9. walk fallback finds the T7 file (apostrophe name) in {time.time()-t0:.2f}s; .Trashes, wrong size and too-deep ignored: {fnd}')
# 9b. v4.3.5: mic WAVs (aud_N keys) are found too (Resolve .otio/.fcpxml absolute paths); other key shapes still refused
(deep / 'Track1-Mic 1.wav').write_bytes(b'w' * 4321)
fnd2 = srv.locate_media_files([{'key': 'aud_1', 'name': 'Track1-Mic 1.wav', 'size': 4321}, {'key': 'mic_1', 'name': 'Track1-Mic 1.wav', 'size': 4321}, {'key': 'aud_2', 'name': '../x.wav', 'size': 1}])
check(fnd2 == {'aud_1': os.path.realpath(deep / 'Track1-Mic 1.wav')}, f'9b. aud_N mic WAV located, mic_1 / path names refused: {fnd2}')

log = (base / 'helper.log').read_text()
check('Traceback' not in log, 'no Python tracebacks in the helper log')
print(f'\n{sum(results)}/{len(results)} passed')
sys.exit(0 if all(results) else 1)
