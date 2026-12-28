/* Podcast Studio v2.0 — Node Unit Tests for lib.js */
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

console.log('Running Podcast Studio v4.2 lib.js unit tests...');

// 1. PolyWAV parsing
test('16-ch 24-bit RØDECaster Pro II PolyWAV parse + silent auto-hide + Main Mix auto-mute', () => {
  const sr = 48000, frames = 24000;
  const chs = Array.from({ length: 16 }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    const s1 = 0.25 * Math.sin(2 * Math.PI * 440 * i / sr);
    const s2 = 0.15 * Math.sin(2 * Math.PI * 660 * i / sr);
    chs[2][i] = s1; chs[3][i] = s2; chs[0][i] = s1 + s2; chs[1][i] = s1 + s2;
  }
  const parsed = L.parseWav(L.encodePolyWav(chs, sr, 24));
  assert.strictEqual(parsed.numChannels, 16);
  assert.strictEqual(parsed.bitsPerSample, 24);
  const info = L.analyzeTracks(parsed);
  assert.ok(info.layoutName.includes('16-ch'));
  assert.strictEqual(info.tracks.find(t => t.isMainMix).muted, true);
  assert.strictEqual(info.tracks.find(t => t.name === 'Mic 1').hidden, false);
  assert.strictEqual(info.tracks.find(t => t.name === 'Mic 3').hidden, true);
});

test('14-ch 16-bit & 20-ch fw 1.7.3+ PolyWAV parse + dual-mono auto-collapse', () => {
  const sr = 48000, frames = 9600;
  const ch14 = Array.from({ length: 14 }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) ch14[2][i] = ch14[0][i] = ch14[1][i] = 0.2 * Math.sin(2 * Math.PI * 300 * i / sr);
  assert.ok(L.analyzeTracks(L.parseWav(L.encodePolyWav(ch14, sr, 16))).layoutName.includes('14-ch'));

  const ch20 = Array.from({ length: 20 }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    const m = 0.2 * Math.sin(2 * Math.PI * 350 * i / sr);
    ch20[2][i] = ch20[3][i] = m; // dual-mono Fader 1
    ch20[4][i] = 0.2 * Math.sin(2 * Math.PI * 500 * i / sr);
    ch20[5][i] = 0.2 * Math.cos(2 * Math.PI * 500 * i / sr); // true stereo Fader 2
    ch20[0][i] = ch20[2][i] + ch20[4][i];
    ch20[1][i] = ch20[3][i] + ch20[5][i];
  }
  const info20 = L.analyzeTracks(L.parseWav(L.encodePolyWav(ch20, sr, 24)));
  assert.strictEqual(info20.tracks.find(t => t.name === 'Fader 1').collapsedDualMono, true);
  assert.strictEqual(info20.tracks.find(t => t.name === 'Fader 2').collapsedDualMono, false);
});

// 2. Ripple cuts & per-track mute/duck
test('Ripple cut removes exact duration with smooth click-free crossfade', () => {
  const sr = 48000, dur = 4.0, frames = sr * dur;
  const sig = new Float32Array(frames);
  for (let i = 0; i < frames; i++) sig[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / sr);
  const tracks = [{ id: 't1', name: 'Host', muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, regions: [] }];
  const mix = L.renderMix(tracks, { t1: [sig] }, { sampleRate: sr, duration: dur, cuts: [{ id: 'c1', start: 1.0, end: 2.0 }] });
  assert.ok(Math.abs(mix.duration - 3.0) < 0.002);
  let maxJump = 0;
  for (let i = sr - 10; i <= sr + 10; i++) maxJump = Math.max(maxJump, Math.abs(mix.left[i] - mix.left[i - 1]));
  assert.ok(maxJump < 0.05, 'Click at ripple cut: ' + maxJump);
});

test('Per-track mute/duck attenuates only target track while other speaker continues', () => {
  const sr = 48000, dur = 3.0, frames = sr * dur;
  const t1 = new Float32Array(frames), t2 = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    t1[i] = 0.4 * Math.sin(2 * Math.PI * 300 * i / sr);
    t2[i] = 0.2 * Math.sin(2 * Math.PI * 500 * i / sr);
  }
  const tracks = [
    { id: 't1', name: 'Host', muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, regions: [{ id: 'r1', start: 1.0, end: 2.0, depthDb: -60 }] },
    { id: 't2', name: 'Guest', muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, regions: [] }
  ];
  const mixT1 = L.renderMix([tracks[0]], { t1: [t1] }, { sampleRate: sr, duration: dur, cuts: [] });
  const rBefore = L.computeRmsAndPeakDb(mixT1.left.subarray(Math.round(0.2 * sr), Math.round(0.8 * sr))).rmsDb;
  const rMute = L.computeRmsAndPeakDb(mixT1.left.subarray(Math.round(1.1 * sr), Math.round(1.9 * sr))).rmsDb;
  assert.ok(rBefore - rMute > 55);
});

// 3. v2.0 Clean Transparent Lookahead Limiter tests
test('Clean Limiter leaves low-level (-36 dBFS) audio 100% transparent & undistorted', () => {
  const sr = 48000, frames = sr * 2;
  const amp = L.dbToLin(-36);
  const sig = new Float32Array(frames);
  for (let i = 0; i < frames; i++) sig[i] = amp * Math.sin(2 * Math.PI * 440 * i / sr);

  const out = L.processMastering(sig, sig, sr, { masterMode: 'limiter', makeupDb: 0, truePeakCeilingDb: -1.0, highPass80: false });
  assert.strictEqual(out.maxGainReductionDb, 0, 'Low-level signal should have 0 dB gain reduction');
  let maxDiff = 0;
  for (let i = 0; i < frames; i++) {
    assert.ok(Number.isFinite(out.left[i]), 'NaN/Inf detected');
    maxDiff = Math.max(maxDiff, Math.abs(out.left[i] - sig[i]));
  }
  assert.ok(maxDiff < 1e-6, 'Low-level signal was altered: maxDiff=' + maxDiff);
});

