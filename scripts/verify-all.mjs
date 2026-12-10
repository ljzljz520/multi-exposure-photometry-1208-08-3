// One-command end-to-end acceptance pipeline for the Joint Photometric Window:
//   generate canonical sample + sealed truth
//   -> analyze (calibration invariant + 3 certificates + truth verification)
//   -> revise (add independent short exposure; synchronous cert/frame revision)
//   -> select-versions (fragment version-selection: gray check, final window,
//      cell-exact sign-off/delivery parity, cross-version control, P95 bench)
//   -> benchmark (dual-core 6M pairs + 6M curve render)
//   -> artifact consistency checks
//   -> node:test suite (pure core + policy + revision + math + bench + server)
//
// Optional real-browser verification:
//   node scripts/verify-all.mjs --ui     (or UI_SMOKE=1)
// Requires the Puppeteer/Chrome tooling used by scripts/ui-smoke.mjs.
//
// Run: npm run verify

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const node = process.execPath;

const steps = [
  ['generate sample bundle + sealed photometer truth', ['scripts/generate-sample.mjs']],
  ['analyze calibration / events / gaps / truth', ['scripts/run-analysis.mjs']],
  ['revise E2: add back independent short exposure', ['scripts/revise-demo.mjs']],
  ['fragment version-selection: gray check + final window + cell parity + P95', ['scripts/version-selection.mjs']],
  ['run dual-core 6M-pair + render benchmark', ['scripts/benchmark.mjs']],
  ['verify persisted artifacts', ['scripts/verify-artifacts.mjs']],
];

function run(stepName, args, { allowFailure = false } = {}) {
  console.log(`\n======================================================================`);
  console.log(`[verify-all] STEP: ${stepName}`);
  console.log(`[verify-all] $ ${node} ${args.join(' ')}`);
  console.log(`======================================================================`);
  const result = spawnSync(node, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.status !== 0) {
    if (allowFailure) return false;
    console.error(`\n[verify-all] FAILED at step: ${stepName} (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
  return true;
}

const started = Date.now();
for (const [name, args] of steps) run(name, args);

// Unit/integration test suite: pass the explicit test files (portable across
// Node versions; the package.json `test` script uses the same glob).
const testFiles = fs.readdirSync(path.join(ROOT, 'test'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => path.join('test', f));
run(`node:test suite (${testFiles.length} files)`, ['--test', ...testFiles]);

const withUi = process.argv.includes('--ui') || process.env.UI_SMOKE === '1';
if (withUi) {
  run('Puppeteer/Chrome UI smoke (30 interactions)', ['scripts/ui-smoke.mjs']);
} else {
  console.log('\n[verify-all] skipping browser UI smoke (pass --ui or UI_SMOKE=1 to run it; `npm run verify:ui` runs it directly)');
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(`\n======================================================================`);
console.log(`[verify-all] ALL ACCEPTANCE STAGES PASSED in ${secs}s`);
console.log(`  start the app:        npm start   -> http://127.0.0.1:8080`);
console.log(`  browser verification: npm run verify:ui`);
console.log(`  artifacts:            sample-data/ (analysis/, revision/, benchmark-report.json)`);
console.log(`======================================================================`);
