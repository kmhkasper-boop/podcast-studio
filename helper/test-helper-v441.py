#!/usr/bin/env python3
"""Helper v4.4.1 tests: POST /api/reveal (Storyboard Studio "Finder" button) — absolute path or name + size + relPath + folderName,
token + origin checks, scope ($HOME, /Volumes, /tmp only), exact byte size, folder-tail disambiguation, project-folder cache. Synthetic files only."""
import http.client, json, os, subprocess, sys, tempfile, time, importlib.util
from pathlib import Path
HELPER = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent / 'server.py')
PORT = int(os.environ.get('HELPER_TEST_PORT', 8798))
results = []
def check(c, m):
    results.append(bool(c)); print(('PASS ' if c else 'FAIL ') + m, flush=True)

spec = importlib.util.spec_from_file_location('srv', HELPER); srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
check(srv.VERSION >= '4.4.1', 'VERSION is 4.4.1+')
base = Path(tempfile.mkdtemp(prefix='helper441-'))
home = base / 'home'; vols = base / 'Volumes'; outside = Path(tempfile.mkdtemp(prefix='outside441-', dir='/var/tmp' if os.path.isdir('/var/tmp') else None))
for d in ['home', 'priv', 'Volumes/T7/Lucas/The floor keeps the steps/Clips 1080p', 'Volumes/T7/Lucas/Sams toy train/Clips 1080p', 'home/Drive/My Drive/The floor keeps the steps/Clips 1080p']:
    (base / d).mkdir(parents=True, exist_ok=True)
A = vols / 'T7/Lucas/The floor keeps the steps/Clips 1080p/S03_clip.mp4'; A.write_bytes(b'a' * 4096)
B = vols / 'T7/Lucas/Sams toy train/Clips 1080p/S03_clip.mp4'; B.write_bytes(b'b' * 4096)          # same name + size, other project
C = home / 'Drive/My Drive/The floor keeps the steps/Clips 1080p/S03_clip.mp4'; C.write_bytes(b'c' * 5000)  # same name, other size
STILL = vols / 'T7/Lucas/The floor keeps the steps/page 03.jpg'; STILL.write_bytes(b'j' * 777)
SECRET = outside / 'S03_clip.mp4'; SECRET.write_bytes(b'x' * 4096)
env = dict(os.environ, HOME=str(home), PODCAST_HELPER_TOKEN_FILE=str(base / 'priv' / 'tok'), PODCAST_HELPER_ALLOWED_ROOTS=str(base),
           PODCAST_HELPER_WALK_ROOTS=str(base), PODCAST_HELPER_REVEAL_DRYRUN='1')
proc = subprocess.Popen([sys.executable, str(HELPER), '--port', str(PORT)], env=env, stdout=subprocess.DEVNULL, stderr=open(base / 'helper.log', 'w'))
GH = 'https://kmhkasper-boop.github.io'
def req(method, path, body=None, token=None, origin=GH, ct='application/json'):
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=30)
    h = {'Host': '127.0.0.1:%d' % PORT}
    if origin: h['Origin'] = origin
    if ct: h['Content-Type'] = ct
    if token: h['X-Helper-Token'] = token
    c.request(method, path, body=json.dumps(body) if body is not None else None, headers=h)
    r = c.getresponse(); d = r.read(); c.close()
    try: return r.status, json.loads(d)
    except Exception: return r.status, {}
try:
    for _ in range(100):
        try:
            s, h = req('GET', '/api/health'); break
        except OSError: time.sleep(0.1)
    check(s == 200 and h.get('version') >= '4.4.1' and h.get('reveal') is True and h['capabilities'].get('reveal') is True, 'health: 4.4.1+ reveal capability')
    tok = (base / 'priv' / 'tok').read_text().strip()
    s, j = req('POST', '/api/reveal', {'path': str(A)})
    check(s == 401, 'no token -> 401 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'path': str(A)}, token=tok, origin='https://evil.example')
    check(s == 403, 'foreign origin -> 403 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'path': str(A)}, token=tok, ct='text/plain')
    check(s == 415, 'non-JSON content type -> 415 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'path': str(A)}, token=tok)
    check(s == 200 and j.get('path') == os.path.realpath(A) and j.get('method') == 'path' and j.get('revealed') is False, 'absolute path -> 200, exact path (dry run): %s' % j)
    s, j = req('POST', '/api/reveal', {'path': str(SECRET)}, token=tok)
    check(s == 403, 'path outside the allowed roots -> 403 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'path': 'relative/x.mp4'}, token=tok)
    check(s == 400, 'relative path -> 400 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'path': str(base / 'priv' / 'tok')}, token=tok)
    check(s == 403, "helper's private token folder -> 403 (%s)" % s)
    t0 = time.time()
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 4096, 'relPath': 'Clips 1080p/S03_clip.mp4', 'folderName': 'The floor keeps the steps'}, token=tok)
    check(s == 200 and j.get('path') == os.path.realpath(A), 'name+size+relPath+folderName picks the right project among same-name/same-size files: %s' % j.get('path'))
    check(j.get('ambiguous') == 0, 'unique folder-tail match (ambiguous=0)')
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 4096, 'relPath': 'Clips 1080p/S03_clip.mp4', 'folderName': 'Sams toy train'}, token=tok)
    check(s == 200 and j.get('path') == os.path.realpath(B), 'other project folder name -> the other file')
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 5000, 'relPath': 'Clips 1080p/S03_clip.mp4', 'folderName': 'The floor keeps the steps'}, token=tok)
    check(s == 200 and j.get('path') == os.path.realpath(C), 'exact byte size decides between copies (Drive copy with a different size): %s' % j.get('path'))
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 4096, 'relPath': 'Clips 1080p/S03_clip.mp4', 'folderName': 'The floor keeps the steps'}, token=tok)
    check(s == 200 and j.get('method') == 'cache' and j.get('path') == os.path.realpath(A), 'second reveal in the same project uses the remembered folder (method=cache, %s ms)' % j.get('ms'))
    s, j = req('POST', '/api/reveal', {'name': 'page 03.jpg', 'size': 777, 'relPath': 'page 03.jpg', 'folderName': 'The floor keeps the steps'}, token=tok)
    check(s == 200 and j.get('path') == os.path.realpath(STILL), 'stills (jpg) at the project root are revealed too')
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 999}, token=tok)
    check(s == 404, 'wrong size -> 404 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 4096}, token=tok)
    check(s == 409, 'same name + size in two places and no folder info -> 409 (not guessed) (%s)' % s)
    s, j = req('POST', '/api/reveal', {'name': 'S03_clip.mp4', 'size': 4096, 'relPath': '../../x/S03_clip.mp4', 'folderName': 'x'}, token=tok)
    check(s == 400, 'relPath with .. -> 400 (%s)' % s)
    s, j = req('POST', '/api/reveal', {'name': 'a/b.mp4', 'size': 1}, token=tok)
    check(s == 400, 'name with a slash -> 400 (%s)' % s)
    s, j = req('POST', '/api/reveal', {}, token=tok)
    check(s == 400, 'empty body -> 400 (%s)' % s)
    # pure function checks
    check(srv._tail_score('/V/T7/P/Clips/a.mp4', ['P', 'Clips', 'a.mp4']) == 3 and srv._tail_score('/V/T7/Q/Clips/a.mp4', ['P', 'Clips', 'a.mp4']) == 2, '_tail_score counts matching trailing folders')
finally:
    proc.terminate(); proc.wait(5)
print(f'{sum(results)}/{len(results)} passed')
sys.exit(0 if all(results) else 1)
