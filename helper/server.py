#!/usr/bin/env python3
"""Podcast Studio / Storyboard Studio — Optional Local Helper v4.3.1 (127.0.0.1:8789)
Pure Python stdlib + ffmpeg/ffprobe subprocesses + optional local Whisper (mlx-whisper / faster-whisper / whisper CLI).
Provides:
  GET  /api/health               - Health (unauthenticated, never returns the token)
  POST /api/proxy                - Convert uploaded heavy/VFR camera video to lightweight 720p CFR H.264 proxy MP4
  POST /api/transcribe           - Local Dutch (nl) speech-to-text with word-level timestamps
  POST /api/render               - Fast native 720p/1080p/4K MP4 render via ffmpeg with Clean Limiter
  POST /api/proxy-local          - 720p proxies from local folder paths (token required, source fps preserved)
  POST /api/locate-media         - find camera originals on this Mac by exact name + size (zero-copy render, token required)
  POST /api/render-local         - Native render straight from local files (token required, source fps preserved)
  POST /api/storyboard-previews  - Storyboard Studio: background job making <clip dir>/_previews/<stem>.preview.mp4
  POST /api/captions-prores4444 - Storyboard Studio: alpha captions -> ProRes 4444 (yuva444p10le) .mov job
  POST /api/reveal               - Storyboard Studio v5.8: show a board file in Finder (open -R) by absolute path, or by
                                   name + byte size + relative path inside the opened project folder (token required)
  GET  /api/job/<id>             - Progress of a background job (token required)
  GET  /api/proxy-file?name=...  - Download a cached proxy (token required)

Security (v4.1.0):
  * exact-origin CORS allowlist (https://kmhkasper-boop.github.io, http://localhost[:port], http://127.0.0.1[:port])
  * JSON endpoints require Content-Type: application/json
  * local-filesystem endpoints require the per-install secret in the X-Helper-Token header
  * every local path is resolved with realpath and must stay inside $HOME (minus sensitive dot-dirs) or /Volumes
"""
import argparse, base64, binascii, errno, re, hmac, json, math, os, platform, secrets, shutil, stat, subprocess, sys, tempfile, threading, time, traceback, uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote

VERSION = "4.5.0"
def detect_stt_backends():
    found = []
    for mod, name in (("mlx_whisper", "mlx-whisper"), ("faster_whisper", "faster-whisper")):
        try:
            __import__(mod)
            found.append(name)
        except Exception:
            pass
    if shutil.which("whisper"):
        found.append("whisper-cli")
    return found

def has_tool(name):
    return shutil.which(name) is not None

def db_to_lin(db):
    return max(0.01, min(1.0, math.pow(10.0, float(db) / 20.0)))

MULTIPART_CHUNK = 1 << 20  # 1 MiB socket reads


def _multipart_boundary(ctype):
    m = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', ctype or "")
    if not m:
        raise HttpError(400, "Upload has no multipart boundary")
    return (m.group(1) or m.group(2)).encode("latin-1")


def _cd_param(cd, key):
    m = re.search(r'(?:^|;)\s*' + key + r'="((?:[^"\\]|\\.)*)"', cd, re.I) or re.search(r'(?:^|;)\s*' + key + r'=([^;\s]+)', cd, re.I)
    return m.group(1) if m else None


GIB = 1 << 30
DISK_FULL_MSG = ("The disk filled up during the render (No space left on device). Free some space, or keep your camera files "
                 "on the Mac or the T7 so the helper can read them in place instead of copying them, then try again.")


def _macos_important_free(path):
    """v4.3.2: the free space Finder shows. statvfs()/shutil.disk_usage() (and df) leave out APFS purgeable space
    (iCloud/Photos caches, local snapshots) that macOS frees automatically when an app writes, so on a Mac they can
    say 34 GB while Finder says 94 GB. Ask CoreFoundation for VolumeAvailableCapacityForImportantUsage instead."""
    import ctypes
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p
    cf.CFURLCreateFromFileSystemRepresentation.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]
    cf.CFURLCopyResourcePropertyForKey.restype = ctypes.c_bool
    cf.CFURLCopyResourcePropertyForKey.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    cf.CFNumberGetValue.restype = ctypes.c_bool
    cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    key = ctypes.c_void_p.in_dll(cf, "kCFURLVolumeAvailableCapacityForImportantUsageKey")
    raw = os.fsencode(path)
    url = cf.CFURLCreateFromFileSystemRepresentation(None, raw, len(raw), True)
    if not url:
        return None
    try:
        out = ctypes.c_void_p()
        if not cf.CFURLCopyResourcePropertyForKey(url, key, ctypes.byref(out), None) or not out.value:
            return None
        val = ctypes.c_int64(0)
        ok = cf.CFNumberGetValue(out, 4, ctypes.byref(val))  # kCFNumberSInt64Type
        cf.CFRelease(out)
        return val.value if ok and val.value > 0 else None
    finally:
        cf.CFRelease(url)


def disk_free_bytes(path):
    """Free space a new file can use: Finder's number on macOS, statvfs elsewhere (or if CoreFoundation fails)."""
    statvfs_free = shutil.disk_usage(path).free
    if sys.platform == "darwin":
        try:
            imp = _macos_important_free(path)
            if imp:
                return max(imp, statvfs_free)
        except Exception:
            pass
    return statvfs_free


def render_space_needed(upload_bytes):
    """v4.3.2: the upload lands on disk once (1.0x), plus room for the H.264 output and its intermediate pieces,
    which are far smaller than camera originals: a quarter of the upload, at least 2 GiB, at most 8 GiB."""
    return int(upload_bytes + min(max(upload_bytes * 0.25, 2 * GIB), 8 * GIB))


TMP_PREFIXES = ("ps-render-", "ps-proxy-", "ps-transcribe-", "ps-stt-")
ACTIVE_TMP = set()
ACTIVE_LOCK = threading.Lock()


def make_job_tmp(prefix):
    d = tempfile.mkdtemp(prefix=prefix)
    try:
        open(os.path.join(d, ".ps-owner-%d" % os.getpid()), "w").close()
    except OSError:
        pass
    with ACTIVE_LOCK:
        ACTIVE_TMP.add(os.path.realpath(d))
    return d


def drop_job_tmp(d):
    shutil.rmtree(d, ignore_errors=True)
    with ACTIVE_LOCK:
        ACTIVE_TMP.discard(os.path.realpath(d))


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


def _tmp_in_use(d):
    """A job folder is in use when this process is working in it or the helper process that made it still runs."""
    with ACTIVE_LOCK:
        if d in ACTIVE_TMP:
            return True
    try:
        owners = [int(n[len(".ps-owner-"):]) for n in os.listdir(d) if n.startswith(".ps-owner-")]
    except (OSError, ValueError):
        return True
    if not owners:
        return None  # made by helper <= 4.3.1: decide by age
    return any(pid != os.getpid() and _pid_alive(pid) for pid in owners)


def purge_stale_tmp(min_age=600):
    """v4.3.2: delete job folders left behind by crashed/aborted renders (never one that is in use)."""
    root = tempfile.gettempdir(); freed = 0; now = time.time(); gone = []
    try:
        names = os.listdir(root)
    except OSError:
        return 0, []
    for n in names:
        if not n.startswith(TMP_PREFIXES):
            continue
        d = os.path.realpath(os.path.join(root, n))
        try:
            if not os.path.isdir(d) or os.path.islink(os.path.join(root, n)):
                continue
            busy = _tmp_in_use(d)
            if busy or (busy is None and now - os.path.getmtime(d) < min_age):
                continue
            for r, _, fs in os.walk(d):
                for f in fs:
                    try: freed += os.path.getsize(os.path.join(r, f))
                    except OSError: pass
        except OSError:
            continue
        shutil.rmtree(d, ignore_errors=True); gone.append(n)
    return freed, gone


WALK_SKIP = {".Spotlight-V100", ".Trashes", ".fseventsd", ".DocumentRevisions-V100", ".TemporaryItems", "Backups.backupdb",
             "System", "Library", "Applications", "private", "usr", "bin", "sbin", "cores", "dev", "opt", "etc", "var", "tmp",
             "node_modules", "_previews"}


def _walk_roots():
    env = os.environ.get("PODCAST_HELPER_WALK_ROOTS")
    if env:
        return [r for r in env.split(os.pathsep) if r]
    if sys.platform != "darwin":
        return []
    roots = []
    try:
        root_dev = os.stat("/").st_dev
        for n in sorted(os.listdir("/Volumes")):
            v = os.path.join("/Volumes", n)
            try:
                if n.startswith(".") or os.path.islink(v) or not os.path.isdir(v) or os.stat(v).st_dev == root_dev:
                    continue  # skip the boot disk alias ("Macintosh HD" -> /) and Time Machine snapshot folders
            except OSError:
                continue
            if "TimeMachine" in n or "localsnapshots" in n:
                continue
            roots.append(v)
    except OSError:
        pass
    return roots


def walk_find(wanted, roots, max_depth=5, budget_s=5.0):
    """Exact name + size match on (external) volumes that Spotlight does not index, e.g. exFAT T7 SSDs.
    wanted: {name: {size: key}}; bounded by depth and time so a huge drive never stalls a render."""
    found = {}; t_end = time.time() + budget_s
    need = sum(len(v) for v in wanted.values())
    for root in roots:
        base_depth = root.rstrip(os.sep).count(os.sep)
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            if time.time() > t_end or len(found) >= need:
                return found
            depth = dirpath.count(os.sep) - base_depth
            dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in WALK_SKIP and not d.endswith((".app", ".photoslibrary", ".fcpbundle", ".lrdata"))] if depth < max_depth else []
            for fn in filenames:
                if fn in wanted:
                    fp = os.path.join(dirpath, fn)
                    try:
                        sz = os.path.getsize(fp)
                    except OSError:
                        continue
                    key = wanted[fn].get(sz)
                    if key and key not in found:
                        found[key] = fp
    return found


def locate_media_files(items):
    """v4.3.2 zero-copy render: find the camera originals already on this Mac (exact name + byte size), so the browser
    does not have to copy tens of GB through localhost into a temp folder. v4.3.3: Spotlight first, then a bounded walk
    of /Volumes/* for drives Spotlight does not index (exFAT T7/T7 Shield) and names Spotlight cannot query."""
    found = {}; reqs = []
    for it in items[:64]:  # v4.3.5: cameras + mic WAVs (Resolve .otio/.fcpxml absolute paths)
        if not isinstance(it, dict):
            continue
        key = str(it.get("key") or ""); name = str(it.get("name") or "")
        try:
            size = int(it.get("size") or 0)
        except (TypeError, ValueError):
            continue
        if not re.fullmatch(r"(cam|aud)_\d{1,3}", key) or size <= 0 or not name or len(name) > 255 or "/" in name or "\x00" in name:
            continue
        reqs.append((key, name, size))
    def accept(key, cand, size):
        try:
            real = check_media_input(cand, key)
            if os.path.getsize(real) == size:
                found[key] = real
                return True
        except (HttpError, OSError):
            pass
        return False
    if sys.platform == "darwin" and has_tool("mdfind"):
        for key, name, size in reqs:
            if any(c in name for c in "'\"\\*\n"):
                continue
            try:
                r = subprocess.run(["mdfind", "-0", "kMDItemFSName == '%s'" % name], capture_output=True, timeout=15)
            except Exception:
                continue
            for cand in [x.decode("utf-8", "replace") for x in r.stdout.split(b"\0") if x]:
                if accept(key, cand, size):
                    break
    missing = [(k, n, z) for k, n, z in reqs if k not in found]
    if missing:
        wanted = {}
        for k, n, z in missing:
            wanted.setdefault(n, {})[z] = k
        for key, cand in walk_find(wanted, _walk_roots()).items():
            size = next(z for k, n, z in missing if k == key)
            accept(key, cand, size)
    return found


