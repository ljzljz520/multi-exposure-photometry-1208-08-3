// Performance acceptance: exactly two worker threads process 6,000,000
// reading pairs and the 6M-point zoomable curve LOD+replay stays inside the
// 1800 ms dual-core budget.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runFullBenchmark, runRenderBenchmark, TOTAL_PAIRS, WORKER_COUNT, BENCH_BUDGET_MS } from '../src/node/benchmark.js';

describe('dual-core 6M-pair benchmark', () => {
  test('two workers process all 6,000,000 pairs within 1800 ms', async () => {
    const report = await runFullBenchmark();
    assert.equal(report.budgetMs, BENCH_BUDGET_MS);
    assert.equal(report.core.workerCount, WORKER_COUNT);
    assert.equal(report.core.workerCount, 2);
    assert.equal(report.core.totalPairs, TOTAL_PAIRS);
    assert.equal(report.core.pairsProcessed, 6_000_000);
    assert.equal(report.core.workers.length, 2);
    assert.ok(report.core.wallMs <= BENCH_BUDGET_MS,
      `core wall ${report.core.wallMs} ms > ${BENCH_BUDGET_MS}`);
    assert.ok(report.core.pass);
    // The long/short calibration comparison at scale must itself stay tight.
    assert.ok(report.core.aggregate.longShortMeanDeviationPct <= 0.3,
      `scale deviation ${report.core.aggregate.longShortMeanDeviationPct}%`);
  }, 30000);

  test('6M-point curve LOD + draw replay renders within 1800 ms', () => {
    const r = runRenderBenchmark();
    assert.equal(r.points, 6_000_000);
    assert.ok(r.decimated, '6M points must be bucket-decimated');
    assert.ok(r.drawPoints <= r.widthPx * 4 + 4);
    assert.ok(r.totalMs <= BENCH_BUDGET_MS, `render ${r.totalMs} ms > ${BENCH_BUDGET_MS}`);
    assert.ok(r.pass);
  });
});
