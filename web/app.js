// Joint Photometric Window — application bootstrap and UI orchestration.
// Data comes from the zero-dependency Node server (/api/*); all chart math is
// the shared isomorphic core used by the Node test suite.

import { JointChart, CHANNEL_STYLE } from './chart.js';
import { formatFrameTime } from '/core/timeline.js';

const $ = (id) => document.getElementById(id);
const FPS_FALLBACK = 60;

const EXP_LABEL = { long: '长曝光 LONG', short: '短曝光 SHORT', 'short-independent': '独立短曝光 INDEP-SE', curve: '压力曲线' };

const state = {
  dataset: null,
  analysis: null,
  proof: null,
  recordMap: new Map(),
  mode: 'joint',
  chart: null,
  baseModel: null,
  stressModel: null,
  stressGenMs: null,
  playing: { joint: false, 'CAM-A': false, 'CAM-B': false },
  playFrame: { joint: 0, 'CAM-A': 0, 'CAM-B': 0 },
  speed: 1,
  lastTs: 0,
  modal: null,
  selectedCertId: null,
  toastTimer: 0,
  stressReadout: null,
};

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Data -> chart model
// ---------------------------------------------------------------------------
function buildBaseModel() {
  const ds = state.dataset;
  const gapMap = state.analysis.gapMap || { channelHoles: [], cameraGaps: [] };
  const byKey = new Map();
  for (const r of ds.records) {
    const id = `${r.cameraId}/${r.exposure}`;
    if (!byKey.has(id)) {
      byKey.set(id, { id, cameraId: r.cameraId, exposure: r.exposure, xs: [], ys: [], holes: [] });
    }
    if (r.status === 'ok' && r.pu != null) {
      const s = byKey.get(id);
      s.xs.push(r.f);
      s.ys.push(r.pu);
    }
  }
  for (const h of gapMap.channelHoles || []) {
    const s = byKey.get(h.key);
    if (s) s.holes.push({ startFrame: h.startFrame, endFrame: h.endFrame, kind: h.kind });
  }
  const maxFrame = ds.records.reduce((m, r) => Math.max(m, r.f), 0) + 1;
  return {
    series: [...byKey.values()].filter((s) => CHANNEL_STYLE[s.id]),
    cameraGaps: gapMap.cameraGaps || [],
    channelHoles: gapMap.channelHoles || [],
    certs: state.analysis.certificates || [],
    stableGroups: ds.stableGroups || [],
    fullRange: { minFrame: 0, maxFrame },
    view: { startFrame: 0, endFrame: maxFrame },
  };
}

function buildStressModel() {
  if (state.stressModel) return state.stressModel;
  const N = 6_000_000;
  const xs = new Float64Array(N);
  const ys = new Float64Array(N);
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    xs[i] = i;
    const phase = i / N;
    const step = i >= Math.floor(N * 0.47) ? -380 : 0;
    ys[i] = 1000 + 12 * Math.sin(i / 900) + 5 * Math.sin(i / 37) + step
      + (((i * 2654435761) % 1000) / 1000 - 0.5) * 6;
  }
  const genMs = Number((performance.now() - t0).toFixed(1));
  state.stressGenMs = genMs;
  state.stressModel = {
    series: [{ id: 'stress', cameraId: 'STRESS', exposure: 'curve', xs, ys, holes: [] }],
    cameraGaps: [], channelHoles: [], certs: [], stableGroups: [],
    fullRange: { minFrame: 0, maxFrame: N },
    view: { startFrame: 0, endFrame: 3600 }, // start zoomed into the first 60s
  };
  return state.stressModel;
}

// ---------------------------------------------------------------------------
// Certificate panel
// ---------------------------------------------------------------------------
function certPreferredFrame(cert) {
  const ev = (cert.evidence || []).find((e) => e.tight && e.estimate != null && e.cameraId && e.exposure);
  const any = (cert.evidence || []).find((e) => e.estimate != null && e.cameraId && e.exposure);
  const src = ev || any;
  if (src) return { cam: src.cameraId, exp: src.exposure, f: cert.startFrame ?? src.estimate ?? cert.startRange?.[0] };
  return { cam: 'CAM-A', exp: 'long', f: cert.startFrame ?? cert.startRange?.[0] ?? 0 };
}

