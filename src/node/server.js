// Zero-dependency HTTP server for the Joint Photometric Window.
// Serves the web SPA and the JSON/PNG APIs backed by sample-data/.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonl, readJson, pathExists } from './artifacts.js';
import { ROOT, SAMPLE_DIR, BUNDLE_DIR, ANALYSIS_DIR, REVISION_DIR, VERSION_SELECTION_DIR, WEB_DIR, SRC_DIR } from './paths.js';
import { calibrateAll } from '../core/calibration.js';
import { renderRawRGBA, renderMissingSVG, FRAME_W, FRAME_H } from '../core/frame-image.js';
import { encodePNG } from './png.js';
import { runFullBenchmark } from './benchmark.js';
import {
  runVersionSelectionPipeline, summarizePipeline, runPreviewLatencyBenchmark,
  seekDualPreview, VERSION_IDS, PREVIEW_WIDTH, PREVIEW_HEIGHT, TRIAL_FRAME_COUNT,
} from '../core/version-selection.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const frameCache = new Map(); // key -> Buffer (small LRU-ish cap)
const FRAME_CACHE_MAX = 128;

const versionPreviewCache = new Map(); // `${version}:${frame}` -> PNG Buffer
const VERSION_PREVIEW_CACHE_MAX = 64;

function loadBundle() {
  const recordsRaw = readJsonl(path.join(BUNDLE_DIR, 'records.jsonl'));
  const calibration = readJson(path.join(BUNDLE_DIR, 'calibration.json'));
  const records = calibrateAll(recordsRaw, calibration);
  const recordByKey = new Map();
  for (const r of records) recordByKey.set(`${r.cameraId}/${r.exposure}:${r.f}`, r);
  return { records, recordsRaw, calibration, recordByKey };
}

let bundleCache = null;
function getBundle() {
  if (!bundleCache) bundleCache = loadBundle();
  return bundleCache;
}

