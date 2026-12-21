/* Podcast Studio v5.0 unit tests — grade.js: colr/nclx probing, profile detection, Auto-Match convergence, .cube LUT */
const assert = require('assert');
const G = require('./grade.js');
const T = require('./takes.js');
let passed = 0, failed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); } }

// ---- tiny deterministic RNG + synthetic scene (display-referred Rec.709 pixels of a podcast set) ----
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function makeScene(n, seed) {
  const r = rng(seed), S = { n, r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n) };
  for (let i = 0; i < n; i++) {
    const u = r(); let R, Gc, B;
    if (u < 0.30) { const y = 0.45 + r() * 0.3; R = y * 1.12; Gc = y * 0.86; B = y * 0.72; }         // skin tones
    else if (u < 0.65) { const y = 0.10 + r() * 0.5; R = y * 0.92; Gc = y * 1.0; B = y * 1.08; }        // muted cool backdrop
    else if (u < 0.85) { const y = 0.02 + r() * 0.16; R = Gc = B = y; }                                // dark corners
    else { const y = 0.7 + r() * 0.25; R = Gc = B = y; }                                               // practicals / highlights
    S.r[i] = Math.min(1, R); S.g[i] = Math.min(1, Gc); S.b[i] = Math.min(1, B);
  }
  return S;
}
function mapSamples(S, fn) { const o = { n: S.n, r: new Float32Array(S.n), g: new Float32Array(S.n), b: new Float32Array(S.n) }; for (let i = 0; i < S.n; i++) { const t = fn(S.r[i], S.g[i], S.b[i]); o.r[i] = t[0]; o.g[i] = t[1]; o.b[i] = t[2]; } return o; }
const lerpSat = (r, g, b, k) => { const y = 0.2126 * r + 0.7152 * g + 0.0722 * b; return [y + (r - y) * k, y + (g - y) * k, y + (b - y) * k]; };
const clamp01 = v => Math.max(0, Math.min(1, v));

// ---- synthetic MP4 with a colr box ----
function box(type, ...parts) { const body = Buffer.concat(parts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p))); const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; }
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }
function buildMp4(colr, brand) {
  const entryFields = Buffer.concat([Buffer.alloc(6), u16(1), Buffer.alloc(16), u16(1920), u16(1080), u32(0x480000), u32(0x480000), u32(0), u16(1), Buffer.alloc(32), u16(24), u16(0xFFFF)]);
  const colrBox = colr ? (colr.type === 'nclc' ? box('colr', Buffer.from('nclc'), u16(colr.p), u16(colr.t), u16(colr.m)) : box('colr', Buffer.from('nclx'), u16(colr.p), u16(colr.t), u16(colr.m), Buffer.from([colr.full ? 0x80 : 0]))) : Buffer.alloc(0);
  const avc1 = box('avc1', entryFields, box('avcC', Buffer.from([1, 100, 0, 40, 0xFF, 0xE0])), colrBox);
  const stsd = box('stsd', u32(0), u32(1), avc1);
  const stts = box('stts', u32(0), u32(1), u32(250), u32(1000));
  const stbl = box('stbl', stsd, stts);
  const hdlr = box('hdlr', u32(0), u32(0), Buffer.from('vide'), Buffer.alloc(12), Buffer.from('v\0'));
  const mdhd = box('mdhd', u32(0), u32(0), u32(0), u32(25000), u32(250000), u16(0x55c4), u16(0));
  const mdia = box('mdia', mdhd, hdlr, box('minf', stbl));
  const tkhd = box('tkhd', u32(3), u32(0), u32(0), u32(1), u32(0), u32(10), Buffer.alloc(8), u16(0), u16(0), u16(0), u16(0), Buffer.alloc(36), u32(1920 * 65536), u32(1080 * 65536));
  const mvhd = box('mvhd', u32(0), u32(0), u32(0), u32(1000), u32(10000), u32(0x10000), u16(0x100), Buffer.alloc(70));
  const moov = box('moov', mvhd, box('trak', tkhd, mdia));
  const ftyp = box('ftyp', Buffer.from(brand || 'isom'), u32(0), Buffer.from('isomiso2'));
  return Buffer.concat([ftyp, moov]);
}
const srcOf = buf => ({ size: buf.length, read: async (o, l) => new Uint8Array(buf.subarray(o, Math.min(buf.length, o + l))) });

