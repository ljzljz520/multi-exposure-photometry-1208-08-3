// 残片拼接选版流程 — browser panel for the Joint Photometric Window.
//
// The panel is a thin view over the SAME isomorphic core the Node tests and
// HTTP API use (/core/version-selection.js): deterministic scene, exposure
// round-trip check, two tone grades, physical-sample bands, cell manifests and
// parity.  Everything below runs locally in the page; the only network call is
// an optional check of the server-sealed artifact proof.

import {
  WORKFLOW_ID, WORKFLOW_LABEL,
  TRIAL_FRAME_COUNT, TRIAL_FPS,
  PREVIEW_WIDTH, PREVIEW_HEIGHT, GRID_COLS, GRID_ROWS,
  SIGN_OFF_FRAME, SIGN_OFF_TIME_SEC, SIGN_OFF_POINTS_SEC, SIGN_OFF_POINTS,
  VERSION_LAMP, VERSION_PLATE, VERSION_IDS, VERSION_META,
  EXPOSURE_ROUNDTRIP_TOLERANCE_PCT, MASKED_CELL_MIN_CLEAR_DROP_PCT,
  PREVIEW_P95_BUDGET_MS, QUAD_CORE_BUDGET,
  PHYSICAL_SAMPLES, GEOMETRY, STROKE_DEFS, TOTAL_STROKES,
  buildFragmentGrid, runGrayChartExposureCheck, evaluateFinalWindow,
  issueSignOff, buildDeliveryMaster, verifyDeliveryParity,
  verifyDeliveryAgainstScene, buildVersionCells,
  seekDualPreview, runPreviewLatencyBenchmark, percentileNearestRank,
  runVersionSelectionPipeline, summarizePipeline,
} from '/core/version-selection.js';

const root = document.getElementById('vs-root');
if (!root) {
  // The panel markup is absent (e.g. a stripped page); nothing to mount.
  throw new Error('version-panel mount point #vs-root missing');
}

const $ = (id) => document.getElementById(id);
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const state = {
  frame: SIGN_OFF_FRAME,
  overlay: true,
  force: false,
  gray: null,
  windowReport: null,
  lastSeek: null,
  seekLatencies: [],
  raf: 0,
  pendingFrame: SIGN_OFF_FRAME,
  sign: null,
  bench: null,
};

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

function pointChipsHtml() {
  return SIGN_OFF_POINTS.map((f, i) => `
    <button type="button" class="vs-point-chip" data-frame="${f}"
      title="签样点 ${SIGN_OFF_POINTS_SEC[i]}s · f=${f}">${SIGN_OFF_POINTS_SEC[i]}s</button>`).join('');
}

