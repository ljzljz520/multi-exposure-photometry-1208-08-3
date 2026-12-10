// Pure chart interaction math and LOD decimation (the browser canvas renderer
// in web/chart.js is a thin Drawing layer over these tested functions).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLayout, linearScale, niceTicks, computeYDomain, zoomView, panView, hitTest, frameAtPixel,
} from '../src/core/chart-model.js';
import { decimateMinMax, lowerBound, upperBound, buildRenderLod, replayPolyline } from '../src/core/lod.js';

describe('scales and layout', () => {
  test('createLayout derives plot rectangle from margins', () => {
    const l = createLayout(1124, 558);
    assert.equal(l.plotLeft, 66);
    assert.equal(l.plotTop, 20);
    assert.equal(l.plotW, 1124 - 66 - 18);
    assert.equal(l.plotH, 558 - 20 - 38);
  });

  test('linearScale maps and inverts round-trip; y scale is reversed', () => {
    const x = linearScale(0, 3600, 66, 1106);
    assert.ok(Math.abs(x.map(1800) - 586) < 1e-9);
    assert.ok(Math.abs(x.invert(x.map(1234.5)) - 1234.5) < 1e-9);
    const y = linearScale(400, 1100, 520, 20);
    assert.equal(y.map(400), 520); // low value -> bottom pixel
    assert.equal(y.map(1100), 20); // high value -> top pixel
    assert.ok(y.map(970) < y.map(620));
  });

  test('niceTicks produces round steps covering the window', () => {
    const ticks = niceTicks(0, 3600, 8);
    assert.equal(ticks[0], 0);
    assert.ok(ticks[ticks.length - 1] >= 3600 - 500);
    assert.ok(ticks.every((t) => t % 500 === 0));
    // span 180 / target 8 -> raw 22.5 -> round step 20.
    assert.deepEqual(niceTicks(1410, 1590, 8), [
      1420, 1440, 1460, 1480, 1500, 1520, 1540, 1560, 1580,
    ]);
  });

  test('computeYDomain pads and handles constant/empty series', () => {
    const d = computeYDomain([{ ys: [600, 620, 970] }]);
    assert.ok(d[0] < 600 && d[1] > 970);
    const flat = computeYDomain([{ ys: [500, 500, 500] }]);
    assert.deepEqual(flat, [498.84, 501.16]);
    assert.deepEqual(computeYDomain([]), [0, 1]);
  });
});

describe('view transforms', () => {
  const bounds = { minFrame: 0, maxFrame: 3600, minSpan: 2 };

  test('zoom around center halves the span and keeps the pivot frame fixed', () => {
    const v = zoomView({ startFrame: 0, endFrame: 3600 }, 1800, 0.5, bounds);
    assert.ok(Math.abs((v.endFrame - v.startFrame) - 1800) < 1e-6);
    assert.ok(Math.abs((v.startFrame + v.endFrame) / 2 - 1800) < 1e-6);
  });

  test('zoom around the left edge pins that edge', () => {
    const v = zoomView({ startFrame: 0, endFrame: 3600 }, 0, 0.5, bounds);
    assert.equal(v.startFrame, 0);
    assert.ok(Math.abs(v.endFrame - 1800) < 1e-6);
  });

  test('zoom is clamped by minSpan and by timeline bounds', () => {
    const tiny = zoomView({ startFrame: 1000, endFrame: 1100 }, 1050, 1e-6, bounds);
    assert.ok(tiny.endFrame - tiny.startFrame >= 2 - 1e-9);
    const edge = zoomView({ startFrame: 3500, endFrame: 3600 }, 3600, 0.5, bounds);
    assert.equal(edge.endFrame, 3600);
    assert.ok(edge.startFrame >= 0);
  });

  test('pan translates and clamps inside bounds', () => {
    assert.deepEqual(panView({ startFrame: 100, endFrame: 460 }, 50, bounds), { startFrame: 150, endFrame: 510 });
    assert.deepEqual(panView({ startFrame: 0, endFrame: 3600 }, 100, bounds), { startFrame: 0, endFrame: 3600 });
    assert.deepEqual(panView({ startFrame: 0, endFrame: 3600 }, -100, bounds), { startFrame: 0, endFrame: 3600 });
  });

  test('frameAtPixel clamps to the view', () => {
    const layout = createLayout(1124, 558);
    const view = { startFrame: 1410, endFrame: 1590 };
    assert.equal(frameAtPixel(-50, view, layout), 1410);
    assert.equal(frameAtPixel(99999, view, layout), 1590);
    const mid = layout.plotLeft + layout.plotW / 2;
    assert.equal(frameAtPixel(mid, view, layout), 1500);
  });
});

