// Read-only acceptance check over the generated sample-data artifacts.
// Validates every headline requirement as persisted evidence:
//   6 stable groups / 3 marked events / sealed photometer truth + seal,
//   calibration deviation <= 0.3%, 3/3 exact event recovery vs truth,
//   camera gap + E2 drop geometry, revision proof (v1 range -> v2 precise,
//   hashes/sync), and the dual-core 6M benchmark budget.
//
// Run: npm run verify:artifacts

import fs from 'node:fs';
import path from 'node:path';
import { readJson, readJsonl } from '../src/node/artifacts.js';
import {
  SAMPLE_DIR, BUNDLE_DIR, PHOTOMETER_DIR, ANALYSIS_DIR, REVISION_DIR,
} from '../src/node/paths.js';
import { verifySeal } from '../src/node/seal.js';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
function readJsonSafe(file) {
  try { return readJson(file); } catch { return null; }
}
function exists(file) { return fs.existsSync(file); }

// ---- bundle records ---------------------------------------------------------
const recordsFile = path.join(BUNDLE_DIR, 'records.jsonl');
check('bundle/records.jsonl exists', exists(recordsFile));
let records = [];
if (exists(recordsFile)) {
  records = readJsonl(recordsFile);
  check('record count = 14,400 (2 cameras x 2 exposures x 3600 frames)', records.length === 14400, `got ${records.length}`);
  const ids = new Set(records.map((r) => r.id));
  check('record ids unique', ids.size === records.length);
  const okCount = records.filter((r) => r.status === 'ok').length;
  const missingCount = records.filter((r) => r.status === 'missing').length;
  const droppedCount = records.filter((r) => r.status === 'dropped').length;
  check('tombstone counts 14136 ok / 240 missing / 24 dropped',
    okCount === 14136 && missingCount === 240 && droppedCount === 24,
    `ok=${okCount} missing=${missingCount} dropped=${droppedCount}`);
}

const calibration = readJsonSafe(path.join(BUNDLE_DIR, 'calibration.json'));
check('bundle/calibration.json has 60 fps and both cameras',
  calibration?.frameRateHz === 60 && Object.keys(calibration?.cameras ?? {}).length === 2);

const groupsDoc = readJsonSafe(path.join(BUNDLE_DIR, 'stable-groups.json'));
check('exactly 6 stable-light groups', (groupsDoc?.groups?.length ?? 0) === 6,
  `got ${groupsDoc?.groups?.length}`);

const holesDoc = readJsonSafe(path.join(BUNDLE_DIR, 'observation-holes.json'));
check('two observation holes annotated (CAM-B outage + CAM-A SE drop)',
  (holesDoc?.holes?.length ?? 0) === 2 &&
  holesDoc.holes.some((h) => h.id === 'HOLE-CAMB-GAP') &&
  holesDoc.holes.some((h) => h.id === 'HOLE-CAMA-SE-DROP'));

const manifest = readJsonSafe(path.join(BUNDLE_DIR, 'manifest.json'));
check('bundle manifest recordCount=14400', manifest?.recordCount === 14400, `got ${manifest?.recordCount}`);

// ---- sealed photometer truth ------------------------------------------------
const truth = readJsonSafe(path.join(PHOTOMETER_DIR, 'truth.json'));
const seal = readJsonSafe(path.join(PHOTOMETER_DIR, 'seal.json'));
check('photometer truth seal verifies (canonical SHA-256)', !!truth && !!seal && verifySeal(truth, seal),
  seal?.canonicalSha256?.slice(0, 20) || 'no seal');
check('truth splits 6 non-crossing stable takes and 3 crossing takes',
  truth?.stableTakes?.length === 6 && truth.stableTakes.every((t) => t.crossesDimming === false) &&
  truth.crossingTakes?.length === 3 &&
  truth.crossingTakes.map((t) => `${t.eventId}:${t.direction}@${t.startFrame}`).join(',')
    === 'E1:dim@600,E2:brighten@1500,E3:dim@2100');

// ---- analysis certificates + verification -----------------------------------
const certDoc = readJsonSafe(path.join(ANALYSIS_DIR, 'certificates.json'));
const certs = certDoc?.certificates ?? [];
check('analysis/certificates.json has 3 certificates', certs.length === 3, `got ${certs.length}`);
const expected = [
  ['E1', 'frame_precise', 600, 'dim'],
  ['E2', 'frame_precise', 1500, 'brighten'],
  ['E3', 'frame_precise', 2100, 'dim'],
];
for (const [id, status, frame, dir] of expected) {
  const c = certs.find((x) => x.eventId === id);
  check(`${id} recovered: ${status} ${dir} @ f=${frame} (direction + start frame exact)`,
    !!c && c.status === status && c.startFrame === frame && c.direction === dir &&
    Array.isArray(c.startRange) && c.startRange[0] === frame && c.startRange[1] === frame,
    c ? `status=${c.status} dir=${c.direction} frame=${c.startFrame} range=${JSON.stringify(c.startRange)}` : 'missing');
}
const e2 = certs.find((c) => c.eventId === 'E2');
if (e2) {
  const tight = e2.evidence.filter((e) => e.tight && e.estimate != null);
  const aShort = e2.evidence.find((e) => e.cameraId === 'CAM-A' && e.exposure === 'short');
  check('E2 keeps the dropped CAM-A/short source as degraded [1489,1512] while >=2 tight sources agree at 1500',
    tight.length >= 2 && tight.every((e) => e.estimate === 1500) &&
    aShort?.tight === false && JSON.stringify(aShort?.interval) === '[1489,1512]',
    `tight=${tight.map((e) => e.sourceId).join('+')}; CAM-A/short interval=${JSON.stringify(aShort?.interval)}`);
  check('E2 certificate carries sealed-truth cross-check line',
    !!e2.sealedTruth && e2.sealedTruth.direction === 'brighten' && e2.sealedTruth.startFrame === 1500);
}

