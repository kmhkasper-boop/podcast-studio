/* Podcast Studio v1.0 — Node Unit Tests for lib.js */
const assert = require('assert');
const L = require('./lib.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name);
    console.error(e);
    process.exitCode = 1;
  }
}

console.log('Running Podcast Studio lib.js unit tests...');

// 1. 16-bit & 24-bit PolyWAV parsing (14-ch, 16-ch, 20-ch RØDECaster Pro II layouts)
test('16-ch 24-bit RØDECaster Pro II PolyWAV parse + silent auto-hide + Main Mix auto-mute', () => {
  const sr = 48000, frames = 24000; // 0.5 s
  const chs = Array.from({ length: 16 }, () => new Float32Array(frames));
  // Mic 1 (ch 2) and Mic 2 (ch 3) active; Main Mix (ch 0,1) active; rest silent
  for (let i = 0; i < frames; i++) {
    const s1 = 0.25 * Math.sin(2 * Math.PI * 440 * i / sr);
    const s2 = 0.15 * Math.sin(2 * Math.PI * 660 * i / sr);
    chs[2][i] = s1;
    chs[3][i] = s2;
    chs[0][i] = s1 + s2;
    chs[1][i] = s1 + s2;
  }
  const buf = L.encodePolyWav(chs, sr, 24);
  const parsed = L.parseWav(buf);
  assert.strictEqual(parsed.numChannels, 16);
  assert.strictEqual(parsed.bitsPerSample, 24);
  assert.strictEqual(parsed.sampleRate, 48000);
  assert.strictEqual(parsed.totalFrames, frames);
  // Check sample fidelity within 24-bit tolerance
  let maxErr = 0;
  for (let i = 0; i < frames; i += 100) maxErr = Math.max(maxErr, Math.abs(parsed.channels[2][i] - chs[2][i]));
  assert.ok(maxErr < 1e-5, '24-bit sample error too large: ' + maxErr);

  const info = L.analyzeTracks(parsed);
  assert.ok(info.layoutName.includes('16-ch'), info.layoutName);
  assert.strictEqual(info.hasMainMix, true);
  const main = info.tracks.find(t => t.isMainMix);
  const m1 = info.tracks.find(t => t.name === 'Mic 1');
  const m2 = info.tracks.find(t => t.name === 'Mic 2');
  const m3 = info.tracks.find(t => t.name === 'Mic 3');
  assert.strictEqual(main.muted, true, 'Main Mix should be auto-muted when mics are active');
  assert.strictEqual(m1.hidden, false);
  assert.strictEqual(m2.hidden, false);
  assert.strictEqual(m3.isSilent, true);
  assert.strictEqual(m3.hidden, true, 'Silent Mic 3 should be auto-hidden');
  assert.strictEqual(info.activeCount, 2);
});

test('14-ch 16-bit RØDECaster Pro II PolyWAV parse', () => {
  const sr = 48000, frames = 9600;
  const chs = Array.from({ length: 14 }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    chs[2][i] = 0.3 * Math.sin(2 * Math.PI * 300 * i / sr);
    chs[0][i] = chs[1][i] = chs[2][i];
  }
  const parsed = L.parseWav(L.encodePolyWav(chs, sr, 16));
  assert.strictEqual(parsed.numChannels, 14);
  assert.strictEqual(parsed.bitsPerSample, 16);
  const info = L.analyzeTracks(parsed);
  assert.ok(info.layoutName.includes('14-ch'));
  assert.strictEqual(info.activeCount, 1);
  assert.strictEqual(info.tracks.find(t => t.name === 'Mic 1').hidden, false);
});