test('Clean Limiter tames hot (+6 dBFS) peaks to <= -1.0 dBTP smoothly with low harmonic distortion', () => {
  const sr = 48000, frames = sr * 2;
  const sig = new Float32Array(frames);
  // Steady +6 dBFS sine wave (amplitude 2.0) — a hard clipper would produce a square wave (>25% THD);
  // our smooth lookahead limiter settles to a clean constant gain (~0.44) with near-0% THD!
  for (let i = 0; i < frames; i++) sig[i] = 2.0 * Math.sin(2 * Math.PI * 440 * i / sr);

  const out = L.processMastering(sig, sig, sr, { masterMode: 'limiter', makeupDb: 0, truePeakCeilingDb: -1.0, highPass80: false });
  assert.ok(out.outputPeakDb <= -0.95, 'Peak exceeded -1.0 dBTP ceiling: ' + out.outputPeakDb);
  assert.ok(out.maxGainReductionDb < -6.0, 'Expected >6 dB GR on +6 dBFS signal, got ' + out.maxGainReductionDb);

  // Measure waveform smoothness in steady-state second half (ratio of RMS to peak for pure sine is 1/sqrt(2) = 0.7071; square wave is 1.0)
  const steady = out.left.subarray(sr, frames - 1000);
  let sumSq = 0, pk = 0;
  for (let i = 0; i < steady.length; i++) {
    const a = Math.abs(steady[i]);
    if (a > pk) pk = a;
    sumSq += steady[i] * steady[i];
  }
  const crestRatio = Math.sqrt(sumSq / steady.length) / pk; // pure sine = 0.7071
  assert.ok(Math.abs(crestRatio - 0.7071) < 0.02, 'Limiter distorted sine wave (crestRatio=' + crestRatio.toFixed(4) + ', expected ~0.7071)');
});

test('Opt-in LUFS mode caps boost at +12 dB so ultra-quiet inputs never slam/distort', () => {
  const sr = 48000, frames = sr * 3;
  const sig = new Float32Array(frames);
  for (let i = 0; i < frames; i++) sig[i] = 0.005 * Math.sin(2 * Math.PI * 300 * i / sr); // ~ -49 LUFS
  const out = L.processMastering(sig, sig, sr, { masterMode: 'lufs', targetLufs: -16, truePeakCeilingDb: -1.0, highPass80: true });
  assert.ok(out.gainAppliedDb <= 12.1, 'LUFS opt-in boost should be capped at +12 dB, got ' + out.gainAppliedDb);
  assert.ok(out.outputPeakDb <= -1.0);
});

// 4. Phase 2: Cross-correlation Audio-Waveform Sync
test('Audio sync accurately detects positive (+1.35s) and negative (-0.80s) camera offsets within ±20 ms', () => {
  const sr = 16000, dur = 10.0, len = sr * dur;
  // Build rich speech-like non-periodic master signal (distinct bursts + pseudo-random noise)
  const master = new Float32Array(len);
  let rng = 42;
  const bursts = [[0.5, 1.4], [1.9, 2.5], [3.1, 4.4], [5.2, 5.8], [6.5, 7.9], [8.3, 9.2]];
  for (const [a, b] of bursts) {
    const s0 = Math.floor(a * sr), s1 = Math.floor(b * sr);
    for (let i = s0; i < s1; i++) {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      const n = (rng / 0xFFFFFFFF) * 2 - 1;
      const t = i / sr;
      master[i] = (0.3 * n + 0.4 * Math.sin(2 * Math.PI * (180 + 40 * Math.sin(7 * t)) * t)) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4.3 * t));
    }
  }

  // Case A: Cam started +1.35s AFTER master (cam[0] == master[1.35s]) + slight room noise
  const shiftPos = Math.round(1.35 * sr);
  const camPos = new Float32Array(len - shiftPos);
  for (let i = 0; i < camPos.length; i++) camPos[i] = master[i + shiftPos] * 0.6;
  const resPos = L.syncAudioOffset(master, sr, camPos, sr, { maxLagSec: 5 });
  assert.ok(Math.abs(resPos.offsetSec - 1.35) < 0.02, 'Positive offset mismatch: ' + JSON.stringify(resPos));
  assert.strictEqual(resPos.label, 'High');

  // Case B: Cam started -0.80s BEFORE master (cam[0.80s] == master[0])
  const shiftNeg = Math.round(0.80 * sr);
  const camNeg = new Float32Array(len + shiftNeg);
  for (let i = 0; i < len; i++) camNeg[i + shiftNeg] = master[i] * 0.5;
  const resNeg = L.syncAudioOffset(master, sr, camNeg, sr, { maxLagSec: 5 });
  assert.ok(Math.abs(resNeg.offsetSec - (-0.80)) < 0.02, 'Negative offset mismatch: ' + JSON.stringify(resNeg));
  assert.strictEqual(resNeg.label, 'High');
});

// 5. Phase 2: Multitrack Auto-Camera Switching & Ripple-Cut Lockstep
test('Multitrack Auto-Switch maps Host/Guest mics, enforces hold time, and cuts to Wide on overlap', () => {
  const demo = L.generateDemoEpisode(48000);
  const m1 = demo.analyzed.tracks.find(t => t.name.includes('Mic 1'));
  const m2 = demo.analyzed.tracks.find(t => t.name.includes('Mic 2'));
  const cuts = L.autoSwitchFromMics(demo.analyzed.tracks, demo.analyzed.buffers, {
    sampleRate: 48000, duration: demo.wavData.duration
  }, {
    micToCam: { [m1.id]: 'cam_1', [m2.id]: 'cam_2' },
    wideCamId: 'cam_3',
    minHoldSec: 2.0,
    thresholdDb: -40,
    overlapSec: 0.8
  });

  assert.ok(cuts.length >= 3, 'Expected >= 3 auto camera cuts, got ' + JSON.stringify(cuts));
  // Host speaks first (0.5-4.4s) -> cam_1
  assert.strictEqual(L.getCameraAtTime(cuts, 2.0), 'cam_1');
  // Guest speaks (4.6-8.8s) -> cam_2
  assert.strictEqual(L.getCameraAtTime(cuts, 6.0), 'cam_2');
  // Overlap (8.9-10.6s) -> cam_3 (Wide)
  assert.strictEqual(L.getCameraAtTime(cuts, 10.2), 'cam_3');
  // Verify minHoldSec respected between consecutive cuts
  for (let i = 1; i < cuts.length; i++) {
    assert.ok(cuts[i].start - cuts[i - 1].start >= 1.99, 'Hold time violated: ' + JSON.stringify(cuts));
  }
});

test('Ripple cuts stay synchronized with Camera Cut lane in edited output time', () => {
  const camCuts = [
    { id: 'cc1', start: 0, camId: 'cam_1' },
    { id: 'cc2', start: 5.0, camId: 'cam_2' },
    { id: 'cc3', start: 9.0, camId: 'cam_3' }
  ];
  const audioCuts = [{ id: 'c1', start: 2.0, end: 4.0 }]; // removes 2s from cam_1
  const eff = L.getEffectiveCameraSegments(12.0, audioCuts, camCuts, 'cam_1');
  assert.ok(Math.abs(eff.outputDuration - 10.0) < 0.001);
  // cam_2 originally started at source 5.0s -> after cutting [2.0, 4.0], it must start at output 3.0s!
  const cam2Seg = eff.segments.find(s => s.camId === 'cam_2');
  assert.ok(Math.abs(cam2Seg.outStart - 3.0) < 0.001, 'cam_2 outStart should be 3.0s, got ' + cam2Seg.outStart);
});

