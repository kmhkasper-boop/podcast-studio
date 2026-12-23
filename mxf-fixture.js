/* Synthetic OP1a MXF builder used by the unit tests and the Playwright fixture (never real footage). */
'use strict';
const K = (...b) => Uint8Array.from(b);
const KEY_FILL = K(0x06,0x0e,0x2b,0x34,0x01,0x01,0x01,0x02,0x03,0x01,0x02,0x10,0x01,0x00,0x00,0x00);
const KEY_SYS = K(0x06,0x0e,0x2b,0x34,0x02,0x05,0x01,0x01,0x0d,0x01,0x03,0x01,0x04,0x01,0x01,0x00);
const KEY_PIC = K(0x06,0x0e,0x2b,0x34,0x01,0x02,0x01,0x01,0x0d,0x01,0x03,0x01,0x15,0x01,0x05,0x00);
const keySound = n => K(0x06,0x0e,0x2b,0x34,0x01,0x02,0x01,0x01,0x0d,0x01,0x03,0x01,0x16,0x04,0x03,n);
const KEY_IDX = K(0x06,0x0e,0x2b,0x34,0x02,0x53,0x01,0x01,0x0d,0x01,0x02,0x01,0x01,0x10,0x01,0x00);
const KEY_TC = K(0x06,0x0e,0x2b,0x34,0x02,0x53,0x01,0x01,0x0d,0x01,0x01,0x01,0x01,0x01,0x14,0x00);
const KEY_DESC = K(0x06,0x0e,0x2b,0x34,0x02,0x53,0x01,0x01,0x0d,0x01,0x01,0x01,0x01,0x01,0x47,0x00);
const partKey = t => K(0x06,0x0e,0x2b,0x34,0x02,0x05,0x01,0x01,0x0d,0x01,0x02,0x01,0x01,t,0x04,0x00);
const KEY_RIP = K(0x06,0x0e,0x2b,0x34,0x02,0x05,0x01,0x01,0x0d,0x01,0x02,0x01,0x01,0x11,0x01,0x00);

