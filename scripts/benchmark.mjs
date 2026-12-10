// Performance entry point: dual-core 6,000,000-pair pipeline + zoomable curve
// LOD/render timing.  Writes sample-data/benchmark-report.json.
//
// Run: npm run bench

import { writeJson, ensureDir } from '../src/node/artifacts.js';
import { SAMPLE_DIR } from '../src/node/paths.js';
import { runFullBenchmark } from '../src/node/benchmark.js';

const report = await runFullBenchmark();
ensureDir(`${SAMPLE_DIR}`);
writeJson(`${SAMPLE_DIR}/benchmark-report.json`, report);

console.log('================ performance benchmark ================');
const c = report.core;
console.log(`dual-core pipeline: ${c.pairsProcessed.toLocaleString('en-US')} pairs across ${c.workerCount} workers`);
console.log(`  wall time ${c.wallMs} ms (budget ${report.budgetMs} ms) -> ${c.pass ? 'PASS' : 'FAIL'}`);
console.log(`  per-worker process ms: ${c.aggregate.perWorkerProcessMs.join(', ')}`);
console.log(`  long/short mean deviation at scale: ${c.aggregate.longShortMeanDeviationPct}%`);
const r = report.render;
console.log(`zoomable curve render: ${r.points.toLocaleString('en-US')} points -> ${r.drawPoints} draw points`);
console.log(`  LOD decimation ${r.lodMs} ms + draw replay ${r.drawReplayMs} ms = ${r.totalMs} ms (budget ${report.budgetMs} ms) -> ${r.pass ? 'PASS' : 'FAIL'}`);
console.log(`overall: ${report.allPass ? 'PASS' : 'FAIL'}`);
console.log('report written to sample-data/benchmark-report.json');

if (!report.allPass) process.exit(1);