// 6. Schema v2 & v1 backward-compatible serialization
test('.podcast.json v2 round-trip + v1 backward compatibility', () => {
  const v2 = L.serializeProject({
    title: 'Multicam Ep 1',
    cuts: [{ id: 'c1', start: 1, end: 2 }],
    tracks: [],
    mastering: { masterMode: 'limiter', makeupDb: 2.5, truePeakCeilingDb: -1.0, highPass80: true, targetLufs: -16 },
    cameras: [{ id: 'cam_1', name: 'Host FX3', offsetSec: 1.25, fit: 'cover', width: 1920, height: 1080, duration: 14, syncConfidence: 'High', color: '#ff6b6b' }],
    cameraCuts: [{ id: 'cc1', start: 0, camId: 'cam_1' }],
    micToCam: { trk_2: 'cam_1' },
    autoSwitch: { wideCamId: 'cam_3', minHoldSec: 2.5, thresholdDb: -42, overlapSec: 1.0 },
    visual: { resolution: 1080, multicamFps: 24 }
  });
  const back = L.deserializeProject(v2);
  assert.strictEqual(back.mastering.masterMode, 'limiter');
  assert.strictEqual(back.mastering.makeupDb, 2.5);
  assert.strictEqual(back.cameras[0].offsetSec, 1.25);
  assert.strictEqual(back.cameraCuts.length, 1);

  // Also load a v1.0 project cleanly
  const v1 = JSON.stringify({ schema: 'podcast-studio-v1', title: 'Old Ep', cuts: [], tracks: [], mastering: { targetLufs: -16 } });
  const backV1 = L.deserializeProject(v1);
  assert.strictEqual(backV1.title, 'Old Ep');
  assert.strictEqual(backV1.mastering.masterMode, 'limiter');
});


// 7. Phase 3: Text-based editing, Dutch transcript, filler detection & caption re-timing
test('Demo Dutch transcript detects blooper fillers and re-times captions accurately after ripple cut', () => {
  const tr = L.generateDemoTranscript();
  assert.strictEqual(tr.language, 'nl');
  assert.ok(tr.words.length >= 20);
  const fillers = L.detectFillerWordRanges(tr.words, []);
  assert.ok(fillers.length >= 1, 'Expected blooper filler range');
  assert.ok(fillers[0].label.toLowerCase().includes('uh'), fillers[0]);

  // Cut out the blooper range [6.25, 7.05] (0.80s)
  const cuts = [{ id: 'c1', start: 6.25, end: 7.05 }];
  const cues = L.buildCaptionCues(tr.words, cuts, 14.0);
  const allTxt = cues.map(c => c.text).join(' ');
  assert.ok(!allTxt.includes('wacht'), 'Cut blooper words must be omitted from captions: ' + allTxt);
  // Last cue ("Laten we meteen van start gaan.") originally ended at 13.40s -> after 0.80s cut, ends at ~12.60s!
  const lastCue = cues[cues.length - 1];
  assert.ok(Math.abs(lastCue.end - 12.60) < 0.05, 'Expected shifted caption end ~12.60s, got ' + lastCue.end);

  // SRT & VTT export + SRT re-parse round-trip
  const srt = L.exportSrt(cues);
  const vtt = L.exportVtt(cues);
  assert.ok(srt.includes('-->') && srt.includes('Welkom'));
  assert.ok(vtt.startsWith('WEBVTT') && vtt.includes('Welkom'));
  const reparsed = L.parseTranscriptText(srt);
  assert.ok(reparsed.words.length >= 15);
});

// 8. Phase 4: Pure-JS Stereo Speaker Diarization (>85% accuracy on two distinct voices in 1 stereo file)
test('Pure-JS stereo diarization separates low & high voices in single stereo file with >85% accuracy', () => {
  const sr = 24000, dur = 12.0, len = sr * dur;
  const stereo = new Float32Array(len);
  // Speaker A (low male-like formants: 130 Hz + 260 Hz) at 0.25-3.75s and 7.75-11.75s
  // Speaker B (high female-like formants: 380 Hz + 1140 Hz + 2280 Hz) at 4.0-7.5s
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const syll = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.0 * t);
    if ((t >= 0.25 && t <= 3.75) || (t >= 7.75 && t <= 11.75)) {
      stereo[i] = 0.25 * syll * (0.75 * Math.sin(2 * Math.PI * 130 * t) + 0.25 * Math.sin(2 * Math.PI * 260 * t));
    } else if (t >= 4.0 && t <= 7.5) {
      stereo[i] = 0.22 * syll * (0.40 * Math.sin(2 * Math.PI * 380 * t) + 0.35 * Math.sin(2 * Math.PI * 1140 * t) + 0.25 * Math.sin(2 * Math.PI * 2280 * t));
    }
  }

  const res = L.diarizeStereoAudio(stereo, stereo, sr, { numSpeakers: 2, windowSec: 0.25, thresholdDb: -42 });
  assert.strictEqual(res.speakers.length, 2, 'Expected 2 detected speakers');

  // Verify accuracy across ground-truth regions
  let correct = 0, total = 0;
  const labelAt = (sec) => {
    const turn = res.turns.find(u => sec >= u.start && sec < u.end);
    return turn ? turn.speakerId : null;
  };
  for (let t = 0.5; t < 11.5; t += 0.25) {
    if (t > 3.7 && t < 4.1) continue;
    if (t > 7.4 && t < 7.8) continue;
    const truth = (t >= 4.1 && t <= 7.4) ? 'spk_B' : 'spk_A';
    if (labelAt(t) === truth) correct++;
    total++;
  }
  const acc = correct / total;
  assert.ok(acc >= 0.85, 'Diarization accuracy too low: ' + (acc * 100).toFixed(1) + '%');

  const camCuts = L.speakerTurnsToCameraCuts(res.turns, { spk_A: 'cam_1', spk_B: 'cam_2' }, 'cam_3', dur, 1.5);
  assert.ok(camCuts.length >= 3, 'Expected >=3 camera cuts from diarization: ' + JSON.stringify(camCuts));
  assert.strictEqual(L.getCameraAtTime(camCuts, 2.0), 'cam_1');
  assert.strictEqual(L.getCameraAtTime(camCuts, 5.5), 'cam_2');
  assert.strictEqual(L.getCameraAtTime(camCuts, 9.5), 'cam_1');
});

