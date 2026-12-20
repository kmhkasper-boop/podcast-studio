#!/usr/bin/env python3
"""Anonymised synthetic multi-take shoot fixture for Podcast Studio tests.

Mirrors the structure of a real unsorted shoot (no real names, no real media):
  * 6 RØDECaster-style recorder folders (Stereo Mix + Track1-Mic 1 .. + silent USB tracks + Meta.xml with epoch 'creation')
  * 3 cameras that each rolled CONTINUOUSLY through all takes (wrong camera clocks!), one with an MXF twin
  * a stale single-take .podcast.json saved from an earlier broken import (must be ignored)
Ground truth (camera offsets per take) is returned so tests can verify sync to < 0.1 s.
"""
import json, math, os, subprocess, wave
import numpy as np
from scipy.signal import butter, lfilter

SR = 48000
BASE_MS = 1767261600000          # 2026-01-01T10:00:00Z, recorder wall clock
SESSION_SEC = 150.0
TAKES = [(4.0, 20.0), (30.0, 18.0), (56.0, 16.0), (80.0, 18.0), (104.0, 14.0), (128.0, 12.0)]   # (session start, duration)
CAMS = [  # (folder/file, session time at which the camera started rolling, wrong clock offset in s, hue)
    ("cardA_1209/CAM_0048.MP4", 0.7, -39600.0, 0),
    ("cardB_1210/CAM_3925.MP4", 1.9, 144.0, 90),
    ("CLIPS001/X_0004C032.mp4", 2.8, 172800.0, 200),
]

def burst_track(seed):
    rng = np.random.default_rng(seed)
    n = int(SESSION_SEC * SR)
    a = np.zeros(n); b = np.zeros(n)
    t = 0.2; spk = 0
    bl, al = butter(2, [150 / (SR / 2), 3800 / (SR / 2)], btype='band')
    while t < SESSION_SEC - 1:
        d = rng.uniform(0.7, 2.4)
        i0, i1 = int(t * SR), min(n, int((t + d) * SR))
        noise = lfilter(bl, al, rng.standard_normal(i1 - i0))
        f0 = 110 + 70 * spk
        tt = np.arange(i1 - i0) / SR
        tone = sum(np.sin(2 * math.pi * f0 * k * tt) / k for k in range(1, 6))
        env = np.minimum(1, np.minimum(np.arange(i1 - i0) / (0.03 * SR), (i1 - i0 - np.arange(i1 - i0)) / (0.05 * SR))) * (0.6 + 0.4 * np.sin(2 * math.pi * rng.uniform(2, 5) * tt))
        sig = (0.45 * noise / max(1e-9, noise.std()) * 0.25 + 0.25 * tone) * env
        (a if spk == 0 else b)[i0:i1] += sig
        t += d + rng.uniform(0.25, 0.9)
        spk = 1 - spk
    return a, b

