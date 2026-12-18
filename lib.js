/* Podcast Studio v1.0 — Core Audio, PolyWAV, Editing & EBU R128 Loudness Engine
 * Pure JS, zero dependencies. Works in browser (window.PodcastLib) and Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastLib = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEMA_VERSION = 'podcast-studio-v1';
  const TRACK_COLORS = ['#ffb84d', '#6aa8ff', '#4fd18b', '#b67cff', '#ff7b9c', '#5ce1e6', '#ff9f68', '#a3e635', '#f472b6', '#94a3b8'];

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
          const subFmt = dv.getUint16(chunkStart + 24, true);
          audioFormat = subFmt; // 1 = PCM, 3 = IEEE Float
        }
      } else if (id === 'data') {
        dataOffset = chunkStart;
        dataSize = (size === 0xFFFFFFFF && ds64DataSize > 0) ? ds64DataSize : size;
        // Clamp to actual available bytes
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
        for (let c = 0; c < numChannels; c++) {
          channels[c][i] = (u8[p++] - 128) / 128;
        }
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

  // Encode arbitrary N channels as RIFF WAV (16-bit or 24-bit PCM, or 32-bit Float)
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
    const step = samples.length > 480000 ? 4 : 1; // fast stride for long files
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
      // Compute combined RMS / peak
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
        isSilent,
        hidden: isSilent,
        muted: false,
        solo: false,
        gainDb: 0,
        autoLevel: !d.isMainMix,
        rmsDb: Math.round(rmsDb * 10) / 10,
        peakDb: Math.round(peakDb * 10) / 10,
        color,
        regions: [] // per-track mute/duck regions: { id, start, end, depthDb }
      });
      buffers[id] = chArrays;
    }

    // If Main Mix exists alongside active individual tracks, mute Main Mix by default to prevent doubling
    const hasActiveNonMain = tracks.some(t => !t.isMainMix && !t.isSilent);
    for (const t of tracks) {
      if (t.isMainMix && hasActiveNonMain) t.muted = true;
    }

    // Safety: if EVERY track was silent (e.g. blank test file), unhide the first track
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
    const last = segments[segments.length - 1];
    return last.sourceEnd;
  }

  function mapSourceToOutput(srcTime, segments) {
    if (!segments || segments.length === 0) return 0;
    for (const s of segments) {
      if (srcTime < s.sourceStart) return s.outStart;
      if (srcTime <= s.sourceEnd) return s.outStart + (srcTime - s.sourceStart);
    }
    const last = segments[segments.length - 1];
    return last.outEnd;
  }

  // =========================================================================
  // 4. Non-Destructive Multitrack Mix Renderer (Crossfades + Per-Track Mutes)
  // =========================================================================
  function computeActiveSpeechRmsDb(chArrays, segments, regions, sampleRate) {
    let sumSq = 0, count = 0;
    const blockLen = Math.max(1, Math.round(sampleRate * 0.05)); // 50 ms blocks
    const floorLin = dbToLin(-55);
    const mono = chArrays[0];
    const ch2 = chArrays[1] || null;

    for (const seg of segments) {
      const s0 = Math.floor(seg.sourceStart * sampleRate);
      const s1 = Math.min(mono.length, Math.floor(seg.sourceEnd * sampleRate));
      for (let pos = s0; pos + blockLen <= s1; pos += blockLen) {
        const tMid = (pos + blockLen * 0.5) / sampleRate;
        // Skip muted regions when measuring speaker level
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
          bSq += v * v;
        }
        const bRms = Math.sqrt(bSq / (blockLen / 2));
        if (bRms > floorLin) {
          sumSq += bRms * bRms;
          count++;
        }
      }
    }
    if (count === 0) return -120;
    return linToDb(Math.sqrt(sumSq / count));
  }

  function regionGainAtSample(sampleIdx, sampleRate, regions) {
    if (!regions || regions.length === 0) return 1.0;
    const fadeSec = 0.025; // 25 ms smooth ramp
    const t = sampleIdx / sampleRate;
    let g = 1.0;
    for (let i = 0; i < regions.length; i++) {
      const r = regions[i];
      if (t <= r.start - fadeSec || t >= r.end + fadeSec) continue;
      const target = dbToLin(r.depthDb != null ? r.depthDb : -60);
      let cur;
      if (t >= r.start && t <= r.end) {
        cur = target;
      } else if (t < r.start) {
        const frac = clamp((r.start - t) / fadeSec, 0, 1); // 1 at start-fade, 0 at start
        const smooth = 0.5 - 0.5 * Math.cos(Math.PI * frac);
        cur = target + (1 - target) * smooth;
      } else {
        const frac = clamp((t - r.end) / fadeSec, 0, 1); // 0 at end, 1 at end+fade
        const smooth = 0.5 - 0.5 * Math.cos(Math.PI * frac);
        cur = target + (1 - target) * smooth;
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
    const left = new Float32Array(outFrames);
    const right = new Float32Array(outFrames);

    if (outFrames === 0 || !tracks || tracks.length === 0) {
      return { left, right, sampleRate, duration: 0, segments };
    }

    const anySolo = tracks.some(t => !t.hidden && t.solo);
    const activeTracks = tracks.filter(t => {
      if (t.hidden) return false;
      if (anySolo) return !!t.solo;
      return !t.muted;
    });

    const xfadeSamples = Math.min(Math.round(sampleRate * 0.010), 1024); // 10 ms smooth boundary fade
    const autoLevelTargetRmsDb = -20.0;

    for (const trk of activeTracks) {
      const chs = buffersByTrackId[trk.id];
      if (!chs || chs.length === 0) continue;
      const srcL = chs[0];
      const srcR = chs.length > 1 ? chs[1] : chs[0];

      let autoGainDb = 0;
      if (trk.autoLevel) {
        const spRms = computeActiveSpeechRmsDb(chs, segments, trk.regions, sampleRate);
        if (spRms > -65) autoGainDb = clamp(autoLevelTargetRmsDb - spRms, -15, 15);
      }
      const baseGain = dbToLin((trk.gainDb || 0) + autoGainDb);
      const regions = (trk.regions && trk.regions.length) ? trk.regions : null;

      let outPos = 0;
      for (let sIdx = 0; sIdx < segments.length; sIdx++) {
        const seg = segments[sIdx];
        const s0 = Math.floor(seg.sourceStart * sampleRate);
        const segFrames = Math.min(outFrames - outPos, Math.round(seg.duration * sampleRate), srcL.length - s0);
        if (segFrames <= 0) continue;

        const fadeInLen = sIdx > 0 ? Math.min(xfadeSamples, Math.floor(segFrames / 2)) : 0;
        const fadeOutLen = sIdx < segments.length - 1 ? Math.min(xfadeSamples, Math.floor(segFrames / 2)) : 0;

        for (let i = 0; i < segFrames; i++) {
          const si = s0 + i;
          let g = baseGain;
          if (regions) g *= regionGainAtSample(si, sampleRate, regions);
          if (fadeInLen > 0 && i < fadeInLen) {
            g *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeInLen);
          } else if (fadeOutLen > 0 && i >= segFrames - fadeOutLen) {
            const rem = segFrames - 1 - i;
            g *= 0.5 - 0.5 * Math.cos((Math.PI * rem) / fadeOutLen);
          }
          left[outPos + i] += srcL[si] * g;
          right[outPos + i] += srcR[si] * g;
        }
        outPos += segFrames;
      }
    }

    return { left, right, sampleRate, duration: outFrames / sampleRate, segments };
  }

  // =========================================================================
  // 5. ITU-R BS.1770-4 / EBU R128 K-Weighted LUFS & Broadcast Mastering
  // =========================================================================
  function getKWeightingCoeffs(sampleRate) {
    // Exact ITU-R BS.1770-4 coefficients at 48 kHz
    if (Math.abs(sampleRate - 48000) < 1) {
      return {
        s1: { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: 0.73248077421585 },
        s2: { b0: 1.0, b1: -2.0, b2: 1.0, a1: -1.99004745483398, a2: 0.99007225036621 }
      };
    }
    // General bilinear transform for arbitrary sample rates (e.g. 44.1 kHz)
    const db = 3.999843853973347;
    const f0 = 1681.974450955533;
    const Q = 0.7071752369554196;
    const K = Math.tan(Math.PI * f0 / sampleRate);
    const Vh = Math.pow(10, db / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K;
    const s1 = {
      b0: (Vh + Vb * K / Q + K * K) / a0,
      b1: 2 * (K * K - Vh) / a0,
      b2: (Vh - Vb * K / Q + K * K) / a0,
      a1: 2 * (K * K - 1) / a0,
      a2: (1 - K / Q + K * K) / a0
    };
    const f0Hp = 38.13547087602444;
    const QHp = 0.5003270373238773;
    const KHp = Math.tan(Math.PI * f0Hp / sampleRate);
    const a0Hp = 1 + KHp / QHp + KHp * KHp;
    const s2 = {
      b0: 1.0,
      b1: -2.0,
      b2: 1.0,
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

    // K-weight filter both channels
    const kL = applyBiquad(applyBiquad(left, s1), s2);
    const kR = right ? applyBiquad(applyBiquad(chR, s1), s2) : kL;

    // Sample peak & approximate true peak (2x/4x Catmull-Rom cubic interpolation around peaks)
    let samplePeak = 0, truePeak = 0;
    const checkPeak = (arr) => {
      for (let i = 0; i < len; i++) {
        const a = Math.abs(arr[i]);
        if (a > samplePeak) samplePeak = a;
        if (a > truePeak) truePeak = a;
        if (a > 0.25 && i > 0 && i < len - 2) {
          const y0 = arr[i - 1], y1 = arr[i], y2 = arr[i + 1], y3 = arr[i + 2];
          // Evaluate midpoint (t = 0.5) cubic Hermite interpolation
          const mid = Math.abs((-y0 + 9 * y1 + 9 * y2 - y3) * 0.0625);
          if (mid > truePeak) truePeak = mid;
        }
      }
    };
    checkPeak(left);
    if (right && right !== left) checkPeak(right);

    // 400 ms gating blocks, 100 ms hop (75% overlap)
    const blockLen = Math.max(1, Math.round(sampleRate * 0.4));
    const hopLen = Math.max(1, Math.round(sampleRate * 0.1));
    const blockEnergies = [];

    if (len < blockLen) {
      let eL = 0, eR = 0;
      for (let i = 0; i < len; i++) { eL += kL[i] * kL[i]; eR += kR[i] * kR[i]; }
      const z = (eL + eR) / len;
      if (z > 0) blockEnergies.push(z);
    } else {
      // Prefix-sum for O(N) block mean square!
      const pref = new Float64Array(len + 1);
      for (let i = 0; i < len; i++) pref[i + 1] = pref[i] + kL[i] * kL[i] + kR[i] * kR[i];
      for (let start = 0; start + blockLen <= len; start += hopLen) {
        const z = (pref[start + blockLen] - pref[start]) / blockLen;
        blockEnergies.push(z);
      }
    }

    // Absolute gate: > -70 LUFS
    const absThreshZ = Math.pow(10, (-70 + 0.691) / 10);
    const absBlocks = blockEnergies.filter(z => z > absThreshZ);
    if (absBlocks.length === 0) {
      return { integratedLufs: -120, samplePeakDb: linToDb(samplePeak), truePeakDb: linToDb(truePeak) };
    }

    // Relative gate: > (mean of absBlocks in LUFS) - 10 LU
    let sumAbs = 0;
    for (let i = 0; i < absBlocks.length; i++) sumAbs += absBlocks[i];
    const meanAbs = sumAbs / absBlocks.length;
    const relThreshZ = meanAbs * Math.pow(10, -10 / 10); // -10 dB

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
    const f0 = 80;
    const Q = 0.70710678; // 2nd-order Butterworth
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

  function applySpeechLeveler(left, right, sampleRate) {
    // Gentle broadcast speech compressor (threshold -20 dBFS, ratio 2.5:1, 15ms attack, 180ms release)
    const len = left.length;
    const threshDb = -20;
    const ratio = 2.5;
    const kneeDb = 6;
    const att = Math.exp(-1 / (sampleRate * 0.015));
    const rel = Math.exp(-1 / (sampleRate * 0.180));
    let env = 0;
    for (let i = 0; i < len; i++) {
      const x = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      env = x > env ? (att * env + (1 - att) * x) : (rel * env + (1 - rel) * x);
      const db = linToDb(env);
      let over = db - threshDb;
      let redDb = 0;
      if (over > kneeDb / 2) {
        redDb = over * (1 - 1 / ratio);
      } else if (over > -kneeDb / 2) {
        const t = over + kneeDb / 2;
        redDb = (1 - 1 / ratio) * (t * t) / (2 * kneeDb);
      }
      if (redDb > 0) {
        const g = dbToLin(-redDb);
        left[i] *= g;
        right[i] *= g;
      }
    }
  }

  function applyTruePeakLimiter(left, right, sampleRate, ceilingDb) {
    const len = left.length;
    const ceiling = dbToLin(ceilingDb != null ? ceilingDb : -1.0);
    const lookahead = Math.max(1, Math.round(sampleRate * 0.005)); // 5 ms lookahead
    const rel = Math.exp(-1 / (sampleRate * 0.080)); // 80 ms release

    // Sliding window max peak over [i, i + lookahead]
    const peaks = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      peaks[i] = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    }

    // Compute smooth gain envelope
    let gain = 1.0;
    // Use a monotonic deque for O(N) lookahead max
    const dq = new Int32Array(len);
    let head = 0, tail = 0;
    // Pre-fill lookahead window [0 .. lookahead-1]
    for (let k = 0; k < Math.min(lookahead, len); k++) {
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
      const neededGain = winMax > ceiling ? (ceiling / winMax) : 1.0;
      if (neededGain < gain) {
        // Fast smooth attack towards neededGain
        gain = gain * 0.5 + neededGain * 0.5;
        if (gain > neededGain) gain = neededGain;
      } else {
        gain = rel * gain + (1 - rel) * neededGain;
      }
      // Guarantee strict ceiling (including inter-sample headroom margin of 0.995)
      let l = left[i] * gain;
      let r = right[i] * gain;
      const hard = ceiling * 0.996;
      if (l > hard) l = hard; else if (l < -hard) l = -hard;
      if (r > hard) r = hard; else if (r < -hard) r = -hard;
      left[i] = l;
      right[i] = r;
    }
  }

  function processMastering(inLeft, inRight, sampleRate, opts) {
    opts = opts || {};
    const targetLufs = opts.targetLufs != null ? Number(opts.targetLufs) : -16.0;
    const ceilingDb = opts.truePeakCeilingDb != null ? Number(opts.truePeakCeilingDb) : -1.0;
    const highPass80 = opts.highPass80 !== false;
    const speechLeveler = opts.speechLeveler !== false;
    const normalize = opts.normalize !== false;

    const inputMetrics = measureLufs(inLeft, inRight, sampleRate);
    const left = new Float32Array(inLeft);
    const right = new Float32Array(inRight || inLeft);

    if (left.length === 0 || inputMetrics.integratedLufs <= -110) {
      return {
        left, right,
        inputLufs: inputMetrics.integratedLufs,
        outputLufs: inputMetrics.integratedLufs,
        inputPeakDb: inputMetrics.truePeakDb,
        outputPeakDb: inputMetrics.truePeakDb,
        gainAppliedDb: 0
      };
    }

    if (highPass80) {
      const hp = makeHighPass80Coeffs(sampleRate);
      applyBiquad(left, hp, left);
      applyBiquad(right, hp, right);
    }

    if (speechLeveler) {
      applySpeechLeveler(left, right, sampleRate);
    }

    let totalGainDb = 0;
    if (normalize) {
      for (let pass = 0; pass < 2; pass++) {
        const cur = measureLufs(left, right, sampleRate);
        if (cur.integratedLufs <= -110) break;
        const diff = targetLufs - cur.integratedLufs;
        if (pass > 0 && Math.abs(diff) <= 0.15) break;
        const stepDb = clamp(diff, -24, 30);
        const g = dbToLin(stepDb);
        totalGainDb += stepDb;
        for (let i = 0; i < left.length; i++) { left[i] *= g; right[i] *= g; }
        applyTruePeakLimiter(left, right, sampleRate, ceilingDb);
      }
    } else {
      applyTruePeakLimiter(left, right, sampleRate, ceilingDb);
    }

    const outMetrics = measureLufs(left, right, sampleRate);
    return {
      left,
      right,
      inputLufs: inputMetrics.integratedLufs,
      outputLufs: outMetrics.integratedLufs,
      inputPeakDb: inputMetrics.truePeakDb,
      outputPeakDb: outMetrics.truePeakDb,
      gainAppliedDb: Math.round(totalGainDb * 10) / 10
    };
  }

  // =========================================================================
  // 6. Waveform Peak Extraction (for crisp canvas rendering)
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

  // =========================================================================
  // 7. Synthetic Demo Episode Generator (RØDECaster Pro II 16-ch style)
  // =========================================================================
  function synthVoiceBurst(buf, sr, startSec, endSec, baseHz, amp, seed) {
    const s0 = Math.floor(startSec * sr);
    const s1 = Math.min(buf.length, Math.floor(endSec * sr));
    for (let i = s0; i < s1; i++) {
      const t = (i - s0) / sr;
      const dur = endSec - startSec;
      // Word-like syllable envelope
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
      // Double-burst cough envelope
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
    // Build a genuine 16-channel RØDECaster Pro II PolyWAV in memory!
    const chs = [];
    for (let c = 0; c < 16; c++) chs.push(new Float32Array(len));

    const mic1 = chs[2]; // Host
    const mic2 = chs[3]; // Guest (quieter, to show Auto-Level!)
    // Mic 3 & 4 & Bluetooth/Pads/USB left at ultra-low noise floor (-90 dBFS) so auto-hide works

    // Host intro (0.6s - 4.4s)
    synthVoiceBurst(mic1, sampleRate, 0.6, 4.4, 142, 0.24, 1);
    // Guest reply (4.7s - 9.2s) — intentionally quieter (-8 dB)
    synthVoiceBurst(mic2, sampleRate, 4.7, 9.2, 205, 0.10, 2);
    // Unwanted cough on Host Mic 1 right at 6.3s - 7.0s while Guest is speaking!
    synthCough(mic1, sampleRate, 6.3, 7.0, 0.38);
    // Host outro (9.5s - 13.3s)
    synthVoiceBurst(mic1, sampleRate, 9.5, 13.3, 148, 0.23, 3);

    // Subtle room bleed from Guest into Host mic
    for (let i = 0; i < len; i++) mic1[i] += mic2[i] * 0.04;

    // Main Mix L/R (ch 0 & 1) = sum of Mic 1 + Mic 2
    for (let i = 0; i < len; i++) {
      chs[0][i] = mic1[i] + mic2[i];
      chs[1][i] = mic1[i] + mic2[i];
    }

    const wavData = {
      sampleRate,
      numChannels: 16,
      bitsPerSample: 24,
      audioFormat: 1,
      totalFrames: len,
      duration: dur,
      channels: chs,
      isRF64: false
    };
    const analyzed = analyzeTracks(wavData);
    // Give friendly names for the demo
    const m1 = analyzed.tracks.find(t => t.name === 'Mic 1');
    const m2 = analyzed.tracks.find(t => t.name === 'Mic 2');
    if (m1) m1.name = 'Mic 1 — Host';
    if (m2) m2.name = 'Mic 2 — Guest';
    return { wavData, analyzed };
  }

  // =========================================================================
  // 8. Project Serialization (.podcast.json)
  // =========================================================================
  function serializeProject(state) {
    return JSON.stringify({
      schema: SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      title: state.title || 'Untitled Episode',
      subtitle: state.subtitle || '',
      sourceInfo: state.sourceInfo || null,
      cuts: (state.cuts || []).map(c => ({ id: c.id, start: Math.round(c.start * 1000) / 1000, end: Math.round(c.end * 1000) / 1000 })),
      tracks: (state.tracks || []).map(t => ({
        id: t.id,
        name: t.name,
        muted: !!t.muted,
        solo: !!t.solo,
        hidden: !!t.hidden,
        gainDb: Number(t.gainDb) || 0,
        autoLevel: !!t.autoLevel,
        color: t.color,
        regions: (t.regions || []).map(r => ({
          id: r.id,
          start: Math.round(r.start * 1000) / 1000,
          end: Math.round(r.end * 1000) / 1000,
          depthDb: Number(r.depthDb)
        }))
      })),
      mastering: {
        targetLufs: Number(state.mastering?.targetLufs ?? -16),
        truePeakCeilingDb: Number(state.mastering?.truePeakCeilingDb ?? -1.0),
        highPass80: state.mastering?.highPass80 !== false,
        speechLeveler: state.mastering?.speechLeveler !== false,
        normalize: state.mastering?.normalize !== false
      },
      visual: {
        bgPreset: state.visual?.bgPreset || 'midnight',
        bgFit: state.visual?.bgFit || 'cover',
        logoPos: state.visual?.logoPos || 'top-right',
        logoSize: Number(state.visual?.logoSize ?? 16),
        logoOpacity: Number(state.visual?.logoOpacity ?? 95),
        showText: state.visual?.showText !== false,
        showWaveform: state.visual?.showWaveform !== false,
        resolution: Number(state.visual?.resolution ?? 1080)
      }
    }, null, 2);
  }

  function deserializeProject(text) {
    const obj = typeof text === 'string' ? JSON.parse(text) : text;
    if (!obj || obj.schema !== SCHEMA_VERSION) {
      throw new Error('Not a valid Podcast Studio project file (expected schema "' + SCHEMA_VERSION + '").');
    }
    return {
      title: String(obj.title || 'Untitled Episode'),
      subtitle: String(obj.subtitle || ''),
      sourceInfo: obj.sourceInfo || null,
      cuts: Array.isArray(obj.cuts) ? obj.cuts.map(c => ({ id: c.id || uid('cut'), start: Number(c.start) || 0, end: Number(c.end) || 0 })) : [],
      tracks: Array.isArray(obj.tracks) ? obj.tracks.map(t => ({
        id: String(t.id),
        name: String(t.name || 'Track'),
        muted: !!t.muted,
        solo: !!t.solo,
        hidden: !!t.hidden,
        gainDb: Number(t.gainDb) || 0,
        autoLevel: !!t.autoLevel,
        color: t.color || TRACK_COLORS[0],
        regions: Array.isArray(t.regions) ? t.regions.map(r => ({
          id: r.id || uid('reg'),
          start: Number(r.start) || 0,
          end: Number(r.end) || 0,
          depthDb: Number(r.depthDb ?? -60)
        })) : []
      })) : [],
      mastering: {
        targetLufs: Number(obj.mastering?.targetLufs ?? -16),
        truePeakCeilingDb: Number(obj.mastering?.truePeakCeilingDb ?? -1.0),
        highPass80: obj.mastering?.highPass80 !== false,
        speechLeveler: obj.mastering?.speechLeveler !== false,
        normalize: obj.mastering?.normalize !== false
      },
      visual: {
        bgPreset: obj.visual?.bgPreset || 'midnight',
        bgFit: obj.visual?.bgFit || 'cover',
        logoPos: obj.visual?.logoPos || 'top-right',
        logoSize: Number(obj.visual?.logoSize ?? 16),
        logoOpacity: Number(obj.visual?.logoOpacity ?? 95),
        showText: obj.visual?.showText !== false,
        showWaveform: obj.visual?.showWaveform !== false,
        resolution: Number(obj.visual?.resolution ?? 1080)
      }
    };
  }

  return {
    SCHEMA_VERSION,
    TRACK_COLORS,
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
    processMastering,
    computeWaveformPeaks,
    generateDemoEpisode,
    serializeProject,
    deserializeProject
  };
});
