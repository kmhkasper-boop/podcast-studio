/* Podcast Studio v6.2.6 — Resolve: frame-rate match (A/V sync), OTIO relink paths, native Multicam FCPXML,
   timeline-aligned .srt, grade LUTs. Synthetic fixtures only. */
'use strict';
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib.js');
const G = require('./grade.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const ratSec = r => { const m = /^(-?\d+)(?:\/(\d+))?s$/.exec(r); assert.ok(m, 'bad rational ' + r); return Number(m[1]) / Number(m[2] || 1); };
const attr = (tag, name) => { const m = new RegExp('\\s' + name + '="([^"]*)"').exec(tag); return m ? m[1] : null; };

// 3 cameras @25p with timecode, render fps 24 (the exact situation that made Resolve conform 25p -> 24p and drift)
function fixture(over) {
  return Object.assign({
    title: 'Sync & Multicam', duration: 60, sampleRate: 48000, sourceFileName: 'Mic A.wav',
    visual: { resolution: 1080, multicamFps: 24 },
    cuts: [],
    cameras: [
      { id: 'cam_1', name: 'Cam 1 — CAM_A', filename: 'CAM_A.MP4', duration: 120, offsetSec: -12.5, width: 1920, height: 1080,
        srcTc: { frames: 125637, num: 25, den: 1, base: 25, text: '01:23:45:12' }, srcRate: { num: 25, den: 1 } },
      { id: 'cam_2', name: 'Cam 2 — CAM_B', filename: 'CAM_B.MP4', duration: 120, offsetSec: -20.24, width: 1920, height: 1080,
        srcTc: { frames: 195006, num: 25, den: 1, base: 25, text: '02:10:00:06' }, srcRate: { num: 25, den: 1 } },
      { id: 'cam_3', name: 'Cam 3 — WIDE', filename: 'WIDE.mp4', duration: 120, offsetSec: -7.76, width: 3840, height: 2160, srcRate: { num: 25, den: 1 } }
    ],
    cameraCuts: [{ id: 'a', start: 0, camId: 'cam_3' }, { id: 'b', start: 11.3, camId: 'cam_1' }, { id: 'c', start: 19.97, camId: 'cam_2' }, { id: 'd', start: 33.33, camId: 'cam_3' }, { id: 'e', start: 41.71, camId: 'cam_1' }],
    tracks: [
      { id: 't1', name: 'Mic A', hidden: false, muted: false, sourceFile: 'Mic A.wav', sourceChannel1Based: 1, channelCount: 1, sourceDuration: 60, gainDb: 6, regions: [] },
      { id: 't2', name: 'Mic B', hidden: false, muted: false, sourceFile: 'Mic B.wav', sourceChannel1Based: 1, channelCount: 1, sourceDuration: 60, regions: [] }
    ],
    transcript: { language: 'nl', words: [] },
    customCues: [{ id: 'q3', start: 25, end: 26, text: 'Derde' }, { id: 'q1', start: 1, end: 3, text: 'Hallo & welkom' }, { id: 'q2', start: 12, end: 14.02, text: 'Tweede <zin>' }]
  }, over || {});
}
const mediaPaths = { cam_1: '/Volumes/T7 Shield/shoot/103/CAM_A.MP4', cam_2: '/Volumes/T7 Shield/shoot/494/CAM_B.MP4', cam_3: '/Volumes/T7 Shield/shoot/C1/WIDE.mp4',
  'audio:Mic A.wav': '/Volumes/T7 Shield/shoot/Take 12/Mic A.wav', 'audio:Mic B.wav': '/Volumes/T7 Shield/shoot/Take 12/Mic B.wav' };
const assetsOf = xml => Object.fromEntries([...xml.matchAll(/<asset id="(r\d+)"[^>]*>/g)].map(m => [m[1], { tag: m[0], s: ratSec(attr(m[0], 'start')), e: ratSec(attr(m[0], 'start')) + ratSec(attr(m[0], 'duration')), name: attr(m[0], 'name') }]));

test('timeline rate: auto = the cameras\' own rate (25p cams + 24 fps render setting -> 25), overrides, 1001 rates, majority, fallback', () => {
  assert.deepStrictEqual(L.resolveTimelineRate(fixture(), {}), { num: 25, den: 1 });
  assert.deepStrictEqual(L.resolveTimelineRate(fixture(), { fps: 'auto' }), { num: 25, den: 1 });
  assert.deepStrictEqual(L.resolveTimelineRate(fixture(), { fps: 24 }), { num: 24, den: 1 });
  assert.deepStrictEqual(L.resolveTimelineRate(fixture(), { fps: '29.97' }), { num: 30000, den: 1001 });
  assert.deepStrictEqual(L.resolveTimelineRate(fixture(), { fps: 23.976 }), { num: 24000, den: 1001 });
  const mixed = fixture(); mixed.cameras[0].srcRate = { num: 25, den: 1 }; mixed.cameras[1].srcRate = { num: 60000, den: 2002 }; mixed.cameras[2].srcRate = { num: 30000, den: 1001 };
  assert.deepStrictEqual(L.resolveTimelineRate(mixed, {}), { num: 30000, den: 1001 }, 'majority (reduced 60000/2002 == 30000/1001)');
  const tie = fixture(); tie.cameras[1].srcRate = { num: 50, den: 1 }; tie.cameras.pop();
  assert.deepStrictEqual(L.resolveTimelineRate(tie, {}), { num: 25, den: 1 }, 'tie -> first camera');
  const unprobed = fixture(); unprobed.cameras.forEach(c => { delete c.srcRate; delete c.srcTc; });
  assert.deepStrictEqual(L.resolveTimelineRate(unprobed, {}), { num: 24, den: 1 }, 'no probe -> render fps');
  const screen = fixture(); screen.cameras.forEach(c => { c.srcRate = { num: 10, den: 1 }; });
  assert.deepStrictEqual(L.resolveTimelineRate(screen, {}), { num: 24, den: 1 }, '10 fps is no Resolve timeline rate -> render fps');
  const P = L.buildResolvePlan(fixture(), {});
  assert.strictEqual(P.fps, 25); assert.strictEqual(P.tlStartFrames, 90000); assert.deepStrictEqual(P.mixedRates, []);
  assert.deepStrictEqual(L.buildResolvePlan(fixture(), { fps: 24 }).mixedRates, ['cam_1', 'cam_2', 'cam_3']);
});

test('FCPXML: 25p sequence for 25p cameras, every camera at real speed, video-only camera assets (no scratch audio), audioRole on mics', () => {
  const xml = L.exportResolveFcpxml(fixture(), { mediaPaths });
  assert.ok(xml.includes('<format id="r1" name="FFVideoFormat1080p25" frameDuration="1/25s"'));
  assert.ok(xml.includes('<sequence format="r1" tcStart="3600s" tcFormat="NDF"'));
  const assets = assetsOf(xml);
  const cams = Object.values(assets).filter(a => /\.(MP4|mp4)$/.test(a.name));
  assert.strictEqual(cams.length, 3);
  for (const a of cams) { assert.strictEqual(attr(a.tag, 'hasAudio'), '0', 'camera asset must not offer its scratch audio'); assert.strictEqual(attr(a.tag, 'audioSources'), null); }
  const mics = [...xml.matchAll(/<asset-clip ref="r\d+" lane="-\d+"[^>]*>/g)].map(m => m[0]);
  assert.ok(mics.length >= 2 && mics.every(t => attr(t, 'audioRole') === 'dialogue' && attr(t, 'role') === null));
  // every spine item sits on the 25 fps grid
  for (const m of xml.matchAll(/^ {10}<(asset-clip|gap) [^>]*>/gm)) for (const k of ['offset', 'duration']) { const v = ratSec(attr(m[0], k)) * 25; assert.ok(Math.abs(v - Math.round(v)) < 1e-9, k + ' off grid: ' + m[0]); }
});

test('A/V sync invariant: every V1 camera frame shows master time t at camera time t - offsetSec (on the timeline\'s own rate)', () => {
  const st = fixture();
  const xml = L.exportResolveFcpxml(st, { mediaPaths, multicam: false });
  const assets = assetsOf(xml);
  const byRef = {}; st.cameras.forEach((c, i) => { const a = Object.entries(assets).find(([, v]) => v.name === c.filename); byRef[a[0]] = { cam: c, a: a[1] }; });
  let n = 0;
  for (const m of xml.matchAll(/^ {10}<asset-clip ref="(r\d+)" offset="([^"]+)"[^>]*start="([^"]+)"/gm)) {
    const { cam, a } = byRef[m[1]];
    const master = ratSec(m[2]) - 3600;                 // program time (no cuts in this fixture)
    const camT = ratSec(m[3]) - a.s;                     // seconds into the camera file
    assert.ok(Math.abs(camT - (master - cam.offsetSec)) <= 0.5 / 25 + 1e-9, cam.id + ' off by ' + (camT - (master - cam.offsetSec)).toFixed(4) + ' s');
    n++;
  }
  assert.ok(n >= 5);
  // mics start at master 0 under the first spine item (local time = the first clip's start)
  const first = /^ {10}<asset-clip ref="(r\d+)" offset="3600s"[^>]*start="([^"]+)"/m.exec(xml);
  const micA = /<asset-clip ref="r\d+" lane="-1" offset="([^"]+)"[^>]*start="([^"]+)"/.exec(xml);
  assert.strictEqual(micA[1], first[2], 'mic connected at the parent\'s first frame'); assert.strictEqual(micA[2], '0s');
});

