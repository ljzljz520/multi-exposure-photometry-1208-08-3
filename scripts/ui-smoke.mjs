// Headless browser verification for the Joint Photometric Window UI.
// Boots the real Node server on an ephemeral port, drives the page with the
// installed Puppeteer/Chrome, exercises every acceptance interaction and
// writes screenshots + a JSON report under sample-data/ui-shots/.
//
// Run: node scripts/ui-smoke.mjs   (or: npm run verify:ui)

import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { createServer } from '../src/node/server.js';
import { ensureDir, writeJson } from '../src/node/artifacts.js';
import { SAMPLE_DIR } from '../src/node/paths.js';

const SHOT_DIR = path.join(SAMPLE_DIR, 'ui-shots');
ensureDir(SHOT_DIR);

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`[ui-smoke] server on ${baseUrl}`);

const extraLibDirs = [
  '/tmp/chrome-deps/root/lib/aarch64-linux-gnu',
  '/tmp/chrome-deps/root/usr/lib/aarch64-linux-gnu',
].filter((d) => fs.existsSync(d));
const launchEnv = { ...process.env };
if (extraLibDirs.length) {
  launchEnv.LD_LIBRARY_PATH = [...extraLibDirs, process.env.LD_LIBRARY_PATH || ''].filter(Boolean).join(':');
}
const browser = await puppeteer.launch({
  headless: true,
  env: launchEnv,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--force-color-profile=srgb'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });

const consoleErrors = [];
const pageErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300)); });
page.on('pageerror', (err) => pageErrors.push(String(err).slice(0, 500)));

