#!/usr/bin/env python3
"""Podcast Studio v3.0 — Optional Local Helper (127.0.0.1:8789)
Pure Python stdlib + ffmpeg/ffprobe subprocesses + optional local Whisper (mlx-whisper / faster-whisper / whisper CLI).
Provides:
  GET  /api/health      - Health, arch, ffmpeg availability, detected Dutch STT backends
  POST /api/proxy       - Convert heavy/VFR camera video to lightweight 720p CFR H.264 proxy MP4
  POST /api/transcribe  - Local Dutch (nl) speech-to-text with word-level timestamps
  POST /api/render      - Fast native 720p/1080p/4K MP4 render via ffmpeg with Clean Limiter (no loudnorm distortion!)
"""
import argparse, json, math, os, platform, shutil, subprocess, sys, tempfile, traceback
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote

VERSION = "4.0.0"
ALLOWED_ORIGINS = (
    "https://kmhkasper-boop.github.io",
    "http://127.0.0.1",
    "http://localhost",
)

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

def parse_multipart(handler):
    """Python 3.13+ compatible multipart/form-data parser using stdlib email.parser (no deprecated cgi module)."""
    ctype = handler.headers.get("Content-Type", "")
    if not ctype.startswith("multipart/form-data"):
        raise ValueError("Expected multipart/form-data")
    clen = int(handler.headers.get("Content-Length", "0"))
    raw = handler.rfile.read(clen)
    header_bytes = f"Content-Type: {ctype}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = BytesParser(policy=email_policy).parsebytes(header_bytes + raw)
    fields = {}
    files = {}
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        filename = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        if not name:
            continue
        if filename is not None:
            files[name] = (filename, payload)
        else:
            fields[name] = payload.decode("utf-8", errors="replace")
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

class HelperHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[helper] %s\n" % (fmt % args))

    def _cors_origin(self):
        origin = self.headers.get("Origin", "")
        if any(origin.startswith(p) for p in ALLOWED_ORIGINS) or origin == "null":
            return origin
        return "*"

    def _send_cors(self):
        self.send_header("Access-Control-Allow-Origin", self._cors_origin())
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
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

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/health":
            self._send_json(200, {
                "ok": True,
                "version": VERSION,
                "arch": platform.machine(),
                "platform": platform.system(),
                "ffmpeg": has_tool("ffmpeg"),
                "ffprobe": has_tool("ffprobe"),
                "sttBackends": detect_stt_backends(),
                "defaultLanguage": "nl",
                "videoToolbox": has_videotoolbox(),
                "localFolderMode": True,
            })
            return
        if path == "/api/proxy-file":
            qs = parse_qs(urlparse(self.path).query)
            name = os.path.basename((qs.get("name") or [""])[0])
            if not name or ".." in name:
                return self._send_json(400, {"ok": False, "error": "Invalid proxy name"})
            p = os.path.join(get_proxy_cache_dir(), name)
            if not os.path.isfile(p):
                return self._send_json(404, {"ok": False, "error": "Proxy not found"})
            return self._send_file(p, "video/mp4", name)
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/proxy":
                self._handle_proxy()
            elif path == "/api/transcribe":
                self._handle_transcribe()
            elif path == "/api/render":
                self._handle_render()
            elif path == "/api/proxy-local":
                self._handle_proxy_local()
            elif path == "/api/render-local":
                self._handle_render_local()
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})
        except Exception as e:
            traceback.print_exc()
            self._send_json(500, {"ok": False, "error": str(e)})

    def _handle_proxy(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        _, files = parse_multipart(self)
        if "file" not in files:
            return self._send_json(400, {"ok": False, "error": "Missing file field"})
        fname, payload = files["file"]
        tmpdir = tempfile.mkdtemp(prefix="ps-proxy-")
        try:
            in_ext = os.path.splitext(fname or "clip.mp4")[1] or ".mp4"
            in_path = os.path.join(tmpdir, "in" + in_ext)
            out_path = os.path.join(tmpdir, "proxy-720p.mp4")
            with open(in_path, "wb") as f:
                f.write(payload)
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
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _handle_transcribe(self):
        fields, files = parse_multipart(self)
        if "file" not in files:
            return self._send_json(400, {"ok": False, "error": "Missing audio file field"})
        fname, payload = files["file"]
        language = fields.get("language", "nl") or "nl"
        tmpdir = tempfile.mkdtemp(prefix="ps-transcribe-")
        try:
            ext = os.path.splitext(fname or "audio.wav")[1] or ".wav"
            in_path = os.path.join(tmpdir, "audio" + ext)
            with open(in_path, "wb") as f:
                f.write(payload)
            res = run_local_whisper(in_path, language=language)
            self._send_json(200 if res.get("ok") else 501, res)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _handle_render(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        fields, files = parse_multipart(self)
        if "audio" not in files:
            return self._send_json(400, {"ok": False, "error": "Missing audio field"})
        plan = json.loads(fields.get("plan", "{}"))
        tmpdir = tempfile.mkdtemp(prefix="ps-render-")
        try:
            aud_path = os.path.join(tmpdir, "master.wav")
            with open(aud_path, "wb") as f:
                f.write(files["audio"][1])

            res_h = int(plan.get("resolution", 1080))
            if res_h >= 2160:
                W, H = 3840, 2160
            elif res_h >= 1080:
                W, H = 1920, 1080
            else:
                W, H = 1280, 720
            fps = int(plan.get("fps", 24))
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

            logo_path = None
            if "logo" in files:
                logo_path = os.path.join(tmpdir, "logo.png")
                with open(logo_path, "wb") as f:
                    f.write(files["logo"][1])

            vid_path = None
            if "video" in files:
                vid_path = os.path.join(tmpdir, "video.mp4")
                with open(vid_path, "wb") as f:
                    f.write(files["video"][1])

            out_path = os.path.join(tmpdir, "podcast-native.mp4")
            inputs = []
            v_filter_parts = []
            if vid_path:
                inputs += ["-i", vid_path, "-i", aud_path]
                base_v = f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={fps},format=yuv420p"
                aud_idx = 1
            else:
                dur_str = subprocess.check_output([
                    "ffprobe", "-v", "error", "-show_entries", "format=duration",
                    "-of", "default=noprint_wrappers=1:nokey=1", aud_path
                ], text=True).strip()
                dur = max(0.5, float(dur_str or "1.0"))
                inputs += ["-f", "lavfi", "-i", f"color=c=#181826:s={W}x{H}:r={fps}:d={dur:.3f}", "-i", aud_path]
                base_v = "[0:v]format=yuv420p"
                aud_idx = 1

            cur_v = "[v0]"
            v_filter_parts.append(f"{base_v}{cur_v}")

            if logo_path:
                logo_idx = aud_idx + 1
                inputs += ["-i", logo_path]
                lw = max(64, int(W * 0.14))
                v_filter_parts.append(f"[{logo_idx}:v]scale={lw}:-1[lg]")
                v_filter_parts.append(f"{cur_v}[lg]overlay=W-w-40:40[v1]")
                cur_v = "[v1]"

            if srt_path:
                esc = srt_path.replace("\\", "\\\\").replace(":", "\\:")
                v_filter_parts.append(f"{cur_v}subtitles='{esc}':force_style='Fontsize=24,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=3,Outline=1'[vout]")
                cur_v = "[vout]"

            v_filter = ";".join(v_filter_parts)
            cmd = [
                "ffmpeg", "-y", "-v", "error",
                *inputs,
                "-filter_complex", v_filter,
                "-map", cur_v, "-map", f"{aud_idx}:a",
                "-af", af_chain,
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                "-shortest", "-movflags", "+faststart",
                out_path,
            ]
            subprocess.check_call(cmd)
            self._send_file(out_path, "video/mp4", "podcast-native.mp4")
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _read_json_body(self):
        n = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(n) if n > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def _handle_proxy_local(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        body = self._read_json_body()
        folder = os.path.expanduser(str(body.get("folderPath") or "")).strip()
        files = body.get("files") or []
        single = os.path.expanduser(str(body.get("filePath") or "")).strip()
        targets = []
        if single and os.path.isfile(single):
            targets.append(single)
        elif folder and os.path.isdir(folder):
            if files:
                for fn in files:
                    p = os.path.join(folder, os.path.basename(fn))
                    if os.path.isfile(p):
                        targets.append(p)
            else:
                for fn in sorted(os.listdir(folder)):
                    if fn.lower().endswith((".mp4", ".mov", ".m4v", ".webm")):
                        targets.append(os.path.join(folder, fn))
        if not targets:
            return self._send_json(400, {"ok": False, "error": "No valid local video files found"})

        cache_dir = get_proxy_cache_dir()
        out_items = []
        for src in targets[:5]:
            base = os.path.splitext(os.path.basename(src))[0]
            proxy_name = f"{base}_720p_proxy.mp4"
            out_path = os.path.join(cache_dir, proxy_name)
            cmd = [
                "ffmpeg", "-y", "-v", "error", "-i", src,
                "-vf", "scale=-2:720", "-r", "30",
                *video_enc_args(crf=23, bitrate="4M"),
                "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
                out_path,
            ]
            subprocess.check_call(cmd)
            out_items.append({
                "source": os.path.basename(src),
                "proxyName": proxy_name,
                "proxyUrl": f"/api/proxy-file?name={quote(proxy_name)}",
                "bytes": os.path.getsize(out_path),
            })
        self._send_json(200, {"ok": True, "cacheDir": cache_dir, "proxies": out_items})

    def _handle_render_local(self):
        if not has_tool("ffmpeg"):
            return self._send_json(500, {"ok": False, "error": "ffmpeg not found on PATH"})
        body = self._read_json_body()
        folder = os.path.expanduser(str(body.get("folderPath") or "")).strip()
        plan = body.get("editPlan") or {}
        audio_file = os.path.join(folder, os.path.basename(plan.get("audioFile", ""))) if folder and plan.get("audioFile") else os.path.expanduser(str(body.get("audioPath") or ""))
        video_file = os.path.join(folder, os.path.basename(plan.get("videoFile", ""))) if folder and plan.get("videoFile") else os.path.expanduser(str(body.get("videoPath") or ""))
        out_path = os.path.expanduser(str(body.get("outputPath") or "")).strip() or os.path.join(folder or tempfile.gettempdir(), "Podcast-Studio-Export.mp4")

        if not audio_file or not os.path.isfile(audio_file):
            return self._send_json(400, {"ok": False, "error": "Master audio file not found on disk"})

        res_h = int(plan.get("resolution", 1080))
        W, H = (3840, 2160) if res_h >= 2160 else ((1920, 1080) if res_h >= 1080 else (1280, 720))
        fps = int(plan.get("fps", 25))
        ceiling_db = float(plan.get("ceilingDb", -1.0))
        highpass80 = plan.get("highPass80", True) is not False

        # Clean Transparent Limiter — NEVER mixes camera scratch audio!
        afilters = []
        if highpass80:
            afilters.append("highpass=f=80")
        lim_lin = db_to_lin(ceiling_db) * 0.992
        afilters.append(f"alimiter=limit={lim_lin:.5f}:attack=5:release=150:level=false")
        af_chain = ",".join(afilters)

        inputs = []
        if video_file and os.path.isfile(video_file):
            inputs += ["-i", video_file, "-i", audio_file]
            v_map = "[0:v]"
            vf = f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={fps},format=yuv420p"
            a_map = "1:a"
        else:
            dur = max(0.5, float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", audio_file], text=True).strip() or "1.0"))
            inputs += ["-f", "lavfi", "-i", f"color=c=#181826:s={W}x{H}:r={fps}:d={dur:.3f}", "-i", audio_file]
            v_map = "0:v"
            vf = "format=yuv420p"
            a_map = "1:a"

        cmd = [
            "ffmpeg", "-y", "-v", "error", *inputs,
            "-map", v_map, "-map", a_map,
            "-vf", vf, "-af", af_chain,
            *video_enc_args(crf=19, bitrate="18M" if res_h >= 2160 else "10M"),
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
            "-shortest", "-movflags", "+faststart",
            out_path,
        ]
        subprocess.check_call(cmd)
        self._send_json(200, {"ok": True, "outputPath": out_path, "bytes": os.path.getsize(out_path)})

def main():
    ap = argparse.ArgumentParser(description="Podcast Studio Local Helper")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8789)
    args = ap.parse_args()
    srv = ThreadingHTTPServer((args.host, args.port), HelperHandler)
    sys.stderr.write(f"[helper] Podcast Studio Helper v{VERSION} listening on http://{args.host}:{args.port} (ffmpeg={has_tool('ffmpeg')}, stt={detect_stt_backends()})\n")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()

if __name__ == "__main__":
    main()
