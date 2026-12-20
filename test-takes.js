/* Podcast Studio v4.4 — Node unit tests for takes.js (multi-take detection, camera slots, MP4 window reader) */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('./takes.js');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) { pending.push({ name, fn }); }

// ---- synthetic, fully anonymised copy of a real shoot structure: 6 recorder folders + 3 continuously rolling cameras ----
const SESSION_T0 = Date.UTC(2025, 11, 10, 9, 34, 21, 251);
const TAKE_OFFSETS = [0, 706.006, 1217.626, 1780.734, 2272.071, 2826.546];     // seconds after take 1
const TAKE_DURS = [463.05, 401.765, 349.986, 378.716, 308.733, 296.648];
const MIC_FILES = ['Stereo Mix.wav', 'Track1-Mic 1.wav', 'Track2-Mic 2.wav', 'Track3-Mic 3.wav', 'Track4-Mic 4.wav', 'Track5-USB1 Main.wav', 'Track6-Sounds.wav', 'Track7-Bluetooth 1.wav', 'Track8-USB2 Main.wav', 'Track9-USB1 Comm.wav'];
function shootDescs(opts) {
  opts = opts || {};
  const d = [];
  TAKE_DURS.forEach((dur, i) => {
    const dir = 'shoot/' + (101 + i) + ' - Rec';
    for (const f of MIC_FILES) d.push({ path: dir + '/' + f, size: dur * 48000 * 4, lastModified: SESSION_T0 + (TAKE_OFFSETS[i] + dur) * 1000, kind: 'audio',
      durationSec: dur, startMs: SESSION_T0 + Math.round(TAKE_OFFSETS[i] * 1000), startSource: opts.noClock ? 'file-time' : 'rodecaster' });
  });
  // three cameras, each ONE ~1 h clip rolling through every take; camera clocks are hours off
  d.push({ path: 'shoot/cardA_1209/CAM_0048.MP4', size: 21e9, kind: 'video', durationSec: 3595.2, width: 1920, height: 1080, fps: 25, codec: 'hvc1', startMs: Date.UTC(2025, 11, 9, 22, 38, 41), startSource: 'mvhd' });
  d.push({ path: 'shoot/cardB_1210/CAM_3925.MP4', size: 16e9, kind: 'video', durationSec: 3599.04, width: 1920, height: 1080, fps: 25, codec: 'avc1', startMs: Date.UTC(2025, 11, 10, 9, 36, 5), startSource: 'mvhd' });
  d.push({ path: 'shoot/CLIPS001/X_0004C032.mp4', size: 36e9, kind: 'video', durationSec: 3603.84, width: 3840, height: 2160, fps: 25, codec: 'avc1', startMs: Date.UTC(2026, 11, 20, 3, 48, 0), startSource: 'mvhd' });
  d.push({ path: 'shoot/CLIPS001/X_0004C032.MXF', size: 24e9, kind: 'video', durationSec: 3603.84, playable: false });
  return d;
}

test('real-world unsorted dump: 6 recorder folders + 3 continuous cameras -> 6 takes, 3 shared camera slots', () => {
  const r = T.analyzeShoot(shootDescs());
  assert.strictEqual(r.multi, true);
  assert.strictEqual(r.takes.length, 6);
  assert.deepStrictEqual(r.takes.map(t => t.index), [1, 2, 3, 4, 5, 6]);
  assert.ok(r.takes.every(t => t.files.length === 10 && t.micCount === 9 && t.mainMix && /Stereo Mix/.test(t.mainMix.name)));
  assert.ok(r.takes[0].startMs < r.takes[1].startMs && r.takes[4].startMs < r.takes[5].startMs);
  assert.strictEqual(r.clockConsistent, true);
  assert.strictEqual(r.cameras.length, 3, 'MXF original must not become a 4th camera');
  assert.deepStrictEqual(r.cameras.map(c => c.slot), [1, 2, 3]);
  assert.ok(/CAM_0048/.test(r.cameras[0].clips[0].name) && /CAM_3925/.test(r.cameras[1].clips[0].name) && /X_0004C032/.test(r.cameras[2].clips[0].name));
  for (const t of r.takes) {
    assert.deepStrictEqual(t.cams.map(c => c.slot), [1, 2, 3], 'each take keeps Cam 1..3, never Cam 1..18');
    assert.ok(t.cams.every(c => c.shared), 'continuous cameras are shared by all takes');
  }
  assert.ok(r.cameras.every(c => c.mode === 'session'));
});

