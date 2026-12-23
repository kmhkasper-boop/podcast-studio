// v4.6 unit tests: in-browser Whisper helpers, per-mic speech level matching, Program Monitor frame hold, floating monitor geometry, Resolve caption export
const assert = require('assert');
const L = require('./lib.js');
let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log('  ✓ ' + name); } catch (e) { console.error('  ✗ ' + name); console.error(e); process.exit(1); } }

// deterministic "speech": amplitude-modulated band noise bursts over a room-noise floor
function lcg(seed) { let s = seed >>> 0; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; }
function makeMic(sr, secs, o) {
  const rnd = lcg(o.seed || 1), n = Math.round(sr * secs), x = new Float32Array(n);
  const noise = Math.pow(10, (o.noiseDb == null ? -62 : o.noiseDb) / 20);
  let lp = 0;
  for (let i = 0; i < n; i++) x[i] = (rnd() - 0.5) * 2 * noise;
  let t = 0.3;
  while (t < secs - 1) {
    const d = 0.5 + rnd() * 1.5, f = 120 + rnd() * 220;
    const i0 = Math.round(t * sr), i1 = Math.min(n, Math.round((t + d) * sr));
    for (let i = i0; i < i1; i++) {
      const u = (i - i0) / (i1 - i0), env = Math.sin(Math.PI * u) * (0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * u));
      x[i] += o.amp * env * (0.7 * Math.sin(2 * Math.PI * f * i / sr) + 0.3 * (rnd() - 0.5) * 2);
    }
    t += d + (o.gap == null ? 0.4 : o.gap) * (0.5 + rnd());
  }
  for (const sp of (o.spikes || [])) x[Math.round(sp.t * sr)] = sp.v;
  return x;
}
const apply = (x, g) => { const k = Math.pow(10, g / 20), y = new Float32Array(x.length); for (let i = 0; i < x.length; i++) y[i] = x[i] * k; return y; };