test('20-ch fw 1.7.3+ PolyWAV parse + dual-mono auto-collapse', () => {
  const sr = 48000, frames = 9600;
  const chs = Array.from({ length: 20 }, () => new Float32Array(frames));
  // Fader 1 (ch 2,3): identical dual-mono -> should collapse to 1 channel
  // Fader 2 (ch 4,5): true stereo (different L/R) -> should stay 2 channels
  for (let i = 0; i < frames; i++) {
    const mono = 0.2 * Math.sin(2 * Math.PI * 350 * i / sr);
    chs[2][i] = mono;
    chs[3][i] = mono;
    chs[4][i] = 0.2 * Math.sin(2 * Math.PI * 500 * i / sr);
    chs[5][i] = 0.2 * Math.cos(2 * Math.PI * 500 * i / sr);
    chs[0][i] = chs[2][i] + chs[4][i];
    chs[1][i] = chs[3][i] + chs[5][i];
  }
  const parsed = L.parseWav(L.encodePolyWav(chs, sr, 24));
  const info = L.analyzeTracks(parsed);
  assert.ok(info.layoutName.includes('20-ch'));
  const f1 = info.tracks.find(t => t.name === 'Fader 1');
  const f2 = info.tracks.find(t => t.name === 'Fader 2');
  const f3 = info.tracks.find(t => t.name === 'Fader 3');
  assert.strictEqual(f1.collapsedDualMono, true);
  assert.strictEqual(f1.channelCount, 1);
  assert.strictEqual(f2.collapsedDualMono, false);
  assert.strictEqual(f2.channelCount, 2);
  assert.strictEqual(f3.hidden, true);
});

// 2. Ripple cuts & per-track mute/duck regions
test('Ripple cut removes exact duration with smooth click-free crossfade', () => {
  const sr = 48000, dur = 4.0, frames = sr * dur;
  const sig = new Float32Array(frames);
  for (let i = 0; i < frames; i++) sig[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / sr);
  const tracks = [{ id: 't1', name: 'Host', muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, regions: [] }];
  const mix = L.renderMix(tracks, { t1: [sig] }, {
    sampleRate: sr,
    duration: dur,
    cuts: [{ id: 'c1', start: 1.0, end: 2.0 }]
  });
  assert.ok(Math.abs(mix.duration - 3.0) < 0.002, 'Expected 3.0s output, got ' + mix.duration);
  // Verify smooth boundary at 1.0s (sample 48000): no giant discontinuity (>0.15 jump in 1 sample)
  const boundary = sr;
  let maxJump = 0;
  for (let i = boundary - 10; i <= boundary + 10; i++) {
    maxJump = Math.max(maxJump, Math.abs(mix.left[i] - mix.left[i - 1]));
  }
  assert.ok(maxJump < 0.05, 'Click detected at ripple cut boundary: jump=' + maxJump);
});

test('Per-track mute/duck attenuates only target track while other speaker continues', () => {
  const sr = 48000, dur = 3.0, frames = sr * dur;
  const t1 = new Float32Array(frames);
  const t2 = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    t1[i] = 0.4 * Math.sin(2 * Math.PI * 300 * i / sr); // cough track
    t2[i] = 0.2 * Math.sin(2 * Math.PI * 500 * i / sr); // guest track
  }
  const tracks = [
    { id: 't1', name: 'Host', muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, regions: [{ id: 'r1', start: 1.0, end: 2.0, depthDb: -60 }] },
    { id: 't2', name: 'Guest', muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, regions: [] }
  ];
  // First verify t1 alone is attenuated by ~60 dB in [1.1s, 1.9s]
  const mixT1Only = L.renderMix([tracks[0]], { t1: [t1] }, { sampleRate: sr, duration: dur, cuts: [] });
  const beforeRms = L.computeRmsAndPeakDb(mixT1Only.left.subarray(Math.round(0.2 * sr), Math.round(0.8 * sr))).rmsDb;
  const mutedRms = L.computeRmsAndPeakDb(mixT1Only.left.subarray(Math.round(1.1 * sr), Math.round(1.9 * sr))).rmsDb;
  assert.ok(beforeRms - mutedRms > 55, 'Expected >55 dB mute attenuation, got ' + (beforeRms - mutedRms));

  // Verify combined mix still has Guest talking during [1.1s, 1.9s]
  const mixBoth = L.renderMix(tracks, { t1: [t1], t2: [t2] }, { sampleRate: sr, duration: dur, cuts: [] });
  const midRms = L.computeRmsAndPeakDb(mixBoth.left.subarray(Math.round(1.1 * sr), Math.round(1.9 * sr))).rmsDb;
  assert.ok(midRms > -20 && midRms < -14, 'Expected Guest level around -17 dBFS during Host mute, got ' + midRms);
});