function renderCertList() {
  const list = $('cert-list');
  const certs = state.analysis.certificates || [];
  $('cert-count').textContent = `${certs.length} 份`;
  list.innerHTML = '';
  for (const c of certs) {
    const dirText = c.direction === 'dim' ? '↓ 调暗' : c.direction === 'brighten' ? '↑ 调亮' : '方向未定';
    const card = document.createElement('div');
    card.className = `cert-card${state.selectedCertId === c.certificateId ? ' selected' : ''}`;
    card.dataset.certId = c.certificateId;

    const rangeText = c.status === 'frame_precise'
      ? `起始帧 f=${c.startFrame}（${formatFrameTime(c.startFrame, state.dataset.fps || FPS_FALLBACK)}）`
      : c.startRange
        ? `可确认起始范围 [f=${c.startRange[0]}, f=${c.startRange[1]}]（${(c.startRange[0] / 60).toFixed(3)}s–${(c.startRange[1] / 60).toFixed(3)}s）`
        : '无可确认起始范围';

    const truth = c.sealedTruth;
    const truthLine = truth
      ? `<div class="cert-rule" style="margin-top:4px">封存光电计真值：${truth.direction === 'dim' ? '调暗' : '调亮'} @ f=${truth.startFrame}
         ${c.status === 'frame_precise' && c.startFrame === truth.startFrame ? '<span style="color:var(--ok)">· 帧一致 ✓</span>' : '<span style="color:var(--warn)">· 范围核对</span>'}</div>`
      : '';

    card.innerHTML = `
      <div class="cert-top">
        <span class="cert-id">${escapeHtml(c.eventId || c.certificateId)}</span>
        <span class="dir-badge dir-${c.direction || 'unknown'}">${dirText}</span>
        <span class="status-tag status-${c.status}">${c.status === 'frame_precise' ? '精确到帧' : c.status === 'range_only' ? '仅起始范围' : '无凭证'}</span>
      </div>
      <div class="cert-frames">${escapeHtml(rangeText)}</div>
      <div class="cert-rule">${escapeHtml(c.precisionRule || c.rule || '')}</div>
      ${truthLine}
      <div class="cert-actions">
        <button type="button" data-act="focus">定位曲线</button>
        <button type="button" data-act="frame">核对起始画格</button>
      </div>`;
    card.querySelector('[data-act="focus"]').addEventListener('click', (e) => { e.stopPropagation(); focusCert(c.certificateId); });
    card.querySelector('[data-act="frame"]').addEventListener('click', (e) => {
      e.stopPropagation();
      const p = certPreferredFrame(c);
      openFrame(p.cam, p.exp, p.f);
    });
    card.addEventListener('click', () => focusCert(c.certificateId));
    list.appendChild(card);
  }
}

function focusCert(certId) {
  const cert = (state.analysis.certificates || []).find((c) => c.certificateId === certId);
  if (!cert) return;
  state.selectedCertId = certId;
  state.chart?.selectCert(certId);
  document.querySelectorAll('.cert-card').forEach((el) => el.classList.toggle('selected', el.dataset.certId === certId));
  if (state.mode === 'stress') switchMode('joint');
  const fps = state.dataset.fps || FPS_FALLBACK;
  let lo, hi;
  if (cert.status === 'frame_precise' && cert.startFrame != null) {
    lo = cert.startFrame - 90; hi = cert.startFrame + 90;
  } else if (cert.startRange) {
    lo = cert.startRange[0] - 70; hi = cert.startRange[1] + 70;
  } else {
    return;
  }
  const maxF = state.baseModel.fullRange.maxFrame;
  lo = Math.max(0, lo); hi = Math.min(maxF, hi);
  state.chart.setView({ startFrame: lo, endFrame: hi });
  const card = document.querySelector(`.cert-card[data-cert-id="${CSS.escape(certId)}"]`);
  card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  toast(`${cert.eventId || certId}：${cert.direction === 'dim' ? '调暗' : '调亮'} · ${cert.status === 'frame_precise' ? `起始帧 f=${cert.startFrame}` : `范围 [${cert.startRange?.[0]}, ${cert.startRange?.[1]}]`}`, 3200);
}