class W {
  constructor() { this.parts = []; this.len = 0; }
  push(u8) { this.parts.push(u8); this.len += u8.length; }
  u8(...b) { this.push(Uint8Array.from(b)); }
  u16(v) { this.u8((v >> 8) & 255, v & 255); }
  u32(v) { this.u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); }
  u64(v) { this.u32(Math.floor(v / 4294967296)); this.u32(v % 4294967296); }
  bytes() { const o = new Uint8Array(this.len); let p = 0; for (const a of this.parts) { o.set(a, p); p += a.length; } return o; }
}
function klv(key, payload) { const w = new W(); w.push(key); w.u8(0x83, (payload.length >> 16) & 255, (payload.length >> 8) & 255, payload.length & 255); w.push(payload); return w.bytes(); }
function fillTo(pos, kag) { let pad = (kag - (pos % kag)) % kag; if (pad === 0) return new Uint8Array(0); while (pad < 20) pad += kag; return klv(KEY_FILL, new Uint8Array(pad - 20)); }
function partitionPack(type, o) {
  const w = new W();
  w.u16(1); w.u16(3); w.u32(512);
  w.u64(o.thisPartition); w.u64(o.prev || 0); w.u64(o.footer || 0);
  w.u64(o.headerByteCount || 0); w.u64(o.indexByteCount || 0); w.u32(o.indexSID || 0);
  w.u64(o.bodyOffset || 0); w.u32(o.bodySID || 0);
  w.push(new Uint8Array(16)); w.u32(0); w.u32(16);
  return klv(partKey(type), w.bytes());
}
function localSet(tags) { const w = new W(); for (const [t, v] of tags) { w.u16(t); w.u16(v.length); w.push(v); } return w.bytes(); }
const be32 = v => Uint8Array.from([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const be16 = v => Uint8Array.from([(v >> 8) & 255, v & 255]);
const be64 = v => { const w = new W(); w.u64(v); return w.bytes(); };

/** Builds a frame-wrapped OP1a MXF: header(+descriptors,+index) | essence | footer | RIP. */
function buildMxf(o) {
  const fps = 25, sr = o.sampleRate, spf = sr / fps, bps = o.bytes, nch = o.channels, frames = o.frames, kag = 512;
  const full = bps === 3 ? 8388607 : 32767;
  const sampleOf = (c, i) => o.sampleFn ? Math.round(Math.max(-1, Math.min(1, o.sampleFn(c, i))) * full) : Math.round(Math.sin(i * (0.02 + 0.013 * c)) * (c === o.silentChannel ? 0 : 0.5) * full);
  // essence
  const ess = new W(); const streamOff = [], sliceOff = [];
  for (let f = 0; f < frames; f++) {
    const start = ess.len; streamOff.push(start);
    ess.push(klv(KEY_SYS, new Uint8Array(28)));
    const pic = new Uint8Array(1500 + (f % 7) * 311); pic.fill(0x55); ess.push(klv(KEY_PIC, pic));
    ess.push(fillTo(ess.len, kag));
    sliceOff.push(ess.len - start);
    for (let c = 0; c < nch; c++) {
      const b = new Uint8Array(spf * bps);
      for (let i = 0; i < spf; i++) { let v = sampleOf(c, f * spf + i); for (let k = 0; k < bps; k++) b[i * bps + k] = (v >> (8 * k)) & 255; }
      ess.push(klv(keySound(c), b));
      ess.push(fillTo(ess.len, kag));
    }
  }
  const essBytes = ess.bytes();
  // header metadata
  const meta = new W();
  if (o.timecode) meta.push(klv(KEY_TC, localSet([[0x1501, be64(o.timecode.frames)], [0x1502, be16(o.timecode.base || 25)], [0x1503, Uint8Array.from([o.timecode.drop ? 1 : 0])]])));
  for (let c = 0; c < nch; c++) meta.push(klv(KEY_DESC, localSet([[0x3d07, be32(1)], [0x3d01, be32(bps * 8)], [0x3d03, Uint8Array.from([...be32(sr), ...be32(1)])]])));
  meta.push(fillTo(meta.len, kag));
  // index segment
  const entries = new W();
  for (let f = 0; f < frames; f++) { entries.u8(0, 0, 0x80); entries.u64(streamOff[f]); if (o.slices) entries.u32(sliceOff[f]); }
  const entryLen = 11 + (o.slices ? 4 : 0);
  const deltas = new W(); deltas.u32(2); deltas.u32(6); deltas.u8(0, 0); deltas.u32(0); deltas.u8(0, o.slices ? 1 : 0); deltas.u32(0);
  const seg = localSet([[0x3f0b, Uint8Array.from([...be32(25), ...be32(1)])], [0x3f0c, be64(0)], [0x3f0d, be64(frames)], [0x3f05, be32(0)], [0x3f06, be32(1)], [0x3f07, be32(2)], [0x3f08, Uint8Array.of(o.slices ? 1 : 0)],
    [0x3f09, deltas.bytes()], [0x3f0a, Uint8Array.from([...be32(frames), ...be32(entryLen), ...entries.bytes()])]]);
  const idx = new W(); idx.push(klv(KEY_IDX, seg));
  // lay out: [runIn] header pack | fill | meta | index | fill | essence | footer pack | RIP
  const runIn = o.runIn || 0;
  const pack0Len = partitionPack(2, { thisPartition: 0 }).length;
  const fill0 = fillTo(pack0Len, kag);
  const metaStart = pack0Len + fill0.length;
  idx.push(fillTo(metaStart + meta.len + idx.len, kag));
  const essStart = metaStart + meta.len + idx.len;
  const footerOff = essStart + essBytes.length;
  const out = new W();
  if (runIn) out.push(new Uint8Array(runIn).fill(0x11));
  out.push(partitionPack(2, { thisPartition: 0, footer: footerOff, headerByteCount: meta.len, indexByteCount: idx.len, indexSID: 1, bodySID: 2 }));
  out.push(fill0); out.push(meta.bytes()); out.push(idx.bytes()); out.push(essBytes);
  out.push(partitionPack(4, { thisPartition: footerOff, footer: footerOff }));
  const rip = new W(); rip.u32(2); rip.u64(0); rip.u32(0); rip.u64(footerOff);
  const ripKlv = klv(KEY_RIP, rip.bytes()); out.push(ripKlv);
  out.u32(ripKlv.length + 4);
  return { bytes: out.bytes(), sampleOf, spf };
}

module.exports = { buildMxf };

if (require.main === module) {
  // CLI: node mxf-fixture.js out.mxf in.f32 sampleRate seconds   (ch0/ch1 silent, ch2 = signal, ch3 = signal * 0.9, 16-bit)
  const fs = require('fs');
  const [out, inp, sr, secs] = process.argv.slice(2);
  const raw = fs.readFileSync(inp);
  const sig = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4));
  const rate = Number(sr) || 16000, frames = Math.floor(Number(secs) * 25);
  const m = buildMxf({ sampleRate: rate, bytes: 2, channels: 4, frames, slices: true, sampleFn: (c, i) => (c < 2 ? 0 : (i < sig.length ? sig[i] * (c === 3 ? 0.9 : 1) : 0)) });
  fs.writeFileSync(out, m.bytes);
}
