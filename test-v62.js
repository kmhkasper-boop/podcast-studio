#!/usr/bin/env node
'use strict';
// Podcast Studio v6.2 unit tests: take trim, sample-rate conform, auto-switch accuracy + max hold,
// project media manifest (both load orders), serialize round-trip, helper overlay plan.
const assert = require('assert');
const L = require('./lib.js');
const V = require('./v62.js');

let passed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

console.log('Running Podcast Studio v6.2 unit tests...');

// ---------------------------------------------------------------- 1. sample rate
function tone(sr, sec, f) { const n = Math.round(sr * sec); const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = 0.5 * Math.sin(2 * Math.PI * f * i / sr); return a; }
function zeroCrossFreq(ch, sr) { let z = 0; for (let i = 1; i < ch.length; i++) if (ch[i - 1] < 0 && ch[i] >= 0) z++; return z / (ch.length / sr); }

test('MP4 audio decoded at 44.1 kHz is conformed to a 48 kHz session: same duration, same pitch, speed 1.000', async () => {
  const src = { channels: [tone(44100, 4, 1000)], sampleRate: 44100, duration: 4 };
  // the v6.1 bug: 44.1k samples played in a 48k session
  assert.ok(Math.abs(V.playbackSpeedFactor(44100, 48000) - 1.088) < 0.001, 'unconformed audio plays 8.8% fast');
  const out = await V.conformDecodedToRate(src, 48000);
  assert.strictEqual(out.sampleRate, 48000);
  assert.strictEqual(out.resampledFrom, 44100);
  assert.ok(Math.abs(out.channels[0].length - 192000) <= 2, 'frames ' + out.channels[0].length);
  assert.ok(Math.abs(out.duration - 4) < 0.001);
  const f = zeroCrossFreq(out.channels[0], 48000);
  assert.ok(Math.abs(f - 1000) < 2, 'pitch preserved: ' + f);
  assert.strictEqual(V.playbackSpeedFactor(out.sampleRate, 48000), 1);
});

test('48 kHz audio into a 44.1 kHz session is conformed the other way (duration + pitch kept)', async () => {
  const src = { channels: [tone(48000, 3, 440), tone(48000, 3, 440)], sampleRate: 48000, duration: 3 };
  const out = await V.conformDecodedToRate(src, 44100);
  assert.strictEqual(out.channels.length, 2);
  assert.ok(Math.abs(out.channels[1].length - 132300) <= 2);
  assert.ok(Math.abs(zeroCrossFreq(out.channels[0], 44100) - 440) < 2);
  const same = await V.conformDecodedToRate(src, 48000);
  assert.strictEqual(same.channels[0], src.channels[0], 'matching rate is untouched');
});

// ---------------------------------------------------------------- 2. take trim
test('Take trim becomes head/tail cuts, merges with ripple cuts, clamps and reports the trimmed length', () => {
  assert.deepStrictEqual(V.clampTakeTrim(-3, 999, 100), { in: 0, out: 100 });
  const t = V.clampTakeTrim(20, 20.1, 100);
  assert.ok(t.out - t.in >= V.MIN_TAKE_LEN - 1e-9, 'minimum take length');
  assert.ok(!V.isTrimmed(0, 100, 100));
  assert.ok(V.isTrimmed(4.5, 100, 100));
  const cuts = V.effectiveCuts([{ id: 'c1', start: 3, end: 6 }, { id: 'c2', start: 50, end: 52 }], 100, 4.5, 90);
  // 0-4.5 trim + 3-6 cut merge into 0-6; tail 90-100
  assert.ok(cuts.some(c => c.start === 0 && Math.abs(c.end - 6) < 1e-9), JSON.stringify(cuts));
  assert.ok(cuts.some(c => Math.abs(c.start - 90) < 1e-9 && c.end === 100));
  const len = V.trimmedDuration([{ start: 50, end: 52 }], 100, 4.5, 90);
  assert.ok(Math.abs(len - (85.5 - 2)) < 1e-6, 'len ' + len);
  // renderMix honours the trim exactly
  const sr = 8000; const sig = new Float32Array(sr * 10).fill(0.1);
  const mix = L.renderMix([{ id: 't1', gainDb: 0, muted: false, hidden: false, regions: [] }], { t1: [sig] }, { sampleRate: sr, duration: 10, cuts: V.effectiveCuts([], 10, 1.25, 8.5) });
  assert.ok(Math.abs(mix.duration - 7.25) < 0.01, 'mix duration ' + mix.duration);
  assert.ok(Math.abs(mix.segments[0].sourceStart - 1.25) < 1e-6, 'export starts at Take In');
});

