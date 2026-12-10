// 残片拼接选版流程 (fragment-mosaic version selection) acceptance tests.
//
// Covers the five rules from the task:
//   1. canonical 90 s/1080p trial film -> half-res 960x540 dual-scheme grid;
//   2. pre-sign gray-chart exposure doubling round-trip: dark doorplate gap
//      strictly < 1%, while a physically masked stroke cell drops clearly;
//   3. finalize window freezes one frame, reviews both versions against the
//      two physical transmission samples (lamp saturated area + strokes);
//   4. signing one set -> delivered master is cell-for-cell same version, and
//      the other scheme / any tampered cell is detected;
//   5. dragging to any sign-off point: half-res dual preview P95 <= 220 ms.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRIAL_FPS, TRIAL_DURATION_SEC, TRIAL_FRAME_COUNT,
  SOURCE_WIDTH, SOURCE_HEIGHT, PREVIEW_WIDTH, PREVIEW_HEIGHT,
  GRID_COLS, GRID_ROWS, GRID_CELL_COUNT,
  SIGN_OFF_FRAME, SIGN_OFF_TIME_SEC, SIGN_OFF_POINTS,
  WORKFLOW_ID,
  VERSION_LAMP, VERSION_PLATE, VERSION_IDS,
  EXPOSURE_ROUNDTRIP_TOLERANCE_PCT, MASKED_CELL_MIN_CLEAR_DROP_PCT,
  PREVIEW_P95_BUDGET_MS, QUAD_CORE_BUDGET,
  PHYSICAL_SAMPLES, STROKE_DEFS, TOTAL_STROKES, GRAY_CHART_PATCHES,
  buildFragmentGrid, runGrayChartExposureCheck, evaluateFinalWindow,
  renderVersionQ, computeVersionMetrics,
  issueSignOff, buildDeliveryMaster, verifyDeliveryParity,
  verifyDeliveryAgainstScene, buildVersionCells,
  runPreviewLatencyBenchmark, seekDualPreview, rasterizeCellQ,
  runVersionSelectionPipeline, summarizePipeline, relativeGapPct,
} from '../src/core/version-selection.js';
import { sha256Hex, canonicalString, sealObject, verifySeal } from '../src/node/seal.js';

const grid = buildFragmentGrid(SIGN_OFF_FRAME);

describe('canonical trial film and half-resolution cell grid', () => {
  test('90 s 1080p @ 24 fps = 2160 frames; half resolution is 960x540', () => {
    assert.equal(TRIAL_FPS, 24);
    assert.equal(TRIAL_DURATION_SEC, 90);
    assert.equal(TRIAL_FRAME_COUNT, 2160);
    assert.equal(SOURCE_WIDTH, 1920);
    assert.equal(SOURCE_HEIGHT, 1080);
    assert.equal(PREVIEW_WIDTH, 960);
    assert.equal(PREVIEW_HEIGHT, 540);
    assert.equal(GRID_COLS, 96);
    assert.equal(GRID_ROWS, 54);
    assert.equal(GRID_CELL_COUNT, 5184);
    assert.equal(QUAD_CORE_BUDGET, 4);
  });

  test('canonical frozen sign-off moment is f=1008 = 42.0 s and is a sign-off point', () => {
    assert.equal(SIGN_OFF_FRAME, 1008);
    assert.equal(SIGN_OFF_TIME_SEC, 42);
    assert.ok(SIGN_OFF_POINTS.includes(SIGN_OFF_FRAME));
    assert.ok(SIGN_OFF_POINTS.length >= 9);
  });

  test('exactly two brightness versions, eight doorplate strokes, two physical samples', () => {
    assert.deepEqual(VERSION_IDS, [VERSION_LAMP, VERSION_PLATE]);
    assert.equal(TOTAL_STROKES, 8);
    assert.equal(STROKE_DEFS.length, 8);
    assert.equal(PHYSICAL_SAMPLES.length, 2);
    assert.deepEqual(PHYSICAL_SAMPLES.map((s) => s.id), ['TS-LAMP-01', 'TS-PLATE-01']);
    assert.deepEqual(PHYSICAL_SAMPLES.map((s) => s.metricKey), [
      'lampCoreSaturatedCells', 'recognizableStrokeCount',
    ]);
    assert.equal(GRAY_CHART_PATCHES.length, 6);
  });

  test('the grid is deterministic per frame and changes between moments', () => {
    const again = buildFragmentGrid(SIGN_OFF_FRAME);
    assert.deepEqual(Array.from(again.radiance), Array.from(grid.radiance));
    const other = buildFragmentGrid(SIGN_OFF_FRAME + 1);
    let changed = 0;
    for (let i = 0; i < grid.count; i++) if (other.radiance[i] !== grid.radiance[i]) changed++;
    assert.ok(changed > 1000, `expected frame variation, only ${changed} cells changed`);
  });
});