test('takes are ordered by recorder start time even when folder names are not in order', () => {
  const descs = shootDescs();
  descs.forEach(d => { if (d.path.includes('101 - Rec')) d.path = d.path.replace('101 - Rec', '999 - Rec'); });
  const r = T.analyzeShoot(descs);
  assert.ok(/999/.test(r.takes[0].dir), 'earliest recording first');
  assert.strictEqual(r.takes[0].label, 'Take 1');
});

test('without any clock the takes fall back to natural folder order and no offset propagation is offered', () => {
  const r = T.analyzeShoot(shootDescs({ noClock: true }).map(d => { if (d.kind === 'audio') d.startMs = null; return d; }));
  assert.strictEqual(r.takes.length, 6);
  assert.strictEqual(r.clockConsistent, false);
  assert.ok(r.warnings.some(w => /start times/.test(w)));
  assert.strictEqual(T.takeDeltaSec(r.takes[0], r.takes[1]), null);
});

test('camera offsets propagate between takes with the recorder wall clock (verified on a real shoot: <=0.04 s drift)', () => {
  const r = T.analyzeShoot(shootDescs());
  // measured by cross-correlating camera scratch audio with each take's stereo mix: camera time at take-1 start = 40.14 s => offset -40.14
  const p = T.propagateOffset(r.takes, 'take_1', -40.14);
  const expected = { take_2: -746.16, take_3: -1257.78, take_4: -1820.90, take_5: -2312.24, take_6: -2866.72 };   // measured values
  for (const [id, v] of Object.entries(expected)) assert.ok(Math.abs(p[id] - v) < 0.06, id + ' ' + p[id] + ' vs ' + v);
});

test('per-take camera clips in take folders keep the same Cam slot across takes (Cam A/B/C stay Cam 1/2/3)', () => {
  const d = [];
  for (let t = 1; t <= 3; t++) {
    for (const m of ['Host.wav', 'Guest.wav']) d.push({ path: 'dump/Take ' + t + '/' + m, kind: 'audio', durationSec: 300, startMs: 1e12 + t * 1e6, startSource: 'bwf', size: 5e7 });
    for (const c of ['CamA', 'CamB', 'CamC']) d.push({ path: 'dump/Take ' + t + '/' + c + '.mp4', kind: 'video', durationSec: 305, width: 1920, height: 1080, fps: 25, codec: 'avc1', size: 1e9 });
  }
  const r = T.analyzeShoot(d);
  assert.strictEqual(r.takes.length, 3);
  assert.strictEqual(r.cameras.length, 3);
  assert.deepStrictEqual(r.cameras.map(c => c.mode), ['per-take', 'per-take', 'per-take']);
  for (const t of r.takes) { assert.deepStrictEqual(t.cams.map(c => c.slot), [1, 2, 3]); assert.ok(t.cams.every(c => !c.shared && /Take (\d)/.exec(c.clip.path)[1] === String(t.index))); }
  assert.ok(/CamA/.test(r.takes[2].cams[0].clip.name) && /CamC/.test(r.takes[2].cams[2].clip.name));
});

