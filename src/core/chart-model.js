// Pure chart coordinate model: view window (in frame units), pixel layout,
// inversion and click hit-testing.  The Canvas renderer in web/chart.js is a
// thin layer over these functions so the interaction math is unit-testable.

export const DEFAULT_MARGINS = { left: 66, right: 18, top: 20, bottom: 38 };

export function createLayout(width, height, margins = DEFAULT_MARGINS) {
  const plotW = Math.max(10, width - margins.left - margins.right);
  const plotH = Math.max(10, height - margins.top - margins.bottom);
  return { width, height, margins, plotW, plotH, plotLeft: margins.left, plotTop: margins.top };
}

// Linear scale: value domain [d0,d1] -> pixel range [r0,r1] (r0 < r1 for x;
// for y pass reversed range so larger values are higher on screen).
export function linearScale(d0, d1, r0, r1) {
  const span = d1 - d0 || 1;
  return {
    d0, d1, r0, r1,
    map(v) { return r0 + ((v - d0) / span) * (r1 - r0); },
    invert(p) { return d0 + ((p - r0) / (r1 - r0 || 1)) * span; },
  };
}

export function viewScales(view, layout, yDomain) {
  const x = linearScale(view.startFrame, view.endFrame, layout.plotLeft, layout.plotLeft + layout.plotW);
  const y = linearScale(yDomain[0], yDomain[1], layout.plotTop + layout.plotH, layout.plotTop);
  return { x, y };
}

// Given pixel coordinates relative to the canvas, return the frame index under
// the cursor (clamped to the view).
export function frameAtPixel(px, view, layout) {
  const { x } = viewScales(view, layout, [0, 1]);
  const f = x.invert(px);
  return Math.max(view.startFrame, Math.min(view.endFrame, Math.round(f)));
}

// Nearest sample to a pixel click across several series.  `seriesList` items:
// { id, cameraId, exposure, xs: number[], ys: number[] } with sorted xs.
// Returns { seriesId, f, v, distancePx } or null.
export function hitTest(px, py, view, layout, yDomain, seriesList, maxDistancePx = 14) {
  const { x, y } = viewScales(view, layout, yDomain);
  let best = null;
  for (const s of seriesList) {
    // Binary-ish search via interpolation over visible window.
    const n = s.xs.length;
    if (n === 0) continue;
    let lo = 0, hi = n - 1;
    const targetF = x.invert(px);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s.xs[mid] < targetF) lo = mid + 1; else hi = mid;
    }
    for (const idx of [lo - 1, lo, lo + 1]) {
      if (idx < 0 || idx >= n) continue;
      const sx = x.map(s.xs[idx]);
      const sy = y.map(s.ys[idx]);
      const d = Math.hypot(sx - px, sy - py);
      if (!best || d < best.distancePx) {
        best = { seriesId: s.id, cameraId: s.cameraId, exposure: s.exposure, f: s.xs[idx], v: s.ys[idx], distancePx: d };
      }
    }
  }
  if (best && best.distancePx > maxDistancePx) {
    // Fall back to frame-only pick when clicking near the axis/band.
    best = { seriesId: null, f: frameAtPixel(px, view, layout), v: null, distancePx: best.distancePx, frameOnly: true };
  }
  return best;
}

// Nice tick generator (frame axis -> ~targetCount ticks with round steps).
export function niceTicks(d0, d1, targetCount = 8) {
  const span = d1 - d0;
  if (span <= 0) return [d0];
  const rawStep = span / targetCount;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const ticks = [];
  const start = Math.ceil(d0 / step) * step;
  for (let t = start; t <= d1 + 1e-9; t += step) ticks.push(Math.round(t * 1e6) / 1e6);
  return ticks;
}

export function computeYDomain(seriesList, padFrac = 0.08) {
  let lo = Infinity, hi = -Infinity;
  for (const s of seriesList) {
    for (const v of s.ys) {
      if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
  }
  if (!Number.isFinite(lo)) return [0, 1];
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * padFrac;
  return [Math.max(0, lo - pad), hi + pad];
}

// Zoom a view around a pivot frame by factor (<1 zooms in).
export function zoomView(view, pivotFrame, factor, bounds) {
  let { startFrame, endFrame } = view;
  const span = endFrame - startFrame;
  const newSpan = clampNum(span * factor, bounds.minSpan ?? 1, bounds.maxSpan ?? span * 4);
  const ratio = (pivotFrame - startFrame) / span;
  let newStart = pivotFrame - ratio * newSpan;
  let newEnd = newStart + newSpan;
  if (bounds) {
    if (newStart < bounds.minFrame) { newStart = bounds.minFrame; newEnd = newStart + newSpan; }
    if (newEnd > bounds.maxFrame) { newEnd = bounds.maxFrame; newStart = newEnd - newSpan; }
    newStart = Math.max(bounds.minFrame, newStart);
  }
  return { startFrame: Math.round(newStart * 100) / 100, endFrame: Math.round(newEnd * 100) / 100 };
}

export function panView(view, deltaFrames, bounds) {
  let startFrame = view.startFrame + deltaFrames;
  let endFrame = view.endFrame + deltaFrames;
  if (bounds) {
    if (startFrame < bounds.minFrame) { endFrame += bounds.minFrame - startFrame; startFrame = bounds.minFrame; }
    if (endFrame > bounds.maxFrame) { startFrame -= endFrame - bounds.maxFrame; endFrame = bounds.maxFrame; }
    startFrame = Math.max(bounds.minFrame, startFrame);
  }
  return { startFrame, endFrame };
}

function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