describe('pre-sign gray-chart exposure round-trip (< 1%)', () => {
  const check = runGrayChartExposureCheck({ grid });

  test('the full gray-chart verification passes on the clean canonical fragment', () => {
    assert.equal(check.pass, true, JSON.stringify(check.doorplate));
    assert.equal(check.tolerancePct, 1);
    assert.equal(check.exposurePair.doubledMultiplier, 2);
    assert.equal(check.exposurePair.scaleBackDivisor, 2);
  });

  test('dark doorplate brightness after doubling + scale-back differs by strictly < 1%', () => {
    assert.ok(check.doorplate.pass);
    assert.ok(check.doorplate.gapPct < EXPOSURE_ROUNDTRIP_TOLERANCE_PCT,
      `doorplate gap ${check.doorplate.gapPct}% must be < 1%`);
    // The deterministic chain is far inside the gate (noise-averaged region).
    assert.ok(check.doorplate.gapPct < 0.1, `gap ${check.doorplate.gapPct}% unexpectedly large`);
    assert.ok(Math.abs(check.doorplate.brightnessAt2xScaled - check.doorplate.brightnessAt1x)
      / check.doorplate.brightnessAt1x < 0.01);
  });

  test('every known-transmittance gray patch round-trips inside 1% and stays linear to tau', () => {
    assert.equal(check.grayChart.roundTripPass, true);
    assert.ok(check.grayChart.maxRoundTripGapPct < 1);
    assert.ok(check.grayChart.maxLinearityErrorPct <= 0.5);
    for (const p of check.grayChart.patches) {
      assert.ok(p.gapPass, `${p.id} round-trip gap ${p.roundTripGapPct}%`);
      assert.ok(Math.abs(p.valueAt1x - p.transmittance) / p.transmittance < 0.01,
        `${p.id} measured ${p.valueAt1x} vs tau ${p.transmittance}`);
    }
  });

  test('the 1% rule is strict: exactly 1.0% is not a pass', () => {
    assert.ok(relativeGapPct(100, 100.99) < 1);
    // relativeGapPct(a, b) measures |a-b| against b; |101-100|/100 = exactly 1%.
    assert.equal(relativeGapPct(101, 100), 1);
  });

  test('tightening the tolerance below the measured gap genuinely fails the check', () => {
    const strict = runGrayChartExposureCheck({ grid, tolerancePct: 0.0001 });
    assert.equal(strict.doorplate.pass, false);
    assert.equal(strict.pass, false);
  });
});

