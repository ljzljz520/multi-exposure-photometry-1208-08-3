// Scenario invariants: the canonical sample must contain exactly 6 stable
// records, exactly 3 sealed dimming events with exact frames/directions, the
// CAM-B whole-camera gap, and the tricky E2 geometry (long exposure still
// integrating while CAM-A short exposure is dropping frames).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FPS, N_FRAMES, CAMERAS, EVENTS, STABLE_GROUPS, OBSERVATION_HOLES,
  CALIBRATION, buildSampleRecords, buildPhotometerTruth,
  integratedLevel, isMissingFrame,
} from '../src/core/scenario.js';
import { blendFraction } from '../src/core/detect.js';
import { findChannelHoles, findCameraGaps, formatFrameTime } from '../src/core/timeline.js';
import { sealObject, verifySeal } from '../src/node/seal.js';

const records = buildSampleRecords();

describe('canonical scenario inventory', () => {
  test('60 fps clock over 3600 frames = 60 s common timeline', () => {
    assert.equal(FPS, 60);
    assert.equal(N_FRAMES, 3600);
    assert.equal(formatFrameTime(0), '00:00.000');
    assert.equal(formatFrameTime(600), '00:10.000');
    assert.equal(formatFrameTime(1500), '00:25.000');
    assert.equal(formatFrameTime(3599), '00:59.983');
  });

  test('exactly 6 annotated stable-light groups', () => {
    assert.equal(STABLE_GROUPS.length, 6);
    assert.deepEqual(STABLE_GROUPS.map((g) => g.id), [
      'stable-01', 'stable-02', 'stable-03', 'stable-04', 'stable-05', 'stable-06',
    ]);
  });

  test('exactly 3 real dimming events with recovered truth frames/directions', () => {
    assert.equal(EVENTS.length, 3);
    assert.deepEqual(EVENTS.map((e) => [e.id, e.startFrame, e.direction]), [
      ['E1', 600, 'dim'],
      ['E2', 1500, 'brighten'],
      ['E3', 2100, 'dim'],
    ]);
    assert.equal(EVENTS[1].tricky, true);
  });

  test('two cameras each with one long and one short exposure', () => {
    assert.deepEqual(CAMERAS.map((c) => c.id), ['CAM-A', 'CAM-B']);
    assert.equal(CAMERAS[0].long.exposureFrames, 18);
    assert.equal(CAMERAS[0].short.exposureFrames, 2);
    assert.equal(CAMERAS[1].long.exposureFrames, 10);
    assert.equal(CAMERAS[1].short.exposureFrames, 1);
    assert.deepEqual(Object.keys(CALIBRATION.cameras), ['CAM-A', 'CAM-B']);
  });

  test('14,400 records = 2 cameras x 2 exposures x 3600 frames', () => {
    assert.equal(records.length, 2 * 2 * N_FRAMES);
    const keys = new Set(records.map((r) => r.id));
    assert.equal(keys.size, records.length, 'record ids must be unique');
  });

  test('observation holes are exactly the CAM-B outage and the CAM-A SE drop', () => {
    assert.equal(OBSERVATION_HOLES.length, 2);
    const camBGap = OBSERVATION_HOLES.find((h) => h.id === 'HOLE-CAMB-GAP');
    assert.deepEqual([camBGap.cameraId, camBGap.startFrame, camBGap.endFrame, camBGap.kind],
      ['CAM-B', 1240, 1360, 'camera_outage']);
    const aDrop = OBSERVATION_HOLES.find((h) => h.id === 'HOLE-CAMA-SE-DROP');
    assert.deepEqual([aDrop.cameraId, aDrop.exposures, aDrop.startFrame, aDrop.endFrame],
      ['CAM-A', ['short'], 1488, 1512]);
  });
});

