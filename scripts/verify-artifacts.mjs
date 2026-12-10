// Read-only acceptance check over the generated sample-data artifacts.
// Validates every headline requirement as persisted evidence:
//   6 stable groups / 3 marked events / sealed photometer truth + seal,
//   calibration deviation <= 0.3%, 3/3 exact event recovery vs truth,
//   camera gap + E2 drop geometry, revision proof (v1 range -> v2 precise,
//   hashes/sync), the dual-core 6M benchmark budget, and the fragment
//   version-selection bundle (gray <1% + masked cell drop, shared final
//   window vs two physical samples, one signed set, cell-exact parity,
//   cross-version/tamper detection, P95 <= 220 ms, sealed artifact hashes).
//
// Run: npm run verify:artifacts

import fs from 'node:fs';
import path from 'node:path';
import { readJson, readJsonl } from '../src/node/artifacts.js';
import {
  SAMPLE_DIR, BUNDLE_DIR, PHOTOMETER_DIR, ANALYSIS_DIR, REVISION_DIR,
  VERSION_SELECTION_DIR,
} from '../src/node/paths.js';
import { verifySeal, sha256Hex, canonicalString } from '../src/node/seal.js';
import {
  GRID_CELL_COUNT, SIGN_OFF_FRAME, VERSION_LAMP, VERSION_PLATE,
  EXPOSURE_ROUNDTRIP_TOLERANCE_PCT, MASKED_CELL_MIN_CLEAR_DROP_PCT,
  PREVIEW_P95_BUDGET_MS, verifyDeliveryParity,
} from '../src/core/version-selection.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

// ---- fragment version-selection bundle ---------------------------------------
const VS_DIR = VERSION_SELECTION_DIR;
const vsProof = readJsonSafe(path.join(VS_DIR, 'version-selection-proof.json'));
check('version-selection proof exists, workflow id and pipelinePass=true',
  !!vsProof && vsProof.kind === 'version-selection-proof' &&
  vsProof.workflowId === 'fragment-mosaic-version-selection' && vsProof.pipelinePass === true,
  vsProof ? `pipelinePass=${vsProof.pipelinePass}` : 'missing proof');

if (vsProof) {
  const falseGates = Object.entries(vsProof.gates ?? {}).filter(([, v]) => v !== true).map(([k]) => k);
  check('all 11 version-selection acceptance gates are true',
    Object.keys(vsProof.gates ?? {}).length === 11 && falseGates.length === 0,
    falseGates.join(',') || `${Object.keys(vsProof.gates ?? {}).length} gates true`);

  const { seal: proofSeal, ...proofCore } = vsProof;
  check('version-selection proof embedded seal verifies (canonical SHA-256)',
    verifySeal(proofCore, proofSeal), proofSeal?.canonicalSha256?.slice(0, 20) || 'no seal');

  const hashMismatches = [];
  for (const a of vsProof.artifacts ?? []) {
    const file = path.join(VS_DIR, a.file);
    if (!fs.existsSync(file)) { hashMismatches.push(`${a.file}:missing`); continue; }
    const buf = fs.readFileSync(file);
    const actualHash = sha256Hex(buf);
    if (buf.length !== a.bytes || actualHash !== a.sha256) {
      hashMismatches.push(`${a.file}:bytes ${buf.length}/${a.bytes} hash ${actualHash.slice(0, 12)}/${String(a.sha256).slice(0, 12)}`);
    }
  }
  check(`proof registers ${vsProof.artifacts?.length ?? 0} artifacts and every byte/hash matches`,
    (vsProof.artifacts?.length ?? 0) >= 11 && hashMismatches.length === 0,
    hashMismatches.join('; ') || `${vsProof.artifacts?.length} files re-hashed OK`);
}

const gray = readJsonSafe(path.join(VS_DIR, 'gray-chart-check.json'));
check('gray check passes and dark-doorplate round-trip gap is strictly < 1%',
  gray?.pass === true && Number(gray.doorplate?.gapPct) < EXPOSURE_ROUNDTRIP_TOLERANCE_PCT &&
  Number(gray.doorplate?.gapPct) < 1,
  `gap=${gray?.doorplate?.gapPct}% (tolerance ${EXPOSURE_ROUNDTRIP_TOLERANCE_PCT}%)`);