describe('masked-stroke negative control (real occlusion must show as a clear cell drop)', () => {
  const probe = runGrayChartExposureCheck({ grid }).maskedStrokeProbe;

  test('the covered stroke cell drops sharply and is detected', () => {
    assert.equal(probe.maskedStrokeId, 'DP-S5');
    assert.equal(probe.detected, true);
    assert.equal(probe.cellDropDetected, true);
    assert.equal(probe.strokeDropDetected, true);
    assert.ok(probe.clearestCell.dropPct >= MASKED_CELL_MIN_CLEAR_DROP_PCT,
      `clearest cell drop ${probe.clearestCell.dropPct}%`);
    assert.ok(probe.strokeMeanDropPct >= MASKED_CELL_MIN_CLEAR_DROP_PCT);
    // Canonical fixture: an opaque cover removes ~99% of that cell's signal.
    assert.ok(probe.clearestCell.dropPct > 80);
    assert.ok(probe.clearestCell.after < probe.clearestCell.before / 5);
    assert.match(probe.clearestCell.cellId, /^c\d+-r\d+$/);
  });

  test('raising the clear-drop bar above the observed drop turns the probe into a failure', () => {
    const check = runGrayChartExposureCheck({ grid, clearDropPct: 99.6 });
    assert.equal(check.maskedStrokeProbe.detected, false);
    assert.equal(check.pass, false);
  });
});

describe('finalize window: one frozen frame, two versions vs two physical samples', () => {
  const windowReport = evaluateFinalWindow({ grid });
  const lamp = windowReport.versions.find((v) => v.versionId === VERSION_LAMP);
  const plate = windowReport.versions.find((v) => v.versionId === VERSION_PLATE);

  test('both versions are evaluated at the SAME shared frame', () => {
    assert.equal(windowReport.frame, SIGN_OFF_FRAME);
    assert.equal(windowReport.tSec, 42);
    assert.equal(windowReport.frozenMomentSharedByBothVersions, true);
    assert.deepEqual(windowReport.versions.map((v) => [v.versionId, v.frame, v.tSec]), [
      [VERSION_LAMP, 1008, 42],
      [VERSION_PLATE, 1008, 42],
    ]);
  });

  test('lamp-detail keeps lamp saturation inside the lamp sample band but loses the plate strokes', () => {
    assert.equal(lamp.metrics.lampCoreSaturatedCells, 66);
    assert.ok(lamp.sampleChecks.find((c) => c.sampleId === 'TS-LAMP-01').withinRange);
    assert.equal(lamp.metrics.recognizableStrokeCount, 0);
    const plateCheck = lamp.sampleChecks.find((c) => c.sampleId === 'TS-PLATE-01');
    assert.equal(plateCheck.withinRange, false);
    assert.deepEqual(lamp.failedSampleIds, ['TS-PLATE-01']);
    assert.equal(lamp.conforms, false);
  });

  test('plate-strokes lands BOTH lamp saturated area and all 8 strokes in the sample bands', () => {
    assert.equal(plate.metrics.recognizableStrokeCount, 8);
    assert.equal(plate.metrics.totalStrokes, 8);
    const lampCheck = plate.sampleChecks.find((c) => c.sampleId === 'TS-LAMP-01');
    const strokeCheck = plate.sampleChecks.find((c) => c.sampleId === 'TS-PLATE-01');
    assert.ok(lampCheck.withinRange, `lamp sat ${lampCheck.value} not in ${JSON.stringify(lampCheck.range)}`);
    assert.ok(strokeCheck.withinRange, `strokes ${strokeCheck.value} not in ${JSON.stringify(strokeCheck.range)}`);
    assert.ok(plate.conforms);
    assert.deepEqual(plate.failedSampleIds, []);
    // Canonical plate grade clips a controlled core area, not the whole 224-cell core.
    assert.ok(plate.metrics.lampCoreSaturatedCells >= 40 && plate.metrics.lampCoreSaturatedCells <= 120);
    // Every one of the eight strokes clears the calibrated legibility rule.
    assert.ok(plate.metrics.strokes.every((s) => s.recognizable));
  });

  test('the window recommends exactly the version that satisfies both calibration bands', () => {
    assert.deepEqual(windowReport.compliantVersionIds, [VERSION_PLATE]);
    assert.equal(windowReport.recommendedVersionId, VERSION_PLATE);
    assert.equal(windowReport.allRequiredMetricsInRange, true);
  });

  test('metrics carry area units and per-stroke contrast evidence', () => {
    const m = plate.metrics;
    assert.equal(m.lampCoreCells, 224); // 16x14 lamp-core ROI
    assert.ok(m.lampCoreSaturatedAreaHalfResPx === m.lampCoreSaturatedCells * 100);
    assert.ok(m.lampCoreSaturatedAreaSourcePx === m.lampCoreSaturatedCells * 400);
    for (const s of m.strokes) {
      assert.ok(s.deltaQ > 0);
      assert.ok(s.weberContrast > 0);
    }
  });
});