describe('missing / dropped tombstones', () => {
  test('CAM-B contributes 240 missing tombstones (120 frames x 2 exposures)', () => {
    const missing = records.filter((r) => r.status === 'missing');
    assert.equal(missing.length, 240);
    assert.ok(missing.every((r) => r.cameraId === 'CAM-B'));
    const byExp = {};
    for (const r of missing) byExp[r.exposure] = (byExp[r.exposure] || 0) + 1;
    assert.deepEqual(byExp, { long: 120, short: 120 });
    assert.ok(missing.every((r) => r.f >= 1240 && r.f < 1360 && r.raw === null && r.pu === null));
  });

  test('CAM-A short contributes exactly 24 dropped frames [1488,1512)', () => {
    const dropped = records.filter((r) => r.status === 'dropped');
    assert.equal(dropped.length, 24);
    assert.ok(dropped.every((r) => r.cameraId === 'CAM-A' && r.exposure === 'short'));
    const frames = dropped.map((r) => r.f).sort((a, b) => a - b);
    assert.deepEqual(frames, Array.from({ length: 24 }, (_, i) => 1488 + i));
    assert.equal(dropped[0].f, 1488);
    assert.equal(dropped[dropped.length - 1].f, 1511);
    assert.ok(dropped.every((r) => r.holeId === 'HOLE-CAMA-SE-DROP' && r.raw === null));
  });

  test('hole aggregation yields one camera gap and three channel holes', () => {
    const holes = findChannelHoles(records);
    assert.equal(holes.length, 3);
    const gaps = findCameraGaps(records, CAMERAS);
    assert.deepEqual(gaps.map((g) => [g.cameraId, g.startFrame, g.endFrame, g.durationFrames]),
      [['CAM-B', 1240, 1360, 120]]);
    const aShort = holes.find((h) => h.key === 'CAM-A/short');
    assert.deepEqual([aShort.startFrame, aShort.endFrame, aShort.kind], [1488, 1512, 'dropped']);
  });

  test('isMissingFrame follows the half-open convention', () => {
    assert.equal(isMissingFrame('CAM-B', 'long', 1239), false);
    assert.equal(isMissingFrame('CAM-B', 'long', 1240), true);
    assert.equal(isMissingFrame('CAM-B', 'short', 1359), true);
    assert.equal(isMissingFrame('CAM-B', 'short', 1360), false);
    assert.equal(isMissingFrame('CAM-A', 'short', 1500), true);
    assert.equal(isMissingFrame('CAM-A', 'long', 1500), false);
  });
});

describe('E2 tricky geometry: long exposure straddles b=1500 while SE drops', () => {
  test('CAM-A long record f=1491 integrates 9 pre + 9 post slots -> blend 0.5 / level 795', () => {
    // Record starting at f=1491 with L=18 covers slots [1491,1509):
    //   slots 1491..1499 (9) at 620 PU, slots 1500..1508 (9) at 970 PU.
    assert.equal(blendFraction(1491, 1500, 18), 0.5);
    assert.equal(integratedLevel(1491, 18), 795);
    const rec = records.find((r) => r.id === 'CAM-A:long:f1491');
    assert.ok(rec, 'CAM-A/long f=1491 record exists');
    assert.equal(rec.status, 'ok');
    assert.equal(rec.exposureFrames, 18);
    assert.equal(rec.integrationStart, 1491);
    assert.equal(rec.integrationEnd, 1509);
    assert.ok(Math.abs(rec.physicalPU - 795) < 1e-9, `physicalPU=${rec.physicalPU}`);
  });

  test('the change frame 1500 lies inside the long exposure integration window', () => {
    const f = 1491;
    const L = 18;
    assert.ok(f < 1500 && f + L > 1500, 'b=1500 must fall inside [f,f+L)');
    // Earlier long records are wholly pre-change, later ones wholly post.
    const whollyPre = records.find((r) => r.id === 'CAM-A:long:f1482');
    assert.equal(whollyPre.integrationEnd, 1500); // [1482,1500)
    const whollyPost = records.find((r) => r.id === 'CAM-A:long:f1500');
    assert.equal(whollyPost.integrationStart, 1500);
    assert.ok(Math.abs(whollyPost.physicalPU - 970) < 1e-9);
  });

  test('at f=1500 the CAM-A short stream is a dropped tombstone, not a reading', () => {
    const se = records.find((r) => r.id === 'CAM-A:short:f1500');
    assert.equal(se.status, 'dropped');
    assert.equal(se.holeId, 'HOLE-CAMA-SE-DROP');
    assert.equal(se.raw, null);
    assert.equal(se.pu, null);
    // The last valid CAM-A/short reading before the hole is f=1487 and the
    // first after it is f=1512: no short evidence exists at the change frame.
    const validSe = records
      .filter((r) => r.cameraId === 'CAM-A' && r.exposure === 'short' && r.status === 'ok')
      .map((r) => r.f);
    assert.ok(validSe.includes(1487) && !validSe.includes(1488));
    assert.ok(validSe.includes(1512) && !validSe.includes(1511));
  });
});

describe('sealed photometer truth', () => {
  test('truth splits non-crossing stable takes from crossing takes and seals', () => {
    const truth = buildPhotometerTruth();
    assert.equal(truth.stableTakes.length, 6);
    assert.ok(truth.stableTakes.every((t) => t.crossesDimming === false));
    assert.equal(truth.crossingTakes.length, 3);
    assert.deepEqual(truth.crossingTakes.map((t) => [t.eventId, t.direction, t.startFrame]), [
      ['E1', 'dim', 600],
      ['E2', 'brighten', 1500],
      ['E3', 'dim', 2100],
    ]);
    const seal = sealObject(truth);
    assert.equal(verifySeal(truth, seal), true);
  });

  test('tampering with sealed truth breaks the seal', () => {
    const truth = buildPhotometerTruth();
    const seal = sealObject(truth);
    const tampered = structuredClone(truth);
    tampered.crossingTakes[1].startFrame = 1501;
    assert.equal(verifySeal(tampered, seal), false);
    assert.equal(verifySeal(truth, { algorithm: 'sha256', canonicalSha256: 'deadbeef' }), false);
  });
});
