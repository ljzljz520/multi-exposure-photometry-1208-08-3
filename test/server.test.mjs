// HTTP smoke against the real zero-dependency Node server on an ephemeral
// port: SPA/static/core module serving, JSON APIs, sealed analysis artifacts,
// PNG raw-frame endpoint and SVG missing-frame placeholder, plus path safety.

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/node/server.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let server;
let base;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function get(pathname, init) {
  const res = await fetch(`${base}${pathname}`, init);
  const body = await res.arrayBuffer();
  return { res, buf: Buffer.from(body), text: Buffer.from(body).toString('utf8') };
}

describe('static SPA and shared core modules', () => {
  test('GET / serves the Chinese shell HTML', async () => {
    const { res, text } = await get('/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.ok(text.includes('联合光度窗口'));
    assert.ok(text.includes('/app.js'));
  });

  test('GET /app.js and /styles.css are served from web/', async () => {
    const app = await get('/app.js');
    assert.equal(app.res.status, 200);
    assert.match(app.res.headers.get('content-type'), /text\/javascript/);
    assert.ok(app.text.includes('JointChart') || app.text.includes('buildBaseModel'));
    const css = await get('/styles.css');
    assert.equal(css.res.status, 200);
    assert.match(css.res.headers.get('content-type'), /text\/css/);
    assert.ok(css.text.includes('--accent'));
  });

  test('GET /core/lod.js serves the isomorphic core module', async () => {
    const { res, text } = await get('/core/lod.js');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/javascript/);
    assert.ok(text.includes('decimateMinMax'));
  });

  test('unknown core module and traversal attempts are rejected', async () => {
    const missing = await get('/core/nope.js');
    assert.equal(missing.res.status, 404);
    const traversal = await get('/core/../../package.json');
    assert.equal(traversal.res.status, 404);
    assert.ok(!traversal.text.includes('"name": "joint-photometric-window"'));
    const outside = await get('/../../src/node/server.js');
    assert.equal(outside.res.status, 404);
  });
});

describe('JSON APIs backed by generated sample artifacts', () => {
  test('/api/health reports ok', async () => {
    const { res, text } = await get('/api/health');
    assert.equal(res.status, 200);
    const json = JSON.parse(text);
    assert.equal(json.ok, true);
    assert.equal(json.sampleData, true);
  });

  test('/api/dataset returns 14,400 calibrated records, 6 groups, 3 events', async () => {
    const { res, text } = await get('/api/dataset');
    assert.equal(res.status, 200);
    const ds = JSON.parse(text);
    assert.equal(ds.fps, 60);
    assert.equal(ds.records.length, 14400);
    assert.equal(ds.stableGroups.length, 6);
    assert.equal(ds.events.length, 3);
    assert.equal(ds.cameras.length, 2);
    assert.ok(ds.holes.some((h) => h.id === 'HOLE-CAMB-GAP'));
  });

  test('/api/analysis returns 3 precise certificates and 16/16 verification', async () => {
    const { res, text } = await get('/api/analysis');
    assert.equal(res.status, 200);
    const a = JSON.parse(text);
    assert.equal(a.certificates.length, 3);
    assert.deepEqual(a.certificates.map((c) => [c.eventId, c.status, c.startFrame, c.direction]), [
      ['E1', 'frame_precise', 600, 'dim'],
      ['E2', 'frame_precise', 1500, 'brighten'],
      ['E3', 'frame_precise', 2100, 'dim'],
    ]);
    assert.equal(a.verification.allPass, true);
    assert.equal(a.verification.passedChecks, 16);
    assert.equal(a.gapMap.cameraGaps.length, 1);
    assert.equal(a.gapMap.cameraGaps[0].cameraId, 'CAM-B');
  });

  test('/api/revision-proof serves the synchronized revision proof', async () => {
    const { res, text } = await get('/api/revision-proof');
    assert.equal(res.status, 200);
    const body = JSON.parse(text);
    assert.equal(body.available, true);
    assert.equal(body.proof.pass, true);
    assert.equal(body.proof.stage1.certificateStatus, 'range_only');
    assert.equal(body.proof.stage2.certificateStatus, 'frame_precise');
    assert.equal(body.proof.stage2.startFrame, 1500);
  });

  test('unknown api route returns 404 JSON', async () => {
    const { res, text } = await get('/api/nope');
    assert.equal(res.status, 404);
    assert.ok(JSON.parse(text).error);
  });
});