describe('sign-off and cell-exact delivery parity (只定一套 -> 逐格同版)', () => {
  const grayCheck = runGrayChartExposureCheck({ grid });
  const windowReport = evaluateFinalWindow({ grid });
  const signOff = issueSignOff(grid, windowReport, {
    versionId: VERSION_PLATE,
    grayCheck,
  });
  const delivery = buildDeliveryMaster(grid, signOff);
  const parity = verifyDeliveryParity(delivery, signOff);

  test('signing records exactly one signed set: plate-strokes', () => {
    assert.equal(signOff.signOffId, 'SIGNOFF-plate-strokes-f1008');
    assert.deepEqual(signOff.signedVersionIds, [VERSION_PLATE]);
    assert.equal(signOff.versionId, VERSION_PLATE);
    assert.equal(signOff.cellCount, GRID_CELL_COUNT);
    assert.equal(signOff.cells.length, GRID_CELL_COUNT);
    assert.ok(signOff.cells.every((c) => Number.isInteger(c.q) && c.q >= 0 && c.q <= 255));
    assert.ok(signOff.cells.every((c) => typeof c.fingerprint === 'number'));
    assert.equal(signOff.grayCheckPass, true);
    assert.equal(signOff.calibrationConformance.conforms, true);
  });

  test('the delivered master matches the signed set cell-for-cell (5184/5184)', () => {
    assert.equal(delivery.versionId, VERSION_PLATE);
    assert.equal(delivery.cellCount, GRID_CELL_COUNT);
    assert.equal(parity.pass, true);
    assert.equal(parity.exactCellForCellSameVersion, true);
    assert.equal(parity.comparedCells, GRID_CELL_COUNT);
    assert.equal(parity.mismatchCount, 0);
    assert.deepEqual(parity.mismatches, []);
  });

  test('delivery also reproduces from the deterministic scene, not just from the manifest', () => {
    const sceneParity = verifyDeliveryAgainstScene(delivery, SIGN_OFF_FRAME);
    assert.equal(sceneParity.pass, true);
    assert.equal(sceneParity.mismatchCount, 0);
  });

  test('signing the non-conforming lamp version is refused by the calibration gate', () => {
    assert.throws(
      () => issueSignOff(grid, windowReport, { versionId: VERSION_LAMP, grayCheck }),
      /未通过实物透射样片标定范围/,
    );
  });

  test('with the gate explicitly relaxed, the lamp set still signs and its own delivery is exact', () => {
    const lampSignOff = issueSignOff(grid, windowReport, {
      versionId: VERSION_LAMP,
      grayCheck,
      enforceConformance: false,
    });
    const lampDelivery = buildDeliveryMaster(grid, lampSignOff);
    const lampParity = verifyDeliveryParity(lampDelivery, lampSignOff);
    assert.equal(lampSignOff.signedVersionIds[0], VERSION_LAMP);
    assert.equal(lampParity.pass, true);
    assert.equal(lampParity.mismatchCount, 0);
  });

  test('delivering the OTHER scheme against the plate sign-off is detected on every cell', () => {
    const otherCells = buildVersionCells(grid, VERSION_LAMP);
    const cross = verifyDeliveryParity(
      { deliveryId: 'CROSS', signOffId: signOff.signOffId, versionId: VERSION_LAMP, cells: otherCells },
      signOff,
    );
    assert.equal(cross.pass, false);
    assert.equal(cross.mismatchCount, GRID_CELL_COUNT);
    assert.ok(cross.mismatches.length > 0);
    // The report leads with the structural version mismatch, then cell records
    // carrying the per-cell `q` disagreement reasons.
    assert.equal(cross.mismatches[0].kind, 'version');
    const cellMismatch = cross.mismatches.find((m) => Array.isArray(m.reasons));
    assert.ok(cellMismatch, 'expected a per-cell mismatch record');
    assert.ok(cellMismatch.reasons.some((r) => r.includes('q ')));
  });

  test('tampering a single delivered cell breaks parity at exactly that cell', () => {
    const tampered = structuredClone(delivery);
    tampered.cells[2024].q = (tampered.cells[2024].q + 17) % 256;
    const p = verifyDeliveryParity(tampered, signOff);
    assert.equal(p.pass, false);
    assert.equal(p.mismatchCount, 1);
    assert.equal(p.mismatches[0].index, 2024);
    assert.equal(p.mismatches[0].cellId, signOff.cells[2024].cellId);
  });

  test('a sign-off rejected by a failed gray check cannot be issued', () => {
    const badGray = { pass: false };
    assert.throws(
      () => issueSignOff(grid, windowReport, { versionId: VERSION_PLATE, grayCheck: badGray }),
      /灰片曝光复核未通过/,
    );
  });
});