check('six known-transmittance patches all round-trip within 1%',
  gray?.grayChart?.roundTripPass === true && (gray.grayChart.patches?.length ?? 0) === 6 &&
  gray.grayChart.patches.every((p) => Number(p.roundTripGapPct) < EXPOSURE_ROUNDTRIP_TOLERANCE_PCT),
  `maxGap=${gray?.grayChart?.maxRoundTripGapPct}%`);
const probe = gray?.maskedStrokeProbe;
check('genuinely masked stroke cell unambiguously drops past the clear-drop threshold',
  probe?.detected === true && Number(probe.clearestCell?.dropPct) >= MASKED_CELL_MIN_CLEAR_DROP_PCT,
  probe ? `${probe.clearestCell.cellId} ${probe.clearestCell.before} -> ${probe.clearestCell.after} (-${probe.clearestCell.dropPct}%; threshold ${probe.thresholdClearDropPct}%)` : 'missing probe');

const windowDoc = readJsonSafe(path.join(VS_DIR, 'final-window.json'));
check('final window freezes the SAME film frame f=1008 for both versions',
  windowDoc?.frame === SIGN_OFF_FRAME && windowDoc.frozenMomentSharedByBothVersions === true &&
  (windowDoc.versions?.length ?? 0) === 2, `frame=${windowDoc?.frame}`);
const lampEval = windowDoc?.versions?.find((v) => v.versionId === VERSION_LAMP);
const plateEval = windowDoc?.versions?.find((v) => v.versionId === VERSION_PLATE);
const lampLampBand = lampEval?.sampleChecks?.find((c) => c.sampleId === 'TS-LAMP-01');
const plateLampBand = plateEval?.sampleChecks?.find((c) => c.sampleId === 'TS-LAMP-01');
const platePlateBand = plateEval?.sampleChecks?.find((c) => c.sampleId === 'TS-PLATE-01');
check('lamp-detail hits lamp-core band (66 cells) but keeps 0/8 strokes -> correctly not signed',
  lampEval?.conforms === false && lampEval.failedSampleIds?.includes('TS-PLATE-01') &&
  lampLampBand?.withinRange === true &&
  lampEval.metrics?.lampCoreSaturatedCells >= 24 && lampEval.metrics?.lampCoreSaturatedCells <= 128 &&
  lampEval.metrics?.recognizableStrokeCount === 0,
  `sat=${lampEval?.metrics?.lampCoreSaturatedCells} strokes=${lampEval?.metrics?.recognizableStrokeCount}`);
check('plate-strokes lands in BOTH physical sample ranges (89 lamp cells, 8/8 strokes)',
  plateEval?.conforms === true && (plateEval.failedSampleIds?.length ?? 1) === 0 &&
  plateLampBand?.withinRange === true && platePlateBand?.withinRange === true &&
  plateEval.metrics?.lampCoreSaturatedCells >= 24 && plateEval.metrics?.lampCoreSaturatedCells <= 128 &&
  plateEval.metrics?.recognizableStrokeCount === 8,
  `sat=${plateEval?.metrics?.lampCoreSaturatedCells} strokes=${plateEval?.metrics?.recognizableStrokeCount}`);
check('final window recommends exactly plate-strokes',
  windowDoc?.recommendedVersionId === VERSION_PLATE, `recommended=${windowDoc?.recommendedVersionId}`);

const signManifest = readJsonSafe(path.join(VS_DIR, 'sign-off.json'));
const signCellsFile = path.join(VS_DIR, 'sign-off-cells.jsonl');
const deliveryCellsFile = path.join(VS_DIR, 'delivery-cells.jsonl');
const signCells = exists(signCellsFile) ? readJsonl(signCellsFile) : [];
const deliveryCells = exists(deliveryCellsFile) ? readJsonl(deliveryCellsFile) : [];
check('sign-off-cells.jsonl and delivery-cells.jsonl each hold exactly 5184 rows',
  signCells.length === GRID_CELL_COUNT && deliveryCells.length === GRID_CELL_COUNT,
  `sign=${signCells.length} delivery=${deliveryCells.length}`);
check('every cell row has index/cellId/integer q/FNV fingerprint',
  signCells.every((c, i) => c.index === i && typeof c.cellId === 'string' &&
    Number.isInteger(c.q) && Number.isInteger(c.fingerprint)));
