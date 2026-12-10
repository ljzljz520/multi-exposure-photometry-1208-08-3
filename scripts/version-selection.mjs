// Generates the persisted evidence bundle for the 残片拼接选版流程 under
// sample-data/version-selection/:
//
//   scene.json                    canonical film/grid/threshold/sample spec
//   gray-chart-check.json         1x vs 2x exposure round-trip (<1%) + masked
//                                 stroke negative control (cell must drop)
//   final-window.json             one frozen frame, both versions vs the two
//                                 physical transmission sample bands
//   sign-off-cells.jsonl          the signed set: 5184 per-cell q + FNV ids
//   sign-off.json                 sign-off manifest + cells SHA-256 + seal
//   delivery-cells.jsonl          the delivered master cells (same version)
//   delivery-parity.json          cell-for-cell parity result (0 mismatches)
//   cross-version-control.json    delivering the OTHER scheme -> 5184 mismatches
//   preview-latency-report.json   101 drag points P50/P95/P99 vs 220 ms budget
//   preview-*-f1008.png           real 960x540 RGBA raster of both schemes
//   version-selection-proof.json aggregate verdict + artifact hashes + seal
//
// Run: npm run select-versions

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJson, writeJsonl, readJsonl, ensureDir, rmrf } from '../src/node/artifacts.js';
import { VERSION_SELECTION_DIR } from '../src/node/paths.js';
import { encodePNG } from '../src/node/png.js';
import { sha256Hex, canonicalString, sealObject, verifySeal } from '../src/node/seal.js';
import {
  WORKFLOW_ID, WORKFLOW_LABEL, WORKFLOW_VERSION,
  TRIAL_FPS, TRIAL_DURATION_SEC, TRIAL_FRAME_COUNT,
  SOURCE_WIDTH, SOURCE_HEIGHT, PREVIEW_SCALE, PREVIEW_WIDTH, PREVIEW_HEIGHT,
  GRID_COLS, GRID_ROWS, CELL_PX_W, CELL_PX_H, GRID_CELL_COUNT,
  SIGN_OFF_FRAME, SIGN_OFF_TIME_SEC, SIGN_OFF_POINTS_SEC, SIGN_OFF_POINTS,
  VERSION_LAMP, VERSION_PLATE, VERSION_IDS, VERSION_META,
  EXPOSURE_ROUNDTRIP_TOLERANCE_PCT, MASKED_CELL_MIN_CLEAR_DROP_PCT,
  PREVIEW_P95_BUDGET_MS, QUAD_CORE_BUDGET, SATURATION_Q,
  STROKE_MIN_DELTA_Q, STROKE_MIN_WEBER, ACQUISITION_CHAIN,
  MASK_TRANSMITTANCE, MASK_PROBE_STROKE_ID, GRAY_CHART_ID, GRAY_CHART_PATCHES,
  PHYSICAL_SAMPLES, GEOMETRY, REGION, STROKE_DEFS, TOTAL_STROKES,
  LAMP_TONE_POINTS, PLATE_TONE_POINTS,
  runVersionSelectionPipeline, seekDualPreview, verifyDeliveryParity,
} from '../src/core/version-selection.js';

const started = Date.now();
rmrf(VERSION_SELECTION_DIR);
ensureDir(VERSION_SELECTION_DIR);
const outPath = (name) => path.join(VERSION_SELECTION_DIR, name);

const artifactHashes = [];
function persistText(name, text) {
  const file = outPath(name);
  fs.writeFileSync(file, text);
  artifactHashes.push({ file: name, bytes: Buffer.byteLength(text), sha256: sha256Hex(text) });
  return file;
}
function persistJson(name, obj) {
  return persistText(name, JSON.stringify(obj, null, 2) + '\n');
}
function persistJsonl(name, rows) {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  return persistText(name, text);
}
function persistPng(name, pngBuffer) {
  const file = outPath(name);
  fs.writeFileSync(file, pngBuffer);
  artifactHashes.push({ file: name, bytes: pngBuffer.length, sha256: sha256Hex(pngBuffer) });
  return file;
}

