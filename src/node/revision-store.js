// Revision workflow: add the recovered INDEPENDENT short-exposure stream to a
// stage-1 E2 workspace and synchronously revise (a) the dimming certificate
// (range-only v1 -> frame-precise v2) and (b) the raw-frame manifest.
//
// Invariants enforced and returned as proof:
//  * every pre-existing frame record keeps its canonical hash;
//  * frame records inside the neighbouring stable-light zones are untouched;
//  * certificate v2 references the same revisionId / manifest revision that
//    the manifest and revision log record.

import fs from 'node:fs';
import path from 'node:path';
import { writeJson, writeJsonl, readJson, readJsonl, ensureDir } from './artifacts.js';
import { hashRecord } from './seal.js';
import { analyzeRecords } from '../core/certificate.js';
import { calibrateAll } from '../core/calibration.js';
import {
  CALIBRATION, EVENTS, REVISION_EPISODE, buildRevisionRecords,
} from '../core/scenario.js';

const E2 = EVENTS.find((e) => e.id === 'E2');

export function revisionPaths(root) {
  return {
    root,
    bundleDir: path.join(root, 'bundle'),
    recordsFile: path.join(root, 'bundle', 'records.jsonl'),
    calibrationFile: path.join(root, 'bundle', 'calibration.json'),
    groupsFile: path.join(root, 'bundle', 'stable-groups.json'),
    manifestFile: path.join(root, 'manifest.json'),
    logFile: path.join(root, 'revision-log.jsonl'),
    certDir: path.join(root, 'certificates'),
    certFile: path.join(root, 'certificates', 'cert-E2.json'),
    historyDir: path.join(root, 'certificates', 'history'),
    v1File: path.join(root, 'certificates', 'history', 'cert-E2.v1.json'),
    proofFile: path.join(root, 'revision-proof.json'),
    supplementDir: path.join(root, 'supplement'),
    supplementFile: path.join(root, 'supplement', 'independent-short-exposure.jsonl'),
  };
}

function recordHashIndex(records) {
  const map = new Map();
  for (const r of records) map.set(r.id, hashRecord(r));
  return map;
}

function collectNeighborIds(records, zones) {
  const ids = [];
  for (const z of zones) {
    for (const r of records) {
      if (r.f >= z.startFrame && r.f < z.endFrame) ids.push(r.id);
    }
  }
  return [...new Set(ids)].sort();
}

function hashIdSet(ids, hashIndex) {
  const h = {};
  for (const id of ids) h[id] = hashIndex.get(id) || null;
  return h;
}

function buildRevisionCalibration() {
  const cal = structuredClone(CALIBRATION);
  cal.version = `${CALIBRATION.version}+rev-independent-se`;
  cal.cameras['CAM-A'].exposures['short-independent'] = {
    exposureFrames: REVISION_EPISODE.independentShort.exposureFrames,
    dark: 117.5,
    gain: 9.6 * (1 + 0.0003),
    gainErrorPct: 0.03,
    sourceId: REVISION_EPISODE.independentShort.sourceId,
  };
  return cal;
}

function quantStepsFor(cal) {
  const q = {};
  for (const [camId, cam] of Object.entries(cal.cameras)) {
    for (const [exp, ce] of Object.entries(cam.exposures)) {
      q[exp === 'short-independent' ? REVISION_EPISODE.independentShort.sourceId : `${camId}/${exp}`] =
        1 / (ce.gain * (ce.exposureFrames / cal.frameRateHz) * (cam.toJoint ?? 1));
    }
  }
  return q;
}

