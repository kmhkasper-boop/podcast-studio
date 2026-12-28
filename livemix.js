/* Podcast Studio v4.5 — Live playback mix graph.
 * Every track plays through its own Web Audio GainNode into a master chain (80 Hz high-pass -> make-up gain ->
 * transparent safety limiter), so gain / mute / solo / Main-vs-Multitrack / master controls change the sound
 * IMMEDIATELY while playing — no pause/resume. The per-track "stems" are rendered by the same lib.renderMix
 * the export uses (cuts, clips, fades, silence regions and Auto-Level baked in), so live playback and
 * exports always carry the same audio; the exact lookahead brickwall limiter stays in the offline master.
 * Works in the browser (window.PodcastLiveMix) and Node (module.exports; tests pass a mock AudioContext).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastLiveMix = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const dbToLin = db => Math.pow(10, db / 20);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /** Linear gain of every track exactly as lib.renderMix decides it (hidden out, solo wins, else not muted). */
  function trackGains(effTracks) {
    const anySolo = effTracks.some(t => !t.hidden && t.solo);
    const out = {};
    for (const t of effTracks) {
      const active = !t.hidden && (anySolo ? !!t.solo : !t.muted);
      out[t.id] = active ? dbToLin(Number(t.gainDb) || 0) : 0;
    }
    return out;
  }

  /** Master chain parameters from the mastering settings (appliedGainDb = total gain of the offline master when known). */
  function masterParams(m, appliedGainDb) {
    m = m || {};
    const ceilingDb = m.truePeakCeilingDb != null ? Number(m.truePeakCeilingDb) : -1.0;
    const makeupDb = appliedGainDb != null && isFinite(appliedGainDb) ? appliedGainDb : clamp(Number(m.makeupDb) || 0, -12, 18);
    return {
      highPass: m.highPass80 !== false,
      hpfHz: m.highPass80 !== false ? 80 : 1,
      makeupDb, makeupLin: dbToLin(makeupDb),
      ceilingDb, thresholdDb: ceilingDb - 0.6
    };
  }

  /** What the stems depend on (structural edits). Gain/mute/solo/mix mode/mastering are NOT part of it. */
  function stemSignature(tracks, cuts, duration, sampleRate, bufferVersion) {
    return JSON.stringify([duration, sampleRate, (cuts || []).map(c => [c.start, c.end]),
      tracks.filter(t => !t.hidden).map(t => [t.id, bufferVersion ? bufferVersion(t) : 0, !!t.autoLevel, t.regions || [], t.clips || []])]);
  }

  function create(ctx, stems, opts) {
    opts = opts || {};
    const id = (create._n = (create._n || 0) + 1);
    const bus = ctx.createGain();
    const hpf = ctx.createBiquadFilter(); hpf.type = 'highpass'; hpf.Q.value = 0.7071;
    const makeup = ctx.createGain();
    const limiter = ctx.createDynamicsCompressor();
    limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.08;
    const analyser = ctx.createAnalyser(); analyser.fftSize = 2048;
    bus.connect(hpf); hpf.connect(makeup); makeup.connect(limiter); limiter.connect(analyser); analyser.connect(ctx.destination);
    const nodes = {};
    const state = { started: false, stopped: false, targets: {}, master: null, updates: 0, lastUpdateAt: 0 };
    const smooth = 0.008;
    const setParam = (param, v) => {
      if (typeof param.setTargetAtTime === 'function') param.setTargetAtTime(v, ctx.currentTime, smooth);
      else param.value = v;
    };

    const engine = {
      id, stemSig: opts.stemSig || '', nodes,
      start(outStartSec, rate, onEnded) {
        let first = true;
        for (const s of stems) {
          const src = ctx.createBufferSource();
          src.buffer = s.buffer;
          src.playbackRate.value = rate || 1;
          const g = ctx.createGain(); g.gain.value = 0;
          let trkAn = null;
          if (typeof ctx.createAnalyser === 'function') {
            try {
              trkAn = ctx.createAnalyser();
              trkAn.fftSize = 256;
              if ('smoothingTimeConstant' in trkAn) trkAn.smoothingTimeConstant = 0.72;
            } catch (e) { trkAn = null; }
          }
          src.connect(g); g.connect(bus);
          if (trkAn) { try { g.connect(trkAn); } catch (e) { trkAn = null; } }
          nodes[s.id] = { src, gain: g, analyser: trkAn, buf: trkAn ? new Float32Array(trkAn.fftSize || 256) : null };
          src.start(0, outStartSec);
          if (first && onEnded) { src.onended = () => { if (!state.stopped) onEnded(); }; first = false; }
        }
        state.started = true;
        // values given to update() BEFORE start() (the app does this) must apply to the freshly built per-track gains
        if (state.last) engine.update(state.last[0], state.last[1], state.last[2], true);
      },
      /** Applies track gains + master params right now (also used for the very first, un-smoothed values). */
      update(effTracks, mastering, appliedGainDb, immediate) {
        state.last = [effTracks, mastering, appliedGainDb];
        const gains = trackGains(effTracks);
        for (const sid of Object.keys(nodes)) {
          const target = gains[sid] != null ? gains[sid] : 0;
          if (immediate && nodes[sid].gain.gain) nodes[sid].gain.gain.value = target; else setParam(nodes[sid].gain.gain, target);
          state.targets[sid] = target;
        }
        const mp = masterParams(mastering, appliedGainDb);
        setParam(hpf.frequency, mp.hpfHz);
        setParam(makeup.gain, mp.makeupLin);
        limiter.threshold.value = mp.thresholdDb;
        if (immediate) { hpf.frequency.value = mp.hpfHz; makeup.gain.value = mp.makeupLin; }
        state.master = mp; state.updates++;
        return { gains, master: mp };
      },
      stop() {
        state.stopped = true;
        for (const sid of Object.keys(nodes)) { const n = nodes[sid]; try { n.src.onended = null; n.src.stop(); } catch (e) {} try { n.src.disconnect(); n.gain.disconnect(); if (n.analyser) n.analyser.disconnect(); } catch (e) {} }
        try { bus.disconnect(); hpf.disconnect(); makeup.disconnect(); limiter.disconnect(); analyser.disconnect(); } catch (e) {}
      },
      /** Per-track post-fader { rmsDb, peakDb } in dBFS for live mixer meters. */
      trackLevelDb(trackId) {
        const n = nodes[trackId];
        if (!n || !n.analyser || typeof n.analyser.getFloatTimeDomainData !== 'function') return { rmsDb: -140, peakDb: -140 };
        const buf = n.buf || (n.buf = new Float32Array(n.analyser.fftSize || 256));
        n.analyser.getFloatTimeDomainData(buf);
        let s = 0, pk = 0;
        for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); s += a * a; if (a > pk) pk = a; }
        const r = Math.sqrt(s / buf.length);
        return { rmsDb: r > 1e-7 ? 20 * Math.log10(r) : -140, peakDb: pk > 1e-7 ? 20 * Math.log10(pk) : -140 };
      },
      trackLevelsDb() {
        const out = {};
        for (const sid of Object.keys(nodes)) out[sid] = engine.trackLevelDb(sid);
        return out;
      },
      /** Linear RMS of the master output (what you hear) in dBFS. */
      levelDb() {
        const buf = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(buf);
        let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
        const r = Math.sqrt(s / buf.length);
        return r > 1e-7 ? 20 * Math.log10(r) : -140;
      },
      snapshot() {
        const tracks = {};
        for (const sid of Object.keys(nodes)) tracks[sid] = { target: state.targets[sid], current: nodes[sid].gain.gain.value };
        return { id, started: state.started, stopped: state.stopped, updates: state.updates, tracks, master: state.master, sources: Object.keys(nodes).length };
      }
    };
    return engine;
  }

  /**
   * v6.3: STREAMING live engine. Instead of rendering every track's full-length stem before playback (seconds of
   * main-thread work for a long episode, repeated after every razor cut, and impossible above ~1.6 GB of audio),
   * the stems are rendered a few seconds at a time just ahead of the playhead by opts.render(f0, f1) -> [{id, buffer}]
   * and scheduled sample-exactly back-to-back. Track gains / mute / solo / master stay persistent GainNodes, so every
   * mixer change is heard within one 8 ms smoothing step, and a structural edit only has to re-render ~1 s to reseat.
   * opts: { trackIds, sampleRate, totalFrames, render, stemSig, firstSec, chunkSec, leadSec }
   */
  function createStreaming(ctx, opts) {
    opts = opts || {};
    const id = (create._n = (create._n || 0) + 1);
    const sr = opts.sampleRate || 48000;
    const totalFrames = Math.max(0, Math.round(opts.totalFrames || 0));
    const firstFrames = Math.max(256, Math.round((opts.firstSec || 1.0) * sr));
    const chunkFrames = Math.max(256, Math.round((opts.chunkSec || 3.0) * sr));
    const leadFrames = Math.round((opts.leadSec || 4.0) * sr);
    const bus = ctx.createGain();
    const hpf = ctx.createBiquadFilter(); hpf.type = 'highpass'; hpf.Q.value = 0.7071;
    const makeup = ctx.createGain();
    const limiter = ctx.createDynamicsCompressor();
    limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.08;
    const analyser = ctx.createAnalyser(); analyser.fftSize = 2048;
    bus.connect(hpf); hpf.connect(makeup); makeup.connect(limiter); limiter.connect(analyser); analyser.connect(ctx.destination);
    const nodes = {};
    for (const tid of (opts.trackIds || [])) {
      const g = ctx.createGain(); g.gain.value = 0;
      let an = null;
      if (typeof ctx.createAnalyser === 'function') {
        try { an = ctx.createAnalyser(); an.fftSize = 256; if ('smoothingTimeConstant' in an) an.smoothingTimeConstant = 0.72; } catch (e) { an = null; }
      }
      g.connect(bus);
      if (an) { try { g.connect(an); } catch (e) { an = null; } }
      nodes[tid] = { gain: g, analyser: an, buf: an ? new Float32Array(an.fftSize || 256) : null, sources: [] };
    }
    const st = { started: false, stopped: false, targets: {}, master: null, updates: 0, last: null, t0: 0, f0: 0, rate: 1, sched: 0, timer: null, chunks: 0, renderMs: 0, endTimer: null };
    const smooth = 0.008;
    const setParam = (param, v) => { if (typeof param.setTargetAtTime === 'function') param.setTargetAtTime(v, ctx.currentTime, smooth); else param.value = v; };
    const playedFrame = () => st.f0 + Math.max(0, (ctx.currentTime - st.t0)) * st.rate * sr;
    let onEndedCb = null;
    function scheduleChunk(len) {
      const a = st.sched, b = Math.min(totalFrames, a + len);
      if (b <= a) return false;
      const t = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      let items = [];
      try { items = opts.render(a, b) || []; } catch (e) { items = []; if (typeof console !== 'undefined') console.warn('live chunk render failed', e); }
      st.renderMs += ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t;
      const when = st.t0 + ((a - st.f0) / sr) / st.rate;
      for (const it of items) {
        const n = nodes[it.id];
        if (!n || !it.buffer) continue;
        const src = ctx.createBufferSource();
        src.buffer = it.buffer;
        src.playbackRate.value = st.rate;
        src.connect(n.gain);
        src.onended = () => { try { src.disconnect(); } catch (e) {} const i = n.sources.indexOf(src); if (i >= 0) n.sources.splice(i, 1); };
        try { src.start(Math.max(when, 0)); } catch (e) {}
        n.sources.push(src);
      }
      st.sched = b;
      st.chunks++;
      if (st.sched >= totalFrames && !st.endTimer) {
        const endAt = st.t0 + ((totalFrames - st.f0) / sr) / st.rate;
        const wait = Math.max(0, (endAt - ctx.currentTime) * 1000) + 30;
        st.endTimer = setTimeout(() => { if (!st.stopped && onEndedCb) onEndedCb(); }, wait);
      }
      return true;
    }
    function pump() {
      if (st.stopped) return;
      let guard = 0;
      while (st.sched < totalFrames && st.sched - playedFrame() < leadFrames && guard++ < 8) scheduleChunk(chunkFrames);
    }
    const engine = {
      id, streaming: true, stemSig: opts.stemSig || '', nodes,
      start(outStartSec, rate, onEnded) {
        onEndedCb = onEnded || null;
        st.rate = rate || 1;
        st.f0 = Math.max(0, Math.min(totalFrames, Math.round((outStartSec || 0) * sr)));
        st.sched = st.f0;
        st.t0 = ctx.currentTime + 0.035;
        st.started = true;
        if (st.last) engine.update(st.last[0], st.last[1], st.last[2], true);
        if (st.f0 >= totalFrames) { st.endTimer = setTimeout(() => { if (!st.stopped && onEndedCb) onEndedCb(); }, 30); return st.t0; }
        scheduleChunk(firstFrames);
        pump();
        st.timer = setInterval(pump, 180);
        return st.t0;
      },
      /** Audio-clock time at which output frame f0 starts playing (the app derives the playhead from it). */
      startCtxTime() { return st.t0; },
      update(effTracks, mastering, appliedGainDb, immediate) {
        st.last = [effTracks, mastering, appliedGainDb];
        const gains = trackGains(effTracks);
        for (const sid of Object.keys(nodes)) {
          const target = gains[sid] != null ? gains[sid] : 0;
          if (immediate && nodes[sid].gain.gain) nodes[sid].gain.gain.value = target; else setParam(nodes[sid].gain.gain, target);
          st.targets[sid] = target;
        }
        const mp = masterParams(mastering, appliedGainDb);
        setParam(hpf.frequency, mp.hpfHz);
        setParam(makeup.gain, mp.makeupLin);
        limiter.threshold.value = mp.thresholdDb;
        if (immediate) { hpf.frequency.value = mp.hpfHz; makeup.gain.value = mp.makeupLin; }
        st.master = mp; st.updates++;
        return { gains, master: mp };
      },
      stop() {
        st.stopped = true;
        if (st.timer) clearInterval(st.timer);
        if (st.endTimer) clearTimeout(st.endTimer);
        for (const sid of Object.keys(nodes)) {
          const n = nodes[sid];
          for (const s of n.sources) { try { s.onended = null; s.stop(); } catch (e) {} try { s.disconnect(); } catch (e) {} }
          n.sources.length = 0;
          try { n.gain.disconnect(); if (n.analyser) n.analyser.disconnect(); } catch (e) {}
        }
        try { bus.disconnect(); hpf.disconnect(); makeup.disconnect(); limiter.disconnect(); analyser.disconnect(); } catch (e) {}
      },
      trackLevelDb(trackId) {
        const n = nodes[trackId];
        if (!n || !n.analyser || typeof n.analyser.getFloatTimeDomainData !== 'function') return { rmsDb: -140, peakDb: -140 };
        const buf = n.buf || (n.buf = new Float32Array(n.analyser.fftSize || 256));
        n.analyser.getFloatTimeDomainData(buf);
        let s = 0, pk = 0;
        for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); s += a * a; if (a > pk) pk = a; }
        const r = Math.sqrt(s / buf.length);
        return { rmsDb: r > 1e-7 ? 20 * Math.log10(r) : -140, peakDb: pk > 1e-7 ? 20 * Math.log10(pk) : -140 };
      },
      trackLevelsDb() { const out = {}; for (const sid of Object.keys(nodes)) out[sid] = engine.trackLevelDb(sid); return out; },
      levelDb() {
        const buf = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(buf);
        let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
        const r = Math.sqrt(s / buf.length);
        return r > 1e-7 ? 20 * Math.log10(r) : -140;
      },
      snapshot() {
        const tracks = {};
        for (const sid of Object.keys(nodes)) tracks[sid] = { target: st.targets[sid], current: nodes[sid].gain.gain.value };
        return { id, streaming: true, started: st.started, stopped: st.stopped, updates: st.updates, tracks, master: st.master, sources: Object.keys(nodes).length,
          chunks: st.chunks, scheduledSec: (st.sched - st.f0) / sr, renderMs: Math.round(st.renderMs * 10) / 10 };
      },
      _pump: pump
    };
    return engine;
  }

  return { create, createStreaming, trackGains, masterParams, stemSignature, dbToLin };
});
