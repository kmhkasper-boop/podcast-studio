/* Podcast Studio v5.1 — Multi-take shoots, Clean Limiter, Multicam Sync, Live 1-5 Switching & Multicam MP4 Export */
(function () {
  'use strict';

  const L = window.PodcastLib;
  const T = window.PodcastTakes;
  const LM = window.PodcastLiveMix;
  const MX = window.PodcastMxf;
  const G = window.PodcastGrade;
  const PG = window.PodcastGraphics;
  const TP = window.TranscriptPdf;
  const TV = window.PodcastTimelineV6;
  const V = window.PodcastV62;
  const $ = id => document.getElementById(id);
  const STUDIO_STEPS = new Set(['sync', 'cut', 'grade', 'words']);
  function isStudioStep(s) { return STUDIO_STEPS.has(s == null ? state.step : s); }

  // =========================================================================
  // Application State
  // =========================================================================
  const state = {
    step: 'import',
    title: 'Untitled Episode',
    subtitle: '',
    sampleRate: 48000,
    duration: 0,
    sourceInfo: null,
    tracks: [],
    buffers: {},
    peaksCache: {},
    cuts: [],          // audio ripple cuts: { id, start, end } in source seconds
    splitPoints: [],
    activeTrackId: null,
    selection: null,
    showUnused: false,
    mixMode: 'multi',
    zoom: 1,
    pps: null,
    scroll: 0,
    followMode: 'page',
    followPaused: false,
    tcFormat: 'mm:ss',
    prevView: null,
    viewHistory: [],
    selectedCamId: null,
    gradeFocusCamId: null,
    focusMode: false,
    peakPyramids: {},
    layouts: {},
    viewAll: false,
    viewAllRange: null,
    playheadSrc: 0,
    playing: false,
    playbackRate: 1,
    speed: 1,            // v5.0 transport speed picked by the user (0.5 / 1 / 1.25 / 1.5 / 2)
    mastering: {
      masterMode: 'lufs',    // v6.3 default: YouTube -14 LUFS into the Clean Limiter ('limiter' | 'peak' | 'lufs')
      makeupDb: 0,
      truePeakCeilingDb: -1.0,
      highPass80: true,
      targetLufs: -14
    },
    // Phase 2: Multicam state
    cameras: [],       // { id, name, filename, url, videoEl, thumbUrl, width, height, duration, offsetSec, fit, color, syncConfidence, scratchAudio, scratchSr }
    cameraCuts: [],    // { id, start, camId } in source seconds
    micToCam: {},      // trackId -> camId
    autoSwitch: {
      wideCamId: '',
      minHoldSec: 2.5,
      thresholdDb: -42,
      overlapSec: 1.0,
      maxHoldSec: 0       // v6.2: optional — force a switch after this many seconds on one camera (0 = off)
    },
    takeTrimIn: 0,        // v6.2 take In point (source s)
    takeTrimOut: null,    // v6.2 take Out point (source s, null = end)
    speakerPhotos: [],    // v6.2 audio-only: { id, name, trackId ('' = Wide / Fallback), dataUrl }
    photoCuts: [],        // v6.2 { start, photoId } in source seconds
    photoAuto: true,
    mediaInserts: [],     // v6.2 B1 picture / video inserts in SOURCE seconds
    selectedInsertId: null,
    missingMedia: [],
    exportMode: 'card', // 'multicam' | 'card'
    helper: { url: 'http://127.0.0.1:8789', connected: false, info: null },
    transcript: { language: 'nl', words: [] },
    trSelection: null,
    captions: { style: 'studio', burnIn: true },
    captionCuesCache: [],
    diarization: { speakers: [], turns: [] },
    speakerToCam: {},
    activePresetName: '',
    sourceChannelCount: 2,
    workspaceMode: 'all', // 'all' | 'audio' | 'multicam'
    takes: [],            // v4.4 multi-take shoot: { id, label, files, cams, camSync, saved, ... }
    activeTakeId: null,
    shootMode: 'auto',    // 'auto' | 'folder' | 'time' | 'single'
    shoot: null,
    lastShoot: null,
    showSyncWave: false,
    selectedClip: null, // { kind: 'audio'|'video', id, trackId }
    tlTool: 'select',    // v6.1 timeline cursor tool: 'select' (V) | 'razor' (C)
    trackHeight: 112,    // v6.1 taller default audio tracks (48..180 px)
    graphics: [],        // v5.0 G1 lane items (lower thirds, text, logo, QR) — times in OUTPUT seconds
    selectedGfxId: null,
    grading: { refCamId: 'cinematic' },
    gradeBySlot: {},     // camera slot id -> grade, so a camera keeps its look across takes
    heightTouched: false,
    customCues: null, // editable C1 caption cues array
    selectedCueIdx: -1,
    visual: {
      bgPreset: 'midnight',
      bgFit: 'cover',
      bgImage: null,
      logoImage: null,
      logoPos: 'top-right',
      logoSize: 16,
      logoOpacity: 95,
      showText: false,
      showWaveform: true,
      resolution: 1080,
      multicamFps: 24,
      wavBitDepth: 16
    }
  };

  let masterCache = null;
  let audioCtx = null;
  let activeSource = null;
  let liveEngine = null;       // v4.5 live per-track Web Audio graph (gain/mute/solo/master react instantly while playing)
  let liveStems = null;        // cached per-track stems for the live graph
  const bufVersions = new WeakMap();
  let bufVerN = 0;
  let playStartCtxTime = 0;
  let playStartOutTime = 0;
  let rafId = null;
  let pendingProjectSettings = null;
  let pendingCameraSettings = null;
  let pendingTakesProject = null;
  let takeSwitching = false;
  let renderDebounceTimer = null;
  let syncCheckSources = [];
  const deletedBuffersCache = {};
  const deletedPeaksCache = {};
  const deletedCamerasCache = {};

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
    toastTimer = setTimeout(() => { el.hidden = true; }, 3400);
  }

  // =========================================================================
  // Undo / Redo
  // =========================================================================
  function snapshotState() {
    return JSON.stringify({
      cuts: state.cuts,
      splitPoints: state.splitPoints,
      tracks: state.tracks.map(t => ({
        id: t.id, name: t.name, muted: !!t.muted, solo: !!t.solo, hidden: !!t.hidden,
        gainDb: Number(t.gainDb) || 0, autoLevel: !!t.autoLevel, color: t.color,
        sourceFile: t.sourceFile, sourceChannel1Based: t.sourceChannel1Based,
        channels: t.channels, channelCount: t.channelCount, sourceTotalChannels: t.sourceTotalChannels,
        collapsedDualMono: t.collapsedDualMono, isMainMix: t.isMainMix, isSilent: t.isSilent,
        rmsDb: t.rmsDb, peakDb: t.peakDb, isCustom: t.isCustom,
        isExtra: !!t.isExtra, offsetSec: Number(t.offsetSec) || 0, sourceSize: t.sourceSize || 0, relativePath: t.relativePath || '', sourceDuration: t.sourceDuration || 0,
        regions: t.regions || [],
        clips: Array.isArray(t.clips) ? t.clips : null
      })),
      mastering: state.mastering,
      mixMode: state.mixMode,
      cameraCuts: state.cameraCuts,
      cameras: state.cameras.map(c => ({
        id: c.id, name: c.name, filename: c.filename, offsetSec: Number(c.offsetSec) || 0,
        trimIn: Number(c.trimIn) || 0, trimOut: Number(c.trimOut) || 0,
        fadeIn: Number(c.fadeIn) || 0, fadeOut: Number(c.fadeOut) || 0,
        hidden: !!c.hidden, showWave: !!c.showWave, fit: c.fit || 'cover',
        color: c.color, syncConfidence: c.syncConfidence, hasAudio: c.hasAudio !== false, syncMethod: c.syncMethod || null, width: c.width, height: c.height, duration: c.duration,
        grade: c.grade ? JSON.parse(JSON.stringify(c.grade)) : null, detected: c.detected || null
      })),
      transcript: state.transcript,
      captions: state.captions,
      customCues: Array.isArray(state.customCues) ? state.customCues : null,
      selectedCueIdx: state.selectedCueIdx,
      showSyncWave: !!state.showSyncWave,
      graphics: state.graphics,
      grading: state.grading,
      v62: v62SnapshotPart()
    });
  }

  function applySnapshot(snapStr) {
    const s = JSON.parse(snapStr);
    state.cuts = s.cuts || [];
    state.splitPoints = s.splitPoints || [];
    state.mastering = Object.assign({}, state.mastering, s.mastering || {});
    state.mixMode = s.mixMode || 'multi';
    state.cameraCuts = s.cameraCuts || [];
    if (s.transcript) state.transcript = s.transcript;
    if (s.captions) { state.captions = Object.assign({}, state.captions, s.captions); syncCaptionControls(); }
    state.customCues = Array.isArray(s.customCues) ? s.customCues : null;
    state.selectedCueIdx = typeof s.selectedCueIdx === 'number' ? s.selectedCueIdx : -1;
    if (typeof s.showSyncWave === 'boolean') {
      state.showSyncWave = s.showSyncWave;
      if ($('syncWaveToggleBtn')) $('syncWaveToggleBtn').classList.toggle('on', state.showSyncWave);
    }
    if (Array.isArray(s.graphics)) { state.graphics = PG.sanitizeItems(s.graphics); ensureGfxImages(); }
    if (s.grading) state.grading = Object.assign({}, state.grading, s.grading);

    // Restore tracks list (including clip splits/trims/fades and added/removed tracks)
    if (Array.isArray(s.tracks)) {
      const existingById = Object.fromEntries(state.tracks.map(t => [t.id, t]));
      for (const cur of state.tracks) {
        if (state.buffers[cur.id]) deletedBuffersCache[cur.id] = state.buffers[cur.id];
        if (state.peaksCache[cur.id]) deletedPeaksCache[cur.id] = state.peaksCache[cur.id];
      }
      const nextTracks = [];
      for (const saved of s.tracks) {
        const trk = existingById[saved.id] ? Object.assign(existingById[saved.id], saved) : Object.assign({}, saved);
        trk.regions = saved.regions || [];
        trk.clips = Array.isArray(saved.clips) ? saved.clips : undefined;
        if (!state.buffers[trk.id] && deletedBuffersCache[trk.id]) state.buffers[trk.id] = deletedBuffersCache[trk.id];
        if (!state.peaksCache[trk.id] && deletedPeaksCache[trk.id]) state.peaksCache[trk.id] = deletedPeaksCache[trk.id];
        nextTracks.push(trk);
      }
      state.tracks = nextTracks;
    }

    // Restore cameras list (including offsetSec, trimIn/Out, fadeIn/Out, hidden, and added/removed video tracks)
    const camSnap = Array.isArray(s.cameras) ? s.cameras : (s.cameraOffsets || []);
    if (camSnap.length > 0 || (Array.isArray(s.cameras) && state.cameras.length > 0)) {
      const liveCamById = Object.fromEntries(state.cameras.map(c => [c.id, c]));
      for (const cur of state.cameras) deletedCamerasCache[cur.id] = cur;
      const nextCams = [];
      for (const co of camSnap) {
        const cam = liveCamById[co.id] || deletedCamerasCache[co.id];
        if (cam) {
          cam.offsetSec = Number(co.offsetSec) || 0;
          cam.name = co.name || cam.name;
          cam.fit = co.fit || cam.fit;
          if ('trimIn' in co) cam.trimIn = Number(co.trimIn) || 0;
          if ('trimOut' in co) cam.trimOut = Number(co.trimOut) || 0;
          if ('fadeIn' in co) cam.fadeIn = Number(co.fadeIn) || 0;
          if ('fadeOut' in co) cam.fadeOut = Number(co.fadeOut) || 0;
          if ('hidden' in co) cam.hidden = !!co.hidden;
          if ('showWave' in co) cam.showWave = !!co.showWave;
          if ('syncConfidence' in co) cam.syncConfidence = co.syncConfidence;
          if ('hasAudio' in co) cam.hasAudio = co.hasAudio !== false;
          if ('syncMethod' in co) cam.syncMethod = co.syncMethod || null;
          if ('grade' in co) { cam.grade = co.grade ? G.clampGrade(co.grade) : undefined; if (cam.grade) state.gradeBySlot[cam.id] = JSON.parse(JSON.stringify(cam.grade)); }
          if (co.detected) cam.detected = co.detected;
          if (co.srcTc && !cam.srcTcProbed) cam.srcTc = co.srcTc;
          if (co.srcRate && !cam.srcTcProbed) cam.srcRate = co.srcRate;
          nextCams.push(cam);
        }
      }
      if (Array.isArray(s.cameras)) state.cameras = nextCams;
      updateMulticamVisibility();
      renderCameraImportCards();
    }

    v62ApplySnapshot(s.v62);
    syncMasteringControls();
    updateUndoButtons();
    rebuildMasterCache(true);
    refreshCaptionCues();
    renderTimeline();
    renderTranscriptPanel();
    if (state.cameras.length > 0) { renderMultiviewTiles(); updateMulticamMonitors(true); }
    if (state.selectedGfxId && !state.graphics.some(g => g.id === state.selectedGfxId)) state.selectedGfxId = null;
    renderGfxAll();
    if (state.workspaceMode === 'grade') renderGradePanel();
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
  // Navigation (v6.0 Six-Step Workflow Rail + Swappable Studio Shell)
  // =========================================================================
  const STEP_ORDER = ['import', 'sync', 'cut', 'grade', 'words', 'export'];
  const STEP_META = {
    import: { guide: '1 · Import — drop shoot folders, audio tracks, and cameras', next: 'sync', nextLabel: 'Next: Sync & Audio →' },
    sync:   { guide: '2 · Sync & Audio — align cameras, balance mics, and verify Clean Limiter', next: 'cut', nextLabel: 'Next: Cut →' },
    cut:    { guide: '3 · Cut — switch camera angles (1–5) and trim the timeline', next: 'grade', nextLabel: 'Next: Grade →' },
    grade:  { guide: '4 · Grade — auto-detect profiles and match colours across cameras', next: 'words', nextLabel: 'Next: Words & Graphics →' },
    words:  { guide: '5 · Words & Graphics — transcribe with Whisper, edit captions & G1 overlays', next: 'export', nextLabel: 'Next: Export →' },
    export: { guide: '6 · Export — render 4K/1080p MP4, Resolve XML/OTIO, WAV master & Transcript PDF', next: null, nextLabel: '' },
  };

  function getStepLayout(stepId) {
    if (!state.layouts[stepId]) state.layouts[stepId] = TV.loadStepLayout(stepId);
    return state.layouts[stepId];
  }

  function applyStudioLayout(stepId) {
    if (!isStudioStep(stepId)) return;
    const lay = getStepLayout(stepId);
    const grid = $('studioGrid');
    const slotA = $('slotA'), slotB = $('slotB'), slotC = $('slotC'), slotD = $('slotD');
    const splitV = $('splitV'), splitH = $('splitH');
    const pool = $('panelPool');
    const tabB = $('tabSlotB'), tabD = $('tabSlotD');
    const gradeMm = $('gradeMinimapDock');
    if (!grid || !slotA || !pool) return;

    // Return all studio panels to pool before mounting into active slots
    for (const p of document.querySelectorAll('.studio-panel')) {
      if (p.parentElement !== pool) pool.appendChild(p);
    }

    const panelByName = {
      monitor: $('panelMonitor'),
      multiview: $('panelMultiview'),
      mixer: $('panelMixer'),
      grade: $('panelGrade'),
      words: $('panelWords'),
      inspector: $('panelInspector'),
      timeline: $('panelTimeline'),
    };

    const mount = (slotEl, panelId) => {
      if (!slotEl) return;
      const p = panelId ? panelByName[panelId] : null;
      if (p) slotEl.appendChild(p);
    };

    mount(slotA, lay.slots.A);
    mount(slotB, lay.slots.B);
    mount(slotC, lay.slots.C);
    mount(slotD, lay.slots.D);

    const hasA = !!lay.slots.A && !(lay.collapsed && lay.collapsed.A);
    const hasB = !!lay.slots.B && !(lay.collapsed && lay.collapsed.B);
    const hasC = !!lay.slots.C;
    const hasD = !!lay.slots.D && !(lay.collapsed && lay.collapsed.D);

    slotA.hidden = !hasA;
    slotB.hidden = !hasB;
    splitV.hidden = !(hasA && hasB);
    slotD.hidden = !hasD;
    slotC.hidden = !hasC;
    splitH.hidden = !hasC;

    if (tabB) {
      const bCollapsed = !!lay.slots.B && !hasB;
      tabB.hidden = !bCollapsed;
      if (bCollapsed && TV.PANEL_META[lay.slots.B]) tabB.textContent = TV.PANEL_META[lay.slots.B].label;
    }
    if (tabD) {
      const dCollapsed = !!lay.slots.D && !hasD;
      tabD.hidden = !dCollapsed;
      if (dCollapsed && TV.PANEL_META[lay.slots.D]) tabD.textContent = TV.PANEL_META[lay.slots.D].label;
    }

    grid.classList.toggle('no-timeline', !hasC);
    grid.classList.toggle('focus-mode', !!state.focusMode && hasC);
    if (gradeMm) gradeMm.hidden = stepId !== 'grade' || hasC;

    // Apply splitter ratios
    const topRow = $('studioTopRow');
    if (topRow) {
      topRow.style.flex = hasC ? ('0 0 ' + Math.round((lay.splitTop || 0.46) * 100) + '%') : '1 1 auto';
    }
    if (hasA && hasB) {
      slotA.style.flex = '0 0 ' + Math.round((lay.splitLeft || 0.54) * 100) + '%';
      slotB.style.flex = '1 1 0';
    } else if (hasA) {
      slotA.style.flex = '1 1 auto';
    } else if (hasB) {
      slotB.style.flex = '1 1 auto';
    }

    if ($('layoutPresetSel')) $('layoutPresetSel').value = lay.preset || 'guided';
    if ($('focusModeBtn')) {
      $('focusModeBtn').classList.toggle('on', !!state.focusMode);
      $('focusModeBtn').setAttribute('aria-pressed', state.focusMode ? 'true' : 'false');
    }

    // Audio-only monitor hint
    if ($('multicamPanel')) $('multicamPanel').hidden = state.cameras.length === 0 && !hasAudioOnlyVisuals();
    if ($('audioOnlyMonitorHint')) $('audioOnlyMonitorHint').hidden = state.cameras.length > 0 || hasAudioOnlyVisuals();

    // Ensure inner panels are unhidden when their slot is mounted
    if (lay.slots.A === 'grade' || lay.slots.B === 'grade') {
      if ($('gradePanel')) $('gradePanel').hidden = false;
      renderGradePanel();
      ensureDetections();
    }
    if (lay.slots.A === 'words' || lay.slots.B === 'words') {
      if ($('transcriptPanel')) $('transcriptPanel').hidden = false;
      renderTranscriptPanel();
    }
    if (lay.slots.A === 'mixer' || lay.slots.B === 'mixer') {
      renderMixerStrips();
    }
    renderInspector();
  }

  function updateWorkflowDotsAndStepBar() {
    const hasAudio = state.tracks.length > 0;
    const camCount = state.cameras.length;
    const syncedCams = state.cameras.filter(c => c.syncConfidence && c.syncConfidence !== 'Unsynced').length;
    const hasWords = state.transcript && state.transcript.words && state.transcript.words.length > 0;
    const hasCuts = state.cuts.length > 0 || state.cameraCuts.length > 1;
    const hasGraded = state.cameras.some(c => c.grade && Object.entries(c.grade).some(([k, v]) => k !== 'profile' && typeof v === 'number' && Math.abs(v) > 1e-4));

    const dotState = {
      import: hasAudio ? 'green' : 'amber',
      sync: !hasAudio ? '' : (camCount === 0 || syncedCams === camCount ? 'green' : 'amber'),
      cut: !hasAudio ? '' : (hasCuts ? 'green' : ''),
      grade: !hasAudio ? '' : (hasGraded ? 'green' : ''),
      words: !hasAudio ? '' : (hasWords || state.graphics.length > 0 ? 'green' : ''),
      export: '',
    };
    for (const dot of document.querySelectorAll('.step-dot[data-dot]')) {
      const st = dotState[dot.dataset.dot] || '';
      dot.classList.remove('amber', 'green');
      if (st) dot.classList.add(st);
    }

    const bar = $('stepBar');
    if (!bar) return;
    const showBar = state.step !== 'import' && hasAudio;
    bar.hidden = !showBar;
    if (!showBar) return;

    const meta = STEP_META[state.step] || STEP_META.cut;
    if ($('stepGuideText')) $('stepGuideText').textContent = meta.guide;

    // Checklist chips
    const chk = $('stepChecklist');
    if (chk) {
      chk.innerHTML = '';
      const addChip = (txt, cls) => {
        const s = document.createElement('span');
        s.className = 'chk-chip' + (cls ? ' ' + cls : '');
        s.textContent = txt;
        chk.appendChild(s);
      };
      if (state.step === 'sync') {
        if (camCount > 0) addChip('Cams synced ' + syncedCams + '/' + camCount + (syncedCams === camCount ? ' ✓' : ''), syncedCams === camCount ? 'ok' : 'warn');
        addChip('Limiter ' + (state.mastering.truePeakCeilingDb || -1.0).toFixed(1) + ' dBTP ✓', 'ok');
      } else if (state.step === 'cut') {
        if (camCount > 0) addChip(camCount + ' angles · ' + Math.max(1, state.cameraCuts.length) + ' switches', 'ok');
        addChip(state.cuts.length + ' ripple cuts', state.cuts.length ? 'ok' : '');
      } else if (state.step === 'grade') {
        addChip(camCount > 0 ? (camCount + ' cameras ready') : 'Add cameras to grade', camCount > 0 ? 'ok' : 'warn');
      } else if (state.step === 'words') {
        addChip(hasWords ? (state.transcript.words.length + ' words ✓') : 'Not transcribed yet', hasWords ? 'ok' : 'warn');
        addChip(state.graphics.length + ' graphics', state.graphics.length ? 'ok' : '');
      }
    }

    // Live camera quick switcher in Step 3: Cut
    const camBtns = $('stepCamQuickBtns');
    if (camBtns) {
      const showCamBtns = state.step === 'cut' && camCount > 0;
      camBtns.hidden = !showCamBtns;
      if (showCamBtns) {
        camBtns.innerHTML = '';
        const activeCamId = L.getCameraAtTime(state.cameraCuts, state.playheadSrc, state.cameras[0].id);
        state.cameras.forEach((c, idx) => {
          const b = document.createElement('button');
          b.textContent = String(idx + 1) + ' ' + c.name;
          if (c.id === activeCamId) b.classList.add('live');
          b.title = 'Switch to ' + c.name + ' (key ' + (idx + 1) + ')';
          b.onclick = () => recordCameraSwitch(c.id);
          camBtns.appendChild(b);
        });
      }
    }

    // One Primary amber CTA per step (spec §3.2 & §5.1)
    const pBtn = $('stepPrimaryBtn');
    if (pBtn) {
      pBtn.hidden = false;
      pBtn.disabled = false;
      if (state.step === 'sync') {
        if (camCount > 0 && syncedCams < camCount) {
          pBtn.textContent = 'Auto-Sync All';
          pBtn.onclick = syncAllCameras;
        } else {
          pBtn.textContent = 'Auto-Level Mics';
          pBtn.onclick = autoLevelMics;
        }
      } else if (state.step === 'cut') {
        pBtn.textContent = camCount > 0 ? 'Auto-Switch' : 'Play Preview';
        pBtn.onclick = () => {
          if (camCount > 0) { const p = $('autoSwitchPanel'); if (p) p.hidden = !p.hidden; }
          else togglePlay();
        };
      } else if (state.step === 'grade') {
        // v6.0.1: the single Auto-Match CTA lives inside the Grade panel (#gradeAutoAllBtn) — no duplicate here.
        pBtn.hidden = true;
        pBtn.onclick = null;
        if ($('gradeAutoAllBtn')) $('gradeAutoAllBtn').disabled = camCount < 1;
      } else if (state.step === 'words') {
        pBtn.textContent = hasWords ? 'Transcript PDF' : 'Transcribe (Whisper)';
        pBtn.onclick = () => { if (hasWords) exportTranscriptPdf(); else transcribeAuto(); };
      } else if (state.step === 'export') {
        pBtn.textContent = 'Export MP4';
        pBtn.onclick = () => { if ($('exportMp4Btn')) $('exportMp4Btn').click(); };
      }
    }

    const nBtn = $('stepNextBtn');
    if (nBtn) {
      if (meta.next) {
        nBtn.hidden = false;
        nBtn.textContent = meta.nextLabel;
        nBtn.onclick = () => setStep(meta.next);
      } else {
        nBtn.hidden = true;
      }
    }
  }

  // v6.1: Classic vertical channel-strip mixing console + live per-track activity meters
  const _mxPeakHold = {};
  const _mxMeterEls = {};
  const MX_FADER_MIN = -36; // -36 dB acts as -inf bottom
  const MX_FADER_MAX = 12;

  function dbToFaderPct(db) {
    const v = Number(db) || 0;
    if (v <= MX_FADER_MIN) return 0;
    if (v >= MX_FADER_MAX) return 100;
    return ((v - MX_FADER_MIN) / (MX_FADER_MAX - MX_FADER_MIN)) * 100;
  }
  function faderPctToDb(pct) {
    const p = L.clamp(pct, 0, 100) / 100;
    const raw = MX_FADER_MIN + p * (MX_FADER_MAX - MX_FADER_MIN);
    return Math.round(raw * 2) / 2; // 0.5 dB steps
  }
  function fmtMixerDb(db) {
    const v = Number(db) || 0;
    if (v <= MX_FADER_MIN + 0.01) return '-∞';
    return (v >= 0 ? '+' : '') + v.toFixed(1) + ' dB';
  }
  function dbToMeterPct(db) {
    if (!isFinite(db) || db <= -60) return 0;
    if (db >= 0) return 100;
    return L.clamp(((db + 60) / 60) * 100, 0, 100);
  }

  function sampleTrackLevelAtTime(trk, sec) {
    const anySolo = state.tracks.some(t => !t.hidden && t.solo);
    const audible = !trk.hidden && (anySolo ? !!trk.solo : !trk.muted) && (Number(trk.gainDb) || 0) > MX_FADER_MIN + 0.1;
    if (!audible) return { rmsDb: -140, peakDb: -140 };
    if (state.playing && liveEngine && typeof liveEngine.trackLevelDb === 'function') {
      const lv = liveEngine.trackLevelDb(trk.id);
      if (lv && lv.peakDb > -135) return lv;
    }
    // Fallback to precomputed waveform peaks / audio buffer at playhead (works while scrubbing, paused, or in legacy mode)
    const gainLin = Math.pow(10, (Number(trk.gainDb) || 0) / 20);
    const chs = state.buffers[trk.id];
    if (chs && chs.length && state.sampleRate > 0 && state.duration > 0) {
      const ch = chs[0];
      const idx = Math.floor(L.clamp(sec, 0, state.duration) * state.sampleRate);
      const win = Math.max(128, Math.floor(state.sampleRate * 0.03));
      const a = Math.max(0, idx - (win >> 1)), b = Math.min(ch.length, a + win);
      let s = 0, pk = 0;
      for (let i = a; i < b; i += 4) { const v = Math.abs(ch[i]) * gainLin; s += v * v; if (v > pk) pk = v; }
      const n = Math.max(1, Math.ceil((b - a) / 4));
      const r = Math.sqrt(s / n);
      return { rmsDb: r > 1e-7 ? 20 * Math.log10(r) : -140, peakDb: pk > 1e-7 ? 20 * Math.log10(pk) : -140 };
    }
    const peaks = state.peaksCache[trk.id];
    if (peaks && peaks.length && state.duration > 0) {
      const pIdx = L.clamp(Math.floor((sec / state.duration) * peaks.length), 0, peaks.length - 1);
      const v = peaks[pIdx] * gainLin;
      const db = v > 1e-7 ? 20 * Math.log10(v) : -140;
      return { rmsDb: db - 3, peakDb: db };
    }
    return { rmsDb: -140, peakDb: -140 };
  }

  function updateMixerMeters() {
    const panel = $('panelMixer');
    if (!panel || panel.offsetParent === null) return;
    const now = performance.now();
    const sec = state.playheadSrc || 0;
    let masterPeakDb = -140;
    const vis = state.tracks.filter(t => state.showUnused || !t.hidden);
    for (const trk of vis) {
      const els = _mxMeterEls[trk.id];
      if (!els) continue;
      const lv = sampleTrackLevelAtTime(trk, sec);
      const pct = dbToMeterPct(lv.peakDb);
      const prev = _mxPeakHold[trk.id] || { pct: 0, at: now };
      let holdPct = prev.pct;
      if (pct >= holdPct) { holdPct = pct; _mxPeakHold[trk.id] = { pct: holdPct, at: now }; }
      else if (now - prev.at > 420) { holdPct = Math.max(pct, holdPct - 2.2); _mxPeakHold[trk.id] = { pct: holdPct, at: prev.at }; }
      els.fill.style.height = pct.toFixed(1) + '%';
      els.peak.style.bottom = holdPct.toFixed(1) + '%';
      els.peak.style.opacity = holdPct > 1 ? '1' : '0';
      const speaking = lv.peakDb > -34;
      els.led.classList.toggle('active', speaking);
      els.strip.classList.toggle('speaking', speaking);
      if (lv.peakDb > masterPeakDb) masterPeakDb = lv.peakDb;
    }
    // Master vertical meter
    if (state.playing && liveEngine && typeof liveEngine.levelDb === 'function') {
      const mDb = liveEngine.levelDb();
      if (isFinite(mDb) && mDb > -135) masterPeakDb = mDb;
    }
    const mFill = $('mxMasterMeterFill'), mPeak = $('mxMasterMeterPeak'), mLed = $('mxMasterLed');
    if (mFill && mPeak) {
      const mPct = dbToMeterPct(masterPeakDb);
      const prevM = _mxPeakHold.__master || { pct: 0, at: now };
      let holdM = prevM.pct;
      if (mPct >= holdM) { holdM = mPct; _mxPeakHold.__master = { pct: holdM, at: now }; }
      else if (now - prevM.at > 450) { holdM = Math.max(mPct, holdM - 2.0); _mxPeakHold.__master = { pct: holdM, at: prevM.at }; }
      mFill.style.height = mPct.toFixed(1) + '%';
      mPeak.style.bottom = holdM.toFixed(1) + '%';
      mPeak.style.opacity = holdM > 1 ? '1' : '0';
      if (mLed) mLed.classList.toggle('active', masterPeakDb > -34);
    }
  }

  // ---- v6.3: hot-path mixer controls — flip the state, push it into the live graph, patch only the affected buttons
  function toggleTrackFlag(trk, key) {
    const t0 = performance.now();
    pushUndo();
    trk[key] = !trk[key];
    if (key === 'autoLevel') rebuildMasterCache(true);     // changes the stems themselves (streaming reseat while playing)
    else mixerChanged();
    refreshTrackControlsUi();
    const ps = window.__podcastStudio;
    if (ps) ps.lastControlMs = performance.now() - t0;
  }
  function refreshTrackControlsUi() {
    const anySolo = state.tracks.some(t => !t.hidden && t.solo);
    for (const trk of state.tracks) {
      const q = '[data-track-id="' + (window.CSS && CSS.escape ? CSS.escape(trk.id) : trk.id) + '"]';
      for (const host of document.querySelectorAll('.track-row' + q + ', .mx-strip' + q)) {
        if (host.classList.contains('track-row')) host.classList.toggle('muted-track', !!trk.muted);
        else { host.classList.toggle('muted', !!trk.muted); host.classList.toggle('soloed', !!trk.solo); }
        host.classList.toggle('solo-dimmed', anySolo && !trk.solo);
        for (const b of host.querySelectorAll('button[data-role]')) {
          const r = b.dataset.role;
          if (r === 'm') b.classList.toggle('m-on', !!trk.muted);
          else if (r === 's') b.classList.toggle('s-on', !!trk.solo);
          else if (r === 'a') b.classList.toggle('a-on', !!trk.autoLevel);
        }
      }
    }
  }
  /** Keep the other gain control (timeline head <-> mixer fader) in step without rebuilding either. */
  function syncTrackGainUi(trk, from) {
    const q = '[data-track-id="' + (window.CSS && CSS.escape ? CSS.escape(trk.id) : trk.id) + '"]';
    const db = Number(trk.gainDb) || 0;
    if (from !== 'timeline') {
      const row = document.querySelector('.track-row' + q);
      if (row) {
        const inp = row.querySelector('input[data-role="gain"]'), lbl = row.querySelector('[data-role="gainLbl"]');
        if (inp) inp.value = String(L.clamp(db, -24, 24));
        if (lbl) lbl.textContent = (db >= 0 ? '+' : '') + db.toFixed(1) + ' dB';
      }
    }
    if (from !== 'mixer') {
      const strip = document.querySelector('.mx-strip' + q);
      if (strip && strip._syncFader) strip._syncFader(db);
    }
  }

  function renderMixerStrips() {
    const host = $('mixerStripsGrid');
    if (!host) return;
    host.innerHTML = '';
    for (const k of Object.keys(_mxMeterEls)) delete _mxMeterEls[k];
    const vis = state.tracks.filter(t => state.showUnused || !t.hidden);
    for (const trk of vis) {
      const strip = document.createElement('div');
      strip.className = 'mx-strip mixer-strip-row' + (trk.muted ? ' muted' : '') + (trk.solo ? ' soloed' : '');
      strip.dataset.trackId = trk.id;
      strip.style.setProperty('--trk-col', trk.color || '#60a5fa');

      const head = document.createElement('div');
      head.className = 'mx-head';
      const led = document.createElement('span');
      led.className = 'mx-sig-led';
      led.title = 'Live speech/signal activity';
      const nm = document.createElement('span');
      nm.className = 'mx-name mixer-strip-name';
      nm.textContent = trk.name;
      nm.title = trk.name + (trk.isMainMix ? ' (Reference Main Mix)' : '');
      head.append(led, nm);

      const msRow = document.createElement('div');
      msRow.className = 'mx-ms-row';
      const m = document.createElement('button');
      m.className = 'trk-btn' + (trk.muted ? ' m-on' : '');
      m.dataset.role = 'm';
      m.textContent = 'M'; m.title = 'Mute ' + trk.name;
      m.onclick = () => toggleTrackFlag(trk, 'muted');
      const s = document.createElement('button');
      s.className = 'trk-btn' + (trk.solo ? ' s-on' : '');
      s.dataset.role = 's';
      s.textContent = 'S'; s.title = 'Solo ' + trk.name;
      s.onclick = () => toggleTrackFlag(trk, 'solo');
      const a = document.createElement('button');
      a.className = 'trk-btn' + (trk.autoLevel ? ' a-on' : '');
      a.dataset.role = 'a';
      a.textContent = 'A'; a.title = 'Auto-Level ' + trk.name;
      a.onclick = () => toggleTrackFlag(trk, 'autoLevel');
      msRow.append(m, s, a);

      // Vertical Fader + Live LED Activity Meter bay
      const bay = document.createElement('div');
      bay.className = 'mx-fader-bay';

      const faderWrap = document.createElement('div');
      faderWrap.className = 'mx-fader-wrap';
      faderWrap.title = 'Drag vertically to set gain · Double-click to reset to 0.0 dB';
      const faderRail = document.createElement('div');
      faderRail.className = 'mx-fader-rail';
      const faderZero = document.createElement('div');
      faderZero.className = 'mx-fader-zero';
      faderZero.style.bottom = dbToFaderPct(0) + '%';
      const faderFill = document.createElement('div');
      faderFill.className = 'mx-fader-fill';
      const faderThumb = document.createElement('div');
      faderThumb.className = 'mx-fader-thumb';
      faderRail.append(faderZero, faderFill, faderThumb);

      // Accessible native range input kept in sync
      const sl = document.createElement('input');
      sl.type = 'range'; sl.className = 'mx-fader-sr';
      sl.min = String(MX_FADER_MIN); sl.max = String(MX_FADER_MAX); sl.step = '0.5';
      sl.value = String(L.clamp(Number(trk.gainDb) || 0, MX_FADER_MIN, MX_FADER_MAX));
      sl.setAttribute('aria-label', trk.name + ' fader (dB)');
      faderWrap.append(faderRail, sl);

      const meterCol = document.createElement('div');
      meterCol.className = 'mx-meter-col';
      meterCol.title = 'Live activity meter (' + trk.name + ')';
      const meterFill = document.createElement('div');
      meterFill.className = 'mx-meter-fill';
      const meterPeak = document.createElement('div');
      meterPeak.className = 'mx-meter-peak';
      meterCol.append(meterFill, meterPeak);

      bay.append(faderWrap, meterCol);

      const val = document.createElement('div');
      val.className = 'mx-db mono';

      const syncFaderVisual = db => {
        const pct = dbToFaderPct(db);
        faderFill.style.height = pct + '%';
        faderThumb.style.bottom = pct + '%';
        sl.value = String(L.clamp(db, MX_FADER_MIN, MX_FADER_MAX));
        val.textContent = fmtMixerDb(db);
      };
      syncFaderVisual(Number(trk.gainDb) || 0);

      const applyGain = (db, commit) => {
        if (commit) pushUndo();
        trk.gainDb = L.clamp(db, MX_FADER_MIN, MX_FADER_MAX);
        syncFaderVisual(trk.gainDb);
        mixerChanged();
        syncTrackGainUi(trk, 'mixer');
      };
      strip._syncFader = syncFaderVisual;

      let gainUndoPushed = false;
      sl.oninput = () => { if (!gainUndoPushed) { pushUndo(); gainUndoPushed = true; } applyGain(Number(sl.value), false); };
      sl.onchange = () => { gainUndoPushed = false; };

      faderWrap.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        faderWrap.setPointerCapture(e.pointerId);
        const setFromY = clientY => {
          const r = faderRail.getBoundingClientRect();
          const pct = ((r.bottom - clientY) / Math.max(20, r.height)) * 100;
          applyGain(faderPctToDb(pct), false);
        };
        pushUndo();                       // one undo step for the whole drag (snapshot BEFORE the change)
        setFromY(e.clientY);
        let pend = null, raf = 0;
        const onMove = ev => { pend = ev.clientY; if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (pend != null) setFromY(pend); }); };
        const onUp = ev => {
          faderWrap.removeEventListener('pointermove', onMove);
          faderWrap.removeEventListener('pointerup', onUp);
          if (raf) { cancelAnimationFrame(raf); raf = 0; if (pend != null) setFromY(pend); }
          try { faderWrap.releasePointerCapture(ev.pointerId); } catch {}
        };
        faderWrap.addEventListener('pointermove', onMove);
        faderWrap.addEventListener('pointerup', onUp);
      });
      faderWrap.addEventListener('dblclick', e => {
        e.preventDefault();
        applyGain(0, true);
        toast(trk.name + ' fader reset to 0.0 dB');
      });

      strip.append(head, msRow, bay, val);
      host.appendChild(strip);
      _mxMeterEls[trk.id] = { strip, led, fill: meterFill, peak: meterPeak };
    }
    updateMixerMeters();
  }

  function renderExportChecklist() {
    const host = $('exportChecklistItems');
    if (!host) return;
    host.innerHTML = '';
    const camCount = state.cameras.length;
    const synced = state.cameras.filter(c => c.syncConfidence && c.syncConfidence !== 'Unsynced').length;
    const hasWords = state.transcript && state.transcript.words && state.transcript.words.length > 0;
    const items = [
      { label: 'Audio tracks', val: state.tracks.filter(t => !t.hidden).length + ' active · Clean Limiter ' + (state.mastering.truePeakCeilingDb || -1).toFixed(1) + ' dBTP', ok: state.tracks.length > 0 },
      { label: 'Cameras', val: camCount ? (synced + '/' + camCount + ' synced') : 'Audio-only card', ok: camCount === 0 || synced === camCount },
      { label: 'Captions & Transcript', val: hasWords ? (state.transcript.words.length + ' words · ' + (state.captions.burnIn ? 'Burn-in ON' : 'Burn-in OFF')) : 'No transcript (optional)', ok: true },
      { label: 'Graphics (G1)', val: state.graphics.length + ' overlay' + (state.graphics.length === 1 ? '' : 's'), ok: true },
    ];
    for (const it of items) {
      const d = document.createElement('div');
      d.className = 'exp-chk-item ' + (it.ok ? 'ok' : 'warn');
      d.innerHTML = '<span>' + it.label + '</span><span class="mono muted">' + it.val + '</span>';
      host.appendChild(d);
    }
  }

  function setStep(step) {
    if (step === 'edit') step = 'cut';
    if (step !== 'import' && state.tracks.length === 0) return;
    if (!isStudioStep(step)) stopPlayback();
    state.step = step;
    if (isStudioStep(step)) state.focusMode = false;
    closeCamNudgePopover();
    updatePgmFloatVisibility();
    updateTrFloatVisibility();
    $('viewImport').hidden = step !== 'import';
    $('viewEdit').hidden = !isStudioStep(step);
    $('viewExport').hidden = step !== 'export';
    if ($('layoutControls')) $('layoutControls').hidden = !isStudioStep(step);

    for (const btn of document.querySelectorAll('.step-btn')) {
      const on = btn.dataset.step === step;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }

    if (isStudioStep(step) || step === 'export') { renderMediaPanel(); renderTakeTrimUi(); renderCodecBanners(); }
    if (isStudioStep(step)) {
      applyStudioLayout(step);
      updateWorkflowDotsAndStepBar();
      if (typeof updateTransportUi === 'function') updateTransportUi();
      requestAnimationFrame(() => {
        if (step !== 'grade') renderTimeline();
        else drawMinimap();
        updateTimeDisplay();
        if (state.cameras.length > 0) {
          renderMultiviewTiles();
          updateMulticamMonitors(true);
        }
      });
    } else if (step === 'export') {
      updateWorkflowDotsAndStepBar();
      if (typeof updateTransportUi === 'function') updateTransportUi();
      rebuildMasterCache(true);
      syncExportModeUI();
      updateExportSummary();
      renderExportChecklist();
      renderExportPreview();
    } else {
      updateWorkflowDotsAndStepBar();
      if (typeof updateTransportUi === 'function') updateTransportUi();
    }
  }

  // =========================================================================
  // Audio Import (PolyWAV, Multi-WAV, Stereo/Mono, Audio Demo)
  // =========================================================================
  function setImportBusy(busy, msg) {
    $('importProgress').hidden = !busy;
    if (msg) $('importProgressText').textContent = msg;
  }

  async function decodeViaBrowser(arrayBuffer, targetSr) {
    // v6.2: decode straight to the session rate. decodeAudioData on the shared AudioContext resamples to the
    // SOUND CARD rate (often 44.1 kHz on a Mac) — storing that in a 48 kHz session made imported MP4 audio play 8.8% fast.
    let audioBuf = null;
    if (targetSr > 0 && typeof OfflineAudioContext !== 'undefined') {
      try { audioBuf = await new OfflineAudioContext(1, 1, targetSr).decodeAudioData(arrayBuffer.slice(0)); } catch (e) { audioBuf = null; }
    }
    if (!audioBuf) audioBuf = await ensureAudioCtx().decodeAudioData(arrayBuffer.slice(0));
    const channels = [];
    for (let c = 0; c < audioBuf.numberOfChannels; c++) channels.push(new Float32Array(audioBuf.getChannelData(c)));
    return {
      sampleRate: audioBuf.sampleRate, numChannels: audioBuf.numberOfChannels,
      bitsPerSample: 32, audioFormat: 3, totalFrames: audioBuf.length,
      duration: audioBuf.duration, channels, isRF64: false
    };
  }

  async function decodeSingleFile(file, targetSr) {
    const buf = await file.arrayBuffer();
    const isWavExt = /\.wav$/i.test(file.name);
    const head = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
    const tag = String.fromCharCode(head[0] || 0, head[1] || 0, head[2] || 0, head[3] || 0);
    if (tag === 'RIFF' || tag === 'RF64' || isWavExt) {
      try { return L.parseWav(buf); } catch (e) { console.warn('WAV parser fallback:', e); }
    }
    return await decodeViaBrowser(buf, targetSr);
  }

  async function handleFiles(fileList, opts) {
    opts = opts || {};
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
        state.sourceFileName = files[0].name;
        state.sourceChannelCount = wavData.channels.length;
        analyzed.tracks.forEach(t => { t.sourceFile = files[0].name; t.sourceSize = files[0].size; t.relativePath = V.relOf(files[0]); t.sourceDuration = duration; });
        layoutName = analyzed.layoutName + ' · ' + wavData.bitsPerSample + '-bit ' + (sampleRate / 1000).toFixed(1) + ' kHz';
        if (state.title === 'Untitled Episode' && !opts.take) {
          state.title = baseName;
          $('titleInput').value = state.title;
          $('exportTitleInput').value = state.title;
        }
      } else {
        const decoded = [];
        let sessionSr = 0;
        for (const f of files) {
          setImportBusy(true, 'Decoding ' + f.name + '…');
          let data = await decodeSingleFile(f, sessionSr || undefined);
          if (!sessionSr) sessionSr = data.sampleRate;
          // v6.2: every file in one session shares ONE sample rate (a 44.1 kHz file in a 48 kHz session used to play fast)
          else if (data.sampleRate !== sessionSr) data = await V.conformDecodedToRate(data, sessionSr, resampleChannelsTo);
          decoded.push({ name: f.name.replace(/\.[^.]+$/, ''), filename: f.name, size: f.size, rel: V.relOf(f), data });
          if (opts.take) setImportBusy(true, opts.take.label + ': decoded ' + decoded.length + '/' + files.length + ' — ' + f.name);
        }
        sampleRate = decoded[0].data.sampleRate;
        let maxFrames = 0;
        for (const d of decoded) maxFrames = Math.max(maxFrames, d.data.totalFrames);
        duration = maxFrames / sampleRate;
        const tracks = [], buffers = {};
        const sharedZero = opts.take ? new Float32Array(maxFrames) : null;
        const equalArr = (a, b) => { for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false; return true; };
        decoded.forEach((d, idx) => {
          let chs = d.data.channels.map(ch => {
            if (ch.length === maxFrames) return ch;
            const padded = new Float32Array(maxFrames);
            padded.set(ch.subarray(0, Math.min(ch.length, maxFrames)));
            return padded;
          });
          d.data.channels = null;
          const m = L.computeRmsAndPeakDb(chs[0]);
          if (opts.take) {
            // Keep memory small for big multi-take folders: silent inputs share one zero buffer, dual-mono pairs share one channel
            if (m.rmsDb < -70 && (chs.length < 2 || L.computeRmsAndPeakDb(chs[1]).rmsDb < -70)) chs = chs.map(() => sharedZero);
            else if (chs.length === 2 && equalArr(chs[0], chs[1])) chs = [chs[0], chs[0]];
          }
          const id = 'trk_' + (idx + 1);
          tracks.push({
            id, name: d.name, sourceFile: d.filename, sourceSize: d.size, relativePath: d.rel, sourceDuration: maxFrames / sampleRate, sourceChannel1Based: 1, channelCount: chs.length, collapsedDualMono: false,
            isMainMix: !!T.isMainMixName(d.filename), isSilent: m.rmsDb < -70, hidden: !!(opts.take && m.rmsDb < -70), muted: false, solo: false,
            gainDb: 0, autoLevel: false, rmsDb: Math.round(m.rmsDb * 10) / 10,
            peakDb: Math.round(m.peakDb * 10) / 10, color: L.TRACK_COLORS[idx % L.TRACK_COLORS.length], regions: []
          });
          buffers[id] = chs;
        });
        let hasMainMix = false, hiddenCount = 0;
        if (opts.take) {
          const hasMics = tracks.some(t => !t.isMainMix && !t.isSilent);
          for (const t of tracks) { if (t.isMainMix) { hasMainMix = true; if (hasMics) t.muted = true; t.hidden = false; } if (t.hidden) hiddenCount++; }
        }
        analyzed = {
          layoutName: files.length + ' Separate Audio Tracks', isMultitrack: true, hasMainMix,
          activeCount: opts.take ? tracks.filter(t => !t.hidden && !t.isMainMix).length : tracks.length, hiddenCount, tracks, buffers
        };
        layoutName = (opts.take ? opts.take.label + ' · ' : '') + analyzed.layoutName + ' · ' + (sampleRate / 1000).toFixed(1) + ' kHz';
      }

      if (opts.take && files.length === 1) layoutName = opts.take.label + ' · ' + layoutName;
      loadAnalyzedSession(analyzed, sampleRate, duration, layoutName);
      setImportBusy(false);
      if (!opts.take) toast('Loaded ' + layoutName);
    } catch (err) {
      if (opts.take) { setImportBusy(false); throw err; }
      setImportBusy(false);
      console.error(err);
      toast('Import failed: ' + err.message);
    }
  }

  function loadDemoEpisode() {
    stopPlayback();
    clearAllCameras();
    setImportBusy(true, 'Generating 16-ch RØDECaster Pro II audio demo…');
    setTimeout(() => {
      const demo = L.generateDemoEpisode(48000);
      state.title = 'Demo Episode — RØDECaster Pro II';
      state.subtitle = 'Host & Guest (Clean Limiter -1.0 dBTP)';
      $('titleInput').value = state.title;
      $('exportTitleInput').value = state.title;
      $('exportSubtitleInput').value = state.subtitle;
      loadAnalyzedSession(demo.analyzed, demo.wavData.sampleRate, demo.wavData.duration, demo.analyzed.layoutName + ' · 24-bit 48.0 kHz');
      setImportBusy(false);
      state.transcript = L.generateDemoTranscript();
      state.trSelection = null;
      refreshCaptionCues();
      $('transcriptPanel').hidden = false;
      renderTranscriptPanel();
      toast('Loaded audio demo + Dutch transcript — try cutting the blooper text or muting the cough!');
      setStep('cut');
    }, 20);
  }

  function loadAnalyzedSession(analyzed, sampleRate, duration, layoutName) {
    state.sampleRate = sampleRate;
    state.duration = duration;
    state.takeTrimIn = 0; state.takeTrimOut = null;
    state.tracks = analyzed.tracks;
    state.buffers = analyzed.buffers;
    state.peaksCache = {};
    liveStems = null;
    state.cuts = [];
    state.splitPoints = [];
    state.selection = null;
    state.playheadSrc = 0;
    state.showUnused = false;
    state.mixMode = 'multi';
    state.sourceInfo = {
      layoutName, sampleRate, duration, hasMainMix: analyzed.hasMainMix,
      activeCount: analyzed.activeCount, hiddenCount: analyzed.hiddenCount
    };

    const firstActive = state.tracks.find(t => !t.hidden && !t.isMainMix) || state.tracks.find(t => !t.hidden) || state.tracks[0];
    state.activeTrackId = firstActive ? firstActive.id : null;

    for (const t of state.tracks) state.peaksCache[t.id] = L.computeWaveformPeaks(state.buffers[t.id], 2400);

    if (pendingProjectSettings) {
      const pp = pendingProjectSettings;
      pendingProjectSettings = null;
      applyLoadedProject(pp);
      if (!relinkInProgress) hydrateProjectMedia(pp).catch(err => console.warn('hydrate failed', err));
    }

    undoStack.length = 0;
    redoStack.length = 0;
    updateUndoButtons();

    for (const btn of document.querySelectorAll('.step-btn')) {
      btn.disabled = false;
      if (btn.dataset.step !== 'import') btn.title = btn.textContent.trim();
    }
    $('saveProjBtn').disabled = false;
    $('saveProjBtn').title = 'Save edits & settings (.podcast.json)';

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
      addNote('✓ Auto-hid ' + analyzed.hiddenCount + ' silent/unused channel' + (analyzed.hiddenCount === 1 ? '' : 's') + ' (below -70 dBFS).', true);
    }
    if (analyzed.hasMainMix && state.tracks.some(t => t.isMainMix && t.muted)) {
      addNote('✓ Main Mix reference track was automatically muted so your audio never doubles up.', true);
    }
    if (state.tracks.some(t => t.collapsedDualMono)) {
      addNote('✓ Collapsed identical dual-mono fader pairs into clean mono mic tracks.', true);
    }
    addNote('✓ Transparent Clean Lookahead Limiter (-1.0 dBTP) active by default for authentic, distortion-free sound.', true);

    $('mixModeWrap').hidden = !analyzed.hasMainMix;
    $('mixModeMulti').classList.add('on');
    $('mixModeMain').classList.remove('on');
    $('unusedToggleWrap').hidden = analyzed.hiddenCount === 0;
    $('showUnusedChk').checked = false;
    $('unusedToggleLabel').textContent = 'Show ' + analyzed.hiddenCount + ' hidden track' + (analyzed.hiddenCount === 1 ? '' : 's');

    $('exportTitleInput').value = state.title;
    $('exportSubtitleInput').value = state.subtitle;

    refreshAutoSwitchMicMap();
    rebuildMasterCache(true);
    if (isStudioStep()) renderTimeline();
  }

  // =========================================================================
  // Phase 2: Camera Import, 1-Click Multicam Demo & Waveform Auto-Sync
  // =========================================================================
  function clearAllCameras() {
    for (const c of state.cameras) {
      try { c.videoEl.pause(); URL.revokeObjectURL(c.url); } catch {}
    }
    state.cameras = [];
    state.cameraCuts = [];
    state.exportMode = 'card';
    state.viewAllRange = null;
    updateMulticamVisibility();
  }

  function seekVideo(videoEl, sec) {
    return new Promise(resolve => {
      if (!videoEl || !isFinite(videoEl.duration) || videoEl.duration <= 0) return resolve();
      const target = L.clamp(sec, 0, Math.max(0, videoEl.duration - 0.02));
      if (Math.abs(videoEl.currentTime - target) < 0.008 && videoEl.readyState >= 2) return resolve();
      let done = false;
      const finish = () => { if (!done) { done = true; videoEl.removeEventListener('seeked', finish); resolve(); } };
      videoEl.addEventListener('seeked', finish);
      setTimeout(finish, 400);
      try { videoEl.currentTime = target; } catch { finish(); }
    });
  }

  // v4.5: same-stem .MXF camera originals dropped with the folder (audio source when the mp4 transcode is silent)
  let sidecarPool = [];
  function findSidecarFor(filename) {
    if (!MX || !sidecarPool.length) return null;
    const stem = MX.sidecarStem(filename);
    return sidecarPool.find(f => MX.sidecarStem(f.name) === stem) || null;
  }
  async function addCameraFromBlob(blob, filename, opts) {
    opts = opts || {};
    if (state.cameras.length >= 5) { toast('Maximum 5 camera angles supported'); return null; }
    const idx = state.cameras.length;
    const id = opts.id || ('cam_' + (idx + 1));
    const url = URL.createObjectURL(blob);
    const videoEl = document.createElement('video');
    videoEl.src = url;
    videoEl.muted = true;
    videoEl.addEventListener('seeked', () => {
      if (videoEl._pendingSeek != null && !state.playing) {
        const t = videoEl._pendingSeek; videoEl._pendingSeek = null;
        if (Math.abs(videoEl.currentTime - t) > 0.015) { try { videoEl.currentTime = t; return; } catch {} }
      }
      if (!state.playing && isStudioStep()) updateMulticamMonitors(false);
    });
    videoEl.playsInline = true;
    videoEl.preload = 'auto';

    // v6.2: never reject — a .mov in ProRes / 10-bit / HEVC often loads with audio but videoWidth 0 (black) or errors.
    const loadInfo = await new Promise(resolve => {
      let settled = false;
      const done = v => { if (!settled) { settled = true; resolve(v); } };
      videoEl.onloadeddata = () => done({ ok: true });
      videoEl.onerror = () => done({ ok: false, code: videoEl.error ? videoEl.error.code : 0 });
      setTimeout(() => done({ ok: videoEl.readyState >= 1, timeout: true }), 6000);
    });
    if (loadInfo.ok && !(videoEl.videoWidth > 0)) await new Promise(r => setTimeout(r, 250));
    const undecodable = !loadInfo.ok || !(videoEl.videoWidth > 0 && videoEl.videoHeight > 0);
    if (!undecodable) await seekVideo(videoEl, Math.min(0.5, (videoEl.duration || 1) * 0.2));

    // Capture thumbnail
    const tc = document.createElement('canvas');
    tc.width = 320; tc.height = 180;
    const tctx = tc.getContext('2d');
    tctx.fillStyle = '#0c0c12';
    tctx.fillRect(0, 0, 320, 180);
    if (videoEl.videoWidth > 0) drawVideoFit(tctx, videoEl, 320, 180, 'cover');
    const thumbUrl = tc.toDataURL('image/jpeg', 0.8);

    const cam = {
      id,
      name: opts.name || ('Cam ' + (idx + 1) + ' — ' + filename.replace(/\.[^.]+$/, '').replace(/^cam\s*\d+[_\-\s]*/i, '').slice(0, 18)),
      filename,
      blob,
      url,
      videoEl,
      thumbUrl,
      width: videoEl.videoWidth || (opts.probe && opts.probe.video && opts.probe.video.width) || 1280,
      height: videoEl.videoHeight || (opts.probe && opts.probe.video && opts.probe.video.height) || 720,
      duration: isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : ((opts.probe && opts.probe.durationSec) || state.duration || 0),
      offsetSec: opts.offsetSec || 0,
      size: blob.size || 0,
      relativePath: V.relOf(blob),
      needsProxy: undecodable,
      linkedAudioTrackId: '',
      fit: 'cover',
      color: L.CAM_COLORS[(opts.slot ? opts.slot - 1 : idx) % L.CAM_COLORS.length],
      takeKey: opts.takeKey || null,
      shared: !!opts.shared,
      probe: opts.probe || null,
      sidecar: opts.sidecar || findSidecarFor(filename),
      sidecarProbe: opts.sidecarProbe || null,
      syncConfidence: null,
      syncMethod: null,
      hasAudio: true,
      scratchAudio: opts.scratchAudio || null,
      scratchSr: opts.scratchSr || 0,
      visualEnv: null,
      visualFlashEnv: null,
      visualFps: 0
    };
    if (state.gradeBySlot[cam.id]) cam.grade = JSON.parse(JSON.stringify(state.gradeBySlot[cam.id]));
    state.cameras.push(cam);

    if (state.cameras.length === 1) {
      state.cameraCuts = [{ id: L.uid('cc'), start: 0, camId: cam.id }];
      state.exportMode = 'multicam';
    }
    poolAdd([blob]);
    autoLinkByFilename();
    updateMulticamVisibility();
    renderCameraImportCards();
    refreshAutoSwitchMicMap();
    if (cam.needsProxy) { console.warn('Video has no decodable picture in this browser: ' + filename); setTimeout(() => handleUndecodableCamera(cam), 0); }
    return cam;
  }

  async function handleCameraFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;
    setImportBusy(true, 'Loading ' + files.length + ' camera clip(s)…');
    try {
      if (state.tracks.length > 0 && state.cameras.length > 0) pushUndo();
      for (const f of files) {
        if (state.cameras.length >= 5) break;
        setImportBusy(true, 'Loading ' + f.name + '…');
        await addCameraFromBlob(f, f.name);
      }
      if (pendingCameraSettings) {
        applySavedCamerasToState(pendingCameraSettings.cameras, pendingCameraSettings.cameraCuts);
        pendingCameraSettings = null;
      }
      setImportBusy(false);
      toast('Added ' + Math.min(files.length, 5) + ' camera angle(s)');
      if (isStudioStep()) {
        renderMultiviewTiles();
        renderCamLane();
        renderVideoTracks();
        updateMulticamMonitors(true);
      }
    } catch (err) {
      setImportBusy(false);
      console.error(err);
      toast('Camera import failed: ' + err.message);
    }
  }

  function applySavedCamerasToState(savedCams, savedCamCuts) {
    adoptSavedCameraIds(savedCams);
    for (const sc of (savedCams || [])) {
      // v6.2: the id wins only after the file name — find() used to hand Cam B's offset/grade to whichever camera was loaded first as cam_1
      const cam = state.cameras.find(c => c.id === sc.id && (!sc.filename || !c.filename || V.normKey(c.filename) === V.normKey(sc.filename))) || state.cameras.find(c => sc.filename && c.filename && V.normKey(c.filename) === V.normKey(sc.filename)) || state.cameras.find(c => c.id === sc.id) || state.cameras.find(c => c.name === sc.name);
      if (cam) {
        cam.name = sc.name || cam.name;
        cam.offsetSec = Number(sc.offsetSec) || 0;
        cam.trimIn = Math.max(0, Number(sc.trimIn) || 0);
        cam.trimOut = Math.max(0, Number(sc.trimOut) || 0);
        cam.fadeIn = Math.max(0, Number(sc.fadeIn) || 0);
        cam.fadeOut = Math.max(0, Number(sc.fadeOut) || 0);
        cam.hidden = !!sc.hidden;
        cam.showWave = !!sc.showWave;
        cam.fit = sc.fit || cam.fit;
        if (sc.syncConfidence) cam.syncConfidence = sc.syncConfidence;
        if ('hasAudio' in sc) cam.hasAudio = sc.hasAudio !== false;
        if ('syncMethod' in sc) cam.syncMethod = sc.syncMethod || null;
        if (sc.grade && typeof sc.grade === 'object') { cam.grade = G.clampGrade(sc.grade); state.gradeBySlot[cam.id] = JSON.parse(JSON.stringify(cam.grade)); }
        if (sc.detected && typeof sc.detected === 'object') cam.detected = sc.detected;
        if (sc.srcTc && !cam.srcTcProbed) cam.srcTc = sc.srcTc;
        if (sc.srcRate && !cam.srcTcProbed) cam.srcRate = sc.srcRate;
        if ('linkedAudioTrackId' in sc) cam.linkedAudioTrackId = sc.linkedAudioTrackId || '';
      }
    }
    if (Array.isArray(savedCamCuts) && savedCamCuts.length > 0 && state.cameras.length > 0) {
      const camIdMap = {};
      for (const sc of (savedCams || [])) {
        const matched = state.cameras.find(c => c.id === sc.id && (!sc.filename || !c.filename || V.normKey(c.filename) === V.normKey(sc.filename))) || state.cameras.find(c => sc.filename && c.filename && V.normKey(c.filename) === V.normKey(sc.filename)) || state.cameras.find(c => c.id === sc.id) || state.cameras.find(c => c.name === sc.name);
        if (matched) camIdMap[sc.id] = matched.id;
      }
      state.cameraCuts = L.normalizeCameraCuts(
        savedCamCuts.map(cc => Object.assign({}, cc, { camId: camIdMap[cc.camId] || cc.camId })),
        state.duration, state.cameras[0].id
      );
    }
  }

  function removeCamera(camId) {
    const idx = state.cameras.findIndex(c => c.id === camId);
    if (idx < 0) return;
    pushUndo();
    const [removed] = state.cameras.splice(idx, 1);
    deletedCamerasCache[removed.id] = removed;
    { const at = activeTake(); const slot = Number(String(removed.id).replace('cam_', '')); if (at && removed.takeKey && !at.removedSlots.includes(slot)) at.removedSlots.push(slot); }
    try { removed.videoEl.pause(); } catch {}
    const fallback = state.cameras[0] ? state.cameras[0].id : null;
    if (!fallback) {
      state.cameraCuts = [];
      state.exportMode = 'card';
    } else {
      state.cameraCuts = L.normalizeCameraCuts(
        state.cameraCuts.map(cc => cc.camId === camId ? Object.assign({}, cc, { camId: fallback }) : cc),
        state.duration, fallback
      );
    }
    updateMulticamVisibility();
    renderCameraImportCards();
    refreshAutoSwitchMicMap();
    if (isStudioStep()) { renderMultiviewTiles(); renderCamLane(); renderVideoTracks(); updateMulticamMonitors(true); }
  }

  function updateMulticamVisibility() {
    const hasCams = state.cameras.length > 0;
    $('camImportSection').hidden = !hasCams;
    $('camCountLbl').textContent = String(state.cameras.length);
    $('multicamPanel').hidden = !hasCams && !hasAudioOnlyVisuals();
    if (!hasCams && pgmFloat.on) setPgmFloating(false);
    $('camLaneRow').hidden = !hasCams;
    syncExportModeUI();
  }

  function formatCamLabel(cam, idx) {
    const n = String(cam && cam.name || '');
    if (/^cam\s*\d+/i.test(n)) return n;
    return 'Cam ' + (idx + 1) + ' — ' + (n || ('Camera ' + (idx + 1)));
  }

  function renderCameraImportCards() {
    const grid = $('camCardsGrid');
    grid.innerHTML = '';
    state.cameras.forEach((cam, idx) => {
      const card = document.createElement('div');
      card.className = 'cam-card';

      const tw = document.createElement('div');
      tw.className = 'cam-thumb-wrap';
      const img = document.createElement('img');
      img.src = cam.thumbUrl;
      img.alt = cam.name;
      const badge = document.createElement('span');
      badge.className = 'cam-num-badge';
      badge.style.borderLeft = '3px solid ' + cam.color;
      badge.textContent = 'CAM ' + (idx + 1) + ' · ' + cam.width + '×' + cam.height;
      tw.append(img, badge);

      const body = document.createElement('div');
      body.className = 'cam-card-body';

      const row1 = document.createElement('div');
      row1.className = 'cam-card-row';
      const nameInp = document.createElement('input');
      nameInp.type = 'text';
      nameInp.value = cam.name;
      nameInp.onchange = () => { cam.name = nameInp.value.trim() || cam.name; renderMultiviewTiles(); renderCamLane(); };
      const delBtn = document.createElement('button');
      delBtn.className = 'danger trk-btn';
      delBtn.textContent = '✕';
      delBtn.title = 'Remove camera';
      delBtn.onclick = () => removeCamera(cam.id);
      row1.append(nameInp, delBtn);

      const row2 = document.createElement('div');
      row2.className = 'cam-card-row';
      const fitSel = document.createElement('select');
      fitSel.innerHTML = '<option value="cover">Cover (16:9 Fill)</option><option value="fit">Fit (Letterbox)</option>';
      fitSel.value = cam.fit;
      fitSel.onchange = () => { cam.fit = fitSel.value; updateMulticamMonitors(true); };
      const syncPill = document.createElement('span');
      const sign = cam.offsetSec >= 0 ? '+' : '';
      if (cam.syncMethod === 'inherited') {
        syncPill.className = 'pill vis';
        syncPill.textContent = '↪ From ' + (cam.inheritedFrom || 'another take') + ' ' + sign + cam.offsetSec.toFixed(2) + 's · verify';
      } else if (cam.syncMethod === 'estimate') {
        syncPill.className = 'pill warn';
        syncPill.textContent = 'Clock estimate ' + sign + cam.offsetSec.toFixed(2) + 's · sync to confirm';
      } else if (cam.hasAudio === false && (!cam.syncMethod || cam.syncMethod === 'none')) {
        syncPill.className = 'pill warn';
        syncPill.textContent = '🔇 No Audio · ' + sign + cam.offsetSec.toFixed(2) + 's';
      } else if (cam.syncMethod === 'visual' || cam.syncMethod === 'visual-spike') {
        syncPill.className = 'pill vis';
        const icon = cam.syncMethod === 'visual-spike' ? '⚡ Clap/Visual ' : '👁 Visual ';
        syncPill.textContent = icon + sign + cam.offsetSec.toFixed(2) + 's · ' + (cam.syncConfidence || 'Medium') + (cam.syncVia ? ' · ' + cam.syncVia : '');
      } else if (cam.syncConfidence) {
        syncPill.className = 'pill' + (cam.syncConfidence === 'High' ? ' ok' : '');
        syncPill.textContent = 'Synced ' + sign + cam.offsetSec.toFixed(2) + 's · ' + cam.syncConfidence + (cam.audioFrom ? ' · audio from ' + cam.audioFrom : '');
      } else {
        syncPill.className = 'pill';
        syncPill.textContent = 'Offset ' + sign + cam.offsetSec.toFixed(2) + 's';
      }
      row2.append(fitSel, syncPill);
      if (cam.chainNote) { const cn = document.createElement('span'); cn.className = 'pill warn'; cn.textContent = cam.chainNote; row2.append(cn); }

      body.append(row1, row2);
      card.append(tw, body);
      grid.appendChild(card);
    });
  }

  // Synthesize a lightweight real H.264 + Opus MP4 clip in-browser for 1-Click Multicam Demo!
  async function synthesizeDemoCameraMp4(spec, masterMono, masterSr) {
    const W = 480, H = 270, fps = 10;
    const totalDur = spec.duration;
    const totalFrames = Math.ceil(totalDur * fps);
    const vCodec = await pickVideoCodec(W, H, fps, 600_000);
    const aConf = await pickAudioCodec(1, masterSr);
    if (!vCodec || !aConf) throw new Error('WebCodecs required for Multicam Demo synthesis');

    // Build intentionally offset scratch audio: camTime = masterTime - trueOffsetSec
    // => masterTime = camTime + trueOffsetSec
    const audioLen = Math.round(totalDur * masterSr);
    const scratch = new Float32Array(audioLen);
    const shiftSamples = Math.round(spec.trueOffsetSec * masterSr);
    for (let i = 0; i < audioLen; i++) {
      const mIdx = i + shiftSamples;
      if (mIdx >= 0 && mIdx < masterMono.length) scratch[i] = masterMono[mIdx] * 0.55;
    }

    const target = new Mp4Muxer.ArrayBufferTarget();
    const muxer = new Mp4Muxer.Muxer({
      target,
      video: { codec: 'avc', width: W, height: H },
      audio: { codec: aConf.mux, numberOfChannels: 1, sampleRate: aConf.sampleRate },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset'
    });

    const vEnc = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: e => { throw e; } });
    vEnc.configure({ codec: vCodec, width: W, height: H, bitrate: 600_000, framerate: fps });

    const aEnc = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: e => { throw e; } });
    aEnc.configure({ codec: aConf.codec, sampleRate: aConf.sampleRate, numberOfChannels: 1, bitrate: 64000 });

    const step = aConf.mux === 'opus' ? 960 : 1024;
    for (let off = 0; off < scratch.length; off += step) {
      const n = Math.min(step, scratch.length - off);
      const ad = new AudioData({
        format: 'f32-planar', sampleRate: aConf.sampleRate, numberOfFrames: n, numberOfChannels: 1,
        timestamp: Math.round((off * 1_000_000) / aConf.sampleRate), data: scratch.subarray(off, off + n)
      });
      aEnc.encode(ad); ad.close();
    }
    await aEnc.flush(); aEnc.close();

    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    const frameUs = Math.round(1_000_000 / fps);

    for (let f = 0; f < totalFrames; f++) {
      const camT = f / fps;
      const mT = camT + spec.trueOffsetSec;
      // Distinct studio backdrop per camera angle!
      const g = ctx.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, spec.bg1);
      g.addColorStop(1, spec.bg2);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);

      // Studio lighting glow + animated speaker silhouette(s)
      const pulse = 0.5 + 0.5 * Math.sin(camT * 6.0);
      ctx.fillStyle = spec.accent;
      ctx.globalAlpha = 0.18 + 0.12 * pulse;
      ctx.beginPath();
      ctx.arc(W * 0.5, H * 0.45, 78 + 10 * pulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      if (spec.kind === 'wide') {
        // Two silhouettes (Host left, Guest right)
        for (const [cx, col, lbl] of [[W * 0.30, '#ffb84d', 'HOST'], [W * 0.70, '#6aa8ff', 'GUEST']]) {
          ctx.fillStyle = col;
          ctx.beginPath(); ctx.arc(cx, H * 0.40, 26, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.arc(cx, H * 0.82, 46, Math.PI, 0); ctx.fill();
          ctx.fillStyle = '#fff'; ctx.font = '700 12px sans-serif'; ctx.textAlign = 'center';
          ctx.fillText(lbl, cx, H * 0.92);
        }
      } else {
        // Single close-up silhouette
        ctx.fillStyle = spec.accent;
        ctx.beginPath(); ctx.arc(W * 0.5, H * 0.38, 38, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(W * 0.5, H * 0.92, 72, Math.PI, 0); ctx.fill();
      }

      // Camera label & timecode slate
      ctx.fillStyle = 'rgba(0,0,0,0.58)';
      ctx.fillRect(14, 14, 210, 34);
      ctx.fillStyle = spec.accent;
      ctx.fillRect(14, 14, 5, 34);
      ctx.fillStyle = '#fff';
      ctx.font = '700 14px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(spec.label, 26, 36);

      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.font = '12px monospace';
      ctx.fillText('CAM TC ' + L.fmtTime(camT, true) + ' · MASTER ' + L.fmtTime(Math.max(0, mT), true), 14, H - 14);

      const vf = new VideoFrame(cv, { timestamp: Math.round((f * 1_000_000) / fps), duration: frameUs });
      vEnc.encode(vf, { keyFrame: f % (fps * 2) === 0 });
      vf.close();
      if (vEnc.encodeQueueSize > 8) await new Promise(r => setTimeout(r, 4));
    }

    await vEnc.flush(); vEnc.close();
    muxer.finalize();
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), scratch, sr: aConf.sampleRate };
  }

  async function loadMulticamDemo() {
    stopPlayback();
    clearAllCameras();
    setImportBusy(true, 'Building 16-ch RØDECaster audio + 3 offset camera MP4s…');
    try {
      const demo = L.generateDemoEpisode(48000);
      state.title = 'Multicam Studio Demo — 3 Angles';
      state.subtitle = 'RØDECaster Pro II + Host / Guest / Wide';
      $('titleInput').value = state.title;
      $('exportTitleInput').value = state.title;
      $('exportSubtitleInput').value = state.subtitle;
      loadAnalyzedSession(demo.analyzed, demo.wavData.sampleRate, demo.wavData.duration, demo.analyzed.layoutName + ' · 24-bit 48.0 kHz');

      const masterMono = demo.wavData.channels[0]; // Main Mix L
      const specs = [
        { name: 'Cam 1 — Host', label: 'CAM 1 · HOST (FX3)', kind: 'host', bg1: '#2a1a10', bg2: '#6b3614', accent: '#ffb84d', trueOffsetSec: 1.20, duration: 13.0 },
        { name: 'Cam 2 — Guest', label: 'CAM 2 · GUEST (CANON)', kind: 'guest', bg1: '#0d1b2a', bg2: '#1b4965', accent: '#6aa8ff', trueOffsetSec: -0.75, duration: 15.0 },
        { name: 'Cam 3 — Wide', label: 'CAM 3 · WIDE (iPHONE)', kind: 'wide', bg1: '#1a132b', bg2: '#3f2863', accent: '#4fd18b', trueOffsetSec: 0.40, duration: 13.8 }
      ];

      for (let i = 0; i < specs.length; i++) {
        setImportBusy(true, 'Synthesizing ' + specs[i].name + ' (' + (i + 1) + '/3)…');
        const built = await synthesizeDemoCameraMp4(specs[i], masterMono, 48000);
        const cam = await addCameraFromBlob(built.blob, 'demo-cam-' + (i + 1) + '.mp4', {
          name: specs[i].name,
          offsetSec: 0, // intentionally unsynced so user can click Auto-Sync!
          scratchAudio: built.scratch,
          scratchSr: built.sr
        });
        if (cam) cam.trueDemoOffsetSec = specs[i].trueOffsetSec;
      }

      setImportBusy(false);
      state.transcript = L.generateDemoTranscript();
      state.trSelection = null;
      refreshCaptionCues();
      $('transcriptPanel').hidden = false;
      renderTranscriptPanel();
      toast('Loaded 3-Cam Demo + Dutch transcript! Try Auto-Sync, text-cutting the blooper, or Auto-Switch.');
      setStep('cut');
    } catch (err) {
      setImportBusy(false);
      console.error(err);
      toast('Multicam Demo failed: ' + err.message);
    }
  }

  function getMasterMonoForSync() {
    const main = state.tracks.find(t => t.isMainMix && state.buffers[t.id]);
    if (main) return { samples: state.buffers[main.id][0], sr: state.sampleRate };
    const len = Math.round(state.duration * state.sampleRate);
    const mono = new Float32Array(len);
    for (const t of state.tracks) {
      if (t.hidden || t.muted || !state.buffers[t.id]) continue;
      const ch = state.buffers[t.id][0];
      const n = Math.min(len, ch.length);
      for (let i = 0; i < n; i++) mono[i] += ch[i];
    }
    return { samples: mono, sr: state.sampleRate };
  }

  async function ensureCameraScratchAudio(cam) {
    if (cam.hasAudio === false) return { hasAudio: false, rmsDb: -120 };
    if (cam.scratchAudio && cam.scratchSr > 0) {
      const sc = L.isAudioSilent(cam.scratchAudio, -65);
      if (sc.silent) {
        cam.hasAudio = false;
        cam.scratchAudio = null;
        cam.scratchSr = 0;
        if (!cam.syncMethod) cam.syncConfidence = 'No Audio';
        return { hasAudio: false, rmsDb: sc.rmsDb };
      }
      cam.hasAudio = true;
      return { hasAudio: true, rmsDb: sc.rmsDb };
    }
    if (!cam.blob) {
      cam.hasAudio = false;
      return { hasAudio: false, rmsDb: -120 };
    }
    try {
      let mono, abufRate;
      if (needsWindowedAudio(cam)) {
        // Huge camera file: read only the first 90 s of its audio instead of the whole file
        const w = await readCamWindow(cam, 0, Math.min(90, cam.duration || 90));
        if (!w || !w.samples.length) throw new Error('no windowed audio');
        mono = w.samples; abufRate = w.sampleRate;
      } else {
        const buf = await cam.blob.arrayBuffer();
        const ctx = ensureAudioCtx();
        const abuf = await ctx.decodeAudioData(buf.slice(0));
        mono = new Float32Array(abuf.getChannelData(0)); abufRate = abuf.sampleRate;
      }
      const sc = L.isAudioSilent(mono, -65);
      if (sc.silent) {
        cam.hasAudio = false;
        cam.scratchAudio = null;
        cam.scratchSr = 0;
        if (!cam.syncMethod) cam.syncConfidence = 'No Audio';
        return { hasAudio: false, rmsDb: sc.rmsDb };
      }
      cam.hasAudio = true;
      cam.scratchAudio = mono;
      cam.scratchSr = abufRate;
      return { hasAudio: true, rmsDb: sc.rmsDb };
    } catch {
      cam.hasAudio = false;
      cam.scratchAudio = null;
      cam.scratchSr = 0;
      if (!cam.syncMethod) cam.syncConfidence = 'No Audio';
      return { hasAudio: false, rmsDb: -120 };
    }
  }

  function getReferenceAudioForCamera(cam) {
    // Prefer the specific speaker mic mapped to this camera (much cleaner for visual speech sync!)
    if (state.micToCam) {
      for (const [trkId, mappedCamId] of Object.entries(state.micToCam)) {
        if (mappedCamId === cam.id && state.buffers[trkId] && state.buffers[trkId][0]) {
          const trk = state.tracks.find(t => t.id === trkId);
          return { samples: state.buffers[trkId][0], sr: state.sampleRate, label: trk ? trk.name : trkId };
        }
      }
    }
    // Smart fallback: match camera index to active non-MainMix speaker mic if names or order correspond
    const activeMics = state.tracks.filter(t => !t.hidden && !t.isMainMix && state.buffers[t.id]);
    const camLower = String(cam.name || '').toLowerCase();
    for (const m of activeMics) {
      const mLower = String(m.name || '').toLowerCase();
      if (mLower.length >= 3 && camLower.includes(mLower)) {
        return { samples: state.buffers[m.id][0], sr: state.sampleRate, label: m.name };
      }
    }
    const camIdx = state.cameras.indexOf(cam);
    if (camIdx >= 0 && camIdx < activeMics.length && activeMics.length >= 2 && !camLower.includes('wide')) {
      const m = activeMics[camIdx];
      return { samples: state.buffers[m.id][0], sr: state.sampleRate, label: m.name };
    }
    const master = getMasterMonoForSync();
    return { samples: master.samples, sr: master.sr, label: 'Master Mix' };
  }

  async function extractCameraVisualEnvelope(cam, fps, maxSec, startSec) {
    fps = fps || 3;
    maxSec = maxSec || 28;
    startSec = Math.max(0, startSec || 0);
    if (cam.visualEnv && cam.visualFlashEnv && cam.visualFps === fps && (cam.visualStart || 0) === startSec && (cam.visualMax || 28) === maxSec) {
      return { motionEnv: cam.visualEnv, flashEnv: cam.visualFlashEnv, fps };
    }
    const dur = Math.max(0, Math.min((cam.duration || 0) - startSec, maxSec));
    const totalFrames = Math.max(2, Math.floor(dur * fps));
    const W = 64, H = 36;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });

    // Use a detached <video> so we never disturb live Multiview playback
    const vid = document.createElement('video');
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = 'auto';
    vid.src = cam.url;

    const waitEvent = (el, ev, ms) => new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; clearTimeout(t); el.removeEventListener(ev, fin); resolve(); } };
      const t = setTimeout(fin, ms || 1200);
      el.addEventListener(ev, fin, { once: true });
    });

    const motionEnv = new Float32Array(totalFrames);
    const flashEnv = new Float32Array(totalFrames);
    let prevLuma = null;
    let prevMean = 0;

    try {
      if (vid.readyState < 1) await waitEvent(vid, 'loadedmetadata', 3000);
      for (let i = 0; i < totalFrames; i++) {
        const targetT = Math.min(Math.max(0, (vid.duration || dur) - 0.02), startSec + i / fps);
        if (Math.abs((vid.currentTime || 0) - targetT) > 0.01) {
          const pSeek = waitEvent(vid, 'seeked', 400);
          vid.currentTime = targetT;
          await pSeek;
        }
        ctx.drawImage(vid, 0, 0, W, H);
        const data = ctx.getImageData(0, 0, W, H).data;
        const luma = new Float32Array(W * H);
        let mean = 0;
        for (let p = 0; p < W * H; p++) {
          const y = 0.299 * data[p * 4] + 0.587 * data[p * 4 + 1] + 0.114 * data[p * 4 + 2];
          luma[p] = y;
          mean += y;
        }
        mean /= (W * H);
        if (prevLuma) {
          let faceMad = 0, faceWeight = 0, fullMad = 0;
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              const p = y * W + x;
              const d = Math.abs(luma[p] - prevLuma[p]);
              fullMad += d;
              // Weight center-upper portrait zone (face/mouth/head) 3x for talking-head speech motion
              const inPortrait = (x >= 16 && x < 48 && y >= 4 && y < 28);
              const w = inPortrait ? 3.0 : 0.5;
              faceMad += d * w;
              faceWeight += w;
            }
          }
          motionEnv[i] = faceMad / Math.max(1, faceWeight);
          flashEnv[i] = Math.abs(mean - prevMean) * 2.5 + (fullMad / (W * H));
        }
        prevLuma = luma;
        prevMean = mean;
        if (i % 20 === 19) { toast('👁 Visual Sync: scanning ' + cam.name + ' (' + Math.round(((i + 1) / totalFrames) * 100) + '%)…'); await new Promise(r => setTimeout(r, 0)); }
      }
    } finally {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
    }

    cam.visualEnv = motionEnv;
    cam.visualFlashEnv = flashEnv;
    cam.visualFps = fps;
    cam.visualStart = startSec;
    cam.visualMax = maxSec;
    return { motionEnv, flashEnv, fps };
  }

  /** Best already-synced camera to use as a picture reference for a silent one. */
  function pickReferenceCamera(cam) {
    const rank = c => (c.syncMethod === 'manual' ? 3 : c.syncConfidence === 'High' ? 3 : c.syncConfidence === 'Medium' ? 2 : 1);
    const ok = state.cameras.filter(c => c !== cam && !c.hidden && c.duration > 5 && (c.syncMethod === 'audio' || c.syncMethod === 'manual' || c.syncMethod === 'inherited') && (c.syncMethod !== 'audio' || c.syncConfidence === 'High' || c.syncConfidence === 'Medium'));
    ok.sort((a, b) => rank(b) - rank(a));
    return ok[0] || null;
  }

  async function visualSyncCamera(cam, opts) {
    opts = opts || {};
    if (!cam || state.tracks.length === 0) return null;
    if (!opts.skipUndo) pushUndo();
    const ref = getReferenceAudioForCamera(cam);
    const refCam = pickReferenceCamera(cam);
    if (!opts.quiet) toast('Visual Sync: scanning ' + cam.name + ' against ' + ref.label + (refCam ? ' + ' + refCam.name + ' picture' : '') + '…');
    // v4.5: a camera that rolled through several takes is scanned around the take (anchored on already-synced cameras), not at the start of its file
    let startSec = 0, maxSec = 28, maxLag = 60, margin = 0;
    const anchors = state.cameras.filter(c => c !== cam && c.shared === cam.shared && (c.syncMethod === 'audio' || c.syncMethod === 'manual' || c.syncMethod === 'inherited')).map(c => -c.offsetSec).sort((a, b) => a - b);
    if (cam.shared && isMultiTake() && anchors.length) {
      margin = 45;
      startSec = Math.max(0, anchors[anchors.length >> 1] - margin);
      maxSec = 90 + 2 * margin; maxLag = 2 * margin + 10;
    }
    const env = await extractCameraVisualEnvelope(cam, 3, maxSec, startSec);
    const estimates = [];
    const resA = L.computeVisualSyncOffset(ref.samples, ref.sr, env.motionEnv, env.fps, { maxLagSec: maxLag, visualFlashEnv: env.flashEnv });
    resA.offsetSec = Math.round((resA.offsetSec - startSec) * 1000) / 1000;
    estimates.push(Object.assign({}, resA, { via: ref.label }));
    // picture-vs-picture against a synced camera: much more reliable than lip-motion vs microphone on a continuous multicam shoot
    if (refCam) {
      try {
        const refStart = Math.max(0, -refCam.offsetSec);
        const refLen = Math.max(8, Math.min(margin ? 90 : 28, (refCam.duration || 0) - refStart));
        const renv = await extractCameraVisualEnvelope(refCam, 3, refLen, refStart);
        const resB = L.computeCrossCamVisualOffset(L.combineMotionFlash(renv.motionEnv, renv.flashEnv), L.combineMotionFlash(env.motionEnv, env.flashEnv), env.fps, {
          refOffsetSec: refCam.offsetSec, refStartSec: refStart, camStartSec: startSec, maxLagSec: maxLag
        });
        estimates.push(Object.assign({}, resB, { via: refCam.name }));
      } catch (err) { console.warn('Camera-to-camera visual sync failed', err); }
    }
    const res = L.combineVisualEstimates(estimates) || resA;
    cam.offsetSec = res.offsetSec;
    cam.syncConfidence = res.label;
    cam.syncMethod = res.method === 'visual-spike' ? 'visual-spike' : 'visual';
    cam.syncVia = res.agreed ? 'mic + camera picture agree' : (estimates.length > 1 ? 'best of mic / camera picture' : 'mic motion');
    if (!opts.skipRender) {
      renderCameraImportCards();
      if (isStudioStep()) {
        renderMultiviewTiles();
        renderVideoTracks();
        updateMulticamMonitors(true);
      }
    }
    if (!opts.quiet) {
      const sign = res.offsetSec >= 0 ? '+' : '';
      toast('👁 Visual Sync ' + cam.name + ': ' + sign + res.offsetSec.toFixed(2) + 's (' + res.label + ' · ' + cam.syncVia + ')' + (res.label === 'Low' ? ' — confirm with Match Playhead (⌖)' : ''));
    }
    return res;
  }

  function nudgeCameraOffset(cam, deltaSec) {
    if (!cam) return;
    pushUndo();
    cam.offsetSec = Math.round(((Number(cam.offsetSec) || 0) + deltaSec) * 1000) / 1000;
    cam.syncConfidence = 'Manual';
    cam.syncMethod = 'manual';
    propagateCamSyncToTakes();
    afterCamOffsetChange();
    renderCameraImportCards();
    if (isStudioStep()) {
      renderMultiviewTiles();
      renderVideoTracks();
      updateMulticamMonitors(true);
    }
  }

  function matchPlayheadSync(cam, masterMarkSec, camMarkSec) {
    if (!cam) return 0;
    pushUndo();
    cam.offsetSec = L.computeMatchPlayheadOffset(masterMarkSec, camMarkSec);
    cam.syncConfidence = 'Manual';
    cam.syncMethod = 'manual';
    propagateCamSyncToTakes();
    afterCamOffsetChange();
    renderCameraImportCards();
    if (isStudioStep()) {
      renderMultiviewTiles();
      renderVideoTracks();
      updateMulticamMonitors(true);
    }
    return cam.offsetSec;
  }

  async function syncSingleCameraSmart(cam) {
    if (!cam || state.tracks.length === 0) return null;
    if (needsWindowedAudio(cam)) {
      try {
        const wres = await syncCameraWindowed(cam);
        if (wres && !wres.silent) {
          pushUndo();
          renderCameraImportCards();
          if (isStudioStep()) { renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true); }
          propagateCamSyncToTakes();
          toast('Audio-synced ' + cam.name + ': ' + (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + 's (' + wres.label + ')');
          return wres;
        }
      } catch (err) { console.warn('Windowed sync failed', err); }
    }
    const master = getMasterMonoForSync();
    const audioInfo = await ensureCameraScratchAudio(cam);
    if (audioInfo.hasAudio && cam.scratchAudio) {
      const res = L.syncAudioOffset(master.samples, master.sr, cam.scratchAudio, cam.scratchSr, { maxLagSec: 60 });
      if (!res.silent) {
        pushUndo();
        cam.offsetSec = res.offsetSec;
        cam.syncConfidence = res.label;
        cam.syncMethod = 'audio';
        renderCameraImportCards();
        if (isStudioStep()) { renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true); }
        toast('Audio-synced ' + cam.name + ': ' + (res.offsetSec >= 0 ? '+' : '') + res.offsetSec.toFixed(2) + 's (' + res.label + ')');
        return Object.assign({ method: 'audio' }, res);
      }
    }
    // Automatic Visual Sync fallback for cameras with no/silent audio!
    return await visualSyncCamera(cam);
  }

  let camSyncBusy = false;
  async function syncAllCameras() {
    if (camSyncBusy) return [];
    camSyncBusy = true;
    try { return await syncAllCamerasRun(); } finally { camSyncBusy = false; }
  }
  async function syncAllCamerasRun() {
    if (state.cameras.length === 0 || state.tracks.length === 0) return [];
    stopPlayback();
    pushUndo();
    toast('Auto-syncing ' + state.cameras.length + ' camera(s)…');
    const master = getMasterMonoForSync();
    const results = [];
    let audioCount = 0, visualCount = 0;

    for (const cam of state.cameras) {
      try {
        if (needsWindowedAudio(cam)) {
          const wres = await syncCameraWindowed(cam);
          if (wres && !wres.silent) {
            audioCount++;
            results.push({ id: cam.id, name: cam.name, offsetSec: cam.offsetSec, label: wres.label, confidence: wres.confidence, method: 'audio' });
            continue;
          }
        }
        const audioInfo = await ensureCameraScratchAudio(cam);
        if (audioInfo.hasAudio && cam.scratchAudio) {
          const res = L.syncAudioOffset(master.samples, master.sr, cam.scratchAudio, cam.scratchSr, { maxLagSec: 60 });
          if (!res.silent) {
            cam.offsetSec = res.offsetSec;
            cam.syncConfidence = res.label;
            cam.syncMethod = 'audio';
            audioCount++;
            results.push({ id: cam.id, name: cam.name, offsetSec: res.offsetSec, label: res.label, confidence: res.confidence, method: 'audio' });
            continue;
          }
        }
        // No audio or silent audio -> automatically run Visual Sync!
        const vres = await visualSyncCamera(cam, { skipRender: true, skipUndo: true, quiet: true });
        visualCount++;
        results.push({ id: cam.id, name: cam.name, offsetSec: vres.offsetSec, label: vres.label, confidence: vres.confidence, method: vres.method });
      } catch (err) {
        console.warn('Sync failed for ' + cam.name, err);
        cam.syncConfidence = 'Low';
        results.push({ id: cam.id, name: cam.name, offsetSec: cam.offsetSec, label: 'Low', error: err.message });
      }
    }

    const silentShared = state.cameras.filter(c => c.shared && c.hasAudio === false && isMultiTake());
    if (silentShared.length) toast(silentShared.map(c => c.name).join(', ') + ': no usable audio in this file — synced by picture; confirm with Match Playhead (⌖) if it looks off');
    const carried = propagateCamSyncToTakes();
    renderCameraImportCards();
    if (isStudioStep()) {
      renderMultiviewTiles();
      renderVideoTracks();
      updateMulticamMonitors(true);
    }
    const parts = [];
    if (carried > 0) parts.push('carried to ' + state.takes.length + ' takes');
    if (audioCount > 0) parts.push(audioCount + ' audio');
    if (visualCount > 0) parts.push(visualCount + ' visual (no audio)');
    toast('Synced ' + results.length + ' camera(s)' + (parts.length ? ' (' + parts.join(', ') + ')' : '') + '!');
    return results;
  }

  // Match Playhead Modal (manual visual lock for silent/tricky cameras) — v4.5: side-by-side with an already-synced camera
  let matchModalCam = null;
  let matchPreviewVid = null;
  let matchRefVid = null;
  let matchPlayTimer = null, matchPlayRaf = null, matchPlaySrc = null;
  function stopMatchPreviewPlay() {
    clearTimeout(matchPlayTimer); matchPlayTimer = null;
    if (matchPlayRaf) { cancelAnimationFrame(matchPlayRaf); matchPlayRaf = null; }
    if (matchPlaySrc) { try { matchPlaySrc.stop(); matchPlaySrc.disconnect(); } catch {} matchPlaySrc = null; }
    try { if (matchPreviewVid) matchPreviewVid.pause(); if (matchRefVid) matchRefVid.pause(); } catch {}
  }
  function openMatchPlayheadModal(cam) {
    if (!cam) return;
    stopPlayback();
    stopMatchPreviewPlay();
    matchModalCam = cam;
    const modal = $('matchSyncModal');
    if (!modal) return;
    const refCam = pickReferenceCamera(cam) || state.cameras.find(c => c !== cam && !c.hidden && c.videoEl) || null;
    $('matchSyncTitle').textContent = '🎯 Match Playhead — ' + cam.name;
    const slider = $('matchCamSlider');
    const maxD = Math.max(0.1, (cam.duration || 60) - 0.04);
    slider.max = maxD.toFixed(2);          // the scrubber always spans the camera's FULL length
    slider.step = '0.04';
    const guess = L.clamp((state.playheadSrc || 0) - (cam.offsetSec || 0), 0, maxD);
    const initCamT = L.clamp(cam.syncMethod && cam.syncMethod !== 'none' ? guess : (cam.videoEl.currentTime || 0), 0, maxD);
    slider.value = initCamT.toFixed(2);
    $('matchCamTimeInput').value = initCamT.toFixed(2);
    $('matchMasterTimeInput').value = (state.playheadSrc || 0).toFixed(2);

    const mkVid = c => { const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = c.url; return v; };
    for (const v of [matchPreviewVid, matchRefVid]) { if (v) { v.pause(); v.removeAttribute('src'); v.load(); } }
    matchPreviewVid = mkVid(cam);
    matchRefVid = refCam ? mkVid(refCam) : null;
    $('matchRefPane').hidden = false;
    $('matchRefTitle').textContent = refCam ? 'Reference · ' + refCam.name + (refCam.syncMethod ? ' (' + (refCam.syncMethod === 'manual' ? 'manual' : refCam.syncConfidence || refCam.syncMethod) + ' sync)' : '') : 'Reference · master audio (no other camera loaded)';
    $('matchCamTitle').textContent = 'This camera · ' + cam.name;
    $('matchSuggestBtn').hidden = !refCam;

    const curCamT = () => L.clamp(parseFloat($('matchCamTimeInput').value) || 0, 0, maxD);
    const curMasterT = () => Math.max(0, parseFloat($('matchMasterTimeInput').value) || 0);
    const seekVid = (v, t) => new Promise(resolve => {
      if (!v) return resolve();
      const done = () => { v.removeEventListener('seeked', done); resolve(); };
      v.addEventListener('seeked', done);
      setTimeout(done, 700);
      const go = () => { try { v.currentTime = L.clamp(t, 0, Math.max(0, (v.duration || t) - 0.02)); } catch { resolve(); } };
      if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
    });
    const paintVid = (cv, v) => {
      if (!cv) return;
      const cctx = cv.getContext('2d');
      cctx.fillStyle = '#090a10'; cctx.fillRect(0, 0, cv.width, cv.height);
      if (v && v.readyState >= 2) drawVideoFit(cctx, v, cv.width, cv.height, 'fit');
    };
    const paintMasterWave = () => {
      const cv = $('matchRefCanvas'); if (!cv) return;
      const cctx = cv.getContext('2d');
      cctx.fillStyle = '#090a10'; cctx.fillRect(0, 0, cv.width, cv.height);
      const m = getMasterMonoForSync(); const mT = curMasterT();
      const span = 8, s0 = Math.max(0, Math.floor((mT - span / 2) * m.sr)), n = Math.floor(span * m.sr);
      const mid = cv.height / 2;
      cctx.fillStyle = '#6aa8ff';
      for (let x = 0; x < cv.width; x++) {
        const a = s0 + Math.floor((x / cv.width) * n), b = Math.max(a + 1, s0 + Math.floor(((x + 1) / cv.width) * n));
        let mx = 0; for (let i = a; i < b && i < m.samples.length; i += 4) { const v = Math.abs(m.samples[i]); if (v > mx) mx = v; }
        const h = Math.max(1, Math.min(mid - 4, mx * mid * 2.2));
        cctx.fillRect(x, mid - h, 1, h * 2);
      }
      cctx.strokeStyle = '#ffb84d'; cctx.beginPath(); cctx.moveTo(cv.width / 2 + 0.5, 0); cctx.lineTo(cv.width / 2 + 0.5, cv.height); cctx.stroke();
      cctx.fillStyle = '#c7ccd9'; cctx.font = '12px ui-monospace, Menlo, monospace'; cctx.fillText('master audio ±4 s around ' + L.fmtTime(mT, true), 8, 16);
    };
    const refreshTimes = () => {
      const t = L.matchPreviewTimes(curMasterT(), refCam ? refCam.offsetSec : 0, curCamT());
      slider.value = t.camTime.toFixed(2);
      $('matchComputedOffset').textContent = 'Offset: ' + (t.offsetSec >= 0 ? '+' : '') + t.offsetSec.toFixed(2) + 's';
      $('matchRefTime').textContent = refCam ? refCam.name + ' @ ' + L.fmtTime(Math.max(0, t.refTime), true) : '';
      $('matchCamTimeLabel').textContent = L.fmtRulerTime(t.camTime, 1) + ' / ' + L.fmtRulerTime(cam.duration || 0, 1);
      return t;
    };
    const redraw = async () => {
      const t = refreshTimes();
      await Promise.all([seekVid(matchPreviewVid, t.camTime), refCam ? seekVid(matchRefVid, t.refTime) : Promise.resolve()]);
      paintVid($('matchSyncCanvas'), matchPreviewVid);
      if (refCam) paintVid($('matchRefCanvas'), matchRefVid); else paintMasterWave();
    };
    const setCamT = t => { $('matchCamTimeInput').value = L.clamp(t, 0, maxD).toFixed(2); return redraw(); };
    modal._matchSetCamT = setCamT;   // exposed for tests

    slider.oninput = () => { $('matchCamTimeInput').value = parseFloat(slider.value).toFixed(2); redraw(); };
    $('matchCamTimeInput').onchange = () => redraw();
    $('matchCamPrevF').onclick = () => setCamT(L.nudgeCamTime(curCamT(), -0.04, cam.duration));
    $('matchCamNextF').onclick = () => setCamT(L.nudgeCamTime(curCamT(), 0.04, cam.duration));
    for (const b of modal.querySelectorAll('[data-match-nudge]')) b.onclick = () => setCamT(L.nudgeCamTime(curCamT(), Number(b.dataset.matchNudge), cam.duration));
    $('matchMasterTimeInput').oninput = redraw;
    $('matchUsePlayheadBtn').onclick = () => { $('matchMasterTimeInput').value = (state.playheadSrc || 0).toFixed(2); redraw(); };

    // ▶ Play 3 s: both pictures + the master audio, so you can SEE and HEAR whether the two angles move together
    $('matchPlay3Btn').onclick = async () => {
      stopMatchPreviewPlay();
      const t = refreshTimes();
      await Promise.all([seekVid(matchPreviewVid, t.camTime), refCam ? seekVid(matchRefVid, t.refTime) : Promise.resolve()]);
      const ctx = ensureAudioCtx(), m = getMasterMonoForSync();
      const n = Math.min(Math.round(3 * m.sr), Math.max(0, m.samples.length - Math.floor(curMasterT() * m.sr)));
      if (n > 0) {
        const ab = ctx.createBuffer(1, n, m.sr);
        ab.getChannelData(0).set(m.samples.subarray(Math.floor(curMasterT() * m.sr), Math.floor(curMasterT() * m.sr) + n));
        matchPlaySrc = ctx.createBufferSource(); matchPlaySrc.buffer = ab;
        const g = ctx.createGain(); g.gain.value = 0.8; matchPlaySrc.connect(g).connect(ctx.destination);
        matchPlaySrc.start();
      }
      try { matchPreviewVid.play(); if (refCam) matchRefVid.play(); } catch {}
      const t0 = performance.now();
      const frame = () => {
        paintVid($('matchSyncCanvas'), matchPreviewVid);
        if (refCam) paintVid($('matchRefCanvas'), matchRefVid);
        if (performance.now() - t0 < 3000) matchPlayRaf = requestAnimationFrame(frame);
      };
      frame();
      modal.dataset.playing = '1';
      matchPlayTimer = setTimeout(() => { stopMatchPreviewPlay(); modal.dataset.playing = '0'; redraw(); }, 3000);
    };

    // ✨ Suggest: correlate this camera's picture with the synced camera's picture around the playhead
    $('matchSuggestBtn').onclick = async () => {
      if (!refCam) return;
      const btn = $('matchSuggestBtn'); btn.disabled = true;
      try {
        toast('Comparing ' + cam.name + ' with ' + refCam.name + '…');
        const mT = curMasterT();
        const refT = Math.max(0, mT - refCam.offsetSec - 5);
        const margin = 45, refLen = Math.min(40, Math.max(10, (refCam.duration || 0) - refT));
        const guessCam = L.clamp(mT - (cam.offsetSec || 0), 0, maxD);
        const camStart = Math.max(0, guessCam - 5 - margin);
        const renv = await extractCameraVisualEnvelope(refCam, 3, refLen, refT);
        const cenv = await extractCameraVisualEnvelope(cam, 3, refLen + 2 * margin, camStart);
        const res = L.computeCrossCamVisualOffset(L.combineMotionFlash(renv.motionEnv, renv.flashEnv), L.combineMotionFlash(cenv.motionEnv, cenv.flashEnv), cenv.fps, { refOffsetSec: refCam.offsetSec, refStartSec: refT, camStartSec: camStart, maxLagSec: 2 * margin + 10 });
        const camT = mT - res.offsetSec;
        if (camT >= 0 && camT <= maxD) { await setCamT(camT); toast('✨ Suggested ' + L.fmtRulerTime(camT, 1) + ' (' + res.label + ' confidence) — check with ▶ Play 3 s, nudge if needed, then Lock Sync'); }
        else toast('Could not find a matching moment in this camera — scrub manually');
      } catch (err) { toast('Suggestion failed: ' + err.message); }
      btn.disabled = false;
    };

    const closeModal = () => {
      stopMatchPreviewPlay();
      modal.hidden = true;
      matchModalCam = null;
      for (const v of [matchPreviewVid, matchRefVid]) { if (v) { v.pause(); v.removeAttribute('src'); v.load(); } }
      matchPreviewVid = null; matchRefVid = null;
    };
    $('matchSyncCloseBtn').onclick = closeModal;
    $('matchSyncCancelBtn').onclick = closeModal;
    $('matchSyncLockBtn').onclick = () => {
      const mT = curMasterT();
      const cT = curCamT();
      const off = matchPlayheadSync(matchModalCam, mT, cT);
      toast('🎯 Locked ' + matchModalCam.name + ' sync to ' + (off >= 0 ? '+' : '') + off.toFixed(2) + 's' + (isMultiTake() ? ' — carried to the other takes' : ''));
      closeModal();
    };

    modal.hidden = false;
    redraw();
  }

  function playSyncCheck(cam) {
    stopSyncCheck();
    stopPlayback();
    if (!cam.scratchAudio) {
      ensureCameraScratchAudio(cam).then(() => playSyncCheck(cam)).catch(e => toast('Cannot decode cam audio: ' + e.message));
      return;
    }
    const ctx = ensureAudioCtx();
    const master = getMasterMonoForSync();
    const startMaster = state.playheadSrc;
    const startCam = startMaster - cam.offsetSec;
    const dur = 3.0;

    // Play master on Left, camera scratch on Right (or mixed mono) for 3s so echo is immediately audible
    const mBuf = ctx.createBuffer(1, Math.min(master.samples.length, Math.round(dur * master.sr)), master.sr);
    const mOff = Math.max(0, Math.floor(startMaster * master.sr));
    const mSlice = master.samples.subarray(mOff, mOff + mBuf.length);
    mBuf.getChannelData(0).set(mSlice);
    const mSrc = ctx.createBufferSource();
    mSrc.buffer = mBuf;
    const mGain = ctx.createGain(); mGain.gain.value = 0.6;
    mSrc.connect(mGain).connect(ctx.destination);
    mSrc.start(0);
    syncCheckSources.push(mSrc);

    if (startCam >= 0 && startCam < cam.scratchAudio.length / cam.scratchSr) {
      const cOff = Math.floor(startCam * cam.scratchSr);
      const cLen = Math.min(cam.scratchAudio.length - cOff, Math.round(dur * cam.scratchSr));
      if (cLen > 0) {
        const cBuf = ctx.createBuffer(1, cLen, cam.scratchSr);
        cBuf.getChannelData(0).set(cam.scratchAudio.subarray(cOff, cOff + cLen));
        const cSrc = ctx.createBufferSource();
        cSrc.buffer = cBuf;
        const cGain = ctx.createGain(); cGain.gain.value = 0.6;
        cSrc.connect(cGain).connect(ctx.destination);
        cSrc.start(0);
        syncCheckSources.push(cSrc);
      }
    }
    toast('Playing Master + ' + cam.name + ' together for 3s (nudge if you hear echo)');
  }

  function stopSyncCheck() {
    for (const s of syncCheckSources) { try { s.stop(); s.disconnect(); } catch {} }
    syncCheckSources = [];
  }

  // =========================================================================
  // Phase 2: Multicam Monitor, Multiview, Live 1–5 Switching & Camera Cuts Lane
  // =========================================================================
  function drawVideoFit(ctx, videoEl, W, H, fit) {
    const vw = videoEl.videoWidth || W, vh = videoEl.videoHeight || H;
    const scale = fit === 'fit' ? Math.min(W / vw, H / vh) : Math.max(W / vw, H / vh);
    const dw = vw * scale, dh = vh * scale;
    ctx.drawImage(videoEl, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }

  // v4.6: last-good-frame hold for the LIVE monitors — while the active <video> is seeking / re-buffering the
  // monitor keeps showing the previous decoded frame (overlays + captions are still drawn fresh on top), so
  // scrubbing and starting playback never flash black or a "Seeking…" card.
  const monitorHold = new WeakMap();
  function holdFor(canvas) {
    let h = monitorHold.get(canvas);
    if (!h) { const c = document.createElement('canvas'); h = { c, ctx: c.getContext('2d'), has: false, camId: null }; monitorHold.set(canvas, h); }
    if (h.c.width !== canvas.width || h.c.height !== canvas.height) { h.c.width = canvas.width; h.c.height = canvas.height; h.has = false; }
    return h;
  }
  const monitorStats = { live: 0, hold: 0, pending: 0, outside: 0 };
  function drawMulticamFrameOnCtx(ctx, W, H, srcTime, includeOverlays, hold) {
    const held = hold ? holdFor(ctx.canvas) : null;
    if (!held || !held.has) { ctx.fillStyle = '#09090e'; ctx.fillRect(0, 0, W, H); }
    const fallback = state.cameras[0] ? state.cameras[0].id : null;
    const activeCamId = L.getCameraAtTime(state.cameraCuts, srcTime, fallback);
    const cam = state.cameras.find(c => c.id === activeCamId) || state.cameras[0];
    if (!cam) return null;

    const camTime = srcTime - cam.offsetSec;
    const tIn = Number(cam.trimIn) || 0;
    const tOut = Number(cam.trimOut) || 0;
    const activeEnd = Math.max(tIn, (cam.duration || 0) - tOut);
    const inRange = !cam.hidden && camTime >= tIn - 0.05 && camTime <= activeEnd + 0.05;

    const frameMode = L.chooseMonitorFrame({ inRange: !cam.hidden && inRange, readyState: cam.videoEl.readyState, seeking: !!cam.videoEl.seeking, hasHeld: !!(held && held.has) });
    monitorStats[frameMode]++;
    if (frameMode === 'live' || frameMode === 'hold') {
      if (frameMode === 'live') {
        ctx.fillStyle = '#09090e'; ctx.fillRect(0, 0, W, H);
        if (!drawGradedVideo(ctx, cam, W, H)) drawVideoFit(ctx, cam.videoEl, W, H, cam.fit);
        if (held) { held.ctx.drawImage(ctx.canvas, 0, 0); held.has = true; held.camId = cam.id; }
      } else {
        ctx.drawImage(held.c, 0, 0);
      }
      // Optional visual fade-in / fade-out from black
      const fIn = Number(cam.fadeIn) || 0, fOut = Number(cam.fadeOut) || 0;
      let blackAlpha = 0;
      if (fIn > 0.01 && (camTime - tIn) < fIn) blackAlpha = Math.max(blackAlpha, 1 - L.clamp((camTime - tIn) / fIn, 0, 1));
      if (fOut > 0.01 && (activeEnd - camTime) < fOut) blackAlpha = Math.max(blackAlpha, 1 - L.clamp((activeEnd - camTime) / fOut, 0, 1));
      if (blackAlpha > 0.005) { ctx.fillStyle = 'rgba(0,0,0,' + blackAlpha.toFixed(3) + ')'; ctx.fillRect(0, 0, W, H); }
    } else if (frameMode === 'pending') {
      ctx.fillStyle = '#14141f';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#9a9ab0';
      ctx.font = '600 ' + Math.round(H * 0.036) + 'px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Loading ' + cam.name + '…', W / 2, H / 2);
    } else {
      if (held) { ctx.fillStyle = '#09090e'; ctx.fillRect(0, 0, W, H); }
      ctx.fillStyle = '#151520';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#9a9ab0';
      ctx.font = '600 ' + Math.round(H * 0.04) + 'px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(cam.name + (cam.hidden ? ' — hidden' : (' — outside clip range (' + L.fmtTime(srcTime, true) + ')')), W / 2, H / 2);
    }

    if (includeOverlays) {
      if (state.mediaInserts.length) drawInsertsOnCtx(ctx, W, H, srcTime);
      drawCardOverlays(ctx, W, H, null, false);
      const outT = masterCache ? L.mapSourceToOutput(srcTime, masterCache.segments) : srcTime;
      drawGraphicsOnCtx(ctx, W, H, outT);
      drawCaptionOnCtx(ctx, W, H, outT);
    }
    return cam;
  }

  function renderMultiviewTiles() {
    const grid = $('multiviewGrid');
    grid.innerHTML = '';
    const activeCamId = L.getCameraAtTime(state.cameraCuts, state.playheadSrc, state.cameras[0]?.id);

    state.cameras.forEach((cam, idx) => {
      const tile = document.createElement('div');
      tile.className = 'mv-tile' + (cam.id === activeCamId ? ' active' : '');
      tile.dataset.camId = cam.id;

      const vw = document.createElement('div');
      vw.className = 'mv-vid-wrap';
      vw.onclick = () => recordCameraSwitch(cam.id);

      // Attach live <video> element directly into tile
      cam.videoEl.muted = true;
      vw.appendChild(cam.videoEl);

      const keyBadge = document.createElement('span');
      keyBadge.className = 'mv-key';
      keyBadge.textContent = String(idx + 1);
      const nameLbl = document.createElement('span');
      nameLbl.className = 'mv-name';
      nameLbl.textContent = cam.name;
      vw.append(keyBadge, nameLbl);

      const nudge = document.createElement('div');
      nudge.className = 'mv-chip-row';
      const chip = document.createElement('button');
      const isSynced = !!(cam.syncConfidence && cam.syncConfidence !== 'Unsynced');
      chip.className = 'mv-offset-chip' + (isSynced ? ' synced' : '');
      chip.textContent = (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + ' s' + (isSynced ? ' ✓' : '');
      chip.title = 'Click to nudge sync offset, Match Playhead, or Visual Sync (Alt+←/→ nudges selected camera)';
      chip.onclick = e => {
        e.stopPropagation();
        state.selectedCamId = cam.id;
        renderInspector();
        openCamNudgePopover(cam, chip);
      };
      nudge.append(chip);
      tile.append(vw, nudge);
      grid.appendChild(tile);
    });
  }

  function updateMulticamMonitors(forceSeek) {
    if (state.cameras.length === 0) { updateAudioOnlyMonitor(); return; }
    const srcT = state.playheadSrc;
    syncInsertVideos(srcT, !!forceSeek);
    const activeCamId = L.getCameraAtTime(state.cameraCuts, srcT, state.cameras[0].id);

    for (const cam of state.cameras) {
      const targetT = L.clamp(srcT - cam.offsetSec, 0, Math.max(0, cam.duration - 0.02));
      const inRange = srcT >= cam.offsetSec && srcT <= cam.offsetSec + cam.duration;
      if (state.playing) {
        if (inRange) {
          const v = cam.videoEl;
          if (v.paused) {
            // v4.6: the scrub already parked the video on this frame — a second seek here is what blanked the picture at play start
            v._pendingSeek = null;
            if (L.needsCamSeek(v.currentTime, targetT, 0.06) && !v.seeking) v.currentTime = targetT;
            v.playbackRate = state.playbackRate;
            v._playAt = performance.now();
            v.play().catch(() => {});
          } else {
            const err = v.currentTime - targetT;
            const act = L.camResyncAction({ err, msSincePlay: performance.now() - (v._playAt || 0), seeking: v.seeking });
            if (act === 'seek') {
              v.currentTime = targetT;
              v.playbackRate = state.playbackRate;
              v._playAt = performance.now();
            } else if (act === 'nudge') {
              // Smooth micro-nudge absorbs <video>.play() startup latency without stutter (stronger while catching up from a cold start)
              const k = Math.abs(err) > 0.1 ? 0.08 : 0.03;
              v.playbackRate = L.clamp(state.playbackRate * (err > 0 ? 1 - k : 1 + k), 0.5, 2.0);
            } else if (v.playbackRate !== state.playbackRate) {
              v.playbackRate = state.playbackRate;
            }
          }
        } else {
          if (!cam.videoEl.paused) cam.videoEl.pause();
          // Pre-seek cameras within 0.5s of entering range so frame 0 is decoded and instant
          if (srcT < cam.offsetSec && (cam.offsetSec - srcT) <= 0.5 && cam.videoEl.currentTime > 0.03) {
            try { cam.videoEl.currentTime = 0; } catch {}
          }
        }
      } else {
        if (!cam.videoEl.paused) cam.videoEl.pause();
        if (cam.videoEl.playbackRate !== state.playbackRate) cam.videoEl.playbackRate = state.playbackRate;
        if (forceSeek && L.needsCamSeek(cam.videoEl.currentTime, targetT, 0.015)) {
          // coalesce scrub seeks: one in flight at a time, the newest target is applied when it lands ('seeked')
          if (cam.videoEl.seeking) cam.videoEl._pendingSeek = targetT;
          else { try { cam.videoEl.currentTime = targetT; } catch {} }
        }
      }
    }

    // Update red tally borders
    for (const tile of document.querySelectorAll('.mv-tile')) {
      tile.classList.toggle('active', tile.dataset.camId === activeCamId);
    }

    // Draw Program Monitor
    const cv = $('pgmCanvas');
    const ctx = cv.getContext('2d');
    const activeCam = drawMulticamFrameOnCtx(ctx, cv.width, cv.height, srcT, true, true);
    if (activeCam) {
      const idx = state.cameras.indexOf(activeCam) + 1;
      $('pgmBadge').textContent = 'PGM · ' + formatCamLabel(activeCam, idx - 1);
      if (pgmFloat.on) $('pgmFloatCam').textContent = formatCamLabel(activeCam, idx - 1);
    }
    drawFsPreview();
    drawGradeCompareCanvases();
  }

  function recordCameraSwitch(camId) {
    if (state.cameras.length === 0) return;
    pushUndo();
    state.cameraCuts = L.setCameraSwitchAtTime(state.cameraCuts, state.playheadSrc, camId, state.duration);
    renderCamLane();
    updateMulticamMonitors(false);
    const idx = state.cameras.findIndex(c => c.id === camId) + 1;
    toast('Switched to Cam ' + idx + ' at ' + L.fmtTime(state.playheadSrc, true));
  }

  function renderCamLane() {
    if (state.cameras.length === 0) return;
    const w = getTimelinePixelWidth();
    const wrap = $('camLaneSegments');
    wrap.style.width = w + 'px';
    wrap.innerHTML = '';

    const cuts = L.normalizeCameraCuts(state.cameraCuts, state.duration, state.cameras[0].id);
    state.cameraCuts = cuts;
    $('camCutCountPill').textContent = cuts.length + (cuts.length === 1 ? ' angle' : ' switches');

    for (let i = 0; i < cuts.length; i++) {
      const c = cuts[i];
      const nextStart = (i + 1 < cuts.length) ? cuts[i + 1].start : state.duration;
      const cam = state.cameras.find(x => x.id === c.camId) || state.cameras[0];
      const camIdx = state.cameras.indexOf(cam) + 1;
      const x0 = srcTimeToX(c.start, w);
      const x1 = srcTimeToX(nextStart, w);

      const seg = document.createElement('div');
      seg.className = 'cam-seg';
      seg.style.left = x0 + 'px';
      seg.style.width = Math.max(22, x1 - x0 - 2) + 'px';
      seg.style.background = cam.color;
      seg.title = 'Cam ' + camIdx + ' (' + cam.name + ') · Click to cycle camera';

      const lbl = document.createElement('span');
      lbl.textContent = 'C' + camIdx + ' ' + cam.name;
      seg.appendChild(lbl);

      // Click segment to cycle to next camera
      seg.onclick = e => {
        if (e.target.classList.contains('seg-del') || e.target.classList.contains('cam-seg-handle')) return;
        pushUndo();
        const nextCam = state.cameras[(camIdx) % state.cameras.length];
        c.camId = nextCam.id;
        state.cameraCuts = L.normalizeCameraCuts(state.cameraCuts, state.duration, state.cameras[0].id);
        renderCamLane();
        updateMulticamMonitors(false);
      };

      // Delete/merge switch (for switches after index 0)
      if (i > 0) {
        const del = document.createElement('button');
        del.className = 'seg-del';
        del.textContent = '×';
        del.title = 'Delete this camera cut';
        del.onclick = e => {
          e.stopPropagation();
          pushUndo();
          state.cameraCuts = L.normalizeCameraCuts(state.cameraCuts.filter(x => x.id !== c.id), state.duration, state.cameras[0].id);
          renderCamLane();
          updateMulticamMonitors(false);
        };
        seg.appendChild(del);

        // Drag left edge handle to trim cut timing
        const handle = document.createElement('div');
        handle.className = 'cam-seg-handle';
        handle.title = 'Drag to trim camera cut timing';
        handle.onpointerdown = e => {
          e.stopPropagation();
          pushUndo();
          const startX = e.clientX;
          const dragSpan = viewSpan();
          const origStart = c.start;
          const minT = cuts[i - 1].start + 0.15;
          const maxT = nextStart - 0.15;
          const onMove = ev => {
            const dx = ev.clientX - startX;
            const dt = (dx / w) * dragSpan;
            c.start = Math.round(L.clamp(origStart + dt, minT, maxT) * 100) / 100;
            renderCamLane();
            updateMulticamMonitors(true);
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        };
        seg.appendChild(handle);
      }
      wrap.appendChild(seg);
    }

    // Show audio ripple-cut overlays on top of Camera Cuts lane
    for (const ac of state.cuts) {
      const ov = document.createElement('div');
      ov.className = 'cam-cut-overlay';
      ov.style.left = srcTimeToX(ac.start, w) + 'px';
      ov.style.width = Math.max(2, srcTimeToX(ac.end, w) - srcTimeToX(ac.start, w)) + 'px';
      wrap.appendChild(ov);
    }
  }

  function refreshAutoSwitchMicMap() {
    const rows = $('micMapRows');
    const wideSel = $('wideCamSel');
    if (!rows || !wideSel) return;
    rows.innerHTML = '';
    wideSel.innerHTML = '<option value="">None</option>';
    state.cameras.forEach((c, i) => {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = formatCamLabel(c, i);
      wideSel.appendChild(opt);
    });
    if (!state.autoSwitch.wideCamId && state.cameras.length >= 3) {
      state.autoSwitch.wideCamId = state.cameras[2].id;
    }
    wideSel.value = state.autoSwitch.wideCamId || '';

    // v6.2: drop mappings to cameras that are gone; links win; default-map only real speaker mics (never Main Mix,
    // silent channels or imported extras) and never onto the Wide / Safety camera
    const camIdSet = new Set(state.cameras.map(c => c.id));
    for (const k of Object.keys(state.micToCam)) if (state.micToCam[k] && !camIdSet.has(state.micToCam[k])) delete state.micToCam[k];
    for (const c of state.cameras) { const lt = linkedTrackOf(c); if (lt && !lt.isExtra && !lt.isMainMix && !state.micToCam[lt.id]) state.micToCam[lt.id] = c.id; }
    const activeMics = state.tracks.filter(t => !t.hidden && !t.isMainMix);
    const takenCams = new Set(Object.values(state.micToCam).filter(Boolean));
    const freeCams = state.cameras.filter(c => c.id !== state.autoSwitch.wideCamId && !takenCams.has(c.id));
    activeMics.forEach((trk) => {
      if (!(trk.id in state.micToCam) && !trk.isSilent && !trk.isExtra && freeCams.length) {
        state.micToCam[trk.id] = freeCams.shift().id;
      }
      const item = document.createElement('div');
      item.className = 'mic-map-item';
      const lbl = document.createElement('span');
      lbl.textContent = trk.name + ' →';
      const sel = document.createElement('select');
      sel.innerHTML = '<option value="">Unassigned</option>';
      state.cameras.forEach((c, ci) => {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = formatCamLabel(c, ci);
        sel.appendChild(opt);
      });
      sel.value = state.micToCam[trk.id] || '';
      sel.onchange = () => { state.micToCam[trk.id] = sel.value; };
      item.append(lbl, sel);
      rows.appendChild(item);
    });
  }

  function runAutoSwitch() {
    if (state.cameras.length === 0) return [];
    pushUndo();
    state.autoSwitch.wideCamId = $('wideCamSel').value;
    state.autoSwitch.minHoldSec = Number($('minHoldInput').value) || 2.5;
    state.autoSwitch.thresholdDb = Number($('threshDbInput').value) || -42;
    state.autoSwitch.overlapSec = Number($('overlapSecInput').value) || 1.0;
    const mh = $('maxHoldInput') ? Number(String($('maxHoldInput').value).replace(',', '.')) : 0;
    state.autoSwitch.maxHoldSec = mh > 0 ? mh : 0;

    const generated = L.autoSwitchFromMics(state.tracks, state.buffers, {
      sampleRate: state.sampleRate, duration: state.duration
    }, {
      micToCam: state.micToCam,
      wideCamId: state.autoSwitch.wideCamId || null,
      minHoldSec: state.autoSwitch.minHoldSec,
      thresholdDb: state.autoSwitch.thresholdDb,
      overlapSec: state.autoSwitch.overlapSec,
      maxHoldSec: state.autoSwitch.maxHoldSec,
      camIds: state.cameras.filter(c => !c.hidden).map(c => c.id)
    });

    if (generated.length === 0) {
      toast('Assign at least one active mic to a camera first');
      return [];
    }
    state.cameraCuts = generated;
    renderCamLane();
    updateMulticamMonitors(false);
    toast('Generated ' + generated.length + ' camera cuts from the speaker mics' + (state.autoSwitch.maxHoldSec > 0 ? ' · max ' + state.autoSwitch.maxHoldSec + ' s per shot' : '') + '!');
    return generated;
  }

  // =========================================================================
  // Master Mix & Clean Limiter Cache
  // =========================================================================
  function getEffectiveTracksForMix() {
    if (state.mixMode === 'main' && state.tracks.some(t => t.isMainMix)) {
      return state.tracks.map(t => Object.assign({}, t, { hidden: !t.isMainMix, muted: !t.isMainMix, solo: false }));
    }
    return state.tracks;
  }

  // ---- v4.5: live mix while playing -------------------------------------------------
  function liveStemTracks() { return state.tracks.filter(t => (!t.hidden || t.isMainMix) && state.buffers[t.id] && state.buffers[t.id].length > 0); }
  function bufVersionOf(trk) {
    const chs = state.buffers[trk.id];
    if (!chs) return 0;
    let v = bufVersions.get(chs);
    if (!v) { v = ++bufVerN; bufVersions.set(chs, v); }
    return v;
  }
  function currentStemSig() { return LM.stemSignature(liveStemTracks(), renderCuts(), state.duration, state.sampleRate, bufVersionOf); }
  function liveMemoryOk() {
    let ch = 0;
    for (const t of liveStemTracks()) ch += state.buffers[t.id].length > 1 ? 2 : 1;
    return ch * Math.round(state.duration * (state.sampleRate || 48000)) * 4 < 1.6e9;
  }
  let liveAgc = { sig: '', map: null };
  /** v6.3: streaming live engine — per-track stems rendered ~3 s at a time right ahead of the playhead. */
  function createLiveStreamEngine(ctx) {
    const trks = liveStemTracks();
    if (!trks.length || !(state.duration > 0)) return null;
    const sig = currentStemSig();
    if (liveAgc.sig !== sig) liveAgc = { sig, map: new Map() };
    const agc = liveAgc.map;
    const sr = state.sampleRate || 48000;
    const cuts = renderCuts();
    const totalFrames = Math.round(L.computeKeptSegments(state.duration, cuts).outputDuration * sr);
    const ids = trks.map(t => t.id);
    const render = (f0, f1) => {
      const items = [];
      for (const id of ids) {
        const trk = state.tracks.find(t => t.id === id);
        const chs = state.buffers[id];
        if (!trk || !chs || !chs.length) continue;
        const neutral = Object.assign({}, trk, { gainDb: 0, muted: false, solo: false, hidden: false });
        const r = L.renderMix([neutral], state.buffers, { sampleRate: sr, duration: state.duration, cuts, outRange: [f0, f1], autoGainCache: agc });
        const n = r.left.length;
        if (!n) continue;
        const stereo = chs.length > 1;
        const ab = ctx.createBuffer(stereo ? 2 : 1, n, sr);
        ab.copyToChannel(r.left, 0);
        if (stereo) ab.copyToChannel(r.right, 1);
        items.push({ id, buffer: ab });
      }
      return items;
    };
    return LM.createStreaming(ctx, { trackIds: ids, sampleRate: sr, totalFrames, render, stemSig: sig, firstSec: 1.0, chunkSec: 3.0, leadSec: 4.0 });
  }
  function ensureLiveStems(ctx) {
    const sig = currentStemSig();
    if (liveStems && liveStems.sig === sig && liveStems.ctx === ctx) return liveStems;
    liveStems = null;
    const items = [];
    for (const trk of liveStemTracks()) {
      const neutral = Object.assign({}, trk, { gainDb: 0, muted: false, solo: false, hidden: false });
      const r = L.renderMix([neutral], state.buffers, { sampleRate: state.sampleRate, duration: state.duration, cuts: renderCuts() });
      const stereo = state.buffers[trk.id].length > 1;
      const ab = ctx.createBuffer(stereo ? 2 : 1, Math.max(1, r.left.length), r.sampleRate);
      ab.copyToChannel(r.left, 0);
      if (stereo) ab.copyToChannel(r.right, 1);
      items.push({ id: trk.id, buffer: ab });
    }
    liveStems = { sig, ctx, items };
    return liveStems;
  }
  function liveAppliedGainDb() {
    const mode = state.mastering.masterMode || 'limiter';
    return (mode !== 'limiter' && masterCache && isFinite(masterCache.gainAppliedDb)) ? masterCache.gainAppliedDb : null;
  }
  /** Pushes the current gains / mute / solo / mix mode / master settings into the playing graph. Returns true when handled live. */
  function applyLiveMix(afterRebuild) {
    if (!liveEngine || !state.playing) return false;
    if (liveEngine.stemSig !== currentStemSig()) {
      if (!afterRebuild) return false;                 // structural edit (cuts, clips, Auto-Level…): reseat the graph from the current position
      startPlayback(state.playbackRate);
      return true;
    }
    liveEngine.update(getEffectiveTracksForMix(), state.mastering, liveAppliedGainDb());
    return true;
  }

  // ---- v6.3: responsive playback. While the streaming live engine plays, edits never wait for the full offline master
  // render (seconds for a long multitrack episode): gains/mute/solo go straight into the Web Audio graph, structural
  // edits reseat the stream from the playhead (~1 s rendered), and the offline master (LUFS badge, exports) is rebuilt
  // once playback stops / the UI is idle.
  let masterPending = false, masterIdleTimer = null;
  function masterTimingLite() {
    if (!masterCache) return;
    const sr = state.sampleRate || 48000;
    const { segments, outputDuration } = L.computeKeptSegments(state.duration, renderCuts());
    masterCache.segments = segments;
    masterCache.duration = Math.round(outputDuration * sr) / sr;
    masterCache.stale = true;
  }
  function scheduleMasterRebuild(delay) {
    masterPending = true;
    clearTimeout(masterIdleTimer);
    masterIdleTimer = setTimeout(() => {
      masterIdleTimer = null;
      if (!masterPending || (state.playing && liveEngine)) return;      // stopPlayback() re-arms it
      const go = () => { if (masterPending && !(state.playing && liveEngine)) rebuildMasterCache(true); };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(go, { timeout: 900 }); else go();
    }, delay == null ? 450 : delay);
  }
  function flushMasterIfPending() { if (masterPending && !(state.playing && liveEngine)) rebuildMasterCache(true); }
  /** Mixer-only change (fader, mute, solo, master trim): heard immediately, offline master refreshed later. */
  function mixerChanged() {
    if (state.playing && liveEngine) { try { liveEngine.update(getEffectiveTracksForMix(), state.mastering, liveAppliedGainDb()); } catch (e) { console.warn(e); } }
    scheduleMasterRebuild(state.playing ? 450 : 320);
  }
  function reseatLivePlayback() { if (state.playing) startPlayback(state.playbackRate); }
  /** A razor split leaves the audio sample-identical: keep streaming (later chunks already render the new clips). */
  function liveAdoptStructure() { if (liveEngine && liveEngine.streaming) liveEngine.stemSig = currentStemSig(); }

  function rebuildMasterCache(immediate) {
    clearTimeout(renderDebounceTimer);
    if (state.playing && liveEngine && liveEngine.streaming && masterCache) {
      masterTimingLite();
      if (liveEngine.stemSig !== currentStemSig()) reseatLivePlayback();
      else liveEngine.update(getEffectiveTracksForMix(), state.mastering, liveAppliedGainDb());
      refreshCaptionCues();
      scheduleMasterRebuild();
      return;
    }
    applyLiveMix(false);
    const run = () => {
      masterPending = false; clearTimeout(masterIdleTimer);
      if (state.tracks.length === 0) { masterCache = null; return; }
      const effTracks = getEffectiveTracksForMix();
      const rawMix = L.renderMix(effTracks, state.buffers, {
        sampleRate: state.sampleRate, duration: state.duration, cuts: renderCuts()
      });
      const mastered = L.processMastering(rawMix.left, rawMix.right, rawMix.sampleRate, state.mastering);
      masterCache = {
        left: mastered.left, right: mastered.right,
        sampleRate: rawMix.sampleRate, duration: rawMix.duration, segments: rawMix.segments,
        inputLufs: mastered.inputLufs, outputLufs: mastered.outputLufs,
        inputPeakDb: mastered.inputPeakDb, outputPeakDb: mastered.outputPeakDb,
        gainAppliedDb: mastered.gainAppliedDb, maxGainReductionDb: mastered.maxGainReductionDb
      };
      applyLiveMix(true);
      refreshCaptionCues();
      updateLoudnessBadge();
      updateTimeDisplay();
      if (isStudioStep()) renderTranscriptPanel();
      if (state.step === 'export') { updateExportSummary(); renderExportPreview(); }
    };
    if (immediate) run();
    else renderDebounceTimer = setTimeout(run, 90);
  }

  // =========================================================================
  // v4.6: opt-in "Auto-Level Mics" — gated active-speech loudness per mic -> gainDb so every mic matches (-18 dBFS speech)
  // =========================================================================
  const AUTO_LEVEL_TARGET_DB = -18;
  async function autoLevelMics() {
    if (state.tracks.length === 0) { toast('Load audio first'); return null; }
    let list = state.tracks.filter(t => !t.hidden && !t.isMainMix && !t.isSilent && !t.muted && state.buffers[t.id] && state.buffers[t.id].length > 0);
    if (list.length > 1) { const noMix = list.filter(t => !T.isMainMixName(t.name)); if (noMix.length > 0) list = noMix; }   // a 'Stereo Mix' reference next to real mics is not a mic
    if (list.length === 0) list = state.tracks.filter(t => !t.hidden && !t.isSilent && state.buffers[t.id] && state.buffers[t.id].length > 0);   // a lone stereo mix
    if (list.length === 0) { toast('No active mic tracks to level'); return null; }
    const btn = $('autoLevelMicsBtn');
    if (btn) { btn.disabled = true; btn.classList.add('busy'); }
    try {
      const measures = [];
      for (const trk of list) {
        await new Promise(r => setTimeout(r, 0));          // keep the UI alive between long tracks
        const skip = (state.cuts || []).map(c => ({ start: c.start, end: c.end })).concat((trk.regions || []).map(r => ({ start: r.start, end: r.end })));
        const m = L.measureSpeechLevel(state.buffers[trk.id], state.sampleRate || 48000, { skip });
        measures.push(Object.assign({ id: trk.id, name: trk.name }, m));
      }
      const plan = L.computeMicMatchGains(measures, { targetDb: AUTO_LEVEL_TARGET_DB, minGainDb: -24, maxGainDb: 24, peakCeilingDb: -1.5 });
      const applied = plan.filter(p => !p.skipped);
      if (applied.length === 0) { toast('No speech found on the active tracks — nothing to level'); return { plan, measures }; }
      const unchanged = applied.every(p => { const t0 = state.tracks.find(t => t.id === p.id); return Math.abs((t0.gainDb || 0) - p.gainDb) < 0.05 && !t0.autoLevel; });
      if (!unchanged) pushUndo();
      for (const p of applied) {
        const trk = state.tracks.find(t => t.id === p.id);
        trk.gainDb = p.gainDb;
        trk.autoLevel = false;            // the per-track gentle Auto would stack on top of this absolute gain
      }
      rebuildMasterCache(true);           // pushes the new gains into the running live graph too
      renderTimeline();
      const limited = applied.filter(p => p.limitedBy).length;
      const skipped = plan.length - applied.length;
      const parts = applied.map(p => (p.gainDb >= 0 ? '+' : '') + p.gainDb.toFixed(1));
      toast('Matched ' + applied.length + (applied.length === 1 ? ' mic' : ' mics') + ' to ' + AUTO_LEVEL_TARGET_DB + ' dBFS speech level (' + parts.join(', ') + ' dB)' + (limited ? ' — ' + limited + ' held back by peaks/range' : '') + (skipped ? ' — ' + skipped + ' skipped (no speech)' : '') + '. ⌘Z undoes it.');
      return { plan, measures };
    } finally {
      if (btn) { btn.disabled = false; btn.classList.remove('busy'); }
    }
  }

  function updateLoudnessBadge() {
    if (!masterCache || masterCache.duration <= 0) { $('lufsText').textContent = 'No audio'; return; }
    const pkStr = masterCache.outputPeakDb <= -110 ? '-∞' : masterCache.outputPeakDb.toFixed(1);
    const grStr = (masterCache.maxGainReductionDb || 0).toFixed(1);
    const lufsStr = masterCache.outputLufs <= -110 ? '-∞' : masterCache.outputLufs.toFixed(1);
    const lufsFull = 'Peak: ' + pkStr + ' dBTP · GR: ' + grStr + ' dB · ' + lufsStr + ' LUFS';
    if ($('lufsText')) $('lufsText').textContent = lufsFull;
    if ($('dockLufsText')) $('dockLufsText').textContent = 'Peak: ' + pkStr + ' dBTP · ' + lufsStr + ' LUFS';
  }

  // =========================================================================
  // Playback Engine (Plays Clean-Limited Master + Synced Multicam Videos)
  // =========================================================================
  function stopPlayback() {
    stopSyncCheck();
    if (liveEngine) { try { liveEngine.stop(); } catch {} liveEngine = null; }
    if (masterPending) scheduleMasterRebuild(500);
    if (activeSource) {
      try { activeSource.onended = null; activeSource.stop(); activeSource.disconnect(); } catch {}
      activeSource = null;
    }
    for (const c of state.cameras) { try { c.videoEl.pause(); } catch {} }
    state.playing = false;
    state.playbackRate = 1;
    updatePgmPlayIcon();
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    if (typeof fsState !== 'undefined' && fsState.open) { drawFsPreview(); fsShowHud(); }
    $('playBtn').innerHTML = "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M7 4.8v14.4L19 12z\" fill=\"currentColor\" stroke=\"none\"/></svg><span>Play</span>";
  }

  function startPlayback(rate) {
    if (!masterCache || masterCache.duration <= 0) rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) return;
    stopPlayback();
    const ctx = ensureAudioCtx();
    const outStart = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
    const startSec = outStart >= masterCache.duration - 0.05 ? 0 : outStart;

    const endPlayback = () => {
      stopPlayback();
      state.playheadSrc = masterCache.segments.length ? masterCache.segments[0].sourceStart : 0;
      drawAllPlayheads();
      updateTimeDisplay();
      updateMulticamMonitors(true);
    };
    let streamed = false, t0Ctx = 0;
    if (LM && LM.createStreaming) {
      try {
        const eng = createLiveStreamEngine(ctx);
        if (eng) {
          eng.update(getEffectiveTracksForMix(), state.mastering, liveAppliedGainDb(), true);
          liveEngine = eng;
          t0Ctx = eng.start(startSec, rate || 1, () => { if (liveEngine === eng) endPlayback(); });
          streamed = true;
        }
      } catch (err) { console.warn('Streaming live mix unavailable, using the pre-mixed master', err); liveEngine = null; streamed = false; }
    }
    if (!streamed) {
      if (masterPending || (masterCache && masterCache.stale)) rebuildMasterCache(true);
      const abuf = ctx.createBuffer(2, masterCache.left.length, masterCache.sampleRate);
      abuf.copyToChannel(masterCache.left, 0);
      abuf.copyToChannel(masterCache.right, 1);
      const src = ctx.createBufferSource();
      src.buffer = abuf;
      src.playbackRate.value = rate || 1;
      src.connect(ctx.destination);
      src.start(0, startSec);
      activeSource = src;
      src.onended = () => { if (activeSource === src) endPlayback(); };
    }
    playStartCtxTime = streamed ? t0Ctx : ctx.currentTime;
    playStartOutTime = startSec;
    state.playing = true;
    state.playbackRate = rate || 1;
    updatePgmPlayIcon();
    $('playBtn').innerHTML = "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M7 5h3.6v14H7zM13.4 5H17v14h-3.6z\" fill=\"currentColor\" stroke=\"none\"/></svg><span>Pause</span>";

    const tick = () => {
      if (!state.playing) return;
      const elapsed = Math.max(0, ctx.currentTime - playStartCtxTime) * state.playbackRate;
      const curOut = L.clamp(playStartOutTime + elapsed, 0, masterCache.duration);
      state.playheadSrc = L.mapOutputToSource(curOut, masterCache.segments);
      if (!state.followPaused && state.followMode !== 'off') {
        const fv = getTimelineView();
        const nextScr = TV.computeFollowScroll(fv, state.playheadSrc, state.followMode);
        if (nextScr !== null) setTimelineScroll(nextScr, false);
      }
      drawAllPlayheads();
      updateTimeDisplay();
      updateMixerMeters();
      updateMulticamMonitors(false);
      updateActiveTranscriptWord();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  // =========================================================================
  // v4.6: Program Monitor pop-out — a floating, draggable, resizable window (Dock / Esc / re-click Float to snap back)
  // =========================================================================
  const pgmFloat = { on: false, rect: null, slot: null };
  const PGM_ICON_PLAY = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.8v14.4L19 12z" fill="currentColor" stroke="none"/></svg>';
  const PGM_ICON_PAUSE = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z" fill="currentColor" stroke="none"/></svg>';
  function loadPgmRect() {
    try { const r = JSON.parse(localStorage.getItem('ps_pgm_float') || 'null'); if (r && isFinite(r.x) && isFinite(r.y) && isFinite(r.w)) return r; } catch {}
    return null;
  }
  function applyPgmRect(r) {
    const col = $('pgmCol');
    pgmFloat.rect = r;
    col.style.left = r.x + 'px'; col.style.top = r.y + 'px'; col.style.width = r.w + 'px'; col.style.height = r.h + 'px';
  }
  function reclampPgmFloat() {
    if (!pgmFloat.on || !pgmFloat.rect) return;
    applyPgmRect(L.clampFloatRect(pgmFloat.rect, window.innerWidth, window.innerHeight));
  }
  function updatePgmPlayIcon() {
    if (typeof updateTransportUi === 'function') updateTransportUi();
    const b = $('pgmPlayBtn'); if (!b) return;
    const want = state.playing ? 'pause' : 'play';
    if (b.dataset.state !== want) { b.innerHTML = state.playing ? PGM_ICON_PAUSE : PGM_ICON_PLAY; b.dataset.state = want; b.title = state.playing ? 'Pause (Space)' : 'Play (Space)'; }
  }
  function updatePgmFloatVisibility() {
    const col = $('pgmCol'); if (!col || !pgmFloat.on) return;
    col.style.display = (isStudioStep() && state.cameras.length > 0) ? '' : 'none';
  }
  function setPgmFloating(on) {
    const col = $('pgmCol'); if (!col) return false;
    on = !!on;
    if (on === pgmFloat.on) return pgmFloat.on;
    if (on) {
      if (state.cameras.length === 0) { toast('Load a camera first to pop out the Program Monitor'); return false; }
      const slot = document.createElement('div');
      slot.id = 'pgmSlot'; slot.className = 'mc-pgm-slot';
      col.parentNode.insertBefore(slot, col);
      pgmFloat.slot = slot;
      document.body.appendChild(col);
      col.classList.add('pgm-floating');
      $('multicamPanel').classList.add('pgm-floated');
      const base = loadPgmRect() || { x: window.innerWidth - 560 - 24, y: 96, w: 540 };
      pgmFloat.on = true;
      applyPgmRect(L.clampFloatRect(base, window.innerWidth, window.innerHeight));
      $('pgmFloatBtn').classList.add('on');
      $('pgmFloatBtn').querySelector('span').textContent = 'Dock';
      $('pgmFloatBtn').title = 'Dock the Program Monitor back into the editor (Esc)';
      $('pgmResizeHandle').hidden = false;
    } else {
      try { localStorage.setItem('ps_pgm_float', JSON.stringify(pgmFloat.rect)); } catch {}
      col.classList.remove('pgm-floating');
      col.style.cssText = '';
      if (pgmFloat.slot && pgmFloat.slot.parentNode) { pgmFloat.slot.parentNode.insertBefore(col, pgmFloat.slot); pgmFloat.slot.remove(); }
      else $('multicamPanel').querySelector('.mc-top').prepend(col);
      pgmFloat.slot = null;
      pgmFloat.on = false;
      $('multicamPanel').classList.remove('pgm-floated');
      $('pgmFloatBtn').classList.remove('on');
      $('pgmFloatBtn').querySelector('span').textContent = 'Float';
      $('pgmFloatBtn').title = 'Pop the Program Monitor out into a floating window you can move and resize';
      $('pgmResizeHandle').hidden = true;
    }
    updatePgmPlayIcon();
    updateMulticamMonitors(false);
    return pgmFloat.on;
  }
  // =========================================================================
  // v6.3: Transcript pop-out — a floating, draggable, edge/corner-resizable window (⤓ Dock / × put it back)
  // =========================================================================
  const trFloat = { on: false, rect: null, slot: null, bar: null };
  function trFloatClamp(r) {
    const W = window.innerWidth, H = window.innerHeight;
    const w = Math.max(320, Math.min(W - 16, Math.round(r.w || 520)));
    const h = Math.max(220, Math.min(H - 16, Math.round(r.h || 560)));
    return { x: Math.max(8, Math.min(W - w - 8, Math.round(r.x))), y: Math.max(8, Math.min(H - h - 8, Math.round(r.y))), w, h };
  }
  function applyTrRect(r) {
    const p = $('transcriptPanel');
    trFloat.rect = r;
    p.style.left = r.x + 'px'; p.style.top = r.y + 'px'; p.style.width = r.w + 'px'; p.style.height = r.h + 'px';
  }
  function saveTrRect() { try { localStorage.setItem('ps_tr_float', JSON.stringify(trFloat.rect)); } catch {} }
  function ensureTrFloatChrome() {
    const p = $('transcriptPanel');
    if (trFloat.bar) return trFloat.bar;
    const bar = document.createElement('div');
    bar.className = 'tr-float-bar';
    bar.id = 'trFloatBar';
    bar.innerHTML = '<span class="tr-float-grip">⠿</span><strong>📝 Transcript</strong><span class="muted tr-float-sub">drag to move · drag edges to resize</span><span class="spacer"></span>'
      + '<button id="trDockBtn" class="btn-ghost btn-xs" title="Dock the transcript back into the editor">⤓ Dock</button>'
      + '<button id="trFloatCloseBtn" class="btn-ghost btn-xs tr-float-x" title="Close the pop-out (the transcript goes back into its panel)" aria-label="Close pop-out">×</button>';
    p.prepend(bar);
    for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
      const h = document.createElement('div');
      h.className = 'tr-rz tr-rz-' + dir;
      h.dataset.dir = dir;
      p.appendChild(h);
      h.addEventListener('pointerdown', e => {
        if (!trFloat.on || e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        h.setPointerCapture(e.pointerId);
        const s = { px: e.clientX, py: e.clientY, r: Object.assign({}, trFloat.rect) };
        p.classList.add('dragging');
        const move = ev => {
          const dx = ev.clientX - s.px, dy = ev.clientY - s.py;
          let { x, y, w, h: hh } = s.r;
          if (dir.includes('e')) w = s.r.w + dx;
          if (dir.includes('s')) hh = s.r.h + dy;
          if (dir.includes('w')) { w = s.r.w - dx; x = s.r.x + dx; if (w < 320) { x -= 320 - w; w = 320; } }
          if (dir.includes('n')) { hh = s.r.h - dy; y = s.r.y + dy; if (hh < 220) { y -= 220 - hh; hh = 220; } }
          applyTrRect(trFloatClamp({ x, y, w, h: hh }));
        };
        const up = ev => {
          h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up);
          try { h.releasePointerCapture(ev.pointerId); } catch {}
          p.classList.remove('dragging');
          saveTrRect();
        };
        h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
      });
    }
    bar.addEventListener('pointerdown', e => {
      if (!trFloat.on || e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      bar.setPointerCapture(e.pointerId);
      const s = { px: e.clientX, py: e.clientY, r: Object.assign({}, trFloat.rect) };
      p.classList.add('dragging');
      const move = ev => applyTrRect(trFloatClamp({ x: s.r.x + ev.clientX - s.px, y: s.r.y + ev.clientY - s.py, w: s.r.w, h: s.r.h }));
      const up = ev => {
        bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', up); bar.removeEventListener('pointercancel', up);
        try { bar.releasePointerCapture(ev.pointerId); } catch {}
        p.classList.remove('dragging');
        saveTrRect();
      };
      bar.addEventListener('pointermove', move); bar.addEventListener('pointerup', up); bar.addEventListener('pointercancel', up);
    });
    bar.addEventListener('dblclick', e => { if (!e.target.closest('button')) setTrFloating(false); });
    $('trDockBtn').onclick = () => setTrFloating(false);
    $('trFloatCloseBtn').onclick = () => setTrFloating(false);
    trFloat.bar = bar;
    return bar;
  }
  function setTrFloating(on) {
    const p = $('transcriptPanel');
    if (!p) return false;
    on = !!on;
    if (on === trFloat.on) return trFloat.on;
    ensureTrFloatChrome();
    if (on) {
      const slot = document.createElement('div');
      slot.id = 'trSlot';
      slot.className = 'tr-float-slot';
      slot.innerHTML = '<span>📝 The transcript is popped out into its own window.</span> <button class="btn-secondary btn-xs" id="trSlotDockBtn">⤓ Dock it back here</button>';
      p.parentNode.insertBefore(slot, p);
      trFloat.slot = slot;
      $('trSlotDockBtn').onclick = () => setTrFloating(false);
      document.body.appendChild(p);
      p.hidden = false;
      p.classList.add('tr-floating');
      let base = null;
      try { base = JSON.parse(localStorage.getItem('ps_tr_float') || 'null'); } catch {}
      if (!base || !isFinite(base.x)) base = { x: window.innerWidth - 560 - 24, y: 90, w: 540, h: Math.min(640, window.innerHeight - 140) };
      trFloat.on = true;
      applyTrRect(trFloatClamp(base));
      $('trPopBtn').classList.add('on');
      $('trPopBtn').textContent = '⤓ Dock';
      $('trPopBtn').title = 'Dock the transcript back into the editor';
    } else {
      saveTrRect();
      p.classList.remove('tr-floating', 'dragging');
      p.style.left = p.style.top = p.style.width = p.style.height = '';
      if (trFloat.slot && trFloat.slot.parentNode) { trFloat.slot.parentNode.insertBefore(p, trFloat.slot); trFloat.slot.remove(); }
      else { const body = document.querySelector('#panelWords .panel-body-words') || document.querySelector('.panel-body-words'); if (body) body.prepend(p); }
      trFloat.slot = null;
      trFloat.on = false;
      $('trPopBtn').classList.remove('on');
      $('trPopBtn').textContent = '⧉ Pop out';
      $('trPopBtn').title = 'Pop the transcript out into a floating window you can move and resize — keep it open next to Cut, Mix or Graphics';
    }
    updateTrFloatVisibility();
    renderTranscriptPanel();
    return trFloat.on;
  }
  function updateTrFloatVisibility() {
    const p = $('transcriptPanel');
    if (!p || !trFloat.on) { if (p) p.style.display = ''; return; }
    p.style.display = isStudioStep() ? '' : 'none';
    if (trFloat.rect) applyTrRect(trFloatClamp(trFloat.rect));
  }

  // =========================================================================
  // v6.3: Second Screen — a real browser window with a LIVE copy of the program preview (canvas.captureStream ->
  // <video>), for a second display; the small preview in the editor keeps running at the same time.
  // =========================================================================
  const monWin = { win: null, stream: null, poll: 0 };
  function secondScreenOpen() { return !!(monWin.win && !monWin.win.closed); }
  function secondScreenHtml() {
    return '<!doctype html><html><head><meta charset="utf-8"><title>Podcast Studio — Second Screen</title><style>'
      + 'html,body{margin:0;height:100%;background:#000;overflow:hidden;font:13px -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#cfd5e2}'
      + 'video{position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000}'
      + '#hud{position:fixed;left:14px;top:12px;display:flex;gap:10px;align-items:center;padding:7px 10px;border-radius:9px;background:rgba(12,14,20,.78);border:1px solid rgba(255,255,255,.14);transition:opacity .4s}'
      + 'body.idle #hud{opacity:0}#hud b{color:#fff}#dot{width:8px;height:8px;border-radius:50%;background:#ef4444;box-shadow:0 0 8px #ef4444}'
      + 'button{font:inherit;color:#fff;background:#2563eb;border:0;border-radius:7px;padding:5px 10px;cursor:pointer}button.alt{background:#2b3140}'
      + '#hint{color:#9aa3b5;max-width:430px}</style></head><body>'
      + '<video id="mon" autoplay muted playsinline></video>'
      + '<div id="hud"><span id="dot"></span><b>Second Screen</b><span id="st">connecting…</span><button id="fs">⛶ Fullscreen (F)</button><button id="mv" class="alt" hidden>Move to other screen</button><span id="hint">Drag this window onto your other display, then press <b>F</b> or double-click for fullscreen. Space = play / pause.</span></div>'
      + '</body></html>';
  }
  async function placeOnOtherScreen(w) {
    try {
      if (!('getScreenDetails' in window)) return false;
      let granted = false;
      try { const st = await navigator.permissions.query({ name: 'window-management' }); granted = st.state === 'granted'; } catch {}
      if (!granted) return false;
      const sd = await window.getScreenDetails();
      const other = sd.screens.find(s => s !== sd.currentScreen);
      if (!other) return false;
      w.moveTo(other.availLeft, other.availTop);
      w.resizeTo(other.availWidth, other.availHeight);
      return true;
    } catch { return false; }
  }
  function openSecondScreen() {
    const cv = $('pgmCanvas');
    if (!cv || typeof cv.captureStream !== 'function') { toast('This browser cannot stream the preview to a second window'); return null; }
    if (secondScreenOpen()) { try { monWin.win.focus(); } catch {} return monWin.win; }
    let w = null;
    try { w = window.open('', 'podcast-studio-monitor', 'popup,width=1280,height=720'); } catch { w = null; }
    if (!w) { toast('Second Screen was blocked by the browser — allow pop-ups for this site (icon at the right of the address bar), then click 🖥 Second Screen again.'); return null; }
    const stream = cv.captureStream(30);
    monWin.win = w; monWin.stream = stream;
    w.document.open(); w.document.write(secondScreenHtml()); w.document.close();
    const d = w.document;
    const v = d.getElementById('mon');
    v.srcObject = stream;
    v.play().catch(() => {});
    const fs = () => { try { if (d.fullscreenElement) d.exitFullscreen(); else d.documentElement.requestFullscreen(); } catch {} };
    d.getElementById('fs').onclick = fs;
    v.addEventListener('dblclick', fs);
    d.addEventListener('keydown', e => {
      if (e.key === 'f' || e.key === 'F') { e.preventDefault(); fs(); }
      else if (e.key === ' ') { e.preventDefault(); try { togglePlay(); } catch {} }
      else if (e.key === 'Escape' && d.fullscreenElement) d.exitFullscreen();
    });
    let idleT = 0;
    const wake = () => { d.body.classList.remove('idle'); clearTimeout(idleT); idleT = w.setTimeout(() => d.body.classList.add('idle'), 2600); };
    d.addEventListener('pointermove', wake); wake();
    if ('getScreenDetails' in window) {
      const mv = d.getElementById('mv');
      mv.hidden = false;
      mv.onclick = async () => {
        try {
          const sd = await window.getScreenDetails();
          const other = sd.screens.find(s => s !== sd.currentScreen) || sd.screens[0];
          w.moveTo(other.availLeft, other.availTop); w.resizeTo(other.availWidth, other.availHeight);
        } catch { d.getElementById('st').textContent = 'drag me to your other screen'; }
      };
    }
    placeOnOtherScreen(w);
    const status = () => {
      if (!secondScreenOpen()) { closeSecondScreen(true); return; }
      const st = d.getElementById('st');
      if (st) st.textContent = (v.videoWidth ? v.videoWidth + '×' + v.videoHeight : 'waiting for picture') + ' · live 30 fps · ' + (state.playing ? '▶ playing' : '⏸ paused');
    };
    clearInterval(monWin.poll);
    monWin.poll = setInterval(status, 700);
    w.addEventListener('pagehide', () => setTimeout(() => { if (monWin.win === w && w.closed) closeSecondScreen(true); }, 50));
    updateMulticamMonitors(true);
    if ($('secondScreenBtn')) { $('secondScreenBtn').classList.add('on'); $('secondScreenBtn').querySelector('span').textContent = 'Second Screen ●'; }
    toast('🖥 Second Screen opened — drag the new window to your other display and press F for fullscreen. The preview here keeps running.');
    return w;
  }
  function closeSecondScreen(already) {
    clearInterval(monWin.poll); monWin.poll = 0;
    if (monWin.stream) { try { monWin.stream.getTracks().forEach(t => t.stop()); } catch {} }
    if (!already && monWin.win && !monWin.win.closed) { try { monWin.win.close(); } catch {} }
    monWin.win = null; monWin.stream = null;
    if ($('secondScreenBtn')) { $('secondScreenBtn').classList.remove('on'); $('secondScreenBtn').querySelector('span').textContent = 'Second Screen'; }
  }
  function toggleSecondScreen() { if (secondScreenOpen()) closeSecondScreen(false); else openSecondScreen(); }
  window.addEventListener('beforeunload', () => { if (secondScreenOpen()) { try { monWin.win.close(); } catch {} } });

  function initPgmFloat() {
    const col = $('pgmCol'); if (!col) return;
    $('pgmFloatBtn').onclick = () => setPgmFloating(!pgmFloat.on);
    if ($('secondScreenBtn')) $('secondScreenBtn').onclick = () => { toggleSecondScreen(); $('secondScreenBtn').blur(); };
    $('pgmPlayBtn').onclick = e => { e.stopPropagation(); togglePlay(); };
    // drag by the title bar
    const head = $('pgmHead');
    head.addEventListener('pointerdown', e => {
      if (!pgmFloat.on || e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      head.setPointerCapture(e.pointerId);
      const start = { px: e.clientX, py: e.clientY, r: Object.assign({}, pgmFloat.rect) };
      col.classList.add('dragging');
      const move = ev => applyPgmRect(L.clampFloatRect({ x: start.r.x + ev.clientX - start.px, y: start.r.y + ev.clientY - start.py, w: start.r.w }, window.innerWidth, window.innerHeight));
      const up = ev => {
        head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up);
        try { head.releasePointerCapture(ev.pointerId); } catch {}
        col.classList.remove('dragging');
        try { localStorage.setItem('ps_pgm_float', JSON.stringify(pgmFloat.rect)); } catch {}
      };
      head.addEventListener('pointermove', move); head.addEventListener('pointerup', up); head.addEventListener('pointercancel', up);
    });
    head.addEventListener('dblclick', e => { if (pgmFloat.on && !e.target.closest('button')) setPgmFloating(false); });
    // corner resize (keeps 16:9)
    const rh = $('pgmResizeHandle');
    rh.addEventListener('pointerdown', e => {
      if (!pgmFloat.on || e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      rh.setPointerCapture(e.pointerId);
      const start = { px: e.clientX, r: Object.assign({}, pgmFloat.rect) };
      col.classList.add('dragging');
      const move = ev => applyPgmRect(L.resizeFloatRect(start.r, ev.clientX - start.px, window.innerWidth, window.innerHeight));
      const up = ev => {
        rh.removeEventListener('pointermove', move); rh.removeEventListener('pointerup', up); rh.removeEventListener('pointercancel', up);
        try { rh.releasePointerCapture(ev.pointerId); } catch {}
        col.classList.remove('dragging');
        try { localStorage.setItem('ps_pgm_float', JSON.stringify(pgmFloat.rect)); } catch {}
      };
      rh.addEventListener('pointermove', move); rh.addEventListener('pointerup', up); rh.addEventListener('pointercancel', up);
    });
    window.addEventListener('resize', reclampPgmFloat);
  }

  // =========================================================================
  // v4.3: Storyboard-style Full-Screen Preview (cinema overlay + native fullscreen + auto-hide HUD)
  // =========================================================================
  const fsState = { open: false, native: false, idleTimer: null, scrubbing: false, lastCamSig: '', raf: null };
  const FS_ICON_PLAY = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.8v14.4L19 12z" fill="currentColor" stroke="none"/></svg>';
  const FS_ICON_PAUSE = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z" fill="currentColor" stroke="none"/></svg>';

  function fsDurationOut() { return masterCache && masterCache.duration > 0 ? masterCache.duration : (state.duration || 0); }
  function fsOutTime() { return masterCache ? (L.mapSourceToOutput(state.playheadSrc, masterCache.segments) || 0) : state.playheadSrc; }

  function drawFsPreview() {
    if (!fsState.open) return;
    const cv = $('fsPreviewCanvas'); if (!cv) return;
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    let label = 'PGM';
    if (state.cameras.length > 0) {
      const cam = drawMulticamFrameOnCtx(ctx, W, H, state.playheadSrc, true, true);
      if (cam) label = 'PGM · ' + formatCamLabel(cam, state.cameras.indexOf(cam));
    } else {
      drawExportCardFrame(ctx, W, H, fsOutTime());
      label = 'PGM · Audio Card';
    }
    const lt = $('fsCamLabelText'); if (lt && lt.textContent !== label) lt.textContent = label;
    fsUpdateHud();
  }

  function fsUpdateHud() {
    if (!fsState.open) return;
    const pb = $('fsPlayBtn');
    const want = state.playing ? 'pause' : 'play';
    if (pb.dataset.state !== want) { pb.innerHTML = state.playing ? FS_ICON_PAUSE : FS_ICON_PLAY; pb.dataset.state = want; }
    const dur = fsDurationOut(), cur = fsOutTime();
    $('fsTime').textContent = L.fmtTime(cur, true) + ' / ' + L.fmtTime(dur, true);
    const frac = dur > 0 ? L.clamp(cur / dur, 0, 1) : 0;
    $('fsScrubFill').style.width = (frac * 100) + '%';
    $('fsScrubKnob').style.left = (frac * 100) + '%';
    $('fsScrub').setAttribute('aria-valuenow', cur.toFixed(2));
    // Camera switch ticks + pills
    const sig = JSON.stringify([state.cameras.map(c => c.id + c.name), state.cameraCuts.map(c => [c.start, c.camId]), state.duration]);
    if (sig !== fsState.lastCamSig) { fsState.lastCamSig = sig; fsBuildCamPills(); fsBuildTicks(); }
    const activeCamId = state.cameras.length ? L.getCameraAtTime(state.cameraCuts, state.playheadSrc, state.cameras[0].id) : null;
    for (const p of $('fsCamPills').children) p.classList.toggle('active', p.dataset.camId === activeCamId);
    const cb = $('fsCaptionsBtn');
    const on = !!state.captions.burnIn;
    cb.classList.toggle('on', on); cb.classList.toggle('off', !on);
    cb.setAttribute('aria-pressed', on ? 'true' : 'false');
    $('fsCaptionsLbl').textContent = on ? 'CC On' : 'CC Off';
  }

  function fsBuildCamPills() {
    const wrap = $('fsCamPills'); wrap.innerHTML = '';
    state.cameras.forEach((cam, i) => {
      const b = document.createElement('button');
      b.className = 'fs-cam-pill'; b.dataset.camId = cam.id;
      b.title = 'Switch to ' + cam.name + ' (' + (i + 1) + ')';
      b.innerHTML = '<span class="fs-tally"></span><span class="fs-cam-num">' + (i + 1) + '</span><span class="fs-cam-name"></span>';
      b.querySelector('.fs-cam-name').textContent = cam.name.replace(/^Cam\s*\d+\s*[—-]\s*/i, '');
      b.onclick = () => { recordCameraSwitch(cam.id); drawFsPreview(); fsShowHud(); };
      wrap.appendChild(b);
    });
    wrap.hidden = state.cameras.length === 0;
  }

  function fsBuildTicks() {
    const wrap = $('fsScrubTicks'); wrap.innerHTML = '';
    if (!state.cameras.length || !masterCache) return;
    const cuts = L.normalizeCameraCuts(state.cameraCuts, state.duration, state.cameras[0].id);
    for (let i = 1; i < cuts.length; i++) {
      const out = L.mapSourceToOutput(cuts[i].start, masterCache.segments);
      if (out == null || masterCache.duration <= 0) continue;
      const cam = state.cameras.find(c => c.id === cuts[i].camId);
      const t = document.createElement('span');
      t.className = 'fs-tick';
      t.style.left = (L.clamp(out / masterCache.duration, 0, 1) * 100) + '%';
      if (cam) t.style.background = cam.color;
      wrap.appendChild(t);
    }
  }

  function fsShowHud() {
    const hud = $('fsHud'); if (!hud) return;
    hud.classList.remove('idle');
    $('fsPreviewOverlay').classList.remove('cursor-idle');
    clearTimeout(fsState.idleTimer);
    if (fsState.open && state.playing && !fsState.scrubbing) {
      fsState.idleTimer = setTimeout(() => {
        if (fsState.open && state.playing && !fsState.scrubbing) {
          hud.classList.add('idle');
          $('fsPreviewOverlay').classList.add('cursor-idle');
        }
      }, 2500);
    }
  }

  function openFsPreview() {
    if (fsState.open || state.tracks.length === 0) return;
    if (!isStudioStep()) setStep('cut');
    const ov = $('fsPreviewOverlay');
    fsState.open = true;
    ov.hidden = false;
    document.body.classList.add('fs-preview-on');
    fsState.lastCamSig = '';
    // Crisp DPR-matched 16:9 buffer (at least 1920x1080)
    const cv = $('fsPreviewCanvas');
    const dpr = window.devicePixelRatio || 1;
    const wantW = Math.max(1920, Math.round(window.innerWidth * dpr));
    cv.width = Math.min(3840, wantW); cv.height = Math.round(cv.width * 9 / 16);
    const req = ov.requestFullscreen || ov.webkitRequestFullscreen;
    if (req && !document.fullscreenElement) {
      try { Promise.resolve(req.call(ov)).then(() => { fsState.native = true; drawFsPreview(); }).catch(() => { fsState.native = false; }); } catch { fsState.native = false; }
    }
    if (state.cameras.length) updateMulticamMonitors(true);
    drawFsPreview();
    fsShowHud();
    try { $('fsPlayBtn').focus({ preventScroll: true }); } catch {}
  }

  function closeFsPreview(fromNative) {
    if (!fsState.open) return;
    fsState.open = false;
    clearTimeout(fsState.idleTimer);
    const ov = $('fsPreviewOverlay');
    ov.hidden = true;
    $('fsHud').classList.remove('idle');
    document.body.classList.remove('fs-preview-on');
    const cur = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fromNative && cur && (cur === ov || ov.contains(cur))) {
      try { (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch {}
    }
    fsState.native = false;
    updateMulticamMonitors(false);
  }

  function toggleFsPreview() { if (fsState.open) closeFsPreview(); else openFsPreview(); }

  function fsSeekToFraction(frac) {
    if (!masterCache || masterCache.duration <= 0) return;
    const out = L.clamp(frac, 0, 1) * Math.max(0, masterCache.duration - 0.01);
    const wasPlaying = state.playing, rate = state.playbackRate;
    state.playheadSrc = L.mapOutputToSource(out, masterCache.segments);
    if (wasPlaying) startPlayback(rate);
    else { drawAllPlayheads(); updateTimeDisplay(); if (state.cameras.length) updateMulticamMonitors(true); }
    drawFsPreview();
  }

  function fsScrubEvent(e) {
    const r = $('fsScrub').getBoundingClientRect();
    fsSeekToFraction((e.clientX - r.left) / Math.max(1, r.width));
  }

  function initFsPreview() {
    if (!$('fsPreviewOverlay')) return;
    $('fsPreviewBtn').onclick = e => { e.stopPropagation(); toggleFsPreview(); };
    $('fsPreviewTransportBtn').onclick = e => { e.stopPropagation(); toggleFsPreview(); };
    $('pgmCanvas').addEventListener('dblclick', e => { e.preventDefault(); toggleFsPreview(); });
    $('fsPreviewCanvas').addEventListener('dblclick', e => { e.preventDefault(); closeFsPreview(); });
    $('fsExitBtn').onclick = () => closeFsPreview();
    $('fsPlayBtn').onclick = () => { togglePlay(); drawFsPreview(); fsShowHud(); };
    $('fsCaptionsBtn').onclick = () => {
      state.captions.burnIn = !state.captions.burnIn;
      syncCaptionControls();
      if (state.cameras.length) updateMulticamMonitors(false);
      drawFsPreview(); fsShowHud();
    };
    const scrub = $('fsScrub');
    scrub.addEventListener('pointerdown', e => {
      e.preventDefault(); fsState.scrubbing = true;
      try { scrub.setPointerCapture(e.pointerId); } catch {}
      fsScrubEvent(e);
    });
    scrub.addEventListener('pointermove', e => { if (fsState.scrubbing) fsScrubEvent(e); });
    const endScrub = e => { if (!fsState.scrubbing) return; fsState.scrubbing = false; fsShowHud(); };
    scrub.addEventListener('pointerup', endScrub);
    scrub.addEventListener('pointercancel', endScrub);

    const ov = $('fsPreviewOverlay');
    ov.addEventListener('mousemove', fsShowHud);
    ov.addEventListener('pointerdown', fsShowHud);

    document.addEventListener('fullscreenchange', () => {
      const cur = document.fullscreenElement || document.webkitFullscreenElement;
      if (fsState.open && fsState.native && !cur) closeFsPreview(true);
      else if (fsState.open) drawFsPreview();
    });
    window.addEventListener('resize', () => { if (fsState.open) drawFsPreview(); });

    // Fullscreen keyboard handling runs BEFORE the global editor shortcuts (capture phase)
    window.addEventListener('keydown', e => {
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
      if (!fsState.open) {
        if ((e.key === 'f' || e.key === 'F') && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && isStudioStep() && state.tracks.length > 0) {
          e.preventDefault(); openFsPreview();
        }
        return;
      }
      if (typing && e.key !== 'Escape') return;
      fsShowHud();
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeFsPreview(); return; }
      if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey) { e.preventDefault(); e.stopImmediatePropagation(); closeFsPreview(); return; }
      if (e.code === 'Space') { e.preventDefault(); e.stopImmediatePropagation(); togglePlay(); drawFsPreview(); fsShowHud(); return; }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && /^[1-5]$/.test(e.key) && state.cameras.length > 0) {
        const idx = Number(e.key) - 1;
        if (state.cameras[idx]) { e.preventDefault(); e.stopImmediatePropagation(); recordCameraSwitch(state.cameras[idx].id); drawFsPreview(); }
        return;
      }
      if (e.key === 'k' || e.key === 'K') { e.preventDefault(); e.stopImmediatePropagation(); shuttlePause(); drawFsPreview(); fsShowHud(); }
      else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); e.stopImmediatePropagation(); shuttleForward(); drawFsPreview(); }
      else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); e.stopImmediatePropagation(); seekByOutputDelta(-5); drawFsPreview(); }
      else if (e.key === 'Home') { e.preventDefault(); e.stopImmediatePropagation(); seekToStart(); drawFsPreview(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopImmediatePropagation(); seekByOutputDelta(-5); drawFsPreview(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopImmediatePropagation(); seekByOutputDelta(5); drawFsPreview(); }
      else if (e.key === 'Delete' || e.key === 'Backspace' || e.key === 'b' || e.key === 'B' || e.key === 'm' || e.key === 'M') { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
  }

  // =========================================================================
  // v5.0: hovering transport bar, speed, J/K/L shuttle, bullet-proof Space
  // =========================================================================
  const SPEEDS = [0.5, 1, 1.25, 1.5, 2];
  const SHUTTLE = [1, 1.5, 2];
  const FRAME_SEC = 1 / 30;
  function togglePlay() { if (state.playing) stopPlayback(); else startPlayback(state.speed || 1); updateTransportUi(); }
  function setSpeed(sp) {
    sp = SPEEDS.includes(Number(sp)) ? Number(sp) : 1;
    state.speed = sp;
    if (state.playing) startPlayback(sp);     // audio playbackRate + every <video>.playbackRate + the playhead clock all follow state.playbackRate
    updateTransportUi();
  }
  function shuttleForward() {   // L: play at 1x, then 1.5x, then 2x, then back to 1x
    if (!state.playing) { state.speed = 1; startPlayback(1); }
    else {
      const cur = state.playbackRate, i = SHUTTLE.indexOf(cur);
      const next = i >= 0 ? SHUTTLE[(i + 1) % SHUTTLE.length] : (SHUTTLE.find(x => x > cur + 1e-6) || 1);
      state.speed = next; startPlayback(next);
    }
    updateTransportUi();
  }
  function shuttlePause() { stopPlayback(); updateTransportUi(); }       // K
  function seekToStart() {
    if (!masterCache) rebuildMasterCache(true);
    const wasPlaying = state.playing, rate = state.playbackRate;
    state.playheadSrc = masterCache && masterCache.segments.length ? L.mapOutputToSource(0, masterCache.segments) : 0;
    if (wasPlaying) startPlayback(rate);
    else { drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true); }
    updateTransportUi();
  }
  function stepFrames(n) { seekByOutputDelta(n * FRAME_SEC); updateTransportUi(); }
  function isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    if (t.isContentEditable) return true;
    const tag = t.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'color', 'image'].includes((t.type || 'text').toLowerCase());
    return false;
  }
  function updateTransportUi() {
    const bar = $('transportDock'); if (!bar) return;
    const show = state.tracks.length > 0 && state.step !== 'import';
    bar.hidden = !show;
    if (!show) return;
    const want = state.playing ? 'pause' : 'play', pb = $('playBtn');
    if (pb && pb.dataset.state !== want) {
      pb.innerHTML = state.playing ? PGM_ICON_PAUSE : PGM_ICON_PLAY;
      pb.dataset.state = want;
      pb.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
    }
    const sp = state.playing ? state.playbackRate : state.speed;
    for (const b of bar.querySelectorAll('[data-speed]')) b.classList.toggle('on', Math.abs(Number(b.dataset.speed) - sp) < 1e-6);
    const fb = $('followModeBtn');
    if (fb) {
      const on = state.followMode !== 'off';
      fb.classList.toggle('on', on);
      fb.setAttribute('aria-pressed', on ? 'true' : 'false');
      if ($('followModeLbl')) {
        $('followModeLbl').textContent = state.followMode === 'page' ? 'Follow: Page' : (state.followMode === 'smooth' ? 'Follow: Smooth' : 'Follow: Off');
      }
    }
    if (masterCache && $('timeDisplay')) {
      const curOut = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
      $('timeDisplay').textContent = L.fmtTime(curOut, true) + ' / ' + L.fmtTime(masterCache.duration, true);
    }
  }
  function cycleFollowMode() {
    const order = ['page', 'smooth', 'off'];
    state.followMode = order[(order.indexOf(state.followMode) + 1) % order.length];
    state.followPaused = false;
    if ($('tlFollowPausedChip')) $('tlFollowPausedChip').hidden = true;
    updateTransportUi();
    toast('Follow playhead: ' + state.followMode);
  }
  function initTransportBar() {
    const bar = $('transportDock'); if (!bar) return;
    if ($('htHome')) $('htHome').onclick = () => { seekToStart(); revealPlayhead(); };
    if ($('skipBackBtn')) $('skipBackBtn').onclick = () => { seekByOutputDelta(-5); revealPlayhead(); updateTransportUi(); };
    if ($('skipFwdBtn')) $('skipFwdBtn').onclick = () => { seekByOutputDelta(5); revealPlayhead(); updateTransportUi(); };
    if ($('htBack1f')) $('htBack1f').onclick = () => { stepFrames(-1); revealPlayhead(); };
    if ($('htFwd1f')) $('htFwd1f').onclick = () => { stepFrames(1); revealPlayhead(); };
    if ($('playBtn')) $('playBtn').onclick = togglePlay;
    if ($('followModeBtn')) $('followModeBtn').onclick = cycleFollowMode;
    for (const b of bar.querySelectorAll('[data-speed]')) b.onclick = () => setSpeed(Number(b.dataset.speed));
    // Buttons never keep keyboard focus after a click, so Space can never "re-click" them (the old page-scroll / double-toggle bug)
    document.addEventListener('click', e => {
      const b = e.target && e.target.closest ? e.target.closest('button') : null;
      if (b) setTimeout(() => { if (document.activeElement === b) b.blur(); }, 0);
    }, true);
    // Space = Play/Pause in the Editor — always, unless you are typing in a text field / select / editable text.
    window.addEventListener('keydown', e => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!isStudioStep() || (typeof fsState !== 'undefined' && fsState.open)) return;   // full-screen preview has its own (identical) handler
      if (isTypingTarget(e.target)) return;
      e.preventDefault(); e.stopPropagation();       // never scrolls the page, never clicks the focused button
      if (e.repeat) return;
      const ae = document.activeElement;
      if (ae && ae !== document.body && ae.tagName !== 'BODY' && ae.blur && !isTypingTarget(ae)) ae.blur();
      if (state.tracks.length > 0) togglePlay();
    }, true);
    window.addEventListener('keyup', e => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (!isStudioStep() || isTypingTarget(e.target)) return;
      e.preventDefault();                            // some browsers click a focused <button> on Space keyup
    }, true);
    updateTransportUi();
  }

  function seekByOutputDelta(deltaSec) {
    if (!masterCache) return;
    const wasPlaying = state.playing, rate = state.playbackRate;
    const curOut = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
    const nextOut = L.clamp(curOut + deltaSec, 0, Math.max(0, masterCache.duration - 0.01));
    state.playheadSrc = L.mapOutputToSource(nextOut, masterCache.segments);
    if (wasPlaying) startPlayback(rate);
    else { drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true); }
  }

  function updateTimeDisplay() {
    if (!masterCache) { $('timeDisplay').textContent = '00:00.0 / 00:00.0'; return; }
    const curOut = L.mapSourceToOutput(state.playheadSrc, masterCache.segments);
    $('timeDisplay').textContent = L.fmtTime(curOut, true) + ' / ' + L.fmtTime(masterCache.duration, true);
    /* single docked transport uses #timeDisplay directly */
    const po = $('pgmTimeOverlay'); if (po) po.textContent = L.fmtTime(curOut, true);
    if (fsState.open) { fsUpdateHud(); if (!state.playing) fsShowHud(); }
  }

  // =========================================================================
  // v6.0 Virtualised Single-Scroller Timeline & Waveform Engine (fixes T1–T14)
  // =========================================================================
  let viewFreeze = null;
  let _programmaticScroll = false;
  let _wheelRaf = 0;
  let _wheelAccumFactor = 1;
  let _wheelCursorX = 0;
  let _scrollRaf = 0;

  // v6.0.1: the track-header column width is CSS-driven (--tl-head-w, differs per density) — always measure it, never hardcode.
  const TL_HEAD_FALLBACK_PX = 184;
  function getTrackHeadWidth() {
    const sp = document.querySelector('#tlScroller .track-head-spacer') || document.querySelector('#tlScroller .track-head');
    const w = sp ? sp.getBoundingClientRect().width : 0;
    return w > 40 ? w : TL_HEAD_FALLBACK_PX;
  }
  // Viewport-relative X (px from the left edge of the lane area) for a pointer clientX
  function clientXToLaneX(clientX) {
    const sc = $('tlScroller');
    const scRect = sc ? sc.getBoundingClientRect() : { left: 0 };
    return clientX - scRect.left - getTrackHeadWidth();
  }

  function getTimelineViewportPx() {
    const sc = $('tlScroller');
    if (!sc) return 800;
    return Math.max(200, sc.clientWidth - getTrackHeadWidth());
  }

  function getTimelineView() {
    if (viewFreeze) return viewFreeze;
    const vp = getTimelineViewportPx();
    const fps = (state.visual && state.visual.multicamFps) || 25;
    const v = TV.createView({
      duration: state.duration,
      cameras: state.cameras,
      mode: state.viewAll ? 'all' : 'take',
      viewportPx: vp,
      fps,
      pps: state.pps,
      scroll: state.scroll,
    });
    // Back-compat aliases for cam/video/caption/graphics lanes
    v.width = Math.round(v.contentWidth);
    v.pxPerSec = v.pps;
    v.base = vp;
    v.zoom = v.pps / Math.max(1e-9, v.fitPps);
    v.maxZoom = v.maxPps / Math.max(1e-9, v.fitPps);
    return v;
  }

  function getTimelinePixelWidth() { return getTimelineView().width; }
  function viewSpan() { return getTimelineView().span; }
  function viewPct(t) { const v = getTimelineView(); return ((t - v.t0) / v.span) * 100; }
  function srcTimeToX(sec, width) {
    if (state.duration <= 0) return 0;
    const v = getTimelineView();
    const w = width || v.width;
    return ((sec - v.t0) / v.span) * w;
  }
  function xToSrcTime(x, width) {
    if (width <= 0 || state.duration <= 0) return 0;
    const v = getTimelineView();
    return L.clamp(v.t0 + (x / width) * v.span, 0, state.duration);
  }

  function pushViewHistory(v) {
    state.viewHistory.push({ pps: v.pps, scroll: v.scroll, viewAll: state.viewAll });
    if (state.viewHistory.length > 5) state.viewHistory.shift();
  }

  function setTimelineScroll(nextScroll, fromUser) {
    const v = getTimelineView();
    const clamped = TV.clampScroll(nextScroll, v);
    state.scroll = clamped;
    const sc = $('tlScroller');
    if (sc && Math.abs(sc.scrollLeft - clamped) > 0.5) {
      _programmaticScroll = !fromUser;
      sc.scrollLeft = clamped;
      requestAnimationFrame(() => { _programmaticScroll = false; });
    }
    updateOffscreenChip();
    drawMinimap();
  }

  function revealPlayhead() {
    if (state.duration <= 0) return;
    const v = getTimelineView();
    const target = TV.computeRevealScroll(v, state.playheadSrc);
    if (target !== null) {
      setTimelineScroll(target, false);
      drawAllPlayheads();
    }
    updateOffscreenChip();
  }

  function updateOffscreenChip() {
    const chip = $('tlOffscreenChip');
    if (!chip || state.duration <= 0) { if (chip) chip.hidden = true; return; }
    const v = getTimelineView();
    const side = TV.playheadOffscreenSide(v, state.playheadSrc);
    if (!side) { chip.hidden = true; return; }
    const tc = TV.formatTimecode(state.playheadSrc, state.tcFormat, v.fps, 1);
    chip.hidden = false;
    chip.classList.toggle('right', side === 'right');
    chip.textContent = side === 'left' ? ('◀ ' + tc) : (tc + ' ▶');
  }

  function applyZoomFactor(factor, anchorViewportX) {
    if (state.duration <= 0) return;
    const sc = $('tlScroller');
    const savedScrollTop = sc ? sc.scrollTop : 0;
    const v0 = getTimelineView();
    const ax = anchorViewportX != null ? anchorViewportX : (v0.viewportPx / 2);
    const res = TV.zoomAtAnchor(v0, factor, ax);
    state.pps = res.view.fitsViewport ? null : res.view.pps;
    state.scroll = res.view.scroll;
    // Show non-blocking Fit-all hint if zooming out past fit when cameras extend beyond take (fixes T8)
    const hint = $('tlExtendHint');
    if (hint) {
      const hasExt = !state.viewAll && state.cameras.some(c => (c.offsetSec + (c.duration || 0)) > state.duration + 0.5 || c.offsetSec < -0.5);
      hint.hidden = !(res.clampedMin && hasExt);
    }
    renderTimeline();
    setTimelineScroll(res.view.scroll, false);
    if (sc && Math.abs(sc.scrollTop - savedScrollTop) > 0.5) sc.scrollTop = savedScrollTop;
  }

  function zoomByStep(mult) {
    const v = getTimelineView();
    const px = TV.timeToX(v, state.playheadSrc);
    const anchor = (px >= 0 && px <= v.viewportPx) ? px : v.viewportPx / 2;
    applyZoomFactor(mult, anchor);
  }

  function applyTimelineZoom(sliderOrLegacy) {
    // Support logarithmic slider [0..1]
    if (state.duration <= 0) return;
    const v0 = getTimelineView();
    const s = Number(sliderOrLegacy) || 0;
    const nextPps = s <= 0.001 ? v0.fitPps : TV.sliderToPps(s, v0.minPps, v0.maxPps);
    const px = TV.timeToX(v0, state.playheadSrc);
    const anchor = (px >= 0 && px <= v0.viewportPx) ? px : v0.viewportPx / 2;
    applyZoomFactor(nextPps / Math.max(1e-9, v0.pps), anchor);
  }

  function toggleFitTake() {
    if (state.duration <= 0) return;
    const v = getTimelineView();
    if (v.fitsViewport && !state.viewAll && state.prevView) {
      const prev = state.prevView;
      state.prevView = null;
      state.viewAll = !!prev.viewAll;
      state.pps = prev.pps;
      state.scroll = prev.scroll;
      renderTimeline();
      setTimelineScroll(state.scroll, false);
      updateFitButtons();
      return;
    }
    state.prevView = { pps: v.pps, scroll: v.scroll, viewAll: state.viewAll };
    pushViewHistory(v);
    setTimelineViewMode(false);
  }

  function zoomToSelectionOrPlayhead() {
    if (state.duration <= 0) return;
    const v0 = getTimelineView();
    pushViewHistory(v0);
    let s, e;
    if (state.selection && state.selection.end - state.selection.start >= 0.05) {
      s = state.selection.start; e = state.selection.end;
    } else {
      s = Math.max(v0.t0, state.playheadSrc - 10);
      e = Math.min(v0.t1, state.playheadSrc + 10);
    }
    const next = TV.zoomToRange(v0, s, e, 0.08);
    state.pps = next.fitsViewport ? null : next.pps;
    state.scroll = next.scroll;
    renderTimeline();
    setTimelineScroll(next.scroll, false);
  }

  function setTimelineViewMode(all) {
    const v0 = getTimelineView();
    const nextMode = all ? 'all' : 'take';
    const next = TV.switchViewMode(v0, nextMode, state.duration, state.cameras);
    state.viewAll = !!all;
    state.viewAllRange = null;
    state.pps = next.fitsViewport ? null : next.pps;
    state.scroll = next.scroll;
    if ($('tlExtendHint')) $('tlExtendHint').hidden = true;
    renderTimeline();
    setTimelineScroll(state.scroll, false);
    updateFitButtons();
  }

  function updateFitButtons() {
    const v = state.duration > 0 ? getTimelineView() : null;
    if ($('fitTakeBtn')) {
      const on = !state.viewAll && (!v || v.fitsViewport);
      $('fitTakeBtn').classList.toggle('on', on);
      $('fitTakeBtn').setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if ($('fitAllBtn')) {
      $('fitAllBtn').classList.toggle('on', !!state.viewAll);
      $('fitAllBtn').setAttribute('aria-pressed', state.viewAll ? 'true' : 'false');
      $('fitAllBtn').disabled = state.cameras.length === 0;
    }
    if ($('zoomSlider') && v) {
      $('zoomSlider').value = String(TV.ppsToSlider(v.pps, v.minPps, v.maxPps).toFixed(3));
    }
    if ($('viewSpanInfo')) {
      if (!v) $('viewSpanInfo').textContent = '';
      else {
        const winSec = v.viewportPx / Math.max(1e-9, v.pps);
        $('viewSpanInfo').textContent = (v.pps < 1 ? v.pps.toFixed(2) : Math.round(v.pps)) + ' px/s · ' + L.fmtRulerTime(winSec, winSec < 10 ? 0.5 : 1);
      }
    }
  }

  function syncHorizontalScroll(scrollLeft) {
    setTimelineScroll(scrollLeft, false);
  }

  function ensureTrackPyramid(trk) {
    const peaks = state.peaksCache[trk.id];
    if (!peaks || !peaks.length) return null;
    const cached = state.peakPyramids[trk.id];
    if (cached && cached._src === peaks && cached.duration === state.duration) return cached;
    const pyr = TV.buildPeakPyramid(peaks, state.duration, false);
    pyr._src = peaks;
    state.peakPyramids[trk.id] = pyr;
    return pyr;
  }

  function renderTimeline() {
    const container = $('tracksContainer');
    if (!container) return;
    const sc = $('tlScroller');
    const savedScrollTop = sc ? sc.scrollTop : 0;
    container.innerHTML = '';
    container.classList.toggle('trk-compact', state.trackHeight < 72);
    container.classList.toggle('trk-tight', state.trackHeight < 60);
    const v = getTimelineView();
    const w = v.width;
    const stageW = getTrackHeadWidth() + w;
    if ($('tlCanvasStage')) {
      $('tlCanvasStage').style.minWidth = stageW + 'px';
      $('tlCanvasStage').style.width = stageW + 'px';
    }
    if ($('rulerScroll')) $('rulerScroll').style.width = w + 'px';

    drawRuler(w);
    if (state.cameras.length > 0) renderCamLane();
    renderVideoTracks();
    renderCaptionLane();
    renderGraphicsLane();
    renderPhotoLane();
    renderInsertLane();

    const visibleTracks = state.tracks.filter(t => state.showUnused || !t.hidden);
    for (const trk of visibleTracks) {
      const built = buildTrackRow(trk, w);
      container.appendChild(built.row);
      drawTrackCanvas(built.cv, built.regChips, trk, w);
    }

    updateSelectionButtons();
    updateFitButtons();
    updateClipToolbar();
    updateOffscreenChip();
    drawMinimap();
    if (sc && Math.abs(sc.scrollTop - savedScrollTop) > 0.5) sc.scrollTop = savedScrollTop;
  }

  /** v6.3: one audio track row (head + waveform lane + clip layer); renderTimeline builds all, refreshTrackRows swaps a few. */
  function buildTrackRow(trk, w) {
      const row = document.createElement('div');
      row.className = 'track-row' + (trk.id === state.activeTrackId ? ' selected' : '') + (trk.muted ? ' muted-track' : '');
      row.dataset.trackId = trk.id;

      const head = document.createElement('div');
      head.className = 'track-head';
      head.onclick = e => {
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
      nameInp.type = 'text'; nameInp.className = 'track-name'; nameInp.value = trk.name;
      nameInp.onchange = () => { pushUndo(); trk.name = nameInp.value.trim() || trk.name; refreshAutoSwitchMicMap(); renderMixerStrips(); };
      const tag = document.createElement('span');
      tag.className = 'track-tag';
      tag.textContent = trk.isMainMix ? 'REF' : (trk.isSilent ? 'SILENT' : (trk.channelCount === 2 ? 'ST' : 'MONO'));
      top.append(nameInp, tag);

      const ctrls = document.createElement('div');
      ctrls.className = 'track-ctrls';
      const mBtn = document.createElement('button');
      mBtn.className = 'trk-btn' + (trk.muted ? ' m-on' : '');
      mBtn.dataset.role = 'm';
      mBtn.textContent = 'M'; mBtn.title = 'Mute track';
      mBtn.onclick = () => toggleTrackFlag(trk, 'muted');

      const sBtn = document.createElement('button');
      sBtn.className = 'trk-btn' + (trk.solo ? ' s-on' : '');
      sBtn.dataset.role = 's';
      sBtn.textContent = 'S'; sBtn.title = 'Solo track';
      sBtn.onclick = () => toggleTrackFlag(trk, 'solo');

      const aBtn = document.createElement('button');
      aBtn.className = 'trk-btn' + (trk.autoLevel ? ' a-on' : '');
      aBtn.dataset.role = 'a';
      aBtn.textContent = 'Auto'; aBtn.title = 'Gentle peak-safe Auto-Level for this track';
      aBtn.onclick = () => toggleTrackFlag(trk, 'autoLevel');

      const spBtn = document.createElement('button');
      spBtn.className = 'trk-btn trk-split'; spBtn.dataset.trackId = trk.id;
      spBtn.textContent = '✂'; spBtn.title = 'Split THIS track at the playhead (B)';
      spBtn.onclick = e => { e.stopPropagation(); splitTrackAtPlayhead(trk.id); spBtn.blur(); };
      ctrls.append(mBtn, sBtn, aBtn, spBtn);

      const gainRow = document.createElement('div');
      gainRow.className = 'track-gain';
      const gainInp = document.createElement('input');
      gainInp.type = 'range'; gainInp.min = '-24'; gainInp.max = '24'; gainInp.step = '0.1'; gainInp.value = String(trk.gainDb || 0);
      const gainLbl = document.createElement('span');
      gainLbl.className = 'mono';
      gainLbl.textContent = (trk.gainDb >= 0 ? '+' : '') + Number(trk.gainDb).toFixed(1) + ' dB';
      gainInp.dataset.role = 'gain'; gainLbl.dataset.role = 'gainLbl';
      let tlGainUndo = false;
      gainInp.oninput = () => {
        if (!tlGainUndo) { pushUndo(); tlGainUndo = true; }
        trk.gainDb = Number(gainInp.value);
        gainLbl.textContent = (trk.gainDb >= 0 ? '+' : '') + Number(trk.gainDb).toFixed(1) + ' dB';
        mixerChanged();
        syncTrackGainUi(trk, 'timeline');
      };
      gainInp.onchange = () => { tlGainUndo = false; };
      gainRow.append(gainInp, gainLbl);
      head.append(stripe, top, ctrls, gainRow);

      const waveWrap = document.createElement('div');
      waveWrap.className = 'track-wave-wrap';
      waveWrap.style.width = w + 'px';
      const cv = document.createElement('canvas');
      cv.height = state.trackHeight; cv.dataset.trackId = trk.id;
      waveWrap.appendChild(cv);
      const regChips = document.createElement('div');
      regChips.className = 'reg-chips';
      waveWrap.appendChild(regChips);
      attachWaveInteractions(cv, trk.id);

      const rmBtn = document.createElement('button');
      rmBtn.className = 'trk-btn danger';
      rmBtn.textContent = '×';
      rmBtn.title = 'Remove audio track';
      rmBtn.onclick = e => {
        e.stopPropagation();
        if (state.tracks.length <= 1) { toast('Cannot remove the last audio track'); return; }
        pushUndo();
        if (state.buffers[trk.id]) deletedBuffersCache[trk.id] = state.buffers[trk.id];
        if (state.peaksCache[trk.id]) deletedPeaksCache[trk.id] = state.peaksCache[trk.id];
        state.tracks = state.tracks.filter(x => x.id !== trk.id);
        delete state.buffers[trk.id];
        delete state.peaksCache[trk.id];
        delete state.peakPyramids[trk.id];
        if (state.activeTrackId === trk.id) state.activeTrackId = state.tracks[0].id;
        rebuildMasterCache(true);
        renderTimeline();
        renderMixerStrips();
        toast('Removed track "' + trk.name + '" — press ⌘Z to undo');
      };
      ctrls.appendChild(rmBtn);
      buildClipLayer(trk, waveWrap);

      row.append(head, waveWrap);
      return { row, cv, regChips };
  }
  /** Rebuild only the given audio track rows in place (razor split, clip fade/trim/move) — no full timeline rebuild. */
  function refreshTrackRows(ids) {
    const container = $('tracksContainer');
    if (!container) return renderTimeline();
    const w = getTimelineView().width;
    for (const id of ids) {
      const trk = state.tracks.find(t => t.id === id);
      const old = container.querySelector('.track-row[data-track-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
      if (!trk || !old) { renderTimeline(); return; }
      const built = buildTrackRow(trk, w);
      container.replaceChild(built.row, old);
      drawTrackCanvas(built.cv, built.regChips, trk, w);
    }
    updateSelectionButtons(); updateClipToolbar(); drawMinimap();
  }
  let _rowRefreshIds = new Set(), _rowRefreshRaf = 0;
  /** Coalesce row refreshes to one per animation frame (drag moves fire far more often than the screen paints). */
  function scheduleTrackRowRefresh(id) {
    _rowRefreshIds.add(id);
    if (_rowRefreshRaf) return;
    _rowRefreshRaf = requestAnimationFrame(() => { _rowRefreshRaf = 0; const ids = Array.from(_rowRefreshIds); _rowRefreshIds = new Set(); refreshTrackRows(ids); });
  }

  function updateTrackSelectionClasses() {
    for (const row of document.querySelectorAll('.track-row')) {
      row.classList.toggle('selected', row.dataset.trackId === state.activeTrackId);
    }
  }

  // Virtualised Ruler Canvas (width <= viewport + 2*margin, never hits 30k px cap!)
  function drawRuler(w) {
    try { renderTakeTrimLayer(w); } catch (err) { console.warn(err); }
    const cv = $('rulerCanvas');
    if (!cv) return;
    const view = getTimelineView();
    const slice = TV.computeVirtualSlice(view, 500);
    const dpr = window.devicePixelRatio || 1, h = 32;
    cv.style.width = slice.canvasWidth + 'px';
    cv.style.height = h + 'px';
    cv.style.transform = 'translateX(' + slice.startX + 'px)';
    cv.width = Math.round(slice.canvasWidth * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#151520';
    ctx.fillRect(0, 0, slice.canvasWidth, h);
    if (state.duration <= 0) return;

    const toLocalX = t => (t - view.t0) * view.pps - slice.startX;

    if (view.extended) {
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      const xa = toLocalX(0), xb = toLocalX(state.duration);
      if (xa > 0) ctx.fillRect(0, 0, xa, h);
      if (xb < slice.canvasWidth) ctx.fillRect(xb, 0, slice.canvasWidth - xb, h);
      ctx.strokeStyle = 'rgba(255,184,77,0.8)';
      ctx.beginPath();
      if (xa >= 0 && xa <= slice.canvasWidth) { ctx.moveTo(xa + 0.5, 0); ctx.lineTo(xa + 0.5, h); }
      if (xb >= 0 && xb <= slice.canvasWidth) { ctx.moveTo(xb + 0.5, 0); ctx.lineTo(xb + 0.5, h); }
      ctx.stroke();
    }

    const plan = TV.computeRulerPlan(view, slice.tStart, slice.tEnd);
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.fillStyle = '#a8a8c0';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (const t of plan.major) {
      const x = Math.round(toLocalX(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, h - 11); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillText(TV.formatTimecode(t, state.tcFormat, view.fps, plan.step), x + 4, 14);
    }
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    for (const t of plan.minor) {
      const x = Math.round(toLocalX(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, h - 6); ctx.lineTo(x, h); ctx.stroke();
    }
    if (plan.showFrames) {
      ctx.strokeStyle = 'rgba(106,168,255,0.28)';
      for (const t of plan.frames) {
        const x = Math.round(toLocalX(t)) + 0.5;
        ctx.beginPath(); ctx.moveTo(x, h - 4); ctx.lineTo(x, h); ctx.stroke();
      }
    }
    ctx.restore();

    // Time selection = translucent AMBER band + duration badge (spec §6.7)
    const selBadge = $('tlSelBadge');
    if (state.selection && state.selection.end - state.selection.start >= 0.03) {
      const x0 = toLocalX(state.selection.start), x1 = toLocalX(state.selection.end);
      ctx.fillStyle = 'rgba(255, 184, 77, 0.28)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
      ctx.strokeStyle = '#ffb84d';
      ctx.beginPath(); ctx.moveTo(x0 + 0.5, 0); ctx.lineTo(x0 + 0.5, h); ctx.moveTo(x1 + 0.5, 0); ctx.lineTo(x1 + 0.5, h); ctx.stroke();
      if (selBadge) {
        selBadge.hidden = false;
        selBadge.textContent = (state.selection.end - state.selection.start).toFixed(1) + 's';
        selBadge.style.left = (((state.selection.start + state.selection.end) / 2 - view.t0) * view.pps) + 'px';
      }
    } else if (selBadge) {
      selBadge.hidden = true;
    }

    ctx.strokeStyle = '#ffb84d'; ctx.setLineDash([3, 3]);
    for (const sp of state.splitPoints) {
      const x = toLocalX(sp);
      if (x >= -2 && x <= slice.canvasWidth + 2) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    }
    ctx.setLineDash([]);

    const chips = $('cutChips');
    if (chips) {
      chips.innerHTML = '';
      const cutPill = $('cutCountPill');
      if (cutPill) {
        cutPill.hidden = state.cuts.length === 0;
        cutPill.textContent = state.cuts.length + (state.cuts.length === 1 ? ' cut' : ' cuts');
      }
      for (const c of state.cuts) {
        const x0 = TV.timeToContentX(view, c.start), x1 = TV.timeToContentX(view, c.end);
        const chip = document.createElement('div');
        chip.className = 'cut-chip';
        chip.style.left = x0 + 'px';
        chip.style.width = Math.max(28, x1 - x0) + 'px';
        chip.title = 'Removed ' + (c.end - c.start).toFixed(1) + 's — click to restore';
        chip.textContent = '✂ ' + (c.end - c.start).toFixed(1) + 's ×';
        chip.onclick = e => {
          e.stopPropagation();
          pushUndo();
          state.cuts = state.cuts.filter(k => k.id !== c.id);
          rebuildMasterCache(true);
          renderTimeline();
          toast('Restored cut region');
        };
        chips.appendChild(chip);
      }
    }

    // Playhead = 2 px WHITE line + white triangle handle (spec §6.7)
    const px = toLocalX(state.playheadSrc);
    if (px >= -10 && px <= slice.canvasWidth + 10) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath(); ctx.moveTo(px - 6, 0); ctx.lineTo(px + 6, 0); ctx.lineTo(px, 10); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(px, 9); ctx.lineTo(px, h); ctx.stroke();
      ctx.lineWidth = 1;
    }
    if ($('tlTcFmtBadge')) $('tlTcFmtBadge').textContent = state.tcFormat;
  }

  // Virtualised Audio Track Canvas (uses Peak Pyramid, never hits 30k px cap!)
  function drawTrackCanvas(cv, regChips, trk, w) {
    const view = getTimelineView();
    const slice = TV.computeVirtualSlice(view, 500);
    const dpr = window.devicePixelRatio || 1, h = state.trackHeight;
    cv.style.width = slice.canvasWidth + 'px';
    cv.style.height = h + 'px';
    cv.style.transform = 'translateX(' + slice.startX + 'px)';
    cv.width = Math.round(slice.canvasWidth * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#0c0e14';
    ctx.fillRect(0, 0, slice.canvasWidth, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(slice.canvasWidth, h / 2); ctx.stroke();

    const toLocalX = t => (t - view.t0) * view.pps - slice.startX;
    const pyr = ensureTrackPyramid(trk);
    const lvl = pyr ? TV.pickPyramidLevel(pyr, view.pps) : null;
    const peaks = lvl ? lvl.peaks : state.peaksCache[trk.id];

    if (peaks && peaks.length > 0 && state.duration > 0) {
      ctx.fillStyle = trk.color;
      ctx.globalAlpha = 0.88;
      const mid = h / 2, maxAmp = h * 0.43;
      const dur = Math.max(0.001, state.duration);
      const clipsArr = Array.isArray(trk.clips) && trk.clips.length ? trk.clips : null;
      const invPps = 1 / Math.max(1e-9, view.pps);
      for (let lx = 0; lx < slice.canvasWidth; lx++) {
        const cx = slice.startX + lx;
        const tA = view.t0 + cx * invPps;
        const tB = tA + invPps;
        if (tB < 0 || tA > dur) continue;
        let sA = tA, sB = tB, g = 1;
        if (clipsArr) {
          const tm = (tA + tB) * 0.5, c = L.clipAtTime(clipsArr, tm);
          if (!c) continue;
          sA = tA - c.start + c.srcStart; sB = tB - c.start + c.srcStart;
          if (sB < 0 || sA > dur) continue;
          if ((c.fadeIn || 0) > 0 || (c.fadeOut || 0) > 0) g = L.clipFadeGainAt(c, tm);
          if (g <= 0.003) continue;
        }
        const b0 = Math.max(0, Math.floor((Math.max(0, sA) / dur) * peaks.length));
        const b1 = Math.max(b0 + 1, Math.floor((Math.min(dur, sB) / dur) * peaks.length));
        let mx = 0;
        for (let b = b0; b < b1 && b < peaks.length; b++) if (peaks[b] > mx) mx = peaks[b];
        const barH = Math.max(1, mx * maxAmp * g);
        ctx.fillRect(lx, mid - barH, 1, barH * 2);
      }
      ctx.globalAlpha = 1;
    }

    if (Array.isArray(trk.clips) && trk.clips.length && state.duration > 0) {
      const sorted = trk.clips.slice().sort((a, b) => a.start - b.start);
      let cur = 0; const gaps = [];
      for (const c of sorted) { if (c.start > cur + 0.01) gaps.push([cur, c.start]); cur = Math.max(cur, c.start + c.duration); }
      if (cur < state.duration - 0.01) gaps.push([cur, state.duration]);
      ctx.fillStyle = 'rgba(0,0,0,0.52)';
      for (const [g0, g1] of gaps) {
        const xa = toLocalX(g0), xb = toLocalX(g1);
        if (xb >= 0 && xa <= slice.canvasWidth) ctx.fillRect(xa, 0, Math.max(1, xb - xa), h);
      }
    }

    if (view.extended) {
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      const xa = toLocalX(0), xb = toLocalX(state.duration);
      if (xa > 0) ctx.fillRect(0, 0, xa, h);
      if (xb < slice.canvasWidth) ctx.fillRect(xb, 0, slice.canvasWidth - xb, h);
    }

    regChips.innerHTML = '';
    for (const r of (trk.regions || [])) {
      const lx0 = toLocalX(r.start), lx1 = toLocalX(r.end);
      if (lx1 >= 0 && lx0 <= slice.canvasWidth) {
        ctx.fillStyle = r.depthDb <= -30 ? 'rgba(255, 184, 77, 0.24)' : 'rgba(182, 124, 255, 0.24)';
        ctx.fillRect(lx0, 0, Math.max(2, lx1 - lx0), h);
        ctx.strokeStyle = r.depthDb <= -30 ? '#ffb84d' : '#b67cff';
        ctx.strokeRect(lx0 + 0.5, 0.5, Math.max(2, lx1 - lx0) - 1, h - 1);
      }
      const chip = document.createElement('div');
      chip.className = 'reg-chip';
      chip.style.left = (TV.timeToContentX(view, r.start) + 2) + 'px';
      chip.textContent = '🔇 ' + r.depthDb + ' dB ×';
      chip.onclick = e => {
        e.stopPropagation();
        pushUndo();
        trk.regions = trk.regions.filter(x => x.id !== r.id);
        rebuildMasterCache(true);
        renderTimeline();
        toast('Removed track silence region');
      };
      regChips.appendChild(chip);
    }

    for (const c of state.cuts) {
      const x0 = toLocalX(c.start), x1 = toLocalX(c.end);
      if (x1 < 0 || x0 > slice.canvasWidth) continue;
      ctx.fillStyle = 'rgba(255, 80, 80, 0.26)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
      ctx.strokeStyle = 'rgba(255, 107, 107, 0.85)';
      ctx.beginPath(); ctx.moveTo(x0, 0); ctx.lineTo(x0, h); ctx.moveTo(x1, 0); ctx.lineTo(x1, h); ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(255, 184, 77, 0.7)'; ctx.setLineDash([4, 4]);
    for (const sp of state.splitPoints) {
      const x = toLocalX(sp);
      if (x >= -2 && x <= slice.canvasWidth + 2) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    }
    ctx.setLineDash([]);

    // Time selection = translucent AMBER (spec §6.7)
    if (state.selection && state.selection.end - state.selection.start >= 0.03) {
      const x0 = toLocalX(state.selection.start), x1 = toLocalX(state.selection.end);
      if (x1 >= 0 && x0 <= slice.canvasWidth) {
        const isThis = !state.selection.trackId || state.selection.trackId === trk.id;
        ctx.fillStyle = isThis ? 'rgba(255, 184, 77, 0.28)' : 'rgba(255, 184, 77, 0.12)';
        ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
        ctx.strokeStyle = '#ffb84d';
        ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1);
      }
    }

    // Playhead = 2 px WHITE line (spec §6.7)
    const px = toLocalX(state.playheadSrc);
    if (px >= -2 && px <= slice.canvasWidth + 2) {
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  function drawAllPlayheads() {
    const w = getTimelinePixelWidth();
    if (state.step !== 'grade') {
      drawRuler(w);
      const visibleTracks = state.tracks.filter(t => state.showUnused || !t.hidden);
      for (const trk of visibleTracks) {
        const row = document.querySelector('.track-row[data-track-id="' + trk.id + '"]');
        if (!row) continue;
        const cv = row.querySelector('canvas'), chips = row.querySelector('.reg-chips');
        if (cv && chips) drawTrackCanvas(cv, chips, trk, w);
      }
    }
    updateOffscreenChip();
    drawMinimap();
  }

  // Overview Minimap (28px, spec §6.4 — shared by Timeline and Step 4 Grade Navigator!)
  function drawMinimapToCanvas(cv) {
    if (!cv || state.duration <= 0) return;
    const rect = cv.getBoundingClientRect();
    const w = Math.max(120, Math.round(rect.width || 600));
    const h = 28;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0e0f17';
    ctx.fillRect(0, 0, w, h);

    const view = getTimelineView();
    // Summed waveform from first visible track with peaks
    const refTrk = state.tracks.find(t => !t.hidden && state.peaksCache[t.id]) || state.tracks[0];
    const peaks = refTrk ? state.peaksCache[refTrk.id] : null;
    if (peaks && peaks.length > 0) {
      ctx.fillStyle = 'rgba(130, 152, 195, 0.52)';
      const mid = h / 2, amp = h * 0.4;
      for (let x = 0; x < w; x++) {
        const t = TV.minimapXToTime(view, x, w);
        if (t < 0 || t > state.duration) continue;
        const idx = Math.min(peaks.length - 1, Math.max(0, Math.floor((t / state.duration) * peaks.length)));
        const bh = Math.max(1, peaks[idx] * amp);
        ctx.fillRect(x, mid - bh, 1, bh * 2);
      }
    }
    // Cut markers
    ctx.fillStyle = 'rgba(255, 107, 107, 0.42)';
    for (const c of state.cuts) {
      const x0 = TV.minimapTimeToX(view, c.start, w), x1 = TV.minimapTimeToX(view, c.end, w);
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    }
    // Camera cut ticks
    ctx.fillStyle = 'rgba(106, 168, 255, 0.55)';
    for (const cc of state.cameraCuts) {
      const x = TV.minimapTimeToX(view, cc.start, w);
      ctx.fillRect(x, 0, 1.5, 6);
    }
    // Selection (amber)
    if (state.selection && state.selection.end - state.selection.start >= 0.03) {
      const x0 = TV.minimapTimeToX(view, state.selection.start, w);
      const x1 = TV.minimapTimeToX(view, state.selection.end, w);
      ctx.fillStyle = 'rgba(255, 184, 77, 0.45)';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    }
    // Viewport rectangle (blue outline + left/right handles)
    const vr = TV.minimapViewportRect(view, w);
    ctx.fillStyle = 'rgba(47, 111, 224, 0.18)';
    ctx.fillRect(vr.x, 1, vr.width, h - 2);
    ctx.strokeStyle = '#6aa8ff';
    ctx.lineWidth = 2;
    ctx.strokeRect(vr.x + 1, 1, Math.max(6, vr.width - 2), h - 2);
    ctx.fillStyle = '#6aa8ff';
    ctx.fillRect(vr.x, 6, 3, h - 12);
    ctx.fillRect(vr.x + vr.width - 3, 6, 3, h - 12);

    // Playhead (white)
    const px = TV.minimapTimeToX(view, state.playheadSrc, w);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(px - 1, 0, 2, h);
  }

  function drawMinimap() {
    if ($('tlMinimapCanvas') && !$('tlMinimapCanvas').closest('[hidden]')) drawMinimapToCanvas($('tlMinimapCanvas'));
    if ($('gradeMinimapCanvas') && !$('gradeMinimapDock').hidden) drawMinimapToCanvas($('gradeMinimapCanvas'));
  }

  function initMinimapInteractions(cv, isGradeNav) {
    if (!cv) return;
    let mode = null; // 'pan' | 'left' | 'right' | 'scrub'
    let dragStartX = 0, startT0 = 0, startT1 = 0;

    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0 || state.duration <= 0) return;
      const rect = cv.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const view = getTimelineView();
      if (isGradeNav) {
        mode = 'scrub';
        state.playheadSrc = L.clamp(TV.minimapXToTime(view, x, rect.width), 0, state.duration);
        drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true);
        cv.setPointerCapture(e.pointerId);
        return;
      }
      const vr = TV.minimapViewportRect(view, rect.width);
      dragStartX = x; startT0 = vr.t0; startT1 = vr.t1;
      if (Math.abs(x - vr.x) <= 7) mode = 'left';
      else if (Math.abs(x - (vr.x + vr.width)) <= 7) mode = 'right';
      else if (x >= vr.x && x <= vr.x + vr.width) mode = 'pan';
      else {
        // Click outside viewport -> recenter there
        const tClick = TV.minimapXToTime(view, x, rect.width);
        const nextScr = (tClick - view.t0) * view.pps - view.viewportPx / 2;
        setTimelineScroll(nextScr, true);
        drawAllPlayheads();
        mode = 'pan';
        const vr2 = TV.minimapViewportRect(getTimelineView(), rect.width);
        startT0 = vr2.t0; startT1 = vr2.t1; dragStartX = x;
      }
      cv.setPointerCapture(e.pointerId);
    });

    cv.addEventListener('pointermove', e => {
      if (state.duration <= 0) return;
      const rect = cv.getBoundingClientRect();
      const x = L.clamp(e.clientX - rect.left, 0, rect.width);
      const view = getTimelineView();
      const tip = $('tlMinimapTip');
      if (tip && !isGradeNav) {
        const vr = TV.minimapViewportRect(view, rect.width);
        tip.hidden = false;
        tip.textContent = L.fmtRulerTime(vr.t0, 1) + ' – ' + L.fmtRulerTime(vr.t1, 1) + ' (' + L.fmtRulerTime(vr.t1 - vr.t0, 1) + ' of ' + L.fmtRulerTime(view.span, 1) + ')';
      }
      if (!mode) return;
      if (mode === 'scrub') {
        state.playheadSrc = L.clamp(TV.minimapXToTime(view, x, rect.width), 0, state.duration);
        drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true);
        return;
      }
      const dt = ((x - dragStartX) / Math.max(1, rect.width)) * view.span;
      if (mode === 'pan') {
        const nextScr = (startT0 + dt - view.t0) * view.pps;
        setTimelineScroll(nextScr, true);
        drawAllPlayheads();
      } else if (mode === 'left') {
        const nt0 = L.clamp(startT0 + dt, view.t0, startT1 - 0.5);
        const next = TV.zoomToRange(view, nt0, startT1, 0);
        state.pps = next.fitsViewport ? null : next.pps;
        state.scroll = next.scroll;
        renderTimeline();
        setTimelineScroll(next.scroll, true);
      } else if (mode === 'right') {
        const nt1 = L.clamp(startT1 + dt, startT0 + 0.5, view.t1);
        const next = TV.zoomToRange(view, startT0, nt1, 0);
        state.pps = next.fitsViewport ? null : next.pps;
        state.scroll = next.scroll;
        renderTimeline();
        setTimelineScroll(next.scroll, true);
      }
    });

    cv.addEventListener('pointerup', () => { mode = null; });
    cv.addEventListener('pointerleave', () => { if ($('tlMinimapTip') && !mode) $('tlMinimapTip').hidden = true; });
    cv.addEventListener('dblclick', () => { if (!isGradeNav) toggleFitTake(); });
  }

  // Ruler Scrubbing (spec §6.6: pointer-down/drag on ruler ALWAYS scrubs playhead, NEVER makes a selection!)
  function attachRulerInteractions(cv) {
    if (!cv) return;
    let scrubbing = false, lastClientX = 0, edgeRaf = 0, lastTs = 0;
    const scrubAtClientX = clientX => {
      const sc = $('tlScroller');
      if (!sc || state.duration <= 0) return;
      const scRect = sc.getBoundingClientRect();
      const vpX = clientXToLaneX(clientX);
      const view = getTimelineView();
      const rawT = TV.xToTime(view, vpX);
      if (rawT < 0) {
        state.playheadSrc = 0;
        toast('Before take start (00:00)');
      } else {
        state.playheadSrc = L.clamp(rawT, 0, state.duration);
      }
      const flag = $('tlPlayheadFlag');
      if (flag) {
        flag.hidden = false;
        flag.textContent = TV.formatTimecode(state.playheadSrc, state.tcFormat, view.fps, 0.1);
        flag.style.left = TV.timeToContentX(view, state.playheadSrc) + 'px';
      }
      if (state.playing) startPlayback(state.playbackRate);
      else { drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true); }
    };
    const edgeLoop = ts => {
      if (!scrubbing) { edgeRaf = 0; return; }
      const sc = $('tlScroller');
      const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
      lastTs = ts;
      if (sc) {
        const scRect = sc.getBoundingClientRect();
        const vpX = clientXToLaneX(lastClientX);
        const vel = TV.computeEdgeAutoScroll(vpX, getTimelineViewportPx(), 40);
        if (Math.abs(vel) > 1) {
          setTimelineScroll(state.scroll + vel * dt, true);
          scrubAtClientX(lastClientX);
        }
      }
      edgeRaf = requestAnimationFrame(edgeLoop);
    };
    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      scrubbing = true; lastClientX = e.clientX; lastTs = 0;
      cv.setPointerCapture(e.pointerId);
      scrubAtClientX(e.clientX);
      if (!edgeRaf) edgeRaf = requestAnimationFrame(edgeLoop);
    });
    cv.addEventListener('pointermove', e => {
      if (!scrubbing) return;
      lastClientX = e.clientX;
      scrubAtClientX(e.clientX);
    });
    cv.addEventListener('pointerup', () => {
      scrubbing = false;
      if ($('tlPlayheadFlag')) $('tlPlayheadFlag').hidden = true;
    });
    cv.addEventListener('contextmenu', e => {
      e.preventDefault();
      const menu = $('rulerCtxMenu');
      if (!menu) return;
      for (const b of menu.querySelectorAll('[data-tcfmt]')) b.classList.toggle('on', b.dataset.tcfmt === state.tcFormat);
      menu.style.left = Math.min(window.innerWidth - 190, e.clientX) + 'px';
      menu.style.top = Math.min(window.innerHeight - 110, e.clientY) + 'px';
      menu.hidden = false;
    });
  }

  // Lane interactions: click = place playhead + select clip; drag = range selection WITHOUT moving playhead (fixes T5, T6, T7!)
  function attachWaveInteractions(cv, trackId) {
    let dragging = false, anchorSec = 0, lastClientX = 0, edgeRaf = 0, lastTs = 0, didDrag = false;
    const clientXToRawTime = clientX => {
      const sc = $('tlScroller');
      if (!sc) return 0;
      const scRect = sc.getBoundingClientRect();
      const vpX = clientXToLaneX(clientX);
      return TV.xToTime(getTimelineView(), vpX);
    };
    const updateSelFromClientX = clientX => {
      const raw = clientXToRawTime(clientX);
      const sec = L.clamp(raw, 0, state.duration);
      if (Math.abs(sec - anchorSec) > 0.04) {
        didDrag = true;
        state.selection = { start: Math.min(anchorSec, sec), end: Math.max(anchorSec, sec), trackId: trackId || null };
        updateSelectionButtons();
        drawAllPlayheads();
      }
    };
    const edgeLoop = ts => {
      if (!dragging) { edgeRaf = 0; return; }
      const sc = $('tlScroller');
      const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
      lastTs = ts;
      if (sc) {
        const scRect = sc.getBoundingClientRect();
        const vpX = clientXToLaneX(lastClientX);
        const vel = TV.computeEdgeAutoScroll(vpX, getTimelineViewportPx(), 40);
        if (Math.abs(vel) > 1) {
          setTimelineScroll(state.scroll + vel * dt, true);
          updateSelFromClientX(lastClientX);
        }
      }
      edgeRaf = requestAnimationFrame(edgeLoop);
    };
    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const raw = clientXToRawTime(e.clientX);
      if (raw < 0) {
        toast('Before take start (00:00) — only cameras exist here');
        return;
      }
      const sec = L.clamp(raw, 0, state.duration);
      // v6.1 Razor tool (C): click splits this track at clicked timestamp (Shift+Click splits all tracks)
      if (state.tlTool === 'razor' && trackId) {
        e.preventDefault(); e.stopPropagation();
        state.playheadSrc = sec;
        if (e.shiftKey) splitAllTracksAtTime(sec);
        else splitTrackAtTime(trackId, sec);
        drawAllPlayheads(); updateTimeDisplay(); updateMixerMeters();
        return;
      }
      anchorSec = sec;
      dragging = true; didDrag = false; lastClientX = e.clientX; lastTs = 0;
      if (trackId) { state.activeTrackId = trackId; updateTrackSelectionClasses(); }
      cv.setPointerCapture(e.pointerId);
      if (!edgeRaf) edgeRaf = requestAnimationFrame(edgeLoop);
    });
    cv.addEventListener('pointermove', e => {
      if (state.tlTool === 'razor') {
        updateRazorGuide(e.clientX);
        return;
      }
      if (!dragging) return;
      lastClientX = e.clientX;
      updateSelFromClientX(e.clientX);
    });
    cv.addEventListener('pointerleave', () => {
      if (state.tlTool === 'razor') hideRazorGuide();
    });
    cv.addEventListener('pointerup', e => {
      if (!dragging) return;
      dragging = false;
      const sec = L.clamp(clientXToRawTime(e.clientX), 0, state.duration);
      if (!didDrag && Math.abs(sec - anchorSec) <= 0.04) {
        state.playheadSrc = sec;
        if (trackId) selectClipAtTime(trackId, sec);
        renderInspector();
        if (state.playing) startPlayback(state.playbackRate);
        else { drawAllPlayheads(); updateTimeDisplay(); updateMixerMeters(); updateMulticamMonitors(true); }
      } else {
        // Range select: DO NOT move playhead (spec §6.6 / T6)!
        state.selection = { start: Math.min(anchorSec, sec), end: Math.max(anchorSec, sec), trackId: trackId || null };
        updateSelectionButtons();
        drawAllPlayheads();
      }
    });
    cv.addEventListener('dblclick', e => {
      if (state.splitPoints.length === 0) return;
      const sec = L.clamp(clientXToRawTime(e.clientX), 0, state.duration);
      const pts = [0, ...state.splitPoints.slice().sort((a, b) => a - b), state.duration];
      for (let i = 0; i < pts.length - 1; i++) {
        if (sec >= pts[i] && sec <= pts[i + 1]) {
          state.selection = { start: pts[i], end: pts[i + 1], trackId: trackId || null };
          updateSelectionButtons(); drawAllPlayheads(); break;
        }
      }
    });
  }

  // Camera Nudge Popover (spec §5.3)
  let _nudgeCamId = null;
  function openCamNudgePopover(cam, anchorEl) {
    const pop = $('camNudgePopover');
    if (!pop || !cam) return;
    _nudgeCamId = cam.id;
    $('cnpTitle').textContent = cam.name;
    const syncVal = () => { $('cnpVal').textContent = (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + ' s'; };
    syncVal();
    const doNudge = delta => {
      pushUndo();
      cam.offsetSec = Math.round((cam.offsetSec + delta) * 1000) / 1000;
      cam.syncConfidence = 'Manual';
      cam.syncMethod = 'manual';
      syncVal();
      afterCamOffsetChange();
      renderMultiviewTiles();
      renderVideoTracks();
      renderCameraImportCards();
      updateMulticamMonitors(true);
      renderInspector();
    };
    $('cnpM100').onclick = () => doNudge(-0.1);
    $('cnpM1f').onclick = () => doNudge(-0.04);
    $('cnpP1f').onclick = () => doNudge(0.04);
    $('cnpP100').onclick = () => doNudge(0.1);
    $('cnpMatchBtn').onclick = () => { closeCamNudgePopover(); openMatchPlayheadModal(cam); };
    if ($('cnpSnapBtn')) $('cnpSnapBtn').onclick = () => { snapCamToZero(cam.id); syncVal(); };
    renderCnpLink(cam);
    $('cnpVisualBtn').onclick = () => { closeCamNudgePopover(); visualSyncCamera(cam); };
    $('cnpHideBtn').onclick = () => {
      pushUndo(); cam.hidden = !cam.hidden;
      closeCamNudgePopover();
      renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true);
    };
    $('cnpClose').onclick = closeCamNudgePopover;

    const r = anchorEl ? anchorEl.getBoundingClientRect() : { left: 200, bottom: 200 };
    pop.style.left = Math.min(window.innerWidth - 310, Math.max(12, r.left)) + 'px';
    pop.style.top = Math.min(window.innerHeight - 230, r.bottom + 6) + 'px';
    pop.hidden = false;
  }
  function renderCnpLink(cam) {
    const host = $('cnpLinkHost');
    if (!host || !cam) return;
    host.innerHTML = '';
    host.appendChild(buildLinkSelect(cam, 'link-sel cnp-link-sel'));
    const lt = linkedTrackOf(cam);
    if (lt) {
      const bd = document.createElement('span'); bd.className = 'link-badge'; bd.textContent = '🔗 ' + lt.name; host.appendChild(bd);
      const ub = document.createElement('button'); ub.className = 'btn-ghost btn-xs'; ub.textContent = 'Unlink';
      ub.onclick = () => { linkCamToTrack(cam.id, ''); renderCnpLink(cam); };
      host.appendChild(ub);
    }
  }
  function closeCamNudgePopover() {
    if ($('camNudgePopover')) $('camNudgePopover').hidden = true;
    _nudgeCamId = null;
  }

  // Contextual Inspector (spec §3.3 & §5.3)
  function renderInspector() {
    const empty = $('inspEmpty');
    const camSec = $('inspCamSection');
    const cam = state.cameras.find(c => c.id === state.selectedCamId);
    if (camSec) {
      camSec.hidden = !cam;
      if (cam) {
        if ($('inspCamLabel')) $('inspCamLabel').textContent = cam.name + ' · offset ' + (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + ' s';
        const host = $('inspCamControls');
        if (host) {
          host.innerHTML = '';
          const row = document.createElement('div');
          row.className = 'insp-row';
          const mk = (lbl, d) => {
            const b = document.createElement('button');
            b.className = 'btn-secondary btn-xs'; b.textContent = lbl;
            b.onclick = () => {
              pushUndo();
              cam.offsetSec = Math.round((cam.offsetSec + d) * 1000) / 1000;
              cam.syncConfidence = 'Manual';
              afterCamOffsetChange();
              renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true); renderInspector();
            };
            return b;
          };
          row.append(mk('−100ms', -0.1), mk('−1f', -0.04), mk('+1f', 0.04), mk('+100ms', 0.1));
          const row2 = document.createElement('div');
          row2.className = 'insp-row';
          const mb = document.createElement('button');
          mb.className = 'btn-secondary btn-xs'; mb.textContent = 'Match Playhead…';
          mb.onclick = () => openMatchPlayheadModal(cam);
          const sb = document.createElement('button');
          sb.id = 'inspSnapZeroBtn';
          sb.className = 'btn-secondary btn-xs'; sb.textContent = '⇤ Snap to 00:00';
          sb.title = 'Put this video\'s first frame exactly at 00:00.00';
          sb.onclick = () => snapCamToZero(cam.id);
          row2.append(sb, mb);
          const row3 = document.createElement('div');
          row3.className = 'insp-row insp-link-row';
          const ls = buildLinkSelect(cam, 'link-sel insp-link-sel');
          ls.id = 'inspLinkSel';
          row3.appendChild(ls);
          const lt = linkedTrackOf(cam);
          if (lt) {
            const bd = document.createElement('span'); bd.className = 'link-badge'; bd.textContent = '🔗 Linked to ' + lt.name; row3.appendChild(bd);
            const ub = document.createElement('button'); ub.className = 'btn-ghost btn-xs'; ub.id = 'inspUnlinkBtn'; ub.textContent = 'Unlink'; ub.onclick = () => linkCamToTrack(cam.id, ''); row3.appendChild(ub);
            const cb = document.createElement('label'); cb.className = 'insp-chk';
            const ci = document.createElement('input'); ci.type = 'checkbox'; ci.checked = state.micToCam[lt.id] === cam.id;
            ci.onchange = () => { if (ci.checked) state.micToCam[lt.id] = cam.id; else if (state.micToCam[lt.id] === cam.id) state.micToCam[lt.id] = ''; refreshAutoSwitchMicMap(); };
            cb.append(ci, document.createTextNode(' Use for Auto-Switch'));
            row3.appendChild(cb);
          }
          host.append(row, row2, row3);
          if (cam.needsProxy) {
            const row4 = document.createElement('div'); row4.className = 'insp-row insp-warn';
            row4.textContent = '⚠ No picture in the browser (' + codecHintFor(cam) + '). ';
            const cb2 = document.createElement('button'); cb2.className = 'btn-primary btn-xs'; cb2.textContent = state.helper.connected ? 'Convert Preview' : 'Connect Mac Helper to Convert Preview';
            cb2.onclick = () => convertCamPreviewViaHelper(cam); row4.appendChild(cb2); host.appendChild(row4);
          }
        }
      }
    }
    const clipInfo = $('inspClipLabel');
    if (clipInfo) {
      if (state.selectedClip && state.selectedClip.kind === 'audio') {
        const trk = state.tracks.find(t => t.id === state.selectedClip.trackId);
        const clip = trk && trk.clips ? trk.clips.find(c => c.id === state.selectedClip.id) : null;
        clipInfo.textContent = clip ? (trk.name + ' · ' + clip.start.toFixed(1) + 's–' + (clip.start + clip.duration).toFixed(1) + 's') : 'No clip selected';
      } else {
        clipInfo.textContent = 'Click an audio clip on the timeline to adjust fades';
      }
    }
    if (empty) empty.hidden = !!(cam || (state.selectedClip && state.selectedClip.kind === 'audio') || state.selectedCueIdx >= 0);
  }

  function updateSelectionButtons() {
    const hasSel = !!(state.selection && state.selection.end - state.selection.start >= 0.03);
    $('cutBtn').disabled = !hasSel;
    $('muteRegBtn').disabled = !hasSel || !state.activeTrackId;
    $('clearSelBtn').disabled = !hasSel;
  }

  function performRippleCut() {
    if (!state.selection || state.selection.end - state.selection.start < 0.03) return;
    stopPlayback();
    pushUndo();
    const { start, end } = state.selection;
    state.cuts = L.normalizeCuts([...state.cuts, { id: L.uid('cut'), start, end }], state.duration);
    state.selection = null;
    rebuildMasterCache(true);
    renderTimeline();
    toast('Cut out ' + (end - start).toFixed(1) + 's across all tracks' + (state.cameras.length ? ' & cameras' : ''));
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
    toast('Added split marker at ' + L.fmtTime(t, true));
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
  // Step 3: Export Preview & MP4 / Multicam MP4 / WAV Rendering
  // =========================================================================
  const BG_PRESETS = {
    midnight: ['#121324', '#2b2548', '#1b1d36'],
    amber: ['#241710', '#6e3b17', '#1a120c'],
    ocean: ['#0d1b2a', '#1b4965', '#0b132b'],
    forest: ['#10221c', '#264d3d', '#0d1a16'],
    charcoal: ['#1b1b22', '#32323d', '#141419']
  };

  function syncExportModeUI() {
    const hasCams = state.cameras.length > 0;
    if (!hasCams) state.exportMode = 'card';
    const isMulti = hasCams && state.exportMode === 'multicam';

    $('exportModeWrap').hidden = !hasCams;
    $('exportModeMulti').classList.toggle('on', isMulti);
    $('exportModeCard').classList.toggle('on', !isMulti);
    $('cardOnlyBgControls').hidden = isMulti;
    $('showWaveWrap').hidden = isMulti;
    $('mcFpsWrap').hidden = !isMulti;
    $('exportPreviewTitle').textContent = isMulti ? 'Switched Multicam Preview (16:9)' : 'MP4 Video Frame Preview (16:9)';
    $('exportMp4Btn').textContent = isMulti ? '🎥 Export Multicam MP4' : '🎬 Export MP4';
  }

  function sampleAudioBars(outTime, barCount) {
    const bars = new Float32Array(barCount);
    if (!masterCache || masterCache.left.length === 0) return bars;
    const sr = masterCache.sampleRate, Lch = masterCache.left, Rch = masterCache.right;
    const center = Math.floor(outTime * sr), winHalf = Math.floor(sr * 0.12);
    const start = Math.max(0, center - winHalf), end = Math.min(Lch.length, center + winHalf);
    const step = Math.max(1, end - start) / barCount;
    for (let b = 0; b < barCount; b++) {
      const s0 = Math.floor(start + b * step);
      const s1 = Math.min(Lch.length, Math.max(s0 + 1, Math.floor(start + (b + 1) * step)));
      let sumSq = 0, cnt = 0;
      const stride = Math.max(1, Math.floor((s1 - s0) / 32));
      for (let i = s0; i < s1; i += stride) {
        const v = 0.5 * (Math.abs(Lch[i]) + Math.abs(Rch[i]));
        sumSq += v * v; cnt++;
      }
      bars[b] = L.clamp(Math.pow(Math.sqrt(sumSq / Math.max(1, cnt)) * 3.4, 0.7), 0.04, 1.0);
    }
    return bars;
  }

  function drawCardOverlays(ctx, W, H, outTime, allowWaveform) {
    const v = state.visual;
    // Logo overlay
    if (v.logoImage && v.logoImage.naturalWidth > 0) {
      const margin = Math.round(W * 0.04);
      const targetW = Math.round(W * (v.logoSize / 100));
      const targetH = Math.round(targetW * (v.logoImage.naturalHeight / v.logoImage.naturalWidth));
      let lx = margin, ly = margin;
      if (v.logoPos === 'top-right') { lx = W - targetW - margin; ly = margin; }
      else if (v.logoPos === 'bottom-left') { lx = margin; ly = H - targetH - margin; }
      else if (v.logoPos === 'bottom-right') { lx = W - targetW - margin; ly = H - targetH - margin; }
      else if (v.logoPos === 'center') { lx = (W - targetW) / 2; ly = (H - targetH) / 2 - (allowWaveform && v.showWaveform ? H * 0.06 : 0); }
      ctx.save();
      ctx.globalAlpha = L.clamp(v.logoOpacity / 100, 0.1, 1);
      ctx.drawImage(v.logoImage, lx, ly, targetW, targetH);
      ctx.restore();
    }

    // Episode Title & Subtitle
    if (v.showText) {
      const padX = Math.round(W * 0.06);
      const hasWave = allowWaveform && v.showWaveform;
      const baseY = !allowWaveform ? Math.round(H * 0.08) : (hasWave ? Math.round(H * 0.72) : Math.round(H * 0.88));
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.72)'; ctx.shadowBlur = Math.round(H * 0.02);
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 ' + Math.round(H * 0.046) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(state.title || 'Untitled Episode', padX, baseY, W - padX * 2);
      if (state.subtitle) {
        ctx.fillStyle = 'rgba(233, 233, 241, 0.86)';
        ctx.font = '400 ' + Math.round(H * 0.026) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif';
        ctx.fillText(state.subtitle, padX, baseY + Math.round(H * 0.040), W - padX * 2);
      }
      ctx.restore();
    }

    // Animated Audio Waveform (audio-only card mode)
    if (allowWaveform && v.showWaveform && outTime != null) {
      const barCount = 48, bars = sampleAudioBars(outTime, barCount);
      const padX = Math.round(W * 0.06), areaW = W - padX * 2;
      const centerY = Math.round(H * 0.88), maxBarH = Math.round(H * 0.09);
      const gap = Math.max(3, Math.round(areaW * 0.006));
      const barW = Math.max(4, (areaW - gap * (barCount - 1)) / barCount);
      ctx.save();
      for (let i = 0; i < barCount; i++) {
        const bh = Math.max(4, bars[i] * maxBarH);
        const bx = padX + i * (barW + gap);
        ctx.fillStyle = (i / (barCount - 1)) < 0.5 ? '#ffb84d' : '#6aa8ff';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, centerY - bh, barW, bh * 2, barW / 2);
        else ctx.rect(bx, centerY - bh, barW, bh * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function drawExportCardFrame(ctx, W, H, outTime) {
    const v = state.visual;
    const gradColors = BG_PRESETS[v.bgPreset] || BG_PRESETS.midnight;
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, gradColors[0]); g.addColorStop(0.55, gradColors[1]); g.addColorStop(1, gradColors[2]);
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    // v6.2: the speaker photo of whoever is talking replaces the single background picture
    const srcT = masterCache && outTime != null ? L.mapOutputToSource(outTime, masterCache.segments) : (outTime || 0);
    const sp = speakerPhotoAt(srcT);
    const bgImg = sp ? sp.img : v.bgImage;
    if (bgImg && bgImg.naturalWidth > 0) {
      const iw = bgImg.naturalWidth, ih = bgImg.naturalHeight;
      const scale = v.bgFit === 'fit' ? Math.min(W / iw, H / ih) : Math.max(W / iw, H / ih);
      const dw = iw * scale, dh = ih * scale;
      ctx.drawImage(bgImg, (W - dw) / 2, (H - dh) / 2, dw, dh);
      if (v.showText || v.showWaveform) {
        const scrim = ctx.createLinearGradient(0, H * 0.45, 0, H);
        scrim.addColorStop(0, 'rgba(10,10,16,0.08)'); scrim.addColorStop(1, 'rgba(10,10,16,0.72)');
        ctx.fillStyle = scrim; ctx.fillRect(0, 0, W, H);
      }
    }
    if (state.mediaInserts.length) drawInsertsOnCtx(ctx, W, H, srcT);
    drawCardOverlays(ctx, W, H, outTime, true);
    drawGraphicsOnCtx(ctx, W, H, outTime);
    drawCaptionOnCtx(ctx, W, H, outTime);
  }

  async function renderExportPreview() {
    const cv = $('exportPreviewCanvas');
    const ctx = cv.getContext('2d');
    const outT = Number($('previewScrub').value) || 0;
    $('previewTimeLbl').textContent = L.fmtTime(outT, true);

    if (state.cameras.length > 0 && state.exportMode === 'multicam' && masterCache) {
      const srcT = L.mapOutputToSource(outT, masterCache.segments);
      const activeCamId = L.getCameraAtTime(state.cameraCuts, srcT, state.cameras[0].id);
      const cam = state.cameras.find(c => c.id === activeCamId) || state.cameras[0];
      if (cam) await seekVideo(cam.videoEl, srcT - cam.offsetSec);
      await seekInsertVideosForExport(srcT);
      drawMulticamFrameOnCtx(ctx, cv.width, cv.height, srcT, true);
    } else {
      if (masterCache) await seekInsertVideosForExport(L.mapOutputToSource(outT, masterCache.segments));
      drawExportCardFrame(ctx, cv.width, cv.height, outT);
    }
  }

  function updateExportSummary() {
    updateResolveCaptionNote();
    renderTakeTrimUi();
    renderMediaPanel();
    if (!masterCache) return;
    $('exportDurPill').textContent = L.fmtTime(masterCache.duration, true);
    $('previewScrub').max = String(Math.max(0.1, masterCache.duration));
    if (Number($('previewScrub').value) > masterCache.duration) {
      $('previewScrub').value = String(Math.min(2, masterCache.duration / 2));
    }
    $('sumInPeak').textContent = masterCache.inputPeakDb <= -110 ? '—' : masterCache.inputPeakDb.toFixed(1) + ' dBTP';
    $('sumOutPeak').textContent = masterCache.outputPeakDb <= -110 ? '—' : masterCache.outputPeakDb.toFixed(1) + ' dBTP';
    $('sumMaxGr').textContent = (masterCache.maxGainReductionDb || 0).toFixed(1) + ' dB';
    $('sumOutLufs').textContent = masterCache.outputLufs <= -110 ? '—' : masterCache.outputLufs.toFixed(1) + ' LUFS';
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
    srcBuf.copyToChannel(left, 0); srcBuf.copyToChannel(right, 1);
    const node = offline.createBufferSource(); node.buffer = srcBuf; node.connect(offline.destination); node.start(0);
    const rendered = await offline.startRendering();
    return { left: new Float32Array(rendered.getChannelData(0)), right: new Float32Array(rendered.getChannelData(1)), sampleRate: dstSr };
  }

  let exportSignal = null;

  async function exportMp4(opts) {
    opts = opts || {};
    rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) throw new Error('No audio to export.');

    const isMulticam = state.cameras.length > 0 && (opts.mode || state.exportMode) === 'multicam';
    const preset = Number(opts.resolution || state.visual.resolution || 1080);
    const W = preset >= 1080 ? 1920 : 1280;
    const H = preset >= 1080 ? 1080 : 720;
    const hasVidInserts = state.mediaInserts.some(i => i.kind === 'video');
    const cardFps = hasVidInserts ? 24 : (state.mediaInserts.length ? 12 : (state.speakerPhotos.length > 1 ? Math.max(8, state.visual.showWaveform ? 15 : 8) : (state.visual.showWaveform ? 15 : 2)));
    const fps = opts.fps || (isMulticam ? Number(state.visual.multicamFps || 24) : cardFps);
    const bitrate = preset >= 1080 ? (isMulticam ? 6_500_000 : 4_500_000) : (isMulticam ? 3_500_000 : 2_500_000);
    const total = masterCache.duration;
    const totalFrames = Math.max(1, Math.ceil(total * fps));
    const safeName = exportBaseName();
    const filename = safeName + (isMulticam ? ' (Multicam)' : '') + '.mp4';

    const onProgress = opts.onProgress || ((p, msg) => {
      $('exportProgWrap').hidden = false;
      $('exportProgBar').value = p;
      $('exportProgText').textContent = msg;
    });

    exportSignal = { cancelled: false };
    const vCodec = (typeof Mp4Muxer !== 'undefined') ? await pickVideoCodec(W, H, fps, bitrate) : null;
    if (!vCodec) throw new Error('WebCodecs H.264 video encoding is not supported in this browser.');
    const aConf = await pickAudioCodec(2, masterCache.sampleRate);
    if (!aConf) throw new Error('WebCodecs AAC/Opus audio encoding is not supported in this browser.');

    onProgress(0.03, 'Preparing clean-limited audio (Peak ' + masterCache.outputPeakDb.toFixed(1) + ' dBTP)…');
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
    const vEnc = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: e => { encErr = e; } });
    vEnc.configure({ codec: vCodec, width: W, height: H, bitrate, framerate: fps });

    const aEnc = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: e => { encErr = e; } });
    aEnc.configure({ codec: aConf.codec, sampleRate: audioForEnc.sampleRate, numberOfChannels: 2, bitrate: 160000 });

    // 1. Encode Clean-Limited Audio
    onProgress(0.08, 'Encoding podcast audio…');
    const sr = audioForEnc.sampleRate, len = audioForEnc.left.length;
    const step = aConf.mux === 'opus' ? 960 : 1024;
    for (let off = 0; off < len; off += step) {
      if (exportSignal.cancelled || encErr) break;
      const n = Math.min(step, len - off);
      const data = new Float32Array(n * 2);
      data.set(audioForEnc.left.subarray(off, off + n), 0);
      data.set(audioForEnc.right.subarray(off, off + n), n);
      const ad = new AudioData({
        format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: 2,
        timestamp: Math.round((off * 1_000_000) / sr), data
      });
      aEnc.encode(ad); ad.close();
      if (aEnc.encodeQueueSize > 16) await new Promise(r => setTimeout(r, 4));
    }
    if (!exportSignal.cancelled && !encErr) await aEnc.flush();
    aEnc.close();

    if (exportSignal.cancelled) { try { vEnc.close(); } catch {} return null; }
    if (encErr) { try { vEnc.close(); } catch {} throw encErr; }

    // 2. Encode Video Frames (Multicam or Audio-Only Visual Card)
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    const frameUs = Math.round(1_000_000 / fps);
    const keyInterval = Math.max(1, Math.round(fps * 2));
    const t0Perf = performance.now();

    for (let f = 0; f < totalFrames; f++) {
      if (exportSignal.cancelled || encErr) break;
      const outT = f / fps;
      if (isMulticam) {
        const srcT = L.mapOutputToSource(outT, masterCache.segments);
        const activeCamId = L.getCameraAtTime(state.cameraCuts, srcT, state.cameras[0].id);
        const cam = state.cameras.find(c => c.id === activeCamId) || state.cameras[0];
        if (cam) await seekVideo(cam.videoEl, srcT - cam.offsetSec);
        await seekInsertVideosForExport(srcT);
        drawMulticamFrameOnCtx(ctx, W, H, srcT, true);
      } else {
        if (state.mediaInserts.length) await seekInsertVideosForExport(L.mapOutputToSource(outT, masterCache.segments));
        drawExportCardFrame(ctx, W, H, outT);
      }

      const vf = new VideoFrame(cv, { timestamp: Math.round((f * 1_000_000) / fps), duration: frameUs });
      vEnc.encode(vf, { keyFrame: f % keyInterval === 0 });
      vf.close();
      if (vEnc.encodeQueueSize > 8) await new Promise(r => setTimeout(r, 8));

      if (f % 4 === 0 || f === totalFrames - 1) {
        const frac = (f + 1) / totalFrames;
        const elapsedSec = (performance.now() - t0Perf) / 1000;
        const etaSec = frac > 0.05 ? Math.max(0, (elapsedSec / frac) - elapsedSec) : 0;
        const etaTxt = etaSec >= 1 ? (' · ~' + Math.ceil(etaSec) + 's left') : '';
        onProgress(0.18 + 0.80 * frac, 'Rendering ' + L.fmtTime(outT) + ' / ' + L.fmtTime(total) + etaTxt + '…');
        await new Promise(r => setTimeout(r, 0));
      }
    }

    if (exportSignal.cancelled) { try { vEnc.close(); } catch {} return null; }
    if (encErr) { try { vEnc.close(); } catch {} throw encErr; }

    onProgress(0.99, 'Finalizing MP4…');
    await vEnc.flush(); vEnc.close();
    muxer.finalize();

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    if (!opts.noDownload) triggerDownload(blob, filename);
    onProgress(1, 'Done! Downloaded ' + filename);
    return { blob, filename, width: W, height: H, fps, duration: total, mode: isMulticam ? 'multicam' : 'card', videoCodec: vCodec, audioCodec: aConf.codec };
  }

  function exportWav(opts) {
    opts = opts || {};
    rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) throw new Error('No audio to export.');
    const bits = Number(opts.bitDepth || state.visual.wavBitDepth || 16);
    const wavBuf = L.encodeWav(masterCache.left, masterCache.right, masterCache.sampleRate, bits);
    const blob = new Blob([wavBuf], { type: 'audio/wav' });
    const safeName = exportBaseName();
    const filename = safeName + '.wav';
    if (!opts.noDownload) triggerDownload(blob, filename);
    toast('Downloaded ' + filename + ' (' + bits + '-bit, Peak ' + masterCache.outputPeakDb.toFixed(1) + ' dBTP)');
    return { blob, filename, bitDepth: bits, sampleRate: masterCache.sampleRate, duration: masterCache.duration };
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // =========================================================================
  // Project Save / Load (.podcast.json v2 + v1 compat)
  // =========================================================================
  function saveProject() {
    // v6.2: rich media manifest (name, relativePath, size, duration, kind) so the project can find its files again
    const json = JSON.stringify(buildProjectJsonObject(), null, 2);
    const safeName = (state.title || 'Podcast').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Podcast';
    triggerDownload(new Blob([json], { type: 'application/json' }), safeName + '.podcast.json');
    toast('Saved ' + safeName + '.podcast.json');
  }

  function applyLoadedProject(proj) {
    state.title = proj.title; state.subtitle = proj.subtitle;
    $('titleInput').value = state.title;
    $('exportTitleInput').value = state.title;
    $('exportSubtitleInput').value = state.subtitle;
    state.cuts = L.normalizeCuts(proj.cuts, state.duration);
    state.mastering = Object.assign({}, state.mastering, proj.mastering);
    state.visual = Object.assign({}, state.visual, proj.visual);
    if (proj.cameraCuts && proj.cameraCuts.length) state.cameraCuts = proj.cameraCuts;
    if (proj.micToCam) state.micToCam = Object.assign({}, proj.micToCam);
    if (proj.autoSwitch) state.autoSwitch = Object.assign({}, state.autoSwitch, proj.autoSwitch);
    if (proj.transcript && Array.isArray(proj.transcript.words)) state.transcript = proj.transcript;
    if (proj.captions) { state.captions = Object.assign({}, state.captions, proj.captions); syncCaptionControls(); }
    if (proj.speakerToCam) state.speakerToCam = Object.assign({}, proj.speakerToCam);
    state.graphics = PG.sanitizeItems(proj.graphics); state.selectedGfxId = null; ensureGfxImages();
    if (proj.grading && proj.grading.refCamId) state.grading.refCamId = proj.grading.refCamId;
    if (proj.activePresetName) state.activePresetName = proj.activePresetName;

    // v6.2: match saved tracks by source file (+channel) first — folder listings can come in another order,
    // which used to put cuts / gains / clips on the wrong mic — and adopt the saved ids so every reference stays valid
    adoptSavedTrackIds(proj.tracks);
    state.takeTrimIn = Math.max(0, Number(proj.takeTrimIn) || 0);
    state.takeTrimOut = proj.takeTrimOut == null || !(Number(proj.takeTrimOut) > 0) ? null : Number(proj.takeTrimOut);
    if (Array.isArray(proj.speakerPhotos) && proj.speakerPhotos.length) { state.speakerPhotos = JSON.parse(JSON.stringify(proj.speakerPhotos)); for (const k of Object.keys(photoAssets)) if (!state.speakerPhotos.some(p => p.id === k)) delete photoAssets[k]; }
    if (Array.isArray(proj.photoCuts)) state.photoCuts = proj.photoCuts.slice();
    state.photoAuto = proj.photoAuto !== false;
    if (Array.isArray(proj.mediaInserts)) {
      for (const k of Object.keys(insertAssets)) if (!proj.mediaInserts.some(i => i.id === k)) { const a = insertAssets[k]; try { if (a.el && a.el.pause) a.el.pause(); } catch {} delete insertAssets[k]; }
      state.mediaInserts = proj.mediaInserts.map((i, k) => V.sanitizeInsert(i, k));
    }
    if ($('maxHoldInput')) $('maxHoldInput').value = Number(state.autoSwitch.maxHoldSec) > 0 ? String(state.autoSwitch.maxHoldSec) : '';
    for (const saved of (proj.tracks || [])) {
      const trk = state.tracks.find(t => t.id === saved.id) || (saved.isExtra ? null : state.tracks.find(t => t.name === saved.name && !t.isExtra));
      if (trk) {
        trk.name = saved.name; trk.muted = !!saved.muted; trk.solo = !!saved.solo;
        trk.hidden = !!saved.hidden; trk.gainDb = Number(saved.gainDb) || 0; trk.autoLevel = !!saved.autoLevel;
        if (trk.isExtra) trk.offsetSec = Number(saved.offsetSec) || 0;
        trk.regions = Array.isArray(saved.regions) ? JSON.parse(JSON.stringify(saved.regions)) : [];
        if (Array.isArray(saved.clips) && saved.clips.length > 0) {
          trk.clips = JSON.parse(JSON.stringify(saved.clips));
        }
      }
    }
    if (Array.isArray(proj.cameras) && proj.cameras.length > 0) {
      if (state.cameras.length > 0) {
        applySavedCamerasToState(proj.cameras, proj.cameraCuts);
      } else {
        pendingCameraSettings = { cameras: proj.cameras, cameraCuts: proj.cameraCuts || [] };
      }
    }
    if (Array.isArray(proj.customCues) && proj.customCues.length > 0) {
      state.customCues = JSON.parse(JSON.stringify(proj.customCues));
      state.captionCuesCache = state.customCues;
      state.selectedCueIdx = -1;
    } else {
      state.customCues = null;
    }
    if (typeof proj.showSyncWave === 'boolean') {
      state.showSyncWave = proj.showSyncWave;
      if ($('syncWaveToggleBtn')) $('syncWaveToggleBtn').classList.toggle('on', state.showSyncWave);
    }
    if (proj.workspaceMode && ['all', 'audio', 'multicam', 'grade'].includes(proj.workspaceMode)) {
      state.workspaceMode = proj.workspaceMode;
      const view = $('viewEdit');
      if (view) {
        view.classList.remove('ws-audio', 'ws-multicam', 'ws-grade');
        if (proj.workspaceMode === 'audio') view.classList.add('ws-audio');
        else if (proj.workspaceMode === 'multicam') view.classList.add('ws-multicam');
        else if (proj.workspaceMode === 'grade') view.classList.add('ws-grade');
      }
            if ($('gradePanel')) $('gradePanel').hidden = proj.workspaceMode !== 'grade';
                      }
    syncMasteringControls();
    syncVisualControls();
    rebuildMasterCache(true);
    refreshCaptionCues();
    renderTranscriptPanel();
    if (state.cameras.length > 0) { renderCameraImportCards(); renderMultiviewTiles(); updateMulticamMonitors(true); }
    if (isStudioStep()) renderTimeline();
    renderGfxAll();
    if (state.step === 'export') { updateExportSummary(); renderExportPreview(); }
  }

  function syncMasteringControls() {
    $('masterModeSel').value = state.mastering.masterMode || 'limiter';
    $('makeupSlider').value = String(state.mastering.makeupDb || 0);
    $('makeupVal').textContent = (state.mastering.makeupDb >= 0 ? '+' : '') + Number(state.mastering.makeupDb || 0).toFixed(1) + ' dB';
    $('ceilingSel').value = Number(state.mastering.truePeakCeilingDb ?? -1.0).toFixed(1);
    $('targetLufsSel').value = String(state.mastering.targetLufs || -14);
    $('targetLufsWrap').hidden = state.mastering.masterMode !== 'lufs';
    $('hpfChk').checked = !!state.mastering.highPass80;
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
    $('mcFpsSel').value = String(state.visual.multicamFps || 24);
  }

  // =========================================================================
  // Event Wiring
  // =========================================================================
  function loadImageFile(file, cb) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { const img = new Image(); img.onload = () => cb(img); img.src = reader.result; };
    reader.readAsDataURL(file);
  }

  // =========================================================================
  // Phase 3: Optional Local Helper Client (http://127.0.0.1:8789)
  // =========================================================================
  function getHelperToken() {
    try { return (localStorage.getItem('podcast_studio_helper_token') || '').trim(); } catch { return ''; }
  }

  function helperHeaders(isJson) {
    const hdrs = {};
    const tok = getHelperToken();
    if (tok) hdrs['X-Helper-Token'] = tok;
    if (isJson) hdrs['Content-Type'] = 'application/json';
    return hdrs;
  }

  function updateHelperUI() {
    if ($('trEngineNote') && typeof updateSttNote === 'function') updateSttNote();
    const h = state.helper;
    const btn = $('helperBtn');
    const tokInp = $('helperTokenInput');
    if (tokInp && !tokInp.value) tokInp.value = getHelperToken();
    if (h.connected && h.info) {
      btn.textContent = '✓ Helper';
      btn.classList.add('connected');
      $('helperStatusBox').className = 'summary-note ok';
      const stt = (h.info.sttBackends && h.info.sttBackends.length) ? h.info.sttBackends.join(', ') : 'none yet (optional)';
      $('helperStatusBox').textContent = 'Connected to Local Helper v' + h.info.version + ' (' + h.info.arch + ') · ffmpeg: ' + (h.info.ffmpeg ? 'ready' : 'missing') + ' · Dutch STT: ' + stt;
      $('genProxiesBtn').disabled = state.cameras.length === 0 || !h.info.ffmpeg;
      $('exportHelperBtn').disabled = !h.info.ffmpeg;
      if ($('helperProxyLocalBtn')) $('helperProxyLocalBtn').disabled = !h.info.ffmpeg;
      if ($('helperRenderLocalBtn')) $('helperRenderLocalBtn').disabled = !h.info.ffmpeg;
    } else {
      btn.innerHTML = "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M4 7h9M17 7h3M4 17h3M11 17h9\"/><circle cx=\"15\" cy=\"7\" r=\"2\"/><circle cx=\"9\" cy=\"17\" r=\"2\"/></svg>Helper";
      btn.classList.remove('connected');
      $('helperStatusBox').className = 'summary-note';
      $('helperStatusBox').textContent = 'Helper not detected on http://127.0.0.1:8789 — browser-only mode is active (all core features work without it).';
      $('genProxiesBtn').disabled = true;
      $('exportHelperBtn').disabled = true;
      if ($('helperProxyLocalBtn')) $('helperProxyLocalBtn').disabled = true;
      if ($('helperRenderLocalBtn')) $('helperRenderLocalBtn').disabled = true;
    }
  }

  async function proxyLocalFolderViaHelper() {
    const folderPath = ($('helperLocalFolderInput')?.value || '').trim();
    const statusEl = $('helperLocalStatus');
    if (!folderPath) { toast('Enter your local 4K shoot folder path first'); return; }
    if (statusEl) { statusEl.hidden = false; statusEl.className = 'summary-note'; statusEl.textContent = 'Generating local 720p CFR proxies in ' + folderPath + '…'; }
    try {
      const r = await fetch(state.helper.url + '/api/proxy-local', {
        method: 'POST',
        headers: helperHeaders(true),
        body: JSON.stringify({ folderPath })
      });
      const data = await r.json();
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      const count = Array.isArray(data.proxies) ? data.proxies.length : (data.count || 1);
      if (statusEl) { statusEl.className = 'summary-note ok'; statusEl.textContent = 'Ready: ' + count + ' local 720p proxy file(s) generated on disk (source fps preserved, zero browser upload).'; }
      toast('Generated ' + count + ' local 720p proxies!');
    } catch (err) {
      if (statusEl) { statusEl.className = 'summary-note'; statusEl.textContent = 'Local proxy failed: ' + err.message; }
      toast('Local proxy failed: ' + err.message);
    }
  }

  async function renderLocalFolderViaHelper() {
    const folderPath = ($('helperLocalFolderInput')?.value || '').trim();
    const statusEl = $('helperLocalStatus');
    if (!folderPath) { toast('Enter your local 4K shoot folder path first'); return; }
    if (statusEl) { statusEl.hidden = false; statusEl.className = 'summary-note'; statusEl.textContent = 'Rendering directly from local 4K files in ' + folderPath + '…'; }
    try {
      const safeName = exportBaseName();
      const srt = state.captions.burnIn ? L.exportSrt(state.captionCuesCache) : '';
      const r = await fetch(state.helper.url + '/api/render-local', {
        method: 'POST',
        headers: helperHeaders(true),
        body: JSON.stringify({
          folderPath,
          outputPath: folderPath.replace(/\/+$/, '') + '/' + safeName + ' (Native 4K).mp4',
          overwrite: true,
          editPlan: {
            resolution: Number(state.visual.resolution || 2160),
            fps: Number(state.visual.multicamFps || 24),
            ceilingDb: Number(state.mastering.truePeakCeilingDb ?? -1.0),
            cuts: renderCuts(),
            takeTrimIn: takeTrim().in, takeTrimOut: takeTrim().out,
            cameraCuts: state.cameraCuts,
            cameras: state.cameras.map(c => ({ id: c.id, filename: c.filename, offsetSec: c.offsetSec, trimIn: c.trimIn || 0, trimOut: c.trimOut || 0, hidden: !!c.hidden })),
            srt
          }
        })
      });
      const data = await r.json();
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      if (statusEl) { statusEl.className = 'summary-note ok'; statusEl.textContent = 'Direct 4K render saved to: ' + (data.outputPath || folderPath); }
      toast('Direct local 4K render complete!');
    } catch (err) {
      if (statusEl) { statusEl.className = 'summary-note'; statusEl.textContent = 'Local 4K render failed: ' + err.message; }
      toast('Local 4K render failed: ' + err.message);
    }
  }

  async function checkHelperHealth(silent) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1400);
      const r = await fetch(state.helper.url + '/api/health', { signal: ctrl.signal });
      clearTimeout(timer);
      if (r.ok) {
        const info = await r.json();
        state.helper.connected = !!info.ok;
        state.helper.info = info;
        // v6.2.1: Native Render needs helper >= 4.3.1 (streamed uploads; older helpers answered 500 on big camera files)
        const hv = String(info.version || '0').split('.').map(n => parseInt(n, 10) || 0);
        state.helper.outdated = (hv[0] * 10000 + (hv[1] || 0) * 100 + (hv[2] || 0)) < 40304;
        if (state.helper.outdated && !silent) setTimeout(() => toast('Mac Helper v' + info.version + ' is outdated — reinstall the latest Mac Helper (v4.3.4) for Native Render (fixes audio/video drift in multicam)'), 1600);
        try { localStorage.setItem('ps_helper_enabled', '1'); } catch {}
        updateHelperUI();
        if (!silent) toast('Connected to Local Helper v' + info.version);
        return true;
      }
    } catch {}
    state.helper.connected = false;
    state.helper.info = null;
    updateHelperUI();
    if (!silent) toast('Local Helper not running on 127.0.0.1:8789 (optional)');
    return false;
  }

  async function generateProxiesViaHelper() {
    if (!state.helper.connected || state.cameras.length === 0) return;
    setImportBusy(true, 'Generating 720p CFR proxies via Local Helper…');
    try {
      for (let i = 0; i < state.cameras.length; i++) {
        const cam = state.cameras[i];
        if (!cam.blob) continue;
        setImportBusy(true, 'Proxying ' + cam.name + ' (' + (i + 1) + '/' + state.cameras.length + ')…');
        const fd = new FormData();
        fd.append('file', cam.blob, cam.filename || 'cam.mp4');
        const r = await fetch(state.helper.url + '/api/proxy', { method: 'POST', headers: helperHeaders(false), body: fd });
        if (!r.ok) throw new Error('Proxy failed (' + r.status + ')');
        const proxyBlob = await r.blob();
        try { URL.revokeObjectURL(cam.url); } catch {}
        cam.blob = proxyBlob;
        cam.url = URL.createObjectURL(proxyBlob);
        cam.videoEl.src = cam.url;
        await new Promise(res => { cam.videoEl.onloadeddata = res; setTimeout(res, 3000); });
        cam.width = cam.videoEl.videoWidth || 1280;
        cam.height = cam.videoEl.videoHeight || 720;
      }
      renderCameraImportCards();
      setImportBusy(false);
      toast('Generated 720p CFR proxies for ' + state.cameras.length + ' camera(s)!');
    } catch (err) {
      setImportBusy(false);
      toast('Proxy generation failed: ' + err.message);
    }
  }

  // =========================================================================
  // v4.6: Auto-Transcribe — 100% in-browser Whisper (Transformers.js in a module worker). No Python / pip.
  //       The optional Mac Helper (mlx-whisper / faster-whisper) is used only when it really has Whisper installed.
  // =========================================================================
  const STT_DEFAULTS = { lang: 'auto', model: 'onnx-community/whisper-base_timestamped', device: 'wasm', engine: 'auto' };
  // v5.0: ONE warm worker + model for the whole session. Recreated only on Cancel, Base<->Small, WebGPU<->WASM, a stall or an error.
  let sttWorker = null, sttJob = null, sttWorkerKey = '', sttWorkerReady = false, sttPatient = false;
  const sttStats = { workersCreated: 0, loadsSent: 0, loadsReused: 0, watchdogRetries: 0, terminations: 0, transcribes: 0 };
  const STT_WATCHDOG_MS = 25000;
  function sttKillWorker() {
    if (sttWorker) { try { sttWorker.terminate(); } catch {} sttStats.terminations++; }
    sttWorker = null; sttWorkerReady = false; sttWorkerKey = '';
  }
  function sttEnsureWorker(key) {
    if (sttWorker && sttWorkerKey !== key) sttKillWorker();
    if (!sttWorker) {
      sttWorker = new Worker(window.__psSttWorkerUrl || 'whisper-worker.js', { type: 'module' });
      sttWorkerKey = key; sttWorkerReady = false; sttStats.workersCreated++;
    }
    return sttWorker;
  }
  function sttCurrentKey() { return $('trModelSel').value + '|' + ($('trDeviceSel').value || 'wasm'); }
  function sttWasCached(key) { try { return (JSON.parse(localStorage.getItem('ps_stt_cached') || '[]') || []).includes(key); } catch { return false; } }
  function sttMarkCached(key) { try { const l = JSON.parse(localStorage.getItem('ps_stt_cached') || '[]') || []; if (!l.includes(key)) { l.push(key); localStorage.setItem('ps_stt_cached', JSON.stringify(l)); } } catch {} }
  function sttInfo() { return Object.assign({ alive: !!sttWorker, ready: sttWorkerReady, key: sttWorkerKey, busy: !!sttJob }, sttStats); }
  function loadSttPrefs() {
    let p = {};
    try { p = JSON.parse(localStorage.getItem('ps_stt') || '{}') || {}; } catch {}
    return Object.assign({}, STT_DEFAULTS, p);
  }
  function saveSttPrefs() {
    try { localStorage.setItem('ps_stt', JSON.stringify({ lang: $('trLangSel').value, model: $('trModelSel').value, device: $('trDeviceSel').value, engine: $('trEngineSel').value })); } catch {}
  }
  function helperHasWhisper() {
    const i = state.helper && state.helper.info;
    return !!(state.helper.connected && i && Array.isArray(i.sttBackends) && i.sttBackends.length > 0);
  }
  function updateSttNote() {
    const note = $('trEngineNote'); if (!note) return;
    const lang = $('trLangSel').value, eng = $('trEngineSel').value;
    if (helperHasWhisper() && eng !== 'browser' && lang !== 'auto') note.textContent = 'Mac Helper Whisper (' + state.helper.info.sttBackends.join(', ') + ') will be used for this language — falls back to the in-browser engine if it fails.';
    else note.textContent = '100% local in your browser (WebAssembly) — nothing to install, audio never leaves this computer. The model downloads once (~150 MB for Base) and is cached.';
  }
  function initSttUi() {
    const p = loadSttPrefs();
    $('trLangSel').value = p.lang; $('trModelSel').value = p.model; $('trEngineSel').value = p.engine;
    const hasGpu = !!(navigator.gpu);
    $('trDeviceWrap').hidden = !hasGpu;
    $('trDeviceSel').value = hasGpu ? p.device : 'wasm';
    for (const id of ['trLangSel', 'trModelSel', 'trDeviceSel', 'trEngineSel']) $(id).addEventListener('change', () => { saveSttPrefs(); updateSttNote(); if (!sttJob && sttWorker && sttWorkerKey !== sttCurrentKey()) sttKillWorker(); });
    $('trCancelBtn').onclick = cancelTranscribe;
    $('trRetryBtn').onclick = () => { sttPatient = true; $('trRetryBtn').hidden = true; transcribeAuto(); };
    updateSttNote();
  }
  function setSttBusy(busy, text, frac, kind) {
    $('trTranscribeBtn').disabled = !!busy;
    for (const id of ['trLangSel', 'trModelSel', 'trDeviceSel', 'trEngineSel']) $(id).disabled = !!busy;
    // v6.3: progress lives INSIDE the transcript box; a successful run removes it completely (full height for the text),
    // an error / notice stays as a compact banner with a × to dismiss it.
    const wrap = $('trProgWrap');
    const done = kind === 'done';
    wrap.hidden = done || (!busy && !text);
    wrap.classList.toggle('busy', !!busy);
    wrap.classList.toggle('error', !busy && !done && !!text);
    if ($('trProgDismiss')) $('trProgDismiss').hidden = !!busy || done || !text;
    if ($('transcriptPanel')) $('transcriptPanel').classList.toggle('stt-busy', !!busy);
    $('trCancelBtn').hidden = !busy;
    if (text != null) $('trProgText').textContent = text;
    if (frac != null) $('trProgBar').value = Math.max(0, Math.min(1, frac));
    $('trTranscribeBtn').classList.toggle('busy', !!busy);
  }
  function cancelTranscribe() {
    if (!sttJob) return;
    sttJob.cancelled = true;
    sttKillWorker();
    if (sttJob.reject) sttJob.reject(new Error('cancelled'));
  }
  /** One message round trip to the Whisper worker; resolves on 'ready' / 'result'. opts.watchdogMs: reject with code 'stall' when the worker is silent for that long. */
  function sttCall(msg, transfer, onMsg, opts) {
    return new Promise((resolve, reject) => {
      let w;
      try { w = sttEnsureWorker(msg.model + '|' + msg.device); }
      catch (err) { reject(new Error('This browser/page cannot start the Whisper worker (' + err.message + '). Open Podcast Studio from its https:// address.')); return; }
      let timer = null;
      const finish = () => { clearTimeout(timer); sttJob.reject = null; };
      const arm = () => {
        if (!opts || !opts.watchdogMs) return;
        clearTimeout(timer);
        timer = setTimeout(() => { finish(); const e = new Error('The Whisper model did not respond for ' + Math.round(opts.watchdogMs / 1000) + ' s'); e.code = 'stall'; reject(e); }, opts.watchdogMs);
      };
      sttJob.reject = err => { clearTimeout(timer); reject(err); };
      w.onmessage = e => {
        const m = e.data || {};
        arm();
        if (m.type === 'result' || m.type === 'ready') { finish(); resolve(m); }
        else if (m.type === 'error') { finish(); reject(new Error(m.message)); }
        else if (onMsg) onMsg(m);
      };
      w.onerror = e => { finish(); reject(new Error((e && e.message) || 'The Whisper worker failed to start — check your internet connection (the model downloads once).')); };
      arm();
      w.postMessage(msg, transfer || []);
    });
  }
  /** Mono 16 kHz speech mix of the whole open take in SOURCE time (cuts are NOT applied, so captions line up). */
  function renderSpeechForStt() {
    let tracks = state.tracks.filter(t => !t.hidden && !t.isMainMix && !t.isSilent && state.buffers[t.id] && state.buffers[t.id].length > 0);
    if (tracks.length === 0) tracks = state.tracks.filter(t => (t.isMainMix || !t.hidden) && state.buffers[t.id] && state.buffers[t.id].length > 0);
    const neutral = tracks.map(t => Object.assign({}, t, { muted: false, solo: false, hidden: false }));
    const r = L.renderMix(neutral, state.buffers, { sampleRate: state.sampleRate, duration: state.duration, cuts: [] });
    const mono = L.downmixResampleMono(r.left, r.right, r.sampleRate, 16000);
    const gain = L.normalizeForStt(mono, 0.9, 30);
    return { samples: mono, sr: 16000, normalizedDb: gain };
  }
  async function transcribeViaHelper(audio, language) {
    const wav = L.encodeWav(audio.samples, audio.samples, 16000, 16);
    const fd = new FormData();
    fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    fd.append('language', language);
    const r = await fetch(state.helper.url + '/api/transcribe', { method: 'POST', headers: helperHeaders(false), body: fd });
    const data = await r.json();
    if (!data.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return { words: (data.words || []).map(w => ({ start: w.start, end: w.end, text: w.text })), engine: 'Mac Helper · ' + data.backend, language: data.language || language };
  }
  async function transcribeInBrowser(audio, opts) {
    const SR = 16000;
    const segs = L.planAudioSegments(audio.samples, SR, { segSec: 120, searchSec: 12 });
    const key = opts.model + '|' + opts.device;
    let device = opts.device === 'webgpu' ? 'webgpu' : 'wasm';
    if (sttWorker && sttWorkerReady && sttWorkerKey === key) {
      sttStats.loadsReused++;
      setSttBusy(true, 'Whisper model already warm — reusing it (no reload)…', 0.2);
    } else {
      const cached = sttWasCached(key);
      const files = {};
      const baseTxt = cached ? 'Warming cached model…' : 'Downloading Whisper model (cached for future sessions)…';
      setSttBusy(true, baseTxt, 0.02);
      const onLoadMsg = m => {
        if (m.type === 'progress' && m.status === 'progress' && m.total) {
          files[m.file] = [m.loaded, m.total];
          let l = 0, t = 0; for (const v of Object.values(files)) { l += v[0]; t += v[1]; }
          const frac = t ? l / t : 0;
          setSttBusy(true, cached ? baseTxt + ' ' + Math.round(frac * 100) + '%' : 'Downloading Whisper model (cached for future sessions)… ' + (l / 1048576).toFixed(0) + ' / ' + (t / 1048576).toFixed(0) + ' MB', 0.02 + 0.18 * frac);
        } else if (m.type === 'status' && m.text && !/^Loading Whisper/.test(m.text)) setSttBusy(true, m.text, null);
      };
      let attempt = 0, ready = null;
      while (!ready) {
        if (sttJob.cancelled) throw new Error('cancelled');
        try {
          sttStats.loadsSent++;
          ready = await sttCall({ type: 'load', model: opts.model, device: opts.device, attempt }, null, onLoadMsg, { watchdogMs: sttPatient ? 90000 : (Number(window.__psSttWatchdogMs) || STT_WATCHDOG_MS) });
        } catch (err) {
          if (err && err.code === 'stall') {
            sttKillWorker();
            if (sttJob.cancelled) throw new Error('cancelled');
            if (attempt === 0) { attempt = 1; sttStats.watchdogRetries++; setSttBusy(true, 'Model load stalled — restarting the Whisper worker and retrying once…', 0.02); continue; }
            const e2 = new Error('The Whisper model load stalled twice'); e2.code = 'stall-final'; throw e2;
          }
          sttKillWorker();      // anything else: start the next attempt from a clean worker
          throw err;
        }
      }
      sttWorkerReady = true; sttMarkCached(key);
      device = ready.device || device;
    }
    sttPatient = false;
    const words = [];
    const engineTxt = () => (device === 'webgpu' ? 'WebGPU' : 'WebAssembly');
    for (let i = 0; i < segs.length; i++) {
      if (sttJob.cancelled) throw new Error('cancelled');
      const sg = segs[i];
      const piece = audio.samples.slice(sg.startSample, sg.endSample);
      const base = 0.2 + 0.8 * (i / segs.length), span = 0.8 / segs.length;
      if (L.isNearSilent(piece)) { setSttBusy(true, 'Transcribing ' + Math.round(((i + 1) / segs.length) * 100) + '%… (part ' + (i + 1) + '/' + segs.length + ' is silent — skipped)', base + span); continue; }
      const segDur = piece.length / SR, tSeg = performance.now();
      const timer = setInterval(() => {
        const el = (performance.now() - tSeg) / 1000;
        const fr = Math.min(0.95, 1 - Math.exp(-el / Math.max(6, segDur / 4)));
        const overall = (i + fr) / segs.length;
        setSttBusy(true, 'Transcribing ' + Math.round(overall * 100) + '%… (' + engineTxt() + (segs.length > 1 ? ', part ' + (i + 1) + '/' + segs.length : '') + ', ' + el.toFixed(0) + ' s' + (words.length ? ', ' + words.length + ' words' : '') + ')', base + span * fr);
      }, 400);
      try {
        sttStats.transcribes++;
        const res = await sttCall({ type: 'transcribe', id: i, audio: piece, model: opts.model, device: opts.device, language: opts.languageName, offsetSec: sg.startSample / SR }, [piece.buffer], m => { if (m.type === 'status') setSttBusy(true, m.text, null); });
        device = res.device || device;
        words.push(...L.sttChunksToWords(res.chunks, sg.startSample / SR));
        setSttBusy(true, 'Transcribing ' + Math.round(((i + 1) / segs.length) * 100) + '%… (' + engineTxt() + (segs.length > 1 ? ', part ' + (i + 1) + '/' + segs.length : '') + ')', base + span);
      } finally { clearInterval(timer); }
    }
    return { words, engine: 'in-browser Whisper ' + opts.modelLabel + ' · ' + (device === 'webgpu' ? 'WebGPU' : 'WebAssembly'), language: opts.lang };
  }
  async function transcribeAuto() {
    if (sttJob) return;
    if (state.tracks.length === 0 || state.duration <= 0) { toast('Load audio first, then click Transcribe'); return; }
    $('transcriptPanel').hidden = false;
    saveSttPrefs();
    const lang = $('trLangSel').value, model = $('trModelSel').value;
    const modelLabel = model.indexOf('small') >= 0 ? 'Small' : 'Base';
    const opts = { lang, languageName: L.sttLanguageName(lang), model, modelLabel, device: $('trDeviceSel').value || 'wasm' };
    sttJob = { cancelled: false, reject: null };
    $('trRetryBtn').hidden = true;
    setSttBusy(true, 'Preparing speech audio…', 0.01);
    try {
      await new Promise(r => setTimeout(r, 30));
      const audio = renderSpeechForStt();
      let result = null;
      if ($('trEngineSel').value !== 'browser' && lang !== 'auto' && helperHasWhisper()) {
        try {
          setSttBusy(true, 'Transcribing with Mac Helper Whisper…', 0.3);
          result = await transcribeViaHelper(audio, lang);
        } catch (err) {
          toast('Mac Helper Whisper did not work (' + err.message + ') — using the in-browser engine instead.');
          result = null;
        }
      }
      if (!result) result = await transcribeInBrowser(audio, opts);
      if (sttJob.cancelled) throw new Error('cancelled');
      if (!result.words.length) { setSttBusy(false, 'No speech found in this take (is the audio silent or muted?).', 0); toast('No speech found to transcribe'); return; }
      pushUndo();
      state.transcript = {
        language: lang === 'auto' ? 'auto' : lang,
        engine: result.engine,
        words: result.words.map((w, i) => ({ id: 'w_' + (i + 1), start: w.start, end: w.end, text: w.text }))
      };
      state.customCues = null; state.selectedCueIdx = -1; state.trSelection = null;
      refreshCaptionCues();
      renderTranscriptPanel();
      if (isStudioStep()) renderCaptionLane();
      setSttBusy(false, 'Done — ' + state.transcript.words.length + ' words · ' + result.engine, 1, 'done');
      toast('Transcribed ' + state.transcript.words.length + ' words (' + result.engine + ') — captions are on C1');
    } catch (err) {
      if (err && err.message === 'cancelled') { setSttBusy(false, 'Transcription cancelled.', 0); toast('Transcription cancelled'); }
      else if (err && err.code === 'stall-final') {
        setSttBusy(false, 'Whisper model load stalled twice (25 s each). Click Retry — it will wait longer this time. (Your connection may be slow, or the model download was interrupted.)', 0);
        $('trRetryBtn').hidden = false;
        toast('Whisper model load stalled — click Retry');
      } else {
        console.warn('Transcribe failed', err);
        const msg = String((err && err.message) || err);
        setSttBusy(false, 'Transcription failed: ' + msg + ' — your first run needs internet once to fetch the model. You can also Import an .srt/.vtt/.json transcript.', 0);
        toast('Transcription failed: ' + msg);
      }
    } finally {
      if (sttJob && sttJob.cancelled) sttKillWorker();
      sttJob = null;
      $('trTranscribeBtn').disabled = false;
      for (const id of ['trLangSel', 'trModelSel', 'trDeviceSel', 'trEngineSel']) $(id).disabled = false;
      $('trCancelBtn').hidden = true;
      $('trTranscribeBtn').classList.remove('busy');
    }
  }

  function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
    if (!m) return null;
    return new Blob([Uint8Array.fromBase64 ? Uint8Array.fromBase64(m[2]) : Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))], { type: m[1] });
  }
  /** v6.2: what the Mac Helper needs to render exactly the trimmed take with speaker photos + B-roll inserts. */
  function buildHelperRenderPlan() {
    const isMulti = state.cameras.length > 0 && state.exportMode === 'multicam';
    const segs = masterCache ? masterCache.segments : [];
    const firstSrc = segs.length ? segs[0].sourceStart : 0;
    const cam0 = isMulti ? state.cameras[0] : null;
    const usePhotos = !isMulti && state.speakerPhotos.length > 0;
    const photoCuts = usePhotos ? (state.photoCuts.length && state.speakerPhotos.length > 1 ? state.photoCuts : [{ start: 0, photoId: (speakerPhotoAt(0) || { photo: state.speakerPhotos[0] }).photo.id }]) : [];
    const overlays = V.buildHelperOverlayPlan({ segments: segs, photoCuts, sourceDuration: state.duration, inserts: state.mediaInserts.filter(i => i.kind === 'image' ? !!i.dataUrl : !!insertAssets[i.id]) });
    const t = takeTrim();
    return {
      resolution: Number(state.visual.resolution || 1080),
      fps: Number(state.visual.multicamFps || 24),
      ceilingDb: Number(state.mastering.truePeakCeilingDb ?? -1.0),
      highPass80: false,
      makeupDb: 0,
      duration: masterCache ? Math.round(masterCache.duration * 1000) / 1000 : 0,
      takeTrimIn: t.in, takeTrimOut: t.out,
      // camera time that must appear at output 0 (take In point + camera sync offset)
      videoStartSec: cam0 ? Math.round((firstSrc - (Number(cam0.offsetSec) || 0)) * 1000) / 1000 : 0,
      // v6.2.1: the switched multicam program (camera cuts x ripple-cut segments) for the helper
      videoPieces: isMulti ? buildHelperVideoPieces(segs) : [],
      overlays
    };
  }
  /** v6.2.1: [{cam:'cam_<index>', camStart, outStart, outEnd}] in output seconds — what the browser export shows. */
  function buildHelperVideoPieces(segs) {
    const cams = state.cameras;
    if (!cams.length || !segs || !segs.length) return [];
    const fallback = cams[0].id;
    const cuts = L.normalizeCameraCuts(state.cameraCuts, state.duration, fallback);
    const r3 = x => Math.round(x * 1000) / 1000;
    const pieces = [];
    for (const seg of segs) {
      const outStart0 = Number.isFinite(seg.outStart) ? seg.outStart : 0;
      const pts = [seg.sourceStart, ...cuts.map(c => c.start).filter(t => t > seg.sourceStart + 1e-4 && t < seg.sourceEnd - 1e-4), seg.sourceEnd];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if (b - a < 1e-4) continue;
        const camId = L.getCameraAtTime(cuts, a + 1e-4, fallback);
        let ci = cams.findIndex(c => c.id === camId);
        if (ci < 0) ci = 0;
        const cam = cams[ci];
        const p = { cam: 'cam_' + ci, camStart: r3(a - (Number(cam.offsetSec) || 0)), outStart: r3(outStart0 + (a - seg.sourceStart)), outEnd: r3(outStart0 + (b - seg.sourceStart)) };
        const prev = pieces[pieces.length - 1];
        if (prev && prev.cam === p.cam && Math.abs(prev.outEnd - p.outStart) < 1e-3 && Math.abs(prev.camStart + (prev.outEnd - prev.outStart) - p.camStart) < 1e-3) prev.outEnd = p.outEnd;
        else pieces.push(p);
      }
    }
    return pieces;
  }
  async function buildCaptionImagesForHelper(fd, resolution) {
    const cues = state.captions.burnIn ? (state.captionCuesCache || []) : [];
    if (!cues.length) return [];
    const H = resolution >= 2160 ? 2160 : (resolution >= 1080 ? 1080 : 720), W = H === 2160 ? 3840 : (H === 1080 ? 1920 : 1280);
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const cx = cv.getContext('2d');
    const list = [];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (!c || !c.text || !(c.end > c.start)) continue;
      cx.clearRect(0, 0, W, H);
      drawCaptionOnCtx(cx, W, H, c.start + 1, c);   // past the intro animation: the settled look
      const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
      if (!blob) continue;
      fd.append('cap_' + i, blob, 'cap_' + i + '.png');
      list.push({ key: 'cap_' + i, start: Math.round(c.start * 1000) / 1000, end: Math.round(c.end * 1000) / 1000 });
    }
    return list;
  }
  async function renderViaHelper() {
    if (!state.helper.connected) { $('helperModal').hidden = false; return; }
    rebuildMasterCache(true);
    if (!masterCache || masterCache.duration <= 0) return;
    $('exportHelperBtn').disabled = true;
    $('exportProgWrap').hidden = false;
    $('exportProgBar').value = 0.25;
    $('exportProgText').textContent = 'Rendering native MP4 via Local Helper (ffmpeg Clean Limiter)…';
    try {
      const wavBuf = L.encodeWav(masterCache.left, masterCache.right, masterCache.sampleRate, 16);
      const fd = new FormData();
      fd.append('audio', new Blob([wavBuf], { type: 'audio/wav' }), 'master.wav');
      const plan = buildHelperRenderPlan();
      // v6.2.1: upload every camera the program actually switches to (streamed to disk by helper 4.3.1)
      const usedCams = [...new Set((plan.videoPieces || []).map(p => p.cam))];
      // v6.2.2 zero-copy: helper 4.3.2 finds the camera originals already on this Mac (exact name + size), so tens of GB
      // are not copied through localhost into a temp folder (that copy is what needed 79 GB of free disk).
      const camFiles = {};
      for (const key of usedCams) {
        const cam = state.cameras[Number(key.slice(4))];
        const blob = cam && (cam.originalBlob || cam.blob);
        if (!blob) throw new Error('camera "' + (cam ? cam.name : key) + '" has no media loaded — relink the media folder first');
        camFiles[key] = { blob, name: (blob.name || cam.filename || (key + '.mp4')) };
      }
      let inPlace = {};
      const caps = (state.helper.info && state.helper.info.capabilities) || {};
      if (caps.locate_media && usedCams.length) {
        try {
          $('exportProgText').textContent = 'Looking for your camera originals on this Mac (no copy needed)…';
          const lr = await fetch(state.helper.url + '/api/locate-media', { method: 'POST', headers: helperHeaders(true),
            body: JSON.stringify({ files: usedCams.map(k => ({ key: k, name: camFiles[k].name, size: camFiles[k].blob.size })) }) });
          const lj = await lr.json();
          if (lr.ok && lj && lj.ok && lj.found) inPlace = lj.found;
        } catch {}
      }
      const camPaths = {};
      let copyBytes = 0;
      for (const key of usedCams) {
        if (inPlace[key]) camPaths[key] = inPlace[key];
        else { fd.append(key, camFiles[key].blob, camFiles[key].name); copyBytes += camFiles[key].blob.size; }
      }
      if (Object.keys(camPaths).length) plan.camPaths = camPaths;
      if (window.__podcastStudio) window.__podcastStudio.lastNativeRender = { inPlace: Object.keys(camPaths), copied: usedCams.filter(k => !camPaths[k]), copyBytes };
      const refs = new Set(plan.overlays.map(o => o.ref));
      for (const ref of refs) {
        const ph = state.speakerPhotos.find(p => p.id === ref);
        const ins = insertById(ref);
        let blob = null, name = ref;
        if (ph && ph.dataUrl) { blob = dataUrlToBlob(ph.dataUrl); name = ref + '.jpg'; }
        else if (ins && ins.kind === 'image' && ins.dataUrl) { blob = dataUrlToBlob(ins.dataUrl); name = ref + '.jpg'; }
        else if (ins && ins.kind === 'video' && insertAssets[ins.id] && insertAssets[ins.id].file) { blob = insertAssets[ins.id].file; name = ref + '.' + (V.extOf(ins.filename) || 'mp4'); }
        if (blob) fd.append('media_' + ref, blob, name);
      }
      plan.srt = state.captions.burnIn ? L.exportSrt(state.captionCuesCache) : '';
      // v6.2.3: burned-in captions go to the helper as transparent PNGs drawn exactly like the preview, so the Mac's
      // ffmpeg needs no libass (Homebrew's ffmpeg has no subtitles filter -> that was an HTTP 500).
      plan.captionImages = await buildCaptionImagesForHelper(fd, plan.resolution);
      fd.append('plan', JSON.stringify(plan));
      $('exportProgText').textContent = 'Rendering on your Mac via the Helper (native FFmpeg' + (state.helper.info && state.helper.info.videoToolbox ? ' + Apple Silicon encoder' : '') + ')… ' + (usedCams.length ? usedCams.length + ' camera' + (usedCams.length > 1 ? 's' : '') + ', ' + plan.videoPieces.length + ' shots' + (Object.keys(camPaths).length ? ' · originals read in place, no copy' : '') : 'audio-only');
      const r = await fetch(state.helper.url + '/api/render', { method: 'POST', headers: helperHeaders(false), body: fd });
      if (!r.ok) {
        let detail = '';
        try { const j = await r.json(); detail = j && j.error ? String(j.error) : ''; } catch {}
        if (r.status === 500 && !detail) detail = 'the Mac Helper may be an old version — reinstall the latest Mac Helper';
        if (state.helper.outdated) detail += (detail ? ' — ' : '') + 'your Mac Helper v' + state.helper.info.version + ' is outdated: reinstall Mac Helper v4.3.4 (fixes audio/video drift in multicam)';
        throw new Error('error ' + r.status + (detail ? ': ' + detail : ''));
      }
      const blob = await r.blob();
      const safeName = exportBaseName();
      triggerDownload(blob, safeName + ' (Native).mp4');
      $('exportProgBar').value = 1;
      $('exportProgText').textContent = 'Done! Downloaded native MP4' + (V.isTrimmed(plan.takeTrimIn, plan.takeTrimOut, state.duration) ? ' (take ' + V.fmtTc(plan.takeTrimIn) + ' → ' + V.fmtTc(plan.takeTrimOut) + ')' : '') + '.';
      toast('Native Helper render complete!');
    } catch (err) {
      $('exportProgText').textContent = 'Native Render failed — ' + err.message;
      toast('Native Render failed: ' + err.message);
    } finally {
      $('exportHelperBtn').disabled = !state.helper.connected;
    }
  }

  // =========================================================================
  // Phase 3: Interactive Dutch Transcript & Burned-In Captions
  // =========================================================================
  function refreshCaptionCues() {
    const auto = L.buildCaptionCues(state.transcript.words, renderCuts(), state.duration);
    if (Array.isArray(state.customCues) && state.customCues.length > 0) {
      state.captionCuesCache = state.customCues;
    } else {
      state.captionCuesCache = auto;
    }
  }

  function syncCaptionControls() {
    $('capStyleSel').value = state.captions.style || 'studio';
    $('exportCapStyleSel').value = state.captions.style || 'studio';
    $('capBurnChk').checked = !!state.captions.burnIn;
    $('exportBurnChk').checked = !!state.captions.burnIn;
  }

  function drawCaptionOnCtx(ctx, W, H, outTime, forcedCue) {
    if (!forcedCue && (!state.captions.burnIn || !state.captionCuesCache || state.captionCuesCache.length === 0)) return;
    const cue = forcedCue || state.captionCuesCache.find(c => outTime >= c.start - 0.02 && outTime <= c.end + 0.05);
    if (!cue || !cue.text) return;

    const style = cue.style || state.captions.style || 'studio';
    const scaleF = cue.fontSize ? (cue.fontSize / 1080) : (style === 'bold' ? 0.048 : 0.040);
    const fontSize = Math.round(H * scaleF);
    const maxW = W * 0.86;
    ctx.save();
    ctx.font = (style === 'minimal' ? '500 ' : '700 ') + fontSize + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const words = cue.text.split(/\s+/);
    const lines = [];
    let line = '';
    for (const w of words) {
      const test = line ? (line + ' ' + w) : w;
      if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; }
      else line = test;
    }
    if (line) lines.push(line);

    const lineH = Math.round(fontSize * 1.28);
    const totalH = lines.length * lineH;
    const pos = cue.pos || state.captions.pos || 'bottom';
    const basePct = pos === 'top' ? 0.14 : 0.86;
    const anim = cue.anim || state.captions.anim || 'none';
    const age = Math.max(0, outTime - cue.start);
    let animAlpha = 1, animDy = 0;
    if (anim === 'fade' && age < 0.18) animAlpha = age / 0.18;
    else if (anim === 'slide' && age < 0.18) { animAlpha = age / 0.18; animDy = Math.round((1 - age / 0.18) * H * 0.03); }
    else if (anim === 'pop' && age < 0.12) { animAlpha = 0.7 + 0.3 * (age / 0.12); }
    ctx.globalAlpha = L.clamp(animAlpha, 0, 1);
    const centerY = Math.round(H * basePct) - (totalH / 2) + (lineH / 2) + animDy;

    if (style === 'studio') {
      let maxLineW = 0;
      for (const l of lines) maxLineW = Math.max(maxLineW, ctx.measureText(l).width);
      const padX = Math.round(fontSize * 0.55), padY = Math.round(fontSize * 0.30);
      const bx = (W - maxLineW) / 2 - padX;
      const by = centerY - lineH / 2 - padY;
      ctx.fillStyle = 'rgba(12, 12, 20, 0.78)';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, maxLineW + padX * 2, totalH + padY * 2, Math.round(fontSize * 0.35));
      else ctx.rect(bx, by, maxLineW + padX * 2, totalH + padY * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      lines.forEach((l, i) => ctx.fillText(l, W / 2, centerY + i * lineH));
    } else if (style === 'bold') {
      ctx.lineWidth = Math.max(3, Math.round(fontSize * 0.16));
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.92)';
      ctx.lineJoin = 'round';
      ctx.fillStyle = '#ffffff';
      lines.forEach((l, i) => {
        ctx.strokeText(l, W / 2, centerY + i * lineH);
        ctx.fillText(l, W / 2, centerY + i * lineH);
      });
    } else {
      ctx.shadowColor = 'rgba(0,0,0,0.85)';
      ctx.shadowBlur = Math.round(fontSize * 0.25);
      ctx.fillStyle = 'rgba(245, 245, 250, 0.95)';
      lines.forEach((l, i) => ctx.fillText(l, W / 2, centerY + i * lineH));
    }
    ctx.restore();
  }

  // =========================================================================
  // v6.2.1: Premiere Pro-style text-based transcript editor
  //   speaker dialogue blocks (timecode + speaker | flowing prose), click = seek, drag / Shift+click = select,
  //   double-click / Enter / F2 = inline word edit, Delete = ripple-cut selection, Find & Replace bar
  // =========================================================================
  const TR_PAUSE_SPLIT = 1.8;
  const TR_SPK_COLORS = ['#5aa9ff', '#f5a524', '#3ecf8e', '#e879f9', '#ff7a6b', '#22d3ee', '#a3e635', '#fbbf24'];
  const trUi = { speakerCache: null, speakerSig: '', find: { q: '', matches: [], cur: -1 }, editing: false, dragging: false, anchor: -1, activeIdx: -1, focusIdx: -1, bound: false, blocks: [] };

  function trSpeakerNames(words) {
    const sig = words.length + '|' + (words[0] ? words[0].start : 0) + '|' + (words.length ? words[words.length - 1].end : 0) + '|' +
      state.tracks.map(t => t.id + (t.hidden ? 'h' : '') + (t.isSilent ? 's' : '') + t.name).join(',') + '|' + ((state.diarization && state.diarization.turns) || []).length;
    if (!trUi.speakerCache || trUi.speakerSig !== sig) {
      try { trUi.speakerCache = buildTranscriptSpeakerOf(words); } catch { trUi.speakerCache = new Array(words.length).fill(''); }
      trUi.speakerSig = sig;
    }
    return words.map((w, i) => (w.speaker && String(w.speaker).trim()) || trUi.speakerCache[i] || '');
  }
  function trSpeakerColor(name, order) {
    const i = order.indexOf(name);
    return TR_SPK_COLORS[(i < 0 ? 0 : i) % TR_SPK_COLORS.length];
  }
  /** Group words into Premiere-style dialogue blocks: new block on speaker change or a pause > 1.8 s. */
  function trBuildBlocks(words, names) {
    const blocks = [];
    let cur = null;
    words.forEach((w, i) => {
      const nm = names[i] || '';
      const prev = i > 0 ? words[i - 1] : null;
      if (!cur || nm !== cur.speaker || (prev && w.start - prev.end > TR_PAUSE_SPLIT)) {
        cur = { speaker: nm, start: w.start, from: i, to: i };
        blocks.push(cur);
      } else cur.to = i;
    });
    return blocks;
  }
  function trFmtTc(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(ss).padStart(2, '0');
  }
  function trSeek(t) {
    state.playheadSrc = Math.max(0, Math.min(state.duration || t, t));
    drawAllPlayheads();
    updateTimeDisplay();
    updateMulticamMonitors(true);
    if (typeof revealPlayhead === 'function') { try { revealPlayhead(); } catch {} }
    updateActiveTranscriptWord();
  }
  function trApplySelectionClasses() {
    const flow = $('trWordsFlow');
    if (!flow) return;
    const sel = state.trSelection;
    for (const el of flow.querySelectorAll('.tr-word.selected')) el.classList.remove('selected');
    if (sel) {
      for (let i = sel.startIdx; i <= sel.endIdx; i++) {
        const el = flow.querySelector('.tr-word[data-idx="' + i + '"]');
        if (el) el.classList.add('selected');
      }
    }
    trUpdateSelectionUi();
  }
  function trUpdateSelectionUi() {
    const sel = state.trSelection;
    const words = state.transcript.words || [];
    const n = sel ? sel.endIdx - sel.startIdx + 1 : 0;
    if ($('trCutBtn')) $('trCutBtn').disabled = !sel;
    let anyCut = false;
    if (sel) for (let i = sel.startIdx; i <= sel.endIdx && !anyCut; i++) if (words[i] && L.isWordCut(words[i], state.cuts)) anyCut = true;
    if ($('trRestoreBtn')) $('trRestoreBtn').disabled = !anyCut;
    if ($('trEditWordBtn')) $('trEditWordBtn').disabled = !sel;
    if ($('trSelInfo')) { $('trSelInfo').textContent = sel ? (n + ' word' + (n > 1 ? 's' : '')) : ''; $('trSelInfo').title = sel && words[sel.startIdx] ? 'Selection starts at ' + L.fmtTime(words[sel.startIdx].start, true) : ''; }
  }

  function renderTranscriptPanel() {
    const flow = $('trWordsFlow');
    const fillersBar = $('trFillersBar');
    if (!flow) return;
    syncMediaPanelOpen();
    trBindFlow();
    const words = state.transcript.words || [];
    const panel = $('transcriptPanel');
    if (panel) panel.classList.toggle('has-transcript', words.length > 0);
    trSyncSettingsRow();

    if (words.length === 0) {
      flow.innerHTML = '<div class="tr-empty muted">No transcript yet — click <strong>🎙 Transcribe</strong> (runs in your browser, nothing to install) or <strong>📂 Import</strong> an .srt/.vtt/.json file. The transcript then appears here as speaker dialogue you can read, search and edit — like Premiere Pro\u2019s Text panel.</div>';
      fillersBar.hidden = true;
      state.trSelection = null;
      trUi.blocks = [];
      trRecomputeFind(false);
      trUpdateSelectionUi();
      return;
    }
    if (state.trSelection && (state.trSelection.endIdx >= words.length || state.trSelection.startIdx < 0)) state.trSelection = null;

    const fillers = L.detectFillerWordRanges(words, state.cuts);
    fillersBar.innerHTML = '';
    const fb = $('trFillersBtn');
    if (fb) { fb.hidden = !fillers.length; fb.textContent = '✂ ' + fillers.length + ' filler' + (fillers.length === 1 ? '' : 's'); fb.classList.toggle('on', !!trUi.fillersOpen); fb.setAttribute('aria-expanded', trUi.fillersOpen ? 'true' : 'false'); }
    if (fillers.length > 0) {
      fillersBar.hidden = !trUi.fillersOpen;
      const lbl = document.createElement('span');
      lbl.className = 'muted';
      lbl.textContent = 'Fillers / bloopers (click to select):';
      fillersBar.appendChild(lbl);
      for (const f of fillers) {
        const chip = document.createElement('button');
        chip.className = 'filler-chip';
        chip.textContent = '✂ "' + f.label + '" (' + L.fmtTime(f.start, true) + ')';
        chip.onclick = () => { state.trSelection = { startIdx: f.startIdx, endIdx: f.endIdx }; trApplySelectionClasses(); trScrollToIdx(f.startIdx); trSeek(words[f.startIdx].start); };
        fillersBar.appendChild(chip);
      }
    } else {
      fillersBar.hidden = true;
    }

    const names = trSpeakerNames(words);
    const order = [];
    for (const n of names) if (n && !order.includes(n)) order.push(n);
    const blocks = trBuildBlocks(words, names);
    trUi.blocks = blocks;
    const tlines = L.clusterTranscriptLines(words, names, { blockGapSec: TR_PAUSE_SPLIT });
    trUi.lines = tlines;
    let lineCursor = 0;
    const sel = state.trSelection;
    const scrollTop = flow.scrollTop;
    const frag = document.createDocumentFragment();
    blocks.forEach((b, bi) => {
      const row = document.createElement('div');
      row.className = 'tr-block';
      row.dataset.block = String(bi);
      const meta = document.createElement('div');
      meta.className = 'tr-meta';
      const tc = document.createElement('button');
      tc.className = 'tr-tc';
      tc.type = 'button';
      tc.dataset.t = String(b.start);
      tc.textContent = trFmtTc(b.start);
      tc.title = 'Jump to ' + L.fmtTime(b.start, true);
      const spk = document.createElement('button');
      spk.className = 'tr-spk';
      spk.type = 'button';
      spk.dataset.block = String(bi);
      const label = b.speaker || (order.length ? 'Unknown' : 'Speaker 1');
      spk.textContent = label;
      spk.style.setProperty('--spk', b.speaker ? trSpeakerColor(b.speaker, order) : '#8b93a7');
      spk.title = 'Rename this speaker or assign this block to someone else';
      meta.append(tc, spk);
      const text = document.createElement('div');
      text.className = 'tr-text tr-text-lines';
      // v6.3: words clustered into lines (= caption cues); double-click a line to edit the whole line at once
      while (lineCursor < tlines.length && tlines[lineCursor].to < b.from) lineCursor++;
      for (; lineCursor < tlines.length && tlines[lineCursor].from <= b.to; lineCursor++) {
        const ln = tlines[lineCursor];
        const lineEl = document.createElement('div');
        lineEl.className = 'tr-line';
        lineEl.dataset.line = String(lineCursor);
        lineEl.title = L.fmtTime(ln.start, true) + ' · click a word: seek · double-click: edit this line · Enter/F2 on a selection: edit its line';
        const a0 = Math.max(ln.from, b.from), a1 = Math.min(ln.to, b.to);
        for (let i = a0; i <= a1; i++) {
          const w = words[i];
          const cut = L.isWordCut(w, state.cuts);
          const sp = document.createElement('span');
          sp.className = 'tr-word' + (cut ? ' cut' : '') + (sel && i >= sel.startIdx && i <= sel.endIdx ? ' selected' : '');
          sp.dataset.idx = String(i);
          sp.textContent = w.text;
          if (cut) sp.title = 'Cut — click to restore';
          lineEl.appendChild(sp);
          if (i < a1) lineEl.appendChild(document.createTextNode(' '));
        }
        text.appendChild(lineEl);
      }
      row.append(meta, text);
      frag.appendChild(row);
    });
    flow.innerHTML = '';
    flow.appendChild(frag);
    flow.scrollTop = scrollTop;
    trUi.activeIdx = -1;
    trRecomputeFind(false);
    trUpdateSelectionUi();
    updateActiveTranscriptWord();
  }

  function trScrollToIdx(idx) {
    const flow = $('trWordsFlow');
    const el = flow && flow.querySelector('.tr-word[data-idx="' + idx + '"]');
    if (!el) return;
    const fr = flow.getBoundingClientRect(), er = el.getBoundingClientRect();
    if (er.top < fr.top + 8 || er.bottom > fr.bottom - 8) flow.scrollTop += (er.top - fr.top) - flow.clientHeight * 0.35;
  }

  function trRestoreRange(a, b) {
    const words = state.transcript.words || [];
    const t0 = words[a].start, t1 = words[b].end;
    const keep = state.cuts.filter(c => !(c.end > t0 - 0.01 && c.start < t1 + 0.01));
    if (keep.length === state.cuts.length) return;
    pushUndo();
    state.cuts = keep;
    rebuildMasterCache(true);
    renderTimeline();
    renderTranscriptPanel();
    toast('Restored cut text');
  }

  function trBindFlow() {
    const flow = $('trWordsFlow');
    if (!flow || trUi.bound) return;
    trUi.bound = true;
    flow.tabIndex = 0;
    const wordEl = t => t && t.closest ? t.closest('.tr-word') : null;
    flow.addEventListener('pointerdown', e => {
      if (trUi.editing || e.button !== 0) return;
      const tc = e.target.closest && e.target.closest('.tr-tc');
      if (tc) { e.preventDefault(); trSeek(Number(tc.dataset.t) || 0); return; }
      const spk = e.target.closest && e.target.closest('.tr-spk');
      if (spk) { e.preventDefault(); trOpenSpeakerPop(Number(spk.dataset.block), spk); return; }
      const el = wordEl(e.target);
      if (!el) return;
      e.preventDefault();
      flow.focus({ preventScroll: true });
      const idx = Number(el.dataset.idx);
      const words = state.transcript.words || [];
      const w = words[idx];
      if (!w) return;
      if (el.classList.contains('cut') && !e.shiftKey) {
        const sel = state.trSelection;
        if (sel && idx >= sel.startIdx && idx <= sel.endIdx) trRestoreRange(sel.startIdx, sel.endIdx);
        else trRestoreRange(idx, idx);
        return;
      }
      if (e.shiftKey && state.trSelection) {
        const a = trUi.anchor >= 0 ? trUi.anchor : state.trSelection.startIdx;
        state.trSelection = { startIdx: Math.min(a, idx), endIdx: Math.max(a, idx) };
        trUi.focusIdx = idx;
        trApplySelectionClasses();
        return;
      }
      trUi.dragging = true;
      trUi.anchor = idx;
      trUi.focusIdx = idx;
      state.trSelection = { startIdx: idx, endIdx: idx };
      trApplySelectionClasses();
      trSeek(w.start);
    });
    flow.addEventListener('pointerover', e => {
      if (!trUi.dragging || trUi.anchor < 0) return;
      const el = wordEl(e.target);
      if (!el) return;
      const idx = Number(el.dataset.idx);
      state.trSelection = { startIdx: Math.min(trUi.anchor, idx), endIdx: Math.max(trUi.anchor, idx) };
      trUi.focusIdx = idx;
      trApplySelectionClasses();
    });
    window.addEventListener('pointerup', () => { trUi.dragging = false; });
    flow.addEventListener('dblclick', e => {
      if (trUi.editing) return;
      const lineEl = e.target && e.target.closest ? e.target.closest('.tr-line') : null;
      if (!lineEl) return;
      e.preventDefault();
      trStartLineEdit(Number(lineEl.dataset.line));
    });
    flow.addEventListener('keydown', e => {
      if (trUi.editing) return;
      const words = state.transcript.words || [];
      const sel = state.trSelection;
      if ((e.key === 'Enter' || e.key === 'F2') && sel) { e.preventDefault(); e.stopPropagation(); trStartLineEdit(trLineOfWord(trUi.focusIdx >= 0 ? trUi.focusIdx : sel.startIdx)); return; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); e.stopPropagation(); cutSelectedTranscriptWords(); return; }
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && words.length && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation();
        const base = trUi.focusIdx >= 0 ? trUi.focusIdx : (sel ? sel.startIdx : 0);
        const idx = Math.max(0, Math.min(words.length - 1, base + (e.key === 'ArrowRight' ? 1 : -1)));
        if (e.shiftKey) {
          const a = trUi.anchor >= 0 ? trUi.anchor : base;
          state.trSelection = { startIdx: Math.min(a, idx), endIdx: Math.max(a, idx) };
        } else { state.trSelection = { startIdx: idx, endIdx: idx }; trUi.anchor = idx; trSeek(words[idx].start); }
        trUi.focusIdx = idx;
        trApplySelectionClasses();
        trScrollToIdx(idx);
        return;
      }
      if (e.key === 'Escape' && sel) { e.preventDefault(); e.stopPropagation(); state.trSelection = null; trApplySelectionClasses(); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); e.stopPropagation(); $('trSearchInput').focus(); $('trSearchInput').select(); }
    });
  }

  function trLineOfWord(idx) {
    const ls = trUi.lines || [];
    for (let i = 0; i < ls.length; i++) if (idx >= ls[i].from && idx <= ls[i].to) return i;
    return -1;
  }
  /** v6.3: the whole line becomes one text box (Enter / blur = save, Esc = cancel, Tab = save + next line). */
  function trStartLineEdit(li) {
    const flow = $('trWordsFlow');
    const line = (trUi.lines || [])[li];
    const el = flow && flow.querySelector('.tr-line[data-line="' + li + '"]');
    if (!line || !el || trUi.editing) return false;
    const words = state.transcript.words || [];
    const idxs = [];
    for (let i = line.from; i <= line.to; i++) if (words[i] && !L.isWordCut(words[i], state.cuts)) idxs.push(i);
    if (!idxs.length) { toast('This line is cut — click its words to restore them first'); return false; }
    trUi.editing = true;
    state.trSelection = { startIdx: idxs[0], endIdx: idxs[idxs.length - 1] };
    trUi.focusIdx = idxs[0];
    trApplySelectionClasses();
    const orig = idxs.map(i => words[i].text).join(' ');
    const saved = Array.from(el.childNodes);
    const ta = document.createElement('textarea');
    ta.className = 'tr-line-input';
    ta.value = orig;
    ta.rows = 1;
    ta.spellcheck = true;
    ta.setAttribute('aria-label', 'Edit transcript line');
    const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.max(26, ta.scrollHeight) + 'px'; };
    el.classList.add('editing');
    el.replaceChildren(ta);
    fit();
    ta.focus();
    ta.select();
    let done = false;
    const finish = (commit, next) => {
      if (done) return;
      done = true;
      trUi.editing = false;
      const val = ta.value.replace(/\s+/g, ' ').trim();
      let changed = false;
      if (commit && val && val !== orig) changed = trCommitLineText(idxs, val);
      if (!changed) { el.classList.remove('editing'); el.replaceChildren(...saved); }
      flow.focus({ preventScroll: true });
      if (next) { const n = li + next; if (n >= 0 && n < (trUi.lines || []).length) setTimeout(() => trStartLineEdit(n), 0); }
    };
    ta.addEventListener('input', fit);
    ta.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Tab') { e.preventDefault(); finish(true, e.shiftKey ? -1 : 1); }
    });
    ta.addEventListener('blur', () => finish(true));
    ta.addEventListener('pointerdown', e => e.stopPropagation());
    ta.addEventListener('dblclick', e => e.stopPropagation());
    if (window.__podcastStudio) window.__podcastStudio.lastLineEdit = { line: li, from: line.from, to: line.to, text: orig };
    return true;
  }
  /** Replace a run of words with edited text; captions follow (auto cues rebuild; hand-made cues are re-derived). */
  function trCommitLineText(idxs, val, opts) {
    const words = state.transcript.words || [];
    if (!idxs.length) return false;
    const srcA = words[idxs[0]].start, srcB = words[idxs[idxs.length - 1]].end;
    const r = L.replaceWordRun(words, idxs, val);
    if (!r.changed) return false;
    if (!opts || !opts.noUndo) pushUndo();
    state.transcript.words = r.words;
    if (state.trSelection) state.trSelection = { startIdx: r.from, endIdx: r.to };
    trSyncCustomCuesFromWords(srcA, srcB);
    trAfterTextEdit();
    return true;
  }
  let _capSyncGuard = false;
  /** Transcript -> hand-edited C1 cues: every custom cue overlapping [srcA, srcB] re-reads its words. */
  function trSyncCustomCuesFromWords(srcA, srcB) {
    if (_capSyncGuard || !Array.isArray(state.customCues) || !state.customCues.length) return 0;
    _capSyncGuard = true;
    try {
      const cuts = renderCuts();
      const segs = L.computeKeptSegments(state.duration, cuts).segments;
      const oa = L.mapSourceToOutput(srcA, segs), ob = L.mapSourceToOutput(srcB, segs);
      const words = state.transcript.words || [];
      let n = 0;
      for (const c of state.customCues) {
        if (c.end < oa - 0.02 || c.start > ob + 0.02) continue;
        const ids = L.cueWordIndices(words, { start: c.start, end: c.end }, cuts, state.duration);
        if (!ids.length) continue;
        const txt = ids.map(i => words[i].text).join(' ');
        if (txt && txt !== c.text) { c.text = txt; n++; }
        c.words = ids.map(i => ({ id: words[i].id, text: words[i].text, start: L.mapSourceToOutput(words[i].start, segs), end: L.mapSourceToOutput(words[i].end, segs) }));
      }
      return n;
    } finally { _capSyncGuard = false; }
  }
  /** v6.3: C1 caption edited on the timeline / Inspector -> the matching transcript words follow (one-way guarded). */
  function syncTranscriptFromCue(cue) {
    if (_capSyncGuard || !cue) return false;
    const words = state.transcript && state.transcript.words;
    if (!Array.isArray(words) || !words.length) return false;
    const cuts = renderCuts();
    const idxs = L.cueWordIndices(words, cue, cuts, state.duration);
    if (!idxs.length) return false;
    _capSyncGuard = true;
    try {
      const r = L.replaceWordRun(words, idxs, cue.text);
      if (!r.changed) return false;
      state.transcript.words = r.words;
      const segs = L.computeKeptSegments(state.duration, cuts).segments;
      const nw = r.words;
      const keep = [];
      for (let i = r.from; i <= r.to; i++) if (nw[i] && !L.isWordCut(nw[i], cuts)) keep.push(nw[i]);
      cue.words = keep.map(w => ({ id: w.id, text: w.text, start: L.mapSourceToOutput(w.start, segs), end: L.mapSourceToOutput(w.end, segs) }));
      state.trSelection = null;
      if (isStudioStep()) renderTranscriptPanel();
      const ps = window.__podcastStudio;
      if (ps) ps.lastCueSync = { from: r.from, to: r.to, inPlace: !!r.inPlace };
      return true;
    } finally { _capSyncGuard = false; }
  }

  /** Premiere-style inline edit: the word turns into a text box right inside the sentence. */
  function trStartInlineEdit(idx) {
    const flow = $('trWordsFlow');
    const words = state.transcript.words || [];
    const w = words[idx];
    const el = flow && flow.querySelector('.tr-word[data-idx="' + idx + '"]');
    if (!w || !el || trUi.editing) return;
    trUi.editing = true;
    state.trSelection = { startIdx: idx, endIdx: idx };
    trUi.focusIdx = idx;
    trApplySelectionClasses();
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'tr-word-input';
    inp.value = w.text;
    inp.setAttribute('aria-label', 'Edit word');
    inp.style.width = Math.max(3, w.text.length + 2) + 'ch';
    el.textContent = '';
    el.classList.add('editing');
    el.appendChild(inp);
    inp.focus();
    inp.select();
    let done = false;
    const finish = (commit, moveBy) => {
      if (done) return;
      done = true;
      trUi.editing = false;
      const val = inp.value.replace(/\s+/g, ' ').trim();
      if (commit && val && val !== w.text) {
        trCommitWordText(idx, val);
      } else {
        el.classList.remove('editing');
        el.textContent = w.text;
      }
      flow.focus({ preventScroll: true });
      if (moveBy) {
        const n = idx + moveBy;
        if (n >= 0 && n < (state.transcript.words || []).length) setTimeout(() => trStartInlineEdit(n), 0);
      }
    };
    inp.addEventListener('input', () => { inp.style.width = Math.max(3, inp.value.length + 2) + 'ch'; });
    inp.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Tab') { e.preventDefault(); finish(true, e.shiftKey ? -1 : 1); }
    });
    inp.addEventListener('blur', () => finish(true));
    inp.addEventListener('pointerdown', e => e.stopPropagation());
    inp.addEventListener('dblclick', e => e.stopPropagation());
  }

  /** Change one word's text; keep custom (hand-edited) caption cues in step too. */
  function trCommitWordText(idx, val, opts) {
    const words = state.transcript.words || [];
    const w = words[idx];
    if (!w) return;
    if (!opts || !opts.noUndo) pushUndo();
    const old = w.text;
    w.text = val;
    trPatchCustomCues(old, val, w.start, w.end);
    if (!opts || !opts.noRender) trAfterTextEdit();
  }
  function trEscRe(s) { return String(s).replace(/[.*+?^$\{}()|[\]\\]/g, '\\$&'); }
  function trPatchCustomCues(oldText, newText, t0, t1) {
    if (!Array.isArray(state.customCues) || !state.customCues.length || !oldText) return;
    const re = new RegExp('(^|[^\\p{L}\\p{N}])' + trEscRe(oldText) + '(?=$|[^\\p{L}\\p{N}])', 'u');
    for (const c of state.customCues) {
      if (c.end < t0 - 0.05 || c.start > t1 + 0.05 || typeof c.text !== 'string') continue;
      if (re.test(c.text)) { c.text = c.text.replace(re, (m, pre) => pre + newText); break; }
    }
  }
  function trAfterTextEdit() {
    refreshCaptionCues();
    renderTranscriptPanel();
    if (typeof renderCaptionLane === 'function') { try { renderCaptionLane(); } catch {} }
    updateMulticamMonitors(false);
    if (state.step === 'export') renderExportPreview();
  }

  // ---- Speaker rename / reassign popover
  function trOpenSpeakerPop(bi, anchorEl) {
    const b = trUi.blocks[bi];
    if (!b) return;
    trCloseSpeakerPop();
    const words = state.transcript.words || [];
    const names = trSpeakerNames(words);
    const all = [];
    for (const n of names) if (n && !all.includes(n)) all.push(n);
    for (const t of state.tracks) { if (t.isMainMix || t.hidden || t.isSilent) continue; const n = micSpeakerLabel(t.name); if (n && !all.includes(n) && all.length < 12) all.push(n); }
    const pop = document.createElement('div');
    pop.id = 'trSpkPop';
    pop.className = 'tr-spk-pop';
    const cur = b.speaker || '';
    pop.innerHTML = '<div class="tsp-title">Speaker for this block</div>';
    const inp = document.createElement('input');
    inp.type = 'text'; inp.value = cur; inp.placeholder = 'Speaker name'; inp.setAttribute('aria-label', 'Speaker name');
    const row = document.createElement('div'); row.className = 'tsp-row';
    const blockBtn = document.createElement('button'); blockBtn.className = 'btn-secondary btn-xs'; blockBtn.textContent = 'This block';
    const allBtn = document.createElement('button'); allBtn.className = 'primary btn-xs'; allBtn.textContent = cur ? 'Rename everywhere' : 'Apply';
    allBtn.title = cur ? 'Rename "' + cur + '" in every block' : 'Set this block\u2019s speaker';
    row.append(blockBtn, allBtn);
    pop.append(inp, row);
    if (all.length) {
      const lst = document.createElement('div'); lst.className = 'tsp-list';
      const lbl = document.createElement('div'); lbl.className = 'muted tsp-sub'; lbl.textContent = 'Assign this block to:';
      lst.appendChild(lbl);
      for (const n of all) {
        const chip = document.createElement('button'); chip.className = 'tsp-chip'; chip.textContent = n;
        chip.style.setProperty('--spk', trSpeakerColor(n, all));
        chip.onclick = () => { trSetSpeaker(b.from, b.to, n); trCloseSpeakerPop(); };
        lst.appendChild(chip);
      }
      pop.appendChild(lst);
    }
    const apply = everywhere => {
      const v = inp.value.replace(/\s+/g, ' ').trim();
      if (!v) { trCloseSpeakerPop(); return; }
      if (everywhere && cur) {
        pushUndo();
        words.forEach((w, i) => { if (names[i] === cur) w.speaker = v; });
        trCloseSpeakerPop(); trAfterTextEdit();
        toast('Renamed speaker "' + cur + '" → "' + v + '"');
      } else { trSetSpeaker(b.from, b.to, v); trCloseSpeakerPop(); }
    };
    blockBtn.onclick = () => apply(false);
    allBtn.onclick = () => apply(true);
    inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); apply(!!cur); } else if (e.key === 'Escape') trCloseSpeakerPop(); });
    document.body.appendChild(pop);
    const r = anchorEl.getBoundingClientRect();
    pop.style.left = Math.min(window.innerWidth - 270, Math.max(8, r.left)) + 'px';
    pop.style.top = Math.min(window.innerHeight - 220, r.bottom + 4) + 'px';
    setTimeout(() => { inp.focus(); inp.select(); document.addEventListener('pointerdown', trSpkPopOutside, true); }, 0);
  }
  function trSpkPopOutside(e) { const p = $('trSpkPop'); if (p && !p.contains(e.target)) trCloseSpeakerPop(); }
  function trCloseSpeakerPop() { const p = $('trSpkPop'); if (p) p.remove(); document.removeEventListener('pointerdown', trSpkPopOutside, true); }
  function trSetSpeaker(from, to, name) {
    const words = state.transcript.words || [];
    pushUndo();
    for (let i = from; i <= to; i++) if (words[i]) words[i].speaker = name;
    trAfterTextEdit();
  }

  // ---- Find & Replace
  function trNormTok(s) { return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}']/gu, ''); }
  function trRecomputeFind(jump) {
    const words = state.transcript.words || [];
    const input = $('trSearchInput');
    const q = ((input && input.value) || '').trim().toLowerCase();
    const f = trUi.find;
    const prevCur = f.matches[f.cur];
    f.q = q; f.matches = [];
    if (q && words.length) {
      const toks = q.split(/\s+/).filter(Boolean);
      for (let i = 0; i + toks.length <= words.length; i++) {
        let ok = true;
        for (let k = 0; k < toks.length && ok; k++) {
          const wt = String(words[i + k].text || '').toLowerCase();
          ok = toks.length === 1 ? wt.includes(toks[k]) : trNormTok(wt) === trNormTok(toks[k]);
        }
        if (ok) f.matches.push({ start: i, end: i + toks.length - 1 });
      }
    }
    if (!f.matches.length) f.cur = -1;
    else if (prevCur) { const k = f.matches.findIndex(m => m.start >= prevCur.start); f.cur = k < 0 ? 0 : k; }
    else f.cur = 0;
    const flow = $('trWordsFlow');
    if (flow) {
      for (const el of flow.querySelectorAll('.tr-word.match, .tr-word.match-cur')) el.classList.remove('match', 'match-cur');
      f.matches.forEach((m, mi) => {
        for (let i = m.start; i <= m.end; i++) {
          const el = flow.querySelector('.tr-word[data-idx="' + i + '"]');
          if (el) { el.classList.add('match'); if (mi === f.cur) el.classList.add('match-cur'); }
        }
      });
    }
    if ($('trFindCount')) $('trFindCount').textContent = q ? (f.matches.length ? (f.cur + 1) + '/' + f.matches.length : '0/0') : '';
    const has = f.matches.length > 0;
    for (const id of ['trFindPrev', 'trFindNext', 'trReplaceBtn', 'trReplaceAllBtn']) if ($(id)) $(id).disabled = !has;
    if (jump && has) trGotoMatch(f.cur);
  }
  function trGotoMatch(k) {
    const f = trUi.find;
    if (!f.matches.length) return;
    f.cur = ((k % f.matches.length) + f.matches.length) % f.matches.length;
    const m = f.matches[f.cur];
    const flow = $('trWordsFlow');
    if (flow) {
      for (const el of flow.querySelectorAll('.tr-word.match-cur')) el.classList.remove('match-cur');
      for (let i = m.start; i <= m.end; i++) { const el = flow.querySelector('.tr-word[data-idx="' + i + '"]'); if (el) el.classList.add('match-cur'); }
    }
    state.trSelection = { startIdx: m.start, endIdx: m.end };
    trUi.anchor = m.start; trUi.focusIdx = m.start;
    trApplySelectionClasses();
    trScrollToIdx(m.start);
    const words = state.transcript.words || [];
    if (words[m.start]) trSeek(words[m.start].start);
    if ($('trFindCount')) $('trFindCount').textContent = (f.cur + 1) + '/' + f.matches.length;
  }
  /** Replace one match in place. Multi-word matches merge into the first word (its timing spans the phrase). */
  function trReplaceMatch(m, rep, q) {
    const words = state.transcript.words || [];
    if (m.end === m.start) {
      const w = words[m.start];
      const re = new RegExp(trEscRe(q), 'i');
      const old = w.text;
      w.text = re.test(old) ? old.replace(re, () => rep) : rep;
      trPatchCustomCues(old, w.text, w.start, w.end);
    } else {
      const first = words[m.start], last = words[m.end];
      const oldPhrase = words.slice(m.start, m.end + 1).map(w => w.text).join(' ');
      first.text = rep;
      first.end = last.end;
      words.splice(m.start + 1, m.end - m.start);
      trPatchCustomCues(oldPhrase, rep, first.start, first.end);
    }
  }
  function trReplace(all) {
    const f = trUi.find;
    const rep = (($('trReplaceInput') && $('trReplaceInput').value) || '').trim();
    if (!f.matches.length) return;
    if (!rep) { toast('Type the replacement text first'); $('trReplaceInput').focus(); return; }
    pushUndo();
    if (all) {
      const n = f.matches.length;
      for (let k = f.matches.length - 1; k >= 0; k--) trReplaceMatch(f.matches[k], rep, f.q);
      state.trSelection = null;
      trAfterTextEdit();
      toast('Replaced ' + n + ' match' + (n > 1 ? 'es' : '') + ' with "' + rep + '"');
    } else {
      const cur = Math.max(0, f.cur);
      trReplaceMatch(f.matches[cur], rep, f.q);
      state.trSelection = null;
      trAfterTextEdit();
      if (trUi.find.matches.length) trGotoMatch(Math.min(cur, trUi.find.matches.length - 1));
    }
  }

  function trSyncSettingsRow() {
    const row = $('trSttRow'), btn = $('trSettingsBtn');
    if (!row) return;
    const has = (state.transcript.words || []).length > 0;
    if (trUi.settingsOpen === undefined || trUi.settingsHas !== has) { trUi.settingsOpen = !has; trUi.settingsHas = has; }
    row.hidden = !trUi.settingsOpen;
    if (btn) { btn.classList.toggle('on', !!trUi.settingsOpen); btn.setAttribute('aria-expanded', trUi.settingsOpen ? 'true' : 'false'); }
  }
  function syncMediaPanelOpen() {
    const mp = $('mediaPanel');
    if (!mp) return;
    const mode = state.cameras.length ? 'multicam' : 'audio';
    if (mp.dataset.autoMode !== mode) { mp.dataset.autoMode = mode; mp.open = true; }   // v6.3: lives in the Graphics tab, open by default
    const sum = $('mediaPanelCount');
    if (sum) {
      const n = state.speakerPhotos.length, m = state.mediaInserts.length;
      sum.textContent = (n || m) ? (n + ' photo' + (n === 1 ? '' : 's') + ' · ' + m + ' insert' + (m === 1 ? '' : 's')) : '';
    }
  }

  function updateActiveTranscriptWord() {
    const flow = $('trWordsFlow');
    if (!flow || $('transcriptPanel').hidden) return;
    const t = state.playheadSrc;
    const words = state.transcript.words || [];
    let lo = 0, hi = words.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (words[mid].end < t) lo = mid + 1;
      else if (words[mid].start > t) hi = mid - 1;
      else { found = mid; break; }
    }
    if (found === trUi.activeIdx) return;
    const prev = trUi.activeIdx >= 0 && flow.querySelector('.tr-word[data-idx="' + trUi.activeIdx + '"]');
    if (prev) prev.classList.remove('active');
    trUi.activeIdx = found;
    if (found >= 0) {
      const el = flow.querySelector('.tr-word[data-idx="' + found + '"]');
      if (el) {
        el.classList.add('active');
        if (state.playing && !trUi.editing) {
          const fr = flow.getBoundingClientRect(), er = el.getBoundingClientRect();
          if (er.bottom > fr.bottom - 6 || er.top < fr.top) flow.scrollTop += (er.top - fr.top) - flow.clientHeight * 0.3;
        }
      }
    }
  }

  function cutSelectedTranscriptWords() {
    const sel = state.trSelection;
    const words = state.transcript.words || [];
    if (!sel || words.length === 0) return;
    const wStart = words[L.clamp(sel.startIdx, 0, words.length - 1)];
    const wEnd = words[L.clamp(sel.endIdx, 0, words.length - 1)];
    if (!wStart || !wEnd) return;
    stopPlayback();
    pushUndo();
    const start = Math.max(0, wStart.start - 0.02);
    const end = Math.min(state.duration, wEnd.end + 0.02);
    state.cuts = L.normalizeCuts([...state.cuts, { id: L.uid('cut'), start, end }], state.duration);
    state.trSelection = null;
    rebuildMasterCache(true);
    renderTimeline();
    renderTranscriptPanel();
    toast('Cut selected text (' + (end - start).toFixed(2) + 's) across audio & cameras — click a struck-through word to restore');
  }
  function restoreSelectedTranscriptWords() {
    const sel = state.trSelection;
    if (sel) trRestoreRange(sel.startIdx, sel.endIdx);
  }
  function initTranscriptEditorUi() {
    const si = $('trSearchInput');
    si.oninput = () => trRecomputeFind(true);
    si.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); trGotoMatch(trUi.find.cur + (e.shiftKey ? -1 : 1)); }
      else if (e.key === 'Escape') { si.value = ''; trRecomputeFind(false); $('trWordsFlow').focus(); }
    });
    $('trReplaceInput').addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); trReplace(e.metaKey || e.ctrlKey); } });
    $('trFindPrev').onclick = () => trGotoMatch(trUi.find.cur - 1);
    $('trFindNext').onclick = () => trGotoMatch(trUi.find.cur + 1);
    $('trReplaceBtn').onclick = () => trReplace(false);
    $('trReplaceAllBtn').onclick = () => trReplace(true);
    $('trRestoreBtn').onclick = restoreSelectedTranscriptWords;
    $('trEditWordBtn').onclick = () => { const s = state.trSelection; if (s) trStartLineEdit(trLineOfWord(trUi.focusIdx >= 0 ? trUi.focusIdx : s.startIdx)); };
    if ($('trProgDismiss')) $('trProgDismiss').onclick = () => { $('trProgWrap').hidden = true; $('trProgWrap').classList.remove('error'); };
    if ($('trPopBtn')) $('trPopBtn').onclick = () => setTrFloating(!trFloat.on);
    $('trSettingsBtn').onclick = () => { trUi.settingsOpen = !trUi.settingsOpen; trSyncSettingsRow(); };
    $('trFillersBtn').onclick = () => { trUi.fillersOpen = !trUi.fillersOpen; renderTranscriptPanel(); };
    $('trReplaceToggle').onclick = () => trToggleReplace();
    $('trWordsFlow').addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); trToggleReplace(true); } });
  }
  function trToggleReplace(force) {
    const f = $('trReplaceField'), b = $('trReplaceToggle');
    const open = force === undefined ? f.hidden : !!force;
    f.hidden = !open;
    b.classList.toggle('on', open);
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) setTimeout(() => $('trReplaceInput').focus(), 0);
  }

  function exportSrtFile() {
    refreshCaptionCues();
    if (state.captionCuesCache.length === 0) { toast('No transcript words to export'); return ''; }
    const srt = L.exportSrt(state.captionCuesCache);
    const safeName = exportBaseName();
    triggerDownload(new Blob([srt], { type: 'text/plain;charset=utf-8' }), safeName + '.srt');
    toast('Downloaded ' + safeName + '.srt (' + state.captionCuesCache.length + ' Dutch cues)');
    return srt;
  }

  function exportVttFile() {
    refreshCaptionCues();
    if (state.captionCuesCache.length === 0) { toast('No transcript words to export'); return ''; }
    const vtt = L.exportVtt(state.captionCuesCache);
    const safeName = exportBaseName();
    triggerDownload(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }), safeName + '.vtt');
    toast('Downloaded ' + safeName + '.vtt');
    return vtt;
  }


  // ---------------------------------------------------------------------------
  // v5.1: Dialogue Transcript PDF (no timecodes, cuts removed, speaker turns) — pure JS, offline
  // ---------------------------------------------------------------------------
  const GENERIC_CAM_NAME = /^(cam(era)?|v|angle|video)\s*\d*$/i;
  function micSpeakerLabel(name) {
    const raw = String(name || '').trim();
    const t = raw.replace(/\b(mic(rophone)?|track|input|ch(annel)?)\b\s*\d*/ig, '').replace(/[\s_\-–—:]+$/g, '').replace(/^[\s_\-–—:]+/g, '').replace(/\s+/g, ' ').trim();
    return t || raw;
  }
  /** Resolve a speaker name per transcript word: loudest speaker mic (>= 2 mic stems) -> stereo diarization -> ''. (A word's own .speaker wins in transcriptPdfOptions.) */
  function buildTranscriptSpeakerOf(words) {
    const out = new Array(words.length).fill('');
    const mics = state.tracks.filter(t => !t.hidden && !t.isMainMix && !t.isSilent && state.buffers[t.id] && state.buffers[t.id][0]);
    const sr = state.sampleRate || 48000;
    if (mics.length >= 2) {
      const labels = mics.map(t => micSpeakerLabel(t.name));
      let carry = '';
      words.forEach((w, i) => {
        const a = Math.max(0, Math.floor(w.start * sr)), b = Math.max(a + 1, Math.floor(w.end * sr));
        const e = mics.map(t => {
          const buf = state.buffers[t.id][0], hi = Math.min(buf.length, b); let sum = 0, n = 0;
          const stride = Math.max(1, Math.floor((hi - a) / 400));
          for (let k = a; k < hi; k += stride) { sum += buf[k] * buf[k]; n++; }
          return n ? 10 * Math.log10(sum / n + 1e-12) : -120;
        });
        let bi = 0; for (let k = 1; k < e.length; k++) if (e[k] > e[bi]) bi = k;
        let second = -120; for (let k = 0; k < e.length; k++) if (k !== bi && e[k] > second) second = e[k];
        if (e[bi] > -60 && e[bi] - second >= 3) carry = labels[bi];
        out[i] = carry;
      });
      if (out.some(Boolean)) { const first = out.find(Boolean); for (let i = 0; i < out.length && !out[i]; i++) out[i] = first; return out; }
    }
    const turns = (state.diarization && state.diarization.turns) || [], spks = (state.diarization && state.diarization.speakers) || [];
    if (turns.length) {
      const nameOf = id => {
        const sp = spks.find(x => x.id === id); let nm = sp ? sp.name : '';
        const camId = state.speakerToCam && state.speakerToCam[id], cam = camId && state.cameras.find(c => c.id === camId);
        if (cam && cam.name && !GENERIC_CAM_NAME.test(String(cam.name).trim()) && !/wide/i.test(cam.name)) nm = cam.name;
        return nm || '';
      };
      let last = '';
      words.forEach((w, i) => {
        const mid = (w.start + w.end) / 2;
        const t = turns.find(x => mid >= x.start && mid <= x.end);
        if (t && t.speakerId && t.speakerId !== 'overlap') last = nameOf(t.speakerId);
        out[i] = last;
      });
    }
    return out;
  }
  function transcriptPdfOptions() {
    const words = (state.transcript && state.transcript.words) || [];
    const tk = activeTake();
    const hasCues = Array.isArray(state.customCues) && state.customCues.length > 0;
    const items = words.length ? words : (hasCues ? state.customCues : []);
    const names = items.length ? buildTranscriptSpeakerOf(items) : [];
    const byItem = new Map(items.map((w, i) => [w, names[i]]));
    return { words, cuts: state.cuts, customCues: hasCues ? state.customCues : [], isWordCut: L.isWordCut,
      speakerOf: w => w.speaker || byItem.get(w) || '',
      title: state.title || 'Untitled Episode', subtitle: state.subtitle || '', take: isMultiTake() && tk ? tk.label : '', date: new Date() };
  }
  function exportTranscriptPdf() {
    const has = ((state.transcript && state.transcript.words) || []).length > 0 || (Array.isArray(state.customCues) && state.customCues.length > 0);
    if (!has) { toast('No transcript yet — click Transcribe (or Import an .srt/.vtt/.json) first, then download the PDF'); return null; }
    let res;
    try { res = TP.makeTranscriptPdf(transcriptPdfOptions()); }
    catch (err) { toast('Transcript PDF failed: ' + err.message); return null; }
    if (!res.wordCount) { toast('Every word is cut — nothing left to put in the PDF'); return null; }
    const safeName = exportBaseName();
    triggerDownload(new Blob([res.bytes], { type: 'application/pdf' }), safeName + '-transcript.pdf');
    toast('Downloaded ' + safeName + '-transcript.pdf (' + res.pages + (res.pages === 1 ? ' page' : ' pages') + (res.speakers.length ? ', ' + res.speakers.length + ' speaker' + (res.speakers.length === 1 ? '' : 's') : '') + ')');
    return res;
  }

  // =========================================================================
  // Phase 4: Smart Stereo-Only Auto-Camera Switching (Diarization + Motion Assist)
  // =========================================================================
  function setAutoSwitchTab(tab) {
    const isStereo = tab === 'stereo';
    $('asTabMulti').classList.toggle('on', !isStereo);
    $('asTabStereo').classList.toggle('on', isStereo);
    $('asMultiPane').hidden = isStereo;
    $('asStereoPane').hidden = !isStereo;
  }

  async function computeCameraMotionScores(turns) {
    const scores = {};
    if (state.cameras.length < 2 || !turns || turns.length === 0) return scores;
    const cv = document.createElement('canvas');
    cv.width = 48; cv.height = 27;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    for (const cam of state.cameras) scores[cam.id] = {};
    const sampleTurns = turns.filter(t => t.speakerId && (t.end - t.start) >= 0.8).slice(0, 6);

    for (const turn of sampleTurns) {
      const tA = turn.start + 0.25, tB = Math.min(turn.end - 0.1, tA + 0.5);
      for (const cam of state.cameras) {
        if (tA - cam.offsetSec < 0 || tB - cam.offsetSec > cam.duration) continue;
        await seekVideo(cam.videoEl, tA - cam.offsetSec);
        ctx.drawImage(cam.videoEl, 0, 0, 48, 27);
        const dA = ctx.getImageData(0, 0, 48, 27).data;
        await seekVideo(cam.videoEl, tB - cam.offsetSec);
        ctx.drawImage(cam.videoEl, 0, 0, 48, 27);
        const dB = ctx.getImageData(0, 0, 48, 27).data;
        let diff = 0;
        for (let i = 0; i < dA.length; i += 4) diff += Math.abs(dA[i] - dB[i]);
        scores[cam.id][turn.speakerId] = (scores[cam.id][turn.speakerId] || 0) + diff;
      }
    }
    return scores;
  }

  async function runStereoDiarization() {
    if (state.tracks.length === 0) return null;
    $('diarizeStatus').textContent = 'Analyzing voiceprints across stereo mix…';
    const numSpeakers = Number($('stereoNumSpkSel').value) || 2;
    rebuildMasterCache(true);
    let leftCh, rightCh, sr;
    if (masterCache && masterCache.left && masterCache.right) {
      leftCh = masterCache.left; rightCh = masterCache.right; sr = masterCache.sampleRate;
    } else {
      const m = getMasterMonoForSync();
      leftCh = m.samples; rightCh = m.samples; sr = m.sr;
    }
    const res = L.diarizeStereoAudio(leftCh, rightCh, sr, { numSpeakers, windowSec: 0.25, thresholdDb: -42 });
    state.diarization = res;

    if ($('motionAssistChk').checked && state.cameras.length >= 2) {
      try { await computeCameraMotionScores(res.turns); } catch {}
    }

    res.speakers.forEach((spk, idx) => {
      if (!state.speakerToCam[spk.id] && state.cameras[idx]) state.speakerToCam[spk.id] = state.cameras[idx].id;
    });

    renderStereoSpeakerRows();
    $('diarizeStatus').textContent = 'Detected ' + res.speakers.length + ' speaker(s) in ' + res.turns.length + ' turns' + (res.isNearMono ? ' (near-mono L/R detected — using voiceprint clustering; increase Min Hold or use Multitrack if available)' : '') + ' — listen & map each to a camera.';
    toast('Stereo diarization detected ' + res.speakers.length + ' speaker(s)!');
    return res;
  }

  function playSpeakerSample(spk) {
    stopPlayback();
    const ctx = ensureAudioCtx();
    const master = getMasterMonoForSync();
    const s0 = Math.max(0, Math.floor(spk.sampleStart * master.sr));
    const s1 = Math.min(master.samples.length, Math.floor(spk.sampleEnd * master.sr));
    if (s1 <= s0) return;
    const buf = ctx.createBuffer(1, s1 - s0, master.sr);
    buf.getChannelData(0).set(master.samples.subarray(s0, s1));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
    toast('Playing 2s sample of ' + spk.name);
  }

  function renderStereoSpeakerRows() {
    const rows = $('stereoSpkRows');
    const wideSel = $('stereoWideSel');
    rows.innerHTML = '';
    wideSel.innerHTML = '<option value="">None</option>';
    state.cameras.forEach((c, i) => {
      const opt = document.createElement('option');
      opt.value = c.id; opt.textContent = formatCamLabel(c, i);
      wideSel.appendChild(opt);
    });
    if (state.cameras.length >= 3) wideSel.value = state.cameras[2].id;

    const spks = state.diarization.speakers || [];
    $('stereoApplyRow').hidden = spks.length === 0;
    for (const spk of spks) {
      const item = document.createElement('div');
      item.className = 'mic-map-item';
      const lbl = document.createElement('span');
      lbl.innerHTML = '<strong>' + spk.name + '</strong> <span class="muted">(' + spk.talkPct + '%)</span>';
      const playBtn = document.createElement('button');
      playBtn.className = 'trk-btn';
      playBtn.textContent = '🔊 Listen';
      playBtn.onclick = () => playSpeakerSample(spk);
      const sel = document.createElement('select');
      sel.innerHTML = '<option value="">Unassigned</option>';
      state.cameras.forEach((c, ci) => {
        const opt = document.createElement('option');
        opt.value = c.id; opt.textContent = formatCamLabel(c, ci);
        sel.appendChild(opt);
      });
      sel.value = state.speakerToCam[spk.id] || '';
      sel.onchange = () => { state.speakerToCam[spk.id] = sel.value; };
      item.append(lbl, playBtn, sel);
      rows.appendChild(item);
    }
  }

  function applyStereoCameraCuts() {
    if (state.cameras.length === 0 || !state.diarization.turns.length) return [];
    pushUndo();
    const wideId = $('stereoWideSel').value || null;
    const minHold = Number($('stereoMinHold').value) || 3.5;
    const cuts = L.speakerTurnsToCameraCuts(state.diarization.turns, state.speakerToCam, wideId, state.duration, minHold);
    if (cuts.length === 0) { toast('Assign at least one speaker to a camera first'); return []; }
    state.cameraCuts = cuts;
    renderCamLane();
    updateMulticamMonitors(false);
    toast('Generated ' + cuts.length + ' camera cuts from stereo diarization!');
    return cuts;
  }

  // =========================================================================
  // Phase 4: Reusable Show Presets (localStorage + .podcast-preset.json)
  // =========================================================================
  const PRESETS_KEY = 'podcast_studio_presets_v1';

  function loadAllPresets() {
    let custom = [];
    try {
      const raw = localStorage.getItem(PRESETS_KEY);
      if (raw) custom = JSON.parse(raw);
    } catch {}
    return [...L.BUILTIN_PRESETS, ...(Array.isArray(custom) ? custom : [])];
  }

  function saveCustomPresets(customList) {
    try { localStorage.setItem(PRESETS_KEY, JSON.stringify(customList)); } catch {}
  }

  function buildCurrentPresetObject(name) {
    let logoDataUrl = null;
    if (state.visual.logoImage && state.visual.logoImage.src && state.visual.logoImage.src.startsWith('data:')) {
      logoDataUrl = state.visual.logoImage.src;
    }
    return {
      id: L.uid('preset'),
      builtin: false,
      name: (name || '').trim() || (state.title + ' Preset'),
      mastering: Object.assign({}, state.mastering),
      visual: {
        bgPreset: state.visual.bgPreset, bgFit: state.visual.bgFit,
        logoPos: state.visual.logoPos, logoSize: state.visual.logoSize, logoOpacity: state.visual.logoOpacity,
        showText: state.visual.showText, showWaveform: state.visual.showWaveform,
        resolution: state.visual.resolution, multicamFps: state.visual.multicamFps
      },
      captions: Object.assign({}, state.captions),
      cameraNames: state.cameras.map(c => c.name),
      cameraFit: state.cameras[0] ? state.cameras[0].fit : 'cover',
      micToCam: Object.assign({}, state.micToCam),
      speakerToCam: Object.assign({}, state.speakerToCam),
      logoDataUrl
    };
  }

  function saveCurrentAsPreset(name) {
    const preset = buildCurrentPresetObject(name);
    const custom = loadAllPresets().filter(p => !p.builtin && p.name !== preset.name);
    custom.push(preset);
    saveCustomPresets(custom);
    state.activePresetName = preset.name;
    renderPresetsUI();
    toast('Saved Show Preset "' + preset.name + '"');
    return preset;
  }

  function applyPreset(preset) {
    if (!preset) return;
    state.activePresetName = preset.name;
    state.mastering = Object.assign({}, state.mastering, preset.mastering || {});
    state.visual = Object.assign({}, state.visual, preset.visual || {});
    state.captions = Object.assign({}, state.captions, preset.captions || {});
    if (preset.cameraNames && preset.cameraNames.length) {
      state.cameras.forEach((c, i) => {
        if (preset.cameraNames[i]) c.name = preset.cameraNames[i];
        if (preset.cameraFit) c.fit = preset.cameraFit;
      });
    }
    if (preset.logoDataUrl) {
      const img = new Image();
      img.onload = () => {
        state.visual.logoImage = img;
        $('logoClearBtn').hidden = false;
        if (state.step === 'export') renderExportPreview();
      };
      img.src = preset.logoDataUrl;
    }
    syncMasteringControls();
    syncVisualControls();
    syncCaptionControls();
    rebuildMasterCache(true);
    if (state.cameras.length > 0) { renderCameraImportCards(); renderMultiviewTiles(); renderCamLane(); }
    if (state.step === 'export') { updateExportSummary(); renderExportPreview(); }
    toast('Applied Show Preset "' + preset.name + '"');
  }

  function renderPresetsUI() {
    const all = loadAllPresets();
    const list = $('presetsList');
    const sel = $('exportPresetSel');
    if (sel) {
      sel.innerHTML = '<option value="">⭐ Apply Show Preset…</option>';
      for (const p of all) {
        const opt = document.createElement('option');
        opt.value = p.id; opt.textContent = p.name;
        sel.appendChild(opt);
      }
    }
    if (!list) return;
    list.innerHTML = '';
    for (const p of all) {
      const row = document.createElement('div');
      row.className = 'preset-item';
      const meta = document.createElement('div');
      meta.className = 'preset-item-meta';
      meta.innerHTML = '<div class="preset-item-name">' + p.name + (p.builtin ? ' <span class="pill">Built-in</span>' : '') + '</div>' +
        '<div class="preset-item-sub">' + (p.visual?.resolution || 1080) + 'p · ' + (p.mastering?.masterMode || 'limiter') + ' (' + (p.mastering?.truePeakCeilingDb ?? -1.0) + ' dBTP) · Captions: ' + (p.captions?.style || 'studio') + '</div>';
      const applyBtn = document.createElement('button');
      applyBtn.className = 'primary';
      applyBtn.textContent = 'Apply';
      applyBtn.onclick = () => { applyPreset(p); $('presetsModal').hidden = true; };
      row.append(meta, applyBtn);
      if (!p.builtin) {
        const delBtn = document.createElement('button');
        delBtn.className = 'danger';
        delBtn.textContent = '✕';
        delBtn.onclick = () => {
          const remaining = loadAllPresets().filter(x => !x.builtin && x.id !== p.id);
          saveCustomPresets(remaining);
          renderPresetsUI();
          toast('Deleted preset "' + p.name + '"');
        };
        row.appendChild(delBtn);
      }
      list.appendChild(row);
    }
  }

  // =========================================================================
  // v3.1: Smart Load, Whole-Folder Drag-and-Drop & DaVinci Resolve Export
  // =========================================================================
  function loadImageFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Invalid image: ' + file.name));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('Could not read image: ' + file.name));
      reader.readAsDataURL(file);
    });
  }

  function applySmartLoadedText(text, filename) {
    const parsed = L.detectAndParseJsonOrTextFile(text, filename);
    if (parsed.kind === 'project') {
      parsed.done = openProject(parsed.project, filename).catch(err => { console.error(err); toast('Project load failed: ' + err.message); });
      return parsed;
    }
    if (parsed.kind === 'preset') {
      const p = parsed.preset;
      const custom = loadAllPresets().filter(x => !x.builtin && x.name !== p.name);
      custom.push(p);
      saveCustomPresets(custom);
      applyPreset(p);
      renderPresetsUI();
      toast("Show Preset '" + p.name + "' loaded & applied!");
      return parsed;
    }
    if (parsed.kind === 'transcript') {
      pushUndo();
      state.transcript = parsed.transcript;
      state.trSelection = null;
      refreshCaptionCues();
      $('transcriptPanel').hidden = false;
      renderTranscriptPanel();
      toast('Imported ' + state.transcript.words.length + ' transcript words from ' + (filename || 'file'));
      return parsed;
    }
    return parsed;
  }

  function readDirectoryEntryRecursive(entry, prefix) {
    return new Promise(resolve => {
      if (!entry) return resolve([]);
      if (entry.isFile) {
        entry.file(f => {
          try { Object.defineProperty(f, 'relativePath', { value: (prefix || '') + f.name }); } catch {}
          resolve([f]);
        }, () => resolve([]));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const allEntries = [];
        const readBatch = () => {
          reader.readEntries(entries => {
            if (!entries || entries.length === 0) {
              Promise.all(allEntries.map(ent => readDirectoryEntryRecursive(ent, (prefix || '') + entry.name + '/')))
                .then(nested => resolve(nested.flat()));
            } else {
              allEntries.push(...entries);
              readBatch();
            }
          }, () => resolve([]));
        };
        readBatch();
      } else {
        resolve([]);
      }
    });
  }

  async function extractFilesFromDataTransfer(dt) {
    if (!dt) return [];
    const items = dt.items ? Array.from(dt.items) : [];
    const entries = items.map(it => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
    if (entries.length > 0 && entries.some(e => e.isDirectory)) {
      const nested = await Promise.all(entries.map(e => readDirectoryEntryRecursive(e, '')));
      return nested.flat();
    }
    return Array.from(dt.files || []);
  }


  // =========================================================================
  // v4.4: Multi-take shoots — take detection, per-take workspace, continuous cameras
  // =========================================================================
  function fileRel(f) { return T.relPathOf(f); }
  function fileSource(f) {
    return { size: f.size, read: async (o, l) => new Uint8Array(await f.slice(o, Math.min(f.size, o + l)).arrayBuffer()) };
  }
  function isMultiTake() { return state.takes.length > 1; }
  function activeTake() { return state.takes.find(t => t.id === state.activeTakeId) || null; }
  function exportBaseName() {
    const base = (state.title || 'Podcast').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Podcast';
    const t = activeTake();
    return isMultiTake() && t ? base + ' - ' + t.label : base;
  }

  async function probeShootFiles(cls, rawFiles) {
    const metaByDir = {};
    for (const f of rawFiles) {
      if (/^meta\.xml$/i.test(f.name)) {
        try { const m = T.parseRodeMetaXml(await f.text()); if (m) metaByDir[fileRel(f).replace(/[^/]*$/, '').replace(/\/$/, '')] = m; } catch {}
      }
    }
    const descs = [];
    let n = 0;
    const total = cls.audio.length + (cls.allCameras || []).length;
    for (const f of cls.audio) {
      n++;
      if (n % 8 === 0) setImportBusy(true, 'Reading recording info… (' + n + '/' + total + ')');
      const path = fileRel(f);
      const d = { file: f, path, name: f.name, size: f.size, lastModified: f.lastModified, kind: 'audio' };
      if (/\.(wav|wave|bwf)$/i.test(f.name)) {
        try {
          const info = T.parseWavInfo(await f.slice(0, 65536).arrayBuffer(), f.size);
          if (info) { d.durationSec = info.durationSec; d.sampleRate = info.sampleRate; d.channels = info.channels; d.bext = info.bext; }
        } catch {}
      }
      const timing = T.resolveAudioTiming(d, { rodeMeta: metaByDir[path.replace(/[^/]*$/, '').replace(/\/$/, '')] });
      d.startMs = timing.startMs; d.startSource = timing.startSource;
      if (d.durationSec == null && timing.durationSec != null) d.durationSec = timing.durationSec;
      descs.push(d);
    }
    for (const f of (cls.allCameras || [])) {
      n++;
      setImportBusy(true, 'Reading camera info… ' + f.name);
      const d = { file: f, path: fileRel(f), name: f.name, size: f.size, lastModified: f.lastModified, kind: 'video' };
      if (/\.(mp4|mov|m4v)$/i.test(f.name)) {
        try {
          const probe = await T.probeMp4(fileSource(f));
          d.probe = probe; d.durationSec = probe.durationSec;
          if (probe.video) { d.width = probe.video.width; d.height = probe.video.height; d.fps = probe.video.fps; d.codec = probe.video.codec; }
          if (probe.creationMs > 9.5e11) { d.startMs = probe.creationMs; d.startSource = 'mvhd'; }
        } catch (e) { console.warn('Camera probe failed for ' + f.name, e); }
      }
      if (d.startMs == null && d.durationSec && f.lastModified) { d.startMs = f.lastModified - Math.round(d.durationSec * 1000); d.startSource = 'file-time'; }
      descs.push(d);
    }
    for (const f of (cls.mxfVideos || [])) {
      const d = { file: f, path: fileRel(f), name: f.name, size: f.size, lastModified: f.lastModified, kind: 'video', playable: false };
      if (MX) {
        try { setImportBusy(true, 'Reading camera original… ' + f.name); const p = await MX.probeMxf(fileSource(f)); d.mxfProbe = p; d.durationSec = p.durationSec; } catch (e) { console.warn('MXF header not readable for ' + f.name, e); }
      }
      descs.push(d);
    }
    return descs;
  }

  async function tryMultiTakeImport(rawFiles, cls) {
    setImportBusy(true, 'Reading recording info…');
    let descs;
    try { descs = await probeShootFiles(cls, rawFiles); }
    catch (err) { console.warn('Shoot probe failed, using classic import', err); setImportBusy(false); return false; }
    const shoot = T.analyzeShoot(descs, { mode: state.shootMode });
    state.lastShoot = { cls, rawFiles, descs };
    if (!shoot.multi) { setImportBusy(false); return false; }
    await importMultiTakeShoot(shoot, cls);
    return true;
  }

  async function regroupTakes(mode) {
    if (!state.lastShoot) return;
    state.shootMode = mode;
    const { cls, descs } = state.lastShoot;
    for (const d of descs) { d.path = fileRel(d.file); }
    const shoot = T.analyzeShoot(descs, { mode });
    if (!shoot.multi) {
      // One take: classic single-session import (everything on one timeline, as before v4.4)
      state.takes = []; state.activeTakeId = null; state.shoot = null;
      renderTakesUi();
      await handleFiles(cls.audio);
      if (cls.allCameras && cls.allCameras.length) { clearAllCameras(); await handleCameraFiles(cls.cameras); }
      toast('Loaded as one take (' + cls.audio.length + ' audio files)');
      return;
    }
    await importMultiTakeShoot(shoot, cls);
  }

  async function importMultiTakeShoot(shoot, cls) {
    stopPlayback();
    clearAllCameras();
    state.takes = shoot.takes.map(t => ({
      id: t.id, index: t.index, label: t.label, sourceLabel: t.sourceLabel, by: t.by,
      startMs: t.startMs, endMs: t.endMs, durationSec: t.durationSec, startSource: t.startSource,
      files: t.files, mainMix: t.mainMix, cams: t.cams, notes: t.notes || [],
      camSync: {}, saved: null, removedSlots: []
    }));
    state.shoot = { cameras: shoot.cameras, warnings: shoot.warnings, notes: shoot.notes, clockConsistent: shoot.clockConsistent, mode: shoot.mode };
    state.activeTakeId = null;
    const allPaths = state.takes.flatMap(t => t.files.map(f => f.path));
    const firstSeg = allPaths.length && allPaths.every(p => p.includes('/') && p.split('/')[0] === allPaths[0].split('/')[0]) ? allPaths[0].split('/')[0] : '';
    if (firstSeg && state.title === 'Untitled Episode') {
      state.title = firstSeg; $('titleInput').value = firstSeg; $('exportTitleInput').value = firstSeg;
    }
    let activeId = state.takes[0].id;
    let note = '';
    try {
      const projFile = cls && cls.project;
      let proj = pendingTakesProject; pendingTakesProject = null;
      if (!proj && projFile) proj = L.deserializeProject(await projFile.text());
      if (proj) {
        if (proj.takes) activeId = restoreTakesFromProject(proj) || activeId;
        else note = ' (ignored an old single-take project file — it was saved before takes existed)';
      }
      // v6.2: a single-take project (.json loaded first) goes onto the take whose audio files it was made from
      if (!proj && pendingProjectSettings && !pendingProjectSettings.takes) {
        const sp = pendingProjectSettings;
        const names = new Set((sp.tracks || []).filter(t => !t.isExtra && t.sourceFile).map(t => V.normKey(t.sourceFile)));
        let best = null, bestN = 0;
        for (const t of state.takes) { const n = t.files.filter(d => names.has(V.normKey(d.name))).length; if (n > bestN) { bestN = n; best = t; } }
        if (best) { best.saved = sp; activeId = best.id; note = ' — project applied to ' + best.label; }
        pendingProjectSettings = null;
      }
    } catch (err) { console.warn('Project in folder skipped', err); }
    await activateTake(activeId, { force: true, skipCapture: true, quiet: true });
    const camTxt = state.shoot.cameras.length ? ' · ' + state.shoot.cameras.length + ' camera' + (state.shoot.cameras.length === 1 ? '' : 's') : '';
    toast('Found ' + state.takes.length + ' takes' + camTxt + ' — opened ' + activeTake().label + '. Switch takes in the Takes bar.' + note);
    if (state.cameras.length > 0) $('syncAllBtnStep1').classList.add('primary');
    try { $('takesPanel').scrollIntoView({ block: 'start', behavior: 'auto' }); } catch {}
  }

  function clipFileOf(clip) { return (clip.segments && clip.segments[0] ? clip.segments[0] : clip); }

  async function loadTakeCameras(take) {
    const want = take.cams.filter(c => !take.removedSlots.includes(c.slot)).slice(0, 5);
    const keyOf = w => clipFileOf(w.clip).path;
    const same = want.length === state.cameras.length && want.every((w, i) => state.cameras[i] && state.cameras[i].takeKey === keyOf(w));
    if (same) return;
    clearAllCameras();
    for (const w of want) {
      const d = clipFileOf(w.clip);
      setImportBusy(true, 'Loading ' + d.name + '…');
      const label = 'Cam ' + w.slot + ' — ' + d.name.replace(/\.[^.]+$/, '').slice(0, 18);
      const sc = d.audioSidecar || null;
      const cam = await addCameraFromBlob(d.file, d.name, { id: 'cam_' + w.slot, slot: w.slot, name: label, takeKey: keyOf(w), shared: w.shared, probe: d.probe || null, sidecar: sc ? sc.file : null, sidecarProbe: sc ? sc.mxfProbe || null : null });
      if (cam && w.clip.segments && w.clip.segments.length > 1) cam.chainNote = 'Part 1 of ' + w.clip.segments.length + ' (4 GB camera split)';
    }
  }

  function captureTakeState(take) {
    if (!take || state.tracks.length === 0) return;
    try { take.saved = L.deserializeProject(L.serializeProject(state)); } catch (err) { console.warn('capture failed', err); }
    for (const cam of state.cameras) {
      const prev = take.camSync[cam.id];
      if (prev && Math.abs(prev.offsetSec - cam.offsetSec) < 0.0005 && prev.syncMethod === (cam.syncMethod || prev.syncMethod)) continue;
      take.camSync[cam.id] = { offsetSec: Number(cam.offsetSec) || 0, syncConfidence: cam.syncConfidence || null, syncMethod: cam.syncMethod || null, from: null };
    }
  }

  function applyTakeCamSync(take) {
    for (const cam of state.cameras) {
      const rec = take.camSync[cam.id];
      const w = take.cams.find(c => c.slot === Number(String(cam.id).replace('cam_', '')));
      if (rec) {
        cam.offsetSec = rec.offsetSec;
        cam.syncConfidence = rec.syncConfidence;
        cam.syncMethod = rec.syncMethod;
        cam.inheritedFrom = rec.from || null;
      } else if (w && w.camTimeEstSec != null) {
        cam.offsetSec = -w.camTimeEstSec; cam.syncConfidence = 'Estimate'; cam.syncMethod = 'estimate';
      } else if (w && !w.shared) {
        cam.offsetSec = 0; cam.syncConfidence = null; cam.syncMethod = null;
      }
    }
  }

  async function activateTake(id, opts) {
    opts = opts || {};
    const take = state.takes.find(t => t.id === id);
    if (!take) return;
    if (state.activeTakeId === id && !opts.force) return;
    if (takeSwitching) return;
    if (camSyncBusy) { toast('Camera sync is still running — switch takes when it has finished.'); return; }
    takeSwitching = true;
    document.body.classList.add('takes-loading');
    stopPlayback();
    try {
      const prev = activeTake();
      if (prev && !opts.skipCapture) captureTakeState(prev);
      setImportBusy(true, 'Loading ' + take.label + '…');
      toast('Loading ' + take.label + '…');
      await loadTakeCameras(take);
      if (take.saved) {
        const s = JSON.parse(JSON.stringify(take.saved));
        // Episode-wide settings always follow the current session; edits/sync/captions are per take
        s.title = state.title; s.subtitle = state.subtitle; s.visual = Object.assign({}, state.visual); s.mastering = Object.assign({}, state.mastering);
        if (state.speakerPhotos.length) s.speakerPhotos = JSON.parse(JSON.stringify(state.speakerPhotos)); // speaker pictures are episode-wide
        pendingProjectSettings = s;
      } else {
        pendingProjectSettings = null;
        state.cameraCuts = state.cameras[0] ? [{ id: L.uid('cc'), start: 0, camId: state.cameras[0].id }] : [];
        state.micToCam = {};
        state.transcript = { language: 'nl', words: [] };
        state.trSelection = null; state.customCues = null; state.selectedCueIdx = -1; state.captionCuesCache = [];
        state.diarization = { speakers: [], turns: [] };
        state.photoCuts = []; state.mediaInserts = []; state.selectedInsertId = null;
      }
      await handleFiles(take.files.map(d => d.file), { take });
      if (!take.saved && state.speakerPhotos.length > 1 && state.photoAuto !== false) regeneratePhotoCuts(true);
      state.activeTakeId = id;
      applyTakeCamSync(take);
      if (state.cameras.length > 0) { state.exportMode = 'multicam'; }
      refreshAfterTakeSwitch();
      if (!opts.quiet) toast(take.label + ' ready · ' + L.fmtTime(take.durationSec) + ' · ' + state.cameras.length + ' camera(s) · only this take plays');
    } catch (err) {
      console.error(err);
      toast('Could not open ' + take.label + ': ' + err.message);
    } finally {
      takeSwitching = false;
      document.body.classList.remove('takes-loading');
      setImportBusy(false);
      renderTakesUi();
    }
  }

  function refreshAfterTakeSwitch() {
    state.viewAllRange = null;
    updateMulticamVisibility();
    renderCameraImportCards();
    refreshAutoSwitchMicMap();
    renderTranscriptPanel();
    if (isStudioStep()) {
      renderTimeline();
      if (state.cameras.length > 0) { renderMultiviewTiles(); renderCamLane(); renderVideoTracks(); updateMulticamMonitors(true); }
    } else if (state.cameras.length > 0) {
      updateMulticamMonitors(true);
    }
    updateTimeDisplay();
    updateUndoButtons();
  }

  function takeSyncStatus(take) {
    const shared = take.cams.filter(c => !take.removedSlots.includes(c.slot));
    if (shared.length === 0) return { key: 'none', text: 'no cameras' };
    const recs = take.id === state.activeTakeId
      ? state.cameras.map(c => ({ syncMethod: c.syncMethod }))
      : shared.map(c => take.camSync['cam_' + c.slot] || {});
    const own = recs.filter(r => r.syncMethod === 'audio' || r.syncMethod === 'manual' || r.syncMethod === 'visual' || r.syncMethod === 'visual-spike').length;
    const inh = recs.filter(r => r.syncMethod === 'inherited').length;
    if (own === recs.length) return { key: 'synced', text: 'cameras synced' };
    if (own + inh === recs.length && inh > 0) return { key: 'inherited', text: 'sync carried over — verify' };
    return { key: 'unsynced', text: 'cameras not synced yet' };
  }

  function renderTakesUi() {
    const multi = isMultiTake();
    const panel = $('takesPanel'), bar = $('takeBar');
    if (panel) panel.hidden = !multi && !(state.lastShoot && state.shootMode !== 'auto');
    if (bar) bar.hidden = !multi;
    if (!multi) { if (panel && state.lastShoot && state.shootMode === 'single') { $('takesGrid').innerHTML = ''; $('takesTitle').textContent = 'Loaded as one take'; $('takesSub').textContent = 'Everything is on a single timeline. Choose Auto to split into takes again.'; $('takeModeSel').value = state.shootMode; } return; }
    const cams = state.shoot ? state.shoot.cameras.length : 0;
    const sharedCams = state.shoot ? state.shoot.cameras.filter(c => c.mode === 'session').length : 0;
    $('takesTitle').textContent = state.takes.length + ' takes found';
    $('takesSub').textContent = (sharedCams ? sharedCams + ' camera' + (sharedCams === 1 ? '' : 's') + ' rolled continuously through the recording and are shared by every take — each take gets its own synced slice. ' : (cams ? cams + ' camera angle' + (cams === 1 ? '' : 's') + ' matched to the takes. ' : '')) +
      'Only one take is open (and plays) at a time; each take keeps its own cuts, captions and camera sync.';
    $('takeModeSel').value = state.shootMode;
    const grid = $('takesGrid');
    grid.innerHTML = '';
    for (const t of state.takes) {
      const st = takeSyncStatus(t);
      const card = document.createElement('div');
      card.className = 'take-card' + (t.id === state.activeTakeId ? ' active' : '');
      card.dataset.takeId = t.id;
      const when = t.startMs ? new Date(t.startMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
      const head = document.createElement('div'); head.className = 'take-card-head';
      const nm = document.createElement('strong'); nm.textContent = t.label;
      const open = document.createElement('button');
      open.className = t.id === state.activeTakeId ? 'trk-btn' : 'trk-btn primary';
      open.textContent = t.id === state.activeTakeId ? '● Open' : 'Open';
      open.disabled = t.id === state.activeTakeId;
      open.onclick = () => activateTake(t.id);
      head.append(nm, open);
      const meta = document.createElement('div'); meta.className = 'take-card-meta muted';
      meta.textContent = L.fmtTime(t.durationSec) + (when ? ' · started ' + when : '') + (t.sourceLabel ? ' · ' + t.sourceLabel : '');
      const chips = document.createElement('div'); chips.className = 'take-chips';
      const mk = (txt, cls) => { const s = document.createElement('span'); s.className = 'pill' + (cls ? ' ' + cls : ''); s.textContent = txt; return s; };
      chips.append(mk(t.cams.length + ' cam' + (t.cams.length === 1 ? '' : 's')), mk(t.files.length + ' audio file' + (t.files.length === 1 ? '' : 's')),
        mk(st.text, st.key === 'synced' ? 'ok' : (st.key === 'unsynced' ? 'warn' : 'vis')));
      const det = document.createElement('details'); det.className = 'take-files';
      const sm = document.createElement('summary'); sm.textContent = 'Files in this take';
      const ul = document.createElement('div'); ul.className = 'take-file-list muted';
      ul.textContent = t.files.map(f => f.name).join(' · ') + (t.cams.length ? '  ||  ' + t.cams.map(c => 'Cam ' + c.slot + ': ' + clipFileOf(c.clip).name + (c.shared ? ' (shared)' : '')).join(' · ') : '');
      det.append(sm, ul);
      card.append(head, meta, chips, det);
      grid.appendChild(card);
    }
    const warn = $('takesWarn');
    warn.innerHTML = '';
    const lines = [].concat((state.shoot && state.shoot.warnings) || [], (state.shoot && state.shoot.notes) || []);
    for (const w of lines.slice(0, 8)) { const d = document.createElement('div'); d.className = 'summary-note'; d.textContent = w; warn.appendChild(d); }
    // Edit-step Takes bar
    const pills = $('takeBarPills');
    pills.innerHTML = '';
    for (const t of state.takes) {
      const st = takeSyncStatus(t);
      const b = document.createElement('button');
      b.className = 'take-pill' + (t.id === state.activeTakeId ? ' on' : '');
      b.dataset.takeId = t.id;
      b.title = t.label + ' · ' + L.fmtTime(t.durationSec) + (t.sourceLabel ? ' · ' + t.sourceLabel : '') + ' · ' + st.text;
      b.innerHTML = '<span class="tp-dot ' + st.key + '"></span>';
      const sp = document.createElement('span'); sp.textContent = t.label + ' · ' + L.fmtTime(t.durationSec);
      b.appendChild(sp);
      b.onclick = () => activateTake(t.id);
      pills.appendChild(b);
    }
    const at = activeTake();
    $('takeBarInfo').textContent = at ? ('Playing ' + at.label + ' only · ' + state.cameras.length + ' cam' + (state.cameras.length === 1 ? '' : 's')) : '';
  }

  // ---- Save / Load: per-take edits ride along in the same .podcast.json ----
  function buildTakesProjectObject() {
    const at = activeTake();
    if (at) captureTakeState(at);
    return {
      activeTakeId: state.activeTakeId, shootMode: state.shootMode,
      items: state.takes.map(t => ({
        id: t.id, label: t.label, sourceLabel: t.sourceLabel || '', startMs: t.startMs, durationSec: t.durationSec, startSource: t.startSource,
        fileCount: t.files.length, camSync: t.camSync, removedSlots: t.removedSlots, saved: t.saved
      }))
    };
  }
  function restoreTakesFromProject(proj) {
    const items = (proj.takes && proj.takes.items) || [];
    let activeId = null;
    state.takes.forEach((t, i) => {
      const it = items.find(x => x.startMs != null && t.startMs != null && Math.abs(x.startMs - t.startMs) < 1500) || items.find(x => x.id === t.id && x.sourceLabel === (t.sourceLabel || '')) || (items.length === state.takes.length ? items[i] : null);
      if (!it) return;
      t.saved = it.saved || null; t.camSync = it.camSync || {}; t.removedSlots = it.removedSlots || [];
      if (proj.takes.activeTakeId === it.id) activeId = t.id;
    });
    if (proj.title && state.title === 'Untitled Episode') { state.title = proj.title; $('titleInput').value = proj.title; $('exportTitleInput').value = proj.title; }
    if (proj.visual) state.visual = Object.assign({}, state.visual, proj.visual);
    if (proj.mastering) state.mastering = Object.assign({}, state.mastering, proj.mastering);
    if (Array.isArray(proj.speakerPhotos) && proj.speakerPhotos.length) state.speakerPhotos = JSON.parse(JSON.stringify(proj.speakerPhotos));
    return activeId;
  }

  // ---- Windowed camera audio (works on 20–40 GB camera files and for any take) ----
  async function decodeAacToMono(adts) {
    const ctx = ensureAudioCtx();
    const ab = await ctx.decodeAudioData(adts.buffer.slice(adts.byteOffset, adts.byteOffset + adts.byteLength));
    const n = ab.length, ch = ab.numberOfChannels;
    const out = new Float32Array(n);
    for (let c = 0; c < ch; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / ch; }
    return { samples: out, sampleRate: ab.sampleRate };
  }
  async function ensureCamMp4(cam) {
    if (cam.mp4 !== undefined) return cam.mp4;
    cam.mp4 = null;
    if (!cam.blob || !/\.(mp4|mov|m4v)$/i.test(cam.filename || '')) return null;
    try {
      const src = fileSource(cam.blob);
      cam.mp4 = { src, probe: cam.probe || await T.probeMp4(src) };
    } catch (err) { console.warn('MP4 probe failed', err); }
    return cam.mp4;
  }
  async function pickCamAudioTrack(cam, m) {
    const dur = m.probe.durationSec;
    let best = -1, bestDb = -62;
    for (const a of m.probe.audio.slice(0, 8)) {
      for (const frac of [0.25, 0.5, 0.75]) {
        try {
          const t0 = Math.max(0, Math.min(dur - 10, dur * frac));
          const w = await T.readMp4AudioWindow(m.src, m.probe, a.trackIndex, t0, t0 + 10, { decodeAac: decodeAacToMono });
          const r = L.computeRmsAndPeakDb(w.samples);
          if (r.rmsDb > bestDb) { bestDb = r.rmsDb; best = a.trackIndex; }
        } catch (err) { console.warn('audio probe failed', err); break; }
      }
    }
    cam.audioTrackIndex = best;
  }
  async function ensureCamMxf(cam) {
    if (cam.mxf !== undefined) return cam.mxf;
    cam.mxf = null;
    if (!cam.sidecar || !MX) return null;
    try {
      const src = fileSource(cam.sidecar);
      cam.mxf = { src, probe: cam.sidecarProbe || await MX.probeMxf(src) };
    } catch (err) { console.warn('MXF sidecar probe failed', err); }
    return cam.mxf;
  }
  async function mxfHasSound(mx) {
    const dur = mx.probe.durationSec;
    for (const frac of [0.3, 0.55, 0.8]) {
      try {
        const t0 = Math.max(0, Math.min(dur - 6, dur * frac));
        const w = await MX.readMxfAudioWindow(mx.src, mx.probe, t0, t0 + 6);
        if (w.samples.length && L.computeRmsAndPeakDb(w.samples).rmsDb > -62) return true;
      } catch (err) { console.warn('MXF audio probe failed', err); return false; }
    }
    return false;
  }
  /**
   * Where this camera's sync audio comes from: its own MP4/MOV track when it carries sound,
   * otherwise the same-stem .MXF camera original sitting next to it (v4.5 sidecar).
   * Returns { kind, duration, read(t0, t1) -> { samples, sampleRate, startSec } } or null.
   */
  async function getCamAudio(cam) {
    if (cam._audio !== undefined) return cam._audio;
    cam._audio = null;
    const m = await ensureCamMp4(cam);
    if (m && m.probe.audio.length > 0) {
      if (cam.audioTrackIndex == null) await pickCamAudioTrack(cam, m);
      if (cam.audioTrackIndex >= 0) cam._audio = { kind: 'mp4', duration: m.probe.durationSec, read: (a, b) => T.readMp4AudioWindow(m.src, m.probe, cam.audioTrackIndex, a, b, { decodeAac: decodeAacToMono }) };
    }
    if (!cam._audio && cam.sidecar) {
      const mx = await ensureCamMxf(cam);
      if (mx && mx.probe.durationSec > 1 && await mxfHasSound(mx)) {
        cam._audio = { kind: 'mxf', duration: Math.min(mx.probe.durationSec, cam.duration || 1e9), read: (a, b) => MX.readMxfAudioWindow(mx.src, mx.probe, a, b) };
        cam.audioFrom = 'MXF original';
        cam.hasAudio = true;
      }
    }
    return cam._audio;
  }
  async function readCamWindow(cam, t0, t1) {
    const a = await getCamAudio(cam);
    return a ? await a.read(t0, t1) : null;
  }
  function needsWindowedAudio(cam) {
    return !!(cam && cam.blob && (cam.shared || cam.sidecar || cam.blob.size > 1.2e9) && /\.(mp4|mov|m4v)$/i.test(cam.filename || ''));
  }
  async function fineWindowSync(cam, master, priorOffset, marginSec) {
    const c = -priorOffset;
    const refLen = Math.min(90, master.samples.length / master.sr);
    const w0 = Math.max(0, c - marginSec);
    const w1 = Math.min(cam.duration || 1e9, c + refLen + marginSec + 0.5);
    if (w1 - w0 < 6) return null;
    const win = await readCamWindow(cam, w0, w1);
    if (!win || win.samples.length < win.sampleRate * 4) return null;
    const sil = L.isAudioSilent(win.samples, -65);
    if (sil.silent) return { silent: true, label: 'No Audio', offsetSec: 0, confidence: 0 };
    const r = L.syncAudioOffset(master.samples, master.sr, win.samples, win.sampleRate, { maxLagSec: 2 * marginSec + 10, maxCamSec: refLen + 2 * marginSec + 1 });
    if (r.silent) return r;
    return Object.assign({}, r, { offsetSec: Math.round((r.offsetSec - win.startSec) * 1000) / 1000 });
  }
  async function coarseCamSearch(cam, master, a, quiet) {
    const rate = 20, winSec = 120, dur = a.duration;
    if (!cam.coarseEnv) {
      const env = new Float32Array(Math.ceil(dur * rate) + rate);
      let done = 0;
      for (let t = 0; t < dur; t += winSec) {
        if (!quiet) toast('Scanning ' + cam.name + ' audio… ' + Math.round(100 * t / dur) + '%');
        const w = await readCamWindow(cam, t, Math.min(dur, t + winSec));
        if (!w || !w.samples.length) continue;
        const e = L.computeAudioEnvelope(w.samples, w.sampleRate, rate);
        const idx0 = Math.max(0, Math.round(w.startSec * rate));
        env.set(e.subarray(0, Math.max(0, Math.min(e.length, env.length - idx0))), idx0);
        done++;
      }
      if (!done) return null;
      cam.coarseEnv = env;
    }
    const refLen = Math.min(120, master.samples.length / master.sr);
    const mEnv = L.computeAudioEnvelope(master.samples.subarray(0, Math.round(refLen * master.sr)), master.sr, rate);
    return L.computeEnvelopeOffset(mEnv, cam.coarseEnv, rate, { maxLagSec: dur + 5, minOverlapSec: Math.min(30, refLen * 0.5) });
  }
  function priorOffsetForCam(cam) {
    if (cam.syncMethod && cam.syncMethod !== 'none' && (cam.syncMethod === 'audio' || cam.syncMethod === 'manual' || cam.syncMethod === 'inherited' || cam.syncMethod === 'estimate')) return { offsetSec: cam.offsetSec, margin: 20 };
    // v4.5: another camera of the same shoot is already synced -> start the search around it (cameras are started within a minute of each other)
    const others = state.cameras.filter(c => c !== cam && c.shared === cam.shared && (c.syncMethod === 'audio' || c.syncMethod === 'manual' || c.syncMethod === 'inherited') && (c.syncConfidence === 'High' || c.syncConfidence === 'Medium' || c.syncMethod !== 'audio'));
    if (others.length) { const offs = others.map(c => c.offsetSec).sort((x, y) => x - y); return { offsetSec: offs[offs.length >> 1], margin: 45 }; }
    return null;
  }
  /** Syncs one camera against the OPEN take by reading only small windows of the camera's audio (its own track or the MXF sidecar). */
  async function syncCameraWindowed(cam, opts) {
    opts = opts || {};
    const a = await getCamAudio(cam);
    if (!a || state.tracks.length === 0) return null;
    const master = getMasterMonoForSync();
    let res = null;
    const prior = priorOffsetForCam(cam);
    if (prior != null) res = await fineWindowSync(cam, master, prior.offsetSec, prior.margin);
    if (res && res.silent) return res;
    if (!res || res.label === 'Low') {
      const coarse = await coarseCamSearch(cam, master, a, opts.quiet);
      if (coarse) {
        const fine = await fineWindowSync(cam, master, coarse.offsetSec, 6);
        res = fine && !fine.silent && fine.label !== 'Low' ? fine : (fine && !fine.silent ? Object.assign({}, fine, { label: coarse.label === 'High' ? 'Medium' : 'Low' }) : Object.assign({}, coarse, { label: 'Low' }));
      }
    }
    if (!res || res.silent) return res;
    cam.offsetSec = res.offsetSec;
    cam.syncConfidence = res.label;
    cam.syncMethod = 'audio';
    cam.inheritedFrom = null;
    return Object.assign({ method: 'audio', source: a.kind }, res);
  }

  /** After a camera is synced in one take, carry the same continuous-camera offset into every other take via the recorder clock. */
  function propagateCamSyncToTakes() {
    const at = activeTake();
    if (!at || !isMultiTake()) return 0;
    let n = 0;
    for (const cam of state.cameras) {
      if (!cam.shared) continue;
      if (!(cam.syncMethod === 'audio' || cam.syncMethod === 'manual' || cam.syncMethod === 'visual' || cam.syncMethod === 'visual-spike')) continue;
      const map = T.propagateOffset(state.takes, at.id, cam.offsetSec);
      for (const [tid, off] of Object.entries(map)) {
        const t = state.takes.find(x => x.id === tid);
        const rec = t.camSync[cam.id];
        if (rec && rec.syncMethod !== 'inherited' && rec.syncMethod !== 'estimate') continue;
        t.camSync[cam.id] = { offsetSec: off, syncConfidence: 'Inherited', syncMethod: 'inherited', from: at.label };
        n++;
      }
    }
    if (n) renderTakesUi();
    return n;
  }

  async function handleEpisodeBatch(rawFiles, bopts) {
    bopts = bopts || {};
    const files = Array.from(rawFiles || []);
    if (files.length === 0) return null;
    poolAdd(files);

    if (files.length === 1 && /\.(json|srt|vtt)$/i.test(files[0].name)) {
      try {
        const parsed = applySmartLoadedText(await files[0].text(), files[0].name);
        if (parsed && parsed.done) await parsed.done;
      } catch (err) {
        toast('Load failed: ' + err.message);
      }
      return null;
    }
    // v6.2 Order B: a project is waiting for its media — any dropped / picked folder relinks it
    if (!bopts.relink && (pendingProject || pendingTakesProject) && files.some(f => !/\.json$/i.test(f.name))) {
      await relinkFromFiles(files);
      return null;
    }

    const cls = L.classifyEpisodeFiles(files);
    sidecarPool = (cls.mxfVideos || []).slice();
    // v4.4: unsorted multi-take shoots (several recordings / folders) -> Takes workflow
    if (cls.audio.length >= 2 && state.shootMode !== 'single' && !(cls.audio.length <= 2 && cls.skippedStereoAudio.length > 0)) {
      try { if (await tryMultiTakeImport(files, cls)) return cls; } catch (err) { console.error(err); setImportBusy(false); toast('Take detection failed (' + err.message + ') — using classic import'); }
    }
    const summary = [];
    let presetHasLogo = false;

    if (cls.audio.length > 0) {
      await handleFiles(cls.audio);
      const isPoly = state.tracks.length > 2;
      summary.push(isPoly ? (state.tracks.length + '-track Audio') : (cls.audio.length + ' Audio'));
      if (cls.skippedStereoAudio.length > 0) {
        summary.push('(skipped StereoOnly mix)');
      }
    }

    if (cls.cameras.length > 0) {
      await handleCameraFiles(cls.cameras);
      summary.push(cls.cameras.length + ' Camera' + (cls.cameras.length === 1 ? '' : 's'));
    }

    if (cls.project && !bopts.relink) {
      try {
        const proj = L.deserializeProject(await cls.project.text());
        if (state.tracks.length > 0) { applyLoadedProject(proj); await hydrateProjectMedia(proj); }
        else pendingProjectSettings = proj;
        summary.push('Project');
      } catch (err) { toast('Project skipped: ' + err.message); }
    }
    if (cls.preset) {
      try {
        const p = L.deserializePreset(await cls.preset.text());
        const custom = loadAllPresets().filter(x => !x.builtin && x.name !== p.name);
        custom.push(p);
        saveCustomPresets(custom);
        presetHasLogo = !!p.logoDataUrl;
        applyPreset(p);
        renderPresetsUI();
        summary.push("Show Preset '" + p.name + "'");
      } catch (err) { toast('Preset skipped: ' + err.message); }
    }

    if (cls.transcript) {
      try {
        state.transcript = L.parseTranscriptText(await cls.transcript.text());
        state.trSelection = null;
        if (!cls.project || !Array.isArray(state.customCues) || state.customCues.length === 0) refreshCaptionCues();
        $('transcriptPanel').hidden = false;
        renderTranscriptPanel();
        summary.push('Dutch Transcript (' + state.transcript.words.length + ' words)');
      } catch (err) { toast('Transcript skipped: ' + err.message); }
    }

    if (cls.logoImage && !presetHasLogo) {
      try {
        state.visual.logoImage = await loadImageFileAsDataUrl(cls.logoImage);
        $('logoClearBtn').hidden = false;
        summary.push('Logo');
      } catch {}
    }
    if (cls.bgImage) {
      try {
        state.visual.bgImage = await loadImageFileAsDataUrl(cls.bgImage);
        $('bgClearBtn').hidden = false;
        summary.push('Background');
      } catch {}
    }

    if (summary.length > 0) {
      toast('Episode folder loaded: ' + summary.join(' · '));
      if (cls.audio.length > 0 && cls.cameras.length > 0) {
        $('syncAllBtnStep1').classList.add('primary');
      }
      if (state.step === 'export') renderExportPreview();
    } else {
      toast('No supported podcast media found in dropped files.');
    }
    return cls;
  }

  /** v4.6: captions travel inside .otio/.fcpxml as MARKERS only — so also hand over the real subtitles as .srt (opt-out checkbox). */
  function resolveCaptionPackage() { refreshCaptionCues(); return L.buildResolveCaptionPackage(Object.assign({}, state, { customCues: state.customCues })); }
  // v6.2.6: the .srt is timed on the EXPORTED Resolve timeline (same cuts, take trim, fps) starting at 01:00:00:00, so
  // "Insert Selected Subtitles to Timeline Using Timecode" lands every caption on its frame (Resolve ignores markers).
  function resolveSrtCompanion(safeName, opts) {
    refreshCaptionCues();
    const want = $('resolveSrtChk') ? $('resolveSrtChk').checked : true;
    const pkg = L.exportResolveSrt(Object.assign({}, state, { customCues: state.customCues }), opts || {});
    if (pkg.cueCount === 0) return '';
    if (!want) return '';
    const name = safeName + ' - Resolve subtitles.srt';
    setTimeout(() => triggerDownload(new Blob([pkg.srt], { type: 'text/plain;charset=utf-8' }), name), 350);
    if (window.__podcastStudio && window.__podcastStudio.lastResolveExport) window.__podcastStudio.lastResolveExport.srt = { name, cues: pkg.cueCount, startTc: pkg.startTc };
    return ' + ' + name + ' (' + pkg.cueCount + ' captions from ' + pkg.startTc + ')';
  }
  /** v6.2.6: every graded camera as a 33³ .cube named after its file — Media Pool ▸ 3D LUT in Resolve grades every cut/angle. */
  function resolveLutCompanion(safeName, chkId) {
    const want = $(chkId || 'resolveLutChk') ? $(chkId || 'resolveLutChk').checked : true;
    if (!want || !G) return '';
    const files = [];
    state.cameras.forEach((cam, idx) => {
      if (cam.hidden || !cam.grade || G.gradeIsNeutral(cam.grade)) return;
      const pid = camProfileId(cam);
      const N = 33;
      const lut = G.buildLut3D(G.compileGrade(cam.grade, pid, 'file'), N);
      const stem = String(cam.filename || ('Cam ' + (idx + 1))).replace(/\.[^.]+$/, '').replace(/[\/:*?"<>|]+/g, '_');
      const name = stem + ' - Cam ' + (idx + 1) + ' grade.cube';
      const text = G.toCube(lut, N, stem + ' - Cam ' + (idx + 1) + ' Podcast Studio grade (' + ((G.PROFILES[pid] || {}).short || pid) + ' to Rec.709)');
      files.push({ name, text, camId: cam.id });
    });
    files.forEach((f, i) => setTimeout(() => triggerDownload(new Blob([f.text], { type: 'text/plain' }), f.name), 700 + i * 350));
    if (window.__podcastStudio && window.__podcastStudio.lastResolveExport) window.__podcastStudio.lastResolveExport.luts = files.map(f => ({ name: f.name, camId: f.camId, bytes: f.text.length }));
    return files.length ? ' + ' + files.length + ' camera grade LUT' + (files.length > 1 ? 's' : '') + ' (.cube)' : '';
  }
  function resolveExportOpts(mediaPaths) {
    const fpsSel = $('resolveFpsSel') ? $('resolveFpsSel').value : 'auto';
    return { includeCameraStack: $('resolveStackChk') ? $('resolveStackChk').checked : true, mediaPaths, cuts: renderCuts(), fps: fpsSel || 'auto' };
  }
  function updateResolveCaptionNote() {
    const el = $('resolveCaptionNote'); if (!el) return;
    const pkg = resolveCaptionPackage();
    if (pkg.cueCount === 0) { el.innerHTML = '<strong>Captions:</strong> none yet — run <strong>Transcribe</strong> in the editor (Transcript panel) and they will be included.'; return; }
    let rateTxt = '';
    if (state.cameras.some(c => (c.originalBlob || c.blob) && c.srcTcProbed !== (c.originalBlob || c.blob).size) && !updateResolveCaptionNote.busy) {
      updateResolveCaptionNote.busy = true;   // read each camera's header once (frame rate + timecode), then refresh the note
      Promise.all(state.cameras.map(c => probeCameraSourceMeta(c))).catch(() => {}).then(() => { updateResolveCaptionNote.busy = false; updateResolveCaptionNote(); });
    }
    try { const r = L.resolveTimelineRate(state, { fps: $('resolveFpsSel') ? $('resolveFpsSel').value : 'auto' }); rateTxt = (Math.round(r.num / r.den * 1000) / 1000) + ' fps'; } catch (e) { /* ignore */ }
    el.innerHTML = (rateTxt ? '<strong>Resolve timeline: ' + rateTxt + '</strong> (set your Resolve project to this before importing). ' : '')
      + '<strong>Captions (' + pkg.cueCount + ' cues):</strong> Resolve does not import captions from .otio/.fcpxml (markers are ignored), so they come as a separate <code>.srt</code> timed on this exact timeline from <strong>01:00:00:00</strong>: Media Pool ▸ right-click ▸ <em>Import Subtitle…</em>, then right-click the subtitle clip ▸ <strong>Insert Selected Subtitles to Timeline Using Timecode</strong>.';
  }

  // v6.2.5: DaVinci Resolve relink. Resolve conforms clips to media by name AND by the file's embedded timecode, so before
  // writing .otio/.fcpxml we read each camera's start timecode + frame rate straight from the local file header
  // (MP4/MOV tmcd track, MXF timecode component; a few hundred KB, never the media) and, when the Local Helper runs,
  // ask it where the originals live on this Mac so the files carry absolute file:// paths.
  function blobReadSrc(blob) {
    return { size: blob.size, read: async (o, n) => new Uint8Array(await blob.slice(o, Math.min(blob.size, o + n)).arrayBuffer()) };
  }
  async function probeCameraSourceMeta(cam) {
    const blob = cam.originalBlob || cam.blob;
    if (!blob || !blob.size) return;
    if (cam.srcTcProbed === blob.size) return;
    const name = String(blob.name || cam.filename || '').toLowerCase();
    let info = null;
    try {
      if (/\.mxf$/.test(name) && window.PodcastMxf && window.PodcastMxf.probeMxfTimecode) info = await window.PodcastMxf.probeMxfTimecode(blobReadSrc(blob));
      else info = await L.probeMp4SourceInfo(blobReadSrc(blob));
    } catch (e) { console.warn('timecode probe failed for', cam.filename, e); }
    if (info) {
      cam.srcTc = info.timecode ? { frames: info.timecode.frames, num: info.timecode.num, den: info.timecode.den, base: info.timecode.base, drop: !!info.timecode.drop, text: info.timecode.text } : undefined;
      if (info.video) cam.srcRate = { num: info.video.num, den: info.video.den };
    }
    cam.srcTcProbed = blob.size;
  }
  async function prepareResolveExport() {
    for (const cam of state.cameras) await probeCameraSourceMeta(cam);
    const mediaPaths = {};
    const caps = (state.helper && state.helper.connected && state.helper.info && state.helper.info.capabilities) || {};
    if (caps.locate_media) {
      const files = [];
      const keyFor = {}, relFor = {};
      for (const cam of state.cameras) {
        const blob = cam.originalBlob || cam.blob;
        const size = Number(cam.size || (blob && blob.size)) || 0;
        const name = (blob && blob.name) || cam.filename;
        if (/^cam_\d{1,3}$/.test(cam.id) && size > 0 && name) { files.push({ key: cam.id, name, size }); keyFor[cam.id] = cam.id; relFor[cam.id] = cam.relativePath || ''; }
      }
      let a = 0;
      for (const t of state.tracks) {
        if (t.hidden || t.muted || !t.sourceFile || !(Number(t.sourceSize) > 0) || files.some(f => f.name === t.sourceFile && f.size === Number(t.sourceSize))) continue;
        const key = 'aud_' + (++a);
        files.push({ key, name: t.sourceFile, size: Number(t.sourceSize) });
        keyFor[key] = 'audio:' + t.sourceFile;
        relFor[key] = t.relativePath || '';
      }
      if (files.length) {
        try {
          const lr = await fetch(state.helper.url + '/api/locate-media', { method: 'POST', headers: helperHeaders(true), body: JSON.stringify({ files }) });
          const lj = await lr.json();
          // same name + size can exist in several take folders: only trust a hit whose tail matches the imported folder path
          const relOk = (k, pth) => { const rel = relFor[k]; return !rel || pth.endsWith('/' + rel) || !rel.includes('/'); };
          if (lr.ok && lj && lj.ok && lj.found) for (const [k, pth] of Object.entries(lj.found)) if (keyFor[k] && typeof pth === 'string' && relOk(k, pth)) mediaPaths[keyFor[k]] = pth;
        } catch (e) { console.warn('locate-media for Resolve export failed', e); }
      }
    }
    if (window.__podcastStudio) window.__podcastStudio.lastResolveExport = {
      cams: state.cameras.map(c => ({ id: c.id, filename: c.filename, tc: c.srcTc ? c.srcTc.text : '', rate: c.srcRate ? c.srcRate.num + '/' + c.srcRate.den : '', path: !!mediaPaths[c.id] })),
      audioPaths: Object.keys(mediaPaths).filter(k => k.startsWith('audio:')).length
    };
    return { mediaPaths };
  }
  async function exportResolveOtioFile() {
    if (state.duration <= 0) { toast('Load audio first before exporting a Resolve timeline'); return ''; }
    const { mediaPaths } = await prepareResolveExport();
    const o = resolveExportOpts(mediaPaths);
    const otio = L.exportResolveOtio(state, o);
    const safeName = exportBaseName();
    noteResolveExport(o, safeName + '.otio');
    triggerDownload(new Blob([otio], { type: 'application/json;charset=utf-8' }), safeName + '.otio');
    toast('Downloaded ' + safeName + '.otio for DaVinci Resolve (File > Import > Timeline…)' + resolveSrtCompanion(safeName, o) + resolveLutCompanion(safeName));
    return otio;
  }

  function exportSplitMicWavs() {
    const active = state.tracks.filter(t => !t.hidden && !t.muted && state.buffers[t.id]);
    if (active.length === 0) { toast('No active audio tracks to export'); return 0; }
    const safePrefix = (state.title || 'Podcast').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Podcast';
    active.forEach(trk => {
      const chs = state.buffers[trk.id];
      const left = chs[0], right = chs[1] || chs[0];
      const wavBuf = L.encodeWav(left, right, state.sampleRate || 48000, 16);
      const safeTrk = (trk.name || trk.id).replace(/[\\/:*?"<>|]+/g, '_');
      triggerDownload(new Blob([wavBuf], { type: 'audio/wav' }), safePrefix + ' - ' + safeTrk + '.wav');
    });
    toast('Downloaded ' + active.length + ' split mic WAV file(s) for DaVinci Resolve!');
    return active.length;
  }

  async function exportResolveFcpxmlFile() {
    if (state.duration <= 0) { toast('Load audio first before exporting a Resolve timeline'); return ''; }
    const { mediaPaths } = await prepareResolveExport();
    const o = resolveExportOpts(mediaPaths);
    o.multicam = ($('resolveMulticamChk') ? $('resolveMulticamChk').checked : true) && state.cameras.some(c => !c.hidden);
    const xml = L.exportResolveFcpxml(state, o);
    const safeName = exportBaseName();
    const name = safeName + (o.multicam ? ' (Multicam)' : '') + '.fcpxml';
    noteResolveExport(o, name);
    triggerDownload(new Blob([xml], { type: 'application/xml;charset=utf-8' }), name);
    toast('Downloaded ' + name + ' for DaVinci Resolve!' + resolveSrtCompanion(safeName, o) + resolveLutCompanion(safeName));
    return xml;
  }

  // =========================================================================
  // v6.3: Transcript exports (Export tab) + Adobe Premiere Pro export (FCP7 XML / xmeml v5)
  // =========================================================================
  function transcriptExportWords() {
    const words = (state.transcript && state.transcript.words) || [];
    return { words, names: trSpeakerNames(words) };
  }
  function transcriptExportOpts(names, over) {
    return Object.assign({
      names, cuts: renderCuts(), duration: state.duration, title: state.title || '',
      speakers: $('trExpSpeakersChk') ? $('trExpSpeakersChk').checked : true,
      timestamps: $('trExpTimesChk') ? $('trExpTimesChk').checked : true,
      language: (state.transcript && state.transcript.language) || ''
    }, over || {});
  }
  function exportTranscriptTxtFile(plain) {
    const { words, names } = transcriptExportWords();
    if (!words.length) { toast('No transcript yet — run Transcribe in the editor first'); return ''; }
    const txt = L.exportTranscriptText(words, transcriptExportOpts(names, plain ? { speakers: false, timestamps: false } : {}));
    if (!txt) { toast('Every transcript word is cut — nothing to export'); return ''; }
    const name = exportBaseName() + (plain ? ' - transcript (plain).txt' : ' - transcript.txt');
    triggerDownload(new Blob([txt], { type: 'text/plain;charset=utf-8' }), name);
    if (window.__podcastStudio) window.__podcastStudio.lastTranscriptExport = { name, kind: plain ? 'plain' : 'txt', chars: txt.length };
    toast('Downloaded ' + name);
    return txt;
  }
  function exportTranscriptJsonFile() {
    const { words, names } = transcriptExportWords();
    if (!words.length) { toast('No transcript yet — run Transcribe in the editor first'); return ''; }
    const js = L.exportTranscriptJson(words, transcriptExportOpts(names, { version: 'v6.3' }));
    const name = exportBaseName() + ' - transcript.json';
    triggerDownload(new Blob([js], { type: 'application/json;charset=utf-8' }), name);
    if (window.__podcastStudio) window.__podcastStudio.lastTranscriptExport = { name, kind: 'json', chars: js.length };
    toast('Downloaded ' + name + ' (word timings on the edited episode)');
    return js;
  }
  async function exportPremiereXmlFile() {
    if (state.duration <= 0) { toast('Load audio first before exporting a Premiere sequence'); return ''; }
    refreshCaptionCues();
    const { mediaPaths } = await prepareResolveExport();
    const report = {};
    const o = {
      includeCameraStack: $('premiereStackChk') ? $('premiereStackChk').checked : true,
      mediaPaths, cuts: renderCuts(), fps: $('premiereFpsSel') ? ($('premiereFpsSel').value || 'auto') : 'auto', report
    };
    const st = Object.assign({}, state, { customCues: state.customCues });
    const xml = L.exportPremiereXml(st, o);
    const safeName = exportBaseName();
    const name = safeName + ' - Premiere.xml';
    triggerDownload(new Blob([xml], { type: 'application/xml;charset=utf-8' }), name);
    let extra = '';
    const info = { file: name, bytes: xml.length, report, srt: null, luts: [] };
    const srtPkg = L.exportPremiereSrt(st, o);
    if (srtPkg.cueCount && (!$('premiereSrtChk') || $('premiereSrtChk').checked)) {
      const sname = safeName + ' - Premiere captions.srt';
      setTimeout(() => triggerDownload(new Blob([srtPkg.srt], { type: 'text/plain;charset=utf-8' }), sname), 350);
      info.srt = { name: sname, cues: srtPkg.cueCount };
      extra += ' + ' + sname + ' (' + srtPkg.cueCount + ' captions from 00:00:00:00)';
    }
    const ps = window.__podcastStudio;
    if (ps) ps.lastResolveExport = Object.assign({}, ps.lastResolveExport || {}, { luts: [] });
    extra += resolveLutCompanion(safeName, 'premiereLutChk');
    if (ps) { info.luts = (ps.lastResolveExport && ps.lastResolveExport.luts) || []; ps.lastPremiereExport = info; }
    toast('Downloaded ' + name + ' for Adobe Premiere Pro (File ▸ Import…)' + extra);
    return xml;
  }
  function noteResolveExport(o, fileName) {
    const P = L.buildResolvePlan(state, Object.assign({}, o, { includeCameraStack: false }));
    const ps = window.__podcastStudio;
    if (ps) ps.lastResolveExport = Object.assign({}, ps.lastResolveExport || {}, { file: fileName, multicam: !!o.multicam,
      rate: P.rate.num + '/' + P.rate.den, mixedRates: P.mixedRates, frames: P.totalFrames, srt: null, luts: [] });
    if (P.mixedRates.length) toast('Note: ' + P.mixedRates.length + ' camera(s) have a different frame rate than the ' + (Math.round(P.fps * 1000) / 1000) + ' fps timeline — Resolve will conform them.');
  }


  // =========================================================================
  // v4.0: Pro NLE Multi-Layer Timeline (Workspace Modes, Video Tracks V1-V5,
  //       Extra Audio Tracks, Split Clip, C1 Caption Track & .ass Export)
  // =========================================================================
  function setWorkspaceMode(mode) {
    state.workspaceMode = mode;
    if (mode === 'grade') setStep('grade');
    else if (mode === 'audio') setStep('sync');
    else if (mode === 'multicam') setStep('cut');
    else if (isStudioStep()) renderTimeline();
  }

  function renderVideoTracks() {
    const wrap = $('videoTracksContainer');
    if (!wrap) return;
    afterCamOffsetChange();
    if (state.cameras.length === 0 || state.duration <= 0) {
      wrap.hidden = true;
      wrap.innerHTML = '';
      return;
    }
    wrap.hidden = false;
    wrap.innerHTML = '';

    state.cameras.forEach((cam, idx) => {
      const row = document.createElement('div');
      row.className = 'vtrack-row' + (cam.hidden ? ' hidden-track' : '');

      const head = document.createElement('div');
      head.className = 'vtrack-head';
      const titleRow = document.createElement('div');
      titleRow.className = 'trk-title-row';
      titleRow.innerHTML = '<span class="trk-dot" style="background:' + cam.color + '"></span><strong>V' + (idx + 1) + '</strong> <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + cam.name + '</span>';
      if (cam.needsProxy) {
        const wb = document.createElement('button'); wb.className = 'vt-badge warn'; wb.textContent = cam.proxyBusy ? '⏳' : '⚠ Codec';
        wb.title = 'No picture: ' + codecHintFor(cam) + ' is not playable in the browser — click to convert a preview with the Mac Helper';
        wb.onclick = e => { e.stopPropagation(); convertCamPreviewViaHelper(cam); };
        titleRow.appendChild(wb);
      }
      const lt = linkedTrackOf(cam);
      if (lt) { const lb = document.createElement('span'); lb.className = 'vt-badge link'; lb.textContent = '🔗 ' + lt.name; lb.title = 'Linked to audio track "' + lt.name + '"' + (lt.isExtra ? ' — moves with this video' : ' — used for Auto-Switch'); titleRow.appendChild(lb); }

      const ctrls = document.createElement('div');
      ctrls.className = 'trk-ctrls';
      const eyeBtn = document.createElement('button');
      eyeBtn.className = 'trk-btn' + (cam.hidden ? '' : ' on');
      eyeBtn.innerHTML = cam.hidden ? "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M3 3l18 18M10.6 5.7A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-3 3.7M6.6 6.9A15 15 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 5.1-1.6\"/><path d=\"M9.9 9.9a3 3 0 0 0 4.2 4.2\"/></svg>" : "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/></svg>";
      eyeBtn.title = cam.hidden ? 'Show video track' : 'Hide video track';
      eyeBtn.onclick = () => { pushUndo(); cam.hidden = !cam.hidden; renderVideoTracks(); updateMulticamMonitors(false); };

      const nudL = document.createElement('button');
      nudL.className = 'trk-btn';
      nudL.textContent = '-1f';
      nudL.title = 'Nudge -1 frame (-40 ms)';
      nudL.onclick = () => nudgeCameraOffset(cam, -0.04);

      const nudR = document.createElement('button');
      nudR.className = 'trk-btn';
      nudR.textContent = '+1f';
      nudR.title = 'Nudge +1 frame (+40 ms)';
      nudR.onclick = () => nudgeCameraOffset(cam, 0.04);

      const syncBtn = document.createElement('button');
      syncBtn.className = 'trk-btn';
      syncBtn.innerHTML = "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M20 11a8 8 0 0 0-14.3-4.3L4 8.5\"/><path d=\"M4 4v4.5h4.5\"/><path d=\"M4 13a8 8 0 0 0 14.3 4.3L20 15.5\"/><path d=\"M20 20v-4.5h-4.5\"/></svg>";
      syncBtn.title = 'Smart Re-Sync (Audio Sync if available, else Visual Sync)';
      syncBtn.onclick = async () => {
        try { await syncSingleCameraSmart(cam); }
        catch (err) { toast('Re-sync failed: ' + err.message); }
      };

      const visBtn = document.createElement('button');
      visBtn.className = 'trk-btn';
      visBtn.innerHTML = "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/></svg><span>Sync</span>";
      visBtn.title = 'Visual Sync (works even with no original camera audio)';
      visBtn.onclick = async () => {
        try { await visualSyncCamera(cam); }
        catch (err) { toast('Visual Sync failed: ' + err.message); }
      };

      const matchBtn = document.createElement('button');
      matchBtn.className = 'trk-btn';
      matchBtn.innerHTML = "<svg class=\"ico\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><circle cx=\"12\" cy=\"12\" r=\"7.5\"/><circle cx=\"12\" cy=\"12\" r=\"2.5\"/><path d=\"M12 2v3M12 19v3M2 12h3M19 12h3\"/></svg>";
      matchBtn.title = 'Match Playhead: lock a camera frame to the audio playhead';
      matchBtn.onclick = () => openMatchPlayheadModal(cam);

      const rmBtn = document.createElement('button');
      rmBtn.className = 'trk-btn danger';
      rmBtn.textContent = '×';
      rmBtn.title = 'Remove video track';
      rmBtn.onclick = () => removeCamera(cam.id);

      const vChip = document.createElement('button');
      vChip.className = 'mv-offset-chip' + (cam.syncConfidence && cam.syncConfidence !== 'Unsynced' ? ' synced' : '');
      vChip.textContent = (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + 's';
      vChip.title = 'Click to nudge sync offset or open Match Playhead';
      vChip.onclick = e => { e.stopPropagation(); state.selectedCamId = cam.id; renderInspector(); openCamNudgePopover(cam, vChip); };
      ctrls.append(eyeBtn, vChip, rmBtn);
      head.append(titleRow, ctrls);

      const lane = document.createElement('div');
      lane.className = 'vtrack-lane';
      lane.style.width = getTimelinePixelWidth() + 'px';
      const tIn = Number(cam.trimIn) || 0, tOut = Number(cam.trimOut) || 0;
      const visStart = cam.offsetSec + tIn;
      const visDur = Math.max(0.2, (cam.duration || state.duration) - tIn - tOut);

      const bar = document.createElement('div');
      bar.className = 'vclip-bar' + (state.selectedClip && state.selectedClip.id === cam.id ? ' selected' : '');
      bar.style.left = viewPct(visStart) + '%';
      bar.style.width = ((visDur / viewSpan()) * 100) + '%';
      bar.style.borderColor = cam.color;
      bar.style.background = cam.color + '33';
      bar.title = cam.name + ' (offset ' + (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + 's) — drag horizontally to slide into sync, edges to trim, orange dots to fade';

      if (state.showSyncWave && cam.scratchAudio && cam.scratchAudio.length > 0) {
        const wc = document.createElement('canvas');
        wc.className = 'vclip-wave';
        wc.width = 400; wc.height = 44;
        const wctx = wc.getContext('2d');
        const peaks = L.computeWaveformPeaks([cam.scratchAudio], 400);
        wctx.fillStyle = '#ffffff';
        for (let x = 0; x < 400; x++) {
          const h = Math.max(1, peaks[x] * 40);
          wctx.fillRect(x, (44 - h) / 2, 1, h);
        }
        bar.appendChild(wc);
      }

      const lbl = document.createElement('span');
      lbl.className = 'vclip-label';
      const updateVLabel = () => {
        const curVisStart = (Number(cam.offsetSec) || 0) + (Number(cam.trimIn) || 0);
        lbl.textContent = cam.name + ' (' + (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + 's)';
        if (curVisStart < 0 && visDur > 0.05) {
          const padPct = Math.min(80, (-curVisStart / visDur) * 100);
          lbl.style.marginLeft = 'calc(' + padPct.toFixed(3) + '% + 6px)';
        } else {
          lbl.style.marginLeft = '0px';
        }
      };
      updateVLabel();
      bar.appendChild(lbl);

      if ((cam.fadeIn || 0) > 0.01) {
        const sh = document.createElement('div');
        sh.className = 'clip-fade-shade-l';
        sh.style.width = Math.min(50, ((cam.fadeIn / visDur) * 100)) + '%';
        bar.appendChild(sh);
      }
      if ((cam.fadeOut || 0) > 0.01) {
        const sh = document.createElement('div');
        sh.className = 'clip-fade-shade-r';
        sh.style.width = Math.min(50, ((cam.fadeOut / visDur) * 100)) + '%';
        bar.appendChild(sh);
      }

      bar.onpointerdown = e => {
        if (e.target !== bar && !(e.target.classList && (e.target.classList.contains('vclip-label') || e.target.classList.contains('vclip-wave')))) return;
        e.stopPropagation();
        state.selectedClip = { kind: 'video', id: cam.id };
        state.selectedCamId = cam.id;
        const startX = e.clientX, laneW = Math.max(100, lane.getBoundingClientRect().width), dragSpan = viewSpan();
        const origOff = cam.offsetSec;
        viewFreeze = getTimelineView();
        pushUndo();
        const pxPerSec = laneW / Math.max(0.001, dragSpan);
        // v6.2 magnetic 00:00 — within 16 px (≥ 0.04 s, ≤ 3 s) of the start the clip locks to 0.00 s; hold Alt to slide freely
        const snapWin = L.clamp(16 / pxPerSec, 0.04, 3);
        const onMove = ev => {
          const dt = ((ev.clientX - startX) / laneW) * dragSpan;
          let off = Math.round((origOff + dt) * 1000) / 1000;
          let snapped = false;
          if (!ev.altKey && Math.abs(off + tIn) <= snapWin) { off = -tIn; snapped = true; }
          cam.offsetSec = Object.is(off, -0) ? 0 : off;
          cam.syncConfidence = 'Manual';
          bar.style.left = viewPct(cam.offsetSec + tIn) + '%';
          bar.classList.toggle('snapped', snapped);
          showSnapGuide(snapped);
          updateVLabel();
          updateMulticamMonitors(true);
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          viewFreeze = null;
          bar.classList.remove('snapped');
          if (Math.abs(cam.offsetSec + tIn) < 0.0005) flashSnapGuide(); else showSnapGuide(false);
          afterCamOffsetChange();
          if (cam.syncMethod !== 'manual' && Math.abs(cam.offsetSec - origOff) > 0.0005) { cam.syncMethod = 'manual'; propagateCamSyncToTakes(); }
          renderCameraImportCards();
          renderMultiviewTiles();
          if (state.viewAll) renderTimeline();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };

      const mkVHandle = (cls, mode) => {
        const h = document.createElement('div');
        h.className = cls;
        h.onpointerdown = e => {
          e.stopPropagation();
          const startX = e.clientX, laneW = Math.max(100, lane.getBoundingClientRect().width), dragSpan = viewSpan();
          const oIn = cam.trimIn || 0, oOut = cam.trimOut || 0, oFi = cam.fadeIn || 0, oFo = cam.fadeOut || 0;
          pushUndo();
          const onMove = ev => {
            const dt = ((ev.clientX - startX) / laneW) * dragSpan;
            if (mode === 'trimL') cam.trimIn = Math.round(L.clamp(oIn + dt, 0, Math.max(0, cam.duration - oOut - 0.3)) * 100) / 100;
            else if (mode === 'trimR') cam.trimOut = Math.round(L.clamp(oOut - dt, 0, Math.max(0, cam.duration - oIn - 0.3)) * 100) / 100;
            else if (mode === 'fadeIn') cam.fadeIn = Math.round(L.clamp(oFi + dt, 0, visDur * 0.5) * 100) / 100;
            else if (mode === 'fadeOut') cam.fadeOut = Math.round(L.clamp(oFo - dt, 0, visDur * 0.5) * 100) / 100;
            renderVideoTracks();
            updateMulticamMonitors(false);
          };
          const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        };
        return h;
      };
      bar.append(mkVHandle('clip-trim-l', 'trimL'), mkVHandle('clip-trim-r', 'trimR'), mkVHandle('clip-fade-l', 'fadeIn'), mkVHandle('clip-fade-r', 'fadeOut'));

      lane.appendChild(bar);
      row.append(head, lane);
      wrap.appendChild(row);
    });
  }

  function ensureEditableCues() {
    if (!Array.isArray(state.customCues) || state.customCues.length === 0) {
      state.customCues = (state.captionCuesCache || []).map(c => Object.assign({ style: state.captions.style || 'studio', pos: 'bottom', fontSize: 44, anim: 'none' }, c));
    }
    return state.customCues;
  }

  function syncCaptionInspector() {
    const cues = state.captionCuesCache || [];
    const sel = (state.selectedCueIdx >= 0 && state.selectedCueIdx < cues.length) ? cues[state.selectedCueIdx] : null;
    $('c1DelCueBtn').disabled = !sel;
    const txtInp = $('c1CueTextInp');
    if (txtInp) {
      txtInp.disabled = !sel;
      txtInp.value = sel ? sel.text : '';
      txtInp.title = sel ? (L.fmtTime(sel.start, true) + ' → ' + L.fmtTime(sel.end, true) + ' — ' + sel.text) : '';
    }
    if (sel) {
      $('c1CuePosSel').value = sel.pos || 'bottom';
      $('c1CueAnimSel').value = sel.anim || 'none';
      $('c1CueSizeInp').value = sel.fontSize || 44;
    }
  }

  function startInlineCaptionEdit(pill, idx) {
    if (pill.querySelector('.c1-inline-input')) return;
    const editable = ensureEditableCues();
    const cue = editable[idx];
    if (!cue) return;
    state.selectedCueIdx = idx;
    syncCaptionInspector();

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'c1-inline-input';
    inp.value = cue.text;
    inp.setAttribute('aria-label', 'Edit caption cue text');
    pill.textContent = '';
    pill.style.overflow = 'visible';
    pill.style.zIndex = '10';
    pill.appendChild(inp);
    inp.focus();
    inp.select();

    let finished = false;
    const commit = save => {
      if (finished) return;
      finished = true;
      const nextVal = inp.value.trim();
      if (save && nextVal && nextVal !== cue.text) {
        pushUndo();
        cue.text = nextVal;
        state.captionCuesCache = editable;
        syncTranscriptFromCue(cue);          // v6.3: timeline caption -> transcript
      }
      renderCaptionLane();
      updateMulticamMonitors(false);
    };
    inp.onpointerdown = ev => ev.stopPropagation();
    inp.onclick = ev => ev.stopPropagation();
    inp.onkeydown = ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
    };
    inp.onblur = () => commit(true);
  }

  // =========================================================================
  // v5.0 Grading (grade.js): profile detection, one-click Auto-Match, per-camera grade, live render (WebGL + Canvas2D fallback), .cube export
  // =========================================================================
  const gradeStats = { gl: 0, canvas: 0 };
  const glRenderers = new Map();
  const gradeScratch = new Map();
  function getGlRenderer(W, H) {
    if (window.__psForceCanvasGrade) return null;
    const k = W + 'x' + H;
    let r = glRenderers.get(k);
    if (r && r.lost) { try { r.dispose(); } catch {} glRenderers.delete(k); r = undefined; }
    if (r === undefined) {
      r = G.createGlRenderer(W, H) || null;
      glRenderers.set(k, r);
      if (glRenderers.size > 4) { const fk = glRenderers.keys().next().value; const fr = glRenderers.get(fk); if (fk !== k) { if (fr) fr.dispose(); glRenderers.delete(fk); } }
    }
    return r;
  }
  function camProfileId(cam) { return G.resolveProfile((cam.grade && cam.grade.profile) || 'auto', cam.detected); }
  /** Compiled preview grade of a camera, or null when it is a pure pass-through (or in "Before" view). */
  function camGradeInfo(cam) {
    if (cam.gradeBypass) return null;
    const grade = cam.grade || G.defaultGrade(), pid = camProfileId(cam), key = G.gradeKey(grade, pid);
    let gi = cam._gi;
    if (!gi || gi.key !== key) {
      const compiled = G.compileGrade(grade, pid, 'preview');
      gi = cam._gi = { key, compiled, identity: compiled.identity, tex: compiled.identity ? null : G.curvesToTexture(compiled), profileId: pid };
    }
    return gi.identity ? null : gi;
  }
  /** Draws the camera frame (graded) into ctx. Returns false when no grade applies so the caller draws the plain video. */
  function drawGradedVideo(ctx, cam, W, H) {
    const gi = camGradeInfo(cam);
    if (!gi) return false;
    const v = cam.videoEl;
    if (!(v && v.videoWidth > 0)) return false;
    const gl = getGlRenderer(W, H);
    if (gl && gl.render({ src: v, srcW: v.videoWidth, srcH: v.videoHeight, fit: cam.fit === 'fit' ? 'fit' : 'cover', gradeKey: gi.key, curves: gi.tex, sat: gi.compiled.satFactor, vib: gi.compiled.vibrance })) {
      ctx.drawImage(gl.canvas, 0, 0, W, H); gradeStats.gl++; return true;
    }
    const k = W + 'x' + H;
    let sc = gradeScratch.get(k);
    if (!sc) { const c = document.createElement('canvas'); c.width = W; c.height = H; sc = { c, ctx: c.getContext('2d', { willReadFrequently: true }) }; gradeScratch.set(k, sc); if (gradeScratch.size > 3) gradeScratch.delete(gradeScratch.keys().next().value); }
    sc.ctx.fillStyle = '#09090e'; sc.ctx.fillRect(0, 0, W, H);
    drawVideoFit(sc.ctx, v, W, H, cam.fit);
    const id = sc.ctx.getImageData(0, 0, W, H);
    G.applyToImageData(id, gi.compiled);
    sc.ctx.putImageData(id, 0, 0);
    ctx.drawImage(sc.c, 0, 0, W, H); gradeStats.canvas++;
    return true;
  }
  function setCamGrade(cam, grade) {
    cam.grade = grade ? G.clampGrade(grade) : undefined;
    if (cam.grade) state.gradeBySlot[cam.id] = JSON.parse(JSON.stringify(cam.grade)); else delete state.gradeBySlot[cam.id];
  }

  // ---- frame sampling (a hidden clone <video>, so the live monitors are never disturbed)
  async function sampleCamFrames(cam, camTimes) {
    if (!cam.url || !camTimes.length) return null;
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.playsInline = true; v.src = cam.url;
    await new Promise(res => { v.onloadeddata = res; v.onerror = res; setTimeout(res, 5000); });
    const out = [], W = 192, H = 108, c = document.createElement('canvas'); c.width = W; c.height = H;
    const cx = c.getContext('2d', { willReadFrequently: true });
    try {
      for (const t of camTimes) {
        if (!(v.duration > 0) || t < 0 || t > v.duration - 0.05) continue;
        await seekVideo(v, t);
        await new Promise(res => { let done = false; const f = () => { if (!done) { done = true; res(); } }; if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(f); setTimeout(f, 220); });
        if (!(v.videoWidth > 0)) continue;
        cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H);
        drawVideoFit(cx, v, W, H, 'cover');
        out.push(G.rgbaToSamples(cx.getImageData(0, 0, W, H).data, 1, W, H));
      }
    } finally { try { v.removeAttribute('src'); v.load(); } catch {} }
    return out.length ? G.mergeSamples(out) : null;
  }
  async function detectCamera(cam, force) {
    if (cam.detected && !force) return cam.detected;
    if (cam._detecting) return cam._detecting;
    cam._detecting = (async () => {
      let tag = null, ftyp = '';
      try { const m = await ensureCamMp4(cam); if (m && m.probe) { tag = (m.probe.video && m.probe.video.color) || null; ftyp = m.probe.ftyp || ''; } } catch {}
      const dur = cam.duration || 0;
      const samples = dur > 0.5 ? await sampleCamFrames(cam, [0.2, 0.5, 0.8].map(f => f * dur)) : null;
      cam.detected = G.detectProfile({ tag, stats: samples ? G.sampleStats(samples) : null, filename: cam.filename, ftyp });
      cam._detecting = null;
      return cam.detected;
    })();
    return cam._detecting;
  }
  async function ensureDetections() {
    const todo = state.cameras.filter(c => !c.detected);
    if (!todo.length) return;
    renderGradePanel();
    for (const cam of todo) { try { await detectCamera(cam); } catch (e) { console.warn('profile detection failed', e); cam.detected = G.detectProfile({ filename: cam.filename }); } renderGradePanel(); }
    if (isStudioStep()) updateMulticamMonitors(true);
  }

  // ---- Auto-Match
  function matchTimes() {   // 3 synced moments of the open take (source time)
    const d = Math.max(0.5, state.duration);
    return [0.25, 0.5, 0.75].map(f => f * d);
  }
  let gradeBusy = false;
  async function autoMatchCameras(onlyIds) {
    if (gradeBusy) return null;
    const cams = state.cameras.filter(c => !c.hidden);
    if (cams.length < 1) { toast('Add a camera first'); return null; }
    gradeBusy = true;
    $('gradeAutoAllBtn').disabled = true;
    const status = t => { $('gradeStatus').textContent = t; };
    try {
      status('Detecting camera profiles…');
      for (const c of cams) if (!c.detected) await detectCamera(c);
      const ref = $('gradeRefSel').value || state.grading.refCamId || 'cinematic';
      const need = cams.filter(c => !onlyIds || onlyIds.includes(c.id) || c.id === ref);
      const times = matchTimes(), items = [];
      for (const c of need) {
        status('Sampling ' + (c.name.split(' — ')[0] || c.name) + ' at ' + times.length + ' synced moments…');
        let camTimes = times.map(t => t - c.offsetSec).filter(t => t >= (c.trimIn || 0) + 0.05 && t <= c.duration - (c.trimOut || 0) - 0.05);
        if (!camTimes.length) camTimes = [0.25, 0.5, 0.75].map(f => f * c.duration);   // camera does not cover the take: use its own frames
        const samples = await sampleCamFrames(c, camTimes);
        if (!samples) continue;
        items.push({ id: c.id, samples, profileId: camProfileId(c), grade: c.grade || G.defaultGrade() });
      }
      if (!items.length) { status('Could not read frames from the cameras.'); toast('Auto-Match could not read any camera frames'); return null; }
      const res = G.autoMatch(items, ref, {});
      pushUndo();
      const lines = [];
      for (const it of items) {
        const cam = state.cameras.find(c => c.id === it.id); const g = res.grades[it.id]; if (!cam || !g) continue;
        if (onlyIds && !onlyIds.includes(cam.id)) continue;
        setCamGrade(cam, g);
        const rep = res.reports[it.id];
        cam.coloredLightPct = (rep && rep.coloredLightPct) || 0;
        const clNote = cam.coloredLightPct >= 5 ? (' · Ignored ' + cam.coloredLightPct + '% colored light') : '';
        cam.gradeReport = rep ? ((rep.reference ? 'Reference · ' : '') + G.describeStats(rep.before) + '  →  ' + G.describeStats(rep.after) + clNote) : '';
        cam.gradeBypass = false;
        lines.push(cam);
      }
      state.grading.refCamId = ref;
      renderGradePanel(); gradeRefresh();
      const targetPreset = G.TARGETS && G.TARGETS[ref];
      const refName = targetPreset ? targetPreset.label : (ref === 'natural' ? 'Cinematic Balanced' : ((state.cameras.find(c => c.id === ref) || {}).name || ref).split(' — ')[0]);
      const maxCl = Math.max(0, ...lines.map(c => c.coloredLightPct || 0));
      const clSummary = maxCl >= 5 ? (' (ignored up to ' + maxCl + '% colored accent light)') : '';
      status('Matched ' + lines.filter(c => c.id !== ref).length + ' camera(s) to ' + refName + clSummary + '.');
      toast('Auto-Match done — matched to ' + refName);
      return res;
    } catch (err) {
      console.warn('Auto-Match failed', err); status('Auto-Match failed: ' + err.message); toast('Auto-Match failed: ' + err.message); return null;
    } finally { gradeBusy = false; $('gradeAutoAllBtn').disabled = false; }
  }
  function drawGradeCompareCanvases() {
    const grid = $('gradeCompareGrid');
    if (!grid || grid.offsetParent === null || !state.cameras.length) return;
    const canvases = grid.querySelectorAll('canvas[data-cam-id]');
    for (const cv of canvases) {
      const cam = state.cameras.find(c => c.id === cv.dataset.camId);
      if (!cam) continue;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#09090e';
      ctx.fillRect(0, 0, cv.width, cv.height);
      if (cam.videoEl && cam.videoEl.readyState >= 2 && cam.videoEl.videoWidth > 0) {
        if (!drawGradedVideo(ctx, cam, cv.width, cv.height)) drawVideoFit(ctx, cam.videoEl, cv.width, cv.height, cam.fit || 'cover');
      }
    }
  }
  function gradeRefresh() {
    if (isStudioStep()) updateMulticamMonitors(true);
    drawGradeCompareCanvases();
    if (fsState.open) drawFsPreview();
  }

  // ---- panel
  const GRADE_SLIDER_DEFS = [
    ['Tone', [['exposure', 'Exposure', -2, 2, 0.05], ['contrast', 'Contrast', -50, 50, 1], ['highlights', 'Highlights', -50, 50, 1], ['shadows', 'Shadows', -50, 50, 1]]],
    ['Colour', [['temperature', 'Temperature', -50, 50, 1], ['tint', 'Tint', -50, 50, 1], ['saturation', 'Saturation', -100, 100, 1], ['vibrance', 'Vibrance / skin protect', -100, 100, 1]]],
    ['Lift / Gamma / Gain', [['lift', 'Lift', -50, 50, 1], ['gamma', 'Gamma', -50, 50, 1], ['gain', 'Gain', -50, 50, 1]]]
  ];
  let gradeUndoOnce = false;
  function gradeBadge(cam) {
    const d = cam.detected;
    if (!d) return { text: 'Detecting…', cls: 'k-wait', reason: 'Reading the colour tag and a few frames…' };
    const P = G.PROFILES[d.id] || G.PROFILES.rec709;
    const sel = cam.grade && cam.grade.profile && cam.grade.profile !== 'auto' ? G.resolveProfile(cam.grade.profile, d) : null;
    return { text: 'Detected: ' + P.short + (sel && sel !== d.id ? '  →  using ' + (G.PROFILES[sel] || {}).short : ''), cls: 'k-' + (P.kind === 'log' ? 'log' : (P.kind === 'hdr' ? 'hdr' : 'sdr')), reason: (d.confidence ? d.confidence + ' confidence — ' : '') + (d.reason || '') + (d.brand ? ' · ' + d.brand + ' file naming' : '') };
  }
  function fmtGradeVal(k, v) { return k === 'exposure' ? (v >= 0 ? '+' : '') + Number(v).toFixed(2) : (v > 0 ? '+' : '') + Math.round(v); }
  function renderGradePanel() {
    const wrap = $('gradeCams'); if (!wrap) return;
    const sel = $('gradeRefSel'), prevRef = state.grading.refCamId || 'cinematic';
    sel.innerHTML = '';
    const presetDefs = [
      ['cinematic', 'Cinematic Balanced (Default)'],
      ['warm', 'Warm Studio'],
      ['neutral', 'Clean Neutral'],
    ];
    for (const [val, lbl] of presetDefs) {
      const o = document.createElement('option'); o.value = val; o.textContent = lbl; sel.appendChild(o);
    }
    state.cameras.forEach((c, i) => {
      const o = document.createElement('option'); o.value = c.id;
      o.textContent = 'Match to Ref: Cam ' + (i + 1) + ' — ' + ((c.name || '').split(' — ')[0] || c.name);
      sel.appendChild(o);
    });
    sel.value = [...sel.options].some(o => o.value === prevRef) ? prevRef : 'cinematic';
    state.grading.refCamId = sel.value;
    sel.onchange = () => { state.grading.refCamId = sel.value; renderGradePanel(); };

    // v6.1: Side-by-side live multi-camera comparison strip
    const cmpGrid = $('gradeCompareGrid');
    if (cmpGrid) {
      cmpGrid.innerHTML = '';
      if (state.cameras.length) {
        if (!state.gradeFocusCamId) state.gradeFocusCamId = state.cameras[0].id;
        state.cameras.forEach((cam, i) => {
          const tile = document.createElement('div');
          const isFocus = state.gradeFocusCamId === cam.id || state.gradeFocusCamId === 'all';
          tile.className = 'grade-cmp-tile' + (state.gradeFocusCamId === cam.id ? ' active' : '') + (isFocus ? ' in-focus' : '');
          tile.dataset.camId = cam.id;
          tile.title = 'Click to select Cam ' + (i + 1) + ' for slider fine-tuning';
          tile.onclick = () => { state.gradeFocusCamId = cam.id; renderGradePanel(); };

          const cv = document.createElement('canvas');
          cv.className = 'grade-cmp-canvas';
          cv.width = 320; cv.height = 180;
          cv.dataset.camId = cam.id;

          const meta = document.createElement('div');
          meta.className = 'grade-cmp-meta';
          const left = document.createElement('div');
          left.className = 'grade-cmp-title';
          const dot = document.createElement('span');
          dot.className = 'gc-dot'; dot.style.background = cam.color || '#60a5fa';
          const lbl = document.createElement('strong');
          lbl.textContent = cam.name || ('Cam ' + (i + 1));
          left.append(dot, lbl);

          const badges = document.createElement('div');
          badges.className = 'grade-cmp-badges';
          if (state.grading.refCamId === cam.id) {
            const rb = document.createElement('span'); rb.className = 'pill grade-ref-pill'; rb.textContent = 'REF'; badges.appendChild(rb);
          }
          const bd = gradeBadge(cam);
          const pb = document.createElement('span'); pb.className = 'gc-badge ' + bd.cls; pb.textContent = (cam.detected && G.PROFILES[cam.detected.id]) ? G.PROFILES[cam.detected.id].short : 'Detecting…';
          badges.appendChild(pb);
          if ((cam.coloredLightPct || 0) >= 5) {
            const cl = document.createElement('span');
            cl.className = 'pill grade-cl-pill';
            cl.textContent = 'Ignored ' + cam.coloredLightPct + '% colored light';
            cl.title = 'Saturated RGB/LED accent lighting excluded from Auto-Match white balance & exposure';
            badges.appendChild(cl);
          }
          meta.append(left, badges);
          tile.append(cv, meta);
          cmpGrid.appendChild(tile);
        });
        drawGradeCompareCanvases();
      }
    }

    wrap.innerHTML = '';
    if (!state.cameras.length) { const e = document.createElement('div'); e.className = 'gfx-empty'; e.textContent = 'No cameras loaded — add camera video in the Import step to grade it.'; wrap.appendChild(e); return; }
    const chipsHost = $('gradeCamChips');
    if (chipsHost) {
      chipsHost.innerHTML = '';
      if (!state.gradeFocusCamId && state.cameras.length > 0) state.gradeFocusCamId = state.cameras[0].id;
      state.cameras.forEach((c, i) => {
        const ch = document.createElement('button');
        ch.className = 'grade-cam-chip' + (state.gradeFocusCamId === c.id ? ' on' : '');
        ch.textContent = c.name || ('Cam ' + (i + 1));
        ch.onclick = () => { state.gradeFocusCamId = c.id; renderGradePanel(); };
        chipsHost.appendChild(ch);
      });
      if (state.cameras.length > 1) {
        const allCh = document.createElement('button');
        allCh.className = 'grade-cam-chip' + (state.gradeFocusCamId === 'all' ? ' on' : '');
        allCh.textContent = 'All';
        allCh.onclick = () => { state.gradeFocusCamId = 'all'; renderGradePanel(); };
        chipsHost.appendChild(allCh);
      }
    }
    const camsToRender = (state.gradeFocusCamId && state.gradeFocusCamId !== 'all')
      ? state.cameras.filter(x => x.id === state.gradeFocusCamId)
      : state.cameras;
    (camsToRender.length ? camsToRender : state.cameras).forEach((cam, idx) => {
      const grade = cam.grade || G.defaultGrade();
      const card = document.createElement('div'); card.className = 'grade-card'; card.dataset.camId = cam.id;
      const head = document.createElement('div'); head.className = 'gc-head';
      const dot = document.createElement('span'); dot.className = 'gc-dot'; dot.style.background = cam.color || '#888';
      const nm = document.createElement('strong'); nm.textContent = 'Cam ' + (idx + 1) + ' — ' + (cam.name.split(' — ')[1] || cam.name);
      const bd = gradeBadge(cam); const badge = document.createElement('span'); badge.className = 'gc-badge ' + bd.cls; badge.textContent = bd.text; badge.title = bd.reason; badge.dataset.role = 'badge';
      head.append(dot, nm, badge);
      const reason = document.createElement('div'); reason.className = 'gc-reason muted'; reason.textContent = bd.reason;
      const prow = document.createElement('div'); prow.className = 'gc-row';
      const pl = document.createElement('span'); pl.textContent = 'Input profile';
      const ps = document.createElement('select'); ps.dataset.role = 'profile'; ps.title = 'Override the detected profile if the badge is wrong';
      for (const o of G.PROFILE_OPTIONS) { const op = document.createElement('option'); op.value = o.value; op.textContent = o.label; ps.appendChild(op); }
      ps.value = grade.profile || 'auto';
      ps.onchange = () => { pushUndo(); setCamGrade(cam, Object.assign({}, cam.grade || G.defaultGrade(), { profile: ps.value })); renderGradePanel(); gradeRefresh(); };
      prow.append(pl, ps);
      const sl = document.createElement('div'); sl.className = 'gc-sliders gc-sliders-3col';
      for (const [sec, defs] of GRADE_SLIDER_DEFS) {
        const col = document.createElement('div'); col.className = 'gc-sec-col';
        const h = document.createElement('div'); h.className = 'gsec'; h.textContent = sec; col.appendChild(h);
        const grid = document.createElement('div'); grid.className = 'gc-sec-grid';
        for (const [key, label, min, max, step] of defs) {
          const lb = document.createElement('span'); lb.textContent = label;
          const rg = document.createElement('input'); rg.type = 'range'; rg.min = min; rg.max = max; rg.step = step; rg.value = grade[key] || 0; rg.dataset.key = key; rg.setAttribute('aria-label', label + ' (Cam ' + (idx + 1) + ')');
          const vl = document.createElement('span'); vl.className = 'gv'; vl.textContent = fmtGradeVal(key, grade[key] || 0);
          const rs = document.createElement('span'); rs.className = 'gr'; rs.textContent = '↺'; rs.title = 'Reset ' + label;
          rg.oninput = () => {
            if (!gradeUndoOnce) { pushUndo(); gradeUndoOnce = true; }
            setCamGrade(cam, Object.assign({}, cam.grade || G.defaultGrade(), { [key]: Number(rg.value) }));
            vl.textContent = fmtGradeVal(key, cam.grade[key]); cam.gradeBypass = false; bBA.classList.remove('on'); gradeRefresh();
          };
          rg.onchange = () => { gradeUndoOnce = false; };
          rs.onclick = () => { pushUndo(); setCamGrade(cam, Object.assign({}, cam.grade || G.defaultGrade(), { [key]: 0 })); rg.value = 0; vl.textContent = fmtGradeVal(key, 0); gradeRefresh(); };
          grid.append(lb, rg, vl, rs);
        }
        col.appendChild(grid);
        sl.appendChild(col);
      }
      const btns = document.createElement('div'); btns.className = 'gc-btns';
      const mk = (txt, title, fn, role) => { const b = document.createElement('button'); b.textContent = txt; b.title = title; b.dataset.role = role; b.onclick = fn; btns.appendChild(b); return b; };
      mk('Auto-Match to Ref Cam', 'Match this camera to the reference camera', () => autoMatchCameras([cam.id]), 'match');
      mk('Copy grade', 'Copy these slider values', () => { state.gradeClip = JSON.parse(JSON.stringify(cam.grade || G.defaultGrade())); delete state.gradeClip.profile; toast('Grade copied from Cam ' + (idx + 1)); renderGradePanel(); }, 'copy');
      const bP = mk('Paste grade', 'Paste the copied slider values onto this camera (input profile is kept)', () => { if (!state.gradeClip) return; pushUndo(); setCamGrade(cam, Object.assign({}, state.gradeClip, { profile: (cam.grade && cam.grade.profile) || 'auto' })); renderGradePanel(); gradeRefresh(); }, 'paste');
      bP.disabled = !state.gradeClip;
      const bBA = mk(cam.gradeBypass ? 'Showing: Before' : 'Before / After', 'Toggle this camera between its original picture (Before) and the graded picture (After) in every monitor', () => { cam.gradeBypass = !cam.gradeBypass; bBA.classList.toggle('on', !!cam.gradeBypass); bBA.textContent = cam.gradeBypass ? 'Showing: Before' : 'Before / After'; gradeRefresh(); }, 'ba');
      bBA.classList.toggle('on', !!cam.gradeBypass);
      mk('Reset Cam', 'Reset every slider of this camera', () => { pushUndo(); setCamGrade(cam, G.defaultGrade()); cam.gradeReport = ''; renderGradePanel(); gradeRefresh(); }, 'reset');
      const lutSel = document.createElement('select'); lutSel.dataset.role = 'lutsize'; lutSel.title = '.cube size: 33³ is the accurate one, 17³ is smaller';
      for (const n of [33, 17]) { const o = document.createElement('option'); o.value = n; o.textContent = n + '³'; lutSel.appendChild(o); }
      mk('Export .cube', 'Download this camera grade as a .cube LUT (apply it to the camera clip in DaVinci Resolve etc.)', () => exportCube(cam, idx, Number(lutSel.value)), 'cube');
      btns.appendChild(lutSel);
      const rep = document.createElement('div'); rep.className = 'gc-report'; rep.textContent = cam.gradeReport || '';
      card.append(head, reason, prow, sl, btns, rep);
      wrap.appendChild(card);
    });
  }
  function exportCube(cam, idx, N) {
    const grade = cam.grade || G.defaultGrade(), pid = camProfileId(cam);
    const lut = G.buildLut3D(G.compileGrade(grade, pid, 'file'), N);
    const text = G.toCube(lut, N, 'Podcast Studio Cam ' + (idx + 1) + ' grade (' + ((G.PROFILES[pid] || {}).short || pid) + ' to Rec.709)');
    triggerDownload(new Blob([text], { type: 'text/plain' }), 'Podcast-Studio-Cam-' + (idx + 1) + '-grade-' + N + '.cube');
    toast('Exported Cam ' + (idx + 1) + ' grade as a ' + N + '³ .cube LUT');
    return text;
  }
  function initGradeUi() {
    $('gradeAutoAllBtn').onclick = () => autoMatchCameras(null);
  }

  // =========================================================================
  // v5.0 Graphics & Overlays (graphics.js): lower thirds, timed text, logo / watermark, QR — the G1 lane + panel
  // =========================================================================
  const gfxAssets = { images: {} };
  let gfxEditing = false;
  function ensureGfxImages() {
    for (const it of state.graphics) {
      if (it.type === 'logo' && it.src && !gfxAssets.images[it.id]) {
        const im = new Image();
        im.onload = () => { if (isStudioStep()) { updateMulticamMonitors(true); if (fsState.open) drawFsPreview(); } };
        im.src = it.src; gfxAssets.images[it.id] = im;
      }
    }
  }
  function drawGraphicsOnCtx(ctx, W, H, outT) {
    if (!state.graphics.length || !PG) return 0;
    return PG.drawGraphics(ctx, W, H, outT, state.graphics, gfxAssets);
  }
  function outTimeNow() { return masterCache ? L.mapSourceToOutput(state.playheadSrc, masterCache.segments) : state.playheadSrc; }
  function gfxOutDur() { return masterCache && masterCache.duration > 0 ? masterCache.duration : Math.max(0.1, state.duration); }
  const r2 = v => Math.round(v * 100) / 100;
  function gfxItem(id) { return state.graphics.find(g => g.id === id) || null; }
  function gfxRefreshView() {
    if (isStudioStep()) { updateMulticamMonitors(true); if (fsState.open) drawFsPreview(); }
  }
  function openGfxPanel(on) {
    if (on && state.step !== 'words') setStep('words');
    $('graphicsPanel').hidden = !on;
    $('gfxToggleBtn').classList.toggle('on', !!on);
    $('gfxToggleBtn').setAttribute('aria-pressed', on ? 'true' : 'false');
    if ($('transcriptToggleBtn')) {
      $('transcriptToggleBtn').classList.toggle('on', !on);
      $('transcriptToggleBtn').setAttribute('aria-pressed', !on ? 'true' : 'false');
    }
    renderGfxAll();
  }
  function selectGfx(id) {
    state.selectedGfxId = id || null;
    if (id) state.selectedClip = null;
    updateClipSelectionClasses(); updateClipToolbar();
    renderGfxList(); renderGfxInspector(); renderGraphicsLane();
  }
  function addGfx(type, extra) {
    if (state.duration <= 0) { toast('Load audio first'); return null; }
    pushUndo();
    const d = PG.defaults(type);
    const dur = Object.assign({}, d, extra || {}).duration || d.duration;
    const start = r2(Math.max(0, Math.min(outTimeNow(), Math.max(0, gfxOutDur() - Math.min(dur, gfxOutDur())))));
    const it = PG.sanitizeItem(Object.assign(d, { start }, extra || {}));
    state.graphics.push(it);
    state.selectedGfxId = it.id; state.selectedClip = null;
    ensureGfxImages();
    if (!$('graphicsPanel') || $('graphicsPanel').hidden) { $('graphicsPanel').hidden = false; $('gfxToggleBtn').classList.add('on'); }
    renderGfxAll(); gfxRefreshView();
    toast('Added ' + ({ lowerThird: 'lower third', text: 'text', logo: 'logo', qr: 'QR code' })[type] + ' at ' + L.fmtTime(it.start, true) + ' — edit it in Graphics & Overlays, drag it on the monitor, or move its G1 pill');
    return it;
  }
  function deleteGfx(id) {
    const it = gfxItem(id); if (!it) return false;
    pushUndo();
    state.graphics = state.graphics.filter(g => g.id !== id);
    delete gfxAssets.images[id];
    if (state.selectedGfxId === id) state.selectedGfxId = null;
    renderGfxAll(); gfxRefreshView();
    toast('Deleted graphic (Undo brings it back)');
    return true;
  }
  function gfxSet(id, patch, rebuild) {
    const i = state.graphics.findIndex(g => g.id === id); if (i < 0) return;
    if (!gfxEditing) { pushUndo(); gfxEditing = true; }
    state.graphics[i] = PG.sanitizeItem(Object.assign({}, state.graphics[i], patch));
    if (rebuild) renderGfxInspector();
    renderGfxList(); renderGraphicsLane(); gfxRefreshView();
  }
  function gfxItemIcon(it) { return ({ lowerThird: 'LT', text: 'T', logo: '◈', qr: 'QR' })[it.type] || '?'; }
  function renderGfxAll() {
    renderGfxList(); renderGfxInspector(); renderGraphicsLane();
  }
  function renderGfxList() {
    const box = $('gfxList'); if (!box) return;
    box.innerHTML = '';
    if (!state.graphics.length) { const e = document.createElement('div'); e.className = 'gfx-empty'; e.textContent = 'No graphics yet — add a lower third, text, logo or QR code with the buttons above. Each one gets a pill on the G1 lane.'; box.appendChild(e); return; }
    for (const it of state.graphics.slice().sort((a, b) => a.start - b.start)) {
      const row = document.createElement('div');
      row.className = 'gfx-item' + (it.id === state.selectedGfxId ? ' selected' : ''); row.dataset.gfxId = it.id;
      const ic = document.createElement('span'); ic.className = 'gi-ico'; ic.textContent = gfxItemIcon(it);
      const tx = document.createElement('span'); tx.className = 'gi-txt'; tx.textContent = PG.itemLabel(it) || '(empty)';
      const tm = document.createElement('span'); tm.className = 'gi-time'; tm.textContent = it.always ? 'always on' : L.fmtTime(it.start, true) + '–' + L.fmtTime(it.start + it.duration, true);
      row.append(ic, tx, tm);
      row.onclick = () => selectGfx(it.id);
      box.appendChild(row);
    }
  }
  function gfxCornerXY(it, corner) {
    const m = 3, right = corner[1] === 'r', bottom = corner[0] === 'b';
    let hw = 8, hh = 6;
    if (it.type === 'logo') { const im = gfxAssets.images[it.id], ar = im && im.naturalWidth ? im.naturalHeight / im.naturalWidth : 1; hw = it.scale / 2; hh = it.scale / 2 * ar * (16 / 9); }
    else if (it.type === 'qr') { hw = it.size / 2 * (9 / 16); hh = it.size / 2 + (it.label ? 2.5 : 0); }
    return { x: r2(right ? 100 - m - hw : m + hw), y: r2(bottom ? 100 - m - hh : m + hh) };
  }
  function renderGfxInspector() {
    const box = $('gfxInspector'); if (!box) return;
    box.innerHTML = '';
    const it = gfxItem(state.selectedGfxId);
    if (!it) { const e = document.createElement('div'); e.className = 'gfx-hint'; e.textContent = 'Select a graphic (list, G1 pill, or click it on the Program Monitor) to edit it.'; box.appendChild(e); return; }
    const grid = (title) => { const t = document.createElement('div'); t.className = 'gfx-sec'; t.textContent = title; box.appendChild(t); const g = document.createElement('div'); g.className = 'gfx-grid'; box.appendChild(g); return g; };
    const field = (g, label, el, wide) => { const f = document.createElement('label'); f.className = 'gfx-field' + (wide ? ' wide' : ''); const sp = document.createElement('span'); sp.textContent = label; f.append(sp, el); g.appendChild(f); return f; };
    const num = (key, o) => { const i = document.createElement('input'); i.type = 'number'; i.min = o.min; i.max = o.max; i.step = o.step || 1; i.value = String(+it[key].toFixed ? +it[key].toFixed(2) : it[key]); i.dataset.key = key; i.oninput = () => { const v = Number(i.value); if (i.value !== '' && isFinite(v)) gfxSet(it.id, { [key]: v }); }; return i; };
    const txt = (key, max) => { const i = document.createElement('input'); i.type = 'text'; i.value = it[key] || ''; i.maxLength = max || 200; i.dataset.key = key; i.oninput = () => gfxSet(it.id, { [key]: i.value }); return i; };
    const sel = (key, opts) => { const s2 = document.createElement('select'); s2.dataset.key = key; for (const [v, l] of opts) { const o = document.createElement('option'); o.value = v; o.textContent = l; s2.appendChild(o); } s2.value = it[key]; s2.onchange = () => gfxSet(it.id, { [key]: s2.value }); return s2; };
    const col = key => { const i = document.createElement('input'); i.type = 'color'; i.value = it[key]; i.dataset.key = key; i.oninput = () => gfxSet(it.id, { [key]: i.value }); return i; };
    const rng = (key, o) => { const w = document.createElement('div'); w.className = 'row'; const r = document.createElement('input'); r.type = 'range'; r.min = o.min; r.max = o.max; r.step = o.step || 1; r.value = it[key]; r.dataset.key = key; const n = document.createElement('input'); n.type = 'number'; n.min = o.min; n.max = o.max; n.step = o.step || 1; n.value = it[key]; n.style.width = '64px'; n.dataset.key = key + 'N'; r.oninput = () => { n.value = r.value; gfxSet(it.id, { [key]: Number(r.value) }); }; n.oninput = () => { if (n.value !== '' && isFinite(Number(n.value))) { r.value = n.value; gfxSet(it.id, { [key]: Number(n.value) }); } }; w.append(r, n); return w; };
    const ANIM = [['slide', 'Slide'], ['fade', 'Fade'], ['pop', 'Pop'], ['none', 'None']];
    const head = document.createElement('div'); head.className = 'gfx-btns';
    const title = document.createElement('strong'); title.textContent = ({ lowerThird: 'Lower third', text: 'On-screen text', logo: 'Logo / watermark', qr: 'QR code' })[it.type]; head.appendChild(title);
    const del = document.createElement('button'); del.className = 'danger'; del.id = 'gfxDeleteBtn'; del.textContent = '🗑 Delete'; del.onclick = () => deleteGfx(it.id);
    const dup = document.createElement('button'); dup.textContent = '⧉ Duplicate'; dup.onclick = () => { pushUndo(); const c = PG.sanitizeItem(Object.assign({}, it, { id: undefined, start: r2(it.start + (it.always ? 0 : it.duration + 0.5)), x: it.type === 'text' || it.type === 'logo' || it.type === 'qr' ? it.x : undefined })); if (it.type === 'logo' && gfxAssets.images[it.id]) gfxAssets.images[c.id] = gfxAssets.images[it.id]; state.graphics.push(c); state.selectedGfxId = c.id; renderGfxAll(); gfxRefreshView(); };
    head.append(dup, del); box.appendChild(head);

    if (it.type === 'lowerThird') {
      const g = grid('Content');
      field(g, 'Name', txt('name', 80)); field(g, 'Role / title', txt('role', 120));
      field(g, 'Preset', sel('preset', PG.LT_PRESETS.map(p => [p.id, p.label])));
      field(g, 'Position', sel('position', [['bottom-left', 'Bottom left'], ['bottom-center', 'Bottom center'], ['bottom-right', 'Bottom right'], ['top-left', 'Top left'], ['top-right', 'Top right']]));
      const g2 = grid('Colours');
      field(g2, 'Accent', col('accent')); field(g2, 'Text', col('textColor')); field(g2, 'Background', col('bgColor'));
    } else if (it.type === 'text') {
      const g = grid('Content');
      field(g, 'Text (website, info…)', txt('text', 300), true);
      field(g, 'Style', sel('style', [['pill', 'Pill'], ['bar', 'Bar'], ['plain', 'Plain']]));
      field(g, 'Size', num('fontSize', { min: 10, max: 200 }));
      const g2 = grid('Position (% of the frame — or drag it on the Program Monitor)');
      field(g2, 'X %', rng('x', { min: 0, max: 100 })); field(g2, 'Y %', rng('y', { min: 0, max: 100 }));
      const g3 = grid('Colours'); field(g3, 'Text', col('color')); field(g3, 'Background', col('bgColor'));
    } else if (it.type === 'logo') {
      const g = grid('Logo / watermark');
      const nm = document.createElement('div'); nm.className = 'gfx-hint'; nm.textContent = it.src ? 'Image: ' + (it.name || 'logo') : 'No image yet — choose one:';
      const rp = document.createElement('button'); rp.textContent = it.src ? 'Replace image…' : 'Choose image…'; rp.onclick = () => { $('gfxLogoInput').dataset.replaceId = it.id; $('gfxLogoInput').click(); };
      const w = document.createElement('div'); w.className = 'gfx-btns'; w.append(nm, rp); field(g, 'Image', w, true);
      field(g, 'Scale (% of width)', rng('scale', { min: 2, max: 80 })); field(g, 'Opacity %', rng('opacity', { min: 5, max: 100 }));
      const g2 = grid('Position (% of the frame — or drag it on the Program Monitor)');
      field(g2, 'X %', rng('x', { min: 0, max: 100 })); field(g2, 'Y %', rng('y', { min: 0, max: 100 }));
    } else if (it.type === 'qr') {
      const g = grid('QR code');
      field(g, 'Text / URL', txt('data', 400), true); field(g, 'Label under the code', txt('label', 80));
      field(g, 'Size (% of height)', rng('size', { min: 6, max: 60 }));
      const g2 = grid('Position (% of the frame — or drag it on the Program Monitor)');
      field(g2, 'X %', rng('x', { min: 0, max: 100 })); field(g2, 'Y %', rng('y', { min: 0, max: 100 }));
      const g3 = grid('Colours'); field(g3, 'Code', col('fg')); field(g3, 'Background', col('bg'));
    }
    if (it.type === 'logo' || it.type === 'qr' || it.type === 'text') {
      const cw = document.createElement('div'); cw.className = 'gfx-corner';
      for (const [k, lbl, tip] of [['tl', '↖', 'Top-left corner'], ['tr', '↗', 'Top-right corner'], ['bl', '↙', 'Bottom-left corner'], ['br', '↘', 'Bottom-right corner']]) {
        const b = document.createElement('button'); b.textContent = lbl; b.title = tip; b.dataset.corner = k;
        b.onclick = () => { const c = gfxCornerXY(it, k); gfxSet(it.id, c, true); gfxEditing = false; };
        cw.appendChild(b);
      }
      const holder = document.createElement('div'); holder.className = 'gfx-grid'; box.appendChild(holder);
      field(holder, 'Corner', cw);
    }
    const gt = grid('Timing (edited timeline, seconds)');
    if (it.type === 'logo' || it.type === 'qr') {
      const al = document.createElement('select'); al.dataset.key = 'always'; for (const [v, l] of [['1', 'Always on'], ['0', 'Timed']]) { const o = document.createElement('option'); o.value = v; o.textContent = l; al.appendChild(o); } al.value = it.always ? '1' : '0';
      al.onchange = () => gfxSet(it.id, { always: al.value === '1' }, true);
      field(gt, 'Show', al);
    }
    if (!it.always) {
      field(gt, 'Start (s)', num('start', { min: 0, max: 36000, step: 0.1 })); field(gt, 'Duration (s)', num('duration', { min: 0.2, max: 3600, step: 0.1 }));
      const ins = document.createElement('button'); ins.id = 'gfxInsertBtn'; ins.textContent = '⤓ Insert at Playhead'; ins.title = 'Move this graphic so it starts exactly at the playhead';
      ins.onclick = () => { gfxSet(it.id, { start: r2(outTimeNow()) }, true); gfxEditing = false; };
      field(gt, 'Timing', ins);
    }
    const ga = grid('Animation');
    field(ga, 'In', sel('animIn', ANIM)); field(ga, 'Out', sel('animOut', ANIM)); field(ga, 'Animation length (s)', num('animDur', { min: 0.1, max: 2, step: 0.1 }));
  }
  function gfxPackRows(items) {
    const sorted = items.slice().sort((a, b) => a.start - b.start), ends = [], rows = new Map();
    for (const it of sorted) {
      if (it.always) continue;
      let r = ends.findIndex(e => e <= it.start + 0.001); if (r < 0) { r = ends.length; ends.push(0); }
      ends[r] = it.start + it.duration; rows.set(it.id, r);
    }
    return { rows, count: Math.max(1, ends.length) };
  }
  function renderGraphicsLane() {
    const row = $('graphicsLaneRow'), track = $('graphicsLaneTrack');
    if (!row || !track) return;
    const show = state.duration > 0 && (state.graphics.length > 0 || !$('graphicsPanel').hidden);
    row.hidden = !show;
    $('g1Count').textContent = state.graphics.length ? '(' + state.graphics.length + ')' : '';
    $('g1DelBtn').disabled = !gfxItem(state.selectedGfxId);
    track.innerHTML = '';
    if (!show) return;
    const outDur = gfxOutDur(), capScale = state.duration / viewSpan(), capLeft = viewPct(0);
    const pack = gfxPackRows(state.graphics);
    const alwaysItems = state.graphics.filter(g => g.always);
    const nRows = pack.count + (alwaysItems.length ? Math.min(2, alwaysItems.length) : 0);
    track.style.minHeight = Math.max(62, 8 + nRows * 26) + 'px';
    const leftOf = t => (capLeft + (t / outDur) * 100 * capScale) + '%';
    const widthOf = d => Math.max(1.2, (d / outDur) * 100 * capScale) + '%';
    let alwaysRow = pack.count;
    for (const it of state.graphics) {
      const pill = document.createElement('div');
      pill.className = 'g1-pill t-' + it.type + (it.id === state.selectedGfxId ? ' selected' : '') + (it.always ? ' always' : '');
      pill.dataset.gfxId = it.id; pill.dataset.type = it.type;
      pill.textContent = (it.always ? '● ' : '') + (it.type === 'lowerThird' ? 'LT · ' : it.type === 'qr' ? 'QR · ' : it.type === 'logo' ? '' : '') + (PG.itemLabel(it) || '');
      if (it.always) { pill.style.left = leftOf(0); pill.style.width = widthOf(outDur); pill.style.top = (4 + (alwaysRow++) * 26) + 'px'; pill.title = 'Always on — click to edit (switch to "Timed" to move it on the lane)'; pill.onpointerdown = e => { e.stopPropagation(); selectGfx(it.id); }; track.appendChild(pill); continue; }
      pill.style.left = leftOf(it.start); pill.style.width = widthOf(it.duration); pill.style.top = (4 + (pack.rows.get(it.id) || 0) * 26) + 'px';
      pill.title = L.fmtTime(it.start, true) + ' → ' + L.fmtTime(it.start + it.duration, true) + ' — ' + PG.itemLabel(it) + ' · drag to move, drag the edges to trim';
      pill.onpointerdown = e => {
        if (e.target !== pill) return;
        e.stopPropagation(); e.preventDefault();
        const wasSel = state.selectedGfxId === it.id;
        state.selectedGfxId = it.id; state.selectedClip = null;
        for (const p of track.querySelectorAll('.g1-pill')) p.classList.toggle('selected', p.dataset.gfxId === it.id);
        renderGfxList(); renderGfxInspector(); $('g1DelBtn').disabled = false;
        const startX = e.clientX, laneW = Math.max(100, track.getBoundingClientRect().width), o0 = it.start;
        let moved = false;
        const onMove = ev => {
          if (!moved && Math.abs(ev.clientX - startX) < 4) return;
          if (!moved) { moved = true; pushUndo(); }
          const dt = ((ev.clientX - startX) / laneW) * outDur / capScale;
          const cur = gfxItem(it.id); if (!cur) return;
          cur.start = r2(L.clamp(o0 + dt, 0, Math.max(0, outDur - cur.duration)));
          pill.style.left = leftOf(cur.start); gfxRefreshView();
        };
        const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); if (moved) { renderGfxList(); renderGfxInspector(); renderGraphicsLane(); } };
        window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
      };
      const mk = (cls, edge) => {
        const h = document.createElement('div'); h.className = cls;
        h.onpointerdown = e => {
          e.stopPropagation(); e.preventDefault();
          const startX = e.clientX, laneW = Math.max(100, track.getBoundingClientRect().width), s0 = it.start, e0 = it.start + it.duration;
          let moved = false;
          const onMove = ev => {
            if (!moved && Math.abs(ev.clientX - startX) < 2) return;
            if (!moved) { moved = true; pushUndo(); }
            const dt = ((ev.clientX - startX) / laneW) * outDur / capScale;
            const cur = gfxItem(it.id); if (!cur) return;
            if (edge === 'l') { const ns = r2(L.clamp(s0 + dt, 0, e0 - 0.3)); cur.start = ns; cur.duration = r2(e0 - ns); }
            else cur.duration = r2(Math.max(0.3, Math.min(outDur - s0, e0 + dt - s0)));
            pill.style.left = leftOf(cur.start); pill.style.width = widthOf(cur.duration); gfxRefreshView();
          };
          const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); if (moved) { state.graphics = PG.sanitizeItems(state.graphics); renderGfxList(); renderGfxInspector(); renderGraphicsLane(); } };
          window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
        };
        return h;
      };
      pill.append(mk('clip-trim-l', 'l'), mk('clip-trim-r', 'r'));
      track.appendChild(pill);
    }
  }
  function loadLogoFile(file, replaceId) {
    if (!file) return;
    const rd = new FileReader();
    rd.onload = () => {
      const url = String(rd.result || '');
      const im = new Image();
      im.onload = () => {
        let out = url;
        const mw = 1024;
        if (/^data:image\/(png|jpe?g|webp|gif)/.test(url) && im.naturalWidth > mw) {
          const c = document.createElement('canvas'); c.width = mw; c.height = Math.round(im.naturalHeight * mw / im.naturalWidth);
          c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); out = c.toDataURL(/png|gif/.test(url) ? 'image/png' : 'image/jpeg', 0.92);
        }
        const nm = (file.name || 'Logo').replace(/\.[^.]+$/, '').slice(0, 60);
        if (replaceId && gfxItem(replaceId)) { pushUndo(); const i = state.graphics.findIndex(g => g.id === replaceId); state.graphics[i] = PG.sanitizeItem(Object.assign({}, state.graphics[i], { src: out, name: nm })); delete gfxAssets.images[replaceId]; ensureGfxImages(); renderGfxAll(); gfxRefreshView(); }
        else addGfx('logo', { src: out, name: nm });
      };
      im.onerror = () => toast('That file could not be read as an image');
      im.src = url;
    };
    rd.readAsDataURL(file);
  }
  // Drag text / logo / QR directly on the Program Monitor
  function initGfxMonitorDrag() {
    const cv = $('pgmCanvas'); if (!cv) return;
    const hit = (e) => {
      const r = cv.getBoundingClientRect(), W = cv.width, H = cv.height;
      const px = (e.clientX - r.left) / r.width * W, py = (e.clientY - r.top) / r.height * H, t = outTimeNow(), ctx = cv.getContext('2d');
      const act = state.graphics.filter(g => PG.isVisibleAt(g, t)).reverse();
      for (const it of act) { const b = PG.itemBox(ctx, W, H, it, gfxAssets); if (b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return { it, W, H, r }; }
      return null;
    };
    cv.addEventListener('pointermove', e => { if (!e.buttons) cv.classList.toggle('gfx-hover', !!hit(e)); });
    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !isStudioStep()) return;
      const h = hit(e); if (!h) return;
      e.preventDefault();
      selectGfx(h.it.id);
      if (h.it.type === 'lowerThird') return;
      const id = h.it.id, r = h.r, sx = e.clientX, sy = e.clientY, x0 = h.it.x, y0 = h.it.y;
      let moved = false;
      const onMove = ev => {
        if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
        if (!moved) { moved = true; pushUndo(); }
        const cur = gfxItem(id); if (!cur) return;
        cur.x = r2(L.clamp(x0 + (ev.clientX - sx) / r.width * 100, 0, 100)); cur.y = r2(L.clamp(y0 + (ev.clientY - sy) / r.height * 100, 0, 100));
        gfxRefreshView();
      };
      const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); if (moved) renderGfxInspector(); };
      window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
    });
    cv.addEventListener('dblclick', e => { if (hit(e)) e.stopImmediatePropagation(); }, true);
  }
  function initGraphicsUi() {
    $('gfxToggleBtn').onclick = () => openGfxPanel($('graphicsPanel').hidden);
    $('gfxCloseBtn').onclick = () => openGfxPanel(false);
    $('gfxAddLT').onclick = () => addGfx('lowerThird');
    $('gfxAddText').onclick = () => addGfx('text');
    $('gfxAddQr').onclick = () => addGfx('qr');
    $('gfxAddLogo').onclick = () => { $('gfxLogoInput').dataset.replaceId = ''; $('gfxLogoInput').click(); };
    $('gfxLogoInput').onchange = e => { const f = e.target.files && e.target.files[0]; const rid = e.target.dataset.replaceId || ''; e.target.value = ''; loadLogoFile(f, rid); };
    $('g1AddLT').onclick = () => addGfx('lowerThird'); $('g1AddText').onclick = () => addGfx('text'); $('g1AddQr').onclick = () => addGfx('qr');
    $('g1DelBtn').onclick = () => deleteGfx(state.selectedGfxId);
    $('gfxInspector').addEventListener('change', () => { gfxEditing = false; }, true);
    $('gfxInspector').addEventListener('focusout', () => { gfxEditing = false; });
    initGfxMonitorDrag();
    renderGfxAll();
  }

  function renderCaptionLane() {
    const row = $('captionLaneRow');
    const track = $('captionLaneTrack');
    if (!row || !track) return;
    const cues = state.captionCuesCache || [];
    if (state.duration <= 0) { row.hidden = true; return; }
    row.hidden = false;
    track.innerHTML = '';

    const outDur = masterCache && masterCache.duration > 0 ? masterCache.duration : state.duration;
    const capScale = state.duration / viewSpan();   // 1 unless "Fit all cams" shows more than the take
    const capLeft = viewPct(0);
    const overlaps = L.findCaptionOverlaps(cues);
    const overlapSet = new Set();
    for (const ov of overlaps) { overlapSet.add(ov.indexA); overlapSet.add(ov.indexB); }
    if ($('c1OverlapBadge')) {
      $('c1OverlapBadge').hidden = overlaps.length === 0;
      $('c1OverlapBadge').textContent = '⚠ ' + overlaps.length + ' overlap' + (overlaps.length === 1 ? '' : 's');
    }
    if ($('c1FixOverlapBtn')) $('c1FixOverlapBtn').hidden = overlaps.length === 0;
    syncCaptionInspector();

    cues.forEach((cue, idx) => {
      const pill = document.createElement('div');
      pill.className = 'c1-pill' + (idx === state.selectedCueIdx ? ' selected' : '') + (overlapSet.has(idx) ? ' overlap' : '');
      pill.dataset.cueIdx = String(idx);
      pill.style.left = (capLeft + (cue.start / outDur) * 100 * capScale) + '%';
      pill.style.width = Math.max(1.5, ((cue.end - cue.start) / outDur) * 100 * capScale) + '%';
      pill.textContent = (overlapSet.has(idx) ? '⚠ ' : '') + cue.text;
      pill.title = L.fmtTime(cue.start, true) + ' → ' + L.fmtTime(cue.end, true) + ' — ' + cue.text + (overlapSet.has(idx) ? ' [OVERLAP]' : '') + ' · Double-click to edit';

      pill.onpointerdown = e => {
        if (e.target !== pill) return;
        e.stopPropagation();
        state.selectedCueIdx = idx;
        for (const p of track.querySelectorAll('.c1-pill')) {
          p.classList.toggle('selected', Number(p.dataset.cueIdx) === idx);
        }
        syncCaptionInspector();

        const startX = e.clientX, laneW = Math.max(100, track.getBoundingClientRect().width);
        let moved = false, undoPushed = false;
        let editable = null, selCue = null, oStart = cue.start, oEnd = cue.end, dur = oEnd - oStart;
        const onMove = ev => {
          if (!moved && Math.abs(ev.clientX - startX) < 4) return;
          if (!moved) {
            moved = true;
            if (!undoPushed) { pushUndo(); undoPushed = true; }
            editable = ensureEditableCues();
            selCue = editable[idx];
            oStart = selCue.start; oEnd = selCue.end; dur = oEnd - oStart;
          }
          const dt = ((ev.clientX - startX) / laneW) * outDur / capScale;
          selCue.start = Math.round(L.clamp(oStart + dt, 0, Math.max(0, outDur - dur)) * 100) / 100;
          selCue.end = Math.round((selCue.start + dur) * 100) / 100;
          state.captionCuesCache = editable;
          pill.style.left = (capLeft + (selCue.start / outDur) * 100 * capScale) + '%';
          updateMulticamMonitors(false);
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          // Only re-render if actually dragged — keeps pill DOM alive so dblclick fires cleanly!
          if (moved) renderCaptionLane();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };

      pill.ondblclick = e => {
        e.stopPropagation();
        startInlineCaptionEdit(pill, idx);
      };

      const mkCHandle = (cls, edge) => {
        const h = document.createElement('div');
        h.className = cls;
        h.onpointerdown = e => {
          e.stopPropagation();
          const startX = e.clientX, laneW = Math.max(100, track.getBoundingClientRect().width);
          let undoPushed = false;
          const editable = ensureEditableCues();
          const selCue = editable[idx];
          const oStart = selCue.start, oEnd = selCue.end;
          const onMove = ev => {
            if (!undoPushed && Math.abs(ev.clientX - startX) >= 2) { pushUndo(); undoPushed = true; }
            const dt = ((ev.clientX - startX) / laneW) * outDur / capScale;
            if (edge === 'l') selCue.start = Math.round(L.clamp(oStart + dt, 0, oEnd - 0.25) * 100) / 100;
            else selCue.end = Math.round(L.clamp(oEnd + dt, oStart + 0.25, outDur) * 100) / 100;
            state.captionCuesCache = editable;
            renderCaptionLane();
            updateMulticamMonitors(false);
          };
          const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        };
        return h;
      };
      pill.append(mkCHandle('clip-trim-l', 'l'), mkCHandle('clip-trim-r', 'r'));
      track.appendChild(pill);
    });
  }

  // ---------------------------------------------------------------------------------------
  // v5.0 audio edit: per-track split, split-all, clip select / delete / fades, vertical zoom
  // ---------------------------------------------------------------------------------------
  function materializeClips(trk) {
    if (!Array.isArray(trk.clips) || trk.clips.length === 0) trk.clips = L.ensureTrackClips(trk, state.duration);
    return trk.clips;
  }
  function findSelectedClip() {
    const sc = state.selectedClip;
    if (!sc || sc.kind !== 'audio') return null;
    const trk = state.tracks.find(t => t.id === sc.trackId);
    if (!trk) return null;
    const clips = Array.isArray(trk.clips) && trk.clips.length ? trk.clips : L.ensureTrackClips(trk, state.duration);
    const clip = clips.find(c => c.id === sc.id);
    return clip ? { trk, clip, clips } : null;
  }
  function updateClipSelectionClasses() {
    const id = state.selectedClip && state.selectedClip.kind === 'audio' ? state.selectedClip.id : null;
    document.querySelectorAll('.aclip-box').forEach(b => b.classList.toggle('selected', !!id && b.dataset.clipId === id));
  }
  function updateClipToolbar() {
    const sel = findSelectedClip();
    const info = $('inspClipLabel') || $('clipSelInfo');
    if (sel) {
      if (info) info.textContent = sel.trk.name + ' · clip ' + L.fmtTime(sel.clip.start, true) + ' → ' + L.fmtTime(sel.clip.start + sel.clip.duration, true);
      if ($('clipFadeInInp') && document.activeElement !== $('clipFadeInInp')) $('clipFadeInInp').value = String(+(sel.clip.fadeIn || 0).toFixed(2));
      if ($('clipFadeOutInp') && document.activeElement !== $('clipFadeOutInp')) $('clipFadeOutInp').value = String(+(sel.clip.fadeOut || 0).toFixed(2));
    } else {
      if (info) info.textContent = 'Click an audio clip (or its ✂) to select it';
      if ($('clipFadeInInp') && document.activeElement !== $('clipFadeInInp')) $('clipFadeInInp').value = '0';
      if ($('clipFadeOutInp') && document.activeElement !== $('clipFadeOutInp')) $('clipFadeOutInp').value = '0';
    }
    if ($('clipFadeInInp')) $('clipFadeInInp').disabled = !sel;
    if ($('clipFadeOutInp')) $('clipFadeOutInp').disabled = !sel;
    if ($('fadeInQuickBtn')) { $('fadeInQuickBtn').disabled = !sel; $('fadeInQuickBtn').title = sel ? 'Fade the selected clip IN over the quick length' : 'Select an audio clip first'; }
    if ($('fadeOutQuickBtn')) { $('fadeOutQuickBtn').disabled = !sel; $('fadeOutQuickBtn').title = sel ? 'Fade the selected clip OUT over the quick length' : 'Select an audio clip first'; }
    if ($('splitClipBtn')) $('splitClipBtn').disabled = state.tracks.length === 0;
    if ($('delClipBtn')) {
      $('delClipBtn').disabled = !sel || sel.clips.length <= 1;
      $('delClipBtn').title = !sel ? 'Select an audio clip first' : (sel.clips.length <= 1 ? 'This is the only clip on the track — split it first, or remove the track with its ×' : 'Delete the selected clip (Del)');
    }
    if ($('inspEmpty')) $('inspEmpty').hidden = !!(sel || state.selectedCamId || state.selectedCueIdx >= 0);
  }
  function selectClip(trackId, clipId) {
    state.selectedClip = clipId ? { kind: 'audio', id: clipId, trackId } : null;
    if (clipId && state.selectedGfxId) { state.selectedGfxId = null; renderGfxList(); renderGfxInspector(); renderGraphicsLane(); }
    if (trackId) state.activeTrackId = trackId;
    updateClipSelectionClasses(); updateTrackSelectionClasses(); updateClipToolbar();
  }
  function selectClipAtTime(trackId, sec) {
    const trk = state.tracks.find(t => t.id === trackId);
    if (!trk || !(state.duration > 0)) return;
    const hit = L.clipAtTime(Array.isArray(trk.clips) && trk.clips.length ? trk.clips : L.ensureTrackClips(trk, state.duration), sec);
    selectClip(trackId, hit ? hit.id : null);
  }
  function pickSplitTrack() {
    const sc = state.selectedClip && state.selectedClip.kind === 'audio' ? state.selectedClip.trackId : null;
    return state.tracks.find(t => t.id === (sc || state.activeTrackId)) || state.tracks.find(t => !t.hidden) || null;
  }
  function setTimelineTool(tool) {
    state.tlTool = tool === 'razor' ? 'razor' : 'select';
    const isR = state.tlTool === 'razor';
    if ($('toolSelectBtn')) { $('toolSelectBtn').classList.toggle('on', !isR); $('toolSelectBtn').setAttribute('aria-pressed', !isR ? 'true' : 'false'); }
    if ($('toolRazorBtn')) { $('toolRazorBtn').classList.toggle('on', isR); $('toolRazorBtn').setAttribute('aria-pressed', isR ? 'true' : 'false'); }
    if ($('tlScroller')) $('tlScroller').classList.toggle('tl-tool-razor', isR);
    if ($('timelineWrap')) $('timelineWrap').classList.toggle('tl-tool-razor', isR);
    if (!isR) hideRazorGuide();
    return state.tlTool;
  }
  function updateRazorGuide(clientX) {
    const guide = $('tlRazorGuide'), tip = $('tlRazorTip'), sc = $('tlScroller');
    if (!guide || !sc || state.tlTool !== 'razor' || state.duration <= 0) return;
    const laneX = clientXToLaneX(clientX);
    if (laneX < 0 || laneX > getTimelineViewportPx()) { guide.hidden = true; return; }
    const v = getTimelineView();
    const sec = L.clamp(TV.xToTime(v, laneX), 0, state.duration);
    const stageX = getTrackHeadWidth() + (sec - v.t0) * v.pps;
    guide.style.left = stageX + 'px';
    guide.hidden = false;
    if (tip) tip.textContent = L.fmtTime(sec, true);
  }
  function hideRazorGuide() {
    const guide = $('tlRazorGuide');
    if (guide) guide.hidden = true;
  }
  function splitTrackAtTime(trackId, sec) {
    const trk = state.tracks.find(t => t.id === trackId) || pickSplitTrack();
    if (!trk || state.duration <= 0) return false;
    const t = L.clamp(Number(sec) || 0, 0, state.duration);
    const r = L.splitTrackClip(trk, t, state.duration);
    if (!r.split) { toast('Click inside a clip of "' + trk.name + '" to split it'); return false; }
    const t0 = performance.now();
    pushUndo();
    trk.clips = r.clips;
    state.activeTrackId = trk.id;
    state.selectedClip = { kind: 'audio', id: r.rightId, trackId: trk.id };
    liveAdoptStructure();               // a split is sample-identical: keep the stream playing, no reseat
    rebuildMasterCache(true);
    refreshTrackRows([trk.id]);
    updateTrackSelectionClasses();
    if (window.__podcastStudio) window.__podcastStudio.lastControlMs = performance.now() - t0;
    toast('Split "' + trk.name + '" at ' + L.fmtTime(t, true) + ' — other tracks untouched');
    return true;
  }
  function splitAllTracksAtTime(sec) {
    if (state.duration <= 0) return 0;
    const t = L.clamp(Number(sec) || 0, 0, state.duration);
    const results = [];
    for (const trk of state.tracks) {
      if (trk.hidden) continue;
      const r = L.splitTrackClip(trk, t, state.duration);
      if (r.split) results.push([trk, r]);
    }
    if (!results.length) { toast('Nothing to split at ' + L.fmtTime(t, true)); return 0; }
    const t0 = performance.now();
    pushUndo();
    for (const [trk, r] of results) trk.clips = r.clips;
    liveAdoptStructure();
    rebuildMasterCache(true);
    refreshTrackRows(results.map(x => x[0].id));
    if (window.__podcastStudio) window.__podcastStudio.lastControlMs = performance.now() - t0;
    toast('Split ' + results.length + ' track' + (results.length === 1 ? '' : 's') + ' at ' + L.fmtTime(t, true));
    return results.length;
  }
  function splitTrackAtPlayhead(trackId) {
    return splitTrackAtTime(trackId, state.playheadSrc);
  }
  function splitSelectedAudioClipAtPlayhead() {   // B key / Split Track button
    const trk = pickSplitTrack();
    if (!trk) return false;
    return splitTrackAtPlayhead(trk.id);
  }
  function splitAllTracksAtPlayhead() {
    return splitAllTracksAtTime(state.playheadSrc);
  }
  function deleteSelectedClip() {
    const sel = findSelectedClip();
    if (!sel) { toast('Select a clip first (click it)'); return false; }
    const r = L.deleteClip(sel.clips, sel.clip.id);
    if (!r.deleted) { toast('"' + sel.trk.name + '" has only one clip — split it first, or remove the track with its ×'); return false; }
    pushUndo();
    sel.trk.clips = r.clips;
    state.selectedClip = null;
    rebuildMasterCache(true);
    renderTimeline();
    toast('Deleted clip from "' + sel.trk.name + '" (Undo brings it back)');
    return true;
  }
  function setSelectedClipFade(edge, sec) {
    const sel = findSelectedClip();
    if (!sel) return false;
    const cur = edge === 'in' ? (sel.clip.fadeIn || 0) : (sel.clip.fadeOut || 0);
    const next = Math.max(0, Number(sec) || 0);
    if (Math.abs(cur - next) < 0.0005) return false;
    pushUndo();
    sel.trk.clips = L.setClipFade(materializeClips(sel.trk), sel.clip.id, edge, next);
    rebuildMasterCache(true);
    refreshTrackRows([sel.trk.id]);
    return true;
  }
  function showTlHint(text) {
    const el = $('tlZoomHint');
    if (!el) return;
    el.textContent = text; el.hidden = false;
    clearTimeout(showTlHint._t);
    showTlHint._t = setTimeout(() => { el.hidden = true; }, 1100);
  }
  function updateStickyOffsets() { return; /* v6.0 uses pure CSS sticky inside #tlScroller */
    const root = document.documentElement.style, tb = $('workspace'), bar = $('tlStickyBar');
    if (tb) root.setProperty('--ws-top', Math.max(0, Math.round(tb.getBoundingClientRect().top)) + 'px');
    if (bar) root.setProperty('--tl-bar-h', bar.offsetHeight + 'px');
  }
  function setTrackHeight(h, opts) {
    opts = opts || {};
    const v = L.clampTrackHeight(h);
    state.trackHeight = v;
    if (opts.user) state.heightTouched = true;
    document.documentElement.style.setProperty('--trk-h', v + 'px');
    const c = $('tracksContainer');
    if (c) { c.classList.toggle('trk-compact', v < 72); c.classList.toggle('trk-tight', v < 60); }
    if ($('trackHeightSlider')) { $('trackHeightSlider').value = String(v); $('trackHeightVal').textContent = v + ' px'; }
    if (opts.hint) showTlHint('↕ Track height ' + v + ' px');
    if (isStudioStep() && state.duration > 0) drawAllPlayheads();
    updateStickyOffsets();
    if (opts.user) { try { localStorage.setItem('ps.trackHeight', String(v)); } catch (_) {} }
    return v;
  }

  // ---- v6.3: dot-and-curve fade overlay (same raised-cosine curve the audio engine uses: lib clipFadeGainAt) ----
  const SVGNS = 'http://www.w3.org/2000/svg';
  /** Path data in a 1000 x 100 box (x = clip width per mille, y = 0 full level .. 100 silence). */
  function fadeCurvePaths(fadeSec, dur, edge) {
    const fw = dur > 0 ? Math.max(0, Math.min(500, (fadeSec / dur) * 1000)) : 0;
    if (fw < 0.05) return { line: '', shade: '' };
    const N = 28, pts = [];
    for (let k = 0; k <= N; k++) {
      const u = k / N, g = 0.5 - 0.5 * Math.cos(Math.PI * u);
      const x = edge === 'in' ? u * fw : 1000 - u * fw;
      pts.push(x.toFixed(2) + ' ' + (100 * (1 - g)).toFixed(2));
    }
    const line = 'M' + pts.join(' L');
    const shade = edge === 'in' ? 'M0 0 L0 100 L' + pts.join(' L') + ' L' + fw.toFixed(2) + ' 0 Z'
      : 'M1000 0 L1000 100 L' + pts.join(' L') + ' L' + (1000 - fw).toFixed(2) + ' 0 Z';
    return { line, shade };
  }
  function fmtFadeTip(edge, sec) { return (edge === 'in' ? 'Fade in: ' : 'Fade out: ') + (sec >= 10 ? sec.toFixed(1) : sec.toFixed(2).replace(/0$/, '')) + 's'; }
  function buildFadeOverlay(clip) {
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'clip-fade-svg');
    svg.setAttribute('viewBox', '0 0 1000 100');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const mk = (cls) => { const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('class', cls); p.setAttribute('vector-effect', 'non-scaling-stroke'); svg.appendChild(p); return p; };
    const shIn = mk('fade-shade in'), shOut = mk('fade-shade out'), lnIn = mk('fade-line in'), lnOut = mk('fade-line out');
    const tip = document.createElement('div');
    tip.className = 'fade-tip mono';
    tip.hidden = true;
    let dots = { in: null, out: null };
    const place = (c) => {
      const dur = Math.max(1e-6, Number(c.duration) || 0);
      for (const edge of ['in', 'out']) {
        const sec = Math.max(0, Math.min(dur * 0.5, Number(edge === 'in' ? c.fadeIn : c.fadeOut) || 0));
        const p = fadeCurvePaths(sec, dur, edge);
        (edge === 'in' ? shIn : shOut).setAttribute('d', p.shade);
        (edge === 'in' ? lnIn : lnOut).setAttribute('d', p.line);
        const d = dots[edge];
        if (d) {
          const pct = (sec / dur) * 100;
          const pos = 'max(8px, calc(' + pct.toFixed(3) + '% - 6px))';
          if (edge === 'in') d.style.left = pos; else d.style.right = pos;
          d.classList.toggle('set', sec > 0.01);
          d.title = (sec > 0.01 ? fmtFadeTip(edge, sec) + ' — drag to change · double-click to remove' : (edge === 'in' ? 'Drag right to fade in' : 'Drag left to fade out'));
          d.setAttribute('aria-valuenow', sec.toFixed(2));
        }
      }
    };
    return {
      svg, tip,
      bindDots(a, b, c) { dots = { in: a, out: b }; place(c); },
      update(c, edge) {
        place(c);
        const dur = Math.max(1e-6, Number(c.duration) || 0);
        const sec = Number(edge === 'in' ? c.fadeIn : c.fadeOut) || 0;
        tip.textContent = fmtFadeTip(edge, sec);
        const pct = Math.min(50, (sec / dur) * 100);
        tip.style.left = edge === 'in' ? 'max(4px, calc(' + pct.toFixed(3) + '% + 10px))' : '';
        tip.style.right = edge === 'out' ? 'max(4px, calc(' + pct.toFixed(3) + '% + 10px))' : '';
        showTlHint(fmtFadeTip(edge, sec));
      }
    };
  }

  function buildClipLayer(trk, waveWrap) {
    if (!(state.duration > 0)) return;
    const layer = document.createElement('div');
    layer.className = 'aclip-layer';
    const clips = L.ensureTrackClips(trk, state.duration);
    clips.forEach((clip, idx) => {
      const box = document.createElement('div');
      box.className = 'aclip-box' + (state.selectedClip && state.selectedClip.id === clip.id ? ' selected' : '');
      box.dataset.clipId = clip.id; box.dataset.trackId = trk.id;
      box.style.left = viewPct(clip.start) + '%';
      box.style.width = ((clip.duration / viewSpan()) * 100) + '%';
      box.title = trk.name + ' clip (' + L.fmtTime(clip.start, true) + ' · ' + clip.duration.toFixed(1) + 's) — drag the top strip to move, edges to trim, orange dots to fade, B to split, Del to delete';
      // v6.3: modern fades — a curved equal-gain fade line with dark shading over the faded part + a round handle
      const fade = buildFadeOverlay(clip);
      box.appendChild(fade.svg);
      const fadeDrag = (e, edge) => {
        if (e.button !== 0) return;
        e.stopPropagation(); e.preventDefault();
        selectClip(trk.id, clip.id);
        materializeClips(trk);
        const origClips = JSON.parse(JSON.stringify(trk.clips));
        const oc = origClips.find(c => c.id === clip.id);
        if (!oc) return;
        const rect = box.getBoundingClientRect();
        const W = Math.max(8, rect.width);
        let pushed = false, last = edge === 'in' ? (oc.fadeIn || 0) : (oc.fadeOut || 0);
        fade.tip.hidden = false;
        box.classList.add('fade-dragging');
        const apply = ev => {
          const rel = edge === 'in' ? (ev.clientX - rect.left) / W : (rect.right - ev.clientX) / W;
          const sec = Math.max(0, Math.min(oc.duration * 0.5, rel * oc.duration));
          const v = sec < oc.duration * 0.004 ? 0 : sec;
          if (!pushed && Math.abs(v - last) < 1e-3) return;
          if (!pushed) { pushUndo(); pushed = true; }
          trk.clips = L.setClipFade(origClips, clip.id, edge, v);
          const cur = trk.clips.find(c => c.id === clip.id) || oc;
          last = edge === 'in' ? (cur.fadeIn || 0) : (cur.fadeOut || 0);
          fade.update(cur, edge);
        };
        const onMove = ev => apply(ev);
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          box.classList.remove('fade-dragging');
          fade.tip.hidden = true;
          if (pushed) { rebuildMasterCache(true); refreshTrackRows([trk.id]); }
          updateClipToolbar();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };
      const drag = (e, mode) => {
        if (e.button !== 0) return;
        e.stopPropagation(); e.preventDefault();
        selectClip(trk.id, clip.id);
        materializeClips(trk);
        const startX = e.clientX, laneW = Math.max(100, waveWrap.getBoundingClientRect().width), dragSpan = viewSpan();
        const origClips = JSON.parse(JSON.stringify(trk.clips));
        const origClip = origClips.find(c => c.id === clip.id);
        if (!origClip) return;
        let pushed = false;
        const onMove = ev => {
          if (!pushed && Math.abs(ev.clientX - startX) < 2) return;
          if (!pushed) { pushUndo(); pushed = true; }
          const dt = ((ev.clientX - startX) / laneW) * dragSpan;
          if (mode === 'trimL') trk.clips = L.trimClip(origClips, clip.id, 'left', dt, state.duration);
          else if (mode === 'trimR') trk.clips = L.trimClip(origClips, clip.id, 'right', dt, state.duration);
          else if (mode === 'fadeIn') {
            trk.clips = L.setClipFade(origClips, clip.id, 'in', (origClip.fadeIn || 0) + dt);
            const cur = trk.clips.find(c => c.id === clip.id);
            if (cur) showTlHint('Fade in: ' + (cur.fadeIn || 0).toFixed(2) + 's');
          }
          else if (mode === 'fadeOut') {
            trk.clips = L.setClipFade(origClips, clip.id, 'out', (origClip.fadeOut || 0) - dt);
            const cur = trk.clips.find(c => c.id === clip.id);
            if (cur) showTlHint('Fade out: ' + (cur.fadeOut || 0).toFixed(2) + 's');
          }
          else if (mode === 'move') trk.clips = L.moveClip(origClips, clip.id, origClip.start + dt);
          scheduleTrackRowRefresh(trk.id);
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          if (pushed) { rebuildMasterCache(true); scheduleTrackRowRefresh(trk.id); }
          updateClipToolbar();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };
      const mk = (cls, mode, title) => { const h = document.createElement('div'); h.className = cls; if (title) h.title = title; h.onpointerdown = e => drag(e, mode); return h; };
      const grab = document.createElement('div');
      grab.className = 'clip-grab'; grab.title = 'Drag to move this clip · click to select · right-click for actions';
      grab.onpointerdown = e => {
        if (state.tlTool === 'razor') {
          e.preventDefault(); e.stopPropagation();
          const sec = L.clamp(TV.xToTime(getTimelineView(), clientXToLaneX(e.clientX)), 0, state.duration);
          if (e.shiftKey) splitAllTracksAtTime(sec); else splitTrackAtTime(trk.id, sec);
          return;
        }
        drag(e, 'move');
      };
      grab.oncontextmenu = e => {
        e.preventDefault(); e.stopPropagation();
        selectClip(trk.id, clip.id);
        const sec = L.clamp(TV.xToTime(getTimelineView(), clientXToLaneX(e.clientX)), 0, state.duration);
        openClipContextMenu(e.clientX, e.clientY, trk, clip, sec);
      };
      const lbl = document.createElement('span');
      lbl.className = 'clip-grab-label';
      lbl.textContent = trk.name + (clips.length > 1 ? ' · ' + (idx + 1) + '/' + clips.length : '') + ' · ' + clip.duration.toFixed(1) + 's';
      grab.appendChild(lbl);
      // v6.1: NO inline × delete button near fade handles — delete via toolbar Delete Clip, Del key, or right-click menu
      const mkDot = edge => {
        const d = document.createElement('div');
        d.className = (edge === 'in' ? 'clip-fade-l' : 'clip-fade-r') + ' fade-dot' + (((edge === 'in' ? clip.fadeIn : clip.fadeOut) || 0) > 0.01 ? ' set' : '');
        d.dataset.edge = edge;
        d.setAttribute('role', 'slider');
        d.setAttribute('aria-label', edge === 'in' ? 'Fade in' : 'Fade out');
        d.onpointerdown = e => fadeDrag(e, edge);
        d.ondblclick = e => { e.stopPropagation(); e.preventDefault(); selectClip(trk.id, clip.id); setSelectedClipFade(edge, 0); };
        return d;
      };
      const dotIn = mkDot('in'), dotOut = mkDot('out');
      fade.bindDots(dotIn, dotOut, clip);
      box.append(grab, mk('clip-trim-l', 'trimL', 'Drag to trim start'), mk('clip-trim-r', 'trimR', 'Drag to trim end'), dotIn, dotOut, fade.tip);
      layer.appendChild(box);
    });
    waveWrap.appendChild(layer);
  }

  let _clipCtxEl = null;
  function closeClipContextMenu() {
    if (_clipCtxEl) { _clipCtxEl.remove(); _clipCtxEl = null; }
  }
  function openClipContextMenu(x, y, trk, clip, sec) {
    closeClipContextMenu();
    const menu = document.createElement('div');
    menu.className = 'clip-ctx-menu';
    menu.style.left = Math.min(window.innerWidth - 190, Math.max(8, x)) + 'px';
    menu.style.top = Math.min(window.innerHeight - 180, Math.max(8, y)) + 'px';
    const addItem = (label, fn, cls) => {
      const b = document.createElement('button');
      b.className = 'clip-ctx-item' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.onclick = () => { closeClipContextMenu(); fn(); };
      menu.appendChild(b);
    };
    addItem('✂ Split at Cursor', () => splitTrackAtTime(trk.id, sec));
    addItem('Fade In (0.5s)', () => { selectClip(trk.id, clip.id); setSelectedClipFade('in', 0.5); });
    addItem('Fade Out (0.5s)', () => { selectClip(trk.id, clip.id); setSelectedClipFade('out', 0.5); });
    addItem('Reset Fades', () => { selectClip(trk.id, clip.id); setSelectedClipFade('in', 0); setSelectedClipFade('out', 0); });
    const sep = document.createElement('div'); sep.className = 'clip-ctx-sep'; menu.appendChild(sep);
    addItem('Delete Clip', () => { selectClip(trk.id, clip.id); deleteSelectedClip(); }, 'danger');
    document.body.appendChild(menu);
    _clipCtxEl = menu;
    setTimeout(() => { window.addEventListener('pointerdown', closeClipContextMenu, { once: true }); }, 0);
  }

  async function addExtraAudioTrack(files, opts) {
    opts = opts || {};
    const list = Array.from(files || []).filter(Boolean);
    if (list.length === 0) return;
    if (state.tracks.length === 0 && !opts.saved) { await handleFiles(list); return; }
    poolAdd(list);
    if (!opts.quiet) setImportBusy(true, 'Adding audio track(s)…');
    try {
      const sr = state.sampleRate || 48000;
      for (const f of list) {
        const key = f.name + '|' + f.size + '|' + sr;
        let d = extraDecodeCache.get(key);
        if (!d) {
          // v6.2 root-cause fix: decode at the SESSION rate and conform (MP4/MOV/M4A at 44.1 kHz in a 48 kHz session played 8.8% fast)
          d = await decodeFileAtRate(f, sr);
          extraDecodeCache.set(key, d);
          if (extraDecodeCache.size > 4) extraDecodeCache.delete(extraDecodeCache.keys().next().value);
        }
        const targetFrames = Math.max(d.totalFrames, Math.round(state.duration * sr));
        const chs = d.channels.map(ch => {
          if (ch.length === targetFrames) return ch;
          const p = new Float32Array(targetFrames);
          p.set(ch.subarray(0, Math.min(ch.length, targetFrames)));
          return p;
        });
        const m = L.computeRmsAndPeakDb(chs[0]);
        const sv = opts.saved || null;
        const id = sv && sv.id && !state.tracks.some(t => t.id === sv.id) ? sv.id : L.uid('trk');
        const trk = {
          id, name: sv ? sv.name : f.name.replace(/\.[^.]+$/, ''), sourceFile: f.name, sourceSize: f.size, relativePath: V.relOf(f), sourceDuration: d.duration,
          sourceChannel1Based: 1, isExtra: true, offsetSec: sv ? Number(sv.offsetSec) || 0 : 0, resampledFrom: d.resampledFrom || null,
          channelCount: chs.length, collapsedDualMono: false, isMainMix: false, isSilent: m.rmsDb < -70,
          hidden: sv ? !!sv.hidden : false, muted: sv ? !!sv.muted : false, solo: sv ? !!sv.solo : false, gainDb: sv ? Number(sv.gainDb) || 0 : 0, autoLevel: sv ? !!sv.autoLevel : false,
          rmsDb: Math.round(m.rmsDb * 10) / 10, peakDb: Math.round(m.peakDb * 10) / 10,
          color: (sv && sv.color) || L.TRACK_COLORS[state.tracks.length % L.TRACK_COLORS.length],
          regions: sv && Array.isArray(sv.regions) ? JSON.parse(JSON.stringify(sv.regions)) : [],
          clips: sv && Array.isArray(sv.clips) && sv.clips.length ? JSON.parse(JSON.stringify(sv.clips)) : [{ id: L.uid('clip'), start: 0, srcStart: 0, duration: d.duration, fadeIn: 0, fadeOut: 0, gainDb: 0 }]
        };
        if (!opts.saved) pushUndo();
        state.tracks.push(trk);
        state.buffers[id] = chs;
        state.peaksCache[id] = L.computeWaveformPeaks(chs, 2400);
        if (d.duration > state.duration && !opts.saved) state.duration = d.duration;
        if (d.resampledFrom && !opts.quiet) toast(f.name + ': resampled ' + (d.resampledFrom / 1000).toFixed(1) + ' → ' + (sr / 1000).toFixed(1) + ' kHz so it plays at its natural speed');
      }
      autoLinkByFilename();
      rebuildMasterCache(true);
      refreshAutoSwitchMicMap();
      if (isStudioStep()) renderTimeline();
      if (!opts.quiet) setImportBusy(false);
      if (!opts.quiet) {
        const linked = list.map(f => state.cameras.find(c => c.filename && V.normKey(c.filename) === V.normKey(f.name))).filter(Boolean);
        toast('Added ' + list.length + ' audio track(s)' + (linked.length ? ' · 🔗 auto-linked to ' + linked.map(c => c.name).join(', ') : ' — link it to a video in the Inspector (🔗)'));
      }
    } catch (err) {
      if (!opts.quiet) setImportBusy(false);
      toast('Add audio track failed: ' + err.message);
      if (opts.saved) throw err;
    }
  }

  function exportAssFile() {
    refreshCaptionCues();
    if (state.captionCuesCache.length === 0) { toast('No caption cues to export'); return ''; }
    const ass = L.exportAss(state.captionCuesCache, { title: state.title, style: state.captions.style });
    const safeName = exportBaseName();
    triggerDownload(new Blob([ass], { type: 'text/plain;charset=utf-8' }), safeName + '.ass');
    toast('Downloaded ' + safeName + '.ass (' + state.captionCuesCache.length + ' styled cues)');
    return ass;
  }


  // =========================================================================
  // v6.2 — Take In/Out trims, sample-rate conform, video↔audio links, .mov preview proxies, snap-to-00:00,
  //         audio-only speaker photos + timed picture/video inserts, Max Hold, robust project save / relink
  // =========================================================================
  const filePool = [];            // every File seen this session (folders, picks, relinks) — used to relink saved projects
  let pendingProject = null;      // deserialized project waiting for its media (Order B: .json first)
  const insertAssets = {};        // insert id -> { el, kind, url }
  const photoAssets = {};         // photo id -> HTMLImageElement
  const extraDecodeCache = new Map();
  function poolAdd(files) {
    for (const f of (files || [])) { if (f && typeof f === 'object' && 'size' in f && !filePool.includes(f)) filePool.push(f); }
    if (filePool.length > 6000) filePool.splice(0, filePool.length - 6000);
  }

  // ---------- 1. Take In / Out ----------
  function takeTrim() { return V.clampTakeTrim(state.takeTrimIn, state.takeTrimOut, state.duration); }
  /** User ripple cuts + take trim regions: what playback, browser export, captions and the Mac Helper all use. */
  function renderCuts() { return V.effectiveCuts(state.cuts, state.duration, state.takeTrimIn, state.takeTrimOut).map(c => ({ id: c.id, start: c.start, end: c.end })); }
  function outAt(src, cuts) { const k = L.computeKeptSegments(state.duration, cuts); return L.mapSourceToOutput(src, k.segments); }
  function shiftOutputItems(delta) {
    if (Math.abs(delta) < 0.0005) return;
    for (const g of (state.graphics || [])) { if (!g.always) g.start = Math.max(0, Math.round((g.start + delta) * 100) / 100); }
    if (Array.isArray(state.customCues)) {
      state.customCues = state.customCues.map(q => Object.assign({}, q, { start: q.start + delta, end: q.end + delta })).filter(q => q.end > 0.05).map(q => Object.assign(q, { start: Math.max(0, q.start) }));
    }
  }
  function setTakeTrim(tIn, tOut, opts) {
    opts = opts || {};
    if (state.duration <= 0) return takeTrim();
    const prev = takeTrim();
    const t = V.clampTakeTrim(tIn, tOut, state.duration);
    if (Math.abs(t.in - prev.in) < 0.0005 && Math.abs(t.out - prev.out) < 0.0005) { renderTakeTrimUi(); return t; }
    if (!opts.noUndo) pushUndo();
    if (Math.abs(t.in - prev.in) > 0.0005) {
      // keep OUTPUT-time items (G1 graphics, edited caption cues) glued to the same picture when the In point moves
      const ref = Math.max(t.in, prev.in) + 0.001;
      const before = outAt(ref, renderCuts());
      state.takeTrimIn = t.in;
      const after = outAt(ref, renderCuts());
      shiftOutputItems(after - before);
    }
    state.takeTrimIn = t.in;
    state.takeTrimOut = t.out >= state.duration - 0.0005 ? null : t.out;
    if (state.playheadSrc < t.in - 0.0005 || state.playheadSrc > t.out + 0.0005) state.playheadSrc = t.in;
    rebuildMasterCache(true);
    renderTakeTrimUi();
    drawAllPlayheads(); updateTimeDisplay();
    updateMulticamMonitors(true);
    if (!opts.light) { renderGraphicsLane(); renderCaptionLane(); }
    return t;
  }
  function resetTakeTrim() { setTakeTrim(0, null); toast('Take length reset to the full recording'); }
  function setTakeInAtPlayhead() { const t = setTakeTrim(state.playheadSrc, takeTrim().out); toast('Take In set at ' + V.fmtTc(t.in)); }
  function setTakeOutAtPlayhead() { const t = setTakeTrim(takeTrim().in, state.playheadSrc); toast('Take Out set at ' + V.fmtTc(t.out)); }

  function renderTakeTrimLayer(w) {
    const layer = $('takeTrimLayer');
    if (!layer) return;
    if (state.duration <= 0) { layer.hidden = true; return; }
    layer.hidden = false;
    const t = takeTrim();
    const xIn = srcTimeToX(t.in, w), xOut = srcTimeToX(t.out, w), x0 = srcTimeToX(0, w), x1 = srcTimeToX(state.duration, w);
    const clampX = x => Math.max(-20, Math.min(w + 20, x));
    const shL = layer.querySelector('.tt-shade.l'), shR = layer.querySelector('.tt-shade.r');
    shL.style.left = clampX(x0) + 'px'; shL.style.width = Math.max(0, clampX(xIn) - clampX(x0)) + 'px';
    shR.style.left = clampX(xOut) + 'px'; shR.style.width = Math.max(0, clampX(x1) - clampX(xOut)) + 'px';
    const hIn = $('takeInHandle'), hOut = $('takeOutHandle');
    hIn.style.left = clampX(xIn) + 'px'; hOut.style.left = clampX(xOut) + 'px';
    hIn.title = 'Take In ' + V.fmtTc(t.in) + ' — drag to start later ([ sets it at the playhead)';
    hOut.title = 'Take Out ' + V.fmtTc(t.out) + ' — drag to stop earlier (] sets it at the playhead)';
    layer.classList.toggle('trimmed', V.isTrimmed(t.in, t.out, state.duration));
    // full-height dim over all lanes
    const shade = $('takeTrimShade');
    if (shade) {
      const head = getTrackHeadWidth();
      shade.style.left = head + 'px'; shade.style.width = w + 'px';
      const a = shade.querySelector('.tt-dim.l'), b = shade.querySelector('.tt-dim.r');
      a.style.left = clampX(x0) + 'px'; a.style.width = Math.max(0, clampX(xIn) - clampX(x0)) + 'px';
      b.style.left = clampX(xOut) + 'px'; b.style.width = Math.max(0, clampX(x1) - clampX(xOut)) + 'px';
    }
  }
  function renderTakeTrimUi() {
    const t = takeTrim();
    const len = V.trimmedDuration(state.cuts, state.duration, t.in, t.out);
    const trimmed = V.isTrimmed(t.in, t.out, state.duration);
    for (const [inId, outId, lenId] of [['takeInInput', 'takeOutInput', 'takeLenLbl'], ['expTakeIn', 'expTakeOut', 'expTakeLen']]) {
      const a = $(inId), b = $(outId), l = $(lenId);
      if (a && document.activeElement !== a) a.value = V.fmtTc(t.in);
      if (b && document.activeElement !== b) b.value = V.fmtTc(t.out);
      if (l) l.textContent = L.fmtTime(len, true) + (trimmed && lenId !== 'takeLenLbl' ? ' (trimmed)' : '');
    }
    if ($('takeTrimBtn')) { $('takeTrimBtn').classList.toggle('trimmed', trimmed); $('takeTrimBtn').title = (trimmed ? 'Take ' + V.fmtTc(t.in) + ' → ' + V.fmtTc(t.out) + ' (trimmed) — ' : 'Take length — ') + 'click to set where this take starts and ends ([ / ] at the playhead, or drag the IN/OUT handles on the ruler)'; }
    if ($('takeTrimResetBtn')) $('takeTrimResetBtn').disabled = !trimmed;
    if ($('expTakeReset')) $('expTakeReset').disabled = !trimmed;
    if ($('expTakeRangeNote')) $('expTakeRangeNote').textContent = trimmed ? ('Exports ' + V.fmtTc(t.in) + ' → ' + V.fmtTc(t.out) + ' only — the file starts exactly at Take In.') : 'Full recording (no take trim).';
    renderTakeTrimLayer(getTimelinePixelWidth());
  }
  function oneFrame() { return 1 / (Number(state.visual && state.visual.multicamFps) || 25); }
  function initTakeTrimUi() {
    const bindTc = (inp, which) => {
      if (!inp) return;
      inp.onchange = () => {
        const v = V.parseTimecode(inp.value);
        if (!isFinite(v)) { toast('Use mm:ss.ss or seconds, e.g. 01:12.50'); renderTakeTrimUi(); return; }
        const t = takeTrim();
        if (which === 'in') setTakeTrim(v, t.out); else setTakeTrim(t.in, v);
        inp.blur();
      };
      inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); inp.dispatchEvent(new Event('change')); } };
    };
    bindTc($('takeInInput'), 'in'); bindTc($('takeOutInput'), 'out');
    bindTc($('expTakeIn'), 'in'); bindTc($('expTakeOut'), 'out');
    if ($('takeSetInBtn')) $('takeSetInBtn').onclick = setTakeInAtPlayhead;
    if ($('takeSetOutBtn')) $('takeSetOutBtn').onclick = setTakeOutAtPlayhead;
    if ($('takeTrimResetBtn')) $('takeTrimResetBtn').onclick = resetTakeTrim;
    if ($('expTakeReset')) $('expTakeReset').onclick = resetTakeTrim;
    if ($('expTakeInNudgeM')) $('expTakeInNudgeM').onclick = () => { const t = takeTrim(); setTakeTrim(t.in - oneFrame(), t.out); };
    if ($('expTakeInNudgeP')) $('expTakeInNudgeP').onclick = () => { const t = takeTrim(); setTakeTrim(t.in + oneFrame(), t.out); };
    if ($('expTakeOutNudgeM')) $('expTakeOutNudgeM').onclick = () => { const t = takeTrim(); setTakeTrim(t.in, t.out - oneFrame()); };
    if ($('expTakeOutNudgeP')) $('expTakeOutNudgeP').onclick = () => { const t = takeTrim(); setTakeTrim(t.in, t.out + oneFrame()); };
    for (const [id, which] of [['takeInHandle', 'in'], ['takeOutHandle', 'out']]) {
      const h = $(id);
      if (!h) continue;
      h.onpointerdown = e => {
        e.preventDefault(); e.stopPropagation();
        stopPlayback();
        pushUndo();
        h.classList.add('dragging');
        const onMove = ev => {
          let sec = L.clamp(TV.xToTime(getTimelineView(), clientXToLaneX(ev.clientX)), 0, state.duration);
          if (!ev.altKey) {
            const pxPerSec = getTimelinePixelWidth() / Math.max(0.001, viewSpan());
            const win = 8 / pxPerSec;
            for (const s of [0, state.duration, state.playheadSrc]) if (Math.abs(sec - s) <= win) sec = s;
          }
          const t = takeTrim();
          if (which === 'in') setTakeTrim(sec, t.out, { noUndo: true, light: true });
          else setTakeTrim(t.in, sec, { noUndo: true, light: true });
        };
        const onUp = () => {
          h.classList.remove('dragging');
          window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp);
          renderTimeline(); renderTakeTrimUi();
        };
        window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
      };
    }
  }

  // ---------- 2. Sample-rate conform (sped-up MP4 audio fix) ----------
  async function resampleChannelsTo(chs, srcSr, dstSr) {
    if (!chs || !chs.length || srcSr === dstSr) return chs;
    try {
      const len = chs[0].length;
      const frames = Math.max(1, Math.round(len * dstSr / srcSr));
      const off = new OfflineAudioContext(chs.length, frames, dstSr);
      const buf = off.createBuffer(chs.length, len, srcSr);
      chs.forEach((c, i) => buf.copyToChannel(c, i));
      const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start(0);
      const out = await off.startRendering();
      const res = [];
      for (let i = 0; i < chs.length; i++) res.push(new Float32Array(out.getChannelData(i)));
      return res;
    } catch (err) {
      console.warn('OfflineAudioContext resample failed, using JS resampler', err);
      return V.resampleChannelsJs(chs, srcSr, dstSr);
    }
  }
  /** Decode any audio / video file and return channels at exactly targetSr (never "as the sound card likes it"). */
  async function decodeFileAtRate(file, targetSr) {
    const d = await decodeSingleFile(file, targetSr);
    return V.conformDecodedToRate(d, targetSr, resampleChannelsTo);
  }

  // ---------- 3. Video ↔ audio links ----------
  function linkedTrackOf(cam) { return cam && cam.linkedAudioTrackId ? state.tracks.find(t => t.id === cam.linkedAudioTrackId) || null : null; }
  function camLinkedTo(trackId) { return state.cameras.find(c => c.linkedAudioTrackId === trackId) || null; }
  function shiftTrackClips(trk, delta) {
    if (!trk || Math.abs(delta) < 0.0005) return;
    const dur = trk.sourceDuration || (state.buffers[trk.id] && state.buffers[trk.id][0] ? state.buffers[trk.id][0].length / state.sampleRate : state.duration);
    if (!Array.isArray(trk.clips) || !trk.clips.length) trk.clips = [{ id: L.uid('clip'), start: 0, srcStart: 0, duration: dur, fadeIn: 0, fadeOut: 0, gainDb: 0 }];
    // clips may start before 00:00 (lossless: sliding back restores the head) — the mixer simply skips t < 0
    for (const c of trk.clips) c.start = Math.round((Number(c.start) + delta) * 1000) / 1000;
    for (const r of (trk.regions || [])) { r.start += delta; r.end += delta; }
  }
  /** Keeps every linked extra audio track (e.g. the MP4's own audio) locked to its camera offset. */
  function reconcileLinkedAudio() {
    let changed = false;
    for (const cam of state.cameras) {
      const trk = linkedTrackOf(cam);
      if (!trk || !trk.isExtra) continue;
      const delta = (Number(cam.offsetSec) || 0) - (Number(trk.offsetSec) || 0);
      if (Math.abs(delta) > 0.0005) { shiftTrackClips(trk, delta); trk.offsetSec = Number(cam.offsetSec) || 0; changed = true; }
    }
    return changed;
  }
  let _linkRebuildTimer = null;
  function afterCamOffsetChange() {
    if (reconcileLinkedAudio()) {
      clearTimeout(_linkRebuildTimer);
      _linkRebuildTimer = setTimeout(() => { rebuildMasterCache(true); if (isStudioStep()) renderTimeline(); }, 40);
    }
  }
  function linkCamToTrack(camId, trackId, opts) {
    opts = opts || {};
    const cam = state.cameras.find(c => c.id === camId);
    if (!cam) return;
    if (!opts.noUndo) pushUndo();
    const prevTrk = linkedTrackOf(cam);
    if (prevTrk && state.micToCam[prevTrk.id] === cam.id && !prevTrk.isExtra) { /* keep mapping: user may still want it */ }
    for (const c of state.cameras) if (c !== cam && trackId && c.linkedAudioTrackId === trackId) c.linkedAudioTrackId = '';
    cam.linkedAudioTrackId = trackId || '';
    const trk = linkedTrackOf(cam);
    if (trk) {
      if (trk.isExtra) {
        // the MP4's own audio shares the camera's clock: align it to the camera once, then keep it locked
        if (opts.alignFromZero !== false && !opts.keepPosition) { trk.offsetSec = trk.offsetSec || 0; }
        reconcileLinkedAudio();
      }
      if (opts.autoSwitch !== false && !trk.isExtra && !trk.isMainMix) state.micToCam[trk.id] = cam.id;
      if (opts.autoSwitch === true) state.micToCam[trk.id] = cam.id;
    }
    rebuildMasterCache(true);
    refreshAutoSwitchMicMap();
    if (isStudioStep()) renderTimeline();
    renderInspector(); renderCameraImportCards();
    if (!opts.quiet) toast(trk ? ('🔗 ' + cam.name + ' linked to "' + trk.name + '"' + (trk.isExtra ? ' — moving the video now moves this audio too' : ' — used for Auto-Switch')) : ('Unlinked ' + cam.name));
  }
  function autoLinkByFilename() {
    for (const trk of state.tracks) {
      if (!trk.isExtra || !trk.sourceFile || camLinkedTo(trk.id)) continue;
      const cam = state.cameras.find(c => !c.linkedAudioTrackId && c.filename && V.normKey(c.filename) === V.normKey(trk.sourceFile));
      if (cam) { cam.linkedAudioTrackId = trk.id; reconcileLinkedAudio(); }
    }
  }
  function buildLinkSelect(cam, cls) {
    const sel = document.createElement('select');
    sel.className = cls || 'link-sel';
    sel.title = 'Link this video to its audio track: sliding / snapping the video moves a linked imported track with it';
    sel.innerHTML = '<option value="">🔗 Link to audio track…</option>';
    for (const t of state.tracks) {
      if (t.hidden && !t.isExtra) continue;
      const o = document.createElement('option');
      o.value = t.id; o.textContent = (t.isExtra ? '⇄ ' : '') + t.name + (t.isMainMix ? ' (Main Mix)' : t.isExtra ? ' (imported)' : '');
      sel.appendChild(o);
    }
    sel.value = cam.linkedAudioTrackId || '';
    sel.onchange = () => { linkCamToTrack(cam.id, sel.value); if (_nudgeCamId === cam.id && $('camNudgePopover') && !$('camNudgePopover').hidden) renderCnpLink(cam); };
    return sel;
  }

  // ---------- 4. Snap video to 00:00 ----------
  function snapCamToZero(camId) {
    const cam = state.cameras.find(c => c.id === camId) || state.cameras.find(c => c.id === state.selectedCamId) || state.cameras[0];
    if (!cam) return;
    pushUndo();
    cam.offsetSec = -Math.round((Number(cam.trimIn) || 0) * 1000) / 1000;
    if (Object.is(cam.offsetSec, -0)) cam.offsetSec = 0;
    cam.syncConfidence = 'Manual'; cam.syncMethod = 'manual';
    propagateCamSyncToTakes();
    afterCamOffsetChange();
    renderCameraImportCards();
    if (isStudioStep()) { renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true); renderInspector(); }
    if ($('cnpVal') && _nudgeCamId === cam.id) $('cnpVal').textContent = (cam.offsetSec >= 0 ? '+' : '') + cam.offsetSec.toFixed(2) + ' s';
    flashSnapGuide();
    toast(cam.name + ' snapped to 00:00.00');
  }
  function showSnapGuide(on) {
    let g = $('tlSnapGuide');
    const stage = $('tlCanvasStage');
    if (!g && stage) { g = document.createElement('div'); g.id = 'tlSnapGuide'; g.className = 'tl-snap-guide'; g.innerHTML = '<span>00:00</span>'; stage.appendChild(g); }
    if (!g) return;
    g.hidden = !on;
    if (on) g.style.left = (getTrackHeadWidth() + srcTimeToX(0, getTimelinePixelWidth())) + 'px';
  }
  function flashSnapGuide() { showSnapGuide(true); clearTimeout(flashSnapGuide._t); flashSnapGuide._t = setTimeout(() => showSnapGuide(false), 700); }

  // ---------- 5. .mov / ProRes / HEVC preview proxies ----------
  function codecHintFor(cam) {
    const c = cam.probe && cam.probe.video && cam.probe.video.codec ? String(cam.probe.video.codec) : '';
    if (/^ap|prores/i.test(c)) return 'Apple ProRes';
    if (/hvc|hev|hevc/i.test(c)) return 'HEVC / H.265';
    if (c) return c.toUpperCase();
    return /\.mov$/i.test(cam.filename || '') ? 'ProRes / 10-bit / HEVC' : 'this codec';
  }
  async function convertCamPreviewViaHelper(cam) {
    if (!cam || !cam.blob) return false;
    if (!state.helper.connected) await checkHelperHealth(true);
    if (!state.helper.connected) { $('helperModal').hidden = false; toast('Start the Mac Helper, then click “Convert Preview” again'); return false; }
    cam.proxyBusy = true; renderCodecBanners(); renderVideoTracks();
    setImportBusy(true, 'Converting ' + cam.filename + ' to a browser-playable H.264 preview via Mac Helper…');
    try {
      const fd = new FormData();
      fd.append('file', cam.originalBlob || cam.blob, cam.filename || 'clip.mov');
      const r = await fetch(state.helper.url + '/api/proxy', { method: 'POST', headers: helperHeaders(false), body: fd });
      if (!r.ok) throw new Error('Helper proxy error ' + r.status);
      const proxyBlob = await r.blob();
      if (!cam.originalBlob) cam.originalBlob = cam.blob;
      try { URL.revokeObjectURL(cam.url); } catch {}
      cam.blob = proxyBlob; cam.url = URL.createObjectURL(proxyBlob);
      cam.videoEl.src = cam.url;
      await new Promise(res => { cam.videoEl.onloadeddata = res; cam.videoEl.onerror = res; setTimeout(res, 8000); });
      if (cam.videoEl.videoWidth > 0) {
        cam.width = cam.videoEl.videoWidth; cam.height = cam.videoEl.videoHeight;
        if (!(cam.duration > 0) && isFinite(cam.videoEl.duration)) cam.duration = cam.videoEl.duration;
        cam.needsProxy = false; cam.proxied = true;
        await seekVideo(cam.videoEl, Math.min(0.5, (cam.videoEl.duration || 1) * 0.2));
        const tc = document.createElement('canvas'); tc.width = 320; tc.height = 180;
        const tctx = tc.getContext('2d'); drawVideoFit(tctx, cam.videoEl, 320, 180, 'cover'); cam.thumbUrl = tc.toDataURL('image/jpeg', 0.8);
        toast('✓ ' + cam.filename + ' now has a playable H.264 preview (the original stays untouched for export)');
      } else throw new Error('preview still not decodable');
      return true;
    } catch (err) {
      toast('Preview conversion failed: ' + err.message);
      return false;
    } finally {
      cam.proxyBusy = false;
      setImportBusy(false);
      renderCodecBanners(); renderCameraImportCards();
      if (isStudioStep()) { renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true); }
    }
  }
  async function handleUndecodableCamera(cam) {
    if (!cam || !cam.needsProxy) return;
    renderCodecBanners();
    try { if (!state.helper.connected) await checkHelperHealth(true); } catch {}
    if (state.helper.connected) await convertCamPreviewViaHelper(cam);
  }
  function renderCodecBanners() {
    const host = $('v62Banners'); if (!host) return;
    for (const el of Array.from(host.querySelectorAll('.codec-banner'))) el.remove();
    for (const cam of state.cameras.filter(c => c.needsProxy)) {
      const b = document.createElement('div');
      b.className = 'v62-banner codec-banner warn'; b.dataset.camId = cam.id;
      b.innerHTML = '<span class="v62-ico">⚠</span><div class="v62-msg"><strong></strong><span class="muted"></span></div>';
      b.querySelector('strong').textContent = cam.filename + ' shows no picture in the browser';
      b.querySelector('.muted').textContent = 'It uses ' + codecHintFor(cam) + ', which Chrome can\'t display (audio and sync still work). Convert a light H.264 preview with the Mac Helper — your original file is still used for the native export.';
      const btn = document.createElement('button');
      btn.className = 'btn-primary btn-xs codec-convert-btn';
      btn.textContent = cam.proxyBusy ? 'Converting…' : (state.helper.connected ? 'Convert Preview via Mac Helper' : 'Connect Mac Helper to Convert Preview');
      btn.disabled = !!cam.proxyBusy;
      btn.onclick = () => convertCamPreviewViaHelper(cam);
      const x = document.createElement('button'); x.className = 'btn-ghost btn-xs'; x.textContent = '✕'; x.title = 'Hide';
      x.onclick = () => b.remove();
      b.append(btn, x);
      host.appendChild(b);
    }
  }

  // ---------- 6. Speaker photos (audio-only) ----------
  function imageFileToDataUrl(file, maxPx, quality) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, maxPx / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.naturalWidth * s)); c.height = Math.max(1, Math.round(img.naturalHeight * s));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', quality || 0.86));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Not a readable picture: ' + file.name)); };
      img.src = url;
    });
  }
  function dataUrlToImage(dataUrl) {
    return new Promise(resolve => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => resolve(null); img.src = dataUrl; });
  }
  async function ensurePhotoAssets() {
    for (const p of state.speakerPhotos) if (!photoAssets[p.id] && p.dataUrl) photoAssets[p.id] = await dataUrlToImage(p.dataUrl);
  }
  function micTracksForPhotos() { return state.tracks.filter(t => !t.hidden && !t.isMainMix && !t.isSilent); }
  async function addSpeakerPhotos(files) {
    const list = Array.from(files || []).filter(f => f && (/^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|heic)$/i.test(f.name)));
    if (!list.length) return;
    poolAdd(list);
    const mics = micTracksForPhotos();
    for (const f of list) {
      try {
        const dataUrl = await imageFileToDataUrl(f, 1600, 0.86);
        const id = L.uid('ph');
        const used = new Set(state.speakerPhotos.map(p => p.trackId).filter(Boolean));
        // best guess: photo name contains the mic/track name, else the next unassigned mic
        const base = f.name.replace(/\.[^.]+$/, '');
        const byName = mics.find(t => !used.has(t.id) && (V.normKey(t.name).includes(V.normKey(base)) || V.normKey(base).includes(V.normKey(t.name))));
        const next = byName || mics.find(t => !used.has(t.id));
        state.speakerPhotos.push({ id, name: base.slice(0, 40), trackId: next ? next.id : '', filename: f.name, size: f.size, relativePath: V.relOf(f), dataUrl });
        photoAssets[id] = await dataUrlToImage(dataUrl);
      } catch (err) { toast(err.message); }
    }
    pushUndo();
    if (state.photoAuto !== false) regeneratePhotoCuts(true);
    afterVisualsChanged();
    toast('Added ' + list.length + ' speaker photo' + (list.length === 1 ? '' : 's') + ' — the picture follows whoever is talking');
  }
  function regeneratePhotoCuts(quiet) {
    const photos = state.speakerPhotos.filter(p => photoAssets[p.id]);
    if (photos.length <= 1) { state.photoCuts = []; renderPhotoLane(); return []; }
    state.photoCuts = V.buildPhotoCuts(L, state.tracks, state.buffers, { sampleRate: state.sampleRate, duration: state.duration }, photos, {
      minHoldSec: Math.min(2.5, Number(state.autoSwitch.minHoldSec) || 1.5), thresholdDb: state.autoSwitch.thresholdDb, maxHoldSec: state.autoSwitch.maxHoldSec || 0
    });
    state.photoAuto = true;
    renderPhotoLane();
    if (!quiet) toast('Speaker photos follow the mics: ' + state.photoCuts.length + ' switch' + (state.photoCuts.length === 1 ? '' : 'es'));
    return state.photoCuts;
  }
  function speakerPhotoAt(srcT) {
    const ph = state.speakerPhotos.filter(p => photoAssets[p.id] && photoAssets[p.id].naturalWidth > 0);
    if (!ph.length) return null;
    const fallback = ph.find(p => !p.trackId) || ph[0];
    if (ph.length === 1 || !state.photoCuts.length) return { photo: fallback, img: photoAssets[fallback.id] };
    const id = V.photoAt(state.photoCuts, srcT, fallback.id);
    const p = ph.find(x => x.id === id) || fallback;
    return { photo: p, img: photoAssets[p.id] };
  }
  function removeSpeakerPhoto(id) {
    pushUndo();
    state.speakerPhotos = state.speakerPhotos.filter(p => p.id !== id);
    delete photoAssets[id];
    state.photoCuts = state.photoCuts.filter(c => c.photoId !== id);
    if (state.photoAuto !== false) regeneratePhotoCuts(true);
    afterVisualsChanged();
  }

  // ---------- 7. Timed picture / video inserts (B-roll) ----------
  function insertById(id) { return state.mediaInserts.find(i => i.id === id) || null; }
  async function attachInsertFile(ins, file) {
    if (!file) return false;
    if (ins.kind === 'video') {
      // v6.3: transparent lower thirds (.mov ProRes 4444 / alpha) — Chrome cannot decode ProRes alpha, so the Mac Helper
      // makes a transparent VP9 .webm preview proxy (yuva420p). The ORIGINAL file stays linked for Native Render.
      let url = '', proxied = false, alphaPreview = false;
      const wantsProxy = ins.alpha || /\.mov$/i.test(file.name);
      if (wantsProxy && state.helper && state.helper.connected) {
        try {
          const pr = await requestAlphaPreviewProxy(file);
          if (pr) { url = URL.createObjectURL(pr.blob); proxied = true; alphaPreview = pr.alpha; }
        } catch (err) { console.warn('alpha preview proxy failed', err); }
      }
      if (!url) url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.src = url; v.muted = true; v.playsInline = true; v.preload = 'auto';
      await new Promise(res => { v.onloadeddata = res; v.onerror = res; setTimeout(res, 6000); });
      v.addEventListener('seeked', () => { if (!state.playing && isStudioStep()) updateMulticamMonitors(false); });
      insertAssets[ins.id] = { el: v, kind: 'video', url, file, ok: v.videoWidth > 0, proxied, alphaPreview };
      if (ins.alpha && !proxied && !(v.videoWidth > 0)) toast('"' + file.name + '": this browser cannot preview ProRes 4444 alpha — start the Mac Helper (v4.5+) for a transparent preview. Native Render uses the original file.');
      if (!(ins.srcDuration > 0) && isFinite(v.duration)) ins.srcDuration = Math.round(v.duration * 1000) / 1000;
      if (!ins.filename) ins.filename = file.name;
      ins.size = file.size; ins.relativePath = V.relOf(file);
      return true;
    }
    if (!ins.dataUrl) ins.dataUrl = await imageFileToDataUrl(file, 1920, 0.88);
    const img = await dataUrlToImage(ins.dataUrl);
    insertAssets[ins.id] = { el: img, kind: 'image', ok: !!img };
    return true;
  }
  async function ensureInsertAssets() {
    for (const ins of state.mediaInserts) {
      if (insertAssets[ins.id]) continue;
      if (ins.kind === 'image' && ins.dataUrl) { const img = await dataUrlToImage(ins.dataUrl); insertAssets[ins.id] = { el: img, kind: 'image', ok: !!img }; }
      else if (ins.kind === 'video') { const f = V.findFileFor({ name: ins.filename, relativePath: ins.relativePath, size: ins.size }, filePool); if (f) await attachInsertFile(ins, f); }
    }
  }
  /** v6.3: POST a video to the Mac Helper /api/proxy with alpha=auto -> transparent VP9 .webm when the source has alpha. */
  async function requestAlphaPreviewProxy(file) {
    const fd = new FormData();
    fd.append('file', file, file.name || 'lower-third.mov');
    fd.append('alpha', 'auto');
    const r = await fetch(state.helper.url + '/api/proxy', { method: 'POST', headers: helperHeaders(false), body: fd });
    if (!r.ok) throw new Error('Helper proxy failed (' + r.status + ')');
    const blob = await r.blob();
    const type = (r.headers.get('Content-Type') || blob.type || '').toLowerCase();
    return { blob, alpha: type.indexOf('webm') >= 0 };
  }
  function addLowerThirdMovs(files) {
    return addMediaInserts(files, { layout: 'overlay', alpha: true, lowerThird: true });
  }
  async function addMediaInserts(files, opts) {
    opts = opts || {};
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return [];
    poolAdd(list);
    pushUndo();
    let at = opts.start != null ? Number(opts.start) : (state.playheadSrc || 0);
    const added = [];
    for (const f of list) {
      const isVideo = /^video\//.test(f.type) || /\.(mp4|mov|m4v|webm)$/i.test(f.name);
      const ins = V.sanitizeInsert({ id: L.uid('ins'), name: (opts.lowerThird ? 'Lower Third · ' : '') + f.name.replace(/\.[^.]+$/, '').slice(0, 40), kind: isVideo ? 'video' : 'image', filename: f.name, size: f.size, relativePath: V.relOf(f), start: at, duration: isVideo ? 6 : 5, layout: opts.layout || 'full', fade: opts.alpha ? 'cut' : 'smooth', fadeSec: opts.alpha ? 0 : 0.4, alpha: !!opts.alpha, lowerThird: !!opts.lowerThird });
      try {
        await attachInsertFile(ins, f);
        if (isVideo && ins.srcDuration > 0) ins.duration = Math.max(0.5, opts.lowerThird ? ins.srcDuration : Math.min(ins.srcDuration, 30));
        if (ins.start + ins.duration > state.duration) ins.start = Math.max(0, state.duration - ins.duration);
        state.mediaInserts.push(ins);
        added.push(ins);
        at = ins.start + ins.duration;
      } catch (err) { toast('Insert skipped: ' + err.message); }
    }
    state.selectedInsertId = added.length ? added[added.length - 1].id : state.selectedInsertId;
    afterVisualsChanged();
    if (added.length) toast('Added ' + added.length + ' insert' + (added.length === 1 ? '' : 's') + ' on B1 at ' + V.fmtTc(added[0].start) + ' — set Start, Duration, Layout and Fade in Media Inserts');
    return added;
  }
  function removeInsert(id) {
    pushUndo();
    state.mediaInserts = state.mediaInserts.filter(i => i.id !== id);
    const a = insertAssets[id]; if (a && a.url) { try { a.el.pause(); URL.revokeObjectURL(a.url); } catch {} }
    delete insertAssets[id];
    if (state.selectedInsertId === id) state.selectedInsertId = null;
    afterVisualsChanged();
  }
  function drawMediaFit(ctx, el, x, y, w, h, mode) {
    const iw = el.videoWidth || el.naturalWidth || 0, ih = el.videoHeight || el.naturalHeight || 0;
    if (!iw || !ih) return false;
    const s = mode === 'fit' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
    const dw = iw * s, dh = ih * s;
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.drawImage(el, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    ctx.restore();
    return true;
  }
  function drawInsertsOnCtx(ctx, W, H, srcT) {
    const act = V.activeInsertsAt(state.mediaInserts, srcT);
    for (const ins of act) {
      const a = insertAssets[ins.id];
      if (!a || !a.el) continue;
      const alpha = V.insertAlpha(ins, srcT);
      const r = V.insertRect(ins.layout, W, H);
      if (ins.layout === 'overlay') {     // v6.3: transparent overlay (pre-rendered lower third) — never a black box
        ctx.save();
        ctx.globalAlpha = alpha;
        drawMediaFit(ctx, a.el, 0, 0, W, H, 'fit');
        ctx.restore();
        continue;
      }
      ctx.save();
      ctx.globalAlpha = alpha;
      if (ins.layout !== 'full') {
        ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = Math.round(W * 0.012);
        ctx.fillStyle = '#000'; ctx.fillRect(r.x, r.y, r.w, r.h);
        ctx.shadowBlur = 0;
      } else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
      drawMediaFit(ctx, a.el, r.x, r.y, r.w, r.h, ins.layout === 'full' && a.kind === 'image' ? 'fit' : 'cover');
      if (ins.layout !== 'full') { ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = Math.max(2, Math.round(W * 0.002)); ctx.strokeRect(r.x, r.y, r.w, r.h); }
      ctx.restore();
    }
  }
  /** Keeps B-roll <video> elements in step with the playhead (preview) — export seeks explicitly. */
  function syncInsertVideos(srcT, forceSeek) {
    for (const ins of state.mediaInserts) {
      if (ins.kind !== 'video') continue;
      const a = insertAssets[ins.id]; if (!a || !a.el) continue;
      const v = a.el;
      const active = srcT >= ins.start - 0.3 && srcT < ins.start + ins.duration;
      const target = L.clamp((ins.srcIn || 0) + (srcT - ins.start), 0, Math.max(0, (v.duration || 0) - 0.03));
      if (state.playing && active && srcT >= ins.start) {
        if (v.paused) { try { v.currentTime = target; } catch {} v.playbackRate = state.playbackRate; v.play().catch(() => {}); }
        else if (Math.abs(v.currentTime - target) > 0.25) { try { v.currentTime = target; } catch {} }
      } else {
        if (!v.paused) v.pause();
        if ((forceSeek || active) && Math.abs(v.currentTime - target) > 0.04 && !v.seeking) { try { v.currentTime = target; } catch {} }
      }
    }
  }
  async function seekInsertVideosForExport(srcT) {
    const jobs = [];
    for (const ins of V.activeInsertsAt(state.mediaInserts, srcT)) {
      const a = insertAssets[ins.id];
      if (ins.kind === 'video' && a && a.el) jobs.push(seekVideo(a.el, (ins.srcIn || 0) + (srcT - ins.start)));
    }
    if (jobs.length) await Promise.all(jobs);
  }
  function hasAudioOnlyVisuals() { return state.cameras.length === 0 && (state.speakerPhotos.length > 0 || state.mediaInserts.length > 0); }
  function updateAudioOnlyMonitor() {
    const panel = $('multicamPanel');
    const show = hasAudioOnlyVisuals();
    if (panel) panel.hidden = !show;
    if ($('audioOnlyMonitorHint')) $('audioOnlyMonitorHint').hidden = show;
    syncInsertVideos(state.playheadSrc, !state.playing);
    if (show) {
      const cv = $('pgmCanvas');
      if (cv) {
        const outT = masterCache ? (L.mapSourceToOutput(state.playheadSrc, masterCache.segments) || 0) : state.playheadSrc;
        drawExportCardFrame(cv.getContext('2d'), cv.width, cv.height, outT);
        const sp = speakerPhotoAt(state.playheadSrc);
        if ($('pgmBadge')) $('pgmBadge').textContent = 'PGM · ' + (sp ? sp.photo.name : 'Audio Card');
      }
    }
    drawFsPreview();
  }
  function afterVisualsChanged() {
    ensurePhotoAssets().then(() => { renderMediaPanel(); renderPhotoLane(); renderInsertLane(); updateMulticamMonitors(true); if (state.step === 'export') { syncExportModeUI(); renderExportPreview(); } });
  }

  function renderMediaPanel() {
    syncMediaPanelOpen();
    const host = $('speakerPhotoList');
    if (host) {
      host.innerHTML = '';
      const mics = micTracksForPhotos();
      if (!state.speakerPhotos.length) {
        const e = document.createElement('div'); e.className = 'gfx-empty'; e.textContent = 'Audio-only episode? Add one picture per speaker — the picture switches to whoever is talking (multitrack mics), with a Wide / Fallback picture for crosstalk and pauses.';
        host.appendChild(e);
      }
      for (const p of state.speakerPhotos) {
        const row = document.createElement('div'); row.className = 'media-row'; row.dataset.photoId = p.id;
        const th = document.createElement('img'); th.className = 'media-thumb'; th.src = p.dataUrl || ''; th.alt = '';
        const name = document.createElement('input'); name.type = 'text'; name.className = 'media-name'; name.value = p.name; name.setAttribute('aria-label', 'Photo name');
        name.onchange = () => { p.name = name.value.trim() || p.name; renderPhotoLane(); };
        const sel = document.createElement('select'); sel.className = 'media-speaker-sel'; sel.setAttribute('aria-label', 'Speaker / mic track');
        sel.innerHTML = '<option value="">Wide / Fallback</option>' + mics.map(t => '<option value="' + t.id + '">🎙 ' + t.name.replace(/[<&>"]/g, '') + '</option>').join('');
        sel.value = p.trackId || '';
        sel.onchange = () => { pushUndo(); p.trackId = sel.value; if (state.photoAuto !== false) regeneratePhotoCuts(true); afterVisualsChanged(); };
        const rm = document.createElement('button'); rm.className = 'btn-ghost btn-xs danger'; rm.textContent = '✕'; rm.title = 'Remove photo';
        rm.onclick = () => removeSpeakerPhoto(p.id);
        row.append(th, name, sel, rm);
        host.appendChild(row);
      }
      if ($('photoAutoBtn')) $('photoAutoBtn').disabled = state.speakerPhotos.length < 2;
      if ($('photoCountLbl')) $('photoCountLbl').textContent = state.speakerPhotos.length ? '(' + state.speakerPhotos.length + ')' : '';
    }
    const ih = $('insertList');
    if (ih) {
      ih.innerHTML = '';
      if (!state.mediaInserts.length) {
        const e = document.createElement('div'); e.className = 'gfx-empty'; e.textContent = 'Show what the podcasters talk about: add pictures (.png/.jpg/.webp) or video clips (.mp4/.mov). Each insert gets a pill on the B1 lane — drag to move, drag the edges to change the duration.';
        ih.appendChild(e);
      }
      for (const ins of state.mediaInserts) {
        const row = document.createElement('div'); row.className = 'media-row insert-row' + (ins.id === state.selectedInsertId ? ' selected' : ''); row.dataset.insertId = ins.id;
        const a = insertAssets[ins.id];
        const th = document.createElement('div'); th.className = 'media-thumb ' + ins.kind;
        if (ins.kind === 'image' && ins.dataUrl) th.style.backgroundImage = 'url("' + ins.dataUrl + '")';
        else th.textContent = a ? '🎞' : '⚠';
        if (ins.kind === 'video' && !a) th.title = 'Video file not linked — use Relink Media';
        const nm = document.createElement('span'); nm.className = 'media-name-lbl'; nm.textContent = ins.name;
        if (ins.alpha) {
          const bd = document.createElement('span'); bd.className = 'alpha-badge';
          bd.textContent = a && a.alphaPreview ? 'α transparent' : 'α';
          bd.title = a && a.alphaPreview ? 'Transparent preview (Mac Helper VP9 alpha proxy) · Native Render composites the original .mov with its alpha' : 'Transparent overlay · Native Render composites the original file with its alpha';
          nm.appendChild(bd);
        }
        const mkNum = (lbl, val, cls, on) => {
          const w = document.createElement('label'); w.className = 'media-field ' + cls;
          const s = document.createElement('span'); s.className = 'muted'; s.textContent = lbl;
          const i = document.createElement('input'); i.type = 'text'; i.value = val; i.className = 'mono';
          i.onchange = () => on(i.value); w.append(s, i); return w;
        };
        const fStart = mkNum('Start', V.fmtTc(ins.start), 'ins-start', v => { const t = V.parseTimecode(v); if (isFinite(t)) { pushUndo(); ins.start = Math.max(0, Math.min(state.duration - 0.2, t)); afterVisualsChanged(); } });
        const fDur = mkNum('Dur (s)', ins.duration.toFixed(1), 'ins-dur', v => { const t = Number(String(v).replace(',', '.')); if (t > 0) { pushUndo(); ins.duration = Math.max(0.2, Math.min(t, ins.kind === 'video' && ins.srcDuration > 0 ? ins.srcDuration - (ins.srcIn || 0) : 3600)); afterVisualsChanged(); } });
        const lay = document.createElement('select'); lay.className = 'ins-layout'; lay.setAttribute('aria-label', 'Insert layout');
        lay.innerHTML = Object.entries(V.INSERT_LAYOUTS).map(([k, v]) => '<option value="' + k + '">' + v + '</option>').join('');
        lay.value = ins.layout; lay.onchange = () => { pushUndo(); ins.layout = lay.value; afterVisualsChanged(); };
        const fade = document.createElement('select'); fade.className = 'ins-fade'; fade.setAttribute('aria-label', 'Insert transition');
        fade.innerHTML = '<option value="smooth">Smooth fade</option><option value="cut">Hard cut</option>';
        fade.value = ins.fade; fade.onchange = () => { pushUndo(); ins.fade = fade.value; afterVisualsChanged(); };
        const go = document.createElement('button'); go.className = 'btn-ghost btn-xs'; go.textContent = '⏵'; go.title = 'Jump to this insert';
        go.onclick = () => { state.selectedInsertId = ins.id; state.playheadSrc = Math.min(state.duration, ins.start + Math.min(0.6, ins.duration / 2)); drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true); renderMediaPanel(); renderInsertLane(); };
        const rm = document.createElement('button'); rm.className = 'btn-ghost btn-xs danger'; rm.textContent = '✕'; rm.title = 'Remove insert';
        rm.onclick = () => removeInsert(ins.id);
        row.onclick = e => { if (e.target.closest('input,select,button')) return; state.selectedInsertId = ins.id; renderMediaPanel(); renderInsertLane(); };
        row.append(th, nm, fStart, fDur, lay, fade, go, rm);
        ih.appendChild(row);
      }
      if ($('insertCountLbl')) $('insertCountLbl').textContent = state.mediaInserts.length ? '(' + state.mediaInserts.length + ')' : '';
    }
    if ($('expVisualsNote')) {
      const n1 = state.speakerPhotos.length, n2 = state.mediaInserts.length;
      $('expVisualsNote').textContent = (n1 ? n1 + ' speaker photo' + (n1 === 1 ? '' : 's') + (n1 > 1 ? ' (switch with the speaker)' : '') : 'No speaker photos') + ' · ' + (n2 ? n2 + ' picture/video insert' + (n2 === 1 ? '' : 's') : 'no inserts');
    }
  }
  function renderPhotoLane() {
    const row = $('photoLaneRow'), track = $('photoLaneTrack');
    if (!row || !track) return;
    const show = state.duration > 0 && state.cameras.length === 0 && state.speakerPhotos.length > 0;
    row.hidden = !show;
    track.innerHTML = '';
    if (!show) return;
    const ph = state.speakerPhotos;
    const segs = state.photoCuts.length ? V.photoSegments(state.photoCuts, state.duration) : [{ start: 0, end: state.duration, photoId: (ph.find(p => !p.trackId) || ph[0]).id }];
    for (const s of segs) {
      const p = ph.find(x => x.id === s.photoId);
      const el = document.createElement('div');
      el.className = 'p1-seg' + (p && !p.trackId ? ' wide' : '');
      el.style.left = viewPct(s.start) + '%';
      el.style.width = Math.max(0.15, ((s.end - s.start) / viewSpan()) * 100) + '%';
      el.dataset.photoId = s.photoId;
      el.title = (p ? p.name : '?') + ' · ' + V.fmtTc(s.start) + ' → ' + V.fmtTc(s.end) + ' — click to choose another picture for this stretch';
      if (p && p.dataUrl) { const th = document.createElement('img'); th.src = p.dataUrl; th.alt = ''; el.appendChild(th); }
      const lb = document.createElement('span'); lb.textContent = p ? p.name : '?'; el.appendChild(lb);
      el.onclick = e => { e.stopPropagation(); openPhotoSegMenu(s, e.clientX, e.clientY); };
      track.appendChild(el);
    }
  }
  function openPhotoSegMenu(seg, x, y) {
    document.querySelectorAll('.p1-menu').forEach(m => m.remove());
    const m = document.createElement('div'); m.className = 'ctx-menu p1-menu'; m.setAttribute('role', 'menu');
    m.style.left = Math.min(window.innerWidth - 220, x) + 'px'; m.style.top = Math.min(window.innerHeight - 220, y + 6) + 'px';
    for (const p of state.speakerPhotos) {
      const b = document.createElement('button'); b.textContent = (p.id === seg.photoId ? '✓ ' : '') + p.name + (p.trackId ? '' : ' (Wide)');
      b.onclick = () => { m.remove(); overridePhotoSegment(seg, p.id); };
      m.appendChild(b);
    }
    document.body.appendChild(m);
    setTimeout(() => window.addEventListener('pointerdown', ev => { if (!m.contains(ev.target)) m.remove(); }, { once: true }), 0);
  }
  function overridePhotoSegment(seg, photoId) {
    pushUndo();
    const segs = state.photoCuts.length ? V.photoSegments(state.photoCuts, state.duration) : [{ start: 0, end: state.duration, photoId }];
    const next = segs.map(s => (Math.abs(s.start - seg.start) < 0.001 ? Object.assign({}, s, { photoId }) : s));
    const cuts = [];
    for (const s of next) { const p = cuts[cuts.length - 1]; if (p && p.photoId === s.photoId) continue; cuts.push({ start: s.start, photoId: s.photoId }); }
    state.photoCuts = cuts;
    state.photoAuto = false;
    renderPhotoLane(); updateMulticamMonitors(true);
    toast('Manual photo override — click “Auto” on P1 to follow the mics again');
  }
  function renderInsertLane() {
    const row = $('insertLaneRow'), track = $('insertLaneTrack');
    if (!row || !track) return;
    const show = state.duration > 0 && (state.mediaInserts.length > 0 || state.step === 'words');
    row.hidden = !show;
    track.innerHTML = '';
    if ($('b1Count')) $('b1Count').textContent = state.mediaInserts.length ? '(' + state.mediaInserts.length + ')' : '';
    if (!show) return;
    for (const ins of state.mediaInserts) {
      const pill = document.createElement('div');
      pill.className = 'b1-pill ' + ins.kind + (ins.id === state.selectedInsertId ? ' selected' : '') + (ins.kind === 'video' && !insertAssets[ins.id] ? ' missing' : '');
      pill.dataset.insertId = ins.id;
      pill.style.left = viewPct(ins.start) + '%';
      pill.style.width = Math.max(0.6, (ins.duration / viewSpan()) * 100) + '%';
      pill.textContent = (ins.kind === 'video' ? '🎞 ' : '🖼 ') + ins.name + (ins.layout !== 'full' ? ' · PiP' : '');
      pill.title = V.fmtTc(ins.start) + ' → ' + V.fmtTc(ins.start + ins.duration) + ' · ' + V.INSERT_LAYOUTS[ins.layout] + ' · ' + (ins.fade === 'cut' ? 'hard cut' : 'smooth fade') + ' — drag to move, drag the edges to trim';
      const lane = track;
      const startDrag = (e, mode) => {
        e.stopPropagation(); e.preventDefault();
        state.selectedInsertId = ins.id;
        const startX = e.clientX, laneW = Math.max(100, lane.getBoundingClientRect().width), span = viewSpan();
        const s0 = ins.start, d0 = ins.duration;
        let moved = false;
        const onMove = ev => {
          if (!moved && Math.abs(ev.clientX - startX) < 3) return;
          if (!moved) { moved = true; pushUndo(); }
          const dt = ((ev.clientX - startX) / laneW) * span;
          if (mode === 'move') ins.start = Math.round(L.clamp(s0 + dt, 0, Math.max(0, state.duration - ins.duration)) * 100) / 100;
          else if (mode === 'l') { const ns = L.clamp(s0 + dt, 0, s0 + d0 - 0.3); ins.start = Math.round(ns * 100) / 100; ins.duration = Math.round((s0 + d0 - ns) * 100) / 100; if (ins.kind === 'video') ins.srcIn = Math.max(0, Math.round(((ins.srcIn || 0) + (ns - s0)) * 100) / 100); }
          else { const maxD = ins.kind === 'video' && ins.srcDuration > 0 ? ins.srcDuration - (ins.srcIn || 0) : state.duration - s0; ins.duration = Math.round(L.clamp(d0 + dt, 0.3, Math.max(0.3, maxD)) * 100) / 100; }
          pill.style.left = viewPct(ins.start) + '%'; pill.style.width = Math.max(0.6, (ins.duration / viewSpan()) * 100) + '%';
          updateMulticamMonitors(true);
        };
        const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); renderMediaPanel(); renderInsertLane(); };
        window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
      };
      pill.onpointerdown = e => { if (e.target !== pill) return; startDrag(e, 'move'); };
      const hl = document.createElement('div'); hl.className = 'b1-h l'; hl.onpointerdown = e => startDrag(e, 'l');
      const hr = document.createElement('div'); hr.className = 'b1-h r'; hr.onpointerdown = e => startDrag(e, 'r');
      pill.append(hl, hr);
      track.appendChild(pill);
    }
  }

  // ---------- 8. Project save / relink ----------
  function takeMediaManifest() {
    const out = [];
    for (const t of (state.takes || [])) {
      for (const d of (t.files || [])) out.push({ kind: 'audio', role: 'takeAudio', name: d.name, relativePath: d.path || '', size: d.size || 0, duration: d.durationSec || 0, ref: t.id });
      for (const c of (t.cams || [])) { const f = clipFileOf(c.clip); if (f) out.push({ kind: 'video', role: 'takeCamera', name: f.name, relativePath: f.path || '', size: f.size || 0, duration: f.durationSec || 0, ref: t.id }); }
    }
    const seen = new Set();
    return out.filter(e => { const k = e.role + '|' + (e.relativePath || e.name) + '|' + e.size; if (seen.has(k)) return false; seen.add(k); return true; });
  }
  function buildProjectJsonObject() {
    const o = JSON.parse(L.serializeProject(state));
    if (isMultiTake()) o.takes = buildTakesProjectObject();
    o.shootMode = state.shootMode || 'auto';
    o.media = V.buildMediaManifest(o).concat(isMultiTake() ? takeMediaManifest() : []);
    return o;
  }
  function manifestOf(proj) {
    if (Array.isArray(proj.media) && proj.media.length) return proj.media;
    const m = V.buildMediaManifest(proj);
    return m;
  }
  function pendingSummary(proj) {
    const res = V.resolveManifest(manifestOf(proj), filePool);
    return res;
  }
  function renderRelinkBanner() {
    const host = $('v62Banners'); if (!host) return;
    let b = $('relinkBanner');
    const proj = pendingProject || pendingTakesProject;
    const missing = proj ? pendingSummary(proj).missing : (state.missingMedia || []);
    if (!proj && !missing.length) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('div'); b.id = 'relinkBanner'; b.className = 'v62-banner relink-banner';
      b.innerHTML = '<span class="v62-ico">🔗</span><div class="v62-msg"><strong id="relinkTitle"></strong><span id="relinkText" class="muted"></span><span id="relinkList" class="relink-list mono"></span></div>' +
        '<button id="relinkFolderBtn" class="btn-primary btn-xs">Relink Media Folder…</button><button id="relinkFilesBtn" class="btn-secondary btn-xs">Pick Files…</button><button id="relinkDismissBtn" class="btn-ghost btn-xs" title="Dismiss">✕</button>';
      host.prepend(b);
      $('relinkFolderBtn').onclick = () => $('relinkFolderInput').click();
      $('relinkFilesBtn').onclick = () => $('relinkFilesInput').click();
      $('relinkDismissBtn').onclick = () => { b.remove(); };
    }
    const title = proj ? ('Project “' + (proj.title || 'Untitled') + '” loaded — media needed') : 'Some project media is still missing';
    $('relinkTitle').textContent = title;
    const summary = V.summarizeMissing(missing);
    $('relinkText').textContent = summary ? ('Missing: ' + summary + '. Pick the project folder (subfolders are scanned) or drop the files anywhere — every cut, offset, trim, grade and link is restored.') : 'Pick the project folder to load the media and restore every edit.';
    $('relinkList').textContent = missing.slice(0, 8).map(m => m.name).join(' · ') + (missing.length > 8 ? ' · +' + (missing.length - 8) + ' more' : '');
  }
  async function hydrateProjectMedia(proj) {
    if (!proj) return [];
    const missing = [];
    // a) extra audio tracks (e.g. audio pulled from an MP4) — re-decoded from the folder, resampled, re-linked
    for (const st of (proj.tracks || []).filter(t => t.isExtra)) {
      if (state.tracks.some(t => t.id === st.id)) continue;
      const f = V.findFileFor({ name: st.sourceFile, relativePath: st.relativePath, size: st.sourceSize }, filePool);
      if (!f) { missing.push({ kind: 'audio', role: 'extraAudio', name: st.sourceFile || st.name }); continue; }
      try { await addExtraAudioTrack([f], { saved: st, quiet: true }); } catch (err) { console.warn('extra audio relink failed', err); missing.push({ kind: 'audio', role: 'extraAudio', name: st.sourceFile }); }
    }
    // b) cameras that are in the project but not loaded yet (single-take sessions)
    if (!isMultiTake()) {
      const extraNames = new Set((proj.tracks || []).filter(t => t.isExtra && t.sourceFile).map(t => V.normKey(t.sourceFile)));
      const insertNames = new Set((proj.mediaInserts || []).filter(i => i.filename).map(i => V.normKey(i.filename)));
      const projCamNames = new Set((proj.cameras || []).map(c => V.normKey(c.filename || '')));
      // folder-first loads import every MP4 as a camera: drop the ones this project uses as extra audio / B-roll
      for (const cam of state.cameras.slice()) {
        const k = V.normKey(cam.filename || '');
        if (!projCamNames.has(k) && (extraNames.has(k) || insertNames.has(k))) { removeCamera(cam.id); undoStack.pop(); }
      }
      let added = 0;
      for (const sc of (proj.cameras || [])) {
        if (state.cameras.some(c => c.id === sc.id && (!sc.filename || V.normKey(c.filename) === V.normKey(sc.filename))) || state.cameras.some(c => sc.filename && V.normKey(c.filename) === V.normKey(sc.filename))) continue;
        const f = V.findFileFor({ name: sc.filename, relativePath: sc.relativePath, size: sc.size }, filePool);
        if (!f) { missing.push({ kind: 'video', role: 'camera', name: sc.filename || sc.name }); continue; }
        if (state.cameras.length >= 5) break;
        await addCameraFromBlob(f, f.name, { id: state.cameras.some(c => c.id === sc.id) ? undefined : sc.id });
        added++;
      }
      if (added || (proj.cameras || []).length) applySavedCamerasToState(proj.cameras, proj.cameraCuts);
    }
    // c) B-roll video inserts
    await ensureInsertAssets();
    for (const ins of state.mediaInserts) if (ins.kind === 'video' && !insertAssets[ins.id]) missing.push({ kind: 'video', role: 'insert', name: ins.filename || ins.name });
    for (const cam of state.cameras) if (cam.linkedAudioTrackId && !state.tracks.some(t => t.id === cam.linkedAudioTrackId)) { /* keep: may arrive with another take */ }
    reconcileLinkedAudio();
    state.missingMedia = missing;
    rebuildMasterCache(true);
    refreshAutoSwitchMicMap();
    if (state.cameras.length) { renderCameraImportCards(); updateMulticamVisibility(); }
    if (isStudioStep()) { renderTimeline(); if (state.cameras.length) { renderMultiviewTiles(); renderCamLane(); renderVideoTracks(); } }
    afterVisualsChanged();
    renderTakeTrimUi();
    renderRelinkBanner();
    return missing;
  }
  /** Order A + B entry point for a loaded .podcast.json */
  async function openProject(proj, filename) {
    const label = proj.title || filename || 'project';
    if (proj.shootMode && ['auto', 'folder', 'time', 'single'].includes(proj.shootMode)) { state.shootMode = proj.shootMode; if ($('takeModeSel')) $('takeModeSel').value = proj.shootMode; }
    if (proj.takes) {
      if (isMultiTake()) {
        const aid = restoreTakesFromProject(proj);
        await activateTake(aid || state.takes[0].id, { force: true, skipCapture: true });
        pendingProject = null; pendingTakesProject = null;
        renderRelinkBanner();
        toast('Loaded takes project "' + label + '" onto the loaded shoot');
        return;
      }
      pendingTakesProject = proj; pendingProject = proj;
      if (state.lastShoot && state.lastShoot.rawFiles && state.lastShoot.rawFiles.length) {
        toast('Re-reading the loaded folder as takes to apply "' + label + '"…');
        await relinkFromFiles(state.lastShoot.rawFiles);
        return;
      }
      renderRelinkBanner();
      toast('Takes project "' + label + '" loaded — click “Relink Media Folder” to pick the shoot folder');
      return;
    }
    if (state.tracks.length > 0) {
      pushUndo();
      applyLoadedProject(proj);
      const missing = await hydrateProjectMedia(proj);
      pendingProject = null;
      renderRelinkBanner();
      toast('Loaded project "' + label + '"' + (missing.length ? ' — still missing ' + V.summarizeMissing(missing) : ' — all media matched'));
      return;
    }
    pendingProject = proj;
    pendingProjectSettings = proj;
    const res = pendingSummary(proj);
    if (filePool.length && res.matched.size && manifestOf(proj).some(e => e.role === 'audio' && res.matched.has(e))) { await relinkFromFiles(filePool.slice()); return; }
    renderRelinkBanner();
    toast('Project "' + label + '" loaded — now pick its media folder (Relink Media Folder) to restore everything');
  }
  /** Order B: .json first, then the folder / files. */
  async function relinkFromFiles(rawFiles) {
    const files = Array.from(rawFiles || []).filter(Boolean);
    poolAdd(files);
    const proj = pendingProject || pendingTakesProject;
    if (!proj) { await handleEpisodeBatch(files); return; }
    const manifest = manifestOf(proj);
    const res = V.resolveManifest(manifest, files);
    let batch;
    if (proj.takes) {
      batch = files.filter(f => !/\.json$/i.test(f.name));
    } else {
      const audio = manifest.filter(e => e.role === 'audio' && res.matched.has(e)).map(e => res.matched.get(e));
      const cams = manifest.filter(e => e.role === 'camera' && res.matched.has(e)).map(e => res.matched.get(e));
      const hasAudioEntries = manifest.some(e => e.role === 'audio');
      if (hasAudioEntries && !audio.length) { renderRelinkBanner(); toast('None of the project\'s audio files are in that selection — pick the folder that holds the recording'); return; }
      batch = hasAudioEntries ? Array.from(new Set(audio.concat(cams))) : files.filter(f => !/\.json$/i.test(f.name));
    }
    pendingProjectSettings = proj.takes ? null : proj;
    if (proj.takes) pendingTakesProject = proj;
    relinkInProgress = true;
    try {
      await handleEpisodeBatch(batch, { relink: true });
    } finally { relinkInProgress = false; }
    if (!proj.takes) {
      if (pendingProjectSettings === proj && state.tracks.length) { applyLoadedProject(proj); pendingProjectSettings = null; }
      await hydrateProjectMedia(proj);
    }
    pendingProject = null; pendingTakesProject = null;
    renderRelinkBanner();
    const missing = state.missingMedia || [];
    toast('Relinked "' + (proj.title || 'project') + '": ' + (manifest.length - res.missing.length) + '/' + manifest.length + ' media files matched' + (missing.length ? ' · missing ' + V.summarizeMissing(missing) : ' · every edit restored'));
  }
  let relinkInProgress = false;
  /** Adopt saved ids for matched loaded tracks so every saved reference (mic map, links, photos, take state) stays valid. */
  function adoptSavedTrackIds(savedTracks) {
    if (!Array.isArray(savedTracks) || !savedTracks.length) return {};
    const map = V.mapSavedToLoaded(savedTracks.filter(s => !s.isExtra), state.tracks.filter(t => !t.isExtra), V.TRACK_KEYS); // savedId -> loadedId
    const loadedToSaved = {};
    for (const [sid, lid] of Object.entries(map)) loadedToSaved[lid] = sid;
    const finalIds = new Set(Object.keys(map));
    const renames = [];
    for (const t of state.tracks) {
      const want = loadedToSaved[t.id] || (finalIds.has(t.id) ? L.uid('trk') : t.id);
      if (want !== t.id) renames.push([t, want]);
    }
    if (!renames.length) return map;
    const tmp = renames.map(([t]) => ({ t, buf: state.buffers[t.id], pk: state.peaksCache[t.id], old: t.id }));
    for (const x of tmp) { delete state.buffers[x.old]; delete state.peaksCache[x.old]; delete state.peakPyramids[x.old]; }
    renames.forEach(([t, want], i) => { t.id = want; state.buffers[want] = tmp[i].buf; if (tmp[i].pk) state.peaksCache[want] = tmp[i].pk; });
    if (state.activeTrackId && !state.tracks.some(t => t.id === state.activeTrackId)) state.activeTrackId = (state.tracks.find(t => !t.hidden && !t.isMainMix) || state.tracks[0]).id;
    liveStems = null;
    return map;
  }
  function adoptSavedCameraIds(savedCams) {
    if (isMultiTake() || !Array.isArray(savedCams) || !savedCams.length) return;
    const map = V.mapSavedToLoaded(savedCams, state.cameras.map(c => ({ id: c.id, filename: c.filename, name: c.name, size: c.originalBlob ? c.originalBlob.size : (c.blob && c.blob.size) })), V.CAMERA_KEYS);
    const loadedToSaved = {};
    for (const [sid, lid] of Object.entries(map)) loadedToSaved[lid] = sid;
    const finalIds = new Set(Object.keys(map));
    const ren = [];
    for (const c of state.cameras) { const want = loadedToSaved[c.id] || (finalIds.has(c.id) ? L.uid('cam') : c.id); if (want !== c.id) ren.push([c, want]); }
    const idMap = {};
    for (const [c, want] of ren) { idMap[c.id] = want; }
    for (const [c, want] of ren) c.id = want;
    if (ren.length) state.cameraCuts = state.cameraCuts.map(cc => Object.assign({}, cc, { camId: idMap[cc.camId] || cc.camId }));
  }

  function v62SnapshotPart() {
    return {
      takeTrimIn: state.takeTrimIn, takeTrimOut: state.takeTrimOut,
      photoCuts: state.photoCuts, photoAuto: state.photoAuto,
      speakerPhotos: state.speakerPhotos.map(p => ({ id: p.id, name: p.name, trackId: p.trackId })),
      mediaInserts: state.mediaInserts.map(i => Object.assign({}, i, { dataUrl: '' })),
      links: state.cameras.map(c => [c.id, c.linkedAudioTrackId || '']),
      maxHoldSec: state.autoSwitch.maxHoldSec || 0
    };
  }
  function v62ApplySnapshot(p) {
    if (!p) return;
    state.takeTrimIn = Number(p.takeTrimIn) || 0; state.takeTrimOut = p.takeTrimOut == null ? null : Number(p.takeTrimOut);
    state.photoCuts = Array.isArray(p.photoCuts) ? p.photoCuts : []; state.photoAuto = p.photoAuto !== false;
    if (Array.isArray(p.speakerPhotos)) {
      const byId = Object.fromEntries(state.speakerPhotos.map(x => [x.id, x]));
      const keep = (photoCacheAll = Object.assign(photoCacheAll, byId));
      state.speakerPhotos = p.speakerPhotos.map(s => keep[s.id] ? Object.assign(keep[s.id], s) : null).filter(Boolean);
    }
    if (Array.isArray(p.mediaInserts)) {
      const byId = Object.fromEntries(state.mediaInserts.map(x => [x.id, x]));
      Object.assign(insertCacheAll, byId);
      state.mediaInserts = p.mediaInserts.map(s => Object.assign({}, s, { dataUrl: (insertCacheAll[s.id] && insertCacheAll[s.id].dataUrl) || s.dataUrl || '' }));
    }
    if (Array.isArray(p.links)) for (const [cid, tid] of p.links) { const c = state.cameras.find(x => x.id === cid); if (c) c.linkedAudioTrackId = tid; }
    state.autoSwitch.maxHoldSec = Number(p.maxHoldSec) || 0;
    if ($('maxHoldInput')) $('maxHoldInput').value = state.autoSwitch.maxHoldSec ? String(state.autoSwitch.maxHoldSec) : '';
    afterVisualsChanged();
    renderTakeTrimUi();
  }
  let photoCacheAll = {};
  const insertCacheAll = {};

  function toggleTakeTrimPop(force) {
    const pop = $('takeTrimPop'), btn = $('takeTrimBtn');
    if (!pop || !btn) return;
    const open = force == null ? pop.hidden : !!force;
    pop.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      renderTakeTrimUi();
      const r = btn.getBoundingClientRect();
      const w = Math.max(420, pop.offsetWidth || 420);
      pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left)) + 'px';
      const below = r.bottom + 6, h = pop.offsetHeight || 80;
      pop.style.top = (below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : below) + 'px';
    }
  }
  function initV62Ui() {
    initTakeTrimUi();
    if ($('takeTrimBtn')) $('takeTrimBtn').onclick = e => { e.stopPropagation(); toggleTakeTrimPop(); };
    document.addEventListener('pointerdown', e => { const pop = $('takeTrimPop'); if (pop && !pop.hidden && !pop.contains(e.target) && e.target !== $('takeTrimBtn') && !$('takeTrimBtn').contains(e.target)) toggleTakeTrimPop(false); }, true);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') { const pop = $('takeTrimPop'); if (pop && !pop.hidden) toggleTakeTrimPop(false); } });
    const onFiles = (inputId, fn) => { const el = $(inputId); if (el) el.onchange = async e => { const files = Array.from(e.target.files || []); e.target.value = ''; if (files.length) { try { await fn(files); } catch (err) { console.error(err); toast(err.message); } } }; };
    onFiles('relinkFolderInput', relinkFromFiles);
    onFiles('relinkFilesInput', relinkFromFiles);
    onFiles('speakerPhotoInput', addSpeakerPhotos);
    onFiles('insertMediaInput', files => addMediaInserts(files));
    if ($('addPhotosBtn')) $('addPhotosBtn').onclick = () => $('speakerPhotoInput').click();
    if ($('addInsertBtn')) $('addInsertBtn').onclick = () => $('insertMediaInput').click();
    onFiles('lowerThirdMovInput', files => addLowerThirdMovs(files));
    if ($('addLowerThirdMovBtn')) $('addLowerThirdMovBtn').onclick = () => $('lowerThirdMovInput').click();
    if ($('gfxAddLtMov')) $('gfxAddLtMov').onclick = () => $('lowerThirdMovInput').click();
    if ($('b1AddBtn')) $('b1AddBtn').onclick = () => $('insertMediaInput').click();
    if ($('tlAddInsertBtn')) $('tlAddInsertBtn').onclick = () => $('insertMediaInput').click();
    if ($('expManageVisualsBtn')) $('expManageVisualsBtn').onclick = () => { setStep('words'); setTimeout(() => { openGfxPanel(true); const el = $('mediaPanel'); if (el) { el.open = true; el.scrollIntoView({ block: 'start' }); } }, 80); };
    if ($('photoAutoBtn')) $('photoAutoBtn').onclick = () => { pushUndo(); regeneratePhotoCuts(false); updateMulticamMonitors(true); };
    if ($('p1AutoBtn')) $('p1AutoBtn').onclick = () => { pushUndo(); regeneratePhotoCuts(false); updateMulticamMonitors(true); };
    if ($('maxHoldInput')) $('maxHoldInput').onchange = () => { const v = Number(String($('maxHoldInput').value).replace(',', '.')); state.autoSwitch.maxHoldSec = v > 0 ? v : 0; if (!(v > 0)) $('maxHoldInput').value = ''; };
    renderMediaPanel();
    renderTakeTrimUi();
  }

  function init() {
    initTransportBar();
    initGraphicsUi();
    initGradeUi();
    initV62Ui();
    $('titleInput').oninput = e => { state.title = e.target.value; $('exportTitleInput').value = state.title; if (state.step === 'export') renderExportPreview(); };
    $('exportTitleInput').oninput = e => { state.title = e.target.value; $('titleInput').value = state.title; renderExportPreview(); };
    $('exportSubtitleInput').oninput = e => { state.subtitle = e.target.value; renderExportPreview(); };

    for (const btn of document.querySelectorAll('.step-btn')) btn.onclick = () => setStep(btn.dataset.step);
    $('goToEditBtn').onclick = () => setStep('sync');
    $('takeModeSel').onchange = e => { regroupTakes(e.target.value).catch(err => { console.error(err); toast('Regroup failed: ' + err.message); }); };
    $('goToExportBtn').onclick = () => setStep('export');

    $('saveProjBtn').onclick = saveProject;
    $('loadProjBtn').onclick = () => $('loadProjInput').click();
    $('loadProjInput').onchange = async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      try {
        applySmartLoadedText(await f.text(), f.name);
      } catch (err) {
        toast('Could not load file: ' + err.message);
      }
    };

    $('helpBtn').onclick = () => { $('helpModal').hidden = false; };
    $('helpCloseBtn').onclick = () => { $('helpModal').hidden = true; };
    $('helpModal').onclick = e => { if (e.target === $('helpModal')) $('helpModal').hidden = true; };

    // Step 1: Audio & Camera Dropzones
    const fdz = $('folderDropZone');
    fdz.onclick = e => { if (e.target !== $('chooseFolderBtn')) $('folderFileInput').click(); };
    fdz.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('folderFileInput').click(); } };
    fdz.ondragover = e => { e.preventDefault(); fdz.classList.add('dragover'); };
    fdz.ondragleave = () => fdz.classList.remove('dragover');
    fdz.ondrop = async e => { e.preventDefault(); e.stopPropagation(); fdz.classList.remove('dragover'); document.body.classList.remove('dragover-body'); handleEpisodeBatch(await extractFilesFromDataTransfer(e.dataTransfer)); };
    $('chooseFolderBtn').onclick = e => { e.stopPropagation(); $('folderFileInput').click(); };
    $('folderFileInput').onchange = async e => { const files = Array.from(e.target.files || []); e.target.value = ''; try { await handleEpisodeBatch(files); } catch (err) { console.error(err); toast('Folder import failed: ' + err.message); } };

    const dz = $('dropZone');
    dz.onclick = () => $('audioFileInput').click();
    dz.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('audioFileInput').click(); } };
    dz.ondragover = e => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = async e => { e.preventDefault(); e.stopPropagation(); dz.classList.remove('dragover'); document.body.classList.remove('dragover-body'); handleEpisodeBatch(await extractFilesFromDataTransfer(e.dataTransfer)); };
    $('chooseFilesBtn').onclick = () => $('audioFileInput').click();
    $('audioFileInput').onchange = e => { const files = Array.from(e.target.files || []); e.target.value = ''; handleFiles(files); };

    const cdz = $('camDropZone');
    cdz.onclick = () => $('camFileInput').click();
    cdz.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('camFileInput').click(); } };
    cdz.ondragover = e => { e.preventDefault(); cdz.classList.add('dragover'); };
    cdz.ondragleave = () => cdz.classList.remove('dragover');
    cdz.ondrop = async e => { e.preventDefault(); e.stopPropagation(); cdz.classList.remove('dragover'); document.body.classList.remove('dragover-body'); handleEpisodeBatch(await extractFilesFromDataTransfer(e.dataTransfer)); };
    $('chooseCamsBtn').onclick = () => $('camFileInput').click();
    $('camFileInput').onchange = e => { const files = Array.from(e.target.files || []); e.target.value = ''; handleCameraFiles(files); };

    let winDragDepth = 0;
    window.addEventListener('dragenter', e => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        winDragDepth++;
        document.body.classList.add('dragover-body');
      }
    });
    window.addEventListener('dragover', e => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
    });
    window.addEventListener('dragleave', () => {
      winDragDepth = Math.max(0, winDragDepth - 1);
      if (winDragDepth === 0) document.body.classList.remove('dragover-body');
    });
    window.addEventListener('drop', async e => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      winDragDepth = 0;
      document.body.classList.remove('dragover-body');
      handleEpisodeBatch(await extractFilesFromDataTransfer(e.dataTransfer));
    });

    $('loadDemoBtn').onclick = loadDemoEpisode;
    $('loadMulticamDemoBtn').onclick = loadMulticamDemo;
    $('syncAllBtnStep1').onclick = syncAllCameras;

    // Step 2: Transport, Edit & Multicam buttons
    $('playBtn').onclick = togglePlay;
    initFsPreview();
    $('skipBackBtn').onclick = () => seekByOutputDelta(-5);
    $('skipFwdBtn').onclick = () => seekByOutputDelta(5);
    $('cutBtn').onclick = performRippleCut;
    if ($('splitBtn')) $('splitBtn').onclick = splitSelectedAudioClipAtPlayhead;
    $('muteRegBtn').onclick = performTrackMuteRegion;
    $('clearSelBtn').onclick = clearSelection;
    $('undoBtn').onclick = undo;
    $('redoBtn').onclick = redo;

    $('mixModeMulti').onclick = () => { state.mixMode = 'multi'; $('mixModeMulti').classList.add('on'); $('mixModeMain').classList.remove('on'); rebuildMasterCache(true); };
    $('mixModeMain').onclick = () => { state.mixMode = 'main'; $('mixModeMain').classList.add('on'); $('mixModeMulti').classList.remove('on'); rebuildMasterCache(true); };
    $('showUnusedChk').onchange = e => { state.showUnused = e.target.checked; renderTimeline(); };
    $('zoomSlider').oninput = e => applyTimelineZoom(Number(e.target.value) || 0);
    if ($('zoomInBtn')) $('zoomInBtn').onclick = () => zoomByStep(1.5);
    if ($('zoomOutBtn')) $('zoomOutBtn').onclick = () => zoomByStep(1 / 1.5);
    $('timelineWrap').addEventListener('wheel', e => {
      const intent = L.timelineWheelIntent(e);
      if (intent === 'v-zoom') {       // ⌥/Alt + wheel = vertical track height
        e.preventDefault();
        const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        setTrackHeight(L.stepTrackHeight(state.trackHeight, d), { user: true, hint: true });
        return;
      }
      if (intent === 'h-zoom') {       // ⌘/Ctrl + wheel or trackpad pinch -> cursor-anchored exponential zoom!
        e.preventDefault();
        _wheelCursorX = L.clamp(clientXToLaneX(e.clientX), 0, getTimelineViewportPx());
        _wheelAccumFactor *= TV.wheelDeltaToRatio(e.deltaY, e.deltaMode, e.ctrlKey);
        if (!_wheelRaf) {
          _wheelRaf = requestAnimationFrame(() => {
            const f = _wheelAccumFactor;
            _wheelAccumFactor = 1;
            _wheelRaf = 0;
            applyZoomFactor(f, _wheelCursorX);
          });
        }
        return;
      }
      // Shift+wheel or horizontal trackpad gesture -> horizontal pan inside #tlScroller (fixes T11)
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        setTimelineScroll(state.scroll + delta, true);
        drawAllPlayheads();
      }
    }, { passive: false });
    $('trackHeightSlider').oninput = e => setTrackHeight(Number(e.target.value), { user: true });
    $('splitClipBtn').onclick = () => { splitSelectedAudioClipAtPlayhead(); $('splitClipBtn').blur(); };
    $('splitAllBtn').onclick = () => { splitAllTracksAtPlayhead(); $('splitAllBtn').blur(); };
    $('delClipBtn').onclick = () => { deleteSelectedClip(); $('delClipBtn').blur(); };
    $('clipFadeInInp').onchange = e => setSelectedClipFade('in', e.target.value);
    $('clipFadeOutInp').onchange = e => setSelectedClipFade('out', e.target.value);
    $('fadeInQuickBtn').onclick = () => { setSelectedClipFade('in', Number($('fadeQuickSel').value)); $('fadeInQuickBtn').blur(); };
    $('fadeOutQuickBtn').onclick = () => { setSelectedClipFade('out', Number($('fadeQuickSel').value)); $('fadeOutQuickBtn').blur(); };
    if ($('toolSelectBtn')) $('toolSelectBtn').onclick = () => { setTimelineTool('select'); $('toolSelectBtn').blur(); };
    if ($('toolRazorBtn')) $('toolRazorBtn').onclick = () => { setTimelineTool('razor'); $('toolRazorBtn').blur(); };
    try {
      const thVer = localStorage.getItem('ps.trackHeightVer');
      if (thVer !== '3') {
        localStorage.setItem('ps.trackHeightVer', '3');
        localStorage.removeItem('ps.trackHeight');
        state.trackHeight = 112;
      } else {
        const th = Number(localStorage.getItem('ps.trackHeight'));
        if (th) { state.heightTouched = true; state.trackHeight = L.clampTrackHeight(th); }
      }
    } catch (_) {}
    setTrackHeight(state.trackHeight);
    window.addEventListener('load', updateStickyOffsets);
    if ($('fitTakeBtn')) $('fitTakeBtn').onclick = () => toggleFitTake();
    if ($('fitAllBtn')) $('fitAllBtn').onclick = () => setTimelineViewMode(true);

    const tlScroller = $('tlScroller');
    if (tlScroller) {
      tlScroller.addEventListener('scroll', () => {
        const v = getTimelineView();
        const nextScr = TV.clampScroll(tlScroller.scrollLeft, v);
        state.scroll = nextScr;
        if (!_programmaticScroll && state.playing && state.followMode !== 'off') {
          state.followPaused = true;
          if ($('tlFollowPausedChip')) $('tlFollowPausedChip').hidden = false;
        }
        if (!_scrollRaf) {
          _scrollRaf = requestAnimationFrame(() => {
            _scrollRaf = 0;
            drawAllPlayheads();
          });
        }
      }, { passive: true });
    }
    attachRulerInteractions($('rulerCanvas'));
    initMinimapInteractions($('tlMinimapCanvas'), false);
    initMinimapInteractions($('gradeMinimapCanvas'), true);
    if ($('tlOffscreenChip')) $('tlOffscreenChip').onclick = () => revealPlayhead();
    if ($('tlFollowPausedChip')) $('tlFollowPausedChip').onclick = () => { state.followPaused = false; $('tlFollowPausedChip').hidden = true; revealPlayhead(); };
    if ($('tlExtendHint')) $('tlExtendHint').onclick = () => setTimelineViewMode(true);

    // Ruler right-click timecode format menu
    const rMenu = $('rulerCtxMenu');
    if (rMenu) {
      for (const b of rMenu.querySelectorAll('[data-tcfmt]')) {
        b.onclick = () => { state.tcFormat = b.dataset.tcfmt; rMenu.hidden = true; drawRuler(getTimelinePixelWidth()); updateOffscreenChip(); };
      }
      document.addEventListener('click', e => {
        if (!rMenu.hidden && !rMenu.contains(e.target)) rMenu.hidden = true;
        const pop = $('camNudgePopover');
        if (pop && !pop.hidden && !pop.contains(e.target) && !(e.target && e.target.closest && e.target.closest('.mv-offset-chip'))) closeCamNudgePopover();
      });
    }

    // Layout preset switcher, Reset, Focus Mode, Drag-to-Swap & Splitters
    if ($('layoutPresetSel')) {
      $('layoutPresetSel').onchange = e => {
        if (!isStudioStep()) return;
        const lay = TV.buildPresetLayout(e.target.value, state.step);
        state.layouts[state.step] = lay;
        TV.saveStepLayout(state.step, lay);
        applyStudioLayout(state.step);
        requestAnimationFrame(() => { renderTimeline(); updateMulticamMonitors(true); });
      };
    }
    if ($('layoutResetBtn')) {
      $('layoutResetBtn').onclick = () => {
        if (!isStudioStep()) return;
        state.focusMode = false;
        state.layouts[state.step] = TV.resetStepLayout(state.step);
        applyStudioLayout(state.step);
        requestAnimationFrame(() => { renderTimeline(); updateMulticamMonitors(true); });
        toast('Layout reset to default');
      };
    }
    if ($('focusModeBtn')) {
      $('focusModeBtn').onclick = () => {
        if (!isStudioStep()) return;
        state.focusMode = !state.focusMode;
        applyStudioLayout(state.step);
        requestAnimationFrame(() => renderTimeline());
      };
    }
    // Drag-to-swap panel headers + swap button + collapse tabs
    let _dragSlot = null;
    for (const head of document.querySelectorAll('.panel-head[data-panel-head]')) {
      head.addEventListener('dragstart', e => {
        const slot = head.closest('.panel-slot');
        _dragSlot = slot ? slot.dataset.slot : null;
        if (e.dataTransfer && _dragSlot) e.dataTransfer.setData('text/plain', _dragSlot);
      });
    }
    for (const slot of document.querySelectorAll('.panel-slot[data-slot]')) {
      slot.addEventListener('dragover', e => {
        if (!_dragSlot || _dragSlot === slot.dataset.slot || slot.dataset.slot === 'C') return;
        e.preventDefault();
        slot.classList.add('drag-over');
      });
      slot.addEventListener('dragleave', () => slot.classList.remove('drag-over'));
      slot.addEventListener('drop', e => {
        e.preventDefault();
        slot.classList.remove('drag-over');
        const from = _dragSlot; _dragSlot = null;
        if (!from || !isStudioStep()) return;
        const res = TV.swapSlots(getStepLayout(state.step), from, slot.dataset.slot);
        if (!res.ok) { toast(res.reason); return; }
        state.layouts[state.step] = res.layout;
        TV.saveStepLayout(state.step, res.layout);
        applyStudioLayout(state.step);
        requestAnimationFrame(() => { renderTimeline(); updateMulticamMonitors(true); });
      });
    }
    for (const btn of document.querySelectorAll('.panel-swap-btn')) {
      btn.onclick = () => {
        if (!isStudioStep()) return;
        const slot = btn.closest('.panel-slot');
        if (!slot) return;
        const from = slot.dataset.slot;
        const to = from === 'A' ? 'B' : 'A';
        const res = TV.swapSlots(getStepLayout(state.step), from, to);
        if (!res.ok) { toast(res.reason); return; }
        state.layouts[state.step] = res.layout;
        TV.saveStepLayout(state.step, res.layout);
        applyStudioLayout(state.step);
        requestAnimationFrame(() => { renderTimeline(); updateMulticamMonitors(true); });
      };
    }
    const toggleSlotCollapse = slotKey => {
      if (!isStudioStep()) return;
      const lay = getStepLayout(state.step);
      if (!lay.slots[slotKey]) return;
      lay.collapsed = lay.collapsed || {};
      lay.collapsed[slotKey] = !lay.collapsed[slotKey];
      TV.saveStepLayout(state.step, lay);
      applyStudioLayout(state.step);
      requestAnimationFrame(() => renderTimeline());
    };
    for (const btn of document.querySelectorAll('.panel-collapse-btn')) {
      btn.onclick = () => toggleSlotCollapse(btn.dataset.collapseSlot || 'D');
    }
    if ($('tabSlotB')) $('tabSlotB').onclick = () => toggleSlotCollapse('B');
    if ($('tabSlotD')) $('tabSlotD').onclick = () => toggleSlotCollapse('D');

    // Resizable Splitters (mouse + keyboard + dblclick reset, spec §4.3)
    const initSplitter = (el, dir) => {
      if (!el) return;
      let dragging = false;
      el.addEventListener('pointerdown', e => { dragging = true; el.classList.add('dragging'); el.setPointerCapture(e.pointerId); });
      el.addEventListener('pointermove', e => {
        if (!dragging || !isStudioStep()) return;
        const lay = getStepLayout(state.step);
        if (dir === 'v') {
          const r = $('studioTopRow').getBoundingClientRect();
          lay.splitLeft = TV.clamp((e.clientX - r.left) / Math.max(1, r.width), 0.24, 0.78);
        } else {
          const r = $('studioGrid').getBoundingClientRect();
          lay.splitTop = TV.clamp((e.clientY - r.top) / Math.max(1, r.height), 0.20, 0.78);
        }
        applyStudioLayout(state.step);
      });
      el.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false; el.classList.remove('dragging');
        if (isStudioStep()) { TV.saveStepLayout(state.step, getStepLayout(state.step)); renderTimeline(); }
      });
      el.addEventListener('dblclick', () => {
        if (!isStudioStep()) return;
        const def = TV.buildPresetLayout(getStepLayout(state.step).preset, state.step);
        const lay = getStepLayout(state.step);
        if (dir === 'v') lay.splitLeft = def.splitLeft; else lay.splitTop = def.splitTop;
        TV.saveStepLayout(state.step, lay);
        applyStudioLayout(state.step);
        renderTimeline();
      });
      el.addEventListener('keydown', e => {
        if (!isStudioStep()) return;
        const lay = getStepLayout(state.step);
        const step = 0.03;
        if (dir === 'v' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          lay.splitLeft = TV.clamp(lay.splitLeft + (e.key === 'ArrowRight' ? step : -step), 0.24, 0.78);
          TV.saveStepLayout(state.step, lay); applyStudioLayout(state.step); renderTimeline();
        } else if (dir === 'h' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault();
          lay.splitTop = TV.clamp(lay.splitTop + (e.key === 'ArrowDown' ? step : -step), 0.20, 0.78);
          TV.saveStepLayout(state.step, lay); applyStudioLayout(state.step); renderTimeline();
        }
      });
    };
    initSplitter($('splitV'), 'v');
    initSplitter($('splitH'), 'h');

    // Clean Limiter Dynamics controls
    $('masterModeSel').onchange = e => {
      pushUndo();
      state.mastering.masterMode = e.target.value;
      $('targetLufsWrap').hidden = state.mastering.masterMode !== 'lufs';
      rebuildMasterCache(true);
    };
    let makeupUndo = false;
    $('makeupSlider').oninput = e => {
      if (!makeupUndo) { pushUndo(); makeupUndo = true; }
      state.mastering.makeupDb = Number(e.target.value) || 0;
      $('makeupVal').textContent = (state.mastering.makeupDb >= 0 ? '+' : '') + state.mastering.makeupDb.toFixed(1) + ' dB';
      mixerChanged();
    };
    $('makeupSlider').onchange = () => { makeupUndo = false; };
    $('matchPeakBtn').onclick = () => {
      if (!masterCache || masterCache.inputPeakDb <= -110) return;
      pushUndo();
      const targetGain = L.clamp((state.mastering.truePeakCeilingDb || -1.0) - masterCache.inputPeakDb, -12, 12);
      state.mastering.makeupDb = Math.round(targetGain * 2) / 2;
      syncMasteringControls();
      rebuildMasterCache(true);
      toast('Matched peak headroom cleanly (' + (state.mastering.makeupDb >= 0 ? '+' : '') + state.mastering.makeupDb.toFixed(1) + ' dB)');
    };
    $('ceilingSel').onchange = e => { pushUndo(); state.mastering.truePeakCeilingDb = Number(e.target.value); rebuildMasterCache(true); };
    $('targetLufsSel').onchange = e => { pushUndo(); state.mastering.targetLufs = Number(e.target.value); rebuildMasterCache(true); };
    $('hpfChk').onchange = e => { pushUndo(); state.mastering.highPass80 = e.target.checked; rebuildMasterCache(true); };

    // Multicam buttons
    $('syncAllBtn').onclick = syncAllCameras;
    $('autoSwitchToggleBtn').onclick = () => {
      const p = $('autoSwitchPanel');
      p.hidden = !p.hidden;
      if (!p.hidden) refreshAutoSwitchMicMap();
    };
    $('closeAutoSwitchBtn').onclick = () => { $('autoSwitchPanel').hidden = true; };
    $('runAutoSwitchBtn').onclick = runAutoSwitch;
    $('resetCamCutsBtn').onclick = () => {
      if (state.cameras.length === 0) return;
      pushUndo();
      state.cameraCuts = [{ id: L.uid('cc'), start: 0, camId: state.cameras[0].id }];
      renderCamLane();
      updateMulticamMonitors(false);
      toast('Reset camera cuts to Cam 1');
    };

    // Step 3: Export controls
    $('exportModeMulti').onclick = () => { state.exportMode = 'multicam'; syncExportModeUI(); renderExportPreview(); };
    $('exportModeCard').onclick = () => { state.exportMode = 'card'; syncExportModeUI(); renderExportPreview(); };

    for (const sw of document.querySelectorAll('#bgPresets .swatch')) {
      sw.onclick = () => {
        state.visual.bgPreset = sw.dataset.preset;
        for (const b of document.querySelectorAll('#bgPresets .swatch')) b.classList.toggle('on', b === sw);
        renderExportPreview();
      };
    }
    $('bgUploadBtn').onclick = () => $('bgFileInput').click();
    $('bgFileInput').onchange = e => { loadImageFile(e.target.files[0], img => { state.visual.bgImage = img; $('bgClearBtn').hidden = false; renderExportPreview(); }); e.target.value = ''; };
    $('bgClearBtn').onclick = () => { state.visual.bgImage = null; $('bgClearBtn').hidden = true; renderExportPreview(); };
    $('bgFitSel').onchange = e => { state.visual.bgFit = e.target.value; renderExportPreview(); };

    $('logoUploadBtn').onclick = () => $('logoFileInput').click();
    $('logoFileInput').onchange = e => { loadImageFile(e.target.files[0], img => { state.visual.logoImage = img; $('logoClearBtn').hidden = false; renderExportPreview(); }); e.target.value = ''; };
    $('logoClearBtn').onclick = () => { state.visual.logoImage = null; $('logoClearBtn').hidden = true; renderExportPreview(); };
    $('logoPosSel').onchange = e => { state.visual.logoPos = e.target.value; renderExportPreview(); };
    $('logoSizeSlider').oninput = e => { state.visual.logoSize = Number(e.target.value); $('logoSizeVal').textContent = state.visual.logoSize + '%'; renderExportPreview(); };
    $('logoOpacitySlider').oninput = e => { state.visual.logoOpacity = Number(e.target.value); $('logoOpacityVal').textContent = state.visual.logoOpacity + '%'; renderExportPreview(); };
    $('showTextChk').onchange = e => { state.visual.showText = e.target.checked; renderExportPreview(); };
    $('showWaveChk').onchange = e => { state.visual.showWaveform = e.target.checked; renderExportPreview(); };
    $('previewScrub').oninput = renderExportPreview;
    $('mp4ResSel').onchange = e => { state.visual.resolution = Number(e.target.value); };
    $('mcFpsSel').onchange = e => { state.visual.multicamFps = Number(e.target.value); };
    $('wavBitSel').onchange = e => { state.visual.wavBitDepth = Number(e.target.value); };

    $('exportMp4Btn').onclick = async () => {
      $('exportMp4Btn').disabled = true; $('exportWavBtn').disabled = true;
      try {
        const res = await exportMp4();
        if (res) toast('Exported ' + res.filename + ' (' + res.width + '×' + res.height + ')');
      } catch (err) { console.error(err); toast('MP4 export failed: ' + err.message); }
      finally { $('exportMp4Btn').disabled = false; $('exportWavBtn').disabled = false; }
    };
    $('exportCancelBtn').onclick = () => { if (exportSignal) { exportSignal.cancelled = true; $('exportProgText').textContent = 'Cancelling…'; } };
    $('exportWavBtn').onclick = () => { try { exportWav(); } catch (err) { toast('WAV export failed: ' + err.message); } };

    // Keyboard shortcuts (including live 1-5 multicam switching!)
    window.addEventListener('keydown', e => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
      if (!isStudioStep()) return;

      // Live 1-5 camera switching!
      if (!e.metaKey && !e.ctrlKey && !e.altKey && /^[1-5]$/.test(e.key) && state.cameras.length > 0) {
        const idx = Number(e.key) - 1;
        if (state.cameras[idx]) { e.preventDefault(); recordCameraSwitch(state.cameras[idx].id); return; }
      }

      if (e.code === 'Space') { /* handled by the capture-phase Space handler (initTransportBar) */ }
      else if (e.altKey && /^[0-5]$/.test(e.key)) {
        e.preventDefault();
        const presetMap = { '1': 'guided', '2': 'focus', '3': 'monitor', '4': 'transcript', '5': 'mixer' };
        if (e.key === '0') { if ($('layoutResetBtn')) $('layoutResetBtn').click(); }
        else if ($('layoutPresetSel')) { $('layoutPresetSel').value = presetMap[e.key]; $('layoutPresetSel').dispatchEvent(new Event('change')); }
      }
      else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        const cam = state.cameras.find(c => c.id === state.selectedCamId) || state.cameras[0];
        if (cam) {
          e.preventDefault(); pushUndo();
          cam.offsetSec = Math.round((cam.offsetSec + (e.key === 'ArrowRight' ? 0.04 : -0.04)) * 1000) / 1000;
          afterCamOffsetChange();
          renderMultiviewTiles(); renderVideoTracks(); updateMulticamMonitors(true); renderInspector();
        }
      }
      else if (e.key === 'Home') { e.preventDefault(); seekToStart(); revealPlayhead(); }
      else if (e.key === 'End') { e.preventDefault(); state.playheadSrc = Math.max(0, state.duration - 0.01); revealPlayhead(); drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true); }
      else if (e.key === 'PageUp' || e.key === 'PageDown') {
        e.preventDefault();
        const v = getTimelineView();
        setTimelineScroll(state.scroll + (e.key === 'PageDown' ? v.viewportPx * 0.9 : -v.viewportPx * 0.9), true);
        drawAllPlayheads();
      }
      else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        if (e.altKey) setTimelineViewMode(true);
        else if (e.shiftKey) zoomToSelectionOrPlayhead();
        else toggleFitTake();
      }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomByStep(1.5); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomByStep(1 / 1.5); }
      else if (e.key === 'g' || e.key === 'G') { e.preventDefault(); if (e.shiftKey) cycleFollowMode(); else revealPlayhead(); }
      else if (e.key === 'Tab') { e.preventDefault(); if ($('focusModeBtn')) $('focusModeBtn').click(); }
      else if (e.key === '[' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setTakeInAtPlayhead(); }
      else if (e.key === ']' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setTakeOutAtPlayhead(); }
      else if (e.key === '}') { e.preventDefault(); const lay = getStepLayout(state.step); if (lay.slots.B) { lay.collapsed.B = !lay.collapsed.B; TV.saveStepLayout(state.step, lay); applyStudioLayout(state.step); renderTimeline(); } }
      else if (e.key === '\\') { e.preventDefault(); const lay = getStepLayout(state.step); if (lay.slots.D) { lay.collapsed.D = !lay.collapsed.D; TV.saveStepLayout(state.step, lay); applyStudioLayout(state.step); renderTimeline(); } }
      else if (e.key === ',') { e.preventDefault(); stepFrames(-1); revealPlayhead(); }
      else if (e.key === '.') { e.preventDefault(); stepFrames(1); revealPlayhead(); }
      else if (e.key === 'k' || e.key === 'K') { e.preventDefault(); shuttlePause(); }
      else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); shuttleForward(); revealPlayhead(); }
      else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); seekByOutputDelta(-5); revealPlayhead(); updateTransportUi(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); seekByOutputDelta(e.shiftKey ? -5 : -1); revealPlayhead(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); seekByOutputDelta(e.shiftKey ? 5 : 1); revealPlayhead(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        const hasSel = state.selection && state.selection.end - state.selection.start >= 0.03;
        if (!hasSel && state.selectedGfxId && gfxItem(state.selectedGfxId)) deleteGfx(state.selectedGfxId);
        else if (!hasSel && state.selectedClip && state.selectedClip.kind === 'audio') deleteSelectedClip();
        else performRippleCut();
      }
      else if (e.key === 'm' || e.key === 'M') { e.preventDefault(); performTrackMuteRegion(); }
      else if (e.key === 'b' || e.key === 'B') { e.preventDefault(); if (e.shiftKey) splitAllTracksAtPlayhead(); else splitSelectedAudioClipAtPlayhead(); }
      else if ((e.key === 'v' || e.key === 'V') && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); setTimelineTool('select'); }
      else if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); setTimelineTool('razor'); }
      else if (e.key === 'Escape') { e.preventDefault(); if (state.tlTool === 'razor') setTimelineTool('select'); else if (pgmFloat.on) setPgmFloating(false); else clearSelection(); }
    });

    window.addEventListener('resize', () => {
      if (isStudioStep() && state.tracks.length > 0) renderTimeline();
      updateStickyOffsets();
    });

    if ('serviceWorker' in navigator && /^https?:/.test(location.protocol)) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }

    // Phase 3 & 4 Event Listeners
    $('helperBtn').onclick = () => { $('helperModal').hidden = false; checkHelperHealth(true); };
    $('helperCloseBtn').onclick = () => { $('helperModal').hidden = true; };
    $('helperModal').onclick = e => { if (e.target === $('helperModal')) $('helperModal').hidden = true; };
    $('helperReconnectBtn').onclick = () => checkHelperHealth(false);
    $('genProxiesBtn').onclick = generateProxiesViaHelper;
    $('exportHelperBtn').onclick = renderViaHelper;

    $('transcriptToggleBtn').onclick = () => {
      if (state.step !== 'words') { setStep('words'); return; }
      $('transcriptPanel').hidden = false;
      $('graphicsPanel').hidden = true;
      $('transcriptToggleBtn').classList.add('on'); $('transcriptToggleBtn').setAttribute('aria-pressed', 'true');
      $('gfxToggleBtn').classList.remove('on'); $('gfxToggleBtn').setAttribute('aria-pressed', 'false');
      renderTranscriptPanel();
    };
    initTranscriptEditorUi();
    $('trTranscribeBtn').onclick = transcribeAuto;
    initSttUi();
    $('trImportBtn').onclick = () => $('trImportInput').click();
    $('trImportInput').onchange = async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      try {
        pushUndo();
        state.transcript = L.parseTranscriptText(await f.text());
        state.trSelection = null;
        refreshCaptionCues();
        $('transcriptPanel').hidden = false;
        renderTranscriptPanel();
        toast('Imported ' + state.transcript.words.length + ' words from ' + f.name);
      } catch (err) { toast('Transcript import failed: ' + err.message); }
    };
    $('trCutBtn').onclick = cutSelectedTranscriptWords;
    $('capStyleSel').onchange = e => { state.captions.style = e.target.value; syncCaptionControls(); updateMulticamMonitors(false); if (state.step === 'export') renderExportPreview(); };
    $('exportCapStyleSel').onchange = e => { state.captions.style = e.target.value; syncCaptionControls(); renderExportPreview(); };
    $('capBurnChk').onchange = e => { state.captions.burnIn = e.target.checked; syncCaptionControls(); updateMulticamMonitors(false); if (state.step === 'export') renderExportPreview(); };
    $('exportBurnChk').onchange = e => { state.captions.burnIn = e.target.checked; syncCaptionControls(); renderExportPreview(); };
    $('exportSrtBtn').onclick = exportSrtFile;
    $('exportVttBtn').onclick = exportVttFile;
    $('exportPdfBtn').onclick = exportTranscriptPdf;
    $('trPdfBtn').onclick = exportTranscriptPdf;
    $('exportOtioBtn').onclick = exportResolveOtioFile;
    $('exportFcpxmlBtn').onclick = exportResolveFcpxmlFile;
    if ($('resolveFpsSel')) $('resolveFpsSel').onchange = updateResolveCaptionNote;
    if ($('exportAssBtn')) $('exportAssBtn').onclick = exportAssFile;
    if ($('exportTxtBtn')) $('exportTxtBtn').onclick = () => exportTranscriptTxtFile(false);
    if ($('exportTxtPlainBtn')) $('exportTxtPlainBtn').onclick = () => exportTranscriptTxtFile(true);
    if ($('exportTrJsonBtn')) $('exportTrJsonBtn').onclick = exportTranscriptJsonFile;
    if ($('exportPremiereBtn')) $('exportPremiereBtn').onclick = () => exportPremiereXmlFile().catch(err => { console.error(err); toast('Premiere export failed: ' + err.message); });

                    $('splitClipBtn').onclick = splitSelectedAudioClipAtPlayhead;
    $('syncWaveToggleBtn').onclick = () => {
      state.showSyncWave = !state.showSyncWave;
      $('syncWaveToggleBtn').classList.toggle('on', state.showSyncWave);
      renderVideoTracks();
    };
    $('addVideoTrackBtn').onclick = () => $('addVideoTrackInput').click();
    $('addVideoTrackInput').onchange = e => { const files = Array.from(e.target.files || []); e.target.value = ''; handleCameraFiles(files); };
    $('addAudioTrackBtn').onclick = () => $('addAudioTrackInput').click();
    $('autoLevelMicsBtn').onclick = () => { autoLevelMics(); };
    initPgmFloat();
    $('addAudioTrackInput').onchange = e => { const files = Array.from(e.target.files || []); e.target.value = ''; addExtraAudioTrack(files); };
    $('addCaptionCueBtn').onclick = () => {
      pushUndo();
      const editable = ensureEditableCues();
      const outT = masterCache ? (L.mapSourceToOutput(state.playheadSrc, masterCache.segments) || 0) : state.playheadSrc;
      const cue = { id: L.uid('cue'), start: Math.round(outT * 100) / 100, end: Math.round((outT + 2.5) * 100) / 100, text: 'Nieuwe ondertitel…', style: state.captions.style || 'studio', pos: 'bottom', fontSize: 44, anim: 'none' };
      editable.push(cue);
      editable.sort((a, b) => a.start - b.start);
      state.captionCuesCache = editable;
      state.selectedCueIdx = editable.indexOf(cue);
      renderCaptionLane();
      updateMulticamMonitors(false);
      toast('Added caption cue at ' + L.fmtTime(outT, true));
    };
    $('c1DelCueBtn').onclick = () => {
      if (state.selectedCueIdx < 0) return;
      pushUndo();
      const editable = ensureEditableCues();
      editable.splice(state.selectedCueIdx, 1);
      state.selectedCueIdx = -1;
      state.captionCuesCache = editable;
      renderCaptionLane();
      updateMulticamMonitors(false);
    };
    if ($('c1FixOverlapBtn')) {
      $('c1FixOverlapBtn').onclick = () => {
        pushUndo();
        const editable = ensureEditableCues();
        state.customCues = L.fixCaptionOverlaps(editable);
        state.captionCuesCache = state.customCues;
        renderCaptionLane();
        updateMulticamMonitors(false);
        toast('Auto-trimmed overlapping caption cues');
      };
    }
    const updateSelCue = fn => {
      if (state.selectedCueIdx < 0) return;
      pushUndo();
      const editable = ensureEditableCues();
      if (editable[state.selectedCueIdx]) { fn(editable[state.selectedCueIdx]); state.captionCuesCache = editable; renderCaptionLane(); updateMulticamMonitors(false); }
    };
    if ($('c1CueTextInp')) {
      $('c1CueTextInp').onchange = e => {
        const v = e.target.value.trim();
        if (v) updateSelCue(c => { if (c.text !== v) { c.text = v; syncTranscriptFromCue(c); } });
      };
    }
    $('c1CuePosSel').onchange = e => updateSelCue(c => { c.pos = e.target.value; });
    $('c1CueAnimSel').onchange = e => updateSelCue(c => { c.anim = e.target.value; });
    $('c1CueSizeInp').onchange = e => updateSelCue(c => { c.fontSize = Number(e.target.value) || 44; });
    $('c1ApplyAllBtn').onclick = () => {
      pushUndo();
      const editable = ensureEditableCues();
      const pos = $('c1CuePosSel').value, anim = $('c1CueAnimSel').value, fs = Number($('c1CueSizeInp').value) || 44;
      editable.forEach(c => { c.pos = pos; c.anim = anim; c.fontSize = fs; c.style = state.captions.style || 'studio'; });
      state.captionCuesCache = editable;
      updateMulticamMonitors(false);
      toast('Applied caption style to all ' + editable.length + ' cues');
    };
    if ($('helperSaveTokenBtn')) {
      $('helperSaveTokenBtn').onclick = () => {
        const tok = ($('helperTokenInput')?.value || '').trim();
        try {
          if (tok) localStorage.setItem('podcast_studio_helper_token', tok);
          else localStorage.removeItem('podcast_studio_helper_token');
        } catch {}
        toast(tok ? 'Saved Helper Auth Token' : 'Cleared Helper Auth Token');
      };
    }
    if ($('helperProxyLocalBtn')) $('helperProxyLocalBtn').onclick = proxyLocalFolderViaHelper;
    if ($('helperRenderLocalBtn')) $('helperRenderLocalBtn').onclick = renderLocalFolderViaHelper;
    if ($('exportSplitWavsBtn')) $('exportSplitWavsBtn').onclick = exportSplitMicWavs;

    $('asTabMulti').onclick = () => setAutoSwitchTab('multi');
    $('asTabStereo').onclick = () => setAutoSwitchTab('stereo');
    $('runDiarizeBtn').onclick = runStereoDiarization;
    $('runStereoSwitchBtn').onclick = applyStereoCameraCuts;
    const origAsClick = $('autoSwitchToggleBtn').onclick;
    $('autoSwitchToggleBtn').onclick = () => {
      origAsClick();
      if (!$('autoSwitchPanel').hidden) {
        const activeMics = state.tracks.filter(t => !t.hidden && !t.isMainMix && !t.muted);
        setAutoSwitchTab(activeMics.length <= 1 ? 'stereo' : 'multi');
      }
    };

    $('presetsBtn').onclick = () => { renderPresetsUI(); $('presetsModal').hidden = false; };
    $('presetsCloseBtn').onclick = () => { $('presetsModal').hidden = true; };
    $('presetsModal').onclick = e => { if (e.target === $('presetsModal')) $('presetsModal').hidden = true; };
    $('savePresetBtn').onclick = () => {
      saveCurrentAsPreset($('presetNameInput').value);
      $('presetNameInput').value = '';
    };
    $('exportPresetBtn').onclick = () => {
      const p = buildCurrentPresetObject($('presetNameInput').value || state.activePresetName || state.title);
      const json = L.serializePreset(p);
      triggerDownload(new Blob([json], { type: 'application/json' }), p.name.replace(/[\\/:*?"<>|]+/g, ' ') + '.podcast-preset.json');
      toast('Exported preset "' + p.name + '"');
    };
    $('importPresetBtn').onclick = () => $('importPresetInput').click();
    $('importPresetInput').onchange = async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      try {
        const p = L.deserializePreset(await f.text());
        const custom = loadAllPresets().filter(x => !x.builtin && x.name !== p.name);
        custom.push(p);
        saveCustomPresets(custom);
        applyPreset(p);
        renderPresetsUI();
      } catch (err) { toast('Preset import failed: ' + err.message); }
    };
    $('exportPresetSel').onchange = e => {
      const id = e.target.value; e.target.value = '';
      if (!id) return;
      const p = loadAllPresets().find(x => x.id === id);
      if (p) applyPreset(p);
    };

    renderPresetsUI();
    updateHelperUI();
    const wantsHelper = location.search.includes('helper=1') || (function () { try { return localStorage.getItem('ps_helper_enabled') === '1'; } catch { return false; } })();
    if (wantsHelper) checkHelperHealth(true);

    window.__podcastStudio = {
      getState: () => (flushMasterIfPending(), {
        step: state.step, title: state.title, duration: state.duration, sampleRate: state.sampleRate,
        sourceInfo: state.sourceInfo, mastering: state.mastering, exportMode: state.exportMode, activePresetName: state.activePresetName,
        tracks: state.tracks.map(t => ({
          id: t.id, name: t.name, muted: t.muted, solo: t.solo, hidden: t.hidden,
          isSilent: t.isSilent, isMainMix: t.isMainMix, gainDb: t.gainDb, autoLevel: t.autoLevel, regions: t.regions,
          clips: t.clips || null
        })),
        cuts: state.cuts,
        splitPoints: state.splitPoints,
        customCues: state.customCues,
        captionCues: state.captionCuesCache,
        workspaceMode: state.workspaceMode,
        cameras: state.cameras.map(c => ({
          id: c.id, name: c.name, width: c.width, height: c.height, duration: c.duration,
          offsetSec: c.offsetSec, syncConfidence: c.syncConfidence, syncMethod: c.syncMethod || null, syncVia: c.syncVia || null, audioFrom: c.audioFrom || null, hasAudio: c.hasAudio !== false, trueDemoOffsetSec: c.trueDemoOffsetSec,
          trimIn: c.trimIn || 0, trimOut: c.trimOut || 0, fadeIn: c.fadeIn || 0, fadeOut: c.fadeOut || 0, hidden: !!c.hidden,
          grade: c.grade ? JSON.parse(JSON.stringify(c.grade)) : null, detected: c.detected || null
        })),
        cameraCuts: state.cameraCuts,
        takes: state.takes.map(t => ({ id: t.id, label: t.label, sourceLabel: t.sourceLabel, durationSec: t.durationSec, startMs: t.startMs, startSource: t.startSource, camCount: t.cams.length, fileCount: t.files.length, files: t.files.map(f => f.name), syncStatus: takeSyncStatus(t).key, camSync: t.camSync })),
        activeTakeId: state.activeTakeId,
        shootMode: state.shootMode,
        bufferCount: Object.keys(state.buffers).length,
        activeTrackId: state.activeTrackId,
        playheadSrc: state.playheadSrc,
        masterMetrics: masterCache ? {
          duration: masterCache.duration, inputLufs: masterCache.inputLufs, outputLufs: masterCache.outputLufs,
          inputPeakDb: masterCache.inputPeakDb, outputPeakDb: masterCache.outputPeakDb,
          maxGainReductionDb: masterCache.maxGainReductionDb
        } : null
      }),
      setSelection: (start, end, trackId) => {
        state.selection = { start, end, trackId: trackId || state.activeTrackId };
        if (trackId) state.activeTrackId = trackId;
        updateSelectionButtons(); drawAllPlayheads();
      },
      setPlayhead: (sec) => {
        state.playheadSrc = L.clamp(sec, 0, state.duration);
        drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true);
      },
      setStep,
      getTimelineView,
      applyZoomFactor,
      getTrackHeadWidth,
      clientXToLaneX,
      setTimelineScroll,
      setDurationForTest: (durSec) => { state.duration = durSec; state.pps = null; state.scroll = 0; renderTimeline(); },
      loadMulticamDemo,
      syncAllCameras,
      visualSyncCamera: (camId) => { const c = state.cameras.find(x => x.id === camId) || state.cameras[0]; return visualSyncCamera(c); },
      nudgeCameraOffset: (camId, delta) => { const c = state.cameras.find(x => x.id === camId) || state.cameras[0]; return nudgeCameraOffset(c, delta); },
      autoLevelMics,
      setPgmFloating: on => setPgmFloating(on),
      pgmFloatState: () => ({ on: pgmFloat.on, rect: pgmFloat.rect }),
      monitorStats: () => Object.assign({}, monitorStats),
      resetMonitorStats: () => { for (const k of Object.keys(monitorStats)) monitorStats[k] = 0; },
      liveAudio: () => liveEngine ? Object.assign(liveEngine.snapshot(), { levelDb: liveEngine.levelDb(), mode: 'live' }) : (state.playing ? { mode: 'legacy' } : null),
      camStats: async id => { const c = state.cameras.find(x => x.id === id); const sm = await sampleCamFrames(c, matchTimes().map(t => t - c.offsetSec)); return sm ? G.sampleStats(sm) : null; },
      camTag: async id => { const c = state.cameras.find(x => x.id === id); const m = await ensureCamMp4(c); return m ? { color: m.probe.video && m.probe.video.color, ftyp: m.probe.ftyp, has: !!m } : null; },
      gradeStats: () => Object.assign({}, gradeStats), autoMatchAll: () => autoMatchCameras(null), detectCamera: id => detectCamera(state.cameras.find(c => c.id === id) || state.cameras[0], true), renderGradePanel,
      graphics: () => JSON.parse(JSON.stringify(state.graphics)), addGfx, deleteGfx, selectGfx, gfxSet,
      sttInfo, setSpeed, shuttleForward, shuttlePause, seekToStart, playbackRate: () => state.playbackRate, speed: () => state.speed,
      liveStemCount: () => (liveEngine && liveEngine.streaming) ? Object.keys(liveEngine.nodes).length : (liveStems ? liveStems.items.length : 0),
      liveSnapshot: () => liveEngine && typeof liveEngine.snapshot === 'function' ? liveEngine.snapshot() : null,
      masterPending: () => masterPending,
      flushMaster: () => { flushMasterIfPending(); return !masterPending; },
      view: () => { const v = getTimelineView(); return { t0: v.t0, t1: v.t1, span: v.span, width: v.width, pxPerSec: v.pxPerSec, extended: v.extended, viewAll: state.viewAll, zoom: v.zoom, maxZoom: v.maxZoom, viewport: $('rulerScroll').clientWidth }; },
      matchPlayheadSync: (camId, mT, cT) => { const c = state.cameras.find(x => x.id === camId) || state.cameras[0]; return matchPlayheadSync(c, mT, cT); },
      openMatchPlayheadModal: (camId) => { const c = state.cameras.find(x => x.id === camId) || state.cameras[0]; return openMatchPlayheadModal(c); },
      runAutoSwitch,
      switchCamera: recordCameraSwitch,
      transcript: () => state.transcript,
      captionCues: () => state.captionCuesCache,
      selectTranscriptRange: (a, b) => { state.trSelection = { startIdx: a, endIdx: b }; renderTranscriptPanel(); },
      cutSelectedTranscriptWords,
      getExportSrt: () => { refreshCaptionCues(); return L.exportSrt(state.captionCuesCache); },
      runStereoDiarization,
      applyStereoCameraCuts,
      saveCurrentAsPreset,
      applyPreset,
      loadAllPresets,
      checkHelperHealth,
      applySmartLoadedText,
      handleEpisodeBatch,
      activateTake: id => activateTake(id),
      regroupTakes,
      isPlaying: () => state.playing,
      camerasPlaying: () => state.cameras.filter(c => !c.videoEl.paused).map(c => c.id),
      exportResolveOtio: () => exportResolveOtioFile(),
      exportResolveFcpxml: () => exportResolveFcpxmlFile(),
      setWorkspaceMode,
      splitSelectedAudioClipAtPlayhead, splitTrackAtPlayhead, splitTrackAtTime, splitAllTracksAtPlayhead, splitAllTracksAtTime, deleteSelectedClip, setSelectedClipFade, setTrackHeight, selectClip, setTimelineTool, tlTool: () => state.tlTool, updateMixerMeters, drawGradeCompareCanvases,
      trackHeight: () => state.trackHeight,
      exportAss: () => exportAssFile(),
      exportTranscriptPdf,
      setDiarization: (d, map) => { state.diarization = d; if (map) state.speakerToCam = map; },
      transcriptPdfOptions,
      setTranscript: t => { state.transcript = t; state.customCues = null; refreshCaptionCues(); renderTranscriptPanel(); },
      undo,
      redo,
      serializeProject: () => L.serializeProject(state),
      applyLoadedProject: json => applyLoadedProject(typeof json === 'string' ? L.deserializeProject(json) : json),
      seekSrc: t => { state.playheadSrc = L.clamp(t, 0, state.duration); drawAllPlayheads(); updateTimeDisplay(); updateMulticamMonitors(true); },
      v63: {
        lines: () => (trUi.lines || []).map(l => ({ from: l.from, to: l.to, start: l.start, end: l.end, speaker: l.speaker, text: (state.transcript.words || []).slice(l.from, l.to + 1).map(w => w.text).join(' ') })),
        startLineEdit: li => trStartLineEdit(li), commitLineText: (idxs, val) => trCommitLineText(idxs, val), syncTranscriptFromCue: cue => syncTranscriptFromCue(cue),
        lastCueSync: () => (window.__podcastStudio && window.__podcastStudio.lastCueSync) || null,
        trFloat: () => ({ on: trFloat.on, rect: trFloat.rect ? Object.assign({}, trFloat.rect) : null }), setTrFloating: on => setTrFloating(on),
        secondScreen: () => ({ open: secondScreenOpen(), tracks: monWin.stream ? monWin.stream.getVideoTracks().length : 0 }), openSecondScreen: () => !!openSecondScreen(), closeSecondScreen: () => closeSecondScreen(false),
        exportPremiere: () => exportPremiereXmlFile(), exportTranscriptTxt: plain => exportTranscriptTxtFile(!!plain), exportTranscriptJson: () => exportTranscriptJsonFile(),
        lastPremiere: () => (window.__podcastStudio && window.__podcastStudio.lastPremiereExport) || null,
        premiereXml: o => { refreshCaptionCues(); return L.exportPremiereXml(Object.assign({}, state, { customCues: state.customCues }), Object.assign({ cuts: renderCuts(), fps: 'auto', mediaPaths: {} }, o || {})); },
        addLowerThirdMovs: files => addLowerThirdMovs(files), insertAsset: id => { const a = insertAssets[id]; return a ? { ok: a.ok, proxied: !!a.proxied, alphaPreview: !!a.alphaPreview, w: a.el && a.el.videoWidth } : null; },
        sttProgress: () => { const w = $('trProgWrap'); return { hidden: !w || w.hidden || getComputedStyle(w).display === 'none', text: (($('trProgText') || {}).textContent || '') }; },
        streaming: () => !!(liveEngine && liveEngine.streaming),
        sttBusy: (b, t, f, k) => setSttBusy(b, t, f, k), helperConnected: () => !!(state.helper && state.helper.connected),
        checkHelper: () => checkHelperHealth(true)
      },
      v626: {
        setCamGrade: (id, g) => { const cam = state.cameras.find(c => c.id === id); if (cam) { setCamGrade(cam, Object.assign(G.defaultGrade(), g || {})); } return !!cam; },
        captionNote: () => (($('resolveCaptionNote') || {}).textContent || '')
      },
      v62: {
        setTakeTrim: (a, b) => setTakeTrim(a, b), takeTrim, toggleTakeTrimPop,
        setTrackGain: (id, db) => { const t = state.tracks.find(x => x.id === id); if (t) { t.gainDb = db; rebuildMasterCache(true); } return !!t; },
        setCamOffset: (id, sec) => { const c = state.cameras.find(x => x.id === id); if (c) { c.offsetSec = sec; c.syncConfidence = 'Manual'; afterCamOffsetChange(); renderVideoTracks(); } return !!c; },
        renderCamDragTest: () => !!document.querySelector('#videoTracksContainer .vclip-bar'),
        probeTrack: id => { const ch = state.buffers[id] && state.buffers[id][0]; if (!ch) return null; const sr = state.sampleRate; let first = -1, last = -1, zc = 0;
          for (let i = 0; i < ch.length; i++) { if (Math.abs(ch[i]) > 0.02) { if (first < 0) first = i; last = i; } if (i && ch[i - 1] < 0 && ch[i] >= 0) zc++; }
          const act = first >= 0 ? (last - first) / sr : 0; return { activeSec: act, freqHz: act > 0 ? zc / act : 0 }; }, renderCuts, resetTakeTrim,
        snapCamToZero, linkCamToTrack: (c, t, o) => linkCamToTrack(c, t, o), addExtraAudioFiles: (files, o) => addExtraAudioTrack(files, o),
        addSpeakerPhotos, regeneratePhotoCuts, addMediaInserts, removeInsert, speakerPhotoAt: t => { const sp = speakerPhotoAt(t); return sp ? sp.photo.id : null; },
        openProjectText: async (text, name) => { const parsed = applySmartLoadedText(text, name || 'project.podcast.json'); if (parsed && parsed.done) await parsed.done; return parsed.kind; },
        relinkFromFiles, handleEpisodeBatch: (files, o) => handleEpisodeBatch(files, o), projectJson: () => JSON.stringify(buildProjectJsonObject()),
        pending: () => !!(pendingProject || pendingTakesProject), poolSize: () => filePool.length, missing: () => (state.missingMedia || []).slice(),
        helperPlan: () => { rebuildMasterCache(true); return buildHelperRenderPlan(); }, runAutoSwitch: () => runAutoSwitch(),
        convertCamPreview: id => convertCamPreviewViaHelper(state.cameras.find(c => c.id === id)),
        state: () => ({ takeTrimIn: state.takeTrimIn, takeTrimOut: state.takeTrimOut, photoCuts: state.photoCuts, photoAuto: state.photoAuto,
          speakerPhotos: state.speakerPhotos.map(p => ({ id: p.id, name: p.name, trackId: p.trackId })),
          mediaInserts: state.mediaInserts.map(i => Object.assign({}, i, { dataUrl: i.dataUrl ? 'data' : '', linked: !!insertAssets[i.id] })),
          autoSwitch: Object.assign({}, state.autoSwitch), micToCam: Object.assign({}, state.micToCam), cameraCuts: state.cameraCuts.slice(), shootMode: state.shootMode,
          cameras: state.cameras.map(c => ({ id: c.id, filename: c.filename, offsetSec: c.offsetSec, linkedAudioTrackId: c.linkedAudioTrackId || '', needsProxy: !!c.needsProxy, proxied: !!c.proxied, grade: c.grade || null, width: c.width })),
          tracks: state.tracks.map(t => ({ id: t.id, name: t.name, sourceFile: t.sourceFile, isExtra: !!t.isExtra, isMainMix: !!t.isMainMix, offsetSec: t.offsetSec || 0, gainDb: t.gainDb, clips: t.clips || null, frames: state.buffers[t.id] && state.buffers[t.id][0] ? state.buffers[t.id][0].length : 0, resampledFrom: t.resampledFrom || null })),
          cuts: state.cuts.slice(), sampleRate: state.sampleRate, duration: state.duration, outDuration: masterCache ? masterCache.duration : 0, segments: masterCache ? masterCache.segments : [] })
      },
      v621: {
        renderViaHelper, buildHelperVideoPieces: () => { rebuildMasterCache(true); return buildHelperVideoPieces(masterCache ? masterCache.segments : []); },
        find: () => ({ q: trUi.find.q, cur: trUi.find.cur, n: trUi.find.matches.length }), startEdit: idx => trStartInlineEdit(idx),
        blocks: () => trUi.blocks.map(b => ({ speaker: b.speaker, start: b.start, from: b.from, to: b.to })), customCues: () => state.customCues,
        setCustomCues: c => { state.customCues = c; refreshCaptionCues(); }
      },
      exportMp4,
      exportWav
    };
  }

  init();
})();
