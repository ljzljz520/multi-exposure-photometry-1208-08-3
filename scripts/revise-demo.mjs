// Builds the staged revision demonstration under sample-data/revision/:
//   workspace/        stage-1 E2 workspace (range-only certificate) then the
//                     revised workspace after adding the independent short SE
//   revision-proof.json  machine-readable synchronisation + immutability proof
//
// Run: npm run revise

import path from 'node:path';
import { writeJson } from '../src/node/artifacts.js';
import { REVISION_DIR, SAMPLE_DIR } from '../src/node/paths.js';
import { createStage1Workspace, applyIndependentShortRevision, revisionPaths } from '../src/node/revision-store.js';
import { buildRevisionRecords } from '../src/core/scenario.js';

const workspaceRoot = path.join(REVISION_DIR, 'workspace');

const stage1 = createStage1Workspace(workspaceRoot);
console.log('[revise] stage-1 workspace created at', workspaceRoot);
console.log(`[revise] v1 certificate: status=${stage1.v1.status} startFrame=${stage1.v1.startFrame ?? '—'} range=${JSON.stringify(stage1.v1.startRange)}`);
console.log(`[revise] v1 rule: ${stage1.v1.precisionRule}`);

const supplement = buildRevisionRecords({ includeIndependentShort: true })
  .filter((r) => r.exposure === 'short-independent');
const proof = applyIndependentShortRevision(workspaceRoot, supplement);

writeJson(path.join(SAMPLE_DIR, 'revision-proof.json'), proof);

console.log('\n================ Revision: add back independent short SE ================');
console.log(`v1: ${proof.stage1.certificateStatus} range=${JSON.stringify(proof.stage1.startRange)} (startFrame=null)`);
console.log(`v2: ${proof.stage2.certificateStatus} direction=${proof.stage2.direction} startFrame=${proof.stage2.startFrame} range=${JSON.stringify(proof.stage2.startRange)}`);
console.log(`supplement records added: ${proof.supplement.recordsAdded} (${proof.supplement.sourceId})`);
console.log(`stable-neighbour records checked: ${proof.stability.neighborRecordCount}`);
console.log(`  neighbour intervals unchanged: ${proof.stability.neighborIntervalsUnchanged}`);
console.log(`  all pre-existing frame hashes unchanged: ${proof.stability.allPreexistingFrameHashesUnchanged}`);
console.log(`  certificate/manifest/log in sync: ${proof.synchronization.certificateManifestInSync}/${proof.synchronization.revisionLogInSync}`);
console.log(`revision proof PASS: ${proof.pass}`);
const p = revisionPaths(workspaceRoot);
console.log('[revise] certificate v2:', p.certFile);
console.log('[revise] proof:', p.proofFile, 'and sample-data/revision-proof.json');

if (!proof.pass) process.exit(1);