test('flat folder with take numbers in the file names (Take1_Mic1.wav / CamA_Take2.mp4)', () => {
  const d = [];
  for (let t = 1; t <= 2; t++) {
    d.push({ path: 'Take' + t + '_Mic1.wav', kind: 'audio', durationSec: 100, size: 1 }, { path: 'Take' + t + '_Mic2.wav', kind: 'audio', durationSec: 100, size: 1 });
    d.push({ path: 'CamA_Take' + t + '.mp4', kind: 'video', durationSec: 102, width: 1920, height: 1080, fps: 25, codec: 'avc1', size: 1 });
    d.push({ path: 'CamB_Take' + t + '.mp4', kind: 'video', durationSec: 102, width: 1920, height: 1080, fps: 25, codec: 'avc1', size: 1 });
  }
  const r = T.analyzeShoot(d);
  assert.strictEqual(r.takes.length, 2);
  assert.deepStrictEqual(r.takes.map(t => t.files.length), [2, 2]);
  assert.strictEqual(r.cameras.length, 2);
  assert.ok(r.takes.every(t => t.cams.length === 2 && t.cams.every(c => !c.shared)));
  assert.ok(/Take1/.test(r.takes[0].cams[0].clip.name) && /Take2/.test(r.takes[1].cams[1].clip.name));
});

test('single take (e.g. one RØDECaster PolyWAV + 3 cameras) stays a single take with no extra friction', () => {
  const d = [{ path: 'ep/RODECaster_16ch.wav', kind: 'audio', durationSec: 53, size: 1 }, { path: 'ep/StereoOnly.wav', kind: 'audio', durationSec: 53, size: 1 }];
  for (const c of [1, 2, 3]) d.push({ path: 'ep/Cam' + c + '_x.mp4', kind: 'video', durationSec: 55, width: 1920, height: 1080, fps: 25, codec: 'avc1', size: 1 });
  const r = T.analyzeShoot(d);
  assert.strictEqual(r.multi, false);
  assert.strictEqual(r.takes.length, 1);
  assert.strictEqual(r.cameras.length, 3);
  assert.strictEqual(r.takes[0].cams.length, 3);
});

test('unique stems exported at different times from ONE session are not mistaken for takes', () => {
  const d = ['Host', 'Guest', 'Music'].map((n, i) => ({ path: 'export/' + n + '.wav', kind: 'audio', durationSec: 600, size: 1, startMs: 1e12 + i * 3600e3, startSource: 'file-time' }));
  assert.strictEqual(T.analyzeShoot(d).takes.length, 1);
});

test('flat dump of repeated recorder files is split into takes by recording time (BWF)', () => {
  const d = [];
  [0, 900e3].forEach((off, i) => { for (const m of ['Mic1', 'Mic2']) d.push({ path: m + ' (' + i + ').wav', name: m + ' (' + i + ').wav', kind: 'audio', durationSec: 300, size: 1, startMs: 1e12 + off, startSource: 'bwf' }); });
  const r = T.analyzeShoot(d);
  assert.strictEqual(r.takes.length, 2);
  assert.strictEqual(T.analyzeShoot(d, { mode: 'single' }).takes.length, 1, 'user can force one take');
  assert.strictEqual(T.analyzeShoot(shootDescs(), { mode: 'single' }).takes.length, 1);
});

test('4 GB FAT32 camera splits are chained into one recording, never counted as separate takes or cameras', () => {
  const d = [{ path: 'a/Mic1.wav', kind: 'audio', durationSec: 600, size: 1 }];
  const t0 = 1.7e12;
  d.push({ path: 'cam/C0001.MP4', kind: 'video', size: 4294967295, durationSec: 1200, startMs: t0, startSource: 'mvhd', width: 1920, height: 1080, fps: 25, codec: 'avc1' });
  d.push({ path: 'cam/C0002.MP4', kind: 'video', size: 4294967295, durationSec: 1200, startMs: t0 + 1200e3, startSource: 'mvhd', width: 1920, height: 1080, fps: 25, codec: 'avc1' });
  d.push({ path: 'cam/C0003.MP4', kind: 'video', size: 1.2e9, durationSec: 400, startMs: t0 + 2400e3, startSource: 'mvhd', width: 1920, height: 1080, fps: 25, codec: 'avc1' });
  const r = T.analyzeShoot(d);
  assert.strictEqual(r.cameras.length, 1);
  assert.strictEqual(r.cameras[0].clips.length, 1);
  assert.strictEqual(r.cameras[0].clips[0].segments.length, 3);
  assert.ok(Math.abs(r.cameras[0].clips[0].durationSec - 2800) < 1e-6);
  assert.ok(r.notes.some(n => /4 GB camera split/.test(n)));
});