# ---------------------------------------------------------------------------------------------------------------------
# v4.4.1: Reveal in Finder for Storyboard Studio. A browser (File System Access API / webkitdirectory) only knows a file's
# name, byte size, its path relative to the opened folder and that folder's name, never the absolute path. Find the file
# (remembered project folder, then Spotlight by exact name, then a bounded walk of /Volumes for exFAT drives Spotlight does
# not index), accept only exact byte-size matches inside $HOME / /Volumes / /tmp, prefer the longest matching path tail
# (<folderName>/<relPath>), and run  open -R <file>.
REVEAL_ROOT_CACHE = {}  # folderName -> [absolute project folders found earlier, newest first] (the next reveal in the same project is instant)
REVEAL_LOCK = threading.Lock()


def reveal_roots():
    roots = list(allowed_roots())
    for extra in ("/tmp", tempfile.gettempdir()):
        try:
            r = os.path.realpath(extra)
        except OSError:
            continue
        if r not in roots:
            roots.append(r)
    return roots


def reveal_path_ok(real):
    if not any(_inside(real, r) for r in reveal_roots()):
        return False
    home = os.path.realpath(os.path.expanduser("~"))
    for d in SENSITIVE_HOME_DIRS:
        sens = os.path.join(home, d)
        if _inside(real, sens) or _inside(real, os.path.realpath(sens)):
            return False
    tok_dir = os.path.realpath(os.path.dirname(token_file_path()))
    if _inside(real, tok_dir):
        return False
    return True


def _rel_parts(rel):
    rel = str(rel or "").replace("\\", "/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if any(p == ".." or "\x00" in p for p in parts):
        raise HttpError(400, "relPath must stay inside the project folder")
    return parts


def _tail_score(cand, tail):
    """How many trailing path components of cand match tail (compared case-insensitively, NFC)."""
    import unicodedata
    cp = [unicodedata.normalize("NFC", x).lower() for x in cand.split(os.sep) if x]
    tp = [unicodedata.normalize("NFC", x).lower() for x in tail]
    n = 0
    while n < len(cp) and n < len(tp) and cp[-1 - n] == tp[-1 - n]:
        n += 1
    return n


def _size_ok(p, size):
    try:
        return os.path.isfile(p) and (size is None or os.path.getsize(p) == size)
    except OSError:
        return False


def _reveal_walk(name, size, folder, rel, roots, budget_s=6.0, max_depth=8):
    """Bounded walk: returns (direct_hit, name_matches). A folder named like the project folder is checked directly."""
    hits = []; t_end = time.time() + budget_s
    for root in roots:
        if not os.path.isdir(root):
            continue
        base_depth = root.rstrip(os.sep).count(os.sep)
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            if time.time() > t_end:
                return None, hits
            depth = dirpath.count(os.sep) - base_depth
            if folder and rel and os.path.basename(dirpath) == folder:
                cand = os.path.join(dirpath, *rel)
                if _size_ok(cand, size):
                    return cand, hits
            dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in WALK_SKIP and not d.endswith((".app", ".photoslibrary", ".fcpbundle", ".lrdata", ".lrcat-data"))] if depth < max_depth else []
            if name in filenames:
                fp = os.path.join(dirpath, name)
                if _size_ok(fp, size):
                    hits.append(fp)
    return None, hits


def find_reveal_target(body):
    """Returns (abs_path, method, ambiguous_count). Raises HttpError(404/400/403)."""
    if not isinstance(body, dict):
        raise HttpError(400, "Expected a JSON object")
    raw = body.get("path")
    if raw:
        p = os.path.expanduser(str(raw).strip())
        if "\x00" in p or not os.path.isabs(p):
            raise HttpError(400, "path must be an absolute path")
        real = os.path.realpath(p)
        if not reveal_path_ok(real):
            raise HttpError(403, "path is outside the allowed folders ($HOME, /Volumes, /tmp)")
        if not os.path.exists(real):
            raise HttpError(404, "Not found: " + str(raw))
        return real, "path", 0
    name = str(body.get("name") or "").strip()
    rel = _rel_parts(body.get("relPath"))
    if not name and rel:
        name = rel[-1]
    if not name or len(name) > 255 or "/" in name or "\x00" in name:
        raise HttpError(400, "Send either an absolute path or name (+ size, relPath, folderName)")
    if rel and rel[-1] != name:
        rel = rel + [name]
    if not rel:
        rel = [name]
    size = body.get("size")
    try:
        size = int(size) if size is not None and str(size) != "" else None
    except (TypeError, ValueError):
        raise HttpError(400, "size must be a number of bytes")
    if size is not None and size < 0:
        raise HttpError(400, "size must be >= 0")
    folder = str(body.get("folderName") or "").strip()
    if "/" in folder or "\x00" in folder or folder in (".", ".."):
        folder = ""
    tail = ([folder] if folder else []) + rel
    # 1) the project folder found earlier
    with REVEAL_LOCK:
        cached = list(REVEAL_ROOT_CACHE.get(folder) or []) if folder else []
    for root in cached:
        cand = os.path.realpath(os.path.join(root, *rel))
        if reveal_path_ok(cand) and _size_ok(cand, size):
            return cand, "cache", 0
    cands = []
    seen = set()
    def add(c):
        try:
            real = os.path.realpath(c)
        except OSError:
            return
        if real in seen or not reveal_path_ok(real) or not _size_ok(real, size):
            return
        seen.add(real); cands.append(real)
    method = "spotlight"
    # 2) Spotlight, exact file name
    if sys.platform == "darwin" and has_tool("mdfind") and not any(c in name for c in "'\"\\*\n"):
        try:
            r = subprocess.run(["mdfind", "-0", "kMDItemFSName == '%s'" % name], capture_output=True, timeout=10)
            for c in [x.decode("utf-8", "replace") for x in r.stdout.split(b"\0") if x]:
                add(c)
        except Exception:
            pass
    best = max((_tail_score(c, tail) for c in cands), default=0)
    # 3) bounded walk (external exFAT drives are not in Spotlight; on other systems the allowed roots)
    if best < len(tail):
        roots = _walk_roots() if (sys.platform == "darwin" or os.environ.get("PODCAST_HELPER_WALK_ROOTS")) else reveal_roots()
        direct, hits = _reveal_walk(name, size, folder, rel, roots)
        if direct:
            add(direct)
        for h in hits:
            add(h)
        if direct or hits:
            method = "walk" if not best else method
    if not cands:
        raise HttpError(404, "Could not find %s (%s bytes) on this Mac" % (name, size if size is not None else "?"))
    scored = sorted(cands, key=lambda c: (-_tail_score(c, tail), len(c), c))
    top = _tail_score(scored[0], tail)
    same = [c for c in scored if _tail_score(c, tail) == top]
    if len(same) > 1 and (top <= 1 or top < len(tail)):
        raise HttpError(409, "%d files named %s with this size and no matching project folder; open the project folder in the app so it can send its folder name" % (len(same), name))
    pick = scored[0]
    if folder and top >= len(tail):
        root = pick
        for _ in rel:
            root = os.path.dirname(root)
        with REVEAL_LOCK:
            lst = [r for r in (REVEAL_ROOT_CACHE.get(folder) or []) if r != root]
            REVEAL_ROOT_CACHE[folder] = ([root] + lst)[:4]
    return pick, method, len(same) - 1


