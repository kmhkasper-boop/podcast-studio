#!/usr/bin/env python3
"""v5.1 Playwright E2E: one-click Dialogue Transcript PDF. Loads the multicam demo (Host / Guest mic stems + Dutch transcript), cuts the blooper,
clicks 📄 Transcript PDF (Transcript panel AND Export panel), captures the downloaded .pdf and verifies it with pdfinfo / pdftotext / pdftoppm.
Also checks the empty-transcript toast, a long multi-page transcript with explicit speakers + Dutch characters, and the v5.1 shell."""
import argparse, http.server, os, re, shutil, socketserver, subprocess, tempfile, threading
from playwright.sync_api import sync_playwright

SHOT = os.environ.get("PS_SHOT_PDF", "/workspace/ps-v51-transcript-pdf-page1.png")
SHOT_LONG = os.environ.get("PS_SHOT_PDF_LONG", "/workspace/ps-v51-transcript-pdf-long-page1.png")
ROOT = os.path.dirname(os.path.abspath(__file__))

def ok(msg): print("  [PASS] " + msg)

def start_static_server(directory):
    class Q(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw): super().__init__(*a, directory=directory, **kw)
        def log_message(self, *a): pass
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Q)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]

def pdf_tools(path):
    info = subprocess.run(["pdfinfo", path], capture_output=True, text=True, check=True).stdout
    txt = subprocess.run(["pdftotext", "-layout", path, "-"], capture_output=True, text=True, check=True).stdout
    return info, txt

def no_timecodes(txt):
    assert not re.search(r"\b\d{1,2}:\d{2}(:\d{2})?([.,]\d+)?\b", txt), re.search(r"\b\d{1,2}:\d{2}(:\d{2})?([.,]\d+)?\b", txt).group(0)
    assert "-->" not in txt

LONG_TEXT = [
    "Welkom terug bij de Koffiepodcast, vandaag met een hele bijzondere gast. Ik ben ontzettend blij dat je er bent, want we hebben al maanden geprobeerd dit gesprek te plannen. Vertel eens, hoe is het om na zoveel jaren weer terug te zijn in de studio? Het geluid van de espressomachine is hier trouwens nog precies hetzelfde als vroeger.",
    "Dank je wel, het is echt geweldig om hier te zijn. Café Zoë, de zaak waar het allemaal begon, kostte me destijds een kleine €5 per kopje, en dat was in die tijd veel geld voor een student. Maar goed, ik zou het zo weer doen! De sfeer, de mensen, het ritueel van de ochtend: dat is iets dat je nooit vergeet. Ik denk dat veel ondernemers dat herkennen, want de eerste jaren draaien om doorzettingsvermogen, een beetje geluk en vooral heel veel koffie. Toen we begonnen, hadden we geen budget voor marketing, dus we vertrouwden volledig op mond-tot-mondreclame. Elke klant kreeg een persoonlijk gesprek, een goed advies en soms een gratis koekje. Dat klinkt misschien ouderwets, maar het werkte verrassend goed. Na een jaar stond er elke ochtend een rij tot buiten de deur, en dat was het moment waarop we wisten dat het menens werd.",
    "Dat is een prachtig verhaal. En wat was het moeilijkste moment in al die jaren?",
    "Zonder twijfel het jaar waarin de huur verdubbelde. We stonden voor de keuze: stoppen, verhuizen of de prijzen verhogen. “Echt waar?” vroeg mijn zus, “na alles wat we hebben opgebouwd?” Uiteindelijk hebben we een beetje van alles gedaan, en achteraf was dat de beste beslissing. Je leert pas wie je klanten zijn als je ze iets moet vragen. Ze zijn gebleven, ze hebben meegedacht, en sommigen hebben zelfs een crowdfunding opgezet om de nieuwe machine te betalen. Ik word er nu nog emotioneel van als ik eraan terugdenk.",
    "Prachtig. Laten we even bij die machine blijven, want ik hoor dat ze een eigen naam heeft gekregen.",
    "Ja, haar naam is Gerda, en ze is een beetje eigenzinnig. Op maandagochtend doet ze het nooit meteen, dus we hebben een vast ritueel ontwikkeld: eerst een schouderklopje, dan een kop thee voor onszelf, en daarna pas koffie voor de klanten. Het klinkt gek, maar het werkt elke keer. Mijn team noemt het ‘de Gerda-methode’, en inmiddels is het bijna een vast onderdeel van onze bedrijfscultuur geworden. Nieuwe collega’s krijgen een eigen schouderklopje op hun eerste dag, en dat vinden ze prachtig.",
]