function shellHtml() {
  return `
  <div class="vs-step">
    <div class="vs-step-head">
      <span class="vs-step-no">1</span>
      <div class="vs-step-title">签样前 · 已知透射率灰片曝光复核</div>
      <span class="vs-verdict" id="vs-gray-badge">计算中…</span>
    </div>
    <div class="vs-gray-grid">
      <div class="vs-gray-door">
        <div class="vs-gray-label">暗部门牌 · 同一残片曝光翻倍后折算回原刻度</div>
        <div class="vs-gap-line"><span class="vs-gap-value" id="vs-door-gap">—</span><span class="vs-gap-limit">限值 &lt; ${EXPOSURE_ROUNDTRIP_TOLERANCE_PCT}%</span></div>
        <div class="vs-meter"><i id="vs-door-meter" style="width:0%"></i></div>
        <div class="vs-gray-detail" id="vs-door-detail"></div>
      </div>
      <div class="vs-gray-chart">
        <div class="vs-gray-label">六块已知透射率灰片（1x 实测 vs 2x 折算）</div>
        <div class="table-scroll vs-table-scroll">
          <table class="data-table vs-table">
            <thead><tr><th>灰片</th><th>透射率 τ</th><th>1x 读数</th><th>往返差距</th><th></th></tr></thead>
            <tbody id="vs-chart-tbody"></tbody>
          </table>
        </div>
      </div>
      <div class="vs-gray-mask">
        <div class="vs-gray-label">负对照 · 样片上真遮掉一笔（${STROKE_DEFS.find((s) => s.id === 'DP-S5').label}）</div>
        <div id="vs-mask-body" class="vs-mask-body"></div>
      </div>
    </div>
    <div class="vs-note">灰片校验固定在签样时刻 f=${SIGN_OFF_FRAME}（${SIGN_OFF_TIME_SEC}s）执行；下方时间条可把定版窗口拖到任意签样点复看实时指标。</div>
  </div>

  <div class="vs-step">
    <div class="vs-step-head">
      <span class="vs-step-no">2</span>
      <div class="vs-step-title">定版窗口 · 停在同一个胶片时刻，双方案同时复看，对照两张实物透射样片</div>
    </div>
    <div class="vs-seekbar">
      <span class="vs-seek-label">胶片时刻</span>
      <input type="range" id="vs-frame" min="0" max="${TRIAL_FRAME_COUNT - 1}" value="${SIGN_OFF_FRAME}" step="1"
        aria-label="定版窗口胶片帧">
      <span class="play-readout" id="vs-frame-readout">f=${SIGN_OFF_FRAME} · ${SIGN_OFF_TIME_SEC.toFixed(1)}s</span>
      <div class="vs-points" id="vs-point-chips">${pointChipsHtml()}</div>
      <label class="tg"><input type="checkbox" id="vs-overlay" checked><span>区域/笔画标注</span></label>
      <label class="tg" title="跳过实物样片标定门，仅用于演示拒绝/强制签发"><input type="checkbox" id="vs-force"><span>允许强制签发</span></label>
      <button type="button" class="ghost-btn" id="vs-bench-btn">跑 101 点 P95 自检</button>
      <span class="vs-latency" id="vs-seek-lat">seek — ms</span>
    </div>
    <div class="vs-dual">
      ${VERSION_IDS.map((id) => figureHtml(id)).join('')}
    </div>
    <div class="vs-bench-card" id="vs-bench-body"><div class="muted">浏览器内同构核心 101 点拖动基准将在面板装载后自动运行…</div></div>
  </div>

  <div class="vs-step">
    <div class="vs-step-head">
      <span class="vs-step-no">3</span>
      <div class="vs-step-title">签发 / 领片 · 只定其中一套，成片必须一格不差、逐格同版</div>
    </div>
    <div id="vs-sign-result" class="vs-sign-result">
      <div class="muted">在上方选定版本后点击「签发此版」。标定门会拒绝未同时落入两张实物样片范围的版本；签发后可核对领片成片、换版负对照与单格篡改检出。</div>
    </div>
  </div>`;
}

function figureHtml(versionId) {
  const meta = VERSION_META[versionId];
  return `
  <figure class="vs-figure" data-version="${versionId}" style="--vs-accent:${meta.accent}">
    <figcaption class="vs-fig-head">
      <span class="vs-version-dot" style="background:${meta.accent}"></span>
      <div class="vs-fig-title">
        <b>${escapeHtml(meta.label)}</b>
        <span class="vs-version-id">${versionId}</span>
      </div>
      <span class="vs-verdict" id="vs-${versionId}-conform">评估中…</span>
    </figcaption>
    <div class="vs-canvas-wrap">
      <canvas id="vs-canvas-${versionId}" width="${PREVIEW_WIDTH}" height="${PREVIEW_HEIGHT}"
        aria-label="${escapeHtml(meta.label)} 半分辨率预览"></canvas>
    </div>
    <div class="vs-purpose">${escapeHtml(meta.purpose)}</div>
    <div class="vs-band-list" id="vs-${versionId}-bands"></div>
    <div class="vs-stroke-strip" id="vs-${versionId}-strokes"></div>
    <button type="button" class="vs-sign-btn" id="vs-sign-${versionId}" data-sign="${versionId}"
      style="--vs-accent:${meta.accent}">签发「${escapeHtml(meta.shortLabel)}」这套</button>
  </figure>`;
}

root.innerHTML = shellHtml();