def reveal_in_finder(real):
    """open -R on macOS. PODCAST_HELPER_REVEAL_DRYRUN=1 (tests) or another OS: report only."""
    if os.environ.get("PODCAST_HELPER_REVEAL_DRYRUN") == "1" or sys.platform != "darwin" or not has_tool("open"):
        return False
    subprocess.Popen(["open", "-R", real], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    return True


def parse_multipart_to_dir(handler, tmpdir, max_field_bytes=16 << 20, need_fn=None):
    """v4.3.1: stream a multipart/form-data upload straight from the socket into tmpdir.

    Returns (fields{name: str}, files{name: (filename, path)}).

    v4.3.0 did handler.rfile.read(Content-Length) in ONE call. For a multicam Native Render the body is the master
    WAV + the original camera file(s), easily > 2 GiB, and macOS refuses a single recv() larger than INT_MAX with
    OSError [Errno 22] Invalid argument -> HTTP 500 (the unread body then showed up as garbage 'requests' in the
    log). It also held the whole upload in RAM twice. Now: 1 MiB reads, each part written to its own file."""
    ctype = handler.headers.get("Content-Type", "")
    if not ctype.lower().startswith("multipart/form-data"):
        raise HttpError(415, "Expected multipart/form-data")
    boundary = _multipart_boundary(ctype)
    if handler.headers.get("Transfer-Encoding", "").lower() == "chunked":
        handler._body_read = True
        handler.close_connection = True
        raise HttpError(411, "Chunked uploads are not supported (send Content-Length)")
    try:
        clen = int(handler.headers.get("Content-Length", "0") or "0")
    except ValueError:
        clen = -1
    if clen <= 0:
        handler._body_read = True
        handler.close_connection = True
        raise HttpError(411, "Upload is missing Content-Length")
    try:
        free = disk_free_bytes(tmpdir)
    except OSError:
        free = None
    need = need_fn(clen) if need_fn else clen + (512 << 20)
    if free is not None and free < need:
        handler.close_connection = True
        handler._body_read = True
        raise HttpError(507, "Not enough free disk space: this render needs about %.1f GB (%.1f GB upload + room for the MP4) and the disk has %.1f GB available" % (need / 1e9, clen / 1e9, free / 1e9))

    try:
        return _parse_multipart_body(handler, tmpdir, boundary, clen, max_field_bytes)
    except OSError as e:
        if e.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", -1)):
            handler.close_connection = True
            handler._body_read = True
            for n in os.listdir(tmpdir):
                if n.startswith("upload-"):
                    try: os.remove(os.path.join(tmpdir, n))
                    except OSError: pass
            raise HttpError(507, DISK_FULL_MSG)
        raise


def _parse_multipart_body(handler, tmpdir, boundary, clen, max_field_bytes):
    st = {"remaining": clen, "buf": b"\r\n"}  # leading CRLF so the first boundary matches the same delimiter
    def fill():
        if st["remaining"] <= 0:
            return False
        chunk = handler.rfile.read(min(st["remaining"], MULTIPART_CHUNK))
        if not chunk:
            st["remaining"] = 0
            return False
        st["remaining"] -= len(chunk)
        st["buf"] += chunk
        return True
    def fail(msg):
        handler.close_connection = True
        handler._body_read = True
        raise HttpError(400, msg)

    delim = b"\r\n--" + boundary
    keep = len(delim) + 4
    # preamble
    while True:
        i = st["buf"].find(delim)
        if i >= 0:
            st["buf"] = st["buf"][i + len(delim):]
            break
        st["buf"] = st["buf"][-keep:]
        if not fill():
            fail("Malformed upload (boundary not found)")
    fields, files = {}, {}
    n = 0
    while True:
        while len(st["buf"]) < 2 and fill():
            pass
        if st["buf"][:2] == b"--":
            break  # closing boundary
        while True:
            h = st["buf"].find(b"\r\n\r\n")
            if h >= 0:
                break
            if len(st["buf"]) > 65536 or not fill():
                fail("Malformed upload (part headers)")
        head = st["buf"][:h].decode("utf-8", "replace")
        st["buf"] = st["buf"][h + 4:]
        cd = ""
        for line in head.split("\r\n"):
            k, _, v = line.partition(":")
            if k.strip().lower() == "content-disposition":
                cd = v.strip()
        name = _cd_param(cd, "name")
        filename = _cd_param(cd, "filename")
        out = None
        field = None
        if name and filename is not None:
            n += 1
            ext = os.path.splitext(filename)[1]
            if not re.fullmatch(r"\.[A-Za-z0-9]{1,8}", ext or ""):
                ext = ".bin"
            fp = os.path.join(tmpdir, "upload-%d%s" % (n, ext))
            out = open(fp, "wb")
        elif name:
            field = bytearray()
        try:
            while True:
                i = st["buf"].find(delim)
                if i >= 0:
                    data, st["buf"] = st["buf"][:i], st["buf"][i + len(delim):]
                else:
                    cut = max(0, len(st["buf"]) - keep)
                    data, st["buf"] = st["buf"][:cut], st["buf"][cut:]
                if data:
                    if out is not None:
                        out.write(data)
                    elif field is not None:
                        field += data
                        if len(field) > max_field_bytes:
                            fail("Form field %r is too large" % name)
                if i >= 0:
                    break
                if not fill():
                    fail("Upload ended early (%d of %d bytes received)" % (clen - st["remaining"], clen))
        finally:
            if out is not None:
                out.close()
        if out is not None:
            files[name] = (filename, fp)
        elif field is not None:
            fields[name] = bytes(field).decode("utf-8", "replace")
    # discard the epilogue so the connection stays clean
    while st["remaining"] > 0:
        junk = handler.rfile.read(min(st["remaining"], MULTIPART_CHUNK))
        if not junk:
            break
        st["remaining"] -= len(junk)
    handler._body_read = True
    return fields, files


def run_local_whisper(audio_path, language="nl"):
    try:
        import mlx_whisper
        res = mlx_whisper.transcribe(
            audio_path,
            path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
            language=language,
            word_timestamps=True,
        )
        words, segments = [], []
        for seg in res.get("segments", []):
            segments.append({
                "start": round(float(seg.get("start", 0)), 3),
                "end": round(float(seg.get("end", 0)), 3),
                "text": str(seg.get("text", "")).strip(),
            })
            for w in seg.get("words", []) or []:
                txt = str(w.get("word", "")).strip()
                if txt:
                    words.append({
                        "start": round(float(w.get("start", seg.get("start", 0))), 3),
                        "end": round(float(w.get("end", seg.get("end", 0))), 3),
                        "text": txt,
                    })
        return {"ok": True, "backend": "mlx-whisper", "language": language, "words": words, "segments": segments}
    except ImportError:
        pass

    try:
        from faster_whisper import WhisperModel
        model = WhisperModel("large-v3-turbo", device="auto", compute_type="int8")
        segs_iter, _ = model.transcribe(audio_path, language=language, word_timestamps=True)
        words, segments = [], []
        for seg in segs_iter:
            segments.append({"start": round(float(seg.start), 3), "end": round(float(seg.end), 3), "text": seg.text.strip()})
            for w in (seg.words or []):
                txt = w.word.strip()
                if txt:
                    words.append({"start": round(float(w.start), 3), "end": round(float(w.end), 3), "text": txt})
        return {"ok": True, "backend": "faster-whisper", "language": language, "words": words, "segments": segments}
    except ImportError:
        pass

    if shutil.which("whisper"):
        tmpdir = tempfile.mkdtemp(prefix="ps-stt-")
        try:
            subprocess.check_call([
                "whisper", audio_path, "--language", language, "--model", "turbo",
                "--word_timestamps", "True", "--output_format", "json", "--output_dir", tmpdir
            ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            base = os.path.splitext(os.path.basename(audio_path))[0]
            jpath = os.path.join(tmpdir, base + ".json")
            data = json.load(open(jpath, encoding="utf-8"))
            words, segments = [], []
            for seg in data.get("segments", []):
                segments.append({"start": round(float(seg.get("start", 0)), 3), "end": round(float(seg.get("end", 0)), 3), "text": str(seg.get("text", "")).strip()})
                for w in seg.get("words", []) or []:
                    txt = str(w.get("word", "")).strip()
                    if txt:
                        words.append({"start": round(float(w.get("start", 0)), 3), "end": round(float(w.get("end", 0)), 3), "text": txt})
            return {"ok": True, "backend": "whisper-cli", "language": language, "words": words, "segments": segments}
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    return {
        "ok": False,
        "error": "No local Whisper STT backend installed yet.",
        "installHint": "Install local Dutch Whisper with: pip3 install mlx-whisper (Apple Silicon Mac) or pip3 install faster-whisper (Intel/Windows/Linux)"
    }


def has_videotoolbox():
    if platform.system() != "Darwin" or not has_tool("ffmpeg"):
        return False
    try:
        out = subprocess.check_output(["ffmpeg", "-hide_banner", "-encoders"], text=True, stderr=subprocess.DEVNULL)
        return "h264_videotoolbox" in out
    except Exception:
        return False

def get_proxy_cache_dir():
    d = os.path.expanduser("~/Library/Caches/PodcastStudioHelper/proxies") if platform.system() == "Darwin" else os.path.join(tempfile.gettempdir(), "PodcastStudioHelper-proxies")
    os.makedirs(d, exist_ok=True)
    return d

def video_enc_args(crf=22, bitrate="8M"):
    if has_videotoolbox():
        return ["-c:v", "h264_videotoolbox", "-b:v", bitrate, "-pix_fmt", "yuv420p"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf), "-pix_fmt", "yuv420p"]


# ---------------------------------------------------------------- security

PAGES_ORIGIN = "https://kmhkasper-boop.github.io"
LOCAL_HOSTS = ("localhost", "127.0.0.1")
MEDIA_READ_EXT = (".mp4", ".mov", ".mkv", ".mxf", ".webm", ".m4v", ".avi", ".wav", ".mp3", ".m4a", ".flac")
VIDEO_EXT = (".mp4", ".mov", ".mkv", ".m4v", ".webm", ".mxf", ".avi")
OUTPUT_EXT = (".mp4", ".wav", ".mov")
SENSITIVE_HOME_DIRS = (".ssh", ".gnupg", ".aws", ".config", ".kube", os.path.join("Library", "Keychains"))
OUTPUT_FOLDER_WORDS = ("output", "export", "render", "cache", "proxies", "_previews", "podcast studio", "storyboard", "project")

TOKEN = None  # set in main()



ALPHA_PIX_PREFIXES = ("yuva", "rgba", "bgra", "argb", "abgr", "gbrap", "ya8", "ya16", "pal8")


def probe_video_alpha(path):
    """v4.5.0: True when the first video stream carries an alpha channel (ProRes 4444 / PNG / QTRLE / VP9 alpha, ...)."""
    try:
        out = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0",
                                       "-show_entries", "stream=codec_name,pix_fmt,profile:stream_tags=alpha_mode",
                                       "-of", "json", path], text=True, timeout=30)
        st = (json.loads(out or "{}").get("streams") or [{}])[0]
    except Exception:
        return False
    pix = str(st.get("pix_fmt") or "").lower()
    prof = str(st.get("profile") or "").lower()
    tags = st.get("tags") or {}
    if pix.startswith(ALPHA_PIX_PREFIXES) and pix != "pal8":
        return True
    if str(tags.get("alpha_mode") or tags.get("ALPHA_MODE") or "") == "1":
        return True
    # ffprobe reports ProRes 4444 as yuva444p10le only when the alpha plane is present; the profile alone is a hint
    return st.get("codec_name") == "prores" and "4444" in prof and pix.startswith("yuva")


def overlay_rect(layout, W, H):
    """Same geometry as PodcastV62.insertRect in the browser."""
    m = round(W * 0.03)
    pw = round(W * 0.34)
    ph = round(pw * 9 / 16)
    pw -= pw % 2
    ph -= ph % 2
    if layout == "pip-br":
        return W - pw - m, H - ph - m, pw, ph
    if layout == "pip-bl":
        return m, H - ph - m, pw, ph
    if layout == "pip-tr":
        return W - pw - m, m, pw, ph
    if layout == "pip-tl":
        return m, m, pw, ph
    if layout == "side":
        x = round(W / 2)
        return x, 0, W - x, H
    return 0, 0, W, H


