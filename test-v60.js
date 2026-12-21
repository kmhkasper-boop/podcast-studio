#!/usr/bin/env node
'use strict';
const assert = require('assert');
const TV = require('./timeline-v6.js');

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  ok  ', name);
  passed++;
}

console.log('Running Podcast Studio v6.0 virtualised timeline & layout unit tests...');

test('60-min episode: maxPps allows frame-level zoom without 30,000 px canvas cap', () => {
  const v0 = TV.createView({ duration: 3600, viewportPx: 1200, fps: 25 });
  assert.ok(Math.abs(v0.fitPps - 1200 / 3600) < 1e-6);
  assert.ok(v0.maxPps >= 500, 'maxPps should allow >= 20px per frame at 25fps');
  // Zoom all the way to maxPps
  const vMax = TV.createView({ duration: 3600, viewportPx: 1200, fps: 25, pps: v0.maxPps, scroll: 900000 });
  assert.ok(vMax.contentWidth > 1_000_000, 'virtual content width exceeds old 30k cap');
  const slice = TV.computeVirtualSlice(vMax, 600);
  assert.ok(slice.canvasWidth <= 1200 + 1200, 'virtual canvas stays bounded to viewport + 2*margin');
  assert.ok(slice.tEnd - slice.tStart < 10, 'only a few seconds are painted at max zoom');
  const plan = TV.computeRulerPlan(vMax, slice.tStart, slice.tEnd);
  assert.strictEqual(plan.showFrames, true, 'frame ticks appear when zoomed in');
  assert.ok(plan.frames.length > 0);
});

test('cursor-anchored exponential zoom keeps time under cursor invariant (< 1px drift)', () => {
  let v = TV.createView({ duration: 600, viewportPx: 1000, fps: 25, pps: 10, scroll: 500 });
  const cursorX = 370;
  const tBefore = TV.xToTime(v, cursorX);
  const z = TV.zoomAtAnchor(v, 2.5, cursorX);
  const tAfter = TV.xToTime(z.view, cursorX);
  const pxDrift = Math.abs(TV.timeToX(z.view, tBefore) - cursorX);
  assert.ok(Math.abs(tAfter - tBefore) < 1e-6, 'time under cursor unchanged');
  assert.ok(pxDrift < 0.01, 'pixel drift < 0.01px');
});

test('trackpad pinch storm (60 events) stays bounded and smooth, never blasts 1x->max in 0.3s', () => {
  let v = TV.createView({ duration: 3600, viewportPx: 1200, fps: 25 });
  const startPps = v.pps;
  for (let i = 0; i < 60; i++) {
    const ratio = TV.wheelDeltaToRatio(-4, 0, true); // typical trackpad pinch event
    v = TV.zoomAtAnchor(v, ratio, 600).view;
  }
  assert.ok(v.pps > startPps * 2, 'zoomed in smoothly');
  assert.ok(v.pps < v.maxPps, 'did not slam into maxPps immediately');
  assert.ok(v.pps >= v.minPps && v.pps <= v.maxPps);
});

test('scroll clamping: never negative and never past contentWidth - viewportPx', () => {
  const v = TV.createView({ duration: 120, viewportPx: 800, pps: 20, scroll: -500 });
  assert.strictEqual(v.scroll, 0);
  const v2 = TV.createView({ duration: 120, viewportPx: 800, pps: 20, scroll: 999999 });
  assert.strictEqual(v2.scroll, 120 * 20 - 800);
});

test('logarithmic zoom slider round-trips cleanly across 3+ orders of magnitude', () => {
  const minPps = 0.3333, maxPps = 500;
  for (const s of [0, 0.25, 0.5, 0.75, 1]) {
    const pps = TV.sliderToPps(s, minPps, maxPps);
    const back = TV.ppsToSlider(pps, minPps, maxPps);
    assert.ok(Math.abs(back - s) < 1e-6);
  }
});

test('zoom out below fit clamps at minPps with clampedMin=true (no silent mode switch)', () => {
  const v = TV.createView({ duration: 60, viewportPx: 1200, mode: 'take' });
  const res = TV.zoomAtAnchor(v, 0.5, 600);
  assert.strictEqual(res.clampedMin, true);
  assert.strictEqual(res.view.mode, 'take');
  assert.strictEqual(res.view.pps, v.minPps);
});