// ---------------------------------------------------------------------------
// Calibration table + gap list + revision panel
// ---------------------------------------------------------------------------
function renderCalibration() {
  const dev = state.analysis.verification?.deviation;
  const ver = state.analysis.verification;
  if (!dev) return;
  $('calib-summary').innerHTML =
    `全部 <b style="color:var(--ok)">${dev.allPass ? 'PASS' : 'FAIL'}</b> · 最大 |长−短| 均值偏差
     <span class="max-dev">${dev.maxAbsDeviationPct}%</span> / 限值 ${dev.tolerancePct}%` +
    (ver ? ` · 封存真值核对 <span style="color:var(--ok);font-family:var(--mono)">${ver.passedChecks}/${ver.totalChecks}</span>` : '');
  const rows = dev.rows || [];
  const tbl = $('calib-table');
  tbl.innerHTML = `<table class="data-table">
    <thead><tr><th>稳灯组</th><th>相机</th><th>长均值</th><th>短均值</th><th>偏差%</th></tr></thead>
    <tbody>${rows.map((r) => `<tr>
      <td class="gid">${escapeHtml(r.groupId.replace('stable-', 'G'))}</td>
      <td>${escapeHtml(r.cameraId.replace('CAM-', 'C'))}</td>
      <td>${r.longMeanPU?.toFixed(2) ?? '—'}</td>
      <td>${r.shortMeanPU?.toFixed(2) ?? '—'}</td>
      <td class="${r.pass ? 'dev-pass' : 'dev-fail'}">${r.absDeviationPct?.toFixed(4) ?? '—'}</td>
    </tr>`).join('')}</tbody></table>`;
}

function renderGaps() {
  const gm = state.analysis.gapMap || { cameraGaps: [], channelHoles: [] };
  const box = $('gap-list');
  box.innerHTML = '';
  const items = [
    ...(gm.cameraGaps || []).map((g) => ({ kind: 'cam', ...g })),
    ...(gm.channelHoles || []).filter((h) => ['frame_drop', 'dropped'].includes(h.kind)).map((h) => ({ kind: 'drop', ...h })),
  ];
  for (const g of items) {
    const div = document.createElement('div');
    div.className = `gap-item ${g.kind === 'cam' ? 'gap-cam' : 'gap-drop'}`;
    const title = g.kind === 'cam'
      ? `🚨 ${g.cameraId} 整路观测缺口（长+短皆缺）`
      : `⚠ ${g.cameraId}/${g.exposure} 短曝光漏帧`;
    div.innerHTML = `
      <div class="gap-title"><span>${escapeHtml(title)}</span><span style="font-family:var(--mono)">${g.durationSec ? `${g.durationSec}s` : `${g.durationFrames}f`}</span></div>
      <div class="gap-meta">帧区间 [${g.startFrame}, ${g.endFrame}) · ${formatFrameTime(g.startFrame)} – ${formatFrameTime(g.endFrame)}</div>
      <button type="button">在曲线上定位 →</button>`;
    div.querySelector('button').addEventListener('click', () => {
      if (state.mode === 'stress') switchMode('joint');
      const pad = 50;
      const maxF = state.baseModel.fullRange.maxFrame;
      state.chart.setView({ startFrame: Math.max(0, g.startFrame - pad), endFrame: Math.min(maxF, g.endFrame + pad) });
      toast(`缺口定位：${g.cameraId} [${g.startFrame}, ${g.endFrame})`);
    });
    box.appendChild(div);
  }
}