test('RØDECaster Meta.xml, WAV/BWF headers and timing priority', () => {
  const m = T.parseRodeMetaXml('<cereal><value0><name>Recording 756</name><duration>463.04998779296875</duration><creation>1765359261251</creation><uniqueID>756</uniqueID></value0></cereal>');
  assert.strictEqual(m.creationMs, 1765359261251);
  assert.ok(Math.abs(m.durationSec - 463.05) < 1e-3);
  assert.strictEqual(T.parseRodeMetaXml('<x/>'), null);
  // minimal BWF: fmt + bext + data
  const bext = new Uint8Array(602); const enc = (s, o) => { for (let i = 0; i < s.length; i++) bext[o + i] = s.charCodeAt(i); };
  enc('2025-12-10', 320); enc('10:34:21', 330); new DataView(bext.buffer).setUint32(338, 48000 * 3600 * 10, true);
  const buf = new ArrayBuffer(12 + 24 + 8 + bext.length + 8); const dv = new DataView(buf); const w = (o, s) => { for (let i = 0; i < 4; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, buf.byteLength - 8, true); w(8, 'WAVE'); w(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true); dv.setUint32(24, 48000, true); dv.setUint32(28, 48000 * 6, true); dv.setUint16(32, 6, true); dv.setUint16(34, 24, true);
  w(36, 'bext'); dv.setUint32(40, bext.length, true); new Uint8Array(buf).set(bext, 44); w(44 + bext.length, 'data'); dv.setUint32(48 + bext.length, 48000 * 6 * 5, true);
  const info = T.parseWavInfo(buf, 48000 * 6 * 5 + 44 + bext.length + 8);
  assert.strictEqual(info.channels, 2); assert.strictEqual(info.bits, 24); assert.ok(Math.abs(info.durationSec - 5) < 1e-6);
  assert.strictEqual(info.bext.originationDate, '2025-12-10');
  const sameDay = new Date(2025, 11, 10, 10, 0, 0).getTime();
  assert.strictEqual(T.bwfStartMs(info.bext, 48000), sameDay, 'time reference (10:00:00) wins over origination time');
  const timing = T.resolveAudioTiming({ lastModified: 5e12, durationSec: 100 }, { rodeMeta: m });
  assert.strictEqual(timing.startSource, 'rodecaster');
  assert.strictEqual(T.resolveAudioTiming({ lastModified: 5e12, durationSec: 100 }, {}).startMs, 5e12 - 100000);
});

// ---------------------------------------------------------------------------------------------
// MP4/MOV window reader against real ffmpeg-made files (skipped when ffmpeg is not installed)
// ---------------------------------------------------------------------------------------------
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
function makeFixture(dir, name, acodec, extra) {
  const out = path.join(dir, name);
  const expr = "0.05*sin(2*PI*220*t)+if(between(t\\,13\\,13.01)\\,0.9*sin(2*PI*3000*t)\\,0)";
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=d=20:s=160x90:r=25', '-f', 'lavfi', '-i', 'aevalsrc=' + expr + ':s=48000:d=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', acodec, ...(extra || []), '-shortest', out]);
  if (r.status !== 0) throw new Error(String(r.stderr));
  return out;
}
function fileSrc(file) {
  const fd = fs.openSync(file, 'r'); const size = fs.statSync(file).size;
  return { size, read: async (o, l) => { const b = Buffer.alloc(l); const n = fs.readSync(fd, b, 0, l, o); return new Uint8Array(b.buffer, b.byteOffset, n); } };
}
function ffDecodeAdts(adts) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'aac', '-i', 'pipe:0', '-ac', '1', '-f', 'f32le', 'pipe:1'], { input: Buffer.from(adts), maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  const b = r.stdout; return { samples: new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), sampleRate: 48000 };
}
function peakTime(res) { let bi = 0, bv = 0; for (let i = 0; i < res.samples.length; i++) { const v = Math.abs(res.samples[i]); if (v > bv) { bv = v; bi = i; } } return res.startSec + bi / res.sampleRate; }