describe('half-resolution dual-scheme preview seek latency (P95 <= 220 ms)', () => {
  test('a single seek renders both 960x540 RGBA schemes at the requested frame', () => {
    const s = seekDualPreview(SIGN_OFF_FRAME);
    assert.equal(s.frame, SIGN_OFF_FRAME);
    assert.ok(s.latencyMs >= 0);
    assert.equal(s.width, 960);
    assert.equal(s.height, 540);
    assert.ok(s.schemes[VERSION_LAMP].rgba instanceof Uint8ClampedArray);
    assert.ok(s.schemes[VERSION_PLATE].rgba instanceof Uint8ClampedArray);
    assert.equal(s.schemes[VERSION_LAMP].rgba.length, 960 * 540 * 4);
    assert.equal(s.schemes[VERSION_PLATE].rgba.length, 960 * 540 * 4);
    // Block rasterization reproduces the cell q inside a 10x10 block.
    const q = s.schemes[VERSION_PLATE].q;
    const rgba = s.schemes[VERSION_PLATE].rgba;
    const cellIndex = 10 * GRID_COLS + 12;
    const px = (10 * 10 + 5) * 960 * 4 + (12 * 10 + 5) * 4;
    assert.equal(rgba[px], q[cellIndex]);
  });

  test('rasterizeCellQ fills uniform 10x10 blocks from the cell grid', () => {
    const q = new Uint8Array(GRID_CELL_COUNT);
    q[0] = 123; // cell (0,0) -> top-left 10x10 block
    const rgba = rasterizeCellQ(q);
    assert.equal(rgba[0], 123);
    assert.equal(rgba[(9 * 960 + 9) * 4], 123); // last pixel of the block
    assert.equal(rgba[(10 * 960 + 0) * 4], 0); // first pixel of cell row 1
  });

  test('101 deterministic drag points across the reel keep P95 at or below 220 ms', () => {
    const bench = runPreviewLatencyBenchmark({ sampleCount: 101 });
    assert.equal(bench.budgetP95Ms, PREVIEW_P95_BUDGET_MS);
    assert.equal(bench.budgetP95Ms, 220);
    assert.equal(bench.samples, 101);
    assert.equal(bench.preview.schemes, 2);
    assert.ok(bench.latency.p95Ms <= 220, `P95 ${bench.latency.p95Ms} ms > 220 ms`);
    assert.ok(bench.latency.signOffPointP95Ms <= 220,
      `sign-off point P95 ${bench.latency.signOffPointP95Ms} ms > 220 ms`);
    assert.equal(bench.pass, true);
    // The interactive budget has wide headroom on this cell-grid pipeline.
    assert.ok(bench.latency.p95Ms < 100, `unexpectedly slow P95 ${bench.latency.p95Ms} ms`);
  });

  test('every annotated sign-off point seeks inside the budget individually', () => {
    for (const f of SIGN_OFF_POINTS) {
      const s = seekDualPreview(f);
      assert.ok(s.latencyMs <= 220, `seek f=${f} took ${s.latencyMs} ms`);
    }
  });
});

