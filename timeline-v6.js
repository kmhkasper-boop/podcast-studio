/* Podcast Studio v6.0 — Virtualised Timeline View Model, Peak Pyramid, Minimap & Layout Engine
 * Pure UMD module (runs in browser as window.PodcastTimelineV6 and in Node via require('./timeline-v6.js')).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastTimelineV6 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LAYOUT_VERSION = 3;  // v6.1: taller audio tracks, classic vertical mixer, side-by-side grade comparison
  const RULER_STEPS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];

  function clamp(v, lo, hi) {
    if (!Number.isFinite(v)) return lo;
    return v < lo ? lo : (v > hi ? hi : v);
  }

  // =========================================================================
  // 1. Pixels-per-second View Model (replaces 30,000 px capped zoom 1..20)
  // =========================================================================
  function computeTimeBounds(duration, cameras, mode) {
    const dur = Math.max(0, Number(duration) || 0);
    let t0 = 0, t1 = dur;
    if (mode === 'all') {
      for (const c of (cameras || [])) {
        if (!c || c.hidden) continue;
        const s = (Number(c.offsetSec) || 0) + (Number(c.trimIn) || 0);
        const e = (Number(c.offsetSec) || 0) + (Number(c.duration) || 0) - (Number(c.trimOut) || 0);
        if (Number.isFinite(s) && s < t0) t0 = s;
        if (Number.isFinite(e) && e > t1) t1 = e;
      }
    }
    return { t0, t1, span: Math.max(0.001, t1 - t0), extended: t0 < -1e-9 || t1 > dur + 1e-9 };
  }

  function computeFitPps(span, viewportPx) {
    const vp = Math.max(100, Number(viewportPx) || 800);
    const sp = Math.max(0.001, Number(span) || 1);
    return vp / sp;
  }

  function computeMaxPps(fps) {
    const f = Math.max(1, Number(fps) || 25);
    return Math.min(2000, Math.max(500, 20 * f));
  }

  function computeContentWidth(view) {
    return Math.max(view.viewportPx || 1, (view.t1 - view.t0) * view.pps);
  }

  function maxScrollFor(view) {
    const vp = Math.max(1, Number(view.viewportPx) || 800);
    const cw = (view.t1 - view.t0) * view.pps;
    // Never empty void beyond content (spec §6.3: clamp to content bounds)
    return Math.max(0, cw - vp);
  }

  function clampScroll(scroll, view) {
    return clamp(Number(scroll) || 0, 0, maxScrollFor(view));
  }

  function createView(opts) {
    opts = opts || {};
    const bounds = computeTimeBounds(opts.duration, opts.cameras, opts.mode === 'all' ? 'all' : 'take');
    const viewportPx = Math.max(100, Number(opts.viewportPx) || 800);
    const fps = Math.max(1, Number(opts.fps) || 25);
    const fitPps = computeFitPps(bounds.span, viewportPx);
    const minPps = fitPps;
    const maxPps = Math.max(fitPps, computeMaxPps(fps));
    const pps = clamp(opts.pps != null ? Number(opts.pps) : fitPps, minPps, maxPps);
    const view = {
      t0: bounds.t0,
      t1: bounds.t1,
      span: bounds.span,
      extended: bounds.extended,
      mode: opts.mode === 'all' ? 'all' : 'take',
      viewportPx,
      fps,
      fitPps,
      minPps,
      maxPps,
      pps,
      scroll: 0,
      contentWidth: Math.max(viewportPx, bounds.span * pps),
      fitsViewport: pps <= fitPps * 1.0005,
    };
    view.scroll = clampScroll(opts.scroll != null ? opts.scroll : 0, view);
    return view;
  }

  /** Time -> viewport-local X pixel (0 = left edge of visible scroll area). */
  function timeToX(view, t) {
    return (Number(t) - view.t0) * view.pps - view.scroll;
  }

  /** Time -> content-space X pixel (0 = t0). */
  function timeToContentX(view, t) {
    return (Number(t) - view.t0) * view.pps;
  }

  /** Viewport-local X pixel -> time. */
  function xToTime(view, x) {
    return view.t0 + ((Number(x) || 0) + view.scroll) / Math.max(1e-9, view.pps);
  }

  /** Content-space X pixel -> time. */
  function contentXToTime(view, cx) {
    return view.t0 + (Number(cx) || 0) / Math.max(1e-9, view.pps);
  }

  // =========================================================================
  // 2. Exponential Zoom (Cursor-anchored wheel/pinch & Playhead-anchored keys)
  // =========================================================================
  /**
   * Normalise wheel deltaY (handles deltaMode line/page) and clamp to ±100 per event
   * so trackpad pinch storms never blast 1x->max in 0.3s (fixes T1, T2).
   */
  function wheelDeltaToRatio(deltaY, deltaMode, ctrlKey) {
    let dy = Number(deltaY) || 0;
    if (deltaMode === 1) dy *= 16;
    else if (deltaMode === 2) dy *= 400;
    dy = clamp(dy, -100, 100);
    const isPinch = !!ctrlKey && Math.abs(dy) < 30;
    const k = isPinch ? 0.0085 : 0.0022;
    return Math.exp(-dy * k);
  }

  /**
   * Zoom by multiplicative factor while keeping the time at anchorX (in viewport px)
   * pinned to the exact same pixel (spec §6.2).
   * Returns { pps, scroll, clampedMin, clampedMax }.
   */
  function zoomAtAnchor(view, factor, anchorX) {
    const ax = clamp(anchorX != null ? Number(anchorX) : view.viewportPx / 2, 0, view.viewportPx);
    const tAnchor = xToTime(view, ax);
    const rawPps = view.pps * Math.max(0.01, Number(factor) || 1);
    const clampedMin = rawPps < view.minPps - 1e-9;
    const clampedMax = rawPps > view.maxPps + 1e-9;
    const nextPps = clamp(rawPps, view.minPps, view.maxPps);
    const nextView = Object.assign({}, view, {
      pps: nextPps,
      contentWidth: Math.max(view.viewportPx, view.span * nextPps),
      fitsViewport: nextPps <= view.fitPps * 1.0005,
    });
    const rawScroll = (tAnchor - view.t0) * nextPps - ax;
    nextView.scroll = clampScroll(rawScroll, nextView);
    return { view: nextView, clampedMin, clampedMax };
  }

  /** Logarithmic zoom slider mapping s in [0, 1] <-> pps in [minPps, maxPps]. */
  function sliderToPps(s, minPps, maxPps) {
    const lo = Math.max(1e-6, Number(minPps) || 1);
    const hi = Math.max(lo, Number(maxPps) || lo);
    const t = clamp(Number(s) || 0, 0, 1);
    if (hi <= lo * 1.0001) return lo;
    return lo * Math.pow(hi / lo, t);
  }

  function ppsToSlider(pps, minPps, maxPps) {
    const lo = Math.max(1e-6, Number(minPps) || 1);
    const hi = Math.max(lo, Number(maxPps) || lo);
    if (hi <= lo * 1.0001) return 0;
    const p = clamp(Number(pps) || lo, lo, hi);
    return clamp(Math.log(p / lo) / Math.log(hi / lo), 0, 1);
  }

  /** Switch take/all mode while keeping proportional scroll (spec §6.2 Alt+Z). */
  function switchViewMode(view, nextMode, duration, cameras) {
    const prevProp = maxScrollFor(view) > 0 ? view.scroll / maxScrollFor(view) : 0;
    const next = createView({
      duration,
      cameras,
      mode: nextMode,
      viewportPx: view.viewportPx,
      fps: view.fps,
    });
    if (nextMode === view.mode) return next;
    // Keep fit on mode switch when previously fitted; otherwise preserve proportional position
    if (!view.fitsViewport && next.maxPps > next.minPps) {
      const pps = clamp(view.pps, next.minPps, next.maxPps);
      const updated = createView({ duration, cameras, mode: nextMode, viewportPx: view.viewportPx, fps: view.fps, pps });
      updated.scroll = clampScroll(prevProp * maxScrollFor(updated), updated);
      return updated;
    }
    return next;
  }

  /** Zoom to a time range [start, end] with optional padding fraction (default 8%). */
  function zoomToRange(view, startSec, endSec, padFrac) {
    const pad = padFrac != null ? padFrac : 0.08;
    const s = Math.min(startSec, endSec);
    const e = Math.max(startSec, endSec);
    const range = Math.max(0.1, e - s);
    const padded = range * (1 + 2 * pad);
    const targetPps = clamp(view.viewportPx / padded, view.minPps, view.maxPps);
    const mid = (s + e) / 2;
    const next = Object.assign({}, view, {
      pps: targetPps,
      contentWidth: Math.max(view.viewportPx, view.span * targetPps),
      fitsViewport: targetPps <= view.fitPps * 1.0005,
    });
    next.scroll = clampScroll((mid - view.t0) * targetPps - view.viewportPx / 2, next);
    return next;
  }

  // =========================================================================
  // 3. Virtualised Canvas Slice + Waveform Peak Pyramid (eliminates 30k cap)
  // =========================================================================
  /**
   * Computes the virtualised canvas geometry: width is at most viewportPx + 2*marginPx,
   * never exceeding contentWidth, positioned at offsetX in content coordinates.
   */
  function computeVirtualSlice(view, marginPx) {
    const vp = Math.max(100, Math.round(view.viewportPx || 800));
    const margin = marginPx != null ? Math.max(0, Math.round(marginPx)) : Math.min(vp, 600);
    const cw = Math.max(vp, Math.ceil(view.contentWidth || (view.span * view.pps)));
    const startX = Math.max(0, Math.floor(view.scroll - margin));
    const endX = Math.min(cw, Math.ceil(view.scroll + vp + margin));
    const canvasWidth = Math.max(1, endX - startX);
    const tStart = view.t0 + startX / Math.max(1e-9, view.pps);
    const tEnd = view.t0 + endX / Math.max(1e-9, view.pps);
    return { startX, endX, canvasWidth, tStart, tEnd, contentWidth: cw };
  }

  /**
   * Build a mipmap-like peak pyramid from a base Float32Array of interleaved [min, max, min, max, ...]
   * or positive peak magnitudes. Supports both formats cleanly!
   * Returns { duration, levels: [{ step, peaks }] } where level 0 is base, level k merges 4x per level.
   */
  function buildPeakPyramid(basePeaks, duration, interleavedMinMax) {
    const dur = Math.max(0.001, Number(duration) || 0.001);
    if (!basePeaks || !basePeaks.length) {
      return { duration: dur, interleaved: !!interleavedMinMax, levels: [] };
    }
    const levels = [];
    const stride = interleavedMinMax ? 2 : 1;
    let cur = basePeaks;
    let factor = 1;
    levels.push({ factor, count: Math.floor(cur.length / stride), peaks: cur });
    while (Math.floor(cur.length / stride) > 512) {
      const nBins = Math.floor(cur.length / stride);
      const nextBins = Math.ceil(nBins / 4);
      const next = new Float32Array(nextBins * stride);
      for (let i = 0; i < nextBins; i++) {
        const b0 = i * 4;
        const b1 = Math.min(nBins, b0 + 4);
        if (interleavedMinMax) {
          let lo = Infinity, hi = -Infinity;
          for (let b = b0; b < b1; b++) {
            const vLo = cur[b * 2], vHi = cur[b * 2 + 1];
            if (vLo < lo) lo = vLo;
            if (vHi > hi) hi = vHi;
          }
          next[i * 2] = lo === Infinity ? 0 : lo;
          next[i * 2 + 1] = hi === -Infinity ? 0 : hi;
        } else {
          let mx = 0;
          for (let b = b0; b < b1; b++) if (cur[b] > mx) mx = cur[b];
          next[i] = mx;
        }
      }
      factor *= 4;
      levels.push({ factor, count: nextBins, peaks: next });
      cur = next;
    }
    return { duration: dur, interleaved: !!interleavedMinMax, levels };
  }

  /** Pick the coarsest pyramid level that still has >= 1 bin per pixel for the current pps. */
  function pickPyramidLevel(pyramid, pps) {
    if (!pyramid || !pyramid.levels || !pyramid.levels.length) return null;
    const targetBins = Math.max(1, pyramid.duration * Math.max(1e-6, pps));
    let best = pyramid.levels[0];
    for (let i = 1; i < pyramid.levels.length; i++) {
      if (pyramid.levels[i].count >= targetBins) best = pyramid.levels[i];
      else break;
    }
    return best;
  }

  // =========================================================================
  // 4. Overview Minimap Geometry (spec §6.4)
  // =========================================================================
  function minimapTimeToX(view, t, mapWidth) {
    const w = Math.max(1, Number(mapWidth) || 1);
    return clamp(((Number(t) - view.t0) / Math.max(1e-9, view.span)) * w, 0, w);
  }

  function minimapXToTime(view, x, mapWidth) {
    const w = Math.max(1, Number(mapWidth) || 1);
    return view.t0 + clamp(Number(x) || 0, 0, w) / w * view.span;
  }

  function minimapViewportRect(view, mapWidth) {
    const w = Math.max(1, Number(mapWidth) || 1);
    const tVis0 = xToTime(view, 0);
    const tVis1 = xToTime(view, view.viewportPx);
    const x0 = minimapTimeToX(view, tVis0, w);
    const x1 = minimapTimeToX(view, tVis1, w);
    const rectW = Math.max(10, x1 - x0);
    return { x: clamp(x0, 0, Math.max(0, w - rectW)), width: Math.min(w, rectW), t0: tVis0, t1: tVis1 };
  }

  // =========================================================================
  // 5. Follow-Playhead & Edge Auto-Scroll (spec §6.3, §6.6)
  // =========================================================================
  /**
   * Compute next scroll for follow-playhead mode: 'page' | 'smooth' | 'off'.
   * Returns null if no scroll change is needed.
   */
  function computeFollowScroll(view, playheadSec, mode) {
    if (!mode || mode === 'off' || view.fitsViewport) return null;
    const x = timeToX(view, playheadSec);
    const vp = view.viewportPx;
    if (mode === 'smooth') {
      const target = (playheadSec - view.t0) * view.pps - vp * 0.35;
      const clamped = clampScroll(target, view);
      return Math.abs(clamped - view.scroll) > 0.5 ? clamped : null;
    }
    // 'page' mode: when playhead passes 90% (or goes < 0%), jump so it lands at 10%
    if (x > vp * 0.9 || x < 0) {
      const target = (playheadSec - view.t0) * view.pps - vp * 0.1;
      const clamped = clampScroll(target, view);
      return Math.abs(clamped - view.scroll) > 0.5 ? clamped : null;
    }
    return null;
  }

  /** Reveal playhead if off-screen (centre it in viewport). Returns new scroll or null. */
  function computeRevealScroll(view, playheadSec) {
    if (view.fitsViewport) return null;
    const x = timeToX(view, playheadSec);
    if (x >= 16 && x <= view.viewportPx - 16) return null;
    return clampScroll((playheadSec - view.t0) * view.pps - view.viewportPx * 0.5, view);
  }

  /** Off-screen playhead indicator: 'left' | 'right' | null. */
  function playheadOffscreenSide(view, playheadSec) {
    const x = timeToX(view, playheadSec);
    if (x < -2) return 'left';
    if (x > view.viewportPx + 2) return 'right';
    return null;
  }

  /**
   * Edge auto-scroll velocity (px/sec) when pointerX is within edgePx (default 40) of viewport edges.
   * Returns 0 when inside safe zone, negative when near left edge, positive when near right edge.
   */
  function computeEdgeAutoScroll(pointerX, viewportPx, edgePx) {
    const vp = Math.max(100, Number(viewportPx) || 800);
    const edge = Math.max(10, Number(edgePx) || 40);
    const maxSpeed = vp * 1.5; // up to 1.5 viewports/sec (spec §6.3)
    if (pointerX < edge) {
      const prox = clamp((edge - pointerX) / edge, 0, 1.5);
      return -prox * maxSpeed;
    }
    if (pointerX > vp - edge) {
      const prox = clamp((pointerX - (vp - edge)) / edge, 0, 1.5);
      return prox * maxSpeed;
    }
    return 0;
  }

  // =========================================================================
  // 6. Ruler Plan (major, minor, frame ticks & timecode formats, spec §6.8)
  // =========================================================================
  function chooseRulerStep(pps, minPx) {
    const need = minPx || 75;
    for (const c of RULER_STEPS) if (c * pps >= need) return c;
    return RULER_STEPS[RULER_STEPS.length - 1];
  }

  function formatTimecode(t, format, fps, step) {
    const neg = t < -1e-9;
    const a = Math.abs(Number(t) || 0);
    const f = Math.max(1, Math.round(Number(fps) || 25));
    if (format === 'frames') {
      return (neg ? '-' : '') + Math.round(a * f) + 'f';
    }
    const h = Math.floor(a / 3600);
    const m = Math.floor((a % 3600) / 60);
    const sRaw = a - h * 3600 - m * 60;
    if (format === 'hh:mm:ss.f') {
      const secInt = Math.floor(sRaw + 1e-6);
      const fr = Math.min(f - 1, Math.floor((sRaw - secInt + 1e-6) * f));
      return (neg ? '-' : '') +
        String(h).padStart(2, '0') + ':' +
        String(m).padStart(2, '0') + ':' +
        String(secInt).padStart(2, '0') + '.' +
        String(fr).padStart(2, '0');
    }
    // default 'mm:ss'
    let s;
    if ((step || 1) < 1) s = (Math.round(sRaw * 10) / 10).toFixed(1).padStart(4, '0');
    else s = String(Math.floor(sRaw + 1e-6)).padStart(2, '0');
    const core = h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + s : String(m).padStart(2, '0') + ':' + s;
    return (neg ? '-' : '') + core;
  }

  /** Compute only ticks inside [tStart, tEnd] (virtualised — fast even on 2-hour episodes). */
  function computeRulerPlan(view, tStart, tEnd) {
    const pps = Math.max(1e-6, view.pps);
    const fps = Math.max(1, view.fps || 25);
    const step = chooseRulerStep(pps, 75);
    const s0 = Math.max(view.t0, tStart != null ? tStart : view.t0);
    const s1 = Math.min(view.t1, tEnd != null ? tEnd : view.t1);
    const major = [], minor = [], frames = [];
    const first = Math.ceil(s0 / step - 1e-9) * step;
    for (let t = first, n = 0; t <= s1 + 1e-9 && n < 2000; t += step, n++) {
      major.push(Math.round(t * 10000) / 10000);
    }
    const ms = step / 5;
    if (ms * pps >= 6) {
      const f2 = Math.ceil(s0 / ms - 1e-9) * ms;
      for (let t = f2, n = 0; t <= s1 + 1e-9 && n < 8000; t += ms, n++) {
        minor.push(Math.round(t * 10000) / 10000);
      }
    }
    const showFrames = pps >= 12 * fps;
    if (showFrames) {
      const fd = 1 / fps;
      const f3 = Math.ceil(s0 / fd - 1e-9) * fd;
      for (let t = f3, n = 0; t <= s1 + 1e-9 && n < 4000; t += fd, n++) {
        frames.push(Math.round(t * 10000) / 10000);
      }
    }
    return { step, major, minor, frames, showFrames };
  }

  // =========================================================================
  // 7. Layout Presets, Swappable Slots & Persistence (spec §4)
  // =========================================================================
  const PANEL_META = {
    monitor:   { id: 'monitor',   label: 'Program Monitor', minW: 240, minH: 140 },
    multiview: { id: 'multiview', label: 'Multiview',       minW: 220, minH: 120 },
    timeline:  { id: 'timeline',  label: 'Timeline',        minW: 320, minH: 160 },
    mixer:     { id: 'mixer',     label: 'Mixer & Limiter', minW: 240, minH: 120 },
    inspector: { id: 'inspector', label: 'Inspector',       minW: 220, minH: 120 },
    grade:     { id: 'grade',     label: 'Color Grading',   minW: 280, minH: 180 },
    words:     { id: 'words',     label: 'Transcript & Graphics', minW: 280, minH: 160 },
  };

  const STEP_DEFAULT_LAYOUTS = {
    sync:  { preset: 'guided', slots: { A: 'mixer',   B: 'monitor',   C: 'timeline', D: 'inspector' }, splitTop: 0.44, splitLeft: 0.62, collapsed: { A: false, B: false, D: false } },
    cut:   { preset: 'guided', slots: { A: 'monitor', B: 'multiview', C: 'timeline', D: 'inspector' }, splitTop: 0.37, splitLeft: 0.54, collapsed: { A: false, B: false, D: true  } },
    grade: { preset: 'guided', slots: { A: 'monitor', B: 'grade',     C: null,       D: null        }, splitTop: 0.92, splitLeft: 0.32, collapsed: { A: false, B: false, D: true  } },
    words: { preset: 'guided', slots: { A: 'words',   B: 'monitor',   C: 'timeline', D: 'inspector' }, splitTop: 0.64, splitLeft: 0.50, collapsed: { A: false, B: false, D: true  } },
  };

  const LAYOUT_PRESETS = {
    guided:     { id: 'guided',     label: 'Guided',                shortcut: 'Alt+1' },
    focus:      { id: 'focus',      label: 'Focus Timeline',        shortcut: 'Alt+2' },
    monitor:    { id: 'monitor',    label: 'Monitor + Timeline',    shortcut: 'Alt+3' },
    transcript: { id: 'transcript', label: 'Transcript + Timeline', shortcut: 'Alt+4' },
    mixer:      { id: 'mixer',      label: 'Mixer',                 shortcut: 'Alt+5' },
  };

  function buildPresetLayout(presetId, stepId) {
    const stepDef = STEP_DEFAULT_LAYOUTS[stepId] || STEP_DEFAULT_LAYOUTS.cut;
    const base = JSON.parse(JSON.stringify(stepDef));
    if (presetId === 'guided' || !LAYOUT_PRESETS[presetId]) return base;
    if (presetId === 'focus') {
      return { preset: 'focus', slots: { A: 'monitor', B: null, C: 'timeline', D: 'inspector' }, splitTop: 0.25, splitLeft: 0.65, collapsed: { A: false, B: true, D: true } };
    }
    if (presetId === 'monitor') {
      return { preset: 'monitor', slots: { A: 'monitor', B: 'multiview', C: 'timeline', D: 'inspector' }, splitTop: 0.50, splitLeft: 0.62, collapsed: { A: false, B: false, D: true } };
    }
    if (presetId === 'transcript') {
      return { preset: 'transcript', slots: { A: 'words', B: 'monitor', C: 'timeline', D: 'inspector' }, splitTop: 0.66, splitLeft: 0.42, collapsed: { A: false, B: false, D: true } };
    }
    if (presetId === 'mixer') {
      return { preset: 'mixer', slots: { A: 'mixer', B: 'monitor', C: 'timeline', D: 'inspector' }, splitTop: 0.54, splitLeft: 0.62, collapsed: { A: false, B: false, D: false } };
    }
    return base;
  }

  function swapSlots(layout, slotFrom, slotTo) {
    if (!layout || !layout.slots || slotFrom === slotTo) return { ok: false, reason: 'Same slot' };
    if (slotFrom === 'C' || slotTo === 'C') return { ok: false, reason: 'Timeline stays anchored in full-width slot C' };
    const a = layout.slots[slotFrom] || null;
    const b = layout.slots[slotTo] || null;
    if (!a && !b) return { ok: false, reason: 'Empty slots' };
    const next = JSON.parse(JSON.stringify(layout));
    next.slots[slotFrom] = b;
    next.slots[slotTo] = a;
    if (next.collapsed) {
      if (next.slots[slotFrom]) next.collapsed[slotFrom] = false;
      if (next.slots[slotTo]) next.collapsed[slotTo] = false;
    }
    return { ok: true, layout: next };
  }

  function layoutStorageKey(stepId) {
    return 'ps.layout.v' + LAYOUT_VERSION + '.' + (stepId || 'cut');
  }

  function loadStepLayout(stepId, storage) {
    const def = buildPresetLayout('guided', stepId);
    const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!st) return def;
    try {
      const raw = st.getItem(layoutStorageKey(stepId));
      if (!raw) return def;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.layoutVersion !== LAYOUT_VERSION || !parsed.slots) return def;
      // v6.2.1: the Words step got a taller transcript by default — older saved Words layouts fall back once
      if (stepId === 'words' && !parsed.wordsV621) return def;
      return {
        preset: parsed.preset || 'guided',
        slots: Object.assign({}, def.slots, parsed.slots),
        splitTop: clamp(Number(parsed.splitTop) || def.splitTop, 0.18, 0.92),
        splitLeft: clamp(Number(parsed.splitLeft) || def.splitLeft, 0.22, 0.80),
        collapsed: Object.assign({}, def.collapsed, parsed.collapsed || {}),
      };
    } catch (_) {
      return def;
    }
  }

  function saveStepLayout(stepId, layout, storage) {
    const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!st || !layout) return false;
    try {
      st.setItem(layoutStorageKey(stepId), JSON.stringify(Object.assign({ layoutVersion: LAYOUT_VERSION }, stepId === 'words' ? { wordsV621: true } : {}, layout)));
      return true;
    } catch (_) {
      return false;
    }
  }

  function resetStepLayout(stepId, storage) {
    const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    try { if (st) st.removeItem(layoutStorageKey(stepId)); } catch (_) {}
    return buildPresetLayout('guided', stepId);
  }

  return {
    LAYOUT_VERSION,
    PANEL_META,
    STEP_DEFAULT_LAYOUTS,
    LAYOUT_PRESETS,
    clamp,
    computeTimeBounds,
    computeFitPps,
    computeMaxPps,
    computeContentWidth,
    maxScrollFor,
    clampScroll,
    createView,
    timeToX,
    timeToContentX,
    xToTime,
    contentXToTime,
    wheelDeltaToRatio,
    zoomAtAnchor,
    sliderToPps,
    ppsToSlider,
    switchViewMode,
    zoomToRange,
    computeVirtualSlice,
    buildPeakPyramid,
    pickPyramidLevel,
    minimapTimeToX,
    minimapXToTime,
    minimapViewportRect,
    computeFollowScroll,
    computeRevealScroll,
    playheadOffscreenSide,
    computeEdgeAutoScroll,
    chooseRulerStep,
    formatTimecode,
    computeRulerPlan,
    buildPresetLayout,
    swapSlots,
    layoutStorageKey,
    loadStepLayout,
    saveStepLayout,
    resetStepLayout,
  };
});