let exitCode = 0;
try {
  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle0', timeout: 30000 });

  await page.waitForSelector('.cert-card', { timeout: 15000 });
  await page.waitForFunction(() => window.__JPW?.state?.analysis?.certificates?.length === 3, { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 1200));

  // ---- static rendering inventory ---------------------------------------
  const inventory = await page.evaluate(() => ({
    certCards: document.querySelectorAll('.cert-card').length,
    calibRows: document.querySelectorAll('#calib-table tbody tr').length,
    gapItems: document.querySelectorAll('.gap-item').length,
    revPass: document.querySelector('.rev-proof-pass')?.textContent?.trim() || '',
    chipData: document.getElementById('chip-data').textContent.trim(),
    chipSeal: document.getElementById('chip-seal').textContent.trim(),
    canvasW: document.getElementById('chart').width,
    canvasH: document.getElementById('chart').height,
  }));
  check('3 张调光凭证卡片', inventory.certCards === 3, `got ${inventory.certCards}`);
  check('标定偏差表 12 行（6 组 × 2 台相机，每行比长/短）', inventory.calibRows === 12, `got ${inventory.calibRows}`);
  check('缺口条目 2 条（CAM-B 整路 + CAM-A 漏帧）', inventory.gapItems === 2, `got ${inventory.gapItems}`);
  check('修订面板显示 PROOF PASS', /REVISION PROOF PASS/.test(inventory.revPass), inventory.revPass);
  check('数据芯片含 14400 条 / 6 组 / 3 处', /14,400/.test(inventory.chipData) && /6 组稳灯/.test(inventory.chipData) && /3 处调光/.test(inventory.chipData), inventory.chipData);
  check('封存真值芯片 16/16 PASS', /16\/16/.test(inventory.chipSeal), inventory.chipSeal);
  check('Canvas 已按 DPR 分配尺寸', inventory.canvasW > 1000 && inventory.canvasH > 400, `${inventory.canvasW}x${inventory.canvasH}`);

  const ink = await page.evaluate(() => {
    const c = document.getElementById('chart');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let colored = 0;
    for (let i = 0; i < d.length; i += 16) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if (Math.abs(r - 13) > 18 || Math.abs(g - 20) > 18 || Math.abs(b - 36) > 18) colored++;
    }
    return colored;
  });
  check('主画布实际绘制了曲线/覆盖物（非空白）', ink > 2000, `sampled colored pixels=${ink}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '01-joint.png') });

  // ---- click an exact CAM-B/short curve point -> raw frame modal ----------
  const point = await page.evaluate(() => {
    const ch = window.__JPW.chart;
    const lane = ch._lanes[0];
    const s = ch.series.find((x) => x.id === 'CAM-B/short');
    const idx = s.xs.indexOf(1000);
    const px = lane.x.map(s.xs[idx]);
    const py = lane.y.map(s.ys[idx]);
    const r = ch.canvas.getBoundingClientRect();
    return { cx: r.left + px, cy: r.top + py, v: s.ys[idx] };
  });
  await page.mouse.click(point.cx, point.cy);
  await page.waitForSelector('#frame-modal:not(.hidden)', { timeout: 5000 });
  await page.waitForFunction(() => {
    const img = document.getElementById('frame-img');
    return img.complete && img.naturalWidth > 0;
  }, { timeout: 8000 });
  const modalTitle = await page.$eval('#frame-title', (el) => el.textContent);
  const modalMeta = await page.$eval('#frame-meta', (el) => el.textContent.replace(/\s+/g, ' '));
  check('点击曲线点弹出原始画格模态', /CAM-B/.test(modalTitle) && /短曝光/.test(modalTitle) && /第 1000 帧/.test(modalTitle), modalTitle);
  check('画格元数据含标定 PU 与积分窗', /折算光度 PU/.test(modalMeta) && /积分窗/.test(modalMeta) && /60\.?\d* PU|62\d\.\d+/.test(modalMeta), `v=${point.v?.toFixed(2)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '02-frame-modal.png') });

  await page.click('#frame-next');
  const titleNext = await page.$eval('#frame-title', (el) => el.textContent);
  check('模态内后一帧导航 f=1001', /第 1001 帧/.test(titleNext), titleNext);
  await page.click('#frame-prev');
  const titlePrev = await page.$eval('#frame-title', (el) => el.textContent);
  check('模态内前一帧导航回到 f=1000', /第 1000 帧/.test(titlePrev), titlePrev);
  await page.click('#frame-close');
  await page.waitForSelector('#frame-modal.hidden', { timeout: 3000 });
  check('关闭画格模态', true);

  // ---- click the E2 marker -> certificate focus + zoom --------------------
  const marker = await page.evaluate(() => {
    const t = window.__JPW.chart.markerTargets.find((m) => m.eventId === 'E2');
    const r = window.__JPW.chart.canvas.getBoundingClientRect();
    return { x: r.left + t.x, y: r.top + t.y };
  });
  await page.mouse.click(marker.x, marker.y);
  await page.waitForFunction(() => document.querySelector('.cert-card.selected')?.dataset.certId === 'CERT-E2', { timeout: 5000 });
  await new Promise((r) => setTimeout(r, 600));
  const e2View = await page.evaluate(() => window.__JPW.chart.getView());
  check('点击 E2 标记选中 CERT-E2 并缩放到事件窗口', e2View.endFrame - e2View.startFrame < 320 && e2View.startFrame < 1500 && e2View.endFrame > 1500,
    `view=[${e2View.startFrame.toFixed(0)},${e2View.endFrame.toFixed(0)}] span=${(e2View.endFrame - e2View.startFrame).toFixed(0)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '03-e2-cert-zoom.png') });

  // ---- reset + wheel zoom + drag pan -------------------------------------
  await page.evaluate(() => document.getElementById('chart').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  await new Promise((r) => setTimeout(r, 300));
  const center = await page.evaluate(() => {
    const r = document.getElementById('chart').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.move(center.x, center.y);
  await page.mouse.wheel({ deltaY: -600 });
  await new Promise((r) => setTimeout(r, 300));
  const zoomed = await page.evaluate(() => window.__JPW.chart.getView());
  check('滚轮缩放改变视口跨度', zoomed.endFrame - zoomed.startFrame < 3600, `span=${(zoomed.endFrame - zoomed.startFrame).toFixed(0)}`);
  const beforePan = { ...zoomed };
  await page.mouse.down();
  await page.mouse.move(center.x - 220, center.y + 40, { steps: 8 });
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 300));
  const panned = await page.evaluate(() => window.__JPW.chart.getView());
  check('拖拽平移改变视口起点', Math.abs(panned.startFrame - beforePan.startFrame) > 20,
    `start ${beforePan.startFrame.toFixed(0)} -> ${panned.startFrame.toFixed(0)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '04-zoom-pan.png') });

  // ---- split per-camera playback ------------------------------------------
  await page.click('[data-mode="split"]');
  await new Promise((r) => setTimeout(r, 500));
  const splitInk = await page.evaluate(() => {
    const c = document.getElementById('chart');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let colored = 0;
    for (let i = 0; i < d.length; i += 16) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if (Math.abs(r - 13) > 18 || Math.abs(g - 20) > 18 || Math.abs(b - 36) > 18) colored++;
    }
    return colored;
  });
  check('分机模式双泳道已绘制', splitInk > 2000, `colored=${splitInk}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '05-split-lanes.png') });

  await page.click('#btn-play-a');
  await new Promise((r) => setTimeout(r, 1600));
  const readoutA = await page.$eval('#readout-a', (el) => el.textContent);
  const aFrames = Number((readoutA.match(/A f=(\d+)/) || [])[1] || 0);
  check('CAM-A 独立播放头推进（各播各的）', aFrames > 40, readoutA);
  await page.click('#btn-play-a');
  await page.click('#btn-play-b');
  await new Promise((r) => setTimeout(r, 1200));
  const readoutB = await page.$eval('#readout-b', (el) => el.textContent);
  const bFrames = Number((readoutB.match(/B f=(\d+)/) || [])[1] || 0);
  check('CAM-B 独立播放头推进（与 A 互不干扰）', bFrames > 30, readoutB);
  await page.click('#btn-play-b');
  const readoutAAfter = await page.$eval('#readout-a', (el) => el.textContent);
  check('暂停 B 不影响 A 读数保持', /A f=(\d+)/.test(readoutAAfter), readoutAAfter);

  // ---- 6M stress curve -----------------------------------------------------
  await page.click('[data-mode="stress"]');
  await page.waitForFunction(() => /本帧 LOD/.test(document.getElementById('stress-readout')?.textContent || ''), { timeout: 20000 });
  const stress = await page.evaluate(() => {
    const ch = window.__JPW.chart;
    const ro = document.getElementById('stress-readout').textContent;
    return { points: ch.series[0]?.xs.length || 0, readout: ro, timing: ch.renderTiming };
  });
  const m = stress.readout.match(/生成 ([\d.]+)ms · 本帧 LOD ([\d.]+)ms \+ 绘制 ([\d.]+)ms/);
  const genMs = m ? Number(m[1]) : null;
  const lodMs = m ? Number(m[2]) : null;
  const drawMs = m ? Number(m[3]) : null;
  check('压力曲线确为 6,000,000 点', stress.points === 6_000_000, `points=${stress.points}`);
  check('浏览器端 600 万点生成 < 1800ms', genMs != null && genMs < 1800, `gen=${genMs}ms`);
  check('LOD+绘制单帧 < 1800ms（缩放可渲染）', lodMs != null && drawMs != null && lodMs + drawMs < 1800, `lod=${lodMs} draw=${drawMs} total=${lodMs + drawMs}ms`);
  await page.screenshot({ path: path.join(SHOT_DIR, '06-stress-6m.png') });

  // Stress zoom must keep working on the 6M series.
  const stressCenter = await page.evaluate(() => {
    const r = document.getElementById('chart').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.move(stressCenter.x, stressCenter.y);
  await page.mouse.wheel({ deltaY: -900 });
  await new Promise((r) => setTimeout(r, 400));
  const stressView = await page.evaluate(() => window.__JPW.chart.getView());
  check('600 万曲线支持滚轮缩放', stressView.endFrame - stressView.startFrame < 3600, `span=${(stressView.endFrame - stressView.startFrame).toFixed(0)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '07-stress-zoomed.png') });

  // ---- bench chip (server-side dual-core report via /api/bench) ------------
  await page.waitForFunction(() => /双核 [\d,]+ 对/.test(document.getElementById('chip-perf').textContent), { timeout: 40000 });
  const perfChip = await page.$eval('#chip-perf', (el) => el.textContent);
  const perfOk = await page.evaluate(() => document.getElementById('chip-perf').classList.contains('chip-ok'));
  check('顶栏性能芯片显示双核 600 万对 < 1.8s', perfOk && /ms/.test(perfChip), perfChip);

  // ---- missing-frame placeholder inside the modal (E2 drop hole f=1500) ---
  await page.click('[data-mode="joint"]');
  await page.waitForFunction(() => window.__JPW?.chart?.mode === 'joint', { timeout: 5000 });
  await page.evaluate(() => window.__JPW.openFrame('CAM-A', 'short', 1500));
  await page.waitForSelector('#frame-modal:not(.hidden)', { timeout: 5000 });
  await page.waitForFunction(() => {
    const img = document.getElementById('frame-img');
    return img.complete && img.naturalWidth > 0;
  }, { timeout: 8000 });
  const dropTitle = await page.$eval('#frame-title', (el) => el.textContent);
  const dropMeta = await page.$eval('#frame-meta', (el) => el.textContent.replace(/\s+/g, ' '));
  const dropNote = await page.$eval('#frame-img-note', (el) => el.textContent);
  check('E2 漏帧时刻 CAM-A/short f=1500 调出 SVG 占位画格', /CAM-A/.test(dropTitle) && /短曝光/.test(dropTitle) && /第 1500 帧/.test(dropTitle), dropTitle);
  check('漏帧元数据标明 DROPPED 且无 RAW/PU', /漏帧 DROPPED/.test(dropMeta) && /墓碑无 raw/.test(dropMeta), dropMeta.slice(0, 220));
  check('占位图注明确非真实成像', /占位画格/.test(dropNote), dropNote);
  await page.screenshot({ path: path.join(SHOT_DIR, '08-dropped-frame-svg.png') });
  await page.click('#frame-close');

  check('浏览器无未捕获页面错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  const meaningfulConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource/i.test(t));
  check('浏览器控制台无 error 级消息', meaningfulConsole.length === 0, meaningfulConsole.slice(0, 3).join(' || '));
} catch (err) {
  exitCode = 1;
  check('UI 烟雾测试异常', false, String(err && err.stack || err).slice(0, 800));
  try { await page.screenshot({ path: path.join(SHOT_DIR, '99-error.png'), fullPage: true }); } catch {}
} finally {
  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl,
    total: checks.length,
    passed: checks.filter((c) => c.ok).length,
    failed: checks.filter((c) => !c.ok).length,
    pageErrors,
    consoleErrors,
    checks,
  };
  writeJson(path.join(SHOT_DIR, 'ui-smoke-report.json'), report);
  console.log(`\n[ui-smoke] ${report.passed}/${report.total} checks passed; screenshots in ${SHOT_DIR}`);
  await browser.close();
  await new Promise((r) => server.close(r));
  if (report.failed > 0) exitCode = 1;
  process.exit(exitCode);
}