console.log(`[select-versions] workflow: ${WORKFLOW_LABEL} (${WORKFLOW_ID})`);
console.log(`[select-versions] output: ${VERSION_SELECTION_DIR}`);

// Full canonical pipeline: gray check -> final window -> sign -> delivery ->
// parity -> cross-version negative control -> 101-point latency benchmark.
const report = runVersionSelectionPipeline({ generatedAt: new Date().toISOString() });
const {
  grayCheck, finalWindow, selection, signOff, delivery, parity,
  crossVersionNegativeControl, latency,
} = report;

// ---- 1. static scene / spec -------------------------------------------------
persistJson('scene.json', {
  kind: 'version-selection-scene',
  workflowId: WORKFLOW_ID,
  workflowLabel: WORKFLOW_LABEL,
  workflowVersion: WORKFLOW_VERSION,
  generatedAt: report.generatedAt,
  trial: {
    fps: TRIAL_FPS,
    durationSec: TRIAL_DURATION_SEC,
    frameCount: TRIAL_FRAME_COUNT,
    sourceWidth: SOURCE_WIDTH,
    sourceHeight: SOURCE_HEIGHT,
  },
  preview: {
    scale: PREVIEW_SCALE,
    width: PREVIEW_WIDTH,
    height: PREVIEW_HEIGHT,
    gridCols: GRID_COLS,
    gridRows: GRID_ROWS,
    cellPxWidth: CELL_PX_W,
    cellPxHeight: CELL_PX_H,
    cellCount: GRID_CELL_COUNT,
  },
  canonicalSignOff: {
    frame: SIGN_OFF_FRAME,
    tSec: SIGN_OFF_TIME_SEC,
    signOffPointsSec: SIGN_OFF_POINTS_SEC,
    signOffPointsFrames: SIGN_OFF_POINTS,
  },
  thresholds: {
    exposureRoundtripTolerancePct: EXPOSURE_ROUNDTRIP_TOLERANCE_PCT,
    maskedCellMinClearDropPct: MASKED_CELL_MIN_CLEAR_DROP_PCT,
    previewP95BudgetMs: PREVIEW_P95_BUDGET_MS,
    quadCoreBudget: QUAD_CORE_BUDGET,
    saturationQ: SATURATION_Q,
    strokeMinDeltaQ: STROKE_MIN_DELTA_Q,
    strokeMinWeber: STROKE_MIN_WEBER,
  },
  versions: VERSION_IDS.map((id) => ({ id, ...VERSION_META[id], tonePoints: id === VERSION_LAMP ? LAMP_TONE_POINTS : PLATE_TONE_POINTS })),
  geometry: GEOMETRY,
  region: REGION,
  strokes: { count: TOTAL_STROKES, defs: STROKE_DEFS },
  grayChart: {
    chartId: GRAY_CHART_ID,
    acquisitionChain: ACQUISITION_CHAIN,
    maskTransmittance: MASK_TRANSMITTANCE,
    maskProbeStrokeId: MASK_PROBE_STROKE_ID,
    patches: GRAY_CHART_PATCHES,
  },
  physicalSamples: PHYSICAL_SAMPLES,
});

// ---- 2. gray-chart exposure check ------------------------------------------
persistJson('gray-chart-check.json', grayCheck);

// ---- 3. finalize window -----------------------------------------------------
persistJson('final-window.json', finalWindow);