// ---------------------------------------------------------------------------
// Step 1: gray chart + mask negative control (canonical sign-off moment)
// ---------------------------------------------------------------------------

function renderGray() {
  const g = runGrayChartExposureCheck({ frame: SIGN_OFF_FRAME });
  state.gray = g;

  const badge = $('vs-gray-badge');
  badge.className = `vs-verdict ${g.pass ? 'ok' : 'bad'}`;
  badge.textContent = g.pass ? '灰片复核 PASS' : '灰片复核 FAIL';

  const d = g.doorplate;
  $('vs-door-gap').textContent = `${d.gapPct.toFixed(4)}%`;
  $('vs-door-gap').className = `vs-gap-value ${d.pass ? 'ok' : 'bad'}`;
  $('vs-door-meter').style.width = `${Math.min(100, (d.gapPct / EXPOSURE_ROUNDTRIP_TOLERANCE_PCT) * 100).toFixed(2)}%`;
  $('vs-door-meter').parentElement.className = `vs-meter ${d.pass ? 'ok' : 'bad'}`;
  $('vs-door-detail').innerHTML =
    `1x 门牌区域均值 <b>${d.brightnessAt1x}</b> · 2x 曝光折算回原刻度 <b>${d.brightnessAt2xScaled}</b>
     · 区域 ${d.cellCount} 格 · 单格最大往返差距 ${d.maxSingleCellGapPct}%`;

  $('vs-chart-tbody').innerHTML = g.grayChart.patches.map((p) => `
    <tr>
      <td class="gid">${escapeHtml(p.id)}</td>
      <td>${p.transmittance.toFixed(2)}</td>
      <td class="mono">${p.valueAt1x.toFixed(5)}</td>
      <td class="mono ${p.gapPass ? 'dev-pass' : 'dev-fail'}">${p.roundTripGapPct.toFixed(4)}%</td>
      <td>${p.gapPass ? '<span class="vs-ico ok">✓</span>' : '<span class="vs-ico bad">✕</span>'}</td>
    </tr>`).join('');

  const m = g.maskedStrokeProbe;
  const cell = m.clearestCell;
  $('vs-mask-body').innerHTML = `
    <div class="vs-mask-verdict ${m.detected ? 'ok' : 'bad'}">
      ${m.detected ? '负对照检出：被遮格明明白白掉下去' : '负对照未达掉落阈值'}
      <span class="vs-threshold">阈值 ≥ ${m.thresholdClearDropPct}%</span>
    </div>
    <div class="vs-mask-row">
      <span>最清晰掉格格点</span><b class="mono">${escapeHtml(cell.cellId)}（第 ${cell.index} 格）</b>
    </div>
    <div class="vs-mask-row">
      <span>该格实测值</span><b class="mono">${cell.before} → ${cell.after}</b>
      <span class="vs-drop bad-text">−${cell.dropPct.toFixed(2)}%</span>
    </div>
    <div class="vs-mask-row">
      <span>${escapeHtml(m.maskedStrokeLabel)} 整笔均值</span>
      <b class="mono">${m.strokeMeanBefore} → ${m.strokeMeanAfterMask}</b>
      <span class="vs-drop bad-text">−${m.strokeMeanDropPct}%</span>
    </div>
    <div class="vs-mask-note">遮片透射率 ${m.maskTransmittance}；一致性复核不得把真实内容丢失当成曝光偏差抹平。</div>`;
}

// ---------------------------------------------------------------------------
// Step 2: dual preview canvases + live metrics
// ---------------------------------------------------------------------------

function paintCanvas(versionId, rgba) {
  const canvas = $(`vs-canvas-${versionId}`);
  const ctx = canvas.getContext('2d');
  ctx.putImageData(new ImageData(rgba, PREVIEW_WIDTH, PREVIEW_HEIGHT), 0, 0);
  if (!state.overlay) return;
  drawAnnotations(ctx, versionId);
}

function pxRect(r) {
  return [r.x0 * 10, r.y0 * 10, (r.x1 - r.x0) * 10, (r.y1 - r.y0) * 10];
}

