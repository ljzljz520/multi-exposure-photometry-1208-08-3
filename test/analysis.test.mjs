// End-to-end analysis on the in-memory canonical sample:
//  * per-camera calibration keeps long-vs-short stable mean deviation <= 0.3%;
//  * all 3 dimmings recover direction AND exact start frame (none lost);
//  * verification against the sealed photometer truth is 16/16 PASS.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CALIBRATION, EVENTS, STABLE_GROUPS, buildSampleRecords, buildPhotometerTruth,
} from '../src/core/scenario.js';
import { calibrateAll, stableCalibrationDeviation } from '../src/core/calibration.js';
import { analyzeRecords } from '../src/core/certificate.js';
import { verifyAgainstTruth } from '../src/core/verify-truth.js';

const rawRecords = buildSampleRecords();
const calibrated = calibrateAll(rawRecords, CALIBRATION);

const quantStepByKey = {};
for (const [camId, cam] of Object.entries(CALIBRATION.cameras)) {
  for (const [exp, ce] of Object.entries(cam.exposures)) {
    quantStepByKey[`${camId}/${exp}`] =
      1 / (ce.gain * (ce.exposureFrames / CALIBRATION.frameRateHz) * (cam.toJoint ?? 1));
  }
}

const deviation = stableCalibrationDeviation(rawRecords, STABLE_GROUPS, CALIBRATION);
const analysis = analyzeRecords(calibrated, {
  eventOrder: EVENTS,
  fps: CALIBRATION.frameRateHz,
  quantStepByKey,
});
const truth = buildPhotometerTruth();
const verification = verifyAgainstTruth({
  analysis,
  truth,
  records: rawRecords,
  stableGroups: STABLE_GROUPS,
  calibration: CALIBRATION,
});

describe('calibration invariant (each camera own units)', () => {
  test('12 group x camera rows all pass the 0.3% long/short tolerance', () => {
    assert.equal(deviation.rows.length, 6 * 2);
    for (const row of deviation.rows) {
      assert.notEqual(row.longMeanPU, null, `${row.groupId}/${row.cameraId} long mean`);
      assert.notEqual(row.shortMeanPU, null, `${row.groupId}/${row.cameraId} short mean`);
      assert.equal(row.pass, true,
        `${row.groupId}/${row.cameraId} dev=${row.absDeviationPct}%`);
    }
    assert.equal(deviation.allPass, true);
    assert.ok(deviation.maxAbsDeviationPct <= 0.3,
      `max deviation ${deviation.maxAbsDeviationPct}% exceeds 0.3%`);
  });

  test('deterministic shipped calibration yields the measured 0.2134% worst row', () => {
    // Fixed seeds + fixed gain errors make this reproducible; the value is the
    // real margin the sample is tuned to (well under 0.3%, not zero).
    assert.equal(deviation.maxAbsDeviationPct, 0.2134);
    const worst = deviation.rows.find((r) => r.absDeviationPct === 0.2134);
    assert.ok(worst, 'worst row recorded at 0.2134%');
    assert.equal(worst.groupId, 'stable-04');
    assert.equal(worst.cameraId, 'CAM-A');
  });
});

describe('event recovery vs scenario truth', () => {
  test('detector finds exactly 3 clusters -> 3 certificates', () => {
    assert.equal(analysis.certificates.length, 3);
    assert.equal(analysis.channelCount, 4);
  });

  test('E1 dim @ f=600, E2 brighten @ f=1500, E3 dim @ f=2100 all frame-precise', () => {
    const byEvent = Object.fromEntries(analysis.certificates.map((c) => [c.eventId, c]));
    for (const [id, frame, dir] of [['E1', 600, 'dim'], ['E2', 1500, 'brighten'], ['E3', 2100, 'dim']]) {
      const c = byEvent[id];
      assert.ok(c, `certificate for ${id} exists`);
      assert.equal(c.status, 'frame_precise', `${id} status=${c.status} rule=${c.precisionRule}`);
      assert.equal(c.startFrame, frame, `${id} start frame`);
      assert.equal(c.direction, dir, `${id} direction`);
      assert.deepEqual(c.startRange, [frame, frame]);
    }
  });

  test('E2 keeps the degraded CAM-A/short [1489,1512] source non-tight while 3 others agree at 1500', () => {
    const e2 = analysis.certificates.find((c) => c.eventId === 'E2');
    assert.equal(e2.evidence.length, 4);
    const tight = e2.evidence.filter((e) => e.tight && e.estimate != null);
    assert.ok(tight.length >= 2, `tight sources=${tight.map((e) => e.sourceId)}`);
    assert.ok(tight.every((e) => e.estimate === 1500));
    const aShort = e2.evidence.find((e) => e.cameraId === 'CAM-A' && e.exposure === 'short');
    assert.equal(aShort.tight, false);
    assert.deepEqual(aShort.interval, [1489, 1512]);
    assert.equal(aShort.hasPreSide && aShort.hasPostSide, true);
    // The certificate still fuses the intersection to the true frame thanks to
    // the independent clean channels; the degraded source widens only its own
    // interval, it does not drag the consensus.
    assert.deepEqual(e2.consensusRange, [1500, 1500]);
  });

  test('sealed photometer verification is 16/16 with every check passing', () => {
    assert.equal(verification.totalChecks, 16);
    assert.equal(verification.passedChecks, 16);
    assert.equal(verification.allPass, true);
    const failed = verification.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, []);
    const ids = verification.checks.map((c) => c.id);
    for (const id of ['stable-deviation<=0.3%', 'event-E1-start-frame', 'event-E2-start-frame', 'event-E3-start-frame',
      'event-E1-direction', 'event-E2-direction', 'event-E3-direction']) {
      assert.ok(ids.includes(id), `check ${id} present`);
    }
  });
});
