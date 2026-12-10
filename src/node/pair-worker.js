// Worker thread: processes one chunk of aligned reading pairs through the same
// calibration / alignment / stable-deviation / change-scan math used by the
// core pipeline.  Two of these workers form the "dual-core" benchmark.

import { parentPort } from 'node:worker_threads';

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function processPairChunk(message) {
  const { chunkId, pairs, seed, chainA, chainB, changeAt } = message;
  const rng = lcg(seed);
  const data = new Float64Array(pairs * 2);

  // Fill raw pairs with a stable lamp (~1000 PU) plus one real step so the
  // change scanner has something to find; deterministic per chunk seed.
  for (let i = 0; i < pairs; i++) {
    const level = i >= changeAt ? chainA.levelAfter ?? 620 : chainA.levelBefore ?? 1000;
    const wobble = (rng() - 0.5) * 3.0;
    const tA = chainA.exposureFrames / chainA.fps;
    const tB = chainB.exposureFrames / chainB.fps;
    data[i * 2] = Math.round(chainA.dark + chainA.gain * tA * (level + wobble) + (rng() - 0.5) * 4);
    data[i * 2 + 1] = Math.round(chainB.dark + chainB.gain * tB * (level + wobble) + (rng() - 0.5) * 4);
  }

  const t0 = performance.now();
  let sumA = 0, sumB = 0, sumSqA = 0, sumSqB = 0;
  let minA = Infinity, maxA = -Infinity;
  let aligned = 0;
  // Coarse change scan on calibrated A values sampled every 64 pairs.
  const sample = [];
  const calA = (raw) => ((raw - chainA.dark) / (chainA.gain * (chainA.exposureFrames / chainA.fps))) * chainA.toJoint;
  const calB = (raw) => ((raw - chainB.dark) / (chainB.gain * (chainB.exposureFrames / chainB.fps))) * chainB.toJoint;

  for (let i = 0; i < pairs; i++) {
    const puA = calA(data[i * 2]);
    const puB = calB(data[i * 2 + 1]);
    if (Number.isFinite(puA) && Number.isFinite(puB)) aligned++;
    sumA += puA; sumB += puB;
    sumSqA += puA * puA; sumSqB += puB * puB;
    if (puA < minA) minA = puA;
    if (puA > maxA) maxA = puA;
    if ((i & 63) === 0) sample.push(puA);
  }

  // Windowed mean-difference scan over the sampled series.
  const W = 40;
  let bestScore = 0, bestIdx = -1;
  for (let i = W; i < sample.length - W; i++) {
    let la = 0, ra = 0;
    for (let k = i - W; k < i; k++) la += sample[k];
    for (let k = i; k < i + W; k++) ra += sample[k];
    la /= W; ra /= W;
    const score = Math.abs(ra - la);
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  }

  const processMs = performance.now() - t0;
  const n = pairs;
  return {
    chunkId,
    pairs: n,
    alignedPairs: aligned,
    processMs: Number(processMs.toFixed(3)),
    meanA: Number((sumA / n).toFixed(4)),
    meanB: Number((sumB / n).toFixed(4)),
    stdA: Number(Math.sqrt(Math.max(0, sumSqA / n - (sumA / n) ** 2)).toFixed(4)),
    rangeA: [Number(minA.toFixed(2)), Number(maxA.toFixed(2))],
    crossChannelMeanDeviationPct: Number((Math.abs(sumA / n - sumB / n) / (sumA / n) * 100).toFixed(4)),
    changeScan: { sampledIndex: bestIdx, approxPairIndex: bestIdx * 64, jumpPU: Number(bestScore.toFixed(2)) },
  };
}

parentPort.on('message', (msg) => {
  try {
    const result = processPairChunk(msg);
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err && err.stack || err) });
  }
});
