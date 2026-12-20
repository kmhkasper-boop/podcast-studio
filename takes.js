/* Podcast Studio v4.4 — Multi-take shoot analysis, take/camera grouping & giant-file MP4 audio-window reader.
 * Pure JS, zero dependencies. Works in browser (window.PodcastTakes) and Node (module.exports).
 * 100% local: only reads file headers / small byte ranges, never uploads anything.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastTakes = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const AUDIO_EXTS = /\.(wav|wave|bwf|flac|mp3|m4a|aif|aiff|ogg)$/i;
  const VIDEO_EXTS = /\.(mp4|mov|m4v|webm|mxf)$/i;
  const PLAYABLE_VIDEO_EXTS = /\.(mp4|mov|m4v|webm)$/i;
  const TAKE_TOKEN = /(?:^|[^a-z0-9])(?:take|tk|rec(?:ording)?|scene|sc|shot|session)[ _\-.]*0*(\d{1,4})(?![0-9])/i;
  const CAM_TOKEN = /(?:^|[^a-z0-9])(?:cam(?:era)?|angle|cm)[ _\-.]*([a-z]|\d{1,2})(?![a-z0-9])/i;
  const MAIN_MIX_RE = /(stereo[ _\-]?mix|main[ _\-]?mix|master[ _\-]?mix|mixdown|^mix$|^master$|program[ _\-]?mix)/i;
  const FAT32_SPLIT_BYTES = 3.85e9; // a clip this big that is followed by a continuation is a 4 GB FAT32 split

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------
  function natCompare(a, b) { return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }); }
  function relPathOf(f) {
    const p = String((f && (f.path || f.relativePath || f.webkitRelativePath)) || (f && f.name) || '');
    return p.replace(/\\/g, '/').replace(/^\/+/, '');
  }
  function dirOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
  function baseOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? p : p.slice(i + 1); }
  function stemOf(name) { return baseOf(name).replace(/\.[^.]+$/, ''); }
  function lastSegment(dir) { const i = dir.lastIndexOf('/'); return i < 0 ? dir : dir.slice(i + 1); }
  function normName(name) {
    return stemOf(name).toLowerCase().replace(/(?:^|[^a-z0-9])(?:take|tk|rec(?:ording)?|scene|sc|shot|session)[ _\-.]*0*\d{1,4}(?![0-9])/ig, ' ')
      .replace(/[\s_\-.]+/g, ' ').trim();
  }
  function takeTokenOf(name) { const m = TAKE_TOKEN.exec(stemOf(name)); return m ? String(parseInt(m[1], 10)) : null; }
  function isMainMixName(name) { return MAIN_MIX_RE.test(stemOf(name).trim()); }
  function median(arr) { const s = arr.slice().sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  // ---------------------------------------------------------------------
  // Recorder metadata: RØDECaster Meta.xml & WAV / BWF headers
  // ---------------------------------------------------------------------
  function parseRodeMetaXml(text) {
    const s = String(text || '');
    const pick = tag => { const m = new RegExp('<' + tag + '>([^<]*)</' + tag + '>').exec(s); return m ? m[1].trim() : ''; };
    const creation = Number(pick('creation'));
    const duration = Number(pick('duration'));
    if (!isFinite(creation) || creation < 1e11) return null;
    return {
      name: pick('name'), uniqueID: pick('uniqueID'), showUUID: pick('showUUID'),
      creationMs: creation, durationSec: isFinite(duration) && duration > 0 ? duration : null,
      multichannel: pick('multichannel') === 'true'
    };
  }

  function dvAscii(dv, off, len) { let s = ''; for (let i = 0; i < len && off + i < dv.byteLength; i++) { const c = dv.getUint8(off + i); if (c === 0) break; s += String.fromCharCode(c); } return s; }

  /** Reads only the header chunks (first ~64 KB) of a WAV/RF64/BWF file. */
  function parseWavInfo(arrayBuffer, fileSize) {
    const dv = new DataView(arrayBuffer);
    if (dv.byteLength < 12) return null;
    const tag = dvAscii(dv, 0, 4);
    if (tag !== 'RIFF' && tag !== 'RF64' && tag !== 'BW64') return null;
    let pos = 12, fmt = null, dataBytes = null, dataOffset = 0, bext = null, ds64Data = null;
    while (pos + 8 <= dv.byteLength) {
      const id = dvAscii(dv, pos, 4);
      let size = dv.getUint32(pos + 4, true);
      const body = pos + 8;
      if (id === 'ds64' && body + 16 <= dv.byteLength) ds64Data = dv.getUint32(body + 8, true) + dv.getUint32(body + 12, true) * 4294967296;
      if (id === 'fmt ' && body + 16 <= dv.byteLength) {
        fmt = { audioFormat: dv.getUint16(body, true), channels: dv.getUint16(body + 2, true), sampleRate: dv.getUint32(body + 4, true), bits: dv.getUint16(body + 14, true) };
      } else if (id === 'bext' && body + 338 <= dv.byteLength) {
        bext = {
          description: dvAscii(dv, body, 256), originator: dvAscii(dv, body + 256, 32),
          originationDate: dvAscii(dv, body + 320, 10), originationTime: dvAscii(dv, body + 330, 8),
          timeReference: dv.getUint32(body + 338, true) + dv.getUint32(body + 342, true) * 4294967296
        };
      } else if (id === 'data') {
        dataOffset = body;
        dataBytes = size === 0xFFFFFFFF && ds64Data != null ? ds64Data : size;
        break;
      }
      pos = body + size + (size & 1);
      if (size === 0xFFFFFFFF) break;
    }
    if (!fmt || !fmt.channels || !fmt.sampleRate || !fmt.bits) return null;
    const frameBytes = fmt.channels * (fmt.bits / 8);
    let usable = dataBytes;
    if (fileSize && dataOffset && (usable == null || usable === 0xFFFFFFFF || dataOffset + usable > fileSize + 8 || usable === 0)) usable = Math.max(0, fileSize - dataOffset);
    const durationSec = usable != null ? usable / frameBytes / fmt.sampleRate : null;
    return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, audioFormat: fmt.audioFormat, durationSec, bext };
  }

  /** BWF start time (ms since epoch, interpreting the origination date as local time like most DAWs do). */
  function bwfStartMs(bext, sampleRate) {
    if (!bext) return null;
    const dm = /^(\d{4})[-:/](\d{2})[-:/](\d{2})$/.exec(bext.originationDate || '');
    if (!dm) return null;
    const tm = /^(\d{2})[-:.](\d{2})[-:.](\d{2})$/.exec(bext.originationTime || '');
    let h = 0, mi = 0, s = 0;
    if (bext.timeReference > 0 && sampleRate > 0) { const t = bext.timeReference / sampleRate; h = Math.floor(t / 3600); mi = Math.floor((t % 3600) / 60); s = t % 60; }
    else if (tm) { h = +tm[1]; mi = +tm[2]; s = +tm[3]; }
    else return null;
    const d = new Date(+dm[1], +dm[2] - 1, +dm[3], h, mi, 0, 0);
    return d.getTime() + Math.round(s * 1000);
  }

  /**
   * Picks the best available recording start for an audio file.
   * ctx: { rodeMeta, durationSec } — returns { startMs, startSource, durationSec }
   */
  function resolveAudioTiming(d, ctx) {
    ctx = ctx || {};
    const dur = d.durationSec != null ? d.durationSec : (ctx.rodeMeta && ctx.rodeMeta.durationSec) || null;
    if (ctx.rodeMeta && ctx.rodeMeta.creationMs) return { startMs: ctx.rodeMeta.creationMs, startSource: 'rodecaster', durationSec: dur };
    const b = bwfStartMs(d.bext, d.sampleRate);
    if (b != null) return { startMs: b, startSource: 'bwf', durationSec: dur };
    if (d.lastModified && dur) return { startMs: d.lastModified - Math.round(dur * 1000), startSource: 'file-time', durationSec: dur };
    return { startMs: null, startSource: null, durationSec: dur };
  }

  // ---------------------------------------------------------------------
  // MP4 / MOV container reader (works on 30+ GB files: reads only moov + requested byte ranges)
  // ---------------------------------------------------------------------
  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function s32(b, o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; }
  function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
  function cc(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

  function* childBoxes(b, start, end) {
    let p = start;
    while (p + 8 <= end) {
      let size = u32(b, p);
      const type = cc(b, p + 4);
      let hdr = 8;
      if (size === 1) { size = u64(b, p + 8); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr) break;
      const boxEnd = Math.min(end, p + size);
      yield { type, start: p, body: p + hdr, end: boxEnd };
      p += size;
    }
  }
  function findChild(b, box, type) { for (const c of childBoxes(b, box.body, box.end)) if (c.type === type) return c; return null; }

  /** src = { size, read(offset, length) -> Promise<Uint8Array> } */
  async function readMoovBytes(src) {
    let pos = 0;
    while (pos + 8 <= src.size) {
      const head = await src.read(pos, 16);
      if (head.length < 8) break;
      let size = u32(head, 0);
      const type = cc(head, 4);
      let hdr = 8;
      if (size === 1) { size = u64(head, 8); hdr = 16; }
      else if (size === 0) size = src.size - pos;
      if (size < hdr) break;
      if (type === 'moov') {
        if (size > 600 * 1024 * 1024) throw new Error('moov box too large');
        return await src.read(pos, size);
      }
      pos += size;
    }
    throw new Error('No moov box (not an MP4/MOV file or file is truncated)');
  }

  function parseDescriptors(b, start, end, out) {
    let p = start;
    while (p < end) {
      const tag = b[p++];
      let len = 0, n = 0, byte;
      do { byte = b[p++]; len = (len << 7) | (byte & 0x7F); n++; } while ((byte & 0x80) && n < 4 && p < end);
      const dEnd = Math.min(end, p + len);
      if (tag === 0x03) {
        const flags = b[p + 2];
        let q = p + 3;
        if (flags & 0x80) q += 2;
        if (flags & 0x40) q += 1 + b[q];
        if (flags & 0x20) q += 2;
        parseDescriptors(b, q, dEnd, out);
      } else if (tag === 0x04) {
        out.objectType = b[p];
        parseDescriptors(b, p + 13, dEnd, out);
      } else if (tag === 0x05) {
        out.asc = b.slice(p, dEnd);
      }
      p = dEnd;
    }
  }

  function findBoxDeep(b, start, end, type) {
    for (const c of childBoxes(b, start, end)) {
      if (c.type === type) return c;
      if (c.type === 'wave' || c.type === 'mp4a' || c.type === 'ipcm') { const r = findBoxDeep(b, c.body, c.end, type); if (r) return r; }
    }
    return null;
  }

  function parseStsd(b, stsd, handler) {
    const count = u32(b, stsd.body + 4);
    if (count < 1) return null;
    const e = stsd.body + 8;
    const size = u32(b, e);
    const eEnd = Math.min(stsd.end, e + size);
    const format = cc(b, e + 4);
    const out = { format };
    if (handler === 'soun') {
      const ver = u16(b, e + 16);
      out.channels = u16(b, e + 24);
      out.sampleSize = u16(b, e + 26);
      out.sampleRate = u32(b, e + 32) / 65536;
      let childStart = e + 36;
      if (ver === 1) { childStart = e + 52; }
      else if (ver === 2) {
        const dv = new DataView(b.buffer, b.byteOffset + e, 72);
        out.sampleRate = dv.getFloat64(40, false);
        out.channels = dv.getUint32(48, false);
        out.sampleSize = dv.getUint32(56, false);
        out.lpcmFlags = dv.getUint32(60, false);
        childStart = e + 72;
      }
      out.sampleRate = Math.round(out.sampleRate);
      const esds = findBoxDeep(b, childStart, eEnd, 'esds');
      if (esds) { const d = {}; parseDescriptors(b, esds.body + 4, esds.end, d); out.objectType = d.objectType; out.asc = d.asc || null; }
      const pcmC = findBoxDeep(b, childStart, eEnd, 'pcmC');
      if (pcmC) { out.pcmLittleEndian = !!(b[pcmC.body + 4] & 1); out.sampleSize = b[pcmC.body + 5]; }
    } else if (handler === 'vide') {
      out.width = u16(b, e + 32);
      out.height = u16(b, e + 34);
      // v5.0: colour tag (colr / nclx) written by the camera: primaries, transfer (1/6 = Rec.709, 16 = PQ, 18 = HLG), matrix
      for (const c of childBoxes(b, e + 86, eEnd)) {
        if (c.type === 'colr' && c.end - c.body >= 10) {
          const ct = cc(b, c.body);
          if (ct === 'nclx' || ct === 'nclc') out.colr = { type: ct, primaries: u16(b, c.body + 4), transfer: u16(b, c.body + 6), matrix: u16(b, c.body + 8), fullRange: ct === 'nclx' && c.end - c.body >= 11 ? (b[c.body + 10] >> 7) === 1 : null };
          break;
        }
      }
    }
    return out;
  }

  function parseTrak(b, trak) {
    const t = { handler: '', timescale: 1, duration: 0, width: 0, height: 0, entry: null, stts: null, stsc: null, stsz: null, stszConst: 0, nSamples: 0, chunkOffsets: null, editMediaTime: 0 };
    const tkhd = findChild(b, trak, 'tkhd');
    if (tkhd) {
      const v = b[tkhd.body];
      const wOff = tkhd.body + (v === 1 ? 88 : 76);
      t.width = Math.round(u32(b, wOff) / 65536); t.height = Math.round(u32(b, wOff + 4) / 65536);
      t.trackId = u32(b, tkhd.body + (v === 1 ? 20 : 12));
    }
    const edts = findChild(b, trak, 'edts');
    if (edts) {
      const elst = findChild(b, edts, 'elst');
      if (elst) {
        const v = b[elst.body]; const n = u32(b, elst.body + 4); let p = elst.body + 8;
        for (let i = 0; i < n; i++) {
          const mt = v === 1 ? (u32(b, p + 8) === 0xFFFFFFFF && u32(b, p + 12) === 0xFFFFFFFF ? -1 : u64(b, p + 8)) : s32(b, p + 4);
          p += v === 1 ? 20 : 12;
          if (mt >= 0) { t.editMediaTime = mt; break; }
        }
      }
    }
    const mdia = findChild(b, trak, 'mdia');
    if (!mdia) return t;
    const mdhd = findChild(b, mdia, 'mdhd');
    if (mdhd) {
      const v = b[mdhd.body];
      t.timescale = v === 1 ? u32(b, mdhd.body + 20) : u32(b, mdhd.body + 12);
      t.duration = v === 1 ? u64(b, mdhd.body + 24) : u32(b, mdhd.body + 16);
    }
    const hdlr = findChild(b, mdia, 'hdlr');
    if (hdlr) t.handler = cc(b, hdlr.body + 8);
    const minf = findChild(b, mdia, 'minf');
    const stbl = minf && findChild(b, minf, 'stbl');
    if (!stbl) return t;
    const stsd = findChild(b, stbl, 'stsd');
    if (stsd) t.entry = parseStsd(b, stsd, t.handler);
    const stts = findChild(b, stbl, 'stts');
    if (stts) {
      const n = u32(b, stts.body + 4); const arr = new Array(n); let total = 0;
      for (let i = 0; i < n; i++) { const c = u32(b, stts.body + 8 + i * 8); arr[i] = [c, u32(b, stts.body + 12 + i * 8)]; total += c; }
      t.stts = arr; t.nSamples = total;
    }
    if (t.handler === 'soun') {
      const stsc = findChild(b, stbl, 'stsc');
      if (stsc) { const n = u32(b, stsc.body + 4); t.stsc = []; for (let i = 0; i < n; i++) t.stsc.push([u32(b, stsc.body + 8 + i * 12), u32(b, stsc.body + 12 + i * 12)]); }
      const stsz = findChild(b, stbl, 'stsz');
      if (stsz) {
        t.stszConst = u32(b, stsz.body + 4); const n = u32(b, stsz.body + 8);
        if (!t.stszConst) { t.stsz = new Uint32Array(n); for (let i = 0; i < n; i++) t.stsz[i] = u32(b, stsz.body + 12 + i * 4); }
        t.nSamples = n;
      }
      const stco = findChild(b, stbl, 'stco'), co64 = findChild(b, stbl, 'co64');
      if (stco) { const n = u32(b, stco.body + 4); t.chunkOffsets = new Array(n); for (let i = 0; i < n; i++) t.chunkOffsets[i] = u32(b, stco.body + 8 + i * 4); }
      else if (co64) { const n = u32(b, co64.body + 4); t.chunkOffsets = new Array(n); for (let i = 0; i < n; i++) t.chunkOffsets[i] = u64(b, co64.body + 8 + i * 8); }
    }
    return t;
  }

  function parseMoov(b) {
    const root = { type: 'moov', body: 8, end: b.length };
    const first = [...childBoxes(b, 0, b.length)][0];
    const moov = first && first.type === 'moov' ? first : root;
    const info = { timescale: 1000, duration: 0, creationMs: 0, tracks: [] };
    for (const c of childBoxes(b, moov.body, moov.end)) {
      if (c.type === 'mvhd') {
        const v = b[c.body];
        const creation = v === 1 ? u64(b, c.body + 4) : u32(b, c.body + 4);
        info.timescale = v === 1 ? u32(b, c.body + 20) : u32(b, c.body + 12);
        info.duration = v === 1 ? u64(b, c.body + 24) : u32(b, c.body + 16);
        info.creationMs = creation > 2082844800 ? (creation - 2082844800) * 1000 : 0;
      } else if (c.type === 'trak') {
        info.tracks.push(parseTrak(b, c));
      }
    }
    return info;
  }

  /** Probes an MP4/MOV through a range reader. Returns a compact summary + the parsed sample tables. */
  async function probeMp4(src) {
    const moov = await readMoovBytes(src);
    const info = parseMoov(moov);
    const durationSec = info.timescale ? info.duration / info.timescale : 0;
    const vt = info.tracks.find(t => t.handler === 'vide');
    const audio = [];
    info.tracks.forEach((t, i) => {
      if (t.handler === 'soun' && t.entry) audio.push({ trackIndex: i, codec: t.entry.format, channels: t.entry.channels, sampleRate: t.entry.sampleRate, durationSec: t.timescale ? t.duration / t.timescale : 0 });
    });
    let fps = 0;
    if (vt && vt.stts && vt.duration && vt.nSamples) fps = Math.round(vt.nSamples / (vt.duration / vt.timescale) * 100) / 100;
    let ftyp = '';
    try { const h = await src.read(0, 16); if (h && h.length >= 12 && cc(h, 4) === 'ftyp') ftyp = cc(h, 8); } catch (e) { ftyp = ''; }
    return {
      durationSec, creationMs: info.creationMs, ftyp,
      video: vt ? { width: (vt.entry && vt.entry.width) || vt.width, height: (vt.entry && vt.entry.height) || vt.height, fps, codec: vt.entry ? vt.entry.format : '', color: (vt.entry && vt.entry.colr) || null } : null,
      audio, parsed: info
    };
  }

  function sampleAtMediaTime(track, m) {
    let accT = 0, accS = 0;
    for (const [count, delta] of track.stts) {
      const runT = count * delta;
      if (m < accT + runT) return accS + (delta > 0 ? Math.floor((m - accT) / delta) : 0);
      accT += runT; accS += count;
    }
    return track.nSamples;
  }
  function dtsOfSample(track, idx) {
    let accT = 0, accS = 0;
    for (const [count, delta] of track.stts) {
      if (idx < accS + count) return accT + (idx - accS) * delta;
      accT += count * delta; accS += count;
    }
    return accT;
  }
  function locateChunk(track, idx) {
    const runs = track.stsc, nChunks = track.chunkOffsets.length;
    let accS = 0;
    for (let r = 0; r < runs.length; r++) {
      const [fc, spc] = runs[r];
      const nextFirst = r + 1 < runs.length ? runs[r + 1][0] : nChunks + 1;
      const inRun = (nextFirst - fc) * spc;
      if (idx < accS + inRun) {
        const k = Math.floor((idx - accS) / spc);
        return { chunk: fc - 1 + k, first: accS + k * spc, spc };
      }
      accS += inRun;
    }
    return null;
  }
  function sampleSize(track, i) { return track.stszConst || track.stsz[i]; }
  function sumSizes(track, a, b) {
    if (track.stszConst) return (b - a) * track.stszConst;
    let s = 0; for (let i = a; i < b; i++) s += track.stsz[i]; return s;
  }

  /** Samples [i0,i1) of an audio track as contiguous byte ranges. */
  function trackByteRanges(track, i0, i1) {
    const out = [];
    let idx = i0;
    while (idx < i1) {
      const loc = locateChunk(track, idx);
      if (!loc) break;
      const within = idx - loc.first;
      const take = Math.min(loc.spc - within, i1 - idx);
      const offset = track.chunkOffsets[loc.chunk] + sumSizes(track, loc.first, idx);
      const bytes = sumSizes(track, idx, idx + take);
      const last = out[out.length - 1];
      if (last && last.offset + last.bytes === offset) { last.bytes += bytes; last.count += take; }
      else out.push({ offset, bytes, first: idx, count: take });
      idx += take;
    }
    return out;
  }

  function buildAdts(asc, sizes, payloads) {
    const aot0 = (asc[0] >> 3) & 31;
    const freqIdx = ((asc[0] & 7) << 1) | (asc[1] >> 7);
    const chanCfg = (asc[1] >> 3) & 15;
    const aot = aot0 >= 1 && aot0 <= 4 ? aot0 : 2;
    let total = 0; for (const s of sizes) total += s + 7;
    const out = new Uint8Array(total);
    let o = 0, p = 0;
    for (const s of sizes) {
      const fl = s + 7;
      out[o] = 0xFF; out[o + 1] = 0xF1;
      out[o + 2] = (((aot - 1) & 3) << 6) | ((freqIdx & 15) << 2) | ((chanCfg >> 2) & 1);
      out[o + 3] = ((chanCfg & 3) << 6) | ((fl >> 11) & 3);
      out[o + 4] = (fl >> 3) & 0xFF;
      out[o + 5] = ((fl & 7) << 5) | 0x1F;
      out[o + 6] = 0xFC;
      out.set(payloads.subarray(p, p + s), o + 7);
      o += fl; p += s;
    }
    return out;
  }

  function pcmToMono(bytes, entry, channels) {
    const fmt = entry.format;
    let bps = Math.max(1, (entry.sampleSize || 16) >> 3), le = false, isFloat = false, unsigned = false;
    if (fmt === 'sowt') le = true;
    else if (fmt === 'twos') le = false;
    else if (fmt === 'in24') { bps = 3; }
    else if (fmt === 'in32') { bps = 4; }
    else if (fmt === 'fl32') { bps = 4; isFloat = true; }
    else if (fmt === 'fl64') { bps = 8; isFloat = true; }
    else if (fmt === 'raw ') { bps = 1; unsigned = true; }
    else if (fmt === 'ipcm') { le = !!entry.pcmLittleEndian; }
    else if (fmt === 'fpcm') { le = !!entry.pcmLittleEndian; isFloat = true; }
    else if (fmt === 'lpcm') { const f = entry.lpcmFlags || 0; isFloat = !!(f & 1); le = !(f & 2); }
    if (fmt === 'twos' && bps === 1) { /* 8-bit signed */ }
    const frameBytes = bps * channels;
    const frames = Math.floor(bytes.length / frameBytes);
    const out = new Float32Array(frames);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < frames; i++) {
      let acc = 0;
      for (let c = 0; c < channels; c++) {
        const o = i * frameBytes + c * bps;
        let v;
        if (isFloat) v = bps === 8 ? dv.getFloat64(o, le) : dv.getFloat32(o, le);
        else if (bps === 1) v = unsigned ? (bytes[o] - 128) / 128 : ((bytes[o] << 24) >> 24) / 128;
        else if (bps === 2) v = dv.getInt16(o, le) / 32768;
        else if (bps === 3) { const x = le ? (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)) : ((bytes[o] << 16) | (bytes[o + 1] << 8) | bytes[o + 2]); v = ((x << 8) >> 8) / 8388608; }
        else v = dv.getInt32(o, le) / 2147483648;
        acc += v;
      }
      out[i] = acc / channels;
    }
    return out;
  }

  const PCM_FORMATS = new Set(['sowt', 'twos', 'in24', 'in32', 'fl32', 'fl64', 'raw ', 'ipcm', 'fpcm', 'lpcm']);

  /**
   * Reads a time window [t0,t1] (seconds on the file's playback timeline) of one audio track as MONO float samples.
   * Reads only the needed byte ranges, so it works on 30+ GB files.
   * opts.decodeAac(adtsBytes) -> Promise<{ samples: Float32Array (mono), sampleRate }>  (browser: decodeAudioData)
   * Returns { samples, sampleRate, startSec } where startSec is the file time of samples[0].
   */
  async function readMp4AudioWindow(src, probe, trackIndex, t0, t1, opts) {
    opts = opts || {};
    const track = probe.parsed.tracks[trackIndex];
    if (!track || track.handler !== 'soun' || !track.entry || !track.stts || !track.stsc || !track.chunkOffsets) throw new Error('Not a readable audio track');
    const ts = track.timescale;
    const editShift = (track.editMediaTime || 0) / ts;
    const m0 = Math.max(0, (t0 + editShift) * ts), m1 = Math.max(0, (t1 + editShift) * ts);
    let i0 = clamp(sampleAtMediaTime(track, m0), 0, track.nSamples);
    let i1 = clamp(sampleAtMediaTime(track, m1) + 1, 0, track.nSamples);
    const fmt = track.entry.format;
    const isPcm = PCM_FORMATS.has(fmt);
    const isAac = fmt === 'mp4a' && track.entry.asc && (track.entry.objectType == null || track.entry.objectType === 0x40 || track.entry.objectType === 0x66 || track.entry.objectType === 0x67 || track.entry.objectType === 0x68);
    if (!isPcm && !isAac) throw new Error('Unsupported audio codec ' + fmt);
    if (isAac) i0 = Math.max(0, i0 - 2); // decoder pre-roll
    if (i1 <= i0) return { samples: new Float32Array(0), sampleRate: track.entry.sampleRate, startSec: t0 };
    const ranges = trackByteRanges(track, i0, i1);
    const parts = [];
    let total = 0;
    for (const r of ranges) { const bytes = await src.read(r.offset, r.bytes); parts.push(bytes); total += bytes.length; }
    const joined = new Uint8Array(total);
    let o = 0; for (const p of parts) { joined.set(p, o); o += p.length; }
    const startMedia = dtsOfSample(track, i0);
    let startSec = startMedia / ts - editShift;
    let samples, sr;
    if (isPcm) {
      samples = pcmToMono(joined, track.entry, track.entry.channels || 1);
      sr = track.entry.sampleRate || Math.round(ts);
    } else {
      if (typeof opts.decodeAac !== 'function') throw new Error('AAC decoder not provided');
      const sizes = []; for (let i = i0; i < i1; i++) sizes.push(sampleSize(track, i));
      const adts = buildAdts(track.entry.asc, sizes, joined);
      const dec = await opts.decodeAac(adts);
      samples = dec.samples; sr = dec.sampleRate;
    }
    // Crop to the requested window
    const a = Math.max(0, Math.round((t0 - startSec) * sr));
    const b = Math.min(samples.length, Math.round((t1 - startSec) * sr));
    if (a > 0 || b < samples.length) { samples = samples.slice(a, Math.max(a, b)); startSec += a / sr; }
    return { samples, sampleRate: sr, startSec };
  }

  // ---------------------------------------------------------------------
  // Shoot analysis: audio takes, camera slots, camera <-> take assignment
  // ---------------------------------------------------------------------
  function sameNameSetDirs(audioDescs) {
    const byDir = new Map();
    for (const d of audioDescs) {
      const dir = dirOf(d.path);
      if (!byDir.has(dir)) byDir.set(dir, new Set());
      byDir.get(dir).add(normName(d.name));
    }
    const dirs = [...byDir.keys()];
    const shared = new Set();
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const A = byDir.get(dirs[i]), B = byDir.get(dirs[j]);
        let inter = 0; for (const x of A) if (B.has(x)) inter++;
        if (inter >= 1 && inter / Math.min(A.size, B.size) >= 0.5) { shared.add(dirs[i]); shared.add(dirs[j]); }
      }
    }
    return shared;
  }

  function clusterByTime(descs, toleranceSec) {
    const timed = descs.filter(d => d.startMs != null && d.durationSec);
    if (timed.length !== descs.length) return null;
    const sorted = descs.slice().sort((a, b) => a.startMs - b.startMs);
    const clusters = [];
    for (const d of sorted) {
      const s = d.startMs, e = d.startMs + d.durationSec * 1000;
      const cur = clusters[clusters.length - 1];
      if (cur && s <= cur.end + toleranceSec * 1000 && e >= cur.start - toleranceSec * 1000 && Math.abs(s - cur.start) <= Math.max(toleranceSec * 1000, (cur.end - cur.start) * 0.5)) {
        cur.files.push(d); cur.start = Math.min(cur.start, s); cur.end = Math.max(cur.end, e);
      } else clusters.push({ files: [d], start: s, end: e });
    }
    return clusters.map(c => c.files);
  }

  function groupAudioIntoTakes(audio, opts) {
    opts = opts || {};
    const mode = opts.mode || 'auto';
    if (audio.length === 0) return [];
    if (mode === 'single') return [{ key: 'all', files: audio.slice(), by: 'single' }];
    const groups = new Map();
    const add = (key, d, by) => { if (!groups.has(key)) groups.set(key, { key, files: [], by }); groups.get(key).files.push(d); };
    const reliableClock = audio.every(d => d.startSource === 'rodecaster' || d.startSource === 'bwf');

    if (mode === 'time') {
      const cl = clusterByTime(audio, 5);
      if (cl && cl.length > 1) { cl.forEach((files, i) => groups.set('time:' + i, { key: 'time:' + i, files, by: 'time' })); return [...groups.values()]; }
      return [{ key: 'all', files: audio.slice(), by: 'single' }];
    }
    if (mode === 'folder') {
      for (const d of audio) add('dir:' + dirOf(d.path), d, 'folder');
      return [...groups.values()];
    }

    // AUTO: take tokens in file names (only if >=2 distinct tokens), repeated file-name sets across sibling folders, then time clusters
    const tokens = new Set(audio.map(d => takeTokenOf(d.name)).filter(Boolean));
    const useTokens = tokens.size >= 2;
    const shared = sameNameSetDirs(audio);
    const unkeyed = [];
    for (const d of audio) {
      const tok = useTokens ? takeTokenOf(d.name) : null;
      const dir = dirOf(d.path);
      if (tok) add('tok:' + tok, d, 'token');
      else if (shared.has(dir)) add('dir:' + dir, d, 'folder');
      else unkeyed.push(d);
    }
    if (groups.size === 0) {
      if (reliableClock) {
        const cl = clusterByTime(unkeyed, 5);
        if (cl && cl.length > 1) {
          // Only split when clusters look like repeated recordings (same file-name set), never for one session of unique stems
          const sets = cl.map(f => new Set(f.map(d => normName(d.name).replace(/ ?\(\d+\)$|[ _\-]\d{2,}$|[ _\-]copy$/g, ''))));
          const repeated = sets.some((s, i) => sets.some((t, j) => j !== i && [...s].some(x => t.has(x))));
          if (repeated) { cl.forEach((files, i) => groups.set('time:' + i, { key: 'time:' + i, files, by: 'time' })); return [...groups.values()]; }
        }
      }
      return [{ key: 'all', files: audio.slice(), by: 'single' }];
    }
    // Attach leftovers (e.g. a stereo mix next to take folders) to the closest group
    for (const d of unkeyed) {
      let best = null, bestScore = Infinity;
      for (const g of groups.values()) {
        const gs = g.files.filter(f => f.startMs != null);
        let score = 1e15;
        if (d.startMs != null && gs.length) score = Math.abs(d.startMs - Math.min(...gs.map(f => f.startMs)));
        else if (g.files.some(f => dirOf(f.path) === dirOf(d.path))) score = 0;
        if (score < bestScore) { bestScore = score; best = g; }
      }
      (best || groups.values().next().value).files.push(d);
    }
    return [...groups.values()];
  }

  function takeInterval(files) {
    const timed = files.filter(f => f.startMs != null);
    if (!timed.length) return { startMs: null, endMs: null, durationSec: Math.max(0, ...files.map(f => f.durationSec || 0)), startSource: null };
    const startMs = Math.min(...timed.map(f => f.startMs));
    const durationSec = Math.max(0, ...files.map(f => f.durationSec || 0));
    const srcCount = {}; timed.forEach(f => { srcCount[f.startSource] = (srcCount[f.startSource] || 0) + 1; });
    const startSource = Object.keys(srcCount).sort((a, b) => srcCount[b] - srcCount[a])[0];
    return { startMs, endMs: startMs + durationSec * 1000, durationSec, startSource };
  }

  const VIDEO_PREF = { mp4: 0, mov: 1, m4v: 2, webm: 3, mxf: 9 };
  function videoExt(name) { const m = /\.([a-z0-9]+)$/i.exec(name); return m ? m[1].toLowerCase() : ''; }

  function dedupeVideos(videos, notes, takeDirs) {
    const byStem = new Map();
    for (const v of videos) {
      const k = dirOf(v.path).toLowerCase() + '|' + stemOf(v.name).toLowerCase().replace(/[ _\-](proxy|lowres|low|h264)$/i, '');
      if (!byStem.has(k)) byStem.set(k, []);
      byStem.get(k).push(v);
    }
    // Same clip name in a different folder with the same duration is a transcode/copy too (e.g. CLIPS001/x.MXF + export/x.mp4)
    const byName = new Map();
    for (const list of byStem.values()) {
      list.sort((a, b) => (VIDEO_PREF[videoExt(a.name)] ?? 5) - (VIDEO_PREF[videoExt(b.name)] ?? 5));
      const keep = list[0];
      for (const dropped of list.slice(1)) notes.push('Ignored ' + baseOf(dropped.path) + ' (same clip as ' + baseOf(keep.path) + ')');
      const nk = takeDirs.has(dirOf(keep.path)) ? dirOf(keep.path) + '|' + stemOf(keep.name).toLowerCase() : stemOf(keep.name).toLowerCase();
      if (!byName.has(nk)) byName.set(nk, []);
      byName.get(nk).push(keep);
    }
    const out = [];
    for (const list of byName.values()) {
      list.sort((a, b) => (VIDEO_PREF[videoExt(a.name)] ?? 5) - (VIDEO_PREF[videoExt(b.name)] ?? 5));
      out.push(list[0]);
      for (const dropped of list.slice(1)) {
        const sameClip = dropped.durationSec && list[0].durationSec && Math.abs(dropped.durationSec - list[0].durationSec) < 1.5 && (videoExt(dropped.name) !== videoExt(list[0].name) || (dropped.size > 0 && dropped.size === list[0].size));
        if (sameClip) notes.push('Ignored ' + baseOf(dropped.path) + ' (same clip as ' + baseOf(list[0].path) + ')');
        else out.push(dropped);
      }
    }
    return out;
  }

  function videoPrefixKey(d) {
    return stemOf(d.name).toLowerCase().replace(/(?:^|[^a-z0-9])(?:take|tk|rec(?:ording)?|scene|sc|shot)[ _\-.]*0*\d{1,4}(?![0-9])/ig, ' ').replace(/\d+/g, '#').replace(/[\s_\-.]+/g, '_');
  }
  function videoSig(d) { return [d.width || 0, d.height || 0, d.fps ? Math.round(d.fps) : 0, d.codec || ''].join('x'); }

  function cameraSlotKey(d, takeDirs) {
    const parts = d.path.split('/');
    for (let i = parts.length - 1; i >= 0; i--) {
      const m = CAM_TOKEN.exec(i === parts.length - 1 ? stemOf(parts[i]) : parts[i]);
      if (m) return { key: 'cam:' + m[1].toUpperCase(), token: m[1].toUpperCase() };
    }
    const dir = dirOf(d.path);
    const inTakeDir = takeDirs.has(dir);
    return { key: (inTakeDir ? '' : dir) + '|' + videoPrefixKey(d) + '|' + videoSig(d), token: null };
  }

  function chainFat32Splits(clips, notes) {
    const sorted = clips.slice().sort((a, b) => (a.startMs != null && b.startMs != null && a.startMs !== b.startMs ? a.startMs - b.startMs : natCompare(a.name, b.name)));
    const out = [];
    for (const c of sorted) {
      const prev = out[out.length - 1];
      const prevLast = prev && (prev.segments ? prev.segments[prev.segments.length - 1] : prev);
      const num = n => { const m = /(\d+)(?!.*\d)/.exec(stemOf(n)); return m ? parseInt(m[1], 10) : null; };
      let isCont = false;
      if (prevLast && prevLast.size >= FAT32_SPLIT_BYTES && videoPrefixKey(prevLast) === videoPrefixKey(c)) {
        const nA = num(prevLast.name), nB = num(c.name);
        const consecutive = nA != null && nB != null && nB === nA + 1;
        const contiguous = prevLast.startMs != null && c.startMs != null && prevLast.durationSec && Math.abs(c.startMs - (prevLast.startMs + prevLast.durationSec * 1000)) <= 3000;
        isCont = consecutive || contiguous;
      }
      if (isCont) {
        if (!prev.segments) { out[out.length - 1] = Object.assign({}, prev, { segments: [prev], chain: true }); }
        const head = out[out.length - 1];
        head.segments.push(c);
        head.durationSec = head.segments.reduce((s, x) => s + (x.durationSec || 0), 0);
        head.size = head.segments.reduce((s, x) => s + (x.size || 0), 0);
        notes.push(baseOf(c.path) + ' continues ' + baseOf(prevLast.path) + ' (4 GB camera split — one recording, not a new take)');
      } else out.push(c);
    }
    return out;
  }

  /**
   * Analyses a dropped shoot. descs: array of
   *   { path, name, size, lastModified, kind: 'audio'|'video', durationSec?, startMs?, startSource?, width?, height?, fps?, codec?, playable? }
   * opts.mode: 'auto' | 'folder' | 'time' | 'single'
   */
  function analyzeShoot(descs, opts) {
    opts = opts || {};
    const warnings = [], notes = [];
    const audio = [], videoRaw = [];
    for (const d of descs) {
      d.path = relPathOf(d); d.name = baseOf(d.path);
      if (d.kind === 'audio' || (!d.kind && AUDIO_EXTS.test(d.name))) audio.push(d);
      else if (d.kind === 'video' || (!d.kind && VIDEO_EXTS.test(d.name))) videoRaw.push(d);
    }
    const groups = groupAudioIntoTakes(audio, opts);
    const takes = groups.map(g => {
      const files = g.files.slice().sort((a, b) => natCompare(a.path, b.path));
      const iv = takeInterval(files);
      return { _g: g, files, startMs: iv.startMs, endMs: iv.endMs, durationSec: iv.durationSec, startSource: iv.startSource, by: g.by, dir: dirOf(files[0].path) };
    });
    // Order: recorder start time when every take has one, otherwise natural folder/file order
    const allTimed = takes.every(t => t.startMs != null);
    takes.sort((a, b) => allTimed && a.startMs !== b.startMs ? a.startMs - b.startMs : natCompare(a.files[0].path, b.files[0].path));
    const sources = new Set(takes.map(t => t.startSource));
    const clockConsistent = allTimed && sources.size === 1;
    takes.forEach((t, i) => {
      t.index = i + 1; t.id = 'take_' + (i + 1); t.label = 'Take ' + (i + 1);
      const folderName = t.by === 'folder' || t.by === 'single' ? lastSegment(t.dir) : '';
      t.sourceLabel = folderName || (t.by === 'token' ? 'take ' + t._g.key.slice(4) : '');
      t.mainMix = t.files.find(f => isMainMixName(f.name)) || null;
      t.audioCount = t.files.length;
      t.micCount = t.files.filter(f => f !== t.mainMix).length;
      t.cams = [];
      delete t._g;
    });

    // ----- cameras -----
    const takeDirs = new Set(takes.length > 1 ? takes.map(t => t.dir) : []);
    let videos = videoRaw.filter(v => {
      const twin = videoExt(v.name) === 'mxf' && videoRaw.find(o => o !== v && stemOf(o.name).toLowerCase() === stemOf(v.name).toLowerCase() && videoExt(o.name) !== 'mxf');
      if (twin) {
        // v4.5: keep the MXF original as an AUDIO sidecar — browsers cannot play it, but Podcast Studio can read its sound for sync
        const sameLen = !(twin.durationSec && v.durationSec) || Math.abs(twin.durationSec - v.durationSec) < 2;
        if (sameLen && !twin.audioSidecar) twin.audioSidecar = v;
        notes.push('Using ' + baseOf(twin.path) + ' instead of the camera original ' + baseOf(v.path) + ' (browsers cannot play MXF)' + (sameLen ? ' — its audio is read from the original when the mp4 has none' : ''));
      }
      return !twin;
    });
    videos = dedupeVideos(videos, notes, takeDirs);
    for (const v of videos) if (v.playable === false || videoExt(v.name) === 'mxf') warnings.push(baseOf(v.path) + ' cannot be played in a browser — export an H.264 .mp4 of it first.');
    videos = videos.filter(v => v.playable !== false && videoExt(v.name) !== 'mxf');

    const slotMap = new Map();
    for (const v of videos) {
      const k = cameraSlotKey(v, takeDirs);
      if (!slotMap.has(k.key)) slotMap.set(k.key, { key: k.key, token: k.token, clips: [] });
      slotMap.get(k.key).clips.push(v);
    }
    // Merge slots that are the same physical camera in different card folders (same prefix + signature, sequential folders, never rolling at the same time)
    const slots = [...slotMap.values()];
    const base = s => { const parts = s.key.split('|'); return parts.length === 3 ? { dir: parts[0].replace(/\d+/g, '#'), prefix: parts[1], sig: parts[2] } : null; };
    for (let i = 0; i < slots.length; i++) {
      for (let j = slots.length - 1; j > i; j--) {
        const A = base(slots[i]), B = base(slots[j]);
        if (!A || !B || A.dir !== B.dir || A.prefix !== B.prefix || A.sig !== B.sig || A.dir === '') continue;
        const overlaps = slots[i].clips.some(a => slots[j].clips.some(b => a.startMs != null && b.startMs != null && a.durationSec && b.durationSec &&
          a.startMs < b.startMs + b.durationSec * 1000 && b.startMs < a.startMs + a.durationSec * 1000));
        const bothSingleLong = slots[i].clips.length === 1 && slots[j].clips.length === 1 && takes.length > 1;
        if (overlaps || bothSingleLong) continue;
        slots[i].clips.push(...slots[j].clips); slots.splice(j, 1);
      }
    }
    slots.sort((a, b) => {
      if (a.token && b.token) return natCompare(a.token, b.token);
      if (a.token) return -1; if (b.token) return 1;
      return natCompare(a.clips[0].path, b.clips[0].path);
    });
    if (slots.length > 5) warnings.push((slots.length - 5) + ' extra camera angle(s) skipped (max 5).');
    const cameras = slots.slice(0, 5).map((s, i) => {
      const clips = chainFat32Splits(s.clips, notes);
      const first = clips[0];
      return { slot: i + 1, id: 'cam_' + (i + 1), key: s.key, clips, label: 'Cam ' + (i + 1), shortName: stemOf(first.name).slice(0, 22), width: first.width || 0, height: first.height || 0, fps: first.fps || 0 };
    });

    // ----- assign camera clips to takes -----
    const maxTake = Math.max(1, ...takes.map(t => t.durationSec || 0));
    for (const cam of cameras) {
      const clips = cam.clips;
      const unassigned = new Set(takes.map(t => t.id));
      const assign = (take, clip, shared) => {
        let est = null;
        if (shared && clip.startMs != null && take.startMs != null && clip.startSource !== 'file-time-unreliable') {
          const e = (take.startMs - clip.startMs) / 1000;
          if (e >= -2 && clip.durationSec && e + (take.durationSec || 0) <= clip.durationSec + 5) est = e;
        }
        take.cams.push({ slot: cam.slot, camId: cam.id, clip, shared: !!shared, camTimeEstSec: est });
        unassigned.delete(take.id);
      };
      // 1) clips that live in a take's folder / carry its take token
      const loose = [];
      for (const clip of clips) {
        const dir = dirOf(clip.path), tok = takeTokenOf(clip.name);
        let tk = takes.length > 1 && dir ? takes.find(t => t.by === 'folder' && t.dir && (t.dir === dir || dir.startsWith(t.dir + '/'))) : null;
        if (!tk && tok && takes.length > 1) tk = takes.find(t => t.by === 'token' && t.sourceLabel === 'take ' + tok);
        if (tk && !tk.cams.some(c => c.slot === cam.slot)) assign(tk, clip, false); else loose.push(clip);
      }
      if (!loose.length) { cam.mode = 'per-take'; continue; }
      const open = takes.filter(t => unassigned.has(t.id));
      const longClip = loose.some(c => (c.durationSec || 0) > 1.6 * maxTake + 60);
      if (!longClip && loose.length >= 2 && loose.length === open.length) {
        // one clip per take, matched in order of start time (or name)
        const ordered = loose.slice().sort((a, b) => (a.startMs != null && b.startMs != null && a.startMs !== b.startMs) ? a.startMs - b.startMs : natCompare(a.name, b.name));
        open.forEach((t, i) => assign(t, ordered[i], false));
        cam.mode = 'per-take';
      } else if (loose.length === 1 || longClip || loose.length < open.length) {
        if (loose.length === 1 || longClip) {
          const clip = loose.slice().sort((a, b) => (b.durationSec || 0) - (a.durationSec || 0))[0];
          for (const t of open) assign(t, clip, true);
          cam.mode = takes.length > 1 ? 'session' : 'per-take';
        } else {
          // fewer clips than takes: assign by wall-clock overlap when the camera clock is believable, otherwise leave the take without this camera
          for (const t of open) {
            let best = null, bestOv = 0;
            for (const c of loose) {
              if (c.startMs == null || t.startMs == null || !c.durationSec) continue;
              const ov = Math.min(c.startMs + c.durationSec * 1000, t.endMs) - Math.max(c.startMs, t.startMs);
              if (ov > bestOv) { bestOv = ov; best = c; }
            }
            if (best) assign(t, best, true);
          }
          cam.mode = 'session';
        }
      } else {
        // more clips than takes: keep the longest per take by order
        const ordered = loose.slice().sort((a, b) => natCompare(a.name, b.name));
        open.forEach((t, i) => { if (ordered[i]) assign(t, ordered[i], false); });
        cam.mode = 'per-take';
      }
    }
    for (const t of takes) t.cams.sort((a, b) => a.slot - b.slot);
    for (const t of takes) {
      for (const cam of cameras) if (!t.cams.some(c => c.slot === cam.slot)) t.notes = (t.notes || []).concat([cam.label + ' has no clip for this take']);
    }
    if (takes.length > 1 && !clockConsistent) warnings.push('Recording start times are missing or from mixed sources — takes are ordered by name; camera offsets cannot be carried over between takes automatically.');

    return { takes, cameras, warnings, notes, multi: takes.length > 1, clockConsistent, mode: opts.mode || 'auto' };
  }

  // ---------------------------------------------------------------------
  // Offset propagation between takes (cameras roll continuously across takes)
  // Convention (same as lib.js): offsetSec = master time when camera time == 0
  // ---------------------------------------------------------------------
  function takeDeltaSec(fromTake, toTake) {
    if (!fromTake || !toTake || fromTake.startMs == null || toTake.startMs == null) return null;
    if (fromTake.startSource !== toTake.startSource) return null;
    return (toTake.startMs - fromTake.startMs) / 1000;
  }
  function propagateOffset(takes, fromId, offsetSec) {
    const from = takes.find(t => t.id === fromId);
    const out = {};
    for (const t of takes) {
      if (t.id === fromId) continue;
      const d = takeDeltaSec(from, t);
      if (d == null) continue;
      out[t.id] = Math.round((offsetSec - d) * 1000) / 1000;
    }
    return out;
  }

  return {
    AUDIO_EXTS, VIDEO_EXTS, PLAYABLE_VIDEO_EXTS,
    natCompare, relPathOf, normName, takeTokenOf, isMainMixName,
    parseRodeMetaXml, parseWavInfo, bwfStartMs, resolveAudioTiming,
    readMoovBytes, parseMoov, probeMp4, readMp4AudioWindow, trackByteRanges, buildAdts, pcmToMono,
    groupAudioIntoTakes, analyzeShoot, chainFat32Splits, takeDeltaSec, propagateOffset
  };
});
