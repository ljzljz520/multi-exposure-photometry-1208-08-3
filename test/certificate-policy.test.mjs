// Certificate issuance policy as a pure unit test on synthetic clusters.
// The acceptance rule: frame-precise certificates require BOTH temporal
// sides + >=2 independent tight sources (consensus width <= 2); otherwise
// only a confirmable range may be published; with no two-sided evidence the
// certificate is unsubstantiated (no frame-precise certificate).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { issueCertificate } from '../src/core/certificate.js';

function evidence(overrides = {}) {
  return {
    sourceId: 'SRC',
    cameraId: 'CAM-A',
    exposure: 'long',
    lengthFrames: 18,
    estimate: 1500,
    interval: [1500, 1500],
    fitInterval: [1500, 1500],
    tight: true,
    quality: 'strong',
    direction: 'brighten',
    muBefore: 620,
    muAfter: 970,
    delta: 350,
    hasPreSide: true,
    hasPostSide: true,
    geometric: { geoLo: 1500, geoHi: 1500, preSideCount: 60, postSideCount: 70 },
    ...overrides,
  };
}

function issue(items, eventId = 'E2') {
  return issueCertificate({ anchor: 1500, items }, { eventId });
}

describe('frame-precise issuance', () => {
  test('two independent agreeing tight sources with both sides -> frame_precise at the consensus frame', () => {
    const cert = issue([
      evidence({ sourceId: 'CAM-A/long', estimate: 1500, interval: [1500, 1500] }),
      evidence({ sourceId: 'CAM-B/short', cameraId: 'CAM-B', exposure: 'short', lengthFrames: 1, estimate: 1500, interval: [1500, 1500] }),
    ]);
    assert.equal(cert.status, 'frame_precise');
    assert.equal(cert.startFrame, 1500);
    assert.deepEqual(cert.startRange, [1500, 1500]);
    assert.equal(cert.direction, 'brighten');
    assert.match(cert.precisionRule, />=2 个独立紧证据源/);
    assert.equal(cert.certificateId, 'CERT-E2');
  });

  test('two tight sources whose intervals share a width-2 consensus still certify', () => {
    const cert = issue([
      evidence({ sourceId: 'CAM-A/long', estimate: 1499, interval: [1499, 1501] }),
      evidence({ sourceId: 'CAM-B/long', cameraId: 'CAM-B', lengthFrames: 10, estimate: 1501, interval: [1499, 1501] }),
    ]);
    assert.equal(cert.status, 'frame_precise');
    assert.ok(cert.consensusRange[1] - cert.consensusRange[0] <= 2);
  });

  test('a third degraded wide source does not block precision when two tight agree', () => {
    // This is exactly the full-sample E2 shape: CAM-A/short is degraded by the
    // [1488,1512) drop but three clean sources agree at 1500.
    const cert = issue([
      evidence({ sourceId: 'CAM-A/long', estimate: 1500, interval: [1500, 1500] }),
      evidence({ sourceId: 'CAM-B/long', cameraId: 'CAM-B', lengthFrames: 10, estimate: 1500, interval: [1500, 1500] }),
      evidence({ sourceId: 'CAM-B/short', cameraId: 'CAM-B', exposure: 'short', lengthFrames: 1, estimate: 1500, interval: [1500, 1500] }),
      evidence({
        sourceId: 'CAM-A/short', exposure: 'short', lengthFrames: 2,
        estimate: 1489, interval: [1489, 1512], tight: false, quality: 'degraded',
        geometric: { geoLo: 1489, geoHi: 1512, preSideCount: 63, postSideCount: 32 },
      }),
    ]);
    assert.equal(cert.status, 'frame_precise');
    assert.equal(cert.startFrame, 1500);
    assert.deepEqual(cert.consensusRange, [1500, 1500]);
  });
});

describe('range-only fallback (no frame-precise certificate)', () => {
  test('only one tight source plus one wide degraded source -> range_only with conservative envelope', () => {
    // Stage-1 E2 workspace shape: before the independent short is added back,
    // only CAM-A/long is tight; the on-board short is degraded by the drop.
    const cert = issue([
      evidence({ sourceId: 'CAM-A/long', estimate: 1500, interval: [1500, 1500] }),
      evidence({
        sourceId: 'CAM-A/short', exposure: 'short', lengthFrames: 2,
        estimate: 1489, interval: [1489, 1512], tight: false, quality: 'degraded',
      }),
    ]);
    assert.equal(cert.status, 'range_only');
    assert.equal(cert.startFrame, null, 'range-only must not issue a frame');
    assert.deepEqual(cert.startRange, [1489, 1512], 'publish the confirmable envelope');
    assert.match(cert.precisionRule, /独立紧证据源仅 1 个/);
  });

  test('two tight sources with conflicting directions -> range_only', () => {
    const cert = issue([
      evidence({ sourceId: 'A/long', direction: 'brighten', delta: 350, estimate: 1500 }),
      evidence({ sourceId: 'B/short', cameraId: 'CAM-B', exposure: 'short', direction: 'dim', delta: -350, estimate: 1500 }),
    ]);
    assert.equal(cert.status, 'range_only');
    assert.equal(cert.startFrame, null);
    assert.match(cert.precisionRule, /方向不一致/);
  });

  test('consensus wider than 2 frames blocks frame precision', () => {
    const cert = issue([
      evidence({ sourceId: 'A/long', interval: [1498, 1502], estimate: 1500 }),
      evidence({ sourceId: 'B/long', cameraId: 'CAM-B', lengthFrames: 10, interval: [1499, 1503], estimate: 1501 }),
    ]);
    assert.equal(cert.status, 'range_only');
    assert.equal(cert.startFrame, null);
    assert.match(cert.precisionRule, /共识起始范围宽度/);
  });
});

describe('unsubstantiated (lacking two-sided evidence)', () => {
  test('a single one-sided observation issues no range and no frame', () => {
    const cert = issue([
      evidence({ hasPostSide: false, hasPreSide: true, quality: 'weak', tight: false, estimate: null, interval: [1500, 1500] }),
    ]);
    assert.equal(cert.status, 'unsubstantiated');
    assert.equal(cert.startFrame, null);
    assert.equal(cert.startRange, null);
    assert.match(cert.rule, /缺少调光两侧的稳定证据/);
  });

  test('empty cluster -> unsubstantiated', () => {
    const cert = issueCertificate({ anchor: 1234, items: [] }, { eventId: 'X' });
    assert.equal(cert.status, 'unsubstantiated');
    assert.equal(cert.certificateId, 'CERT-X');
  });

  test('certificate id falls back to cluster anchor without an event id', () => {
    const cert = issueCertificate({ anchor: 777, items: [evidence()] });
    assert.equal(cert.certificateId, 'CERT-777');
  });
});
