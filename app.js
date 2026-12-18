/* Podcast Studio v1.0 — Volunteer-Friendly Browser Podcast Editing Suite */
(function () {
  'use strict';

  const L = window.PodcastLib;
  const $ = id => document.getElementById(id);

  // =========================================================================
  // Application State
  // =========================================================================
  const state = {
    step: 'import', // 'import' | 'edit' | 'export'
    title: 'Untitled Episode',
    subtitle: '',
    sampleRate: 48000,
    duration: 0,
    sourceInfo: null,
    tracks: [],
    buffers: {},       // trackId -> Float32Array[]
    peaksCache: {},    // trackId -> Float32Array (waveform peaks)
    cuts: [],          // { id, start, end } in source seconds
    splitPoints: [],   // source seconds
    activeTrackId: null,
    selection: null,   // { start, end, trackId } in source seconds
    showUnused: false,
    mixMode: 'multi',  // 'multi' | 'main'
    zoom: 1,
    playheadSrc: 0,    // source seconds
    playing: false,
    playbackRate: 1,
    mastering: {
      targetLufs: -16,
      truePeakCeilingDb: -1.0,
      highPass80: true,
      speechLeveler: true,
      normalize: true
    },
    visual: {
      bgPreset: 'midnight',
      bgFit: 'cover',
      bgImage: null,
      logoImage: null,
      logoPos: 'top-right',
      logoSize: 16,
      logoOpacity: 95,
      showText: true,
      showWaveform: true,
      resolution: 1080,
      wavBitDepth: 16
    }
  };

  let masterCache = null; // { left, right, sampleRate, duration, segments, inputLufs, outputLufs, inputPeakDb, outputPeakDb, gainAppliedDb }
  let audioCtx = null;
  let activeSource = null;
  let playStartCtxTime = 0;
  let playStartOutTime = 0;
  let rafId = null;
  let pendingProjectSettings = null;
  let renderDebounceTimer = null;

  const undoStack = [];
  const redoStack = [];

  function ensureAudioCtx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  // =========================================================================
  // Undo / Redo
  // =========================================================================
  function snapshotState() {
    return JSON.stringify({
      cuts: state.cuts,
      splitPoints: state.splitPoints,
      tracks: state.tracks.map(t => ({
        id: t.id, name: t.name, muted: t.muted, solo: t.solo, hidden: t.hidden,
        gainDb: t.gainDb, autoLevel: t.autoLevel, regions: t.regions
      })),
      mastering: state.mastering,
      mixMode: state.mixMode
    });
  }

  function applySnapshot(snapStr) {
    const s = JSON.parse(snapStr);
    state.cuts = s.cuts || [];
    state.splitPoints = s.splitPoints || [];
    state.mastering = Object.assign({}, state.mastering, s.mastering || {});
    state.mixMode = s.mixMode || 'multi';
    for (const saved of (s.tracks || [])) {
      const trk = state.tracks.find(t => t.id === saved.id);
      if (trk) {
        trk.name = saved.name;
        trk.muted = saved.muted;
        trk.solo = saved.solo;
        trk.hidden = saved.hidden;
        trk.gainDb = saved.gainDb;
        trk.autoLevel = saved.autoLevel;
        trk.regions = saved.regions || [];
      }
    }
    syncMasteringControls();
    updateUndoButtons();
    rebuildMasterCache(true);
    renderTimeline();
  }

  function pushUndo() {
    undoStack.push(snapshotState());
    if (undoStack.length > 60) undoStack.shift();
    redoStack.length = 0;
    updateUndoButtons();
  }

  function undo() {
    if (undoStack.length === 0) return;
    stopPlayback();
    redoStack.push(snapshotState());
    applySnapshot(undoStack.pop());
    toast('Undid last change');
  }

  function redo() {
    if (redoStack.length === 0) return;
    stopPlayback();
    undoStack.push(snapshotState());
    applySnapshot(redoStack.pop());
    toast('Redid change');
  }

  function updateUndoButtons() {
    $('undoBtn').disabled = undoStack.length === 0;
    $('redoBtn').disabled = redoStack.length === 0;
  }

  // =========================================================================
  // Navigation (3-Step Workflow)
  // =========================================================================
  function setStep(step) {
    if ((step === 'edit' || step === 'export') && state.tracks.length === 0) return;
    if (step !== 'edit') stopPlayback();
    state.step = step;
    $('viewImport').hidden = step !== 'import';
    $('viewEdit').hidden = step !== 'edit';
    $('viewExport').hidden = step !== 'export';

    for (const btn of document.querySelectorAll('.step-btn')) {
      const on = btn.dataset.step === step;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }

    if (step === 'edit') {
      requestAnimationFrame(() => { renderTimeline(); updateTimeDisplay(); });
    } else if (step === 'export') {
      rebuildMasterCache(true);
      updateExportSummary();
      renderExportPreview();
    }
  }

  // =========================================================================
  // Audio Import (PolyWAV, Multiple Mic WAVs, Stereo/Mono, Demo Episode)
  // =========================================================================
  function setImportBusy(busy, msg) {
    $('importProgress').hidden = !busy;
    if (msg) $('importProgressText').textContent = msg;
  }

  async function decodeViaBrowser(arrayBuffer) {
    const ctx = ensureAudioCtx();
    const audioBuf = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const channels = [];
    for (let c = 0; c < audioBuf.numberOfChannels; c++) {
      channels.push(new Float32Array(audioBuf.getChannelData(c)));
    }
    return {
      sampleRate: audioBuf.sampleRate,
      numChannels: audioBuf.numberOfChannels,
      bitsPerSample: 32,
      audioFormat: 3,
      totalFrames: audioBuf.length,
      duration: audioBuf.duration,
      channels,
      isRF64: false
    };
  }

  async function decodeSingleFile(file) {
    const buf = await file.arrayBuffer();
    const isWavExt = /\.wav$/i.test(file.name);
    // Check RIFF/RF64 magic bytes
    const head = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
    const tag = String.fromCharCode(head[0] || 0, head[1] || 0, head[2] || 0, head[3] || 0);
    if (tag === 'RIFF' || tag === 'RF64' || isWavExt) {
      try {
        return L.parseWav(buf);
      } catch (e) {
        console.warn('Pure-JS WAV parser fallback to WebAudio:', e);
      }
    }
    return await decodeViaBrowser(buf);
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;
    stopPlayback();
    setImportBusy(true, 'Decoding ' + (files.length === 1 ? files[0].name : files.length + ' audio files') + '…');
    try {
      let analyzed, sampleRate, duration, layoutName;
      if (files.length === 1) {
        const wavData = await decodeSingleFile(files[0]);
        sampleRate = wavData.sampleRate;
        duration = wavData.duration;
        const baseName = files[0].name.replace(/\.[^.]+$/, '');
        analyzed = L.analyzeTracks(wavData, { defaultName: baseName });
        layoutName = analyzed.layoutName + ' · ' + wavData.bitsPerSample + '-bit ' + (sampleRate / 1000).toFixed(1) + ' kHz';
        if (state.title === 'Untitled Episode') {
          state.title = baseName;
          $('titleInput').value = state.title;
          $('exportTitleInput').value = state.title;
        }
      } else {
        // Multiple individual mic WAV/audio files dropped together
        const decoded = [];
        for (const f of files) {
          setImportBusy(true, 'Decoding ' + f.name + '…');
          decoded.push({ name: f.name.replace(/\.[^.]+$/, ''), data: await decodeSingleFile(f) });
        }
        sampleRate = decoded[0].data.sampleRate;
        let maxFrames = 0;
        for (const d of decoded) maxFrames = Math.max(maxFrames, d.data.totalFrames);
        duration = maxFrames / sampleRate;
        const tracks = [];
        const buffers = {};
        decoded.forEach((d, idx) => {
          const chs = d.data.channels.map(ch => {
            if (ch.length === maxFrames) return ch;
            const padded = new Float32Array(maxFrames);
            padded.set(ch.subarray(0, Math.min(ch.length, maxFrames)));
            return padded;
          });
          const m = L.computeRmsAndPeakDb(chs[0]);
          const id = 'trk_' + (idx + 1);
          tracks.push({
            id,
            name: d.name,
            channelCount: chs.length,
            collapsedDualMono: false,
            isMainMix: false,
            isSilent: m.rmsDb < -70,
            hidden: false,
            muted: false,
            solo: false,
            gainDb: 0,
            autoLevel: true,
            rmsDb: Math.round(m.rmsDb * 10) / 10,
            peakDb: Math.round(m.peakDb * 10) / 10,
            color: L.TRACK_COLORS[idx % L.TRACK_COLORS.length],
            regions: []
          });
          buffers[id] = chs;
        });
        analyzed = {
          layoutName: files.length + ' Separate Audio Tracks',
          isMultitrack: true,
          hasMainMix: false,
          activeCount: tracks.length,
          hiddenCount: 0,
          tracks,
          buffers
        };
        layoutName = analyzed.layoutName + ' · ' + (sampleRate / 1000).toFixed(1) + ' kHz';
      }

      loadAnalyzedSession(analyzed, sampleRate, duration, layoutName);
      setImportBusy(false);
      toast('Loaded ' + layoutName);
    } catch (err) {
      setImportBusy(false);
      console.error(err);
      toast('Import failed: ' + err.message);
    }
  }

  function loadDemoEpisode() {
    stopPlayback();
    setImportBusy(true, 'Generating 16-ch RØDECaster Pro II demo episode…');
    setTimeout(() => {
      const demo = L.generateDemoEpisode(48000);
      state.title = 'Demo Episode — RØDECaster Pro II';
      state.subtitle = 'Host & Guest (try silencing the cough at 00:06.3 on Mic 1!)';
      $('titleInput').value = state.title;
      $('exportTitleInput').value = state.title;
      $('exportSubtitleInput').value = state.subtitle;
      loadAnalyzedSession(demo.analyzed, demo.wavData.sampleRate, demo.wavData.duration, demo.analyzed.layoutName + ' · 24-bit 48.0 kHz');
      setImportBusy(false);
      toast('Loaded demo episode — try cutting or muting the cough at 00:06.3 on Mic 1!');
      setStep('edit');
    }, 20);
  }

  function loadAnalyzedSession(analyzed, sampleRate, duration, layoutName) {
    state.sampleRate = sampleRate;
    state.duration = duration;
    state.tracks = analyzed.tracks;
    state.buffers = analyzed.buffers;
    state.peaksCache = {};
    state.cuts = [];
    state.splitPoints = [];
    state.selection = null;
    state.playheadSrc = 0;
    state.showUnused = false;
    state.mixMode = 'multi';
    state.sourceInfo = {
      layoutName,
      sampleRate,
      duration,
      hasMainMix: analyzed.hasMainMix,
      activeCount: analyzed.activeCount,
      hiddenCount: analyzed.hiddenCount
    };

    // Pick first visible non-Main-Mix track as active
    const firstActive = state.tracks.find(t => !t.hidden && !t.isMainMix) || state.tracks.find(t => !t.hidden) || state.tracks[0];
    state.activeTrackId = firstActive ? firstActive.id : null;

    // Precompute waveform peaks for crisp drawing
    for (const t of state.tracks) {
      state.peaksCache[t.id] = L.computeWaveformPeaks(state.buffers[t.id], 2400);
    }

    // Apply pending project JSON if loaded beforehand
    if (pendingProjectSettings) {
      applyLoadedProject(pendingProjectSettings);
      pendingProjectSettings = null;
    }

    undoStack.length = 0;
    redoStack.length = 0;
    updateUndoButtons();

    // Enable steps & save button
    $('stepBtn2').disabled = false;
    $('stepBtn3').disabled = false;
    $('saveProjBtn').disabled = false;

    // Update Import Summary card
    $('importSummary').hidden = false;
    $('summaryTitle').textContent = layoutName;
    $('summaryMeta').textContent = 'Duration: ' + L.fmtTime(duration, true) + ' · ' + analyzed.activeCount + ' active track' + (analyzed.activeCount === 1 ? '' : 's');
    const notesEl = $('summaryNotes');
    notesEl.innerHTML = '';
    const addNote = (txt, ok) => {
      const d = document.createElement('div');
      d.className = 'summary-note' + (ok ? ' ok' : '');
      d.textContent = txt;
      notesEl.appendChild(d);
    };
    if (analyzed.hiddenCount > 0) {
      addNote('✓ Auto-hid ' + analyzed.hiddenCount + ' silent/unused channel' + (analyzed.hiddenCount === 1 ? '' : 's') + ' (below -70 dBFS). You can reveal them anytime in Step 2.', true);
    }
    if (analyzed.hasMainMix && state.tracks.some(t => t.isMainMix && t.muted)) {
      addNote('✓ Main Mix reference track was automatically muted so your audio never doubles up. Switch to "Main Mix (ref)" in Step 2 to compare.', true);
    }
    if (state.tracks.some(t => t.collapsedDualMono)) {
      addNote('✓ Collapsed identical dual-mono fader pairs into clean mono mic tracks.', true);
    }
    addNote('✓ Broadcast loudness leveling (-16 LUFS, -1.0 dBTP limiter) is enabled automatically.', true);

    // Update Step 2 header controls
    $('mixModeWrap').hidden = !analyzed.hasMainMix;
    $('mixModeMulti').classList.add('on');
    $('mixModeMain').classList.remove('on');
    $('unusedToggleWrap').hidden = analyzed.hiddenCount === 0;
    $('showUnusedChk').checked = false;
    $('unusedToggleLabel').textContent = 'Show unused (' + analyzed.hiddenCount + ')';

    $('exportTitleInput').value = state.title;
    $('exportSubtitleInput').value = state.subtitle;

    rebuildMasterCache(true);
    if (state.step === 'edit') renderTimeline();
  }

  // =========================================================================
  // Master Mix & Loudness Cache
  // =========================================================================
  function getEffectiveTracksForMix() {
    if (state.mixMode === 'main' && state.tracks.some(t => t.isMainMix)) {
      return state.tracks.map(t => Object.assign({}, t, {
        hidden: !t.isMainMix,
        muted: !t.isMainMix,
        solo: false
      }));
    }
    return state.tracks;
  }

  function rebuildMasterCache(immediate) {
    clearTimeout(renderDebounceTimer);
    const run = () => {
      if (state.tracks.length === 0) { masterCache = null; return; }
      const effTracks = getEffectiveTracksForMix();
      const rawMix = L.renderMix(effTracks, state.buffers, {
        sampleRate: state.sampleRate,
        duration: state.duration,
        cuts: state.cuts
      });
      const mastered = L.processMastering(rawMix.left, rawMix.right, rawMix.sampleRate, state.mastering);
      masterCache = {
        left: mastered.left,
        right: mastered.right,
        sampleRate: rawMix.sampleRate,
        duration: rawMix.duration,
        segments: rawMix.segments,
        inputLufs: mastered.inputLufs,
        outputLufs: mastered.outputLufs,
        inputPeakDb: mastered.inputPeakDb,
        outputPeakDb: mastered.outputPeakDb,
        gainAppliedDb: mastered.gainAppliedDb
      };
      updateLoudnessBadge();
      updateTimeDisplay();
      if (state.step === 'export') {
        updateExportSummary();
        renderExportPreview();
      }
    };
    if (immediate) run();
    else renderDebounceTimer = setTimeout(run, 90);
  }

  function updateLoudnessBadge() {
    if (!masterCache || masterCache.duration <= 0) {
      $('lufsText').textContent = 'No audio';
      return;
    }
    const inStr = masterCache.inputLufs <= -110 ? '-∞' : masterCache.inputLufs.toFixed(1);
    const outStr = masterCache.outputLufs <= -110 ? '-∞' : masterCache.outputLufs.toFixed(1);
    const pkStr = masterCache.outputPeakDb <= -110 ? '-∞' : masterCache.outputPeakDb.toFixed(1);
    $('lufsText').textContent = 'Input: ' + inStr + ' LUFS  →  Output: ' + outStr + ' LUFS (' + pkStr + ' dBTP)';
  }

  // =========================================================================
  // Playback Engine (Plays exact mastered audio with cuts & mutes applied!)
  // =========================================================================
  function stopPlayback() {
    if (activeSource) {
      try { activeSource.onended = null; activeSource.stop(); activeSource.disconnect(); } catch {}
      activeSource = null;
    }
    state.playing = false;
    state.playbackRate = 1;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    $('playBtn').textContent = '▶ Play';
  }

  function startPlayback(rate) {
    if (!masterCache || masterCache.duration <= 0) rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) return;
    stopPlayback();
    const ctx = ensureAudioCtx();
    const outStart = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
    const startSec = outStart >= masterCache.duration - 0.05 ? 0 : outStart;

    const abuf = ctx.createBuffer(2, masterCache.left.length, masterCache.sampleRate);
    abuf.copyToChannel(masterCache.left, 0);
    abuf.copyToChannel(masterCache.right, 1);

    const src = ctx.createBufferSource();
    src.buffer = abuf;
    src.playbackRate.value = rate || 1;
    src.connect(ctx.destination);
    src.start(0, startSec);
    activeSource = src;
    playStartCtxTime = ctx.currentTime;
    playStartOutTime = startSec;
    state.playing = true;
    state.playbackRate = rate || 1;
    $('playBtn').textContent = '⏸ Pause';

    src.onended = () => {
      if (activeSource === src) {
        stopPlayback();
        state.playheadSrc = masterCache.segments.length ? masterCache.segments[0].sourceStart : 0;
        drawAllPlayheads();
        updateTimeDisplay();
      }
    };

    const tick = () => {
      if (!state.playing) return;
      const elapsed = (ctx.currentTime - playStartCtxTime) * state.playbackRate;
      const curOut = L.clamp(playStartOutTime + elapsed, 0, masterCache.duration);
      state.playheadSrc = L.mapOutputToSource(curOut, masterCache.segments);
      drawAllPlayheads();
      updateTimeDisplay();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function togglePlay() {
    if (state.playing) stopPlayback();
    else startPlayback(1);
  }

  function seekByOutputDelta(deltaSec) {
    if (!masterCache) return;
    const wasPlaying = state.playing;
    const rate = state.playbackRate;
    const curOut = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
    const nextOut = L.clamp(curOut + deltaSec, 0, Math.max(0, masterCache.duration - 0.01));
    state.playheadSrc = L.mapOutputToSource(nextOut, masterCache.segments);
    if (wasPlaying) startPlayback(rate);
    else { drawAllPlayheads(); updateTimeDisplay(); }
  }

  function updateTimeDisplay() {
    if (!masterCache) { $('timeDisplay').textContent = '00:00.0 / 00:00.0'; return; }
    const curOut = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
    $('timeDisplay').textContent = L.fmtTime(curOut, true) + ' / ' + L.fmtTime(masterCache.duration, true);
  }

  // =========================================================================
  // Timeline & Waveform Rendering
  // =========================================================================
  function getTimelinePixelWidth() {
    const wrap = $('rulerScroll');
    const base = Math.max(500, wrap ? wrap.clientWidth : 800);
    return Math.round(base * state.zoom);
  }

  function srcTimeToX(sec, width) {
    if (state.duration <= 0) return 0;
    return (L.clamp(sec, 0, state.duration) / state.duration) * width;
  }

  function xToSrcTime(x, width) {
    if (width <= 0 || state.duration <= 0) return 0;
    return L.clamp((x / width) * state.duration, 0, state.duration);
  }

  function syncHorizontalScroll(scrollLeft) {
    if ($('rulerScroll').scrollLeft !== scrollLeft) $('rulerScroll').scrollLeft = scrollLeft;
    for (const el of document.querySelectorAll('.track-wave-wrap')) {
      if (el.scrollLeft !== scrollLeft) el.scrollLeft = scrollLeft;
    }
  }

  function renderTimeline() {
    const container = $('tracksContainer');
    container.innerHTML = '';
    const w = getTimelinePixelWidth();

    drawRuler(w);

    const visibleTracks = state.tracks.filter(t => state.showUnused || !t.hidden);
    for (const trk of visibleTracks) {
      const row = document.createElement('div');
      row.className = 'track-row' +
        (trk.id === state.activeTrackId ? ' selected' : '') +
        (trk.muted ? ' muted-track' : '');
      row.dataset.trackId = trk.id;

      // Track Header
      const head = document.createElement('div');
      head.className = 'track-head';
      head.onclick = (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
        state.activeTrackId = trk.id;
        updateTrackSelectionClasses();
      };

      const stripe = document.createElement('div');
      stripe.className = 'track-stripe';
      stripe.style.background = trk.color;

      const top = document.createElement('div');
      top.className = 'track-top';
      const nameInp = document.createElement('input');
      nameInp.type = 'text';
      nameInp.className = 'track-name';
      nameInp.value = trk.name;
      nameInp.setAttribute('aria-label', 'Track name');
      nameInp.onchange = () => { pushUndo(); trk.name = nameInp.value.trim() || trk.name; };
      const tag = document.createElement('span');
      tag.className = 'track-tag';
      tag.textContent = trk.isMainMix ? 'REF' : (trk.isSilent ? 'SILENT' : (trk.channelCount === 2 ? 'ST' : 'MONO'));
      top.append(nameInp, tag);

      const ctrls = document.createElement('div');
      ctrls.className = 'track-ctrls';

      const mBtn = document.createElement('button');
      mBtn.className = 'trk-btn' + (trk.muted ? ' m-on' : '');
      mBtn.textContent = 'M';
      mBtn.title = 'Mute track';
      mBtn.onclick = () => {
        pushUndo();
        trk.muted = !trk.muted;
        rebuildMasterCache(true);
        renderTimeline();
      };

      const sBtn = document.createElement('button');
      sBtn.className = 'trk-btn' + (trk.solo ? ' s-on' : '');
      sBtn.textContent = 'S';
      sBtn.title = 'Solo track';
      sBtn.onclick = () => {
        pushUndo();
        trk.solo = !trk.solo;
        rebuildMasterCache(true);
        renderTimeline();
      };

      const aBtn = document.createElement('button');
      aBtn.className = 'trk-btn' + (trk.autoLevel ? ' a-on' : '');
      aBtn.textContent = 'Auto';
      aBtn.title = 'Auto-level this speaker before mixing';
      aBtn.onclick = () => {
        pushUndo();
        trk.autoLevel = !trk.autoLevel;
        rebuildMasterCache(true);
        renderTimeline();
      };

      ctrls.append(mBtn, sBtn, aBtn);

      const gainRow = document.createElement('div');
      gainRow.className = 'track-gain';
      const gainInp = document.createElement('input');
      gainInp.type = 'range';
      gainInp.min = '-12';
      gainInp.max = '12';
      gainInp.step = '0.5';
      gainInp.value = String(trk.gainDb || 0);
      gainInp.title = 'Track gain trim (-12 dB to +12 dB)';
      const gainLbl = document.createElement('span');
      gainLbl.className = 'mono';
      gainLbl.textContent = (trk.gainDb >= 0 ? '+' : '') + Number(trk.gainDb).toFixed(1) + ' dB';
      gainInp.oninput = () => {
        trk.gainDb = Number(gainInp.value);
        gainLbl.textContent = (trk.gainDb >= 0 ? '+' : '') + trk.gainDb.toFixed(1) + ' dB';
        rebuildMasterCache(false);
      };
      gainInp.onchange = () => { pushUndo(); };
      gainRow.append(gainInp, gainLbl);

      head.append(stripe, top, ctrls, gainRow);

      // Waveform Canvas Container
      const waveWrap = document.createElement('div');
      waveWrap.className = 'track-wave-wrap';
      waveWrap.onscroll = () => syncHorizontalScroll(waveWrap.scrollLeft);

      const cv = document.createElement('canvas');
      cv.height = 88;
      cv.dataset.trackId = trk.id;
      waveWrap.appendChild(cv);

      const regChips = document.createElement('div');
      regChips.className = 'reg-chips';
      waveWrap.appendChild(regChips);

      attachWaveInteractions(cv, trk.id);

      row.append(head, waveWrap);
      container.appendChild(row);
      drawTrackCanvas(cv, regChips, trk, w);
    }

    updateSelectionButtons();
    syncHorizontalScroll($('rulerScroll').scrollLeft);
  }

  function updateTrackSelectionClasses() {
    for (const row of document.querySelectorAll('.track-row')) {
      row.classList.toggle('selected', row.dataset.trackId === state.activeTrackId);
    }
    updateSelectionButtons();
  }

  function drawRuler(w) {
    const cv = $('rulerCanvas');
    const dpr = window.devicePixelRatio || 1;
    const h = 32;
    cv.style.width = w + 'px';
    cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#181822';
    ctx.fillRect(0, 0, w, h);

    if (state.duration <= 0) return;

    // Pick clean tick interval
    const pxPerSec = w / state.duration;
    const candidates = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    let step = 600;
    for (const c of candidates) { if (c * pxPerSec >= 75) { step = c; break; } }

    ctx.strokeStyle = '#35354a';
    ctx.fillStyle = '#9a9ab0';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let t = 0; t <= state.duration; t += step) {
      const x = srcTimeToX(t, w);
      ctx.beginPath();
      ctx.moveTo(x, h - 10);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillText(L.fmtTime(t, step < 1), x + 4, 14);
    }

    // Selection overlay
    if (state.selection) {
      const x0 = srcTimeToX(state.selection.start, w);
      const x1 = srcTimeToX(state.selection.end, w);
      ctx.fillStyle = 'rgba(106,168,255,0.28)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    }

    // Split markers
    ctx.strokeStyle = '#ffb84d';
    ctx.setLineDash([3, 3]);
    for (const sp of state.splitPoints) {
      const x = srcTimeToX(sp, w);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    ctx.setLineDash([]);

    // Cut chips on ruler
    const chips = $('cutChips');
    chips.innerHTML = '';
    const cutPill = $('cutCountPill');
    cutPill.hidden = state.cuts.length === 0;
    cutPill.textContent = state.cuts.length + (state.cuts.length === 1 ? ' cut' : ' cuts');

    for (const c of state.cuts) {
      const x0 = srcTimeToX(c.start, w);
      const x1 = srcTimeToX(c.end, w);
      const chip = document.createElement('div');
      chip.className = 'cut-chip';
      chip.style.left = x0 + 'px';
      chip.style.width = Math.max(28, x1 - x0) + 'px';
      chip.title = 'Removed ' + (c.end - c.start).toFixed(1) + 's — click to restore';
      chip.textContent = '✂ ' + (c.end - c.start).toFixed(1) + 's ×';
      chip.onclick = (e) => {
        e.stopPropagation();
        pushUndo();
        state.cuts = state.cuts.filter(k => k.id !== c.id);
        rebuildMasterCache(true);
        renderTimeline();
        toast('Restored cut region');
      };
      chips.appendChild(chip);
    }

    // Playhead triangle
    const px = srcTimeToX(state.playheadSrc, w);
    ctx.fillStyle = '#ffb84d';
    ctx.beginPath();
    ctx.moveTo(px - 6, 0);
    ctx.lineTo(px + 6, 0);
    ctx.lineTo(px, 10);
    ctx.closePath();
    ctx.fill();
  }

  function drawTrackCanvas(cv, regChips, trk, w) {
    const dpr = window.devicePixelRatio || 1;
    const h = 88;
    cv.style.width = w + 'px';
    cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background & centerline
    ctx.fillStyle = '#13131b';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#242433';
    ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();

    // Waveform peaks
    const peaks = state.peaksCache[trk.id];
    if (peaks && peaks.length > 0) {
      ctx.fillStyle = trk.color;
      ctx.globalAlpha = 0.85;
      const mid = h / 2;
      const maxAmp = h * 0.43;
      for (let x = 0; x < w; x++) {
        const b0 = Math.floor((x / w) * peaks.length);
        const b1 = Math.max(b0 + 1, Math.floor(((x + 1) / w) * peaks.length));
        let mx = 0;
        for (let b = b0; b < b1 && b < peaks.length; b++) if (peaks[b] > mx) mx = peaks[b];
        const barH = Math.max(1, mx * maxAmp);
        ctx.fillRect(x, mid - barH, 1, barH * 2);
      }
      ctx.globalAlpha = 1;
    }

    // Per-track mute/duck regions
    regChips.innerHTML = '';
    for (const r of (trk.regions || [])) {
      const x0 = srcTimeToX(r.start, w);
      const x1 = srcTimeToX(r.end, w);
      ctx.fillStyle = r.depthDb <= -30 ? 'rgba(255, 184, 77, 0.28)' : 'rgba(182, 124, 255, 0.28)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
      ctx.strokeStyle = r.depthDb <= -30 ? '#ffb84d' : '#b67cff';
      ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1);

      const chip = document.createElement('div');
      chip.className = 'reg-chip';
      chip.style.left = (x0 + 2) + 'px';
      chip.title = 'Click to remove per-track ' + (r.depthDb <= -30 ? 'mute' : 'duck') + ' (' + r.depthDb + ' dB)';
      chip.textContent = '🔇 ' + r.depthDb + ' dB ×';
      chip.onclick = (e) => {
        e.stopPropagation();
        pushUndo();
        trk.regions = trk.regions.filter(x => x.id !== r.id);
        rebuildMasterCache(true);
        renderTimeline();
        toast('Removed track silence region');
      };
      regChips.appendChild(chip);
    }

    // Ripple cuts overlay (red shaded across all tracks)
    for (const c of state.cuts) {
      const x0 = srcTimeToX(c.start, w);
      const x1 = srcTimeToX(c.end, w);
      ctx.fillStyle = 'rgba(255, 80, 80, 0.28)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
      ctx.strokeStyle = 'rgba(255, 107, 107, 0.8)';
      ctx.beginPath();
      ctx.moveTo(x0, 0); ctx.lineTo(x0, h);
      ctx.moveTo(x1, 0); ctx.lineTo(x1, h);
      ctx.stroke();
    }

    // Split markers
    ctx.strokeStyle = 'rgba(255, 184, 77, 0.7)';
    ctx.setLineDash([4, 4]);
    for (const sp of state.splitPoints) {
      const x = srcTimeToX(sp, w);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    ctx.setLineDash([]);

    // Active selection
    if (state.selection) {
      const x0 = srcTimeToX(state.selection.start, w);
      const x1 = srcTimeToX(state.selection.end, w);
      const isThisTrack = !state.selection.trackId || state.selection.trackId === trk.id;
      ctx.fillStyle = isThisTrack ? 'rgba(106, 168, 255, 0.30)' : 'rgba(106, 168, 255, 0.12)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
      ctx.strokeStyle = '#6aa8ff';
      ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1);
    }

    // Playhead
    const px = srcTimeToX(state.playheadSrc, w);
    ctx.strokeStyle = '#ffb84d';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke();
    ctx.lineWidth = 1;
  }

  function drawAllPlayheads() {
    const w = getTimelinePixelWidth();
    drawRuler(w);
    const visibleTracks = state.tracks.filter(t => state.showUnused || !t.hidden);
    for (const trk of visibleTracks) {
      const row = document.querySelector('.track-row[data-track-id="' + trk.id + '"]');
      if (!row) continue;
      const cv = row.querySelector('canvas');
      const chips = row.querySelector('.reg-chips');
      if (cv && chips) drawTrackCanvas(cv, chips, trk, w);
    }
  }

  // Drag-select & click-seek on ruler and track waveforms
  function attachWaveInteractions(cv, trackId) {
    let dragging = false;
    let anchorSec = 0;

    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const rect = cv.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const sec = xToSrcTime(x, rect.width);
      dragging = true;
      anchorSec = sec;
      if (trackId) {
        state.activeTrackId = trackId;
        updateTrackSelectionClasses();
      }
      cv.setPointerCapture(e.pointerId);
    });

    cv.addEventListener('pointermove', e => {
      if (!dragging) return;
      const rect = cv.getBoundingClientRect();
      const x = L.clamp(e.clientX - rect.left, 0, rect.width);
      const sec = xToSrcTime(x, rect.width);
      if (Math.abs(sec - anchorSec) > 0.04) {
        state.selection = { start: Math.min(anchorSec, sec), end: Math.max(anchorSec, sec), trackId: trackId || null };
        updateSelectionButtons();
        drawAllPlayheads();
      }
    });

    cv.addEventListener('pointerup', e => {
      if (!dragging) return;
      dragging = false;
      const rect = cv.getBoundingClientRect();
      const x = L.clamp(e.clientX - rect.left, 0, rect.width);
      const sec = xToSrcTime(x, rect.width);
      if (Math.abs(sec - anchorSec) <= 0.04) {
        // Click -> seek playhead
        state.playheadSrc = sec;
        if (state.playing) startPlayback(state.playbackRate);
        else { drawAllPlayheads(); updateTimeDisplay(); }
      } else {
        state.selection = { start: Math.min(anchorSec, sec), end: Math.max(anchorSec, sec), trackId: trackId || null };
        state.playheadSrc = state.selection.start;
        updateSelectionButtons();
        drawAllPlayheads();
        updateTimeDisplay();
      }
    });

    // Double-click between split markers selects that segment!
    cv.addEventListener('dblclick', e => {
      if (state.splitPoints.length === 0) return;
      const rect = cv.getBoundingClientRect();
      const sec = xToSrcTime(e.clientX - rect.left, rect.width);
      const pts = [0, ...state.splitPoints.slice().sort((a, b) => a - b), state.duration];
      for (let i = 0; i < pts.length - 1; i++) {
        if (sec >= pts[i] && sec <= pts[i + 1]) {
          state.selection = { start: pts[i], end: pts[i + 1], trackId: trackId || null };
          updateSelectionButtons();
          drawAllPlayheads();
          break;
        }
      }
    });
  }

  function updateSelectionButtons() {
    const hasSel = !!(state.selection && state.selection.end - state.selection.start >= 0.03);
    $('cutBtn').disabled = !hasSel;
    $('muteRegBtn').disabled = !hasSel || !state.activeTrackId;
    $('clearSelBtn').disabled = !hasSel;
  }

  // =========================================================================
  // Editing Actions (Ripple Cut, Split Marker, Per-Track Mute/Duck)
  // =========================================================================
  function performRippleCut() {
    if (!state.selection || state.selection.end - state.selection.start < 0.03) return;
    stopPlayback();
    pushUndo();
    const { start, end } = state.selection;
    state.cuts = L.normalizeCuts([...state.cuts, { id: L.uid('cut'), start, end }], state.duration);
    state.selection = null;
    rebuildMasterCache(true);
    renderTimeline();
    toast('Cut out ' + (end - start).toFixed(1) + 's across all tracks');
  }

  function performSplitMarker() {
    if (state.duration <= 0) return;
    pushUndo();
    const t = Math.round(state.playheadSrc * 1000) / 1000;
    if (!state.splitPoints.some(p => Math.abs(p - t) < 0.05)) {
      state.splitPoints.push(t);
      state.splitPoints.sort((a, b) => a - b);
    }
    drawAllPlayheads();
    toast('Added split marker at ' + L.fmtTime(t, true) + ' (double-click between markers to select)');
  }

  function performTrackMuteRegion() {
    if (!state.selection || state.selection.end - state.selection.start < 0.03) return;
    const trk = state.tracks.find(t => t.id === (state.selection.trackId || state.activeTrackId));
    if (!trk) return;
    stopPlayback();
    pushUndo();
    const depthDb = Number($('muteDepthSel').value) || -60;
    trk.regions.push({ id: L.uid('reg'), start: state.selection.start, end: state.selection.end, depthDb });
    const dur = (state.selection.end - state.selection.start).toFixed(1);
    state.selection = null;
    rebuildMasterCache(true);
    renderTimeline();
    toast((depthDb <= -30 ? 'Silenced ' : 'Ducked ') + dur + 's on "' + trk.name + '"');
  }

  function clearSelection() {
    state.selection = null;
    updateSelectionButtons();
    drawAllPlayheads();
  }

  // =========================================================================
  // Step 3: Visual Card Preview & MP4 / WAV Export
  // =========================================================================
  const BG_PRESETS = {
    midnight: ['#121324', '#2b2548', '#1b1d36'],
    amber: ['#241710', '#6e3b17', '#1a120c'],
    ocean: ['#0d1b2a', '#1b4965', '#0b132b'],
    forest: ['#10221c', '#264d3d', '#0d1a16'],
    charcoal: ['#1b1b22', '#32323d', '#141419']
  };

  function sampleAudioBars(outTime, barCount) {
    const bars = new Float32Array(barCount);
    if (!masterCache || masterCache.left.length === 0) return bars;
    const sr = masterCache.sampleRate;
    const Lch = masterCache.left;
    const Rch = masterCache.right;
    const center = Math.floor(outTime * sr);
    const winHalf = Math.floor(sr * 0.12); // ±120 ms window around current time
    const start = Math.max(0, center - winHalf);
    const end = Math.min(Lch.length, center + winHalf);
    const span = Math.max(1, end - start);
    const step = span / barCount;

    for (let b = 0; b < barCount; b++) {
      const s0 = Math.floor(start + b * step);
      const s1 = Math.min(Lch.length, Math.max(s0 + 1, Math.floor(start + (b + 1) * step)));
      let sumSq = 0, cnt = 0;
      const stride = Math.max(1, Math.floor((s1 - s0) / 32));
      for (let i = s0; i < s1; i += stride) {
        const v = 0.5 * (Math.abs(Lch[i]) + Math.abs(Rch[i]));
        sumSq += v * v;
        cnt++;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, cnt));
      // Perceptual boost so speech looks lively
      bars[b] = L.clamp(Math.pow(rms * 3.4, 0.7), 0.04, 1.0);
    }
    return bars;
  }

  function drawExportFrame(ctx, W, H, outTime) {
    const v = state.visual;
    // 1. Background
    const gradColors = BG_PRESETS[v.bgPreset] || BG_PRESETS.midnight;
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, gradColors[0]);
    g.addColorStop(0.55, gradColors[1]);
    g.addColorStop(1, gradColors[2]);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    if (v.bgImage && v.bgImage.naturalWidth > 0) {
      const iw = v.bgImage.naturalWidth, ih = v.bgImage.naturalHeight;
      const scale = v.bgFit === 'fit' ? Math.min(W / iw, H / ih) : Math.max(W / iw, H / ih);
      const dw = iw * scale, dh = ih * scale;
      ctx.drawImage(v.bgImage, (W - dw) / 2, (H - dh) / 2, dw, dh);
      // Subtle readability scrim at bottom when text or waveform is enabled
      if (v.showText || v.showWaveform) {
        const scrim = ctx.createLinearGradient(0, H * 0.45, 0, H);
        scrim.addColorStop(0, 'rgba(10,10,16,0.08)');
        scrim.addColorStop(1, 'rgba(10,10,16,0.72)');
        ctx.fillStyle = scrim;
        ctx.fillRect(0, 0, W, H);
      }
    }

    // 2. Logo overlay
    if (v.logoImage && v.logoImage.naturalWidth > 0) {
      const margin = Math.round(W * 0.04);
      const targetW = Math.round(W * (v.logoSize / 100));
      const aspect = v.logoImage.naturalHeight / v.logoImage.naturalWidth;
      const targetH = Math.round(targetW * aspect);
      let lx = margin, ly = margin;
      if (v.logoPos === 'top-right') { lx = W - targetW - margin; ly = margin; }
      else if (v.logoPos === 'bottom-left') { lx = margin; ly = H - targetH - margin; }
      else if (v.logoPos === 'bottom-right') { lx = W - targetW - margin; ly = H - targetH - margin; }
      else if (v.logoPos === 'center') { lx = (W - targetW) / 2; ly = (H - targetH) / 2 - (v.showWaveform ? H * 0.06 : 0); }

      ctx.save();
      ctx.globalAlpha = L.clamp(v.logoOpacity / 100, 0.1, 1);
      ctx.drawImage(v.logoImage, lx, ly, targetW, targetH);
      ctx.restore();
    }

    // 3. Episode Title & Subtitle
    if (v.showText) {
      const padX = Math.round(W * 0.06);
      const baseY = v.showWaveform ? Math.round(H * 0.72) : Math.round(H * 0.84);
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.65)';
      ctx.shadowBlur = Math.round(H * 0.02);
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 ' + Math.round(H * 0.056) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(state.title || 'Untitled Episode', padX, baseY, W - padX * 2);

      if (state.subtitle) {
        ctx.fillStyle = 'rgba(233, 233, 241, 0.84)';
        ctx.font = '400 ' + Math.round(H * 0.030) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif';
        ctx.fillText(state.subtitle, padX, baseY + Math.round(H * 0.048), W - padX * 2);
      }
      ctx.restore();
    }

    // 4. Animated Audio Waveform Bars
    if (v.showWaveform) {
      const barCount = 48;
      const bars = sampleAudioBars(outTime, barCount);
      const padX = Math.round(W * 0.06);
      const areaW = W - padX * 2;
      const centerY = Math.round(H * 0.88);
      const maxBarH = Math.round(H * 0.09);
      const gap = Math.max(3, Math.round(areaW * 0.006));
      const barW = Math.max(4, (areaW - gap * (barCount - 1)) / barCount);

      ctx.save();
      for (let i = 0; i < barCount; i++) {
        const bh = Math.max(4, bars[i] * maxBarH);
        const bx = padX + i * (barW + gap);
        const ratio = i / (barCount - 1);
        ctx.fillStyle = ratio < 0.5 ? '#ffb84d' : '#6aa8ff';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, centerY - bh, barW, bh * 2, barW / 2);
        else ctx.rect(bx, centerY - bh, barW, bh * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function renderExportPreview() {
    const cv = $('exportPreviewCanvas');
    const ctx = cv.getContext('2d');
    const t = Number($('previewScrub').value) || 0;
    $('previewTimeLbl').textContent = L.fmtTime(t, true);
    drawExportFrame(ctx, cv.width, cv.height, t);
  }

  function updateExportSummary() {
    if (!masterCache) return;
    $('exportDurPill').textContent = L.fmtTime(masterCache.duration, true);
    $('previewScrub').max = String(Math.max(0.1, masterCache.duration));
    if (Number($('previewScrub').value) > masterCache.duration) {
      $('previewScrub').value = String(Math.min(2, masterCache.duration / 2));
    }
    $('sumInLufs').textContent = masterCache.inputLufs <= -110 ? '—' : masterCache.inputLufs.toFixed(1) + ' LUFS';
    $('sumOutLufs').textContent = masterCache.outputLufs <= -110 ? '—' : masterCache.outputLufs.toFixed(1) + ' LUFS';
    $('sumOutPeak').textContent = masterCache.outputPeakDb <= -110 ? '—' : masterCache.outputPeakDb.toFixed(1) + ' dBTP';
    const cutSec = Math.max(0, state.duration - masterCache.duration);
    $('sumOutDur').textContent = L.fmtTime(masterCache.duration, true) + (cutSec >= 0.1 ? (' (-' + cutSec.toFixed(1) + 's)') : '');
  }

  // WebCodecs codec pickers
  async function pickVideoCodec(W, H, fps, bitrate) {
    if (typeof VideoEncoder !== 'function' || typeof VideoFrame !== 'function') return null;
    for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.640033', 'avc1.42001f']) {
      try {
        const r = await VideoEncoder.isConfigSupported({ codec, width: W, height: H, bitrate, framerate: fps });
        if (r && r.supported) return codec;
      } catch {}
    }
    return null;
  }

  async function pickAudioCodec(channels, sampleRate) {
    if (typeof AudioEncoder !== 'function' || typeof AudioData !== 'function') return null;
    for (const [codec, mux, sr] of [['mp4a.40.2', 'aac', sampleRate], ['opus', 'opus', 48000]]) {
      try {
        const r = await AudioEncoder.isConfigSupported({ codec, sampleRate: sr, numberOfChannels: channels, bitrate: 160000 });
        if (r && r.supported) return { codec, mux, sampleRate: sr };
      } catch {}
    }
    return null;
  }

  async function resampleStereoIfNeeded(left, right, srcSr, dstSr) {
    if (srcSr === dstSr) return { left, right, sampleRate: srcSr };
    const dstFrames = Math.ceil((left.length / srcSr) * dstSr);
    const offline = new OfflineAudioContext(2, dstFrames, dstSr);
    const srcBuf = offline.createBuffer(2, left.length, srcSr);
    srcBuf.copyToChannel(left, 0);
    srcBuf.copyToChannel(right, 1);
    const node = offline.createBufferSource();
    node.buffer = srcBuf;
    node.connect(offline.destination);
    node.start(0);
    const rendered = await offline.startRendering();
    return {
      left: new Float32Array(rendered.getChannelData(0)),
      right: new Float32Array(rendered.getChannelData(1)),
      sampleRate: dstSr
    };
  }

  let exportSignal = null;

  async function exportMp4(opts) {
    opts = opts || {};
    rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) throw new Error('No audio to export.');

    const preset = Number(opts.resolution || state.visual.resolution || 1080);
    const W = preset >= 1080 ? 1920 : 1280;
    const H = preset >= 1080 ? 1080 : 720;
    const fps = opts.fps || (state.visual.showWaveform ? 15 : 2);
    const bitrate = preset >= 1080 ? 4_500_000 : 2_500_000;
    const total = masterCache.duration;
    const totalFrames = Math.max(1, Math.ceil(total * fps));
    const safeName = (state.title || 'Podcast').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Podcast';
    const filename = safeName + '.mp4';

    const onProgress = opts.onProgress || ((p, msg) => {
      $('exportProgWrap').hidden = false;
      $('exportProgBar').value = p;
      $('exportProgText').textContent = msg;
    });

    exportSignal = { cancelled: false };
    const vCodec = (typeof Mp4Muxer !== 'undefined') ? await pickVideoCodec(W, H, fps, bitrate) : null;
    if (!vCodec) throw new Error('WebCodecs H.264 video encoding is not supported in this browser (try Chrome or Edge).');

    const aConf = await pickAudioCodec(2, masterCache.sampleRate);
    if (!aConf) throw new Error('WebCodecs AAC/Opus audio encoding is not supported in this browser.');

    onProgress(0.03, 'Preparing normalized audio (' + masterCache.outputLufs.toFixed(1) + ' LUFS)…');
    const audioForEnc = await resampleStereoIfNeeded(masterCache.left, masterCache.right, masterCache.sampleRate, aConf.sampleRate);
    if (exportSignal.cancelled) return null;

    const target = new Mp4Muxer.ArrayBufferTarget();
    const muxer = new Mp4Muxer.Muxer({
      target,
      video: { codec: 'avc', width: W, height: H },
      audio: { codec: aConf.mux, numberOfChannels: 2, sampleRate: audioForEnc.sampleRate },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset'
    });

    let encErr = null;
    const vEnc = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: e => { encErr = e; }
    });
    vEnc.configure({ codec: vCodec, width: W, height: H, bitrate, framerate: fps });

    const aEnc = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: e => { encErr = e; }
    });
    aEnc.configure({ codec: aConf.codec, sampleRate: audioForEnc.sampleRate, numberOfChannels: 2, bitrate: 160000 });

    // 1. Encode Audio
    onProgress(0.08, 'Encoding podcast audio…');
    const sr = audioForEnc.sampleRate;
    const len = audioForEnc.left.length;
    const step = aConf.mux === 'opus' ? 960 : 1024;
    for (let off = 0; off < len; off += step) {
      if (exportSignal.cancelled || encErr) break;
      const n = Math.min(step, len - off);
      const data = new Float32Array(n * 2);
      data.set(audioForEnc.left.subarray(off, off + n), 0);
      data.set(audioForEnc.right.subarray(off, off + n), n);
      const ad = new AudioData({
        format: 'f32-planar',
        sampleRate: sr,
        numberOfFrames: n,
        numberOfChannels: 2,
        timestamp: Math.round((off * 1_000_000) / sr),
        data
      });
      aEnc.encode(ad);
      ad.close();
      if (aEnc.encodeQueueSize > 16) await new Promise(r => setTimeout(r, 4));
    }
    if (!exportSignal.cancelled && !encErr) await aEnc.flush();
    aEnc.close();

    if (exportSignal.cancelled) { try { vEnc.close(); } catch {} return null; }
    if (encErr) { try { vEnc.close(); } catch {} throw encErr; }

    // 2. Encode Video Frames
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    const frameUs = Math.round(1_000_000 / fps);
    const keyInterval = Math.max(1, Math.round(fps * 2));

    for (let f = 0; f < totalFrames; f++) {
      if (exportSignal.cancelled || encErr) break;
      const t = f / fps;
      drawExportFrame(ctx, W, H, t);
      const vf = new VideoFrame(cv, { timestamp: Math.round((f * 1_000_000) / fps), duration: frameUs });
      vEnc.encode(vf, { keyFrame: f % keyInterval === 0 });
      vf.close();
      if (vEnc.encodeQueueSize > 8) await new Promise(r => setTimeout(r, 8));
      if (f % 4 === 0 || f === totalFrames - 1) {
        onProgress(0.18 + 0.80 * ((f + 1) / totalFrames), 'Rendering video ' + L.fmtTime(t) + ' / ' + L.fmtTime(total) + '…');
        await new Promise(r => setTimeout(r, 0));
      }
    }

    if (exportSignal.cancelled) { try { vEnc.close(); } catch {} return null; }
    if (encErr) { try { vEnc.close(); } catch {} throw encErr; }

    onProgress(0.99, 'Finalizing MP4…');
    await vEnc.flush();
    vEnc.close();
    muxer.finalize();

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    if (!opts.noDownload) triggerDownload(blob, filename);
    onProgress(1, 'Done! Downloaded ' + filename);
    return { blob, filename, width: W, height: H, fps, duration: total, videoCodec: vCodec, audioCodec: aConf.codec };
  }

  function exportWav(opts) {
    opts = opts || {};
    rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) throw new Error('No audio to export.');
    const bits = Number(opts.bitDepth || state.visual.wavBitDepth || 16);
    const wavBuf = L.encodeWav(masterCache.left, masterCache.right, masterCache.sampleRate, bits);
    const blob = new Blob([wavBuf], { type: 'audio/wav' });
    const safeName = (state.title || 'Podcast').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Podcast';
    const filename = safeName + '.wav';
    if (!opts.noDownload) triggerDownload(blob, filename);
    toast('Downloaded ' + filename + ' (' + bits + '-bit ' + (masterCache.sampleRate / 1000) + ' kHz, ' + masterCache.outputLufs.toFixed(1) + ' LUFS)');
    return { blob, filename, bitDepth: bits, sampleRate: masterCache.sampleRate, duration: masterCache.duration };
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // =========================================================================
  // Project Save / Load (.podcast.json)
  // =========================================================================
  function saveProject() {
    const json = L.serializeProject(state);
    const safeName = (state.title || 'Podcast').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Podcast';
    triggerDownload(new Blob([json], { type: 'application/json' }), safeName + '.podcast.json');
    toast('Saved ' + safeName + '.podcast.json');
  }

  function applyLoadedProject(proj) {
    state.title = proj.title;
    state.subtitle = proj.subtitle;
    $('titleInput').value = state.title;
    $('exportTitleInput').value = state.title;
    $('exportSubtitleInput').value = state.subtitle;
    state.cuts = L.normalizeCuts(proj.cuts, state.duration);
    state.mastering = Object.assign({}, state.mastering, proj.mastering);
    state.visual = Object.assign({}, state.visual, proj.visual);

    for (const saved of proj.tracks) {
      const trk = state.tracks.find(t => t.id === saved.id) || state.tracks.find(t => t.name === saved.name);
      if (trk) {
        trk.name = saved.name;
        trk.muted = saved.muted;
        trk.solo = saved.solo;
        trk.hidden = saved.hidden;
        trk.gainDb = saved.gainDb;
        trk.autoLevel = saved.autoLevel;
        trk.regions = saved.regions || [];
      }
    }
    syncMasteringControls();
    syncVisualControls();
    rebuildMasterCache(true);
    if (state.step === 'edit') renderTimeline();
    if (state.step === 'export') { updateExportSummary(); renderExportPreview(); }
  }

  function syncMasteringControls() {
    $('targetLufsSel').value = String(state.mastering.targetLufs);
    $('hpfChk').checked = !!state.mastering.highPass80;
    $('levelerChk').checked = !!state.mastering.speechLeveler;
    $('normChk').checked = !!state.mastering.normalize;
  }

  function syncVisualControls() {
    for (const sw of document.querySelectorAll('#bgPresets .swatch')) {
      sw.classList.toggle('on', sw.dataset.preset === state.visual.bgPreset);
    }
    $('bgFitSel').value = state.visual.bgFit;
    $('logoPosSel').value = state.visual.logoPos;
    $('logoSizeSlider').value = String(state.visual.logoSize);
    $('logoSizeVal').textContent = state.visual.logoSize + '%';
    $('logoOpacitySlider').value = String(state.visual.logoOpacity);
    $('logoOpacityVal').textContent = state.visual.logoOpacity + '%';
    $('showTextChk').checked = !!state.visual.showText;
    $('showWaveChk').checked = !!state.visual.showWaveform;
    $('mp4ResSel').value = String(state.visual.resolution);
  }

  // =========================================================================
  // Event Wiring
  // =========================================================================
  function loadImageFile(file, cb) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => cb(img);
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  function init() {
    // Top bar & stepper
    $('titleInput').oninput = e => {
      state.title = e.target.value;
      $('exportTitleInput').value = state.title;
      if (state.step === 'export') renderExportPreview();
    };
    $('exportTitleInput').oninput = e => {
      state.title = e.target.value;
      $('titleInput').value = state.title;
      renderExportPreview();
    };
    $('exportSubtitleInput').oninput = e => {
      state.subtitle = e.target.value;
      renderExportPreview();
    };

    for (const btn of document.querySelectorAll('.step-btn')) {
      btn.onclick = () => setStep(btn.dataset.step);
    }
    $('goToEditBtn').onclick = () => setStep('edit');
    $('goToExportBtn').onclick = () => setStep('export');

    // Save / Load Project
    $('saveProjBtn').onclick = saveProject;
    $('loadProjBtn').onclick = () => $('loadProjInput').click();
    $('loadProjInput').onchange = async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const proj = L.deserializeProject(await f.text());
        if (state.tracks.length > 0) {
          pushUndo();
          applyLoadedProject(proj);
          toast('Loaded project settings & edits from ' + f.name);
        } else {
          pendingProjectSettings = proj;
          toast('Project queued — now import the audio file(s) to apply your edits');
        }
      } catch (err) {
        toast('Could not load project: ' + err.message);
      }
    };

    // Help modal
    $('helpBtn').onclick = () => { $('helpModal').hidden = false; };
    $('helpCloseBtn').onclick = () => { $('helpModal').hidden = true; };
    $('helpModal').onclick = e => { if (e.target === $('helpModal')) $('helpModal').hidden = true; };

    // Step 1: Import drop zone & buttons
    const dz = $('dropZone');
    dz.onclick = () => $('audioFileInput').click();
    dz.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('audioFileInput').click(); } };
    dz.ondragover = e => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = e => { e.preventDefault(); dz.classList.remove('dragover'); handleFiles(e.dataTransfer.files); };
    $('chooseFilesBtn').onclick = () => $('audioFileInput').click();
    $('audioFileInput').onchange = e => { handleFiles(e.target.files); e.target.value = ''; };
    $('loadDemoBtn').onclick = loadDemoEpisode;

    // Step 2: Transport & Edit tools
    $('playBtn').onclick = togglePlay;
    $('skipBackBtn').onclick = () => seekByOutputDelta(-5);
    $('skipFwdBtn').onclick = () => seekByOutputDelta(5);
    $('cutBtn').onclick = performRippleCut;
    $('splitBtn').onclick = performSplitMarker;
    $('muteRegBtn').onclick = performTrackMuteRegion;
    $('clearSelBtn').onclick = clearSelection;
    $('undoBtn').onclick = undo;
    $('redoBtn').onclick = redo;

    $('mixModeMulti').onclick = () => {
      state.mixMode = 'multi';
      $('mixModeMulti').classList.add('on');
      $('mixModeMain').classList.remove('on');
      rebuildMasterCache(true);
    };
    $('mixModeMain').onclick = () => {
      state.mixMode = 'main';
      $('mixModeMain').classList.add('on');
      $('mixModeMulti').classList.remove('on');
      rebuildMasterCache(true);
    };

    $('showUnusedChk').onchange = e => {
      state.showUnused = e.target.checked;
      renderTimeline();
    };

    $('zoomSlider').oninput = e => {
      state.zoom = Number(e.target.value) || 1;
      renderTimeline();
    };

    $('timelineWrap').addEventListener('wheel', e => {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 1 : -1;
        state.zoom = L.clamp(state.zoom + delta * 1, 1, 20);
        $('zoomSlider').value = String(state.zoom);
        renderTimeline();
      }
    }, { passive: false });

    // Ruler interactions & scroll sync
    $('rulerScroll').onscroll = () => syncHorizontalScroll($('rulerScroll').scrollLeft);
    attachWaveInteractions($('rulerCanvas'), null);

    // Loudness controls
    $('targetLufsSel').onchange = e => { pushUndo(); state.mastering.targetLufs = Number(e.target.value); rebuildMasterCache(true); };
    $('hpfChk').onchange = e => { pushUndo(); state.mastering.highPass80 = e.target.checked; rebuildMasterCache(true); };
    $('levelerChk').onchange = e => { pushUndo(); state.mastering.speechLeveler = e.target.checked; rebuildMasterCache(true); };
    $('normChk').onchange = e => { pushUndo(); state.mastering.normalize = e.target.checked; rebuildMasterCache(true); };

    // Step 3: Visual card controls
    for (const sw of document.querySelectorAll('#bgPresets .swatch')) {
      sw.onclick = () => {
        state.visual.bgPreset = sw.dataset.preset;
        for (const b of document.querySelectorAll('#bgPresets .swatch')) b.classList.toggle('on', b === sw);
        renderExportPreview();
      };
    }
    $('bgUploadBtn').onclick = () => $('bgFileInput').click();
    $('bgFileInput').onchange = e => {
      loadImageFile(e.target.files[0], img => {
        state.visual.bgImage = img;
        $('bgClearBtn').hidden = false;
        renderExportPreview();
      });
      e.target.value = '';
    };
    $('bgClearBtn').onclick = () => { state.visual.bgImage = null; $('bgClearBtn').hidden = true; renderExportPreview(); };
    $('bgFitSel').onchange = e => { state.visual.bgFit = e.target.value; renderExportPreview(); };

    $('logoUploadBtn').onclick = () => $('logoFileInput').click();
    $('logoFileInput').onchange = e => {
      loadImageFile(e.target.files[0], img => {
        state.visual.logoImage = img;
        $('logoClearBtn').hidden = false;
        renderExportPreview();
      });
      e.target.value = '';
    };
    $('logoClearBtn').onclick = () => { state.visual.logoImage = null; $('logoClearBtn').hidden = true; renderExportPreview(); };
    $('logoPosSel').onchange = e => { state.visual.logoPos = e.target.value; renderExportPreview(); };
    $('logoSizeSlider').oninput = e => { state.visual.logoSize = Number(e.target.value); $('logoSizeVal').textContent = state.visual.logoSize + '%'; renderExportPreview(); };
    $('logoOpacitySlider').oninput = e => { state.visual.logoOpacity = Number(e.target.value); $('logoOpacityVal').textContent = state.visual.logoOpacity + '%'; renderExportPreview(); };

    $('showTextChk').onchange = e => { state.visual.showText = e.target.checked; renderExportPreview(); };
    $('showWaveChk').onchange = e => { state.visual.showWaveform = e.target.checked; renderExportPreview(); };
    $('previewScrub').oninput = renderExportPreview;
    $('mp4ResSel').onchange = e => { state.visual.resolution = Number(e.target.value); };
    $('wavBitSel').onchange = e => { state.visual.wavBitDepth = Number(e.target.value); };

    // Export Buttons
    $('exportMp4Btn').onclick = async () => {
      $('exportMp4Btn').disabled = true;
      $('exportWavBtn').disabled = true;
      try {
        const res = await exportMp4();
        if (res) toast('Exported ' + res.filename + ' (' + res.width + '×' + res.height + ')');
      } catch (err) {
        console.error(err);
        toast('MP4 export failed: ' + err.message);
      } finally {
        $('exportMp4Btn').disabled = false;
        $('exportWavBtn').disabled = false;
      }
    };
    $('exportCancelBtn').onclick = () => {
      if (exportSignal) {
        exportSignal.cancelled = true;
        $('exportProgText').textContent = 'Cancelling…';
      }
    };
    $('exportWavBtn').onclick = () => {
      try { exportWav(); } catch (err) { toast('WAV export failed: ' + err.message); }
    };

    // Keyboard shortcuts
    window.addEventListener('keydown', e => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault(); redo(); return;
      }
      if (state.step !== 'edit') return;

      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'k' || e.key === 'K') { e.preventDefault(); stopPlayback(); }
      else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); startPlayback(state.playing ? Math.min(2, state.playbackRate + 0.5) : 1); }
      else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); seekByOutputDelta(-3); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); seekByOutputDelta(-5); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); seekByOutputDelta(5); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); performRippleCut(); }
      else if (e.key === 'm' || e.key === 'M') { e.preventDefault(); performTrackMuteRegion(); }
      else if (e.key === 'b' || e.key === 'B') { e.preventDefault(); performSplitMarker(); }
      else if (e.key === 'Escape') { e.preventDefault(); clearSelection(); }
    });

    window.addEventListener('resize', () => {
      if (state.step === 'edit' && state.tracks.length > 0) renderTimeline();
    });

    // Register Service Worker
    if ('serviceWorker' in navigator && /^https?:/.test(location.protocol)) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }

    // Expose clean test / automation API
    window.__podcastStudio = {
      getState: () => ({
        step: state.step,
        title: state.title,
        duration: state.duration,
        sampleRate: state.sampleRate,
        sourceInfo: state.sourceInfo,
        tracks: state.tracks.map(t => ({
          id: t.id, name: t.name, muted: t.muted, solo: t.solo, hidden: t.hidden,
          isSilent: t.isSilent, isMainMix: t.isMainMix, gainDb: t.gainDb, autoLevel: t.autoLevel,
          regions: t.regions
        })),
        cuts: state.cuts,
        activeTrackId: state.activeTrackId,
        selection: state.selection,
        mastering: state.mastering,
        masterMetrics: masterCache ? {
          duration: masterCache.duration,
          inputLufs: masterCache.inputLufs,
          outputLufs: masterCache.outputLufs,
          inputPeakDb: masterCache.inputPeakDb,
          outputPeakDb: masterCache.outputPeakDb
        } : null
      }),
      setSelection: (start, end, trackId) => {
        state.selection = { start, end, trackId: trackId || state.activeTrackId };
        if (trackId) state.activeTrackId = trackId;
        updateSelectionButtons();
        drawAllPlayheads();
      },
      exportMp4,
      exportWav
    };
  }

  init();
})();