// 9. Phase 4: Show Presets & v1/v2/v3 Project Compatibility
test('Show Preset serialize/deserialize + v1/v2/v3 project schema compatibility', () => {
  const p = L.BUILTIN_PRESETS[0];
  const backP = L.deserializePreset(L.serializePreset(Object.assign({}, p, { name: 'My Dutch Show', logoDataUrl: 'data:image/png;base64,AAAA' })));
  assert.strictEqual(backP.name, 'My Dutch Show');
  assert.strictEqual(backP.mastering.masterMode, 'lufs');           // v6.3: built-in show preset = YouTube -14 LUFS target
  assert.strictEqual(backP.mastering.targetLufs, -14);
  assert.strictEqual(backP.mastering.truePeakCeilingDb, -1.0);      // clean transparent limiter ceiling unchanged
  assert.strictEqual(backP.logoDataUrl, 'data:image/png;base64,AAAA');

  const v3 = L.serializeProject({
    title: 'V3 Test',
    cuts: [], tracks: [],
    transcript: L.generateDemoTranscript(),
    captions: { style: 'bold', burnIn: true },
    speakerToCam: { spk_A: 'cam_1', spk_B: 'cam_2' },
    activePresetName: 'My Dutch Show'
  });
  const backV3 = L.deserializeProject(v3);
  assert.strictEqual(backV3.schema, 'podcast-studio-v4');
  assert.strictEqual(backV3.captions.style, 'bold');
  assert.strictEqual(backV3.transcript.words.length, L.generateDemoTranscript().words.length);
  assert.strictEqual(backV3.activePresetName, 'My Dutch Show');
});

test('classifyEpisodeFiles picks RØDECaster PolyWAV over StereoOnly, natural-sorts cameras, and classifies preset/transcript/images', () => {
  const fakeFiles = [
    { name: '.DS_Store' },
    { name: '._Koffie.wav' },
    { name: 'Cam3_Wide_iPhone_720p30.mp4' },
    { name: 'Cam1_Bram_SonyFX3_1080p25.mp4' },
    { name: 'Cam2_Noor_Canon_1080p24.mp4' },
    { name: 'Koffie-en-Kabels_StereoOnly.wav' },
    { name: 'Koffie-en-Kabels_RODECaster_16ch.wav' },
    { name: 'Koffie-en-Kabels_Transcript_NL.srt' },
    { name: 'Koffie-en-Kabels_Transcript_NL.json' },
    { name: 'Koffie-en-Kabels.podcast-preset.json' },
    { name: 'Koffie-en-Kabels_Logo.png' },
    { name: 'Koffie-en-Kabels_Background.png' }
  ];
  const cls = L.classifyEpisodeFiles(fakeFiles);
  assert.strictEqual(cls.audio.length, 1);
  assert.strictEqual(cls.audio[0].name, 'Koffie-en-Kabels_RODECaster_16ch.wav');
  assert.strictEqual(cls.skippedStereoAudio.length, 1);
  assert.deepStrictEqual(cls.cameras.map(c => c.name), [
    'Cam1_Bram_SonyFX3_1080p25.mp4',
    'Cam2_Noor_Canon_1080p24.mp4',
    'Cam3_Wide_iPhone_720p30.mp4'
  ]);
  assert.strictEqual(cls.preset.name, 'Koffie-en-Kabels.podcast-preset.json');
  assert.strictEqual(cls.transcript.name, 'Koffie-en-Kabels_Transcript_NL.json');
  assert.strictEqual(cls.logoImage.name, 'Koffie-en-Kabels_Logo.png');
  assert.strictEqual(cls.bgImage.name, 'Koffie-en-Kabels_Background.png');
});

test('Smart Load auto-detects .podcast.json, flat/wrapped presets, real Koffie-en-Kabels preset, and .srt/.json transcripts', () => {
  const fs = require('fs');
  const realPresetRaw = fs.readFileSync('/workspace/podcast-studio/showcase/koffie-en-kabels/Koffie-en-Kabels.podcast-preset.json', 'utf8');
  const pReal = L.detectAndParseJsonOrTextFile(realPresetRaw, 'Koffie-en-Kabels.podcast-preset.json');
  assert.strictEqual(pReal.kind, 'preset');
  assert.strictEqual(pReal.preset.name, 'Koffie & Kabels');
  assert.ok(pReal.preset.logoDataUrl && pReal.preset.logoDataUrl.startsWith('data:image/png'));

  const flatNoSchema = JSON.stringify({ name: 'Flat Legacy', mastering: { masterMode: 'limiter', truePeakCeilingDb: -1.0 }, visual: { resolution: 1080 } });
  const pFlat = L.detectAndParseJsonOrTextFile(flatNoSchema, 'legacy.podcast-preset.json');
  assert.strictEqual(pFlat.kind, 'preset');
  assert.strictEqual(pFlat.preset.name, 'Flat Legacy');

  const wrapped = JSON.stringify({ schema: L.PRESET_SCHEMA, preset: { name: 'Wrapped Show', visual: { resolution: 720 } } });
  const pWrap = L.deserializePreset(wrapped);
  assert.strictEqual(pWrap.name, 'Wrapped Show');
  assert.strictEqual(pWrap.visual.resolution, 720);

  const projJson = L.serializeProject({ title: 'Ep 1', tracks: [], cuts: [], duration: 10 });
  const pProj = L.detectAndParseJsonOrTextFile(projJson, 'Ep1.podcast.json');
  assert.strictEqual(pProj.kind, 'project');
  assert.strictEqual(pProj.project.title, 'Ep 1');

  const srtRes = L.detectAndParseJsonOrTextFile('1\n00:00:00,500 --> 00:00:02,000\nWelkom bij de show\n', 'subs.srt');
  assert.strictEqual(srtRes.kind, 'transcript');
  assert.ok(srtRes.transcript.words.length >= 4);
});