test('peak pyramid builds multi-resolution levels and picks coarsest valid level', () => {
  const n = 16384;
  const base = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { base[i * 2] = -0.5; base[i * 2 + 1] = 0.75; }
  base[100 * 2 + 1] = 0.99; // spike
  const pyr = TV.buildPeakPyramid(base, 3600, true);
  assert.ok(pyr.levels.length >= 3);
  const coarse = TV.pickPyramidLevel(pyr, 0.3); // ~1080 bins needed
  assert.ok(coarse.factor >= 4, 'picks coarser level when zoomed out');
  const fine = TV.pickPyramidLevel(pyr, 20); // > 16384 bins needed -> level 0
  assert.strictEqual(fine.factor, 1);
});

test('minimap mapping and viewport rect stay in bounds', () => {
  const v = TV.createView({ duration: 600, viewportPx: 1000, pps: 10, scroll: 2000 });
  const r = TV.minimapViewportRect(v, 600);
  assert.ok(Math.abs(r.x - 200) < 1);
  assert.ok(Math.abs(r.width - 100) < 1);
  const tMid = TV.minimapXToTime(v, 300, 600);
  assert.ok(Math.abs(tMid - 300) < 0.01);
});

test('follow-playhead (page & smooth) and off-screen indicator work accurately', () => {
  const v = TV.createView({ duration: 600, viewportPx: 1000, pps: 10, scroll: 0 });
  assert.strictEqual(TV.computeFollowScroll(v, 50, 'page'), null); // at 500px (<90%)
  const jumped = TV.computeFollowScroll(v, 95, 'page'); // at 950px (>90%)
  assert.ok(jumped !== null && Math.abs(jumped - 850) < 1, 'jumps playhead to 10% of viewport');
  assert.strictEqual(TV.playheadOffscreenSide(v, 150), 'right');
  const vRight = TV.createView({ duration: 600, viewportPx: 1000, pps: 10, scroll: 2000 });
  assert.strictEqual(TV.playheadOffscreenSide(vRight, 50), 'left');
  assert.strictEqual(TV.computeRevealScroll(vRight, 50), 0);
});

test('edge auto-scroll accelerates near viewport edges and is 0 in safe middle', () => {
  assert.strictEqual(TV.computeEdgeAutoScroll(400, 1000, 40), 0);
  assert.ok(TV.computeEdgeAutoScroll(10, 1000, 40) < 0);
  assert.ok(TV.computeEdgeAutoScroll(990, 1000, 40) > 0);
});

test('timecode formatter supports mm:ss, hh:mm:ss.f, and frames', () => {
  assert.strictEqual(TV.formatTimecode(65.4, 'mm:ss', 25, 1), '01:05');
  assert.strictEqual(TV.formatTimecode(3665.2, 'hh:mm:ss.f', 25, 1), '01:01:05.05');
  assert.strictEqual(TV.formatTimecode(2, 'frames', 25, 1), '50f');
});

test('layout persistence, presets, slot swap, and reset work cleanly', () => {
  const mem = {};
  const fakeStorage = {
    getItem: k => (k in mem ? mem[k] : null),
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: k => { delete mem[k]; },
  };
  const def = TV.loadStepLayout('cut', fakeStorage);
  assert.strictEqual(def.slots.A, 'monitor');
  assert.strictEqual(def.slots.B, 'multiview');
  const swapped = TV.swapSlots(def, 'A', 'B');
  assert.strictEqual(swapped.ok, true);
  assert.strictEqual(swapped.layout.slots.A, 'multiview');
  assert.strictEqual(swapped.layout.slots.B, 'monitor');
  assert.strictEqual(TV.swapSlots(def, 'A', 'C').ok, false);
  TV.saveStepLayout('cut', swapped.layout, fakeStorage);
  const reloaded = TV.loadStepLayout('cut', fakeStorage);
  assert.strictEqual(reloaded.slots.A, 'multiview');
  const reset = TV.resetStepLayout('cut', fakeStorage);
  assert.strictEqual(reset.slots.A, 'monitor');
});

console.log('\nAll ' + passed + ' v6.0 timeline & layout unit tests passed!');
