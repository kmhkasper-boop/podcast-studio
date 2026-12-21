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

  return { create, trackGains, masterParams, stemSignature, dbToLin };
});