function renderRevision(proof) {
  const panel = $('revision-panel');
  if (!proof || !proof.available) {
    panel.innerHTML = '<div class="muted">修订凭证未生成（运行 npm run revise）</div>';
    return;
  }
  const p = proof.proof || proof;
  const s1 = p.stage1, s2 = p.stage2, st = p.stability, sy = p.synchronization;
  const check = (ok, text) => `<li><span class="ico ${ok ? '' : 'no'}">${ok ? '✓' : '✕'}</span><span>${escapeHtml(text)}</span></li>`;
  panel.innerHTML = `
    <div class="rev-flow">
      <div class="rev-stage v1">
        <div class="rev-tag">阶段 1 · 仅长曝光+缺口短曝光</div>
        <div class="rev-val" style="color:var(--warn)">${s1.certificateStatus}</div>
        <div class="rev-val" style="font-size:11.5px">范围 [${s1.startRange?.[0]}, ${s1.startRange?.[1]}]</div>
      </div>
      <div class="rev-arrow">→</div>
      <div class="rev-stage v2">
        <div class="rev-tag">阶段 2 · 补回独立短曝光</div>
        <div class="rev-val" style="color:var(--ok)">${s2.certificateStatus} · ${s2.direction === 'brighten' ? '调亮' : s2.direction}</div>
        <div class="rev-val" style="font-size:11.5px">起始 f=${s2.startFrame}（证据 ${s2.evidenceCount} 源）</div>
      </div>
    </div>
    <ul class="rev-checks">
      ${check(st.neighborIntervalsUnchanged, `邻近稳灯段 ${st.neighborRecordCount} 条记录区间与哈希前后一致（stable-02 尾 / stable-03 头）`)}
      ${check(st.allPreexistingFrameHashesUnchanged, '全部既有画格记录 SHA-256 未改动（只追加 220 条独立短曝光）')}
      ${check(sy.certificateManifestInSync, `凭证 rev${sy.certificateRevision} ↔ 清单 rev${sy.manifestRevision} 同步`)}
      ${check(sy.revisionLogInSync, '修订日志 seq2 记录一致')}
    </ul>
    <div class="rev-proof-pass ${p.pass ? '' : 'rev-proof-fail'}">${p.pass ? 'REVISION PROOF PASS · 凭证与画格同步修订' : 'REVISION PROOF FAIL'}</div>
    <div style="margin-top:8px"><button type="button" class="ghost-btn" id="rev-locate-e2" style="width:100%">在主窗口查看 E2 真实调光区间</button></div>`;
  $('rev-locate-e2')?.addEventListener('click', () => {
    if (state.mode === 'stress') switchMode('joint');
    focusCert('CERT-E2');
  });
}