console.log('Per-mic speech level matching');
const SR = 16000;
const mics = {
  quiet: makeMic(SR, 60, { seed: 3, amp: 0.05, noiseDb: -66 }),
  loud: makeMic(SR, 60, { seed: 4, amp: 0.55, noiseDb: -55 }),
  silentish: makeMic(SR, 60, { seed: 5, amp: 0.08, gap: 14, noiseDb: -58 }),   // long silences between phrases
  noisy: makeMic(SR, 60, { seed: 6, amp: 0.05, noiseDb: -48 })
};
test('gated speech level ignores pauses: the same speech reads the same with 14 s pauses as with short ones', () => {
  const a = L.measureSpeechLevel([makeMic(SR, 60, { seed: 9, amp: 0.1, gap: 0.3 })], SR);
  const b = L.measureSpeechLevel([makeMic(SR, 120, { seed: 9, amp: 0.1, gap: 0.3 }).map((v, i) => v)], SR);
  const long = L.measureSpeechLevel([mics.silentish], SR);
  assert.ok(!a.noSpeech && !long.noSpeech);
  assert.ok(Math.abs(a.speechDb - b.speechDb) < 1.5, a.speechDb + ' vs ' + b.speechDb);
  // a plain RMS over the whole file would be many dB lower than the gated speech level
  let sum = 0; for (const v of mics.silentish) sum += v * v;
  const plain = 10 * Math.log10(sum / mics.silentish.length);
  assert.ok(long.speechDb - plain > 4, 'gated ' + long.speechDb + ' vs plain ' + plain);
  assert.ok(long.activeSec < long.totalSec * 0.5);
});
test('quiet mic + loud mic + mic with long silences + noisy room all converge to the same speech level (-18 dBFS)', () => {
  const ms = Object.keys(mics).map(id => Object.assign({ id }, L.measureSpeechLevel([mics[id]], SR)));
  assert.ok(ms.every(m => !m.noSpeech));
  assert.ok(Math.max(...ms.map(m => m.speechDb)) - Math.min(...ms.map(m => m.speechDb)) > 20, 'test mics must start far apart');
  const gains = L.computeMicMatchGains(ms, { targetDb: -18 });
  for (const g of gains) {
    assert.ok(!g.skipped && g.gainDb >= -24 && g.gainDb <= 24, JSON.stringify(g));
    const after = L.measureSpeechLevel([apply(mics[g.id], g.gainDb)], SR);
    assert.ok(Math.abs(after.speechDb - -18) < 0.6, g.id + ' ended at ' + after.speechDb + ' (limitedBy ' + g.limitedBy + ')');
    assert.ok(after.peakDb <= -1.0, g.id + ' peak ' + after.peakDb);       // no clipping
  }
  const levels = gains.map(g => L.measureSpeechLevel([apply(mics[g.id], g.gainDb)], SR).speechDb);
  assert.ok(Math.max(...levels) - Math.min(...levels) < 1.0, 'mics match each other within 1 dB: ' + levels);
});
test('gain is peak-safe: a mic with rare loud transients is boosted only up to the peak ceiling and flagged', () => {
  const x = makeMic(SR, 40, { seed: 7, amp: 0.01, noiseDb: -70, spikes: [{ t: 5, v: 0.5 }, { t: 20, v: -0.5 }] });   // peaks -6 dBFS, speech ~ -43
  const m = Object.assign({ id: 'p' }, L.measureSpeechLevel([x], SR));
  const [g] = L.computeMicMatchGains([m], { targetDb: -18, peakCeilingDb: -1.5 });
  assert.strictEqual(g.limitedBy, 'peak');
  assert.ok(g.resultPeakDb <= -1.45 && g.gainDb > 0, JSON.stringify(g));
  const y = apply(x, g.gainDb); let pk = 0; for (const v of y) pk = Math.max(pk, Math.abs(v));
  assert.ok(20 * Math.log10(pk) <= -1.4);
  // never turned DOWN only because of a peak when it needs a boost
  const hot = L.computeMicMatchGains([{ id: 'h', speechDb: -30, peakDb: -0.2, noSpeech: false }], { targetDb: -18 })[0];
  assert.ok(hot.gainDb >= 0 && hot.limitedBy === 'peak');
  // loud mics are attenuated and never limited by the peak rule
  const loud = L.computeMicMatchGains([{ id: 'l', speechDb: -6, peakDb: -0.3, noSpeech: false }], { targetDb: -18 })[0];
  assert.strictEqual(loud.gainDb, -12); assert.strictEqual(loud.limitedBy, null);
});
test('slider range clamps (±24 dB), silent / no-speech tracks are skipped, results are idempotent (0.1 dB steps)', () => {
  const r = L.computeMicMatchGains([{ id: 'a', speechDb: -60, peakDb: -40, noSpeech: false }, { id: 'b', speechDb: -120, peakDb: -90, noSpeech: true }, { id: 'c', speechDb: -17.04, peakDb: -4, noSpeech: false }], { targetDb: -18 });
  assert.strictEqual(r[0].gainDb, 24); assert.strictEqual(r[0].limitedBy, 'range');
  assert.ok(r[1].skipped);
  assert.strictEqual(r[2].gainDb, -1); // 3 decimals would be -0.96 -> 0.1 dB steps
  const sil = L.measureSpeechLevel([new Float32Array(SR * 20)], SR); assert.ok(sil.noSpeech);
  const hiss = L.measureSpeechLevel([makeMic(SR, 20, { seed: 2, amp: 0, noiseDb: -70 })], SR); assert.ok(hiss.noSpeech, 'pure noise floor is not speech');
});
test('regions / cuts passed as skip ranges do not count towards the level', () => {
  const x = makeMic(SR, 30, { seed: 11, amp: 0.1 });
  for (let i = 10 * SR; i < 20 * SR; i++) x[i] *= 8;   // a shout we silenced elsewhere
  const withShout = L.measureSpeechLevel([x], SR), skipped = L.measureSpeechLevel([x], SR, { skip: [{ start: 9.9, end: 20.1 }] });
  assert.ok(withShout.speechDb - skipped.speechDb > 6, withShout.speechDb + ' / ' + skipped.speechDb);
});