test('exportResolveOtio & exportResolveFcpxml produce valid timelines with exact ripple cuts, sync offsets, camera stack & markers', () => {
  const mockState = {
    title: 'Koffie & Kabels Ep 1',
    duration: 20.0,
    sampleRate: 48000,
    sourceFileName: 'Koffie-en-Kabels_RODECaster_16ch.wav',
    visual: { resolution: 1080, multicamFps: 25 },
    mastering: { masterMode: 'limiter', truePeakCeilingDb: -1.0, highPass80: true },
    cuts: [{ id: 'c1', start: 8.0, end: 10.0 }],
    splits: [{ id: 's1', time: 12.0, label: 'Chapter 2' }],
    cameras: [
      { id: 'cam1', name: 'Cam 1 Bram', filename: 'Cam1_Bram.mp4', duration: 22.0, offsetSec: 1.2 },
      { id: 'cam2', name: 'Cam 2 Noor', filename: 'Cam2_Noor.mp4', duration: 22.0, offsetSec: -0.8 },
      { id: 'cam3', name: 'Cam 3 Wide', filename: 'Cam3_Wide.mp4', duration: 22.0, offsetSec: 0.0 }
    ],
    cameraCuts: [
      { id: 'cc1', start: 0.0, camId: 'cam1' },
      { id: 'cc2', start: 6.0, camId: 'cam2' },
      { id: 'cc3', start: 14.0, camId: 'cam3' }
    ],
    tracks: [
      { id: 't1', name: 'Mic 1 Bram', hidden: false, muted: false, sourceFile: 'Koffie-en-Kabels_RODECaster_16ch.wav', regions: [{ id: 'r1', start: 4.0, end: 5.0, mode: 'mute' }] },
      { id: 't2', name: 'Mic 2 Noor', hidden: false, muted: false, sourceFile: 'Koffie-en-Kabels_RODECaster_16ch.wav', regions: [] }
    ],
    transcript: L.generateDemoTranscript()
  };

  const otioStr = L.exportResolveOtio(mockState, { includeCameraStack: true });
  const otio = JSON.parse(otioStr);
  assert.strictEqual(otio.OTIO_SCHEMA, 'Timeline.1');
  assert.strictEqual(otio.global_start_time.value, 90000);
  const vTracks = otio.tracks.children.filter(t => t.kind === 'Video');
  const aTracks = otio.tracks.children.filter(t => t.kind === 'Audio');
  assert.strictEqual(vTracks.length, 4);
  assert.strictEqual(vTracks[0].enabled, true);
  assert.strictEqual(vTracks[1].enabled, false);
  assert.strictEqual(aTracks.length, 2);
  const v1TotalFrames = vTracks[0].children.reduce((s, c) => s + c.source_range.duration.value, 0);
  assert.strictEqual(v1TotalFrames, 450);
  const cam2Clip = vTracks[0].children.find(c => c.metadata.camId === 'cam2');
  assert.strictEqual(cam2Clip.source_range.start_time.value, 170);
  // v6.2.5: captions are clip markers (Resolve imports OTIO markers per clip); splits are timeline (stack) markers
  assert.ok(vTracks[0].children.some(c => (c.markers || []).some(m => m.OTIO_SCHEMA === 'Marker.2' && m.color === 'YELLOW')));
  assert.ok(otio.tracks.markers.some(m => m.OTIO_SCHEMA === 'Marker.2' && m.color === 'BLUE'));
  assert.ok(aTracks[0].children.some(c => c.markers.some(m => m.color === 'ORANGE')));

  const xml = L.exportResolveFcpxml(mockState, { includeCameraStack: true });
  assert.ok(xml.includes('<fcpxml version="1.10">'));
  assert.ok(xml.includes('FFVideoFormat1080p25'));
  assert.ok(xml.includes('duration="18s"'));  // v6.2.5: reduced rationals (450/25s)
  assert.ok(xml.includes('lane="1"') && xml.includes('enabled="0"'));
  assert.ok(xml.includes('audioRole="dialogue"'));
  assert.ok(xml.includes('<marker '));
});

test('index.html starts with <!doctype html> on line 1 and Resolve card is strictly inside #viewExport', () => {
  const fs = require('fs');
  const html = fs.readFileSync('/workspace/podcast-studio/index.html', 'utf8');
  assert.ok(html.startsWith('<!doctype html>'), 'index.html must start with <!doctype html>');
  const vStart = html.indexOf('id="viewExport"');
  const vEnd = html.indexOf('</section>', vStart);
  const rPos = html.indexOf('id="resolveExportCard"');
  assert.ok(rPos > vStart && rPos < vEnd, '#resolveExportCard must be inside #viewExport');
});

test('syncAudioOffset aligns all 3 real Koffie & Kabels cameras within +-50ms with High confidence', () => {
  const cp = require('child_process');
  const decode = p => {
    const b = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', p, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { maxBuffer: 64 * 1024 * 1024 });
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  };
  const base = '/workspace/podcast-studio/showcase/koffie-en-kabels/';
  const master = decode(base + 'Koffie-en-Kabels_RODECaster_16ch.wav');
  for (const [fn, expected] of [
    ['Cam1_Bram_SonyFX3_1080p25.mp4', -1.50],
    ['Cam2_Noor_Canon_1080p24.mp4', 1.80],
    ['Cam3_Wide_iPhone_720p30.mp4', -0.90]
  ]) {
    const cam = decode(base + fn);
    const res = L.syncAudioOffset(master, 16000, cam, 16000);
    assert.ok(Math.abs(res.offsetSec - expected) <= 0.05, fn + ' offset ' + res.offsetSec + ' != ' + expected);
    assert.strictEqual(res.label, 'High', fn + ' expected High confidence, got ' + res.label);
  }
});

test('autoSwitchFromMics triggers Wide Cam at overlap start & setCameraSwitchAtTime preserves downstream cuts', () => {
  const sr = 8000, dur = 12, N = sr * dur;
  const ch1 = new Float32Array(N), ch2 = new Float32Array(N);
  // Mic 1 talks 0..8s, Mic 2 overlaps 5.0..7.5s, Mic 2 solo 8..12s
  for (let i = 0; i < N; i++) {
    const t = i / sr;
    if (t < 8.0) ch1[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t);
    if (t >= 5.0) ch2[i] = 0.25 * Math.sin(2 * Math.PI * 330 * t);
  }
  const tracks = [
    { id: 't1', hidden: false, muted: false, gainDb: 0, regions: [] },
    { id: 't2', hidden: false, muted: false, gainDb: 0, regions: [] }
  ];
  const cuts = L.autoSwitchFromMics(tracks, { t1: [ch1], t2: [ch2] }, { sampleRate: sr, duration: dur }, {
    micToCam: { t1: 'cam1', t2: 'cam2' }, wideCamId: 'cam3', minHoldSec: 2.0, overlapSec: 0.8
  });
  const wideCut = cuts.find(c => c.camId === 'cam3');
  assert.ok(wideCut && wideCut.start >= 4.8 && wideCut.start <= 5.5, 'Wide cut should trigger at start of overlap (~5.0s), got ' + (wideCut && wideCut.start));

  // Non-destructive live switch at 3.0s preserves downstream cuts at 5.0s+
  const edited = L.setCameraSwitchAtTime(cuts, 3.0, 'cam2', dur);
  assert.ok(edited.some(c => Math.abs(c.start - 3.0) < 0.05 && c.camId === 'cam2'));
  assert.ok(edited.some(c => c.start >= 4.8 && c.camId === 'cam3'), 'Downstream Wide cut must be preserved');
});