// ---- 4/5. signed cells + sign-off manifest ----------------------------------
persistJsonl('sign-off-cells.jsonl', signOff.cells);
const signOffManifestCore = {
  kind: 'version-sign-off-manifest',
  workflowId: WORKFLOW_ID,
  signOffId: signOff.signOffId,
  revision: signOff.revision,
  signedAt: signOff.signedAt,
  signer: signOff.signer,
  frame: signOff.frame,
  tSec: signOff.tSec,
  versionId: signOff.versionId,
  versionLabel: signOff.versionLabel,
  signedVersionIds: signOff.signedVersionIds,
  signedSetCount: signOff.signedVersionIds.length,
  exposurePeriodId: signOff.exposurePeriodId,
  sharedExposurePeriod: signOff.sharedExposurePeriod,
  grayCheckPass: signOff.grayCheckPass,
  calibrationConformance: signOff.calibrationConformance,
  cellGrid: signOff.cellGrid,
  cellFingerprintAlgorithm: signOff.cellFingerprintAlgorithm,
  cellsFile: 'sign-off-cells.jsonl',
  cellCount: signOff.cellCount,
  cellsCanonicalSha256: sha256Hex(canonicalString(signOff.cells)),
};
const signOffSeal = sealObject(signOffManifestCore);
persistJson('sign-off.json', { ...signOffManifestCore, seal: signOffSeal });

// ---- 6/7. delivered master cells + parity ----------------------------------
persistJsonl('delivery-cells.jsonl', delivery.cells);
persistJson('delivery-parity.json', parity);

// ---- 8. cross-version negative control --------------------------------------
persistJson('cross-version-control.json', {
  kind: 'cross-version-negative-control',
  signOffId: signOff.signOffId,
  signedVersionId: signOff.versionId,
  ...crossVersionNegativeControl,
  expectation: 'delivery built from the OTHER version must be detected on every cell',
});

// ---- 9. latency report + host budget context -------------------------------
const host = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpuCount: os.cpus().length,
  cpuModel: os.cpus()[0]?.model?.trim() ?? null,
  quadCoreBudget: QUAD_CORE_BUDGET,
  meetsQuadCoreBudget: os.cpus().length >= QUAD_CORE_BUDGET,
};
persistJson('preview-latency-report.json', { ...latency, host });

// ---- 10. real PNG raster of the canonical dual scheme -----------------------
const preview = seekDualPreview(SIGN_OFF_FRAME);
persistPng(`preview-${VERSION_LAMP}-f${SIGN_OFF_FRAME}.png`,
  encodePNG(PREVIEW_WIDTH, PREVIEW_HEIGHT, preview.schemes[VERSION_LAMP].rgba));
persistPng(`preview-${VERSION_PLATE}-f${SIGN_OFF_FRAME}.png`,
  encodePNG(PREVIEW_WIDTH, PREVIEW_HEIGHT, preview.schemes[VERSION_PLATE].rgba));

// ---- 11. read the persisted cell streams back and re-verify parity ----------
const persistedSignCells = readJsonl(outPath('sign-off-cells.jsonl'));
const persistedDeliveryCells = readJsonl(outPath('delivery-cells.jsonl'));
const persistedParity = verifyDeliveryParity(
  {
    deliveryId: delivery.deliveryId,
    signOffId: signOff.signOffId,
    versionId: delivery.versionId,
    cells: persistedDeliveryCells,
  },
  { signOffId: signOff.signOffId, versionId: signOff.versionId, cells: persistedSignCells },
);
if (!persistedParity.pass || persistedParity.mismatchCount !== 0) {
  throw new Error(`persisted delivery parity failed: ${persistedParity.mismatchCount} mismatches`);
}

// Re-read the manifest exactly as a consumer would: verify the seal embedded in
// the persisted JSON over the stripped core, and recompute the cells hash from
// the JSONL stream on disk. This catches any drift between the in-memory
// preimage, the canonical encoding, and the bytes actually written.
const persistedManifest = JSON.parse(fs.readFileSync(outPath('sign-off.json'), 'utf8'));
const { seal: persistedManifestSeal, ...persistedManifestCore } = persistedManifest;
const persistedManifestSealOk = verifySeal(persistedManifestCore, persistedManifestSeal);
const persistedCellsHashOk = persistedManifest.cellsCanonicalSha256
  === sha256Hex(canonicalString(persistedSignCells));