function drawAnnotations(ctx, versionId) {
  const accent = VERSION_META[versionId].accent;
  const lw = 2;
  ctx.save();
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'bottom';

  // Lamp bezel / panel / core ROIs.
  const [bx, by, bw, bh] = pxRect(GEOMETRY.lampBezel);
  ctx.strokeStyle = 'rgba(143,162,200,0.55)';
  ctx.lineWidth = 1;
  ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);

  const [cx, cy, cw, ch] = pxRect(GEOMETRY.lampCore);
  ctx.strokeStyle = accent;
  ctx.lineWidth = lw;
  ctx.strokeRect(cx + 1, cy + 1, cw - 2, ch - 2);
  label(ctx, `灯芯标定 ROI ${GEOMETRY.lampCore.x1 - GEOMETRY.lampCore.x0}×${GEOMETRY.lampCore.y1 - GEOMETRY.lampCore.y0}`,
    cx, cy - 4, accent);

  // Doorplate ROI + the eight stroke segments.
  const [px0, py0, pw, ph] = pxRect(GEOMETRY.doorplate);
  ctx.strokeStyle = versionId === VERSION_PLATE ? 'rgba(110,161,255,0.9)' : 'rgba(230,237,255,0.5)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(px0 + 1, py0 + 1, pw - 2, ph - 2);
  ctx.setLineDash([]);

  for (const s of STROKE_DEFS) {
    const [sx, sy, sw, sh] = pxRect(s.rect);
    const plate = versionId === VERSION_PLATE;
    ctx.fillStyle = plate ? 'rgba(110,161,255,0.28)' : 'rgba(255,255,255,0.10)';
    ctx.fillRect(sx, sy, sw, sh);
    ctx.strokeStyle = plate ? 'rgba(160,196,255,0.95)' : 'rgba(230,237,255,0.6)';
    ctx.lineWidth = 1;
    ctx.strokeRect(sx + 0.5, sy + 0.5, sw - 1, sh - 1);
    label(ctx, s.id.replace('DP-', ''), sx + 2, sy - 2, plate ? '#cfe0ff' : 'rgba(230,237,255,0.75)');
  }
  ctx.restore();
}

