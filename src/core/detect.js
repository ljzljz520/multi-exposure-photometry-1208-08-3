// Dimming / step-change detection with exposure-geometry aware localization.
//
// Every channel (camera x exposure, or an independent supplemental stream)
// reports transition candidates with a CONFIRMED integer start range.  A
// frame-precise certificate is only issued when at least two independent
// tight sources corroborate the same frame and both temporal sides carry
// stable evidence.  Otherwise the certificate stays range-only (or is
// unsubstantiated when evidence is absent).

import { median, robustMean, clamp } from './stats.js';

export const PRECISE_MAX_WIDTH = 2; // consensus interval width allowed for frame precision
export const TIGHT_INTERVAL_WIDTH = 2;
const COARSE_WINDOW = 45;
const PEAK_MIN_SCORE = 12;
const PEAK_MIN_SEP = 120;

function mad(values, med) {
  if (values.length < 2) return 1;
  const dev = values.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  return median(dev) || 1e-6;
}

// q(f; b, L): fraction of the exposure starting at f (slots [f, f+L)) that
// lies at/after the change start frame b.
export function blendFraction(f, b, L) {
  return clamp((f + L - b) / L, 0, 1);
}

function levelWindows(points, b) {
  const pre = [];
  const post = [];
  for (const p of points) {
    if (p.f >= b - 150 && p.f <= b - 25) pre.push(p.v);
    if (p.f >= b + 25 && p.f <= b + 150) post.push(p.v);
  }
  return { pre, post };
}

// Refine one coarse peak into a per-channel localization.  The coarse score
// peak can be shifted by the blurred ramp (its windows mix transition
// samples), so it is only used as a region anchor: the geometric fit searches
// a wide integer range and evaluates a fixed neighbourhood that always
// contains the full integration ramp.
function refineTransition(ch, bCoarse) {
  const { points, lengthFrames: L } = ch;

  const { pre: preWin, post: postWin } = levelWindows(points, bCoarse);
  if (preWin.length < 8 || postWin.length < 8) {
    return {
      sourceId: ch.id, cameraId: ch.cameraId, exposure: ch.exposure, lengthFrames: L,
      coarseFrame: bCoarse, estimate: null, interval: [bCoarse, bCoarse], tight: false,
      quality: 'weak', direction: null, reason: 'insufficient_stable_windows',
      preSamples: preWin.length, postSamples: postWin.length,
    };
  }
  const muPre = robustMean(preWin);
  const muPost = robustMean(postWin);
  const delta = muPost - muPre;
  const direction = delta > 0 ? 'brighten' : 'dim';

  // Fixed neighbourhood covering the whole ramp regardless of coarse bias.
  const pad = COARSE_WINDOW + L + 12;
  const near = points.filter((p) => p.f >= bCoarse - pad && p.f <= bCoarse + pad);
  const searchLo = bCoarse - pad;
  const searchHi = bCoarse + pad;

  const scoreB = (b) => {
    let sse = 0;
    let n = 0;
    for (const p of near) {
      const q = blendFraction(p.f, b, L);
      const pred = muPre + delta * q;
      const e = p.v - pred;
      sse += e * e;
      n++;
    }
    return { sse, n };
  };

  let bestB = bCoarse;
  let best = scoreB(bCoarse);
  const scores = new Map();
  for (let b = searchLo; b <= searchHi; b++) {
    const r = scoreB(b);
    scores.set(b, r);
    if (r.sse < best.sse) { best = r; bestB = b; }
  }

  // Residual noise scale at the best fit.
  const sigma2 = Math.max(best.sse / Math.max(1, best.n - 2), 1e-6);

  // Profile interval: integer b whose fit is statistically indistinguishable
  // from the best (generous enough to cover measurement noise).
  const profileTol = Math.max(4 * sigma2, best.sse * 0.02);
  let fitLo = bestB, fitHi = bestB;
  for (let b = searchLo; b <= searchHi; b++) {
    if (scores.get(b).sse - best.sse <= profileTol) {
      fitLo = Math.min(fitLo, b);
      fitHi = Math.max(fitHi, b);
    }
  }

  // Hard geometric constraints from records that are wholly on one side.
  const residTol = Math.max(3 * Math.sqrt(sigma2), Math.abs(delta) * 0.01);
  let geoLo = -Infinity; // b must be >= f + L for all-pre records
  let geoHi = Infinity; // b must be <= f for all-post records
  let preSideCount = 0, postSideCount = 0;
  for (const p of near) {
    if (Math.abs(p.v - muPre) <= residTol && Math.abs(p.v - muPost) > residTol) {
      geoLo = Math.max(geoLo, p.f + L);
      preSideCount++;
    } else if (Math.abs(p.v - muPost) <= residTol && Math.abs(p.v - muPre) > residTol) {
      geoHi = Math.min(geoHi, p.f);
      postSideCount++;
    }
  }
  // Also count far-window evidence for the both-sides gate.
  const farPre = preWin.length;
  const farPost = postWin.length;

  // Intersect fit profile with geometric constraints; if geometry is absent
  // (only blended points), keep the fit interval.
  let lo = fitLo, hi = fitHi;
  if (Number.isFinite(geoLo)) lo = Math.max(lo, geoLo);
  if (Number.isFinite(geoHi)) hi = Math.min(hi, geoHi);
  if (lo > hi) {
    // Constraints conflict (noise / misclassification): fall back to the fit
    // envelope and flag degraded quality.
    lo = fitLo; hi = fitHi;
  }

  const width = hi - lo;
  const tight = width <= TIGHT_INTERVAL_WIDTH && best.n >= 4;
  const quality = tight ? 'strong' : (preSideCount + postSideCount >= 2 ? 'degraded' : 'weak');

  return {
    sourceId: ch.id,
    cameraId: ch.cameraId,
    exposure: ch.exposure,
    lengthFrames: L,
    coarseFrame: bCoarse,
    estimate: bestB,
    interval: [lo, hi],
    fitInterval: [fitLo, fitHi],
    geometric: { geoLo: Number.isFinite(geoLo) ? geoLo : null, geoHi: Number.isFinite(geoHi) ? geoHi : null, preSideCount, postSideCount },
    tight,
    quality,
    direction,
    muBefore: Number(muPre.toFixed(3)),
    muAfter: Number(muPost.toFixed(3)),
    delta: Number(delta.toFixed(3)),
    fitSse: Number(best.sse.toFixed(2)),
    fitPoints: best.n,
    preSamples: farPre,
    postSamples: farPost,
    hasPreSide: farPre >= 8,
    hasPostSide: farPost >= 8,
  };
}

