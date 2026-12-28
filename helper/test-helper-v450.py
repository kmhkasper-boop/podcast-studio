#!/usr/bin/env python3
"""Helper v4.5.0 tests: transparent lower thirds. ffprobe alpha detection, /api/proxy alpha=auto -> VP9 .webm with a real
alpha plane (yuva420p), opaque files keep the H.264 proxy, and /api/render composites a ProRes 4444 alpha .mov as a
transparent full-frame overlay (pixel checks). Synthetic media only."""
import http.client, json, os, subprocess, sys, tempfile, time, importlib.util, uuid
from pathlib import Path
HELPER = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent / 'server.py')
PORT = int(os.environ.get('HELPER_TEST_PORT', 8796))
results = []
def check(c, m):
    results.append(bool(c)); print(('PASS ' if c else 'FAIL ') + m, flush=True)

spec = importlib.util.spec_from_file_location('srv', HELPER); srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
check(srv.VERSION == '4.5.0', 'VERSION is 4.5.0 (%s)' % srv.VERSION)
check(srv.overlay_rect('overlay', 1920, 1080) == (0, 0, 1920, 1080), "overlay_rect('overlay') = full frame")
parts_in = []
fl = srv.build_overlay_filters([{'kind': 'video', 'ref': 'lt', 'layout': 'overlay', 'alpha': True, 'outStart': 1, 'outEnd': 4, 'fadeSec': 0, 'mediaStart': 0}],
                               {'lt': '/tmp/x.mov'}, parts_in, '[v0]', 2, 1280, 720, 25, 10.0)
ftxt = json.dumps(fl)
check('force_original_aspect_ratio=decrease' in ftxt and 'black@0' in ftxt and 'yuva420p' in ftxt, 'overlay layout: fit inside + transparent pad + yuva420p (alpha kept)')
fl2 = srv.build_overlay_filters([{'kind': 'video', 'ref': 'b', 'layout': 'full', 'outStart': 1, 'outEnd': 4, 'fadeSec': 0, 'mediaStart': 0}],
                                {'b': '/tmp/x.mp4'}, [], '[v0]', 2, 1280, 720, 25, 10.0)
check('force_original_aspect_ratio=increase' in json.dumps(fl2), 'full-frame B-roll unchanged (fill + crop)')

base = Path(tempfile.mkdtemp(prefix='helper450-'))
def ff(*a): subprocess.run(['ffmpeg', '-v', 'error', '-y', *a], check=True)
LT = base / 'Lower third test.mov'
ff('-f', 'lavfi', '-i', "color=c=lime:s=640x360:r=25:d=3,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(between(X,40,399)*between(Y,260,329),255,0)'",
   '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16', str(LT))
OPQ = base / 'opaque.mp4'
ff('-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=25:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', str(OPQ))
wav = base / 'master.wav'; ff('-f', 'lavfi', '-i', 'sine=f=330:d=6:sample_rate=48000', '-ac', '2', '-c:a', 'pcm_s16le', str(wav))
photo = base / 'p1.jpg'; ff('-f', 'lavfi', '-i', 'color=c=yellow:s=400x400', '-frames:v', '1', str(photo))
check(srv.probe_video_alpha(str(LT)) is True, 'probe_video_alpha: ProRes 4444 .mov with alpha -> True')
check(srv.probe_video_alpha(str(OPQ)) is False, 'probe_video_alpha: opaque H.264 -> False')

env = dict(os.environ, HOME=str(base / 'home'), PODCAST_HELPER_TOKEN_FILE=str(base / 'priv' / 'tok'), PODCAST_HELPER_ALLOWED_ROOTS=str(base))
(base / 'home').mkdir(); (base / 'priv').mkdir()
proc = subprocess.Popen([sys.executable, str(HELPER), '--port', str(PORT)], env=env, stdout=subprocess.DEVNULL, stderr=open(base / 'helper.log', 'w'))
GH = 'https://kmhkasper-boop.github.io'
def mp_post(path, fields, files, timeout=600):
    b = '----WebKitFormBoundary' + uuid.uuid4().hex[:16]
    body = b''
    for k, v in fields.items():
        body += f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    for k, (fn, p) in files.items():
        body += f'--{b}\r\nContent-Disposition: form-data; name="{k}"; filename="{fn}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + Path(p).read_bytes() + b'\r\n'
    body += f'--{b}--\r\n'.encode()
    tokf = base / 'priv' / 'tok'
    h = {'Origin': GH, 'Content-Type': f'multipart/form-data; boundary={b}', 'Content-Length': str(len(body))}
    if tokf.exists(): h['X-Helper-Token'] = tokf.read_text().strip()
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=timeout)
    c.request('POST', path, body=body, headers=h)
    r = c.getresponse(); d = r.read(); ct = r.getheader('Content-Type', ''); c.close()
    return r.status, ct, d