// ---------------------------------------------------------------------------
// Frame inspector modal
// ---------------------------------------------------------------------------
function renderFrameMeta(rec, cam, exp, f) {
  const cal = state.dataset.calibration;
  const ce = cal?.cameras?.[cam]?.exposures?.[exp];
  const fps = state.dataset.fps || FPS_FALLBACK;
  const L = ce?.exposureFrames ?? (exp === 'long' ? (cam === 'CAM-A' ? 18 : 10) : (cam === 'CAM-A' ? 2 : 1));
  const statusText = !rec ? '记录不存在'
    : rec.status === 'ok' ? '正常 OK（原始画格）'
      : rec.status === 'dropped' ? '短曝光漏帧 DROPPED（无画格，占位示意）'
        : '观测缺失 MISSING（相机缺口墓碑，占位示意）';
  const rows = [
    ['通道', `${cam} / ${EXP_LABEL[exp] || exp}`],
    ['帧号 f', String(f)],
    ['帧起始时间', `${formatFrameTime(f, fps)} （f/${fps}s）`],
    ['曝光积分窗', `[f=${f}, f+L=${f + L}) 槽位 · 时长 ${(L / fps).toFixed(4)}s`],
    ['记录状态', statusText],
    ['RAW 原始计数', rec?.raw != null ? String(rec.raw) : '—（墓碑无 raw）'],
    ['标定 dark / gain', ce ? `${ce.dark} / ${ce.gain}（标定单位 ${EXP_LABEL[exp] || exp}）` : '—'],
    ['折算光度 PU', rec?.pu != null ? rec.pu.toFixed(4) : '—'],
    ['画格种子 frameSeed', rec?.frameSeed != null ? String(rec.frameSeed) : '—'],
    ['缺口/事件编号', rec?.holeId || rec?.eventId || '—'],
  ];
  $('frame-meta').innerHTML = rows.map(([k, v]) => `<tr><td class="k">${escapeHtml(k)}</td><td class="v">${escapeHtml(v)}</td></tr>`).join('');

  // Link to a certificate whose confirmable range contains this frame.
  const linked = (state.analysis.certificates || []).filter((c) => {
    if (c.startFrame != null && Math.abs(c.startFrame - f) <= 6) return true;
    return c.startRange && f >= c.startRange[0] - 2 && f <= c.startRange[1] + 2;
  });
  const footer = $('frame-footer');
  const zoomBtn = $('frame-zoom-event');
  if (linked.length) {
    const c = linked[0];
    footer.innerHTML = `该画格落在 <b style="color:var(--violet)">${escapeHtml(c.eventId || c.certificateId)}</b>
      调光${c.direction === 'dim' ? '调暗' : '调亮'}的${c.status === 'frame_precise' ? `精确起始帧 f=${c.startFrame}` : `可确认范围 [${c.startRange[0]}, ${c.startRange[1]}]`}附近。
      <button type="button" class="link-btn" id="frame-link-cert">在曲线上定位该凭证 →</button>`;
    zoomBtn.classList.remove('hidden');
    zoomBtn.textContent = `定位 ${c.eventId || c.certificateId}`;
    $('frame-link-cert')?.addEventListener('click', () => { closeFrame(); focusCert(c.certificateId); });
    zoomBtn.addEventListener('click', () => { closeFrame(); focusCert(c.certificateId); });
  } else {
    footer.textContent = '该帧位于稳灯段或普通区间；可使用 ← / → 逐帧核对相邻原始画格。';
    zoomBtn.classList.add('hidden');
  }
}

async function openFrame(cam, exp, f) {
  f = Math.max(0, Math.round(f));
  state.modal = { cam, exp, f };
  $('frame-modal').classList.remove('hidden');
  $('frame-title').textContent = `${cam} · ${EXP_LABEL[exp] || exp} · 第 ${f} 帧原始画格`;
  const img = $('frame-img');
  img.classList.remove('hidden');
  $('frame-img-note').textContent = '渲染中…';
  img.src = `/api/frame?cam=${encodeURIComponent(cam)}&exp=${encodeURIComponent(exp)}&f=${f}`;
  img.onload = () => {
    const rec = state.recordMap.get(`${cam}/${exp}:${f}`);
    $('frame-img-note').textContent = rec && rec.status !== 'ok' ? '缺失/漏帧占位画格（SVG 示意，非真实成像）' : `${cam} ${exp} f=${f} · 320×240 原始画格`;
  };
  img.onerror = () => { $('frame-img-note').textContent = '画格加载失败'; };
  const rec = state.recordMap.get(`${cam}/${exp}:${f}`);
  renderFrameMeta(rec, cam, exp, f);
}

function closeFrame() {
  state.modal = null;
  $('frame-modal').classList.add('hidden');
}

