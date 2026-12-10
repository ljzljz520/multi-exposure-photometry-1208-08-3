// Revision workflow in an isolated temp workspace:
//   stage 1: CAM-A long + gapped on-board short -> range-only v1 [1489,1512]
//   stage 2: add the independent short-exposure stream (220 records) ->
//            frame-precise v2 brighten @ f=1500, with certificate, manifest
//            and revision log synchronized and every pre-existing frame hash
//            (including the 200 neighbour stable-zone records) unchanged.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createStage1Workspace, applyIndependentShortRevision, revisionPaths,
} from '../src/node/revision-store.js';
import { readJson, readJsonl } from '../src/node/artifacts.js';
import { hashRecord } from '../src/node/seal.js';
import { REVISION_EPISODE } from '../src/core/scenario.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jpw-revision-'));
}

describe('E2 revision: add back the independent short exposure', () => {
  test('v1 range-only -> supplement -> v2 frame-precise with immutable neighbours', (t) => {
    const root = tempRoot();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const p = revisionPaths(root);

    const stage1 = createStage1Workspace(root);
    assert.equal(stage1.v1.status, 'range_only');
    assert.equal(stage1.v1.startFrame, null);
    assert.deepEqual(stage1.v1.startRange, [1489, 1512]);
    assert.equal(stage1.v1.revision, 1);
    assert.equal(stage1.records.length, 220 * 2); // long + on-board short over [1400,1620)
    assert.equal(stage1.neighborIds.length, 200); // 40+60 frames x 2 channels
    assert.ok(fs.existsSync(p.certFile));
    assert.ok(fs.existsSync(p.v1File));

    // Snapshot the stage-1 bytes/hashes independently of the store's proof.
    const stage1Hashes = new Map(stage1.records.map((r) => [r.id, hashRecord(r)]));

    const proof = applyIndependentShortRevision(root);

    // ---- certificate revision ------------------------------------------------
    assert.equal(proof.pass, true, JSON.stringify(proof).slice(0, 600));
    assert.equal(proof.stage1.certificateStatus, 'range_only');
    assert.deepEqual(proof.stage1.startRange, [1489, 1512]);
    assert.equal(proof.stage2.certificateStatus, 'frame_precise');
    assert.equal(proof.stage2.startFrame, 1500);
    assert.equal(proof.stage2.direction, 'brighten');
    assert.deepEqual(proof.stage2.startRange, [1500, 1500]);
    assert.equal(proof.supplement.recordsAdded, 220);
    assert.equal(proof.supplement.sourceId, 'CAM-A/short-independent');

    const v2 = readJson(p.certFile);
    assert.equal(v2.revision, 2);
    assert.equal(v2.status, 'frame_precise');
    assert.equal(v2.startFrame, 1500);
    assert.equal(v2.frameManifestRevision, 2);
    assert.equal(v2.revisionId, 'rev-2-add-independent-se');
    assert.equal(v2.revisedFrom.status, 'range_only');
    assert.equal(v2.history.length, 1);
    assert.equal(v2.history[0].startRange[0], 1489);

    const v1Snapshot = readJson(p.v1File);
    assert.equal(v1Snapshot.status, 'range_only');
    assert.equal(v1Snapshot.revision, 1);

    // ---- raw-frame manifest synchronously revised ---------------------------
    const manifest = readJson(p.manifestFile);
    assert.equal(manifest.revision, 2);
    assert.equal(manifest.revisionId, 'rev-2-add-independent-se');
    assert.equal(manifest.recordCount, 440 + 220);
    assert.equal(manifest.addedRecordCount, 220);
    const manifestIds = new Set(manifest.records.map((r) => r.id));
    assert.equal(manifestIds.size, 660);

    const supplementRows = readJsonl(p.supplementFile);
    assert.equal(supplementRows.length, 220);
    assert.ok(supplementRows.every((r) => r.sourceId === 'CAM-A/short-independent' && r.status === 'ok'));

    const log = readJsonl(p.logFile);
    assert.equal(log.length, 2);
    assert.equal(log[1].action, 'add-independent-short-exposure');
    assert.equal(log[1].certificate.fromRevision, 1);
    assert.equal(log[1].certificate.toRevision, 2);

    // ---- immutability: every pre-existing frame hash survives ---------------
    const merged = readJsonl(p.recordsFile);
    assert.equal(merged.length, 660);
    const afterHashes = new Map(merged.map((r) => [r.id, hashRecord(r)]));
    for (const [id, before] of stage1Hashes) {
      assert.equal(afterHashes.get(id), before, `pre-existing record ${id} hash changed`);
    }
    assert.equal(proof.stability.allPreexistingFrameHashesUnchanged, true);
    assert.equal(proof.stability.neighborIntervalsUnchanged, true);
    assert.equal(proof.stability.neighborRecordCount, 200);
    for (const [id, hBefore] of Object.entries(proof.stability.neighborHashesBefore)) {
      assert.equal(proof.stability.neighborHashesAfter[id], hBefore, `neighbour ${id} altered`);
    }

    // ---- synchronization flags ---------------------------------------------
    assert.deepEqual(proof.synchronization, {
      certificateRevision: 2,
      manifestRevision: 2,
      revisionId: 'rev-2-add-independent-se',
      certificateManifestInSync: true,
      revisionLogInSync: true,
    });

    // Proof artifact was persisted alongside the workspace.
    const proofOnDisk = readJson(p.proofFile);
    assert.equal(proofOnDisk.pass, true);

    // The revision guard refuses to revise an already-revised certificate.
    assert.throws(() => applyIndependentShortRevision(root), /stage-1 certificate must be range_only/);
  });

  test('neighbour stable zones contain exactly the G2-tail and G3-head slices', (t) => {
    const root = tempRoot();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stage1 = createStage1Workspace(root);
    const zones = REVISION_EPISODE.stableNeighborZones;
    assert.deepEqual(zones.map((z) => [z.id, z.startFrame, z.endFrame]), [
      ['neighbor-G2-tail', 1400, 1440],
      ['neighbor-G3-head', 1560, 1620],
    ]);
    // Each zone frame has both episode channels (long + on-board short).
    const inZones = stage1.records.filter((r) =>
      (r.f >= 1400 && r.f < 1440) || (r.f >= 1560 && r.f < 1620));
    assert.equal(inZones.length, 200);
    // No neighbour id overlaps the E2 change frame or the drop hole.
    assert.ok(stage1.neighborIds.some((id) => id.includes('f1400')));
    assert.ok(!stage1.neighborIds.some((id) => /f14[89]\d|f150\d|f151[01]/.test(id)));
  });
});
