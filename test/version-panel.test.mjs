// Browser-panel regression for web/version-panel.js without a browser:
// install a minimal DOM/canvas shim, rewrite the browser-only core specifier
// (/core/version-selection.js -> the repo's isomorphic core), load the REAL
// panel module, and drive its boot + interactions against the deterministic
// core. This guards the sign-off gate polarity and the cell-exact controls that
// are otherwise only reachable in a real browser.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---- minimal web globals (must exist before the panel module is evaluated) --
class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, force) {
    const next = force === undefined ? !this.set.has(c) : force;
    if (next) this.set.add(c); else this.set.delete(c);
    return next;
  }
  contains(c) { return this.set.has(c); }
}

const ctxProxy = new Proxy({}, {
  get(_t, prop) {
    if (prop === 'canvas') return {};
    return () => {};
  },
  set() { return true; },
});

class FakeEl {
  constructor(id) {
    this.id = id;
    this.className = '';
    this._text = '';
    this._html = '';
    this.value = '';
    this.disabled = false;
    this.title = '';
    this.checked = false;
    this.width = 960;
    this.height = 540;
    this.style = {};
    this.dataset = {};
    this.classList = new FakeClassList();
    this.parentElement = {
      id: `${id}-parent`, classList: new FakeClassList(), appendChild() {}, addEventListener() {},
    };
    this._listeners = {};
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
  async dispatch(type, ev = {}) {
    for (const fn of this._listeners[type] || []) await fn(ev);
  }
  querySelectorAll() { return []; }
  getContext() { return ctxProxy; }
}

const registry = new Map();
const getById = (id) => {
  if (!registry.has(id)) registry.set(id, new FakeEl(id));
  return registry.get(id);
};
globalThis.document = {
  getElementById: getById,
  querySelectorAll() { return []; },
  createElement() { return new FakeEl('created'); },
};
globalThis.window = globalThis;
Object.defineProperty(globalThis, 'navigator', {
  value: { hardwareConcurrency: 10 }, configurable: true,
});
globalThis.ImageData = class ImageData {
  constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
globalThis.fetch = async (url) => {
  if (String(url).includes('/api/version-proof')) {
    return {
      ok: true,
      json: async () => ({
        proof: {
          pipelinePass: true, gates: { a: true },
          artifacts: Array.from({ length: 11 }),
          seal: { canonicalSha256: 'a'.repeat(64) },
        },
      }),
    };
  }
  throw new Error(`unexpected fetch ${url}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const el = (id) => globalThis.document.getElementById(id);

test('version-panel boots, gates signing, and drives parity/tamper controls', async () => {
  const errors = [];
  const onUncaught = (e) => errors.push(String(e.stack || e));
  const onRejection = (e) => errors.push(String(e.stack || e));
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jpw-version-panel-'));
  const checks = [];
  const check = (name, cond, detail = '') => checks.push({ name, ok: !!cond, detail });

  try {
    // ---- transform + load the REAL panel -----------------------------------
    let source = fs.readFileSync(path.join(REPO_ROOT, 'web/version-panel.js'), 'utf8');
    if (!source.includes("from '/core/version-selection.js'")) {
      throw new Error('browser core import specifier not found in web/version-panel.js');
    }
    const coreUrl = pathToFileURL(path.join(REPO_ROOT, 'src/core/version-selection.js')).href;
    source = source.replace("from '/core/version-selection.js'", `from '${coreUrl}'`);
    const built = path.join(tmpDir, 'panel.mjs');
    fs.writeFileSync(built, source);
    await import(pathToFileURL(built).href);
    await sleep(50);

    const VP = globalThis.__JPW_VERSION__;
    check('window.__JPW_VERSION__ exposed',
      !!VP && VP.WORKFLOW_ID === 'fragment-mosaic-version-selection');

    // Boot renders the canonical frame and the gray/mask evidence.
    check('gray badge PASS', el('vs-gray-badge')?._text === '灰片复核 PASS', el('vs-gray-badge')?._text);
    check('doorplate gap rendered < 1%', /^0\.005/.test(el('vs-door-gap')?._text ?? ''), el('vs-door-gap')?._text);
    check('gray chart 6 rows', (el('vs-chart-tbody')?._html.match(/<tr>/g) || []).length === 6);
    check('mask probe shows ~98.9% drop',
      (el('vs-mask-body')?._html.includes('−98.92%') || el('vs-mask-body')?._html.includes('-98.92%')));
    check('plate version conform badge',
      el('vs-plate-strokes-conform')?._text === '双样片标定全过', el('vs-plate-strokes-conform')?._text);
    check('lamp version non-conform badge',
      el('vs-lamp-detail-conform')?._text.includes('未过：TS-PLATE-01'), el('vs-lamp-detail-conform')?._text);
    check('seek latency readout',
      /本次 seek [\d.]+ms · 滚动 P95/.test(el('vs-seek-lat')?._text ?? ''), el('vs-seek-lat')?._text);
    check('plate band list has 2 bands', (el('vs-plate-strokes-bands')?._html.match(/vs-band /g) || []).length >= 2);
    check('plate stroke strip has 8 strokes', (el('vs-plate-strokes-strokes')?._html.match(/vs-stroke /g) || []).length === 8);
    check('plate sign button enabled', el('vs-sign-plate-strokes').disabled === false,
      `disabled=${el('vs-sign-plate-strokes').disabled}`);
    check('lamp sign button disabled by gate', el('vs-sign-lamp-detail').disabled === true,
      `disabled=${el('vs-sign-lamp-detail').disabled}`);
    check('server proof badge updated', /PROOF PASS/.test(el('vs-server-badge')?._text ?? ''),
      el('vs-server-badge')?._text);

    // Slider drag to sign-off point f=1224 (51s), then chip back to canonical 1008.
    await el('vs-frame').dispatch('input', { target: { value: '1224' } });
    await sleep(30);
    check('slider seek updates readout to f=1224',
      el('vs-frame-readout')?._text.includes('f=1224') && el('vs-frame-readout')?._text.includes('签样点'),
      el('vs-frame-readout')?._text);

    await el('vs-point-chips').dispatch('click', {
      target: { closest: (sel) => (sel === '.vs-point-chip' ? { dataset: { frame: '1008' } } : null) },
    });
    check('chip click returns to f=1008', el('vs-frame-readout')?._text.includes('f=1008'),
      el('vs-frame-readout')?._text);

    // Sign the compliant plate set.
    VP.sign('plate-strokes');
    const signHtml = el('vs-sign-result')?._html ?? '';
    check('plate sign result shows sign-off id', signHtml.includes('SIGNOFF-plate-strokes-f1008'),
      signHtml.slice(0, 120));
    check('sign result claims cell-exact parity', signHtml.includes('一格不差、逐格同版'));
    check('sign result lists 5184 cells', signHtml.includes('5184 格'));

    // Cross-version negative control via the delegated action listener.
    await el('vs-sign-result').dispatch('click', {
      target: { closest: (sel) => (sel === '[data-vs-action]' ? { dataset: { vsAction: 'cross' } } : null) },
    });
    const crossOut = el('vs-control-output')?._html ?? '';
    check('cross control enumerates 5184 mismatches', crossOut.includes('5184/5184'), crossOut.slice(0, 200));

    // Single-cell tamper control (index 2024 = c8-r21).
    await el('vs-sign-result').dispatch('click', {
      target: { closest: (sel) => (sel === '[data-vs-action]' ? { dataset: { vsAction: 'tamper' } } : null) },
    });
    const tamperOut = el('vs-control-output')?._html ?? '';
    check('tamper control reports exactly 1 mismatch',
      tamperOut.includes('差异格数 = 1') && tamperOut.includes('c'), tamperOut.slice(0, 200));
    check('tamper output names index 2024', tamperOut.includes('index=2024'));

    // Lamp signing is refused by the calibration gate (the inverted-polarity regression).
    VP.sign('lamp-detail');
    check('lamp sign refused with calibration message',
      (el('vs-sign-result')?._html ?? '').includes('未通过实物透射样片标定范围'),
      el('vs-sign-result')?._html?.slice(0, 160));

    // Enable force -> lamp signs and is recorded as out-of-band.
    await el('vs-force').dispatch('change', { target: { checked: true } });
    check('force checkbox re-enables lamp button', el('vs-sign-lamp-detail').disabled === false,
      `disabled=${el('vs-sign-lamp-detail').disabled}`);
    VP.sign('lamp-detail');
    const forcedHtml = el('vs-sign-result')?._html ?? '';
    check('forced lamp sign recorded as out-of-band',
      forcedHtml.includes('SIGNOFF-lamp-detail-f1008') && forcedHtml.includes('带外（强制签发）'));

    // Exposed pipeline/summary handles work against the real core.
    const report = VP.runPipeline({ skipBenchmark: true });
    check('exposed runPipeline passes',
      report.pass === true && report.selection.signedVersionId === 'plate-strokes');
    const summary = VP.summary(report);
    check('exposed summary lean',
      summary.pass === true && summary.signOff.cellCount === 5184);

    // Let the auto 101-point browser benchmark (scheduled at boot + 400 ms) finish.
    await sleep(1600);
    const benchHtml = el('vs-bench-body')?._html ?? '';
    check('auto benchmark rendered PASS', benchHtml.includes('P95 达标 PASS'), benchHtml.slice(0, 200));
    check('benchmark renders 101 seek bars', (benchHtml.match(/vs-seek-bar/g) || []).length === 101);
    check('benchmark shows P95 value',
      /P95[\s\S]{0,40}\d+\.\d+ ms/.test(benchHtml) || /<b>[\d.]+ ms<\/b>/.test(benchHtml));

    check('no harness/runtime errors', errors.length === 0, errors.join(' | ').slice(0, 500));

    const failed = checks.filter((c) => !c.ok);
    console.log(`[version-panel-test] ${checks.length - failed.length}/${checks.length} panel interaction checks passed`);
    assert.deepEqual(failed.map((c) => `${c.name}${c.detail ? ` — ${c.detail}` : ''}`), [],
      `panel interaction failures:\n${failed.map((c) => `  - ${c.name}${c.detail ? ` — ${c.detail}` : ''}`).join('\n')}`);
    assert.deepEqual(errors, [], `runtime errors:\n${errors.join('\n')}`);
  } finally {
    process.removeListener('uncaughtException', onUncaught);
    process.removeListener('unhandledRejection', onRejection);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
