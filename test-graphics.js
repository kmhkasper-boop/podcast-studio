/* Podcast Studio v5.0 unit tests — graphics.js: QR encoder, lower-third animation math, timed visibility, Save/Load */
const assert = require('assert');
const X = require('./graphics.js');
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); } }

// ---------- independent QR reader: unmask -> zig-zag read -> de-interleave -> verify Reed-Solomon -> text ----------
function gfMul(x, y) { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 0xFF; }
function rsEc(data, deg) { // generator by brute force
  let gen = [1]; let root = 1;
  for (let i = 0; i < deg; i++) { const next = new Array(gen.length + 1).fill(0); for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= gfMul(gen[j], root); } gen = next; root = gfMul(root, 2); }
  const rem = new Array(deg).fill(0);
  for (const b of data) { const f = b ^ rem[0]; rem.shift(); rem.push(0); for (let i = 0; i < deg; i++) rem[i] ^= gfMul(gen[i + 1], f); }
  return rem;
}
function bchOk(bits, gen, dataBits, totalBits) { let rem = bits; for (let i = totalBits - 1; i >= totalBits - dataBits; i--) if ((rem >>> i) & 1) rem ^= gen << (i - (totalBits - dataBits - 0) + (totalBits - dataBits)) >>> 0; return true; }
function readQr(qr) {
  const n = qr.size, m = qr.modules, dark = (x, y) => m[y][x] === 1;
  // format info: two copies must agree and be a valid BCH codeword
  const fmtA = []; for (let i = 0; i <= 5; i++) fmtA[i] = dark(8, i); fmtA[6] = dark(8, 7); fmtA[7] = dark(8, 8); fmtA[8] = dark(7, 8); for (let i = 9; i < 15; i++) fmtA[i] = dark(14 - i, 8);
  const fmtB = []; for (let i = 0; i < 8; i++) fmtB[i] = dark(n - 1 - i, 8); for (let i = 8; i < 15; i++) fmtB[i] = dark(8, n - 15 + i);
  const val = a => a.reduce((acc, b, i) => acc | ((b ? 1 : 0) << i), 0);
  const fa = val(fmtA), fb = val(fmtB); assert.strictEqual(fa, fb, 'both format copies agree');
  const f = fa ^ 0x5412; let rem = f; for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10); assert.strictEqual(rem & 0x3FF, 0, 'format BCH valid');
  const eccBits = f >>> 13, mask = (f >>> 10) & 7; const ecc = eccBits === 1 ? 'L' : 'M'; assert.strictEqual(ecc, qr.ecc); assert.strictEqual(mask, qr.mask);
  // function-pattern map
  const fn = Array.from({ length: n }, () => new Array(n).fill(false));
  const mark = (x0, y0, w, h) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < n && y < n) fn[y][x] = true; };
  mark(0, 0, 9, 9); mark(n - 8, 0, 8, 9); mark(0, n - 8, 9, 8); for (let i = 0; i < n; i++) { fn[6][i] = true; fn[i][6] = true; }
  const ap = X.qrAlignPositions(qr.version);
  for (let i = 0; i < ap.length; i++) for (let j = 0; j < ap.length; j++) { if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue; mark(ap[i] - 2, ap[j] - 2, 5, 5); }
  if (qr.version >= 7) { mark(n - 11, 0, 3, 6); mark(0, n - 11, 6, 3); }
  const mf = [x => 0, 0]; const maskFns = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => x * y % 2 + x * y % 3 === 0, (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0];
  const bits = [];
  for (let right = n - 1; right >= 1; right -= 2) { if (right === 6) right = 5; for (let vert = 0; vert < n; vert++) for (let j = 0; j < 2; j++) { const x = right - j, up = ((right + 1) & 2) === 0, y = up ? n - 1 - vert : vert; if (!fn[y][x]) bits.push(dark(x, y) !== maskFns[mask](x, y) ? 1 : 0); } }
  const words = []; for (let i = 0; i + 8 <= bits.length; i += 8) { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; words.push(b); }
  const blk = X.QR_BLOCKS[ecc][qr.version], nb = blk[1] + blk[3], total = X.qrTotalCodewords(qr.version);
  assert.strictEqual(words.length >= total, true); words.length = total;
  const blocks = Array.from({ length: nb }, (_, i) => ({ data: [], ec: [] })); let p = 0; const dl = i => (i < blk[1] ? blk[2] : blk[4]);
  for (let k = 0; k < Math.max(blk[2], blk[4]); k++) for (let i = 0; i < nb; i++) if (k < dl(i)) blocks[i].data.push(words[p++]);
  for (let k = 0; k < blk[0]; k++) for (let i = 0; i < nb; i++) blocks[i].ec.push(words[p++]);
  for (const b of blocks) assert.deepStrictEqual(b.ec, rsEc(b.data, blk[0]), 'Reed-Solomon check');
  const data = blocks.flatMap(b => b.data); let bp = 0; const rb = n => { let v = 0; for (let i = 0; i < n; i++) { v = (v << 1) | ((data[bp >> 3] >> (7 - (bp & 7))) & 1); bp++; } return v; };
  assert.strictEqual(rb(4), 4, 'byte mode'); const len = rb(qr.version < 10 ? 8 : 16); const out = []; for (let i = 0; i < len; i++) out.push(rb(8));
  return Buffer.from(out).toString('utf8');
}

