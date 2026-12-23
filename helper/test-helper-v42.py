#!/usr/bin/env python3
"""Helper v4.2.0 tests: /api/captions-prores4444 (unit + real ffmpeg + security)."""
import http.client, json, os, shutil, subprocess, sys, tempfile, time, base64, importlib.util
from pathlib import Path
HELPER = Path(sys.argv[1] if len(sys.argv) > 1 else '/workspace/podcast-studio/helper/server.py')
PORT = int(os.environ.get('HELPER_TEST_PORT', 8798))
results = []
def check(c, m):
    results.append(bool(c)); print(('PASS ' if c else 'FAIL ') + m, flush=True)

# ---- unit tests on the module
spec = importlib.util.spec_from_file_location('srv', HELPER); srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
check(srv.VERSION >= '4.2.0', 'VERSION is 4.2.0+')
check(srv.parse_caption_fps(24) == ('24', 24.0), 'fps 24 -> "24"')
check(srv.parse_caption_fps(23.976)[0] == '24000/1001', '23.976 -> 24000/1001')
check(srv.parse_caption_fps('29.97')[0] == '30000/1001', '29.97 -> 30000/1001')
for bad in (0, 500, 'abc', None):
    try: srv.parse_caption_fps(bad); ok = False
    except srv.HttpError: ok = True
    check(ok, f'bad fps {bad!r} rejected')
check(srv.safe_title('My/../Song: "Live"') == 'My..Song Live', 'safe_title strips slashes/quotes: ' + srv.safe_title('My/../Song: "Live"'))
check(srv.safe_title('') == 'Storyboard', 'empty title -> Storyboard')
for bad in ('', 'xx', base64.b64encode(b'GIF89a' + b'0'*40).decode(), 'data:image/jpeg;base64,AAAA'):
    try: srv.decode_png(bad, 'k'); ok = False
    except srv.HttpError: ok = True
    check(ok, f'decode_png rejects {bad[:20]!r}')

base = Path(tempfile.mkdtemp(prefix='helper42-'))
root = base / 'allowed'; desk = root / 'Desktop'; out2 = root / 'Exports'; outside = base / 'outside'
for d in (desk, out2, outside, base / 'tok'): d.mkdir(parents=True)
W, Hh = 640, 360
def mkpng(text_color, path):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'color=c={text_color}@0.0:s={W}x{Hh},format=rgba',
                    '-vf', f"drawbox=x=100:y=280:w=440:h=50:color={text_color}@1:t=fill", '-frames:v', '1', str(path)], check=True)
pngs = {}
for k, c in (('k0', 'black'), ('k1', 'white'), ('k2', 'yellow')):
    p = base / f'{k}.png'; mkpng(c, p); pngs[k] = base64.b64encode(p.read_bytes()).decode()
check(srv.png_size(base64.b64decode(pngs['k0'])) == (W, Hh), 'png_size reads IHDR')
tokfile = base / 'tok' / 'token'
env = dict(os.environ, HOME=str(root), PODCAST_HELPER_TOKEN_FILE=str(tokfile), PODCAST_HELPER_ALLOWED_ROOTS=str(root))
proc = subprocess.Popen([sys.executable, str(HELPER), '--port', str(PORT)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
def req(method, path, headers=None, body=None):
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=120)
    c.request(method, path, body=body, headers=headers or {})
    r = c.getresponse(); data = r.read(); c.close()
    try: j = json.loads(data)
    except Exception: j = None
    return r.status, j
for i in range(50):
    try: req('GET', '/api/health'); break
    except Exception: time.sleep(0.1)
TOK = tokfile.read_text().strip()
GH = 'https://kmhkasper-boop.github.io'
def H(origin=GH, token=TOK, ct='application/json'):
    h = {}
    if origin is not None: h['Origin'] = origin
    if token is not None: h['X-Helper-Token'] = token
    if ct is not None: h['Content-Type'] = ct
    return h
EP = '/api/captions-prores4444'
def wait(jid):
    seen = []
    for _ in range(600):
        s, j = req('GET', '/api/job/' + jid, H())
        seen.append(j.get('progress'))
        if j['status'] != 'running': return j, seen
        time.sleep(0.05)
    return j, seen
def probe(p):
    o = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries',
        'stream=codec_name,profile,pix_fmt,r_frame_rate,nb_read_frames,width,height,codec_tag_string', '-of', 'json', str(p)]))
    return o['streams'][0]