describe('end-to-end canonical workflow report', () => {
  test('runVersionSelectionPipeline passes all gates and recommends the plate set', () => {
    const report = runVersionSelectionPipeline({ benchmarkSampleCount: 31 });
    assert.equal(report.pass, true, JSON.stringify({
      gray: report.grayCheck.pass,
      window: report.finalWindow.allRequiredMetricsInRange,
      parity: report.parity.pass,
      cross: report.crossVersionNegativeControl.detectedMismatch,
      latency: report.latency?.pass,
    }));
    assert.equal(report.selection.signedVersionId, VERSION_PLATE);
    assert.equal(report.selection.signedSetCount, 1);
    assert.ok(report.grayCheck.doorplate.gapPct < 1);
    assert.equal(report.parity.exactCellForCellSameVersion, true);
    assert.equal(report.crossVersionNegativeControl.detectedMismatch, true);
    assert.equal(report.crossVersionNegativeControl.mismatchCellCount, GRID_CELL_COUNT);
    assert.ok(report.latency.pass);

    const summary = summarizePipeline(report);
    assert.equal(summary.pass, true);
    assert.ok(summary.grayCheck.doorplateGapPct < 1);
    assert.equal(summary.parity.mismatchCount, 0);
    assert.ok(summary.latency.p95Ms <= 220);
    // The summary must not carry the 2x5184 cell arrays.
    assert.equal(summary.signOff.cellCount, 5184);
    assert.equal(summary.signOff.cells, undefined);
  });

  test('pipeline returns the FULL sign-off record so the persisted manifest seal round-trips', () => {
    // Regression: the pipeline used to return a lean signOff projection whose
    // omitted metadata fields were undefined; the generator copied them into
    // the manifest core, the canonical seal encoded those undefined values,
    // and the JSON persisted to disk dropped them, so the embedded seal could
    // never verify against the file.
    const { signOff } = runVersionSelectionPipeline({ skipBenchmark: true });
    assert.equal(signOff.kind, 'version-sign-off');
    assert.equal(signOff.revision, 1);
    assert.equal(signOff.frame, SIGN_OFF_FRAME);
    assert.equal(signOff.tSec, SIGN_OFF_TIME_SEC);
    assert.equal(signOff.exposurePeriodId, 'EP-90S-1080P-01');
    assert.equal(signOff.sharedExposurePeriod, true);
    assert.equal(signOff.cellGrid.cols, GRID_COLS);
    assert.equal(signOff.cellGrid.rows, GRID_ROWS);
    assert.equal(signOff.cellGrid.cellCount, GRID_CELL_COUNT);
    assert.equal(signOff.cellFingerprintAlgorithm, 'fnv1a32-isomorphic');
    assert.equal(signOff.cellCount, GRID_CELL_COUNT);
    assert.equal(signOff.cells.length, GRID_CELL_COUNT);
    for (const key of ['revision', 'frame', 'tSec', 'exposurePeriodId',
      'sharedExposurePeriod', 'cellGrid', 'cellFingerprintAlgorithm']) {
      assert.notEqual(signOff[key], undefined, `signOff.${key} must be defined`);
    }

    // Simulate the generator's manifest document core + embedded seal + disk JSON round trip.
    const core = {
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
    const sealed = { ...core, seal: sealObject(core) };
    const fromDisk = JSON.parse(JSON.stringify(sealed));
    const { seal, ...stripped } = fromDisk;
    assert.equal(verifySeal(stripped, seal), true);
    assert.equal(fromDisk.cellsCanonicalSha256, sha256Hex(canonicalString(signOff.cells)));
  });
});