function stepFrame(delta) {
  if (!state.modal) return;
  const { cam, exp, f } = state.modal;
  const maxF = state.baseModel?.fullRange.maxFrame - 1 || 3599;
  openFrame(cam, exp, Math.min(maxF, Math.max(0, f + delta)));
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------
function setPlayButton(where, playing) {
  const btn = where === 'joint' ? $('btn-play') : $(where === 'CAM-A' ? 'btn-play-a' : 'btn-play-b');
  if (!btn) return;
  btn.classList.toggle('playing', playing);
  if (where === 'joint') btn.textContent = playing ? '⏸ 暂停' : '▶ 播放';
  else btn.textContent = `${playing ? '⏸ 暂停' : '▶ 播'} ${where}`;
}

function advancePlayhead(where, df) {
  const maxF = state.baseModel.fullRange.maxFrame;
  let f = state.playFrame[where] + df;
  if (f >= maxF) {
    f = maxF;
    state.playing[where] = false;
    setPlayButton(where, false);
  }
  state.playFrame[where] = f;
  const chartWhere = where === 'joint' ? 'joint' : where;
  state.chart.setPlayhead(chartWhere, f);
  const fps = state.dataset.fps || FPS_FALLBACK;
  if (where === 'joint') {
    $('play-readout').textContent = `f=${Math.floor(f)} · ${formatFrameTime(Math.floor(f), fps)}`;
  } else if (where === 'CAM-A') {
    $('readout-a').textContent = `A f=${Math.floor(f)} · ${formatFrameTime(Math.floor(f), fps)}`;
  } else {
    $('readout-b').textContent = `B f=${Math.floor(f)} · ${formatFrameTime(Math.floor(f), fps)}`;
  }
  // Gentle auto-follow when the playhead approaches the right view edge.
  const v = state.chart.getView();
  const span = v.endFrame - v.startFrame;
  if (f > v.endFrame - span * 0.12) {
    const nf = { startFrame: f - span * 0.88, endFrame: f + span * 0.12 };
    const lo = state.baseModel.fullRange.minFrame, hi = state.baseModel.fullRange.maxFrame;
    if (nf.startFrame < lo) { nf.startFrame = lo; nf.endFrame = lo + span; }
    if (nf.endFrame > hi) { nf.endFrame = hi; nf.startFrame = hi - span; }
    state.chart.setView(nf);
  }
}

function playbackLoop(ts) {
  const dt = state.lastTs ? Math.min(100, ts - state.lastTs) : 16.7;
  state.lastTs = ts;
  const df = (state.dataset.fps || FPS_FALLBACK) * (dt / 1000) * state.speed;
  if (state.mode === 'joint' && state.playing.joint) advancePlayhead('joint', df);
  if (state.mode === 'split') {
    if (state.playing['CAM-A']) advancePlayhead('CAM-A', df);
    if (state.playing['CAM-B']) advancePlayhead('CAM-B', df);
  }
  requestAnimationFrame(playbackLoop);
}

// ---------------------------------------------------------------------------
// Mode / controls wiring
// ---------------------------------------------------------------------------
function switchMode(mode) {
  state.mode = mode;
  document.querySelectorAll('#mode-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('play-group-joint').classList.toggle('hidden', mode !== 'joint');
  $('play-group-split').classList.toggle('hidden', mode !== 'split');
  if (mode === 'stress') {
    const model = buildStressModel();
    state.chart.setData(model);
    state.chart.setMode('stress');
    if (!state.stressReadout) {
      state.stressReadout = document.createElement('span');
      state.stressReadout.id = 'stress-readout';
      state.stressReadout.className = 'stress-readout';
      $('playbar').insertBefore(state.stressReadout, document.querySelector('.hint-text'));
    }
    state.stressReadout.textContent = `600 万点生成 ${state.stressGenMs}ms · 首次渲染计时中…`;
  } else {
    state.chart.setData(state.baseModel);
    state.chart.setMode(mode);
    if (state.stressReadout) state.stressReadout.textContent = '';
  }
}

function wireControls() {
  document.querySelectorAll('#mode-seg .seg-btn').forEach((b) => {
    b.addEventListener('click', () => switchMode(b.dataset.mode));
  });
  $('tg-long').addEventListener('change', (e) => state.chart.setToggles({ long: e.target.checked }));
  $('tg-short').addEventListener('change', (e) => state.chart.setToggles({ short: e.target.checked }));
  $('tg-gaps').addEventListener('change', (e) => state.chart.setToggles({ gaps: e.target.checked }));
  $('tg-events').addEventListener('change', (e) => state.chart.setToggles({ events: e.target.checked }));
  $('tg-ranges').addEventListener('change', (e) => state.chart.setToggles({ ranges: e.target.checked }));

  $('btn-zoom-in').addEventListener('click', () => state.chart.zoomAround(state.chart.canvas.clientWidth / 2, 0.7));
  $('btn-zoom-out').addEventListener('click', () => state.chart.zoomAround(state.chart.canvas.clientWidth / 2, 1 / 0.7));
  $('btn-reset').addEventListener('click', () => state.chart.resetView());

  $('btn-play').addEventListener('click', () => {
    state.playing.joint = !state.playing.joint;
    if (state.playing.joint && state.playFrame.joint >= state.baseModel.fullRange.maxFrame) state.playFrame.joint = 0;
    setPlayButton('joint', state.playing.joint);
  });
  $('btn-play-a').addEventListener('click', () => {
    state.playing['CAM-A'] = !state.playing['CAM-A'];
    if (state.playing['CAM-A'] && state.playFrame['CAM-A'] >= state.baseModel.fullRange.maxFrame) state.playFrame['CAM-A'] = 0;
    setPlayButton('CAM-A', state.playing['CAM-A']);
  });
  $('btn-play-b').addEventListener('click', () => {
    state.playing['CAM-B'] = !state.playing['CAM-B'];
    if (state.playing['CAM-B'] && state.playFrame['CAM-B'] >= state.baseModel.fullRange.maxFrame) state.playFrame['CAM-B'] = 0;
    setPlayButton('CAM-B', state.playing['CAM-B']);
  });
  $('play-speed').addEventListener('change', (e) => { state.speed = Number(e.target.value); });

  $('frame-close').addEventListener('click', closeFrame);
  $('frame-prev').addEventListener('click', () => stepFrame(-1));
  $('frame-next').addEventListener('click', () => stepFrame(1));
  document.querySelectorAll('[data-close="1"]').forEach((el) => el.addEventListener('click', closeFrame));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modal) closeFrame();
    if (state.modal && e.key === 'ArrowLeft') stepFrame(-1);
    if (state.modal && e.key === 'ArrowRight') stepFrame(1);
  });

  $('btn-run-bench').addEventListener('click', runBench);
}