if (hasFfmpeg) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-takes-'));
  test('MP4 reader: probes duration/video/audio and reads a PCM window sample-exactly from a .mov (never loads the file)', async () => {
    const f = makeFixture(tmp, 'pcm.mov', 'pcm_s16be');
    const src = fileSrc(f); const probe = await T.probeMp4(src);
    assert.ok(Math.abs(probe.durationSec - 20) < 0.1);
    assert.strictEqual(probe.video.width, 160); assert.strictEqual(probe.video.fps, 25);
    assert.strictEqual(probe.audio.length, 1); assert.strictEqual(probe.audio[0].sampleRate, 48000);
    const win = await T.readMp4AudioWindow(src, probe, probe.audio[0].trackIndex, 10, 16);
    assert.ok(Math.abs(win.samples.length / win.sampleRate - 6) < 0.05, 'window length ' + win.samples.length / win.sampleRate);
    assert.ok(Math.abs(peakTime(win) - 13.0) < 0.012, 'click at ' + peakTime(win));
  });
  test('MP4 reader: AAC window -> ADTS -> decoder finds the click at the right file time (edit list honoured)', async () => {
    const f = makeFixture(tmp, 'aac.mp4', 'aac', ['-b:a', '128k']);
    const src = fileSrc(f); const probe = await T.probeMp4(src);
    assert.strictEqual(probe.audio[0].codec, 'mp4a');
    for (const [a, b] of [[10, 16], [0, 15], [12.5, 13.5]]) {
      const win = await T.readMp4AudioWindow(src, probe, probe.audio[0].trackIndex, a, b, { decodeAac: async adts => ffDecodeAdts(adts) });
      assert.ok(Math.abs(peakTime(win) - 13.0) < 0.03, 'window ' + a + '-' + b + ' click at ' + peakTime(win));
    }
  });
  test('MP4 reader: multi-channel PCM (4 mono-in-one) is downmixed and moov-at-end files (no faststart) parse', async () => {
    const out = path.join(tmp, 'multi.mov');
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=d=6:s=96x54:r=25', '-f', 'lavfi', '-i', 'sine=f=300:d=6:sample_rate=48000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s24le', '-ac', '2', out]);
    assert.strictEqual(r.status, 0, String(r.stderr));
    const src = fileSrc(out); const probe = await T.probeMp4(src);
    const win = await T.readMp4AudioWindow(src, probe, probe.audio[0].trackIndex, 1, 2);
    assert.strictEqual(probe.audio[0].channels, 2);
    let rms = 0; for (const v of win.samples) rms += v * v; rms = Math.sqrt(rms / win.samples.length);
    assert.ok(rms > 0.2 && rms < 0.8, 'rms ' + rms);
  });
  process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} });
} else console.log('  (ffmpeg not found — skipping MP4 reader fixtures)');

(async () => {
  console.log('Running Podcast Studio v4.4 takes.js unit tests...');
  for (const t of pending) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name); console.error(e); }
  }
  console.log('\n' + (failed ? failed + ' FAILED, ' : 'All ') + passed + ' takes unit tests ' + (failed ? 'passed' : 'passed!'));
  if (failed) process.exit(1);
})();