def write_wav(path, data, channels=1):
    data = np.clip(data, -1, 1)
    pcm = (data * 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(channels); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes(pcm.tobytes())

def make_fixture(root, silent_cam=None, mxf_sidecar=False):
    """Creates the dump under root/'Anon Shoot' and returns (dump_dir, truth)."""
    dump = os.path.join(root, 'Anon Shoot')
    os.makedirs(dump, exist_ok=True)
    a, b = burst_track(7)
    rng = np.random.default_rng(3)
    truth = {'takes': [], 'cams': []}
    for k, (s0, dur) in enumerate(TAKES):
        d = os.path.join(dump, '%d - 10 Jan 2026' % (201 + k))
        os.makedirs(d, exist_ok=True)
        i0, i1 = int(s0 * SR), int((s0 + dur) * SR)
        ma, mb = a[i0:i1] + 0.001 * rng.standard_normal(i1 - i0), b[i0:i1] + 0.001 * rng.standard_normal(i1 - i0)
        write_wav(os.path.join(d, 'Track1-Mic 1.wav'), ma)
        write_wav(os.path.join(d, 'Track2-Mic 2.wav'), mb)
        write_wav(os.path.join(d, 'Track3-Mic 3.wav'), np.zeros(i1 - i0))
        mix = np.stack([ma + 0.8 * mb, 0.8 * ma + mb], axis=1).reshape(-1)
        write_wav(os.path.join(d, 'Stereo Mix.wav'), mix * 0.8, 2)
        write_wav(os.path.join(d, 'Track5-USB1 Main.wav'), np.zeros((i1 - i0) * 2), 2)
        creation = BASE_MS + int(s0 * 1000) + 251
        with open(os.path.join(d, 'Meta.xml'), 'w') as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n<cereal>\n\t<value0>\n\t\t<version>0</version>\n\t\t<name>Recording %d</name>\n\t\t<path>Stereo Mix.wav</path>\n\t\t<duration>%f</duration>\n\t\t<multichannel>true</multichannel>\n\t\t<creation>%d</creation>\n\t\t<uniqueID>%d</uniqueID>\n\t</value0>\n</cereal>\n' % (201 + k, dur, creation, 201 + k))
        os.utime(os.path.join(d, 'Stereo Mix.wav'), ((creation + dur * 1000) / 1000, (creation + dur * 1000) / 1000))
        truth['takes'].append({'start': s0, 'dur': dur, 'dir': d})
    room = 0.6 * (a + b) + 0.01 * rng.standard_normal(len(a))
    bl, al = butter(2, 5000 / (SR / 2), btype='low')
    room = lfilter(bl, al, room)
    for rel, cam_start, clock_off, hue in CAMS:
        path = os.path.join(dump, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        dur = SESSION_SEC - cam_start
        seg = room[int(cam_start * SR):]
        wavp = os.path.join(root, 'cam_%s.wav' % hue)
        write_wav(wavp, np.stack([seg, seg], axis=1).reshape(-1) * (0.0 if silent_cam == rel else 0.7), 2)
        wall_start = (BASE_MS / 1000.0) + cam_start + clock_off
        iso = __import__('datetime').datetime.fromtimestamp(wall_start, __import__('datetime').timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000000Z')
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-i', wavp, '-t', '%.3f' % dur,
                        '-vf', 'hue=h=%d' % hue, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k',
                        '-metadata', 'creation_time=' + iso, '-shortest', path], check=True)
        os.utime(path, (wall_start + dur, wall_start + dur))
        truth['cams'].append({'file': rel, 'cam_start_session': cam_start})
    # MXF original twin of the 3rd camera (fake bytes, never playable) and a stale project from the old broken import
    mxf_path = os.path.join(dump, 'CLIPS001', 'X_0004C032.MXF')
    if mxf_sidecar:
        # a REAL (synthetic) OP1a MXF carrying the camera's sound: 4 channels, two of them silent, 16 kHz 16-bit
        from scipy.signal import resample_poly
        cam_start3 = CAMS[2][1]
        seg3 = room[int(cam_start3 * SR):]
        mono = resample_poly(seg3 * 0.7, 1, 3).astype('<f4')
        raw = os.path.join(root, 'mxf_in.f32'); mono.tofile(raw)
        here = os.path.dirname(os.path.abspath(__file__))
        subprocess.run(['node', os.path.join(here, 'mxf-fixture.js'), mxf_path, raw, '16000', '%.3f' % (SESSION_SEC - cam_start3)], check=True)
    else:
        with open(mxf_path, 'wb') as f:
            f.write(b'\x06\x0e+4' + b'\x00' * 4096)
    stale = {'schema': 'podcast-studio-v4', 'title': 'Untitled Episode', 'sourceInfo': {'layoutName': '60 Separate Audio Tracks', 'activeCount': 60},
             'tracks': [{'id': 'trk_%d' % i, 'name': 'Track1-Mic 1', 'sourceFile': 'Track1-Mic 1.wav', 'muted': True} for i in range(1, 7)],
             'cameras': [{'id': 'cam_1', 'name': 'Cam 1', 'filename': 'CAM_0048.MP4', 'offsetSec': -14}], 'cuts': []}
    with open(os.path.join(dump, 'Untitled Episode.podcast.json'), 'w') as f:
        json.dump(stale, f)
    for k, (s0, dur) in enumerate(TAKES):
        truth['takes'][k]['offsets'] = [c['cam_start_session'] - s0 for c in truth['cams']]   # offsetSec = master time at camera time 0
    return dump, truth

if __name__ == '__main__':
    import sys
    d, t = make_fixture(sys.argv[1] if len(sys.argv) > 1 else '/tmp/ps-multitake')
    print(d); print(json.dumps([x['offsets'] for x in t['takes']]))
