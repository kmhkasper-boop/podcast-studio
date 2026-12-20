/* Podcast Studio v5.0 unit tests — per-track clip split / delete / independent fades, vertical zoom, wheel intent, project round trip */
const assert = require('assert');
const L = require('./lib.js');
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); } }
const SR = 8000;
const ones = sec => [new Float32Array(Math.round(SR * sec)).fill(1)];
function render(tracks, buffers, dur, cuts) { return L.renderMix(tracks, buffers, { sampleRate: SR, duration: dur, cuts: cuts || [] }); }
const trk = (id, extra) => Object.assign({ id, name: id, muted: false, solo: false, hidden: false, gainDb: 0, autoLevel: false, color: '#fff', regions: [] }, extra || {});

test('vertical track zoom clamps to 48..180 px and steps like Resolve (wheel up = taller)', () => {
  assert.strictEqual(L.TRACK_H_MIN, 48); assert.strictEqual(L.TRACK_H_MAX, 180); assert.strictEqual(L.TRACK_H_DEFAULT, 84);
  assert.strictEqual(L.clampTrackHeight(10), 48); assert.strictEqual(L.clampTrackHeight(999), 180); assert.strictEqual(L.clampTrackHeight('abc'), 84); assert.strictEqual(L.clampTrackHeight(100.4), 100);
  assert.ok(L.stepTrackHeight(84, -100) > 84); assert.ok(L.stepTrackHeight(84, 100) < 84);
  assert.strictEqual(L.stepTrackHeight(180, -100), 180); assert.strictEqual(L.stepTrackHeight(48, 100), 48);
  let h = 84; for (let i = 0; i < 80; i++) h = L.stepTrackHeight(h, -120); assert.strictEqual(h, 180);
  for (let i = 0; i < 80; i++) h = L.stepTrackHeight(h, 3); assert.strictEqual(h, 48);
});
test('scroll-wheel intent: Cmd/Ctrl = horizontal zoom, Alt/Option = vertical track zoom, plain wheel scrolls normally', () => {
  assert.strictEqual(L.timelineWheelIntent({ ctrlKey: true }), 'h-zoom'); assert.strictEqual(L.timelineWheelIntent({ metaKey: true }), 'h-zoom');
  assert.strictEqual(L.timelineWheelIntent({ altKey: true }), 'v-zoom'); assert.strictEqual(L.timelineWheelIntent({ altKey: true, ctrlKey: true }), 'h-zoom'); assert.strictEqual(L.timelineWheelIntent({}), 'none');
});
test('Split Track splits ONLY the chosen track at the playhead into two independent clips', () => {
  const music = trk('music'), voice = trk('voice');
  const r = L.splitTrackClip(music, 12, 60); music.clips = r.clips;
  assert.ok(r.split); assert.strictEqual(music.clips.length, 2); assert.strictEqual(voice.clips, undefined, 'other tracks untouched');
  const [a, b] = music.clips; assert.strictEqual(a.start, 0); assert.strictEqual(a.duration, 12); assert.strictEqual(b.start, 12); assert.strictEqual(b.duration, 48); assert.strictEqual(b.srcStart, 12);
  assert.notStrictEqual(a.id, b.id); assert.strictEqual(r.leftId, a.id); assert.strictEqual(r.rightId, b.id);
  assert.strictEqual(L.splitTrackClip(music, 0.05, 60).split, false, 'too close to the clip edge'); assert.strictEqual(L.splitTrackClip(music, 59.95, 60).split, false);
  const r2 = L.splitTrackClip(music, 40, 60); assert.ok(r2.split); assert.strictEqual(r2.clips.length, 3); assert.deepStrictEqual(r2.clips.map(c => [c.start, c.duration]), [[0, 12], [12, 28], [40, 20]]);
  assert.strictEqual(L.clipAtTime(r2.clips, 13).start, 12); assert.strictEqual(L.clipAtTime(r2.clips, 100), null);
});
test('delete a clip: the rest of a music bed goes silent in the mix, other clips + tracks keep playing; last clip is protected', () => {
  const music = trk('music'), voice = trk('voice');
  const s = L.splitTrackClip(music, 4, 10); music.clips = s.clips;
  const del = L.deleteClip(music.clips, s.rightId); assert.ok(del.deleted); music.clips = del.clips; assert.strictEqual(music.clips.length, 1);
  assert.strictEqual(L.deleteClip(music.clips, music.clips[0].id).deleted, false, 'cannot delete the only clip'); assert.strictEqual(L.deleteClip(music.clips, 'nope').deleted, false);
  const m = render([music, voice], { music: ones(10), voice: ones(10) }, 10), at = sec => m.left[Math.round(sec * SR)];
  assert.ok(Math.abs(at(2) - 2) < 0.05, 'music + voice before the cut'); assert.ok(Math.abs(at(7) - 1) < 0.05, 'only the voice after the deleted clip'); assert.strictEqual(music.clips[0].duration, 4);
});
test('independent fade-out on a split music clip follows the half-cosine curve and does not touch other tracks or clips', () => {
  const music = trk('music');
  const s = L.splitTrackClip(music, 6, 10); music.clips = L.setClipFade(L.deleteClip(s.clips, s.rightId).clips, s.leftId, 'out', 2);
  const clip = music.clips[0]; assert.strictEqual(clip.fadeOut, 2); assert.strictEqual(clip.fadeIn, 0);
  const m = render([music], { music: ones(10) }, 10), at = sec => m.left[Math.round(sec * SR)];
  assert.ok(Math.abs(at(3) - 1) < 0.01, 'full level before the fade'); assert.ok(Math.abs(at(4.01) - 1) < 0.01);
  for (const t of [4.5, 5, 5.5, 5.9]) assert.ok(Math.abs(at(t) - L.clipFadeGainAt(clip, t)) < 0.01, 'mixer matches clipFadeGainAt @' + t);
  assert.ok(Math.abs(at(5) - 0.5) < 0.02, 'half-way through the fade = -6 dB (0.5 amplitude)'); assert.ok(at(5.95) < 0.02); assert.strictEqual(at(7), 0);
  // a voice track with its own (different) fade is independent
  const voice = trk('voice', { clips: [{ id: 'v1', start: 0, srcStart: 0, duration: 10, fadeIn: 1, fadeOut: 0, gainDb: 0 }] });
  const mv = render([music, voice], { music: ones(10), voice: ones(10) }, 10);
  assert.ok(Math.abs(mv.left[Math.round(0.5 * SR)] - (L.clipFadeGainAt(music.clips[0], 0.5) + L.clipFadeGainAt(voice.clips[0], 0.5))) < 0.02);
  assert.ok(Math.abs(mv.left[Math.round(5 * SR)] - (0.5 + 1)) < 0.03);
});
test('clip fade gain: fade in, fade out, both, clamped to half the clip, zero outside', () => {
  const c = { start: 10, duration: 8, fadeIn: 2, fadeOut: 3, srcStart: 0, gainDb: 0 };
  assert.strictEqual(L.clipFadeGainAt(c, 9), 0); assert.strictEqual(L.clipFadeGainAt(c, 19), 0);
  assert.ok(L.clipFadeGainAt(c, 10) < 1e-9); assert.ok(Math.abs(L.clipFadeGainAt(c, 11) - 0.5) < 1e-9); assert.strictEqual(L.clipFadeGainAt(c, 13), 1); assert.ok(Math.abs(L.clipFadeGainAt(c, 16.5) - 0.5) < 1e-9);
  const sh = { start: 0, duration: 2, fadeIn: 5, fadeOut: 5 }; assert.ok(Math.abs(L.clipFadeGainAt(sh, 0.5) - 0.5) < 1e-9 && Math.abs(L.clipFadeGainAt(sh, 1) - 1) < 1e-9, 'fades are clamped to half the clip so they never overlap');
  const clips = L.setClipFade([{ id: 'a', start: 0, srcStart: 0, duration: 4, fadeIn: 0, fadeOut: 0 }], 'a', 'out', 99); assert.strictEqual(clips[0].fadeOut, 2);
  const pre = L.setClipFade(clips, 'a', 'in', 1.234567); assert.strictEqual(pre[0].fadeIn, 1.235); assert.strictEqual(pre[0].fadeOut, 2);
});
test('split keeps each side\'s own fade (left keeps the fade-out, right keeps the fade-in) and trimming never exceeds the clip', () => {
  const t0 = trk('m', { clips: [{ id: 'c', start: 0, srcStart: 0, duration: 10, fadeIn: 1, fadeOut: 3, gainDb: 0 }] });
  const r = L.splitTrackClip(t0, 5, 10); const [a, b] = r.clips;
  assert.strictEqual(a.fadeIn, 1); assert.strictEqual(a.fadeOut, 2.5, 'fade-out clamped to the shorter side'); assert.strictEqual(b.fadeOut, 3); assert.strictEqual(b.fadeIn, 1);
  const tr = L.trimClip(r.clips, b.id, 'right', -4.9, 10); assert.ok(tr.find(c => c.id === b.id).duration >= 0.15);
});
test('moving a split clip keeps its audio (srcStart) and the mixer plays it at the new position', () => {
  const t1 = trk('m'); const s = L.splitTrackClip(t1, 4, 10); t1.clips = L.moveClip(s.clips, s.rightId, 6);
  const buf = [new Float32Array(SR * 10)]; for (let i = 0; i < buf[0].length; i++) buf[0][i] = i / buf[0].length;     // ramp: value = time/10
  const m = render([t1], { m: buf }, 10);
  assert.ok(Math.abs(m.left[Math.round(3 * SR)] - 0.3) < 0.01); assert.strictEqual(m.left[Math.round(5 * SR)], 0, 'gap between the clips');
  assert.ok(Math.abs(m.left[Math.round(7 * SR)] - 0.5) < 0.01, 'clip B starts at 6 s but plays source from 4 s (+1 s in = 0.5)');
});
test('project Save/Load keeps every per-track clip + fade, camera grades and graphics', () => {
  const music = trk('music'), s = L.splitTrackClip(music, 6, 30); music.clips = L.setClipFade(L.setClipFade(s.clips, s.leftId, 'out', 2.5), s.rightId, 'in', 0.75);
  const state = { title: 't', tracks: [music, trk('voice')], cuts: [], mastering: {}, cameras: [{ id: 'cam_1', name: 'Cam 1', filename: 'a.mp4', offsetSec: 1.5, color: '#fff', grade: { profile: 'auto', exposure: 0.5, contrast: 12 }, detected: { id: 'flat', label: 'Flat / Log', confidence: 'medium', reason: 'x' } }], cameraCuts: [],
    graphics: [{ id: 'g1', type: 'text', text: 'hello', start: 2, duration: 4 }], grading: { refCamId: 'cam_1' }, visual: {}, captions: {}, autoSwitch: {} };
  const back = L.deserializeProject(L.serializeProject(state));
  assert.strictEqual(back.tracks[0].clips.length, 2); assert.deepStrictEqual(back.tracks[0].clips.map(c => [c.start, c.duration, c.fadeIn, c.fadeOut]), music.clips.map(c => [c.start, c.duration, c.fadeIn, c.fadeOut]));
  assert.strictEqual(back.tracks[0].clips[0].fadeOut, 2.5); assert.strictEqual(back.tracks[0].clips[1].fadeIn, 0.75); assert.strictEqual(back.tracks[1].clips, undefined);
  assert.deepStrictEqual(back.cameras[0].grade, { profile: 'auto', exposure: 0.5, contrast: 12 }); assert.strictEqual(back.cameras[0].detected.id, 'flat');
  assert.strictEqual(back.graphics.length, 1); assert.strictEqual(back.graphics[0].text, 'hello'); assert.strictEqual(back.grading.refCamId, 'cam_1');
  const old = L.deserializeProject(JSON.stringify({ schema: 'podcast-studio-v4', title: 'old', tracks: [], cameras: [{ id: 'cam_1' }] })); assert.deepStrictEqual(old.graphics, []); assert.strictEqual(old.cameras[0].grade, undefined);
});
console.log('\n' + (failed ? failed + ' v5.0 test(s) FAILED' : 'All ' + passed + ' v5.0 audio-edit unit tests passed!'));
process.exit(failed ? 1 : 0);