test('Timecode parse/format round-trip (mm:ss.ss, h:mm:ss, plain seconds, comma decimals)', () => {
  assert.strictEqual(V.parseTimecode('01:12.50'), 72.5);
  assert.strictEqual(V.parseTimecode('1:00:02'), 3602);
  assert.strictEqual(V.parseTimecode('12,25'), 12.25);
  assert.ok(!isFinite(V.parseTimecode('abc')));
  assert.strictEqual(V.fmtTc(72.5), '01:12.50');
});

// ---------------------------------------------------------------- 3. auto-switch
function speechLike(sr, sec, amp, from, to, f) {
  const n = Math.round(sr * sec); const a = new Float32Array(n);
  let seed = 7;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const t = i / sr;
    let v = 0.002 * ((seed / 0x7fffffff) * 2 - 1); // noise floor
    if (t >= from && t < to) v += amp * Math.sin(2 * Math.PI * f * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t));
    a[i] = v;
  }
  return a;
}
function addInto(a, b) { for (let i = 0; i < a.length; i++) a[i] += b[i]; return a; }

test('Auto-switch picks the person who speaks, not the hot mic that only carries bleed; Main Mix never competes', () => {
  const sr = 8000, dur = 24;
  // Anna (quiet mic): speaks 0-12 s at 0.05. Bram (hot mic): speaks 12-24 s at 0.5.
  const anna = addInto(speechLike(sr, dur, 0.05, 0, 12, 210), speechLike(sr, dur, 0.008, 12, 24, 160));
  // Bram's hot mic picks up Anna at 0.06 — LOUDER in raw dB than Anna's own mic (0.05)
  const bram = addInto(speechLike(sr, dur, 0.5, 12, 24, 160), speechLike(sr, dur, 0.06, 0, 12, 210));
  const mix = new Float32Array(sr * dur); for (let i = 0; i < mix.length; i++) mix[i] = 2 * (anna[i] + bram[i]);
  const tracks = [
    { id: 'tA', name: 'Mic 1 Anna', hidden: false, muted: false, gainDb: 0, regions: [] },
    { id: 'tB', name: 'Mic 2 Bram', hidden: false, muted: false, gainDb: 0, regions: [] },
    { id: 'tM', name: 'Main Mix', hidden: false, muted: false, gainDb: 0, regions: [] }
  ];
  const cuts = L.autoSwitchFromMics(tracks, { tA: [anna], tB: [bram], tM: [mix] }, { sampleRate: sr, duration: dur }, {
    micToCam: { tA: 'cam1', tB: 'cam2', tM: 'cam3' }, wideCamId: 'cam3', minHoldSec: 2, overlapSec: 1, camIds: ['cam1', 'cam2', 'cam3']
  });
  const camAt = t => { let c = null; for (const k of cuts) if (k.start <= t + 1e-9) c = k.camId; return c; };
  for (const t of [2, 5, 8, 10.5]) assert.strictEqual(camAt(t), 'cam1', 'Anna speaks at ' + t + 's → cam1, got ' + camAt(t) + ' ' + JSON.stringify(cuts));
  for (const t of [15, 19, 23]) assert.strictEqual(camAt(t), 'cam2', 'Bram speaks at ' + t + 's → cam2');
  assert.ok(!cuts.some(c => c.camId === 'cam3' && c.start > 1 && c.start < 11), 'Main Mix / wide never wins during clean single-speaker talk');
});

test('Muted, hidden and unassigned tracks never steer the switcher', () => {
  const sr = 8000, dur = 12;
  const a = speechLike(sr, dur, 0.2, 0, 12, 200);
  const loud = speechLike(sr, dur, 0.9, 0, 12, 300);
  const tracks = [
    { id: 'tA', name: 'Mic A', hidden: false, muted: false, gainDb: 0, regions: [] },
    { id: 'tX', name: 'Mic X', hidden: false, muted: true, gainDb: 0, regions: [] },
    { id: 'tU', name: 'Music', hidden: false, muted: false, gainDb: 0, regions: [] }
  ];
  const cuts = L.autoSwitchFromMics(tracks, { tA: [a], tX: [loud], tU: [loud] }, { sampleRate: sr, duration: dur }, {
    micToCam: { tA: 'cam1', tX: 'cam2', tU: '' }, wideCamId: 'cam3', minHoldSec: 2, camIds: ['cam1', 'cam2', 'cam3']
  });
  assert.ok(cuts.length >= 1);
  assert.ok(cuts.every(c => c.camId !== 'cam2'), 'muted mic never wins: ' + JSON.stringify(cuts));
});