// Create the stage-1 workspace: CAM-A long + gapped on-board short only.
export function createStage1Workspace(root) {
  const p = revisionPaths(root);
  fs.rmSync(root, { recursive: true, force: true });
  ensureDir(p.bundleDir);
  ensureDir(p.certDir);
  ensureDir(p.historyDir);
  ensureDir(p.supplementDir);

  const records = buildRevisionRecords({ includeIndependentShort: false });
  const calibration = buildRevisionCalibration();
  writeJson(p.calibrationFile, calibration);
  writeJson(p.groupsFile, {
    unit: 'PU',
    episode: REVISION_EPISODE.workspaceId,
    stableNeighborZones: REVISION_EPISODE.stableNeighborZones,
  });
  writeJsonl(p.recordsFile, records);

  const hashIndex = recordHashIndex(records);
  const manifest = {
    manifestVersion: 1,
    revision: 1,
    revisionId: 'rev-stage1-baseline',
    updatedAt: '2026-12-10T00:00:00.000Z',
    recordFile: 'bundle/records.jsonl',
    recordCount: records.length,
    frameSize: { width: 320, height: 240 },
    records: records.map((r) => ({ id: r.id, f: r.f, cameraId: r.cameraId, exposure: r.exposure, status: r.status, sha256: hashIndex.get(r.id) })),
  };
  writeJson(p.manifestFile, manifest);
  writeJsonl(p.logFile, [{
    seq: 1,
    at: '2026-12-10T00:00:00.000Z',
    revisionId: 'rev-stage1-baseline',
    action: 'create-stage1-workspace',
    detail: 'CAM-A long exposure + on-board short exposure with frame-drop hole [1488,1512); independent short not yet ingested',
    recordCount: records.length,
  }]);

  const calibrated = calibrateAll(records, calibration);
  const analysis = analyzeRecords(calibrated, {
    eventOrder: [E2],
    quantStepByKey: quantStepsFor(calibration),
    revision: 1,
  });
  const v1 = analysis.certificates[0];
  v1.certificateId = 'CERT-E2';
  v1.revision = 1;
  v1.revisionId = 'rev-stage1-baseline';
  v1.frameManifestRevision = 1;
  v1.workspaceId = REVISION_EPISODE.workspaceId;
  writeJson(p.certFile, v1);
  writeJson(p.v1File, v1);

  const neighborIds = collectNeighborIds(records, REVISION_EPISODE.stableNeighborZones);
  const before = hashIdSet(neighborIds, hashIndex);

  return {
    root,
    v1,
    records,
    calibration,
    neighborIds,
    neighborHashesBefore: before,
    allHashesBefore: Object.fromEntries(hashIndex),
  };
}

