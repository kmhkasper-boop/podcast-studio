/* Podcast Studio v4.6 — Core Audio, PolyWAV, Clean Limiter, Multicam Sync & Auto-Switch Engine
 * Pure JS, zero dependencies. Works in browser (window.PodcastLib) and Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastLib = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEMA_VERSION = 'podcast-studio-v4';
  const SUPPORTED_SCHEMAS = ['podcast-studio-v1', 'podcast-studio-v2', 'podcast-studio-v3', 'podcast-studio-v4', 'podcast-studio-v5'];
  const TRACK_COLORS = ['#ffb84d', '#6aa8ff', '#4fd18b', '#b67cff', '#ff7b9c', '#5ce1e6', '#ff9f68', '#a3e635', '#f472b6', '#94a3b8'];
  const CAM_COLORS = ['#ff6b6b', '#6aa8ff', '#4fd18b', '#ffb84d', '#b67cff'];

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function dbToLin(db) { return db <= -120 ? 0 : Math.pow(10, db / 20); }
  function linToDb(lin) { return lin <= 1e-6 ? -120 : 20 * Math.log10(lin); }
  function uid(prefix) { return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 9); }

  function fmtTime(sec, showTenths) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const t = Math.floor((sec - Math.floor(sec)) * 10);
    const pad = n => String(n).padStart(2, '0');
    const base = h > 0 ? (h + ':' + pad(m) + ':' + pad(s)) : (pad(m) + ':' + pad(s));
    return showTenths ? (base + '.' + t) : base;
  }

  // =========================================================================
  // 1. Pure-JS RIFF WAV & RF64 PolyWAV Parser (1–32 ch, 8/16/24/32 PCM & Float)
  // =========================================================================
  function readAscii(dv, off, len) {
    let s = '';
    for (let i = 0; i < len && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
    return s;
  }

  function readUint64LE(dv, off) {
    const lo = dv.getUint32(off, true);
    const hi = dv.getUint32(off + 4, true);
    return hi * 4294967296 + lo;
  }

  function parseWav(arrayBuffer) {
    if (!(arrayBuffer instanceof ArrayBuffer) && ArrayBuffer.isView(arrayBuffer)) {
      arrayBuffer = arrayBuffer.buffer.slice(arrayBuffer.byteOffset, arrayBuffer.byteOffset + arrayBuffer.byteLength);
    }
    const dv = new DataView(arrayBuffer);
    if (dv.byteLength < 44) throw new Error('File too small to be a valid WAV.');
    const riffTag = readAscii(dv, 0, 4);
    const isRF64 = riffTag === 'RF64';
    if (riffTag !== 'RIFF' && !isRF64) throw new Error('Not a RIFF/RF64 WAV file (got "' + riffTag + '").');
    const waveTag = readAscii(dv, 8, 4);
    if (waveTag !== 'WAVE') throw new Error('Not a WAVE file (got "' + waveTag + '").');

    let ds64DataSize = 0;
    let audioFormat = 0, numChannels = 0, sampleRate = 0, bitsPerSample = 0, blockAlign = 0, validBits = 0;
    let dataOffset = -1, dataSize = 0;
    let pos = 12;

    while (pos + 8 <= dv.byteLength) {
      const id = readAscii(dv, pos, 4);
      const size = dv.getUint32(pos + 4, true);
      const chunkStart = pos + 8;

      if (id === 'ds64' && chunkStart + 24 <= dv.byteLength) {
        ds64DataSize = readUint64LE(dv, chunkStart + 8);
      } else if (id === 'fmt ' && chunkStart + 16 <= dv.byteLength) {
        audioFormat = dv.getUint16(chunkStart, true);
        numChannels = dv.getUint16(chunkStart + 2, true);
        sampleRate = dv.getUint32(chunkStart + 4, true);
        blockAlign = dv.getUint16(chunkStart + 12, true);
        bitsPerSample = dv.getUint16(chunkStart + 14, true);
        validBits = bitsPerSample;
        if (audioFormat === 0xFFFE && size >= 40 && chunkStart + 40 <= dv.byteLength) {
          validBits = dv.getUint16(chunkStart + 18, true) || bitsPerSample;
          audioFormat = dv.getUint16(chunkStart + 24, true);
        }
      } else if (id === 'data') {
        dataOffset = chunkStart;
        dataSize = (size === 0xFFFFFFFF && ds64DataSize > 0) ? ds64DataSize : size;
        if (dataOffset + dataSize > dv.byteLength) dataSize = dv.byteLength - dataOffset;
        break;
      }

      const advance = (size === 0xFFFFFFFF && id === 'data' && ds64DataSize > 0) ? ds64DataSize : size;
      pos = chunkStart + advance + (advance % 2);
      if (pos <= chunkStart - 8) break;
    }

    if (numChannels < 1 || numChannels > 32) throw new Error('Unsupported WAV channel count: ' + numChannels);
    if (sampleRate < 8000 || sampleRate > 384000) throw new Error('Unsupported WAV sample rate: ' + sampleRate);
    if (dataOffset < 0) throw new Error('WAV file has no data chunk.');
    if (audioFormat !== 1 && audioFormat !== 3) throw new Error('Unsupported WAV format code: ' + audioFormat + ' (need PCM or IEEE Float).');

    const bytesPerSample = Math.ceil(bitsPerSample / 8);
    const frameBytes = blockAlign || (numChannels * bytesPerSample);
    const totalFrames = Math.floor(dataSize / frameBytes);
    const channels = [];
    for (let c = 0; c < numChannels; c++) channels.push(new Float32Array(totalFrames));

    const u8 = new Uint8Array(arrayBuffer, dataOffset, totalFrames * frameBytes);

    if (audioFormat === 1 && bitsPerSample === 16) {
      const scale = 1 / 32768;
      let p = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          let v = u8[p] | (u8[p + 1] << 8);
          if (v >= 0x8000) v -= 0x10000;
          channels[c][i] = v * scale;
          p += 2;
        }
      }
    } else if (audioFormat === 1 && bitsPerSample === 24) {
      const scale = 1 / 8388608;
      let p = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          let v = u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16);
          if (v >= 0x800000) v -= 0x1000000;
          channels[c][i] = v * scale;
          p += 3;
        }
      }
    } else if (audioFormat === 1 && bitsPerSample === 32) {
      const scale = 1 / 2147483648;
      let p = dataOffset;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          channels[c][i] = dv.getInt32(p, true) * scale;
          p += 4;
        }
      }
    } else if (audioFormat === 1 && bitsPerSample === 8) {
      let p = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) channels[c][i] = (u8[p++] - 128) / 128;
      }
    } else if (audioFormat === 3 && bitsPerSample === 32) {
      let p = dataOffset;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          channels[c][i] = dv.getFloat32(p, true);
          p += 4;
        }
      }
    } else if (audioFormat === 3 && bitsPerSample === 64) {
      let p = dataOffset;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          channels[c][i] = dv.getFloat64(p, true);
          p += 8;
        }
      }
    } else {
      throw new Error('Unsupported WAV bit depth: ' + bitsPerSample + ' (format ' + audioFormat + ')');
    }

    return {
      sampleRate,
      numChannels,
      bitsPerSample: validBits || bitsPerSample,
      audioFormat,
      totalFrames,
      duration: totalFrames / sampleRate,
      channels,
      isRF64
    };
  }

  function encodePolyWav(channels, sampleRate, bitsPerSample) {
    bitsPerSample = bitsPerSample || 16;
    const numChannels = channels.length;
    const totalFrames = channels[0] ? channels[0].length : 0;
    const isFloat = bitsPerSample === 32;
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = totalFrames * blockAlign;
    const buf = new ArrayBuffer(44 + dataSize);
    const dv = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };

    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, isFloat ? 3 : 1, true);
    dv.setUint16(22, numChannels, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * blockAlign, true);
    dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, bitsPerSample, true);
    writeStr(36, 'data');
    dv.setUint32(40, dataSize, true);

    const u8 = new Uint8Array(buf, 44);
    let p = 0;
    if (bitsPerSample === 16) {
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          const s = clamp(channels[c][i], -1, 1);
          const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
          u8[p++] = v & 0xFF;
          u8[p++] = (v >> 8) & 0xFF;
        }
      }
    } else if (bitsPerSample === 24) {
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          const s = clamp(channels[c][i], -1, 1);
          const v = s < 0 ? Math.round(s * 8388608) : Math.round(s * 8388607);
          u8[p++] = v & 0xFF;
          u8[p++] = (v >> 8) & 0xFF;
          u8[p++] = (v >> 16) & 0xFF;
        }
      }
    } else if (bitsPerSample === 32) {
      let off = 44;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          dv.setFloat32(off, channels[c][i], true);
          off += 4;
        }
      }
    } else {
      throw new Error('Unsupported encode bit depth: ' + bitsPerSample);
    }
    return buf;
  }

  function encodeWav(left, right, sampleRate, bitDepth) {
    return encodePolyWav(right ? [left, right] : [left, left], sampleRate, bitDepth || 16);
  }

  // =========================================================================
  // 2. RØDECaster Pro II Layout Detection, Dual-Mono Collapse & Silent Hiding
  // =========================================================================
  function computeRmsAndPeakDb(samples) {
    if (!samples || samples.length === 0) return { rmsDb: -120, peakDb: -120 };
    const step = samples.length > 480000 ? 4 : 1;
    let sumSq = 0, peak = 0, count = 0;
    for (let i = 0; i < samples.length; i += step) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
      sumSq += a * a;
      count++;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    return { rmsDb: linToDb(rms), peakDb: linToDb(peak) };
  }

  function isDualMonoPair(left, right) {
    if (!left || !right || left.length !== right.length) return false;
    const len = left.length;
    const step = Math.max(1, Math.floor(len / 4096));
    let maxDiff = 0;
    for (let i = 0; i < len; i += step) {
      const d = Math.abs(left[i] - right[i]);
      if (d > maxDiff) maxDiff = d;
      if (maxDiff > 1e-4) return false;
    }
    return true;
  }

  function analyzeTracks(wavData, opts) {
    opts = opts || {};
    const silenceThresholdDb = opts.silenceThresholdDb != null ? opts.silenceThresholdDb : -70;
    const n = wavData.numChannels;
    const chs = wavData.channels;
    let layoutName = n <= 2 ? (n === 1 ? 'Mono Audio' : 'Stereo Audio') : (n + '-Channel PolyWAV');
    const defs = [];

    if (n === 14 || n === 16) {
      layoutName = 'RØDECaster Pro II (' + n + '-ch PolyWAV)';
      defs.push({ name: 'Main Mix', indices: [0, 1], isMainMix: true });
      defs.push({ name: 'Mic 1', indices: [2] });
      defs.push({ name: 'Mic 2', indices: [3] });
      defs.push({ name: 'Mic 3', indices: [4] });
      defs.push({ name: 'Mic 4', indices: [5] });
      defs.push({ name: 'Bluetooth', indices: [6, 7] });
      defs.push({ name: 'SMART Pads', indices: [8, 9] });
      defs.push({ name: 'USB 1', indices: [10, 11] });
      defs.push({ name: 'USB Chat', indices: [12, 13] });
      if (n === 16) defs.push({ name: 'USB 2', indices: [14, 15] });
    } else if (n === 20) {
      layoutName = 'RØDECaster Pro II (20-ch fw 1.7.3+ PolyWAV)';
      defs.push({ name: 'Main Mix', indices: [0, 1], isMainMix: true });
      for (let f = 1; f <= 9; f++) {
        defs.push({ name: 'Fader ' + f, indices: [f * 2, f * 2 + 1], allowDualMonoCollapse: true });
      }
    } else if (n === 1) {
      defs.push({ name: opts.defaultName || 'Main Audio', indices: [0] });
    } else if (n === 2) {
      defs.push({ name: opts.defaultName || 'Main Audio', indices: [0, 1] });
    } else {
      for (let c = 0; c < n; c++) defs.push({ name: 'Channel ' + (c + 1), indices: [c] });
    }

    const tracks = [];
    const buffers = {};
    let colorIdx = 0;

    for (let i = 0; i < defs.length; i++) {
      const d = defs[i];
      let chArrays = d.indices.map(idx => chs[idx]);
      let collapsedDualMono = false;
      if (d.allowDualMonoCollapse && chArrays.length === 2 && isDualMonoPair(chArrays[0], chArrays[1])) {
        chArrays = [chArrays[0]];
        collapsedDualMono = true;
      }
      let rmsDb = -120, peakDb = -120;
      for (const arr of chArrays) {
        const m = computeRmsAndPeakDb(arr);
        if (m.rmsDb > rmsDb) rmsDb = m.rmsDb;
        if (m.peakDb > peakDb) peakDb = m.peakDb;
      }
      const isSilent = rmsDb < silenceThresholdDb;
      const id = 'trk_' + (i + 1);
      const color = d.isMainMix ? '#94a3b8' : TRACK_COLORS[colorIdx++ % TRACK_COLORS.length];
      tracks.push({
        id,
        name: d.name,
        channelCount: chArrays.length,
        collapsedDualMono,
        isMainMix: !!d.isMainMix,
        sourceChannel1Based: (d.indices && d.indices.length) ? (d.indices[0] + 1) : (tracks.length + 1),
        isSilent,
        hidden: isSilent,
        muted: false,
        solo: false,
        gainDb: 0,
        autoLevel: false, // v2.0: transparent by default; user can opt-in per-track Auto-Level
        rmsDb: Math.round(rmsDb * 10) / 10,
        peakDb: Math.round(peakDb * 10) / 10,
        color,
        regions: []
      });
      buffers[id] = chArrays;
    }

    const hasActiveNonMain = tracks.some(t => !t.isMainMix && !t.isSilent);
    for (const t of tracks) {
      if (t.isMainMix && hasActiveNonMain) t.muted = true;
    }
    if (tracks.length > 0 && tracks.every(t => t.hidden)) {
      tracks[0].hidden = false;
    }

    return {
      layoutName,
      isMultitrack: tracks.length > 1,
      hasMainMix: tracks.some(t => t.isMainMix),
      activeCount: tracks.filter(t => !t.isSilent && !t.isMainMix).length || tracks.filter(t => !t.isSilent).length,
      hiddenCount: tracks.filter(t => t.hidden).length,
      tracks,
      buffers
    };
  }

  // =========================================================================
  // 3. Non-Destructive Ripple Cuts & Timeline Mapping
  // =========================================================================
  function normalizeCuts(cuts, totalDuration) {
    if (!Array.isArray(cuts) || cuts.length === 0) return [];
    const cleaned = cuts
      .map(c => ({
        id: c.id || uid('cut'),
        start: clamp(Number(c.start) || 0, 0, totalDuration),
        end: clamp(Number(c.end) || 0, 0, totalDuration)
      }))
      .filter(c => c.end - c.start >= 0.02)
      .sort((a, b) => a.start - b.start);

    const merged = [];
    for (const c of cleaned) {
      const prev = merged[merged.length - 1];
      if (prev && c.start <= prev.end + 0.005) {
        prev.end = Math.max(prev.end, c.end);
      } else {
        merged.push(c);
      }
    }
    return merged;
  }

  function computeKeptSegments(totalDuration, cuts) {
    const norm = normalizeCuts(cuts, totalDuration);
    const segments = [];
    let srcCursor = 0;
    let outCursor = 0;

    for (const c of norm) {
      if (c.start > srcCursor + 0.001) {
        const dur = c.start - srcCursor;
        segments.push({ sourceStart: srcCursor, sourceEnd: c.start, outStart: outCursor, outEnd: outCursor + dur, duration: dur });
        outCursor += dur;
      }
      srcCursor = Math.max(srcCursor, c.end);
    }
    if (totalDuration > srcCursor + 0.001) {
      const dur = totalDuration - srcCursor;
      segments.push({ sourceStart: srcCursor, sourceEnd: totalDuration, outStart: outCursor, outEnd: outCursor + dur, duration: dur });
      outCursor += dur;
    }
    return { segments, outputDuration: outCursor, cutDuration: Math.max(0, totalDuration - outCursor), cuts: norm };
  }

  function mapOutputToSource(outTime, segments) {
    if (!segments || segments.length === 0) return 0;
    if (outTime <= 0) return segments[0].sourceStart;
    for (const s of segments) {
      if (outTime <= s.outEnd + 1e-6) return s.sourceStart + clamp(outTime - s.outStart, 0, s.duration);
    }
    return segments[segments.length - 1].sourceEnd;
  }

  function mapSourceToOutput(srcTime, segments) {
    if (!segments || segments.length === 0) return 0;
    for (const s of segments) {
      if (srcTime < s.sourceStart) return s.outStart;
      if (srcTime <= s.sourceEnd) return s.outStart + (srcTime - s.sourceStart);
    }
    return segments[segments.length - 1].outEnd;
  }

  // =========================================================================
  // 4. Non-Destructive Multitrack Mix Renderer (Peak-Safe Auto-Level + Crossfades)
  // =========================================================================
  function computeActiveSpeechMetrics(chArrays, segments, regions, sampleRate) {
    let sumSq = 0, count = 0, peak = 0;
    const blockLen = Math.max(1, Math.round(sampleRate * 0.05));
    const floorLin = dbToLin(-55);
    const mono = chArrays[0];
    const ch2 = chArrays[1] || null;

    for (const seg of segments) {
      const s0 = Math.floor(seg.sourceStart * sampleRate);
      const s1 = Math.min(mono.length, Math.floor(seg.sourceEnd * sampleRate));
      for (let pos = s0; pos + blockLen <= s1; pos += blockLen) {
        const tMid = (pos + blockLen * 0.5) / sampleRate;
        let inMute = false;
        if (regions) {
          for (const r of regions) {
            if (tMid >= r.start && tMid <= r.end && (r.depthDb || -60) <= -30) { inMute = true; break; }
          }
        }
        if (inMute) continue;
        let bSq = 0;
        for (let i = 0; i < blockLen; i += 2) {
          const v = ch2 ? 0.5 * (mono[pos + i] + ch2[pos + i]) : mono[pos + i];
          const a = Math.abs(v);
          if (a > peak) peak = a;
          bSq += v * v;
        }
        const bRms = Math.sqrt(bSq / (blockLen / 2));
        if (bRms > floorLin) {
          sumSq += bRms * bRms;
          count++;
        }
      }
    }
    return {
      rmsDb: count === 0 ? -120 : linToDb(Math.sqrt(sumSq / count)),
      peakDb: linToDb(peak)
    };
  }

  function regionGainAtSample(sampleIdx, sampleRate, regions) {
    if (!regions || regions.length === 0) return 1.0;
    const fadeSec = 0.025;
    const t = sampleIdx / sampleRate;
    let g = 1.0;
    for (let i = 0; i < regions.length; i++) {
      const r = regions[i];
      if (t <= r.start - fadeSec || t >= r.end + fadeSec) continue;
      const target = dbToLin(r.depthDb != null ? r.depthDb : -60);
      let cur;
      if (t >= r.start && t <= r.end) cur = target;
      else if (t < r.start) {
        const frac = clamp((r.start - t) / fadeSec, 0, 1);
        cur = target + (1 - target) * (0.5 - 0.5 * Math.cos(Math.PI * frac));
      } else {
        const frac = clamp((t - r.end) / fadeSec, 0, 1);
        cur = target + (1 - target) * (0.5 - 0.5 * Math.cos(Math.PI * frac));
      }
      if (cur < g) g = cur;
    }
    return g;
  }

  function renderMix(tracks, buffersByTrackId, state) {
    const sampleRate = state.sampleRate || 48000;
    const totalDuration = state.duration || 0;
    const { segments, outputDuration } = computeKeptSegments(totalDuration, state.cuts || []);
    const outFrames = Math.max(0, Math.round(outputDuration * sampleRate));
    // v6.3: optional output window [f0, f1) in output frames (live streaming playback renders a few seconds at a time).
    // Every sample is computed exactly as in the full render, so a window equals the same slice of the full mix.
    const hasRange = Array.isArray(state.outRange);
    const rf0 = hasRange ? Math.max(0, Math.min(outFrames, Math.floor(state.outRange[0]))) : 0;
    const rf1 = hasRange ? Math.max(rf0, Math.min(outFrames, Math.floor(state.outRange[1]))) : outFrames;
    const left = new Float32Array(rf1 - rf0);
    const right = new Float32Array(rf1 - rf0);

    if (outFrames === 0 || rf1 <= rf0 || !tracks || tracks.length === 0) {
      return { left, right, sampleRate, duration: hasRange ? (rf1 - rf0) / sampleRate : 0, segments, outFrames, range: [rf0, rf1] };
    }

    const anySolo = tracks.some(t => !t.hidden && t.solo);
    const activeTracks = tracks.filter(t => {
      if (t.hidden) return false;
      if (anySolo) return !!t.solo;
      return !t.muted;
    });

    const xfadeSamples = Math.min(Math.round(sampleRate * 0.010), 1024);
    const autoLevelTargetRmsDb = -20.0;

    for (const trk of activeTracks) {
      const chs = buffersByTrackId[trk.id];
      if (!chs || chs.length === 0) continue;
      const srcL = chs[0];
      const srcR = chs.length > 1 ? chs[1] : chs[0];

      // Peak-safe gentle per-track Auto-Level (capped at +10 dB and never pushes track peak above -1.5 dBFS)
      let autoGainDb = 0;
      if (trk.autoLevel) {
        const agc = state.autoGainCache;
        const m = (agc && agc.has(trk.id)) ? agc.get(trk.id) : computeActiveSpeechMetrics(chs, segments, trk.regions, sampleRate);
        if (agc && !agc.has(trk.id)) agc.set(trk.id, m);
        if (m.rmsDb > -60) {
          const desired = clamp(autoLevelTargetRmsDb - m.rmsDb, -10, 10);
          const peakSafeMax = m.peakDb > -110 ? (-1.5 - m.peakDb) : 10;
          autoGainDb = Math.min(desired, peakSafeMax);
        }
      }
      const baseGain = dbToLin((trk.gainDb || 0) + autoGainDb);
      const regions = (trk.regions && trk.regions.length) ? trk.regions : null;
      const hasCustomClips = Array.isArray(trk.clips) && trk.clips.length > 0;

      let outPos = 0;
      for (let sIdx = 0; sIdx < segments.length; sIdx++) {
        const seg = segments[sIdx];
        const segFrames = Math.min(outFrames - outPos, Math.round(seg.duration * sampleRate));
        if (segFrames <= 0) continue;
        if (outPos + segFrames <= rf0 || outPos >= rf1) { outPos += segFrames; continue; }
        const wLo = Math.max(0, rf0 - outPos), wHi = Math.min(segFrames, rf1 - outPos), wo = outPos - rf0;

        const fadeInLen = sIdx > 0 ? Math.min(xfadeSamples, Math.floor(segFrames / 2)) : 0;
        const fadeOutLen = sIdx < segments.length - 1 ? Math.min(xfadeSamples, Math.floor(segFrames / 2)) : 0;

        if (!hasCustomClips) {
          const s0 = Math.floor(seg.sourceStart * sampleRate);
          const availFrames = Math.min(segFrames, srcL.length - s0);
          const iEnd = Math.min(availFrames, wHi);
          for (let i = wLo; i < iEnd; i++) {
            const si = s0 + i;
            let g = baseGain;
            if (regions) g *= regionGainAtSample(si, sampleRate, regions);
            if (fadeInLen > 0 && i < fadeInLen) g *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeInLen);
            else if (fadeOutLen > 0 && i >= availFrames - fadeOutLen) {
              const rem = availFrames - 1 - i;
              g *= 0.5 - 0.5 * Math.cos((Math.PI * rem) / fadeOutLen);
            }
            left[wo + i] += srcL[si] * g;
            right[wo + i] += srcR[si] * g;
          }
        } else {
          // Pro NLE clip rendering with per-clip slip/trim/gain/fadeIn/fadeOut
          for (const clip of trk.clips) {
            const cStart = Number(clip.start) || 0;
            const cDur = Math.max(0, Number(clip.duration) || 0);
            const cEnd = cStart + cDur;
            const ov0 = Math.max(seg.sourceStart, cStart);
            const ov1 = Math.min(seg.sourceEnd, cEnd);
            if (ov1 <= ov0 + 1e-4) continue;
            const clipGain = baseGain * dbToLin(Number(clip.gainDb) || 0);
            const cFadeIn = Math.max(0, Math.min(Number(clip.fadeIn) || 0, cDur * 0.5));
            const cFadeOut = Math.max(0, Math.min(Number(clip.fadeOut) || 0, cDur * 0.5));
            const i0 = Math.max(wLo, Math.floor((ov0 - seg.sourceStart) * sampleRate));
            const i1 = Math.min(wHi, Math.ceil((ov1 - seg.sourceStart) * sampleRate));
            const srcBase = (Number(clip.srcStart) || 0) - cStart;
            for (let i = i0; i < i1; i++) {
              const tlTime = seg.sourceStart + i / sampleRate;
              const si = Math.floor((tlTime + srcBase) * sampleRate);
              if (si < 0 || si >= srcL.length) continue;
              let g = clipGain;
              if (regions) g *= regionGainAtSample(Math.floor(tlTime * sampleRate), sampleRate, regions);
              const rel = tlTime - cStart;
              if (cFadeIn > 1e-4 && rel < cFadeIn) g *= 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, rel)) / cFadeIn);
              if (cFadeOut > 1e-4 && (cDur - rel) < cFadeOut) g *= 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, cDur - rel)) / cFadeOut);
              if (fadeInLen > 0 && i < fadeInLen) g *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeInLen);
              else if (fadeOutLen > 0 && i >= segFrames - fadeOutLen) {
                const rem = segFrames - 1 - i;
                g *= 0.5 - 0.5 * Math.cos((Math.PI * rem) / fadeOutLen);
              }
              left[wo + i] += srcL[si] * g;
              right[wo + i] += srcR[si] * g;
            }
          }
        }
        outPos += segFrames;
      }
    }

    return { left, right, sampleRate, duration: hasRange ? (rf1 - rf0) / sampleRate : outFrames / sampleRate, segments, outFrames, range: [rf0, rf1] };
  }

  // =========================================================================
  // 5. Transparent Lookahead Brickwall True-Peak Limiter & EBU R128 Metering
  // =========================================================================
  function getKWeightingCoeffs(sampleRate) {
    if (Math.abs(sampleRate - 48000) < 1) {
      return {
        s1: { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: 0.73248077421585 },
        s2: { b0: 1.0, b1: -2.0, b2: 1.0, a1: -1.99004745483398, a2: 0.99007225036621 }
      };
    }
    const db = 3.999843853973347, f0 = 1681.974450955533, Q = 0.7071752369554196;
    const K = Math.tan(Math.PI * f0 / sampleRate);
    const Vh = Math.pow(10, db / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K;
    const s1 = {
      b0: (Vh + Vb * K / Q + K * K) / a0,
      b1: 2 * (K * K - Vh) / a0,
      b2: (Vh - Vb * K / Q + K * K) / a0,
      a1: 2 * (K * K - 1) / a0,
      a2: (1 - K / Q + K * K) / a0
    };
    const f0Hp = 38.13547087602444, QHp = 0.5003270373238773;
    const KHp = Math.tan(Math.PI * f0Hp / sampleRate);
    const a0Hp = 1 + KHp / QHp + KHp * KHp;
    const s2 = {
      b0: 1.0, b1: -2.0, b2: 1.0,
      a1: 2 * (KHp * KHp - 1) / a0Hp,
      a2: (1 - KHp / QHp + KHp * KHp) / a0Hp
    };
    return { s1, s2 };
  }

  function applyBiquad(input, c, out) {
    const len = input.length;
    const dst = out || new Float32Array(len);
    const b0 = c.b0, b1 = c.b1, b2 = c.b2, a1 = c.a1, a2 = c.a2;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < len; i++) {
      const x = input[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x;
      y2 = y1; y1 = y;
      dst[i] = y;
    }
    return dst;
  }

  function measureLufs(left, right, sampleRate) {
    const len = left.length;
    if (len === 0) return { integratedLufs: -120, samplePeakDb: -120, truePeakDb: -120 };
    const chR = right || left;
    const { s1, s2 } = getKWeightingCoeffs(sampleRate);

    const kL = applyBiquad(applyBiquad(left, s1), s2);
    const kR = right ? applyBiquad(applyBiquad(chR, s1), s2) : kL;

    let samplePeak = 0, truePeak = 0;
    const checkPeak = (arr) => {
      for (let i = 0; i < len; i++) {
        const a = Math.abs(arr[i]);
        if (a > samplePeak) samplePeak = a;
        if (a > truePeak) truePeak = a;
        if (a > 0.2 && i > 0 && i < len - 2) {
          const y0 = arr[i - 1], y1 = arr[i], y2 = arr[i + 1], y3 = arr[i + 2];
          const mid = Math.abs((-y0 + 9 * y1 + 9 * y2 - y3) * 0.0625);
          if (mid > truePeak) truePeak = mid;
        }
      }
    };
    checkPeak(left);
    if (right && right !== left) checkPeak(right);

    const blockLen = Math.max(1, Math.round(sampleRate * 0.4));
    const hopLen = Math.max(1, Math.round(sampleRate * 0.1));
    const blockEnergies = [];

    if (len < blockLen) {
      let eL = 0, eR = 0;
      for (let i = 0; i < len; i++) { eL += kL[i] * kL[i]; eR += kR[i] * kR[i]; }
      const z = (eL + eR) / len;
      if (z > 0) blockEnergies.push(z);
    } else {
      const pref = new Float64Array(len + 1);
      for (let i = 0; i < len; i++) pref[i + 1] = pref[i] + kL[i] * kL[i] + kR[i] * kR[i];
      for (let start = 0; start + blockLen <= len; start += hopLen) {
        blockEnergies.push((pref[start + blockLen] - pref[start]) / blockLen);
      }
    }

    const absThreshZ = Math.pow(10, (-70 + 0.691) / 10);
    const absBlocks = blockEnergies.filter(z => z > absThreshZ);
    if (absBlocks.length === 0) {
      return { integratedLufs: -120, samplePeakDb: linToDb(samplePeak), truePeakDb: linToDb(truePeak) };
    }

    let sumAbs = 0;
    for (let i = 0; i < absBlocks.length; i++) sumAbs += absBlocks[i];
    const meanAbs = sumAbs / absBlocks.length;
    const relThreshZ = meanAbs * Math.pow(10, -10 / 10);

    let sumRel = 0, cntRel = 0;
    for (let i = 0; i < absBlocks.length; i++) {
      if (absBlocks[i] > relThreshZ) { sumRel += absBlocks[i]; cntRel++; }
    }
    const meanFinal = cntRel > 0 ? (sumRel / cntRel) : meanAbs;
    const integratedLufs = -0.691 + 10 * Math.log10(Math.max(1e-12, meanFinal));

    return {
      integratedLufs: Math.round(integratedLufs * 100) / 100,
      samplePeakDb: Math.round(linToDb(samplePeak) * 100) / 100,
      truePeakDb: Math.round(linToDb(truePeak) * 100) / 100
    };
  }

  function makeHighPass80Coeffs(sampleRate) {
    const f0 = 80, Q = 0.70710678;
    const w0 = 2 * Math.PI * f0 / sampleRate;
    const cosW = Math.cos(w0), sinW = Math.sin(w0);
    const alpha = sinW / (2 * Q);
    const a0 = 1 + alpha;
    return {
      b0: ((1 + cosW) / 2) / a0,
      b1: (-(1 + cosW)) / a0,
      b2: ((1 + cosW) / 2) / a0,
      a1: (-2 * cosW) / a0,
      a2: (1 - alpha) / a0
    };
  }

  /**
   * Transparent Lookahead Brickwall True-Peak Limiter (v2.0):
   * - Uses true-peak estimation (cubic midpoint check) + 8 ms lookahead window.
   * - Computes a smooth, click-free gain envelope:
   *     1. Sliding-window max peak over [i, i + lookahead] gives raw needed gain g_raw[i].
   *     2. Backward-pass attack smoothing ensures gain ramps smoothly DOWN over 5 ms BEFORE
   *        each transient arrives (zero 1-sample steps, zero hard clipping!).
   *     3. Forward-pass smooth exponential release (150 ms) glides gain naturally back to 1.0.
   * - Leaves signals below the ceiling 100% untouched (bit-transparent!).
   */
  function applyCleanLimiter(left, right, sampleRate, ceilingDb) {
    const len = left.length;
    if (len === 0) return { maxGainReductionDb: 0 };
    const ceiling = dbToLin(ceilingDb != null ? ceilingDb : -1.0) * 0.992; // tiny inter-sample margin
    const lookahead = Math.max(8, Math.round(sampleRate * 0.008)); // 8 ms lookahead
    const attackSamples = Math.max(4, Math.round(sampleRate * 0.005)); // 5 ms smooth attack ramp
    const relCoeff = Math.exp(-1 / (sampleRate * 0.150)); // 150 ms natural release

    // 1. Estimate per-sample true peak (max of L, R, and midpoint cubic interpolation)
    const peaks = new Float32Array(len);
    let anyOver = false;
    for (let i = 0; i < len; i++) {
      let p = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      if (p > ceiling * 0.85 && i > 0 && i < len - 2) {
        const mL = Math.abs((-left[i - 1] + 9 * left[i] + 9 * left[i + 1] - left[i + 2]) * 0.0625);
        const mR = Math.abs((-right[i - 1] + 9 * right[i] + 9 * right[i + 1] - right[i + 2]) * 0.0625);
        if (mL > p) p = mL;
        if (mR > p) p = mR;
      }
      peaks[i] = p;
      if (p > ceiling) anyOver = true;
    }

    // Fast path: if audio never exceeds ceiling, leave it 100% untouched!
    if (!anyOver) return { maxGainReductionDb: 0 };

    // 2. Compute raw needed gain at every sample using O(N) monotonic deque over [i, i + lookahead]
    const gainEnv = new Float32Array(len);
    const dq = new Int32Array(len);
    let head = 0, tail = 0;
    const pre = Math.min(lookahead, len);
    for (let k = 0; k < pre; k++) {
      while (tail > head && peaks[dq[tail - 1]] <= peaks[k]) tail--;
      dq[tail++] = k;
    }
    for (let i = 0; i < len; i++) {
      const addIdx = i + lookahead;
      if (addIdx < len) {
        while (tail > head && peaks[dq[tail - 1]] <= peaks[addIdx]) tail--;
        dq[tail++] = addIdx;
      }
      while (head < tail && dq[head] < i) head++;
      const winMax = head < tail ? peaks[dq[head]] : 0;
      gainEnv[i] = winMax > ceiling ? (ceiling / winMax) : 1.0;
    }

    // 3. Backward pass: smooth pre-attack ramp so gain descends smoothly over attackSamples before any dip
    const attStep = 1.0 / attackSamples;
    for (let i = len - 2; i >= 0; i--) {
      const maxAllowed = gainEnv[i + 1] + attStep;
      if (gainEnv[i] > maxAllowed) gainEnv[i] = maxAllowed;
    }

    // 4. Forward pass: smooth exponential release (150 ms) + apply gain cleanly
    let curGain = gainEnv[0];
    let minGain = 1.0;
    for (let i = 0; i < len; i++) {
      const target = gainEnv[i];
      if (target < curGain) {
        curGain = target; // already smoothly ramped by backward pass!
      } else {
        curGain = relCoeff * curGain + (1 - relCoeff) * target;
        if (curGain > target) curGain = target;
      }
      if (curGain < minGain) minGain = curGain;
      left[i] *= curGain;
      right[i] *= curGain;
    }

    return { maxGainReductionDb: Math.round(linToDb(minGain) * 100) / 100 };
  }

  /**
   * Master Dynamics Processor (v2.0):
   * - masterMode: 'limiter' (default, transparent), 'peak' (gentle peak headroom), 'lufs' (opt-in LUFS target)
   * - Never uses harsh speech-leveler or >+12 dB auto-boost on low-level inputs!
   */
  function processMastering(inLeft, inRight, sampleRate, opts) {
    opts = opts || {};
    const masterMode = opts.masterMode || (opts.normalize === false ? 'limiter' : 'limiter');
    const ceilingDb = opts.truePeakCeilingDb != null ? Number(opts.truePeakCeilingDb) : -1.0;
    const highPass80 = opts.highPass80 !== false;
    const makeupDb = clamp(Number(opts.makeupDb) || 0, -12, 18);
    const targetLufs = opts.targetLufs != null ? Number(opts.targetLufs) : -16.0;

    const inputMetrics = measureLufs(inLeft, inRight, sampleRate);
    const left = new Float32Array(inLeft);
    const right = new Float32Array(inRight || inLeft);

    if (left.length === 0 || inputMetrics.truePeakDb <= -110) {
      return {
        left, right,
        inputLufs: inputMetrics.integratedLufs,
        outputLufs: inputMetrics.integratedLufs,
        inputPeakDb: inputMetrics.truePeakDb,
        outputPeakDb: inputMetrics.truePeakDb,
        gainAppliedDb: 0,
        maxGainReductionDb: 0
      };
    }

    if (highPass80) {
      const hp = makeHighPass80Coeffs(sampleRate);
      applyBiquad(left, hp, left);
      applyBiquad(right, hp, right);
    }

    const postHpMetrics = measureLufs(left, right, sampleRate);
    let appliedGainDb = makeupDb;

    if (masterMode === 'peak') {
      // Gentle peak headroom match: bring peak cleanly up to ceiling (capped at +12 dB boost)
      const autoPeakGain = clamp(ceilingDb - postHpMetrics.truePeakDb, -12, 12);
      appliedGainDb = clamp(autoPeakGain + makeupDb, -18, 18);
    } else if (masterMode === 'lufs') {
      // Opt-in LUFS mode: gentle gain capped at +12 dB so low-level inputs never slam/distort!
      if (postHpMetrics.integratedLufs > -110) {
        const lufsDiff = clamp(targetLufs - postHpMetrics.integratedLufs, -18, 12);
        appliedGainDb = clamp(lufsDiff + makeupDb, -18, 18);
      }
    }

    if (Math.abs(appliedGainDb) > 0.01) {
      const g = dbToLin(appliedGainDb);
      for (let i = 0; i < left.length; i++) {
        left[i] *= g;
        right[i] *= g;
      }
    }

    // Always run transparent lookahead brickwall true-peak limiter
    const lim = applyCleanLimiter(left, right, sampleRate, ceilingDb);
    const outMetrics = measureLufs(left, right, sampleRate);

    return {
      left,
      right,
      inputLufs: inputMetrics.integratedLufs,
      outputLufs: outMetrics.integratedLufs,
      inputPeakDb: inputMetrics.truePeakDb,
      outputPeakDb: outMetrics.truePeakDb,
      gainAppliedDb: Math.round(appliedGainDb * 10) / 10,
      maxGainReductionDb: lim.maxGainReductionDb
    };
  }

  // =========================================================================
  // 6. Phase 2: Automatic Audio-Waveform Cross-Correlation Sync
  // =========================================================================
  function computeAudioEnvelope(samples, sampleRate, envRate) {
    envRate = envRate || 200; // 5 ms buckets
    const spb = sampleRate / envRate;
    const len = Math.max(1, Math.floor(samples.length / spb));
    const env = new Float32Array(len);
    let mean = 0;
    for (let i = 0; i < len; i++) {
      const s0 = Math.floor(i * spb);
      const s1 = Math.min(samples.length, Math.max(s0 + 1, Math.floor((i + 1) * spb)));
      let sumSq = 0;
      for (let j = s0; j < s1; j++) sumSq += samples[j] * samples[j];
      const v = Math.sqrt(sumSq / (s1 - s0));
      env[i] = v;
      mean += v;
    }
    mean /= len;
    // Subtract mean so silence doesn't correlate with silence
    for (let i = 0; i < len; i++) env[i] -= mean;
    return env;
  }

  function downsampleMono(samples, srcSr, dstSr) {
    const ratio = srcSr / dstSr;
    const outLen = Math.max(1, Math.floor(samples.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const s0 = Math.floor(i * ratio);
      const s1 = Math.min(samples.length, Math.max(s0 + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = s0; j < s1; j++) sum += samples[j];
      out[i] = sum / (s1 - s0);
    }
    return out;
  }

  /**
   * Computes camera sync offset relative to master audio.
   * Convention: offsetSec = masterTime when camTime == 0  (so camTime = masterTime - offsetSec).
   * Positive offsetSec => camera started AFTER master.
   * Negative offsetSec => camera started BEFORE master.
   */
  function isAudioSilent(samples, thresholdDb) {
    const thresh = thresholdDb != null ? thresholdDb : -65;
    if (!samples || samples.length === 0) return { silent: true, rmsDb: -120, peakDb: -120 };
    const m = computeRmsAndPeakDb(samples);
    return {
      silent: !Number.isFinite(m.rmsDb) || m.rmsDb < thresh,
      rmsDb: Math.round(m.rmsDb * 10) / 10,
      peakDb: Math.round(m.peakDb * 10) / 10
    };
  }

  function detectEnvelopeSpikes(env, envRate, zThreshold) {
    const zMin = zThreshold != null ? zThreshold : 4.0;
    if (!env || env.length < 5) return [];
    let sum = 0, sumSq = 0;
    for (let i = 0; i < env.length; i++) { sum += env[i]; sumSq += env[i] * env[i]; }
    const mean = sum / env.length;
    const std = Math.sqrt(Math.max(1e-12, sumSq / env.length - mean * mean));
    const spikes = [];
    const minGap = Math.max(1, Math.round(envRate * 0.4));
    for (let i = 1; i < env.length - 1; i++) {
      const z = (env[i] - mean) / std;
      if (z >= zMin && env[i] >= env[i - 1] && env[i] >= env[i + 1]) {
        const prev = spikes[spikes.length - 1];
        if (prev && (i - prev.index) < minGap) {
          if (z > prev.z) spikes[spikes.length - 1] = { index: i, timeSec: i / envRate, z };
        } else {
          spikes.push({ index: i, timeSec: i / envRate, z });
        }
      }
    }
    return spikes;
  }

  /**
   * Shared overlap-weighted envelope cross-correlation (used by both Audio Sync & Visual Sync).
   * Convention: offsetSec = masterTime when camTime == 0  (camTime = masterTime - offsetSec).
   */
  function computeEnvelopeOffset(masterEnv, camEnv, envRate, opts) {
    opts = opts || {};
    envRate = envRate || 8;
    const maxLagSec = opts.maxLagSec != null ? opts.maxLagSec : 60;
    if (!masterEnv || !camEnv || masterEnv.length < 3 || camEnv.length < 3) {
      return { offsetSec: 0, confidence: 0, rawScore: 0, ratio: 1, label: 'Low', spikeMatched: false };
    }

    // Zero-mean copies so baseline level doesn't bias correlation
    const mEnv = new Float32Array(masterEnv.length);
    const cEnv = new Float32Array(camEnv.length);
    let mMean = 0, cMean = 0;
    for (let i = 0; i < masterEnv.length; i++) mMean += masterEnv[i];
    for (let i = 0; i < camEnv.length; i++) cMean += camEnv[i];
    mMean /= masterEnv.length;
    cMean /= camEnv.length;
    for (let i = 0; i < masterEnv.length; i++) mEnv[i] = masterEnv[i] - mMean;
    for (let i = 0; i < camEnv.length; i++) cEnv[i] = camEnv[i] - cMean;

    const shorterBins = Math.min(mEnv.length, cEnv.length);
    const minOverlapSec = opts.minOverlapSec != null ? opts.minOverlapSec : 1.0;
    const minOverlap = Math.max(
      Math.max(3, Math.floor(envRate * minOverlapSec)),
      Math.min(Math.floor(shorterBins * 0.5), Math.floor(envRate * 15.0))
    );
    const maxLagBins = Math.min(
      Math.round(maxLagSec * envRate),
      Math.max(0, Math.max(mEnv.length, cEnv.length) - minOverlap)
    );

    let bestLag = 0, bestScore = -1, bestRaw = 0, secondBest = -1;
    const scores = new Float32Array(2 * maxLagBins + 1);

    for (let lag = -maxLagBins; lag <= maxLagBins; lag++) {
      const cStart = Math.max(0, -lag);
      const cEnd = Math.min(cEnv.length, mEnv.length - lag);
      const overlap = cEnd - cStart;
      if (overlap < minOverlap) continue;
      let dot = 0, eM = 0, eC = 0;
      for (let i = cStart; i < cEnd; i++) {
        const mv = mEnv[i + lag];
        const cv = cEnv[i];
        dot += mv * cv;
        eM += mv * mv;
        eC += cv * cv;
      }
      const denom = Math.sqrt(eM * eC);
      const rawR = denom > 1e-9 ? (dot / denom) : 0;
      const covWeight = Math.sqrt(overlap / Math.max(1, shorterBins));
      const r = rawR * (0.4 + 0.6 * covWeight);
      scores[lag + maxLagBins] = r;
      if (r > bestScore) { bestScore = r; bestLag = lag; bestRaw = rawR; }
    }

    const guardBins = Math.max(1, Math.round((opts.guardSec != null ? opts.guardSec : 0.35) * envRate));
    for (let lag = -maxLagBins; lag <= maxLagBins; lag++) {
      if (Math.abs(lag - bestLag) < guardBins) continue;
      const r = scores[lag + maxLagBins];
      if (r > secondBest) secondBest = r;
    }

    // Sub-bin parabolic interpolation around bestLag
    let subLag = 0;
    const bIdx = bestLag + maxLagBins;
    if (bIdx > 0 && bIdx < scores.length - 1) {
      const rP = scores[bIdx - 1], rC = scores[bIdx], rN = scores[bIdx + 1];
      const denP = rP - 2 * rC + rN;
      if (Math.abs(denP) > 1e-9) subLag = clamp(0.5 * (rP - rN) / denP, -0.5, 0.5);
    }

    let offsetSec = (bestLag + subLag) / envRate;
    let spikeMatched = false;

    // Optional flash/clap spike confirmation & snap
    const mSpikes = opts.masterSpikes || [];
    const cSpikes = opts.camSpikes || [];
    if (mSpikes.length > 0 && cSpikes.length > 0) {
      // Find the strongest matching pair within maxLagSec
      let bestSpikePair = null;
      let bestPairScore = -1;
      for (const ms of mSpikes) {
        for (const cs of cSpikes) {
          const candOff = ms.timeSec - cs.timeSec;
          if (Math.abs(candOff) > maxLagSec) continue;
          const candLag = clamp(Math.round(candOff * envRate), -maxLagBins, maxLagBins);
          const envSupport = scores[candLag + maxLagBins] || 0;
          const pairScore = Math.min(ms.z, cs.z) * 0.2 + Math.max(0, envSupport);
          if (pairScore > bestPairScore) {
            bestPairScore = pairScore;
            bestSpikePair = { candOff, envSupport, ms, cs };
          }
        }
      }
      if (bestSpikePair && (bestSpikePair.envSupport >= 0.15 || (bestSpikePair.ms.z >= 5.0 && bestSpikePair.cs.z >= 5.0))) {
        offsetSec = bestSpikePair.candOff;
        spikeMatched = true;
        bestScore = Math.max(bestScore, Math.min(0.95, 0.55 + bestSpikePair.envSupport * 0.4));
      }
    }

    const ratio = secondBest > 0.05 ? (bestScore / secondBest) : (bestScore > 0.22 ? 2.5 : 1.0);
    const confidence = clamp(bestScore, 0, 1);
    const highThr = opts.highThreshold != null ? opts.highThreshold : 0.45;
    const medThr = opts.mediumThreshold != null ? opts.mediumThreshold : 0.22;
    const label = (spikeMatched && bestScore >= 0.5) || (bestScore >= highThr && ratio >= 1.25) ? 'High'
      : (bestScore >= medThr ? 'Medium' : 'Low');

    return {
      offsetSec: Math.round(offsetSec * 1000) / 1000,
      confidence: Math.round(confidence * 100) / 100,
      rawScore: Math.round(Math.max(0, bestRaw) * 100) / 100,
      ratio: Math.round(ratio * 100) / 100,
      label,
      spikeMatched
    };
  }

  function computeVisualSyncOffset(masterSamples, masterSr, visualMotionEnv, visualFps, opts) {
    opts = opts || {};
    const fps = visualFps || 8;
    const maxSec = opts.maxAnalysisSec != null ? opts.maxAnalysisSec : 90;
    const maxMasterSamples = Math.min(masterSamples.length, Math.round(masterSr * maxSec));
    const mSlice = masterSamples.subarray(0, maxMasterSamples);

    // Master audio activity envelope at visualFps (mildly smoothed to match lip/head motion cadence)
    const mEnvRaw = computeAudioEnvelope(mSlice, masterSr, fps);
    const mEnv = new Float32Array(mEnvRaw.length);
    for (let i = 0; i < mEnvRaw.length; i++) {
      const a = mEnvRaw[Math.max(0, i - 1)];
      const b = mEnvRaw[i];
      const c = mEnvRaw[Math.min(mEnvRaw.length - 1, i + 1)];
      mEnv[i] = 0.25 * a + 0.5 * b + 0.25 * c;
    }

    // Lightly smooth visual motion envelope too
    const vRaw = visualMotionEnv || new Float32Array(0);
    const vEnv = new Float32Array(vRaw.length);
    for (let i = 0; i < vRaw.length; i++) {
      const a = vRaw[Math.max(0, i - 1)];
      const b = vRaw[i];
      const c = vRaw[Math.min(vRaw.length - 1, i + 1)];
      vEnv[i] = 0.25 * a + 0.5 * b + 0.25 * c;
    }

    // Detect sharp audio claps/transients and visual flash/clap impulses
    const mSpikes = detectEnvelopeSpikes(mEnvRaw, fps, 4.2);
    const vSpikeSource = opts.visualFlashEnv && opts.visualFlashEnv.length === vRaw.length ? opts.visualFlashEnv : vRaw;
    const cSpikes = detectEnvelopeSpikes(vSpikeSource, fps, 4.2);

    const res = computeEnvelopeOffset(mEnv, vEnv, fps, {
      maxLagSec: opts.maxLagSec != null ? opts.maxLagSec : 60,
      minOverlapSec: 2.0,
      guardSec: 0.5,
      highThreshold: 0.35,
      mediumThreshold: 0.18,
      masterSpikes: mSpikes,
      camSpikes: cSpikes
    });

    return {
      offsetSec: res.offsetSec,
      confidence: res.confidence,
      rawScore: res.rawScore,
      label: res.label,
      method: res.spikeMatched ? 'visual-spike' : 'visual',
      spikeMatched: res.spikeMatched
    };
  }

// =========================================================================
  // v4.5: Timeline view (zoom-out floor that always fits) + ruler plan
  // =========================================================================
  const RULER_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  const MAX_TIMELINE_CANVAS_PX = 30000;

  /**
   * The visible time range of the timeline and its pixel width.
   *   mode 'take' -> exactly the open take (zoom 1 = whole take fits the viewport, also for 1-2 h takes)
   *   mode 'all'  -> the take plus the FULL length of every camera clip (a 1 h continuous camera rolling
   *                  before/after an 8 min take), so a clip can be dragged into sync while seeing all of it.
   * o: { duration, cameras:[{offsetSec,duration,trimIn,trimOut,hidden}], mode, viewportPx, zoom, minPx, maxCanvasPx }
   */
  function computeTimelineView(o) {
    o = o || {};
    const duration = Math.max(0, Number(o.duration) || 0);
    let t0 = 0, t1 = duration;
    if (o.mode === 'all') {
      for (const c of (o.cameras || [])) {
        if (!c || c.hidden) continue;
        const s = (Number(c.offsetSec) || 0) + (Number(c.trimIn) || 0);
        const e = (Number(c.offsetSec) || 0) + (Number(c.duration) || 0) - (Number(c.trimOut) || 0);
        if (isFinite(s) && s < t0) t0 = s;
        if (isFinite(e) && e > t1) t1 = e;
      }
    }
    const span = Math.max(0.001, t1 - t0);
    const base = Math.max(Number(o.minPx) || 500, Number(o.viewportPx) || 0);
    const zoom = Math.max(1, Number(o.zoom) || 1);
    const maxPx = Number(o.maxCanvasPx) || MAX_TIMELINE_CANVAS_PX;
    const width = Math.max(1, Math.min(maxPx, Math.round(base * zoom)));
    const maxZoom = Math.max(1, Math.floor((maxPx / base) * 2) / 2);
    return { t0, t1, span, width, base, zoom, pxPerSec: width / span, maxZoom, extended: t0 < -1e-9 || t1 > duration + 1e-9, fitsViewport: width <= Math.max(base, 1) + 1 };
  }
  function viewTimeToX(view, t, clampToView) {
    let v = Number(t) || 0;
    if (clampToView) v = Math.min(view.t1, Math.max(view.t0, v));
    return ((v - view.t0) / view.span) * view.width;
  }
  function viewXToTime(view, x) { return view.t0 + (x / Math.max(1, view.width)) * view.span; }
  /** Ruler tick spacing: the smallest step that leaves >= minPx between labelled ticks (works down to ~0.05 px/s). */
  function chooseRulerStep(pxPerSec, minPx) {
    const need = minPx || 75;
    for (const c of RULER_STEPS) if (c * pxPerSec >= need) return c;
    return RULER_STEPS[RULER_STEPS.length - 1];
  }
  function fmtRulerTime(t, step) {
    const neg = t < -1e-9;
    const a = Math.abs(t);
    const h = Math.floor(a / 3600), m = Math.floor((a % 3600) / 60);
    const sRaw = a - h * 3600 - m * 60;
    let s;
    if (step < 1) s = (Math.round(sRaw * 10) / 10).toFixed(1).padStart(4, '0');
    else s = String(Math.floor(sRaw + 1e-6)).padStart(2, '0');
    const core = h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + s : String(m).padStart(2, '0') + ':' + s;
    return (neg ? '-' : '') + core;
  }
  /** Tick times (major + minor) inside [t0,t1] for a ruler step. */
  function rulerTicks(view, step, minorMinPx) {
    const major = [], minor = [];
    const first = Math.ceil(view.t0 / step - 1e-9) * step;
    for (let t = first, n = 0; t <= view.t1 + 1e-9 && n < 5000; t += step, n++) major.push(Math.round(t * 1000) / 1000);
    const ms = step / 5;
    if (ms * view.pxPerSec >= (minorMinPx || 6)) {
      const f2 = Math.ceil(view.t0 / ms - 1e-9) * ms;
      for (let t = f2, n = 0; t <= view.t1 + 1e-9 && n < 20000; t += ms, n++) minor.push(Math.round(t * 1000) / 1000);
    }
    return { major, minor };
  }

  // =========================================================================
  // v4.5: Camera-to-camera visual sync + Match Playhead side-by-side math
  // =========================================================================
  function smoothEnv3(a) {
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = 0.25 * a[Math.max(0, i - 1)] + 0.5 * a[i] + 0.25 * a[Math.min(a.length - 1, i + 1)];
    return out;
  }
  /** Removes slow drift (lighting, auto-exposure) so only motion EVENTS correlate: x - moving average(win). */
  function highPassEnv(a, win) {
    const n = a.length, out = new Float32Array(n);
    const half = Math.max(1, Math.round(win / 2));
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a[i];
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - half), hi = Math.min(n, i + half + 1);
      out[i] = a[i] - (pre[hi] - pre[lo]) / (hi - lo);
    }
    return out;
  }
  function combineMotionFlash(motion, flash) {
    const n = Math.min(motion.length, flash && flash.length ? flash.length : motion.length);
    const out = new Float32Array(n);
    let mm = 0, fm = 0;
    for (let i = 0; i < n; i++) { mm += motion[i]; fm += flash ? flash[i] : 0; }
    mm = mm / Math.max(1, n) || 1; fm = (fm / Math.max(1, n)) || 1;
    for (let i = 0; i < n; i++) out[i] = motion[i] / mm + (flash ? 0.5 * flash[i] / fm : 0);
    return out;
  }
  /**
   * Offset of an UNSYNCED camera from an ALREADY SYNCED camera by correlating their picture-change energy curves.
   *   refEnv/camEnv : change-energy per frame sample (same fps), starting at refStartSec / camStartSec in each camera's own time
   *   refOffsetSec  : the synced camera's offset (master time when ref camera time == 0)
   * Returns { offsetSec (of the unsynced camera, same convention), confidence, label, method:'visual-cross' }.
   */
  function computeCrossCamVisualOffset(refEnv, camEnv, fps, opts) {
    opts = opts || {};
    const win = Math.round((opts.highPassSec != null ? opts.highPassSec : 3) * fps);
    const r = highPassEnv(smoothEnv3(refEnv), win);
    const c = highPassEnv(smoothEnv3(camEnv), win);
    const res = computeEnvelopeOffset(r, c, fps, {
      maxLagSec: opts.maxLagSec != null ? opts.maxLagSec : 60,
      minOverlapSec: opts.minOverlapSec != null ? opts.minOverlapSec : 8,
      guardSec: 0.5, highThreshold: 0.4, mediumThreshold: 0.2
    });
    const off = (Number(opts.refOffsetSec) || 0) + (Number(opts.refStartSec) || 0) + res.offsetSec - (Number(opts.camStartSec) || 0);
    return { offsetSec: Math.round(off * 1000) / 1000, confidence: res.confidence, rawScore: res.rawScore, label: res.label, method: 'visual-cross' };
  }
  const LABEL_RANK = { Low: 0, Medium: 1, High: 2 };
  const RANK_LABEL = ['Low', 'Medium', 'High'];
  /**
   * Merges several visual estimates (vs mic audio, vs other cameras). Agreement within tolSec lifts confidence one step,
   * disagreement keeps the most confident estimate but marks it Low.
   */
  function combineVisualEstimates(list, tolSec) {
    const tol = tolSec != null ? tolSec : 0.75;
    const items = (list || []).filter(x => x && isFinite(x.offsetSec));
    if (!items.length) return null;
    items.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
    const best = items[0];
    if (items.length === 1) return Object.assign({}, best);
    const agree = items.filter(x => Math.abs(x.offsetSec - best.offsetSec) <= tol);
    if (agree.length >= 2) {
      let wsum = 0, osum = 0;
      for (const a of agree) { const w = Math.max(0.05, a.confidence || 0); wsum += w; osum += w * a.offsetSec; }
      const rank = Math.min(2, Math.max(...agree.map(a => LABEL_RANK[a.label] || 0)) + 1);
      return { offsetSec: Math.round((osum / wsum) * 1000) / 1000, confidence: Math.min(1, Math.max(...agree.map(a => a.confidence || 0)) + 0.1), label: RANK_LABEL[rank], method: best.method, agreed: agree.length };
    }
    return Object.assign({}, best, { label: 'Low', conflicting: true });
  }
  /** Side-by-side Match Playhead: what each preview shows at a master playhead time. */
  function matchPreviewTimes(masterSec, refOffsetSec, camTimeSec) {
    return { refTime: Math.round((masterSec - (Number(refOffsetSec) || 0)) * 1000) / 1000, camTime: Math.round(camTimeSec * 1000) / 1000, offsetSec: computeMatchPlayheadOffset(masterSec, camTimeSec) };
  }
  function nudgeCamTime(camTimeSec, deltaSec, durationSec) {
    return Math.round(clamp(camTimeSec + deltaSec, 0, Math.max(0, (durationSec || 0) - 0.04)) * 1000) / 1000;
  }

  function computeMatchPlayheadOffset(masterMarkSec, camMarkSec) {
    return Math.round(((Number(masterMarkSec) || 0) - (Number(camMarkSec) || 0)) * 1000) / 1000;
  }

  function syncAudioOffset(masterSamples, masterSr, camSamples, camSr, opts) {
    opts = opts || {};
    const silenceCheck = isAudioSilent(camSamples, opts.silenceThresholdDb != null ? opts.silenceThresholdDb : -65);
    if (silenceCheck.silent) {
      return {
        offsetSec: 0,
        confidence: 0,
        fineScore: 0,
        label: 'No Audio',
        silent: true,
        rmsDb: silenceCheck.rmsDb
      };
    }
    const envRate = 200; // 5 ms resolution
    const maxLagSec = opts.maxLagSec != null ? opts.maxLagSec : 60;

    // Limit analysis window to first 90s for speed on long podcasts
    const maxMasterSamples = Math.min(masterSamples.length, Math.round(masterSr * 90));
    // v4.5: a camera window read around a prior estimate is longer than 90 s (refLen + 2 x search margin), so allow it
    const maxCamSamples = Math.min(camSamples.length, Math.round(camSr * (opts.maxCamSec != null ? Math.max(90, opts.maxCamSec) : 90)));
    const mSlice = masterSamples.subarray(0, maxMasterSamples);
    const cSlice = camSamples.subarray(0, maxCamSamples);

    const mEnv = computeAudioEnvelope(mSlice, masterSr, envRate);
    const cEnv = computeAudioEnvelope(cSlice, camSr, envRate);

    const shorterBins = Math.min(mEnv.length, cEnv.length);
    const minOverlap = Math.max(Math.floor(envRate * 1.0), Math.min(Math.floor(shorterBins * 0.5), Math.floor(envRate * 15.0)));
    const maxLagBins = Math.min(Math.round(maxLagSec * envRate), Math.max(0, Math.max(mEnv.length, cEnv.length) - minOverlap));

    let bestLag = 0, bestScore = -1, secondBest = -1;
    const scores = new Float32Array(2 * maxLagBins + 1);

    for (let lag = -maxLagBins; lag <= maxLagBins; lag++) {
      // Align mEnv[i + lag] with cEnv[i]  => when c=0, m=lag => offset = lag / envRate
      const cStart = Math.max(0, -lag);
      const cEnd = Math.min(cEnv.length, mEnv.length - lag);
      const overlap = cEnd - cStart;
      if (overlap < minOverlap) continue;

      let dot = 0, eM = 0, eC = 0;
      for (let i = cStart; i < cEnd; i++) {
        const mv = mEnv[i + lag];
        const cv = cEnv[i];
        dot += mv * cv;
        eM += mv * mv;
        eC += cv * cv;
      }
      const denom = Math.sqrt(eM * eC);
      const rawR = denom > 1e-9 ? (dot / denom) : 0;
      const covWeight = Math.sqrt(overlap / Math.max(1, shorterBins));
      const r = rawR * (0.4 + 0.6 * covWeight);
      scores[lag + maxLagBins] = r;
      if (r > bestScore) { bestScore = r; bestLag = lag; }
    }

    // Find second-best peak at least 0.25 s away for confidence ratio
    const guardBins = Math.round(0.25 * envRate);
    for (let lag = -maxLagBins; lag <= maxLagBins; lag++) {
      if (Math.abs(lag - bestLag) < guardBins) continue;
      const r = scores[lag + maxLagBins];
      if (r > secondBest) secondBest = r;
    }

    let offsetSec = bestLag / envRate;

    // Stage 2: Fine waveform refinement at 4 kHz within ±30 ms of coarse lag
    const fineSr = 4000;
    const mFine = downsampleMono(mSlice, masterSr, fineSr);
    const cFine = downsampleMono(cSlice, camSr, fineSr);
    const centerLag = Math.round(offsetSec * fineSr);
    const win = Math.round(0.030 * fineSr); // ±30 ms
    let fineBestLag = centerLag, fineBestR = -2;
    let rPrev = 0, rCur = 0, rNext = 0;
    const fineScores = new Map();

    for (let lag = centerLag - win; lag <= centerLag + win; lag++) {
      const cStart = Math.max(0, -lag);
      const cEnd = Math.min(cFine.length, mFine.length - lag);
      const overlap = cEnd - cStart;
      if (overlap < 400) continue;
      // Stride 1 for maximum accuracy (window is small, ~240 lags)
      const step = overlap > 32000 ? 2 : 1;
      let dot = 0, eM = 0, eC = 0;
      for (let i = cStart; i < cEnd; i += step) {
        const mv = mFine[i + lag];
        const cv = cFine[i];
        dot += mv * cv;
        eM += mv * mv;
        eC += cv * cv;
      }
      const denom = Math.sqrt(eM * eC);
      const r = denom > 1e-9 ? (dot / denom) : 0;
      fineScores.set(lag, r);
      if (r > fineBestR) { fineBestR = r; fineBestLag = lag; }
    }

    // Use fine waveform lag if it correlated strongly (phase-aligned audio); otherwise keep envelope lag
    if (fineBestR > 0.25) {
      rPrev = fineScores.get(fineBestLag - 1) || fineBestR;
      rCur = fineBestR;
      rNext = fineScores.get(fineBestLag + 1) || fineBestR;
      const denomP = (rPrev - 2 * rCur + rNext);
      const sub = Math.abs(denomP) > 1e-9 ? clamp(0.5 * (rPrev - rNext) / denomP, -0.5, 0.5) : 0;
      offsetSec = (fineBestLag + sub) / fineSr;
    }

    const ratio = secondBest > 0.05 ? (bestScore / secondBest) : (bestScore > 0.3 ? 3.0 : 1.0);
    const confidence = clamp(bestScore, 0, 1);
    const label = (bestScore >= 0.45 && ratio >= 1.35) || fineBestR >= 0.55 ? 'High'
      : (bestScore >= 0.25 ? 'Medium' : 'Low');

    return {
      offsetSec: Math.round(offsetSec * 1000) / 1000,
      confidence: Math.round(confidence * 100) / 100,
      fineScore: Math.round(Math.max(0, fineBestR) * 100) / 100,
      label
    };
  }

  // =========================================================================
  // 7. Phase 2: Camera Cuts Lane & Multitrack Auto-Camera Switching
  // =========================================================================
  function normalizeCameraCuts(cameraCuts, totalDuration, defaultCamId) {
    if (!Array.isArray(cameraCuts) || cameraCuts.length === 0) {
      return defaultCamId ? [{ id: uid('cc'), start: 0, camId: defaultCamId }] : [];
    }
    const sorted = cameraCuts
      .filter(c => c && c.camId)
      .map(c => ({ id: c.id || uid('cc'), start: clamp(Number(c.start) || 0, 0, Math.max(0, totalDuration || 1e9)), camId: String(c.camId) }))
      .sort((a, b) => a.start - b.start);

    const out = [];
    for (const c of sorted) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(c.start - prev.start) < 0.08) {
        prev.camId = c.camId;
      } else if (prev && prev.camId === c.camId) {
        continue; // collapse redundant consecutive switch to same cam
      } else {
        out.push(c);
      }
    }
    if (out.length > 0 && out[0].start > 0.01) out[0].start = 0;
    return out;
  }

  function getCameraAtTime(cameraCuts, srcTime, fallbackCamId) {
    if (!cameraCuts || cameraCuts.length === 0) return fallbackCamId || null;
    let cur = cameraCuts[0].camId;
    for (let i = 0; i < cameraCuts.length; i++) {
      if (cameraCuts[i].start <= srcTime + 1e-4) cur = cameraCuts[i].camId;
      else break;
    }
    return cur || fallbackCamId || null;
  }

  function setCameraSwitchAtTime(cameraCuts, srcTime, camId, totalDuration) {
    const t = Math.round(clamp(srcTime, 0, totalDuration) * 1000) / 1000;
    const next = (cameraCuts || [])
      .filter(c => Math.abs(c.start - t) >= 0.12)
      .map(c => Object.assign({}, c));
    next.push({ id: uid('cc'), start: t, camId });
    return normalizeCameraCuts(next, totalDuration, camId);
  }

  /**
   * Maps audio ripple cuts + camera switches onto edited output-time segments
   * so multicam export & preview ripple cleanly in lockstep with audio cuts!
   */
  function getEffectiveCameraSegments(totalDuration, audioCuts, cameraCuts, fallbackCamId) {
    const { segments, outputDuration } = computeKeptSegments(totalDuration, audioCuts || []);
    const cuts = normalizeCameraCuts(cameraCuts, totalDuration, fallbackCamId);
    const out = [];
    for (const seg of segments) {
      // Collect camera switch points strictly inside (seg.sourceStart, seg.sourceEnd)
      const pts = [seg.sourceStart];
      for (const cc of cuts) {
        if (cc.start > seg.sourceStart + 1e-4 && cc.start < seg.sourceEnd - 1e-4) pts.push(cc.start);
      }
      pts.push(seg.sourceEnd);
      for (let i = 0; i < pts.length - 1; i++) {
        const s0 = pts[i], s1 = pts[i + 1];
        const o0 = seg.outStart + (s0 - seg.sourceStart);
        const o1 = seg.outStart + (s1 - seg.sourceStart);
        out.push({
          sourceStart: s0,
          sourceEnd: s1,
          outStart: o0,
          outEnd: o1,
          duration: s1 - s0,
          camId: getCameraAtTime(cuts, s0 + 1e-4, fallbackCamId)
        });
      }
    }
    return { segments: out, outputDuration };
  }

  /**
   * Multitrack Auto-Camera Switching (RØDECaster Mic -> Camera):
   * - Analyzes mapped mic tracks in 100 ms hops.
   * - Enforces minHoldSec (default 2.5 s) so it never rapid-cuts on "uh-huh".
   * - Switches to wideCamId when 2+ speakers overlap for >= overlapSec or during extended pauses.
   */
  function autoSwitchFromMics(tracks, buffersByTrackId, state, opts) {
    opts = opts || {};
    const sampleRate = state.sampleRate || 48000;
    const duration = state.duration || 0;
    const micToCam = opts.micToCam || {};
    const camIds = Array.isArray(opts.camIds) && opts.camIds.length ? opts.camIds.slice() : null;
    const validCam = id => !!id && (!camIds || camIds.includes(id));
    const wideCamId = validCam(opts.wideCamId) ? opts.wideCamId : null;
    const minHoldSec = clamp(Number(opts.minHoldSec ?? 2.5), 0.5, 15);
    const rawMax = Number(opts.maxHoldSec) || 0;
    const maxHoldSec = rawMax > 0 ? Math.max(rawMax, minHoldSec, 1) : 0;
    const thresholdDb = Number(opts.thresholdDb ?? -42);
    const overlapSec = clamp(Number(opts.overlapSec ?? 0.8), 0.3, 5);
    const silenceWideSec = clamp(Number(opts.silenceWideSec ?? 2.0), 0.5, 10);
    const MIX_NAME = /(main|stereo|program|pgm)[\s_-]*mix|mix[\s_-]*down|\bmaster\b|stereo[\s_-]*only/i;

    // v6.2: only real speaker mics compete — never Main/Stereo Mix, silent, hidden, muted or unmapped tracks,
    // and never a mapping that points at a camera that no longer exists.
    const mappedTracks = (tracks || []).filter(t => !t.hidden && !t.muted && !t.isMainMix && !t.isSilent && !MIX_NAME.test(t.name || '') &&
      validCam(micToCam[t.id]) && buffersByTrackId[t.id] && buffersByTrackId[t.id][0]);
    const fallbackCam = wideCamId || (mappedTracks[0] ? micToCam[mappedTracks[0].id] : null);
    if (!fallbackCam || duration <= 0) return [];

    const hopSec = 0.1;
    const hopSamples = Math.max(1, Math.round(sampleRate * hopSec));
    const numFrames = Math.ceil(duration / hopSec);

    // Per-frame dBFS (gain + mute/duck regions applied), smoothed over ~300 ms in the power domain
    const levels = mappedTracks.map(trk => {
      const chs = buffersByTrackId[trk.id];
      const ch = chs[0], ch2 = chs.length > 1 && chs[1] !== chs[0] ? chs[1] : null;
      const pow = new Float64Array(numFrames);
      const gainLin = dbToLin(trk.gainDb || 0);
      for (let f = 0; f < numFrames; f++) {
        const s0 = f * hopSamples;
        const s1 = Math.min(ch.length, s0 + hopSamples);
        if (s1 <= s0) { pow[f] = 0; continue; }
        const tMid = (s0 + s1) * 0.5 / sampleRate;
        const regG = regionGainAtSample(Math.floor(tMid * sampleRate), sampleRate, trk.regions);
        let sumSq = 0, n = 0;
        for (let i = s0; i < s1; i += 2) {
          let v = ch[i];
          if (ch2) v = 0.5 * (v + ch2[i]);
          v *= gainLin * regG;
          sumSq += v * v; n++;
        }
        pow[f] = sumSq / Math.max(1, n);
      }
      const arr = new Float32Array(numFrames);
      for (let f = 0; f < numFrames; f++) {
        const a = pow[f > 0 ? f - 1 : f], b = pow[f], c = pow[f + 1 < numFrames ? f + 1 : f];
        arr[f] = linToDb(Math.sqrt(0.25 * a + 0.5 * b + 0.25 * c));
      }
      return arr;
    });

    // Per-mic noise floor (15th percentile) and own speech level (90th percentile of frames well above the floor).
    // Comparing SNR (gain-invariant) + closeness to each mic's own speaking level means a hotter mic's room bleed
    // can no longer beat the mic of the person who is actually talking.
    const pct = (arr, p) => { if (!arr.length) return -120; const s = Array.from(arr).sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))]; };
    const stats = levels.map(arr => {
      const floor = Math.max(-100, pct(arr, 0.15));
      const loud = Array.from(arr).filter(v => v > floor + 10);
      const speech = loud.length >= 5 ? pct(loud, 0.9) : Math.max(floor + 20, pct(arr, 0.98));
      return { floor, speech };
    });
    const MIN_SNR = 8, MAX_BELOW_SPEECH = 16;
    const scoreAt = (k, f) => {
      const db = levels[k][f], st = stats[k];
      const snr = db - st.floor, rel = db - st.speech;
      const active = db >= thresholdDb && snr >= MIN_SNR && rel >= -MAX_BELOW_SPEECH;
      return { active, score: Math.min(snr, 30) + rel };
    };

    const camOrder = camIds || Array.from(new Set(mappedTracks.map(t => micToCam[t.id]).concat(wideCamId ? [wideCamId] : [])));

    // Pick initial camera from the first active speaker in the opening 2.0s
    let initCam = fallbackCam;
    for (let f = 0; f < Math.min(numFrames, 20); f++) {
      let bestIdx = -1, bestScore = -1e9;
      for (let k = 0; k < mappedTracks.length; k++) {
        const s = scoreAt(k, f);
        if (s.active && s.score > bestScore) { bestScore = s.score; bestIdx = k; }
      }
      if (bestIdx >= 0) { initCam = micToCam[mappedTracks[bestIdx].id]; break; }
    }

    const cuts = [{ id: uid('cc'), start: 0, camId: initCam }];
    let currentCam = initCam;
    let lastSwitchTime = 0;
    let overlapRun = 0;
    let overlapStartTime = -1;
    let silenceRun = 0;
    let pendingCam = initCam;
    let pendingRun = 0;
    const confirmSec = 0.4;
    const SWITCH_MARGIN = 3; // dB of score a new speaker needs over a still-talking current speaker

    const pickAlternate = (ranked) => {
      for (const r of ranked) { const c = micToCam[mappedTracks[r.k].id]; if (c && c !== currentCam) return c; }
      if (wideCamId && wideCamId !== currentCam) return wideCamId;
      if (camOrder.length > 1) { const i = camOrder.indexOf(currentCam); return camOrder[(i + 1 + camOrder.length) % camOrder.length] === currentCam ? camOrder[(i + 2) % camOrder.length] : camOrder[(i + 1 + camOrder.length) % camOrder.length]; }
      return null;
    };
    const doCut = (at, cam) => {
      currentCam = cam;
      cuts.push({ id: uid('cc'), start: Math.round(at * 100) / 100, camId: cam });
      lastSwitchTime = Math.round(at * 100) / 100;
      pendingCam = cam; pendingRun = 0;
    };

    for (let f = 0; f < numFrames; f++) {
      const t = f * hopSec;
      const ranked = [];
      for (let k = 0; k < mappedTracks.length; k++) {
        const s = scoreAt(k, f);
        if (s.active) ranked.push({ k, score: s.score });
      }
      ranked.sort((a, b) => b.score - a.score);
      const best = ranked[0] || null, second = ranked[1] || null;
      const activeBest = !!best;
      const activeSecond = !!(best && second && (best.score - second.score) <= 6 && micToCam[mappedTracks[second.k].id] !== micToCam[mappedTracks[best.k].id]);

      // v6.2 Max Hold: no single shot may run longer than maxHoldSec
      if (maxHoldSec > 0 && (t - lastSwitchTime) >= maxHoldSec - 1e-6) {
        const alt = pickAlternate(ranked);
        if (alt) { doCut(lastSwitchTime + maxHoldSec, alt); overlapRun = 0; overlapStartTime = -1; silenceRun = 0; continue; }
      }

      if (activeBest && activeSecond) {
        if (overlapRun === 0) overlapStartTime = t;
        overlapRun += hopSec;
        silenceRun = 0;
      } else if (!activeBest) {
        silenceRun += hopSec;
        overlapRun = Math.max(0, overlapRun - hopSec);
        if (overlapRun === 0) overlapStartTime = -1;
      } else {
        overlapRun = Math.max(0, overlapRun - hopSec * 0.5);
        if (overlapRun === 0) overlapStartTime = -1;
        silenceRun = 0;
      }

      let desiredCam = currentCam;
      let confirmed = false;
      let cutAtTime = t;
      let allowEarlyWide = false;

      if (wideCamId && overlapRun >= overlapSec) {
        desiredCam = wideCamId;
        confirmed = true;
        cutAtTime = overlapStartTime >= 0 ? Math.max(lastSwitchTime + 0.5, overlapStartTime) : t;
        allowEarlyWide = true;
      } else if (wideCamId && silenceRun >= silenceWideSec) {
        desiredCam = wideCamId;
        confirmed = true;
      } else if (activeBest) {
        const cand = micToCam[mappedTracks[best.k].id];
        // hysteresis: if the current camera's speaker is still clearly talking, the newcomer must be clearly louder
        const curRank = ranked.find(r => micToCam[mappedTracks[r.k].id] === currentCam);
        const beats = cand === currentCam || !curRank || (best.score - curRank.score) >= SWITCH_MARGIN;
        if (beats) {
          if (cand === pendingCam) pendingRun += hopSec;
          else { pendingCam = cand; pendingRun = hopSec; }
          if (pendingRun >= confirmSec - 1e-6) { desiredCam = cand; confirmed = true; }
        } else {
          pendingRun = Math.max(0, pendingRun - hopSec);
        }
      }

      const holdNeeded = allowEarlyWide ? Math.min(minHoldSec, 0.8) : minHoldSec;
      if (confirmed && desiredCam !== currentCam && (cutAtTime - lastSwitchTime) >= holdNeeded) {
        doCut(cutAtTime, desiredCam);
      }
    }
    if (maxHoldSec > 0) {
      let guard = 0;
      while (duration - lastSwitchTime > maxHoldSec + 1e-6 && guard++ < 10000) {
        const alt = pickAlternate([]);
        if (!alt) break;
        doCut(lastSwitchTime + maxHoldSec, alt);
      }
    }

    return normalizeCameraCuts(cuts, duration, fallbackCam);
  }

  // =========================================================================
  // 8. Waveform Peak Extraction & Demo Episode Generator
  // =========================================================================
  function computeWaveformPeaks(chArrays, buckets) {
    buckets = Math.max(64, buckets || 1200);
    const mono = chArrays[0];
    const ch2 = chArrays[1] || null;
    const len = mono ? mono.length : 0;
    const peaks = new Float32Array(buckets);
    if (len === 0) return peaks;
    const spb = len / buckets;
    for (let b = 0; b < buckets; b++) {
      const s0 = Math.floor(b * spb);
      const s1 = Math.min(len, Math.max(s0 + 1, Math.floor((b + 1) * spb)));
      const stride = Math.max(1, Math.floor((s1 - s0) / 64));
      let mx = 0;
      for (let i = s0; i < s1; i += stride) {
        const v = ch2 ? Math.max(Math.abs(mono[i]), Math.abs(ch2[i])) : Math.abs(mono[i]);
        if (v > mx) mx = v;
      }
      peaks[b] = mx;
    }
    return peaks;
  }

  function synthVoiceBurst(buf, sr, startSec, endSec, baseHz, amp, seed) {
    const s0 = Math.floor(startSec * sr);
    const s1 = Math.min(buf.length, Math.floor(endSec * sr));
    for (let i = s0; i < s1; i++) {
      const t = (i - s0) / sr;
      const dur = endSec - startSec;
      const syll = 0.5 + 0.5 * Math.sin(2 * Math.PI * (3.2 + (seed % 3) * 0.6) * t + seed);
      const env = Math.min(1, t / 0.04) * Math.min(1, (dur - t) / 0.05) * (0.25 + 0.75 * syll * syll);
      const f = baseHz * (1 + 0.06 * Math.sin(2 * Math.PI * 1.4 * t + seed));
      const v = (
        0.55 * Math.sin(2 * Math.PI * f * t) +
        0.28 * Math.sin(2 * Math.PI * f * 2.01 * t + 0.4) +
        0.14 * Math.sin(2 * Math.PI * f * 3.03 * t + 1.1) +
        0.06 * Math.sin(2 * Math.PI * f * 5.0 * t)
      );
      buf[i] += v * env * amp;
    }
  }

  function synthCough(buf, sr, startSec, endSec, amp) {
    const s0 = Math.floor(startSec * sr);
    const s1 = Math.min(buf.length, Math.floor(endSec * sr));
    let rng = 1234567;
    for (let i = s0; i < s1; i++) {
      const t = (i - s0) / sr;
      const dur = endSec - startSec;
      rng = (rng * 1664525 + 1013904223) >>> 0;
      const noise = ((rng / 0xFFFFFFFF) * 2 - 1);
      const b1 = Math.exp(-Math.pow((t - dur * 0.28) / (dur * 0.14), 2));
      const b2 = 0.85 * Math.exp(-Math.pow((t - dur * 0.65) / (dur * 0.16), 2));
      const tone = Math.sin(2 * Math.PI * 190 * t);
      buf[i] += (0.7 * noise + 0.3 * tone) * (b1 + b2) * amp;
    }
  }

  function generateDemoEpisode(sampleRate) {
    sampleRate = sampleRate || 48000;
    const dur = 14.0;
    const len = Math.round(dur * sampleRate);
    const chs = [];
    for (let c = 0; c < 16; c++) chs.push(new Float32Array(len));

    const mic1 = chs[2]; // Host
    const mic2 = chs[3]; // Guest

    // Host intro (0.5s - 4.4s)
    synthVoiceBurst(mic1, sampleRate, 0.5, 4.4, 142, 0.28, 1);
    // Guest reply (4.6s - 8.8s)
    synthVoiceBurst(mic2, sampleRate, 4.6, 8.8, 205, 0.22, 2);
    // Brief cough on Host Mic 1 at 6.3s - 7.0s while Guest is speaking
    synthCough(mic1, sampleRate, 6.3, 7.0, 0.30);
    // Simultaneous laughter / cross-talk (8.9s - 10.6s) -> triggers Wide in Auto-Switch!
    synthVoiceBurst(mic1, sampleRate, 8.9, 10.6, 155, 0.22, 4);
    synthVoiceBurst(mic2, sampleRate, 8.9, 10.6, 215, 0.22, 5);
    // Host outro (10.8s - 13.5s)
    synthVoiceBurst(mic1, sampleRate, 10.8, 13.5, 148, 0.26, 3);

    for (let i = 0; i < len; i++) {
      mic1[i] += mic2[i] * 0.03;
      chs[0][i] = mic1[i] + mic2[i];
      chs[1][i] = mic1[i] + mic2[i];
    }

    const wavData = {
      sampleRate, numChannels: 16, bitsPerSample: 24, audioFormat: 1,
      totalFrames: len, duration: dur, channels: chs, isRF64: false
    };
    const analyzed = analyzeTracks(wavData);
    const m1 = analyzed.tracks.find(t => t.name === 'Mic 1');
    const m2 = analyzed.tracks.find(t => t.name === 'Mic 2');
    if (m1) m1.name = 'Mic 1 — Host';
    if (m2) m2.name = 'Mic 2 — Guest';
    return { wavData, analyzed };
  }

  // =========================================================================
  // 8b. Phase 3: Text-Based Editing, Dutch Transcript & Captions Engine
  // =========================================================================
  const DUTCH_FILLERS = ['uh', 'uhm', 'eh', 'ehm', 'wacht', 'even', 'opnieuw'];

  function generateDemoTranscript() {
    // Realistic 14-second Dutch podcast transcript aligned to generateDemoEpisode()
    // Includes a blooper phrase ("uh, wacht even, die zin opnieuw") at 6.25-7.05s!
    const raw = [
      // Host intro (0.5 - 4.4s)
      [0.50, 0.90, 'Welkom'], [0.90, 1.15, 'bij'], [1.15, 1.50, 'onze'], [1.50, 2.05, 'nieuwe'],
      [2.05, 2.65, 'podcast'], [2.65, 3.05, 'vanuit'], [3.05, 3.40, 'de'], [3.40, 4.30, 'studio.'],
      // Guest reply (4.6 - 6.2s)
      [4.65, 5.10, 'Super'], [5.10, 5.55, 'leuk'], [5.55, 5.85, 'om'], [5.85, 6.20, 'hier'],
      // Blooper / cough region (6.25 - 7.05s) — ideal to test Cut Selected Text!
      [6.25, 6.45, 'uh,'], [6.45, 6.68, 'wacht'], [6.68, 6.86, 'even,'], [6.86, 7.05, 'opnieuw'],
      // Guest continues (7.10 - 8.80s)
      [7.10, 7.45, 'te'], [7.45, 7.85, 'zijn'], [7.85, 8.20, 'en'], [8.20, 8.80, 'bijpraten!'],
      // Simultaneous laughter / overlap (8.9 - 10.6s)
      [8.95, 9.50, 'Haha,'], [9.50, 9.95, 'precies,'], [9.95, 10.60, 'geweldig!'],
      // Host outro (10.8 - 13.5s)
      [10.85, 11.30, 'Laten'], [11.30, 11.55, 'we'], [11.55, 12.10, 'meteen'], [12.10, 12.55, 'van'],
      [12.55, 13.40, 'start gaan.']
    ];
    return {
      language: 'nl',
      words: raw.map((r, i) => ({ id: 'w_' + (i + 1), start: r[0], end: r[1], text: r[2] }))
    };
  }

  function isWordCut(word, cuts) {
    if (!cuts || cuts.length === 0) return false;
    const mid = (word.start + word.end) * 0.5;
    for (let i = 0; i < cuts.length; i++) {
      if (mid >= cuts[i].start - 0.01 && mid <= cuts[i].end + 0.01) return true;
    }
    return false;
  }

  function detectFillerWordRanges(words, cuts) {
    if (!Array.isArray(words) || words.length === 0) return [];
    const out = [];
    let i = 0;
    while (i < words.length) {
      const w = words[i];
      const clean = w.text.toLowerCase().replace(/[^a-zà-ÿ0-9]/gi, '');
      if (!isWordCut(w, cuts) && DUTCH_FILLERS.includes(clean)) {
        let j = i;
        while (j + 1 < words.length && !isWordCut(words[j + 1], cuts)) {
          const nxt = words[j + 1].text.toLowerCase().replace(/[^a-zà-ÿ0-9]/gi, '');
          if (DUTCH_FILLERS.includes(nxt) && words[j + 1].start - words[j].end < 0.5) j++;
          else break;
        }
        out.push({
          startIdx: i, endIdx: j,
          start: words[i].start, end: words[j].end,
          label: words.slice(i, j + 1).map(x => x.text).join(' ')
        });
        i = j + 1;
      } else {
        i++;
      }
    }
    return out;
  }

  function parseSrtTime(s) {
    const m = String(s).trim().match(/(?:(\d+):)?(\d+):(\d+)[,.](\d+)/);
    if (!m) return 0;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]) + Number(m[4].padEnd(3, '0').slice(0, 3)) / 1000;
  }

  function parseTranscriptText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return { language: 'nl', words: [] };
    // JSON (Whisper or Podcast Studio format)
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const obj = JSON.parse(trimmed);
      const rawWords = Array.isArray(obj) ? obj : (Array.isArray(obj.words) ? obj.words : []);
      if (rawWords.length > 0) {
        return {
          language: obj.language || 'nl',
          words: rawWords.map((w, i) => ({
            id: w.id || ('w_' + (i + 1)),
            start: Number(w.start) || 0,
            end: Number(w.end) || (Number(w.start) || 0) + 0.25,
            text: String(w.text || w.word || '').trim()
          })).filter(w => w.text)
        };
      }
      if (Array.isArray(obj.segments)) {
        const words = [];
        for (const seg of obj.segments) {
          const toks = String(seg.text || '').trim().split(/\s+/).filter(Boolean);
          const s0 = Number(seg.start) || 0, s1 = Number(seg.end) || s0 + 1;
          const dt = (s1 - s0) / Math.max(1, toks.length);
          toks.forEach((tok, idx) => words.push({ id: 'w_' + (words.length + 1), start: s0 + idx * dt, end: s0 + (idx + 1) * dt, text: tok }));
        }
        return { language: obj.language || 'nl', words };
      }
    }
    // SRT / WebVTT
    const blocks = trimmed.replace(/^WEBVTT[^\n]*\n+/i, '').split(/\r?\n\r?\n+/);
    const words = [];
    for (const blk of blocks) {
      const lines = blk.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const tLineIdx = lines.findIndex(l => l.includes('-->'));
      if (tLineIdx < 0) continue;
      const [a, b] = lines[tLineIdx].split('-->');
      const s0 = parseSrtTime(a), s1 = parseSrtTime(b);
      const cueTxt = lines.slice(tLineIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      const toks = cueTxt.split(/\s+/).filter(Boolean);
      const dt = Math.max(0.05, (s1 - s0) / Math.max(1, toks.length));
      toks.forEach((tok, idx) => {
        words.push({
          id: 'w_' + (words.length + 1),
          start: Math.round((s0 + idx * dt) * 1000) / 1000,
          end: Math.round((s0 + (idx + 1) * dt) * 1000) / 1000,
          text: tok
        });
      });
    }
    return { language: 'nl', words };
  }

  function buildCaptionCues(words, cuts, totalDuration, opts) {
    opts = opts || {};
    const maxChars = opts.maxChars || 42;
    const maxWords = opts.maxWords || 8;
    const maxGap = opts.maxGapSec || 0.75;
    if (!Array.isArray(words) || words.length === 0) return [];

    const { segments } = computeKeptSegments(totalDuration || 3600, cuts || []);
    const kept = [];
    for (const w of words) {
      if (isWordCut(w, cuts)) continue;
      const outStart = mapSourceToOutput(w.start, segments);
      const outEnd = Math.max(outStart + 0.08, mapSourceToOutput(w.end, segments));
      kept.push({ id: w.id, start: outStart, end: outEnd, text: w.text });
    }

    const cues = [];
    let cur = null;
    for (const w of kept) {
      const nextText = cur ? (cur.text + ' ' + w.text) : w.text;
      const gap = cur ? (w.start - cur.end) : 0;
      const endSentence = cur && /[.!?]$/.test(cur.text);
      if (!cur || nextText.length > maxChars || cur.words.length >= maxWords || gap > maxGap || endSentence) {
        if (cur) cues.push(cur);
        cur = { id: 'cue_' + (cues.length + 1), start: w.start, end: w.end, text: w.text, words: [w] };
      } else {
        cur.end = w.end;
        cur.text = nextText;
        cur.words.push(w);
      }
    }
    if (cur) cues.push(cur);
    return cues;
  }

  function fmtSrtTime(sec, sep) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const ms = Math.round(sec * 1000);
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const r = ms % 1000;
    const pad = (n, d) => String(n).padStart(d || 2, '0');
    return pad(h) + ':' + pad(m) + ':' + pad(s) + (sep || ',') + pad(r, 3);
  }

  function exportSrt(cues) {
    return (cues || []).map((c, i) =>
      (i + 1) + '\n' + fmtSrtTime(c.start, ',') + ' --> ' + fmtSrtTime(c.end, ',') + '\n' + c.text + '\n'
    ).join('\n');
  }

  function exportVtt(cues) {
    return 'WEBVTT\n\n' + (cues || []).map((c, i) =>
      (i + 1) + '\n' + fmtSrtTime(c.start, '.') + ' --> ' + fmtSrtTime(c.end, '.') + '\n' + c.text + '\n'
    ).join('\n');
  }

  // =========================================================================
  // 8c. Phase 4: Pure-JS Stereo Speaker Diarization (Smart Auto-Switch)
  // =========================================================================
  function goertzelPower(samples, offset, len, freqHz, sampleRate) {
    const k = Math.round((len * freqHz) / sampleRate);
    const w = (2 * Math.PI * k) / len;
    const coeff = 2 * Math.cos(w);
    let s0 = 0, s1 = 0, s2 = 0;
    for (let i = 0; i < len; i++) {
      // Hann window reduces spectral leakage
      const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
      s0 = samples[offset + i] * win + coeff * s1 - s2;
      s2 = s1; s1 = s0;
    }
    return Math.max(1e-12, s1 * s1 + s2 * s2 - coeff * s1 * s2);
  }

  function estimatePitchF0(buf, len, sr) {
    // Normalized autocorrelation pitch estimator for human speech (80-310 Hz)
    const minLag = Math.max(2, Math.floor(sr / 310));
    const maxLag = Math.min(Math.floor(len * 0.5), Math.ceil(sr / 80));
    let mean = 0;
    for (let i = 0; i < len; i++) mean += buf[i];
    mean /= len;
    let e0 = 0;
    for (let i = 0; i < len; i++) { const x = buf[i] - mean; e0 += x * x; }
    if (e0 < 1e-10) return { f0: 0, clarity: 0 };

    let bestLag = 0, bestR = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let num = 0, eA = 0, eB = 0;
      const n = len - lag;
      for (let i = 0; i < n; i++) {
        const a = buf[i] - mean, b = buf[i + lag] - mean;
        num += a * b; eA += a * a; eB += b * b;
      }
      const r = (eA > 1e-12 && eB > 1e-12) ? (num / Math.sqrt(eA * eB)) : 0;
      if (r > bestR) { bestR = r; bestLag = lag; }
    }
    return bestLag > 0 ? { f0: sr / bestLag, clarity: bestR } : { f0: 0, clarity: 0 };
  }

  function diarizeStereoAudio(left, right, sampleRate, opts) {
    opts = opts || {};
    const numSpeakers = clamp(Math.round(Number(opts.numSpeakers || 2)), 2, 4);
    const winSec = Number(opts.windowSec || 0.25);
    const thresholdDb = Number(opts.thresholdDb ?? -42);
    const len = left.length;
    const duration = len / sampleRate;
    const winSamples = Math.max(256, Math.round(sampleRate * winSec));
    const numFrames = Math.floor(len / winSamples);
    if (numFrames < 2) return { speakers: [], turns: [], lrCorrelation: 1, isNearMono: true };

    const mono = new Float32Array(len);
    const chR = right || left;
    for (let i = 0; i < len; i++) mono[i] = 0.5 * (left[i] + chR[i]);

    let lrCorrelation = 1.0;
    if (left && right && right !== left) {
      let dotLR = 0, eL = 0, eR = 0;
      const stride = Math.max(1, Math.floor(Math.min(left.length, right.length) / 20000));
      for (let i = 0; i < Math.min(left.length, right.length); i += stride) {
        dotLR += left[i] * right[i]; eL += left[i] * left[i]; eR += right[i] * right[i];
      }
      lrCorrelation = (eL > 1e-12 && eR > 1e-12) ? (dotLR / Math.sqrt(eL * eR)) : 1.0;
    }

    const bandFreqs = [120, 220, 420, 800, 1450, 2600];
    const voicedIndices = [];
    const features = [];
    const frameRmsDb = new Float32Array(numFrames).fill(-120);
    const framePanDb = new Float32Array(numFrames);
    const frameClarity = new Float32Array(numFrames);
    const frameLabels = new Int32Array(numFrames).fill(-1);

    const dsStride = Math.max(1, Math.round(sampleRate / 8000));
    const dsSr = sampleRate / dsStride;
    const dsLen = Math.min(512, Math.floor(winSamples / dsStride));
    const tmpBuf = new Float32Array(dsLen);

    for (let f = 0; f < numFrames; f++) {
      const s0 = f * winSamples;
      let sumSq = 0, eL = 0, eR = 0;
      for (let i = 0; i < winSamples; i++) {
        const v = mono[s0 + i]; sumSq += v * v;
        const lv = left[s0 + i], rv = chR[s0 + i];
        eL += lv * lv; eR += rv * rv;
      }
      const rmsDb = linToDb(Math.sqrt(sumSq / winSamples));
      frameRmsDb[f] = rmsDb;
      const panDb = 10 * Math.log10((eL + 1e-12) / (eR + 1e-12));
      framePanDb[f] = panDb;
      if (rmsDb < thresholdDb) continue;

      for (let i = 0; i < dsLen; i++) tmpBuf[i] = mono[s0 + i * dsStride];
      const pitch = estimatePitchF0(tmpBuf, dsLen, dsSr);
      frameClarity[f] = pitch.clarity;

      const energies = new Float64Array(bandFreqs.length);
      let totalE = 0, weightedF = 0;
      for (let b = 0; b < bandFreqs.length; b++) {
        const e = goertzelPower(tmpBuf, 0, dsLen, bandFreqs[b], dsSr);
        energies[b] = e; totalE += e;
        weightedF += e * Math.log2(bandFreqs[b]);
      }
      const logTot = Math.log10(totalE + 1e-12);
      const feat = new Float64Array(10);
      for (let b = 0; b < bandFreqs.length; b++) feat[b] = Math.log10(energies[b] + 1e-12) - logTot;
      feat[6] = weightedF / Math.max(1e-12, totalE);
      const lowE = energies[0] + 0.5 * energies[1];
      const midHighE = energies[2] + energies[3] + energies[4] + energies[5];
      feat[7] = Math.log10((midHighE + 1e-12) / (lowE + 1e-12));
      feat[8] = Math.log2(pitch.clarity > 0.30 && pitch.f0 >= 80 && pitch.f0 <= 310 ? pitch.f0 : 160);
      feat[9] = panDb;
      voicedIndices.push(f);
      features.push(feat);
    }

    if (voicedIndices.length === 0) return { speakers: [], turns: [], lrCorrelation: Math.round(lrCorrelation * 1000) / 1000, isNearMono: true };
    const K = Math.min(numSpeakers, voicedIndices.length);
    const D = 10;

    const mean = new Float64Array(D), std = new Float64Array(D);
    for (const v of features) for (let d = 0; d < D; d++) mean[d] += v[d];
    for (let d = 0; d < D; d++) mean[d] /= features.length;
    for (const v of features) for (let d = 0; d < D; d++) { const x = v[d] - mean[d]; std[d] += x * x; }
    for (let d = 0; d < D; d++) std[d] = Math.sqrt(std[d] / features.length) || 1;

    // Detect whether stereo file has real L/R speaker pan spread (> 0.25 dB std)
    const hasStereoPan = std[9] > 0.25;
    const isNearMono = !hasStereoPan && lrCorrelation > 0.95;
    // Feature weights: when subtle/strong stereo pan exists, combine pan + pitch + formants; on pure mono, zero out pan!
    const weights = hasStereoPan
      ? [0.8, 0.8, 0.6, 0.6, 0.5, 0.5, 1.0, 1.2, 1.4, 3.8]
      : [1.2, 1.1, 0.9, 0.8, 0.7, 0.7, 1.5, 1.8, 2.5, 0.0];

    const norm = features.map(v => {
      const n = new Float64Array(D);
      for (let d = 0; d < D; d++) n[d] = ((v[d] - mean[d]) / std[d]) * weights[d];
      return n;
    });
    const distSq = (a, b) => { let s = 0; for (let d = 0; d < D; d++) { const x = a[d] - b[d]; s += x * x; } return s; };

    let firstIdx = 0;
    const seedDim = hasStereoPan ? 9 : 8;
    for (let i = 1; i < features.length; i++) if (features[i][seedDim] < features[firstIdx][seedDim]) firstIdx = i;
    const centroids = [Float64Array.from(norm[firstIdx])];
    while (centroids.length < K) {
      let bestIdx = 0, bestD = -1;
      for (let i = 0; i < norm.length; i++) {
        let minD = Infinity;
        for (const c of centroids) { const d = distSq(norm[i], c); if (d < minD) minD = d; }
        if (minD > bestD) { bestD = minD; bestIdx = i; }
      }
      centroids.push(Float64Array.from(norm[bestIdx]));
    }

    const assign = new Int32Array(norm.length);
    for (let iter = 0; iter < 30; iter++) {
      let changed = false;
      for (let i = 0; i < norm.length; i++) {
        let bestK = 0, bestD = Infinity;
        for (let k = 0; k < K; k++) {
          const d = distSq(norm[i], centroids[k]);
          if (d < bestD) { bestD = d; bestK = k; }
        }
        if (assign[i] !== bestK) { assign[i] = bestK; changed = true; }
      }
      if (!changed && iter > 0) break;
      const sums = Array.from({ length: K }, () => new Float64Array(D));
      const counts = new Int32Array(K);
      for (let i = 0; i < norm.length; i++) {
        const k = assign[i]; counts[k]++;
        for (let d = 0; d < D; d++) sums[k][d] += norm[i][d];
      }
      for (let k = 0; k < K; k++) if (counts[k] > 0) for (let d = 0; d < D; d++) centroids[k][d] = sums[k][d] / counts[k];
    }

    // Compute per-cluster mean panDb for center-pan overlap detection
    const clusterPanMean = new Float64Array(K);
    const clusterCount = new Int32Array(K);
    for (let i = 0; i < voicedIndices.length; i++) {
      clusterPanMean[assign[i]] += framePanDb[voicedIndices[i]];
      clusterCount[assign[i]]++;
    }
    for (let k = 0; k < K; k++) if (clusterCount[k] > 0) clusterPanMean[k] /= clusterCount[k];
    const panSep = K >= 2 ? Math.abs(clusterPanMean[0] - clusterPanMean[1]) : 0;
    const panMid = K >= 2 ? 0.5 * (clusterPanMean[0] + clusterPanMean[1]) : 0;

    const voicedRms = voicedIndices.map(f => frameRmsDb[f]).sort((a, b) => a - b);
    const highRmsThresh = voicedRms[Math.floor(voicedRms.length * 0.72)] ?? -22;

    const OVERLAP_LABEL = K;
    for (let i = 0; i < voicedIndices.length; i++) {
      const f = voicedIndices[i];
      // Center-pan + high-RMS overlap burst (two panned speakers talking/laughing together!)
      const isPanOverlap = hasStereoPan && panSep > 0.8 && frameRmsDb[f] >= highRmsThresh && Math.abs(framePanDb[f] - panMid) < panSep * 0.30;
      frameLabels[f] = isPanOverlap ? OVERLAP_LABEL : assign[i];
    }

    // Pause-aware utterance smoothing
    const smoothed = new Int32Array(frameLabels);
    let uStart = -1;
    for (let f = 0; f <= numFrames; f++) {
      const isVoiced = f < numFrames && frameLabels[f] >= 0;
      if (isVoiced && uStart < 0) uStart = f;
      else if (!isVoiced && uStart >= 0) {
        const uEnd = f, uLen = uEnd - uStart;
        const counts = new Int32Array(K + 1);
        for (let j = uStart; j < uEnd; j++) counts[frameLabels[j]]++;
        if (counts[OVERLAP_LABEL] >= Math.max(3, Math.floor(uLen * 0.35))) {
          for (let j = uStart; j < uEnd; j++) smoothed[j] = OVERLAP_LABEL;
        } else if (uLen <= 18) {
          let bestK = 0;
          for (let k = 1; k < K; k++) if (counts[k] > counts[bestK]) bestK = k;
          for (let j = uStart; j < uEnd; j++) smoothed[j] = bestK;
        } else {
          for (let j = uStart; j < uEnd; j++) {
            const w0 = Math.max(uStart, j - 6), w1 = Math.min(uEnd - 1, j + 6);
            const wc = new Int32Array(K + 1);
            for (let m = w0; m <= w1; m++) wc[frameLabels[m]]++;
            if (wc[OVERLAP_LABEL] >= 4) smoothed[j] = OVERLAP_LABEL;
            else {
              let bestK = 0;
              for (let k = 1; k < K; k++) if (wc[k] > wc[bestK]) bestK = k;
              smoothed[j] = bestK;
            }
          }
        }
        uStart = -1;
      }
    }

    // v4.1: Bridge short silence pauses (<= 0.85s) between identical speakers so short opening words
    // (like "Zeker!" at 11.0s before a 0.25s-0.75s breath) stay attached to the turn onset!
    const maxBridgeFrames = Math.max(1, Math.round(0.85 / winSec));
    let pStart = -1;
    for (let f = 0; f <= numFrames; f++) {
      const isSil = f < numFrames && smoothed[f] < 0;
      if (isSil && pStart < 0) pStart = f;
      else if (!isSil && pStart >= 0) {
        const pLen = f - pStart;
        if (pLen <= maxBridgeFrames && pStart > 0 && f < numFrames) {
          const prevLbl = smoothed[pStart - 1];
          const nextLbl = smoothed[f];
          if (prevLbl >= 0 && prevLbl < K && prevLbl === nextLbl) {
            for (let j = pStart; j < f; j++) smoothed[j] = prevLbl;
          }
        }
        pStart = -1;
      }
    }

    const orderMap = new Map();
    const letters = ['A', 'B', 'C', 'D'];
    for (let f = 0; f < numFrames; f++) {
      const k = smoothed[f];
      if (k >= 0 && k < K && !orderMap.has(k)) orderMap.set(k, orderMap.size);
    }

    const turns = [];
    let curSpk = null, curStart = 0;
    for (let f = 0; f < numFrames; f++) {
      const rawK = smoothed[f];
      const spkId = rawK === OVERLAP_LABEL ? 'overlap' : (rawK >= 0 && orderMap.has(rawK) ? ('spk_' + letters[orderMap.get(rawK)]) : null);
      const t = f * winSec;
      if (spkId !== curSpk) {
        if (f > 0) turns.push({ start: Math.round(curStart * 100) / 100, end: Math.round(t * 100) / 100, speakerId: curSpk });
        curSpk = spkId;
        curStart = t;
      }
    }
    turns.push({ start: Math.round(curStart * 100) / 100, end: Math.round(duration * 100) / 100, speakerId: curSpk });

    const totalVoicedSec = turns.filter(t => t.speakerId && t.speakerId !== 'overlap').reduce((a, t) => a + (t.end - t.start), 0) || 1;
    const speakers = [];
    for (let i = 0; i < orderMap.size; i++) {
      const id = 'spk_' + letters[i];
      const spkTurns = turns.filter(t => t.speakerId === id);
      const talkSec = spkTurns.reduce((a, t) => a + (t.end - t.start), 0);
      let bestTurn = spkTurns[0] || { start: 0, end: Math.min(2, duration) };
      for (const t of spkTurns) if ((t.end - t.start) > (bestTurn.end - bestTurn.start)) bestTurn = t;
      speakers.push({
        id,
        name: 'Speaker ' + letters[i],
        talkSec: Math.round(talkSec * 10) / 10,
        talkPct: Math.round((talkSec / totalVoicedSec) * 100),
        sampleStart: bestTurn.start,
        sampleEnd: Math.min(bestTurn.end, bestTurn.start + 2.2)
      });
    }

    return { speakers, turns, lrCorrelation: Math.round(lrCorrelation * 1000) / 1000, isNearMono };
  }

  function speakerTurnsToCameraCuts(turns, speakerToCam, wideCamId, totalDuration, minHoldSec) {
    minHoldSec = clamp(Number(minHoldSec ?? 2.0), 0.5, 15);
    const cuts = [];
    let currentCam = null, lastSwitch = -999;
    const fallback = wideCamId || Object.values(speakerToCam || {}).find(Boolean) || null;
    if (!fallback) return [];

    // v4.1: Merge same-speaker turns separated by brief silence (<= 1.0s) so camera switches snap to first word
    const mergedTurns = [];
    for (const t of (turns || [])) {
      const prev = mergedTurns[mergedTurns.length - 1];
      if (prev && t.speakerId && prev.speakerId === t.speakerId && (t.start - prev.end) <= 1.0) {
        prev.end = t.end;
      } else if (t.speakerId) {
        mergedTurns.push({ start: t.start, end: t.end, speakerId: t.speakerId });
      }
    }

    const hold = clamp(Number(minHoldSec ?? 3.5), 1.0, 15);
    for (const turn of mergedTurns) {
      const dur = turn.end - turn.start;
      let target = null;
      if (turn.speakerId === 'overlap' && wideCamId && dur >= 0.75) target = wideCamId;
      else if (turn.speakerId && speakerToCam[turn.speakerId] && dur >= 1.25) target = speakerToCam[turn.speakerId];
      else if (!turn.speakerId && wideCamId && dur >= 2.0) target = wideCamId;
      if (!target) continue;

      if (!currentCam) {
        currentCam = target;
        cuts.push({ id: uid('cc'), start: 0, camId: currentCam });
        lastSwitch = 0;
      } else if (target !== currentCam && (turn.start - lastSwitch) >= hold) {
        currentCam = target;
        cuts.push({ id: uid('cc'), start: Math.round(turn.start * 100) / 100, camId: currentCam });
        lastSwitch = turn.start;
      }
    }
    return normalizeCameraCuts(cuts, totalDuration, fallback);
  }


  // =========================================================================
  // v6.3: line-based transcript editing, caption <-> transcript sync, transcript exports
  // =========================================================================
  /**
   * Cluster transcript words into natural LINES inside speaker blocks — the same rules as the caption cues
   * (sentence end, <= maxChars / maxWords, pause > maxGapSec) but in SOURCE time and including cut words, so a
   * transcript line normally equals one C1 caption. names[i] = speaker of word i ('' = unknown).
   * Returns [{ from, to, start, end, speaker, block }].
   */
  function clusterTranscriptLines(words, names, opts) {
    opts = opts || {};
    const maxChars = opts.maxChars || 42, maxWords = opts.maxWords || 8, maxGap = opts.maxGapSec || 0.75, blockGap = opts.blockGapSec || 1.8;
    const lines = [];
    let cur = null, block = -1, prevSpk = null;
    (words || []).forEach((w, i) => {
      const spk = (names && names[i]) || '';
      const prev = i > 0 ? words[i - 1] : null;
      const newBlock = i === 0 || spk !== prevSpk || (prev && w.start - prev.end > blockGap);
      if (newBlock) block++;
      const gap = prev ? w.start - prev.end : 0;
      const len = cur ? cur.chars + 1 + String(w.text || '').length : 0;
      const endSentence = cur && /[.!?…]["')\]]?$/.test(String(prev && prev.text || ''));
      if (!cur || newBlock || len > maxChars || (cur.to - cur.from + 1) >= maxWords || gap > maxGap || endSentence) {
        cur = { from: i, to: i, start: w.start, end: w.end, speaker: spk, block, chars: String(w.text || '').length };
        lines.push(cur);
      } else { cur.to = i; cur.end = w.end; cur.chars = len; }
      prevSpk = spk;
    });
    return lines.map(l => ({ from: l.from, to: l.to, start: l.start, end: l.end, speaker: l.speaker, block: l.block }));
  }

  /** Split edited line text into words (whitespace), keeping punctuation attached. */
  function splitLineWords(text) { return String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean); }

  /**
   * Replace the words at indices idxs (ascending; may skip cut words in between) with newText.
   * Same word count -> texts updated in place (ids + timings kept). Otherwise the new words are spread over the
   * replaced words' own speaking time (gaps and skipped words stay untouched), weighted by word length.
   * Returns { words, changed, from, to } — a NEW array; the speaker of the first replaced word is kept.
   */
  function replaceWordRun(words, idxs, newText, opts) {
    opts = opts || {};
    const list = Array.isArray(words) ? words : [];
    const ids = (idxs || []).filter(i => i >= 0 && i < list.length).sort((a, b) => a - b);
    const toks = splitLineWords(newText);
    if (!ids.length || !toks.length) return { words: list, changed: false };
    const olds = ids.map(i => list[i]);
    if (toks.length === olds.length) {
      if (toks.every((t, k) => t === olds[k].text)) return { words: list, changed: false, from: ids[0], to: ids[ids.length - 1] };
      const out = list.slice();
      ids.forEach((i, k) => { out[i] = Object.assign({}, list[i], { text: toks[k] }); });
      return { words: out, changed: true, from: ids[0], to: ids[ids.length - 1], inPlace: true };
    }
    // speaking-time slots of the replaced words
    const slots = olds.map(w => ({ s: Number(w.start) || 0, e: Math.max(Number(w.end) || 0, (Number(w.start) || 0) + 0.02) }));
    const total = slots.reduce((a, b) => a + (b.e - b.s), 0) || 0.02;
    const weights = toks.map(t => Math.max(1, t.length) + 1);
    const wsum = weights.reduce((a, b) => a + b, 0);
    const mapT = x => {               // cumulative speaking time -> absolute time
      let acc = 0;
      for (const sl of slots) { const d = sl.e - sl.s; if (x <= acc + d + 1e-9) return sl.s + Math.max(0, x - acc); acc += d; }
      return slots[slots.length - 1].e;
    };
    const base = olds[0];
    const mkId = opts.makeId || (k => (base.id || 'w') + '_e' + k + '_' + Math.random().toString(36).slice(2, 6));
    let acc = 0;
    const fresh = toks.map((t, k) => {
      const a = acc, b = acc + total * weights[k] / wsum;
      acc = b;
      const s = Math.round(mapT(a) * 1000) / 1000, e = Math.round(Math.max(mapT(b), s + 0.01) * 1000) / 1000;
      const keep = k < olds.length ? olds[k] : null;
      const w = Object.assign({}, keep || {}, { id: keep && keep.id ? keep.id : mkId(k), text: t, start: s, end: e });
      if (base.speaker && !w.speaker) w.speaker = base.speaker;
      return w;
    });
    const removed = new Set(ids);
    const rest = list.filter((_, i) => !removed.has(i));
    // insert at the first replaced position (words stay time-ordered: fresh words live inside the old words' time)
    const before = ids[0] - 0;
    let insertAt = 0;
    for (let i = 0; i < before; i++) if (!removed.has(i)) insertAt++;
    const out = rest.slice(0, insertAt).concat(fresh, rest.slice(insertAt));
    out.sort((x, y) => (x.start - y.start) || 0);
    const from = out.indexOf(fresh[0]), to = out.indexOf(fresh[fresh.length - 1]);
    return { words: out, changed: true, from, to, inPlace: false };
  }

  /** Indices of the (not cut) transcript words that belong to a caption cue timed in OUTPUT seconds. */
  function cueWordIndices(words, cue, cuts, totalDuration) {
    const out = [];
    if (!cue || !Array.isArray(words)) return out;
    const ids = Array.isArray(cue.words) ? new Set(cue.words.map(w => w && w.id).filter(Boolean)) : null;
    if (ids && ids.size) {
      words.forEach((w, i) => { if (ids.has(w.id) && !isWordCut(w, cuts)) out.push(i); });
      if (out.length) return out;
    }
    const { segments } = computeKeptSegments(totalDuration || 3600, cuts || []);
    const a = Number(cue.start) || 0, b = Number(cue.end) || 0;
    words.forEach((w, i) => {
      if (isWordCut(w, cuts)) return;
      const os = mapSourceToOutput(w.start, segments), oe = mapSourceToOutput(w.end, segments);
      const mid = (os + Math.max(os, oe)) / 2;
      if (mid >= a - 0.02 && mid <= b + 0.02) out.push(i);
    });
    return out;
  }

  /** Words (not cut) with OUTPUT times + speaker names, for transcript exports. */
  function keptOutputWords(words, cuts, totalDuration, names) {
    const { segments } = computeKeptSegments(totalDuration || 3600, cuts || []);
    const out = [];
    (words || []).forEach((w, i) => {
      if (isWordCut(w, cuts)) return;
      const s = mapSourceToOutput(w.start, segments);
      out.push({ id: w.id, text: w.text, start: Math.round(s * 1000) / 1000, end: Math.round(Math.max(s + 0.01, mapSourceToOutput(w.end, segments)) * 1000) / 1000,
        speaker: (names && names[i]) || w.speaker || '' });
    });
    return out;
  }
  function fmtHms(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    const p = n => String(n).padStart(2, '0');
    return (h ? h + ':' : '') + p(m) + ':' + p(ss);
  }
  /**
   * Transcript as text. opts: { speakers: bool, timestamps: bool, names, cuts, duration, title }
   * Speaker turns become paragraphs ("[00:12] Anna: ..."); plain mode = flowing paragraphs only.
   */
  function exportTranscriptText(words, opts) {
    opts = opts || {};
    const kept = keptOutputWords(words, opts.cuts, opts.duration, opts.names);
    if (!kept.length) return '';
    const paras = [];
    let cur = null;
    kept.forEach((w, i) => {
      const prev = i ? kept[i - 1] : null;
      if (!cur || w.speaker !== cur.speaker || (prev && w.start - prev.end > (opts.paraGapSec || 2.5))) { cur = { speaker: w.speaker, start: w.start, words: [] }; paras.push(cur); }
      cur.words.push(w.text);
    });
    const body = paras.map(p => {
      const head = (opts.timestamps ? '[' + fmtHms(p.start) + '] ' : '') + (opts.speakers && p.speaker ? p.speaker + ': ' : '');
      return head + p.words.join(' ');
    }).join('\n\n');
    return (opts.title ? opts.title + '\n\n' : '') + body + '\n';
  }
  /** Word-level transcript JSON (speakers, output + source times) — Podcast Studio re-imports it as a Whisper JSON. */
  function exportTranscriptJson(words, opts) {
    opts = opts || {};
    const kept = keptOutputWords(words, opts.cuts, opts.duration, opts.names);
    const src = new Map((words || []).map(w => [w.id, w]));
    return JSON.stringify({
      generator: 'Podcast Studio ' + (opts.version || 'v6.3'), title: opts.title || '', language: opts.language || '',
      timing: 'output seconds on the edited episode (cuts + take In/Out applied); srcStart/srcEnd = original recording',
      words: kept.map(w => ({ text: w.text, start: w.start, end: w.end, speaker: w.speaker || undefined, srcStart: src.get(w.id) ? src.get(w.id).start : undefined, srcEnd: src.get(w.id) ? src.get(w.id).end : undefined }))
    }, null, 2);
  }

  // =========================================================================
  // 8d. Phase 4: Reusable Show Presets
  // =========================================================================
  const PRESET_SCHEMA = 'podcast-studio-preset-v1';
  /** v6.3: the standard master = YouTube loudness (-14 LUFS integrated) into the transparent -1.0 dBTP Clean Limiter. */
  const DEFAULT_MASTERING = Object.freeze({ masterMode: 'lufs', makeupDb: 0, truePeakCeilingDb: -1.0, highPass80: true, targetLufs: -14 });
  const defaultMastering = () => Object.assign({}, DEFAULT_MASTERING);
  const BUILTIN_PRESETS = [
    {
      id: 'preset_studio_talkshow',
      builtin: true,
      name: 'Studio Talkshow (1080p · YouTube -14 LUFS)',
      mastering: defaultMastering(),
      visual: { bgPreset: 'midnight', bgFit: 'cover', logoPos: 'top-right', logoSize: 16, logoOpacity: 95, showText: false, showWaveform: true, resolution: 1080, multicamFps: 24 },
      captions: { style: 'studio', burnIn: true },
      cameraNames: ['Cam 1 — Host', 'Cam 2 — Guest', 'Cam 3 — Wide'],
      cameraFit: 'cover',
      logoDataUrl: null
    }
  ];

  function serializePreset(preset) {
    return JSON.stringify({
      schema: PRESET_SCHEMA,
      savedAt: new Date().toISOString(),
      id: preset.id || uid('preset'),
      name: String(preset.name || 'Untitled Show Preset'),
      mastering: preset.mastering || defaultMastering(),
      visual: preset.visual || { bgPreset: 'midnight', bgFit: 'cover', logoPos: 'top-right', logoSize: 16, logoOpacity: 95, showText: false, showWaveform: true, resolution: 1080, multicamFps: 24 },
      captions: preset.captions || { style: 'studio', burnIn: true },
      cameraNames: Array.isArray(preset.cameraNames) ? preset.cameraNames : [],
      cameraFit: preset.cameraFit || 'cover',
      micToCam: preset.micToCam || {},
      speakerToCam: preset.speakerToCam || {},
      logoDataUrl: preset.logoDataUrl || null
    }, null, 2);
  }

  function isPresetLikeObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (obj.schema === PRESET_SCHEMA) return true;
    if (typeof obj.schema === 'string' && obj.schema.startsWith('podcast-studio-v')) return false;
    if (obj.preset && typeof obj.preset === 'object') return isPresetLikeObject(obj.preset);
    const hasPresetKey = !!(obj.mastering || obj.visual || obj.captions || obj.logoDataUrl || Array.isArray(obj.cameraNames));
    const looksLikeProject = Array.isArray(obj.tracks) || Array.isArray(obj.cuts) || Array.isArray(obj.cameras);
    return hasPresetKey && !looksLikeProject;
  }

  function deserializePreset(text) {
    const raw = typeof text === 'string' ? JSON.parse(text) : text;
    if (!isPresetLikeObject(raw)) {
      throw new Error('Not a valid Podcast Studio Show Preset file.');
    }
    const obj = (raw.preset && typeof raw.preset === 'object' && !raw.mastering && !raw.visual) ? raw.preset : raw;
    return {
      id: obj.id || uid('preset'),
      builtin: false,
      name: String(obj.name || 'Imported Preset'),
      mastering: Object.assign(defaultMastering(), obj.mastering || {}),
      visual: Object.assign({ bgPreset: 'midnight', bgFit: 'cover', logoPos: 'top-right', logoSize: 16, logoOpacity: 95, showText: false, showWaveform: true, resolution: 1080, multicamFps: 24 }, obj.visual || {}),
      captions: Object.assign({ style: 'studio', burnIn: true }, obj.captions || {}),
      cameraNames: Array.isArray(obj.cameraNames) ? obj.cameraNames : [],
      cameraFit: obj.cameraFit || 'cover',
      micToCam: obj.micToCam || {},
      speakerToCam: obj.speakerToCam || {},
      logoDataUrl: obj.logoDataUrl || null
    };
  }

  /**
   * Smart Load auto-detection for .podcast.json projects, .podcast-preset.json presets,
   * and .srt / .vtt / Whisper .json transcripts.
   */
  function detectAndParseJsonOrTextFile(text, filename) {
    const name = String(filename || '').toLowerCase();
    const trimmed = String(text || '').trim();
    if (!trimmed) throw new Error('File is empty.');

    if (name.endsWith('.srt') || name.endsWith('.vtt') || trimmed.startsWith('WEBVTT') || /^\d+\r?\n\d{2}:\d{2}:\d{2}/.test(trimmed)) {
      return { kind: 'transcript', transcript: parseTranscriptText(trimmed) };
    }

    let obj = null;
    try { obj = JSON.parse(trimmed); } catch {
      throw new Error('Could not parse file as JSON, SRT, or VTT.');
    }

    if (obj && typeof obj.schema === 'string' && SUPPORTED_SCHEMAS.includes(obj.schema)) {
      return { kind: 'project', project: deserializeProject(obj) };
    }
    if (isPresetLikeObject(obj) || name.endsWith('.podcast-preset.json') || name.includes('preset')) {
      try { return { kind: 'preset', preset: deserializePreset(obj) }; } catch {}
    }
    if (obj && (Array.isArray(obj.words) || Array.isArray(obj.segments))) {
      return { kind: 'transcript', transcript: parseTranscriptText(obj) };
    }
    throw new Error('Unrecognized file. Expected a .podcast.json project, .podcast-preset.json preset, or .srt/.vtt/.json transcript.');
  }

  // =========================================================================
  // 8e. Phase 4.1 (v3.1): Smart Whole-Folder Episode Classifier
  // =========================================================================
  function classifyEpisodeFiles(files) {
    const list = Array.from(files || []).filter(f => {
      const n = String(f && f.name || '');
      const rel = String((f && (f.webkitRelativePath || f.relativePath)) || n);
      if (!n || n.startsWith('.') || n.startsWith('._')) return false;
      if (rel.includes('__MACOSX/') || rel.includes('/.')) return false;
      return true;
    });

    const audioAll = [];
    const cameras = [];
    let project = null;
    let preset = null;
    const transcripts = [];
    let logoImage = null;
    let bgImage = null;
    const other = [];

    const audioExts = /\.(wav|mp3|m4a|flac|ogg)$/i;
    const videoExts = /\.(mp4|mov|webm|m4v)$/i;
    const imgExts = /\.(png|jpe?g|webp)$/i;

    for (const f of list) {
      const n = f.name;
      const lower = n.toLowerCase();
      if (lower.endsWith('.podcast-preset.json') || (lower.endsWith('.json') && lower.includes('preset'))) {
        if (!preset) preset = f;
      } else if (lower.endsWith('.podcast.json')) {
        if (!project) project = f;
      } else if (lower.endsWith('.srt') || lower.endsWith('.vtt') || (lower.endsWith('.json') && (lower.includes('transcript') || lower.includes('caption') || lower.includes('whisper')))) {
        transcripts.push(f);
      } else if (audioExts.test(lower)) {
        audioAll.push(f);
      } else if (videoExts.test(lower)) {
        cameras.push(f);
      } else if (imgExts.test(lower)) {
        if (/(logo|badge|icon)/i.test(lower) && !logoImage) logoImage = f;
        else if (/(bg|background|cover|card)/i.test(lower) && !bgImage) bgImage = f;
        else other.push(f);
      } else {
        other.push(f);
      }
    }

    cameras.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const allCameras = cameras.slice();
    const mxfVideos = other.filter(f => /\.mxf$/i.test(f.name));

    let audio = audioAll.slice();
    let skippedStereoAudio = [];
    const isMulti = f => /(rodecaster|poly|14ch|16ch|20ch|multitrack)/i.test(f.name);
    const isStereoOnly = f => /(stereoonly|stereo[-_\s]?only|stereo[-_\s]?mix|mixdown)/i.test(f.name);
    const multiFiles = audioAll.filter(isMulti);
    const stereoFiles = audioAll.filter(f => !isMulti(f) && isStereoOnly(f));
    if (multiFiles.length > 0 && stereoFiles.length > 0) {
      audio = audioAll.filter(f => !stereoFiles.includes(f));
      skippedStereoAudio = stereoFiles;
    }

    transcripts.sort((a, b) => {
      const score = x => x.name.toLowerCase().endsWith('.json') ? 0 : (x.name.toLowerCase().endsWith('.srt') ? 1 : 2);
      return score(a) - score(b);
    });

    return {
      audio,
      skippedStereoAudio,
      cameras: cameras.slice(0, 5),
      allCameras,
      mxfVideos,
      project,
      preset,
      transcript: transcripts[0] || null,
      logoImage,
      bgImage,
      other
    };
  }

  // =========================================================================
  // 8f. Phase 4.1 (v3.1): DaVinci Resolve Timeline Exporters (.otio & .fcpxml)
  // =========================================================================
  function xmlEscape(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function resolveFps(state, opts) {
    const raw = Number(opts?.fps || state?.visual?.multicamFps || 25);
    return (raw === 24 || raw === 25 || raw === 30) ? raw : 25;
  }
  /** 23.976 / 29.97 / 59.94 -> exact 1001 rates; anything else -> an integer rate. */
  function rateFromFps(v) {
    const x = Number(v);
    if (!(x > 0) || !Number.isFinite(x)) return null;
    for (const b of [24, 30, 48, 60, 120]) if (Math.abs(x - b * 1000 / 1001) < 0.005) return { num: b * 1000, den: 1001 };
    return { num: Math.round(x), den: 1 };
  }
  /**
   * v6.2.6: frame rate of the Resolve timeline. Default ('auto') = the cameras' own probed frame rate (majority; the
   * first camera wins a tie). DaVinci Resolve conforms a clip whose rate differs from the timeline FRAME FOR FRAME on
   * XML/OTIO import (a 25p camera on a 24p timeline plays 4% slow), so the picture drifts away from the mic WAVs.
   * opts.fps forces a rate; projects whose cameras were never probed fall back to the multicam render fps.
   */
  function resolveTimelineRate(state, opts) {
    const o = opts && opts.fps;
    if (o && o !== 'auto') { const r = rateFromFps(o); if (r) return r; }
    const all = Array.isArray(state && state.cameras) ? state.cameras : [];
    const vis = all.filter(c => c && !c.hidden);
    const counts = new Map();
    for (const c of (vis.length ? vis : all)) {
      const r = c && c.srcRate;
      if (!(r && Number(r.num) > 0 && Number(r.den) > 0)) continue;
      const g = gcdInt(Math.round(r.num), Math.round(r.den));
      const k = Math.round(r.num) / g + '/' + Math.round(r.den) / g;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    let best = null, bestN = 0;
    // only rates a Resolve timeline can have (a 10 fps screen recording must not set the timeline)
    const RESOLVE_RATES = ['16/1', '18/1', '24000/1001', '24/1', '25/1', '30000/1001', '30/1', '48000/1001', '48/1', '50/1', '60000/1001', '60/1', '72/1', '96000/1001', '96/1', '100/1', '120000/1001', '120/1'];
    for (const [k, n] of counts) if (n > bestN && RESOLVE_RATES.includes(k)) { best = k; bestN = n; }
    if (best) { const [n, d] = best.split('/').map(Number); return { num: n, den: d }; }
    return { num: resolveFps(state, {}), den: 1 };
  }
  /** "25", "24", "2997", "2398" — the FCPXML format-name suffix of a rate. */
  function rateLabel(rate) { return rate.den === 1 ? String(rate.num) : String(Math.round(rate.num / rate.den * 100)); }

  // ---- v6.2.5: source timecode + frame-grid helpers shared by the .otio and .fcpxml exporters ----
  // DaVinci Resolve conforms a timeline clip to its media by NAME and by the file's embedded TIMECODE range.
  // Canon MP4/MOV (tmcd track) and MXF files start at e.g. 01:23:45:12, so a clip that says "source starts at 0"
  // can never link. Every media time below is therefore written in the file's own timecode space.
  function gcdInt(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) { const t = a % b; a = b; b = t; } return a || 1; }
  /** FCPXML rational time string, reduced ("0s", "25s", "125637/25s"). */
  function fcpRat(n, d) {
    n = Math.round(n); d = Math.round(d) || 1;
    if (n === 0) return '0s';
    const g = gcdInt(n, d); n /= g; d /= g;
    return d === 1 ? n + 's' : n + '/' + d + 's';
  }
  /** Video frame rate of a camera file as {num, den} (25/1, 30000/1001…); the timeline fps when it was not probed. */
  function mediaRateOf(cam, fps) {
    const r = cam && cam.srcRate;
    if (r && Number(r.num) > 0 && Number(r.den) > 0) return { num: Math.round(r.num), den: Math.round(r.den) };
    const tc = cam && cam.srcTc;
    if (tc && Number(tc.num) > 0 && Number(tc.den) > 0) return { num: Math.round(tc.num), den: Math.round(tc.den) };
    if (fps && typeof fps === 'object') return { num: fps.num, den: fps.den };
    return { num: Math.round(fps) || 25, den: 1 };
  }
  /** Embedded start timecode of a camera file, in frames of its own video rate (0 = no timecode). */
  function mediaStartFramesOf(cam, rate) {
    const tc = cam && cam.srcTc;
    const f = tc ? Number(tc.frames) : 0;
    if (!(f > 0) || !Number.isFinite(f)) return 0;
    const tn = Number(tc.num) > 0 ? Number(tc.num) : rate.num, td = Number(tc.den) > 0 ? Number(tc.den) : rate.den;
    if (tn * rate.den === rate.num * td) return Math.round(f);
    return Math.round(f * td / tn * rate.num / rate.den);
  }
  /** "HH:MM:SS:FF" for a frame count at a nominal integer timecode base (non-drop). */
  function framesToTc(frames, base) {
    base = Math.max(1, Math.round(base || 25));
    frames = Math.max(0, Math.round(frames || 0));
    const ff = frames % base, s = Math.floor(frames / base);
    const p2 = n => String(n).padStart(2, '0');
    return p2(Math.floor(s / 3600) % 24) + ':' + p2(Math.floor(s / 60) % 60) + ':' + p2(s % 60) + ':' + p2(ff);
  }
  /** file:// URL for an absolute path (each segment percent-encoded), else the fallback string. */
  function fileUrlOf(absPath, fallback) {
    if (typeof absPath === 'string' && absPath.startsWith('/')) return 'file://' + absPath.split('/').map(s => encodeURIComponent(s)).join('/');
    return fallback;
  }
  /** v6.2.6: OTIO target_url. Resolve's OTIO reader strips "file://" but does NOT percent-decode, so
   *  "file:///Volumes/T7%20Shield/..." is opened literally and fails ("Can't open file for reading"). Write the plain
   *  absolute POSIX path (what Resolve itself writes); the bare file name when the path is unknown. */
  function otioTargetOf(absPath, fallback) {
    return (typeof absPath === 'string' && absPath.startsWith('/')) ? absPath : fallback;
  }

  /**
   * One exact plan for both Resolve exporters. Every timeline position is an integer frame of the timeline fps,
   * computed from absolute times (no per-clip rounding drift, no 1-frame overlaps between V1 clips).
   */
  function buildResolvePlan(state, opts) {
    opts = opts || {};
    const rate = resolveTimelineRate(state, opts);
    const fps = rate.num / rate.den;
    const tcBase = Math.max(1, Math.round(fps));
    const F = s => Math.round(s * rate.num / rate.den);
    const duration = Math.max(0.1, Number(state.duration || 0));
    // opts.cuts: the app passes its effective cuts (manual cuts + the take In/Out trim) so Resolve gets the same program
    const cuts = normalizeCuts(Array.isArray(opts.cuts) ? opts.cuts : (state.cuts || []), duration);
    const allCameras = Array.isArray(state.cameras) ? state.cameras : [];
    const visibleCameras = allCameras.filter(c => !c.hidden);
    const cameras = visibleCameras.length > 0 ? visibleCameras : allCameras;
    const camById = Object.fromEntries(allCameras.map(c => [c.id, c]));
    const fallbackCamId = cameras[0] ? cameras[0].id : null;
    const { segments: keptAudioSegs, outputDuration } = computeKeptSegments(duration, cuts);
    const cues = ((Array.isArray(state.customCues) && state.customCues.length > 0)
      ? state.customCues.slice().sort((a, b) => a.start - b.start)
      : buildCaptionCues(state.transcript?.words || [], cuts, duration))
      .filter(c => c && Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end)) && String(c.text || '').trim())
      .sort((a, b) => Number(a.start) - Number(b.start));
    const paths = opts.mediaPaths || {};
    const totalFrames = Math.max(1, F(outputDuration));

    const camInfo = {};
    for (const cam of cameras) {
      const mRate = mediaRateOf(cam, rate);
      const startFrames = mediaStartFramesOf(cam, mRate);
      const mediaFrames = Math.max(1, Math.round((Number(cam.duration) || duration) * mRate.num / mRate.den));
      const mBase = Math.max(1, Math.round(mRate.num / mRate.den));
      camInfo[cam.id] = { rate: mRate, startFrames, mediaFrames, tcText: framesToTc(startFrames, mBase), path: paths[cam.id] || '',
        rateMatches: mRate.num * rate.den === rate.num * mRate.den };
    }
    const camWindow = cam => {
      const tIn = Number(cam.trimIn) || 0, tOut = Number(cam.trimOut) || 0, off = Number(cam.offsetSec) || 0;
      return { tIn, tOut, off, visStart: off + tIn, visEnd: off + Math.max(0.1, (Number(cam.duration) || duration) - tOut) };
    };
    // items -> [{kind:'gap'|'clip', t0, t1, ...}] in timeline frames, contiguous from 0
    const pushItem = (list, it) => {
      if (it.t1 <= it.t0) return;
      const last = list[list.length - 1];
      if (it.kind === 'gap' && last && last.kind === 'gap' && last.t1 === it.t0) { last.t1 = it.t1; return; }
      list.push(it);
    };
    const camItemsFor = (segs, pickCam) => {
      const items = [];
      for (const seg of segs) {
        const segEnd = seg.outStart + (seg.sourceEnd - seg.sourceStart);
        const cam = pickCam(seg);
        const g0 = F(seg.outStart), g1 = F(segEnd);
        if (!cam) { pushItem(items, { kind: 'gap', t0: g0, t1: g1 }); continue; }
        const w = camWindow(cam);
        const effS0 = Math.max(seg.sourceStart, w.visStart);
        const effS1 = Math.min(seg.sourceEnd, w.visEnd);
        if (effS1 - effS0 < 1e-3) { pushItem(items, { kind: 'gap', t0: g0, t1: g1 }); continue; }
        const c0 = Math.max(g0, F(seg.outStart + (effS0 - seg.sourceStart)));
        const c1 = Math.min(g1, F(seg.outStart + (effS1 - seg.sourceStart)));
        pushItem(items, { kind: 'gap', t0: g0, t1: c0 });
        // source second at the clip's first timeline frame (exact frame grid, not the rounded cut time)
        const srcSec = Math.max(w.tIn, effS0 - w.off + (c0 / fps - (seg.outStart + (effS0 - seg.sourceStart))));
        pushItem(items, { kind: 'clip', cam, t0: c0, t1: c1, srcSec });
        pushItem(items, { kind: 'gap', t0: c1, t1: g1 });
      }
      return items;
    };

    let v1 = [];
    const stacks = [];
    if (cameras.length > 0) {
      const { segments: camSegs } = getEffectiveCameraSegments(duration, cuts, state.cameraCuts || [], fallbackCamId);
      v1 = camItemsFor(camSegs, seg => {
        let cam = camById[seg.camId] || cameras[0];
        if (cam && cam.hidden && cameras[0]) cam = cameras[0];
        return cam;
      });
      if (opts.includeCameraStack !== false || opts.multicam) {
        cameras.forEach((cam, idx) => stacks.push({ cam, idx, items: camItemsFor(keptAudioSegs, () => cam) }));
      }
    }

    // ---- audio (the separate mic WAVs; camera scratch audio is sync-only and never exported) ----
    const activeAudioTracks = (state.tracks || []).filter(t => !t.hidden && !t.muted);
    const defaultAudioFile = state.sourceFileName || 'master.wav';
    const audioTracks = activeAudioTracks.length > 0 ? activeAudioTracks : [{ id: 'a1', name: 'Master Audio', sourceFile: defaultAudioFile, sourceChannel1Based: 1, regions: [] }];
    const audio = audioTracks.map((trk, idx) => {
      const file = trk.sourceFile || defaultAudioFile;
      const srcCh1 = trk.sourceChannel1Based || (Array.isArray(trk.channels) && trk.channels.length ? (trk.channels[0] + 1) : 1);
      const items = [];
      const trkClips = ensureTrackClips(trk, duration).slice().sort((a, b) => a.start - b.start);
      for (const seg of keptAudioSegs) {
        for (const cl of trkClips) {
          const cs = Number(cl.start) || 0;
          const ov0 = Math.max(seg.sourceStart, cs);
          const ov1 = Math.min(seg.sourceEnd, cs + (Number(cl.duration) || 0));
          if (ov1 - ov0 < 1e-3) continue;
          const pts = [ov0, ov1];
          for (const reg of (trk.regions || [])) {
            if (reg.start > ov0 + 1e-4 && reg.start < ov1 - 1e-4) pts.push(reg.start);
            if (reg.end > ov0 + 1e-4 && reg.end < ov1 - 1e-4) pts.push(reg.end);
          }
          pts.sort((a, b) => a - b);
          for (let i = 0; i < pts.length - 1; i++) {
            const s0 = pts[i], s1 = pts[i + 1];
            if (s1 - s0 < 1e-3) continue;
            const mid = (s0 + s1) * 0.5;
            let regionMode = null;
            for (const reg of (trk.regions || [])) {
              if (mid >= reg.start && mid <= reg.end) regionMode = (reg.mode === 'duck' && regionMode !== 'mute') ? 'duck' : 'mute';
            }
            const t0 = F(seg.outStart + (s0 - seg.sourceStart)), t1 = F(seg.outStart + (s1 - seg.sourceStart));
            const last = items[items.length - 1];
            const a0 = Math.max(t0, last ? last.t1 : 0);
            if (t1 <= a0) continue;
            const srcSec = Math.max(0, (Number(cl.srcStart) || 0) + (s0 - cs) + (a0 - t0) / fps);
            items.push({ kind: 'clip', t0: a0, t1, srcSec, regionMode, cl,
              gainDb: regionMode === 'mute' ? -60 : (regionMode === 'duck' ? -18 : ((Number(trk.gainDb) || 0) + (Number(cl.gainDb) || 0))) });
          }
        }
      }
      // fill holes with gaps
      const filled = [];
      let cur = 0;
      for (const it of items) { if (it.t0 > cur) filled.push({ kind: 'gap', t0: cur, t1: it.t0 }); filled.push(it); cur = it.t1; }
      // source frame of each clip, clamped so clip end never passes the end of the WAV (frame rounding)
      const availF = Math.max(1, F(Number(trk.sourceDuration) || duration));
      for (const it of filled) if (it.kind === 'clip') it.sF = Math.max(0, Math.min(Math.round(it.srcSec * fps), availF - (it.t1 - it.t0)));
      return { trk, idx, file, srcCh1, items: filled, path: paths['audio:' + file] || '', sourceDuration: Number(trk.sourceDuration) || duration };
    });

    return { fps, rate, tcBase, tlStartFrames: 3600 * tcBase, F, duration, outputDuration, totalFrames, cameras, camInfo, keptAudioSegs, cues, v1, stacks, audio, paths,
      mixedRates: cameras.filter(c => !camInfo[c.id].rateMatches).map(c => c.id) };
  }


  // =========================================================================
  // v6.3: Adobe Premiere Pro export — Final Cut Pro 7 XML (xmeml v5), Premiere's native sequence interchange.
  // Same exact frame plan as the DaVinci Resolve exporters (buildResolvePlan): take In/Out + ripple cuts + camera
  // switches, cameras picture-only (scratch audio is sync-only and never exported), clean mic WAVs on A1…AN.
  // =========================================================================
  function xmlEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  /** xmeml <rate>: integer timebase + NTSC flag (29.97 = 30 + TRUE, 23.976 = 24 + TRUE). */
  function xmemlRate(rate) {
    const ntsc = rate.den === 1001;
    return { timebase: ntsc ? Math.round(rate.num / 1000) : Math.max(1, Math.round(rate.num / rate.den)), ntsc };
  }
  /** file://localhost/<absolute path, each segment percent-encoded> — the form Premiere writes itself. */
  function premierePathUrl(absPath, fallbackName) {
    const enc = seg => encodeURIComponent(seg).replace(/%2C/g, ',').replace(/%40/g, '@').replace(/%2B/g, '+').replace(/%3D/g, '=');
    if (typeof absPath === 'string' && absPath.startsWith('/')) return 'file://localhost' + absPath.split('/').map(enc).join('/');
    return 'file://localhost/' + enc(String(fallbackName || 'media'));
  }
  function premiereFrameSize(state) {
    const cams = (state.cameras || []).filter(c => c && !c.hidden && Number(c.width) > 0 && Number(c.height) > 0);
    const counts = new Map();
    for (const c of cams) { const k = Math.round(c.width) + 'x' + Math.round(c.height); counts.set(k, (counts.get(k) || 0) + 1); }
    let best = null, n = 0;
    for (const [k, v] of counts) if (v > n) { best = k; n = v; }
    if (best) { const [w, h] = best.split('x').map(Number); return { width: w, height: h }; }
    const res = Number(state.visual && state.visual.resolution) || 1080;
    return res >= 2160 ? { width: 3840, height: 2160 } : res >= 1080 ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
  }
  function exportPremiereXml(state, opts) {
    opts = opts || {};
    const P = buildResolvePlan(state, Object.assign({}, opts, { includeCameraStack: opts.includeCameraStack !== false, multicam: false }));
    const fps = P.fps;
    const R = xmemlRate(P.rate);
    const rateXml = (r, ind) => ind + '<rate>\n' + ind + '  <timebase>' + r.timebase + '</timebase>\n' + ind + '  <ntsc>' + (r.ntsc ? 'TRUE' : 'FALSE') + '</ntsc>\n' + ind + '</rate>\n';
    const size = premiereFrameSize(state);
    const title = String(state.title || 'Podcast Studio Sequence');
    const lines = [];
    const out = s => lines.push(s);
    const fileDefined = new Set();
    let clipN = 0;
    const camFileId = cam => 'file-' + String(cam.id).replace(/[^A-Za-z0-9_-]/g, '_');
    const camFileXml = (cam, ind) => {
      const id = camFileId(cam);
      if (fileDefined.has(id)) return ind + '<file id="' + id + '"/>\n';
      fileDefined.add(id);
      const ci = P.camInfo[cam.id];
      const mR = xmemlRate(ci.rate);
      const nm = String(cam.filename || cam.name || cam.id);
      const w = Number(cam.width) || size.width, h = Number(cam.height) || size.height;
      return ind + '<file id="' + id + '">\n'
        + ind + '  <name>' + xmlEsc(nm) + '</name>\n'
        + ind + '  <pathurl>' + xmlEsc(premierePathUrl(ci.path, nm)) + '</pathurl>\n'
        + rateXml(mR, ind + '  ')
        + ind + '  <duration>' + ci.mediaFrames + '</duration>\n'
        + ind + '  <timecode>\n' + rateXml(mR, ind + '    ') + ind + '    <string>' + ci.tcText + '</string>\n' + ind + '    <frame>' + ci.startFrames + '</frame>\n' + ind + '    <displayformat>NDF</displayformat>\n' + ind + '  </timecode>\n'
        + ind + '  <media>\n' + ind + '    <video>\n' + ind + '      <samplecharacteristics>\n' + rateXml(mR, ind + '        ')
        + ind + '        <width>' + w + '</width>\n' + ind + '        <height>' + h + '</height>\n'
        + ind + '        <anamorphic>FALSE</anamorphic>\n' + ind + '        <pixelaspectratio>square</pixelaspectratio>\n' + ind + '        <fielddominance>none</fielddominance>\n'
        + ind + '      </samplecharacteristics>\n' + ind + '    </video>\n' + ind + '  </media>\n'
        + ind + '</file>\n';
    };
    const videoClipXml = (it, trackLabel, ind) => {
      const cam = it.cam;
      const ci = P.camInfo[cam.id];
      const len = it.t1 - it.t0;
      const inF = Math.max(0, Math.round(it.srcSec * fps));
      const durSeq = Math.max(inF + len, Math.round(ci.mediaFrames * fps / (ci.rate.num / ci.rate.den)));
      clipN++;
      return ind + '<clipitem id="clipitem-' + clipN + '">\n'
        + ind + '  <masterclipid>masterclip-' + xmlEsc(camFileId(cam)) + '</masterclipid>\n'
        + ind + '  <name>' + xmlEsc(cam.filename || cam.name || cam.id) + '</name>\n'
        + ind + '  <enabled>TRUE</enabled>\n'
        + ind + '  <duration>' + durSeq + '</duration>\n'
        + rateXml(R, ind + '  ')
        + ind + '  <start>' + it.t0 + '</start>\n' + ind + '  <end>' + it.t1 + '</end>\n'
        + ind + '  <in>' + inF + '</in>\n' + ind + '  <out>' + (inF + len) + '</out>\n'
        + camFileXml(cam, ind + '  ')
        + ind + '  <labels><label2>' + (trackLabel === 'V1' ? 'Iris' : 'Lavender') + '</label2></labels>\n'
        + ind + '  <comments><mastercomment1>Podcast Studio · ' + xmlEsc(cam.name || cam.id) + ' · picture only (camera audio not exported)</mastercomment1></comments>\n'
        + ind + '</clipitem>\n';
    };

    out('<?xml version="1.0" encoding="UTF-8"?>');
    out('<!DOCTYPE xmeml>');
    out('<xmeml version="5">');
    out('  <sequence id="sequence-1">');
    out('    <name>' + xmlEsc(title) + '</name>');
    out('    <duration>' + P.totalFrames + '</duration>');
    lines.push(rateXml(R, '    ').replace(/\n$/, ''));
    out('    <timecode>');
    lines.push(rateXml(R, '      ').replace(/\n$/, ''));
    out('      <string>00:00:00:00</string>');
    out('      <frame>0</frame>');
    out('      <displayformat>NDF</displayformat>');
    out('    </timecode>');
    out('    <media>');
    out('      <video>');
    out('        <format>');
    out('          <samplecharacteristics>');
    lines.push(rateXml(R, '            ').replace(/\n$/, ''));
    out('            <width>' + size.width + '</width>');
    out('            <height>' + size.height + '</height>');
    out('            <anamorphic>FALSE</anamorphic>');
    out('            <pixelaspectratio>square</pixelaspectratio>');
    out('            <fielddominance>none</fielddominance>');
    out('            <colordepth>24</colordepth>');
    out('          </samplecharacteristics>');
    out('        </format>');
    const vTracks = [];
    if (P.v1.some(i => i.kind === 'clip')) vTracks.push({ label: 'V1', items: P.v1, enabled: true, name: 'Program (switched)' });
    for (const st of P.stacks) vTracks.push({ label: 'V' + (vTracks.length + 1), items: st.items, enabled: false, name: 'Angle ' + (st.idx + 1) + ' — ' + (st.cam.name || st.cam.id) });
    for (const vt of vTracks) {
      out('        <track>');
      out('          <enabled>' + (vt.enabled ? 'TRUE' : 'FALSE') + '</enabled>');
      out('          <locked>FALSE</locked>');
      for (const it of vt.items) if (it.kind === 'clip') lines.push(videoClipXml(it, vt.label, '          ').replace(/\n$/, ''));
      out('        </track>');
    }
    out('      </video>');
    out('      <audio>');
    out('        <numOutputChannels>2</numOutputChannels>');
    out('        <format>');
    out('          <samplecharacteristics>');
    out('            <depth>' + (opts.bitDepth || 24) + '</depth>');
    out('            <samplerate>' + (state.sampleRate || 48000) + '</samplerate>');
    out('          </samplecharacteristics>');
    out('        </format>');
    out('        <outputs>');
    for (const ch of [1, 2]) out('          <group><index>' + ch + '</index><numchannels>1</numchannels><downmix>0</downmix><channel><index>' + ch + '</index></channel></group>');
    out('        </outputs>');
    const audioMeta = [];
    for (const a of P.audio) {
      const trk = a.trk || {};
      const stereo = Number(trk.channelCount) === 2 || (Array.isArray(trk.channels) && trk.channels.length === 2 && !trk.collapsedDualMono);
      const chList = stereo ? [a.srcCh1, a.srcCh1 + 1] : [a.srcCh1];
      const fid = 'file-aud-' + (a.idx + 1) + '-' + String(a.file).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
      const totalCh = Math.max(chList[chList.length - 1], Number(trk.sourceTotalChannels) || chList.length);
      const fileDur = Math.max(1, Math.round((a.sourceDuration || P.duration) * fps));
      chList.forEach((srcCh, k) => {
        audioMeta.push({ track: (trk.name || ('Audio ' + (a.idx + 1))) + (stereo ? (k ? ' R' : ' L') : ''), file: a.file, channel: srcCh, path: !!a.path });
        out('        <track>');
        out('          <enabled>TRUE</enabled>');
        out('          <locked>FALSE</locked>');
        if (stereo) out('          <outputchannelindex>' + (k + 1) + '</outputchannelindex>');
        for (const it of a.items) {
          if (it.kind !== 'clip') continue;
          clipN++;
          const len = it.t1 - it.t0;
          const gain = Math.pow(10, (Number(it.gainDb) || 0) / 20);
          let fx;
          if (fileDefined.has(fid)) fx = '            <file id="' + fid + '"/>';
          else {
            fileDefined.add(fid);
            fx = '            <file id="' + fid + '">\n'
              + '              <name>' + xmlEsc(a.file) + '</name>\n'
              + '              <pathurl>' + xmlEsc(premierePathUrl(a.path, a.file)) + '</pathurl>\n'
              + rateXml(R, '              ')
              + '              <duration>' + fileDur + '</duration>\n'
              + '              <media>\n                <audio>\n                  <samplecharacteristics>\n                    <depth>' + (opts.bitDepth || 24) + '</depth>\n                    <samplerate>' + (state.sampleRate || 48000) + '</samplerate>\n                  </samplecharacteristics>\n'
              + '                  <channelcount>' + totalCh + '</channelcount>\n                </audio>\n              </media>\n'
              + '            </file>';
          }
          out('          <clipitem id="clipitem-' + clipN + '">');
          out('            <name>' + xmlEsc((trk.name || a.file) + (stereo ? (k ? ' R' : ' L') : '')) + '</name>');
          out('            <enabled>TRUE</enabled>');
          out('            <duration>' + fileDur + '</duration>');
          lines.push(rateXml(R, '            ').replace(/\n$/, ''));
          out('            <start>' + it.t0 + '</start>');
          out('            <end>' + it.t1 + '</end>');
          out('            <in>' + it.sF + '</in>');
          out('            <out>' + (it.sF + len) + '</out>');
          out(fx);
          out('            <sourcetrack><mediatype>audio</mediatype><trackindex>' + srcCh + '</trackindex></sourcetrack>');
          if (Math.abs(gain - 1) > 1e-4) {
            out('            <filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effectcategory>audiolevels</effectcategory><effecttype>audiolevels</effecttype><mediatype>audio</mediatype>'
              + '<parameter authoringApp="PremierePro"><parameterid>level</parameterid><name>Level</name><valuemin>0</valuemin><valuemax>3.98109</valuemax><value>' + gain.toFixed(5) + '</value></parameter></effect></filter>');
          }
          if (it.regionMode) out('            <comments><mastercomment1>' + (it.regionMode === 'mute' ? 'Silenced region (-60 dB)' : 'Ducked region (-18 dB)') + '</mastercomment1></comments>');
          out('          </clipitem>');
        }
        out('        </track>');
      });
    }
    out('      </audio>');
    out('    </media>');
    if (P.cues.length && opts.captionMarkers !== false) {
      for (const cue of P.cues) {
        const a = P.F(cue.start), b = Math.max(a + 1, P.F(cue.end));
        out('    <marker><name>' + xmlEsc(String(cue.text).slice(0, 120)) + '</name><comment>caption</comment><in>' + a + '</in><out>' + b + '</out></marker>');
      }
    }
    out('  </sequence>');
    out('</xmeml>');
    const xml = lines.join('\n') + '\n';
    if (opts.report) {
      opts.report.rate = P.rate; opts.report.timebase = R.timebase; opts.report.ntsc = R.ntsc; opts.report.frames = P.totalFrames;
      opts.report.videoTracks = vTracks.length; opts.report.audioTracks = audioMeta.length; opts.report.audio = audioMeta; opts.report.size = size;
      opts.report.mixedRates = P.mixedRates; opts.report.cues = P.cues.length;
    }
    return xml;
  }
  /** Captions for the Premiere sequence: frame-snapped on the exported timeline, starting at 00:00:00:00. */
  function exportPremiereSrt(state, opts) {
    const P = buildResolvePlan(state, Object.assign({}, opts || {}, { includeCameraStack: false }));
    const cues = P.cues.map(c => { const a = P.F(c.start), b = Math.max(a + 1, P.F(c.end)); return { start: a / P.fps, end: b / P.fps, text: String(c.text) }; });
    return { srt: cues.length ? exportSrt(cues) : '', cueCount: cues.length, fps: P.fps };
  }

  function exportResolveOtio(state, opts) {
    opts = opts || {};
    const P = buildResolvePlan(state, opts);
    const fps = P.fps;
    // OpenTimelineIO JSON exactly as OTIO 0.15-0.18 (and Resolve's built-in OTIO reader) expect:
    // Marker.2 (Marker.1 is the legacy schema whose "range" key the upgrader reads -> null -> whole import fails).
    const RT = (value, rate) => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value });
    const TR = (start, dur, rate, durRate) => ({ OTIO_SCHEMA: 'TimeRange.1', duration: RT(dur, durRate || rate), start_time: RT(start, rate) });
    const gap = frames => ({ OTIO_SCHEMA: 'Gap.1', metadata: {}, name: '', source_range: TR(0, frames, fps), effects: [], markers: [], enabled: true });
    const marker = (name, color, range, meta) => ({ OTIO_SCHEMA: 'Marker.2', metadata: meta || {}, name: String(name), color, marked_range: range, comment: '' });
    const camRef = cam => {
      const ci = P.camInfo[cam.id];
      const fn = cam.filename || ((cam.name || 'camera') + '.mp4');
      return {
        OTIO_SCHEMA: 'ExternalReference.1',
        metadata: { podcastStudio: { sourceTimecode: ci.tcText, mediaRate: ci.rate.num / ci.rate.den } },
        name: fn,
        available_range: TR(ci.startFrames, ci.mediaFrames, ci.rate.num / ci.rate.den),
        available_image_bounds: null,
        target_url: otioTargetOf(ci.path, fn)
      };
    };
    const camClip = (it, extraMeta, markers) => {
      const cam = it.cam, ci = P.camInfo[cam.id];
      const mRate = ci.rate.num / ci.rate.den;
      const srcF = ci.startFrames + Math.round(it.srcSec * mRate);
      return {
        OTIO_SCHEMA: 'Clip.1',
        metadata: Object.assign({ camId: cam.id, podcastStudio: { camId: cam.id, sourceTimecode: framesToTc(srcF, Math.round(mRate)) } }, extraMeta || {}),
        name: cam.name || cam.filename || 'Camera',
        source_range: TR(srcF, it.t1 - it.t0, mRate, fps),
        effects: [],
        markers: markers || [],
        enabled: true,
        media_reference: camRef(cam)
      };
    };
    const track = (name, kind, children, enabled, meta) => ({
      OTIO_SCHEMA: 'Track.1', metadata: meta || {}, name, source_range: null, effects: [], markers: [], enabled: enabled !== false, children, kind
    });

    const tracks = [];
    const usedCue = new Set();
    if (P.cameras.length > 0) {
      const children = P.v1.map(it => {
        if (it.kind === 'gap') return gap(it.t1 - it.t0);
        // captions become clip markers (Resolve imports OTIO markers per clip, in the clip's source time)
        const ci = P.camInfo[it.cam.id];
        const mRate = ci.rate.num / ci.rate.den;
        const srcF0 = ci.startFrames + Math.round(it.srcSec * mRate);
        const ms = [];
        P.cues.forEach((cue, i) => {
          const cf = P.F(cue.start);
          if (usedCue.has(i) || cf < it.t0 || cf >= it.t1) return;
          usedCue.add(i);
          ms.push(marker(cue.text, 'YELLOW', TR(srcF0 + Math.round((cf - it.t0) / fps * mRate), Math.max(1, P.F(cue.end) - cf), mRate, fps),
            { podcastStudio: { type: 'caption', language: state.transcript?.language || 'nl' } }));
        });
        return camClip(it, null, ms);
      });
      tracks.push(track('V1 - Multicam Cut', 'Video', children, true));
      for (const st of P.stacks) {
        tracks.push(track('V' + (st.idx + 2) + ' - ' + (st.cam.name || ('Cam ' + (st.idx + 1))), 'Video',
          st.items.map(it => it.kind === 'gap' ? gap(it.t1 - it.t0) : camClip(it, { podcastStudioStackLayer: st.idx + 2 })), false, { podcastStudio: { role: 'camera-stack' } }));
      }
    } else {
      tracks.push(track('V1 - Podcast Visual', 'Video', [gap(P.totalFrames)], true));
    }

    for (const a of P.audio) {
      const availFrames = Math.max(1, P.F(a.sourceDuration));
      const children = a.items.map(it => {
        if (it.kind === 'gap') return gap(it.t1 - it.t0);
        const sF = it.sF;
        const ms = [];
        if (it.regionMode) ms.push(marker((it.regionMode === 'duck' ? 'Duck -18 dB' : 'Mute -60 dB') + ' (' + (a.trk.name || '') + ')', 'ORANGE', TR(sF, it.t1 - it.t0, fps), { podcastStudio: { mode: it.regionMode } }));
        return {
          OTIO_SCHEMA: 'Clip.1',
          metadata: { trackId: a.trk.id, clipId: (it.cl && it.cl.id) || '', gainDb: it.gainDb, fadeIn: Number(it.cl && it.cl.fadeIn) || 0, fadeOut: Number(it.cl && it.cl.fadeOut) || 0, source_channel_1based: a.srcCh1 },
          name: a.trk.name || ('Audio ' + (a.idx + 1)),
          source_range: TR(sF, it.t1 - it.t0, fps),
          effects: [],
          markers: ms,
          enabled: it.regionMode !== 'mute',
          media_reference: {
            OTIO_SCHEMA: 'ExternalReference.1',
            metadata: { source_channel_1based: a.srcCh1 },
            name: a.file,
            available_range: TR(0, availFrames, fps),
            available_image_bounds: null,
            target_url: otioTargetOf(a.path, a.file)
          }
        };
      });
      tracks.push(track('A' + (a.idx + 1) + ' - ' + (a.trk.name || ('Audio ' + (a.idx + 1))), 'Audio', children, true, { podcastStudio: { sourceChannel: a.srcCh1 } }));
    }

    // captions that fell in a V1 gap (or audio-only projects) + splits -> timeline (stack) markers
    const stackMarkers = [];
    P.cues.forEach((cue, i) => {
      if (usedCue.has(i)) return;
      const cf = P.F(cue.start);
      stackMarkers.push(marker(cue.text, 'YELLOW', TR(cf, Math.max(1, P.F(cue.end) - cf), fps), { podcastStudio: { type: 'caption' } }));
    });
    for (const sp of (state.splits || [])) {
      const outT = mapSourceToOutput(sp.time, P.keptAudioSegs);
      if (outT == null) continue;
      stackMarkers.push(marker(sp.label || 'Split', 'BLUE', TR(P.F(outT), 1, fps), { podcastStudio: { type: 'split' } }));
    }

    const timeline = {
      OTIO_SCHEMA: 'Timeline.1',
      metadata: {
        podcastStudio: {
          generator: 'Podcast Studio v6.2.6',
          fps,
          resolution: Number(state.visual?.resolution || 1080),
          mastering: state.mastering || { masterMode: 'limiter', truePeakCeilingDb: -1.0, highPass80: true }
        }
      },
      name: String(state.title || 'Podcast Studio Timeline'),
      global_start_time: RT(P.tlStartFrames, fps),
      tracks: {
        OTIO_SCHEMA: 'Stack.1',
        metadata: {},
        name: 'tracks',
        source_range: null,
        effects: [],
        markers: stackMarkers,
        enabled: true,
        children: tracks
      }
    };
    return JSON.stringify(timeline, null, 2);
  }

  function exportResolveFcpxml(state, opts) {
    opts = opts || {};
    const P = buildResolvePlan(state, opts);
    const R = P.rate;
    const MC = !!opts.multicam && P.cameras.length > 0;
    const resH = Number(state.visual?.resolution || 1080);
    const resW = resH === 2160 ? 3840 : (resH === 720 ? 1280 : 1920);
    const tlStart = P.tlStartFrames;                  // sequence tcStart 01:00:00:00 (timeline frames)
    const T = frames => fcpRat(frames * R.den, R.num); // timeline frames -> rational seconds (exact for 1001 rates too)
    const camStartRat = (cam, srcSec) => {           // asset-local time: embedded TC + offset, on the media frame grid
      const ci = P.camInfo[cam.id];
      return { num: (ci.startFrames + Math.round(srcSec * ci.rate.num / ci.rate.den)) * ci.rate.den, den: ci.rate.num };
    };
    // rational {num, den} + timeline frames -> "n/ds"
    const ratPlusFrames = (r, frames) => fcpRat(r.num * R.num + frames * R.den * r.den, r.den * R.num);

    const formats = ['    <format id="r1" name="FFVideoFormat' + resH + 'p' + rateLabel(R) + '" frameDuration="' + fcpRat(R.den, R.num) + '" width="' + resW + '" height="' + resH + '"/>'];
    const formatKey = {};
    let nextId = 2;
    const assetsXml = [];
    const camAssetRef = {};
    for (const cam of P.cameras) {
      const ci = P.camInfo[cam.id];
      const w = Number(cam.width) || resW, h = Number(cam.height) || resH;
      const fk = ci.rate.num + '/' + ci.rate.den + '@' + w + 'x' + h;
      if (!formatKey[fk]) {
        formatKey[fk] = 'r' + (nextId++);
        formats.push('    <format id="' + formatKey[fk] + '" frameDuration="' + fcpRat(ci.rate.den, ci.rate.num) + '" width="' + w + '" height="' + h + '"/>');
      }
      const rid = 'r' + (nextId++);
      camAssetRef[cam.id] = rid;
      const fn = cam.filename || ((cam.name || 'camera') + '.mp4');
      // asset name = the file name (Resolve's media-pool conform is name based); start = the file's own timecode.
      // hasAudio="0": camera scratch audio is sync-only — Resolve ignores srcEnable="video" and would otherwise lay every
      // camera's own sound under the mics.
      assetsXml.push('    <asset id="' + rid + '" name="' + xmlEscape(fn) + '" start="' + fcpRat(ci.startFrames * ci.rate.den, ci.rate.num) + '" duration="' + fcpRat(ci.mediaFrames * ci.rate.den, ci.rate.num) + '" hasVideo="1" format="' + formatKey[fk] + '" hasAudio="0" videoSources="1">\n'
        + '      <media-rep kind="original-media" src="' + xmlEscape(fileUrlOf(ci.path, 'file://./' + encodeURIComponent(fn))) + '"/>\n'
        + '    </asset>');
    }
    const audioAssetByFile = {};
    const audioChannelsByFile = {};
    for (const a of P.audio) {
      if (audioAssetByFile[a.file]) continue;
      const rid = 'r' + (nextId++);
      audioAssetByFile[a.file] = rid;
      const chs = Number(a.trk.sourceTotalChannels || (a.file === state.sourceFileName ? state.sourceChannelCount : 0) || a.trk.channelCount || 0);
      audioChannelsByFile[a.file] = chs;
      assetsXml.push('    <asset id="' + rid + '" name="' + xmlEscape(a.file) + '" start="0s" duration="' + T(Math.max(1, P.F(a.sourceDuration))) + '" hasVideo="0" hasAudio="1" audioSources="1"'
        + (chs > 0 ? ' audioChannels="' + chs + '"' : '') + ' audioRate="' + (state.sampleRate || 48000) + '">\n'
        + '      <media-rep kind="original-media" src="' + xmlEscape(fileUrlOf(a.path, 'file://./' + encodeURIComponent(a.file))) + '"/>\n'
        + '    </asset>');
    }

    // v6.2.6: native multicam. One <media><multicam> holds every camera as an angle on the multicam's own clock
    // (multicam frame 0 = program frame 0, each camera already placed at its sync offset); V1 becomes <mc-clip>s that
    // pick an angle with <mc-source srcEnable="video">. The mic WAVs stay ordinary synced audio tracks under it.
    const mcId = MC ? 'r' + (nextId++) : '';
    const mediaXml = [];
    const title = xmlEscape(state.title || 'Podcast Studio Timeline');
    if (MC) {
      const angles = P.stacks.map(st => {
        const cam = st.cam;
        const fn = cam.filename || ((cam.name || 'camera') + '.mp4');
        let items = st.items.filter(it => it.t1 > it.t0);
        if (!items.length) items = [{ kind: 'gap', t0: 0, t1: P.totalFrames }];
        const els = items.map(it => it.kind === 'gap'
          ? '          <gap name="Gap" offset="' + T(it.t0) + '" start="' + T(it.t0) + '" duration="' + T(it.t1 - it.t0) + '"/>'
          : '          <asset-clip ref="' + camAssetRef[cam.id] + '" offset="' + T(it.t0) + '" name="' + xmlEscape(fn) + '" start="' + (s => fcpRat(s.num, s.den))(camStartRat(cam, it.srcSec)) + '" duration="' + T(it.t1 - it.t0) + '" srcEnable="video"/>');
        return '        <mc-angle name="' + xmlEscape(cam.name || ('Cam ' + (st.idx + 1))) + '" angleID="' + xmlEscape(cam.id) + '">\n' + els.join('\n') + '\n        </mc-angle>';
      });
      mediaXml.push('    <media id="' + mcId + '" name="' + title + ' - Multicam">\n'
        + '      <multicam format="r1" tcStart="0s" tcFormat="NDF">\n' + angles.join('\n') + '\n      </multicam>\n'
        + '    </media>');
    }

    // Everything that is not on V1 is a connected clip of the FIRST spine item. A connected clip's offset is in its
    // parent's local time: parentStart + (timeline frame - parent's first frame).
    const first = P.cameras.length > 0 ? (P.v1[0] || { kind: 'gap', t0: 0, t1: P.totalFrames }) : { kind: 'gap', t0: 0, t1: P.totalFrames };
    const parentStart = first.kind === 'clip'
      ? (MC ? { num: first.t0 * R.den, den: R.num } : camStartRat(first.cam, first.srcSec))
      : { num: 0, den: 1 };
    const childOffset = tlFrame => ratPlusFrames(parentStart, tlFrame - first.t0);

    const nested = [];
    const nestedMarkers = [];
    if (P.cameras.length === 0) {
      for (const cue of P.cues) nestedMarkers.push('            <marker start="' + childOffset(P.F(cue.start)) + '" duration="' + T(Math.max(1, P.F(cue.end) - P.F(cue.start))) + '" value="' + xmlEscape(cue.text) + '"/>');
    }
    if (!MC) {
      for (const st of P.stacks) {
        for (const it of st.items) {
          if (it.kind !== 'clip') continue;
          const s = camStartRat(it.cam, it.srcSec);
          nested.push('            <asset-clip ref="' + camAssetRef[it.cam.id] + '" lane="' + (st.idx + 1) + '" offset="' + childOffset(it.t0) + '" name="' + xmlEscape(it.cam.name || ('Cam ' + (st.idx + 1))) + '" start="' + fcpRat(s.num, s.den) + '" duration="' + T(it.t1 - it.t0) + '" srcEnable="video" enabled="0"/>');
        }
      }
    }
    for (const a of P.audio) {
      const arid = audioAssetByFile[a.file];
      for (const it of a.items) {
        if (it.kind !== 'clip') continue;
        // DTD order inside asset-clip: adjust-volume (fades as its params) -> markers -> audio-channel-source
        const inner = [];
        const fi = Number(it.cl && it.cl.fadeIn) || 0, fo = Number(it.cl && it.cl.fadeOut) || 0;
        const amount = it.regionMode === 'mute' ? '-60dB' : (it.regionMode === 'duck' ? '-18dB' : (Math.abs(it.gainDb) > 0.05 ? (Math.round(it.gainDb * 10) / 10) + 'dB' : ''));
        if (amount || fi > 0.01 || fo > 0.01) {
          const fades = (fi > 0.01 ? '<fadeIn type="easeIn" duration="' + T(Math.max(1, P.F(fi))) + '"/>' : '') + (fo > 0.01 ? '<fadeOut type="easeOut" duration="' + T(Math.max(1, P.F(fo))) + '"/>' : '');
          inner.push('              <adjust-volume' + (amount ? ' amount="' + amount + '"' : '') + (fades ? '>\n                <param name="amount">' + fades + '</param>\n              </adjust-volume>' : '/>'));
        }
        const sF = it.sF;
        if (it.regionMode) inner.push('              <marker start="' + T(sF) + '" duration="' + T(it.t1 - it.t0) + '" value="' + (it.regionMode === 'duck' ? 'Duck -18 dB' : 'Mute -60 dB') + ' (' + xmlEscape(a.trk.name) + ')"/>');
        // PolyWAV: pick the mic's channel. Mono WAVs get no channel element (Resolve: 'Invalid audio source reference').
        if (a.srcCh1 > 1 || Number(audioChannelsByFile[a.file]) > 1) inner.push('              <audio-channel-source srcCh="' + a.srcCh1 + '" role="dialogue"/>');
        const open = '            <asset-clip ref="' + arid + '" lane="' + (-(a.idx + 1)) + '" offset="' + childOffset(it.t0) + '" name="' + xmlEscape(a.trk.name || ('Audio ' + (a.idx + 1))) + '" start="' + T(sF) + '" duration="' + T(it.t1 - it.t0) + '" audioRole="dialogue"' + (it.regionMode === 'mute' ? ' enabled="0"' : '');
        nested.push(inner.length ? open + '>\n' + inner.join('\n') + '\n            </asset-clip>' : open + '/>');
      }
    }

    const spineItems = [];
    if (P.cameras.length > 0) {
      const usedCue = new Set();
      P.v1.forEach((it, idx) => {
        const markers = [];
        const anchors = idx === 0 ? nested.slice() : [];
        if (idx === 0) markers.push(...nestedMarkers);
        if (it.kind === 'clip') {
          const s = MC ? { num: it.t0 * R.den, den: R.num } : camStartRat(it.cam, it.srcSec);
          P.cues.forEach((cue, i) => {
            const cf = P.F(cue.start);
            if (usedCue.has(i) || cf < it.t0 || cf >= it.t1) return;
            usedCue.add(i);
            markers.push('            <marker start="' + ratPlusFrames(s, cf - it.t0) + '" duration="' + T(Math.max(1, P.F(cue.end) - cf)) + '" value="' + xmlEscape(cue.text) + '"/>');
          });
        }
        const kids = anchors.concat(markers);
        let open, close;
        if (it.kind === 'clip' && MC) {
          open = '          <mc-clip ref="' + mcId + '" offset="' + T(tlStart + it.t0) + '" name="' + xmlEscape(it.cam.name || 'Camera') + '" start="' + T(it.t0) + '" duration="' + T(it.t1 - it.t0) + '">';
          spineItems.push(open + '\n            <mc-source angleID="' + xmlEscape(it.cam.id) + '" srcEnable="video"/>' + (kids.length ? '\n' + kids.join('\n') : '') + '\n          </mc-clip>');
          return;
        }
        if (it.kind === 'clip') {
          const s = camStartRat(it.cam, it.srcSec);
          open = '          <asset-clip ref="' + camAssetRef[it.cam.id] + '" offset="' + T(tlStart + it.t0) + '" name="' + xmlEscape(it.cam.name || 'Camera') + '" start="' + fcpRat(s.num, s.den) + '" duration="' + T(it.t1 - it.t0) + '" srcEnable="video"';
          close = '          </asset-clip>';
        } else {
          open = '          <gap name="Gap" offset="' + T(tlStart + it.t0) + '" start="' + (idx === 0 ? '0s' : T(tlStart + it.t0)) + '" duration="' + T(it.t1 - it.t0) + '"';
          close = '          </gap>';
        }
        spineItems.push(kids.length ? open + '>\n' + kids.join('\n') + '\n' + close : open + '/>');
      });
    } else {
      spineItems.push('          <gap name="Podcast Timeline" offset="' + T(tlStart) + '" start="0s" duration="' + T(P.totalFrames) + '">\n' + nested.concat(nestedMarkers).join('\n') + '\n          </gap>');
    }

    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE fcpxml>',
      '<fcpxml version="1.10">',
      '  <resources>',
      ...formats,
      ...assetsXml,
      ...mediaXml,
      '  </resources>',
      '  <library>',
      '    <event name="' + title + '">',
      '      <project name="' + title + (MC ? ' (Multicam)' : '') + '">',
      '        <sequence format="r1" tcStart="' + T(tlStart) + '" tcFormat="NDF" duration="' + T(P.totalFrames) + '" audioLayout="stereo" audioRate="' + ((state.sampleRate || 48000) >= 48000 ? '48k' : '44.1k') + '">',
      '          <spine>',
      ...spineItems,
      '          </spine>',
      '        </sequence>',
      '      </project>',
      '    </event>',
      '  </library>',
      '</fcpxml>',
      ''
    ].join('\n');
  }

  /**
   * v6.2.6: captions for a Resolve SUBTITLE track, timed on the exported Resolve timeline (same cuts, take trim and
   * frame grid as the .otio/.fcpxml) and offset to its 01:00:00:00 start, so Media Pool > right-click the .srt >
   * "Insert Selected Subtitles to Timeline Using Timecode" drops every caption on the right frame. (Resolve imports
   * neither FCPXML/OTIO markers nor FCPXML caption cards as subtitles.)
   */
  function exportResolveSrt(state, opts) {
    opts = opts || {};
    const P = buildResolvePlan(state, Object.assign({}, opts, { includeCameraStack: false, multicam: false }));
    const startHour = opts.startHour == null ? 1 : Math.max(0, Number(opts.startHour) || 0);
    const base = P.tcBase;
    const tcOf = f => {                               // timeline frame -> timecode label -> SRT time (label-exact)
      const all = startHour * 3600 * base + Math.max(0, f);
      const ff = all % base, sec = Math.floor(all / base);
      const p = (n, w) => String(n).padStart(w || 2, '0');
      return p(Math.floor(sec / 3600)) + ':' + p(Math.floor(sec / 60) % 60) + ':' + p(sec % 60) + ',' + p(Math.min(999, Math.round(ff * 1000 / base)), 3);
    };
    const out = [];
    let n = 0, lastEnd = -1;
    for (const c of P.cues) {
      let f0 = Math.max(P.F(c.start), lastEnd), f1 = Math.min(P.totalFrames, Math.max(P.F(c.end), f0 + 1));
      if (f1 <= f0) continue;
      lastEnd = f1;
      out.push((++n) + '\n' + tcOf(f0) + ' --> ' + tcOf(f1) + '\n' + String(c.text).trim() + '\n');
    }
    return { srt: out.join('\n'), cueCount: n, fps: P.fps, startTc: framesToTc(startHour * 3600 * base, base) };
  }

  // ---- v6.2.5: embedded timecode of MP4 / MOV camera files, read from the moov header only (zero-copy) ----
  // src = { size, read(offset, length) -> Promise<Uint8Array> }. Returns
  // { video: {num, den, fps}, timecode: {frames, num, den, base, drop, text} | null } or null when not ISO-BMFF.
  async function probeMp4SourceInfo(src) {
    const be32 = (b, o) => ((b[o] * 16777216) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]);
    const be64 = (b, o) => be32(b, o) * 4294967296 + be32(b, o + 4);
    const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
    let pos = 0, moov = null, guard = 0;
    while (pos + 8 <= src.size && guard++ < 10000) {
      const h = await src.read(pos, 16);
      if (h.length < 8) break;
      let size = be32(h, 0); const type = fourcc(h, 4); let hdr = 8;
      if (size === 1) { if (h.length < 16) break; size = be64(h, 8); hdr = 16; } else if (size === 0) size = src.size - pos;
      if (guard === 1 && !/^(ftyp|wide|free|mdat|moov|skip|pnot|uuid)$/.test(type)) return null;
      if (size < hdr) break;
      if (type === 'moov') {
        if (size > 256 * 1024 * 1024) throw new Error('moov too large');
        moov = await src.read(pos + hdr, size - hdr);
        break;
      }
      pos += size;
    }
    if (!moov) return null;
    const boxes = (b, s, e) => {
      const out = [];
      let p = s;
      while (p + 8 <= e) {
        let size = be32(b, p); const type = fourcc(b, p + 4); let hdr = 8;
        if (size === 1) { size = be64(b, p + 8); hdr = 16; } else if (size === 0) size = e - p;
        if (size < hdr || p + size > e) break;
        out.push({ type, s: p + hdr, e: p + size });
        p += size;
      }
      return out;
    };
    const child = (b, box, type) => box && boxes(b, box.s, box.e).find(x => x.type === type);
    let video = null, tcTrack = null;
    for (const trak of boxes(moov, 0, moov.length).filter(x => x.type === 'trak')) {
      const mdia = child(moov, trak, 'mdia');
      const mdhd = child(moov, mdia, 'mdhd'), hdlr = child(moov, mdia, 'hdlr');
      if (!mdhd || !hdlr) continue;
      const handler = fourcc(moov, hdlr.s + 8);
      const timescale = moov[mdhd.s] === 1 ? be32(moov, mdhd.s + 20) : be32(moov, mdhd.s + 12);
      const stbl = child(moov, child(moov, mdia, 'minf'), 'stbl');
      if (!stbl) continue;
      if (handler === 'vide' && !video) {
        const stts = child(moov, stbl, 'stts');
        if (stts && be32(moov, stts.s + 4) > 0) {
          // dominant sample delta (VFR-safe): the entry covering the most samples
          let best = 0, delta = 0;
          const n = be32(moov, stts.s + 4);
          for (let i = 0; i < n && stts.s + 16 + i * 8 <= stts.e; i++) {
            const cnt = be32(moov, stts.s + 8 + i * 8), d = be32(moov, stts.s + 12 + i * 8);
            if (cnt > best && d > 0) { best = cnt; delta = d; }
          }
          if (timescale > 0 && delta > 0) {
            let num = timescale, den = delta;
            const g = gcdInt(num, den); num /= g; den /= g;
            const fpsF = num / den;
            for (const [n2, d2] of [[24000, 1001], [30000, 1001], [60000, 1001]]) { if (Math.abs(fpsF - n2 / d2) < 0.0005) { num = n2; den = d2; } }
            video = { num, den, fps: num / den };
          }
        }
      } else if (handler === 'tmcd' && !tcTrack) {
        const stsd = child(moov, stbl, 'stsd');
        if (!stsd || stsd.s + 8 + 33 > stsd.e) continue;   // tmcd entry is 34 bytes (Canon)
        const ent = stsd.s + 8;                           // first sample entry
        if (fourcc(moov, ent + 4) !== 'tmcd') continue;
        const flags = be32(moov, ent + 20), tScale = be32(moov, ent + 24), fDur = be32(moov, ent + 28), nFrames = moov[ent + 32];
        const stco = child(moov, stbl, 'stco'), co64 = child(moov, stbl, 'co64');
        let off = -1;
        if (stco && be32(moov, stco.s + 4) > 0) off = be32(moov, stco.s + 8);
        else if (co64 && be32(moov, co64.s + 4) > 0) off = be64(moov, co64.s + 8);
        if (off < 0 || off + 4 > src.size || !(tScale > 0) || !(fDur > 0)) continue;
        const sample = await src.read(off, 4);
        if (sample.length < 4) continue;
        let num = tScale, den = fDur; const g = gcdInt(num, den); num /= g; den /= g;
        const base = nFrames || Math.round(num / den);
        tcTrack = { frames: be32(sample, 0), num, den, base, drop: !!(flags & 1) };
      }
    }
    let timecode = null;
    if (tcTrack) timecode = Object.assign(tcTrack, { text: framesToTc(tcTrack.frames, tcTrack.base) + (tcTrack.drop ? ' DF' : '') });
    return { kind: 'mp4', video, timecode };
  }

  // =========================================================================
  // 9. Project Serialization (.podcast.json v2, backward-compatible with v1)
  // =========================================================================
  /** v6.2.5: embedded camera timecode {frames, num, den, base, drop, text} kept in the project for Resolve exports. */
  function sanitizeSrcTc(tc) {
    if (!tc || typeof tc !== 'object') return undefined;
    const frames = Math.round(Number(tc.frames)), num = Math.round(Number(tc.num)), den = Math.round(Number(tc.den));
    if (!(frames >= 0) || !(num > 0) || !(den > 0)) return undefined;
    return { frames, num, den, base: Math.round(Number(tc.base)) || Math.round(num / den), drop: !!tc.drop, text: String(tc.text || '').slice(0, 20) };
  }
  function sanitizeSrcRate(r) {
    if (!r || typeof r !== 'object') return undefined;
    const num = Math.round(Number(r.num)), den = Math.round(Number(r.den));
    return (num > 0 && den > 0) ? { num, den } : undefined;
  }

  function serializeProject(state) {
    return JSON.stringify({
      schema: SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      title: state.title || 'Untitled Episode',
      subtitle: state.subtitle || '',
      sourceInfo: state.sourceInfo || null,
      cuts: (state.cuts || []).map(c => ({ id: c.id, start: Math.round(c.start * 1000) / 1000, end: Math.round(c.end * 1000) / 1000 })),
      tracks: (state.tracks || []).map(t => ({
        id: t.id, name: t.name, muted: !!t.muted, solo: !!t.solo, hidden: !!t.hidden,
        gainDb: Number(t.gainDb) || 0, autoLevel: !!t.autoLevel, color: t.color,
        sourceFile: t.sourceFile || undefined,
        sourceChannel1Based: t.sourceChannel1Based || undefined,
        channels: Array.isArray(t.channels) ? t.channels.slice() : undefined,
        isCustom: !!t.isCustom || undefined,
        isExtra: !!t.isExtra || undefined,
        isMainMix: !!t.isMainMix || undefined,
        offsetSec: t.isExtra ? Math.round((Number(t.offsetSec) || 0) * 1000) / 1000 : undefined,
        sourceSize: Number(t.sourceSize) || undefined,
        relativePath: t.relativePath || undefined,
        sourceDuration: Number(t.sourceDuration) ? Math.round(Number(t.sourceDuration) * 1000) / 1000 : undefined,
        regions: (t.regions || []).map(r => ({
          id: r.id, start: Math.round(r.start * 1000) / 1000, end: Math.round(r.end * 1000) / 1000, depthDb: Number(r.depthDb)
        })),
        clips: Array.isArray(t.clips) && t.clips.length > 0 ? t.clips.map(cl => ({
          id: cl.id,
          start: Math.round((Number(cl.start) || 0) * 1000) / 1000,
          srcStart: Math.round((Number(cl.srcStart) || 0) * 1000) / 1000,
          duration: Math.round((Number(cl.duration) || 0) * 1000) / 1000,
          fadeIn: Math.round((Number(cl.fadeIn) || 0) * 1000) / 1000,
          fadeOut: Math.round((Number(cl.fadeOut) || 0) * 1000) / 1000,
          gainDb: Number(cl.gainDb) || 0
        })) : undefined
      })),
      mastering: {
        masterMode: state.mastering?.masterMode || DEFAULT_MASTERING.masterMode,
        makeupDb: Number(state.mastering?.makeupDb ?? 0),
        truePeakCeilingDb: Number(state.mastering?.truePeakCeilingDb ?? -1.0),
        highPass80: state.mastering?.highPass80 !== false,
        targetLufs: Number(state.mastering?.targetLufs ?? DEFAULT_MASTERING.targetLufs)
      },
      cameras: (state.cameras || []).map(c => ({
        id: c.id, name: c.name, filename: c.filename || '',
        offsetSec: Math.round((Number(c.offsetSec) || 0) * 1000) / 1000,
        trimIn: Math.round((Number(c.trimIn) || 0) * 1000) / 1000,
        trimOut: Math.round((Number(c.trimOut) || 0) * 1000) / 1000,
        fadeIn: Math.round((Number(c.fadeIn) || 0) * 1000) / 1000,
        fadeOut: Math.round((Number(c.fadeOut) || 0) * 1000) / 1000,
        hidden: !!c.hidden,
        showWave: !!c.showWave,
        fit: c.fit || 'cover', width: c.width || 0, height: c.height || 0,
        duration: c.duration || 0, syncConfidence: c.syncConfidence || null,
        hasAudio: c.hasAudio !== false, syncMethod: c.syncMethod || null,
        color: c.color,
        size: Number(c.size || (c.blob && c.blob.size)) || undefined,
        relativePath: c.relativePath || undefined,
        linkedAudioTrackId: c.linkedAudioTrackId || undefined,
        grade: c.grade && typeof c.grade === 'object' ? JSON.parse(JSON.stringify(c.grade)) : undefined,
        detected: c.detected && typeof c.detected === 'object' ? { id: c.detected.id, label: c.detected.label, confidence: c.detected.confidence, reason: c.detected.reason } : undefined,
        srcTc: sanitizeSrcTc(c.srcTc),
        srcRate: sanitizeSrcRate(c.srcRate)
      })),
      cameraCuts: (state.cameraCuts || []).map(cc => ({
        id: cc.id, start: Math.round(cc.start * 1000) / 1000, camId: cc.camId
      })),
      micToCam: state.micToCam || {},
      speakerToCam: state.speakerToCam || {},
      activePresetName: state.activePresetName || '',
      transcript: state.transcript || { language: 'nl', words: [] },
      captions: {
        style: state.captions?.style || 'studio',
        burnIn: !!state.captions?.burnIn
      },
      customCues: Array.isArray(state.customCues) ? state.customCues.map(q => ({
        id: q.id || uid('cue'),
        start: Math.round((Number(q.start) || 0) * 1000) / 1000,
        end: Math.round((Number(q.end) || 0) * 1000) / 1000,
        text: String(q.text || ''),
        speaker: q.speaker || '',
        style: q.style || state.captions?.style || 'studio',
        pos: q.pos || 'bottom',
        fontSize: Number(q.fontSize) || 44,
        anim: q.anim || 'none'
      })) : null,
      workspaceMode: state.workspaceMode || 'all',
      graphics: Array.isArray(state.graphics) ? JSON.parse(JSON.stringify(state.graphics)) : [],
      grading: { refCamId: (state.grading && state.grading.refCamId) || '' },
      showSyncWave: !!state.showSyncWave,
      autoSwitch: {
        wideCamId: state.autoSwitch?.wideCamId || '',
        minHoldSec: Number(state.autoSwitch?.minHoldSec ?? 2.5),
        thresholdDb: Number(state.autoSwitch?.thresholdDb ?? -42),
        overlapSec: Number(state.autoSwitch?.overlapSec ?? 1.0),
        maxHoldSec: Number(state.autoSwitch?.maxHoldSec) > 0 ? Number(state.autoSwitch.maxHoldSec) : 0
      },
      appVersion: 'v6.2',
      shootMode: state.shootMode || undefined,
      takeTrimIn: Math.round((Number(state.takeTrimIn) || 0) * 1000) / 1000,
      takeTrimOut: state.takeTrimOut == null ? null : Math.round(Number(state.takeTrimOut) * 1000) / 1000,
      speakerPhotos: Array.isArray(state.speakerPhotos) ? state.speakerPhotos.map(p => ({
        id: p.id, name: p.name || '', trackId: p.trackId || '', filename: p.filename || '', size: Number(p.size) || 0,
        relativePath: p.relativePath || '', dataUrl: typeof p.dataUrl === 'string' ? p.dataUrl : ''
      })) : [],
      photoCuts: Array.isArray(state.photoCuts) ? state.photoCuts.map(c => ({ start: Math.round((Number(c.start) || 0) * 1000) / 1000, photoId: c.photoId })) : [],
      photoAuto: state.photoAuto !== false,
      mediaInserts: Array.isArray(state.mediaInserts) ? state.mediaInserts.map(i => ({
        id: i.id, name: i.name || '', kind: i.kind === 'video' ? 'video' : 'image', filename: i.filename || '', relativePath: i.relativePath || '',
        size: Number(i.size) || 0, start: Math.round((Number(i.start) || 0) * 1000) / 1000, duration: Math.round((Number(i.duration) || 0) * 1000) / 1000,
        srcIn: Math.round((Number(i.srcIn) || 0) * 1000) / 1000, srcDuration: Math.round((Number(i.srcDuration) || 0) * 1000) / 1000,
        layout: i.layout || 'full', fade: i.fade === 'cut' ? 'cut' : 'smooth', fadeSec: Number(i.fadeSec ?? 0.4),
        dataUrl: i.kind !== 'video' && typeof i.dataUrl === 'string' ? i.dataUrl : ''
      })) : [],
      visual: {
        bgPreset: state.visual?.bgPreset || 'midnight',
        bgFit: state.visual?.bgFit || 'cover',
        logoPos: state.visual?.logoPos || 'top-right',
        logoSize: Number(state.visual?.logoSize ?? 16),
        logoOpacity: Number(state.visual?.logoOpacity ?? 95),
        showText: !!state.visual?.showText,
        showWaveform: state.visual?.showWaveform !== false,
        resolution: Number(state.visual?.resolution ?? 1080),
        multicamFps: Number(state.visual?.multicamFps ?? 24)
      }
    }, null, 2);
  }

  function deserializeProject(text) {
    const obj = typeof text === 'string' ? JSON.parse(text) : text;
    if (!obj || !SUPPORTED_SCHEMAS.includes(obj.schema)) {
      throw new Error('Not a valid Podcast Studio project file (got schema "' + (obj && obj.schema) + '").');
    }
    const isV1 = obj.schema === 'podcast-studio-v1';
    return {
      schema: obj.schema,
      title: String(obj.title || 'Untitled Episode'),
      subtitle: String(obj.subtitle || ''),
      sourceInfo: obj.sourceInfo || null,
      cuts: Array.isArray(obj.cuts) ? obj.cuts.map(c => ({ id: c.id || uid('cut'), start: Number(c.start) || 0, end: Number(c.end) || 0 })) : [],
      tracks: Array.isArray(obj.tracks) ? obj.tracks.map(t => ({
        id: String(t.id), name: String(t.name || 'Track'), muted: !!t.muted, solo: !!t.solo, hidden: !!t.hidden,
        gainDb: Number(t.gainDb) || 0, autoLevel: !!t.autoLevel, color: t.color || TRACK_COLORS[0],
        sourceFile: t.sourceFile || undefined,
        sourceChannel1Based: t.sourceChannel1Based || undefined,
        channels: Array.isArray(t.channels) ? t.channels.slice() : undefined,
        isCustom: !!t.isCustom || undefined,
        isExtra: !!t.isExtra || undefined,
        isMainMix: !!t.isMainMix || undefined,
        offsetSec: Number(t.offsetSec) || 0,
        sourceSize: Number(t.sourceSize) || 0,
        relativePath: String(t.relativePath || ''),
        sourceDuration: Number(t.sourceDuration) || 0,
        regions: Array.isArray(t.regions) ? t.regions.map(r => ({
          id: r.id || uid('reg'), start: Number(r.start) || 0, end: Number(r.end) || 0, depthDb: Number(r.depthDb ?? -60)
        })) : [],
        clips: Array.isArray(t.clips) && t.clips.length > 0 ? t.clips.map(cl => ({
          id: cl.id || uid('clip'),
          start: Number(cl.start) || 0,
          srcStart: Number(cl.srcStart) || 0,
          duration: Math.max(0.05, Number(cl.duration) || 0.1),
          fadeIn: Math.max(0, Number(cl.fadeIn) || 0),
          fadeOut: Math.max(0, Number(cl.fadeOut) || 0),
          gainDb: Number(cl.gainDb) || 0
        })) : undefined
      })) : [],
      mastering: {
        masterMode: isV1 ? 'limiter' : (obj.mastering?.masterMode || DEFAULT_MASTERING.masterMode),
        makeupDb: Number(obj.mastering?.makeupDb ?? 0),
        truePeakCeilingDb: Number(obj.mastering?.truePeakCeilingDb ?? -1.0),
        highPass80: obj.mastering?.highPass80 !== false,
        targetLufs: Number(obj.mastering?.targetLufs ?? DEFAULT_MASTERING.targetLufs)
      },
      cameras: Array.isArray(obj.cameras) ? obj.cameras.map((c, idx) => ({
        id: String(c.id || ('cam_' + (idx + 1))),
        name: String(c.name || ('Cam ' + (idx + 1))),
        filename: String(c.filename || ''),
        offsetSec: Number(c.offsetSec) || 0,
        trimIn: Math.max(0, Number(c.trimIn) || 0),
        trimOut: Math.max(0, Number(c.trimOut) || 0),
        fadeIn: Math.max(0, Number(c.fadeIn) || 0),
        fadeOut: Math.max(0, Number(c.fadeOut) || 0),
        hidden: !!c.hidden,
        showWave: !!c.showWave,
        fit: c.fit || 'cover',
        width: Number(c.width) || 0,
        height: Number(c.height) || 0,
        duration: Number(c.duration) || 0,
        syncConfidence: c.syncConfidence || null,
        hasAudio: c.hasAudio !== false,
        syncMethod: c.syncMethod || null,
        color: c.color || CAM_COLORS[idx % CAM_COLORS.length],
        size: Number(c.size) || 0,
        relativePath: String(c.relativePath || ''),
        linkedAudioTrackId: c.linkedAudioTrackId ? String(c.linkedAudioTrackId) : '',
        grade: c.grade && typeof c.grade === 'object' ? c.grade : undefined,
        srcTc: sanitizeSrcTc(c.srcTc),
        srcRate: sanitizeSrcRate(c.srcRate),
        detected: c.detected && typeof c.detected === 'object' ? c.detected : undefined
      })) : [],
      cameraCuts: Array.isArray(obj.cameraCuts) ? obj.cameraCuts.map(cc => ({
        id: cc.id || uid('cc'), start: Number(cc.start) || 0, camId: String(cc.camId)
      })) : [],
      micToCam: obj.micToCam || {},
      speakerToCam: obj.speakerToCam || {},
      activePresetName: String(obj.activePresetName || ''),
      takes: obj.takes && Array.isArray(obj.takes.items) ? obj.takes : null,
      transcript: obj.transcript && Array.isArray(obj.transcript.words) ? obj.transcript : { language: 'nl', words: [] },
      captions: {
        style: obj.captions?.style || 'studio',
        burnIn: !!obj.captions?.burnIn
      },
      customCues: Array.isArray(obj.customCues) ? obj.customCues.map(q => ({
        id: q.id || uid('cue'),
        start: Math.max(0, Number(q.start) || 0),
        end: Math.max(0.1, Number(q.end) || 0.5),
        text: String(q.text || ''),
        speaker: String(q.speaker || ''),
        style: q.style || obj.captions?.style || 'studio',
        pos: q.pos || 'bottom',
        fontSize: Number(q.fontSize) || 44,
        anim: q.anim || 'none'
      })) : null,
      workspaceMode: obj.workspaceMode || 'all',
      graphics: Array.isArray(obj.graphics) ? obj.graphics : [],
      grading: { refCamId: String((obj.grading && obj.grading.refCamId) || '') },
      showSyncWave: !!obj.showSyncWave,
      autoSwitch: {
        wideCamId: String(obj.autoSwitch?.wideCamId || ''),
        minHoldSec: Number(obj.autoSwitch?.minHoldSec ?? 2.5),
        thresholdDb: Number(obj.autoSwitch?.thresholdDb ?? -42),
        overlapSec: Number(obj.autoSwitch?.overlapSec ?? 1.0),
        maxHoldSec: Number(obj.autoSwitch?.maxHoldSec) > 0 ? Number(obj.autoSwitch.maxHoldSec) : 0
      },
      appVersion: String(obj.appVersion || ''),
      shootMode: obj.shootMode || undefined,
      takeTrimIn: Math.max(0, Number(obj.takeTrimIn) || 0),
      takeTrimOut: obj.takeTrimOut == null || !(Number(obj.takeTrimOut) > 0) ? null : Number(obj.takeTrimOut),
      speakerPhotos: Array.isArray(obj.speakerPhotos) ? obj.speakerPhotos.filter(p => p && p.id).map(p => ({
        id: String(p.id), name: String(p.name || ''), trackId: String(p.trackId || ''), filename: String(p.filename || ''),
        size: Number(p.size) || 0, relativePath: String(p.relativePath || ''), dataUrl: typeof p.dataUrl === 'string' ? p.dataUrl : ''
      })) : [],
      photoCuts: Array.isArray(obj.photoCuts) ? obj.photoCuts.map(c => ({ start: Math.max(0, Number(c.start) || 0), photoId: String(c.photoId || '') })).filter(c => c.photoId) : [],
      photoAuto: obj.photoAuto !== false,
      mediaInserts: Array.isArray(obj.mediaInserts) ? obj.mediaInserts.filter(i => i && i.id).map(i => JSON.parse(JSON.stringify(i))) : [],
      media: Array.isArray(obj.media) ? obj.media : null,
      visual: {
        bgPreset: obj.visual?.bgPreset || 'midnight',
        bgFit: obj.visual?.bgFit || 'cover',
        logoPos: obj.visual?.logoPos || 'top-right',
        logoSize: Number(obj.visual?.logoSize ?? 16),
        logoOpacity: Number(obj.visual?.logoOpacity ?? 95),
        showText: !!obj.visual?.showText,
        showWaveform: obj.visual?.showWaveform !== false,
        resolution: Number(obj.visual?.resolution ?? 1080),
        multicamFps: Number(obj.visual?.multicamFps ?? 24)
      }
    };
  }

  // =========================================================================
  // 8g. v4.0: Pro NLE Clip Editing Helpers & .ass Caption Exporter
  // =========================================================================
  function ensureTrackClips(trk, totalDuration) {
    if (Array.isArray(trk.clips) && trk.clips.length > 0) return trk.clips;
    return [{ id: 'clip_' + String(trk && trk.id != null ? trk.id : 'x') + '_0', start: 0, srcStart: 0, duration: Math.max(0.1, Number(totalDuration) || 0), fadeIn: 0, fadeOut: 0, gainDb: 0 }];
  }

  function splitClipAtTime(clips, time) {
    const out = [];
    for (const c of (clips || [])) {
      if (time > c.start + 0.1 && time < c.start + c.duration - 0.1) {
        const leftDur = Math.round((time - c.start) * 1000) / 1000;
        const rightDur = Math.round((c.duration - leftDur) * 1000) / 1000;
        out.push(Object.assign({}, c, { duration: leftDur, fadeOut: Math.min(c.fadeOut || 0, leftDur * 0.5) }));
        out.push(Object.assign({}, c, { id: uid('clip'), start: Math.round(time * 1000) / 1000, srcStart: Math.round(((c.srcStart || 0) + leftDur) * 1000) / 1000, duration: rightDur, fadeIn: Math.min(c.fadeIn || 0, rightDur * 0.5) }));
      } else {
        out.push(Object.assign({}, c));
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }

  function moveClip(clips, clipId, newStart) {
    return (clips || []).map(c => c.id === clipId ? Object.assign({}, c, { start: Math.max(0, Math.round(newStart * 1000) / 1000) }) : Object.assign({}, c)).sort((a, b) => a.start - b.start);
  }

  function trimClip(clips, clipId, edge, deltaSec, maxSourceDur) {
    return (clips || []).map(c => {
      if (c.id !== clipId) return Object.assign({}, c);
      const next = Object.assign({}, c);
      if (edge === 'left') {
        const maxShift = next.duration - 0.15;
        const minShift = -Math.min(next.start, next.srcStart || 0);
        const d = clamp(deltaSec, minShift, maxShift);
        next.start = Math.round((next.start + d) * 1000) / 1000;
        next.srcStart = Math.round(((next.srcStart || 0) + d) * 1000) / 1000;
        next.duration = Math.round((next.duration - d) * 1000) / 1000;
      } else {
        const maxDur = maxSourceDur ? Math.max(0.15, maxSourceDur - (next.srcStart || 0)) : 36000;
        next.duration = Math.round(clamp(next.duration + deltaSec, 0.15, maxDur) * 1000) / 1000;
      }
      next.fadeIn = Math.min(next.fadeIn || 0, next.duration * 0.5);
      next.fadeOut = Math.min(next.fadeOut || 0, next.duration * 0.5);
      return next;
    });
  }

  function setClipFade(clips, clipId, edge, sec) {
    return (clips || []).map(c => {
      if (c.id !== clipId) return Object.assign({}, c);
      const next = Object.assign({}, c);
      const v = Math.round(clamp(Number(sec) || 0, 0, next.duration * 0.5) * 1000) / 1000;
      if (edge === 'in') next.fadeIn = v;
      else next.fadeOut = v;
      return next;
    });
  }


  // =========================================================================
  // 8h. v5.0: per-track clip editing (split / delete / fades) + vertical track zoom + wheel intent
  // =========================================================================
  const TRACK_H_MIN = 48, TRACK_H_MAX = 180, TRACK_H_DEFAULT = 84;
  function clampTrackHeight(h) {
    const n = Number(h);
    return Math.round(clamp(Number.isFinite(n) ? n : TRACK_H_DEFAULT, TRACK_H_MIN, TRACK_H_MAX));
  }
  /** One wheel notch of Alt/Option + wheel: scroll up = taller lanes (like Resolve). */
  function stepTrackHeight(current, deltaY) {
    const dir = deltaY < 0 ? 1 : -1, step = Math.max(4, Math.round(Math.abs(deltaY) > 40 ? 8 : 4));
    return clampTrackHeight(clampTrackHeight(current) + dir * step);
  }
  /** Which timeline zoom a wheel event means: Cmd/Ctrl = horizontal, Alt/Option = vertical track height, else none. */
  function timelineWheelIntent(e) {
    if (e && (e.metaKey || e.ctrlKey)) return 'h-zoom';
    if (e && e.altKey) return 'v-zoom';
    return 'none';
  }
  const MIN_SPLIT_EDGE = 0.1;
  function clipAtTime(clips, time) {
    let hit = null;
    for (const c of (clips || [])) if (time >= c.start - 1e-6 && time < c.start + c.duration - 1e-6) hit = c;
    return hit;
  }
  /** Splits ONLY this track's clip under the playhead. Returns { clips, split, leftId, rightId }. */
  function splitTrackClip(trk, time, totalDuration) {
    const clips = ensureTrackClips(trk, totalDuration);
    const hit = clipAtTime(clips, time);
    if (!hit || time <= hit.start + MIN_SPLIT_EDGE || time >= hit.start + hit.duration - MIN_SPLIT_EDGE) return { clips, split: false, leftId: hit ? hit.id : null, rightId: null };
    const next = splitClipAtTime(clips, time);
    const right = next.find(c => c.id !== hit.id && Math.abs(c.start - Math.round(time * 1000) / 1000) < 1e-3 && c.srcStart > (hit.srcStart || 0));
    return { clips: next, split: true, leftId: hit.id, rightId: right ? right.id : null };
  }
  /** Removes one clip (the rest of a music bed, a mistake…). The last clip of a track cannot be deleted (remove the track instead). */
  function deleteClip(clips, clipId) {
    const list = clips || [];
    if (list.length <= 1 || !list.some(c => c.id === clipId)) return { clips: list.map(c => Object.assign({}, c)), deleted: false };
    return { clips: list.filter(c => c.id !== clipId).map(c => Object.assign({}, c)), deleted: true };
  }
  /** Linear gain 0..1 of a clip's own fade in / fade out at timeline time t (the exact same curve the mixer uses). */
  function clipFadeGainAt(clip, t) {
    const cDur = Math.max(0, Number(clip.duration) || 0), rel = t - (Number(clip.start) || 0);
    if (rel < 0 || rel > cDur) return 0;
    const fi = Math.max(0, Math.min(Number(clip.fadeIn) || 0, cDur * 0.5)), fo = Math.max(0, Math.min(Number(clip.fadeOut) || 0, cDur * 0.5));
    let g = 1;
    if (fi > 1e-4 && rel < fi) g *= 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, rel)) / fi);
    if (fo > 1e-4 && (cDur - rel) < fo) g *= 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, cDur - rel)) / fo);
    return g;
  }

  function fmtAssTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sc = Math.floor(s % 60);
    const cs = Math.floor((s - Math.floor(s)) * 100);
    return h + ':' + String(m).padStart(2, '0') + ':' + String(sc).padStart(2, '0') + '.' + String(cs).padStart(2, '0');
  }

  function exportAss(cues, opts) {
    opts = opts || {};
    const title = String(opts.title || 'Podcast Studio Captions');
    const defStyle = opts.style || 'studio';
    const defPos = opts.pos || 'bottom';
    const defSize = Number(opts.fontSize || 48);
    const header = [
      '[Script Info]',
      'Title: ' + title,
      'ScriptType: v4.00+',
      'PlayResX: 1920',
      'PlayResY: 1080',
      'ScaledBorderAndShadow: yes',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: studio,Arial,' + defSize + ',&H00FFFFFF,&H000000FF,&H00000000,&HB012121E,-1,0,0,0,100,100,0,0,3,12,0,2,80,80,70,1',
      'Style: bold,Arial,' + Math.round(defSize * 1.12) + ',&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,80,80,70,1',
      'Style: minimal,Arial,' + Math.round(defSize * 0.92) + ',&H00FAFAFA,&H000000FF,&H60000000,&H00000000,0,0,0,0,100,100,0,0,1,2,1,2,80,80,60,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
    ];
    for (const c of (cues || [])) {
      const st = c.style || defStyle;
      const pos = c.pos || defPos;
      const anim = c.anim || opts.anim || 'none';
      const tags = [];
      if (pos === 'top') tags.push('\\an8');
      if (c.fontSize && c.fontSize !== defSize) tags.push('\\fs' + Math.round(c.fontSize));
      if (anim === 'fade') tags.push('\\fad(150,150)');
      else if (anim === 'pop') tags.push('\\fscx90\\fscy90\\t(0,120,\\fscx100\\fscy100)');
      const prefix = tags.length ? ('{' + tags.join('') + '}') : '';
      const txt = String(c.text || '').replace(/\r?\n/g, '\\N');
      header.push('Dialogue: 0,' + fmtAssTime(c.start) + ',' + fmtAssTime(c.end) + ',' + st + ',,0,0,0,,' + prefix + txt);
    }
    return header.join('\n') + '\n';
  }


  function findCaptionOverlaps(cues) {
    if (!Array.isArray(cues) || cues.length < 2) return [];
    const indexed = cues.map((c, idx) => ({ idx, start: Number(c.start) || 0, end: Number(c.end) || 0 }))
      .sort((a, b) => a.start - b.start);
    const overlaps = [];
    for (let i = 0; i < indexed.length - 1; i++) {
      const a = indexed[i], b = indexed[i + 1];
      if (a.end > b.start + 0.01) {
        overlaps.push({ indexA: a.idx, indexB: b.idx, overlapSec: Math.round((a.end - b.start) * 100) / 100 });
      }
    }
    return overlaps;
  }

  function fixCaptionOverlaps(cues) {
    if (!Array.isArray(cues) || cues.length < 2) return cues || [];
    const out = cues.map(c => Object.assign({}, c)).sort((a, b) => a.start - b.start);
    for (let i = 0; i < out.length - 1; i++) {
      if (out[i].end > out[i + 1].start - 0.01) {
        out[i].end = Math.round(Math.max(out[i].start + 0.15, out[i + 1].start - 0.02) * 100) / 100;
        if (out[i].end > out[i + 1].start) {
          out[i + 1].start = Math.round((out[i].end + 0.02) * 100) / 100;
          if (out[i + 1].end <= out[i + 1].start + 0.15) out[i + 1].end = Math.round((out[i + 1].start + 0.25) * 100) / 100;
        }
      }
    }
    return out;
  }

  // =========================================================================
  // v4.6 — in-browser Whisper helpers, per-mic speech level matching, monitor frame hold, floating monitor geometry
  // =========================================================================
  /** Language codes offered by the Transcribe control -> names Transformers.js Whisper understands (auto = detect). */
  const STT_LANGUAGES = { auto: null, nl: 'dutch', en: 'english', de: 'german', fr: 'french' };
  function sttLanguageName(code) {
    const c = String(code || 'auto').toLowerCase();
    return Object.prototype.hasOwnProperty.call(STT_LANGUAGES, c) ? STT_LANGUAGES[c] : null;
  }

  /** Stereo/mono -> mono at dstSr by averaging channels and box-averaging samples (plenty for speech recognition). */
  function downmixResampleMono(left, right, srcSr, dstSr) {
    const n = left.length;
    const ratio = srcSr / dstSr;
    const outLen = Math.max(0, Math.floor(n / ratio));
    const out = new Float32Array(outLen);
    const two = !!right && right !== left;
    for (let i = 0; i < outLen; i++) {
      const a = Math.floor(i * ratio), b = Math.max(a + 1, Math.min(n, Math.floor((i + 1) * ratio)));
      let s = 0;
      for (let k = a; k < b; k++) s += two ? (left[k] + right[k]) * 0.5 : left[k];
      out[i] = s / (b - a);
    }
    return out;
  }

  /** Peak-normalises quiet recordings for Whisper (max +30 dB). In place; returns the gain that was applied in dB. */
  function normalizeForStt(samples, targetPeak, maxGainDb) {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
    if (peak < 1e-5) return 0;
    const want = (targetPeak || 0.9) / peak;
    const g = Math.min(want, dbToLin(maxGainDb == null ? 30 : maxGainDb));
    if (Math.abs(g - 1) < 0.02) return 0;
    for (let i = 0; i < samples.length; i++) samples[i] *= g;
    return linToDb(g);
  }

  /** Splits long audio into <= segSec pieces, cutting at the quietest 0.4 s window inside the last searchSec of each piece. */
  function planAudioSegments(samples, sr, opts) {
    opts = opts || {};
    const segN = Math.round((opts.segSec || 600) * sr);
    const searchN = Math.round((opts.searchSec || 20) * sr);
    const win = Math.max(1, Math.round((opts.winSec || 0.4) * sr));
    const hop = Math.max(1, Math.round(win / 2));
    const out = [];
    let start = 0;
    const n = samples.length;
    while (start < n) {
      let end = start + segN;
      if (end >= n - Math.round(sr * 2)) { out.push({ startSample: start, endSample: n }); break; }
      let best = end, bestE = Infinity;
      for (let p = Math.max(start + win, end - searchN); p + win <= end; p += hop) {
        let e = 0;
        for (let k = p; k < p + win; k += 4) e += samples[k] * samples[k];
        if (e < bestE) { bestE = e; best = p + (win >> 1); }
      }
      end = best;
      out.push({ startSample: start, endSample: end });
      start = end;
    }
    return out;
  }

  /** True when a block of 16 kHz samples is (nearly) digital silence — Whisper hallucinates on those, so they are skipped. */
  function isNearSilent(samples, thresholdDb) {
    let s = 0;
    const step = 7;
    let c = 0;
    for (let i = 0; i < samples.length; i += step) { s += samples[i] * samples[i]; c++; }
    return c === 0 || linToDb(Math.sqrt(s / c)) < (thresholdDb == null ? -75 : thresholdDb);
  }

  const WHISPER_HALLUCINATIONS = [
    /ondertitel(?:ing|s)?(?: ingediend)? (?:door|van)(?: de)? (?:amara\.org|tt888|npo|stichting)(?: gemeenschap)?/gi,
    /amara\.org(?: gemeenschap)?/gi,
    /(?:thanks|thank you) for watching[!. ]*/gi,
    /subtitles? by (?:the )?[\w.\- ]*(?:community|amara\.org)[\w .]*/gi,
    /bedankt voor het (?:kijken|luisteren)[!. ]*/gi,
    /untertitel(?:ung)? (?:der|von|im auftrag)(?: [\w.\-]+){0,3}/gi
  ];

  /**
   * Whisper word chunks ([{text, timestamp:[s,e]}]) -> Podcast Studio transcript words ({start,end,text}) in
   * seconds + offsetSec. Punctuation-only tokens glue to the previous word, broken timestamps are repaired,
   * runaway repeats and the classic "Ondertiteling door Amara.org" hallucinations are dropped.
   */
  function sttChunksToWords(chunks, offsetSec) {
    const off = Number(offsetSec) || 0;
    const out = [];
    for (const c of (chunks || [])) {
      const text = String((c && c.text) || '').replace(/\s+/g, ' ').trim();
      const ts = c && c.timestamp;
      if (!text || !ts || ts[0] == null || !isFinite(Number(ts[0]))) continue;
      const s = Number(ts[0]);
      let e = (ts[1] == null || !isFinite(Number(ts[1]))) ? s + 0.35 : Number(ts[1]);
      if (e < s) e = s + 0.1;
      if (e - s > 4) e = s + 1.2;
      if (/^[\s.,!?;:…"'’”“)\]\-–—]+$/.test(text)) {
        if (out.length) out[out.length - 1].text += text;
        continue;
      }
      out.push({ start: s + off, end: e + off, text });
    }
    for (let i = 0; i + 1 < out.length; i++) {
      if (out[i].end > out[i + 1].start) out[i].end = Math.max(out[i].start + 0.05, out[i + 1].start);
    }
    // runaway repeats ("ja ja ja ja ja ja …") — keep the first three
    const cleaned = [];
    let run = 0, last = '';
    for (const w of out) {
      const key = w.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (key && key === last) run++; else { run = 1; last = key; }
      if (run <= 3 || !key) cleaned.push(w);
    }
    // known silence hallucinations
    const joined = [];
    let pos = 0;
    const idxAt = [];
    for (let i = 0; i < cleaned.length; i++) { idxAt.push(pos); joined.push(cleaned[i].text); pos += cleaned[i].text.length + 1; }
    const str = joined.join(' ');
    const drop = new Set();
    for (const re of WHISPER_HALLUCINATIONS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(str))) {
        const a = m.index, b = m.index + m[0].length;
        for (let i = 0; i < cleaned.length; i++) { const w0 = idxAt[i], w1 = w0 + cleaned[i].text.length; if (w0 < b && w1 > a) drop.add(i); }
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    return cleaned.filter((w, i) => !drop.has(i)).map(w => ({ start: Math.round(w.start * 1000) / 1000, end: Math.round(w.end * 1000) / 1000, text: w.text }));
  }

  /**
   * Gated active-speech level of one mic: the mean power of the loud 100 ms blocks only, so pauses and room noise
   * do not pull the reading down. gate = max(-70, p97 block level - 18 dB, noise floor + 8 dB when a distinct noise floor exists). Blocks inside opts.skip
   * ([{start,end}] seconds: cuts, silenced regions) are ignored.
   */
  function measureSpeechLevel(chs, sr, opts) {
    opts = opts || {};
    const blockSec = opts.blockSec || 0.1, floorDb = opts.floorDb != null ? opts.floorDb : -60;   // top block below this = no speech
    const topPct = opts.topPct || 0.97, rangeDb = opts.rangeDb || 18;
    const skip = opts.skip || [];
    const c0 = chs[0], c1 = chs.length > 1 ? chs[1] : null;
    const n = c0.length, bl = Math.max(1, Math.round(sr * blockSec)), nb = Math.floor(n / bl);
    let peak = 0;
    const pw = [];
    for (let b = 0; b < nb; b++) {
      const mid = (b + 0.5) * blockSec;
      let skipped = false;
      for (let k = 0; k < skip.length; k++) if (mid >= skip[k].start && mid < skip[k].end) { skipped = true; break; }
      const i0 = b * bl;
      let sum = 0;
      for (let i = i0; i < i0 + bl; i++) {
        const a = c0[i], bb = c1 ? c1[i] : a;
        const aa = a < 0 ? -a : a, ab = bb < 0 ? -bb : bb;
        if (!skipped) { if (aa > peak) peak = aa; if (ab > peak) peak = ab; }
        const m = c1 ? (a + bb) * 0.5 : a;
        sum += m * m;
      }
      if (!skipped) pw.push(sum / bl);
    }
    const peakDb = linToDb(peak);
    if (pw.length < 5) return { speechDb: -120, peakDb, activeSec: 0, totalSec: pw.length * blockSec, gateDb: floorDb, noiseFloorDb: -120, noSpeech: true };
    const dbs = pw.map(p => (p > 1e-12 ? 10 * Math.log10(p) : -120));
    const sorted = dbs.slice().sort((a, b) => a - b);
    const top = sorted[Math.min(sorted.length - 1, Math.floor(topPct * (sorted.length - 1)))];
    const noiseFloorDb = sorted[Math.floor(0.1 * (sorted.length - 1))];
    // purely relative gate (so the reading does not change when the gain changes) + a distinct noise floor guard
    const gate = Math.max(-70, top - rangeDb, noiseFloorDb < top - 25 ? noiseFloorDb + 8 : -Infinity);
    let sel = 0, acc = 0;
    for (let i = 0; i < dbs.length; i++) if (dbs[i] >= gate) { sel++; acc += pw[i]; }
    if (sel < 3 || top < floorDb) return { speechDb: -120, peakDb, activeSec: sel * blockSec, totalSec: dbs.length * blockSec, gateDb: gate, noiseFloorDb, noSpeech: true };
    return { speechDb: 10 * Math.log10(acc / sel), peakDb, activeSec: sel * blockSec, totalSec: dbs.length * blockSec, gateDb: gate, noiseFloorDb, noSpeech: false };
  }

  /**
   * Per-mic gain (dB) that brings every measured mic to the same active-speech level.
   * Clamped to the slider range; a boost never pushes the track's own peak above peakCeilingDb (it is never
   * turned DOWN just because of a peak when it needs a boost). Returns one entry per input measurement.
   */
  function computeMicMatchGains(measures, opts) {
    opts = opts || {};
    const target = opts.targetDb != null ? opts.targetDb : -18;
    const lo = opts.minGainDb != null ? opts.minGainDb : -24, hi = opts.maxGainDb != null ? opts.maxGainDb : 24;
    const ceil = opts.peakCeilingDb != null ? opts.peakCeilingDb : -1.5;
    return (measures || []).map(m => {
      if (!m || m.noSpeech || !isFinite(m.speechDb) || m.speechDb <= -100) return { id: m && m.id, skipped: true, reason: 'no speech', gainDb: null };
      const desired = target - m.speechDb;
      let g = desired, limitedBy = null;
      if (g > hi) { g = hi; limitedBy = 'range'; }
      if (g < lo) { g = lo; limitedBy = 'range'; }
      const peakSafe = ceil - m.peakDb;
      if (g > peakSafe && g > 0) { g = Math.max(0, peakSafe); limitedBy = 'peak'; }
      g = Math.round(g * 10) / 10;
      return { id: m.id, skipped: false, gainDb: g, desiredDb: Math.round(desired * 10) / 10, limitedBy, resultSpeechDb: Math.round((m.speechDb + g) * 10) / 10, resultPeakDb: Math.round((m.peakDb + g) * 10) / 10 };
    });
  }

  /** What the Program Monitor should draw for a camera right now: the live <video> frame only when it holds a decoded, settled frame. */
  function chooseMonitorFrame(o) {
    if (!o.inRange) return 'outside';
    if (o.readyState >= 2 && !o.seeking) return 'live';
    return o.hasHeld ? 'hold' : 'pending';
  }
  /** Play start / scrub: only seek a camera when it is really off the playhead (never a redundant seek that blanks the picture). */
  function needsCamSeek(currentTime, target, tolSec) {
    return Math.abs((Number(currentTime) || 0) - (Number(target) || 0)) > (tolSec == null ? 0.04 : tolSec);
  }
  /** Drift handling while playing: 'none' | 'nudge' | 'seek'. No hard seeks while a seek is in flight or right after play() started. */
  function camResyncAction(o) {
    const err = Math.abs(o.err), grace = o.msSincePlay != null && o.msSincePlay < (o.graceMs == null ? 700 : o.graceMs);
    if (o.seeking) return err > 2 ? 'seek' : 'none';
    if (err > (grace ? 0.35 : 0.10)) return 'seek';
    if (err > 0.025) return 'nudge';
    return 'none';
  }

  /** Floating Program Monitor geometry: keeps the whole window inside the viewport (16:9 video + header). */
  function clampFloatRect(r, vw, vh, opts) {
    opts = opts || {};
    const margin = opts.margin != null ? opts.margin : 6, headH = opts.headH != null ? opts.headH : 34, aspect = opts.aspect || 16 / 9;
    const minW = opts.minW || 300;
    const maxW = Math.max(minW, Math.min(opts.maxW || 1600, vw - margin * 2, (vh - margin * 2 - headH) * aspect));
    const w = clamp(Math.round(Number(r.w) || 480), Math.min(minW, maxW), maxW);
    const h = Math.round(w / aspect) + headH;
    const x = clamp(Math.round(Number(r.x) || 0), margin, Math.max(margin, vw - w - margin));
    const y = clamp(Math.round(Number(r.y) || 0), margin, Math.max(margin, vh - h - margin));
    return { x, y, w, h };
  }
  /** Corner-resize: new width from the pointer delta, same 16:9 ratio, top-left fixed, clamped on screen. */
  function resizeFloatRect(start, dx, vw, vh, opts) {
    const r = clampFloatRect({ x: start.x, y: start.y, w: start.w + dx }, vw, vh, opts);
    return clampFloatRect(r, vw, vh, opts);
  }

  /** Honest summary of what a Resolve export carries for captions (used by the UI and the tests). */
  function buildResolveCaptionPackage(state) {
    const dur = Math.max(0.1, Number(state.duration || 0));
    const cuts = normalizeCuts(state.cuts || [], dur);
    const cues = (Array.isArray(state.customCues) && state.customCues.length > 0)
      ? state.customCues.slice().sort((a, b) => a.start - b.start)
      : buildCaptionCues((state.transcript && state.transcript.words) || [], cuts, dur);
    return { cues, cueCount: cues.length, srt: cues.length ? exportSrt(cues) : '', carriedAs: 'markers' };
  }

  return {
    SCHEMA_VERSION,
    TRACK_COLORS,
    CAM_COLORS,
    clamp,
    dbToLin,
    linToDb,
    uid,
    fmtTime,
    parseWav,
    encodePolyWav,
    encodeWav,
    computeRmsAndPeakDb,
    isDualMonoPair,
    analyzeTracks,
    normalizeCuts,
    computeKeptSegments,
    mapOutputToSource,
    mapSourceToOutput,
    renderMix,
    measureLufs,
    applyCleanLimiter,
    processMastering,
    isAudioSilent,
    detectEnvelopeSpikes,
    computeAudioEnvelope,
    computeEnvelopeOffset,
    computeVisualSyncOffset,
    computeMatchPlayheadOffset,
    computeTimelineView, viewTimeToX, viewXToTime, chooseRulerStep, fmtRulerTime, rulerTicks, MAX_TIMELINE_CANVAS_PX,
    computeCrossCamVisualOffset, combineVisualEstimates, matchPreviewTimes, nudgeCamTime, highPassEnv, combineMotionFlash,
    syncAudioOffset,
    STT_LANGUAGES, sttLanguageName, downmixResampleMono, normalizeForStt, planAudioSegments, isNearSilent, sttChunksToWords,
    measureSpeechLevel, computeMicMatchGains, chooseMonitorFrame, needsCamSeek, camResyncAction, clampFloatRect, resizeFloatRect, buildResolveCaptionPackage, exportResolveSrt, resolveTimelineRate, rateFromFps, otioTargetOf,
    normalizeCameraCuts,
    getCameraAtTime,
    setCameraSwitchAtTime,
    getEffectiveCameraSegments,
    autoSwitchFromMics,
    computeWaveformPeaks,
    generateDemoEpisode,
    generateDemoTranscript,
    isWordCut,
    detectFillerWordRanges,
    parseTranscriptText,
    buildCaptionCues,
    exportSrt,
    exportVtt,
    diarizeStereoAudio,
    speakerTurnsToCameraCuts,
    PRESET_SCHEMA,
    BUILTIN_PRESETS,
    exportPremiereXml, exportPremiereSrt, premierePathUrl, xmemlRate,
    clusterTranscriptLines, splitLineWords, replaceWordRun, cueWordIndices, keptOutputWords, exportTranscriptText, exportTranscriptJson,
    DEFAULT_MASTERING,
    defaultMastering,
    serializePreset,
    deserializePreset,
    detectAndParseJsonOrTextFile,
    classifyEpisodeFiles,
    exportResolveOtio,
    exportResolveFcpxml,
    buildResolvePlan,
    probeMp4SourceInfo,
    framesToTc,
    fcpRat,
    ensureTrackClips,
    splitClipAtTime,
    moveClip,
    trimClip,
    setClipFade,
    TRACK_H_MIN, TRACK_H_MAX, TRACK_H_DEFAULT, clampTrackHeight, stepTrackHeight, timelineWheelIntent,
    clipAtTime, splitTrackClip, deleteClip, clipFadeGainAt,
    exportAss,
    findCaptionOverlaps,
    fixCaptionOverlaps,
    serializeProject,
    deserializeProject
  };
});