def build_overlay_filters(overlays, media_paths, inputs, cur_v, next_idx, W, H, fps, dur):
    """v6.2: speaker photos + B-roll inserts as timed ffmpeg overlays.

    overlays: [{kind: photo|image|video, ref, layout, outStart, outEnd, fadeSec, mediaStart}] in output seconds.
    Photos (no fades) share one looped input per picture with a combined enable expression; image/video inserts
    get their own fade-in/out (alpha) and are only enabled inside their window."""
    parts = []
    n = 0
    by_photo = {}
    rest = []
    for o in overlays:
        ref = str(o.get("ref") or "")
        if ref not in media_paths:
            continue
        try:
            a = max(0.0, float(o.get("outStart", 0)))
            b = min(dur, float(o.get("outEnd", 0)))
        except (TypeError, ValueError):
            continue
        if b - a < 0.02:
            continue
        o = dict(o, outStart=a, outEnd=b)
        if o.get("kind") == "photo":
            by_photo.setdefault(ref, []).append(o)
        else:
            rest.append(o)

    def fit(label_in, label_out, w, h):
        parts.append(f"{label_in}scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},setsar=1,format=yuva420p{label_out}")

    for ref, segs in by_photo.items():
        idx = next_idx
        next_idx += 1
        inputs += ["-loop", "1", "-framerate", str(fps), "-t", f"{dur:.3f}", "-i", media_paths[ref]]
        fit(f"[{idx}:v]", f"[ph{n}]", W, H)
        en = "+".join(f"between(t,{s['outStart']:.3f},{s['outEnd'] - 0.001:.3f})" for s in segs)
        parts.append(f"{cur_v}[ph{n}]overlay=0:0:enable='{en}':eof_action=pass[pv{n}]")
        cur_v = f"[pv{n}]"
        n += 1

    for o in rest:
        ref = str(o["ref"])
        a, b = o["outStart"], o["outEnd"]
        d = b - a
        fade = max(0.0, min(float(o.get("fadeSec") or 0), d / 2))
        layout = o.get("layout") or "full"
        x, y, w, h = overlay_rect(layout, W, H)
        idx = next_idx
        next_idx += 1
        if o.get("kind") == "video":
            ms = max(0.0, float(o.get("mediaStart") or 0))
            inputs += ["-ss", f"{ms:.3f}", "-t", f"{d:.3f}", "-i", media_paths[ref]]
            src = f"[{idx}:v]fps={fps},setpts=PTS-STARTPTS+{a:.3f}/TB,"
        else:
            inputs += ["-loop", "1", "-framerate", str(fps), "-t", f"{b:.3f}", "-i", media_paths[ref]]
            src = f"[{idx}:v]"
        fades = ""
        if fade > 0.01:
            fades = f",fade=t=in:st={a:.3f}:d={fade:.3f}:alpha=1,fade=t=out:st={b - fade:.3f}:d={fade:.3f}:alpha=1"
        if layout == "overlay":
            # v4.5.0: transparent full-frame overlay (pre-rendered lower third .mov with alpha): fit inside, pad with
            # fully transparent pixels, keep the alpha plane all the way into the overlay filter
            parts.append(f"{src}scale={w}:{h}:force_original_aspect_ratio=decrease,format=yuva420p,"
                         f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1{fades}[in{n}]")
        else:
            parts.append(f"{src}scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},setsar=1,format=yuva420p{fades}[in{n}]")
        parts.append(f"{cur_v}[in{n}]overlay={x}:{y}:enable='between(t,{a:.3f},{b:.3f})':eof_action=pass[iv{n}]")
        cur_v = f"[iv{n}]"
        n += 1
    return parts, cur_v, next_idx

class HttpError(Exception):
    def __init__(self, code, msg, **extra):
        super().__init__(msg)
        self.code = code
        self.msg = msg
        self.extra = extra


def origin_allowed(origin):
    """Strict exact-origin check. Returns True only for the allowlisted origins."""
    if not origin or origin == "null":
        return False
    try:
        u = urlparse(origin)
        port = u.port
    except ValueError:
        return False
    if u.path or u.params or u.query or u.fragment or u.username or u.password:
        return False
    host = (u.hostname or "").lower()
    if origin.lower() != f"{u.scheme}://{host}" + (f":{port}" if port is not None else ""):
        return False  # odd spellings (trailing dot, userinfo, ...) are rejected
    if u.scheme == "https" and host == "kmhkasper-boop.github.io" and port in (None, 443):
        return True
    if u.scheme == "http" and host in LOCAL_HOSTS:
        return True
    return False


def host_header_ok(host_header):
    """Guard against DNS rebinding: the Host header must name localhost / 127.0.0.1."""
    if not host_header:
        return False
    h = host_header.strip().lower()
    if h.startswith("["):
        return False
    name = h.rsplit(":", 1)[0] if ":" in h else h
    return name in LOCAL_HOSTS


def token_file_path():
    env = os.environ.get("PODCAST_HELPER_TOKEN_FILE")
    if env:
        return os.path.expanduser(env)
    return os.path.expanduser("~/Library/Application Support/PodcastStudioHelper/token")


def load_or_create_token():
    path = token_file_path()
    try:
        with open(path, "r", encoding="utf-8") as f:
            tok = f.read().strip()
        if len(tok) >= 32:
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
            return tok
    except OSError:
        pass
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tok = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(tok + "\n")
    os.chmod(path, 0o600)
    return tok


def allowed_roots():
    env = os.environ.get("PODCAST_HELPER_ALLOWED_ROOTS")
    if env:
        roots = [os.path.realpath(os.path.expanduser(r)) for r in env.split(os.pathsep) if r.strip()]
    else:
        roots = [os.path.realpath(os.path.expanduser("~")), "/Volumes"]
    return roots


def _inside(path, root):
    root = root.rstrip(os.sep) or os.sep
    return path == root or path.startswith(root + os.sep) if root != os.sep else True


def check_local_path(raw, what="path", must_exist=None):
    """Resolve a client-supplied local path and make sure it stays inside an allowed root."""
    if raw is None or str(raw).strip() == "":
        raise HttpError(400, f"Missing {what}")
    p = os.path.expanduser(str(raw).strip())
    if "\x00" in p:
        raise HttpError(400, f"Invalid {what}")
    if not os.path.isabs(p):
        raise HttpError(400, f"{what} must be an absolute path")
    real = os.path.realpath(p)
    roots = allowed_roots()
    if not any(_inside(real, r) for r in roots):
        raise HttpError(403, f"{what} is outside the allowed folders ($HOME and /Volumes)")
    home = os.path.realpath(os.path.expanduser("~"))
    for d in SENSITIVE_HOME_DIRS:
        sens = os.path.join(home, d)
        if _inside(real, sens) or _inside(real, os.path.realpath(sens)):
            raise HttpError(403, f"{what} is inside a protected folder")
    tok_dir = os.path.realpath(os.path.dirname(token_file_path()))
    if _inside(real, tok_dir) and not os.environ.get("PODCAST_HELPER_ALLOW_TOKEN_DIR"):
        raise HttpError(403, f"{what} is inside the helper's private folder")
    if must_exist == "file" and not os.path.isfile(real):
        raise HttpError(400, f"{what} not found: {raw}")
    if must_exist == "dir" and not os.path.isdir(real):
        raise HttpError(400, f"{what} is not a folder: {raw}")
    return real


def check_media_input(raw, what="file", exts=MEDIA_READ_EXT):
    real = check_local_path(raw, what, must_exist="file")
    if not real.lower().endswith(tuple(exts)):
        raise HttpError(403, f"{what} is not a recognized video/audio file")
    return real


def _recognized_output_location(real):
    cache = os.path.realpath(get_proxy_cache_dir())
    if _inside(real, cache):
        return True
    parts = [x.lower() for x in os.path.dirname(real).split(os.sep) if x]
    return any(any(w in part for w in OUTPUT_FOLDER_WORDS) for part in parts)


REQUEST_FOLDER = threading.local()


def _inside_request_folder(real):
    f = getattr(REQUEST_FOLDER, "folder", None)
    return bool(f) and _inside(real, f) and real != f


def check_output_path(raw, overwrite=False, default_ext=".mp4"):
    if raw is None or str(raw).strip() == "":
        raise HttpError(400, "Missing outputPath")
    p = os.path.expanduser(str(raw).strip())
    if not p.lower().endswith(OUTPUT_EXT):
        raise HttpError(403, "outputPath must end in .mp4, .mov or .wav")
    real = check_local_path(p, "outputPath")
    if os.path.isdir(real):
        raise HttpError(400, "outputPath is a folder")
    parent = os.path.dirname(real)
    if not os.path.isdir(parent):
        raise HttpError(400, "The output folder does not exist")
    if os.path.lexists(real):
        if not overwrite:
            raise HttpError(409, "The output file already exists (pass overwrite: true to replace it)", exists=True)
        if not os.path.isfile(real) or not (_recognized_output_location(real) or _inside_request_folder(real)):
            raise HttpError(403, "Refusing to overwrite: existing files are only replaced inside an output, export, render, cache or project folder")
    return real


def probe_fps(path):
    """Return the source video frame rate as an ffmpeg-friendly string (e.g. '25/1', '24000/1001'), or None."""
    try:
        out = subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=avg_frame_rate,r_frame_rate", "-of", "json", path
        ], text=True, stderr=subprocess.DEVNULL)
        streams = json.loads(out).get("streams") or []
        if not streams:
            return None
        for key in ("avg_frame_rate", "r_frame_rate"):
            val = str(streams[0].get(key) or "")
            if "/" in val:
                n, d = val.split("/", 1)
                try:
                    if float(n) > 0 and float(d) > 0 and 1.0 <= float(n) / float(d) <= 240.0:
                        return val
                except ValueError:
                    pass
    except Exception:
        pass
    return None


def fps_float(fr):
    try:
        n, d = fr.split("/")
        return float(n) / float(d)
    except Exception:
        return None


# ---------------------------------------------------------------- Storyboard Studio preview jobs

JOBS = {}
JOBS_LOCK = threading.Lock()


def _preview_encoder_args():
    if has_videotoolbox():
        return ["-c:v", "h264_videotoolbox", "-b:v", "1500k", "-pix_fmt", "yuv420p"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p"]


def find_storyboard_videos(folder):
    root = os.path.realpath(folder)
    found = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        keep = []
        for d in sorted(dirnames):
            full = os.path.join(dirpath, d)
            if d.startswith(".") or d == "_previews" or d.endswith(".app") or d == "node_modules":
                continue
            if os.path.islink(full):
                continue  # never follow symlinked folders
            keep.append(d)
        dirnames[:] = keep
        for fn in sorted(filenames):
            if fn.startswith("."):
                continue
            if not fn.lower().endswith(VIDEO_EXT) or fn.lower().endswith(".preview.mp4") or fn.lower().endswith(".tmp.mp4"):
                continue
            full = os.path.join(dirpath, fn)
            if os.path.islink(full):
                rp = os.path.realpath(full)
                if not _inside(rp, root):
                    continue
            if os.path.isfile(full):
                found.append(full)
    return found


def run_storyboard_job(job_id, folder, width, force):
    job = JOBS[job_id]
    try:
        clips = find_storyboard_videos(folder)
        with JOBS_LOCK:
            job["total"] = len(clips)
        for src in clips:
            rel = os.path.relpath(src, folder)
            with JOBS_LOCK:
                job["currentFile"] = rel
            d = os.path.dirname(src)
            stem = os.path.splitext(os.path.basename(src))[0]
            pdir = os.path.join(d, "_previews")
            out = os.path.join(pdir, stem + ".preview.mp4")
            try:
                if os.path.islink(pdir) and not _inside(os.path.realpath(pdir), os.path.realpath(folder)):
                    raise RuntimeError("_previews is a symlink outside the project folder")
                if not force and os.path.isfile(out) and os.path.getmtime(out) >= os.path.getmtime(src):
                    with JOBS_LOCK:
                        job["skipped"] += 1
                        job["done"] += 1
                    continue
                os.makedirs(pdir, exist_ok=True)
                tmp = os.path.join(pdir, stem + ".preview.tmp.mp4")
                cmd = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", src,
                       "-vf", f"scale='min({int(width)},iw)':-2", "-an",
                       *_preview_encoder_args(), "-movflags", "+faststart", "-f", "mp4", tmp]
                r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
                if r.returncode != 0 or not os.path.isfile(tmp):
                    raise RuntimeError((r.stderr or "ffmpeg failed").strip()[-300:])
                os.replace(tmp, out)
                with JOBS_LOCK:
                    job["created"] += 1
            except Exception as e:
                try:
                    if os.path.exists(os.path.join(pdir, stem + ".preview.tmp.mp4")):
                        os.remove(os.path.join(pdir, stem + ".preview.tmp.mp4"))
                except OSError:
                    pass
                with JOBS_LOCK:
                    job["errors"].append({"file": rel, "error": str(e)})
            finally:
                with JOBS_LOCK:
                    if job["done"] < job["total"] and (job["created"] + job["skipped"] + len(job["errors"])) > job["done"]:
                        job["done"] += 1
        with JOBS_LOCK:
            job["status"] = "done"
            job["currentFile"] = None
    except Exception as e:
        with JOBS_LOCK:
            job["status"] = "error"
            job["error"] = str(e)
            job["currentFile"] = None


# ---------------------------------------------------------------- v4.3.1 native render helpers

_ENCODER_CACHE = {}


def video_encoder_args(kind, W, H):
    if kind == "videotoolbox":
        mbps = 40 if H >= 2160 else (14 if H >= 1080 else 8)
        return ["-c:v", "h264_videotoolbox", "-b:v", f"{mbps}M", "-maxrate", f"{int(mbps * 1.5)}M", "-bufsize", f"{mbps * 2}M", "-pix_fmt", "yuv420p", "-profile:v", "high"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-profile:v", "high"]


def pick_video_encoder(W, H):
    """Apple Silicon hardware H.264 when it really works on this Mac, else libx264 (tested once per size)."""
    key = (W, H)
    if key in _ENCODER_CACHE:
        return _ENCODER_CACHE[key]
    kind = "libx264"
    if has_videotoolbox():
        try:
            r = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r=25:d=0.2",
                                *video_encoder_args("videotoolbox", W, H), "-f", "null", "-"], capture_output=True, timeout=30)
            if r.returncode == 0:
                kind = "videotoolbox"
        except Exception:
            pass
    _ENCODER_CACHE[key] = kind
    return kind


def run_ffmpeg_with_fallback(build_cmd, enc, W, H, what):
    """Run ffmpeg with the chosen encoder; if the hardware encoder fails, retry once with libx264.
    Raises HttpError(500) with the tail of ffmpeg's stderr (never an anonymous 500)."""
    order = [enc] + (["libx264"] if enc != "libx264" else [])
    err = ""
    for kind in order:
        r = subprocess.run(build_cmd(video_encoder_args(kind, W, H)), capture_output=True, text=True)
        if r.returncode == 0:
            return kind
        err = (r.stderr or "").strip()
        sys.stderr.write(f"[helper] {what} ffmpeg ({kind}) failed: {err[-1200:]}\n")
    raise HttpError(500, f"{what}: ffmpeg failed: {err[-300:] or 'unknown error'}")


_FILTER_CACHE = {}


def ffmpeg_has_filter(name):
    if name not in _FILTER_CACHE:
        try:
            out = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=20).stdout
            _FILTER_CACHE[name] = any(len(l.split()) > 1 and l.split()[1] == name for l in out.splitlines())
        except Exception:
            _FILTER_CACHE[name] = False
    return _FILTER_CACHE[name]


def ff_escape(v):
    """Escape a filter option value for -filter_complex: option level (\\ ' :) then filtergraph level (\\ ' [ ] , ;)."""
    v = re.sub(r"([\\':])", r"\\\1", str(v))
    return re.sub(r"([\\'\[\],;])", r"\\\1", v)