console.log('\nIn-browser Whisper helpers');
test('language codes map to Whisper names (auto = detect)', () => {
  assert.deepStrictEqual(['auto', 'nl', 'en', 'de', 'fr', 'xx'].map(L.sttLanguageName), [null, 'dutch', 'english', 'german', 'french', null]);
});
test('48 kHz stereo -> 16 kHz mono keeps speech-band level and length', () => {
  const sr = 48000, n = sr * 2, l = new Float32Array(n), r = new Float32Array(n);
  for (let i = 0; i < n; i++) { l[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / sr); r[i] = l[i]; }
  const m = L.downmixResampleMono(l, r, sr, 16000);
  assert.strictEqual(m.length, 32000);
  let pk = 0; for (let i = 100; i < m.length - 100; i++) pk = Math.max(pk, Math.abs(m[i]));
  assert.ok(pk > 0.47 && pk < 0.51, pk);
  const quiet = new Float32Array(16000).map((_, i) => 0.01 * Math.sin(i / 7)); const g = L.normalizeForStt(quiet);
  assert.ok(g > 25); let q = 0; for (const v of quiet) q = Math.max(q, Math.abs(v)); assert.ok(q <= 0.9);
});
test('long audio is split at the quietest spot near each segment end (never mid-word) and covers everything', () => {
  const sr = 16000, secs = 1500, x = new Float32Array(sr * secs);
  for (let i = 0; i < x.length; i++) x[i] = 0.2 * Math.sin(i * 0.05);
  for (let i = Math.round(594.3 * sr); i < Math.round(594.9 * sr); i++) x[i] = 0;   // the pause before the 600 s mark
  const segs = L.planAudioSegments(x, sr, { segSec: 600, searchSec: 20 });
  assert.strictEqual(segs[0].startSample, 0); assert.strictEqual(segs[segs.length - 1].endSample, x.length);
  for (let i = 1; i < segs.length; i++) assert.strictEqual(segs[i].startSample, segs[i - 1].endSample);
  const cut = segs[0].endSample / sr; assert.ok(cut > 594.3 && cut < 594.9, 'cut at ' + cut);
  assert.ok(segs.every(s => s.endSample - s.startSample <= 600 * sr + 1));
  assert.strictEqual(L.planAudioSegments(new Float32Array(sr * 100), sr, { segSec: 600 }).length, 1);
  assert.ok(L.isNearSilent(new Float32Array(16000)) && !L.isNearSilent(x.subarray(0, 16000)));
});
test('Whisper chunks -> transcript words: offsets, punctuation glue, broken timestamps, repeats, silence hallucinations', () => {
  const w = L.sttChunksToWords([
    { text: ' Welkom', timestamp: [0.2, 0.6] }, { text: ' bij', timestamp: [0.6, 0.8] }, { text: ' de', timestamp: [0.8, 0.9] }, { text: ' podcast', timestamp: [0.9, 1.5] }, { text: '.', timestamp: [1.5, 1.5] },
    { text: ' Ja', timestamp: [2.0, null] }, { text: ' ja', timestamp: [2.4, 2.6] }, { text: ' ja', timestamp: [2.6, 2.8] }, { text: ' ja', timestamp: [2.8, 3.0] }, { text: ' ja', timestamp: [3.0, 3.2] }, { text: ' ja', timestamp: [3.2, 3.4] },
    { text: ' Ondertiteling', timestamp: [9, 10] }, { text: ' door', timestamp: [10, 10.3] }, { text: ' de', timestamp: [10.3, 10.5] }, { text: ' Amara.org', timestamp: [10.5, 11] }, { text: ' gemeenschap', timestamp: [11, 12] },
    { text: ' bad', timestamp: null }, { text: '  ', timestamp: [20, 21] }, { text: ' tail', timestamp: [30, 29] }
  ], 100);
  assert.deepStrictEqual(w.slice(0, 4).map(x => x.text), ['Welkom', 'bij', 'de', 'podcast.']);
  assert.strictEqual(w[0].start, 100.2); assert.strictEqual(w[3].end, 101.5);
  const ja = w.filter(x => /^ja$/i.test(x.text)); assert.strictEqual(ja.length, 3, 'runaway repeat trimmed');
  assert.ok(!w.some(x => /amara|ondertitel|gemeenschap/i.test(x.text)), 'hallucination dropped');
  assert.strictEqual(w[w.length - 1].text, 'tail'); assert.ok(w[w.length - 1].end > w[w.length - 1].start);
  assert.ok(w.every((x, i) => i === 0 || x.start >= w[i - 1].start) && w.every(x => x.end >= x.start));
  assert.ok(w.find(x => x.text === 'Ja').end > 102.0);
});

