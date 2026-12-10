// Level-of-detail decimation for zoomable curves.
//
// For each pixel bucket we keep the first/last samples plus the min/max
// extrema (ordered by their real x position).  This preserves spikes and
// step edges that naive averaging would erase, and turns 6,000,000 pairs
// into at most ~4 * canvasWidth draw points.

export function lowerBound(sortedX, target) {
  let lo = 0, hi = sortedX.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedX[mid] < target) lo = mid + 1; else hi = mid;
  }
  return lo;
}

export function upperBound(sortedX, target) {
  let lo = 0, hi = sortedX.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedX[mid] <= target) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// xs, ys: array-like numeric series with xs strictly increasing.
// Returns interleaved-ish plain arrays { x: [], y: [], buckets, dropped }.
export function decimateMinMax(xs, ys, i0, i1, maxBuckets) {
  i0 = Math.max(0, i0 | 0);
  i1 = Math.min(xs.length, i1 | 0);
  const n = i1 - i0;
  if (n <= 0) return { x: [], y: [], buckets: 0, sourcePoints: 0, decimated: false };

  // If the visible samples already fit comfortably, draw them all.
  if (n <= maxBuckets * 2) {
    const x = new Array(n);
    const y = new Array(n);
    for (let k = 0; k < n; k++) { x[k] = xs[i0 + k]; y[k] = ys[i0 + k]; }
    return { x, y, buckets: n, sourcePoints: n, decimated: false };
  }

  const bucketCount = Math.max(1, Math.min(maxBuckets, n));
  const outX = [];
  const outY = [];

  for (let b = 0; b < bucketCount; b++) {
    const bs = i0 + Math.floor((b * n) / bucketCount);
    const be = i0 + Math.floor(((b + 1) * n) / bucketCount);
    let iMin = bs, iMax = bs;
    let yMin = ys[bs], yMax = ys[bs];
    for (let i = bs + 1; i < be; i++) {
      const y = ys[i];
      if (y < yMin) { yMin = y; iMin = i; }
      if (y > yMax) { yMax = y; iMax = i; }
    }
    const idxs = [bs, be - 1, iMin, iMax];
    idxs.sort((a, c) => a - c);
    let lastIdx = -1;
    for (const idx of idxs) {
      if (idx === lastIdx) continue;
      lastIdx = idx;
      outX.push(xs[idx]);
      outY.push(ys[idx]);
    }
  }

  return { x: outX, y: outY, buckets: bucketCount, sourcePoints: n, decimated: true };
}

// Build the render-ready LOD series for a frame window [viewStart, viewEnd].
export function buildRenderLod(series, viewStart, viewEnd, widthPx) {
  const { xs, ys } = series;
  const i0 = Math.max(0, lowerBound(xs, viewStart));
  const i1 = Math.min(xs.length, upperBound(xs, viewEnd) === xs.length ? xs.length : upperBound(xs, viewEnd));
  const maxBuckets = Math.max(2, Math.floor(widthPx));
  return decimateMinMax(xs, ys, i0, i1, maxBuckets);
}

// Pure draw-command recorder used by tests / headless timing: replays the LOD
// polyline into a minimal context-like object and counts work.
export function replayPolyline(lod, ctx) {
  if (lod.x.length === 0) return { moves: 0, lines: 0 };
  ctx.beginPath?.();
  ctx.moveTo(lod.x[0], lod.y[0]);
  let lines = 0;
  for (let i = 1; i < lod.x.length; i++) {
    ctx.lineTo(lod.x[i], lod.y[i]);
    lines++;
  }
  ctx.stroke?.();
  return { moves: 1, lines };
}