test('take trim / cuts passed by the app (opts.cuts) shift picture and mics together', () => {
  const st = fixture();
  const xml = L.exportResolveFcpxml(st, { mediaPaths, multicam: false, cuts: [{ id: 'tin', start: 0, end: 5 }, { id: 'tout', start: 55, end: 60 }] });
  assert.ok(xml.includes('duration="50s" audioLayout'), 'program = 50 s');
  const micA = /<asset-clip ref="r\d+" lane="-1"[^>]*start="([^"]+)"/.exec(xml);
  assert.strictEqual(micA[1], '5s');
  const first = /^ {10}<asset-clip ref="(r\d+)" offset="3600s"[^>]*start="([^"]+)"/m.exec(xml);
  const a = assetsOf(xml)[first[1]];
  assert.ok(Math.abs((ratSec(first[2]) - a.s) - (5 + 7.76)) < 0.02, 'WIDE starts at master 5 s');
});

test('Multicam FCPXML: <media><multicam> with one angle per camera, V1 = <mc-clip> + <mc-source srcEnable="video">, mics stay synced tracks', () => {
  const st = fixture();
  const xml = L.exportResolveFcpxml(st, { mediaPaths, multicam: true });
  const flat = L.exportResolveFcpxml(st, { mediaPaths, multicam: false, includeCameraStack: true });
  assert.ok(/<media id="r\d+" name="Sync &amp; Multicam - Multicam">\n {6}<multicam format="r1" tcStart="0s" tcFormat="NDF">/.test(xml), 'multicam needs format + tcStart + tcFormat');
  const angles = [...xml.matchAll(/<mc-angle name="([^"]+)" angleID="([^"]+)">/g)].map(m => m[2]);
  assert.deepStrictEqual(angles, ['cam_1', 'cam_2', 'cam_3']);
  const P = L.buildResolvePlan(st, { multicam: true });
  const mcClips = [...xml.matchAll(/<mc-clip ref="(r\d+)" offset="([^"]+)" name="[^"]*" start="([^"]+)" duration="([^"]+)">\n {12}<mc-source angleID="([^"]+)" srcEnable="video"\/>/g)];
  assert.strictEqual(mcClips.length, P.v1.filter(i => i.kind === 'clip').length);
  for (const m of mcClips) assert.ok(Math.abs(ratSec(m[2]) - 3600 - ratSec(m[3])) < 1e-9, 'multicam clock == program clock');
  const v1Cams = P.v1.filter(i => i.kind === 'clip').map(i => i.cam.id);
  assert.deepStrictEqual(mcClips.map(m => m[5]), v1Cams, 'angle per cut = the camera chosen in Podcast Studio');
  // each angle clip = the flat stack clip (same TC start, same duration)
  for (const id of angles) {
    const ang = new RegExp('angleID="' + id + '">\\n([\\s\\S]*?)</mc-angle>').exec(xml)[1];
    const ac = /<asset-clip ref="(r\d+)" offset="([^"]+)" name="[^"]*" start="([^"]+)" duration="([^"]+)" srcEnable="video"\/>/.exec(ang);
    const cam = st.cameras.find(c => c.id === id);
    const fl = new RegExp('<asset-clip ref="' + ac[1] + '" lane="\\d+" offset="[^"]+" name="' + cam.name.replace(/[—]/g, '.') + '" start="([^"]+)" duration="([^"]+)"').exec(flat);
    assert.ok(fl, 'flat stack clip for ' + id); assert.strictEqual(ac[3], fl[1]); assert.strictEqual(ac[4], fl[2]);
  }
  assert.ok(!/lane="[1-9]" [^>]*srcEnable="video" enabled="0"/.test(xml), 'no stacked video lanes in multicam mode');
  const micA = /<asset-clip ref="r\d+" lane="-1" offset="([^"]+)"[^>]*start="([^"]+)"/.exec(xml);
  assert.strictEqual(micA[1], '0s'); assert.strictEqual(micA[2], '0s');
  // DTD order inside mc-clip: mc-source, then anchored clips, then markers
  const firstMc = /<mc-clip [\s\S]*?<\/mc-clip>/.exec(xml)[0];
  const iS = firstMc.indexOf('<mc-source'), iA = firstMc.indexOf('<asset-clip'), iM = firstMc.indexOf('<marker');
  assert.ok(iS > 0 && iA > iS && (iM < 0 || iM > iA));
  assert.ok(xml.includes('<project name="Sync &amp; Multicam (Multicam)">'));
});

