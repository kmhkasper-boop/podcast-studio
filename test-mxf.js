// Unit tests for mxf.js (pure-JS MXF OP1a audio window reader) on a synthetic OP1a file
const assert = require('assert');
const MX = require('./mxf.js');
let passed = 0;
function test(name, fn) { return Promise.resolve().then(fn).then(() => { passed++; console.log('  ✓ ' + name); }, err => { console.error('  ✗ ' + name); console.error(err); process.exit(1); }); }

const { buildMxf } = require('./mxf-fixture.js');
const mkSrc = u8 => ({ size: u8.length, reads: 0, read: async function (o, l) { this.reads++; return u8.subarray(Math.max(0, o), Math.min(u8.length, o + l)); } });

(async () => {
  console.log('MXF reader');
  await test('probes OP1a header, descriptors and index (24-bit, 4 mono elements, sound slice)', async () => {
    const m = buildMxf({ sampleRate: 8000, bytes: 3, channels: 4, frames: 50, slices: true, silentChannel: 0 });
    const src = mkSrc(m.bytes);
    const p = await MX.probeMxf(src);
    assert.strictEqual(p.frames, 50); assert.strictEqual(p.fps, 25); assert.ok(Math.abs(p.durationSec - 2) < 1e-9);
    assert.strictEqual(p.sampleRate, 8000); assert.strictEqual(p.descriptors.length, 4); assert.strictEqual(p.descriptors[0].bits, 24);
    assert.strictEqual(p.soundSlice, 0); assert.strictEqual(p.missingIndexEntries, 0);
  });
  await test('window read is sample-exact, frame-aligned and reports silent vs live channels', async () => {
    const m = buildMxf({ sampleRate: 8000, bytes: 3, channels: 4, frames: 50, slices: true, silentChannel: 0 });
    const src = mkSrc(m.bytes); const p = await MX.probeMxf(src);
    const w = await MX.readMxfAudioWindow(src, p, 0.44, 1.2);
    assert.strictEqual(w.startSec, 0.44); assert.strictEqual(w.channels.length, 4);
    for (let c = 0; c < 4; c++) for (const i of [0, 1, 17, 300, w.channels[c].length - 1]) {
      const expect = m.sampleOf(c, Math.round(0.44 * 25) * m.spf + i) / 8388607;
      assert.ok(Math.abs(w.channels[c][i] - expect) < 1e-6, 'ch' + c + ' i' + i + ' ' + w.channels[c][i] + ' vs ' + expect);
    }
    assert.deepStrictEqual(w.activeChannels, [1, 2, 3]); assert.ok(w.channelRmsDb[0] <= -100);
    assert.ok(Math.abs(w.samples.length - w.channels[1].length) === 0);
    // mono mix is the average of the live channels
    assert.ok(Math.abs(w.samples[300] - (w.channels[1][300] + w.channels[2][300] + w.channels[3][300]) / 3) < 1e-6);
  });
  await test('reads only the sound elements it needs (no whole-file read)', async () => {
    const m = buildMxf({ sampleRate: 8000, bytes: 3, channels: 4, frames: 50, slices: true });
    const src = mkSrc(m.bytes); const p = await MX.probeMxf(src);
    src.reads = 0; await MX.readMxfAudioWindow(src, p, 0, 0.4); // 10 frames
    assert.ok(src.reads <= 12, 'reads=' + src.reads);
  });
  await test('falls back to walking content packages when the index has no sound slice', async () => {
    const m = buildMxf({ sampleRate: 8000, bytes: 3, channels: 4, frames: 30, slices: false });
    const src = mkSrc(m.bytes); const p = await MX.probeMxf(src);
    assert.strictEqual(p.soundSlice, -1);
    const w = await MX.readMxfAudioWindow(src, p, 0.2, 0.6);
    assert.strictEqual(w.channels.length, 4);
    const expect = m.sampleOf(2, 5 * m.spf + 7) / 8388607; assert.ok(Math.abs(w.channels[2][7] - expect) < 1e-6);
  });
  await test('handles a run-in before the header partition and 16-bit audio', async () => {
    const m = buildMxf({ sampleRate: 8000, bytes: 2, channels: 2, frames: 25, slices: true, runIn: 1000 });
    const src = mkSrc(m.bytes); const p = await MX.probeMxf(src);
    assert.strictEqual(p.runIn, 1000);
    const w = await MX.readMxfAudioWindow(src, p, 0.4, 0.8);
    const expect = m.sampleOf(1, 10 * m.spf + 3) / 32767; assert.ok(Math.abs(w.channels[1][3] - expect) < 1e-4, w.channels[1][3] + ' vs ' + expect);
    assert.strictEqual(w.bytesPerSample, 2);
  });
  await test('rejects non-MXF data', async () => {
    let threw = false; try { await MX.probeMxf(mkSrc(new Uint8Array(4096))); } catch (e) { threw = true; }
    assert.ok(threw);
  });
  console.log('\nAll ' + passed + ' MXF unit tests passed!');
})();
