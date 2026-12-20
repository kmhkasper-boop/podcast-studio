// v4.5 unit tests: timeline zoom floor, live mix graph, MXF sidecar sync, camera-to-camera visual sync, Match Playhead math
const assert = require('assert');
const L = require('./lib.js');
const T = require('./takes.js');
const MX = require('./mxf.js');
const LM = require('./livemix.js');
const { buildMxf } = require('./mxf-fixture.js');
let passed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { console.error('  ✗ ' + name); console.error(e); process.exit(1); } }

(async () => {
  console.log('Timeline zoom-out floor & ruler');
  await test('zoom 1 always fits a 1 h and a 2 h take inside the viewport (min zoom floor is dynamic, not 500 px)', () => {
    for (const hours of [1, 1.5, 2]) {
      const v = L.computeTimelineView({ duration: hours * 3600, cameras: [], mode: 'take', viewportPx: 1440, zoom: 1 });
      assert.strictEqual(v.width, 1440); assert.ok(v.fitsViewport); assert.ok(Math.abs(v.pxPerSec - 1440 / (hours * 3600)) < 1e-9);
      assert.strictEqual(v.t0, 0); assert.strictEqual(v.t1, hours * 3600);
    }
    // narrow window still keeps a usable 500 px canvas but never overflows the scroller horizontally at zoom 1 beyond that floor
    const n = L.computeTimelineView({ duration: 7200, cameras: [], mode: 'take', viewportPx: 300, zoom: 1 });
    assert.strictEqual(n.width, 500);
  });
  await test('"Fit all cams": a 1 h continuous camera clip around an 8 min take fits completely (and so do 1 h clips of 3 cameras)', () => {
    const cams = [{ offsetSec: -43.2, duration: 3603.8 }, { offsetSec: -40.1, duration: 3599 }, { offsetSec: 60, duration: 3500 }];
    const v = L.computeTimelineView({ duration: 480, cameras: cams, mode: 'all', viewportPx: 1440, zoom: 1 });
    assert.ok(v.extended && v.fitsViewport && v.width === 1440);
    assert.ok(v.t0 <= -43.2 + 1e-9, 't0 ' + v.t0);
    assert.ok(v.t1 >= 60 + 3500 - 1e-9, 't1 ' + v.t1);
    for (const c of cams) { const x0 = L.viewTimeToX(v, c.offsetSec), x1 = L.viewTimeToX(v, c.offsetSec + c.duration); assert.ok(x0 >= -1e-6 && x1 <= v.width + 1e-6, 'clip inside view'); }
    // the take is a visible slice of it
    const xa = L.viewTimeToX(v, 0), xb = L.viewTimeToX(v, 480); assert.ok(xb - xa > 150 && xb - xa < 400);
    // round trip
    for (const t of [-30, 0, 123.4, 2000, 3500]) assert.ok(Math.abs(L.viewXToTime(v, L.viewTimeToX(v, t)) - t) < 1e-6);
    // take mode ignores cameras
    const take = L.computeTimelineView({ duration: 480, cameras: cams, mode: 'take', viewportPx: 1440, zoom: 1 });
    assert.ok(!take.extended && take.t0 === 0 && take.t1 === 480);
  });
  await test('hidden cameras are ignored and trims shrink the extent', () => {
    const v = L.computeTimelineView({ duration: 100, cameras: [{ offsetSec: -500, duration: 3000, hidden: true }, { offsetSec: -20, duration: 400, trimIn: 5, trimOut: 100 }], mode: 'all', viewportPx: 1000, zoom: 1 });
    assert.strictEqual(v.t0, -15); assert.strictEqual(v.t1, -20 + 400 - 100);
  });
  await test('ruler stays legible at very low px/s (0.2 px/s and below): >= 75 px between labels, few ticks, hh:mm:ss labels', () => {
    for (const pps of [50, 5, 1, 0.4, 0.2, 0.1, 0.05]) {
      const step = L.chooseRulerStep(pps, 75);
      assert.ok(step * pps >= 75 || step === 7200, 'pps ' + pps + ' step ' + step);
      const view = { t0: 0, t1: 1440 / pps, span: 1440 / pps, width: 1440, pxPerSec: pps };
      const ticks = L.rulerTicks(view, step, 6);
      assert.ok(ticks.major.length <= 20, pps + ' -> ' + ticks.major.length + ' majors');
      assert.ok(ticks.major.every(t => t >= -1e-9 && t <= view.t1 + 1e-9));
    }
    assert.strictEqual(L.fmtRulerTime(3725, 60), '1:02:05'); assert.strictEqual(L.fmtRulerTime(75, 5), '01:15'); assert.strictEqual(L.fmtRulerTime(-45, 5), '-00:45'); assert.strictEqual(L.fmtRulerTime(5.25, 0.5), '00:05.3');
    assert.strictEqual(L.chooseRulerStep(0.2, 75), 600);
  });
  await test('canvas width is capped (30000 px) when zooming in, with a matching max zoom', () => {
    const v = L.computeTimelineView({ duration: 3600, cameras: [], mode: 'take', viewportPx: 2560, zoom: 20 });
    assert.strictEqual(v.width, 30000); assert.ok(v.maxZoom <= 20 && v.maxZoom >= 11, 'maxZoom ' + v.maxZoom);
    const w = L.computeTimelineView({ duration: 3600, cameras: [{ offsetSec: 0, duration: 3600 }], mode: 'all', viewportPx: 1440, zoom: 20 });
    assert.strictEqual(w.width, 28800); assert.ok(w.pxPerSec > 7.9);
  });

  console.log('\nLive playback mix graph');
  // Minimal Web Audio mock (records automation)
  class Param { constructor(v) { this.value = v || 0; this.calls = []; } setTargetAtTime(v, t, c) { this.calls.push([v, t, c]); this.value = v; } }
  class Node { constructor(kind) { this.kind = kind; this.connected = []; this.gain = new Param(1); this.frequency = new Param(350); this.Q = new Param(1); this.threshold = new Param(-24); this.knee = new Param(30); this.ratio = new Param(12); this.attack = new Param(0.003); this.release = new Param(0.25); this.playbackRate = new Param(1); this.fftSize = 2048; this.started = 0; this.stopped = 0; }
    connect(n) { this.connected.push(n); return n; } disconnect() { this.connected = []; } start(w, o) { this.started++; this.offset = o; } stop() { this.stopped++; } getFloatTimeDomainData(a) { a.fill(0.01); } }
  class Ctx { constructor() { this.currentTime = 1; this.destination = new Node('dest'); this.sources = []; this.nodes = []; }
    _n(k) { const n = new Node(k); this.nodes.push(n); return n; }
    createGain() { return this._n('gain'); } createBiquadFilter() { return this._n('biquad'); } createDynamicsCompressor() { return this._n('comp'); } createAnalyser() { return this._n('analyser'); }
    createBufferSource() { const n = this._n('src'); this.sources.push(n); return n; } }
  const mkTracks = () => [
    { id: 'a', name: 'Host', gainDb: 0, muted: false, solo: false, hidden: false },
    { id: 'b', name: 'Guest', gainDb: 0, muted: false, solo: false, hidden: false },
    { id: 'c', name: 'Main Mix', gainDb: 0, muted: true, solo: false, hidden: false, isMainMix: true },
    { id: 'd', name: 'Silent', gainDb: 0, muted: false, solo: false, hidden: true }
  ];
  await test('every track gets its own source -> GainNode; gain/mute/solo update the playing graph without restarting any source', () => {
    const ctx = new Ctx(); const tracks = mkTracks(); const mast = { highPass80: true, makeupDb: 0, truePeakCeilingDb: -1 };
    const eng = LM.create(ctx, ['a', 'b', 'c'].map(id => ({ id, buffer: {} })), { stemSig: 's1' });
    eng.start(12.5, 1, () => {}); eng.update(tracks, mast, null, true);
    assert.strictEqual(ctx.sources.length, 3); assert.ok(ctx.sources.every(s => s.started === 1 && s.offset === 12.5));
    let snap = eng.snapshot();
    assert.strictEqual(snap.tracks.a.target, 1); assert.strictEqual(snap.tracks.b.target, 1); assert.strictEqual(snap.tracks.c.target, 0, 'REF main mix is muted by default');
    // gain +6 dB on the host while playing
    tracks[0].gainDb = 6; eng.update(tracks, mast, null);
    assert.ok(Math.abs(eng.snapshot().tracks.a.target - 1.9953) < 1e-3);
    // mute guest
    tracks[1].muted = true; eng.update(tracks, mast, null);
    assert.strictEqual(eng.snapshot().tracks.b.target, 0);
    // solo wins over mute state of others
    tracks[1].muted = false; tracks[1].solo = true; eng.update(tracks, mast, null);
    snap = eng.snapshot(); assert.strictEqual(snap.tracks.a.target, 0); assert.ok(snap.tracks.b.target > 0.99);
    // sources were never restarted/stopped and are the same nodes
    assert.ok(ctx.sources.every(s => s.started === 1 && s.stopped === 0)); assert.strictEqual(ctx.sources.length, 3);
    assert.ok(snap.updates >= 4 && !snap.stopped);
    // smooth ramp, not a hard jump (setTargetAtTime recorded)
    assert.ok(eng.nodes.b.gain.gain.calls.length >= 2 && eng.nodes.b.gain.gain.calls[0][2] > 0);
  });
  await test('values set with update() BEFORE start() (as the app does) apply to the new per-track gains (no silent start)', () => {
    const ctx = new Ctx(); const eng = LM.create(ctx, ['a', 'b', 'c'].map(id => ({ id, buffer: {} })));
    const tracks = mkTracks(); tracks[0].gainDb = -6;
    eng.update(tracks, { makeupDb: 0 }, null, true); eng.start(3, 1, () => {});
    const s = eng.snapshot().tracks; assert.ok(Math.abs(s.a.target - 0.5012) < 1e-3 && s.b.target === 1 && s.c.target === 0);
    assert.ok(Math.abs(s.a.current - 0.5012) < 1e-3 && s.b.current === 1, 'initial gain is set, not left at 0');
  });
  await test('Main Mix vs Multitrack switch (effective tracks) changes which stems are audible live', () => {
    const ctx = new Ctx(); const tracks = mkTracks(); const mast = {};
    const eng = LM.create(ctx, ['a', 'b', 'c'].map(id => ({ id, buffer: {} })));
    eng.start(0, 1); eng.update(tracks, mast, null, true);
    const effMain = tracks.map(t => Object.assign({}, t, { hidden: !t.isMainMix, muted: !t.isMainMix, solo: false }));   // same rule as the app
    eng.update(effMain, mast, null);
    const s = eng.snapshot().tracks; assert.strictEqual(s.a.target, 0); assert.strictEqual(s.b.target, 0); assert.strictEqual(s.c.target, 1);
    eng.update(tracks, mast, null);
    assert.strictEqual(eng.snapshot().tracks.a.target, 1); assert.strictEqual(eng.snapshot().tracks.c.target, 0);
  });
  await test('master chain (80 Hz high-pass, make-up gain, safety limiter at the ceiling) follows the mastering controls live', () => {
    const ctx = new Ctx(); const eng = LM.create(ctx, [{ id: 'a', buffer: {} }]);
    eng.start(0, 1); eng.update(mkTracks(), { highPass80: true, makeupDb: 0, truePeakCeilingDb: -1 }, null, true);
    const hpf = ctx.nodes.find(n => n.kind === 'biquad'), mk = ctx.nodes.filter(n => n.kind === 'gain').find(n => n !== eng.nodes.a.gain && n.connected.some(x => x.kind === 'comp')), comp = ctx.nodes.find(n => n.kind === 'comp');
    assert.strictEqual(hpf.frequency.value, 80); assert.ok(Math.abs(comp.threshold.value - (-1.6)) < 1e-9); assert.ok(comp.ratio.value >= 20);
    eng.update(mkTracks(), { highPass80: false, makeupDb: 6, truePeakCeilingDb: -2 }, null);
    assert.strictEqual(hpf.frequency.value, 1); assert.ok(Math.abs(mk.gain.value - 1.9953) < 1e-3); assert.ok(Math.abs(comp.threshold.value - (-2.6)) < 1e-9);
    // peak / LUFS modes use the offline master's applied gain so live and export stay level-matched
    eng.update(mkTracks(), { highPass80: true, makeupDb: 0, masterMode: 'lufs' }, 3.5);
    assert.ok(Math.abs(mk.gain.value - Math.pow(10, 3.5 / 20)) < 1e-6);
    assert.ok(eng.levelDb() > -60);
  });
  await test('stem signature changes with cuts / Auto-Level / clips but NOT with gain, mute, solo or mix mode', () => {
    const tracks = mkTracks(); const ver = () => 1;
    const base = LM.stemSignature(tracks, [], 100, 48000, ver);
    tracks[0].gainDb = 9; tracks[1].muted = true; tracks[0].solo = true;
    assert.strictEqual(LM.stemSignature(tracks, [], 100, 48000, ver), base);
    assert.notStrictEqual(LM.stemSignature(tracks, [{ start: 1, end: 2 }], 100, 48000, ver), base);
    tracks[0].autoLevel = true; assert.notStrictEqual(LM.stemSignature(tracks, [], 100, 48000, ver), base);
    assert.notStrictEqual(LM.stemSignature(mkTracks(), [], 100, 48000, () => 2), base);
  });
  await test('stop() silences every source and releases the graph', () => {
    const ctx = new Ctx(); const eng = LM.create(ctx, [{ id: 'a', buffer: {} }, { id: 'b', buffer: {} }]); eng.start(0, 1, () => { throw new Error('ended'); }); eng.update(mkTracks(), {}, null, true);
    eng.stop(); assert.ok(ctx.sources.every(s => s.stopped === 1)); assert.ok(eng.snapshot().stopped);
  });

  console.log('\nMXF sidecar audio sync');
  await test('a same-stem .MXF original is kept as the audio sidecar of the .mp4 (not counted as a 4th camera)', () => {
    const descs = [];
    for (let k = 0; k < 2; k++) {
      const s = Date.UTC(2026, 0, 10, 11, 0, 0) + k * 700000;
      for (const n of ['Stereo Mix.wav', 'Track1-Mic 1.wav', 'Track2-Mic 2.wav']) descs.push({ path: 'shoot/' + (200 + k) + ' - 10 Jan 2026/' + n, size: 1e6, kind: 'audio', durationSec: 600, startMs: s, startSource: 'rodecaster', sampleRate: 48000, channels: n === 'Stereo Mix.wav' ? 2 : 1 });
    }
    descs.push({ path: 'shoot/CLIPS001/X_0004C032.mp4', size: 36e9, kind: 'video', durationSec: 3603.84, width: 3840, height: 2160, fps: 25, codec: 'avc1', startMs: Date.UTC(2026, 0, 10, 10, 55, 0), startSource: 'mvhd' });
    const mxfDesc = { path: 'shoot/CLIPS001/X_0004C032.MXF', size: 24e9, kind: 'video', durationSec: 3603.84, playable: false };
    descs.push(mxfDesc);
    const r = T.analyzeShoot(descs, {});
    assert.strictEqual(r.cameras.length, 1);
    const clip = r.cameras[0].clips[0];
    assert.strictEqual(clip.audioSidecar, mxfDesc);
    assert.ok(r.notes.some(n => /audio is read from the original/.test(n)));
    // a different-length "twin" is NOT used as a sidecar
    const r2 = T.analyzeShoot(descs.map(d => d === mxfDesc ? Object.assign({}, d, { durationSec: 100 }) : Object.assign({}, d, { audioSidecar: undefined })), {});
    assert.ok(!r2.cameras[0].clips[0].audioSidecar);
  });
  await test('MXF window audio syncs sample-accurately to a master recording (silent MP4 + MXF original scenario)', async () => {
    const sr = 8000, secs = 40;
    // speech-like bursts
    let seed = 5; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    const sig = new Float32Array(sr * secs);
    for (let t = 0, n = 0; t < secs - 1; ) { const dur = 0.2 + rnd() * 0.8, gap = 0.1 + rnd() * 0.6, f = 150 + rnd() * 300; for (let i = 0; i < dur * sr; i++) sig[Math.floor(t * sr) + i] = 0.4 * Math.sin(2 * Math.PI * f * i / sr) * Math.sin(Math.PI * i / (dur * sr)); t += dur + gap; n++; }
    const delay = 3.84;  // the camera started this long BEFORE the master recording (frame aligned)
    const camSig = new Float32Array(sr * secs);
    for (let i = 0; i < camSig.length; i++) { const j = i - Math.round(delay * sr); camSig[i] = j >= 0 && j < sig.length ? sig[j] : 0; }
    const noise = (() => { let s = 9; return () => ((s = (s * 22695477 + 1) >>> 0) / 4294967296 - 0.5) * 0.02; })();
    const m = buildMxf({ sampleRate: sr, bytes: 2, channels: 4, frames: secs * 25, slices: true, sampleFn: (c, i) => c < 2 ? 0 : (camSig[i] || 0) * (c === 3 ? 0.9 : 1) + noise() });
    const src = { size: m.bytes.length, read: async (o, l) => m.bytes.subarray(o, o + l) };
    const probe = await MX.probeMxf(src);
    const win = await MX.readMxfAudioWindow(src, probe, 0, 30);
    assert.deepStrictEqual(win.activeChannels, [2, 3]);
    // master = signal starting at its own time 0 ; camera has it at +delay => offsetSec = master time at cam time 0 = -delay
    const master = sig.subarray(0, sr * 20);
    const r = L.syncAudioOffset(master, sr, win.samples, win.sampleRate, { maxLagSec: 10, maxCamSec: 30 });
    assert.ok(!r.silent && r.label !== 'Low', JSON.stringify(r));
    assert.ok(Math.abs((r.offsetSec - win.startSec) - (-delay)) < 0.01, 'offset ' + r.offsetSec + ' vs ' + (-delay));
  });

  console.log('\nVisual sync vs an already-synced camera & Match Playhead math');
  // Synthetic "motion events" on the master timeline seen by every camera
  const fps = 3;
  let sd = 11; const rr = () => (sd = (sd * 1103515245 + 12345) >>> 0) / 4294967296;
  const events = new Float32Array(900 * fps); for (let i = 0; i < events.length; i += 1) events[i] = (rr() < 0.12 ? 1 + rr() * 3 : 0) + 0.15 * rr();
  const at = m => { const i = m * fps, a = Math.floor(i), f = i - a; return (events[a] || 0) * (1 - f) + (events[a + 1] || 0) * f; };
  const mkEnv = (startCamTime, len, camOffset, noise) => { const n = Math.floor(len * fps), e = new Float32Array(n); for (let i = 0; i < n; i++) e[i] = at(startCamTime + i / fps + camOffset) + noise * (rr() - 0.5); return e; };
  await test('cross-camera picture correlation finds the unsynced camera offset (ref cam already synced), incl. a window that starts in a different place', () => {
    const refOffset = -43.25, camOffset = -31.6;      // offsetSec = master time at camera time 0
    const refStart = 43.25 + 20, camStart = 5 + 31.6;  // each window starts somewhere inside its own clip
    const ref = mkEnv(refStart, 60, refOffset, 0.3), cam = mkEnv(camStart, 140, camOffset, 0.3);
    const res = L.computeCrossCamVisualOffset(ref, cam, fps, { refOffsetSec: refOffset, refStartSec: refStart, camStartSec: camStart, maxLagSec: 100 });
    assert.ok(Math.abs(res.offsetSec - camOffset) <= 0.2, 'got ' + res.offsetSec + ' want ' + camOffset + ' ' + res.label);
    assert.ok(res.label === 'High' || res.label === 'Medium', res.label);
    assert.strictEqual(res.method, 'visual-cross');
  });
  await test('cross-camera sync survives slow lighting drift and a gain difference between the cameras', () => {
    const refOffset = -10, camOffset = 25.8;
    const ref = mkEnv(30, 60, refOffset, 0.2), cam0 = mkEnv(0, 120, camOffset, 0.2);
    const cam = cam0.map((v, i) => 0.4 * v + 2 + 1.5 * Math.sin(i / 40));   // different exposure + drift
    const res = L.computeCrossCamVisualOffset(ref, cam, fps, { refOffsetSec: refOffset, refStartSec: 30, camStartSec: 0, maxLagSec: 80 });
    assert.ok(Math.abs(res.offsetSec - camOffset) <= 0.2, 'got ' + res.offsetSec);
  });
  await test('combining estimates: agreement lifts confidence, disagreement is flagged Low', () => {
    const agree = L.combineVisualEstimates([{ offsetSec: 10.0, confidence: 0.3, label: 'Medium', method: 'visual' }, { offsetSec: 10.2, confidence: 0.35, label: 'Medium', method: 'visual-cross' }]);
    assert.strictEqual(agree.label, 'High'); assert.ok(Math.abs(agree.offsetSec - 10.1) < 0.1); assert.strictEqual(agree.agreed, 2);
    const clash = L.combineVisualEstimates([{ offsetSec: 10.0, confidence: 0.5, label: 'High', method: 'visual' }, { offsetSec: 25.0, confidence: 0.3, label: 'Medium', method: 'visual-cross' }]);
    assert.strictEqual(clash.label, 'Low'); assert.strictEqual(clash.offsetSec, 10.0); assert.ok(clash.conflicting);
    assert.strictEqual(L.combineVisualEstimates([]), null);
  });
  await test('Match Playhead side-by-side math: reference picture time, camera time, offset and nudges', () => {
    const t = L.matchPreviewTimes(754.2, -43.25, 800.5);
    assert.strictEqual(t.refTime, 797.45); assert.strictEqual(t.camTime, 800.5); assert.strictEqual(t.offsetSec, -46.3);
    assert.strictEqual(L.nudgeCamTime(100, -10, 3600), 90); assert.strictEqual(L.nudgeCamTime(100, 1, 3600), 101); assert.strictEqual(L.nudgeCamTime(100, 0.04, 3600), 100.04);
    assert.strictEqual(L.nudgeCamTime(3, -10, 3600), 0); assert.strictEqual(L.nudgeCamTime(3599.9, 10, 3600), 3599.96);
    // locking: master playhead 754.2 shows the same instant as camera time 800.5 -> offset such that camTime = master - offset
    assert.strictEqual(754.2 - t.offsetSec, 800.5);
  });

  console.log('\nAll ' + passed + ' v4.5 unit tests passed!');
})();