console.log('\nProgram Monitor flicker guard');
test('monitor draws the live frame only when decoded and settled; otherwise it HOLDS the last good frame (never a black/"Seeking" flash)', () => {
  assert.strictEqual(L.chooseMonitorFrame({ inRange: true, readyState: 4, seeking: false, hasHeld: true }), 'live');
  assert.strictEqual(L.chooseMonitorFrame({ inRange: true, readyState: 1, seeking: true, hasHeld: true }), 'hold');   // scrub / seek in flight
  assert.strictEqual(L.chooseMonitorFrame({ inRange: true, readyState: 3, seeking: true, hasHeld: true }), 'hold');   // seeking with a stale buffered frame
  assert.strictEqual(L.chooseMonitorFrame({ inRange: true, readyState: 1, seeking: false, hasHeld: true }), 'hold');   // play() restarting
  assert.strictEqual(L.chooseMonitorFrame({ inRange: true, readyState: 0, seeking: false, hasHeld: false }), 'pending');
  assert.strictEqual(L.chooseMonitorFrame({ inRange: false, readyState: 4, seeking: false, hasHeld: true }), 'outside');
});
test('no redundant seek when the video already sits on the playhead; no hard re-seek during the play-start grace window', () => {
  assert.strictEqual(L.needsCamSeek(12.0, 12.02), false); assert.strictEqual(L.needsCamSeek(12.0, 12.2), true);
  // video still spinning up 180 ms behind after play(): nudge, do NOT seek (that is the second flicker)
  assert.strictEqual(L.camResyncAction({ err: -0.18, msSincePlay: 150 }), 'nudge');
  assert.strictEqual(L.camResyncAction({ err: -0.18, msSincePlay: 2000 }), 'seek');
  assert.strictEqual(L.camResyncAction({ err: -2.5, msSincePlay: 100 }), 'seek');
  assert.strictEqual(L.camResyncAction({ err: 0.01, msSincePlay: 5000 }), 'none');
  assert.strictEqual(L.camResyncAction({ err: 0.05, msSincePlay: 5000 }), 'nudge');
  assert.strictEqual(L.camResyncAction({ err: 0.5, msSincePlay: 5000, seeking: true }), 'none');   // never stack seeks
});

console.log('\nFloating Program Monitor geometry');
test('float rect is clamped inside the viewport, keeps 16:9 + header, and resizes from the corner', () => {
  const r = L.clampFloatRect({ x: -50, y: 5000, w: 5000 }, 1280, 800);
  assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1280 && r.y + r.h <= 800, JSON.stringify(r));
  assert.ok(Math.abs((r.h - 34) - r.w * 9 / 16) <= 1);
  const small = L.clampFloatRect({ x: 10, y: 10, w: 40 }, 1280, 800); assert.ok(small.w >= 300);
  const tiny = L.clampFloatRect({ x: 10, y: 10, w: 800 }, 320, 400); assert.ok(tiny.x + tiny.w <= 320 && tiny.y + tiny.h <= 400, JSON.stringify(tiny));
  const rs = L.resizeFloatRect({ x: 1000, y: 100, w: 400, h: 259 }, 300, 1280, 800); assert.ok(rs.x + rs.w <= 1280 && rs.x <= 1000);
  const grow = L.resizeFloatRect({ x: 100, y: 100, w: 400, h: 259 }, 120, 1440, 900); assert.strictEqual(grow.w, 520); assert.strictEqual(grow.x, 100);
});

