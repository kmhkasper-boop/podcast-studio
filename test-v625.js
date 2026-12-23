/* Podcast Studio v6.2.5 — DaVinci Resolve relink + OTIO import tests (synthetic fixtures only, never real footage). */
'use strict';
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib.js');
const X = require('./mxf.js');
const { buildMxf } = require('./mxf-fixture.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ---------- tiny ISO-BMFF writer ----------
const u32 = v => Buffer.from([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u64 = v => Buffer.concat([u32(Math.floor(v / 4294967296)), u32(v % 4294967296)]);
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]); };
const full = (type, ver, ...parts) => box(type, Buffer.from([ver, 0, 0, 0]), ...parts);
function trak(handler, timescale, stsdEntry, extra) {
  const mdhd = full('mdhd', 0, u32(0), u32(0), u32(timescale), u32(1000), Buffer.from([0x55, 0xc4, 0, 0]));
  const hdlr = full('hdlr', 0, u32(0), Buffer.from(handler, 'latin1'), Buffer.alloc(12), Buffer.from([0]));
  const stsd = full('stsd', 0, u32(1), stsdEntry);
  const stbl = box('stbl', stsd, ...(extra || []));
  return box('trak', box('mdia', mdhd, hdlr, box('minf', stbl)));
}
/** MP4 with an avc1 video track (timescale/delta) and optionally a tmcd track whose first sample = startFrames. */
function buildMp4(o) {
  const vEntry = box('avc1', Buffer.alloc(6), Buffer.from([0, 1]), Buffer.alloc(70));
  const stts = full('stts', 0, u32(1), u32(o.frames || 100), u32(o.delta));
  const ftyp = box('ftyp', Buffer.from('isom', 'latin1'), u32(512), Buffer.from('isommp41', 'latin1'));
  const sample = u32(o.startFrames || 0);
  const mdatPayload = Buffer.concat([Buffer.alloc(64, 0xaa), sample, Buffer.alloc(32, 0xbb)]);
  const mdat = box('mdat', mdatPayload);
  const build = tmcdOffset => {
    const traks = [trak('vide', o.timescale, vEntry, [stts])];
    if (o.tc) {
      // QuickTime 'tmcd' sample entry (34 bytes, like Canon): reserved6, dref2, reserved4, flags4, timescale4, frameDuration4, nFrames1, reserved1
      const tEntry = box('tmcd', Buffer.alloc(6), Buffer.from([0, 1]), u32(0), u32(o.tc.drop ? 1 : 0), u32(o.tc.timescale), u32(o.tc.frameDuration), Buffer.from([o.tc.nFrames, 0]));
      const co = o.co64 ? full('co64', 0, u32(1), u64(tmcdOffset)) : full('stco', 0, u32(1), u32(tmcdOffset));
      traks.push(trak('tmcd', o.tc.timescale, tEntry, [co]));
    }
    return box('moov', full('mvhd', 0, Buffer.alloc(96)), ...traks);
  };
  if (o.moovFirst) {
    const moov0 = build(0);
    const off = ftyp.length + moov0.length + 8 + 64;
    return Buffer.concat([ftyp, build(off), mdat]);
  }
  const off = ftyp.length + 8 + 64;
  return Buffer.concat([ftyp, mdat, build(off)]);
}
const bufSrc = b => ({ size: b.length, reads: 0, bytes: 0, async read(o, n) { this.reads++; const s = b.subarray(o, Math.min(b.length, o + n)); this.bytes += s.length; return new Uint8Array(s); } });