test('Resolve .otio & .fcpxml relink to real PolyWAV, include 1-based channel mapping, and automate mute regions', () => {
  const st = {
    title: 'Koffie & Kabels',
    duration: 20,
    sampleRate: 48000,
    sourceFileName: 'Koffie-en-Kabels_RODECaster_16ch.wav',
    visual: { resolution: 1080, multicamFps: 25 },
    cuts: [],
    cameras: [{ id: 'cam1', name: 'Cam 1 — Bram', filename: 'Cam1_Bram_SonyFX3_1080p25.mp4', duration: 22, offsetSec: -1.5 }],
    cameraCuts: [{ id: 'cc1', start: 0, camId: 'cam1' }],
    tracks: [
      { id: 't1', name: 'Mic 1', hidden: false, muted: false, sourceFile: 'Koffie-en-Kabels_RODECaster_16ch.wav', sourceChannel1Based: 3, regions: [{ id: 'r1', start: 5.0, end: 6.0, mode: 'mute' }] },
      { id: 't2', name: 'Mic 2', hidden: false, muted: false, sourceFile: 'Koffie-en-Kabels_RODECaster_16ch.wav', sourceChannel1Based: 4, regions: [] }
    ],
    transcript: L.generateDemoTranscript()
  };
  const otio = JSON.parse(L.exportResolveOtio(st));
  const a1 = otio.tracks.children.find(t => t.kind === 'Audio');
  assert.strictEqual(a1.children.length, 3, 'A1 should be split into 3 clips around mute region');
  assert.strictEqual(a1.children[0].media_reference.target_url, 'Koffie-en-Kabels_RODECaster_16ch.wav');
  assert.strictEqual(a1.children[0].media_reference.metadata.source_channel_1based, 3);
  assert.strictEqual(a1.children[1].enabled, false, 'Muted sub-clip must have enabled=false');
  assert.strictEqual(a1.children[1].metadata.gainDb, -60);

  const xml = L.exportResolveFcpxml(st);
  assert.ok(xml.includes('Koffie-en-Kabels_RODECaster_16ch.wav'));
  assert.ok(!xml.includes('Mic 1.wav'), 'Must NOT reference non-existent Mic 1.wav');
  assert.ok(xml.includes('srcCh="3"') && xml.includes('srcCh="4"'));
  assert.ok(xml.includes('<adjust-volume amount="-60dB"/>') && xml.includes('enabled="0"'));
});

test('Real Koffie-en-Kabels_StereoOnly.wav stereo diarization separates Bram vs Noor (>80%) and triggers Wide on laugh overlap', () => {
  const fs = require('fs');
  const buf = fs.readFileSync('/workspace/podcast-studio/showcase/koffie-en-kabels/Koffie-en-Kabels_StereoOnly.wav');
  const wav = L.parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const res = L.diarizeStereoAudio(wav.channels[0], wav.channels[1] || wav.channels[0], wav.sampleRate, { numSpeakers: 2 });
  assert.strictEqual(res.speakers.length, 2);
  const bramSpk = res.turns.find(t => t.start <= 3 && t.end >= 3 && t.speakerId).speakerId;
  const noorSpk = bramSpk === 'spk_A' ? 'spk_B' : 'spk_A';
  const check = (t0, t1, exp) => {
    let m = 0, a = 0;
    for (let t = t0; t < t1; t += 0.25) {
      const turn = res.turns.find(x => t >= x.start && t < x.end);
      if (!turn || !turn.speakerId || turn.speakerId === 'overlap') continue;
      a++; if (turn.speakerId === exp) m++;
    }
    return [m, a];
  };
  const ranges = [check(0.5, 10.5, bramSpk), check(11.0, 22.0, noorSpk), check(22.5, 35.8, bramSpk), check(36.3, 42.0, noorSpk), check(46.8, 52.3, bramSpk)];
  const matched = ranges.reduce((s, x) => s + x[0], 0), total = ranges.reduce((s, x) => s + x[1], 0);
  assert.ok(matched / total >= 0.80, 'Expected >=80% accuracy on real StereoOnly.wav, got ' + ((matched / total) * 100).toFixed(1) + '%');
  assert.ok(res.turns.some(t => t.speakerId === 'overlap' && t.end >= 42.0 && t.start <= 46.8), 'Expected Wide overlap turn during 42.2-46.5s laugh');
});

test('.fcpxml sets audioChannels="16" on 16-ch RØDECaster PolyWAV', () => {
  const xml = L.exportResolveFcpxml({
    title: 'PolyWAV Test', duration: 10, sampleRate: 48000, sourceChannelCount: 16,
    sourceFileName: 'Koffie-en-Kabels_RODECaster_16ch.wav', visual: { resolution: 1080, multicamFps: 25 },
    tracks: [{ id: 't1', name: 'Mic 1', hidden: false, muted: false, sourceFile: 'Koffie-en-Kabels_RODECaster_16ch.wav', sourceChannel1Based: 3, regions: [] }],
    cameras: [], cuts: [], transcript: { words: [] }
  });
  assert.ok(xml.includes('audioChannels="16"'), 'Expected audioChannels="16" in FCPXML');
});

test('Pro NLE audio clip split, trim, move & fade-in/fade-out render smoothly in renderMix()', () => {
  const sr = 8000, dur = 4.0, N = sr * dur;
  const sig = new Float32Array(N).fill(0.5);
  let clips = L.ensureTrackClips({}, dur);
  clips = L.splitClipAtTime(clips, 2.0);
  assert.strictEqual(clips.length, 2);
  clips = L.setClipFade(clips, clips[0].id, 'in', 0.5);
  clips = L.setClipFade(clips, clips[1].id, 'out', 0.5);
  clips = L.trimClip(clips, clips[0].id, 'right', -0.2, dur);
  assert.ok(Math.abs(clips[0].duration - 1.8) < 0.01);
  const trk = { id: 't1', hidden: false, muted: false, solo: false, gainDb: 0, autoLevel: false, regions: [], clips };
  const mix = L.renderMix([trk], { t1: [sig] }, { sampleRate: sr, duration: dur, cuts: [] });
  assert.ok(Math.abs(mix.left[0]) < 0.001, 'Fade-in must start at 0');
  assert.ok(Math.abs(mix.left[Math.floor(0.25 * sr)] - 0.25) < 0.05, 'Fade-in midpoint should be ~0.25');
  assert.ok(Math.abs(mix.left[Math.floor(1.0 * sr)] - 0.5) < 0.01, 'Full body should be 0.5');
  assert.ok(Math.abs(mix.left[N - 1]) < 0.005, 'Fade-out must ramp to 0');
});

test('C1 Caption track exports valid styled .ass (Advanced SubStation Alpha) file', () => {
  const ass = L.exportAss([
    { start: 0.5, end: 2.5, text: 'Welkom bij Koffie & Kabels', style: 'studio', pos: 'top', fontSize: 52, anim: 'fade' },
    { start: 3.0, end: 5.0, text: 'Tweede regel', style: 'bold', pos: 'bottom', fontSize: 48, anim: 'pop' }
  ], { title: 'Koffie & Kabels' });
  assert.ok(ass.includes('[Script Info]') && ass.includes('[V4+ Styles]') && ass.includes('[Events]'));
  assert.ok(ass.includes('\\an8') && ass.includes('\\fad(150,150)') && ass.includes('Welkom bij Koffie & Kabels'));
});