test('Max Hold forces a change: no shot is longer than maxHold (+0.5 s), min hold still respected; Off keeps one long shot', () => {
  const sr = 8000, dur = 40;
  const a = speechLike(sr, dur, 0.2, 0, 40, 200);
  const b = speechLike(sr, dur, 0.0, 0, 0, 200);
  const tracks = [{ id: 'tA', name: 'Mic A', hidden: false, muted: false, gainDb: 0, regions: [] }, { id: 'tB', name: 'Mic B', hidden: false, muted: false, gainDb: 0, regions: [] }];
  const base = { micToCam: { tA: 'cam1', tB: 'cam2' }, wideCamId: 'cam3', minHoldSec: 2, camIds: ['cam1', 'cam2', 'cam3'] };
  const off = L.autoSwitchFromMics(tracks, { tA: [a], tB: [b] }, { sampleRate: sr, duration: dur }, base);
  assert.strictEqual(off.length, 1, 'one speaker, no max hold → one shot: ' + JSON.stringify(off));
  const cuts = L.autoSwitchFromMics(tracks, { tA: [a], tB: [b] }, { sampleRate: sr, duration: dur }, Object.assign({ maxHoldSec: 7 }, base));
  const st = cuts.map(c => c.start).concat([dur]);
  const lens = []; for (let i = 0; i < cuts.length; i++) lens.push(st[i + 1] - st[i]);
  assert.ok(cuts.length >= 5, 'expected ~6 shots, got ' + cuts.length);
  assert.ok(Math.max(...lens) <= 7.5, 'longest shot ' + Math.max(...lens));
  assert.ok(Math.min(...lens.slice(0, -1)) >= 2 - 1e-6, 'min hold kept');
  for (let i = 1; i < cuts.length; i++) assert.notStrictEqual(cuts[i].camId, cuts[i - 1].camId, 'every forced cut changes the camera');
  assert.ok(cuts.some(c => c.camId === 'cam3'), 'forced change goes to the wide when the other mic is silent');
});

// ---------------------------------------------------------------- 4. save / load
const fakeFile = (name, size, rel) => ({ name, size, webkitRelativePath: rel || '' });
function sampleProjectState() {
  return {
    title: 'Ep 12', cuts: [{ id: 'c1', start: 30, end: 32.5 }],
    tracks: [
      { id: 'trk_1', name: 'Mic 1 Anna', sourceFile: 'Anna.wav', sourceSize: 1000, relativePath: 'Shoot/Audio/Anna.wav', sourceDuration: 600, gainDb: 2, color: '#f00' },
      { id: 'trk_2', name: 'Mic 2 Bram', sourceFile: 'Bram.wav', sourceSize: 1200, relativePath: 'Shoot/Audio/Bram.wav', sourceDuration: 600, gainDb: -1.5, color: '#0f0' },
      { id: 'trk_x', name: 'Jingle', sourceFile: 'clip.mp4', sourceSize: 5000, relativePath: 'Shoot/Extra/clip.mp4', isExtra: true, offsetSec: 12.5, color: '#00f' }
    ],
    cameras: [
      { id: 'cam_1', name: 'Cam A', filename: 'A001.mov', size: 9000, relativePath: 'Shoot/Video/A001.mov', offsetSec: 1.25, linkedAudioTrackId: 'trk_1', grade: { exposure: 0.2 } },
      { id: 'cam_2', name: 'Cam B', filename: 'B001.mp4', size: 8000, relativePath: 'Shoot/Video/B001.mp4', offsetSec: -0.5 }
    ],
    autoSwitch: { enabled: true, minHoldSec: 2.5, maxHoldSec: 9, wideCamId: 'cam_2' },
    takeTrimIn: 4.5, takeTrimOut: 590,
    speakerPhotos: [{ id: 'ph_1', name: 'Anna', trackId: 'trk_1', dataUrl: 'data:image/jpeg;base64,AAAA' }],
    photoCuts: [{ start: 0, photoId: 'ph_1' }],
    mediaInserts: [
      { id: 'ins_1', kind: 'video', name: 'Broll', filename: 'broll.mp4', size: 4000, relativePath: 'Shoot/Broll/broll.mp4', start: 40, duration: 6, layout: 'pip-br', fade: 'smooth', srcIn: 1, srcDuration: 20 },
      { id: 'ins_2', kind: 'image', name: 'Logo shot', start: 80, duration: 4, layout: 'full', fade: 'cut', dataUrl: 'data:image/jpeg;base64,BBBB' }
    ]
  };
}