test('MP4 tmcd (Canon-style 34-byte entry, moov at end, co64) -> exact start timecode 01:23:45:12 @25', async () => {
  const b = buildMp4({ timescale: 12800, delta: 512, co64: true, startFrames: 5025 * 25 + 12, tc: { timescale: 25000, frameDuration: 1000, nFrames: 25 } });
  const src = bufSrc(b);
  const r = await L.probeMp4SourceInfo(src);
  assert.deepStrictEqual(r.video, { num: 25, den: 1, fps: 25 });
  assert.strictEqual(r.timecode.frames, 125637);
  assert.strictEqual(r.timecode.text, '01:23:45:12');
  assert.strictEqual(r.timecode.num / r.timecode.den, 25);
});
test('MOV tmcd at 29.97 drop-frame, moov first, stco -> 30000/1001 + drop flag', async () => {
  const b = buildMp4({ timescale: 30000, delta: 1001, moovFirst: true, startFrames: 107892, tc: { timescale: 30000, frameDuration: 1001, nFrames: 30, drop: true } });
  const r = await L.probeMp4SourceInfo(bufSrc(b));
  assert.deepStrictEqual(r.video, { num: 30000, den: 1001, fps: 30000 / 1001 });
  assert.strictEqual(r.timecode.frames, 107892);
  assert.strictEqual(r.timecode.drop, true);
  assert.ok(r.timecode.text.endsWith(' DF'));
});
test('MP4 without a timecode track (e.g. Canon C-series proxy .mp4) -> timecode null, fps still read; non-MP4 -> null', async () => {
  const r = await L.probeMp4SourceInfo(bufSrc(buildMp4({ timescale: 25, delta: 1 })));
  assert.strictEqual(r.timecode, null);
  assert.strictEqual(r.video.fps, 25);
  assert.strictEqual(await L.probeMp4SourceInfo(bufSrc(Buffer.from('RIFF....WAVEfmt ' + 'x'.repeat(64)))), null);
});
test('MXF start timecode from the header partition only (TimecodeComponent 0x1501/0x1502)', async () => {
  const m = buildMxf({ sampleRate: 8000, bytes: 3, channels: 2, frames: 30, slices: true, timecode: { frames: 320008, base: 25 } });
  const src = bufSrc(Buffer.from(m.bytes));
  const r = await X.probeMxfTimecode(src);
  assert.strictEqual(r.timecode.frames, 320008);
  assert.strictEqual(r.timecode.text, '03:33:20:08');
  assert.ok(src.reads <= 6, 'only the header partition is read (a handful of small reads)');
  const none = await X.probeMxfTimecode(bufSrc(Buffer.from(buildMxf({ sampleRate: 8000, bytes: 3, channels: 2, frames: 30, slices: true }).bytes)));
  assert.strictEqual(none, null);
});

// ---------- exporter fixture: 3 cams @25 fps on a 24 fps timeline, two with embedded timecode ----------
function stateFixture() {
  return {
    title: 'Resolve & TC test', duration: 60, sampleRate: 48000, sourceFileName: 'Mic A.wav',
    visual: { resolution: 1080, multicamFps: 24 },
    cuts: [{ id: 'c1', start: 20, end: 22.5 }],
    splits: [{ id: 's1', time: 30, label: 'Deel 2' }],
    cameras: [
      { id: 'cam_1', name: 'Cam 1 — CANON_A', filename: 'CANON_A.MP4', duration: 120, offsetSec: -12.5, width: 1920, height: 1080, size: 1000,
        srcTc: { frames: 125637, num: 25, den: 1, base: 25, text: '01:23:45:12' }, srcRate: { num: 25, den: 1 } },
      { id: 'cam_2', name: 'Cam 2 — CANON_B', filename: 'CANON_B.MP4', duration: 120, offsetSec: -20.25, width: 1920, height: 1080, size: 2000,
        srcTc: { frames: 195006, num: 25, den: 1, base: 25, text: '02:10:00:06' }, srcRate: { num: 25, den: 1 } },
      { id: 'cam_3', name: 'Cam 3 — WIDE', filename: 'WIDE.mp4', duration: 120, offsetSec: -7.75, width: 3840, height: 2160, size: 3000, srcRate: { num: 25, den: 1 } }
    ],
    cameraCuts: [{ id: 'a', start: 0, camId: 'cam_3' }, { id: 'b', start: 11.3, camId: 'cam_1' }, { id: 'c', start: 19.97, camId: 'cam_2' }, { id: 'd', start: 33.33, camId: 'cam_3' }, { id: 'e', start: 41.71, camId: 'cam_1' }],
    tracks: [
      { id: 't1', name: 'Mic A', hidden: false, muted: false, sourceFile: 'Mic A.wav', sourceChannel1Based: 1, channelCount: 1, sourceSize: 10, sourceDuration: 60, regions: [{ id: 'r', start: 5, end: 6, mode: 'mute' }] },
      { id: 't2', name: 'Mic B', hidden: false, muted: false, sourceFile: 'Mic B.wav', sourceChannel1Based: 1, channelCount: 1, sourceSize: 10, sourceDuration: 60, regions: [] },
      { id: 't3', name: 'Muted mix', hidden: false, muted: true, sourceFile: 'Mix.wav', regions: [] }
    ],
    transcript: { language: 'nl', words: [] },
    customCues: [{ id: 'q1', start: 1, end: 3, text: 'Hallo & welkom' }, { id: 'q2', start: 12, end: 14, text: 'Tweede <zin>' }, { id: 'q3', start: 25, end: 26, text: 'Na de knip' }]
  };
}
const mediaPaths = { cam_1: '/Volumes/T7 Shield/shoot/103/CANON_A.MP4', cam_2: '/Volumes/T7 Shield/shoot/494/CANON_B.MP4', 'audio:Mic A.wav': '/Volumes/T7 Shield/shoot/audio/Mic A.wav' };
const ratSec = r => { const m = /^(-?\d+)(?:\/(\d+))?s$/.exec(r); assert.ok(m, 'bad rational ' + r); return Number(m[1]) / Number(m[2] || 1); };