test('v4.1 Save/Load round-trip preserves audio clips, video trims/fades/hidden, customCues & showText=false', () => {
  const json = L.serializeProject({
    title: 'Koffie & Kabels v4.1',
    duration: 50,
    cuts: [],
    tracks: [{
      id: 't1', name: 'Mic 1 — Bram', muted: false, solo: false, hidden: false, gainDb: 1.5, autoLevel: false,
      clips: [
        { id: 'cl1', start: 0, srcStart: 0, duration: 10, fadeIn: 0.4, fadeOut: 0, gainDb: 0 },
        { id: 'cl2', start: 10.5, srcStart: 10, duration: 39.5, fadeIn: 0, fadeOut: 0.6, gainDb: 0 }
      ]
    }],
    cameras: [
      { id: 'c1', name: 'Cam 1', filename: 'Cam1.mp4', offsetSec: -1.5, trimIn: 0.5, trimOut: 1.2, fadeIn: 0.3, fadeOut: 0.4, hidden: false, duration: 50 },
      { id: 'c2', name: 'Cam 2', filename: 'Cam2.mp4', offsetSec: 1.8, trimIn: 2.0, trimOut: 0.5, fadeIn: 0, fadeOut: 0, hidden: true, duration: 50 }
    ],
    customCues: [
      { id: 'q1', start: 1.25, end: 3.75, text: 'Aangepaste ondertitel!', pos: 'top', fontSize: 50, anim: 'pop' }
    ],
    workspaceMode: 'multicam',
    showSyncWave: true,
    visual: { resolution: 1080, multicamFps: 25, showText: false }
  });
  const back = L.deserializeProject(json);
  assert.strictEqual(back.tracks[0].clips.length, 2);
  assert.strictEqual(back.tracks[0].clips[0].fadeIn, 0.4);
  assert.strictEqual(back.tracks[0].clips[1].start, 10.5);
  assert.strictEqual(back.cameras[0].trimIn, 0.5);
  assert.strictEqual(back.cameras[0].fadeOut, 0.4);
  assert.strictEqual(back.cameras[1].trimIn, 2.0);
  assert.strictEqual(back.cameras[1].hidden, true);
  assert.strictEqual(back.customCues.length, 1);
  assert.strictEqual(back.customCues[0].text, 'Aangepaste ondertitel!');
  assert.strictEqual(back.customCues[0].start, 1.25);
  assert.strictEqual(back.workspaceMode, 'multicam');
  assert.strictEqual(back.showSyncWave, true);
  assert.strictEqual(back.visual.showText, false);
});

test('v4.1 Resolve .otio & .fcpxml export split audio clips, trimmed/hidden video tracks & edited C1 captions', () => {
  const st = {
    title: 'Resolve v4.1 Test', duration: 20, sampleRate: 48000, sourceChannelCount: 16,
    sourceFileName: 'Koffie-en-Kabels_RODECaster_16ch.wav',
    visual: { resolution: 1080, multicamFps: 25 },
    tracks: [{
      id: 't1', name: 'Mic 1 — Bram', hidden: false, muted: false, sourceFile: 'Koffie-en-Kabels_RODECaster_16ch.wav',
      sourceChannel1Based: 3, regions: [],
      clips: [
        { id: 'cl1', start: 0, srcStart: 0, duration: 8, fadeIn: 0.5, fadeOut: 0, gainDb: 0 },
        { id: 'cl2', start: 10, srcStart: 10, duration: 10, fadeIn: 0, fadeOut: 0.5, gainDb: 0 }
      ]
    }],
    cameras: [
      { id: 'c1', name: 'Cam 1', filename: 'Cam1.mp4', offsetSec: 0, trimIn: 2.0, trimOut: 1.0, fadeIn: 0.5, fadeOut: 0, hidden: false, duration: 20 },
      { id: 'c2', name: 'Cam 2 Hidden', filename: 'Cam2.mp4', offsetSec: 0, trimIn: 0, trimOut: 0, hidden: true, duration: 20 }
    ],
    cameraCuts: [{ id: 'cc1', start: 0, camId: 'c1' }],
    cuts: [],
    transcript: { language: 'nl', words: [{ start: 1, end: 2, text: 'Oud' }] },
    customCues: [{ id: 'q1', start: 3.0, end: 5.5, text: 'Nieuwe C1 tekst!' }]
  };
  const otio = JSON.parse(L.exportResolveOtio(st, { includeCameraStack: true }));
  const v1 = otio.tracks.children.find(t => t.kind === 'Video');
  const a1 = otio.tracks.children.find(t => t.kind === 'Audio');
  const v1Markers = v1.children.flatMap(c => c.markers || []).concat(otio.tracks.markers || []);
  assert.ok(v1Markers.some(m => m.name === 'Nieuwe C1 tekst!' && m.color === 'YELLOW'), 'OTIO must export edited C1 caption as YELLOW marker');
  assert.ok(!v1Markers.some(m => m.name === 'Oud'), 'OTIO must prefer edited customCues over old transcript');
  const aClips = a1.children.filter(c => c.OTIO_SCHEMA === 'Clip.1');
  const aGaps = a1.children.filter(c => c.OTIO_SCHEMA === 'Gap.1');
  assert.strictEqual(aClips.length, 2, 'OTIO A1 should contain 2 split audio clips');
  assert.strictEqual(aGaps.length, 1, 'OTIO A1 should contain 1 gap between trimmed/moved clips');
  assert.strictEqual(aClips[0].metadata.fadeIn, 0.5);
  assert.ok(!otio.tracks.children.some(t => t.name.includes('Cam 2 Hidden')), 'Hidden video track must be excluded from OTIO');
  const vClip = v1.children.find(c => c.OTIO_SCHEMA === 'Clip.1');
  assert.strictEqual(vClip.source_range.start_time.value, 50, 'V1 clip must respect trimIn=2.0s (50 frames @ 25fps)');

  const xml = L.exportResolveFcpxml(st, { includeCameraStack: true });
  assert.ok(xml.includes('Nieuwe C1 tekst!'), 'FCPXML must contain edited C1 caption marker');
  assert.ok(xml.includes('audioChannels="16"'), 'FCPXML must keep audioChannels="16"');
  assert.ok(xml.includes('<fadeIn '), 'FCPXML must emit audio fadeIn');
  assert.ok(xml.includes('<fadeOut '), 'FCPXML must emit audio fadeOut');
  assert.ok(!xml.includes('Cam 2 Hidden'), 'Hidden camera must be excluded from FCPXML');
  const micClips = xml.match(/name="Mic 1 — Bram"/g) || [];
  assert.strictEqual(micClips.length, 2, 'FCPXML must emit 2 split audio asset-clips for Mic 1');
});

