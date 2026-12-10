// 6,000,000-pair dual-core benchmark + zoomable-curve render timing.
// Zero external dependencies; exactly two worker threads (dual-core budget).

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { decimateMinMax, replayPolyline } from '../core/lod.js';

const WORKER_URL = new URL('./pair-worker.js', import.meta.url);

export const BENCH_BUDGET_MS = 1800;
export const TOTAL_PAIRS = 6_000_000;
export const WORKER_COUNT = 2;

const DEFAULT_CHAINS = {
  // Two sides of a reading pair use CAM-A long vs CAM-A short calibration,
  // i.e. the per-camera long/short stability comparison at full scale.
  chainA: {
    dark: 120.0, gain: 9.6 * 1.0011, exposureFrames: 18, fps: 60, toJoint: 1,
    levelBefore: 1000, levelAfter: 620,
  },
  chainB: {
    dark: 118.0, gain: 9.6 * (1 - 0.0007), exposureFrames: 2, fps: 60, toJoint: 1,
  },
};

function runWorker(payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { type: 'module' });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('pair worker timed out'));
    }, BENCH_BUDGET_MS + 5000);
    worker.on('message', (msg) => {
      clearTimeout(timer);
      worker.terminate().then(() => {
        if (msg.ok) resolve(msg.result);
        else reject(new Error(msg.error));
      });
    });
    worker.on('error', (err) => { clearTimeout(timer); reject(err); });
    worker.postMessage(payload);
  });
}

// Full dual-core run: spawn 2 workers, split 6M pairs 3M / 3M.
export async function runDualCoreBenchmark({ totalPairs = TOTAL_PAIRS, workerCount = WORKER_COUNT } = {}) {
  const perWorker = Math.floor(totalPairs / workerCount);
  const wallStart = performance.now();
  const tasks = [];
  for (let w = 0; w < workerCount; w++) {
    tasks.push(runWorker({
      chunkId: w,
      pairs: perWorker + (w === workerCount - 1 ? totalPairs - perWorker * workerCount : 0),
      seed: 0x5eed + w * 7919,
      changeAt: Math.floor(perWorker * 0.47),
      ...DEFAULT_CHAINS,
    }));
  }
  const results = await Promise.all(tasks);
  const wallMs = Number((performance.now() - wallStart).toFixed(2));
  const pairsProcessed = results.reduce((a, r) => a + r.pairs, 0);
  return {
    kind: 'dual-core-pair-pipeline',
    workerCount,
    totalPairs,
    pairsProcessed,
    wallMs,
    budgetMs: BENCH_BUDGET_MS,
    pass: wallMs <= BENCH_BUDGET_MS && pairsProcessed === totalPairs,
    workers: results,
    aggregate: summarizeWorkers(results),
  };
}

function summarizeWorkers(results) {
  const n = results.reduce((a, r) => a + r.pairs, 0);
  const meanA = results.reduce((a, r) => a + r.meanA * r.pairs, 0) / n;
  const meanB = results.reduce((a, r) => a + r.meanB * r.pairs, 0) / n;
  return {
    meanA: Number(meanA.toFixed(4)),
    meanB: Number(meanB.toFixed(4)),
    longShortMeanDeviationPct: Number((Math.abs(meanA - meanB) / meanB * 100).toFixed(4)),
    perWorkerProcessMs: results.map((r) => r.processMs),
  };
}

// Build a 6M-point zoomable series and time LOD decimation + draw replay.
export function runRenderBenchmark({ points = TOTAL_PAIRS, widthPx = 1600 } = {}) {
  const xs = new Float64Array(points);
  const ys = new Float64Array(points);
  for (let i = 0; i < points; i++) {
    xs[i] = i;
    const phase = i / points;
    // Stable lamp with slow ripple, noise and a sharp step at 47%.
    const step = i >= Math.floor(points * 0.47) ? -380 : 0;
    ys[i] = 1000 + 12 * Math.sin(i / 900) + 5 * Math.sin(i / 37) + step + ((i * 2654435761 % 1000) / 1000 - 0.5) * 6;
  }

  const t0 = performance.now();
  const lod = decimateMinMax(xs, ys, 0, points, widthPx);
  const tLod = performance.now();

  const calls = { beginPath: 0, moveTo: 0, lineTo: 0, stroke: 0 };
  const stubCtx = {
    beginPath() { calls.beginPath++; },
    moveTo() { calls.moveTo++; },
    lineTo() { calls.lineTo++; },
    stroke() { calls.stroke++; },
  };
  const replay = replayPolyline(lod, stubCtx);
  const tDraw = performance.now();

  const lodMs = Number((tLod - t0).toFixed(2));
  const drawMs = Number((tDraw - tLod).toFixed(2));
  const totalMs = Number((tDraw - t0).toFixed(2));
  return {
    kind: 'zoomable-curve-render',
    points,
    widthPx,
    lodMs,
    drawReplayMs: drawMs,
    totalMs,
    budgetMs: BENCH_BUDGET_MS,
    pass: totalMs <= BENCH_BUDGET_MS,
    drawPoints: lod.x.length,
    buckets: lod.buckets,
    decimated: lod.decimated,
    drawCalls: { ...calls, ...replay },
  };
}

export async function runFullBenchmark() {
  const core = await runDualCoreBenchmark();
  const render = runRenderBenchmark();
  return {
    generatedAt: new Date().toISOString(),
    budgetMs: BENCH_BUDGET_MS,
    core,
    render,
    allPass: core.pass && render.pass,
  };
}

// CLI entry when executed directly.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runFullBenchmark();
  console.log(JSON.stringify(report, null, 2));
  if (!report.allPass) process.exitCode = 1;
}