test('Serialize → deserialize keeps trim, max hold, links, extra-audio offset, photos and inserts', () => {
  const text = L.serializeProject(sampleProjectState());
  const p = L.deserializeProject(text);
  assert.strictEqual(p.takeTrimIn, 4.5); assert.strictEqual(p.takeTrimOut, 590);
  assert.strictEqual(p.autoSwitch.maxHoldSec, 9);
  const c1 = p.cameras.find(c => c.id === 'cam_1');
  assert.strictEqual(c1.linkedAudioTrackId, 'trk_1'); assert.strictEqual(c1.size, 9000); assert.strictEqual(c1.relativePath, 'Shoot/Video/A001.mov');
  const x = p.tracks.find(t => t.id === 'trk_x');
  assert.ok(x.isExtra); assert.strictEqual(x.offsetSec, 12.5);
  assert.strictEqual(p.speakerPhotos[0].dataUrl, 'data:image/jpeg;base64,AAAA');
  assert.strictEqual(p.mediaInserts.length, 2);
  assert.strictEqual(p.mediaInserts[0].layout, 'pip-br');
});

test('Media manifest lists every file the project needs (embedded pictures excluded)', () => {
  const p = L.deserializeProject(L.serializeProject(sampleProjectState()));
  const m = V.buildMediaManifest(p);
  const names = m.map(e => e.role + ':' + e.name).sort();
  assert.deepStrictEqual(names, ['audio:Anna.wav', 'audio:Bram.wav', 'camera:A001.mov', 'camera:B001.mp4', 'extraAudio:clip.mp4', 'insert:broll.mp4']);
  assert.strictEqual(V.summarizeMissing(m), '3 videos, 3 audio files');
});

test('Order A (folder first, then JSON): files from the pool resolve by relative path + size, decoys ignored', () => {
  const p = L.deserializeProject(L.serializeProject(sampleProjectState()));
  const m = V.buildMediaManifest(p);
  const pool = [
    fakeFile('Anna.wav', 1000, 'Shoot/Audio/Anna.wav'), fakeFile('Bram.wav', 1200, 'Shoot/Audio/Bram.wav'),
    fakeFile('A001.mov', 9000, 'Shoot/Video/A001.mov'), fakeFile('B001.mp4', 8000, 'Shoot/Video/B001.mp4'),
    fakeFile('clip.mp4', 5000, 'Shoot/Extra/clip.mp4'), fakeFile('broll.mp4', 4000, 'Shoot/Broll/broll.mp4'),
    fakeFile('Anna.wav', 1000, 'Shoot/Old/Anna-copy/Anna.wav'), fakeFile('notes.txt', 10, 'Shoot/notes.txt')
  ];
  const r = V.resolveManifest(m, pool);
  assert.strictEqual(r.missing.length, 0, 'missing: ' + r.missing.map(e => e.name));
  assert.strictEqual(r.matched.get(m.find(e => e.name === 'Anna.wav')).webkitRelativePath, 'Shoot/Audio/Anna.wav');
});

test('Order B (JSON first, then Relink folder): moved/renamed root folder and a different file order still match', () => {
  const p = L.deserializeProject(L.serializeProject(sampleProjectState()));
  const m = V.buildMediaManifest(p);
  // user copied the shoot to another disk and picked the parent folder; listing order differs
  const pool = [
    fakeFile('broll.mp4', 4000, 'T7/Episodes/Shoot/Broll/broll.mp4'), fakeFile('B001.mp4', 8000, 'T7/Episodes/Shoot/Video/B001.mp4'),
    fakeFile('Bram.wav', 1200, 'T7/Episodes/Shoot/Audio/Bram.wav'), fakeFile('A001.mov', 9000, 'T7/Episodes/Shoot/Video/A001.mov'),
    fakeFile('clip.mp4', 5000, 'T7/Episodes/Shoot/Extra/clip.mp4'), fakeFile('anna.WAV', 1000, 'T7/Episodes/Shoot/Audio/anna.WAV')
  ];
  const r = V.resolveManifest(m, pool);
  assert.strictEqual(r.missing.length, 0, 'missing: ' + r.missing.map(e => e.name));
  // partial relink reports what is still missing
  const r2 = V.resolveManifest(m, pool.slice(0, 3));
  assert.strictEqual(V.summarizeMissing(r2.missing), '1 video, 2 audio files');
});