if (!persistedManifestSealOk) {
  throw new Error('persisted sign-off manifest seal verification failed');
}
if (!persistedCellsHashOk) {
  throw new Error('persisted sign-off cellsCanonicalSha256 mismatch');
}
const persistedArtifactsReverify = persistedParity.pass
  && persistedManifestSealOk && persistedCellsHashOk;

// ---- 12. aggregate proof -----------------------------------------------------
const probe = grayCheck.maskedStrokeProbe;
const plateEvaluation = finalWindow.versions.find((v) => v.versionId === VERSION_PLATE);
const lampEvaluation = finalWindow.versions.find((v) => v.versionId === VERSION_LAMP);
const gates = {
  grayDoorplateGapUnder1Pct: grayCheck.doorplate.gapPct < EXPOSURE_ROUNDTRIP_TOLERANCE_PCT,
  grayChartAllPatchesWithin1Pct: grayCheck.grayChart.roundTripPass,
  maskedStrokeCellClearDrop: probe.detected && probe.clearestCell.dropPct >= MASKED_CELL_MIN_CLEAR_DROP_PCT,
  finalWindowSharedFrame: finalWindow.frozenMomentSharedByBothVersions === true,
  // The lamp version is expected to miss the plate-stroke band (0/8); that is
  // the narrative reason the plate set is signed, not a workflow failure.
  lampVersionLampBandHit: lampEvaluation.sampleChecks.find((c) => c.sampleId === 'TS-LAMP-01').withinRange,
  signedVersionBothBandsHit: plateEvaluation.conforms,
  signedSetCountExactlyOne: selection.signedSetCount === 1,
  deliveryCellExactParity: parity.pass && parity.mismatchCount === 0 && parity.comparedCells === GRID_CELL_COUNT,
  otherVersionDetectedCellForCell: crossVersionNegativeControl.detectedMismatch
    && crossVersionNegativeControl.mismatchCellCount === GRID_CELL_COUNT,
  previewP95Within220Ms: latency.pass && latency.latency.p95Ms <= PREVIEW_P95_BUDGET_MS,
  persistedArtifactsReverify,
};
const proofCore = {
  kind: 'version-selection-proof',
  workflowId: WORKFLOW_ID,
  workflowLabel: WORKFLOW_LABEL,
  generatedAt: report.generatedAt,
  generator: 'scripts/version-selection.mjs',
  durationMs: Date.now() - started,
  host,
  frame: report.frame,
  tSec: report.tSec,
  selection: selection,
  headline: {
    grayDoorplateGapPct: Number(grayCheck.doorplate.gapPct.toFixed(5)),
    grayChartMaxRoundTripGapPct: grayCheck.grayChart.maxRoundTripGapPct,
    maskedProbeCellId: probe.clearestCell.cellId,
    maskedClearestCellDropPct: Number(probe.clearestCell.dropPct.toFixed(3)),
    lampVersionLampCoreSaturatedCells: lampEvaluation.metrics.lampCoreSaturatedCells,
    lampVersionRecognizableStrokes: lampEvaluation.metrics.recognizableStrokeCount,
    plateVersionLampCoreSaturatedCells: plateEvaluation.metrics.lampCoreSaturatedCells,
    plateVersionRecognizableStrokes: plateEvaluation.metrics.recognizableStrokeCount,
    signedVersionId: signOff.versionId,
    parityComparedCells: parity.comparedCells,
    parityMismatchCount: parity.mismatchCount,
    crossVersionMismatchCellCount: crossVersionNegativeControl.mismatchCellCount,
    previewP50Ms: latency.latency.p50Ms,
    previewP95Ms: latency.latency.p95Ms,
    previewP99Ms: latency.latency.p99Ms,
    previewSignOffPointP95Ms: latency.latency.signOffPointP95Ms,
    previewMaxMs: latency.latency.maxMs,
  },
  gates,
  pipelinePass: report.pass,
  artifacts: artifactHashes.map((a) => ({ ...a })),
};
const proofSeal = sealObject(proofCore);
persistJson('version-selection-proof.json', { ...proofCore, seal: proofSeal });
// The proof file itself is now on disk; record nothing about its own bytes.