// Add the independent short-exposure supplement and revise certificate +
// manifest atomically-ish (files are written via temp+rename helpers).
export function applyIndependentShortRevision(root, supplementRecords = buildRevisionRecords({ includeIndependentShort: true })
  .filter((r) => r.exposure === 'short-independent')) {
  const p = revisionPaths(root);
  const stage1 = readJson(p.certFile);
  if (stage1.status !== 'range_only') {
    throw new Error(`stage-1 certificate must be range_only before revision, got ${stage1.status}`);
  }

  const beforeRecords = readJsonl(p.recordsFile);
  const manifestBefore = readJson(p.manifestFile);
  const calibration = readJson(p.calibrationFile);
  const hashBefore = recordHashIndex(beforeRecords);
  const neighborIds = collectNeighborIds(beforeRecords, REVISION_EPISODE.stableNeighborZones);
  const neighborHashesBefore = hashIdSet(neighborIds, hashBefore);
  const allHashesBefore = Object.fromEntries(hashBefore);

  // Persist the supplement stream as its own artifact.
  writeJsonl(p.supplementFile, supplementRecords);

  // Merge records (supplement ids are all new).
  const merged = [...beforeRecords, ...supplementRecords];
  const mergedIds = new Set(merged.map((r) => r.id));
  if (mergedIds.size !== merged.length) throw new Error('duplicate record ids during revision');
  writeJsonl(p.recordsFile, merged);

  const hashAfter = recordHashIndex(merged);
  const revisionId = 'rev-2-add-independent-se';
  const manifestAfter = {
    ...manifestBefore,
    manifestVersion: 2,
    revision: 2,
    revisionId,
    updatedAt: '2026-12-10T00:05:00.000Z',
    recordCount: merged.length,
    addedRecordCount: supplementRecords.length,
    addedSourceId: REVISION_EPISODE.independentShort.sourceId,
    records: merged.map((r) => ({ id: r.id, f: r.f, cameraId: r.cameraId, exposure: r.exposure, status: r.status, sha256: hashAfter.get(r.id) })),
  };
  writeJson(p.manifestFile, manifestAfter);

  // Revision log (append).
  const log = fs.existsSync(p.logFile) ? readJsonl(p.logFile) : [];
  log.push({
    seq: log.length + 1,
    at: '2026-12-10T00:05:00.000Z',
    revisionId,
    action: 'add-independent-short-exposure',
    supplementFile: path.relative(root, p.supplementFile),
    addedRecordCount: supplementRecords.length,
    addedSourceId: REVISION_EPISODE.independentShort.sourceId,
    certificate: { id: 'CERT-E2', fromRevision: 1, toRevision: 2 },
  });
  writeJsonl(p.logFile, log);

  // Preserve the v1 certificate snapshot, then re-analyse the merged bundle.
  ensureDir(p.historyDir);
  writeJson(p.v1File, stage1);

  const calibrated = calibrateAll(merged, calibration);
  const analysis = analyzeRecords(calibrated, {
    eventOrder: [E2],
    quantStepByKey: quantStepsFor(calibration),
    revision: 2,
  });
  const v2 = analysis.certificates[0];
  v2.certificateId = 'CERT-E2';
  v2.revision = 2;
  v2.revisionId = revisionId;
  v2.frameManifestRevision = 2;
  v2.workspaceId = REVISION_EPISODE.workspaceId;
  v2.revisedFrom = {
    certificateId: 'CERT-E2',
    revision: 1,
    status: 'range_only',
    startRange: stage1.startRange,
    historyFile: path.relative(root, p.v1File),
  };
  v2.history = [{
    revision: 1,
    revisionId: stage1.revisionId || 'rev-stage1-baseline',
    status: stage1.status,
    startFrame: stage1.startFrame,
    startRange: stage1.startRange,
    precisionRule: stage1.precisionRule,
  }];
  writeJson(p.certFile, v2);

  // ---- synchronisation / immutability proof --------------------------------
  const neighborHashesAfter = hashIdSet(neighborIds, hashAfter);
  const neighborUnchanged = neighborIds.every((id) => neighborHashesBefore[id] === neighborHashesAfter[id]);
  const preexistingUnchanged = Object.entries(allHashesBefore).every(([id, h]) => hashAfter.get(id) === h);
  const certManifestSync = v2.frameManifestRevision === manifestAfter.revision && v2.revisionId === manifestAfter.revisionId;
  const logEntry = log[log.length - 1];
  const logSync = logEntry.revisionId === revisionId && logEntry.certificate.toRevision === 2;

  const proof = {
    workspaceId: REVISION_EPISODE.workspaceId,
    eventId: 'E2',
    generatedAt: '2026-12-10T00:05:00.000Z',
    revisionId,
    stage1: {
      certificateStatus: stage1.status,
      startFrame: stage1.startFrame,
      startRange: stage1.startRange,
      evidenceCount: stage1.evidence.length,
      precisionRule: stage1.precisionRule,
    },
    stage2: {
      certificateStatus: v2.status,
      startFrame: v2.startFrame,
      startRange: v2.startRange,
      direction: v2.direction,
      evidenceCount: v2.evidence.length,
      precisionRule: v2.precisionRule,
    },
    supplement: {
      sourceId: REVISION_EPISODE.independentShort.sourceId,
      recordsAdded: supplementRecords.length,
      frames: { startFrame: REVISION_EPISODE.frameStart, endFrame: REVISION_EPISODE.frameEnd },
    },
    stability: {
      stableNeighborZones: REVISION_EPISODE.stableNeighborZones,
      neighborRecordCount: neighborIds.length,
      neighborHashesBefore: neighborHashesBefore,
      neighborHashesAfter: neighborHashesAfter,
      neighborIntervalsUnchanged: neighborUnchanged,
      allPreexistingFrameHashesUnchanged: preexistingUnchanged,
    },
    synchronization: {
      certificateRevision: v2.revision,
      manifestRevision: manifestAfter.revision,
      revisionId,
      certificateManifestInSync: certManifestSync,
      revisionLogInSync: logSync,
    },
    pass: neighborUnchanged && preexistingUnchanged && certManifestSync && logSync &&
      stage1.status === 'range_only' && v2.status === 'frame_precise' && v2.startFrame === E2.startFrame &&
      v2.direction === E2.direction,
  };
  writeJson(p.proofFile, proof);
  return proof;
}