check('sign-off manifest signs exactly one set (plate-strokes) with gray + bands passing',
  signManifest?.versionId === VERSION_PLATE && signManifest?.signedSetCount === 1 &&
  signManifest?.cellCount === GRID_CELL_COUNT && signManifest?.grayCheckPass === true &&
  signManifest?.calibrationConformance?.conforms === true &&
  signManifest?.signedVersionIds?.length === 1,
  signManifest?.signOffId ?? 'missing manifest');
if (signManifest) {
  const { seal: manifestSeal, ...manifestCore } = signManifest;
  check('sign-off manifest seal verifies and cellsCanonicalSha256 matches the JSONL rows',
    verifySeal(manifestCore, manifestSeal) === true &&
    signManifest.cellsCanonicalSha256 === sha256Hex(canonicalString(signCells)),
    `sealOk=${verifySeal(manifestCore, manifestSeal)} cellsHash=${String(signManifest.cellsCanonicalSha256).slice(0, 16)}`);
}

const parityDoc = readJsonSafe(path.join(VS_DIR, 'delivery-parity.json'));
const rereadParity = verifyDeliveryParity(
  { deliveryId: 'verify-artifacts-reread', signOffId: signManifest?.signOffId, versionId: VERSION_PLATE, cells: deliveryCells },
  { signOffId: signManifest?.signOffId, versionId: VERSION_PLATE, cells: signCells },
);
check('delivery-parity.json is 0/5184 and a fresh JSONL read-back re-verifies cell-exact parity',
  parityDoc?.pass === true && parityDoc.comparedCells === GRID_CELL_COUNT && parityDoc.mismatchCount === 0 &&
  parityDoc.exactCellForCellSameVersion === true && rereadParity.pass === true && rereadParity.mismatchCount === 0,
  `fileMismatches=${parityDoc?.mismatchCount} rereadMismatches=${rereadParity.mismatchCount}`);

const crossDoc = readJsonSafe(path.join(VS_DIR, 'cross-version-control.json'));
check('cross-version control detects delivering the other set on all 5184 cells',
  crossDoc?.detectedMismatch === true && crossDoc.mismatchCellCount === GRID_CELL_COUNT && crossDoc.pass === false,
  `mismatchCellCount=${crossDoc?.mismatchCellCount}`);

const vsBench = readJsonSafe(path.join(VS_DIR, 'preview-latency-report.json'));
check('101-point half-res dual-preview benchmark P95 <= 220 ms (sign-off points too)',
  vsBench?.pass === true && (vsBench.samples ?? vsBench.sampleCount) === 101 &&
  Array.isArray(vsBench.seeks) && vsBench.seeks.length === 101 &&
  Number(vsBench.latency?.p95Ms) <= PREVIEW_P95_BUDGET_MS &&
  Number(vsBench.latency?.signOffPointP95Ms) <= PREVIEW_P95_BUDGET_MS,
  `p95=${vsBench?.latency?.p95Ms}ms signOffP95=${vsBench?.latency?.signOffPointP95Ms}ms samples=${vsBench?.samples} seeks=${vsBench?.seeks?.length}`);
check('latency host record confirms the quad-core budget context',
  vsBench?.host?.meetsQuadCoreBudget === true && vsBench.host.cpuCount >= 4 && vsBench.host.quadCoreBudget === 4,
  `cpuCount=${vsBench?.host?.cpuCount} ${vsBench?.host?.platform}/${vsBench?.host?.arch}`);

for (const version of [VERSION_LAMP, VERSION_PLATE]) {
  const pngFile = path.join(VS_DIR, `preview-${version}-f${SIGN_OFF_FRAME}.png`);
  const buf = fs.existsSync(pngFile) ? fs.readFileSync(pngFile) : null;
  const isPng = !!buf && buf.subarray(0, 8).equals(PNG_MAGIC);
  check(`preview ${version} canonical raster is a real 960x540 PNG`,
    !!isPng && buf.readUInt32BE(16) === 960 && buf.readUInt32BE(20) === 540 && buf.length > 2000,
    buf ? `${buf.length} bytes IHDR ${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}` : 'missing');
}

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