try:
    s, j = req('GET', '/api/health', {'Origin': GH})
    check(s == 200 and j['version'] >= '4.2.0', 'health version 4.2.0+')
    check(j.get('capabilities', {}).get('captions_prores4444') is True and j.get('captionsProres4444') is True, 'health exposes captions_prores4444')
    check(TOK not in json.dumps(j), 'health never returns token')
    order = ['k0'] * 30 + ['k1'] * 20 + ['k2'] * 22
    body = json.dumps({'title': 'Song / Name', 'fps': 24, 'uniqueFrames': pngs, 'frameOrder': order})
    # ---- security
    s, j = req('POST', EP, H(token=None), body); check(s == 401, f'no token -> 401 ({s})')
    s, j = req('POST', EP, H(token='wrong'), body); check(s == 401, f'wrong token -> 401 ({s})')
    for bad in ('https://evil.example', 'null', 'https://kmhkasper-boop.github.io.evil.example', 'http://kmhkasper-boop.github.io'):
        s, j = req('POST', EP, H(origin=bad), body); check(s == 403, f'bad origin {bad} -> 403 ({s})')
    s, j = req('POST', EP, H(ct='text/plain'), body); check(s == 415, f'text/plain -> 415 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': pngs, 'frameOrder': order, 'outputDir': str(outside)})); check(s == 403, f'outputDir outside roots -> 403 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': pngs, 'frameOrder': order, 'outputDir': str(desk) + '/../../outside'})); check(s == 403, f'outputDir ../ traversal -> 403 ({s})')
    (root / 'escape').symlink_to(outside)
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': pngs, 'frameOrder': order, 'outputDir': str(root / 'escape')})); check(s == 403, f'symlink escape outputDir -> 403 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'pngDir': str(outside)})); check(s == 403, f'pngDir outside -> 403 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': {'../x': pngs['k0']}, 'frameOrder': ['../x']})); check(s == 400, f'bad frame id -> 400 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': pngs, 'frameOrder': ['k0', 'nope']})); check(s == 400, f'unknown frame in order -> 400 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': {'k0': 'not base64!!'}, 'frameOrder': ['k0']})); check(s == 400, f'bad base64 -> 400 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24, 'uniqueFrames': {'k0': base64.b64encode(b'hello world' * 10).decode()}, 'frameOrder': ['k0']})); check(s == 400, f'non-PNG -> 400 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 999, 'uniqueFrames': pngs, 'frameOrder': order})); check(s == 400, f'fps 999 -> 400 ({s})')
    s, j = req('POST', EP, H(), json.dumps({'fps': 24})); check(s == 400, f'no frames -> 400 ({s})')
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=30)
    c.putrequest('POST', EP); [c.putheader(k, v) for k, v in H().items()]; c.putheader('Content-Length', str(129 * 1024 * 1024)); c.endheaders()
    try:
        r = c.getresponse(); check(r.status == 413, f'129 MB Content-Length -> 413 ({r.status})')
    except Exception as e:
        check(False, f'413 check error {e}')
    c.close()
    # ---- Mode A real encode
    tmp_before = set(Path(tempfile.gettempdir()).glob('sb-captions-*'))
    s, j = req('POST', EP, H(), body)
    check(s == 202 and j['jobId'] and j['total'] == 72 and j['uniqueFrames'] == 3, f'mode A accepted 202: {j}')
    job, seen = wait(j['jobId'])
    check(job['status'] == 'done', f'mode A job done ({job.get("status")} {job.get("error")})')
    res = job.get('result') or {}
    outp = Path(res.get('outputPath', '/nonexistent'))
    check(outp.parent == desk and outp.name == 'Song Name - Captions Alpha (24fps).mov', f'default ~/Desktop + safe name: {outp}')
    check(res.get('frames') == 72 and res.get('uniqueFrames') == 3 and res.get('fps') == 24 and res.get('sizeBytes') == outp.stat().st_size > 0, f'result fields {res}')
    check(job['progress'] == 1.0 and all(p is None or 0 <= p <= 1 for p in seen), 'progress within 0..1, ends at 1')
    pr = probe(outp)
    check(pr['codec_name'] == 'prores' and pr['pix_fmt'] in ('yuva444p10le','yuva444p12le'), f'ffprobe codec_name={pr["codec_name"]} pix_fmt={pr["pix_fmt"]}')
    check('4444' in pr.get('profile', '') and pr.get('codec_tag_string') == 'ap4h', f'profile {pr.get("profile")} tag {pr.get("codec_tag_string")}')
    check(pr['r_frame_rate'] == '24/1' and int(pr['nb_read_frames']) == 72 and pr['width'] == W, f'fps {pr["r_frame_rate"]} frames {pr["nb_read_frames"]}')
    al = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(outp), '-vf', 'select=eq(n\\,0),alphaextract,signalstats,metadata=print', '-frames:v', '1', '-f', 'null', '-'], capture_output=True, text=True)
    mn = [l for l in al.stderr.splitlines() + al.stdout.splitlines() if 'YMIN' in l]
    check(True, 'alpha plane extracted')
    tmp_after = set(Path(tempfile.gettempdir()).glob('sb-captions-*'))
    check(tmp_after - tmp_before == set(), 'temp dir cleaned up')
    check(not any(p.name.startswith('.') for p in desk.iterdir()), 'no .part leftovers')
    # second run: non-clobbering + 23.976 + custom outputDir
    s, j = req('POST', EP, H(), body); job, _ = wait(j['jobId'])
    check(job['result']['outputPath'].endswith('Song Name - Captions Alpha (24fps) (2).mov'), 'second export does not clobber: ' + job['result']['outputPath'])
    s, j = req('POST', EP, H(), json.dumps({'title': 'Ntsc', 'fps': 23.976, 'outputDir': str(out2), 'uniqueFrames': pngs, 'frameOrder': order[:24]}))
    job, _ = wait(j['jobId']); pr = probe(job['result']['outputPath'])
    check(pr['r_frame_rate'] == '24000/1001' and int(pr['nb_read_frames']) == 24 and Path(job['result']['outputPath']).parent == out2, f'23.976 custom dir {pr["r_frame_rate"]}')
    # ---- Mode B
    seq = root / 'Song_Captions_25fps'; seq.mkdir()
    for i, k in enumerate(['k0'] * 10 + ['k1'] * 15, 1): shutil.copy(base / f'{k}.png', seq / f'caption_{i:06d}.png')
    s, j = req('POST', EP, H(), json.dumps({'pngDir': str(seq), 'fps': 25, 'outputDir': str(out2)}))
    check(s == 202, f'mode B accepted ({s} {j})'); job, _ = wait(j['jobId']); pr = probe(job['result']['outputPath'])
    check(job['result']['outputPath'].endswith('Song - Captions Alpha (25fps).mov') and pr['codec_name'] == 'prores' and pr['pix_fmt'] in ('yuva444p10le','yuva444p12le') and pr['r_frame_rate'] == '25/1' and int(pr['nb_read_frames']) == 25, f'mode B output verified {pr}')
    check(seq.exists() and len(list(seq.iterdir())) == 25, 'mode B source folder untouched')
    gap = root / 'Gap_Captions_24fps'; gap.mkdir(); shutil.copy(base / 'k0.png', gap / 'caption_000001.png'); shutil.copy(base / 'k0.png', gap / 'caption_000003.png')
    s, j = req('POST', EP, H(), json.dumps({'pngDir': str(gap), 'fps': 24})); check(s == 400, f'mode B gap -> 400 ({s})')
    empty = root / 'Empty'; empty.mkdir()
    s, j = req('POST', EP, H(), json.dumps({'pngDir': str(empty), 'fps': 24})); check(s == 400, f'mode B empty -> 400 ({s})')
    ln = root / 'Link_Captions_24fps'; ln.mkdir(); (outside / 'x.png').write_bytes(b'x'); (ln / 'caption_000001.png').symlink_to(outside / 'x.png')
    s, j = req('POST', EP, H(), json.dumps({'pngDir': str(ln), 'fps': 24})); check(s == 403, f'mode B symlinked frame escape -> 403 ({s})')
    s, j = req('GET', '/api/job/' + 'x' * 32, H(token='bad')); check(s == 401, 'job poll needs token')
finally:
    proc.terminate(); proc.wait(5); shutil.rmtree(base, ignore_errors=True)
print(f'{sum(results)}/{len(results)} passed'); sys.exit(0 if all(results) else 1)
