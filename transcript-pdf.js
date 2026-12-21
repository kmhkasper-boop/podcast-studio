/* Podcast Studio v5.1 — Dialogue Transcript PDF (pure JS, offline, zero dependencies).
 * 1) buildDialogue(): transcript words (+ cuts, + optional per-word speaker) -> readable speaker turns, no timecodes.
 * 2) buildPdf(): real A4 PDF-1.4 with the built-in Helvetica fonts + WinAnsiEncoding (Dutch / European characters render correctly).
 * Works in browser (window.TranscriptPdf) and Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TranscriptPdf = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---- Helvetica / Helvetica-Bold advance widths (1/1000 em) for WinAnsi codes 32..255 (Helvetica-Oblique shares Helvetica's) ----
  const W_REG = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,278,222,556,333,1000,556,556,333,1000,667,333,1000,278,611,278,278,222,222,333,333,350,556,1000,333,1000,500,333,944,278,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500];
  const W_BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,761,556,278,278,556,500,1000,556,556,333,1000,667,333,1000,278,611,278,278,278,278,500,500,350,556,1000,333,1000,556,333,944,278,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556];
  const WIDTHS = { F1: W_REG, F2: W_BOLD, F3: W_REG };

  const A4 = { w: 595.28, h: 841.89 };
  const LAYOUT = {
    margin: 54, bodySize: 10.5, lead: 15.2, labelSize: 9.5, labelLead: 15, turnGap: 13, paraGap: 7,
    bottom: 66, footerY: 34, accent: [0.18, 0.29, 0.49], ink: [0.13, 0.14, 0.17], muted: [0.45, 0.48, 0.53], rule: [0.80, 0.82, 0.85]
  };

  // ---- text encoding: Unicode -> WinAnsi (cp1252) byte, kept as a "binary string" (one char per byte) ----
  const CP1252 = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A,
    0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
    0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
  };
  function winAnsiByte(cp) {
    if (cp >= 0x20 && cp <= 0x7E) return cp;
    if (cp >= 0xA0 && cp <= 0xFF) return cp;
    if (CP1252[cp] !== undefined) return CP1252[cp];
    if (cp === 0xA0 || cp === 0x202F || cp === 0x2009 || cp === 0x200A || cp === 0x2007 || cp === 0x2002 || cp === 0x2003) return 0x20;
    if (cp === 0x2010 || cp === 0x2011 || cp === 0x2012 || cp === 0x2212) return 0x2D;
    if (cp === 0x200B || cp === 0x200C || cp === 0x200D || cp === 0xFEFF || cp === 0xAD) return -2; // drop
    return -1;
  }
  /** Unicode string -> binary string of WinAnsi bytes. Unknown letters fall back to their unaccented base (ő -> o), else '?'. */
  function encodeWinAnsi(str) {
    let out = '';
    for (const ch of String(str == null ? '' : str)) {
      const cp = ch.codePointAt(0);
      if (cp === 9 || cp === 10 || cp === 13 || cp === 0x2028 || cp === 0x2029) { out += ' '; continue; }
      let b = winAnsiByte(cp);
      if (b === -2) continue;
      if (b === -1) {
        const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
        let r = '';
        for (const c2 of base) { const b2 = winAnsiByte(c2.codePointAt(0)); if (b2 >= 0) r += String.fromCharCode(b2); }
        out += r || (cp < 0x20 ? '' : '?');
        continue;
      }
      if (b < 0x20) continue;
      out += String.fromCharCode(b);
    }
    return out;
  }
  function textWidth(bin, fontKey, size) {
    const t = WIDTHS[fontKey]; let w = 0;
    for (let i = 0; i < bin.length; i++) { const c = bin.charCodeAt(i); w += c >= 32 ? t[c - 32] : 0; }
    return w * size / 1000;
  }
  /** Greedy word wrap of a binary string to maxW points (over-long tokens are hard-broken). */
  function wrapText(bin, fontKey, size, maxW) {
    const words = bin.split(' ').filter(Boolean), lines = []; let cur = '';
    const space = textWidth(' ', fontKey, size);
    let curW = 0;
    for (let word of words) {
      let ww = textWidth(word, fontKey, size);
      while (ww > maxW) { // hard-break a token wider than the line (long URLs)
        if (cur) { lines.push(cur); cur = ''; curW = 0; }
        let k = word.length - 1;
        while (k > 1 && textWidth(word.slice(0, k), fontKey, size) > maxW) k--;
        lines.push(word.slice(0, k)); word = word.slice(k); ww = textWidth(word, fontKey, size);
      }
      if (!cur) { cur = word; curW = ww; }
      else if (curW + space + ww <= maxW) { cur += ' ' + word; curW += space + ww; }
      else { lines.push(cur); cur = word; curW = ww; }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  // ---- dialogue formatting ----
  const ABBREV = new Set(['dr', 'drs', 'mr', 'mw', 'mrs', 'ms', 'dhr', 'prof', 'ir', 'ing', 'bijv', 'bv', 'enz', 'etc', 'ca', 'nr', 'vs', 'st', 'jr', 'sr', 'blz', 'tel', 'o.a', 'm.b.t', 'z.g', 'a.u.b', 'd.w.z', 'i.p.v', 'inc', 'ltd', 'no', 'vgl', 'zgn', 'bzw']);

  /** Tidy spacing that comes from joining word tokens: " ," -> ",", double spaces, missing space after a comma, etc. */
  function cleanText(s) {
    let t = String(s == null ? '' : s).replace(/[\u00A0\u202F\u2009\u200B\uFEFF]/g, ' ').replace(/\s+/g, ' ');
    t = t.replace(/\s+([,.;:!?%\u2026)\]}])/g, '$1');
    t = t.replace(/([(\[{\u00BF\u00A1])\s+/g, '$1');
    t = t.replace(/([A-Za-z\u00C0-\u024F])([,;:!?])(?=[A-Za-z\u00C0-\u024F])/g, '$1$2 ');
    t = t.replace(/([A-Za-z\u00C0-\u024F]{2}[.])(?=[A-Z\u00C0-\u00DE][a-z\u00DF-\u024F])/g, '$1 ');
    t = t.replace(/([\u201C"])\s+(?=\S)/g, (m, q, off, str) => (q === '\u201C' ? q : m)); // opening curly quote hugs the word
    t = t.replace(/\s+([\u201D])/g, '$1');
    return t.trim();
  }

  function splitSentences(text) {
    const out = []; let start = 0;
    const re = /[.?!\u2026]+["'\u201D\u2019)\]]*\s+(?=["'\u201C\u2018(\[]?[A-Z\u00C0-\u00DE0-9])/g;
    let m;
    while ((m = re.exec(text))) {
      const end = m.index + m[0].length;
      const head = text.slice(start, m.index + 1);
      const last = (head.match(/([A-Za-z.\u00C0-\u024F]+)\.$/) || [])[1];
      if (last && m[0].startsWith('.') && !/[?!\u2026]/.test(m[0]) && ABBREV.has(last.replace(/\.$/, '').toLowerCase())) continue;
      out.push(text.slice(start, end).trim()); start = end;
    }
    const rest = text.slice(start).trim(); if (rest) out.push(rest);
    return out;
  }
  /** Splits a long uninterrupted monologue into readable paragraphs at sentence boundaries. Short text stays one paragraph. */
  function splitParagraphs(text, threshold, target) {
    threshold = threshold || 700; target = target || 420;
    const t = cleanText(text);
    if (t.length < threshold) return t ? [t] : [];
    const sents = splitSentences(t), paras = []; let cur = '';
    for (const s of sents) {
      cur = cur ? cur + ' ' + s : s;
      if (cur.length >= target) { paras.push(cur); cur = ''; }
    }
    if (cur) { if (paras.length && cur.length < 140) paras[paras.length - 1] += ' ' + cur; else paras.push(cur); }
    return paras;
  }

  /** Absorb tiny speaker flickers (mic bleed / diarization jitter): a run of <= minRun words that sits between the SAME speaker is merged, unless it ends a sentence ("Ja."). */
  function smoothSpeakers(names, texts, minRun) {
    minRun = minRun === undefined ? 2 : minRun;
    const out = names.slice(); let i = 0; const runs = [];
    while (i < out.length) { let j = i; while (j + 1 < out.length && out[j + 1] === out[i]) j++; runs.push([i, j]); i = j + 1; }
    for (let r = 1; r < runs.length - 1; r++) {
      const [a, b] = runs[r], len = b - a + 1;
      if (len > minRun) continue;
      if (out[runs[r - 1][0]] !== out[runs[r + 1][0]]) continue;
      if (/[.?!\u2026]["'\u201D)]*$/.test(String(texts[b] || '').trim())) continue;
      const prev = out[runs[r - 1][0]];
      for (let k = a; k <= b; k++) out[k] = prev;
    }
    return out;
  }

  /**
   * opts: { words:[{start,end,text,speaker?}], cuts:[{start,end}], customCues:[{start,end,text,speaker?}], isWordCut(word,cuts),
   *         speakerOf(item,index)->string (optional), defaultSpeaker:'' , smooth:true }
   * -> { turns:[{ speaker, paragraphs:[string] }], speakers:[names in order of first appearance], wordCount, source }
   */
  function buildDialogue(opts) {
    opts = opts || {};
    const cuts = opts.cuts || [];
    const isCut = typeof opts.isWordCut === 'function' ? opts.isWordCut : (w, cs) => {
      if (!cs || !cs.length) return false; const mid = (w.start + w.end) * 0.5;
      return cs.some(c => mid >= c.start - 0.01 && mid <= c.end + 0.01);
    };
    let items = Array.isArray(opts.words) ? opts.words.filter(w => w && String(w.text == null ? '' : w.text).trim()) : [];
    let source = 'words';
    if (!items.length && Array.isArray(opts.customCues) && opts.customCues.length) {
      items = opts.customCues.filter(c => c && String(c.text == null ? '' : c.text).trim()).slice().sort((a, b) => a.start - b.start);
      source = 'cues';
    }
    const speakerOf = typeof opts.speakerOf === 'function' ? opts.speakerOf : null;
    const live = [], names = [], texts = [];
    items.forEach((w, idx) => {
      if (isCut(w, cuts)) return;
      let sp = speakerOf ? speakerOf(w, idx) : w.speaker;
      sp = String(sp == null ? (opts.defaultSpeaker || '') : sp).trim();
      live.push(w); names.push(sp); texts.push(String(w.text));
    });
    const sm = opts.smooth === false ? names : smoothSpeakers(names, texts);
    const turns = []; const speakers = []; let cur = null;
    live.forEach((w, i) => {
      const sp = sm[i];
      if (!cur || cur.speaker !== sp) { cur = { speaker: sp, parts: [] }; turns.push(cur); if (sp && !speakers.includes(sp)) speakers.push(sp); }
      cur.parts.push(String(w.text).trim());
    });
    const outTurns = turns.map(t => ({ speaker: t.speaker, paragraphs: splitParagraphs(t.parts.join(' ')) })).filter(t => t.paragraphs.length);
    return { turns: outTurns, speakers, wordCount: live.length, source };
  }

  // ---- PDF writer ----
  function esc(bin) { return bin.replace(/[\\()]/g, m => '\\' + m).replace(/\r/g, '\\r'); }
  function num(n) { return (Math.round(n * 100) / 100).toString(); }
  function pdfDate(d) {
    const p = (n, l) => String(n).padStart(l || 2, '0');
    return 'D:' + p(d.getUTCFullYear(), 4) + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z';
  }
  function utf16hex(s) { let h = 'FEFF'; for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase(); return '<' + h + '>'; }
  function fmtDateLong(d) {
    const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    return d.getDate() + ' ' + M[d.getMonth()] + ' ' + d.getFullYear();
  }
  function ellipsize(bin, fontKey, size, maxW) {
    if (textWidth(bin, fontKey, size) <= maxW) return bin;
    let s = bin; while (s.length > 1 && textWidth(s + '...', fontKey, size) > maxW) s = s.slice(0, -1);
    return s.replace(/\s+$/, '') + '...';
  }
  const rg = c => num(c[0]) + ' ' + num(c[1]) + ' ' + num(c[2]);

  /**
   * opts: { title, subtitle, take, date (Date), turns, speakers, now (Date for metadata), lang }
   * -> { bytes: Uint8Array, pages: number, lineCount }
   */
  function buildPdf(opts) {
    opts = opts || {};
    const L = LAYOUT, M = L.margin, maxW = A4.w - 2 * M;
    const title = String(opts.title || 'Untitled Episode').trim() || 'Untitled Episode';
    const turns = opts.turns || [];
    const pages = []; let ops, y;
    const topY = A4.h - M;
    function newPage() { ops = []; pages.push(ops); y = topY; }
    const text = (font, size, color, x, baseline, bin) => ops.push('BT /' + font + ' ' + num(size) + ' Tf ' + rg(color) + ' rg 1 0 0 1 ' + num(x) + ' ' + num(baseline) + ' Tm (' + esc(bin) + ') Tj ET');

    newPage();
    // header
    const titleBin = encodeWinAnsi(title);
    for (const ln of wrapText(titleBin, 'F2', 21, maxW).slice(0, 3)) { y -= 25; text('F2', 21, L.ink, M, y, ln); }
    const sub = [opts.subtitle, opts.take].map(s => String(s || '').trim()).filter(Boolean).join('  \u00B7  ');
    if (sub) for (const ln of wrapText(encodeWinAnsi(sub), 'F1', 11.5, maxW).slice(0, 2)) { y -= 16; text('F1', 11.5, L.muted, M, y, ln); }
    const date = opts.date instanceof Date ? opts.date : new Date();
    y -= 17; text('F3', 9.5, L.muted, M, y, encodeWinAnsi('Dialogue transcript  \u00B7  ' + fmtDateLong(date)));
    const spk = opts.speakers || [];
    if (spk.length) for (const ln of wrapText(encodeWinAnsi('Speakers: ' + spk.join('  \u00B7  ')), 'F1', 9.5, maxW).slice(0, 2)) { y -= 13.5; text('F1', 9.5, L.muted, M, y, ln); }
    y -= 11; ops.push(rg(L.rule) + ' RG 0.75 w ' + num(M) + ' ' + num(y) + ' m ' + num(A4.w - M) + ' ' + num(y) + ' l S');
    y -= 22;

    const availLines = () => Math.max(0, Math.floor((y - L.bottom) / L.lead + 1e-6));
    const breakCount = (remaining, avail) => {
      if (avail >= remaining) return remaining;
      let n = avail; if (remaining - n === 1) n -= 1; // never leave a single widow line on the next page
      return n < 2 ? 0 : n;
    };
    let lineCount = 0, atPageTop = false;
    function drawLabel(name, cont) {
      y -= L.labelLead - 3;
      const bin = encodeWinAnsi(name);
      text('F2', L.labelSize, L.accent, M, y, bin);
      if (cont) text('F3', 8.5, L.muted, M + textWidth(bin, 'F2', L.labelSize) + 5, y, encodeWinAnsi('(cont.)'));
      y -= 3 + 1;
    }
    for (let ti = 0; ti < turns.length; ti++) {
      const t = turns[ti];
      const paras = t.paragraphs.map(p => wrapText(encodeWinAnsi(p), 'F1', L.bodySize, maxW));
      if (!paras.length || !paras[0].length) continue;
      const hasLabel = !!t.speaker;
      if (ti > 0 && !atPageTop) y -= L.turnGap;
      const labelH = hasLabel ? L.labelLead + 1 : 0;
      const fit = breakCount(paras[0].length, Math.max(0, Math.floor((y - labelH - L.bottom) / L.lead + 1e-6)));
      if (fit === 0) newPage();
      atPageTop = false;
      if (hasLabel) drawLabel(t.speaker, false);
      for (let pi = 0; pi < paras.length; pi++) {
        const lines = paras[pi]; let i = 0;
        if (pi > 0) y -= L.paraGap;
        while (i < lines.length) {
          const remaining = lines.length - i;
          let n = breakCount(remaining, availLines());
          if (n === 0) { newPage(); if (hasLabel) drawLabel(t.speaker, true); continue; }
          for (let k = 0; k < n; k++) { y -= L.lead; text('F1', L.bodySize, L.ink, M, y + 4.2, lines[i + k]); lineCount++; }
          i += n;
          if (i < lines.length) { newPage(); if (hasLabel) drawLabel(t.speaker, true); }
        }
      }
    }
    if (!turns.length) { y -= L.lead; text('F3', L.bodySize, L.muted, M, y, encodeWinAnsi('(No transcript text.)')); }

    // footers
    const total = pages.length, footTitle = ellipsize(titleBin, 'F1', 8.5, maxW - 90);
    pages.forEach((p, i) => {
      p.push(rg(L.rule) + ' RG 0.5 w ' + num(M) + ' ' + num(L.footerY + 12) + ' m ' + num(A4.w - M) + ' ' + num(L.footerY + 12) + ' l S');
      p.push('BT /F1 8.5 Tf ' + rg(L.muted) + ' rg 1 0 0 1 ' + num(M) + ' ' + num(L.footerY) + ' Tm (' + esc(footTitle) + ') Tj ET');
      const pg = 'Page ' + (i + 1) + ' of ' + total;
      p.push('BT /F1 8.5 Tf ' + rg(L.muted) + ' rg 1 0 0 1 ' + num(A4.w - M - textWidth(pg, 'F1', 8.5)) + ' ' + num(L.footerY) + ' Tm (' + pg + ') Tj ET');
    });

    // objects: 1 catalog, 2 pages, 3-5 fonts, 6 info, then (content, page) pairs
    const objs = [];
    const fontObj = (name) => '<< /Type /Font /Subtype /Type1 /BaseFont /' + name + ' /Encoding /WinAnsiEncoding >>';
    const kids = pages.map((_, i) => (7 + i * 2 + 1) + ' 0 R').join(' ');
    objs[1] = '<< /Type /Catalog /Pages 2 0 R /Lang (' + (opts.lang || 'nl-NL') + ') /ViewerPreferences << /DisplayDocTitle true >> >>';
    objs[2] = '<< /Type /Pages /Count ' + total + ' /Kids [' + kids + '] >>';
    objs[3] = fontObj('Helvetica'); objs[4] = fontObj('Helvetica-Bold'); objs[5] = fontObj('Helvetica-Oblique');
    const now = opts.now instanceof Date ? opts.now : new Date();
    objs[6] = '<< /Title ' + utf16hex(title + (sub ? ' \u2013 ' + sub : '')) + ' /Producer (Podcast Studio) /Creator (Podcast Studio Transcript PDF) /CreationDate (' + pdfDate(now) + ') >>';
    pages.forEach((p, i) => {
      const body = p.join('\n');
      objs[7 + i * 2] = '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream';
      objs[8 + i * 2] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + A4.w + ' ' + A4.h + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ' + (7 + i * 2) + ' 0 R >>';
    });
    let out = '%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n'; const offs = [];
    for (let n = 1; n < objs.length; n++) { offs[n] = out.length; out += n + ' 0 obj\n' + objs[n] + '\nendobj\n'; }
    const xref = out.length;
    out += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
    for (let n = 1; n < objs.length; n++) out += String(offs[n]).padStart(10, '0') + ' 00000 n \n';
    out += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R /Info 6 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255;
    return { bytes, pages: total, lineCount };
  }

  /** One call: transcript -> PDF. opts = buildDialogue opts + { title, subtitle, take, date, now }. */
  function makeTranscriptPdf(opts) {
    const d = buildDialogue(opts);
    const pdf = buildPdf({ title: opts.title, subtitle: opts.subtitle, take: opts.take, date: opts.date, now: opts.now, lang: opts.lang, turns: d.turns, speakers: d.speakers });
    return { bytes: pdf.bytes, pages: pdf.pages, turns: d.turns, speakers: d.speakers, wordCount: d.wordCount, source: d.source };
  }

  return { A4, LAYOUT, encodeWinAnsi, textWidth, wrapText, cleanText, splitSentences, splitParagraphs, smoothSpeakers, buildDialogue, buildPdf, makeTranscriptPdf, fmtDateLong };
});