def get(path):
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=10); c.request('GET', path, headers={'Origin': GH}); r = c.getresponse(); d = r.read(); c.close(); return r.status, d
def rgba_frame(p, t, decoder=None):
    cmd = ['ffmpeg', '-v', 'error'] + (['-c:v', decoder] if decoder else []) + ['-ss', f'{t:.3f}', '-i', str(p), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']
    out = subprocess.run(cmd, capture_output=True, check=True).stdout
    w, h = probe_wh(p)
    return out, w, h
def probe_wh(p):
    o = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', str(p)]))
    return o['streams'][0]['width'], o['streams'][0]['height']
def px(buf, w, x, y):
    i = (y * w + x) * 4; return tuple(buf[i:i + 4])

try:
    for i in range(80):
        try: s, d = get('/api/health'); break
        except Exception: time.sleep(0.1)
    hj = json.loads(d)
    check(s == 200 and hj['version'] == '4.5.0' and hj['capabilities'].get('alpha_proxy') is True, 'health: 4.5.0 + alpha_proxy capability')

    s, ct, d = mp_post('/api/proxy', {'alpha': 'auto'}, {'file': (LT.name, LT)})
    check(s == 200 and 'webm' in ct, f'/api/proxy alpha=auto on ProRes 4444 -> {s} {ct}')
    if s == 200:
        pw = base / 'proxy.webm'; pw.write_bytes(d)
        meta = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt:stream_tags', '-of', 'json', str(pw)]))['streams'][0]
        tags = {k.lower(): v for k, v in (meta.get('tags') or {}).items()}
        check(meta['codec_name'] == 'vp9' and tags.get('alpha_mode') == '1', 'proxy is VP9 with alpha_mode=1 (yuva420p): %s' % meta)
        buf, w, h = rgba_frame(pw, 1.0, 'libvpx-vp9')
        sx, sy = w / 640, h / 360
        top, box = px(buf, w, int(320 * sx), int(80 * sy)), px(buf, w, int(200 * sx), int(295 * sy))
        check(top[3] < 20 and box[3] > 235 and box[1] > 180 and box[0] < 90, f'proxy alpha plane: background transparent {top}, lower-third box opaque green {box}')
    s, ct, d = mp_post('/api/proxy', {'alpha': 'auto'}, {'file': ('opaque.mp4', OPQ)})
    check(s == 200 and ct == 'video/mp4', f'/api/proxy alpha=auto on an opaque file keeps the H.264 .mp4 proxy ({ct})')
    s, ct, d = mp_post('/api/proxy', {}, {'file': (LT.name, LT)})
    check(s == 200 and ct == 'video/mp4', f'/api/proxy without alpha= stays the old 720p H.264 proxy (backwards compatible) ({ct})')

    plan = {'resolution': 720, 'fps': 25, 'ceilingDb': -1.0, 'highPass80': False, 'makeupDb': 0, 'duration': 6.0, 'videoPieces': [], 'overlays': [
        {'kind': 'photo', 'ref': 'p1', 'layout': 'full', 'outStart': 0, 'outEnd': 6, 'fadeSec': 0, 'mediaStart': 0},
        {'kind': 'video', 'ref': 'lt', 'layout': 'overlay', 'alpha': True, 'outStart': 1, 'outEnd': 4, 'fadeSec': 0, 'mediaStart': 0}]}
    s, ct, d = mp_post('/api/render', {'plan': json.dumps(plan)}, {'audio': ('master.wav', wav), 'media_p1': ('p1.jpg', photo), 'media_lt': (LT.name, LT)})
    check(s == 200 and ct == 'video/mp4', f'/api/render with a ProRes 4444 lower third -> {s} {d[:300] if s != 200 else ""}')
    if s == 200:
        out = base / 'render.mp4'; out.write_bytes(d)
        buf, w, h = rgba_frame(out, 2.0)
        top, box = px(buf, w, 640, 100), px(buf, w, 400, 590)
        check(top[0] > 180 and top[1] > 180 and top[2] < 90, f'render t=2s: the transparent area shows the picture underneath (yellow) {top}')
        check(box[1] > 180 and box[0] < 90 and box[2] < 90, f'render t=2s: the lower-third box is composited on top (green) {box}')
        buf5, w, h = rgba_frame(out, 5.0)
        b5 = px(buf5, w, 400, 590)
        check(b5[0] > 180 and b5[1] > 180 and b5[2] < 90, f'render t=5s: lower third gone after its window (yellow) {b5}')
        meta = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', str(out)]))
        check(sorted(x['codec_type'] for x in meta['streams']) == ['audio', 'video'], 'render has exactly 1 video + 1 audio stream (no lower-third audio)')
finally:
    proc.terminate()
    try: proc.wait(5)
    except Exception: proc.kill()
print('%d/%d passed' % (sum(results), len(results)))
sys.exit(0 if all(results) else 1)