const verification = readJsonSafe(path.join(ANALYSIS_DIR, 'verification.json'));
check('truth verification 16/16 allPass',
  verification?.allPass === true && verification.passedChecks === 16 && verification.totalChecks === 16,
  `${verification?.passedChecks}/${verification?.totalChecks}`);
check('max long/short stable deviation <= 0.3% (measured 0.2134%)',
  verification?.deviation?.allPass === true && verification.deviation.maxAbsDeviationPct <= 0.3,
  `max=${verification?.deviation?.maxAbsDeviationPct}% rows=${verification?.deviation?.rows?.length}`);

const gapMap = readJsonSafe(path.join(ANALYSIS_DIR, 'gap-map.json'));
check('gap map: exactly one camera gap CAM-B [1240,1360)',
  gapMap?.cameraGaps?.length === 1 &&
  gapMap.cameraGaps[0].cameraId === 'CAM-B' &&
  gapMap.cameraGaps[0].startFrame === 1240 && gapMap.cameraGaps[0].endFrame === 1360,
  JSON.stringify(gapMap?.cameraGaps?.map((g) => `${g.cameraId}[${g.startFrame},${g.endFrame})`)));
check('gap map: CAM-A/short drop hole [1488,1512) recorded',
  (gapMap?.channelHoles ?? []).some((h) => h.key === 'CAM-A/short' &&
    h.startFrame === 1488 && h.endFrame === 1512 && h.kind === 'dropped'));

// ---- revision proof ----------------------------------------------------------
const proof = readJsonSafe(path.join(SAMPLE_DIR, 'revision-proof.json'));
check('revision-proof.json pass=true', proof?.pass === true);
check('revision v1 was range_only with confirmable envelope [1489,1512] and no frame',
  proof?.stage1?.certificateStatus === 'range_only' && proof.stage1.startFrame === null &&
  JSON.stringify(proof.stage1.startRange) === '[1489,1512]');
check('revision v2 is frame_precise brighten @ 1500',
  proof?.stage2?.certificateStatus === 'frame_precise' && proof.stage2.startFrame === 1500 &&
  proof.stage2.direction === 'brighten');
check('supplement added 220 independent short records over [1400,1620)',
  proof?.supplement?.recordsAdded === 220 &&
  proof.supplement.sourceId === 'CAM-A/short-independent' &&
  proof.supplement.frames.startFrame === 1400 && proof.supplement.frames.endFrame === 1620);
check('neighbour stable intervals untouched (200 records) and all preexisting hashes unchanged',
  proof?.stability?.neighborRecordCount === 200 &&
  proof.stability.neighborIntervalsUnchanged === true &&
  proof.stability.allPreexistingFrameHashesUnchanged === true);
check('certificate/manifest/log revisions synchronized',
  proof?.synchronization?.certificateRevision === 2 &&
  proof.synchronization.manifestRevision === 2 &&
  proof.synchronization.certificateManifestInSync === true &&
  proof.synchronization.revisionLogInSync === true);

const wsCert = readJsonSafe(path.join(REVISION_DIR, 'workspace', 'certificates', 'cert-E2.json'));
const wsV1 = readJsonSafe(path.join(REVISION_DIR, 'workspace', 'certificates', 'history', 'cert-E2.v1.json'));
const wsProof = readJsonSafe(path.join(REVISION_DIR, 'workspace', 'revision-proof.json'));
check('revision workspace on disk holds v2 certificate and preserved v1 snapshot',
  wsCert?.revision === 2 && wsCert?.status === 'frame_precise' && wsCert?.startFrame === 1500 &&
  wsV1?.revision === 1 && wsV1?.status === 'range_only' && wsProof?.pass === true);

// ---- performance report ------------------------------------------------------
const bench = readJsonSafe(path.join(SAMPLE_DIR, 'benchmark-report.json'));
check('benchmark report allPass', bench?.allPass === true);
check('dual-core 6,000,000 pairs in exactly 2 workers under 1800 ms',
  bench?.core?.workerCount === 2 && bench.core.pairsProcessed === 6_000_000 &&
  bench.core.pass === true && bench.core.wallMs <= 1800,
  `wall=${bench?.core?.wallMs} ms`);
check('6M-point zoomable curve LOD+draw under 1800 ms',
  bench?.render?.points === 6_000_000 && bench.render.pass === true && bench.render.totalMs <= 1800,
  `lod+draw=${bench?.render?.totalMs} ms (lod ${bench?.render?.lodMs} + draw ${bench?.render?.drawReplayMs})`);

// ---- optional UI report (informational) --------------------------------------
const uiReport = readJsonSafe(path.join(SAMPLE_DIR, 'ui-shots', 'ui-smoke-report.json'));
if (uiReport) {
  check('last Puppeteer UI smoke report', uiReport.failed === 0 && uiReport.passed === uiReport.total,
    `${uiReport.passed}/${uiReport.total} checks`);
} else {
  console.log('INFO  ui-shots/ui-smoke-report.json absent (run `npm run verify:ui` with Chrome to generate)');
}

// ---- summary -----------------------------------------------------------------
const failed = checks.filter((c) => !c.ok);
console.log(`\n[verify-artifacts] ${checks.length - failed.length}/${checks.length} artifact checks passed`);
if (failed.length) {
  console.error(`[verify-artifacts] ${failed.length} FAILURE(S):`);
  for (const c of failed) console.error(`  - ${c.name}${c.detail ? `  — ${c.detail}` : ''}`);
  process.exit(1);
}
console.log('[verify-artifacts] all persisted acceptance evidence is consistent');