test('FCPXML element order follows the FCPXML DTD (anchors before markers, fades inside adjust-volume) — optional full DTD check', () => {
  const st = fixture(); st.tracks[0].clips = [{ id: 'k', start: 0, duration: 60, srcStart: 0, fadeIn: 0.5, fadeOut: 1 }];
  st.tracks[0].regions = [{ id: 'r', start: 5, end: 6, mode: 'duck' }];
  for (const mc of [false, true]) {
    const xml = L.exportResolveFcpxml(st, { mediaPaths, multicam: mc });
    assert.ok(!/<asset-clip[^>]*>\s*<fadeIn/.test(xml) && /<param name="amount"><fadeIn type="easeIn" duration="[^"]+"\/><fadeOut type="easeOut"/.test(xml));
    const head = /^ {10}<(asset-clip|mc-clip) [\s\S]*?^ {10}<\/(asset-clip|mc-clip)>/m.exec(xml)[0];
    const lastAnchor = head.lastIndexOf('\n            <asset-clip ref'), firstMarker = head.indexOf('\n            <marker');
    assert.ok(firstMarker < 0 || firstMarker > lastAnchor, 'markers after anchored clips');
    const dtd = process.env.FCPXML_DTD;
    if (dtd && fs.existsSync(dtd)) {
      const tmp = path.join(os.tmpdir(), 'ps626-' + process.pid + (mc ? '-mc' : '') + '.fcpxml'); fs.writeFileSync(tmp, xml);
      try {
        const out = cp.execFileSync('python3', ['-c', 'import sys\nfrom lxml import etree\nd=etree.DTD(open(sys.argv[1]))\nok=d.validate(etree.parse(sys.argv[2]))\nprint(ok, [str(e) for e in d.error_log][:3])', dtd, tmp]).toString().trim();
        assert.ok(out.startsWith('True'), 'DTD: ' + out);
      } finally { fs.unlinkSync(tmp); }
    }
  }
});