// ---- console verdict ---------------------------------------------------------
const line = (ok, name, detail = '') =>
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);

console.log('\n================ 残片拼接选版流程 · 产物证据 ================');
line(gates.grayDoorplateGapUnder1Pct, '签样前灰片复核：暗部门牌折算亮度差距 < 1%',
  `${grayCheck.doorplate.gapPct.toFixed(5)}% (限值 ${EXPOSURE_ROUNDTRIP_TOLERANCE_PCT}%)`);
line(gates.grayChartAllPatchesWithin1Pct, '6 块已知透射率灰片 1x/2x 折算回原刻度',
  `最大往返差距 ${grayCheck.grayChart.maxRoundTripGapPct.toFixed(4)}%`);
line(gates.maskedStrokeCellClearDrop, '真遮一笔负对照：被遮格实测值明显掉落',
  `${probe.clearestCell.cellId} ${probe.clearestCell.before.toFixed(4)} -> ${probe.clearestCell.after.toFixed(4)}（-${probe.clearestCell.dropPct.toFixed(2)}%）`);
line(gates.finalWindowSharedFrame, `定版窗口停在同一胶片时刻 f=${SIGN_OFF_FRAME} (${SIGN_OFF_TIME_SEC}s) 同看两版`);
line(gates.lampVersionLampBandHit, '壁灯细节版：灯芯饱和面积在标定带内',
  `${lampEvaluation.metrics.lampCoreSaturatedCells} 格 ∈ [24,128]；门牌笔画 ${lampEvaluation.metrics.recognizableStrokeCount}/${TOTAL_STROKES} 不在 [7,8]`);
line(gates.signedVersionBothBandsHit, '门牌笔画版：灯芯面积 + 可辨笔画双入标定范围',
  `灯芯 ${plateEvaluation.metrics.lampCoreSaturatedCells} ∈ [24,128]；笔画 ${plateEvaluation.metrics.recognizableStrokeCount}/${TOTAL_STROKES} ∈ [7,8]`);
line(gates.signedSetCountExactlyOne, `只签发一套：${signOff.versionLabel} (${signOff.signOffId})`);
line(gates.deliveryCellExactParity, `领片成片与签样逐格同版：${parity.comparedCells}/${GRID_CELL_COUNT} 格，0 差异`);
line(gates.otherVersionDetectedCellForCell, `换成另一套交付被逐格检出：${crossVersionNegativeControl.mismatchCellCount}/${GRID_CELL_COUNT} 格不一致`);
line(gates.previewP95Within220Ms, `半分辨率双方案预览拖动 P95 ≤ ${PREVIEW_P95_BUDGET_MS} ms（${latency.samples} 点 + ${latency.warmup} 预热）`,
  `P50 ${latency.latency.p50Ms} / P95 ${latency.latency.p95Ms} / P99 ${latency.latency.p99Ms} ms；签样点 P95 ${latency.latency.signOffPointP95Ms} ms；主机 ${host.cpuCount} 核`);
line(gates.persistedArtifactsReverify, '落盘 JSONL/清单回读复算 + SHA-256 封条验证通过',
  `${proofCore.artifacts.length} 个产物文件登记哈希`);

console.log(`\n[select-versions] proof: ${outPath('version-selection-proof.json')}`);
console.log(`[select-versions] pipeline pass: ${report.pass} (${Date.now() - started} ms)`);

const allGates = Object.values(gates).every(Boolean);
if (!report.pass || !allGates) {
  console.error('[select-versions] FAIL: one or more acceptance gates did not pass');
  process.exit(1);
}
console.log('[select-versions] 残片拼接选版流程全部验收门通过');