describe('hit testing', () => {
  const layout = createLayout(1124, 558);
  const view = { startFrame: 0, endFrame: 3600 };
  const yDomain = [400, 1100];
  const series = [{
    id: 'CAM-B/short', cameraId: 'CAM-B', exposure: 'short',
    xs: [0, 1000, 2000, 3000], ys: [1000, 620, 970, 480],
  }];

  test('clicking exactly on a sample returns that series/frame/value', () => {
    const x = linearScale(view.startFrame, view.endFrame, layout.plotLeft, layout.plotLeft + layout.plotW);
    const y = linearScale(yDomain[0], yDomain[1], layout.plotTop + layout.plotH, layout.plotTop);
    const px = x.map(1000);
    const py = y.map(620);
    const hit = hitTest(px, py, view, layout, yDomain, series, 14);
    assert.equal(hit.seriesId, 'CAM-B/short');
    assert.equal(hit.f, 1000);
    assert.equal(hit.v, 620);
    assert.ok(hit.distancePx < 1e-6);
  });

  test('a click far from any curve falls back to frame-only pick', () => {
    const hit = hitTest(66, 20, view, layout, yDomain, series, 14);
    assert.equal(hit.seriesId, null);
    assert.equal(hit.frameOnly, true);
    assert.equal(typeof hit.f, 'number');
  });

  test('empty series list returns null (caller decides frame-only fallback)', () => {
    const hit = hitTest(400, 300, view, layout, yDomain, [], 14);
    assert.equal(hit, null);
  });
});

describe('min/max preserving LOD', () => {
  test('small visible windows are returned un-decimated', () => {
    const xs = Array.from({ length: 40 }, (_, i) => i);
    const ys = xs.map((i) => Math.sin(i) * 10);
    const lod = decimateMinMax(xs, ys, 0, 40, 100);
    assert.equal(lod.decimated, false);
    assert.equal(lod.x.length, 40);
  });

  test('bucket decimation keeps spikes and dips (naive averaging would erase them)', () => {
    const n = 1000;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n).fill(0);
    xs.forEach((_, i) => { xs[i] = i; });
    ys[250] = -999;
    ys[500] = 999;
    const lod = decimateMinMax(xs, ys, 0, n, 12);
    assert.equal(lod.decimated, true);
    assert.ok(lod.x.length <= 12 * 4 + 1);
    assert.ok(lod.y.includes(999), 'positive spike preserved');
    assert.ok(lod.y.includes(-999), 'negative dip preserved');
    // Output x stays strictly non-decreasing.
    for (let i = 1; i < lod.x.length; i++) assert.ok(lod.x[i] >= lod.x[i - 1]);
  });

  test('6M-point decimation is fast and produces bounded draw points', () => {
    const n = 6_000_000;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    for (let i = 0; i < n; i++) { xs[i] = i; ys[i] = 1000 + Math.sin(i / 900) * 12 + (i >= n * 0.47 ? -380 : 0); }
    const t0 = performance.now();
    const lod = decimateMinMax(xs, ys, 0, n, 1600);
    const ms = performance.now() - t0;
    assert.ok(lod.decimated);
    assert.ok(lod.x.length <= 1600 * 4 + 4);
    assert.ok(ms < 500, `LOD took ${ms.toFixed(1)} ms`);
    const calls = { moveTo: 0, lineTo: 0, stroke: 0 };
    const ctx = { beginPath() {}, moveTo() { calls.moveTo++; }, lineTo() { calls.lineTo++; }, stroke() { calls.stroke++; } };
    const replay = replayPolyline(lod, ctx);
    assert.equal(replay.lines, lod.x.length - 1);
    assert.equal(calls.stroke, 1);
  });

  test('binary bounds and windowed buildRenderLod', () => {
    const xs = [0, 10, 20, 30, 40];
    assert.equal(lowerBound(xs, 15), 2);
    assert.equal(upperBound(xs, 20), 3);
    const series = { xs: new Float64Array(xs), ys: new Float64Array([1, 2, 3, 4, 5]) };
    const lod = buildRenderLod(series, 10, 30, 100);
    assert.deepEqual([...lod.x], [10, 20, 30]);
  });
});
