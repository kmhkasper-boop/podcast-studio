/* Podcast Studio v4.5 — pure-JS MXF (OP1a, frame-wrapped) audio-window reader.
 * Reads only the header/index (a few MB) and the small sound elements of the frames you ask for,
 * so a 25+ GB camera original can be audio-synced without ever loading it. Works in the browser
 * (window.PodcastMxf) and in Node. 100% local, read-only.
 *
 * A "src" is { size, read(offset, length) -> Promise<Uint8Array> } (same shape takes.js uses).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PodcastMxf = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const u16 = (b, o) => (b[o] << 8) | b[o + 1];
  const u32 = (b, o) => ((b[o] * 16777216) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]);
  const i32 = (b, o) => (u32(b, o) | 0);
  const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
  const isSmpteKey = k => k.length >= 16 && k[0] === 0x06 && k[1] === 0x0e && k[2] === 0x2b && k[3] === 0x34;

  function readBer(b, o) {
    const f = b[o];
    if (f < 0x80) return { len: f, n: 1 };
    const k = f & 0x7f;
    if (k === 0 || k > 8) return null;
    let len = 0;
    for (let i = 0; i < k; i++) len = len * 256 + b[o + 1 + i];
    return { len, n: 1 + k };
  }
  function parseKlvAt(buf, o) {
    if (o + 17 > buf.length) return null;
    const key = buf.subarray(o, o + 16);
    if (!isSmpteKey(key)) return null;
    const ber = readBer(buf, o + 16);
    if (!ber) return null;
    return { key, len: ber.len, hdr: 16 + ber.n, off: o };
  }
  const isPartitionKey = k => k[4] === 0x02 && k[5] === 0x05 && k[6] === 0x01 && k[8] === 0x0d && k[9] === 0x01 && k[10] === 0x02 && k[11] === 0x01 && k[12] === 0x01 && (k[13] === 0x02 || k[13] === 0x03 || k[13] === 0x04);
  const isFillKey = k => k[4] === 0x01 && k[5] === 0x01 && k[6] === 0x01 && k[8] === 0x03 && k[9] === 0x01 && k[10] === 0x02 && k[11] === 0x10 && k[12] === 0x01;
  const isIndexSegmentKey = k => k[5] === 0x53 && k[8] === 0x0d && k[9] === 0x01 && k[10] === 0x02 && k[11] === 0x01 && k[12] === 0x01 && k[13] === 0x10 && k[14] === 0x01;
  const isSystemItemKey = k => k[8] === 0x0d && k[9] === 0x01 && k[10] === 0x03 && k[11] === 0x01 && (k[12] === 0x04 || k[12] === 0x14) && k[5] === 0x05;
  /** GC sound (0x16) or CP sound (0x06) essence element. */
  const isSoundElementKey = k => k[4] === 0x01 && k[5] === 0x02 && k[8] === 0x0d && k[9] === 0x01 && k[10] === 0x03 && k[11] === 0x01 && (k[12] === 0x16 || k[12] === 0x06);

  async function readKlv(src, off) {
    const k = parseKlvAt(await src.read(off, 40), 0);
    return k ? Object.assign(k, { off }) : null;
  }

  function parsePartitionPack(b, hdr) {
    // b = pack value bytes
    return {
      major: u16(b, 0), minor: u16(b, 2), kag: u32(b, 4),
      thisPartition: u64(b, 8), prevPartition: u64(b, 16), footerPartition: u64(b, 24),
      headerByteCount: u64(b, 32), indexByteCount: u64(b, 40), indexSID: u32(b, 48),
      bodyOffset: u64(b, 52), bodySID: u32(b, 60)
    };
  }

  function parseLocalSet(b, o, len) {
    const tags = {};
    let p = o;
    const end = o + len;
    while (p + 4 <= end) {
      const tag = u16(b, p), l = u16(b, p + 2);
      if (p + 4 + l > end) break;
      tags[tag] = b.subarray(p + 4, p + 4 + l);
      p += 4 + l;
    }
    return tags;
  }

  function parseIndexSegment(tags) {
    const t = x => tags[x];
    const seg = { editRate: [25, 1], start: 0, duration: 0, editUnitByteCount: 0, indexSID: 0, bodySID: 0, sliceCount: 0, posTableCount: 0, deltas: [], entries: [], entryLen: 0 };
    if (t(0x3f0b)) seg.editRate = [u32(t(0x3f0b), 0), u32(t(0x3f0b), 4)];
    if (t(0x3f0c)) seg.start = u64(t(0x3f0c), 0);
    if (t(0x3f0d)) seg.duration = u64(t(0x3f0d), 0);
    if (t(0x3f05)) seg.editUnitByteCount = u32(t(0x3f05), 0);
    if (t(0x3f06)) seg.indexSID = u32(t(0x3f06), 0);
    if (t(0x3f07)) seg.bodySID = u32(t(0x3f07), 0);
    if (t(0x3f08)) seg.sliceCount = t(0x3f08)[0];
    if (t(0x3f0e)) seg.posTableCount = t(0x3f0e)[0];
    const da = t(0x3f09);
    if (da && da.length >= 8) {
      const n = u32(da, 0), l = u32(da, 4);
      for (let i = 0; i < n && 8 + (i + 1) * l <= da.length; i++) {
        const o = 8 + i * l;
        seg.deltas.push({ posTable: (da[o] << 24) >> 24, slice: da[o + 1], elemDelta: u32(da, o + 2) });
      }
    }
    const ea = t(0x3f0a);
    if (ea && ea.length >= 8) {
      const n = u32(ea, 0), l = u32(ea, 4);
      seg.entryLen = l;
      seg.entryCount = n;
      seg.entryBytes = ea.subarray(8, 8 + n * l);
    }
    return seg;
  }

  /** Walks KLVs in a buffer and returns local-set descriptors (sound essence descriptors only). */
  function parseHeaderMetadata(buf) {
    const descs = [];
    let p = 0;
    while (p + 17 <= buf.length) {
      const k = parseKlvAt(buf, p);
      if (!k) break;
      const valOff = p + k.hdr;
      // 0x42 GenericSoundEssenceDescriptor, 0x43? (kept for safety), 0x47 AES3PCM, 0x48 WaveAudio
      if (k.key[5] === 0x53 && k.key[8] === 0x0d && k.key[9] === 0x01 && k.key[10] === 0x01 && k.key[11] === 0x01 && k.key[12] === 0x01 && k.key[13] === 0x01 &&
          (k.key[14] === 0x42 || k.key[14] === 0x47 || k.key[14] === 0x48) && valOff + k.len <= buf.length) {
        const tags = parseLocalSet(buf, valOff, k.len);
        const d = { type: k.key[14] };
        if (tags[0x3d07]) d.channels = u32(tags[0x3d07], 0);
        if (tags[0x3d01]) d.bits = u32(tags[0x3d01], 0);
        if (tags[0x3d03] && tags[0x3d03].length >= 8) { const nu = u32(tags[0x3d03], 0), de = u32(tags[0x3d03], 4); if (de) d.sampleRate = nu / de; }
        if (tags[0x3d0a]) d.blockAlign = u16(tags[0x3d0a], 0);
        if (tags[0x3006]) d.linkedTrackId = u32(tags[0x3006], 0);
        descs.push(d);
      }
      p = valOff + k.len;
    }
    return descs;
  }

  /** Finds the header partition (handles a run-in before the first partition key). */
  async function findHeader(src) {
    const first = await src.read(0, Math.min(src.size, 65536 + 64));
    for (let i = 0; i + 17 < first.length; i++) {
      if (first[i] === 0x06 && first[i + 1] === 0x0e && first[i + 2] === 0x2b && first[i + 3] === 0x34 && isPartitionKey(first.subarray(i, i + 16)) && first[i + 13] === 0x02) return i;
    }
    return -1;
  }

  /** Header metadata starts after the KAG fill that follows a partition pack. */
  async function skipFill(src, pos) {
    const k = await readKlv(src, pos);
    return k && isFillKey(k.key) ? pos + k.hdr + k.len : pos;
  }

  async function probeMxf(src) {
    const runIn = await findHeader(src);
    if (runIn < 0) throw new Error('Not an MXF file');
    // ---- partitions via the Random Index Pack (last 4 bytes = RIP length) ----
    const partOffsets = new Set([runIn]);
    try {
      const tail = await src.read(src.size - 4, 4);
      const ripLen = u32(tail, 0);
      if (ripLen > 20 && ripLen < 8 * 1024 * 1024) {
        const rip = await src.read(src.size - ripLen, ripLen);
        const k = parseKlvAt(rip, 0);
        if (k && k.key[13] === 0x11) {
          const n = Math.floor((k.len - 4) / 12);
          for (let i = 0; i < n; i++) partOffsets.add(u64(rip, k.hdr + i * 12 + 4) + runIn);
        }
      }
    } catch (e) { /* no RIP: header + footer pointer below */ }
    let parts = [];
    for (const off of [...partOffsets].sort((a, b) => a - b)) {
      const h = await src.read(off, 17 + 8 + 4 * 16 + 80);
      const k = parseKlvAt(h, 0);
      if (!k || !isPartitionKey(k.key)) continue;
      const need = k.hdr + k.len;
      const full = need <= h.length ? h : await src.read(off, need);
      const p = parsePartitionPack(full.subarray(k.hdr, k.hdr + k.len), k.hdr);
      const type = k.key[13];
      const packEnd = off + k.hdr + k.len;
      const metaStart = await skipFill(src, packEnd);
      parts.push(Object.assign(p, { off, type, packEnd, metaStart, indexStart: metaStart + p.headerByteCount, essenceStart: metaStart + p.headerByteCount + p.indexByteCount }));
    }
    if (!parts.length) throw new Error('No MXF partitions found');
    // footer pointer fallback when there is no RIP
    if (parts.length === 1 && parts[0].footerPartition && parts[0].footerPartition + runIn < src.size) {
      try {
        const off = parts[0].footerPartition + runIn;
        const h = await src.read(off, 200);
        const k = parseKlvAt(h, 0);
        if (k && isPartitionKey(k.key)) {
          const p = parsePartitionPack(h.subarray(k.hdr, k.hdr + k.len), k.hdr);
          const packEnd = off + k.hdr + k.len;
          const metaStart = await skipFill(src, packEnd);
          parts.push(Object.assign(p, { off, type: k.key[13], packEnd, metaStart, indexStart: metaStart + p.headerByteCount, essenceStart: metaStart + p.headerByteCount + p.indexByteCount }));
        }
      } catch (e) { /* ignore */ }
    }

    // ---- header metadata: sound descriptors ----
    let descriptors = [];
    const hp = parts.find(p => p.headerByteCount > 0);
    if (hp) {
      const len = Math.min(hp.headerByteCount, 8 * 1024 * 1024);
      descriptors = parseHeaderMetadata(await src.read(hp.metaStart, len));
    }

    // ---- index tables (every partition that carries one) ----
    const segs = [];
    for (const p of parts) {
      if (!p.indexByteCount || p.indexByteCount > 256 * 1024 * 1024) continue;
      const buf = await src.read(p.indexStart, p.indexByteCount);
      let o = 0;
      while (o + 17 <= buf.length) {
        const k = parseKlvAt(buf, o);
        if (!k) break;
        if (isIndexSegmentKey(k.key) && o + k.hdr + k.len <= buf.length) segs.push(parseIndexSegment(parseLocalSet(buf, o + k.hdr, k.len)));
        o += k.hdr + k.len;
      }
    }
    if (!segs.length) throw new Error('MXF index table not found');
    const sid = segs[0].indexSID;
    const useSegs = segs.filter(s => s.indexSID === sid).sort((a, b) => a.start - b.start);
    const bodySID = useSegs[0].bodySID;
    const editRate = useSegs[0].editRate;
    let frames = 0;
    for (const s of useSegs) frames = Math.max(frames, s.start + s.duration);
    const stream = new Float64Array(frames);
    const maxSlices = Math.max(0, ...useSegs.map(s => s.sliceCount));
    const slices = [];
    for (let i = 0; i < maxSlices; i++) slices.push(new Float64Array(frames));
    const have = new Uint8Array(frames);
    for (const s of useSegs) {
      if (s.entryCount) {
        for (let i = 0; i < s.entryCount && s.start + i < frames; i++) {
          const o = i * s.entryLen, f = s.start + i;
          stream[f] = u64(s.entryBytes, o + 3);
          for (let k = 0; k < s.sliceCount; k++) slices[k][f] = u32(s.entryBytes, o + 11 + 4 * k);
          have[f] = 1;
        }
      } else if (s.editUnitByteCount) {
        for (let i = 0; i < s.duration && s.start + i < frames; i++) { stream[s.start + i] = (s.start + i) * s.editUnitByteCount; have[s.start + i] = 1; }
      }
    }
    let missing = 0;
    for (let i = 0; i < frames; i++) if (!have[i]) missing++;

    const dd = descriptors.filter(d => d.channels || d.bits);
    const sampleRate = (dd.find(d => d.sampleRate) || {}).sampleRate || 48000;
    const probe = {
      kind: 'mxf', runIn, parts, bodySID, editRate, frames, fps: editRate[0] / editRate[1],
      durationSec: frames * editRate[1] / editRate[0], sampleRate, descriptors: dd,
      stream, slices, sliceCount: maxSlices, soundSlice: -1, missingIndexEntries: missing, size: src.size
    };
    // Which slice carries the sound elements? Verify against the first frame.
    for (let s = 0; s < maxSlices && probe.soundSlice < 0; s++) {
      try {
        const cp = essenceFileOffset(probe, stream[0]);
        if (cp == null) continue;
        const k = await readKlv(src, cp + slices[s][0]);
        if (k && isSoundElementKey(k.key)) probe.soundSlice = s;
      } catch (e) { /* try next */ }
    }
    return probe;
  }

  function essenceFileOffset(probe, streamOffset) {
    let best = null;
    for (const p of probe.parts) {
      if (p.bodySID !== probe.bodySID) continue;
      if (p.bodyOffset <= streamOffset && (!best || p.bodyOffset >= best.bodyOffset)) best = p;
    }
    return best ? best.essenceStart + (streamOffset - best.bodyOffset) : null;
  }

  /** Raw sound elements of one frame: [{ num, bytes }] in element order. */
  async function readFrameSound(src, probe, f) {
    const cp = essenceFileOffset(probe, probe.stream[f]);
    if (cp == null) return [];
    const parseBlock = (buf, start) => {
      const out = [];
      let o = start;
      while (o + 17 <= buf.length) {
        const k = parseKlvAt(buf, o);
        if (!k) break;
        if (isSoundElementKey(k.key)) {
          if (o + k.hdr + k.len > buf.length) return { out, truncated: true, need: o + k.hdr + k.len };
          out.push({ num: k.key[15], bytes: buf.subarray(o + k.hdr, o + k.hdr + k.len) });
        } else if (!isFillKey(k.key) && out.length) break;
        o += k.hdr + k.len;
        if (o - start > 4 * 1024 * 1024) break;
      }
      return { out, truncated: false };
    };
    if (probe.soundSlice >= 0) {
      const pos = cp + probe.slices[probe.soundSlice][f];
      let size = probe.soundBlock || 65536;
      for (let tries = 0; tries < 4; tries++) {
        const buf = await src.read(pos, Math.min(size, src.size - pos));
        const r = parseBlock(buf, 0);
        if (r.truncated) { size = Math.max(size * 2, r.need + 4096); continue; }
        if (r.out.length) { probe.soundBlock = Math.max(probe.soundBlock || 0, 65536); return r.out; }
        break;
      }
    }
    // Fallback: walk the content package from its first KLV (skips the picture element by length only)
    let pos = cp;
    const out = [];
    for (let i = 0; i < 64; i++) {
      const k = await readKlv(src, pos);
      if (!k) break;
      if (pos > cp && isSystemItemKey(k.key)) break;
      if (isSoundElementKey(k.key)) {
        const bytes = await src.read(pos + k.hdr, k.len);
        out.push({ num: k.key[15], bytes });
      } else if (out.length && !isFillKey(k.key)) break;
      pos += k.hdr + k.len;
    }
    return out;
  }

  function decodePcm(bytes, bps, chPerElem) {
    const frames = Math.floor(bytes.length / (bps * chPerElem));
    const out = [];
    for (let c = 0; c < chPerElem; c++) out.push(new Float32Array(frames));
    let o = 0;
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < chPerElem; c++) {
        let v;
        if (bps === 3) { v = (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)); if (v & 0x800000) v |= ~0xffffff; v /= 8388608; }
        else if (bps === 2) { v = ((bytes[o] | (bytes[o + 1] << 8)) << 16 >> 16) / 32768; }
        else { v = ((bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >> 8) / 8388608; }
        out[c][i] = v;
        o += bps;
      }
    }
    return out;
  }

  function rmsDbOf(a) {
    if (!a.length) return -120;
    let s = 0;
    for (let i = 0; i < a.length; i += 2) s += a[i] * a[i];
    const r = Math.sqrt(s / Math.ceil(a.length / 2));
    return r > 1e-9 ? 20 * Math.log10(r) : -120;
  }

  /**
   * Reads [t0, t1) seconds of every sound channel. Returns
   * { channels: Float32Array[], sampleRate, startSec, samples (mono mix of the live channels), channelRmsDb, activeChannels }.
   */
  async function readMxfAudioWindow(src, probe, t0, t1, opts) {
    opts = opts || {};
    const fps = probe.fps;
    const f0 = Math.max(0, Math.min(probe.frames - 1, Math.floor(t0 * fps + 1e-9)));
    const f1 = Math.max(f0 + 1, Math.min(probe.frames, Math.ceil(t1 * fps - 1e-9)));
    const spfNominal = probe.sampleRate / fps;
    const perFrame = new Array(f1 - f0);
    const BATCH = opts.concurrency || 12;
    for (let i = f0; i < f1; i += BATCH) {
      const idx = [];
      for (let j = i; j < Math.min(f1, i + BATCH); j++) idx.push(j);
      const got = await Promise.all(idx.map(j => readFrameSound(src, probe, j)));
      got.forEach((g, k) => { perFrame[idx[k] - f0] = g; });
      if (opts.onProgress) opts.onProgress((i - f0) / (f1 - f0));
    }
    // layout from the first non-empty frame
    const first = perFrame.find(g => g && g.length);
    if (!first) return { channels: [], sampleRate: probe.sampleRate, startSec: f0 / fps, samples: new Float32Array(0), channelRmsDb: [], activeChannels: [] };
    const len0 = first[0].bytes.length;
    const dsc = probe.descriptors || [];
    let bps = 0, chPerElem = 1;
    const bits = (dsc.find(d => d.bits) || {}).bits || 0;
    const bytesPerSampleFrame = len0 / spfNominal;
    if (Math.abs(bytesPerSampleFrame - Math.round(bytesPerSampleFrame)) < 0.01) {
      const bsf = Math.round(bytesPerSampleFrame);
      const preferred = bits ? Math.ceil(bits / 8) : 0;
      if (preferred && bsf % preferred === 0) { bps = preferred; chPerElem = bsf / preferred; }
      else if (bsf >= 2 && bsf <= 4) { bps = bsf; chPerElem = 1; }
      else if (bsf % 3 === 0) { bps = 3; chPerElem = bsf / 3; }
      else if (bsf % 2 === 0) { bps = 2; chPerElem = bsf / 2; }
    }
    if (!bps) throw new Error('Unsupported MXF audio layout (' + len0 + ' bytes per frame)');
    const nElem = first.length;
    const nCh = nElem * chPerElem;
    const chunks = Array.from({ length: nCh }, () => []);
    let total = 0;
    for (const g of perFrame) {
      if (!g || g.length < nElem) { // missing frame: pad silence of nominal length
        const pad = Math.round(spfNominal);
        for (let c = 0; c < nCh; c++) chunks[c].push(new Float32Array(pad));
        total += pad; continue;
      }
      let n = 0;
      for (let e = 0; e < nElem; e++) {
        const dec = decodePcm(g[e].bytes, bps, chPerElem);
        for (let c = 0; c < chPerElem; c++) { chunks[e * chPerElem + c].push(dec[c]); n = dec[c].length; }
      }
      total += n;
    }
    const channels = chunks.map(list => { const out = new Float32Array(total); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; });
    const channelRmsDb = channels.map(rmsDbOf);
    const maxDb = Math.max(...channelRmsDb);
    const thr = Math.max(-75, maxDb - (opts.activeWithinDb != null ? opts.activeWithinDb : 18));
    const activeChannels = channelRmsDb.map((d, i) => (d > thr ? i : -1)).filter(i => i >= 0);
    const samples = new Float32Array(total);
    if (activeChannels.length) {
      for (const c of activeChannels) { const a = channels[c]; for (let i = 0; i < total; i++) samples[i] += a[i] / activeChannels.length; }
    }
    return { channels, sampleRate: probe.sampleRate, startSec: f0 / fps, samples, channelRmsDb, activeChannels, bytesPerSample: bps, channelsPerElement: chPerElem };
  }


  /** v6.2.5: TimecodeComponent sets (06.0e.2b.34.02.53.01.01.0d.01.01.01.01.01.14.00) in header metadata:
   *  0x1501 StartTimecode (frames), 0x1502 RoundedTimecodeBase, 0x1503 DropFrame. */
  function parseTimecodeComponents(buf) {
    const out = [];
    let p = 0;
    while (p + 17 <= buf.length) {
      const k = parseKlvAt(buf, p);
      if (!k) break;
      const valOff = p + k.hdr;
      if (k.key[4] === 0x02 && k.key[5] === 0x53 && k.key[8] === 0x0d && k.key[9] === 0x01 && k.key[10] === 0x01 && k.key[11] === 0x01 &&
          k.key[12] === 0x01 && k.key[13] === 0x01 && k.key[14] === 0x14 && valOff + k.len <= buf.length) {
        const tags = parseLocalSet(buf, valOff, k.len);
        if (tags[0x1501] && tags[0x1501].length >= 8 && tags[0x1502]) {
          out.push({ frames: u64(tags[0x1501], 0), base: u16(tags[0x1502], 0), drop: !!(tags[0x1503] && tags[0x1503][0]) });
        }
      }
      p = valOff + k.len;
    }
    return out;
  }

  /** v6.2.5: start timecode of an MXF file from its header partition only (a few hundred KB, zero-copy). */
  async function probeMxfTimecode(src) {
    const runIn = await findHeader(src);
    if (runIn < 0) return null;
    const h = await src.read(runIn, 17 + 8 + 4 * 16 + 80);
    const k = parseKlvAt(h, 0);
    if (!k || !isPartitionKey(k.key)) return null;
    const full = k.hdr + k.len <= h.length ? h : await src.read(runIn, k.hdr + k.len);
    const pp = parsePartitionPack(full.subarray(k.hdr, k.hdr + k.len), k.hdr);
    if (!pp.headerByteCount) return null;
    const metaStart = await skipFill(src, runIn + k.hdr + k.len);
    const meta = await src.read(metaStart, Math.min(pp.headerByteCount, 8 * 1024 * 1024));
    const tcs = parseTimecodeComponents(meta);
    if (!tcs.length) return null;
    const tc = tcs.find(t => t.frames > 0) || tcs[0];
    const base = tc.base || 25;
    // 30/60 with drop-frame (or rounded 30/60 bases from NTSC cameras) are 1001-rate; everything else integer
    const ntsc = tc.drop;
    const num = ntsc ? base * 1000 : base, den = ntsc ? 1001 : 1;
    const p2 = n => String(n).padStart(2, '0');
    const s = Math.floor(tc.frames / base);
    const text = p2(Math.floor(s / 3600) % 24) + ':' + p2(Math.floor(s / 60) % 60) + ':' + p2(s % 60) + ':' + p2(tc.frames % base) + (tc.drop ? ' DF' : '');
    return { kind: 'mxf', video: { num, den, fps: num / den }, timecode: { frames: tc.frames, num, den, base, drop: tc.drop, text } };
  }

  /** Same-stem .MXF original next to an .mp4/.mov (used as the audio source when the mp4 has none). */
  function sidecarStem(name) { return String(name || '').replace(/\.[^.\/\\]+$/, '').toLowerCase(); }

  return { probeMxf, probeMxfTimecode, parseTimecodeComponents, readMxfAudioWindow, readFrameSound, essenceFileOffset, decodePcm, parseHeaderMetadata, parseIndexSegment, findHeader, sidecarStem };
});