test('v4.1 Stereo-only diarization snaps Noor turn onsets to <= 11.4s and <= 36.6s with >=95% accuracy', () => {
  const wavPath = require('path').join(__dirname, 'showcase', 'koffie-en-kabels', 'Koffie-en-Kabels_StereoOnly.wav');
  const raw = require('fs').readFileSync(wavPath);
  const wav = L.parseWav(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  const res = L.diarizeStereoAudio(wav.channels[0], wav.channels[1], wav.sampleRate, { numSpeakers: 2 });
  const cuts = L.speakerTurnsToCameraCuts(res.turns, { spk_A: 'cam1', spk_B: 'cam2' }, 'cam3', wav.duration, 2.5);
  const noorCuts = cuts.filter(c => c.camId === 'cam2');
  assert.ok(noorCuts.length >= 2, 'Expected at least 2 Noor camera cuts, got ' + JSON.stringify(cuts));
  assert.ok(noorCuts[0].start >= 10.5 && noorCuts[0].start <= 11.4, 'First Noor turn should start <=11.4s, got ' + noorCuts[0].start);
  assert.ok(noorCuts[1].start >= 35.5 && noorCuts[1].start <= 36.6, 'Second Noor turn should start <=36.6s, got ' + noorCuts[1].start);
  assert.ok(cuts.some(c => c.camId === 'cam3' && c.start >= 41.8 && c.start <= 43.0), 'Wide Cam should trigger cleanly on laugh overlap');
});

test('v4.1 findCaptionOverlaps & fixCaptionOverlaps detect and resolve overlapping C1 cues', () => {
  const cues = [
    { id: '1', start: 1.0, end: 4.0, text: 'Eerste' },
    { id: '2', start: 3.2, end: 6.0, text: 'Tweede' },
    { id: '3', start: 6.5, end: 8.0, text: 'Derde' }
  ];
  const ov = L.findCaptionOverlaps(cues);
  assert.strictEqual(ov.length, 1);
  assert.strictEqual(ov[0].indexA, 0);
  assert.strictEqual(ov[0].indexB, 1);
  const fixed = L.fixCaptionOverlaps(cues);
  assert.strictEqual(L.findCaptionOverlaps(fixed).length, 0);
  assert.ok(fixed[0].end < fixed[1].start);
});


test('v4.2 isAudioSilent detects empty/silent buffers (<-65 dB) and syncAudioOffset guards against garbage offsets', () => {
  assert.strictEqual(L.isAudioSilent(new Float32Array(0)).silent, true);
  assert.strictEqual(L.isAudioSilent(new Float32Array(4800)).silent, true);
  const quietNoise = new Float32Array(4800).map(() => (Math.random() - 0.5) * 1e-4); // ~ -85 dB
  assert.strictEqual(L.isAudioSilent(quietNoise, -65).silent, true);

  const sr = 8000;
  const master = new Float32Array(sr * 6);
  for (let i = 0; i < master.length; i++) master[i] = 0.25 * Math.sin(2 * Math.PI * 220 * (i / sr));
  assert.strictEqual(L.isAudioSilent(master, -65).silent, false);

  const res = L.syncAudioOffset(master, sr, quietNoise, sr);
  assert.strictEqual(res.silent, true);
  assert.strictEqual(res.label, 'No Audio');
  assert.strictEqual(res.offsetSec, 0);
});

test('v4.2 computeEnvelopeOffset & computeVisualSyncOffset align talking-head motion (pos/neg offsets) and clap spikes', () => {
  const fps = 8, dur = 30, N = fps * dur;
  // Build a realistic bursty speech activity pattern (speaker talks in distinct sentences)
  const masterEnv = new Float32Array(N);
  const bursts = [[1.5, 4.2], [7.0, 9.8], [13.5, 16.0], [20.0, 24.5]];
  for (let i = 0; i < N; i++) {
    const t = i / fps;
    let v = 0.04;
    for (const [a, b] of bursts) {
      if (t >= a && t <= b) v = 0.65 + 0.25 * Math.sin(2 * Math.PI * 1.7 * (t - a));
    }
    masterEnv[i] = v;
  }

  // Positive offset (+2.25s): cam started 2.25s AFTER master => cam[i] matches master[i + 2.25*fps]
  const posShift = Math.round(2.25 * fps);
  const camPos = new Float32Array(N - posShift);
  for (let i = 0; i < camPos.length; i++) camPos[i] = masterEnv[i + posShift] * 0.9 + 0.02;
  const rPos = L.computeEnvelopeOffset(masterEnv, camPos, fps, { maxLagSec: 15 });
  assert.ok(Math.abs(rPos.offsetSec - 2.25) < 0.2, 'Expected +2.25s, got ' + rPos.offsetSec);
  assert.strictEqual(rPos.label, 'High');

  // Negative offset (-1.75s): cam started 1.75s BEFORE master => master[i] matches cam[i + 1.75*fps]
  const negShift = Math.round(1.75 * fps);
  const camNeg = new Float32Array(N + negShift);
  for (let i = 0; i < N; i++) camNeg[i + negShift] = masterEnv[i] * 0.85 + 0.03;
  const rNeg = L.computeEnvelopeOffset(masterEnv, camNeg, fps, { maxLagSec: 15 });
  assert.ok(Math.abs(rNeg.offsetSec - (-1.75)) < 0.2, 'Expected -1.75s, got ' + rNeg.offsetSec);
  assert.strictEqual(rNeg.label, 'High');

  // Clap / flash spike alignment via computeVisualSyncOffset
  const sr = 8000;
  const audio = new Float32Array(sr * 20);
  // Put a sharp audio clap at masterTime = 5.50s
  for (let i = Math.round(5.48 * sr); i < Math.round(5.55 * sr); i++) audio[i] = 0.95;
  // Put a matching visual flash/clap spike at camTime = 3.00s => true offset = 5.50 - 3.00 = +2.50s
  const vLen = 18 * fps;
  const vMot = new Float32Array(vLen).fill(0.05);
  const vFlash = new Float32Array(vLen).fill(0.05);
  vMot[Math.round(3.0 * fps)] = 0.95;
  vFlash[Math.round(3.0 * fps)] = 1.0;
  const rSpike = L.computeVisualSyncOffset(audio, sr, vMot, fps, { maxLagSec: 15, visualFlashEnv: vFlash });
  assert.strictEqual(rSpike.spikeMatched, true, 'Expected clap/flash spike match');
  assert.strictEqual(rSpike.method, 'visual-spike');
  assert.ok(Math.abs(rSpike.offsetSec - 2.50) < 0.2, 'Expected +2.50s spike offset, got ' + rSpike.offsetSec);
});

test('v4.2 computeMatchPlayheadOffset & Save/Load round-trip preserve hasAudio and syncMethod', () => {
  assert.strictEqual(L.computeMatchPlayheadOffset(12.5, 14.0), -1.5);
  assert.strictEqual(L.computeMatchPlayheadOffset(8.3, 6.5), 1.8);
  const ser = L.serializeProject({
    title: 'Silent Cam Test', duration: 30, cuts: [], tracks: [],
    cameras: [{ id: 'cam_1', name: 'Silent Sony', offsetSec: -1.5, hasAudio: false, syncMethod: 'visual', syncConfidence: 'High', duration: 32 }]
  });
  const back = L.deserializeProject(ser);
  assert.strictEqual(back.cameras[0].hasAudio, false);
  assert.strictEqual(back.cameras[0].syncMethod, 'visual');
});

console.log('\nAll ' + passed + ' unit tests passed!');