test('FCPXML: asset start = embedded timecode, own 25p format, name = file name, absolute media-rep, camera clips video-only', () => {
  const xml = L.exportResolveFcpxml(stateFixture(), { includeCameraStack: true, mediaPaths, fps: 24 });
  const assetA = /<asset id="(r\d+)" name="CANON_A.MP4" start="([^"]+)" duration="([^"]+)" hasVideo="1" format="(r\d+)"/.exec(xml);
  assert.ok(assetA, 'asset for CANON_A');
  assert.strictEqual(assetA[2], '125637/25s');
  assert.ok(new RegExp('<format id="' + assetA[4] + '" frameDuration="1/25s" width="1920" height="1080"/>').test(xml));
  assert.ok(/<asset id="r\d+" name="CANON_B.MP4" start="195006\/25s"/.test(xml));
  assert.ok(/<asset id="r\d+" name="WIDE.mp4" start="0s"/.test(xml), 'no timecode -> 0s');
  assert.ok(xml.includes('src="file:///Volumes/T7%20Shield/shoot/103/CANON_A.MP4"'));
  assert.ok(xml.includes('src="file:///Volumes/T7%20Shield/shoot/audio/Mic%20A.wav"'));
  assert.ok(xml.includes('src="file://./WIDE.mp4"'), 'unknown path falls back to the bare name');
  assert.ok(!xml.includes('Mix.wav'), 'muted tracks are not exported');
  // every camera clip's start lies inside its file's timecode range (this is what Resolve checks when relinking)
  const assets = {};
  for (const m of xml.matchAll(/<asset id="(r\d+)" name="([^"]+)" start="([^"]+)" duration="([^"]+)"/g)) assets[m[1]] = { s: ratSec(m[3]), e: ratSec(m[3]) + ratSec(m[4]) };
  const clips = [...xml.matchAll(/<asset-clip ref="(r\d+)"[^>]*? start="([^"]+)" duration="([^"]+)"[^>]*>/g)];
  assert.ok(clips.length > 5);
  for (const c of clips) { const a = assets[c[1]]; const s = ratSec(c[2]); assert.ok(s >= a.s - 1e-9 && s + ratSec(c[3]) * 25 / 25 <= a.e + 1e-6, 'clip outside media TC range: ' + c[0]); }
  const camClips = clips.filter(c => /name="Cam /.test(c[0]));
  assert.ok(camClips.length && camClips.every(c => c[0].includes('srcEnable="video"')), 'camera scratch audio never comes along');
  assert.ok(!/<audio-channel-source/.test(xml), 'mono WAVs: no channel mapping element');
});
test('FCPXML: V1 spine is contiguous on the 24 fps grid (no overlaps -> no "Trimming item" in Resolve) and well-formed XML', () => {
  const st = stateFixture();
  const xml = L.exportResolveFcpxml(st, { includeCameraStack: true, mediaPaths, fps: 24 });
  const spine = xml.slice(xml.indexOf('<spine>'), xml.indexOf('</spine>'));
  const items = [...spine.matchAll(/^          <(asset-clip|gap) [^>]*offset="([^"]+)"[^>]*duration="([^"]+)"/gm)];
  let cur = 3600;
  for (const it of items) {
    const off = ratSec(it[2]), dur = ratSec(it[3]);
    assert.ok(Math.abs(off - cur) < 1e-9, 'spine item must start where the previous ended: ' + it[0]);
    assert.ok(Math.abs(dur * 24 - Math.round(dur * 24)) < 1e-9, 'duration on the 24 fps grid');
    cur = off + dur;
  }
  const P = L.buildResolvePlan(st, { fps: 24 });
  assert.ok(Math.abs((cur - 3600) - P.totalFrames / 24) < 1e-9);
  const tmp = path.join(os.tmpdir(), 'ps625-' + process.pid + '.fcpxml');
  fs.writeFileSync(tmp, xml);
  try { cp.execFileSync('python3', ['-c', 'import sys,xml.dom.minidom as m; m.parse(sys.argv[1])', tmp]); } finally { fs.unlinkSync(tmp); }
  assert.ok(xml.includes('value="Hallo &amp; welkom"') && xml.includes('value="Tweede &lt;zin&gt;"'));
});
test('OTIO: stock schemas only (Marker.2, never the legacy Marker.1), TC-based ranges, file:// URLs, captions as clip markers', () => {
  const otioStr = L.exportResolveOtio(stateFixture(), { includeCameraStack: true, mediaPaths, fps: 24 });
  const schemas = new Set([...otioStr.matchAll(/"OTIO_SCHEMA": "([^"]+)"/g)].map(m => m[1]));
  const stock = ['Clip.1', 'ExternalReference.1', 'Gap.1', 'Marker.2', 'RationalTime.1', 'Stack.1', 'TimeRange.1', 'Timeline.1', 'Track.1'];
  assert.ok([...schemas].every(x => stock.includes(x)), 'non-stock schema: ' + [...schemas]);
  assert.ok(schemas.has('Marker.2') && !schemas.has('Marker.1'));
  const t = JSON.parse(otioStr);
  const v1 = t.tracks.children[0];
  const a = v1.children.find(c => c.OTIO_SCHEMA === 'Clip.1' && c.metadata.camId === 'cam_1');
  assert.strictEqual(a.media_reference.target_url, '/Volumes/T7 Shield/shoot/103/CANON_A.MP4');
  assert.strictEqual(a.media_reference.available_range.start_time.value, 125637);
  assert.strictEqual(a.media_reference.available_range.start_time.rate, 25);
  assert.ok(a.source_range.start_time.value >= 125637 && a.source_range.start_time.rate === 25);
  assert.strictEqual(a.source_range.duration.rate, 24);
  // first cam_1 clip starts at timeline 11.3 s -> source 11.3 + 12.5 = 23.8 s after the file's TC (on the 24p frame grid)
  assert.ok(Math.abs((a.source_range.start_time.value - 125637) / 25 - (Math.round(11.3 * 24) / 24 + 12.5)) < 0.04 + 1e-9);
  const w = v1.children.find(c => c.OTIO_SCHEMA === 'Clip.1' && c.metadata.camId === 'cam_3');
  assert.strictEqual(w.media_reference.target_url, 'WIDE.mp4');
  const capMarkers = v1.children.flatMap(c => c.markers || []);
  assert.strictEqual(capMarkers.length, 3);
  for (const c of v1.children.filter(c => (c.markers || []).length)) for (const m of c.markers) {
    const s = m.marked_range.start_time.value / m.marked_range.start_time.rate, s0 = c.source_range.start_time.value / c.source_range.start_time.rate;
    assert.ok(s >= s0 && s < s0 + c.source_range.duration.value / c.source_range.duration.rate, 'marker inside its clip');
  }
  assert.ok(t.tracks.markers.some(m => m.name === 'Deel 2' && m.color === 'BLUE'));
  const total = v1.children.reduce((s, c) => s + c.source_range.duration.value, 0);
  assert.strictEqual(total, L.buildResolvePlan(stateFixture(), { fps: 24 }).totalFrames);
  for (const tr of t.tracks.children) assert.strictEqual(tr.children.reduce((s, c) => s + c.source_range.duration.value, 0), total, 'every track spans the program: ' + tr.name);
});
test('OTIO: parses with the real OpenTimelineIO library (same C++ core Resolve embeds) when it is installed', () => {
  const py = ['/tmp/otiovenv/bin/python', 'python3'].find(p => { try { cp.execFileSync(p, ['-c', 'import opentimelineio'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!py) { console.log('    (opentimelineio not installed — skipped)'); return; }
  const tmp = path.join(os.tmpdir(), 'ps625-' + process.pid + '.otio');
  fs.writeFileSync(tmp, L.exportResolveOtio(stateFixture(), { includeCameraStack: true, mediaPaths, fps: 24 }));
  try {
    const out = cp.execFileSync(py, ['-c', [
      'import sys, opentimelineio as otio',
      't = otio.adapters.read_from_file(sys.argv[1])',
      'print(len(t.tracks), t.duration().to_frames(24), sum(len(c.markers) for c in t.tracks[0] if isinstance(c, otio.schema.Clip)))'
    ].join('\n'), tmp]).toString().trim().split(' ');
    assert.strictEqual(Number(out[0]), 1 + 3 + 2);  // V1 + 3 camera-stack tracks + 2 mic tracks
    assert.strictEqual(Number(out[1]), L.buildResolvePlan(stateFixture(), { fps: 24 }).totalFrames);
    assert.strictEqual(Number(out[2]), 3);
  } finally { fs.unlinkSync(tmp); }
  // and the pre-6.2.5 shape (Marker.1 + marked_range) is exactly what OTIO rejects
  const legacy = { OTIO_SCHEMA: 'Marker.1', name: 'x', color: 'YELLOW', metadata: {}, marked_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 0 }, duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 1 } } };
  const tmp2 = path.join(os.tmpdir(), 'ps625-legacy-' + process.pid + '.otio');
  fs.writeFileSync(tmp2, JSON.stringify(legacy));
  try { assert.throws(() => cp.execFileSync(py, ['-c', 'import sys, opentimelineio as otio; otio.adapters.read_from_file(sys.argv[1])', tmp2], { stdio: 'pipe' })); } finally { fs.unlinkSync(tmp2); }
});
test('srcTc / srcRate survive save + reopen of the project', () => {
  const st = stateFixture();
  const back = L.deserializeProject(L.serializeProject(st));
  const proj = back.project || back;
  assert.deepStrictEqual(proj.cameras[0].srcTc, { frames: 125637, num: 25, den: 1, base: 25, drop: false, text: '01:23:45:12' });
  assert.deepStrictEqual(proj.cameras[2].srcRate, { num: 25, den: 1 });
  assert.strictEqual(proj.cameras[2].srcTc, undefined);
});

(async () => {
  console.log('Running Podcast Studio v6.2.5 Resolve export unit tests...');
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name); console.log(e && e.stack || e); }
  }
  if (failed) { console.log(failed + ' of ' + tests.length + ' v6.2.5 tests FAILED'); process.exit(1); }
  console.log('All ' + passed + ' v6.2.5 unit tests passed!');
})();