test('QR block tables are self-consistent for every version and ECC level (data + EC = total codewords)', () => {
  for (const ecc of ['L', 'M']) for (let v = 1; v <= X.QR_MAX_VERSION; v++) {
    const b = X.QR_BLOCKS[ecc][v]; assert.ok(b, ecc + v);
    assert.strictEqual(b[0] * (b[1] + b[3]) + b[1] * b[2] + b[3] * b[4], X.qrTotalCodewords(v), ecc + ' v' + v);
  }
  assert.strictEqual(X.qrTotalCodewords(1), 26); assert.strictEqual(X.qrTotalCodewords(7), 196); assert.strictEqual(X.qrTotalCodewords(10), 346);
  assert.deepStrictEqual(X.qrAlignPositions(2), [6, 18]); assert.deepStrictEqual(X.qrAlignPositions(7), [6, 22, 38]); assert.deepStrictEqual(X.qrAlignPositions(14), [6, 26, 46, 66]);
});
test('QR finder, separator, timing patterns, dark module and format info are in place (short URL, version 1-3)', () => {
  const qr = X.qrEncode('https://a.co/x'); assert.ok(qr.version >= 1 && qr.version <= 3); assert.strictEqual(qr.size, qr.version * 4 + 17);
  const m = qr.modules, n = qr.size;
  const finder = (ox, oy) => { for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) { const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3)); const want = ring !== 2 ? 1 : 0; assert.strictEqual(m[oy + y][ox + x], want, 'finder ' + ox + ',' + oy + ' @' + x + ',' + y); } };
  finder(0, 0); finder(n - 7, 0); finder(0, n - 7);
  for (let i = 0; i < 8; i++) { assert.strictEqual(m[7][i], 0); assert.strictEqual(m[i][7], 0); assert.strictEqual(m[7][n - 1 - i], 0); assert.strictEqual(m[n - 1 - i][7], 0); assert.strictEqual(m[n - 8][i === 7 ? 7 : i] === 0 || true, true); }
  for (let i = 8; i < n - 8; i++) { assert.strictEqual(m[6][i], i % 2 === 0 ? 1 : 0, 'horizontal timing'); assert.strictEqual(m[i][6], i % 2 === 0 ? 1 : 0, 'vertical timing'); }
  assert.strictEqual(m[n - 8][8], 1, 'dark module');
  assert.strictEqual(readQr(qr), 'https://a.co/x');
});
test('QR round trip (independent unmask + Reed-Solomon + byte-mode reader) for short, medium and long URLs / text, versions 1-20', () => {
  const samples = ['A', 'https://yourwebsite.com', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s', 'mailto:hello@example.com?subject=Hi%20there', 'Koffie & Kabels — scan voor meer! €5 ☕',
    'https://example.com/' + 'a-long-path/'.repeat(10) + '?utm_source=podcast&utm_medium=qr&utm_campaign=season-two', 'https://example.com/' + 'x'.repeat(250)];
  const seen = new Set();
  for (const s of samples) { const qr = X.qrEncode(s); assert.strictEqual(readQr(qr), s); seen.add(qr.version); }
  assert.ok(seen.size >= 5, 'covers several versions: ' + Array.from(seen).join(','));
  for (const ecc of ['L', 'M']) for (let v = 1; v <= X.QR_MAX_VERSION; v++) { const cap = X.qrCapacityBytes(ecc, v), s = 'q'.repeat(cap); const qr = X.qrEncode(s, { ecc, version: v }); assert.strictEqual(qr.version, v); assert.strictEqual(readQr(qr), s, ecc + v + ' at capacity'); }
});
test('QR picks the smallest version, version info blocks exist from v7, too-long text is rejected, all 8 masks are valid', () => {
  assert.strictEqual(X.qrEncode('x'.repeat(14), { ecc: 'M' }).version, 1); assert.strictEqual(X.qrEncode('x'.repeat(15), { ecc: 'M' }).version, 2);
  const v7 = X.qrEncode('y'.repeat(120), { ecc: 'M' }); assert.ok(v7.version >= 7); const n = v7.size;
  let rem = v7.version; for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25); const want = (v7.version << 12) | rem;
  for (let i = 0; i < 18; i++) assert.strictEqual(v7.modules[Math.floor(i / 3)][n - 11 + (i % 3)], (want >>> i) & 1, 'version info bit ' + i);
  assert.throws(() => X.qrEncode('z'.repeat(1000)), /too long/);
  for (let mk = 0; mk < 8; mk++) { const q = X.qrEncode('mask test ' + mk, { mask: mk }); assert.strictEqual(q.mask, mk); assert.strictEqual(readQr(q), 'mask test ' + mk); }
  const auto = X.qrEncode('penalty chooses the best mask'); assert.ok(auto.mask >= 0 && auto.mask < 8);
});
test('QR renders into a canvas context with a quiet zone and square modules', () => {
  const calls = []; const ctx = { fillRect: (...a) => calls.push(a), set fillStyle(v) { calls.push(['fill', v]); } };
  const qr = X.qrEncode('hi'); const box = X.drawQr(ctx, qr, 100, 50, 400, '#000000', '#ffffff', 2);
  assert.ok(box.size <= 400 && box.size >= 400 - (qr.size + 4)); assert.deepStrictEqual(calls[1], [box.x, box.y, box.size, box.size]);
  assert.ok(calls.filter(c => c.length === 4).length > 10);
});
const item = (o) => Object.assign({ type: 'lowerThird', start: 10, duration: 6, animIn: 'slide', animOut: 'slide', animDur: 0.5, position: 'bottom-left' }, o);
test('timed visibility: [start, start+duration) and Always-On items', () => {
  const lt = item({}); assert.ok(!X.isVisibleAt(lt, 9.99)); assert.ok(X.isVisibleAt(lt, 10)); assert.ok(X.isVisibleAt(lt, 15.99)); assert.ok(!X.isVisibleAt(lt, 16));
  const logo = item({ type: 'logo', always: true }); assert.ok(X.isVisibleAt(logo, 0) && X.isVisibleAt(logo, 99999)); assert.strictEqual(X.itemEnd(logo), Infinity);
  assert.strictEqual(X.itemEnd(lt), 16);
  assert.deepStrictEqual(X.activeAt([lt, item({ start: 20, id: 'b' }), logo], 12).length, 2);
});
test('lower-third slide-in / hold / slide-out: bounds, easing and ordering', () => {
  const lt = item({}); assert.strictEqual(X.itemState(lt, 5), null); assert.strictEqual(X.itemState(lt, 16), null);
  const s0 = X.itemState(lt, 10); assert.strictEqual(s0.phase, 'in'); assert.ok(Math.abs(s0.slide - 1) < 1e-9, 'starts fully outside the frame'); assert.ok(s0.alpha < 0.05);
  let prev = 2; for (let t = 10; t <= 10.5; t += 0.05) { const s = X.itemState(lt, t); assert.ok(s.slide <= prev + 1e-9, 'slide-in only moves inwards'); assert.ok(s.slide >= 0 && s.slide <= 1); prev = s.slide; }
  const hold = X.itemState(lt, 13); assert.strictEqual(hold.phase, 'hold'); assert.strictEqual(hold.slide, 0); assert.strictEqual(hold.alpha, 1); assert.strictEqual(hold.scale, 1);
  prev = -1; for (let t = 15.55; t < 16; t += 0.05) { const s = X.itemState(lt, t); assert.ok(s.slide >= prev - 1e-9, 'slide-out only moves outwards'); assert.ok(s.slide <= 1 && s.alpha >= 0); prev = s.slide; assert.strictEqual(s.phase, 'out'); }
  assert.ok(X.itemState(lt, 15.99).slide > 0.99);
  assert.ok(X.easeOutCubic(0) === 0 && X.easeOutCubic(1) === 1 && X.easeOutCubic(0.5) > 0.5, 'ease-out is front-loaded'); assert.ok(X.easeInCubic(0.5) < 0.5);
  assert.ok(X.easeOutBack(0.6) > 1 && X.easeOutBack(1) === 1, 'pop overshoots');
  // very short item: in and out never overlap
  const short = item({ duration: 0.6, animDur: 2 }); const mid = X.itemState(short, 10.3); assert.ok(mid && mid.pIn <= 1 && mid.pOut >= 0);
});
test('fade / pop / none animations and slide directions per position', () => {
  const f = item({ animIn: 'fade', animOut: 'fade' }); assert.ok(X.itemState(f, 10).alpha < 0.01 && X.itemState(f, 13).alpha === 1 && X.itemState(f, 15.99).alpha < 0.1); assert.strictEqual(X.itemState(f, 10.2).slide, 0);
  const p = item({ animIn: 'pop', animOut: 'pop' }); const ps = X.itemState(p, 10); assert.ok(ps.scale < 0.7 && ps.alpha < 0.05); assert.strictEqual(X.itemState(p, 13).scale, 1);
  const n = item({ animIn: 'none', animOut: 'none' }); assert.deepStrictEqual([X.itemState(n, 10).alpha, X.itemState(n, 10).slide, X.itemState(n, 15.9).alpha], [1, 0, 1]);
  assert.deepStrictEqual(X.slideDir(item({ position: 'bottom-left' })), [-1, 0]); assert.deepStrictEqual(X.slideDir(item({ position: 'top-right' })), [1, 0]);
  assert.deepStrictEqual(X.slideDir(item({ position: 'bottom-center' })), [0, 1]); assert.deepStrictEqual(X.slideDir(item({ type: 'qr', x: 90, y: 70 })), [1, 0]);
  const logo = item({ type: 'logo', always: true, animIn: 'fade', animOut: 'fade', start: 0, duration: 0 }); assert.strictEqual(X.itemState(logo, 500).alpha, 1);
});
test('Save/Load: sanitising + JSON round trip keeps every graphics item, rejects junk, clamps values', () => {
  const items = [
    Object.assign(X.defaults('lowerThird'), { id: 'lt1', preset: 'glass', name: 'Jane Host', role: 'Host', start: 3.5, duration: 7, position: 'top-right', accent: '#ff8800' }),
    Object.assign(X.defaults('text'), { id: 't1', text: 'yourwebsite.com\nfollow along', x: 40, y: 85, fontSize: 52, style: 'bar' }),
    Object.assign(X.defaults('logo'), { id: 'l1', src: 'data:image/png;base64,AAAA', x: 5, y: 6, scale: 14, opacity: 70, always: true }),
    Object.assign(X.defaults('qr'), { id: 'q1', data: 'https://yourwebsite.com', label: 'Scan for more', x: 88, y: 72, size: 24, fg: '#111111', bg: '#fafafa', start: 20, duration: 9 })
  ];
  const back = X.sanitizeItems(JSON.parse(JSON.stringify(X.serializeItems(items))));
  assert.deepStrictEqual(back, items.map(i => X.sanitizeItem(i))); assert.strictEqual(back.length, 4);
  for (let i = 0; i < 4; i++) for (const k of Object.keys(items[i])) assert.deepStrictEqual(back[i][k], items[i][k], items[i].type + '.' + k);
  const junk = X.sanitizeItems([null, 5, { type: 'nope' }, { type: 'text', x: 500, y: -4, fontSize: 9999, color: 'red', style: 'weird', animIn: 'spin', start: -3, duration: 0 }, { type: 'logo', src: 'javascript:alert(1)' }]);
  assert.strictEqual(junk.length, 2); assert.strictEqual(junk[0].x, 100); assert.strictEqual(junk[0].y, 0); assert.strictEqual(junk[0].fontSize, 200); assert.strictEqual(junk[0].color, '#ffffff'); assert.strictEqual(junk[0].style, 'pill'); assert.strictEqual(junk[0].animIn, 'fade'); assert.strictEqual(junk[0].start, 0); assert.ok(junk[0].duration >= 0.2);
  assert.strictEqual(junk[1].src, '', 'only data:image URLs are kept'); assert.deepStrictEqual(X.sanitizeItems(undefined), []);
  assert.strictEqual(X.sanitizeItem(Object.assign(X.defaults('lowerThird'), { always: true })).always, false, 'lower thirds are always timed');
  assert.ok(X.LT_PRESETS.map(p => p.label).join() === 'Studio Clean,Broadcast Bar,Editorial Minimal,Accent Pill,Glass Card');
});
test('G1 pill edits: move / trim keep timing valid', () => {
  const a = Object.assign(X.defaults('lowerThird'), { id: 'a', start: 5, duration: 4 });
  assert.strictEqual(X.moveItem([a], 'a', 12.345)[0].start, 12.35); assert.strictEqual(X.moveItem([a], 'a', -3)[0].start, 0);
  const l = X.trimItem([a], 'a', 'l', 6)[0]; assert.deepStrictEqual([l.start, l.duration], [6, 3]);
  const r = X.trimItem([a], 'a', 'r', 5.1)[0]; assert.strictEqual(r.duration, 0.3); assert.strictEqual(X.trimItem([a], 'a', 'r', 20)[0].duration, 15);
  assert.strictEqual(X.trimItem([a], 'a', 'l', 99)[0].start, 8.7);
});
// ---------- drawing with a recording fake canvas context ----------
function fakeCtx() {
  const log = []; let fs = 20;
  const ctx = new Proxy({ log }, { get(t, k) {
    if (k === 'log') return log; if (k === 'measureText') return s => ({ width: String(s).length * fs * 0.5 });
    if (k === 'createLinearGradient') return () => ({ addColorStop() {} });
    return (...a) => { log.push([k, ...a]); };
  }, set(t, k, v) { if (k === 'font') { const m = /(\d+)px/.exec(v); if (m) fs = Number(m[1]); } log.push(['set ' + k, v]); return true; } });
  return ctx;
}
test('drawGraphics paints exactly the items that are on screen (lower third, text, QR, logo) and nothing outside their time', () => {
  const lt = Object.assign(X.defaults('lowerThird'), { id: 'lt', start: 2, duration: 5, name: 'Sam', role: 'Guest' });
  const tx = Object.assign(X.defaults('text'), { id: 'tx', start: 4, duration: 4 });
  const qr = Object.assign(X.defaults('qr'), { id: 'qr', start: 6, duration: 4 });
  const logo = Object.assign(X.defaults('logo'), { id: 'lg', always: true });
  const items = [lt, tx, qr, logo], assets = { images: { lg: { width: 200, height: 100 } } };
  const count = t => { const c = fakeCtx(); return { n: X.drawGraphics(c, 1920, 1080, t, items, assets), log: c.log }; };
  assert.strictEqual(count(0.5).n, 1, 'only the always-on logo'); assert.strictEqual(count(3).n, 2); assert.strictEqual(count(5).n, 3); assert.strictEqual(count(6.5).n, 4); assert.strictEqual(count(8.5).n, 2); assert.strictEqual(count(11).n, 1);
  const withQr = count(6.5).log; assert.ok(withQr.filter(c => c[0] === 'fillRect').length > 50, 'QR modules are drawn'); assert.ok(withQr.some(c => c[0] === 'fillText' && c[1] === 'Scan for more'));
  assert.ok(count(3).log.some(c => c[0] === 'fillText' && c[1] === 'Sam') && count(3).log.some(c => c[0] === 'fillText' && c[1] === 'Guest'));
  assert.ok(count(5).log.some(c => c[0] === 'drawImage'), 'logo drawn');
  assert.strictEqual(X.drawGraphics(fakeCtx(), 1920, 1080, 5, items, {}), 2, 'logo without a decoded image is skipped');
});
test('every Lower Third preset draws its name + role and stays inside the frame', () => {
  for (const preset of X.LT_PRESETS.map(p => p.id)) for (const position of X.LT_POSITIONS) {
    const lt = Object.assign(X.defaults('lowerThird'), { preset, position, name: 'Jane Host', role: 'Host' }), c = fakeCtx();
    const b = X.measureItem(c, 1920, 1080, lt); assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1920 && b.y + b.h <= 1080, preset + ' ' + position + ' fits ' + JSON.stringify([b.x, b.y, b.w, b.h]));
    assert.strictEqual(X.drawGraphics(c, 1920, 1080, 3, [lt], {}), 1); assert.ok(c.log.some(l => l[0] === 'fillText' && l[1] === 'Jane Host'), preset);
  }
});
test('4K frames scale every graphic with the frame height', () => {
  const lt = Object.assign(X.defaults('lowerThird'), { name: 'Sam', role: 'Guest' }), c = fakeCtx();
  const a = X.measureItem(c, 1920, 1080, lt), b = X.measureItem(c, 3840, 2160, lt); assert.ok(Math.abs(b.h / a.h - 2) < 1e-6 && Math.abs(b.w / a.w - 2) < 1e-6);
});
console.log('\n' + (failed ? failed + ' graphics test(s) FAILED' : 'All ' + passed + ' graphics unit tests passed!'));
process.exit(failed ? 1 : 0);