(async () => {
  await test('colr/nclx tag classification: Rec.709, HLG phone HDR, PQ, Rec.2020', () => {
    assert.strictEqual(G.classifyColorTag({ primaries: 1, transfer: 1, matrix: 1 }).kind, 'rec709');
    assert.strictEqual(G.classifyColorTag({ primaries: 1, transfer: 6, matrix: 6 }).kind, 'rec709');
    assert.strictEqual(G.classifyColorTag({ primaries: 9, transfer: 18, matrix: 9 }).kind, 'hlg');
    assert.strictEqual(G.classifyColorTag({ primaries: 9, transfer: 16, matrix: 9 }).kind, 'pq');
    assert.strictEqual(G.classifyColorTag({ primaries: 9, transfer: 1, matrix: 9 }).kind, 'rec2020');
    assert.strictEqual(G.classifyColorTag(null).kind, 'unknown');
  });
  await test('MP4 colr (nclx) box is parsed by takes.js probeMp4: primaries / transfer / matrix / range + ftyp brand', async () => {
    let p = await T.probeMp4(srcOf(buildMp4({ type: 'nclx', p: 9, t: 18, m: 9, full: false }, 'qt  ')));
    assert.deepStrictEqual(p.video.color, { type: 'nclx', primaries: 9, transfer: 18, matrix: 9, fullRange: false });
    assert.strictEqual(p.ftyp, 'qt  ');
    assert.strictEqual(p.video.width, 1920); assert.strictEqual(p.video.height, 1080);
    p = await T.probeMp4(srcOf(buildMp4({ type: 'nclx', p: 1, t: 1, m: 1, full: true }, 'XAVC')));
    assert.deepStrictEqual(p.video.color, { type: 'nclx', primaries: 1, transfer: 1, matrix: 1, fullRange: true });
    assert.strictEqual(p.ftyp, 'XAVC');
    p = await T.probeMp4(srcOf(buildMp4({ type: 'nclc', p: 1, t: 1, m: 1 })));
    assert.strictEqual(p.video.color.type, 'nclc'); assert.strictEqual(p.video.color.fullRange, null);
    p = await T.probeMp4(srcOf(buildMp4(null)));
    assert.strictEqual(p.video.color, null);
  });
  await test('tagged HLG / PQ files are detected from the tag alone (phone HDR)', () => {
    const hlg = G.detectProfile({ tag: { primaries: 9, transfer: 18, matrix: 9 }, stats: { p5: 0.02, p95: 0.99, satMed: 0.4 } });
    assert.strictEqual(hlg.id, 'hlg'); assert.strictEqual(hlg.label, 'Phone HDR (HLG)'); assert.strictEqual(hlg.confidence, 'high');
    assert.strictEqual(G.detectProfile({ tag: { primaries: 9, transfer: 16, matrix: 9 } }).id, 'pq');
  });
  await test('flat / log detection from frame statistics even when the container says Rec.709', () => {
    const tag709 = { primaries: 1, transfer: 1, matrix: 1 };
    const flat = { p5: 0.12, p50: 0.4, p95: 0.74, satMed: 0.09 };
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: flat }).id, 'flat');
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: flat }).label, 'Flat / Log');
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: flat, filename: 'C0042.MP4' }).id, 'slog3');
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: flat, ftyp: 'XAVC' }).id, 'slog3');
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: flat, filename: 'MVI_0007.MP4' }).id, 'clog');
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: flat, filename: 'P1000123.MP4' }).id, 'vlog');
    // normal contrast / saturated / black point near zero -> Rec.709
    assert.strictEqual(G.detectProfile({ tag: tag709, stats: { p5: 0.04, p50: 0.45, p95: 0.9, satMed: 0.3 } }).id, 'rec709');
    assert.strictEqual(G.detectProfile({ tag: null, stats: { p5: 0.12, p50: 0.45, p95: 0.9, satMed: 0.3 } }).id, 'rec709', 'high ceiling -> not flat');
    assert.strictEqual(G.detectProfile({ tag: null, stats: { p5: 0.12, p50: 0.4, p95: 0.74, satMed: 0.3 } }).id, 'rec709', 'saturated -> not flat');
  });
  await test('frame statistics: p5 / p50 / p95, mid-tone colour, saturation', () => {
    const S = makeScene(4000, 1), st = G.sampleStats(S);
    assert.ok(st.p5 < st.p50 && st.p50 < st.p95);
    assert.ok(st.mid[0] > st.mid[2], 'warm skin tones -> R > B in mids');
    const grey = { n: 100, r: new Float32Array(100).fill(0.5), g: new Float32Array(100).fill(0.5), b: new Float32Array(100).fill(0.5) };
    const sg = G.sampleStats(grey); assert.ok(Math.abs(sg.p50 - 0.5) < 1e-6 && sg.sat < 1e-6);
    const px = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]); const rs = G.rgbaToSamples(px, 1); assert.strictEqual(rs.n, 2); assert.strictEqual(rs.r[0], 1);
  });
  await test('input profiles: monotonic, black stays black, 18% grey lands near mid grey, HLG/PQ reference white ~ 1.0', () => {
    for (const id of ['clog', 'slog3', 'vlog', 'flat']) {
      const c = G.compileGrade(G.defaultGrade(), id); let prev = -1;
      for (let i = 0; i <= 255; i++) { const v = c.apply(i / 255, i / 255, i / 255)[0]; assert.ok(v >= prev - 1e-9, id + ' monotonic at ' + i); prev = v; }
      assert.ok(c.apply(0, 0, 0)[0] < 0.01, id + ' black');
      assert.ok(c.apply(1, 1, 1)[0] > 0.99, id + ' white');
    }
    assert.ok(Math.abs(G.compileGrade(G.defaultGrade(), 'slog3').apply(420 / 1023, 420 / 1023, 420 / 1023)[0] - 0.45) < 0.04, 'S-Log3 18% grey');
    assert.ok(Math.abs(G.compileGrade(G.defaultGrade(), 'vlog').apply(0.4233, 0.4233, 0.4233)[0] - 0.45) < 0.04, 'V-Log 18% grey');
    assert.ok(Math.abs(G.compileGrade(G.defaultGrade(), 'clog').apply(0.3431, 0.3431, 0.3431)[0] - 0.45) < 0.04, 'C-Log 18% grey');
    const hlg = G.compileGrade(G.defaultGrade(), 'hlg', 'file'), pq = G.compileGrade(G.defaultGrade(), 'pq', 'file');
    assert.ok(Math.abs(hlg.apply(0.75, 0.75, 0.75)[0] - 0.95) < 0.05, 'HLG 75% = 203 nit ref white');
    assert.ok(Math.abs(pq.apply(0.58, 0.58, 0.58)[0] - 0.95) < 0.05, 'PQ 58% = 203 nit ref white');
    const n = hlg.apply(0.5, 0.5, 0.5); assert.ok(Math.abs(n[0] - n[1]) < 0.01 && Math.abs(n[1] - n[2]) < 0.01, 'grey stays neutral through the BT.2020 -> 709 matrix');
    const ident = G.compileGrade(G.defaultGrade(), 'hlg', 'preview'); assert.ok(!ident.identity, 'HDR preview still tames saturation');
    assert.strictEqual(G.compileGrade(G.defaultGrade(), 'rec709').identity, true);
  });
  await test('Input Profile dropdown resolution: Auto -> detected, HDR option -> HLG/PQ', () => {
    assert.strictEqual(G.resolveProfile('auto', { id: 'flat' }), 'flat');
    assert.strictEqual(G.resolveProfile('auto', null), 'rec709');
    assert.strictEqual(G.resolveProfile('hdr', { id: 'pq' }), 'pq');
    assert.strictEqual(G.resolveProfile('hdr', { id: 'rec709' }), 'hlg');
    assert.strictEqual(G.resolveProfile('slog3', { id: 'hlg' }), 'slog3');
    assert.deepStrictEqual(G.PROFILE_OPTIONS.map(o => o.value), ['auto', 'rec709', 'clog', 'slog3', 'vlog', 'flat', 'hdr']);
  });
  await test('every slider moves the picture the right way and stays within 0..1 / monotonic', () => {
    const base = G.compileGrade(G.defaultGrade(), 'rec709');
    const g = (k, v) => G.compileGrade(Object.assign(G.defaultGrade(), { [k]: v }), 'rec709');
    const at = (c, x) => c.apply(x, x, x);
    assert.ok(at(g('exposure', 1), 0.3)[0] > at(base, 0.3)[0] + 0.1 && at(g('exposure', -1), 0.5)[0] < 0.4);
    assert.ok(at(g('contrast', 40), 0.8)[0] > 0.8 && at(g('contrast', 40), 0.2)[0] < 0.2);
    assert.ok(at(g('contrast', -40), 0.8)[0] < 0.8 && at(g('contrast', -40), 0.2)[0] > 0.2);
    assert.ok(at(g('highlights', -50), 0.9)[0] < 0.9 && Math.abs(at(g('highlights', -50), 0.1)[0] - 0.1) < 0.02);
    assert.ok(at(g('shadows', 50), 0.1)[0] > 0.15 && Math.abs(at(g('shadows', 50), 0.9)[0] - 0.9) < 0.02);
    const warm = g('temperature', 40).apply(0.5, 0.5, 0.5); assert.ok(warm[0] > warm[2] + 0.05, 'warm = more red than blue');
    const cool = g('temperature', -40).apply(0.5, 0.5, 0.5); assert.ok(cool[2] > cool[0] + 0.05);
    const mag = g('tint', 40).apply(0.5, 0.5, 0.5); assert.ok(mag[1] < mag[0] && mag[1] < mag[2], '+tint = magenta (less green)');
    const gr = g('tint', -40).apply(0.5, 0.5, 0.5); assert.ok(gr[1] > gr[0] && gr[1] > gr[2]);
    const desat = g('saturation', -100).apply(0.8, 0.4, 0.2); assert.ok(Math.abs(desat[0] - desat[1]) < 1e-6 && Math.abs(desat[1] - desat[2]) < 1e-6);
    const sat = g('saturation', 60).apply(0.6, 0.45, 0.4); assert.ok(sat[0] - sat[2] > 0.6 - 0.4);
    assert.ok(at(g('lift', 40), 0.05)[0] > 0.05 + 0.03 && at(g('gain', 40), 0.5)[0] > 0.6 && at(g('gamma', 40), 0.5)[0] > 0.57);
    for (const k of G.GRADE_KEYS) for (const v of [G.GRADE_LIMITS[k][0], G.GRADE_LIMITS[k][1]]) {
      const c = g(k, v); for (const ch of [0, 1, 2]) { let prev = -1; for (let i = 0; i <= 64; i++) { const x = i / 64, px = [x, x, x]; const o = c.apply(px[0], px[1], px[2])[ch]; assert.ok(o >= -1e-9 && o <= 1 + 1e-9, k + '=' + v + ' range'); if (k !== 'saturation' && k !== 'vibrance' && k !== 'tint' && k !== 'temperature') assert.ok(o >= prev - 1e-6, k + '=' + v + ' monotonic @' + i); prev = o; } }
    }
  });
  await test('vibrance lifts dull colours more than saturated ones and protects skin tones', () => {
    const c = G.compileGrade(Object.assign(G.defaultGrade(), { vibrance: 80 }), 'rec709');
    const dull = [0.52, 0.5, 0.48], vivid = [0.9, 0.1, 0.1], skin = [0.78, 0.58, 0.46];
    const gain = (px, o) => { const y = k => 0.2126 * k[0] + 0.7152 * k[1] + 0.0722 * k[2]; const sat = k => Math.max(...k) - Math.min(...k); return sat(o) / sat(px); };
    const gDull = gain(dull, c.apply(...dull)), gVivid = gain(vivid, c.apply(...vivid)), gSkin = gain(skin, c.apply(...skin));
    assert.ok(gDull > gVivid, 'low-sat boosted more than high-sat'); assert.ok(gDull > gSkin, 'skin protected vs dull blue-grey');
    assert.ok(G.skinWeight(...skin) > 0.5 && G.skinWeight(0.1, 0.2, 0.9) === 0);
  });
  await test('Auto-Match all cameras: dark, flat/log, warm and phone-oversaturated cameras converge on the reference camera', () => {
    const scene = makeScene(6000, 7);
    const ref = scene;
    const dark = mapSamples(scene, (r, g, b) => [Math.pow(r, 1.7) * 0.85, Math.pow(g, 1.7) * 0.85, Math.pow(b, 1.7) * 0.85]);
    const flat = mapSamples(scene, (r, g, b) => { const t = lerpSat(r, g, b, 0.55); return t.map(v => clamp01(0.09 + 0.70 * v)); });
    const warm = mapSamples(scene, (r, g, b) => [clamp01(r * 1.16), g, clamp01(b * 0.82)]);
    const phone = mapSamples(scene, (r, g, b) => { const t = lerpSat(r, g, b, 1.55); return [clamp01(t[0] * 1.03), clamp01(t[1]), clamp01(t[2])]; });
    const cams = [
      { id: 'ref', samples: ref, profileId: 'rec709', grade: G.defaultGrade() },
      { id: 'dark', samples: dark, profileId: 'rec709', grade: G.defaultGrade() },
      { id: 'flat', samples: flat, profileId: 'flat', grade: G.defaultGrade() },
      { id: 'warm', samples: warm, profileId: 'rec709', grade: G.defaultGrade() },
      { id: 'phone', samples: phone, profileId: 'rec709', grade: G.defaultGrade() }
    ];
    const res = G.autoMatch(cams, 'ref');
    const tgt = res.target;
    for (const c of cams) {
      const rep = res.reports[c.id], after = G.sampleStats(G.transformSamples(c.samples, G.compileGrade(res.grades[c.id], c.profileId)));
      if (c.id === 'ref') { assert.ok(rep.reference); continue; }
      const beforeErr = Math.abs(rep.before.p50 - tgt.p50) + Math.abs(rep.before.mid[0] / rep.before.mid[2] - tgt.mid[0] / tgt.mid[2]) * 0.3 + Math.abs(rep.before.sat - tgt.sat);
      const afterErr = Math.abs(after.p50 - tgt.p50) + Math.abs(after.mid[0] / after.mid[2] - tgt.mid[0] / tgt.mid[2]) * 0.3 + Math.abs(after.sat - tgt.sat);
      assert.ok(afterErr < beforeErr || beforeErr < 0.03, c.id + ' got closer (' + beforeErr.toFixed(3) + ' -> ' + afterErr.toFixed(3) + ')');
      assert.ok(Math.abs(after.p50 - tgt.p50) < 0.02, c.id + ' median luma ' + after.p50.toFixed(3) + ' vs ' + tgt.p50.toFixed(3));
      assert.ok(Math.abs(after.p5 - tgt.p5) < 0.04, c.id + ' shadows ' + after.p5.toFixed(3) + ' vs ' + tgt.p5.toFixed(3));
      assert.ok(Math.abs(after.p95 - tgt.p95) < 0.05, c.id + ' highlights ' + after.p95.toFixed(3) + ' vs ' + tgt.p95.toFixed(3));
      const wbA = Math.log(after.mid[0] / after.mid[2]), wbT = Math.log(tgt.mid[0] / tgt.mid[2]);
      assert.ok(Math.abs(wbA - wbT) < 0.03, c.id + ' white balance R/B ' + Math.exp(wbA).toFixed(3) + ' vs ' + Math.exp(wbT).toFixed(3));
      const gmA = Math.log(after.mid[1] / Math.sqrt(after.mid[0] * after.mid[2])), gmT = Math.log(tgt.mid[1] / Math.sqrt(tgt.mid[0] * tgt.mid[2]));
      assert.ok(Math.abs(gmA - gmT) < 0.03, c.id + ' tint');
      assert.ok(Math.abs(after.sat - tgt.sat) / tgt.sat < 0.12, c.id + ' saturation ' + after.sat.toFixed(3) + ' vs ' + tgt.sat.toFixed(3));
      const g = res.grades[c.id];
      for (const k of G.GRADE_KEYS) assert.ok(g[k] >= G.GRADE_LIMITS[k][0] && g[k] <= G.GRADE_LIMITS[k][1], c.id + ' ' + k + ' within slider range');
      assert.ok(g.saturation <= 40 && g.saturation >= -60, 'sensible saturation clamp');
    }
    // the dark camera needs a positive exposure, the warm one a cool shift, the phone one less saturation
    assert.ok(res.grades.dark.exposure > 0.3, 'dark cam brightened'); assert.ok(res.grades.warm.temperature < -3, 'warm cam cooled'); assert.ok(res.grades.phone.saturation < -10, 'phone saturation tamed');
    assert.deepStrictEqual(Object.keys(res.grades).sort(), ['dark', 'flat', 'phone', 'ref', 'warm']);
  });
  await test('Auto-Match to the Natural Podcast Target (no reference camera)', () => {
    const scene = makeScene(5000, 99), dark = mapSamples(scene, (r, g, b) => [r * 0.55, g * 0.55, b * 0.55]);
    const res = G.autoMatch([{ id: 'a', samples: dark, profileId: 'rec709', grade: G.defaultGrade() }], 'natural');
    const after = G.sampleStats(G.transformSamples(dark, G.compileGrade(res.grades.a, 'rec709')));
    assert.ok(Math.abs(after.p50 - G.NATURAL_TARGET.p50) < 0.03, 'median luma on target ' + after.p50.toFixed(3));
    assert.ok(res.grades.a.exposure > 0.4);
  });
  await test('.cube 3D LUT export: header, size, red-fastest ordering, value range, parse round trip', () => {
    const N = 17, id = G.buildLut3D(G.compileGrade(G.defaultGrade(), 'rec709'), N), txt = G.toCube(id, N, 'Test "grade"');
    const lines = txt.trim().split('\n');
    assert.ok(/^TITLE "Test 'grade'"$/.test(lines.find(l => l.startsWith('TITLE'))));
    assert.ok(lines.includes('LUT_3D_SIZE 17') && lines.includes('DOMAIN_MIN 0.0 0.0 0.0') && lines.includes('DOMAIN_MAX 1.0 1.0 1.0'));
    const rows = lines.filter(l => /^[0-9.\-]+ [0-9.\-]+ [0-9.\-]+$/.test(l));
    assert.strictEqual(rows.length, N * N * N);
    assert.strictEqual(rows[0], '0.000000 0.000000 0.000000');
    assert.strictEqual(rows[1], (1 / 16).toFixed(6) + ' 0.000000 0.000000', 'red changes fastest');
    assert.strictEqual(rows[N], '0.000000 ' + (1 / 16).toFixed(6) + ' 0.000000', 'then green');
    assert.strictEqual(rows[N * N], '0.000000 0.000000 ' + (1 / 16).toFixed(6), 'then blue');
    assert.strictEqual(rows[rows.length - 1], '1.000000 1.000000 1.000000');
    const p = G.parseCube(txt); assert.strictEqual(p.N, N); assert.strictEqual(p.data.length, N * N * N * 3);
    const gr = Object.assign(G.defaultGrade(), { exposure: 0.6, contrast: 25, temperature: 12, saturation: 15, vibrance: 20 });
    const lutErr = (prof, grd, n) => { const comp = G.compileGrade(grd, prof), Ln = G.parseCube(G.toCube(G.buildLut3D(comp, n), n, 'x')); let mx = 0, sum = 0, r = rng(3); for (let i = 0; i < 600; i++) { const px = [r(), r(), r()], a = comp.apply(...px), b = G.sampleLut(Ln.data, n, ...px); for (let c = 0; c < 3; c++) { const e = Math.abs(a[c] - b[c]); mx = Math.max(mx, e); sum += e; } } return { mx, mean: sum / 1800 }; };
    const e709 = lutErr('rec709', gr, 33); assert.ok(e709.mx < 0.02, '33^3 LUT reproduces a Rec.709 grade (max err ' + e709.mx.toFixed(4) + ')');
    const eLog = lutErr('slog3', gr, 33); assert.ok(eLog.mean < 0.005, '33^3 LUT reproduces an S-Log3 grade (mean err ' + eLog.mean.toFixed(4) + ', max ' + eLog.mx.toFixed(3) + ')');
    assert.ok(lutErr('slog3', gr, 17).mean > eLog.mean, '17^3 is coarser than 33^3');
    assert.ok(rows.every(l => l.split(' ').every(v => Number(v) >= 0 && Number(v) <= 1)));
  });
  await test('WebGL curve texture holds the three 256-entry channel curves (RGBA8, 256 x 1)', () => {
    const comp = G.compileGrade(Object.assign(G.defaultGrade(), { exposure: 0.4, contrast: 20, temperature: 15 }), 'flat'), t = G.curvesToTexture(comp), cv = comp.curves();
    assert.strictEqual(t.width, 256); assert.strictEqual(t.height, 1); assert.strictEqual(t.bytes.length, 1024);
    for (const i of [0, 17, 128, 200, 255]) assert.deepStrictEqual([t.bytes[i * 4], t.bytes[i * 4 + 1], t.bytes[i * 4 + 2], t.bytes[i * 4 + 3]], [cv[0][i], cv[1][i], cv[2][i], 255]);
    assert.ok(cv[0][128] > cv[2][128], 'warmer red curve');
  });
  await test('Canvas2D fallback (1D curves + saturation) agrees with the compiled grade', () => {
    const gr = Object.assign(G.defaultGrade(), { exposure: 0.3, contrast: 18, temperature: -10, shadows: 20, saturation: 12, vibrance: 25 });
    for (const prof of ['rec709', 'flat', 'slog3', 'hlg']) {
      const comp = G.compileGrade(gr, prof), r = rng(11), px = new Uint8ClampedArray(4 * 300), ref = [];
      for (let i = 0; i < 300; i++) { px[i * 4] = r() * 255; px[i * 4 + 1] = r() * 255; px[i * 4 + 2] = r() * 255; px[i * 4 + 3] = 255; ref.push(comp.apply(px[i * 4] / 255, px[i * 4 + 1] / 255, px[i * 4 + 2] / 255)); }
      const img = { data: new Uint8ClampedArray(px) }; G.applyToImageData(img, comp);
      let m = 0; for (let i = 0; i < 300; i++) for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(img.data[i * 4 + c] - ref[i][c] * 255));
      assert.ok(m <= 6, prof + ' max diff ' + m.toFixed(1) + ' levels');
    }
    const ident = { data: new Uint8ClampedArray([10, 20, 30, 255]) }; G.applyToImageData(ident, G.compileGrade(G.defaultGrade(), 'rec709')); assert.deepStrictEqual(Array.from(ident.data), [10, 20, 30, 255]);
  });
  await test('grade sanitising + keys: clamps to slider ranges, ignores junk, key changes with every slider', () => {
    const g = G.clampGrade({ exposure: 9, contrast: -999, temperature: 'x', profile: 'nonsense', saturation: 33.333 });
    assert.strictEqual(g.exposure, 2); assert.strictEqual(g.contrast, -50); assert.strictEqual(g.temperature, 0); assert.strictEqual(g.profile, 'auto'); assert.strictEqual(g.saturation, 33.33);
    assert.strictEqual(G.clampGrade(JSON.parse(JSON.stringify(g))).saturation, 33.33);
    assert.ok(G.gradeIsNeutral(G.defaultGrade()) && !G.gradeIsNeutral(g));
    const k0 = G.gradeKey(G.defaultGrade(), 'rec709'); for (const k of G.GRADE_KEYS) assert.notStrictEqual(G.gradeKey(Object.assign(G.defaultGrade(), { [k]: 5 }), 'rec709'), k0, k);
    assert.notStrictEqual(G.gradeKey(G.defaultGrade(), 'flat'), k0);
  });
  await test('v6.1 Colored-light immunity: 35% neon purple/cyan LED background does not swing WB off neutral', () => {
    const clean = makeScene(6000, 42);
    const lit = { n: clean.n, r: new Float32Array(clean.r), g: new Float32Array(clean.g), b: new Float32Array(clean.b) };
    for (let i = 0; i < Math.floor(clean.n * 0.35); i++) {
      if (i % 2 === 0) { lit.r[i] = 0.84; lit.g[i] = 0.08; lit.b[i] = 0.92; } // neon purple/magenta
      else             { lit.r[i] = 0.05; lit.g[i] = 0.86; lit.b[i] = 0.95; } // neon cyan
    }
    const resRef = G.autoMatch([
      { id: 'ref', samples: clean, profileId: 'rec709', grade: G.defaultGrade() },
      { id: 'lit', samples: lit,   profileId: 'rec709', grade: G.defaultGrade() },
    ], 'ref');
    assert.ok(resRef.reports.lit.coloredLightPct >= 30, 'detected >=30% colored light, got ' + resRef.reports.lit.coloredLightPct);
    assert.ok(Math.abs(resRef.grades.lit.temperature) <= 4, 'WB temp unaffected by purple/cyan LEDs: ' + resRef.grades.lit.temperature);
    assert.ok(Math.abs(resRef.grades.lit.tint) <= 4, 'WB tint unaffected by purple/cyan LEDs: ' + resRef.grades.lit.tint);
    assert.ok(Math.abs(resRef.grades.lit.saturation) <= 8, 'saturation not crushed by LEDs: ' + resRef.grades.lit.saturation);
  });
  await test('v6.1 Cinematic Balanced target stays strictly within conservative guardrails (never extreme)', () => {
    const scene = makeScene(5000, 77);
    const extreme = mapSamples(scene, (r, g, b) => [clamp01(r * 0.35 * 1.4), clamp01(g * 0.35), clamp01(b * 0.35 * 0.55)]);
    const res = G.autoMatch([{ id: 'ext', samples: extreme, profileId: 'rec709', grade: G.defaultGrade() }], 'cinematic');
    const g = res.grades.ext;
    assert.ok(Math.abs(g.exposure) <= 0.45 + 1e-6, 'exposure capped at ±0.45: ' + g.exposure);
    assert.ok(Math.abs(g.temperature) <= 18 + 1e-6, 'temp capped at ±18: ' + g.temperature);
    assert.ok(Math.abs(g.tint) <= 18 + 1e-6, 'tint capped at ±18: ' + g.tint);
    assert.ok(g.contrast >= -12 - 1e-6 && g.contrast <= 15 + 1e-6, 'contrast capped: ' + g.contrast);
    assert.ok(Math.abs(g.shadows) <= 25 + 1e-6, 'shadows capped: ' + g.shadows);
    assert.ok(Math.abs(g.highlights) <= 25 + 1e-6, 'highlights capped: ' + g.highlights);
    assert.ok(g.saturation >= -15 - 1e-6 && g.saturation <= 12 + 1e-6, 'saturation capped: ' + g.saturation);
  });
  console.log('\n' + (failed ? failed + ' grade test(s) FAILED' : 'All ' + passed + ' grade unit tests passed!'));
  process.exit(failed ? 1 : 0);
})();
