/* Podcast Studio v6.2 — pure helpers (browser: window.PodcastV62, Node: module.exports)
 *  1. Sample-rate conform for imported audio (MP4/MOV/M4A/WAV) so extra audio always plays at 1.000x
 *  2. Take In / Out trim -> effective ripple cuts (browser export, FFmpeg helper, playback all share one source of truth)
 *  3. Project media manifest + robust relinking (relativePath, exact name, case-insensitive basename, size)
 *  4. Timed picture / video inserts (B-roll): layout rects, fades, source->output mapping
 *  5. Audio-only speaker photos: photo cuts from mic activity
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastV62 = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = 'v6.2';
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function r3(v) { return Math.round((Number(v) || 0) * 1000) / 1000; }
  function uid(p) { return (p || 'id') + '_' + Math.random().toString(36).slice(2, 9); }

  // =========================================================================
  // 1. Sample-rate conform (root cause of the "sped-up" MP4 audio)
  // =========================================================================
  /** 4-point cubic (Catmull-Rom) resampler with a light anti-alias pre-filter when downsampling. Fallback when
   *  OfflineAudioContext is unavailable. Output length = round(len * dst / src) so duration is preserved exactly. */
  function resampleChannelJs(src, srcSr, dstSr) {
    if (!src || !src.length || !(srcSr > 0) || !(dstSr > 0) || srcSr === dstSr) return src;
    const ratio = dstSr / srcSr;
    const outLen = Math.max(1, Math.round(src.length * ratio));
    let x = src;
    if (ratio < 1) {
      // one-pole + 3-tap box low-pass to tame aliasing (speech content is well below the new Nyquist)
      x = new Float32Array(src.length);
      for (let i = 0; i < src.length; i++) {
        const a = src[i - 1 < 0 ? 0 : i - 1], b = src[i], c = src[i + 1 >= src.length ? src.length - 1 : i + 1];
        x[i] = 0.25 * a + 0.5 * b + 0.25 * c;
      }
    }
    const out = new Float32Array(outLen);
    const step = srcSr / dstSr, n = x.length;
    for (let i = 0; i < outLen; i++) {
      const pos = i * step;
      const i1 = Math.floor(pos), t = pos - i1;
      const p0 = x[i1 - 1 < 0 ? 0 : i1 - 1], p1 = x[i1 >= n ? n - 1 : i1];
      const p2 = x[i1 + 1 >= n ? n - 1 : i1 + 1], p3 = x[i1 + 2 >= n ? n - 1 : i1 + 2];
      out[i] = p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
    }
    return out;
  }
  function resampleChannelsJs(chs, srcSr, dstSr) { return (chs || []).map(c => resampleChannelJs(c, srcSr, dstSr)); }

  /** Returns a decoded audio object whose channels are at targetSr. resampler(chs, srcSr, dstSr) may be async. */
  async function conformDecodedToRate(decoded, targetSr, resampler) {
    if (!decoded || !decoded.channels || !decoded.channels.length) return decoded;
    const srcSr = Number(decoded.sampleRate) || targetSr;
    if (!(targetSr > 0) || srcSr === targetSr) return Object.assign({}, decoded, { resampledFrom: null });
    const chs = await (resampler || resampleChannelsJs)(decoded.channels, srcSr, targetSr);
    const frames = chs[0] ? chs[0].length : 0;
    return Object.assign({}, decoded, {
      channels: chs, sampleRate: targetSr, totalFrames: frames, duration: frames / targetSr, resampledFrom: srcSr
    });
  }
  /** Playback speed factor an imported buffer would have in a session (1.000 = correct). */
  function playbackSpeedFactor(bufferRate, sessionRate) { return (Number(sessionRate) || 1) / (Number(bufferRate) || 1); }

  // =========================================================================
  // 2. Take In / Out trim
  // =========================================================================
  const MIN_TAKE_LEN = 0.5;
  function clampTakeTrim(tIn, tOut, duration) {
    const D = Math.max(0, Number(duration) || 0);
    let a = clamp(Number(tIn) || 0, 0, D);
    let b = (tOut == null || tOut === '' || !isFinite(Number(tOut)) || Number(tOut) <= 0) ? D : clamp(Number(tOut), 0, D);
    if (D <= MIN_TAKE_LEN) return { in: 0, out: D };
    if (b - a < MIN_TAKE_LEN) { if (a + MIN_TAKE_LEN <= D) b = a + MIN_TAKE_LEN; else { b = D; a = D - MIN_TAKE_LEN; } }
    return { in: r3(a), out: r3(b) };
  }
  function isTrimmed(tIn, tOut, duration) {
    const t = clampTakeTrim(tIn, tOut, duration);
    return t.in > 0.0005 || t.out < (Number(duration) || 0) - 0.0005;
  }
  function takeTrimCuts(duration, tIn, tOut) {
    const t = clampTakeTrim(tIn, tOut, duration);
    const out = [];
    if (t.in > 0.0005) out.push({ id: 'trim_in', start: 0, end: t.in, trim: true });
    if (t.out < duration - 0.0005) out.push({ id: 'trim_out', start: t.out, end: Number(duration), trim: true });
    return out;
  }
  function mergeCuts(cuts, duration) {
    const D = Number(duration) || 0;
    const s = (cuts || []).map(c => ({ id: c.id, start: clamp(Number(c.start) || 0, 0, D), end: clamp(Number(c.end) || 0, 0, D), trim: !!c.trim }))
      .filter(c => c.end - c.start > 0.0005).sort((a, b) => a.start - b.start);
    const out = [];
    for (const c of s) {
      const p = out[out.length - 1];
      if (p && c.start <= p.end + 0.0005) { p.end = Math.max(p.end, c.end); p.trim = p.trim || c.trim; }
      else out.push(Object.assign({}, c));
    }
    return out;
  }
  /** User ripple cuts + take trim regions = the cuts every renderer (preview, browser export, helper) uses. */
  function effectiveCuts(cuts, duration, tIn, tOut) { return mergeCuts([].concat(cuts || [], takeTrimCuts(duration, tIn, tOut)), duration); }
  function trimmedDuration(cuts, duration, tIn, tOut) {
    const eff = effectiveCuts(cuts, duration, tIn, tOut);
    return Math.max(0, (Number(duration) || 0) - eff.reduce((s, c) => s + (c.end - c.start), 0));
  }
  /** Parses "mm:ss.s", "hh:mm:ss.s" or plain seconds. */
  function parseTimecode(str) {
    const s = String(str == null ? '' : str).trim().replace(',', '.');
    if (!s) return NaN;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    const parts = s.split(':').map(Number);
    if (parts.some(p => !isFinite(p))) return NaN;
    return parts.reduce((acc, p) => acc * 60 + p, 0);
  }
  function fmtTc(sec) {
    sec = Math.max(0, Number(sec) || 0);
    const m = Math.floor(sec / 60), s = sec - m * 60;
    return String(m).padStart(2, '0') + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
  }

  // =========================================================================
  // 3. Media manifest + relinking
  // =========================================================================
  function baseName(p) { return String(p || '').split(/[\\/]/).pop(); }
  function normKey(p) { return baseName(p).normalize('NFC').toLowerCase().trim(); }
  function extOf(p) { const m = /\.([^.\\/]+)$/.exec(String(p || '')); return m ? m[1].toLowerCase() : ''; }
  function relOf(f) { return String((f && (f.relativePath || f.webkitRelativePath || f.path)) || (f && f.name) || ''); }
  function pathTail(p, n) { return String(p || '').split(/[\\/]/).filter(Boolean).slice(-n).join('/').toLowerCase(); }

  /** Score how well a file matches a manifest entry (0 = no match). */
  function matchScore(entry, file) {
    if (!entry || !file) return 0;
    const ename = entry.name || baseName(entry.relativePath);
    const fname = file.name || baseName(relOf(file));
    const sizeOk = entry.size > 0 && file.size === entry.size;
    const rel = entry.relativePath || '';
    const frel = relOf(file);
    if (rel && frel) {
      if (frel === rel) return 100;
      // folder root may differ (picked the parent / a renamed copy): compare the trailing path parts
      const depth = Math.min(rel.split('/').length, frel.split('/').length, 3);
      if (depth >= 2 && pathTail(rel, depth) === pathTail(frel, depth)) return sizeOk || !entry.size ? 95 : 70;
    }
    if (fname === ename) return sizeOk ? 90 : (entry.size > 0 ? 60 : 80);
    if (normKey(fname) === normKey(ename)) return sizeOk ? 85 : (entry.size > 0 ? 55 : 75);
    if (sizeOk && extOf(fname) === extOf(ename)) return 40;
    return 0;
  }
  /** Greedy best-first assignment of files to entries (each file used once). */
  function resolveManifest(entries, files) {
    const pairs = [];
    (entries || []).forEach((e, ei) => (files || []).forEach((f, fi) => { const s = matchScore(e, f); if (s > 0) pairs.push({ ei, fi, s }); }));
    pairs.sort((a, b) => b.s - a.s);
    const usedE = new Set(), usedF = new Set(), matched = new Map();
    for (const p of pairs) {
      if (usedE.has(p.ei) || usedF.has(p.fi)) continue;
      // size-only matches must be unique
      if (p.s === 40 && pairs.filter(q => q.ei === p.ei && q.s === 40 && !usedF.has(q.fi)).length > 1) continue;
      usedE.add(p.ei); usedF.add(p.fi);
      matched.set(entries[p.ei], files[p.fi]);
    }
    const missing = (entries || []).filter(e => !matched.has(e));
    return { matched, missing };
  }
  function findFileFor(entry, files) { const r = resolveManifest([entry], files); return r.matched.get(entry) || null; }

  /** Builds the media list a project needs. Input is a plain snapshot (works on app state or a deserialized project). */
  function buildMediaManifest(p) {
    const items = [];
    const seen = new Set();
    const add = (kind, role, o) => {
      const name = o.name || baseName(o.relativePath);
      if (!name) return;
      const key = role + '|' + (o.relativePath || name) + '|' + (o.size || 0);
      if (seen.has(key)) return; seen.add(key);
      items.push({ kind, role, name, relativePath: o.relativePath || '', size: Number(o.size) || 0, duration: r3(o.duration), ref: o.ref || '' });
    };
    for (const t of (p.tracks || [])) {
      if (!t.sourceFile) continue;
      add('audio', t.isExtra ? 'extraAudio' : 'audio', { name: t.sourceFile, relativePath: t.relativePath, size: t.sourceSize, duration: t.sourceDuration, ref: t.id });
    }
    for (const c of (p.cameras || [])) add('video', 'camera', { name: c.filename, relativePath: c.relativePath, size: c.size, duration: c.duration, ref: c.id });
    for (const ins of (p.mediaInserts || [])) {
      if (ins.dataUrl) continue; // embedded image: nothing to relink
      add(ins.kind === 'video' ? 'video' : 'image', 'insert', { name: ins.filename, relativePath: ins.relativePath, size: ins.size, duration: ins.srcDuration, ref: ins.id });
    }
    for (const ph of (p.speakerPhotos || [])) {
      if (ph.dataUrl) continue;
      add('image', 'photo', { name: ph.filename, relativePath: ph.relativePath, size: ph.size, ref: ph.id });
    }
    return items;
  }
  function summarizeMissing(missing) {
    const n = { video: 0, audio: 0, image: 0 };
    for (const m of (missing || [])) n[m.kind] = (n[m.kind] || 0) + 1;
    const parts = [];
    if (n.video) parts.push(n.video + ' video' + (n.video === 1 ? '' : 's'));
    if (n.audio) parts.push(n.audio + ' audio file' + (n.audio === 1 ? '' : 's'));
    if (n.image) parts.push(n.image + ' picture' + (n.image === 1 ? '' : 's'));
    return parts.join(', ');
  }
  /** Best-first matching of saved items to loaded items (tracks/cameras) — by source file (+size/channel) first,
   *  then name, then id. Prevents edits landing on the wrong track/camera when a folder lists files in another order. */
  function mapSavedToLoaded(savedList, loadedList, keyFns) {
    const map = {};
    const used = new Set();
    for (const fn of keyFns) {
      for (const s of (savedList || [])) {
        if (map[s.id] != null) continue;
        const cand = (loadedList || []).find(l => !used.has(l.id) && fn(s, l));
        if (cand) { map[s.id] = cand.id; used.add(cand.id); }
      }
    }
    return map;
  }
  const TRACK_KEYS = [
    (s, l) => s.sourceFile && l.sourceFile && normKey(s.sourceFile) === normKey(l.sourceFile) && (s.sourceChannel1Based || 1) === (l.sourceChannel1Based || 1) && (!s.channels || !l.channels || String(s.channels) === String(l.channels)),
    (s, l) => s.name && s.name === l.name,
    (s, l) => s.id === l.id
  ];
  const CAMERA_KEYS = [
    (s, l) => s.filename && l.filename && s.filename === l.filename && (!s.size || !l.size || s.size === l.size),
    (s, l) => s.filename && l.filename && normKey(s.filename) === normKey(l.filename),
    (s, l) => s.name && s.name === l.name,
    (s, l) => s.id === l.id
  ];

  // =========================================================================
  // 4. Timed picture / video inserts (B-roll)
  // =========================================================================
  const INSERT_LAYOUTS = {
    full: 'Full frame', overlay: 'Transparent overlay (lower third / alpha .mov)', 'pip-br': 'PiP bottom-right', 'pip-bl': 'PiP bottom-left', 'pip-tr': 'PiP top-right', 'pip-tl': 'PiP top-left', side: 'Side by side (right half)'
  };
  function sanitizeInsert(o, idx) {
    o = o || {};
    return {
      id: String(o.id || uid('ins')),
      name: String(o.name || o.filename || ('Insert ' + ((idx || 0) + 1))),
      kind: o.kind === 'video' ? 'video' : 'image',
      filename: String(o.filename || o.name || ''),
      relativePath: String(o.relativePath || ''),
      size: Number(o.size) || 0,
      start: Math.max(0, r3(o.start)),
      duration: Math.max(0.2, r3(o.duration == null ? 5 : o.duration)),
      srcIn: Math.max(0, r3(o.srcIn)),
      srcDuration: Math.max(0, r3(o.srcDuration)),
      layout: INSERT_LAYOUTS[o.layout] ? o.layout : 'full',
      fade: o.fade === 'cut' ? 'cut' : 'smooth',
      fadeSec: clamp(Number(o.fadeSec == null ? 0.4 : o.fadeSec) || 0, 0, 3),
      muted: o.muted !== false,
      alpha: !!o.alpha || o.layout === 'overlay',
      lowerThird: !!o.lowerThird,
      dataUrl: typeof o.dataUrl === 'string' && o.dataUrl.startsWith('data:image/') ? o.dataUrl : ''
    };
  }
  function insertRect(layout, W, H) {
    const m = Math.round(W * 0.03);
    const pw = Math.round(W * 0.34), ph = Math.round(pw * 9 / 16);
    switch (layout) {
      case 'pip-br': return { x: W - pw - m, y: H - ph - m, w: pw, h: ph };
      case 'pip-bl': return { x: m, y: H - ph - m, w: pw, h: ph };
      case 'pip-tr': return { x: W - pw - m, y: m, w: pw, h: ph };
      case 'pip-tl': return { x: m, y: m, w: pw, h: ph };
      case 'side': return { x: Math.round(W / 2), y: 0, w: W - Math.round(W / 2), h: H };
      default: return { x: 0, y: 0, w: W, h: H };
    }
  }
  /** Opacity of an insert at SOURCE time t (0 = not visible). */
  function insertAlpha(ins, t) {
    const s = Number(ins.start) || 0, e = s + (Number(ins.duration) || 0);
    if (t < s || t >= e) return 0;
    if (ins.fade === 'cut') return 1;
    const f = Math.min(Number(ins.fadeSec == null ? 0.4 : ins.fadeSec) || 0, (e - s) / 2);
    if (f <= 0.001) return 1;
    return clamp(Math.min((t - s) / f, (e - t) / f), 0, 1);
  }
  function activeInsertsAt(inserts, t) {
    return (inserts || []).filter(i => insertAlpha(i, t) > 0.001).sort((a, b) => a.start - b.start);
  }
  /** Source range -> list of output ranges (ripple cuts / take trim aware). */
  function mapSourceRangeToOutput(s0, s1, segments) {
    const out = [];
    for (const seg of (segments || [])) {
      const a = Math.max(s0, seg.sourceStart), b = Math.min(s1, seg.sourceEnd);
      if (b - a > 0.0005) out.push({ outStart: r3(seg.outStart + (a - seg.sourceStart)), outEnd: r3(seg.outStart + (b - seg.sourceStart)), srcStart: r3(a) });
    }
    return out;
  }

  // =========================================================================
  // 5. Audio-only speaker photos
  // =========================================================================
  function photoAt(photoCuts, t, fallbackId) {
    let cur = fallbackId || null;
    for (const c of (photoCuts || [])) { if (c.start <= t + 1e-4) cur = c.photoId; else break; }
    return cur;
  }
  /** Uses the multitrack auto-switch engine with photos standing in for cameras. */
  function buildPhotoCuts(L, tracks, buffers, sess, photos, opts) {
    opts = opts || {};
    const list = (photos || []).filter(p => p && p.id);
    if (!list.length) return [];
    const wide = list.find(p => !p.trackId) || null;
    const micToCam = {};
    for (const p of list) if (p.trackId) micToCam[p.trackId] = p.id;
    if (!Object.keys(micToCam).length) return [{ start: 0, photoId: (wide || list[0]).id }];
    const cuts = L.autoSwitchFromMics(tracks, buffers, sess, {
      micToCam, wideCamId: wide ? wide.id : null, camIds: list.map(p => p.id),
      minHoldSec: opts.minHoldSec == null ? 1.5 : opts.minHoldSec, thresholdDb: opts.thresholdDb == null ? -42 : opts.thresholdDb,
      overlapSec: opts.overlapSec == null ? 1.2 : opts.overlapSec, maxHoldSec: opts.maxHoldSec || 0
    });
    return cuts.map(c => ({ start: c.start, photoId: c.camId }));
  }
  function setPhotoAtTime(photoCuts, t, photoId, duration) {
    const D = Number(duration) || 0;
    const tt = r3(clamp(t, 0, D));
    const next = (photoCuts || []).filter(c => Math.abs(c.start - tt) >= 0.05).map(c => Object.assign({}, c));
    next.push({ start: tt, photoId });
    next.sort((a, b) => a.start - b.start);
    const out = [];
    for (const c of next) { const p = out[out.length - 1]; if (p && p.photoId === c.photoId) continue; out.push(c); }
    if (out.length && out[0].start > 0) out[0].start = 0;
    return out;
  }
  /** Photo segments [start,end) for one photo-cut index (used by the P1 lane and helper export). */
  function photoSegments(photoCuts, duration) {
    const cs = (photoCuts || []).slice().sort((a, b) => a.start - b.start);
    return cs.map((c, i) => ({ start: c.start, end: i + 1 < cs.length ? cs[i + 1].start : Number(duration) || 0, photoId: c.photoId })).filter(s => s.end - s.start > 0.0005);
  }

  /** FFmpeg overlay plan in OUTPUT time for the Mac Helper (speaker photos + inserts). */
  function buildHelperOverlayPlan(o) {
    const segs = o.segments || [];
    const overlays = [];
    for (const ps of photoSegments(o.photoCuts, o.sourceDuration)) {
      for (const r of mapSourceRangeToOutput(ps.start, ps.end, segs)) overlays.push({ kind: 'photo', ref: ps.photoId, layout: 'full', outStart: r.outStart, outEnd: r.outEnd, fadeSec: 0 });
    }
    for (const ins of (o.inserts || [])) {
      for (const r of mapSourceRangeToOutput(ins.start, ins.start + ins.duration, segs)) {
        overlays.push({ kind: ins.kind, ref: ins.id, layout: ins.layout, alpha: !!ins.alpha || ins.layout === 'overlay', outStart: r.outStart, outEnd: r.outEnd,
          fadeSec: ins.fade === 'cut' ? 0 : Math.min(ins.fadeSec == null ? 0.4 : ins.fadeSec, (r.outEnd - r.outStart) / 2),
          mediaStart: r3((ins.srcIn || 0) + (r.srcStart - ins.start)) });
      }
    }
    return overlays;
  }

  return {
    VERSION, resampleChannelJs, resampleChannelsJs, conformDecodedToRate, playbackSpeedFactor,
    MIN_TAKE_LEN, clampTakeTrim, isTrimmed, takeTrimCuts, mergeCuts, effectiveCuts, trimmedDuration, parseTimecode, fmtTc,
    baseName, normKey, extOf, relOf, matchScore, resolveManifest, findFileFor, buildMediaManifest, summarizeMissing,
    mapSavedToLoaded, TRACK_KEYS, CAMERA_KEYS,
    INSERT_LAYOUTS, sanitizeInsert, insertRect, insertAlpha, activeInsertsAt, mapSourceRangeToOutput,
    photoAt, buildPhotoCuts, setPhotoAtTime, photoSegments, buildHelperOverlayPlan
  };
});