function label(ctx, text, x, y, color) {
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(4,8,18,0.85)';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

function bandListHtml(evaluation) {
  return evaluation.sampleChecks.map((c) => `
    <span class="vs-band ${c.withinRange ? 'ok' : 'bad'}"
      title="${escapeHtml(c.label)}（${escapeHtml(c.refLabel)}）">
      <span class="vs-band-id">${escapeHtml(c.sampleId)}</span>
      <b>${c.value}</b>${c.unit === 'cells@96x54' ? ' 格' : ' 笔'}
      <span class="vs-band-range">标定 [${c.range[0]}, ${c.range[1]}]</span>
      <span>${c.withinRange ? '✓' : '✕'}</span>
    </span>`).join('');
}

function strokeStripHtml(evaluation) {
  return evaluation.metrics.strokes.map((s) => `
    <span class="vs-stroke ${s.recognizable ? 'ok' : 'no'}"
      title="${escapeHtml(s.label)}｜均值Q ${s.strokeMeanQ}｜ΔQ ${s.deltaQ}（阈值 18）｜Weber ${s.weberContrast}（阈值 0.6）">
      <b>${s.strokeId.replace('DP-', '')}</b>${s.recognizable ? '可辨' : '不可辨'}
      <i>Δ${s.deltaQ}·W${s.weberContrast}</i>
    </span>`).join('');
}

function renderMetrics(frame) {
  const win = evaluateFinalWindow({ frame });
  state.windowReport = win;
  for (const id of VERSION_IDS) {
    const ev = win.versions.find((v) => v.versionId === id);
    const badge = $(`vs-${id}-conform`);
    badge.className = `vs-verdict ${ev.conforms ? 'ok' : 'bad'}`;
    badge.textContent = ev.conforms ? '双样片标定全过' : `未过：${ev.failedSampleIds.join(', ')}`;
    $(`vs-${id}-bands`).innerHTML = bandListHtml(ev);
    $(`vs-${id}-strokes`).innerHTML = strokeStripHtml(ev);
    const btn = $(`vs-sign-${id}`);
    btn.disabled = !ev.conforms && !state.force;
    btn.title = ev.conforms
      ? `按当前 f=${frame} 的标定结果签发 ${ev.label}`
      : state.force
        ? '已勾选强制签发：跳过标定门（会在签样记录中保留不合规事实）'
        : `当前时刻 ${ev.label} 未通过实物样片标定（${ev.failedSampleIds.join(', ')}）；可勾选「允许强制签发」演示放行`;
    btn.classList.toggle('forced', state.force && !ev.conforms);
  }
}

function renderFrame(frame) {
  state.frame = frame;
  const seek = seekDualPreview(frame);
  state.lastSeek = seek;
  paintCanvas(VERSION_LAMP, seek.schemes[VERSION_LAMP].rgba);
  paintCanvas(VERSION_PLATE, seek.schemes[VERSION_PLATE].rgba);

  $('vs-frame-readout').textContent = `f=${frame} · ${(frame / TRIAL_FPS).toFixed(1)}s${SIGN_OFF_POINTS.includes(frame) ? ' · 签样点' : ''}`;
  document.querySelectorAll('.vs-point-chip').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.frame) === frame);
  });

  state.seekLatencies.push(seek.latencyMs);
  if (state.seekLatencies.length > 120) state.seekLatencies.shift();
  const sorted = [...state.seekLatencies].sort((a, b) => a - b);
  const rollP95 = percentileNearestRank(sorted, 95);
  const latEl = $('vs-seek-lat');
  const within = seek.latencyMs <= PREVIEW_P95_BUDGET_MS && rollP95 <= PREVIEW_P95_BUDGET_MS;
  latEl.className = `vs-latency ${within ? 'ok' : 'bad'}`;
  latEl.textContent = `本次 seek ${seek.latencyMs.toFixed(2)}ms · 滚动 P95 ${Number(rollP95).toFixed(2)}ms（n=${state.seekLatencies.length}）· 预算 ${PREVIEW_P95_BUDGET_MS}ms`;

  renderMetrics(frame);
}

function scheduleFrame(frame) {
  state.pendingFrame = frame;
  if (state.raf) return;
  state.raf = requestAnimationFrame(() => {
    state.raf = 0;
    renderFrame(state.pendingFrame);
  });
}

// ---------------------------------------------------------------------------
// Step 2b: 101-point browser benchmark
// ---------------------------------------------------------------------------

function renderBench(b) {
  state.bench = b;
  const L = b.latency;
  const hostCores = navigator.hardwareConcurrency ?? QUAD_CORE_BUDGET;
  $('vs-bench-body').innerHTML = `
    <div class="vs-bench-stats">
      <span class="vs-stat ${b.pass ? 'ok' : 'bad'}"><i>P95</i><b>${L.p95Ms} ms</b><em>预算 ${b.budgetP95Ms}ms</em></span>
      <span class="vs-stat"><i>P50</i><b>${L.p50Ms} ms</b></span>
      <span class="vs-stat"><i>P99</i><b>${L.p99Ms} ms</b></span>
      <span class="vs-stat"><i>最大</i><b>${L.maxMs} ms</b></span>
      <span class="vs-stat ${L.signOffPointP95Ms <= b.budgetP95Ms ? 'ok' : 'bad'}"><i>11 个签样点 P95</i><b>${L.signOffPointP95Ms} ms</b></span>
      <span class="vs-stat"><i>采样</i><b>${b.samples} 点 + ${b.warmup} 预热</b><em>双方案 ${b.preview.width}×${b.preview.height} · ${hostCores} 核</em></span>
      <span class="vs-verdict ${b.pass ? 'ok' : 'bad'}">${b.pass ? 'P95 达标 PASS' : 'P95 超限 FAIL'}</span>
    </div>
    <div class="vs-bench-seeks">${b.seeks.map((s) => `
      <span class="vs-seek-bar ${s.atSignOffPoint ? 'sign' : ''}" title="f=${s.frame} · ${s.tSec}s · ${s.latencyMs}ms${s.atSignOffPoint ? '（签样点）' : ''}"
        style="height:${Math.max(4, Math.min(100, (s.latencyMs / PREVIEW_P95_BUDGET_MS) * 100))}%"></span>`).join('')}</div>
    <div class="vs-bench-axis">每根柱 = 一次双方案 seek（含建格/双色调/双 RGBA 光栅化）；蓝色为 11 个标注签样点，柱高按 220ms 预算归一。</div>`;
}