def build_caption_concat(cap_imgs, files, tmpdir, W, H, dur):
    blank = os.path.join(tmpdir, "cap-blank.png")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"color=c=black@0.0:s={W}x{H},format=rgba", "-frames:v", "1", blank], check=True, capture_output=True)
    cues = []
    for c in cap_imgs:
        try:
            a, b = max(0.0, float(c.get("start"))), min(dur, float(c.get("end")))
        except (TypeError, ValueError):
            continue
        if b - a >= 0.02:
            cues.append((a, b, files[str(c["key"])][1]))
    cues.sort()
    lines, t = [], 0.0
    def add(path, d):
        lines.append("file '%s'\nduration %.3f\n" % (path.replace("'", "'\\''"), d))
    for a, b, pth in cues:
        a = max(a, t)
        if b - a < 0.02:
            continue
        if a - t >= 0.001:
            add(blank, a - t)
        add(pth, b - a); t = b
    add(blank, max(0.04, dur - t + 0.5))
    lines.append("file '%s'\n" % blank.replace("'", "'\\''"))
    lst = os.path.join(tmpdir, "captions.txt")
    with open(lst, "w") as f:
        f.write("".join(lines))
    return lst


def _fps_expr(fps):
    if isinstance(fps, float):
        for num, den in ((24000, 1001), (30000, 1001), (60000, 1001)):
            if abs(fps - num / den) < 0.01:
                return f"{num}/{den}"
    return str(fps)


def _fps_exact(fps):
    """Exact frame rate as a float, e.g. 29.97 -> 30000/1001 (so the global frame grid never drifts 0.1%)."""
    fx = _fps_expr(fps)
    if "/" in fx:
        n, d = fx.split("/", 1)
        return float(n) / float(d)
    return float(fx)


def plan_program_pieces(pieces, cam_keys, fps, dur):
    """Normalise [{cam, camStart, outStart, outEnd}] onto the output frame grid.
    Returns [(startFrame, endFrame, camKey or None, camStartSec)] covering 0..round(dur*fps) with no gaps.
    Every boundary is snapped once on the GLOBAL grid (round(outStart*fps)), so rounding never accumulates."""
    fpsf = _fps_exact(fps)
    total = max(1, int(round(dur * fpsf)))
    norm = []
    for p in pieces:
        try:
            cam = str(p.get("cam"))
            a = int(round(float(p.get("outStart")) * fpsf))
            b = int(round(float(p.get("outEnd")) * fpsf))
            cs = float(p.get("camStart") or 0)
        except (TypeError, ValueError, AttributeError):
            continue
        a, b = max(0, min(total, a)), max(0, min(total, b))
        if b > a and cam in cam_keys:
            norm.append([a, b, cam, cs])
    norm.sort(key=lambda x: x[0])
    out, cursor = [], 0
    for a, b, cam, cs in norm:
        if a < cursor:  # overlap: trim the start of this piece
            cs += (cursor - a) / fpsf
            a = cursor
        if b <= a:
            continue
        if a > cursor:
            out.append([cursor, a, None, 0.0])
        prev = out[-1] if out else None
        if prev and prev[2] == cam and abs(prev[3] + (prev[1] - prev[0]) / fpsf - cs) < 1.5 / fpsf:
            prev[1] = b  # contiguous continuation of the same camera
        else:
            out.append([a, b, cam, cs])
        cursor = b
    if cursor < total:
        out.append([cursor, total, None, 0.0])
    return [tuple(x) for x in out]


def count_video_frames(path):
    try:
        out = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_packets",
                                       "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path], text=True, timeout=120)
        return int(out.strip().split(",")[0])
    except Exception:
        return None


def render_program_pieces(pieces, cam_paths, tmpdir, W, H, fps, dur, enc):
    plan = plan_program_pieces(pieces, set(cam_paths), fps, dur)
    fx = _fps_expr(fps)
    fmt = f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={fx},format=yuv420p,setsar=1"

    def job(i, piece, kind):
        a, b, cam, cs = piece
        out = os.path.join(tmpdir, "piece-%05d.mp4" % i)
        frames = b - a
        if cam is None:
            src = ["-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r={fx}"]
            vf = "format=yuv420p,setsar=1"
        else:
            src = (["-ss", f"{cs:.3f}"] if cs > 0.0005 else []) + ["-i", cam_paths[cam]]
            vf = fmt + (f",tpad=start_duration={-cs:.3f}:color=black" if cs < -0.0005 else "") + ",tpad=stop=-1:color=black"
        # v4.3.4: video ONLY. Camera files (Canon MVI_*.MP4) carry a timecode track; ffmpeg copied it into each piece as a
        # tmcd stream and the concat demuxer then advanced every following piece by ~2 frames -> progressive A/V drift.
        cmd = ["ffmpeg", "-y", "-v", "error", *src, "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
               "-vf", vf, "-frames:v", str(frames), *video_encoder_args(kind, W, H), "-write_tmcd", "0",
               "-video_track_timescale", "90000", out]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or "").strip()[-600:] or "ffmpeg exit %d" % r.returncode)
        return out

    workers = max(1, min(4, (os.cpu_count() or 2) // 2))
    for kind in ([enc] + (["libx264"] if enc != "libx264" else [])):
        try:
            with ThreadPoolExecutor(max_workers=workers) as ex:
                outs = list(ex.map(lambda ip: job(ip[0], ip[1], kind), enumerate(plan)))
            break
        except RuntimeError as e:
            sys.stderr.write(f"[helper] camera piece render ({kind}) failed: {e}\n")
            last = str(e)
    else:
        raise HttpError(500, "Camera switch render failed: " + last[-300:])
    lst = os.path.join(tmpdir, "pieces.txt")
    fpsf = _fps_exact(fps)
    with open(lst, "w") as f:
        for p, (a, b, _c, _s) in zip(outs, plan):
            f.write("file '%s'\n" % p.replace("'", "'\\''"))
            f.write("duration %.9f\n" % ((b - a) / fpsf))  # v4.3.4: exact piece length, never the container's guess
    prog = os.path.join(tmpdir, "program.mp4")
    r = subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-map", "0:v:0", "-c", "copy",
                        "-write_tmcd", "0", prog], capture_output=True, text=True)
    if r.returncode != 0:
        raise HttpError(500, "Joining camera pieces failed: " + (r.stderr or "").strip()[-300:])
    want = plan[-1][1] if plan else 0
    got = count_video_frames(prog)
    if got is not None and got != want:
        sys.stderr.write(f"[helper] program has {got} frames, plan says {want} (re-timed on the frame grid in the final pass)\n")
    for p in outs:
        try:
            os.remove(p)
        except OSError:
            pass
    return prog


class HelperHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PodcastStudioHelper/" + VERSION

    def log_message(self, fmt, *args):
        sys.stderr.write("[helper] %s\n" % (fmt % args))

    # ---- CORS / responses
    def _origin(self):
        return self.headers.get("Origin")

    def _send_cors(self):
        origin = self._origin()
        if origin is not None and origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Helper-Token")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("X-Content-Type-Options", "nosniff")

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_file(self, path, mime, filename):
        size = os.path.getsize(path)
        self.send_response(200)
        self._send_cors()
        self.send_header("Content-Type", mime)
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _drain(self):
        """Discard an unread request body so the connection can be reused."""
        try:
            n = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            n = 0
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            self.close_connection = True
            return
        while n > 0:
            chunk = self.rfile.read(min(n, 65536))
            if not chunk:
                break
            n -= len(chunk)

    def _reject(self, code, msg):
        if self.command == "POST" and not getattr(self, "_body_read", False):
            self._drain()
        self._send_json(code, {"ok": False, "error": msg})

    def _check_host_and_origin(self, strict):
        if not host_header_ok(self.headers.get("Host")):
            self._reject(403, "Forbidden host")
            return False
        origin = self._origin()
        if origin is not None and not origin_allowed(origin):
            if strict:
                self._reject(403, "Origin not allowed")
                return False
        return True

    def _check_token(self):
        got = self.headers.get("X-Helper-Token", "") or ""
        if not TOKEN or not hmac.compare_digest(got.encode("utf-8"), TOKEN.encode("utf-8")):
            self._reject(401, "Missing or wrong helper token (X-Helper-Token)")
            return False
        return True

    def _check_json_ct(self):
        ct = (self.headers.get("Content-Type", "") or "").split(";")[0].strip().lower()
        if ct != "application/json":
            self._reject(415, "Content-Type must be application/json")
            return False
        return True

    # ---- routing
    def do_OPTIONS(self):
        if not host_header_ok(self.headers.get("Host")):
            return self._send_json(403, {"ok": False, "error": "Forbidden host"})
        origin = self._origin()
        if origin is None or not origin_allowed(origin):
            return self._send_json(403, {"ok": False, "error": "Origin not allowed"})
        self.send_response(204)
        self._send_cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    PROTECTED_GET = ("/api/proxy-file",)

    def do_GET(self):
        path = urlparse(self.path).path
        is_job = path.startswith("/api/job/")
        protected = path in self.PROTECTED_GET or is_job
        if not self._check_host_and_origin(strict=protected):
            return
        if path == "/api/health":
            self._send_json(200, {
                "ok": True,
                "version": VERSION,
                "encoder": "h264_videotoolbox" if has_videotoolbox() else "libx264",
                "authRequired": True,
                "arch": platform.machine(),
                "platform": platform.system(),
                "ffmpeg": has_tool("ffmpeg"),
                "ffprobe": has_tool("ffprobe"),
                "sttBackends": detect_stt_backends(),
                "defaultLanguage": "nl",
                "videoToolbox": has_videotoolbox(),
                "localFolderMode": True,
                "diskFreeBytes": self._disk_free_or_none(),
                "zeroCopyRender": sys.platform == "darwin",
                "storyboardPreviews": True,
                "captionsProres4444": True,
                "reveal": True,
                "capabilities": {"captions_prores4444": True, "captions_prores4444_binary": True, "storyboard_previews": True, "local_folder_mode": True, "locate_media": sys.platform == "darwin", "reveal": True, "alpha_proxy": True, "alpha_overlay": True},
            })
            return
        if protected and not self._check_token():
            return
        if path == "/api/proxy-file":
            qs = parse_qs(urlparse(self.path).query)
            name = os.path.basename((qs.get("name") or [""])[0])
            if not name or ".." in name or not name.lower().endswith(".mp4"):
                return self._send_json(400, {"ok": False, "error": "Invalid proxy name"})
            p = os.path.join(get_proxy_cache_dir(), name)
            if not os.path.isfile(p):
                return self._send_json(404, {"ok": False, "error": "Proxy not found"})
            return self._send_file(p, "video/mp4", name)
        if is_job:
            job_id = path[len("/api/job/"):]
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                snap = dict(job) if job else None
                if snap is not None:
                    snap["errors"] = list(job["errors"])
            if snap is None:
                return self._send_json(404, {"ok": False, "error": "Unknown job"})
            snap["ok"] = True
            return self._send_json(200, snap)
        self._send_json(404, {"ok": False, "error": "Not found"})

    JSON_POSTS = ("/api/proxy-local", "/api/render-local", "/api/storyboard-previews", "/api/captions-prores4444", "/api/locate-media", "/api/reveal")
    UPLOAD_POSTS = ("/api/proxy", "/api/transcribe", "/api/render")

    def do_POST(self):
        path = urlparse(self.path).path
        self._body_read = False
        if path not in self.JSON_POSTS and path not in self.UPLOAD_POSTS:
            # still enforce origin on unknown paths
            if not self._check_host_and_origin(strict=True):
                return
            self._drain()
            return self._send_json(404, {"ok": False, "error": "Not found"})
        if not self._check_host_and_origin(strict=True):
            return
        try:
            if path in self.JSON_POSTS:
                # v4.4.0: Storyboard Studio may send large / 4K caption frames as binary multipart instead of base64 JSON
                if not (path == "/api/captions-prores4444" and self._is_multipart()):
                    if not self._check_json_ct():
                        return
                if not self._check_token():
                    return
                if path == "/api/proxy-local":
                    self._handle_proxy_local()
                elif path == "/api/render-local":
                    self._handle_render_local()
                elif path == "/api/captions-prores4444":
                    self._handle_captions_prores()
                elif path == "/api/locate-media":
                    body = self._read_json_body()
                    items = body.get("files") if isinstance(body, dict) else None
                    if not isinstance(items, list):
                        raise HttpError(400, "files must be a list of {key, name, size}")
                    self._send_json(200, {"ok": True, "found": locate_media_files(items)})
                elif path == "/api/reveal":
                    body = self._read_json_body(limit=64 * 1024)
                    t0 = time.time()
                    real, method, amb = find_reveal_target(body)
                    revealed = reveal_in_finder(real)
                    self._send_json(200, {"ok": True, "path": real, "revealed": revealed, "method": method, "ambiguous": amb, "ms": int((time.time() - t0) * 1000)})
                else:
                    self._handle_storyboard_previews()
            elif path == "/api/proxy":
                self._handle_proxy()
            elif path == "/api/transcribe":
                self._handle_transcribe()
            elif path == "/api/render":
                self._handle_render()
        except HttpError as e:
            if not getattr(self, "_body_read", False):
                self._drain()
            code, msg = e.code, e.msg
            if code == 500 and "No space left on device" in msg:
                code, msg = 507, DISK_FULL_MSG
            self._send_json(code, {"ok": False, "error": msg, **e.extra})
        except OSError as e:
            if e.errno not in (errno.ENOSPC, getattr(errno, "EDQUOT", -1)):
                traceback.print_exc()
                self.close_connection = True
                return self._send_json(500, {"ok": False, "error": "Helper error: %s" % e})
            self.close_connection = True
            self._send_json(507, {"ok": False, "error": DISK_FULL_MSG})
        except subprocess.CalledProcessError as e:
            self._send_json(500, {"ok": False, "error": f"ffmpeg failed (exit {e.returncode})"})
        except Exception as e:
            traceback.print_exc()
            if not getattr(self, "_body_read", False):
                self.close_connection = True  # never parse a half-read upload as the next request
            self._send_json(500, {"ok": False, "error": f"{type(e).__name__}: {e}"})

    def _handle_proxy(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        tmpdir = make_job_tmp("ps-proxy-")
        try:
            fields, files = parse_multipart_to_dir(self, tmpdir)
            if "file" not in files:
                return self._send_json(400, {"ok": False, "error": "Missing file field"})
            fname, in_path = files["file"]
            alpha_req = str(fields.get("alpha") or "").lower()
            if alpha_req in ("auto", "1", "true", "yes") and probe_video_alpha(in_path):
                # v4.5.0: transparent preview proxy for alpha lower thirds — Chrome plays VP9 + alpha in .webm
                out_path = os.path.join(tmpdir, "proxy-alpha.webm")
                cmd = [
                    "ffmpeg", "-y", "-v", "error", "-i", in_path,
                    "-vf", "scale=-2:'min(720,ih)',format=yuva420p", "-r", "30",
                    "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-b:v", "0", "-crf", "32",
                    "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-an",
                    out_path,
                ]
                subprocess.check_call(cmd)
                return self._send_file(out_path, "video/webm", "proxy-alpha.webm")
            out_path = os.path.join(tmpdir, "proxy-720p.mp4")
            cmd = [
                "ffmpeg", "-y", "-v", "error", "-i", in_path,
                "-vf", "scale=-2:720", "-r", "30",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
                out_path,
            ]
            subprocess.check_call(cmd)
            self._send_file(out_path, "video/mp4", "proxy-720p.mp4")
        finally:
            drop_job_tmp(tmpdir)

    def _handle_transcribe(self):
        tmpdir = make_job_tmp("ps-transcribe-")
        try:
            fields, files = parse_multipart_to_dir(self, tmpdir)
            if "file" not in files:
                return self._send_json(400, {"ok": False, "error": "Missing audio file field"})
            fname, in_path = files["file"]
            language = fields.get("language", "nl") or "nl"
            res = run_local_whisper(in_path, language=language)
            self._send_json(200 if res.get("ok") else 501, res)
        finally:
            drop_job_tmp(tmpdir)

    def _handle_render(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        tmpdir = make_job_tmp("ps-render-")
        try:
            purge_stale_tmp()
            fields, files = parse_multipart_to_dir(self, tmpdir, need_fn=render_space_needed)
            if "audio" not in files:
                raise HttpError(400, "Render upload has no master audio (audio field missing)")
            try:
                plan = json.loads(fields.get("plan") or "{}")
            except ValueError:
                raise HttpError(400, "Render plan is not valid JSON")
            if not isinstance(plan, dict):
                raise HttpError(400, "Render plan must be a JSON object")
            aud_path = files["audio"][1]

            res_h = int(plan.get("resolution", 1080))
            if res_h >= 2160:
                W, H = 3840, 2160
            elif res_h >= 1080:
                W, H = 1920, 1080
            else:
                W, H = 1280, 720
            try:
                fps = float(plan.get("fps") or 24)
            except (TypeError, ValueError):
                fps = 24.0
            fps = fps if 1 <= fps <= 120 else 24.0
            fps = int(round(fps)) if abs(fps - round(fps)) < 0.01 else round(fps, 3)
            ceiling_db = float(plan.get("ceilingDb", -1.0))
            highpass80 = plan.get("highPass80", True) is not False
            makeup_db = float(plan.get("makeupDb", 0.0))

            # Clean Limiter audio filter chain (authentic sound — NO aggressive loudnorm!)
            afilters = []
            if highpass80:
                afilters.append("highpass=f=80")
            if abs(makeup_db) > 0.05:
                afilters.append(f"volume={makeup_db:.2f}dB")
            lim_lin = db_to_lin(ceiling_db) * 0.992
            afilters.append(f"alimiter=limit={lim_lin:.5f}:attack=5:release=150:level=false")
            af_chain = ",".join(afilters)

            srt_path = None
            srt_text = plan.get("srt", "")
            if srt_text and srt_text.strip():
                srt_path = os.path.join(tmpdir, "captions.srt")
                with open(srt_path, "w", encoding="utf-8") as f:
                    f.write(srt_text)

            logo_path = files["logo"][1] if "logo" in files else None
            vid_path = files["video"][1] if "video" in files else None
            enc = pick_video_encoder(W, H)

            out_path = os.path.join(tmpdir, "podcast-native.mp4")
            inputs = []
            v_filter_parts = []
            # v6.2: exact length of the (trimmed) master, from the plan or the WAV itself
            try:
                dur = float(plan.get("duration") or 0)
            except (TypeError, ValueError):
                dur = 0.0
            if dur <= 0:
                dur_str = subprocess.check_output([
                    "ffprobe", "-v", "error", "-show_entries", "format=duration",
                    "-of", "default=noprint_wrappers=1:nokey=1", aud_path
                ], text=True).strip()
                dur = float(dur_str or "1.0")
            dur = max(0.5, dur)
            # v4.3.1: multicam program = the switched camera pieces (cameraCuts x ripple-cut segments), one
            # small ffmpeg job per piece on the output frame grid, then concatenated losslessly.
            pieces = plan.get("videoPieces") or []
            cam_paths = {k: v[1] for k, v in files.items() if k.startswith("cam_")}
            # v4.3.2 zero-copy: cameras the app found in place via /api/locate-media (reading local paths needs the token)
            if plan.get("camPaths"):
                got = self.headers.get("X-Helper-Token", "") or ""
                if not TOKEN or not hmac.compare_digest(got.encode("utf-8"), TOKEN.encode("utf-8")):
                    raise HttpError(401, "Missing or wrong helper token (X-Helper-Token) for in-place camera files")
            for k, pth in (plan.get("camPaths") or {}).items() if isinstance(plan.get("camPaths"), dict) else []:
                if re.fullmatch(r"cam_\d{1,3}", str(k)) and k not in cam_paths:
                    cam_paths[k] = check_media_input(pth, k)
            program_grid = False
            if pieces and cam_paths:
                vid_path = render_program_pieces(pieces, cam_paths, tmpdir, W, H, fps, dur, enc)
                plan["videoStartSec"] = 0
                program_grid = True
            elif pieces:
                raise HttpError(400, "Render plan lists camera pieces but no camera files were uploaded")
            if vid_path:
                # v6.2: videoStartSec = camera time shown at output 0 (take In point + sync offset)
                try:
                    vstart = float(plan.get("videoStartSec") or 0)
                except (TypeError, ValueError):
                    vstart = 0.0
                pre = ["-ss", f"{vstart:.3f}"] if vstart > 0.0005 else []
                inputs += [*pre, "-i", vid_path, "-i", aud_path]
                pad = f",tpad=start_duration={-vstart:.3f}:color=black" if vstart < -0.0005 else ""
                fx = _fps_expr(fps)
                # v4.3.4: the switched program is already exactly one frame per output frame: frame N -> N/fps, always
                # (immune to any container timestamp quirk, so zero cumulative drift whatever the number of camera cuts).
                regrid = f"setpts=N/({fx})/TB," if program_grid else ""
                base_v = f"[0:v]{regrid}scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={fx},format=yuv420p,setsar=1{pad}"
                aud_idx = 1
            else:
                inputs += ["-f", "lavfi", "-i", f"color=c=#181826:s={W}x{H}:r={_fps_expr(fps)}:d={dur:.3f}", "-i", aud_path]
                base_v = "[0:v]format=yuv420p,setsar=1"
                aud_idx = 1

            cur_v = "[v0]"
            v_filter_parts.append(f"{base_v}{cur_v}")
            next_idx = aud_idx + 1

            # v6.2: speaker photos (audio-only) + picture/video inserts (B-roll), all in OUTPUT seconds
            overlays = plan.get("overlays") or []
            media_paths = {}
            for key, val in files.items():
                if key.startswith("media_"):
                    media_paths[key[6:]] = val[1]
            ov_parts, cur_v, next_idx = build_overlay_filters(overlays, media_paths, inputs, cur_v, next_idx, W, H, fps, dur)
            v_filter_parts += ov_parts

            if logo_path:
                logo_idx = next_idx
                next_idx += 1
                inputs += ["-i", logo_path]
                lw = max(64, int(W * 0.14))
                v_filter_parts.append(f"[{logo_idx}:v]scale={lw}:-1[lg]")
                v_filter_parts.append(f"{cur_v}[lg]overlay=W-w-40:40[v1]")
                cur_v = "[v1]"

            cap_imgs = [c for c in (plan.get("captionImages") or []) if isinstance(c, dict) and str(c.get("key")) in files]
            if cap_imgs:
                # v4.3.3: burned-in captions = transparent full-frame PNGs drawn by the app (exactly what the preview shows),
                # stitched into one timed image stream. Works with any ffmpeg build (Homebrew's has no libass/subtitles).
                cap_list = build_caption_concat(cap_imgs, files, tmpdir, W, H, dur)
                cap_idx = next_idx; next_idx += 1
                inputs += ["-f", "concat", "-safe", "0", "-i", cap_list]
                v_filter_parts.append(f"[{cap_idx}:v]fps={_fps_expr(fps)},scale={W}:{H},format=rgba[capv]")
                v_filter_parts.append(f"{cur_v}[capv]overlay=0:0:eof_action=pass:format=auto[vcap]")
                cur_v = "[vcap]"
                srt_path = None
            elif srt_path and not ffmpeg_has_filter("subtitles"):
                raise HttpError(422, "Burned-in captions need Podcast Studio v6.2.3 or newer (reload the page); this ffmpeg has no libass subtitles filter")
            if srt_path:
                v_filter_parts.append(f"{cur_v}subtitles=filename={ff_escape(srt_path)}:force_style={ff_escape('Fontsize=24,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=3,Outline=1')}[vout]")
                cur_v = "[vout]"

            v_filter = ";".join(v_filter_parts)
            def final_cmd(venc):
                return [
                    "ffmpeg", "-y", "-v", "error",
                    *inputs,
                    "-filter_complex", v_filter,
                    "-map", cur_v, "-map", f"{aud_idx}:a",
                    "-af", af_chain,
                    *venc,
                    "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                    "-t", f"{dur:.3f}", "-shortest", "-movflags", "+faststart",
                    out_path,
                ]
            run_ffmpeg_with_fallback(final_cmd, enc, W, H, "Native render")
            self._send_file(out_path, "video/mp4", "podcast-native.mp4")
        finally:
            drop_job_tmp(tmpdir)

    @staticmethod
    def _disk_free_or_none():
        try:
            return disk_free_bytes(tempfile.gettempdir())
        except OSError:
            return None

    def _read_json_body(self, limit=8 * 1024 * 1024):
        try:
            n = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            raise HttpError(400, "Bad Content-Length")
        if n < 0 or n > limit:
            self._body_read = True  # do not drain a huge body: answer 413 and close the connection
            self.close_connection = True
            raise HttpError(413, "Request too large")
        self._body_read = True
        raw = self.rfile.read(n) if n > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            raise HttpError(400, "Invalid JSON body")
        if not isinstance(body, dict):
            raise HttpError(400, "JSON body must be an object")
        return body

    def _handle_proxy_local(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        body = self._read_json_body()
        targets = []
        single = str(body.get("filePath") or "").strip()
        folder_raw = str(body.get("folderPath") or "").strip()
        files = body.get("files") or []
        if single:
            targets.append(check_media_input(single, "filePath", VIDEO_EXT))
        elif folder_raw:
            folder = check_local_path(folder_raw, "folderPath", must_exist="dir")
            if files:
                for fn in files:
                    fn = str(fn)
                    if fn != os.path.basename(fn) or fn in (".", ".."):
                        raise HttpError(403, "files must be plain file names inside folderPath")
                    p = os.path.join(folder, fn)
                    if os.path.isfile(p):
                        targets.append(check_media_input(p, "file", VIDEO_EXT))
            else:
                for fn in sorted(os.listdir(folder)):
                    p = os.path.join(folder, fn)
                    if not fn.startswith(".") and fn.lower().endswith(VIDEO_EXT) and os.path.isfile(p):
                        targets.append(check_media_input(p, "file", VIDEO_EXT))
        if not targets:
            return self._send_json(400, {"ok": False, "error": "No valid local video files found"})

        cache_dir = get_proxy_cache_dir()
        out_items = []
        for src in targets[:5]:
            base = os.path.splitext(os.path.basename(src))[0]
            proxy_name = f"{base}_720p_proxy.mp4"
            out_path = os.path.join(cache_dir, proxy_name)
            fps = probe_fps(src)
            has_audio = _has_audio(src)
            cmd = [
                "ffmpeg", "-nostdin", "-y", "-v", "error", "-i", src,
                "-map", "0:v:0", *(["-map", "0:a:0"] if has_audio else []),
                "-vf", "scale=-2:720",
                *(["-r", fps] if fps else []),  # keep the source frame rate (24 / 23.976 / 25 / 29.97 / ...)
                *video_enc_args(crf=23, bitrate="4M"),
                *(["-c:a", "aac", "-b:a", "128k"] if has_audio else ["-an"]),
                "-movflags", "+faststart",
                out_path,
            ]
            subprocess.check_call(cmd)
            out_items.append({
                "source": os.path.basename(src),
                "proxyName": proxy_name,
                "proxyUrl": f"/api/proxy-file?name={quote(proxy_name)}",
                "fps": fps,
                "bytes": os.path.getsize(out_path),
            })
        self._send_json(200, {"ok": True, "cacheDir": cache_dir, "proxies": out_items})

    def _handle_render_local(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        body = self._read_json_body()
        REQUEST_FOLDER.folder = None
        plan = body.get("editPlan") or {}
        if not isinstance(plan, dict):
            raise HttpError(400, "editPlan must be an object")
        folder = None
        if str(body.get("folderPath") or "").strip():
            folder = check_local_path(body.get("folderPath"), "folderPath", must_exist="dir")
            REQUEST_FOLDER.folder = folder

        def pick(plan_key, body_key, what, exts):
            if folder and plan.get(plan_key):
                name = str(plan.get(plan_key))
                if name != os.path.basename(name):
                    raise HttpError(403, f"{plan_key} must be a plain file name inside folderPath")
                return check_media_input(os.path.join(folder, name), what, exts)
            if str(body.get(body_key) or "").strip():
                return check_media_input(body.get(body_key), what, exts)
            return None

        audio_file = pick("audioFile", "audioPath", "master audio", MEDIA_READ_EXT)
        video_file = pick("videoFile", "videoPath", "video", VIDEO_EXT)
        if not audio_file and folder:
            # Podcast Studio sends only the folder: use the master mix in it (never a camera file).
            audio_exts = (".wav", ".mp3", ".m4a", ".flac")
            cands = [os.path.join(folder, f) for f in sorted(os.listdir(folder))
                     if not f.startswith(".") and f.lower().endswith(audio_exts) and os.path.isfile(os.path.join(folder, f))]
            pref = [c for c in cands if any(w in os.path.basename(c).lower() for w in ("stereo", "master", "mix", "podcast"))]
            pickc = (pref or cands)
            if pickc:
                audio_file = check_media_input(pickc[0], "master audio", MEDIA_READ_EXT)
        if not audio_file:
            return self._send_json(400, {"ok": False, "error": "Master audio file not found on disk"})
        if not _has_audio(audio_file):
            return self._send_json(400, {"ok": False, "error": "The master audio file has no audio stream"})

        out_raw = str(body.get("outputPath") or "").strip()
        if not out_raw:
            out_raw = os.path.join(folder or tempfile.gettempdir(), "Podcast-Studio-Export.mp4")
        overwrite = body.get("overwrite") is True
        out_path = check_output_path(out_raw, overwrite=overwrite)
        if out_path in (audio_file, video_file):
            raise HttpError(403, "outputPath must not be one of the source files")
        wav_out = out_path.lower().endswith(".wav")

        res_h = int(plan.get("resolution", 1080))
        W, H = (3840, 2160) if res_h >= 2160 else ((1920, 1080) if res_h >= 1080 else (1280, 720))
        ceiling_db = float(plan.get("ceilingDb", -1.0))
        highpass80 = plan.get("highPass80", True) is not False

        # Frame rate: with a source video, keep its real rate; audio-only renders use the plan fps (default 25).
        if video_file:
            fps = probe_fps(video_file) or (str(plan.get("fps")) if plan.get("fps") else "25")
        elif plan.get("fps"):
            fps = str(plan.get("fps"))
        else:
            fps = "25"

        # Clean Transparent Limiter — NEVER mixes camera scratch audio!
        afilters = []
        if highpass80:
            afilters.append("highpass=f=80")
        lim_lin = db_to_lin(ceiling_db) * 0.992
        afilters.append(f"alimiter=limit={lim_lin:.5f}:attack=5:release=150:level=false")
        af_chain = ",".join(afilters)

        if video_file:
            inputs = ["-i", video_file, "-i", audio_file]
            vchain = f"[0:v:0]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={fps},format=yuv420p[vout]"
        else:
            dur = max(0.5, float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", audio_file], text=True).strip() or "1.0"))
            inputs = ["-f", "lavfi", "-i", f"color=c=#181826:s={W}x{H}:r={fps}:d={dur:.3f}", "-i", audio_file]
            vchain = "[0:v:0]format=yuv420p[vout]"

        ext = os.path.splitext(out_path)[1]
        tmp_out = os.path.join(os.path.dirname(out_path), f".{os.path.basename(out_path)}.{uuid.uuid4().hex[:8]}.part{ext}")
        if wav_out:
            cmd = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", audio_file, "-map", "0:a:0", "-af", af_chain,
                   "-c:a", "pcm_s24le", "-ar", "48000", tmp_out]
        else:
            cmd = [
                "ffmpeg", "-nostdin", "-y", "-v", "error", *inputs,
                "-filter_complex", vchain,
                "-map", "[vout]", "-map", "1:a:0",  # picture from the video, sound ONLY from the master audio
                "-af", af_chain,
                *video_enc_args(crf=19, bitrate="18M" if res_h >= 2160 else "10M"),
                "-c:a", "aac" if ext.lower() != ".mov" else "aac", "-b:a", "192k", "-ar", "48000",
                "-shortest", "-movflags", "+faststart",
                tmp_out,
            ]
        try:
            r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            if r.returncode != 0:
                raise HttpError(500, f"ffmpeg failed (exit {r.returncode}): {(r.stderr or '').strip()[-400:]}")
            os.replace(tmp_out, out_path)
        finally:
            if os.path.exists(tmp_out):
                try:
                    os.remove(tmp_out)
                except OSError:
                    pass
        self._send_json(200, {"ok": True, "outputPath": out_path, "fps": fps, "bytes": os.path.getsize(out_path)})

    def _handle_storyboard_previews(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        body = self._read_json_body()
        folder = check_local_path(body.get("folderPath"), "folderPath", must_exist="dir")
        try:
            width = int(body.get("width", 640) or 640)
        except (TypeError, ValueError):
            width = 640
        width = max(160, min(1920, width))
        force = body.get("force") is True
        clips = find_storyboard_videos(folder)
        job_id = uuid.uuid4().hex
        with JOBS_LOCK:
            # forget old finished jobs
            old = [k for k, j in JOBS.items() if j["status"] != "running" and time.time() - j.get("finishedAt", time.time()) > 3600]
            for k in old:
                JOBS.pop(k, None)
            JOBS[job_id] = {"jobId": job_id, "status": "running", "done": 0, "total": len(clips), "skipped": 0,
                            "created": 0, "errors": [], "currentFile": None, "folderPath": folder, "startedAt": time.time()}
        t = threading.Thread(target=_job_wrapper, args=(job_id, folder, width, force), daemon=True)
        t.start()
        self._send_json(202, {"ok": True, "jobId": job_id, "total": len(clips)})


    def _is_multipart(self):
        return (self.headers.get("Content-Type", "") or "").lower().startswith("multipart/form-data")

    def _handle_captions_prores(self):
        if not has_tool("ffmpeg"):
            raise HttpError(500, "ffmpeg not found on PATH")
        if self._is_multipart():
            job_id, total, uniq = start_captions_prores_multipart_job(self)
            self._send_json(202, {"ok": True, "jobId": job_id, "total": total, "uniqueFrames": uniq})
            return
        body = self._read_json_body(limit=CAPTION_BODY_LIMIT)
        job_id, total, uniq = start_captions_prores_job(body)
        self._send_json(202, {"ok": True, "jobId": job_id, "total": total, "uniqueFrames": uniq})


def _job_wrapper(job_id, folder, width, force):
    run_storyboard_job(job_id, folder, width, force)
    with JOBS_LOCK:
        JOBS[job_id]["finishedAt"] = time.time()


# ---------------------------------------------------------------- Storyboard Studio: alpha captions -> ProRes 4444

CAPTION_BODY_LIMIT = 128 * 1024 * 1024
CAPTION_MAX_UNIQUE = 5000
CAPTION_MAX_FRAMES = 24 * 60 * 60 * 2  # 2 hours at 24 fps... capped generously
FRAME_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SEQ_RE = re.compile(r"^caption_(\d{6})\.png$")
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def safe_title(t):
    t = re.sub(r"[^\w .,'()&+-]+", "", str(t or ""), flags=re.UNICODE)
    t = re.sub(r"\s+", " ", t).strip(" .")
    return (t or "Storyboard")[:80]


def parse_caption_fps(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise HttpError(400, "fps must be a number")
    if not (1 <= f <= 120) or f != f:
        raise HttpError(400, "fps must be between 1 and 120")
    known = {23.976: "24000/1001", 29.97: "30000/1001", 59.94: "60000/1001"}
    for k, r in known.items():
        if abs(f - k) < 0.002:
            return r, f
    if abs(f - round(f)) < 1e-6:
        return str(int(round(f))), f
    return f"{f:.3f}", f


def caption_output_dir(raw):
    if raw is None or str(raw).strip() == "":
        raw = os.path.join(os.path.expanduser("~"), "Desktop")
        if not os.path.isdir(raw):
            raw = os.path.expanduser("~")
    return check_local_path(raw, "outputDir", must_exist="dir")


def pick_caption_output(out_dir, title, fps_num):
    fps_label = (f"{fps_num:g}")
    base = f"{safe_title(title)} - Captions Alpha ({fps_label}fps)"
    cand = os.path.join(out_dir, base + ".mov")
    i = 2
    while os.path.lexists(cand):
        cand = os.path.join(out_dir, f"{base} ({i}).mov")
        i += 1
    return cand


def decode_png(b64, fid):
    if not isinstance(b64, str) or not b64:
        raise HttpError(400, f"Frame {fid} is not a base64 PNG")
    if b64.startswith("data:"):
        head, _, b64 = b64.partition(",")
        if head.lower() not in ("data:image/png;base64",):
            raise HttpError(400, f"Frame {fid} is not a PNG data URL")
    try:
        data = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        raise HttpError(400, f"Frame {fid} has invalid base64")
    if not data.startswith(PNG_SIG) or len(data) < 33:
        raise HttpError(400, f"Frame {fid} is not a PNG image")
    return data


def png_size(data):
    return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")


def start_captions_prores_job(body):
    fps_arg, fps_num = parse_caption_fps(body.get("fps"))
    out_dir = caption_output_dir(body.get("outputDir"))
    title = body.get("title") or ""
    tmp = None
    if body.get("pngDir"):
        src = check_local_path(body.get("pngDir"), "pngDir", must_exist="dir")
        names = sorted(n for n in os.listdir(src) if SEQ_RE.match(n))
        if not names or names[0] != "caption_000001.png":
            raise HttpError(400, "pngDir has no caption_%06d.png sequence starting at caption_000001.png")
        for k, n in enumerate(names, 1):
            if n != f"caption_{k:06d}.png":
                raise HttpError(400, f"pngDir sequence has a gap at frame {k}")
            full = os.path.join(src, n)
            if os.path.islink(full) and not _inside(os.path.realpath(full), src):
                raise HttpError(403, f"{n} is a symlink pointing outside pngDir")
        if not title:
            title = re.sub(r"_Captions_[\d.]+fps$", "", os.path.basename(src)) or "Captions"
        seq_dir, total, uniq = src, len(names), len(names)
    else:
        uf, order = body.get("uniqueFrames"), body.get("frameOrder")
        if not isinstance(uf, dict) or not uf:
            raise HttpError(400, "Missing uniqueFrames (or pngDir)")
        if not isinstance(order, list) or not order:
            raise HttpError(400, "Missing frameOrder")
        if len(uf) > CAPTION_MAX_UNIQUE:
            raise HttpError(413, "Too many unique frames")
        if len(order) > CAPTION_MAX_FRAMES:
            raise HttpError(413, "Too many frames")
        for fid in uf:
            if not FRAME_ID_RE.match(str(fid)):
                raise HttpError(400, "Invalid frame id")
        for fid in order:
            if not isinstance(fid, str) or fid not in uf:
                raise HttpError(400, f"frameOrder references unknown frame id")
        decoded = {fid: decode_png(v, fid) for fid, v in uf.items()}
        sizes = {png_size(d) for d in decoded.values()}
        if len(sizes) != 1:
            raise HttpError(400, "All caption frames must have the same width and height")
        w, h = sizes.pop()
        if not (16 <= w <= 8192 and 16 <= h <= 8192):
            raise HttpError(400, "Caption frame size out of range")
        tmp = tempfile.mkdtemp(prefix="sb-captions-")
        try:
            os.chmod(tmp, 0o700)
            uniq_dir = os.path.join(tmp, "u"); seq_dir = os.path.join(tmp, "seq")
            os.mkdir(uniq_dir); os.mkdir(seq_dir)
            idx = {}
            for i, (fid, data) in enumerate(decoded.items()):
                fn = os.path.join(uniq_dir, f"u{i:06d}.png")
                with open(fn, "wb") as f:
                    f.write(data)
                idx[fid] = fn
            for k, fid in enumerate(order, 1):
                os.symlink(idx[fid], os.path.join(seq_dir, f"caption_{k:06d}.png"))
        except Exception:
            shutil.rmtree(tmp, ignore_errors=True)
            raise
        total, uniq = len(order), len(decoded)
    out = pick_caption_output(out_dir, title, fps_num)
    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        old = [k for k, j in JOBS.items() if j["status"] != "running" and time.time() - j.get("finishedAt", time.time()) > 3600]
        for k in old:
            JOBS.pop(k, None)
        JOBS[job_id] = {"jobId": job_id, "kind": "captions-prores4444", "status": "running", "done": 0, "total": total,
                        "progress": 0.0, "skipped": 0, "created": 0, "errors": [], "currentFile": os.path.basename(out),
                        "outputPath": out, "frames": total, "uniqueFrames": uniq, "fps": fps_num, "startedAt": time.time()}
    threading.Thread(target=run_captions_prores_job, args=(job_id, seq_dir, fps_arg, out, tmp), daemon=True).start()
    return job_id, total, uniq


def _register_captions_job(out, total, uniq, fps_num):
    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        old = [k for k, j in JOBS.items() if j["status"] != "running" and time.time() - j.get("finishedAt", time.time()) > 3600]
        for k in old:
            JOBS.pop(k, None)
        JOBS[job_id] = {"jobId": job_id, "kind": "captions-prores4444", "status": "running", "done": 0, "total": total,
                        "progress": 0.0, "skipped": 0, "created": 0, "errors": [], "currentFile": os.path.basename(out),
                        "outputPath": out, "frames": total, "uniqueFrames": uniq, "fps": fps_num, "startedAt": time.time()}
    return job_id


def start_captions_prores_multipart_job(handler):
    """v4.4.0: binary upload. Parts: 'meta' = JSON {title, fps, outputDir, frameOrder:[ids]}, plus one file part per
    unique frame whose field name is the frame id and whose filename ends in .png. Streamed to disk (1 MiB reads),
    so 4K caption sequences of several GB work without base64 or a JSON body limit."""
    tmp = tempfile.mkdtemp(prefix="sb-captions-")  # same as the JSON path; the job thread removes it
    try:
        os.chmod(tmp, 0o700)
        fields, files = parse_multipart_to_dir(handler, tmp, max_field_bytes=64 << 20)
        try:
            meta = json.loads(fields.get("meta") or "{}")
        except ValueError:
            raise HttpError(400, "meta is not valid JSON")
        if not isinstance(meta, dict):
            raise HttpError(400, "meta must be a JSON object")
        fps_arg, fps_num = parse_caption_fps(meta.get("fps"))
        out_dir = caption_output_dir(meta.get("outputDir"))
        order = meta.get("frameOrder")
        if not files:
            raise HttpError(400, "Missing unique PNG frames (or pngDir)")
        if not isinstance(order, list) or not order:
            raise HttpError(400, "Missing frameOrder")
        if len(files) > CAPTION_MAX_UNIQUE:
            raise HttpError(413, "Too many unique frames")
        if len(order) > CAPTION_MAX_FRAMES:
            raise HttpError(413, "Too many frames")
        sizes = set()
        for fid, (_fn, fp) in files.items():
            if not FRAME_ID_RE.match(str(fid)):
                raise HttpError(400, "Invalid frame id")
            with open(fp, "rb") as f:
                head = f.read(33)
            if not head.startswith(PNG_SIG) or len(head) < 33:
                raise HttpError(400, f"Frame {fid} is not a PNG image")
            sizes.add(png_size(head))
        for fid in order:
            if not isinstance(fid, str) or fid not in files:
                raise HttpError(400, "frameOrder references unknown frame id")
        if len(sizes) != 1:
            raise HttpError(400, "All caption frames must have the same width and height")
        w, h = sizes.pop()
        if not (16 <= w <= 8192 and 16 <= h <= 8192):
            raise HttpError(400, "Caption frame size out of range")
        seq_dir = os.path.join(tmp, "seq")
        os.mkdir(seq_dir)
        for k, fid in enumerate(order, 1):
            os.symlink(files[fid][1], os.path.join(seq_dir, f"caption_{k:06d}.png"))
        out = pick_caption_output(out_dir, meta.get("title") or "", fps_num)
        total, uniq = len(order), len(files)
        job_id = _register_captions_job(out, total, uniq, fps_num)
    except HttpError:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    threading.Thread(target=run_captions_prores_job, args=(job_id, seq_dir, fps_arg, out, tmp), daemon=True).start()
    return job_id, total, uniq


def run_captions_prores_job(job_id, seq_dir, fps_arg, out, tmp):
    part = os.path.join(os.path.dirname(out), f".{os.path.basename(out)}.{uuid.uuid4().hex[:8]}.part.mov")
    try:
        cmd = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-progress", "pipe:1", "-nostats",
               "-framerate", fps_arg, "-i", os.path.join(seq_dir, "caption_%06d.png"),
               "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-vendor", "apl0",
               "-movflags", "+faststart", "-f", "mov", part]
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        errbuf = []
        te = threading.Thread(target=lambda: errbuf.append(p.stderr.read()), daemon=True); te.start()
        for line in p.stdout:
            if line.startswith("frame="):
                try:
                    n = int(line.split("=", 1)[1].strip())
                except ValueError:
                    continue
                with JOBS_LOCK:
                    j = JOBS[job_id]
                    j["done"] = min(n, j["total"])
                    j["progress"] = round(min(1.0, n / max(1, j["total"])), 4)
        rc = p.wait(); te.join(5)
        if rc != 0:
            raise RuntimeError(f"ffmpeg failed (exit {rc}): {''.join(errbuf).strip()[-400:]}")
        if os.path.lexists(out):
            out = pick_caption_output(os.path.dirname(out), os.path.basename(out).rsplit(" - Captions Alpha", 1)[0], JOBS[job_id]["fps"])
        os.replace(part, out)
        with JOBS_LOCK:
            j = JOBS[job_id]
            j.update(status="done", done=j["total"], progress=1.0, created=1, outputPath=out,
                     sizeBytes=os.path.getsize(out), currentFile=None)
            j["result"] = {"outputPath": out, "frames": j["frames"], "uniqueFrames": j["uniqueFrames"], "fps": j["fps"], "sizeBytes": j["sizeBytes"]}
    except Exception as e:
        with JOBS_LOCK:
            JOBS[job_id].update(status="error", error=str(e), currentFile=None)
            JOBS[job_id]["errors"].append(str(e))
    finally:
        if os.path.exists(part):
            try: os.remove(part)
            except OSError: pass
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
        with JOBS_LOCK:
            JOBS[job_id]["finishedAt"] = time.time()


def _has_audio(path):
    try:
        out = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                                       "-of", "csv=p=0", path], text=True, stderr=subprocess.DEVNULL)
        return bool(out.strip())
    except Exception:
        return False


def main():
    global TOKEN
    ap = argparse.ArgumentParser(description="Podcast Studio Local Helper")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8789)
    args = ap.parse_args()
    TOKEN = load_or_create_token()
    freed, gone = purge_stale_tmp()
    if gone:
        sys.stderr.write(f"[helper] removed {len(gone)} leftover job folder(s), {freed / 1e9:.1f} GB freed\n")
    srv = ThreadingHTTPServer((args.host, args.port), HelperHandler)
    sys.stderr.write(f"[helper] Podcast Studio Helper v{VERSION} listening on http://{args.host}:{args.port} (ffmpeg={has_tool('ffmpeg')}, stt={detect_stt_backends()})\n")
    sys.stderr.write(f"[helper] Helper token for Storyboard Studio / Podcast Studio is stored in: {token_file_path()}\n")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()

if __name__ == "__main__":
    main()
