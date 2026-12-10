// Runs the full analysis over sample-data/bundle and writes:
//   sample-data/analysis/certificates.json   (3 dimming certificates)
//   sample-data/analysis/detection-report.json
//   sample-data/analysis/gap-map.json
//   sample-data/analysis/verification.json   (vs sealed photometer truth)
//
// Run: npm run analyze

import fs from 'node:fs';
import { readJson, readJsonl, writeJson, ensureDir } from '../src/node/artifacts.js';
import { SAMPLE_DIR, BUNDLE_DIR, PHOTOMETER_DIR, ANALYSIS_DIR } from '../src/node/paths.js';
import { verifySeal } from '../src/node/seal.js';
import { calibrateAll } from '../src/core/calibration.js';
import { analyzeRecords } from '../src/core/certificate.js';
import { findChannelHoles, findCameraGaps } from '../src/core/timeline.js';
import { verifyAgainstTruth } from '../src/core/verify-truth.js';
import { EVENTS, CAMERAS } from '../src/core/scenario.js';

ensureDir(ANALYSIS_DIR);

const calibration = readJson(`${BUNDLE_DIR}/calibration.json`);
const stableGroupsDoc = readJson(`${BUNDLE_DIR}/stable-groups.json`);
const recordsRaw = readJsonl(`${BUNDLE_DIR}/records.jsonl`);
const truth = readJson(`${PHOTOMETER_DIR}/truth.json`);
const seal = readJson(`${PHOTOMETER_DIR}/seal.json`);

const sealOk = verifySeal(truth, seal);
console.log(`[analyze] photometer seal verification: ${sealOk ? 'PASS' : 'FAIL'} (${seal.canonicalSha256.slice(0, 20)}…)`);
if (!sealOk) {
  console.error('[analyze] sealed photometer truth is tampered; refusing to verify.');
  process.exit(2);
}

// Apply each camera's own delivered calibration to raw counts.
const records = calibrateAll(recordsRaw, calibration);

// Calibrated-PU step per raw count (needed by the robust change scanner to
// avoid MAD collapse on quantized short-exposure channels).
const quantStepByKey = {};
for (const [camId, cam] of Object.entries(calibration.cameras)) {
  for (const [exp, ce] of Object.entries(cam.exposures)) {
    const tSec = ce.exposureFrames / calibration.frameRateHz;
    quantStepByKey[`${camId}/${exp}`] = 1 / (ce.gain * tSec * (cam.toJoint ?? 1));
  }
}

const analysis = analyzeRecords(records, {
  eventOrder: EVENTS,
  fps: calibration.frameRateHz,
  quantStepByKey,
});

const channelHoles = findChannelHoles(recordsRaw);
const cameraGaps = findCameraGaps(recordsRaw, CAMERAS);
const gapMap = {
  channelHoles: channelHoles.map((h) => ({
    key: h.key, cameraId: h.cameraId, exposure: h.exposure,
    startFrame: h.startFrame, endFrame: h.endFrame,
    durationFrames: h.endFrame - h.startFrame, kind: h.kind,
  })),
  cameraGaps,
};

const verification = verifyAgainstTruth({
  analysis,
  truth,
  records: recordsRaw, // deviation recomputes calibration itself
  stableGroups: stableGroupsDoc.groups,
  calibration,
});

const certificates = analysis.certificates.map((c) => ({ ...c, sealedTruth: truth.crossingTakes.find((t) => t.eventId === c.eventId) || null }));

writeJson(`${ANALYSIS_DIR}/certificates.json`, {
  generatedAt: new Date().toISOString(),
  count: certificates.length,
  certificates,
});
writeJson(`${ANALYSIS_DIR}/detection-report.json`, {
  generatedAt: new Date().toISOString(),
  channels: analysis.channels,
  transitions: analysis.transitions,
});
writeJson(`${ANALYSIS_DIR}/gap-map.json`, gapMap);
writeJson(`${ANALYSIS_DIR}/verification.json`, verification);

// ---- human-readable checklist ------------------------------------------------
console.log('\n================ Joint photometric analysis ================');
console.log(`stable calibration rows: ${verification.deviation.rows.length}`);
console.log(`max |long-short mean deviation| in stable segments: ${verification.deviation.maxAbsDeviationPct}%  (limit 0.3%) -> ${verification.deviation.allPass ? 'PASS' : 'FAIL'}`);
for (const c of certificates) {
  const rng = c.startRange ? `[${c.startRange[0]}, ${c.startRange[1]}]` : 'none';
  console.log(`\n[${c.certificateId}] ${c.status} direction=${c.direction} startFrame=${c.startFrame ?? '—'} range=${rng}`);
  console.log(`  rule: ${c.precisionRule}`);
  for (const e of c.evidence) {
    console.log(`  - ${e.sourceId.padEnd(22)} ${e.quality.padEnd(8)} est=${String(e.estimate).padStart(5)} interval=[${e.interval[0]},${e.interval[1]}] sides=${e.hasPreSide ? 'pre' : '--'}/${e.hasPostSide ? 'post' : '--'}`);
  }
}
console.log('\ngaps:');
for (const g of gapMap.cameraGaps) console.log(`  CAMERA GAP ${g.cameraId} frames [${g.startFrame},${g.endFrame}) ${g.durationSec}s`);
for (const h of gapMap.channelHoles) console.log(`  channel hole ${h.key} [${h.startFrame},${h.endFrame}) ${h.kind}`);

console.log(`\ntruth verification: ${verification.passedChecks}/${verification.totalChecks} checks passed -> ${verification.allPass ? 'ALL PASS' : 'FAIL'}`);
for (const chk of verification.checks.filter((c) => !c.ok)) console.log(`  FAIL ${chk.id}: ${chk.detail}`);

if (!verification.allPass) process.exit(1);
console.log('\n[analyze] reports written to', ANALYSIS_DIR);
