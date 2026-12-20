/* Podcast Studio v5.0 — graphics.js
 * Pure-JS, zero-dependency, 100% local graphics layer:
 *   - compact QR Code encoder (byte mode, versions 1-20, ECC L/M, all 8 masks + penalty scoring)
 *   - animated Lower Thirds (5 presets), timed on-screen text, logo / watermark, QR overlay
 *   - timing + easing math (slide / fade / pop, in / hold / out) and Save/Load sanitising
 * The drawing code only needs a CanvasRenderingContext2D, so the same function paints the live monitors, the
 * fullscreen preview and the 4K / 1080p export. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastGraphics = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const clamp = (v, a, b) => (v < a ? a : (v > b ? b : v));
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  let uidN = 0;
  const uid = p => (p || 'g') + '_' + Date.now().toString(36) + '_' + (++uidN).toString(36) + Math.floor(Math.random() * 1296).toString(36);

  // =========================================================================
  // 1. QR Code encoder (ISO/IEC 18004, byte mode)
  // =========================================================================
  // [ecCodewordsPerBlock, group1Blocks, group1DataWords, group2Blocks, group2DataWords]
  const QR_BLOCKS = {
    L: { 1: [7, 1, 19, 0, 0], 2: [10, 1, 34, 0, 0], 3: [15, 1, 55, 0, 0], 4: [20, 1, 80, 0, 0], 5: [26, 1, 108, 0, 0], 6: [18, 2, 68, 0, 0], 7: [20, 2, 78, 0, 0], 8: [24, 2, 97, 0, 0], 9: [30, 2, 116, 0, 0], 10: [18, 2, 68, 2, 69],
      11: [20, 4, 81, 0, 0], 12: [24, 2, 92, 2, 93], 13: [26, 4, 107, 0, 0], 14: [30, 3, 115, 1, 116], 15: [22, 5, 87, 1, 88], 16: [24, 5, 98, 1, 99], 17: [28, 1, 107, 5, 108], 18: [30, 5, 120, 1, 121], 19: [28, 3, 113, 4, 114], 20: [28, 3, 107, 5, 108] },
    M: { 1: [10, 1, 16, 0, 0], 2: [16, 1, 28, 0, 0], 3: [26, 1, 44, 0, 0], 4: [18, 2, 32, 0, 0], 5: [24, 2, 43, 0, 0], 6: [16, 4, 27, 0, 0], 7: [18, 4, 31, 0, 0], 8: [22, 2, 38, 2, 39], 9: [22, 3, 36, 2, 37], 10: [26, 4, 43, 1, 44],
      11: [30, 1, 50, 4, 51], 12: [22, 6, 36, 2, 37], 13: [22, 8, 37, 1, 38], 14: [24, 4, 40, 5, 41], 15: [24, 5, 41, 5, 42], 16: [28, 7, 45, 3, 46], 17: [28, 10, 46, 1, 47], 18: [26, 9, 43, 4, 44], 19: [26, 3, 44, 11, 45], 20: [26, 3, 41, 13, 42] }
  };
  const QR_MAX_VERSION = 20;
  const QR_FORMAT_BITS = { L: 1, M: 0 };

  function qrRawModules(ver) {
    let r = (16 * ver + 128) * ver + 64;
    if (ver >= 2) { const na = Math.floor(ver / 7) + 2; r -= (25 * na - 10) * na - 55; if (ver >= 7) r -= 36; }
    return r;
  }
  function qrTotalCodewords(ver) { return Math.floor(qrRawModules(ver) / 8); }
  function qrDataCodewords(ver, ecc) { const b = QR_BLOCKS[ecc][ver]; return b[1] * b[2] + b[3] * b[4]; }
  function qrAlignPositions(ver) {
    if (ver === 1) return [];
    const na = Math.floor(ver / 7) + 2, size = ver * 4 + 17;
    const step = Math.ceil((ver * 4 + 4) / (na * 2 - 2)) * 2;
    const res = [6];
    for (let pos = size - 7; res.length < na; pos -= step) res.splice(1, 0, pos);
    return res;
  }
  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(String(str)));
    const out = []; const s = unescape(encodeURIComponent(String(str)));
    for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
  }
  function rsMul(x, y) { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 0xFF; }
  function rsGenerator(deg) {
    const r = new Array(deg).fill(0); r[deg - 1] = 1; let root = 1;
    for (let i = 0; i < deg; i++) { for (let j = 0; j < r.length; j++) { r[j] = rsMul(r[j], root); if (j + 1 < r.length) r[j] ^= r[j + 1]; } root = rsMul(root, 2); }
    return r;
  }
  function rsRemainder(data, gen) {
    const r = gen.map(() => 0);
    for (const b of data) { const f = b ^ r.shift(); r.push(0); for (let i = 0; i < gen.length; i++) r[i] ^= rsMul(gen[i], f); }
    return r;
  }
  function getBit(x, i) { return ((x >>> i) & 1) !== 0; }

  /** Smallest version (1..20) that holds nBytes at this ECC level, or 0. */
  function qrFitVersion(nBytes, ecc) {
    for (let v = 1; v <= QR_MAX_VERSION; v++) {
      const need = 4 + (v < 10 ? 8 : 16) + nBytes * 8;
      if (need <= qrDataCodewords(v, ecc) * 8) return v;
    }
    return 0;
  }
  function qrCapacityBytes(ecc, ver) { const cc = ver < 10 ? 8 : 16; return Math.floor((qrDataCodewords(ver, ecc) * 8 - 4 - cc) / 8); }

  function qrEncode(text, opts) {
    opts = opts || {};
    const bytes = utf8Bytes(text);
    let ecc = opts.ecc === 'L' ? 'L' : 'M';
    let ver = opts.version || qrFitVersion(bytes.length, ecc);
    if (!ver && ecc === 'M') { ecc = 'L'; ver = qrFitVersion(bytes.length, 'L'); }
    if (!ver) throw new Error('QR text too long (max ~' + qrCapacityBytes('L', QR_MAX_VERSION) + ' characters)');
    const size = ver * 4 + 17;
    const blk = QR_BLOCKS[ecc][ver];
    const dataWords = qrDataCodewords(ver, ecc);

    // bit stream
    const bits = [];
    const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    put(4, 4); put(bytes.length, ver < 10 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    put(0, Math.min(4, dataWords * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    for (let pad = 0xEC; bits.length < dataWords * 8; pad ^= 0xEC ^ 0x11) put(pad, 8);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b); }

    // blocks + Reed-Solomon, interleave
    const nBlocks = blk[1] + blk[3], ecLen = blk[0], gen = rsGenerator(ecLen);
    const blocks = []; let k = 0;
    for (let i = 0; i < nBlocks; i++) {
      const len = i < blk[1] ? blk[2] : blk[4];
      const d = data.slice(k, k + len); k += len;
      blocks.push({ data: d, ec: rsRemainder(d, gen) });
    }
    const all = [];
    const maxData = Math.max(blk[2], blk[4]);
    for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) all.push(b.data[i]);
    for (let i = 0; i < ecLen; i++) for (const b of blocks) all.push(b.ec[i]);

    // matrix
    const mod = Array.from({ length: size }, () => new Array(size).fill(false));
    const fn = Array.from({ length: size }, () => new Array(size).fill(false));
    const setFn = (x, y, dark) => { mod[y][x] = dark; fn[y][x] = true; };
    for (let i = 0; i < size; i++) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
    const finder = (cx, cy) => { for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)), xx = cx + dx, yy = cy + dy; if (xx >= 0 && xx < size && yy >= 0 && yy < size) setFn(xx, yy, d !== 2 && d !== 4); } };
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    const ap = qrAlignPositions(ver);
    for (let i = 0; i < ap.length; i++) for (let j = 0; j < ap.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setFn(ap[i] + dx, ap[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
    const drawFormat = mask => {
      const d = (QR_FORMAT_BITS[ecc] << 3) | mask; let rem = d;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const bitsF = ((d << 10) | rem) ^ 0x5412;
      for (let i = 0; i <= 5; i++) setFn(8, i, getBit(bitsF, i));
      setFn(8, 7, getBit(bitsF, 6)); setFn(8, 8, getBit(bitsF, 7)); setFn(7, 8, getBit(bitsF, 8));
      for (let i = 9; i < 15; i++) setFn(14 - i, 8, getBit(bitsF, i));
      for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, getBit(bitsF, i));
      for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, getBit(bitsF, i));
      setFn(8, size - 8, true);
    };
    drawFormat(0);
    if (ver >= 7) {
      let rem = ver; for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      const vb = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) { const bit = getBit(vb, i), a = size - 11 + (i % 3), b = Math.floor(i / 3); setFn(a, b, bit); setFn(b, a, bit); }
    }
    // zig-zag data placement
    let bi = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
        const x = right - j, upward = ((right + 1) & 2) === 0, y = upward ? size - 1 - vert : vert;
        if (!fn[y][x] && bi < all.length * 8) { mod[y][x] = getBit(all[bi >>> 3], 7 - (bi & 7)); bi++; }
      }
    }
    const maskFn = m => (x, y) => {
      switch (m) {
        case 0: return (x + y) % 2 === 0; case 1: return y % 2 === 0; case 2: return x % 3 === 0; case 3: return (x + y) % 3 === 0;
        case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; case 5: return x * y % 2 + x * y % 3 === 0;
        case 6: return (x * y % 2 + x * y % 3) % 2 === 0; default: return ((x + y) % 2 + x * y % 3) % 2 === 0;
      }
    };
    const applyMask = m => { const f = maskFn(m); for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && f(x, y)) mod[y][x] = !mod[y][x]; };
    let best = -1, bestPen = Infinity;
    const wanted = Number.isInteger(opts.mask) ? opts.mask : -1;
    for (let m = 0; m < 8; m++) {
      if (wanted >= 0 && m !== wanted) continue;
      applyMask(m); drawFormat(m);
      const pen = qrPenalty(mod, size);
      if (pen < bestPen) { bestPen = pen; best = m; }
      applyMask(m);   // undo
    }
    applyMask(best); drawFormat(best);
    const modules = mod.map(row => Uint8Array.from(row, v => (v ? 1 : 0)));
    return { version: ver, size, ecc, mask: best, modules, bytes: bytes.length };
  }

  function qrPenalty(mod, size) {
    let pen = 0;
    const runs = line => { let p = 0, run = 1; for (let i = 1; i < line.length; i++) { if (line[i] === line[i - 1]) { run++; } else { if (run >= 5) p += 3 + (run - 5); run = 1; } } if (run >= 5) p += 3 + (run - 5); return p; };
    const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    const finderLike = line => { let p = 0; for (let i = 0; i + 11 <= line.length; i++) { let a = true, b = true; for (let j = 0; j < 11; j++) { const v = line[i + j] ? 1 : 0; if (v !== pat1[j]) a = false; if (v !== pat2[j]) b = false; if (!a && !b) break; } if (a) p += 40; if (b) p += 40; } return p; };
    let dark = 0;
    for (let y = 0; y < size; y++) { pen += runs(mod[y]) + finderLike(mod[y]); for (let x = 0; x < size; x++) if (mod[y][x]) dark++; }
    for (let x = 0; x < size; x++) { const col = []; for (let y = 0; y < size; y++) col.push(mod[y][x]); pen += runs(col) + finderLike(col); }
    for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) { const c = mod[y][x]; if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) pen += 3; }
    const total = size * size, k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    return pen + Math.max(0, k) * 10;
  }

  /** Paints a QR (with its quiet zone) into the square (x, y, sizePx, sizePx). */
  function drawQr(ctx, qr, x, y, sizePx, fg, bg, quiet) {
    quiet = quiet == null ? 2 : quiet;
    const n = qr.size + quiet * 2;
    const cell = Math.max(1, Math.floor(sizePx / n)), total = cell * n;
    const ox = Math.round(x + (sizePx - total) / 2), oy = Math.round(y + (sizePx - total) / 2);
    ctx.fillStyle = bg; ctx.fillRect(ox, oy, total, total);
    ctx.fillStyle = fg;
    for (let r = 0; r < qr.size; r++) { const row = qr.modules[r]; let c = 0; while (c < qr.size) { if (row[c]) { let e = c; while (e < qr.size && row[e]) e++; ctx.fillRect(ox + (c + quiet) * cell, oy + (r + quiet) * cell, (e - c) * cell, cell); c = e; } else c++; } }
    return { x: ox, y: oy, size: total };
  }

  // =========================================================================
  // 2. Timing + easing
  // =========================================================================
  const easeOutCubic = t => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
  const easeInCubic = t => Math.pow(clamp(t, 0, 1), 3);
  const easeInOutCubic = t => { t = clamp(t, 0, 1); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
  const easeOutBack = t => { t = clamp(t, 0, 1); const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); };

  const ANIMS = ['slide', 'fade', 'pop', 'none'];
  const LT_POSITIONS = ['bottom-left', 'bottom-right', 'bottom-center', 'top-left', 'top-right'];
  const LT_PRESETS = [
    { id: 'studio', label: 'Studio Clean' }, { id: 'broadcast', label: 'Broadcast Bar' }, { id: 'editorial', label: 'Editorial Minimal' },
    { id: 'pill', label: 'Accent Pill' }, { id: 'glass', label: 'Glass Card' }
  ];

  function itemEnd(it) { return it.always ? Infinity : num(it.start, 0) + Math.max(0, num(it.duration, 0)); }
  function isVisibleAt(it, t) {
    if (!it) return false;
    if (it.always) return true;
    const s = num(it.start, 0), e = s + Math.max(0, num(it.duration, 0));
    return t >= s && t < e;
  }
  /** Animation state at output time t, or null when the item is not on screen. */
  function itemState(it, t) {
    if (!isVisibleAt(it, t)) return null;
    const timed = !it.always;
    const s = num(it.start, 0), dur = Math.max(0.05, num(it.duration, 0));
    const ad = timed ? Math.min(Math.max(0.05, num(it.animDur, 0.5)), dur / 2) : Math.max(0.05, num(it.animDur, 0.5));
    let pIn = 1, pOut = 0;
    const inKind = ANIMS.includes(it.animIn) ? it.animIn : 'none', outKind = ANIMS.includes(it.animOut) ? it.animOut : 'none';
    if (inKind !== 'none') pIn = timed || it.always ? clamp((t - s) / ad, 0, 1) : 1;
    if (it.always && !(num(it.duration, 0) > 0)) pIn = 1;
    if (timed && outKind !== 'none') pOut = clamp((t - (s + dur - ad)) / ad, 0, 1);
    const eIn = inKind === 'pop' ? easeOutBack(pIn) : easeOutCubic(pIn);
    const eOut = easeInCubic(Math.min(1, pOut * 1.08));   // reaches fully-out a hair before the item ends (no last-frame pop)
    let alpha = 1, slide = 0, scale = 1;
    // in
    if (inKind === 'fade') alpha *= easeOutCubic(pIn);
    else if (inKind === 'slide') { slide = Math.max(slide, 1 - eIn); alpha *= clamp(pIn * 3, 0, 1); }
    else if (inKind === 'pop') { scale *= 0.6 + 0.4 * eIn; alpha *= clamp(pIn * 2.5, 0, 1); }
    // out
    if (outKind === 'fade') alpha *= 1 - eOut;
    else if (outKind === 'slide') slide = Math.max(slide, eOut);
    else if (outKind === 'pop') { scale *= 1 - 0.25 * eOut; alpha *= 1 - eOut; }
    const phase = pOut > 0 ? 'out' : (pIn < 1 ? 'in' : 'hold');
    return { alpha: clamp(alpha, 0, 1), slide: clamp(slide, 0, 1), scale, phase, pIn, pOut, inKind, outKind };
  }
  /** Direction the item enters from, as a unit vector (slide-in comes FROM this side, slide-out goes TO it). */
  function slideDir(it) {
    if (it.type === 'lowerThird') {
      const p = it.position || 'bottom-left';
      if (p.endsWith('left')) return [-1, 0]; if (p.endsWith('right')) return [1, 0];
      return p.startsWith('top') ? [0, -1] : [0, 1];
    }
    const x = num(it.x, 50), y = num(it.y, 50);
    if (x < 34) return [-1, 0]; if (x > 66) return [1, 0];
    return y < 50 ? [0, -1] : [0, 1];
  }

  // =========================================================================
  // 3. Items (defaults, sanitising, edits)
  // =========================================================================
  function defaults(type) {
    const base = { id: uid('gfx'), type, start: 0, duration: 6, always: false, animIn: 'slide', animOut: 'slide', animDur: 0.5 };
    if (type === 'lowerThird') return Object.assign(base, { preset: 'studio', name: 'Speaker Name', role: 'Role / Title', position: 'bottom-left', accent: '#22d3ee', textColor: '#ffffff', bgColor: '#0b0d12' });
    if (type === 'text') return Object.assign(base, { text: 'yourwebsite.com', x: 50, y: 12, fontSize: 40, color: '#ffffff', bgColor: '#0b0d12', style: 'pill', animIn: 'fade', animOut: 'fade' });
    if (type === 'logo') return Object.assign(base, { src: '', name: 'Logo', x: 92, y: 9, scale: 12, opacity: 90, always: true, animIn: 'fade', animOut: 'fade' });
    if (type === 'qr') return Object.assign(base, { data: 'https://example.com', label: 'Scan for more', x: 90, y: 76, size: 22, fg: '#000000', bg: '#ffffff', duration: 8, animDur: 0.5 });
    throw new Error('Unknown graphics type ' + type);
  }
  const hexOr = (v, d) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : d);
  function sanitizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = raw.type;
    if (!['lowerThird', 'text', 'logo', 'qr'].includes(type)) return null;
    const d = defaults(type);
    const it = Object.assign({}, d);
    it.id = typeof raw.id === 'string' && raw.id ? raw.id : d.id;
    it.start = Math.max(0, num(raw.start, d.start));
    it.duration = clamp(num(raw.duration, d.duration), 0.2, 3600);
    it.always = !!raw.always && (type === 'logo' || type === 'qr');
    it.animIn = ANIMS.includes(raw.animIn) ? raw.animIn : d.animIn;
    it.animOut = ANIMS.includes(raw.animOut) ? raw.animOut : d.animOut;
    it.animDur = clamp(num(raw.animDur, d.animDur), 0.1, 2);
    if (type === 'lowerThird') {
      it.preset = LT_PRESETS.some(p => p.id === raw.preset) ? raw.preset : d.preset;
      it.name = String(raw.name == null ? d.name : raw.name).slice(0, 80);
      it.role = String(raw.role == null ? d.role : raw.role).slice(0, 120);
      it.position = LT_POSITIONS.includes(raw.position) ? raw.position : d.position;
      it.accent = hexOr(raw.accent, d.accent); it.textColor = hexOr(raw.textColor, d.textColor); it.bgColor = hexOr(raw.bgColor, d.bgColor);
    } else if (type === 'text') {
      it.text = String(raw.text == null ? d.text : raw.text).slice(0, 300);
      it.x = clamp(num(raw.x, d.x), 0, 100); it.y = clamp(num(raw.y, d.y), 0, 100);
      it.fontSize = clamp(num(raw.fontSize, d.fontSize), 10, 200);
      it.color = hexOr(raw.color, d.color); it.bgColor = hexOr(raw.bgColor, d.bgColor);
      it.style = ['plain', 'pill', 'bar'].includes(raw.style) ? raw.style : d.style;
    } else if (type === 'logo') {
      it.src = typeof raw.src === 'string' && /^data:image\//.test(raw.src) ? raw.src : '';
      it.name = String(raw.name || d.name).slice(0, 80);
      it.x = clamp(num(raw.x, d.x), 0, 100); it.y = clamp(num(raw.y, d.y), 0, 100);
      it.scale = clamp(num(raw.scale, d.scale), 2, 80); it.opacity = clamp(num(raw.opacity, d.opacity), 5, 100);
    } else if (type === 'qr') {
      it.data = String(raw.data == null ? d.data : raw.data).slice(0, 400);
      it.label = String(raw.label == null ? d.label : raw.label).slice(0, 80);
      it.x = clamp(num(raw.x, d.x), 0, 100); it.y = clamp(num(raw.y, d.y), 0, 100);
      it.size = clamp(num(raw.size, d.size), 6, 60);
      it.fg = hexOr(raw.fg, d.fg); it.bg = hexOr(raw.bg, d.bg);
    }
    return it;
  }
  function sanitizeItems(arr) { return (Array.isArray(arr) ? arr : []).map(sanitizeItem).filter(Boolean); }
  function serializeItems(items) { return JSON.parse(JSON.stringify(sanitizeItems(items))); }
  function moveItem(items, id, newStart) { return items.map(i => i.id === id ? Object.assign({}, i, { start: Math.max(0, Math.round(newStart * 100) / 100) }) : i); }
  function trimItem(items, id, edge, t) {
    return items.map(i => {
      if (i.id !== id) return i;
      const s = num(i.start, 0), e = s + num(i.duration, 0);
      if (edge === 'l') { const ns = clamp(t, 0, e - 0.3); return Object.assign({}, i, { start: Math.round(ns * 100) / 100, duration: Math.round((e - ns) * 100) / 100 }); }
      return Object.assign({}, i, { duration: Math.round(Math.max(0.3, t - s) * 100) / 100 });
    });
  }
  function activeAt(items, t) { return (items || []).filter(i => isVisibleAt(i, t)); }
  function itemLabel(it) {
    if (it.type === 'lowerThird') return (it.name || 'Lower third') + (it.role ? ' — ' + it.role : '');
    if (it.type === 'text') return it.text;
    if (it.type === 'logo') return 'Logo ' + (it.name || '');
    return 'QR ' + it.data;
  }

  // =========================================================================
  // 4. Layout + painting
  // =========================================================================
  const FONT = '"Helvetica Neue", "Segoe UI", Arial, sans-serif';
  function rr(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r); ctx.lineTo(x + w, y + h - r); ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r); ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r); ctx.closePath();
  }
  function rgba(hex, a) { const n = parseInt(hex.slice(1), 16); return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')'; }
  function textW(ctx, font, txt) { ctx.font = font; return ctx.measureText(txt).width; }
  function readableOn(hex) { const n = parseInt(hex.slice(1), 16); const l = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255; return l > 0.6 ? '#0b0d12' : '#ffffff'; }

  function ltMetrics(ctx, it, u) {
    const nameF = '700 ' + Math.round(46 * u) + 'px ' + FONT, roleF = '500 ' + Math.round(28 * u) + 'px ' + FONT;
    const nw = it.name ? textW(ctx, nameF, it.name) : 0, rw = it.role ? textW(ctx, roleF, it.role) : 0;
    return { nameF, roleF, nw, rw, nameH: 46 * u, roleH: it.role ? 28 * u : 0 };
  }
  /** Box (x, y, w, h) of an item in frame pixels. */
  function measureItem(ctx, W, H, it) {
    const u = H / 1080;
    if (it.type === 'lowerThird') {
      const m = ltMetrics(ctx, it, u); let w, h;
      const padX = 34 * u, padY = 22 * u, gap = 6 * u;
      if (it.preset === 'pill') { w = padX * 1.6 + 26 * u + Math.max(m.nw + (it.role ? 22 * u + m.rw : 0), 120 * u); h = 76 * u; }
      else if (it.preset === 'editorial') { w = Math.max(m.nw, m.rw) + 8 * u; h = m.nameH + gap + m.roleH + 22 * u; }
      else if (it.preset === 'broadcast') { w = Math.max(m.nw + padX * 2, m.rw + padX * 2 + 40 * u); h = m.nameH + padY * 1.2 + (it.role ? m.roleH + padY * 1.1 : 0); }
      else { w = Math.max(m.nw, m.rw) + padX * 2 + (it.preset === 'studio' ? 18 * u : 0); h = m.nameH + (it.role ? gap + m.roleH : 0) + padY * 2; }
      const mx = 80 * u, top = 90 * u, bottom = 200 * u, p = it.position || 'bottom-left';
      const x = p.endsWith('left') ? mx : (p.endsWith('right') ? W - mx - w : (W - w) / 2);
      const y = p.startsWith('top') ? top : H - bottom - h;
      return { x, y, w, h, u, m };
    }
    if (it.type === 'text') {
      const fs = num(it.fontSize, 40) * u, f = '600 ' + Math.round(fs) + 'px ' + FONT;
      const lines = String(it.text || '').split('\n');
      const tw = Math.max(...lines.map(l => textW(ctx, f, l)), 1), lh = fs * 1.25;
      const padX = it.style === 'plain' ? 0 : fs * 0.7, padY = it.style === 'plain' ? 0 : fs * 0.38;
      const w = tw + padX * 2, h = lh * lines.length + padY * 2;
      return { x: num(it.x, 50) / 100 * W - w / 2, y: num(it.y, 50) / 100 * H - h / 2, w, h, u, f, fs, lines, lh, padX, padY };
    }
    if (it.type === 'logo') {
      return { x: 0, y: 0, w: 0, h: 0, u };
    }
    // qr
    const s = num(it.size, 22) / 100 * H, labelH = it.label ? 36 * u : 0;
    const w = s, h = s + labelH;
    return { x: num(it.x, 90) / 100 * W - w / 2, y: num(it.y, 76) / 100 * H - h / 2, w, h, u, s, labelH };
  }

  function paintLowerThird(ctx, it, b) {
    const { x, y, w, h, u, m } = b, accent = it.accent, tc = it.textColor, bg = it.bgColor;
    ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
    const nameBase = (ox, oy) => oy + m.nameH * 0.82;
    if (it.preset === 'broadcast') {
      const nameBarH = m.nameH + 22 * u * 1.2, bw = m.nw + 68 * u;
      ctx.fillStyle = accent; ctx.fillRect(x, y, Math.max(bw, w * 0.55), nameBarH);
      ctx.fillStyle = readableOn(accent); ctx.font = m.nameF; ctx.fillText(it.name, x + 34 * u, y + 11 * u * 1.2 + m.nameH * 0.82);
      if (it.role) {
        ctx.fillStyle = rgba(bg, 0.92); ctx.fillRect(x, y + nameBarH, w, h - nameBarH);
        ctx.fillStyle = tc; ctx.font = m.roleF; ctx.fillText(it.role, x + 34 * u, y + nameBarH + 11 * u * 1.1 + m.roleH * 0.82);
      }
    } else if (it.preset === 'editorial') {
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 10 * u; ctx.shadowOffsetY = 2 * u;
      ctx.fillStyle = tc; ctx.font = m.nameF; ctx.fillText(it.name, x + 4 * u, y + nameBase(0, 0));
      if (it.role) { ctx.globalAlpha *= 0.85; ctx.font = m.roleF; ctx.fillText(it.role, x + 4 * u, y + m.nameH + 8 * u + m.roleH * 0.82); }
      ctx.restore();
      ctx.fillStyle = accent; ctx.fillRect(x, y + h - 5 * u, w, 3 * u);
    } else if (it.preset === 'pill') {
      rr(ctx, x, y, w, h, h / 2); ctx.fillStyle = accent; ctx.fill();
      const fgc = readableOn(accent);
      ctx.fillStyle = fgc; ctx.beginPath(); ctx.arc(x + h / 2, y + h / 2, 9 * u, 0, Math.PI * 2); ctx.fill();
      ctx.font = m.nameF; ctx.fillText(it.name, x + h / 2 + 24 * u, y + h / 2 + 15 * u);
      if (it.role) { ctx.globalAlpha *= 0.8; ctx.font = m.roleF; ctx.fillText(it.role, x + h / 2 + 24 * u + m.nw + 22 * u, y + h / 2 + 10 * u); ctx.globalAlpha /= 0.8; }
    } else if (it.preset === 'glass') {
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.45)'; ctx.shadowBlur = 28 * u; ctx.shadowOffsetY = 8 * u;
      rr(ctx, x, y, w, h, 22 * u); ctx.fillStyle = rgba(bg, 0.5); ctx.fill(); ctx.restore();
      const g = ctx.createLinearGradient(x, y, x, y + h);
      g.addColorStop(0, 'rgba(255,255,255,0.26)'); g.addColorStop(1, 'rgba(255,255,255,0.06)');
      rr(ctx, x, y, w, h, 22 * u); ctx.fillStyle = g; ctx.fill();
      ctx.lineWidth = 1.5 * u; ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.stroke();
      ctx.fillStyle = accent; rr(ctx, x + 28 * u, y, Math.min(120 * u, w - 56 * u), 5 * u, 2.5 * u); ctx.fill();
      ctx.fillStyle = tc; ctx.font = m.nameF; ctx.fillText(it.name, x + 34 * u, y + 22 * u + m.nameH * 0.82);
      if (it.role) { ctx.globalAlpha *= 0.82; ctx.font = m.roleF; ctx.fillText(it.role, x + 34 * u, y + 22 * u + m.nameH + 6 * u + m.roleH * 0.82); ctx.globalAlpha /= 0.82; }
    } else { // studio
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.4)'; ctx.shadowBlur = 20 * u; ctx.shadowOffsetY = 5 * u;
      rr(ctx, x, y, w, h, 10 * u); ctx.fillStyle = rgba(bg, 0.86); ctx.fill(); ctx.restore();
      ctx.fillStyle = accent; rr(ctx, x, y, 9 * u, h, 4.5 * u); ctx.fill();
      ctx.fillStyle = tc; ctx.font = m.nameF; ctx.fillText(it.name, x + 34 * u, y + 22 * u + m.nameH * 0.82);
      if (it.role) { ctx.globalAlpha *= 0.8; ctx.font = m.roleF; ctx.fillText(it.role, x + 34 * u, y + 22 * u + m.nameH + 6 * u + m.roleH * 0.82); ctx.globalAlpha /= 0.8; }
    }
  }
  function paintText(ctx, it, b) {
    const { x, y, w, h, u, f, fs, lines, lh, padX, padY } = b;
    if (it.style === 'pill') { rr(ctx, x, y, w, h, h / 2); ctx.fillStyle = rgba(it.bgColor, 0.82); ctx.fill(); }
    else if (it.style === 'bar') { ctx.fillStyle = rgba(it.bgColor, 0.88); ctx.fillRect(x, y, w, h); ctx.fillStyle = rgba('#ffffff', 0.0); }
    ctx.save();
    if (it.style === 'plain') { ctx.shadowColor = 'rgba(0,0,0,0.75)'; ctx.shadowBlur = 8 * u; ctx.shadowOffsetY = 2 * u; }
    ctx.fillStyle = it.color; ctx.font = f; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    lines.forEach((ln, i) => ctx.fillText(ln, x + w / 2, y + padY + lh * i + fs * 0.98));
    ctx.restore();
  }
  function paintQr(ctx, it, b, assets) {
    const qr = qrFor(it, assets);
    const pad = b.s * 0.0;
    if (qr) drawQr(ctx, qr, b.x, b.y, b.s, it.fg, it.bg, 2);
    else { ctx.fillStyle = it.bg; ctx.fillRect(b.x, b.y, b.s, b.s); }
    if (it.label) {
      const f = '600 ' + Math.round(26 * b.u) + 'px ' + FONT;
      ctx.font = f; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      const tw = ctx.measureText(it.label).width + 28 * b.u;
      rr(ctx, b.x + b.w / 2 - tw / 2, b.y + b.s + 6 * b.u, tw, b.labelH - 6 * b.u, (b.labelH - 6 * b.u) / 2);
      ctx.fillStyle = it.bg; ctx.fill();
      ctx.fillStyle = it.fg; ctx.fillText(it.label, b.x + b.w / 2, b.y + b.s + 6 * b.u + (b.labelH - 6 * b.u) * 0.7);
    }
  }
  const qrCache = new Map();
  function qrFor(it, assets) {
    const key = it.data;
    if (qrCache.has(key)) return qrCache.get(key);
    let qr = null; try { qr = key ? qrEncode(key) : null; } catch (e) { qr = null; }
    if (qrCache.size > 40) qrCache.clear();
    qrCache.set(key, qr); return qr;
  }

  /** Paints one item at its animation state. assets: { images: { [itemId]: HTMLImageElement|ImageBitmap|canvas } } */
  function drawItem(ctx, W, H, it, st, assets) {
    let b;
    if (it.type === 'logo') {
      const img = assets && assets.images && assets.images[it.id];
      if (!img || !(img.naturalWidth || img.width)) return false;
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      const w = num(it.scale, 12) / 100 * W, h = w * ih / iw;
      b = { x: num(it.x, 92) / 100 * W - w / 2, y: num(it.y, 9) / 100 * H - h / 2, w, h, u: H / 1080 };
      b.img = img;
    } else b = measureItem(ctx, W, H, it);
    ctx.save();
    // keep fully on screen
    const dir = slideDir(it);
    let tx = 0, ty = 0;
    if (st.slide > 0) {
      const travel = dir[0] < 0 ? b.x + b.w + 20 : (dir[0] > 0 ? W - b.x + 20 : (dir[1] < 0 ? b.y + b.h + 20 : H - b.y + 20));
      tx = dir[0] * st.slide * travel; ty = dir[1] * st.slide * travel;
    }
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    ctx.translate(cx + tx, cy + ty); ctx.scale(st.scale, st.scale); ctx.translate(-cx, -cy);
    ctx.globalAlpha = clamp(st.alpha * (it.type === 'logo' ? num(it.opacity, 90) / 100 : 1), 0, 1);
    if (it.type === 'lowerThird') paintLowerThird(ctx, it, b);
    else if (it.type === 'text') paintText(ctx, it, b);
    else if (it.type === 'qr') paintQr(ctx, it, b, assets);
    else ctx.drawImage(b.img, b.x, b.y, b.w, b.h);
    ctx.restore();
    return true;
  }
  /** Paints every graphics item that is on screen at output time t. Returns how many were painted. */
  function drawGraphics(ctx, W, H, t, items, assets) {
    let n = 0;
    for (const it of (items || [])) {
      const st = itemState(it, t);
      if (!st || st.alpha <= 0.002) continue;
      if (drawItem(ctx, W, H, it, st, assets)) n++;
    }
    return n;
  }
  /** Hit-test box for drag handles in a preview canvas (frame pixels). */
  function itemBox(ctx, W, H, it, assets) {
    if (it.type === 'logo') {
      const img = assets && assets.images && assets.images[it.id]; if (!img) return null;
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height; if (!iw) return null;
      const w = num(it.scale, 12) / 100 * W, h = w * ih / iw;
      return { x: num(it.x, 92) / 100 * W - w / 2, y: num(it.y, 9) / 100 * H - h / 2, w, h };
    }
    const b = measureItem(ctx, W, H, it); return { x: b.x, y: b.y, w: b.w, h: b.h };
  }

  return {
    qrEncode, qrFitVersion, qrCapacityBytes, qrTotalCodewords, qrDataCodewords, qrAlignPositions, qrPenalty, drawQr, QR_BLOCKS, QR_MAX_VERSION,
    easeOutCubic, easeInCubic, easeInOutCubic, easeOutBack, ANIMS, LT_POSITIONS, LT_PRESETS,
    isVisibleAt, itemState, itemEnd, slideDir, defaults, sanitizeItem, sanitizeItems, serializeItems, moveItem, trimItem, activeAt, itemLabel,
    measureItem, drawItem, drawGraphics, itemBox
  };
});