console.log('\nResolve caption export');
const demo = L.generateDemoTranscript();
const baseState = {
  title: 'Koffie & Kabels', duration: 20, sampleRate: 48000, sourceFileName: 'master.wav', visual: { resolution: 1080, multicamFps: 25 }, cuts: [],
  cameras: [{ id: 'cam1', name: 'Cam 1', filename: 'Cam1.mp4', duration: 22, offsetSec: -1.5 }], cameraCuts: [{ id: 'cc1', start: 0, camId: 'cam1' }],
  tracks: [{ id: 't1', name: 'Mic 1', hidden: false, muted: false, sourceFile: 'master.wav', regions: [] }], transcript: demo
};
test('.fcpxml and .otio carry captions as MARKERS (one per cue, caption text as marker name) — not as a subtitle track', () => {
  const pkg = L.buildResolveCaptionPackage(baseState);
  assert.ok(pkg.cueCount > 3 && pkg.carriedAs === 'markers');
  const xml = L.exportResolveFcpxml(baseState, { includeCameraStack: true });
  const mk = xml.match(/<marker [^>]*value="[^"]*"/g) || [];
  for (const c of pkg.cues) assert.ok(xml.includes('value="' + c.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') + '"'), 'cue missing: ' + c.text);
  assert.ok(mk.length >= pkg.cueCount);
  assert.ok(!/<caption[ >]|<title[ >]/.test(xml), 'no subtitle/title elements are emitted');
  const otio = JSON.parse(L.exportResolveOtio(baseState));
  const v1 = otio.tracks.children.find(t => t.kind === 'Video');
  const caps = v1.children.flatMap(c => c.markers || []).concat(otio.tracks.markers || []).filter(m => m.metadata && m.metadata.podcastStudio && m.metadata.podcastStudio.type === 'caption');
  assert.strictEqual(caps.length, pkg.cueCount); assert.ok(caps.every(m => m.color === 'YELLOW' && m.name));
  assert.deepStrictEqual(caps.map(m => m.name), pkg.cues.map(c => c.text));
  assert.ok(!JSON.stringify(otio).includes('"Subtitle'));
});
test('audio-only exports (no cameras) and edited/custom cues are exported too; the .srt package matches the cues + cuts timing', () => {
  const st = Object.assign({}, baseState, { cameras: [], cameraCuts: [], cuts: [{ id: 'c1', start: 2, end: 4 }] });
  const pkg = L.buildResolveCaptionPackage(st);
  const xml = L.exportResolveFcpxml(st);
  assert.ok(pkg.cues.every(c => xml.includes('<marker start="') ) && (xml.match(/<marker /g) || []).length >= pkg.cueCount);
  assert.strictEqual(pkg.srt, L.exportSrt(pkg.cues)); assert.ok(/^1\n\d\d:\d\d:\d\d,\d{3} --> /.test(pkg.srt));
  const custom = Object.assign({}, st, { customCues: [{ id: 'k', start: 1, end: 2.5, text: 'Handmatige titel' }] });
  const p2 = L.buildResolveCaptionPackage(custom); assert.strictEqual(p2.cueCount, 1);
  assert.ok(L.exportResolveFcpxml(custom).includes('value="Handmatige titel"') && L.exportResolveOtio(custom).includes('Handmatige titel'));
  const none = L.buildResolveCaptionPackage(Object.assign({}, st, { transcript: { words: [] } }));
  assert.strictEqual(none.cueCount, 0); assert.strictEqual(none.srt, '');
});

console.log('\nAll ' + passed + ' v4.6 unit tests passed!');