describe('raw frame endpoint', () => {
  test('a real OK frame returns a PNG with the PNG magic bytes', async () => {
    const { res, buf } = await get('/api/frame?cam=CAM-B&exp=short&f=1000');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/png/);
    assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), 'PNG signature');
    assert.ok(buf.length > 1000, `png size ${buf.length}`);
  });

  test('the E2 dropped CAM-A/short frame returns the SVG placeholder', async () => {
    const { res, text } = await get('/api/frame?cam=CAM-A&exp=short&f=1500');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/svg\+xml/);
    assert.ok(text.includes('DROPPED'));
    assert.ok(text.includes('CAM-A / short'));
    assert.ok(text.includes('frame 1500'));
  });

  test('missing/dropped other tombstone frames also render SVG', async () => {
    const { res, text } = await get('/api/frame?cam=CAM-B&exp=long&f=1250');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/svg\+xml/);
    assert.ok(text.includes('missing') || text.includes('MISSING') || text.includes('观测'));
  });

  test('bad query and unknown frame return 400/404', async () => {
    const bad = await get('/api/frame?cam=CAM-A&exp=short');
    assert.equal(bad.res.status, 400);
    const unknown = await get('/api/frame?cam=CAM-A&exp=short&f=99999');
    assert.equal(unknown.res.status, 404);
  });
});

describe('fragment version-selection API', () => {
  test('GET /core/version-selection.js serves the isomorphic workflow core', async () => {
    const { res, text } = await get('/core/version-selection.js');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/javascript/);
    assert.ok(text.includes('runVersionSelectionPipeline'));
    assert.ok(text.includes('PREVIEW_P95_BUDGET_MS'));
  });

  test('/api/version-selection returns the canonical passing summary', async () => {
    const { res, text } = await get('/api/version-selection');
    assert.equal(res.status, 200);
    const body = JSON.parse(text);
    assert.equal(body.available, true);
    const s = body.summary;
    assert.equal(s.pass, true);
    assert.equal(s.frame, 1008);
    assert.equal(s.finalWindow.recommendedVersionId, 'plate-strokes');
    assert.equal(s.signOff.versionId, 'plate-strokes');
    assert.equal(s.signOff.cellCount, 5184);
    assert.equal(s.grayCheck.pass, true);
    assert.ok(s.grayCheck.doorplateGapPct < 1);
    assert.equal(s.parity.pass, true);
    assert.equal(s.parity.mismatchCount, 0);
    // skipBenchmark -> no latency block in this lightweight endpoint.
    assert.equal(s.latency, null);
  });

  test('/api/version-proof serves the sealed generated proof', async () => {
    const { res, text } = await get('/api/version-proof');
    assert.equal(res.status, 200);
    const body = JSON.parse(text);
    assert.equal(body.available, true);
    assert.equal(body.proof.pipelinePass, true);
    assert.equal(body.proof.gates.previewP95Within220Ms, true);
    assert.ok(body.proof.seal.canonicalSha256.length === 64);
    assert.ok(body.proof.artifacts.length >= 10);
  });

  test('/api/version-bench runs a real seek benchmark under the 220 ms budget', async () => {
    const { res, text } = await get('/api/version-bench?n=31');
    assert.equal(res.status, 200);
    const b = JSON.parse(text);
    assert.equal(b.samples, 31);
    assert.equal(b.preview.schemes, 2);
    assert.equal(b.budgetP95Ms, 220);
    assert.ok(b.latency.p95Ms <= 220, `p95=${b.latency.p95Ms}`);
    assert.equal(b.pass, true);
  });

  test('/api/version-preview returns a 960x540 PNG for either version', async () => {
    for (const version of ['lamp-detail', 'plate-strokes']) {
      const { res, buf } = await get(`/api/version-preview?frame=1008&version=${version}`);
      assert.equal(res.status, 200, version);
      assert.match(res.headers.get('content-type'), /image\/png/);
      assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC));
      assert.equal(buf.readUInt32BE(16), 960); // IHDR width
      assert.equal(buf.readUInt32BE(20), 540); // IHDR height
      assert.ok(buf.length > 2000);
    }
  });

  test('/api/version-preview rejects unknown version and out-of-range frame', async () => {
    const badVersion = await get('/api/version-preview?frame=1008&version=nope');
    assert.equal(badVersion.res.status, 400);
    const badFrame = await get('/api/version-preview?frame=99999&version=plate-strokes');
    assert.equal(badFrame.res.status, 400);
    const nonInt = await get('/api/version-preview?frame=abc&version=plate-strokes');
    assert.equal(nonInt.res.status, 400);
  });
});