async function runBenchmark() {
  const btn = $('vs-bench-btn');
  btn.disabled = true;
  btn.textContent = '基准运行中…';
  await new Promise((r) => setTimeout(r, 30));
  try {
    const b = runPreviewLatencyBenchmark({ sampleCount: 101 });
    renderBench(b);
  } catch (err) {
    $('vs-bench-body').innerHTML = `<div class="vs-verdict bad">基准失败：${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '重跑 101 点 P95 自检';
  }
}

// ---------------------------------------------------------------------------
// Step 3: sign-off + delivery parity + negative controls
// ---------------------------------------------------------------------------

function renderSignHint(html) {
  $('vs-sign-result').innerHTML = `<div class="muted">${html}</div>`;
}

function signVersion(versionId) {
  const frame = state.frame;
  const grid = buildFragmentGrid(frame);
  const win = evaluateFinalWindow({ grid });
  const gray = runGrayChartExposureCheck({ grid });
  const evaluation = win.versions.find((v) => v.versionId === versionId);

  let signOff;
  try {
    signOff = issueSignOff(grid, win, {
      versionId,
      grayCheck: gray,
      // Core semantics: enforceConformance === false explicitly relaxes the
      // physical-sample gate. The checkbox means "force / skip the gate", so
      // its value is inverted here.
      enforceConformance: !state.force,
      signedAt: new Date().toISOString(),
      signer: '修复师 · 浏览器定版窗口',
    });
  } catch (err) {
    $('vs-sign-result').innerHTML = `<div class="vs-sign-error">签发被拒绝：${escapeHtml(err.message)}</div>`;
    return;
  }

  const delivery = buildDeliveryMaster(grid, signOff);
  const parity = verifyDeliveryParity(delivery, signOff);
  const sceneParity = verifyDeliveryAgainstScene(delivery, frame);
  state.sign = { frame, grid, signOff, delivery, parity, sceneParity, gray, cross: null, tamper: null };
  renderSignResult();
}

function signCheckRow(ok, text) {
  return `<li><span class="vs-ico ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✕'}</span><span>${text}</span></li>`;
}

function renderSignResult() {
  const s = state.sign;
  if (!s) return;
  const { signOff, delivery, parity, sceneParity } = s;
  const otherId = VERSION_IDS.find((id) => id !== signOff.versionId);

  $('vs-sign-result').innerHTML = `
  <div class="vs-sign-grid">
    <div class="vs-sign-manifest">
      <div class="vs-sign-id">${escapeHtml(signOff.signOffId)}</div>
      <table class="data-table vs-sign-table">
        <tbody>
          <tr><td class="k">签发版本（唯一一套）</td><td><b style="color:${VERSION_META[signOff.versionId].accent}">${escapeHtml(signOff.versionLabel)}</b> <span class="mono">${signOff.versionId}</span></td></tr>
          <tr><td class="k">同一曝光时段</td><td class="mono">${escapeHtml(signOff.exposurePeriodId)} · shared=${signOff.sharedExposurePeriod}</td></tr>
          <tr><td class="k">胶片时刻</td><td class="mono">f=${signOff.frame} · ${signOff.tSec}s</td></tr>
          <tr><td class="k">签发人 / 时间</td><td>${escapeHtml(signOff.signer)} · <span class="mono">${escapeHtml(signOff.signedAt)}</span></td></tr>
          <tr><td class="k">签样前灰片复核</td><td class="${signOff.grayCheckPass ? 'dev-pass' : 'dev-fail'}">${signOff.grayCheckPass ? 'PASS（差距 &lt; 1%，遮格检出）' : 'FAIL'}</td></tr>
          <tr><td class="k">实物样片标定</td><td class="${signOff.calibrationConformance.conforms ? 'dev-pass' : 'dev-fail'}">${signOff.calibrationConformance.conforms ? '双带内 PASS' : '带外（强制签发）'}</td></tr>
          <tr><td class="k">逐格清单</td><td class="mono">${signOff.cellCount} 格 · FNV-1a 格指纹 · ${signOff.cellFingerprintAlgorithm}</td></tr>
        </tbody>
      </table>
      <div class="vs-sign-actions">
        <button type="button" class="ghost-btn" data-vs-action="cross">交付另一套「${escapeHtml(VERSION_META[otherId].shortLabel)}」试核对（负对照）</button>
        <button type="button" class="ghost-btn" data-vs-action="tamper">篡改第 2024 格后核对</button>
      </div>
    </div>
    <div class="vs-parity-panel">
      <div class="vs-parity-head ${parity.pass ? 'ok' : 'bad'}">
        ${parity.pass ? '领片成片 ↔ 签样：一格不差、逐格同版' : '领片成片与签样不一致'}
      </div>
      <ul class="vs-checks">
        ${signCheckRow(parity.pass && parity.mismatchCount === 0,
          `清单逐格核对：比较 ${parity.comparedCells}/${signOff.cellCount} 格，差异 ${parity.mismatchCount} 格`)}
        ${signCheckRow(sceneParity.pass && sceneParity.mismatchCount === 0,
          `脱离清单、由确定性残片场景重算 ${sceneParity.frame} 帧后核对：差异 ${sceneParity.mismatchCount} 格`)}
        ${signCheckRow(signOff.signedVersionIds.length === 1,
          `本次只签发一套：${signOff.signedVersionIds.map(escapeHtml).join('、')}`)}
      </ul>
      <div id="vs-control-output" class="vs-control-output">
        <div class="muted">点左侧按钮运行负对照 / 篡改演示；任何换版或改格都会在这里被逐格枚举出来。</div>
      </div>
    </div>
  </div>`;
}

function runCrossControl() {
  const s = state.sign;
  if (!s) return;
  const otherId = VERSION_IDS.find((id) => id !== s.signOff.versionId);
  const otherCells = buildVersionCells(s.grid, otherId);
  const cross = verifyDeliveryParity(
    { deliveryId: 'DELIVERY-CROSS-UI', signOffId: s.signOff.signOffId, versionId: otherId, cells: otherCells },
    s.signOff,
  );
  s.cross = { otherId, cross };
  const out = $('vs-control-output');
  if (!out) return;
  out.innerHTML = `
    <div class="vs-control-title ${cross.pass === false ? 'ok' : 'bad'}">
      负对照：领走的是另一套「${escapeHtml(VERSION_META[otherId].label)}」→ ${cross.mismatchCount}/${GRID_COLS * GRID_ROWS} 格不一致，换版被检出（符合预期）
    </div>
    <ul class="vs-checks">
      ${signCheckRow(cross.mismatchCount === GRID_COLS * GRID_ROWS, `全部 ${GRID_COLS * GRID_ROWS} 格 q/指纹均不同（两版色调曲线在全网格上分离）`)}
      ${signCheckRow(cross.mismatches.some((m) => Array.isArray(m.reasons) && m.reasons.some((r) => r.includes('q '))), '差异原因枚举到逐格 q 值与指纹')}
    </ul>`;
}

function runTamperControl() {
  const s = state.sign;
  if (!s) return;
  const tampered = structuredClone(s.delivery);
  const targetIndex = 2024;
  const original = tampered.cells[targetIndex];
  tampered.cells[targetIndex] = { ...original, q: (original.q + 17) % 256 };
  const p = verifyDeliveryParity(tampered, s.signOff);
  s.tamper = { parity: p, target: s.signOff.cells[targetIndex], originalQ: original.q, tamperedQ: tampered.cells[targetIndex].q };
  const out = $('vs-control-output');
  if (!out) return;
  const m = p.mismatches.find((x) => x.index === targetIndex) || p.mismatches[0];
  out.innerHTML = `
    <div class="vs-control-title bad">篡改演示：仅改动 1 格（${escapeHtml(s.tamper.target.cellId)}，index=${targetIndex}），核对立即失败</div>
    <ul class="vs-checks">
      ${signCheckRow(p.pass === false && p.mismatchCount === 1, `差异格数 = ${p.mismatchCount}（精确锁定被改格，maxMismatches 截断不影响总数统计）`)}
      ${m ? signCheckRow(false, `首条差异：${escapeHtml(m.cellId)} 期望 q=${m.expectedQ} 实测 q=${m.actualQ}；${m.reasons?.join('；') || ''}`) : ''}
    </ul>`;
}

// ---------------------------------------------------------------------------
// Server-sealed artifact proof (optional cross-check)
// ---------------------------------------------------------------------------

function fetchServerProof() {
  const badge = $('vs-server-badge');
  fetch('/api/version-proof')
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then(({ proof }) => {
      const allGates = Object.values(proof.gates || {}).every(Boolean);
      badge.textContent = `服务端封存产物 ${proof.pipelinePass && allGates ? 'PROOF PASS' : 'PROOF FAIL'} · ${proof.artifacts.length} 个文件 · SHA-256 封条 ${String(proof.seal?.canonicalSha256 || '').slice(0, 12)}…`;
      badge.className = `limit-badge ${proof.pipelinePass && allGates ? 'vs-badge-ok' : 'vs-badge-bad'}`;
    })
    .catch(() => {
      badge.textContent = '服务端封存产物未生成（运行 npm run select-versions）';
      badge.className = 'limit-badge vs-badge-warn';
    });
}

// ---------------------------------------------------------------------------
// Wiring + boot
// ---------------------------------------------------------------------------

$('vs-frame').addEventListener('input', (e) => scheduleFrame(Number(e.target.value)));
$('vs-overlay').addEventListener('change', (e) => {
  state.overlay = e.target.checked;
  if (state.lastSeek) {
    paintCanvas(VERSION_LAMP, state.lastSeek.schemes[VERSION_LAMP].rgba);
    paintCanvas(VERSION_PLATE, state.lastSeek.schemes[VERSION_PLATE].rgba);
  }
});
$('vs-force').addEventListener('change', (e) => {
  state.force = e.target.checked;
  renderMetrics(state.frame);
});
$('vs-bench-btn').addEventListener('click', runBenchmark);

$('vs-point-chips').addEventListener('click', (e) => {
  const btn = e.target.closest('.vs-point-chip');
  if (!btn) return;
  const f = Number(btn.dataset.frame);
  $('vs-frame').value = String(f);
  renderFrame(f);
});

for (const id of VERSION_IDS) {
  $(`vs-sign-${id}`).addEventListener('click', () => signVersion(id));
}

$('vs-sign-result').addEventListener('click', (e) => {
  const actionBtn = e.target.closest('[data-vs-action]');
  if (!actionBtn) return;
  if (actionBtn.dataset.vsAction === 'cross') runCrossControl();
  if (actionBtn.dataset.vsAction === 'tamper') runTamperControl();
});

// Automation / grading handle: the same workflow is reachable from the console.
window.__JPW_VERSION__ = {
  WORKFLOW_ID,
  state,
  get frame() { return state.frame; },
  seekAt: (f) => seekDualPreview(Number(f ?? state.frame)),
  benchmark: runBenchmark,
  sign: signVersion,
  refresh: () => renderFrame(state.frame),
  runPipeline: (opts) => runVersionSelectionPipeline(opts ?? { skipBenchmark: true }),
  summary: (report) => summarizePipeline(report ?? runVersionSelectionPipeline({ skipBenchmark: true })),
  samples: { PHYSICAL_SAMPLES, STROKE_DEFS, SIGN_OFF_POINTS },
};

renderGray();
renderFrame(SIGN_OFF_FRAME);
fetchServerProof();
setTimeout(runBenchmark, 400);