test('29.97 cameras -> exact 1001/30000 grid, tcStart 01:00:00:00 = 108000 frames', () => {
  const st = fixture(); st.cameras.forEach(c => { c.srcRate = { num: 30000, den: 1001 }; delete c.srcTc; });
  const xml = L.exportResolveFcpxml(st, { mediaPaths });
  assert.ok(xml.includes('<format id="r1" name="FFVideoFormat1080p2997" frameDuration="1001/30000s"'));
  assert.ok(xml.includes('tcStart="18018/5s"'), '108000 * 1001/30000 s');
  for (const m of xml.matchAll(/^ {10}<(mc-clip|gap) [^>]*>/gm)) for (const k of ['offset', 'duration']) { const f = ratSec(attr(m[0], k)) * 30000 / 1001; assert.ok(Math.abs(f - Math.round(f)) < 1e-6, k + ' off the 29.97 grid'); }
});

test('OTIO: plain absolute target_url (Resolve does not percent-decode), 25 fps timeline, parses with real OpenTimelineIO', () => {
  const otioStr = L.exportResolveOtio(fixture(), { mediaPaths, includeCameraStack: true });
  assert.ok(!otioStr.includes('%20') && !otioStr.includes('file://'), 'no URL encoding / scheme');
  const t = JSON.parse(otioStr);
  assert.deepStrictEqual(t.global_start_time, { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 90000 });
  const mic = t.tracks.children.find(tr => tr.kind === 'Audio').children.find(c => c.OTIO_SCHEMA === 'Clip.1');
  assert.strictEqual(mic.media_reference.target_url, '/Volumes/T7 Shield/shoot/Take 12/Mic A.wav');
  assert.strictEqual(mic.source_range.duration.rate, 25);
  const v1 = t.tracks.children[0].children.find(c => c.OTIO_SCHEMA === 'Clip.1');
  assert.strictEqual(v1.source_range.start_time.rate, 25); assert.strictEqual(v1.source_range.duration.rate, 25);
  const py = ['/tmp/otiovenv/bin/python', 'python3'].find(p => { try { cp.execFileSync(p, ['-c', 'import opentimelineio'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!py) { console.log('    (opentimelineio not installed — skipped)'); return; }
  const tmp = path.join(os.tmpdir(), 'ps626-' + process.pid + '.otio'); fs.writeFileSync(tmp, otioStr);
  try {
    const out = cp.execFileSync(py, ['-c', 'import sys, opentimelineio as otio\nt=otio.adapters.read_from_file(sys.argv[1])\nbad=0\nfor tr in t.tracks:\n  for c in tr:\n    if isinstance(c, otio.schema.Clip):\n      a=c.media_reference.available_range; s=c.source_range\n      bad += (s.start_time < a.start_time) or (s.end_time_exclusive() > a.end_time_exclusive())\nprint(t.duration().rate, bad, t.tracks[3].children[0].media_reference.target_url if False else "")', tmp]).toString().trim().split(' ');
    assert.strictEqual(Number(out[0]), 25); assert.strictEqual(Number(out[1]), 0, 'every clip inside its media range');
  } finally { fs.unlinkSync(tmp); }
});

test('mic clips never run past the end of their WAV (frame rounding clamp)', () => {
  const st = fixture({ duration: 60.013 }); st.tracks.forEach(t => { t.sourceDuration = 60.013; });
  for (const fps of [24, 25, '29.97']) {
    const P = L.buildResolvePlan(st, { fps });
    for (const a of P.audio) { const avail = P.F(60.013); for (const it of a.items) if (it.kind === 'clip') assert.ok(it.sF >= 0 && it.sF + (it.t1 - it.t0) <= avail, 'fps ' + fps); }
  }
});

test('Resolve .srt: sorted, on the exported frame grid, from 01:00:00:00, follows cuts', () => {
  const st = fixture();
  const r = L.exportResolveSrt(st, {});
  assert.strictEqual(r.cueCount, 3); assert.strictEqual(r.startTc, '01:00:00:00');
  const lines = r.srt.split('\n');
  assert.deepStrictEqual([lines[0], lines[1], lines[2]], ['1', '01:00:01,000 --> 01:00:03,000', 'Hallo & welkom']);
  assert.ok(r.srt.includes('01:00:12,000 --> 01:00:14,040'), '14.02 s snaps to frame 351 @25');
  // transcript captions follow the cuts (custom cues are already in program time)
  const words = [{ start: 1, end: 1.5, word: 'Hallo' }, { start: 1.6, end: 2.2, word: 'daar.' }, { start: 12, end: 12.6, word: 'Na' }, { start: 12.7, end: 13.4, word: 'knip.' }];
  const tw = Object.assign(fixture(), { customCues: null, transcript: { language: 'nl', words } });
  const cut = L.exportResolveSrt(tw, { cuts: [{ id: 'x', start: 0, end: 10 }] });
  assert.ok(cut.cueCount >= 1 && !cut.srt.includes('Hallo') && /01:00:02,000 --> 01:00:03,[0-9]{3}/.test(cut.srt), 'cue inside the cut dropped, later cue shifted by 10 s: ' + cut.srt);
  assert.ok(L.exportResolveSrt(st, { startHour: 0 }).srt.includes('00:00:01,000 --> 00:00:03,000'));
  assert.ok(L.exportResolveSrt(st, { fps: 24 }).srt.includes('01:00:12,000 --> 01:00:14,000'), '24 fps grid (14.02 s -> frame 336)');
});

test('grade -> .cube: rec709 file-mode == what the app previews, and the 33³ LUT reproduces the grade', () => {
  const grade = Object.assign(G.defaultGrade(), { exposure: 0.32, contrast: 10.8, highlights: 17.28, shadows: -9, temperature: 6, tint: -3, saturation: 12, vibrance: 8, lift: 2, gamma: -4, gain: 5 });
  const file = G.compileGrade(grade, 'rec709', 'file'), prev = G.compileGrade(grade, 'rec709', 'preview');
  for (const rgb of [[0, 0, 0], [0.18, 0.2, 0.25], [0.5, 0.4, 0.3], [0.9, 0.85, 0.8], [1, 1, 1]]) {
    const a = file.apply(...rgb), b = prev.apply(...rgb); for (let i = 0; i < 3; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-9);
  }
  const N = 33, cube = G.toCube(G.buildLut3D(file, N), N, 'CAM_A - Cam 1');
  assert.ok(cube.includes('LUT_3D_SIZE 33') && cube.split('\n').filter(l => /^-?\d/.test(l)).length === N * N * N);
  const parsed = G.parseCube(cube);
  let worst = 0;
  for (let i = 0; i < 300; i++) {
    const rgb = [((i * 37) % 101) / 100, ((i * 53) % 97) / 96, ((i * 71) % 89) / 88];
    const s = G.sampleLut(parsed.lut || parsed.data || parsed, parsed.N || parsed.size || N, rgb[0], rgb[1], rgb[2]), g = file.apply(...rgb);
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(s[k] - g[k]));
  }
  assert.ok(worst < 3 / 255, 'LUT error ' + worst);   // 33³ trilinear vs the exact curve: < 3 code values
});

(async () => {
  console.log('Running Podcast Studio v6.2.6 Resolve sync / multicam / LUT / subtitle unit tests...');
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name); console.log(e && e.stack || e); }
  }
  if (failed) { console.log(failed + ' of ' + tests.length + ' v6.2.6 tests FAILED'); process.exit(1); }
  console.log('All ' + passed + ' v6.2.6 unit tests passed!');
})();