// All transition peaks in one channel.
export function findChannelTransitions(ch) {
  const pts = ch.points;
  if (pts.length < 30) return [];
  const valuesByF = new Map(pts.map((p) => [p.f, p.v]));
  const fmin = pts[0].f;
  const fmax = pts[pts.length - 1].f;
  // Quantization / noise floor for the robust scale.  Short exposures can map
  // one raw count to several PU and a window can by chance have >50% identical
  // rounded values, making MAD collapse to zero; the floor keeps the score
  // finite and prevents one-quantum jitter from becoming a "transition".
  const quantFloor = ch.quantStep || 0;

  const peaks = [];
  for (let b = fmin + COARSE_WINDOW; b <= fmax - COARSE_WINDOW; b++) {
    const left = [];
    const right = [];
    for (let f = b - COARSE_WINDOW; f < b; f++) {
      const v = valuesByF.get(f);
      if (v != null) left.push(v);
    }
    for (let f = b; f < b + COARSE_WINDOW; f++) {
      const v = valuesByF.get(f);
      if (v != null) right.push(v);
    }
    if (left.length < 10 || right.length < 10) continue;
    const mL = median(left);
    const mR = median(right);
    const madL = mad(left, mL);
    const madR = mad(right, mR);
    const levelRef = Math.max(Math.abs(mL), Math.abs(mR), 1);
    const scaleFloor = Math.max(quantFloor, 0.0015 * levelRef, 1e-6);
    const scale = Math.max((madL + madR) / 2, scaleFloor);
    const score = Math.abs(mR - mL) / scale;
    if (score >= PEAK_MIN_SCORE) peaks.push({ b, score });
  }

  // Greedy non-maximum suppression.
  peaks.sort((a, c) => c.score - a.score);
  const kept = [];
  for (const p of peaks) {
    if (kept.every((k) => Math.abs(k.b - p.b) >= PEAK_MIN_SEP)) kept.push(p);
  }
  kept.sort((a, b) => a.b - b.b);
  return kept.map((p) => refineTransition(ch, p.b));
}

// Cluster per-channel transitions that refer to the same physical event.
export function clusterTransitions(transitionLists, radius = 45) {
  const all = transitionLists.flat();
  const clusters = [];
  for (const t of all) {
    const anchor = t.estimate ?? t.coarseFrame;
    let cluster = clusters.find((c) => Math.abs(c.anchor - anchor) <= radius);
    if (!cluster) {
      cluster = { anchor, items: [] };
      clusters.push(cluster);
    }
    cluster.items.push(t);
    // Re-anchor to the median estimate of members.
    const ests = cluster.items.map((i) => i.estimate ?? i.coarseFrame).sort((a, b) => a - b);
    cluster.anchor = ests[ests.length >> 1];
  }
  clusters.sort((a, b) => a.anchor - b.anchor);
  return clusters;
}

// Build channel descriptors from calibrated records.  `lengthByKey` may
// override exposure integration lengths (e.g. supplemental stream);
// `quantStepByKey` supplies the calibrated-PU step per raw count.
export function channelsFromRecords(records, { lengthByKey = null, quantStepByKey = null } = {}) {
  const byKey = new Map();
  for (const r of records) {
    if (r.status !== 'ok' || r.pu == null) continue;
    const key = r.sourceId || `${r.cameraId}/${r.exposure}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: key,
        cameraId: r.cameraId,
        exposure: r.exposure,
        lengthFrames: r.exposureFrames ?? 1,
        quantStep: quantStepByKey?.[key] ?? null,
        points: [],
      });
    }
    const ch = byKey.get(key);
    ch.points.push({ f: r.f, v: r.pu });
    if (r.exposureFrames) ch.lengthFrames = r.exposureFrames;
  }
  const channels = [...byKey.values()].map((ch) => {
    ch.points.sort((a, b) => a.f - b.f);
    if (lengthByKey && lengthByKey[ch.id]) ch.lengthFrames = lengthByKey[ch.id];
    if (quantStepByKey && quantStepByKey[ch.id] != null) ch.quantStep = quantStepByKey[ch.id];
    return ch;
  });
  return channels;
}