test('Saved tracks/cameras map onto re-imported ones by source file, not by load order (edits land on the right track)', () => {
  const saved = sampleProjectState().tracks;
  const loaded = [
    { id: 'trk_1', name: 'Mic 2 Bram', sourceFile: 'Bram.wav' },
    { id: 'trk_2', name: 'Mic 1 Anna', sourceFile: 'Anna.wav' }
  ];
  const map = V.mapSavedToLoaded(saved, loaded, V.TRACK_KEYS);
  assert.strictEqual(map.trk_1, 'trk_2'); assert.strictEqual(map.trk_2, 'trk_1');
  const camMap = V.mapSavedToLoaded(sampleProjectState().cameras, [{ id: 'cam_1', filename: 'B001.mp4', size: 8000 }, { id: 'cam_2', filename: 'A001.mov', size: 9000 }], V.CAMERA_KEYS);
  assert.deepStrictEqual(camMap, { cam_1: 'cam_2', cam_2: 'cam_1' });
});

// ---------------------------------------------------------------- 5. visuals
test('Insert layouts, fades and output-time overlay plan for the Mac Helper respect cuts and take trim', () => {
  const ins = V.sanitizeInsert({ kind: 'image', start: 10, duration: 4, layout: 'pip-br', fade: 'smooth' }, 0);
  assert.ok(V.insertAlpha(ins, 10) < 0.05 && V.insertAlpha(ins, 12) === 1 && V.insertAlpha(ins, 14.1) === 0);
  const r = V.insertRect('pip-br', 1920, 1080);
  assert.ok(r.x + r.w < 1920 && r.y + r.h < 1080 && r.w > 500);
  const mix = L.computeKeptSegments(100, V.effectiveCuts([{ start: 20, end: 25 }], 100, 5, 100)).segments;
  const plan = V.buildHelperOverlayPlan({ segments: mix, photoCuts: [{ start: 0, photoId: 'p1' }, { start: 30, photoId: 'p2' }], sourceDuration: 100,
    inserts: [{ id: 'i1', kind: 'video', start: 18, duration: 10, layout: 'full', fade: 'cut', srcIn: 2 }] });
  const p2 = plan.find(o => o.ref === 'p2');
  assert.ok(Math.abs(p2.outStart - 20) < 1e-6, 'photo switch at source 30 → output 20 (5 s trimmed + 5 s cut), got ' + p2.outStart);
  const iv = plan.filter(o => o.ref === 'i1');
  assert.strictEqual(iv.length, 2, 'insert spanning a cut is split in two');
  assert.ok(Math.abs(iv[0].outStart - 13) < 1e-6 && Math.abs(iv[0].outEnd - 15) < 1e-6);
  assert.ok(Math.abs(iv[1].mediaStart - (2 + 7)) < 1e-6, 'second part resumes at the right media time');
});

test('Speaker photos: per-mic pictures switch with the talker; manual override at a time sticks', () => {
  const sr = 8000, dur = 16;
  const a = speechLike(sr, dur, 0.2, 0, 8, 200), b = speechLike(sr, dur, 0.2, 8, 16, 260);
  const tracks = [{ id: 'tA', name: 'Mic A', hidden: false, muted: false, gainDb: 0, regions: [] }, { id: 'tB', name: 'Mic B', hidden: false, muted: false, gainDb: 0, regions: [] }];
  const photos = [{ id: 'pA', trackId: 'tA' }, { id: 'pB', trackId: 'tB' }, { id: 'pW', trackId: '' }];
  const pc = V.buildPhotoCuts(L, tracks, { tA: [a], tB: [b] }, { sampleRate: sr, duration: dur }, photos);
  assert.strictEqual(V.photoAt(pc, 4), 'pA'); assert.strictEqual(V.photoAt(pc, 12), 'pB');
  const edited = V.setPhotoAtTime(pc, 5, 'pW', dur);
  assert.strictEqual(V.photoAt(edited, 6), 'pW'); assert.strictEqual(V.photoAt(edited, 12), 'pB');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log('  ok  ', name); passed++; }
    catch (e) { console.error('  FAIL', name); console.error(e); process.exit(1); }
  }
  console.log('\nAll ' + passed + ' v6.2 unit tests passed!');
})();