def run(url):
    print("=== Podcast Studio v5.1 E2E - Transcript PDF (%s) ===" % url)
    errors = []; work = tempfile.mkdtemp(prefix="ps-e2e51-")
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
        ctx = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 900})
        pg = ctx.new_page()
        pg.on("console", lambda m: errors.append(m.text + " @ " + str(m.location.get("url"))) if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append("PAGEERR " + str(e)))
        pg.on("dialog", lambda d: d.dismiss())
        ps = lambda e: pg.evaluate("() => window.__podcastStudio." + e)
        pg.goto(url, wait_until="networkidle", timeout=30000)
        pg.wait_for_selector("#folderDropZone")
        assert pg.locator("#verPill").inner_text().strip() in ("v5.1", "v6.0", "v6.0.1", "v6.1", "v6.2", "v6.2.1", "v6.2.2", "v6.2.3", "v6.2.4", "v6.2.5", "v6.2.6", "v6.3")
        assert pg.evaluate("async () => (await fetch('transcript-pdf.js')).status") == 200
        assert "transcript-pdf.js" in pg.evaluate("async () => await (await fetch('sw.js')).text()")
        assert "podcast-studio-v" in pg.evaluate("async () => await (await fetch('sw.js')).text()")
        assert re.search(r'"v6.(0.1|1|2|2.1|2.2|2.3|2.4|2.5|2.6|3)"', pg.evaluate("async () => await (await fetch('version.json')).text()"))
        ok("v5.1 shell loaded; transcript-pdf.js is served and precached by the service worker")

        # ---- 1. multicam demo: Host / Guest mic stems + Dutch transcript, cut the blooper ----
        ps("loadMulticamDemo()")
        pg.wait_for_function("() => { const s = window.__podcastStudio.getState(); return s.cameras.length === 3 && s.tracks.length > 0 && window.__podcastStudio.transcript().words.length > 0; }", timeout=120000)
        words = ps("transcript()")["words"]; assert len(words) >= 20
        pg.evaluate("() => window.__podcastStudio.setTranscript({ language: 'nl', words: [] })")
        if not pg.locator("#trPdfBtn").is_visible(): pg.click('button[data-step="words"]')
        assert pg.locator("#trPdfBtn").is_visible()
        pg.click("#trPdfBtn"); pg.wait_for_timeout(300)
        t = pg.locator("#toast").inner_text(); assert "No transcript yet" in t, t
        ok("empty transcript -> helpful toast: " + t[:70])
        pg.evaluate("(t) => window.__podcastStudio.setTranscript(t)", {"language": "nl", "words": words})
        i0 = next(i for i, w in enumerate(words) if w["text"].startswith("uh")); i1 = next(i for i, w in enumerate(words) if w["text"].startswith("opnieuw"))
        ps("selectTranscriptRange(%d, %d)" % (i0, i1)); ps("cutSelectedTranscriptWords()")
        assert len(ps("getState().cuts")) >= 1
        ok("demo loaded (%d words, tracks: %s); blooper 'uh, wacht even, opnieuw' cut" % (len(words), ", ".join(t["name"] for t in ps("getState().tracks"))))
        if not pg.locator("#trPdfBtn").is_visible(): pg.click('button[data-step="words"]')
        with pg.expect_download(timeout=20000) as dl: pg.click("#trPdfBtn")
        d = dl.value; f1 = os.path.join(work, d.suggested_filename); d.save_as(f1)
        assert d.suggested_filename.endswith("-transcript.pdf") and d.suggested_filename.startswith("Multicam Studio Demo"), d.suggested_filename
        pg.wait_for_timeout(200); toast = pg.locator("#toast").inner_text(); assert "-transcript.pdf" in toast and "page" in toast, toast
        info, txt = pdf_tools(f1)
        assert re.search(r"Pages:\s+1\b", info) and "595.28 x 841.89 pts (A4)" in info, info
        for needle in ("Multicam Studio Demo", "RØDECaster Pro II", "Welkom bij onze nieuwe podcast", "Super leuk om hier te zijn", "Page 1 of 1"):
            assert needle in txt, (needle, txt)
        assert "wacht even" not in txt and "opnieuw" not in txt, txt
        no_timecodes(txt)
        speakers = [l.strip() for l in txt.splitlines() if re.fullmatch(r"\s*(Host|Guest|Gast)[A-Za-z ]*", l)]
        assert len(set(speakers)) >= 2, (speakers, txt)
        ok("Transcript-panel button: %s, %s pages A4, speakers %s, blooper excluded, 0 timecodes" % (d.suggested_filename, re.search(r"Pages:\s+(\d+)", info).group(1), sorted(set(speakers))))
        subprocess.run(["pdftoppm", "-png", "-r", "150", "-f", "1", "-l", "1", "-singlefile", f1, SHOT[:-4]], check=True)
        assert os.path.getsize(SHOT) > 20000; ok("page 1 rendered: " + SHOT)

        # ---- 2. Export panel button gives the same file ----
        pg.click("button[data-step='export']"); pg.wait_for_selector("#exportPdfBtn", state="visible", timeout=10000)
        with pg.expect_download(timeout=20000) as dl: pg.click("#exportPdfBtn")
        f2 = os.path.join(work, "export-" + dl.value.suggested_filename); dl.value.save_as(f2)
        _, txt2 = pdf_tools(f2); assert re.sub(r"\s+", " ", txt2.replace("Page 1 of 1", "")).strip() == re.sub(r"\s+", " ", txt.replace("Page 1 of 1", "")).strip()
        ok("Export-panel button downloads the same dialogue PDF")

        # ---- 3. long transcript with explicit speakers + Dutch characters -> multi page, no orphan labels, no mojibake ----
        t0 = 0.5; wl = []
        for ti, para in enumerate(LONG_TEXT):
            for w in para.split():
                wl.append({"id": "w_%d" % (len(wl) + 1), "start": round(t0, 2), "end": round(t0 + 0.3, 2), "text": w, "speaker": "Lieke de Vries" if ti % 2 == 0 else "Gast Zoë"}); t0 += 0.34
            t0 += 0.6
        # tile the conversation a few times to force several pages
        big = []; off = 0.0
        for rep in range(4):
            for w in wl: big.append(dict(w, id="w_%d" % (len(big) + 1), start=round(w["start"] + off, 2), end=round(w["end"] + off, 2)))
            off += t0 + 1
        pg.evaluate("(t) => window.__podcastStudio.setTranscript(t)", {"language": "nl", "words": big})
        pg.evaluate("() => window.__podcastStudio.getState()")
        # cut one sentence in the middle
        mid = next(i for i, w in enumerate(big) if w["text"] == "Gerda-methode’,") if any(w["text"] == "Gerda-methode’," for w in big) else 40
        pg.click("button[data-step='words']"); pg.wait_for_timeout(300)
        if not pg.locator("#trPdfBtn").is_visible(): pg.click('button[data-step="words"]')
        with pg.expect_download(timeout=20000) as dl: pg.click("#trPdfBtn")
        f3 = os.path.join(work, "long.pdf"); dl.value.save_as(f3)
        info, txt = pdf_tools(f3)
        n = int(re.search(r"Pages:\s+(\d+)", info).group(1)); assert n >= 3, info
        for needle in ("Lieke de Vries", "Gast Zoë", "Café Zoë", "€5", "“Echt waar?”", "Gerda-methode", "Page %d of %d" % (n, n), "Speakers: Lieke de Vries"): assert needle in txt, (needle, txt[:1500])
        assert not re.search(r"[ÃÂ]|\ufffd", txt), "mojibake"
        no_timecodes(txt)
        pages = txt.split("\f")
        for i, pgtxt in enumerate(p_ for p_ in pages if p_.strip()):
            lines = [l for l in pgtxt.splitlines() if l.strip()]
            body = [l for l in lines if not re.search(r"Page \d+ of \d+", l)]
            if i > 0 and body: assert len(body) >= 2, "page %d has a lonely line" % (i + 1)
            for j, l in enumerate(body):
                if re.fullmatch(r"(Lieke de Vries|Gast Zoë)( \(cont\.\))?", l.strip()): assert j + 2 < len(body) + 1 and len(body) - j >= 3, "orphan speaker label on page %d: %r" % (i + 1, l)
        ok("long transcript -> %d pages, Dutch characters intact, no mojibake, no orphan speaker labels, 0 timecodes" % n)
        subprocess.run(["pdftoppm", "-png", "-r", "150", "-f", "1", "-l", "1", "-singlefile", f3, SHOT_LONG[:-4]], check=True)
        ok("long page 1 rendered: " + SHOT_LONG)
        browser.close()
    assert not errors, errors
    print("=== ALL v5.1 E2E CHECKS PASSED (0 console/page errors) ===")

if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--url", default=None); a = ap.parse_args()
    if a.url: run(a.url)
    else:
        httpd, port = start_static_server(ROOT)
        try: run("http://127.0.0.1:%d/" % port)
        finally: httpd.shutdown()
