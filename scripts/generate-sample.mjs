// Generates the canonical sample bundle:
//   sample-data/bundle/         calibration, stable groups, holes, records
//   sample-data/photometer/     sealed photometer ground truth + seal
//   sample-data/scenario.json   reproducible scenario definition
//
// Run: npm run generate

import {
  FPS, N_FRAMES, CAMERAS, EVENTS, STABLE_GROUPS, OBSERVATION_HOLES,
  CALIBRATION, buildSampleRecords, buildPhotometerTruth,
} from '../src/core/scenario.js';
import { writeJson, writeJsonl, ensureDir, rmrf } from '../src/node/artifacts.js';
import { SAMPLE_DIR, BUNDLE_DIR, PHOTOMETER_DIR } from '../src/node/paths.js';
import { sealObject } from '../src/node/seal.js';

const started = Date.now();
rmrf(SAMPLE_DIR);
ensureDir(BUNDLE_DIR);
ensureDir(PHOTOMETER_DIR);

const records = buildSampleRecords();
const okCount = records.filter((r) => r.status === 'ok').length;
const missingCount = records.length - okCount;

writeJson(pathJoin(SAMPLE_DIR, 'scenario.json'), {
  version: 1,
  generatedBy: 'scripts/generate-sample.mjs',
  fps: FPS,
  nFrames: N_FRAMES,
  frameConvention: 'frame f labels slot [f/FPS,(f+1)/FPS); exposure record keyed by start frame integrates [f,f+L)',
  cameras: CAMERAS,
  events: EVENTS,
  stableGroups: STABLE_GROUPS,
  observationHoles: OBSERVATION_HOLES,
  calibration: CALIBRATION,
});

writeJson(pathJoin(BUNDLE_DIR, 'calibration.json'), CALIBRATION);
writeJson(pathJoin(BUNDLE_DIR, 'stable-groups.json'), {
  unit: 'PU',
  tolerancePct: 0.3,
  groups: STABLE_GROUPS.map(({ id, recordId, startFrame, endFrame, phase }) => ({
    id, recordId, startFrame, endFrame, phase,
  })),
});
writeJson(pathJoin(BUNDLE_DIR, 'observation-holes.json'), { holes: OBSERVATION_HOLES });
writeJsonl(pathJoin(BUNDLE_DIR, 'records.jsonl'), records);
writeJson(pathJoin(BUNDLE_DIR, 'manifest.json'), {
  bundleVersion: 1,
  recordFile: 'records.jsonl',
  recordCount: records.length,
  okCount,
  missingCount,
  channels: CAMERAS.flatMap((c) => ['long', 'short'].map((e) => ({
    key: `${c.id}/${e}`, cameraId: c.id, exposure: e, exposureFrames: c[e].exposureFrames,
  }))),
  frameImage: { width: 320, height: 240, endpoint: '/api/frame' },
});

// Sealed photometer truth (written before any analysis; seal over canonical JSON).
const truth = buildPhotometerTruth();
const seal = sealObject(truth);
writeJson(pathJoin(PHOTOMETER_DIR, 'truth.json'), truth);
writeJson(pathJoin(PHOTOMETER_DIR, 'seal.json'), {
  ...seal,
  truthFile: 'truth.json',
  sealedAt: truth.sealedAt,
  verification: 'npm run analyze  # recomputes canonical SHA-256',
});

console.log('[generate] sample bundle written to', SAMPLE_DIR);
console.log(`[generate] frames=${N_FRAMES} fps=${FPS} records=${records.length} (ok=${okCount}, missing/dropped=${missingCount})`);
console.log(`[generate] stable groups=${STABLE_GROUPS.length} events=${EVENTS.length} holes=${OBSERVATION_HOLES.length}`);
console.log(`[generate] photometer truth sealed sha256=${seal.canonicalSha256.slice(0, 16)}…`);
console.log(`[generate] took ${Date.now() - started} ms`);

function pathJoin(...parts) {
  return parts.join('/').replace(/\/+/g, '/');
}