async function runBench() {
  const chip = $('chip-perf');
  chip.className = 'chip chip-info';
  chip.textContent = '双核基准运行中…';
  try {
    const report = await fetchJson('/api/bench');
    const c = report.core, r = report.render;
    chip.className = `chip ${report.allPass ? 'chip-ok' : 'chip-bad'}`;
    chip.textContent = `双核 ${c.pairsProcessed.toLocaleString()} 对 ${c.wallMs}ms · 600万曲线 LOD+绘 ${r.totalMs}ms / 预算 1800ms`;
    toast(`基准：双工 ${c.wallMs}ms（预算 1800ms）；600 万点渲染 ${r.totalMs}ms；${report.allPass ? 'PASS' : 'FAIL'}` , 4200);
  } catch (err) {
    chip.className = 'chip chip-bad';
    chip.textContent = '基准运行失败';
    toast(`基准失败：${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Hover tooltip
// ---------------------------------------------------------------------------
function wireTooltip() {
  const tip = $('chart-tooltip');
  state.chart.handlers.onHover = (hit, pos) => {
    if (!hit || !pos || state.mode === 'stress' && hit.kind !== 'marker' && hit.seriesId === 'stress') {
      tip.classList.add('hidden');
      return;
    }
    const fps = state.dataset?.fps || FPS_FALLBACK;
    let html = '';
    if (hit.kind === 'marker') {
      const cert = (state.analysis.certificates || []).find((c) => c.certificateId === hit.certId);
      html = `<div class="tt-row"><span class="tt-k">${escapeHtml(cert?.eventId || hit.eventId || '调光标记')}</span></div>
        <div class="tt-row"><span class="tt-k">状态</span><span class="tt-v">${escapeHtml(cert?.status || '')}</span></div>`;
    } else if (hit.seriesId) {
      const st = CHANNEL_STYLE[hit.seriesId];
      html = `<div class="tt-row"><span class="tt-k">${escapeHtml(st?.label || hit.seriesId)}</span></div>
        <div class="tt-row"><span class="tt-k">帧</span><span class="tt-v">f=${hit.f} · ${formatFrameTime(hit.f, fps)}</span></div>
        ${hit.v != null ? `<div class="tt-row"><span class="tt-k">光度</span><span class="tt-v">${hit.v.toFixed(3)} PU</span></div>` : ''}
        <div class="tt-row"><span class="tt-k">操作</span><span>单击调出原始画格</span></div>`;
    } else if (hit.f != null) {
      html = `<div class="tt-row"><span class="tt-k">帧位置</span><span class="tt-v">f=${hit.f} · ${formatFrameTime(hit.f, fps)}</span></div>
        <div class="tt-row"><span class="tt-k">操作</span><span>单击取默认通道画格</span></div>`;
    }
    if (!html) { tip.classList.add('hidden'); return; }
    tip.innerHTML = html;
    tip.classList.remove('hidden');
    const wrapRect = $('chart-wrap').getBoundingClientRect();
    let left = pos.px + 16;
    let top = pos.py + 16;
    if (left + 190 > wrapRect.width) left = pos.px - 180;
    if (top + 90 > wrapRect.height) top = pos.py - 80;
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${Math.max(4, top)}px`;
  };
  state.chart.handlers.onRendered = (t) => {
    if (state.mode === 'stress' && state.stressReadout && state.stressGenMs != null) {
      state.stressReadout.textContent = `600 万点生成 ${state.stressGenMs}ms · 本帧 LOD ${t.lodMs}ms + 绘制 ${t.drawMs}ms（预算 1800ms）`;
    }
  };
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  try {
    const [ds, an] = await Promise.all([
      fetchJson('/api/dataset'),
      fetchJson('/api/analysis'),
    ]);
    state.dataset = ds;
    state.analysis = an;
    for (const r of ds.records) state.recordMap.set(`${r.cameraId}/${r.exposure}:${r.f}`, r);

    $('chip-data').className = 'chip chip-ok';
    $('chip-data').textContent = `${ds.records.length.toLocaleString()} 条读数 · 4 通道 · ${(ds.stableGroups || []).length} 组稳灯 · ${(ds.events || []).length} 处调光`;
    const ver = an.verification;
    if (ver?.allPass) {
      $('chip-seal').className = 'chip chip-ok';
      $('chip-seal').textContent = `封存光电计真值核对 ${ver.passedChecks}/${ver.totalChecks} PASS`;
    } else {
      $('chip-seal').className = 'chip chip-bad';
      $('chip-seal').textContent = '封存真值核对未通过';
    }

    state.baseModel = buildBaseModel();
    state.chart = new JointChart($('chart'), $('overview'), {
      onFramePick: (hit, laneKey) => {
        if (state.mode === 'stress') { toast('压力曲线是合成性能数据，不含原始画格；请切回联合时间轴核对真实画格'); return; }
        let cam, exp, f = Math.round(hit.f ?? 0);
        if (hit.seriesId && hit.seriesId.includes('/')) {
          [cam, exp] = hit.seriesId.split('/');
        } else if (laneKey) {
          cam = laneKey; exp = 'long';
        } else {
          cam = 'CAM-A'; exp = 'long';
        }
        openFrame(cam, exp, f);
      },
      onEventPick: (marker) => focusCert(marker.certId),
      onViewChange: () => {},
    });
    window.__JPW = { get chart() { return state.chart; }, get state() { return state; }, openFrame };
    state.chart.setData(state.baseModel);
    wireTooltip();
    wireControls();
    renderCertList();
    renderCalibration();
    renderGaps();
    requestAnimationFrame(playbackLoop);

    fetchJson('/api/revision-proof').then((p) => renderRevision(p)).catch(() => renderRevision({ available: false }));
    runBench();
  } catch (err) {
    console.error(err);
    $('chip-data').className = 'chip chip-bad';
    $('chip-data').textContent = '数据加载失败：请先运行 npm run generate && npm run analyze && npm run revise';
    toast(`启动失败：${err.message}`, 6000);
  }
}

boot();
