/* Podcast Studio v5.1 unit tests — transcript-pdf.js: dialogue grouping, no timecodes, cuts, punctuation, paragraph splitting, WinAnsi, multi-page PDF (+ pdfinfo/pdftotext when poppler is installed) */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const cp = require('child_process');
const L = require('./lib.js');
const TP = require('./transcript-pdf.js');
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); } }
const hasPoppler = (() => { try { cp.execSync('pdfinfo -v', { stdio: 'ignore' }); return true; } catch (e) { return false; } })();
function mkWords(text, t0, speaker) { let t = t0; return text.split(' ').map(w => { const o = { start: t, end: t + 0.3, text: w }; if (speaker) o.speaker = speaker; t += 0.35; return o; }); }
function poppler(bytes, tag) {
  const f = path.join(os.tmpdir(), 'ps51-' + process.pid + '-' + tag + '.pdf'); fs.writeFileSync(f, Buffer.from(bytes));
  const info = cp.execSync('pdfinfo "' + f + '"').toString(), txt = cp.execSync('pdftotext -layout "' + f + '" -').toString();
  return { info, txt, f };
}

test('groups consecutive words from the same speaker into turns and drops cut words', () => {
  const words = [].concat(mkWords('Welkom bij de show', 0, 'Host'), mkWords('Dank je wel', 2, 'Gast'), mkWords('uh wacht even opnieuw', 4, 'Gast'), mkWords('Fijn dat je er bent', 6, 'Host'));
  const d = TP.buildDialogue({ words, cuts: [{ start: 3.95, end: 5.5 }], isWordCut: L.isWordCut });
  assert.deepStrictEqual(d.turns.map(t => t.speaker), ['Host', 'Gast', 'Host']);
  assert.deepStrictEqual(d.speakers, ['Host', 'Gast']);
  assert.strictEqual(d.turns[1].paragraphs.join(' '), 'Dank je wel');
  assert.ok(!d.turns.some(t => /wacht|opnieuw/.test(t.paragraphs.join(' '))), 'cut words are not in the dialogue');
  assert.strictEqual(d.turns[0].paragraphs[0], 'Welkom bij de show');
});
test('works with a speakerOf() resolver and unlabeled transcripts (no speaker label, one flowing block)', () => {
  const words = mkWords('een twee drie vier', 0);
  const d = TP.buildDialogue({ words, speakerOf: (w, i) => (i < 2 ? 'Anna' : 'Bram'), smooth: false });
  assert.deepStrictEqual(d.turns.map(t => [t.speaker, t.paragraphs[0]]), [['Anna', 'een twee'], ['Bram', 'drie vier']]);
  const u = TP.buildDialogue({ words });
  assert.strictEqual(u.turns.length, 1); assert.strictEqual(u.turns[0].speaker, ''); assert.deepStrictEqual(u.speakers, []);
});
test('falls back to customCues when words is empty (cues are cut-filtered too)', () => {
  const customCues = [{ start: 0, end: 2, text: 'Hallo allemaal' }, { start: 2, end: 4, text: 'dit moet weg' }, { start: 4, end: 6, text: 'en tot ziens' }];
  const d = TP.buildDialogue({ words: [], customCues, cuts: [{ start: 2, end: 4 }], isWordCut: L.isWordCut });
  assert.strictEqual(d.source, 'cues'); assert.strictEqual(d.turns[0].paragraphs[0], 'Hallo allemaal en tot ziens');
});
test('no timecodes anywhere in the dialogue text', () => {
  const words = [].concat(mkWords('Om 10 uur is het 5,5 graden en 12:30 is te laat', 0, 'Host'));
  const d = TP.buildDialogue({ words }); // numbers pass through; the formatter itself never adds a time
  const json = JSON.stringify(d.turns);
  assert.ok(!/\d{1,2}:\d{2}:\d{2}/.test(json)); assert.ok(!/\d+\.\d+\s*s\b/.test(json)); assert.ok(!/-->/.test(json));
});
test('punctuation cleanup: " ," -> ",", " ." -> ".", spacing after comma, double spaces, nbsp', () => {
  assert.strictEqual(TP.cleanText('Ja , dat klopt . Echt ?  Ja ! (nou ) ok'), 'Ja, dat klopt. Echt? Ja! (nou) ok');
  assert.strictEqual(TP.cleanText('hallo,wereld;dag'), 'hallo, wereld; dag');
  assert.strictEqual(TP.cleanText('a\u00A0\u00A0b   c'), 'a b c');
  assert.strictEqual(TP.cleanText('1,5 liter en 3.14'), '1,5 liter en 3.14', 'numbers are left alone');
  const words = ['Nou', ',', 'dat', 'was', 'leuk', '.'].map((t, i) => ({ start: i, end: i + 0.5, text: t }));
  assert.strictEqual(TP.buildDialogue({ words }).turns[0].paragraphs[0], 'Nou, dat was leuk.');
});
test('long monologues (>= 700 chars) split into paragraphs at sentence boundaries; short ones stay whole', () => {
  const sent = ['Dit is een heel lang verhaal over koffie.', 'Waarom drinken we eigenlijk zoveel koffie?', 'Dat is een goede vraag!', 'Volgens dr. Jansen komt het door de cafeïne.', 'Maar ik denk dat het gewoon gezelligheid is.'];
  let text = ''; while (text.length < 1500) text += sent.join(' ') + ' ';
  const paras = TP.splitParagraphs(text.trim());
  assert.ok(paras.length >= 3, 'got ' + paras.length);
  for (const p of paras) { assert.ok(/[.?!]$/.test(p), 'paragraph ends at a sentence end: ' + p.slice(-20)); assert.ok(p.length < 1100); }
  assert.ok(paras.every(p => !/dr\.$/.test(p)), 'does not split after the abbreviation "dr."');
  assert.strictEqual(paras.join(' ').replace(/\s+/g, ' '), text.trim().replace(/\s+/g, ' '), 'no text lost');
  assert.strictEqual(TP.splitParagraphs('Kort verhaal. Echt kort.').length, 1);
  const words = mkWords(text.trim(), 0, 'Host'); const d = TP.buildDialogue({ words });
  assert.strictEqual(d.turns.length, 1, 'still ONE speaker turn'); assert.ok(d.turns[0].paragraphs.length >= 3);
});
test('speaker flicker (mic bleed) is absorbed, but a real short answer ("Ja.") survives', () => {
  const mk = (names) => names.map((n, i) => ({ start: i, end: i + 0.5, text: 'w' + i, speaker: n }));
  const a = TP.buildDialogue({ words: mk(['A', 'A', 'A', 'B', 'A', 'A', 'A']) });
  assert.strictEqual(a.turns.length, 1);
  const words = mk(['A', 'A', 'A', 'B', 'A', 'A']); words[3].text = 'Ja.';
  assert.strictEqual(TP.buildDialogue({ words }).turns.length, 3);
});
test('WinAnsi: Dutch / Latin-1 / cp1252 characters map to the right single bytes', () => {
  const enc = s => Array.from(TP.encodeWinAnsi(s)).map(c => c.charCodeAt(0));
  assert.deepStrictEqual(enc('éëïóöüàç'), [0xE9, 0xEB, 0xEF, 0xF3, 0xF6, 0xFC, 0xE0, 0xE7]);
  assert.deepStrictEqual(enc('€–—“”‘’…'), [0x80, 0x96, 0x97, 0x93, 0x94, 0x91, 0x92, 0x85]);
  assert.deepStrictEqual(enc('ő'), [0x6F], 'unknown letter falls back to its base letter');
  assert.strictEqual(TP.encodeWinAnsi('日'), '?');
  assert.ok(TP.textWidth(TP.encodeWinAnsi('Hello'), 'F1', 10) > 20 && TP.textWidth('Hello', 'F2', 10) > TP.textWidth('Hello', 'F1', 10));
});
test('PDF bytes: valid A4 structure, WinAnsi fonts, xref offsets are exact', () => {
  const words = mkWords('Café Zoë kost € 5 – “echt”', 0, 'Zoë');
  const r = TP.makeTranscriptPdf({ words, title: 'Aflevering 1 – Koffie', subtitle: 'De Koffiepodcast', take: 'Take 2', now: new Date(Date.UTC(2026, 11, 21, 12, 0, 0)), date: new Date(2026, 11, 21) });
  const s = Buffer.from(r.bytes).toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4')); assert.ok(s.trimEnd().endsWith('%%EOF'));
  assert.ok(s.includes('/MediaBox [0 0 595.28 841.89]')); assert.strictEqual((s.match(/\/Encoding \/WinAnsiEncoding/g) || []).length, 3);
  for (const f of ['/BaseFont /Helvetica ', '/BaseFont /Helvetica-Bold ', '/BaseFont /Helvetica-Oblique ']) assert.ok(s.includes(f), f);
  const xr = Number(/startxref\n(\d+)/.exec(s)[1]); assert.ok(s.slice(xr).startsWith('xref'));
  const m = [...s.matchAll(/(\d{10}) 00000 n /g)].map(x => Number(x[1]));
  m.forEach((off, i) => assert.ok(s.slice(off).startsWith((i + 1) + ' 0 obj'), 'object ' + (i + 1) + ' offset'));
  assert.ok(s.includes('Caf\xE9 Zo\xEB kost \x80 5 \x96 \x93echt\x94'), 'body bytes are WinAnsi');
  assert.strictEqual(r.pages, 1);
});
test('long transcript paginates: label never orphaned, no single-line widows, footer "Page X of Y"', () => {
  const sent = 'Dit is zin nummer een van een lang gesprek over koffie, thee en alles daartussen. ';
  let words = [];
  for (let t = 0; t < 40; t++) words = words.concat(mkWords((sent + sent + sent).trim(), t * 100, t % 2 ? 'Gast' : 'Host'));
  const r = TP.makeTranscriptPdf({ words, title: 'Lang gesprek', now: new Date(0) });
  assert.ok(r.pages >= 3, 'pages: ' + r.pages);
  const s = Buffer.from(r.bytes).toString('latin1');
  for (let p = 1; p <= r.pages; p++) assert.ok(s.includes('(Page ' + p + ' of ' + r.pages + ')'), 'footer ' + p);
  // each page's content: a bold label (F2 9.5) must be followed by >= 2 body lines (F1 10.5) on the same page
  const streams = [...s.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map(x => x[1]);
  assert.strictEqual(streams.length, r.pages);
  for (const st of streams) {
    const ops = st.split('\n').filter(l => /\/F[12] (9\.5|10\.5) Tf/.test(l)).map(l => (/\/F2 9\.5/.test(l) ? 'L' : 'B'));
    const body = ops.filter(o => o === 'B').length; assert.ok(body >= 2, 'page has at least 2 body lines');
    ops.forEach((o, i) => { if (o === 'L') assert.ok(ops[i + 1] === 'B' && ops[i + 2] === 'B', 'label followed by >= 2 body lines on the same page'); });
  }
});
test('pdfinfo + pdftotext confirm a valid, readable dialogue PDF with zero timecodes', () => {
  if (!hasPoppler) { console.log('       (poppler not installed — skipped)'); return; }
  const words = [].concat(mkWords('Welkom bij onze podcast vanuit de studio. Hoe gaat het?', 0.5, 'Host'), mkWords('Heel goed, dank je. Café Zoë heeft een €5 koffie voor ons.', 5, 'Gast'), mkWords('uh wacht even opnieuw', 9, 'Gast'), mkWords('Dit is het einde.', 12, 'Host'));
  const r = TP.makeTranscriptPdf({ words, cuts: [{ start: 8.9, end: 10.9 }], isWordCut: L.isWordCut, title: 'Aflevering – Koffie', subtitle: 'Seizoen 1', take: 'Take 2', date: new Date(2026, 11, 21) });
  const { info, txt } = poppler(r.bytes, 'small');
  assert.ok(/Pages:\s+1/.test(info)); assert.ok(/Page size:\s+595\.28 x 841\.89 pts \(A4\)/.test(info)); assert.ok(/PDF version:\s+1\.4/.test(info));
  assert.ok(/Title:\s+Aflevering – Koffie/.test(info), info);
  for (const needle of ['Aflevering – Koffie', 'Seizoen 1', 'Take 2', 'Speakers: Host', 'Host', 'Gast', 'Welkom bij onze podcast', 'Café Zoë heeft een €5 koffie', 'Page 1 of 1', '21 December 2026']) assert.ok(txt.includes(needle), 'missing in pdftotext: ' + needle + '\n' + txt);
  assert.ok(!/wacht even|opnieuw/.test(txt), 'cut words absent');
  assert.ok(!/\d{1,2}:\d{2}/.test(txt), 'no timecodes: ' + (txt.match(/\d{1,2}:\d{2}/) || [])[0]);
  assert.ok(!/[ÃÂ]|\uFFFD/.test(txt), 'no mojibake');
});
test('multi-page PDF is valid per pdfinfo and every page has its footer', () => {
  if (!hasPoppler) { console.log('       (poppler not installed — skipped)'); return; }
  let words = []; for (let t = 0; t < 12; t++) words = words.concat(mkWords('Een stukje tekst met é en ë en ï dat blijft doorgaan, en nog eens doorgaan. '.repeat(t % 3 === 0 ? 30 : 6).trim(), t * 1000, t % 2 ? 'Gast' : 'Host'));
  const r = TP.makeTranscriptPdf({ words, title: 'Lang', now: new Date(0) });
  const { info, txt } = poppler(r.bytes, 'long');
  assert.ok(new RegExp('Pages:\\s+' + r.pages).test(info), info); assert.ok(r.pages >= 3);
  assert.ok(txt.includes('Page ' + r.pages + ' of ' + r.pages)); assert.ok(!/\d{1,2}:\d{2}/.test(txt));
  assert.ok(txt.includes('(cont.)'), 'turns that run across a page show the speaker as continued');
});
test('empty input still produces a valid (placeholder) PDF', () => {
  const r = TP.makeTranscriptPdf({ words: [], title: 'Leeg' });
  assert.strictEqual(r.pages, 1); assert.strictEqual(r.wordCount, 0);
  if (hasPoppler) assert.ok(/Pages:\s+1/.test(poppler(r.bytes, 'empty').info));
});

console.log('\n' + (failed ? failed + ' v5.1 test(s) FAILED' : 'All ' + passed + ' v5.1 transcript-PDF unit tests passed!'));
process.exit(failed ? 1 : 0);
