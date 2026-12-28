/* Podcast Studio v6.3 unit tests — responsive playback (windowed stem render + streaming live engine), YouTube master
   default, transcript lines + whole-line edit, caption -> transcript sync, transcript exports, alpha lower-third inserts,
   Adobe Premiere FCP7 XML. Synthetic fixtures only. */
'use strict';
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib.js');
const LM = require('./livemix.js');
const V = require('./v62.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function tone(sr, sec, f, amp) { const n = Math.round(sr * sec); const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = (amp || 0.4) * Math.sin(2 * Math.PI * f * i / sr) * (0.6 + 0.4 * Math.sin(i / sr * 3)); return a; }

// ------------------------------------------------------------------ 1. responsiveness
test('renderMix outRange: a window renders exactly the same samples as the full render (cuts, clips, gains, stereo)', () => {
  const sr = 8000, dur = 12;
  const buffers = { a: [tone(sr, dur, 220)], b: [tone(sr, dur, 330, 0.3), tone(sr, dur, 440, 0.2)] };
  const tracks = [
    { id: 'a', name: 'Mic A', gainDb: 3, muted: false, solo: false, hidden: false, clips: [{ id: 'c1', start: 0, end: 5.2, srcOffset: 0, fadeIn: 0.3, fadeOut: 0.4 }, { id: 'c2', start: 5.2, end: 12, srcOffset: 5.2, fadeIn: 0.25, fadeOut: 0 }] },
    { id: 'b', name: 'Mic B', gainDb: -2, muted: false, solo: false, hidden: false }
  ];
  const cuts = [{ id: 'x', start: 2.0, end: 3.1 }, { id: 'y', start: 8.4, end: 9.0 }];
  const full = L.renderMix(tracks, buffers, { sampleRate: sr, duration: dur, cuts });
  let worst = 0;
  for (const [f0, f1] of [[0, 4000], [4000, 28000], [27999, 31000], [50000, full.left.length]]) {
    const w = L.renderMix(tracks, buffers, { sampleRate: sr, duration: dur, cuts, outRange: [f0, f1], autoGainCache: new Map() });
    assert.strictEqual(w.left.length, Math.min(f1, full.left.length) - f0);
    for (let i = 0; i < w.left.length; i++) { worst = Math.max(worst, Math.abs(w.left[i] - full.left[f0 + i]), Math.abs(w.right[i] - full.right[f0 + i])); }
  }
  assert.ok(worst < 1e-6, 'max diff ' + worst);
});

function mockCtx() {
  const param = v => ({ value: v, setTargetAtTime(x) { this.value = x; } });
  const node = extra => Object.assign({ connect() {}, disconnect() {} }, extra || {});
  const ctx = { currentTime: 0, destination: node(), started: [],
    createGain: () => node({ gain: param(1) }),
    createBiquadFilter: () => node({ type: '', Q: param(1), frequency: param(80) }),
    createDynamicsCompressor: () => node({ knee: param(0), ratio: param(1), attack: param(0), release: param(0), threshold: param(0) }),
    createAnalyser: () => node({ fftSize: 2048, getFloatTimeDomainData(b) { b.fill(0.1); } }),
    createBufferSource: () => node({ playbackRate: param(1), start(t) { ctx.started.push({ t, len: this.buffer.len, id: this.buffer.id }); }, stop() {} })
  };
  return ctx;
}
test('streaming live engine: first chunk is short (fast start), later chunks render ahead of the playhead only; mute/fader = live gain update, no re-render', async () => {
  const ctx = mockCtx();
  const sr = 48000, total = sr * 600;            // a 10-minute episode never renders more than a few seconds up front
  const calls = [];
  const eng = LM.createStreaming(ctx, { trackIds: ['a', 'b', 'mix'], sampleRate: sr, totalFrames: total, stemSig: 'S1', firstSec: 1, chunkSec: 3, leadSec: 4,
    render: (f0, f1) => { calls.push([f0, f1]); return ['a', 'b', 'mix'].map(id => ({ id, buffer: { id, len: f1 - f0 } })); } });
  const eff = [{ id: 'a', gainDb: 0, muted: false, solo: false, hidden: false }, { id: 'b', gainDb: 0, muted: false, solo: false, hidden: false }, { id: 'mix', isMainMix: true, gainDb: 0, muted: true, solo: false, hidden: false }];
  eng.update(eff, { masterMode: 'lufs', truePeakCeilingDb: -1, highPass80: true, makeupDb: 0 }, 0);
  const t0 = eng.start(30, 1, () => {});
  assert.ok(Math.abs(t0 - 0.035) < 1e-9);
  assert.strictEqual(calls[0][0], 30 * sr); assert.strictEqual(calls[0][1] - calls[0][0], sr, 'first chunk = 1 s');
  const ahead = calls[calls.length - 1][1] - 30 * sr;
  assert.ok(ahead <= 7 * sr && ahead >= 4 * sr, 'scheduled ' + ahead / sr + ' s ahead');
  assert.ok(calls.slice(1).every(c => c[1] - c[0] === 3 * sr), '3 s chunks after the first');
  const nCalls = calls.length;
  const s0 = eng.snapshot();
  assert.strictEqual(s0.tracks.mix.target, 0); assert.strictEqual(s0.tracks.a.target, 1);
  eff[0].muted = true; eff[1].gainDb = 6;
  eng.update(eff, { masterMode: 'lufs', truePeakCeilingDb: -1, highPass80: true, makeupDb: 0 }, 0);
  const s1 = eng.snapshot();
  assert.strictEqual(s1.tracks.a.target, 0); assert.ok(Math.abs(s1.tracks.b.target - 1.9953) < 1e-3);
  assert.strictEqual(calls.length, nCalls, 'mute/fader never re-renders audio');
  assert.strictEqual(s1.id, s0.id); assert.ok(s1.streaming && s1.chunks === nCalls);
  // time passes -> the pump keeps ~4 s lead, never the whole episode
  ctx.currentTime = 10;
  await new Promise(r => setTimeout(r, 400));
  const last = calls[calls.length - 1][1];
  assert.ok(last > 40 * sr && last <= (30 + 10 + 7) * sr, 'rendered up to ' + last / sr);
  eng.stop();
  const n = calls.length; ctx.currentTime = 40; await new Promise(r => setTimeout(r, 300));
  assert.strictEqual(calls.length, n, 'stopped engine renders nothing');
});

// ------------------------------------------------------------------ 3. master default
test('Master default = YouTube -14 LUFS target with the clean -1.0 dBTP limiter; old projects keep their own mode', () => {
  const d = L.defaultMastering();
  assert.deepStrictEqual([d.masterMode, d.targetLufs, d.truePeakCeilingDb, d.highPass80], ['lufs', -14, -1.0, true]);
  const back = L.deserializeProject(L.serializeProject({ title: 'x', cuts: [], tracks: [] }));
  assert.strictEqual(back.mastering.masterMode, 'lufs'); assert.strictEqual(back.mastering.targetLufs, -14);
  const keep = L.deserializeProject(L.serializeProject({ title: 'x', cuts: [], tracks: [], mastering: { masterMode: 'limiter', makeupDb: 2, truePeakCeilingDb: -1, highPass80: true } }));
  assert.strictEqual(keep.mastering.masterMode, 'limiter');
  assert.ok(/YouTube/.test(L.BUILTIN_PRESETS[0].name) && L.BUILTIN_PRESETS[0].mastering.masterMode === 'lufs');
});

// ------------------------------------------------------------------ 6-8. transcript
function words() {
  const txt = 'Welkom bij de show vandaag praten we over kabels en microfoons en waarom goede kabels belangrijk zijn voor je geluid'.split(' ');
  let t = 0.5; return txt.map((w, i) => { const o = { id: 'w' + i, text: w, start: +t.toFixed(2), end: +(t + 0.3).toFixed(2) }; t += (i === 8 ? 1.4 : 0.4); return o; });
}
test('clusterTranscriptLines: caption-length lines, split on pauses and speaker changes, every word exactly once', () => {
  const w = words();
  const names = w.map((x, i) => i < 12 ? 'Anna' : 'Bram');
  const lines = L.clusterTranscriptLines(w, names, {});
  const cover = [];
  for (const l of lines) for (let i = l.from; i <= l.to; i++) cover.push(i);
  assert.deepStrictEqual(cover, w.map((_, i) => i));
  assert.ok(lines.every(l => l.to - l.from + 1 <= 8), 'max 8 words a line');
  assert.ok(lines.some(l => l.from === 9), 'new line after the 1.4 s pause');
  assert.ok(lines.some(l => l.from === 12), 'new line on the speaker change');
  assert.ok(lines.every(l => names[l.from] === names[l.to]));
});
test('replaceWordRun: same word count edits in place (ids + times kept); other counts redistribute over the replaced slots', () => {
  const w = words();
  const r1 = L.replaceWordRun(w, [4, 5, 6], 'Vandaag hebben wij');
  assert.ok(r1.changed && r1.inPlace);
  assert.deepStrictEqual(r1.words.slice(4, 7).map(x => [x.id, x.text, x.start]), [['w4', 'Vandaag', w[4].start], ['w5', 'hebben', w[5].start], ['w6', 'wij', w[6].start]]);
  const r2 = L.replaceWordRun(w, [4, 5, 6], 'Vandaag');
  assert.strictEqual(r2.words.length, w.length - 2);
  assert.strictEqual(r2.words[4].start, w[4].start); assert.ok(Math.abs(r2.words[4].end - w[6].end) < 0.02);
  const r3 = L.replaceWordRun(w, [4, 5], 'Vandaag gaan we het hebben');
  assert.strictEqual(r3.words.length, w.length + 3);
  const nw = r3.words.slice(4, 9);
  assert.ok(nw.every((x, i) => x.start >= w[4].start - 1e-9 && x.end <= w[5].end + 1e-9 && (i === 0 || x.start >= nw[i - 1].end - 1e-9)), 'new words inside the old slots, in order');
  assert.strictEqual(r3.words[9].id, 'w6', 'words after the line are untouched');
  assert.strictEqual(L.replaceWordRun(w, [4], '   ').changed, false, 'empty text is not a deletion');
});
test('cueWordIndices: caption cue -> transcript words by ids, else by output time (after cuts)', () => {
  const w = words();
  assert.deepStrictEqual(L.cueWordIndices(w, { words: [{ id: 'w2' }, { id: 'w3' }] }, [], 60), [2, 3]);
  const cuts = [{ id: 'c', start: 1.2, end: 2.0 }];
  const seg = L.computeKeptSegments(60, cuts).segments;
  const a = L.mapSourceToOutput(w[6].start, seg), b = L.mapSourceToOutput(w[7].end, seg);
  assert.deepStrictEqual(L.cueWordIndices(w, { start: a, end: b }, cuts, 60), [6, 7]);
});
test('transcript exports: readable .txt (speakers, timestamps, cut words left out), plain .txt, word .json on the edited timeline', () => {
  const w = words();
  const names = w.map((x, i) => i < 12 ? 'Anna' : 'Bram');
  const cuts = [{ id: 'c', start: w[2].start - 0.01, end: w[3].end + 0.01 }];
  const txt = L.exportTranscriptText(w, { names, cuts, duration: 60, speakers: true, timestamps: true, title: 'Ep 1' });
  assert.ok(/\[00:00\] Anna: Welkom bij vandaag/.test(txt), txt);
  assert.ok(/Bram: /.test(txt) && !/\bde show\b/.test(txt));
  const plain = L.exportTranscriptText(w, { names, cuts, duration: 60 });
  assert.ok(!/Anna:|\[/.test(plain) && /Welkom bij vandaag/.test(plain));
  const js = JSON.parse(L.exportTranscriptJson(w, { names, cuts, duration: 60, title: 'Ep 1' }));
  assert.strictEqual(js.words.length, w.length - 2);
  const cutLen = cuts[0].end - cuts[0].start;
  assert.ok(Math.abs(js.words[2].start - (w[4].start - cutLen)) < 0.01 && js.words[2].srcStart === w[4].start);
});

// ------------------------------------------------------------------ 11. alpha lower thirds
test('lower third inserts: "overlay" layout (transparent, full frame), alpha flag survives sanitize + helper overlay plan', () => {
  assert.ok(V.INSERT_LAYOUTS.overlay && /lower third/i.test(V.INSERT_LAYOUTS.overlay));
  const ins = V.sanitizeInsert({ id: 'ins_1', name: 'LT', kind: 'video', filename: 'LT Anna.mov', start: 4, duration: 6, layout: 'overlay', alpha: true, lowerThird: true, fade: 'cut' });
  assert.deepStrictEqual([ins.layout, ins.alpha, ins.lowerThird], ['overlay', true, true]);
  assert.deepStrictEqual(V.insertRect('overlay', 1920, 1080), { x: 0, y: 0, w: 1920, h: 1080 });
  assert.strictEqual(V.sanitizeInsert({ id: 'i2', kind: 'image', filename: 'a.jpg', layout: 'full' }).alpha, false);
});

// ------------------------------------------------------------------ 13. Premiere
function fixture() {
  return {
    title: 'Premiere & Friends', duration: 60, sampleRate: 48000, visual: { resolution: 1080, multicamFps: 24 }, cuts: [{ id: 'k', start: 20, end: 22 }],
    cameras: [
      { id: 'cam_1', name: 'Cam 1', filename: 'CAM_A.MP4', duration: 120, offsetSec: -12.5, width: 1920, height: 1080, srcRate: { num: 25, den: 1 } },
      { id: 'cam_2', name: 'Cam 2', filename: 'CAM B.MP4', duration: 120, offsetSec: -20.24, width: 1920, height: 1080, srcRate: { num: 25, den: 1 } }
    ],
    cameraCuts: [{ id: 'a', start: 0, camId: 'cam_1' }, { id: 'b', start: 11.3, camId: 'cam_2' }, { id: 'c', start: 33.3, camId: 'cam_1' }],
    tracks: [
      { id: 't1', name: 'Mic A', hidden: false, muted: false, sourceFile: 'Mic A.wav', sourceChannel1Based: 1, channelCount: 1, sourceDuration: 60, gainDb: 6, regions: [] },
      { id: 't2', name: 'Stereo', hidden: false, muted: false, sourceFile: 'Stereo & Co.wav', sourceChannel1Based: 1, channelCount: 2, sourceDuration: 60, regions: [] }
    ],
    transcript: { language: 'nl', words: [] },
    customCues: [{ id: 'q1', start: 1, end: 3, text: 'Hallo & welkom' }, { id: 'q2', start: 30, end: 32, text: 'Tweede <zin>' }]
  };
}
test('Premiere FCP7 XML: well-formed xmeml v5, camera-rate sequence, switched program on V1 + disabled angle tracks, picture-only cameras, mic audio, file://localhost paths, captions as markers + .srt from 0', () => {
  const mediaPaths = { cam_1: '/Volumes/T7/shoot/CAM_A.MP4', cam_2: '/Volumes/T7/shoot/CAM B.MP4', 'audio:Mic A.wav': '/Volumes/T7/shoot/Mic A.wav' };
  const report = {};
  const xml = L.exportPremiereXml(fixture(), { mediaPaths, cuts: fixture().cuts, fps: 'auto', includeCameraStack: true, report });
  const tmp = path.join(os.tmpdir(), 'ps63-premiere-' + process.pid + '.xml');
  fs.writeFileSync(tmp, xml);
  const py = String.raw`
import sys, xml.etree.ElementTree as ET, json
r = ET.parse(sys.argv[1]).getroot()
seq = r.find('sequence')
v = seq.find('media/video'); a = seq.find('media/audio')
vt = v.findall('track'); at = a.findall('track')
clips = lambda t: t.findall('clipitem')
out = {
  'root': r.tag, 'ver': r.get('version'), 'tb': seq.findtext('rate/timebase'), 'ntsc': seq.findtext('rate/ntsc'), 'dur': int(seq.findtext('duration')),
  'w': v.findtext('format/samplecharacteristics/width'), 'nv': len(vt), 'na': len(at),
  'v1': [(c.findtext('name'), int(c.findtext('start')), int(c.findtext('end'))) for c in clips(vt[0])],
  'enabled': [t.findtext('enabled') for t in vt],
  'camAudio': sum(1 for t in vt for c in clips(t) if c.find('file/media/audio') is not None),
  'paths': sorted({p.text for p in r.iter('pathurl')}),
  'markers': [m.findtext('name') for m in seq.findall('marker')],
  'achan': [c.findtext('sourcetrack/trackindex') for t in at for c in clips(t)][:4],
}
print(json.dumps(out))`;
  const res = JSON.parse(cp.execFileSync('python3', ['-c', py, tmp]).toString());
  fs.unlinkSync(tmp);
  assert.deepStrictEqual([res.root, res.ver, res.tb, res.ntsc], ['xmeml', '5', '25', 'FALSE']);
  assert.strictEqual(res.dur, 58 * 25, '60 s minus the 2 s cut at 25 fps');
  assert.strictEqual(res.w, '1920');
  assert.strictEqual(res.nv, 3, 'V1 program + 2 angle tracks'); assert.deepStrictEqual(res.enabled, ['TRUE', 'FALSE', 'FALSE']);
  assert.ok(res.v1.length >= 3 && res.v1[0][1] === 0 && res.v1[res.v1.length - 1][2] === res.dur, JSON.stringify(res.v1));
  for (let i = 1; i < res.v1.length; i++) assert.strictEqual(res.v1[i][1], res.v1[i - 1][2], 'gapless V1');
  assert.strictEqual(res.camAudio, 0, 'cameras are picture-only (no scratch audio)');
  assert.ok(res.paths.includes('file://localhost/Volumes/T7/shoot/CAM%20B.MP4') && res.paths.includes('file://localhost/Volumes/T7/shoot/Mic%20A.wav'), res.paths.join(' '));
  assert.ok(res.na >= 3, 'mono mic + stereo split L/R'); assert.ok(res.markers.some(m => /Hallo & welkom/.test(m)));
  const srt = L.exportPremiereSrt(fixture(), { cuts: fixture().cuts, fps: 'auto' });
  assert.strictEqual(srt.cueCount, 2); assert.ok(/^1\r?\n00:00:01,000 --> 00:00:03,000/.test(srt.srt), srt.srt.slice(0, 60));
  assert.ok(/00:00:30,000 --> 00:00:32,000/.test(srt.srt), 'caption cues are already on the edited timeline');
});

(async () => {
  console.log('Running Podcast Studio v6.3 unit tests...');
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + '\n    ' + (e && e.stack || e)); }
  }
  if (failed) { console.log(failed + ' of ' + tests.length + ' v6.3 tests FAILED'); process.exit(1); }
  console.log('All ' + passed + ' v6.3 unit tests passed!');
})();