function safeJoin(base, rel) {
  const resolved = path.resolve(base, rel);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function sendFile(res, file, contentType) {
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': contentType || MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (route === '/api/health') {
    return sendJson(res, { ok: true, service: 'joint-photometric-window', time: new Date().toISOString(), sampleData: pathExists(SAMPLE_DIR) });
  }

  if (route === '/api/dataset') {
    const b = getBundle();
    const stableGroups = readJson(path.join(BUNDLE_DIR, 'stable-groups.json'));
    const holes = readJson(path.join(BUNDLE_DIR, 'observation-holes.json'));
    const manifest = readJson(path.join(BUNDLE_DIR, 'manifest.json'));
    const scenario = pathExists(path.join(SAMPLE_DIR, 'scenario.json'))
      ? readJson(path.join(SAMPLE_DIR, 'scenario.json')) : null;
    return sendJson(res, {
      fps: b.calibration.frameRateHz,
      calibration: b.calibration,
      stableGroups: stableGroups.groups,
      holes: holes.holes,
      manifest,
      events: scenario?.events ?? null,
      cameras: scenario?.cameras ?? Object.keys(b.calibration.cameras).map((id) => ({ id })),
      records: b.records,
    });
  }

  if (route === '/api/analysis') {
    const certificates = readJson(path.join(ANALYSIS_DIR, 'certificates.json'));
    const verification = readJson(path.join(ANALYSIS_DIR, 'verification.json'));
    const gapMap = readJson(path.join(ANALYSIS_DIR, 'gap-map.json'));
    const detection = readJson(path.join(ANALYSIS_DIR, 'detection-report.json'));
    return sendJson(res, { certificates: certificates.certificates, verification, gapMap, channels: detection.channels, transitions: detection.transitions });
  }

  if (route === '/api/revision-proof') {
    const file = path.join(SAMPLE_DIR, 'revision-proof.json');
    if (!pathExists(file)) return sendJson(res, { available: false }, 404);
    return sendJson(res, { available: true, proof: readJson(file) });
  }

  if (route === '/api/bench') {
    const report = await runFullBenchmark();
    return sendJson(res, report);
  }

  if (route === '/api/frame') {
    const cam = url.searchParams.get('cam');
    const exp = url.searchParams.get('exp');
    const fRaw = url.searchParams.get('f');
    const f = Number(fRaw);
    if (!cam || !exp || fRaw === null || fRaw.trim() === '' || !Number.isInteger(f)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('bad frame query: need cam, exp, f');
    }
    const b = getBundle();
    const record = b.recordByKey.get(`${cam}/${exp}:${f}`);
    if (!record) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('unknown frame');
    }
    if (record.status !== 'ok' || record.raw == null) {
      res.writeHead(200, { 'content-type': MIME['.svg'], 'cache-control': 'no-store' });
      return res.end(renderMissingSVG(record));
    }
    const cacheKey = `${cam}/${exp}:${f}`;
    let png = frameCache.get(cacheKey);
    if (!png) {
      const rgba = renderRawRGBA(record, { width: FRAME_W, height: FRAME_H });
      png = encodePNG(FRAME_W, FRAME_H, rgba);
      if (frameCache.size >= FRAME_CACHE_MAX) frameCache.delete(frameCache.keys().next().value);
      frameCache.set(cacheKey, png);
    }
    res.writeHead(200, { 'content-type': MIME['.png'], 'cache-control': 'private, max-age=3600' });
    return res.end(png);
  }

  // ---- fragment-mosaic version-selection workflow --------------------------
  if (route === '/api/version-selection') {
    // Lightweight canonical verdict (no 2x5184 cell arrays, no latency sweep).
    const report = runVersionSelectionPipeline({ skipBenchmark: true });
    return sendJson(res, { available: true, summary: summarizePipeline(report) });
  }

  if (route === '/api/version-proof') {
    const file = path.join(VERSION_SELECTION_DIR, 'version-selection-proof.json');
    if (!pathExists(file)) return sendJson(res, { available: false }, 404);
    return sendJson(res, { available: true, proof: readJson(file) });
  }

  if (route === '/api/version-bench') {
    const nRaw = url.searchParams.get('n');
    let sampleCount = nRaw === null ? 101 : Number(nRaw);
    if (!Number.isInteger(sampleCount)) sampleCount = 101;
    sampleCount = Math.max(11, Math.min(501, sampleCount));
    return sendJson(res, runPreviewLatencyBenchmark({ sampleCount }));
  }

  if (route === '/api/version-preview') {
    const version = url.searchParams.get('version') ?? 'plate-strokes';
    const fRaw = url.searchParams.get('frame') ?? '1008';
    const frame = Number(fRaw);
    if (!VERSION_IDS.includes(version)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`bad version: expected one of ${VERSION_IDS.join(', ')}`);
    }
    if (!Number.isInteger(frame) || frame < 0 || frame >= TRIAL_FRAME_COUNT) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`bad frame query: need integer 0..${TRIAL_FRAME_COUNT - 1}`);
    }
    const cacheKey = `${version}:${frame}`;
    let png = versionPreviewCache.get(cacheKey);
    if (!png) {
      const seek = seekDualPreview(frame);
      png = encodePNG(PREVIEW_WIDTH, PREVIEW_HEIGHT, seek.schemes[version].rgba);
      if (versionPreviewCache.size >= VERSION_PREVIEW_CACHE_MAX) {
        versionPreviewCache.delete(versionPreviewCache.keys().next().value);
      }
      versionPreviewCache.set(cacheKey, png);
    }
    res.writeHead(200, { 'content-type': MIME['.png'], 'cache-control': 'private, max-age=3600' });
    return res.end(png);
  }

  return false;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const handled = await handleApi(req, res, url);
        if (handled === false && !res.writableEnded) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unknown api route' }));
        }
        return;
      }

      // Shared isomorphic core modules (pure ESM, no node-only imports).
      if (url.pathname.startsWith('/core/')) {
        const rel = url.pathname.slice('/core/'.length);
        const file = safeJoin(SRC_DIR, path.join('core', rel));
        if (!file || !fs.existsSync(file) || !file.endsWith('.js')) {
          res.writeHead(404); return res.end('core module not found');
        }
        return sendFile(res, file, MIME['.js']);
      }

      let rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const file = safeJoin(WEB_DIR, rel);
      if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      sendFile(res, file);
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(err && err.stack || err) }));
      }
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`Joint Photometric Window serving at http://${host}:${port}`);
    console.log(`sample data: ${SAMPLE_DIR} (exists=${pathExists(SAMPLE_DIR)})`);
    if (!pathExists(path.join(ANALYSIS_DIR, 'certificates.json'))) {
      console.log('hint: run `npm run generate && npm run analyze && npm run revise` first');
    }
  });
}
