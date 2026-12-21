/* Podcast Studio v5.0 — grade.js
 * Zero-dependency colour engine: camera-profile detection (MP4 colr/nclx + frame statistics), input transforms
 * (C-Log / S-Log3 / V-Log / generic flat / HLG / PQ -> display Rec.709), per-camera grades (exposure, contrast,
 * highlights, shadows, temperature, tint, saturation, vibrance, lift/gamma/gain), cross-camera Auto-Match,
 * .cube 3D-LUT export and a WebGL (3D-LUT) / Canvas2D (1D curves) renderer. 100% local.
 *
 * Pipeline per pixel:  code values -> input profile -> [exposure, white balance, lift/gamma/gain, contrast,
 * highlights/shadows] (per-channel 1D curves) -> saturation + vibrance. The same function bakes the 33^3 LUT used by
 * WebGL, the 256-entry curves used by the Canvas2D fallback and the .cube file, so all three agree. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastGrade = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const clamp = (v, a, b) => (v < a ? a : (v > b ? b : v));
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const srgbToLin = v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const linToSrgb = v => { if (v <= 0) return 0; return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; };
  const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

  // =========================================================================
  // 1. Colour tags (MP4 'colr' / nclx) + camera profiles
  // =========================================================================
  /** nclx: colour primaries / transfer / matrix code points (ITU-T H.273). */
  function classifyColorTag(tag) {
    if (!tag) return { kind: 'unknown', label: 'untagged' };
    const p = Number(tag.primaries), t = Number(tag.transfer);
    if (t === 18) return { kind: 'hlg', label: 'BT.2020 + HLG', primaries: p, transfer: t };
    if (t === 16) return { kind: 'pq', label: 'BT.2020 + PQ (HDR10)', primaries: p, transfer: t };
    if (p === 9) return { kind: 'rec2020', label: 'BT.2020 SDR', primaries: p, transfer: t };
    if ([1, 6, 13, 14, 15].includes(t) || p === 1 || p === 5 || p === 6) return { kind: 'rec709', label: 'BT.709', primaries: p, transfer: t };
    return { kind: 'unknown', label: 'unspecified', primaries: p, transfer: t };
  }

  const clogLin = x => (x >= 0.0730597 ? (Math.pow(10, (x - 0.0730597) / 0.529136) - 1) / 10.1596 : -(Math.pow(10, (0.0730597 - x) / 0.529136) - 1) / 10.1596);
  const slog3Lin = x => (x >= 171.2102946929 / 1023 ? Math.pow(10, (x * 1023 - 420) / 261.5) * (0.18 + 0.01) - 0.01 : (x * 1023 - 95) * 0.01125 / (171.2102946929 - 95));
  const vlogLin = x => (x >= 0.181 ? Math.pow(10, (x - 0.598206) / 0.241514) - 0.00873 : (x - 0.125) / 5.6);
  const hlgInv = e => (e <= 0.5 ? e * e / 3 : (Math.exp((e - 0.55991073) / 0.17883277) + 0.28466892) / 12);
  function pqInv(e) {
    const m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
    const p = Math.pow(Math.max(e, 0), 1 / m2), num_ = Math.max(p - c1, 0), den = c2 - c3 * p;
    return den <= 0 ? 1 : Math.pow(num_ / den, 1 / m1);          // 1.0 = 10 000 nits
  }
  /** Soft shoulder: linear to 0.7, then rolls off towards 1.0 (keeps log highlights from clipping harshly). */
  const shoulder = y => (y <= 0.7 ? y : 0.7 + 0.3 * (1 - Math.exp(-(y - 0.7) / 0.3)));
  const filmic = (x, m) => { const s = x * x * (3 - 2 * x); return x * (1 - m) + s * m; };
  const normLog = (fn, grey) => { const k = 0.18 / fn(grey); return x => fn(x) * k; };
  const M2020_TO_709 = [[1.6605, -0.5876, -0.0728], [-0.1246, 1.1329, -0.0083], [-0.0182, -0.1006, 1.1187]];

  const logToDisplay = lin => filmic(clamp(linToSrgb(shoulder(Math.max(0, lin))), 0, 1), 0.4);
  const PROFILES = {
    rec709: { id: 'rec709', label: 'Rec.709 (Standard)', short: 'Rec.709', sat: 1, kind: 'sdr' },
    clog: { id: 'clog', label: 'C-Log / Canon Log', short: 'C-Log', sat: 1.18, kind: 'log', curve: (() => { const f = normLog(clogLin, 0.3431); return x => logToDisplay(f(x)); })() },
    slog3: { id: 'slog3', label: 'S-Log3 / Sony', short: 'S-Log3', sat: 1.2, kind: 'log', curve: (() => { const f = normLog(slog3Lin, 420 / 1023); return x => logToDisplay(f(x)); })() },
    vlog: { id: 'vlog', label: 'V-Log / Panasonic', short: 'V-Log', sat: 1.2, kind: 'log', curve: (() => { const f = normLog(vlogLin, 0.4233); return x => logToDisplay(f(x)); })() },
    flat: { id: 'flat', label: 'Flat / Generic Log', short: 'Flat / Log', sat: 1.3, kind: 'log', curve: x => filmic(clamp((x - 0.07) / (0.86 - 0.07), 0, 1), 0.5) },
    hlg: { id: 'hlg', label: 'Phone HDR (HLG)', short: 'Phone HDR (HLG)', sat: 1, previewSat: 0.92, kind: 'hdr' },
    pq: { id: 'pq', label: 'HDR10 (PQ)', short: 'HDR10 (PQ)', sat: 1, previewSat: 0.92, kind: 'hdr' },
    rec2020: { id: 'rec2020', label: 'Rec.2020 (SDR)', short: 'Rec.2020 (SDR)', sat: 1, previewSat: 1, kind: 'sdr' }
  };
  /** Options of the per-camera Input Profile dropdown. */
  const PROFILE_OPTIONS = [
    { value: 'auto', label: 'Auto-detect' }, { value: 'rec709', label: 'Rec.709 (Standard)' }, { value: 'clog', label: 'C-Log / Canon Log' },
    { value: 'slog3', label: 'S-Log3 / Sony' }, { value: 'vlog', label: 'V-Log / Panasonic' }, { value: 'flat', label: 'Flat / Generic Log' }, { value: 'hdr', label: 'Phone HDR (HLG/PQ)' }
  ];
  /** Dropdown value + detection -> concrete profile id. */
  function resolveProfile(sel, detected) {
    const det = detected && PROFILES[detected.id] ? detected.id : 'rec709';
    if (!sel || sel === 'auto') return det;
    if (sel === 'hdr') return det === 'pq' ? 'pq' : 'hlg';
    return PROFILES[sel] ? sel : 'rec709';
  }

  /** mode 'preview': what a browser <video> gives us (HDR already tone-mapped to SDR by the browser).
   *  mode 'file': the raw code values of the camera file (what DaVinci Resolve reads) — used by the .cube export. */
  function inputTransform(profileId, mode) {
    const P = PROFILES[profileId] || PROFILES.rec709;
    const file = mode === 'file';
    if (P.kind === 'log') return { separable: true, curve: P.curve, sat: P.sat };
    if (P.kind === 'hdr') {
      if (!file) return { separable: true, curve: null, sat: P.previewSat };
      const hlg = P.id === 'hlg';
      return { separable: false, sat: P.sat, fn: (r, g, b) => {
        let lin;
        if (hlg) {
          const e = [hlgInv(r), hlgInv(g), hlgInv(b)], ys = 0.2627 * e[0] + 0.678 * e[1] + 0.0593 * e[2], k = Math.pow(Math.max(ys, 1e-9), 0.2);
          lin = e.map(v => v * k / 0.203);                  // 1000-nit display light -> SDR reference white (203 nits) = 1.0
        } else lin = [pqInv(r) * 10000 / 203, pqInv(g) * 10000 / 203, pqInv(b) * 10000 / 203];
        const m = M2020_TO_709, o = [0, 0, 0];
        for (let i = 0; i < 3; i++) o[i] = clamp(linToSrgb(shoulder(Math.max(0, m[i][0] * lin[0] + m[i][1] * lin[1] + m[i][2] * lin[2]))), 0, 1);
        return o;
      } };
    }
    if (P.id === 'rec2020' && file) {
      return { separable: false, sat: P.sat, fn: (r, g, b) => {
        const l = [srgbToLin(r), srgbToLin(g), srgbToLin(b)], m = M2020_TO_709, o = [0, 0, 0];
        for (let i = 0; i < 3; i++) o[i] = clamp(linToSrgb(m[i][0] * l[0] + m[i][1] * l[1] + m[i][2] * l[2]), 0, 1);
        return o;
      } };
    }
    return { separable: true, curve: null, sat: P.kind === 'sdr' && !file && P.previewSat != null ? P.previewSat : P.sat };
  }

  // =========================================================================
  // 2. The grade (sliders) and its per-pixel function
  // =========================================================================
  const GRADE_LIMITS = { exposure: [-2, 2], contrast: [-50, 50], highlights: [-50, 50], shadows: [-50, 50], temperature: [-50, 50], tint: [-50, 50], saturation: [-100, 100], vibrance: [-100, 100], lift: [-50, 50], gamma: [-50, 50], gain: [-50, 50] };
  const GRADE_KEYS = Object.keys(GRADE_LIMITS);
  function defaultGrade() { const g = { profile: 'auto' }; for (const k of GRADE_KEYS) g[k] = 0; return g; }
  function clampGrade(g) {
    const o = defaultGrade();
    if (g && typeof g === 'object') {
      if (typeof g.profile === 'string' && (g.profile === 'auto' || PROFILE_OPTIONS.some(p => p.value === g.profile))) o.profile = g.profile;
      for (const k of GRADE_KEYS) o[k] = Math.round(clamp(num(g[k], 0), GRADE_LIMITS[k][0], GRADE_LIMITS[k][1]) * 100) / 100;
    }
    return o;
  }
  function gradeIsNeutral(g) { return GRADE_KEYS.every(k => Math.abs(num(g && g[k], 0)) < 1e-9); }
  function wbGains(temp, tint) {
    const t = num(temp, 0) / 50, m = num(tint, 0) / 50;
    return [Math.pow(2, 0.5 * t + 0.2 * m), Math.pow(2, -0.4 * m), Math.pow(2, -0.5 * t + 0.2 * m)];
  }
  const sigmoid = (x, a) => 1 / (1 + Math.exp(-a * (x - 0.5)));

  /** Per-channel tone function (input: profile-decoded value 0..1, output 0..1). */
  function makeChannelFn(g, c) {
    const ev = Math.pow(2, num(g.exposure, 0)), wc = wbGains(g.temperature, g.tint)[c];
    const lift = num(g.lift, 0) / 100 * 0.3, gain = 1 + num(g.gain, 0) / 100, gam = Math.pow(2, -num(g.gamma, 0) / 100);
    const con = num(g.contrast, 0), hl = num(g.highlights, 0) / 100 * 0.2, sh = num(g.shadows, 0) / 100 * 0.2;
    const sigA = con > 0 ? con / 50 * 5 : 0, lin = con < 0 ? 1 + con / 100 : 1;
    const s0 = sigA > 1e-6 ? sigmoid(0, sigA) : 0, s1 = sigA > 1e-6 ? sigmoid(1, sigA) : 1;
    const needWb = Math.abs(Math.log(ev * wc)) > 1e-12;
    return x => {
      let y = clamp(x, 0, 1);
      if (needWb) y = linToSrgb(srgbToLin(y) * ev * wc);
      if (lift) y = y + lift * (1 - y);
      if (gain !== 1) y *= gain;
      if (y < 0) y = 0;
      if (gam !== 1) y = Math.pow(y, gam);
      y = clamp(y, 0, 1);
      if (sigA > 1e-6) y = (sigmoid(y, sigA) - s0) / (s1 - s0);
      else if (con < 0) y = 0.5 + (y - 0.5) * lin;
      if (hl) y += hl * smoothstep(0.4, 1, y);
      if (sh) y += sh * (1 - smoothstep(0, 0.6, y));
      return clamp(y, 0, 1);
    };
  }

  function skinWeight(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 1e-6 || mx < 0.12) return 0;
    let h;
    if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
    const s = d / mx;
    return (1 - smoothstep(25, 55, h)) * smoothstep(-5, 12, h) * smoothstep(0.1, 0.25, s) * (1 - smoothstep(0.6, 0.85, s));
  }
  function satStage(r, g, b, f, vib) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let k = f;
    if (vib) {
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), s = mx > 1e-6 ? (mx - mn) / mx : 0;
      k *= Math.max(0, 1 + (vib / 100) * (1 - s) * (1 - 0.65 * skinWeight(r, g, b)));
    }
    return [clamp(y + (r - y) * k, 0, 1), clamp(y + (g - y) * k, 0, 1), clamp(y + (b - y) * k, 0, 1)];
  }

  /** Compiles a grade for a concrete profile. apply(r,g,b) -> [r,g,b] (0..1). */
  function compileGrade(grade, profileId, mode) {
    const g = clampGrade(grade), it = inputTransform(profileId, mode || 'preview');
    const fns = [makeChannelFn(g, 0), makeChannelFn(g, 1), makeChannelFn(g, 2)];
    const satF = Math.max(0, (1 + g.saturation / 100) * it.sat), vib = g.vibrance;
    const identityTone = GRADE_KEYS.every(k => ['saturation', 'vibrance'].includes(k) || Math.abs(g[k]) < 1e-9);
    const identity = identityTone && !it.curve && !it.fn && Math.abs(satF - 1) < 1e-9 && !vib;
    return {
      identity, separable: it.separable, satFactor: satF, vibrance: vib, grade: g, profileId,
      apply(r, gg, b) {
        let o0 = r, o1 = gg, o2 = b;
        if (it.fn) { const t = it.fn(r, gg, b); o0 = t[0]; o1 = t[1]; o2 = t[2]; }
        else if (it.curve) { o0 = it.curve(r); o1 = it.curve(gg); o2 = it.curve(b); }
        return satStage(fns[0](o0), fns[1](o1), fns[2](o2), satF, vib);
      },
      /** 3 x 256 channel curves (profile + tone) for the Canvas2D fallback — only for separable profiles. */
      curves() {
        const out = [new Uint8ClampedArray(256), new Uint8ClampedArray(256), new Uint8ClampedArray(256)];
        for (let c = 0; c < 3; c++) for (let i = 0; i < 256; i++) { const x = i / 255, d = it.curve ? it.curve(x) : x; out[c][i] = Math.round(fns[c](d) * 255); }
        return out;
      }
    };
  }
  function gradePixel(grade, profileId, rgb, mode) { return compileGrade(grade, profileId, mode).apply(rgb[0], rgb[1], rgb[2]); }

  // =========================================================================
  // 3. 3D LUT: .cube export + texture layout
  // =========================================================================
  /** Float LUT in .cube order (red fastest, then green, then blue). */
  function buildLut3D(compiled, N) {
    N = N || 33;
    const out = new Float32Array(N * N * N * 3); let p = 0;
    for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
      const o = compiled.apply(r / (N - 1), g / (N - 1), b / (N - 1));
      out[p++] = o[0]; out[p++] = o[1]; out[p++] = o[2];
    }
    return out;
  }
  function toCube(lut, N, title) {
    const lines = ['# Podcast Studio 5.0 — camera match grade', 'TITLE "' + String(title || 'Podcast Studio grade').replace(/"/g, "'") + '"', 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0', 'LUT_3D_SIZE ' + N];
    for (let i = 0; i < N * N * N; i++) lines.push(lut[i * 3].toFixed(6) + ' ' + lut[i * 3 + 1].toFixed(6) + ' ' + lut[i * 3 + 2].toFixed(6));
    return lines.join('\n') + '\n';
  }
  function parseCube(text) {
    const lines = String(text).split(/\r?\n/); let N = 0; const data = []; let title = '';
    for (const ln of lines) {
      const t = ln.trim(); if (!t || t[0] === '#') continue;
      if (/^TITLE/i.test(t)) { title = t.replace(/^TITLE\s+/i, '').replace(/^"|"$/g, ''); continue; }
      if (/^LUT_3D_SIZE/i.test(t)) { N = Number(t.split(/\s+/)[1]); continue; }
      if (/^(DOMAIN_|LUT_1D)/i.test(t)) continue;
      const p = t.split(/\s+/).map(Number); if (p.length === 3 && p.every(Number.isFinite)) data.push(p[0], p[1], p[2]);
    }
    return { N, title, data: Float32Array.from(data) };
  }
  /** Trilinear lookup in a .cube-ordered float LUT. */
  function sampleLut(lut, N, r, g, b) {
    const fr = clamp(r, 0, 1) * (N - 1), fg = clamp(g, 0, 1) * (N - 1), fb = clamp(b, 0, 1) * (N - 1);
    const r0 = Math.floor(fr), g0 = Math.floor(fg), b0 = Math.floor(fb), r1 = Math.min(N - 1, r0 + 1), g1 = Math.min(N - 1, g0 + 1), b1 = Math.min(N - 1, b0 + 1);
    const dr = fr - r0, dg = fg - g0, db = fb - b0, out = [0, 0, 0];
    const at = (rr, gg, bb, c) => lut[((bb * N + gg) * N + rr) * 3 + c];
    for (let c = 0; c < 3; c++) {
      const c00 = at(r0, g0, b0, c) * (1 - dr) + at(r1, g0, b0, c) * dr, c10 = at(r0, g1, b0, c) * (1 - dr) + at(r1, g1, b0, c) * dr;
      const c01 = at(r0, g0, b1, c) * (1 - dr) + at(r1, g0, b1, c) * dr, c11 = at(r0, g1, b1, c) * (1 - dr) + at(r1, g1, b1, c) * dr;
      out[c] = (c00 * (1 - dg) + c10 * dg) * (1 - db) + (c01 * (1 - dg) + c11 * dg) * db;
    }
    return out;
  }
  /** 256 x 1 RGBA8 texture holding the three channel curves (profile + tone) for the WebGL shader; saturation / vibrance are uniforms. */
  function curvesToTexture(compiled) {
    const cv = compiled.curves(), bytes = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) { bytes[i * 4] = cv[0][i]; bytes[i * 4 + 1] = cv[1][i]; bytes[i * 4 + 2] = cv[2][i]; bytes[i * 4 + 3] = 255; }
    return { bytes, width: 256, height: 1 };
  }
  function gradeKey(grade, profileId) { return profileId + '|' + GRADE_KEYS.map(k => num(grade && grade[k], 0)).join(','); }

  // =========================================================================
  // 4. Frame statistics, profile detection, Auto-Match
  // =========================================================================
  /** Samples = { n, r, g, b } Float32Arrays (0..1). rgbaToSamples reads a canvas ImageData. */
  function rgbaToSamples(rgba, step, width, height) {
    step = Math.max(1, step | 0 || 1);
    const total = Math.floor(rgba.length / 4), n = Math.ceil(total / step);
    const hasSpatial = width > 0 && height > 0 && width * height <= total + 4;
    const s = { n, r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), w: hasSpatial ? new Float32Array(n) : null };
    for (let i = 0, k = 0; i < total; i += step, k++) {
      s.r[k] = rgba[i * 4] / 255; s.g[k] = rgba[i * 4 + 1] / 255; s.b[k] = rgba[i * 4 + 2] / 255;
      if (hasSpatial) {
        // Center-weighted mask: podcast speakers occupy the central 65% of the frame; colored LED practicals sit near edges.
        const px = i % width, py = (i - px) / width;
        const nx = (px / Math.max(1, width - 1)) * 2 - 1;
        const ny = (py / Math.max(1, height - 1)) * 2 - 1;
        const dist2 = nx * nx * 0.85 + ny * ny; // horizontal elliptical center
        s.w[k] = dist2 <= 0.42 ? 1.0 : Math.max(0.22, Math.exp(-(dist2 - 0.42) * 1.4));
      }
    }
    return s;
  }
  function mergeSamples(list) {
    const n = list.reduce((a, s) => a + s.n, 0);
    const hasW = list.some(s => s.w);
    const o = { n, r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), w: hasW ? new Float32Array(n) : null };
    let p = 0;
    for (const s of list) {
      o.r.set(s.r, p); o.g.set(s.g, p); o.b.set(s.b, p);
      if (o.w) { if (s.w) o.w.set(s.w, p); else o.w.fill(1, p, p + s.n); }
      p += s.n;
    }
    return o;
  }
  const lumaOf = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  function pct(sorted, p) { if (!sorted.length) return 0; const i = clamp(p * (sorted.length - 1), 0, sorted.length - 1), lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }

  /** HSV hue (0..360) and saturation (0..1) for colored-light classification. */
  function rgbToHs(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 1e-6 || mx < 0.03) return { h: 0, s: 0, v: mx };
    let h = mx === r ? ((g - b) / d) % 6 : (mx === g ? (b - r) / d + 2 : (r - g) / d + 4);
    h *= 60; if (h < 0) h += 360;
    return { h, s: d / mx, v: mx };
  }

  /** Classifies whether a pixel is likely a colored accent / LED effect light that should NOT be white-balanced out. */
  function isColoredAccentLight(r, g, b) {
    const hs = rgbToHs(r, g, b);
    // Dim shadows and low-saturation pixels are never RGB accent lights
    if (hs.v < 0.18 || hs.s < 0.32) return false;
    const inWarmSkinHue = (hs.h >= 0 && hs.h <= 50) || hs.h >= 352;
    // Neon / RGB accent bands (green, cyan, blue, purple, magenta: 82°..345°) at vivid saturation
    if (!inWarmSkinHue && hs.s > 0.34 && hs.h >= 82 && hs.h <= 345) return true;
    // Any non-skin pixel with high saturation (> 0.44)
    if (!inWarmSkinHue && hs.s > 0.44) return true;
    // Extreme neon red/orange LEDs well beyond human skin saturation
    if (hs.s > 0.68 && hs.v > 0.30) return true;
    return false;
  }

  /** Robust trimmed weighted mean (drops bottom/top trimFrac outliers by ratio). */
  function trimmedMean(vals, trimFrac) {
    const n = vals.length;
    if (!n) return 0;
    vals.sort((a, b) => a - b);
    const lo = Math.floor(n * trimFrac), hi = Math.max(lo + 1, Math.ceil(n * (1 - trimFrac)));
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += vals[i];
    return sum / (hi - lo);
  }

  function sampleStats(s) {
    const n = s.n, ys = new Float32Array(n), sats = [];
    let mr = 0, mg = 0, mb = 0, mn = 0, ar = 0, ag = 0, ab = 0;
    for (let i = 0; i < n; i++) {
      const r = s.r[i], g = s.g[i], b = s.b[i], y = lumaOf(r, g, b); ys[i] = y; ar += r; ag += g; ab += b;
      if (y > 0.2 && y < 0.8) { mr += r; mg += g; mb += b; mn++; }
      const mx = Math.max(r, g, b); if (mx > 0.04) sats.push((mx - Math.min(r, g, b)) / mx);
    }
    ys.sort(); sats.sort((a, b) => a - b);
    const mid = mn > n * 0.05 ? [mr / mn, mg / mn, mb / mn] : [ar / Math.max(1, n), ag / Math.max(1, n), ab / Math.max(1, n)];
    let sm = 0; for (const v of sats) sm += v;
    return { n, p5: pct(ys, 0.05), p50: pct(ys, 0.5), p95: pct(ys, 0.95), mid, sat: sats.length ? sm / sats.length : 0, satMed: pct(sats, 0.5) };
  }

  /** v6.1: Colored-light-immune, center-weighted neutral + skin-tone anchored frame statistics. */
  function sampleStatsClean(s) {
    const n = s.n, sw = s.w;
    const cleanYs = [], cleanSats = [];
    const anchorR = [], anchorG = [], anchorB = [];
    let mr = 0, mg = 0, mb = 0, mw = 0;
    let coloredCount = 0, validCount = 0;
    for (let i = 0; i < n; i++) {
      const r = s.r[i], g = s.g[i], b = s.b[i], y = lumaOf(r, g, b);
      if (y > 0.04) validCount++;
      if (isColoredAccentLight(r, g, b)) { coloredCount++; continue; }
      const spW = sw ? sw[i] : 1;
      cleanYs.push(y);
      const hs = rgbToHs(r, g, b);
      if (hs.v > 0.04) cleanSats.push(hs.s);
      if (y > 0.2 && y < 0.8) {
        mr += r * spW; mg += g * spW; mb += b * spW; mw += spW;
        const isNeutral = hs.s <= 0.16;
        const isSkin = ((hs.h >= 0 && hs.h <= 48) || hs.h >= 352) && hs.s >= 0.10 && hs.s <= 0.54;
        if (isNeutral || isSkin) {
          anchorR.push(r / Math.max(y, 0.05));
          anchorG.push(g / Math.max(y, 0.05));
          anchorB.push(b / Math.max(y, 0.05));
        }
      }
    }
    const coloredLightFraction = validCount > 0 ? coloredCount / validCount : 0;
    // Fallback to raw stats only if >88% of the entire frame is extreme colored light
    if (cleanYs.length < Math.max(12, n * 0.12)) {
      const raw = sampleStats(s);
      raw.coloredLightFraction = coloredLightFraction;
      return raw;
    }
    cleanYs.sort((a, b) => a - b);
    cleanSats.sort((a, b) => a - b);
    const p50 = pct(cleanYs, 0.5);
    let mid;
    if (mw > 0) {
      mid = [mr / mw, mg / mw, mb / mw];
    } else if (anchorR.length >= 8) {
      const nr = trimmedMean(anchorR, 0.10), ng = trimmedMean(anchorG, 0.10), nb = trimmedMean(anchorB, 0.10);
      const scale = Math.max(0.15, p50);
      mid = [nr * scale, ng * scale, nb * scale];
    } else {
      mid = sampleStats(s).mid;
    }
    let sm = 0; for (const v of cleanSats) sm += v;
    return {
      n: cleanYs.length,
      p5: pct(cleanYs, 0.05),
      p50,
      p95: pct(cleanYs, 0.95),
      mid,
      sat: cleanSats.length ? sm / cleanSats.length : 0,
      satMed: pct(cleanSats, 0.5),
      coloredLightFraction
    };
  }

  function transformSamples(s, compiled) {
    const o = { n: s.n, r: new Float32Array(s.n), g: new Float32Array(s.n), b: new Float32Array(s.n), w: s.w || null };
    for (let i = 0; i < s.n; i++) { const t = compiled.apply(s.r[i], s.g[i], s.b[i]); o.r[i] = t[0]; o.g[i] = t[1]; o.b[i] = t[2]; }
    return o;
  }

  function brandHint(filename, ftypBrand) {
    const f = String(filename || '').split(/[\\/]/).pop(), br = String(ftypBrand || '');
    if (/^XAVC/i.test(br) || /^C\d{4}(\.|_)/i.test(f)) return 'sony';
    if (/^MVI_\d{4}/i.test(f)) return 'canon';
    if (/^P\d{7}/i.test(f)) return 'panasonic';
    if (/^IMG_E?\d{4}\.(mov|mp4)$/i.test(f)) return 'apple';
    return '';
  }
  /** Decides the camera profile from the container tag and/or frame statistics. */
  function detectProfile(info) {
    info = info || {};
    const tag = classifyColorTag(info.tag), st = info.stats || null, hint = info.brand || brandHint(info.filename, info.ftyp);
    const reasons = [];
    const out = (id, conf, reason) => ({ id, label: PROFILES[id].short, confidence: conf, reason, tag: tag.kind, brand: hint || null });
    if (tag.kind === 'hlg') return out('hlg', 'high', 'file is tagged ' + tag.label);
    if (tag.kind === 'pq') return out('pq', 'high', 'file is tagged ' + tag.label);
    const flat = st && st.p5 > 0.08 && st.p95 < 0.85 && (st.satMed != null ? st.satMed : st.sat) < 0.18;
    if (flat) {
      const id = hint === 'sony' ? 'slog3' : hint === 'canon' ? 'clog' : hint === 'panasonic' ? 'vlog' : 'flat';
      return out(id, id === 'flat' ? 'medium' : 'medium', 'flat image (black floor ' + st.p5.toFixed(2) + ', highlights ' + st.p95.toFixed(2) + ', low saturation)' + (id === 'flat' ? '' : ' + ' + hint + ' file naming'));
    }
    if (tag.kind === 'rec2020') return out('rec2020', 'medium', 'file is tagged ' + tag.label);
    reasons.push(tag.kind === 'rec709' ? 'tagged ' + tag.label : 'normal contrast');
    return out('rec709', tag.kind === 'rec709' ? 'high' : 'medium', reasons.join(', '));
  }

  /** v6.1: Balanced Cinematic & Studio target presets (replace overly extreme legacy Natural target). */
  const CINEMATIC_TARGET = { id: 'cinematic', label: 'Cinematic Balanced', p5: 0.045, p50: 0.41, p95: 0.86, mid: [0.435, 0.412, 0.388], sat: 0.24 };
  const TARGETS = {
    cinematic: CINEMATIC_TARGET,
    warm:      { id: 'warm',      label: 'Warm Studio',        p5: 0.050, p50: 0.42, p95: 0.87, mid: [0.455, 0.418, 0.378], sat: 0.26 },
    neutral:   { id: 'neutral',   label: 'Clean Neutral',      p5: 0.050, p50: 0.43, p95: 0.88, mid: [0.430, 0.430, 0.430], sat: 0.23 },
  };
  /** Legacy target kept for backward compatibility when ref === 'natural'. */
  const NATURAL_TARGET = { p5: 0.07, p50: 0.45, p95: 0.88, mid: [0.5, 0.455, 0.41], sat: 0.3 };
  function log2(v) { return Math.log(Math.max(v, 1e-6)) / Math.LN2; }
  function limitGrade(g, conservative) {
    if (conservative) {
      g.exposure = clamp(g.exposure, -0.45, 0.45);
      g.contrast = clamp(g.contrast, -12, 15);
      g.highlights = clamp(g.highlights, -25, 25);
      g.shadows = clamp(g.shadows, -25, 25);
      g.temperature = clamp(g.temperature, -18, 18);
      g.tint = clamp(g.tint, -18, 18);
      g.saturation = clamp(g.saturation, -15, 12);
      return g;
    }
    g.exposure = clamp(g.exposure, -2, 2); g.contrast = clamp(g.contrast, -50, 50); g.highlights = clamp(g.highlights, -50, 50); g.shadows = clamp(g.shadows, -50, 50);
    g.temperature = clamp(g.temperature, -50, 50); g.tint = clamp(g.tint, -50, 50); g.saturation = clamp(g.saturation, -60, 40);
    return g;
  }
  /** Finds a grade for one camera using colored-light-immune neutral + skin-tone anchored statistics. */
  function matchCameraToTarget(samples, profileId, base, target, opts) {
    opts = opts || {};
    const conservative = !!opts.conservative;
    const damp = opts.damp != null ? opts.damp : (conservative ? 0.72 : 1.0);
    const statsFn = opts.rawStats ? sampleStats : sampleStatsClean;
    const g = clampGrade(Object.assign({}, base));
    for (const k of ['exposure', 'contrast', 'highlights', 'shadows', 'temperature', 'tint', 'saturation']) g[k] = 0;
    const before = statsFn(transformSamples(samples, compileGrade(g, profileId)));
    let st = before, it = 0, best = null;
    const iters = opts.iterations || 14;
    const errOf = x => Math.abs(x.p50 - target.p50) * 4 + Math.abs((x.p95 - x.p5) - (target.p95 - target.p5)) * 2 + Math.abs(x.p5 - target.p5) + Math.abs(x.p95 - target.p95)
      + Math.abs(Math.log(x.mid[0] / Math.max(x.mid[2], 1e-3)) - Math.log(target.mid[0] / target.mid[2])) * 0.6 + Math.abs(Math.log(x.mid[1] / Math.sqrt(Math.max(x.mid[0] * x.mid[2], 1e-6))) - Math.log(target.mid[1] / Math.sqrt(target.mid[0] * target.mid[2]))) * 0.3 + Math.abs(x.sat - target.sat) * 0.3;
    for (; it < iters; it++) {
      const spreadT = Math.max(0.05, target.p95 - target.p5), spreadC = Math.max(0.05, st.p95 - st.p5);
      g.exposure += clamp(2.2 * log2(target.p50 / Math.max(st.p50, 1e-3)) * 0.8, -0.7, 0.7);
      g.contrast += clamp((spreadT / spreadC - 1) * 60, -15, 15);
      g.shadows += clamp((target.p5 - st.p5) * 250, -12, 12);
      g.highlights += clamp((target.p95 - st.p95) * 250, -12, 12);
      const rb = log2(target.mid[0] / target.mid[2]) - log2(st.mid[0] / Math.max(st.mid[2], 1e-3));
      g.temperature += clamp(2.2 * rb * 50 * 0.7, -20, 20);
      const gm = log2(target.mid[1] / Math.sqrt(target.mid[0] * target.mid[2])) - log2(st.mid[1] / Math.sqrt(Math.max(st.mid[0] * st.mid[2], 1e-6)));
      g.tint += clamp(-2.2 * gm / 0.6 * 50 * 0.7, -20, 20);
      const f = (1 + g.saturation / 100) * Math.pow(clamp(target.sat / Math.max(st.sat, 0.02), 0.5, 2), 0.8);
      g.saturation = (f - 1) * 100;
      limitGrade(g, conservative);
      st = statsFn(transformSamples(samples, compileGrade(g, profileId)));
      const e = errOf(st); if (!best || e < best.e) best = { e, g: Object.assign({}, g), st };
      if (Math.abs(st.p50 - target.p50) < 0.004 && Math.abs(st.p95 - st.p5 - (target.p95 - target.p5)) < 0.01 && Math.abs(Math.log(st.mid[0] / st.mid[2]) - Math.log(target.mid[0] / target.mid[2])) < 0.01) break;
    }
    if (best) { for (const k of GRADE_KEYS) g[k] = best.g[k]; st = best.st; }
    // Apply damped pull & conservative cinematic caps so Auto-Match never looks extreme or garish
    if (damp < 0.999) {
      for (const k of ['exposure', 'contrast', 'highlights', 'shadows', 'temperature', 'tint', 'saturation']) g[k] *= damp;
      limitGrade(g, conservative);
      st = statsFn(transformSamples(samples, compileGrade(g, profileId)));
    }
    for (const k of GRADE_KEYS) g[k] = Math.round(g[k] * 100) / 100;
    const coloredLightPct = Math.round((before.coloredLightFraction || 0) * 100);
    return { grade: clampGrade(g), before, after: st, iterations: it + 1, coloredLightPct };
  }
  /** cams: [{ id, samples, profileId, grade }]; ref: camera id, 'cinematic', 'warm', 'neutral', or 'natural'. */
  function autoMatch(cams, ref, opts) {
    opts = opts || {};
    let target, isPresetTarget = false;
    const presetTarget = ref && TARGETS[ref] ? TARGETS[ref] : null;
    const refCam = ref && !presetTarget && ref !== 'natural' ? cams.find(c => c.id === ref) : null;
    const grades = {}, reports = {};
    if (refCam) {
      const g0 = clampGrade(Object.assign(defaultGrade(), refCam.grade || {}));
      grades[refCam.id] = g0;
      target = sampleStatsClean(transformSamples(refCam.samples, compileGrade(g0, refCam.profileId)));
      const coloredLightPct = Math.round((target.coloredLightFraction || 0) * 100);
      reports[refCam.id] = { reference: true, before: target, after: target, iterations: 0, coloredLightPct };
    } else if (presetTarget) {
      target = presetTarget;
      isPresetTarget = true;
    } else {
      target = ref === 'natural' ? NATURAL_TARGET : CINEMATIC_TARGET;
      isPresetTarget = ref !== 'natural';
    }
    const matchOpts = Object.assign({}, opts, isPresetTarget && opts.conservative === undefined ? { conservative: true, damp: 0.72 } : {});
    for (const c of cams) {
      if (refCam && c.id === refCam.id) continue;
      const r = matchCameraToTarget(c.samples, c.profileId, Object.assign({}, c.grade), target, matchOpts);
      r.grade.profile = (c.grade && c.grade.profile) || 'auto';
      grades[c.id] = r.grade; reports[c.id] = r;
    }
    return { grades, reports, target };
  }
  function describeStats(st) { return 'luma ' + st.p5.toFixed(2) + '/' + st.p50.toFixed(2) + '/' + st.p95.toFixed(2) + ' · R/B ' + (st.mid[0] / Math.max(st.mid[2], 1e-3)).toFixed(2) + ' · sat ' + st.sat.toFixed(2); }

  // =========================================================================
  // 5. Renderers: Canvas2D (1D curves) and WebGL (3D LUT texture)
  // =========================================================================
  /** Applies the compiled grade to ImageData in place (Canvas2D fallback). */
  function applyToImageData(imageData, compiled) {
    const d = imageData.data;
    if (compiled.identity) return imageData;
    if (compiled.separable) {
      const cv = compiled.curves(), R = cv[0], G = cv[1], B = cv[2], sf = compiled.satFactor, vib = compiled.vibrance;
      const plain = Math.abs(sf - 1) < 1e-6 && !vib;
      for (let i = 0; i < d.length; i += 4) {
        let r = R[d[i]], g = G[d[i + 1]], b = B[d[i + 2]];
        if (!plain) {
          const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          let k = sf;
          if (vib) { const mx = Math.max(r, g, b), mn = Math.min(r, g, b), s = mx > 2 ? (mx - mn) / mx : 0; k *= Math.max(0, 1 + (vib / 100) * (1 - s) * (1 - 0.65 * skinWeight(r / 255, g / 255, b / 255))); }
          r = y + (r - y) * k; g = y + (g - y) * k; b = y + (b - y) * k;
        }
        d[i] = r; d[i + 1] = g; d[i + 2] = b;
      }
    } else {
      for (let i = 0; i < d.length; i += 4) { const o = compiled.apply(d[i] / 255, d[i + 1] / 255, d[i + 2] / 255); d[i] = o[0] * 255; d[i + 1] = o[1] * 255; d[i + 2] = o[2] * 255; }
    }
    return imageData;
  }

  const VERT = 'attribute vec2 p;varying vec2 uv;void main(){uv=vec2(p.x*0.5+0.5,0.5-p.y*0.5);gl_Position=vec4(p,0.0,1.0);}';
  const FRAG = 'precision highp float;varying vec2 uv;uniform sampler2D vid;uniform sampler2D crv;uniform vec4 rect;uniform vec3 bg;uniform float useG;uniform float sat;uniform float vib;' +
    'float sstep(float a,float b,float x){float t=clamp((x-a)/(b-a),0.0,1.0);return t*t*(3.0-2.0*t);}' +
    'float skinW(vec3 c){float mx=max(c.r,max(c.g,c.b));float mn=min(c.r,min(c.g,c.b));float d=mx-mn;if(d<1e-6||mx<0.12)return 0.0;float h;' +
    'if(mx==c.r)h=mod((c.g-c.b)/d,6.0);else if(mx==c.g)h=(c.b-c.r)/d+2.0;else h=(c.r-c.g)/d+4.0;h*=60.0;if(h<0.0)h+=360.0;float s=d/mx;' +
    'return (1.0-sstep(25.0,55.0,h))*sstep(-5.0,12.0,h)*sstep(0.1,0.25,s)*(1.0-sstep(0.6,0.85,s));}' +
    'void main(){vec2 q=(uv-rect.xy)/(rect.zw-rect.xy);if(q.x<0.0||q.x>1.0||q.y<0.0||q.y>1.0){gl_FragColor=vec4(bg,1.0);return;}' +
    'vec3 c=texture2D(vid,q).rgb;if(useG>0.5){' +
    'c=vec3(texture2D(crv,vec2((c.r*255.0+0.5)/256.0,0.5)).r,texture2D(crv,vec2((c.g*255.0+0.5)/256.0,0.5)).g,texture2D(crv,vec2((c.b*255.0+0.5)/256.0,0.5)).b);' +
    'float y=dot(c,vec3(0.2126,0.7152,0.0722));float k=sat;if(abs(vib)>0.0){float mx=max(c.r,max(c.g,c.b));float mn=min(c.r,min(c.g,c.b));float s=mx>1e-6?(mx-mn)/mx:0.0;k*=max(0.0,1.0+(vib/100.0)*(1.0-s)*(1.0-0.65*skinW(c)));}' +
    'c=clamp(vec3(y)+(c-vec3(y))*k,0.0,1.0);}gl_FragColor=vec4(c,1.0);}';

  /** WebGL renderer: draws a <video>/<canvas> through a 3D LUT into its own canvas (then drawImage it anywhere). */
  function createGlRenderer(W, H) {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
    const gl = canvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false, alpha: false });
    if (!gl) return null;
    const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    let prog;
    try {
      prog = gl.createProgram(); gl.attachShader(prog, mk(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, FRAG)); gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    } catch (e) { return null; }
    gl.useProgram(prog);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const U = n => gl.getUniformLocation(prog, n);
    const uVid = U('vid'), uCrv = U('crv'), uRect = U('rect'), uBg = U('bg'), uUse = U('useG'), uSat = U('sat'), uVib = U('vib');
    const setupTex = t => { gl.bindTexture(gl.TEXTURE_2D, t); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); };
    const vidTex = gl.createTexture(); setupTex(vidTex);
    const crvs = new Map();
    let lost = false;
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); lost = true; });
    return {
      canvas, W, H, gl,
      get lost() { return lost || gl.isContextLost(); },
      /** o: { src, srcW, srcH, fit:'cover'|'fit', gradeKey, curves:{bytes,width,height}, sat, vib, bg:[r,g,b] } — no gradeKey = plain video */
      render(o) {
        if (lost || gl.isContextLost()) return false;
        let on = 0;
        if (o.gradeKey) {
          let tx = crvs.get(o.gradeKey);
          if (!tx && o.curves) {
            tx = gl.createTexture(); setupTex(tx);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, o.curves.width, o.curves.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, o.curves.bytes);
            crvs.set(o.gradeKey, tx); if (crvs.size > 12) { const k = crvs.keys().next().value; gl.deleteTexture(crvs.get(k)); crvs.delete(k); }
          }
          if (tx) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tx); on = 1; }
        }
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, vidTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, o.src);
        const vw = o.srcW || 1, vh = o.srcH || 1, sc = o.fit === 'fit' ? Math.min(W / vw, H / vh) : Math.max(W / vw, H / vh);
        const dw = vw * sc, dh = vh * sc, x0 = (W - dw) / 2 / W, y0 = (H - dh) / 2 / H;
        gl.viewport(0, 0, W, H);
        gl.uniform1i(uVid, 0); gl.uniform1i(uCrv, 1); gl.uniform4f(uRect, x0, y0, x0 + dw / W, y0 + dh / H);
        const bg = o.bg || [9 / 255, 9 / 255, 14 / 255]; gl.uniform3f(uBg, bg[0], bg[1], bg[2]);
        gl.uniform1f(uUse, on); gl.uniform1f(uSat, o.sat == null ? 1 : o.sat); gl.uniform1f(uVib, o.vib || 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        return true;
      },
      dispose() { try { const e = gl.getExtension('WEBGL_lose_context'); if (e) e.loseContext(); } catch (e) {} }
    };
  }

  return {
    PROFILES, PROFILE_OPTIONS, GRADE_LIMITS, GRADE_KEYS, NATURAL_TARGET, CINEMATIC_TARGET, TARGETS,
    classifyColorTag, resolveProfile, inputTransform, brandHint, detectProfile,
    defaultGrade, clampGrade, gradeIsNeutral, compileGrade, gradePixel, gradeKey, wbGains, skinWeight,
    buildLut3D, toCube, parseCube, sampleLut, curvesToTexture,
    rgbaToSamples, mergeSamples, sampleStats, sampleStatsClean, isColoredAccentLight, transformSamples, matchCameraToTarget, autoMatch, describeStats,
    applyToImageData, createGlRenderer,
    clogLin, slog3Lin, vlogLin, hlgInv, pqInv, shoulder, srgbToLin, linToSrgb
  };
});