// 3. ITU-R BS.1770-4 LUFS measurement & normalization accuracy
test('ITU-R BS.1770-4 LUFS normalization brings quiet (-28 LUFS) and loud (-10 LUFS) signals to -16.0 LUFS (±0.5 LU) & peak <= -0.9 dBTP', () => {
  const sr = 48000, dur = 4.0, frames = sr * dur;
  // Create a speech-like signal (multi-harmonic modulated tone)
  const makeSig = (amp) => {
    const a = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      const env = 0.65 + 0.35 * Math.sin(2 * Math.PI * 2.5 * t);
      a[i] = amp * env * (0.6 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 660 * t) + 0.1 * Math.sin(2 * Math.PI * 1400 * t));
    }
    return a;
  };

  // Calibrate quiet (~ -28 LUFS) and loud (~ -10 LUFS)
  const base = makeSig(0.2);
  const baseLufs = L.measureLufs(base, base, sr).integratedLufs;
  const quiet = makeSig(0.2 * L.dbToLin(-28 - baseLufs));
  const loud = makeSig(0.2 * L.dbToLin(-10 - baseLufs));

  const qIn = L.measureLufs(quiet, quiet, sr).integratedLufs;
  const lIn = L.measureLufs(loud, loud, sr).integratedLufs;
  assert.ok(Math.abs(qIn - (-28)) < 0.5, 'Quiet input should be ~ -28 LUFS, got ' + qIn);
  assert.ok(Math.abs(lIn - (-10)) < 0.5, 'Loud input should be ~ -10 LUFS, got ' + lIn);

  const qOut = L.processMastering(quiet, quiet, sr, { targetLufs: -16, truePeakCeilingDb: -1.0, highPass80: true, speechLeveler: true });
  const lOut = L.processMastering(loud, loud, sr, { targetLufs: -16, truePeakCeilingDb: -1.0, highPass80: true, speechLeveler: true });

  assert.ok(Math.abs(qOut.outputLufs - (-16)) <= 0.5, 'Quiet normalized LUFS out of range: ' + qOut.outputLufs);
  assert.ok(Math.abs(lOut.outputLufs - (-16)) <= 0.5, 'Loud normalized LUFS out of range: ' + lOut.outputLufs);
  assert.ok(qOut.outputPeakDb <= -0.9, 'Quiet peak exceeded ceiling: ' + qOut.outputPeakDb);
  assert.ok(lOut.outputPeakDb <= -0.9, 'Loud peak exceeded ceiling: ' + lOut.outputPeakDb);
});

// 4. Demo episode & .podcast.json round-trip
test('Demo episode generator produces valid 16-ch RØDECaster session', () => {
  const demo = L.generateDemoEpisode(48000);
  assert.strictEqual(demo.wavData.numChannels, 16);
  assert.strictEqual(demo.analyzed.activeCount, 2);
  assert.ok(demo.analyzed.hiddenCount >= 7);
});

test('.podcast.json serialization round-trip preserves cuts, regions, tracks, mastering, visual', () => {
  const orig = {
    title: 'Episode 42 — Studio Test',
    subtitle: 'With Special Guest',
    sourceInfo: { layoutName: 'RØDECaster Pro II (16-ch PolyWAV)', sampleRate: 48000, duration: 14 },
    cuts: [{ id: 'c1', start: 0.5, end: 1.25 }],
    tracks: [
      { id: 'trk_2', name: 'Host', muted: false, solo: false, hidden: false, gainDb: 1.5, autoLevel: true, color: '#ffb84d', regions: [{ id: 'r1', start: 6.2, end: 7.0, depthDb: -60 }] }
    ],
    mastering: { targetLufs: -14, truePeakCeilingDb: -1.0, highPass80: true, speechLeveler: false, normalize: true },
    visual: { bgPreset: 'amber', bgFit: 'fit', logoPos: 'bottom-left', logoSize: 22, logoOpacity: 85, showText: true, showWaveform: false, resolution: 720 }
  };
  const json = L.serializeProject(orig);
  const back = L.deserializeProject(json);
  assert.strictEqual(back.title, orig.title);
  assert.strictEqual(back.cuts.length, 1);
  assert.strictEqual(back.cuts[0].end, 1.25);
  assert.strictEqual(back.tracks[0].regions[0].depthDb, -60);
  assert.strictEqual(back.mastering.targetLufs, -14);
  assert.strictEqual(back.mastering.speechLeveler, false);
  assert.strictEqual(back.visual.logoPos, 'bottom-left');
  assert.strictEqual(back.visual.resolution, 720);
});

console.log('\nAll ' + passed + ' unit tests passed!');
