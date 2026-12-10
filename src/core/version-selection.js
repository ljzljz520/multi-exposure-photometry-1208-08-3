// ============================================================================
// Fragment-mosaic version-selection workflow (残片拼接选版流程).
//
// The restorer works on a 90 s / 1080p trial film assembled from damaged
// fragments of a wall scene (a wall lamp 壁灯 and a dark doorplate 门牌).
// From the SAME exposure period two brightness sample versions are produced:
//
//   * VERSION_LAMP   'lamp-detail'  壁灯细节版 — highlight-protective grade
//                    keeps the wall-lamp core from blowing into a flat blob;
//   * VERSION_PLATE  'plate-strokes' 门牌笔画版 — shadow-pull grade that makes
//                    the dark doorplate stroke cells readable while a shoulder
//                    still protects the lamp core.
//
// Acceptance gates encoded here (the task's numeric rules):
//
//  1. PRE-SIGN GRAY-CHART CHECK (签样前灰片校验).  A known-transmittance gray
//     chart is imaged together with the fragment.  The same fragment is shot
//     at 1x and at 2x exposure and the doubled take is scaled back to the
//     original scale (divide by the exposure ratio).  The estimated brightness
//     of the dark doorplate region must agree within STRICTLY LESS THAN 1%.
//     Negative control: when one stroke is physically masked on the sample
//     (真遮掉了一笔), that exact cell's measured value must fall by a clear
//     margin — the consistency check must never paper over real occlusion.
//
//  2. FINALIZE WINDOW (定版窗口).  At ONE frozen film frame both versions are
//     reviewed simultaneously and compared with TWO physical transmission
//     samples (两张实物透射样片): the lamp sample calibrates the lamp-core
//     saturated area (灯芯饱和面积) and the doorplate sample calibrates the
//     number of recognizable strokes (能辨认的门牌笔画).  The signed version
//     must land inside both calibration bands.
//
//  3. SIGN-OFF / DELIVERY PARITY (签发与领片).  Signing one set records exactly
//     that version per cell; the delivered master must equal the signed set
//     cell-for-cell, same version everywhere (一格不差、逐格同版).  Delivering
//     the other scheme (or any tampered cell) fails parity.
//
//  4. INTERACTION LATENCY.  Half-resolution (960x540) DUAL-scheme preview of
//     the 90 s 1080p trial film; seeking/dragging to any sign-off point must
//     have P95 latency <= 220 ms on a quad-core budget.
//
// Everything here is pure ESM with only the deterministic PRNG helper so the
// same module runs in Node tests, the HTTP server and the browser.
// ============================================================================

import { mulberry32, hash32, gaussian } from './rng.js';

// ----------------------------------------------------------------------------
// Canonical film / preview geometry and the task's numeric budgets.
// ----------------------------------------------------------------------------

export const WORKFLOW_ID = 'fragment-mosaic-version-selection';
export const WORKFLOW_LABEL = '残片拼接选版流程';
export const WORKFLOW_VERSION = 1;

export const TRIAL_FPS = 24; // film clock for the 90 s trial reel
export const TRIAL_DURATION_SEC = 90;
export const TRIAL_FRAME_COUNT = TRIAL_FPS * TRIAL_DURATION_SEC; // 2160 frames

export const SOURCE_WIDTH = 1920; // 1080p trial film
export const SOURCE_HEIGHT = 1080;
export const PREVIEW_SCALE = 0.5; // 半分辨率双方案预览
export const PREVIEW_WIDTH = Math.round(SOURCE_WIDTH * PREVIEW_SCALE); // 960
export const PREVIEW_HEIGHT = Math.round(SOURCE_HEIGHT * PREVIEW_SCALE); // 540

// Analysis cell grid: one cell is a 10x10 block of half-resolution pixels
// (20x20 source pixels).  Every "一格" in the acceptance rules is one cell.
export const GRID_COLS = 96;
export const GRID_ROWS = 54;
export const CELL_PX_W = PREVIEW_WIDTH / GRID_COLS; // 10
export const CELL_PX_H = PREVIEW_HEIGHT / GRID_ROWS; // 10
export const GRID_CELL_COUNT = GRID_COLS * GRID_ROWS; // 5184

// The frozen moment used by the canonical 定版窗口 (42.0 s on the film clock).
export const SIGN_OFF_FRAME = 42 * TRIAL_FPS; // 1008
export const SIGN_OFF_TIME_SEC = SIGN_OFF_FRAME / TRIAL_FPS; // 42

// Candidate 签样点 spread across the whole 90 s reel (seconds -> frames).
export const SIGN_OFF_POINTS_SEC = [4, 11, 19, 27, 34, 42, 51, 60, 68, 77, 86];
export const SIGN_OFF_POINTS = SIGN_OFF_POINTS_SEC.map((s) => Math.round(s * TRIAL_FPS));

// The two brightness sample versions (两套亮度样片).
export const VERSION_LAMP = 'lamp-detail'; // 留住壁灯细节
export const VERSION_PLATE = 'plate-strokes'; // 抠清暗部门牌笔画
export const VERSION_IDS = [VERSION_LAMP, VERSION_PLATE];

export const VERSION_META = {
  [VERSION_LAMP]: {
    id: VERSION_LAMP,
    label: '壁灯细节版',
    shortLabel: '留灯版',
    purpose: '高光保护色调：留住壁灯灯芯与灯面细节，抑制饱和扩散',
    accent: '#ffb454',
  },
  [VERSION_PLATE]: {
    id: VERSION_PLATE,
    label: '门牌笔画版',
    shortLabel: '抠字版',
    purpose: '暗部提亮曲线：把门牌深处笔画拉到可辨认，同时肩部保护灯芯',
    accent: '#6ea1ff',
  },
};

// Hard acceptance thresholds copied from the task statement.
export const EXPOSURE_ROUNDTRIP_TOLERANCE_PCT = 1.0; // 暗部门牌亮度差距必须 < 1%
export const MASKED_CELL_MIN_CLEAR_DROP_PCT = 25.0; // 真遮一笔时该格必须明显掉落
export const PREVIEW_P95_BUDGET_MS = 220; // 拖到任意签样点 P95 <= 220 ms
export const QUAD_CORE_BUDGET = 4; // 四核处理预算

// 8-bit clipping / legibility calibration used by the final-window metrics.
export const SATURATION_Q = 252; // q >= 252/255 counts as a saturated (clipped) cell
export const STROKE_MIN_DELTA_Q = 18; // stroke mean must separate from plate ground
export const STROKE_MIN_WEBER = 0.6; // ...and satisfy the calibrated contrast ratio

// Deterministic acquisition chain for the exposure-doubling check.  The chain
// is linear in exposure * radiance; the calibration step divides out dark,
// gain and the exposure ratio so the doubled take lands back on the original
// scale (折算回原刻度).
export const ACQUISITION_CHAIN = {
  darkCounts: 128,
  gainCountsPerRadianceUnit: 1200,
  readNoiseCounts: 0.7,
  photonNoiseFraction: 0.0004,
};

// Opaque cover over a physically masked stroke (the negative-control fixture).
export const MASK_TRANSMITTANCE = 0.02;
export const MASK_PROBE_STROKE_ID = 'DP-S5'; // the compact centre vertical stroke

// Known-transmittance gray chart (已知透射率灰片), six calibrated patches.
export const GRAY_CHART_ID = 'GC-TRANSMITTANCE-06';
export const GRAY_CHART_PATCHES = [
  { id: 'GC1', label: '灰片 4%', transmittance: 0.04 },
  { id: 'GC2', label: '灰片 10%', transmittance: 0.10 },
  { id: 'GC3', label: '灰片 25%', transmittance: 0.25 },
  { id: 'GC4', label: '灰片 50%', transmittance: 0.50 },
  { id: 'GC5', label: '灰片 75%', transmittance: 0.75 },
  { id: 'GC6', label: '灰片 96%', transmittance: 0.96 },
];

// Two PHYSICAL TRANSMISSION SAMPLES (两张实物透射样片) with their calibrated
// acceptance bands on the canonical half-resolution analysis grid.
//   TS-LAMP-01  -> lamp-core saturated CELL AREA band (equal-area grid cells)
//   TS-PLATE-01 -> recognizable doorplate stroke COUNT band (of 8 strokes)
export const PHYSICAL_SAMPLES = [
  {
    id: 'TS-LAMP-01',
    kind: 'lamp-core-transmission',
    label: '壁灯灯芯实物透射样片',
    refLabel: '灯芯饱和面积标定',
    metricKey: 'lampCoreSaturatedCells',
    metricLabel: '灯芯饱和格数（面积）',
    range: [24, 128],
    nominal: 72,
    unit: 'cells@96x54',
    sourceAreaPerCellPx: (SOURCE_WIDTH / GRID_COLS) * (SOURCE_HEIGHT / GRID_ROWS), // 400 source px
    halfResAreaPerCellPx: CELL_PX_W * CELL_PX_H, // 100 half-res px
  },
  {
    id: 'TS-PLATE-01',
    kind: 'doorplate-strokes',
    label: '门牌笔画实物透射样片',
    refLabel: '可辨认门牌笔画标定',
    metricKey: 'recognizableStrokeCount',
    metricLabel: '可辨认门牌笔画数',
    range: [7, 8],
    nominal: 8,
    unit: 'strokes/8',
  },
];

// Cell rectangles on the 96x54 analysis grid (half-open [x0,x1) x [y0,y1)).
export const GEOMETRY = {
  lampBezel: { x0: 10, y0: 6, x1: 86, y1: 44 },
  lampPanel: { x0: 16, y0: 10, x1: 80, y1: 40 }, // 64 x 30 = 1920 cells
  lampCore: { x0: 40, y0: 18, x1: 56, y1: 32 }, // 16 x 14 = 224 cells (灯芯 ROI)
  coreHot: { x0: 45, y0: 22, x1: 51, y1: 28 }, // 6 x 6 = 36 hottest cells
  doorplate: { x0: 28, y0: 43, x1: 68, y1: 52 }, // 40 x 9 = 360 cells (门牌 ROI)
};

export const REGION = {
  BACKGROUND: 0,
  LAMP_BEZEL: 1,
  LAMP_PANEL: 2,
  LAMP_CORE: 3,
  CORE_HOT: 4,
  PLATE_GROUND: 5,
  PLATE_STROKE: 6,
};

// Eight strokes of the doorplate glyph, defined as axis-aligned cell segments
// inside the doorplate rect (absolute grid coordinates).  `radiance` is the
// true linear brightness of the painted/engraved stroke under the scene
// illumination; the plate-ground radiance is ~0.02.
export const STROKE_DEFS = [
  { id: 'DP-S1', label: '门牌笔画 1 · 上横', rect: { x0: 32, y0: 44, x1: 63, y1: 45 }, radiance: 0.086 },
  { id: 'DP-S2', label: '门牌笔画 2 · 左竖', rect: { x0: 32, y0: 44, x1: 34, y1: 51 }, radiance: 0.079 },
  { id: 'DP-S3', label: '门牌笔画 3 · 右竖', rect: { x0: 60, y0: 44, x1: 62, y1: 51 }, radiance: 0.083 },
  { id: 'DP-S4', label: '门牌笔画 4 · 中横', rect: { x0: 34, y0: 47, x1: 60, y1: 48 }, radiance: 0.071 },
  { id: 'DP-S5', label: '门牌笔画 5 · 中竖', rect: { x0: 46, y0: 45, x1: 48, y1: 51 }, radiance: 0.076 },
  { id: 'DP-S6', label: '门牌笔画 6 · 下横', rect: { x0: 32, y0: 50, x1: 63, y1: 51 }, radiance: 0.067 },
  { id: 'DP-S7', label: '门牌笔画 7 · 左短竖', rect: { x0: 40, y0: 48, x1: 42, y1: 50 }, radiance: 0.061 },
  { id: 'DP-S8', label: '门牌笔画 8 · 右短竖', rect: { x0: 54, y0: 48, x1: 56, y1: 50 }, radiance: 0.058 },
];
export const TOTAL_STROKES = STROKE_DEFS.length; // 8

// ----------------------------------------------------------------------------
// Small helpers
// ----------------------------------------------------------------------------

export function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function mean(values) {
  if (values.length === 0) return null;
  let s = 0;
  for (let i = 0; i < values.length; i++) s += values[i];
  return s / values.length;
}

export function meanIndices(arr, indices) {
  if (indices.length === 0) return null;
  let s = 0;
  for (const i of indices) s += arr[i];
  return s / indices.length;
}

export function relativeGapPct(a, b) {
  const denom = Math.abs(b) < 1e-12 ? 1e-12 : Math.abs(b);
  return (Math.abs(a - b) / denom) * 100;
}

export function percentileNearestRank(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const rank = Math.ceil((p / 100) * sortedAsc.length) - 1;
  return sortedAsc[Math.max(0, Math.min(sortedAsc.length - 1, rank))];
}

export function cellIdAt(col, row) {
  return `c${col}-r${row}`;
}

function rectCells(rect, cols) {
  const out = [];
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) out.push(y * cols + x);
  }
  return out;
}

function insideRect(x, y, r) {
  return x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1;
}

// Monotone piecewise-linear tone curve through [input, output] control points.
export function makeToneCurve(points) {
  const pts = [...points].sort((a, b) => a[0] - b[0]);
  return function curve(x) {
    if (x <= pts[0][0]) return pts[0][1];
    const last = pts[pts.length - 1];
    if (x >= last[0]) return last[1];
    for (let k = 0; k < pts.length - 1; k++) {
      const [x0, y0] = pts[k];
      const [x1, y1] = pts[k + 1];
      if (x >= x0 && x <= x1) {
        const t = (x - x0) / (x1 - x0 || 1);
        return y0 + (y1 - y0) * t;
      }
    }
    return last[1];
  };
}

// ----------------------------------------------------------------------------
// Deterministic fragment scene at one film moment (one shared grid for both
// versions, so the finalize window really reviews the SAME frame).
// ----------------------------------------------------------------------------

// Highlight-protective grade for the lamp version: the lamp stays exposed for
// its detail (shoulder rolls off the hot core instead of clipping the panel),
// while the dark doorplate is left near the black floor.
export const LAMP_TONE_POINTS = [
  [0, 0],
  [0.02, 0.01],
  [0.05, 0.03],
  [0.09, 0.06],
  [0.2, 0.16],
  [0.4, 0.36],
  [0.7, 0.64],
  [1.0, 0.82],
  [1.3, 0.91],
  [1.6, 0.965],
  [1.8, 0.99],
  [1.95, 1.0],
];

// Shadow-pull grade for the plate version: dark doorplate values are lifted
// through a steep toe so stroke cells separate from the plate ground; a long
// shoulder keeps the lamp core from spreading into an oversized clip blob.
export const PLATE_TONE_POINTS = [
  [0, 0],
  [0.012, 0.1],
  [0.025, 0.2],
  [0.05, 0.36],
  [0.075, 0.47],
  [0.12, 0.6],
  [0.3, 0.74],
  [0.6, 0.84],
  [0.9, 0.9],
  [1.2, 0.94],
  [1.5, 0.965],
  [1.7, 0.982],
  [1.9, 1.0],
];

export const TONE_CURVES = {
  [VERSION_LAMP]: makeToneCurve(LAMP_TONE_POINTS),
  [VERSION_PLATE]: makeToneCurve(PLATE_TONE_POINTS),
};

export function buildFragmentGrid(frame = SIGN_OFF_FRAME, options = {}) {
  const cols = options.cols ?? GRID_COLS;
  const rows = options.rows ?? GRID_ROWS;
  if (cols !== GRID_COLS || rows !== GRID_ROWS) {
    throw new Error('the canonical version-selection grid is 96x54 (half-res 1080p cell grid)');
  }
  const n = cols * rows;
  const radiance = new Float64Array(n);
  const region = new Uint8Array(n);
  const strokeOf = new Int16Array(n); // 1..8 stroke ordinal, 0 = no stroke
  const seed = (options.seed ?? 0x51a7c0de) >>> 0;
  const rng = mulberry32(seed ^ hash32(`fragment-frame:${frame}`));

  // Slow deterministic lamp flicker across the reel; the canonical sign-off
  // frame sits on a stable level.
  const flicker = 1 + 0.012 * Math.sin(frame / 13.7) + 0.006 * Math.sin(frame / 3.1);

  const strokeCellSets = STROKE_DEFS.map((s) => rectCells(s.rect, cols));
  const strokeCellOwner = new Map();
  strokeCellSets.forEach((cells, ordinal) => {
    for (const i of cells) strokeCellOwner.set(i, ordinal + 1);
  });

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const dx = (x / cols - 0.5) * 2;
      const dy = (y / rows - 0.5) * 2;
      const vignette = 1 - 0.22 * Math.min(1, dx * dx + dy * dy);

      // Lab background / fragmented-film base.
      let r = 0.016 * vignette + rng() * 0.004;
      let reg = REGION.BACKGROUND;

      if (insideRect(x, y, GEOMETRY.doorplate)) {
        r = 0.02 + rng() * 0.006; // dark doorplate ground
        reg = REGION.PLATE_GROUND;
      }
      if (insideRect(x, y, GEOMETRY.lampBezel)) {
        r = 0.045 + rng() * 0.02; // dark fixture housing
        reg = REGION.LAMP_BEZEL;
      }
      if (insideRect(x, y, GEOMETRY.lampPanel)) {
        const lx = (x - GEOMETRY.lampPanel.x0) / (GEOMETRY.lampPanel.x1 - GEOMETRY.lampPanel.x0);
        const ly = (y - GEOMETRY.lampPanel.y0) / (GEOMETRY.lampPanel.y1 - GEOMETRY.lampPanel.y0);
        const d = Math.min(1, (lx - 0.5) ** 2 * 2 + (ly - 0.5) ** 2 * 2);
        const radial = 1 - 0.28 * d;
        r = (0.62 + 0.38 * radial) * flicker; // 0.62 .. 1.00
        reg = REGION.LAMP_PANEL;
      }
      if (insideRect(x, y, GEOMETRY.lampCore)) {
        const lx = (x - GEOMETRY.lampCore.x0) / (GEOMETRY.lampCore.x1 - GEOMETRY.lampCore.x0);
        const ly = (y - GEOMETRY.lampCore.y0) / (GEOMETRY.lampCore.y1 - GEOMETRY.lampCore.y0);
        const d = Math.min(1, (lx - 0.5) ** 2 * 2 + (ly - 0.5) ** 2 * 2);
        const radial = 1 - 0.55 * d;
        r = (1.05 + 0.85 * radial) * flicker; // ~1.43 .. 1.90
        reg = REGION.LAMP_CORE;
      }
      if (insideRect(x, y, GEOMETRY.coreHot)) {
        r = 1.75 + rng() * 0.15; // the physical lamp's hottest wick centre
        reg = REGION.CORE_HOT;
      }

      const owner = strokeCellOwner.get(i);
      if (owner) {
        const def = STROKE_DEFS[owner - 1];
        r = def.radiance * (0.94 + rng() * 0.12); // stroke paint micro-texture
        strokeOf[i] = owner;
        reg = REGION.PLATE_STROKE;
      }

      radiance[i] = r;
      region[i] = reg;
    }
  }

  return {
    kind: 'fragment-cell-grid',
    workflowId: WORKFLOW_ID,
    frame,
    fps: TRIAL_FPS,
    tSec: Number((frame / TRIAL_FPS).toFixed(4)),
    cols,
    rows,
    count: n,
    seed,
    radiance,
    region,
    strokeOf,
    geometry: GEOMETRY,
    strokes: STROKE_DEFS.map((def, k) => ({
      ...def,
      ordinal: k + 1,
      cellIndices: strokeCellSets[k],
    })),
    plateGroundIndices: collectPlateGroundIndices(region, strokeOf),
    lampCoreIndices: rectCells(GEOMETRY.lampCore, cols),
    lampPanelIndices: rectCells(GEOMETRY.lampPanel, cols),
  };
}

function collectPlateGroundIndices(region, strokeOf) {
  const out = [];
  for (let i = 0; i < region.length; i++) {
    if (region[i] === REGION.PLATE_GROUND && strokeOf[i] === 0) out.push(i);
  }
  return out;
}

// ----------------------------------------------------------------------------
// Exposure acquisition + scale-back (the gray-chart / exposure-bias check).
// ----------------------------------------------------------------------------

// Simulate one acquisition of the fragment grid through the deterministic
// sensor chain and calibrate the readings BACK to the original radiance scale.
// exposureMultiplier=2 doubles integration/exposure; because the calibration
// divides by gain * exposureMultiplier, the returned values are already on
// the 1x scale (折算回原刻度).  maskStrokeId applies an opaque physical cover
// over one stroke for the negative-control probe.
export function acquireOnOriginalScale(grid, options = {}) {
  const exposureMultiplier = options.exposureMultiplier ?? 1;
  const maskStrokeId = options.maskStrokeId ?? null;
  const noise = options.noise !== false;
  const chain = options.chain ?? ACQUISITION_CHAIN;
  const n = grid.count;
  const out = new Float64Array(n);
  const maskOrdinal = maskStrokeId
    ? (STROKE_DEFS.findIndex((s) => s.id === maskStrokeId) + 1)
    : 0;
  if (maskStrokeId && maskOrdinal === 0) throw new Error(`unknown masked stroke ${maskStrokeId}`);
  const rng = mulberry32(
    (options.seed ?? hash32(`${grid.frame}:${exposureMultiplier}:${maskStrokeId || 'clean'}`)) >>> 0,
  );

  for (let i = 0; i < n; i++) {
    let r = grid.radiance[i];
    if (maskOrdinal && grid.strokeOf[i] === maskOrdinal) r *= MASK_TRANSMITTANCE;
    let raw = chain.darkCounts + chain.gainCountsPerRadianceUnit * exposureMultiplier * r;
    if (noise) {
      raw += gaussian(rng) * chain.readNoiseCounts;
      raw += gaussian(rng) * raw * chain.photonNoiseFraction;
    }
    raw = Math.max(0, Math.round(raw));
    out[i] = (raw - chain.darkCounts) / (chain.gainCountsPerRadianceUnit * exposureMultiplier);
  }
  return out;
}

// Measure the known-transmittance gray chart at one exposure setting.  Each
// patch is averaged over a small deterministic virtual cell set so read noise
// averages out, mirroring a multi-cell patch measurement.
export function measureGrayChartPatches(options = {}) {
  const exposureMultiplier = options.exposureMultiplier ?? 1;
  const patchCells = options.patchCells ?? 64;
  const chain = options.chain ?? ACQUISITION_CHAIN;
  return GRAY_CHART_PATCHES.map((patch, k) => {
    const rng = mulberry32(hash32(`gray:${patch.id}:${exposureMultiplier}`) ^ 0x9e3779b9);
    let sum = 0;
    for (let c = 0; c < patchCells; c++) {
      let raw = chain.darkCounts + chain.gainCountsPerRadianceUnit * exposureMultiplier * patch.transmittance;
      raw += gaussian(rng) * chain.readNoiseCounts;
      raw += gaussian(rng) * raw * chain.photonNoiseFraction;
      raw = Math.max(0, Math.round(raw));
      sum += (raw - chain.darkCounts) / (chain.gainCountsPerRadianceUnit * exposureMultiplier);
    }
    const value = sum / patchCells; // already scaled back to the 1x scale
    return { ...patch, measuredOnOriginalScale: Number(value.toFixed(6)) };
  });
}

function evaluateGrayChartPair() {
  const at1 = measureGrayChartPatches({ exposureMultiplier: 1 });
  const at2 = measureGrayChartPatches({ exposureMultiplier: 2 });
  const patches = at1.map((p1, k) => {
    const p2 = at2[k];
    const gapPct = relativeGapPct(p2.measuredOnOriginalScale, p1.measuredOnOriginalScale);
    // Linearity against the KNOWN transmittance: fit a single scale across all
    // patches inside the pair evaluation below; here report per-patch ratio.
    return {
      id: p1.id,
      label: p1.label,
      transmittance: p1.transmittance,
      valueAt1x: p1.measuredOnOriginalScale,
      valueAt2xScaled: p2.measuredOnOriginalScale,
      roundTripGapPct: Number(gapPct.toFixed(5)),
      gapPass: gapPct < EXPOSURE_ROUNDTRIP_TOLERANCE_PCT,
    };
  });
  // Known-transmittance linearity of the averaged 1x chain.
  const scale = mean(patches.map((p) => p.valueAt1x / p.transmittance));
  let maxLinearityErrorPct = 0;
  for (const p of patches) {
    const expected = scale * p.transmittance;
    maxLinearityErrorPct = Math.max(
      maxLinearityErrorPct,
      relativeGapPct(p.valueAt1x, expected),
    );
  }
  const maxRoundTripGapPct = Math.max(...patches.map((p) => p.roundTripGapPct));
  return {
    chartId: GRAY_CHART_ID,
    patches,
    maxRoundTripGapPct: Number(maxRoundTripGapPct.toFixed(5)),
    maxLinearityErrorPct: Number(maxLinearityErrorPct.toFixed(4)),
    roundTripPass: patches.every((p) => p.gapPass) && maxRoundTripGapPct < EXPOSURE_ROUNDTRIP_TOLERANCE_PCT,
    linearityPass: maxLinearityErrorPct <= 0.5,
  };
}

// Full pre-sign gray-chart verification for one fragment moment:
//   (a) gray-chart exposure doubling round-trip + known-τ linearity,
//   (b) the headline dark-doorplate brightness gap (< 1%),
//   (c) the physical-mask negative control (one stroke covered -> cell drops).
export function runGrayChartExposureCheck(options = {}) {
  const frame = options.frame ?? SIGN_OFF_FRAME;
  const tolerancePct = options.tolerancePct ?? EXPOSURE_ROUNDTRIP_TOLERANCE_PCT;
  const clearDropPct = options.clearDropPct ?? MASKED_CELL_MIN_CLEAR_DROP_PCT;
  const grid = options.grid ?? buildFragmentGrid(frame);

  const chart = evaluateGrayChartPair();

  const take1 = acquireOnOriginalScale(grid, { exposureMultiplier: 1, seed: 0x1111 });
  const take2 = acquireOnOriginalScale(grid, { exposureMultiplier: 2, seed: 0x2222 });

  // Dark doorplate estimate = mean calibrated brightness over the whole plate
  // ROI (ground + strokes), exactly the "暗部门牌估出来的亮度" in the rule.
  const plateIndices = rectCells(GEOMETRY.doorplate, grid.cols);
  const doorplateAt1 = meanIndices(take1, plateIndices);
  const doorplateAt2Scaled = meanIndices(take2, plateIndices);
  const doorplateGapPct = Number(relativeGapPct(doorplateAt2Scaled, doorplateAt1).toFixed(5));
  const doorplatePass = doorplateGapPct < tolerancePct; // STRICTLY below 1%

  // Also report the worst single-cell round-trip gap for diagnostics (the
  // acceptance metric is the region brightness estimate above).
  let maxCellGapPct = 0;
  for (const i of plateIndices) {
    maxCellGapPct = Math.max(maxCellGapPct, relativeGapPct(take2[i], take1[i]));
  }

  // ---- Negative control: physically mask one real stroke -------------------
  const strokeDef = STROKE_DEFS.find((s) => s.id === MASK_PROBE_STROKE_ID);
  const masked = acquireOnOriginalScale(grid, {
    exposureMultiplier: 1,
    maskStrokeId: MASK_PROBE_STROKE_ID,
    seed: 0x3333,
  });
  const probeCells = grid.strokes.find((s) => s.id === MASK_PROBE_STROKE_ID).cellIndices;
  const beforeStrokeMean = meanIndices(take1, probeCells);
  const afterStrokeMean = meanIndices(masked, probeCells);
  const strokeDropPct = Number(((beforeStrokeMean - afterStrokeMean) / beforeStrokeMean * 100).toFixed(3));

  // The single clearest cell of the covered stroke must itself fall sharply.
  let bestCell = null;
  for (const i of probeCells) {
    const drop = ((take1[i] - masked[i]) / Math.abs(take1[i]) * 100);
    if (!bestCell || drop > bestCell.dropPct) {
      bestCell = {
        index: i,
        cellId: cellIdAt(i % grid.cols, Math.floor(i / grid.cols)),
        before: Number(take1[i].toFixed(5)),
        after: Number(masked[i].toFixed(5)),
        dropPct: Number(drop.toFixed(3)),
      };
    }
  }
  const cellDropPass = bestCell.dropPct >= clearDropPct;
  const strokeDropPass = strokeDropPct >= clearDropPct;
  const maskedProbe = {
    kind: 'physical-mask-negative-control',
    maskedStrokeId: MASK_PROBE_STROKE_ID,
    maskedStrokeLabel: strokeDef.label,
    maskTransmittance: MASK_TRANSMITTANCE,
    thresholdClearDropPct: clearDropPct,
    strokeMeanBefore: Number(beforeStrokeMean.toFixed(5)),
    strokeMeanAfterMask: Number(afterStrokeMean.toFixed(5)),
    strokeMeanDropPct: strokeDropPct,
    clearestCell: bestCell,
    cellDropDetected: cellDropPass,
    strokeDropDetected: strokeDropPass,
    detected: cellDropPass && strokeDropPass,
  };

  const pass =
    chart.roundTripPass &&
    chart.linearityPass &&
    doorplatePass &&
    maskedProbe.detected;

  return {
    kind: 'gray-chart-exposure-check',
    workflowId: WORKFLOW_ID,
    frame: grid.frame,
    tSec: grid.tSec,
    checkedAt: 'pre-sign-off',
    tolerancePct,
    exposurePair: {
      baseMultiplier: 1,
      doubledMultiplier: 2,
      scaleBackDivisor: 2,
      note: '同一残片曝光翻倍，读数除以曝光比折算回原刻度后比较',
    },
    grayChart: chart,
    doorplate: {
      region: 'doorplate',
      cellCount: plateIndices.length,
      brightnessAt1x: Number(doorplateAt1.toFixed(5)),
      brightnessAt2xScaled: Number(doorplateAt2Scaled.toFixed(5)),
      gapPct: doorplateGapPct,
      maxSingleCellGapPct: Number(maxCellGapPct.toFixed(3)),
      pass: doorplatePass,
      rule: `暗部门牌折算后亮度差距 ${doorplateGapPct}% < ${tolerancePct}%`,
    },
    maskedStrokeProbe: maskedProbe,
    pass,
  };
}

// ----------------------------------------------------------------------------
// Version tone rendering + final-window metrics vs physical samples.
// ----------------------------------------------------------------------------

// Apply one version's tone curve to every cell -> 8-bit q (and linear output).
export function renderVersionQ(grid, versionId) {
  const curve = TONE_CURVES[versionId];
  if (!curve) throw new Error(`unknown version ${versionId}`);
  const q = new Uint8Array(grid.count);
  const out = new Float64Array(grid.count);
  for (let i = 0; i < grid.count; i++) {
    const y = clamp(curve(grid.radiance[i]), 0, 1);
    out[i] = y;
    q[i] = Math.max(0, Math.min(255, Math.round(y * 255)));
  }
  return { versionId, q, out };
}

export function strokeLegibility(grid, rendered, stroke) {
  const q = rendered.q;
  const strokeMean = meanIndices(q, stroke.cellIndices);
  const groundMean = meanIndices(q, grid.plateGroundIndices);
  const deltaQ = strokeMean - groundMean;
  const weber = deltaQ / (groundMean + 18); // floor keeps near-black ground stable
  const recognizable = deltaQ >= STROKE_MIN_DELTA_Q && weber >= STROKE_MIN_WEBER;
  return {
    strokeId: stroke.id,
    label: stroke.label,
    cellCount: stroke.cellIndices.length,
    strokeMeanQ: Number(strokeMean.toFixed(2)),
    plateGroundMeanQ: Number(groundMean.toFixed(2)),
    deltaQ: Number(deltaQ.toFixed(2)),
    weberContrast: Number(weber.toFixed(3)),
    recognizable,
  };
}

export function computeVersionMetrics(grid, rendered) {
  const q = rendered.q;
  const core = grid.lampCoreIndices;
  let saturatedCells = 0;
  for (const i of core) if (q[i] >= SATURATION_Q) saturatedCells++;

  const panel = grid.lampPanelIndices;
  let panelSaturated = 0;
  for (const i of panel) if (q[i] >= SATURATION_Q) panelSaturated++;

  const strokes = grid.strokes.map((s) => strokeLegibility(grid, rendered, s));
  const recognizableStrokeCount = strokes.filter((s) => s.recognizable).length;

  return {
    saturationThresholdQ: SATURATION_Q,
    lampCoreCells: core.length,
    lampCoreSaturatedCells: saturatedCells,
    lampCoreSaturatedFraction: Number((saturatedCells / core.length).toFixed(4)),
    lampCoreSaturatedAreaHalfResPx: saturatedCells * CELL_PX_W * CELL_PX_H,
    lampCoreSaturatedAreaSourcePx: saturatedCells * (SOURCE_WIDTH / GRID_COLS) * (SOURCE_HEIGHT / GRID_ROWS),
    lampPanelCells: panel.length,
    lampPanelSaturatedCells: panelSaturated,
    lampPanelSaturatedFraction: Number((panelSaturated / panel.length).toFixed(4)),
    recognizableStrokeCount,
    totalStrokes: TOTAL_STROKES,
    strokes,
    meanQ: Number(mean(q).toFixed(2)),
  };
}

export function compareMetricsToSamples(metrics, samples = PHYSICAL_SAMPLES) {
  return samples.map((sample) => {
    const value = metrics[sample.metricKey];
    if (typeof value !== 'number') throw new Error(`sample ${sample.id} references missing metric ${sample.metricKey}`);
    const [lo, hi] = sample.range;
    const withinRange = value >= lo && value <= hi;
    return {
      sampleId: sample.id,
      kind: sample.kind,
      label: sample.label,
      refLabel: sample.refLabel,
      metricKey: sample.metricKey,
      metricLabel: sample.metricLabel,
      value,
      range: [lo, hi],
      unit: sample.unit,
      nominal: sample.nominal,
      withinRange,
      marginToLower: Number((value - lo).toFixed(3)),
      marginToUpper: Number((hi - value).toFixed(3)),
    };
  });
}

// Evaluate ONE version at the shared frozen frame against both physical samples.
export function evaluateVersionAtFrame(grid, versionId, options = {}) {
  const rendered = renderVersionQ(grid, versionId);
  const metrics = computeVersionMetrics(grid, rendered);
  const sampleChecks = compareMetricsToSamples(metrics, options.samples ?? PHYSICAL_SAMPLES);
  const conforms = sampleChecks.every((c) => c.withinRange);
  return {
    versionId,
    label: VERSION_META[versionId].label,
    shortLabel: VERSION_META[versionId].shortLabel,
    purpose: VERSION_META[versionId].purpose,
    accent: VERSION_META[versionId].accent,
    frame: grid.frame,
    tSec: grid.tSec,
    metrics,
    sampleChecks,
    conforms,
    failedSampleIds: sampleChecks.filter((c) => !c.withinRange).map((c) => c.sampleId),
  };
}

// 定版窗口: one frozen film moment, both schemes reviewed side by side and
// checked against the two physical transmission samples.
export function evaluateFinalWindow(options = {}) {
  const frame = options.frame ?? SIGN_OFF_FRAME;
  const grid = options.grid ?? buildFragmentGrid(frame);
  const versions = VERSION_IDS.map((id) => evaluateVersionAtFrame(grid, id, options));
  const compliant = versions.filter((v) => v.conforms);
  const recommendedVersionId = compliant[0]?.versionId ?? null;
  return {
    kind: 'finalize-window',
    workflowId: WORKFLOW_ID,
    frame: grid.frame,
    tSec: grid.tSec,
    fps: grid.fps,
    frozenMomentSharedByBothVersions: true,
    grid: { cols: grid.cols, rows: grid.rows, cells: grid.count, previewWidth: PREVIEW_WIDTH, previewHeight: PREVIEW_HEIGHT },
    physicalSamples: PHYSICAL_SAMPLES,
    versions,
    compliantVersionIds: compliant.map((v) => v.versionId),
    recommendedVersionId,
    // The rule "both metrics must land in the calibration bands" holds for the
    // recommended (deliverable) version.
    allRequiredMetricsInRange: recommendedVersionId != null,
  };
}

export const openFinalizeWindow = evaluateFinalWindow;
export const reviewBothVersions = evaluateFinalWindow;
export function selectCompliantVersion(windowReport) {
  return windowReport.recommendedVersionId;
}

// ----------------------------------------------------------------------------
// Cell-exact sign-off + delivery parity (一格不差、逐格同版).
// ----------------------------------------------------------------------------

// Stable content fingerprint for a signed cell (isomorphic FNV; the Node
// artifact layer additionally attaches SHA-256 via seal.js).
export function cellFingerprint(versionId, frame, index, q) {
  return hash32(`${WORKFLOW_ID}|v${WORKFLOW_VERSION}|${versionId}|f${frame}|i${index}|q${q}`) >>> 0;
}

// Build the ordered per-cell manifest of one version at a frame.
export function buildVersionCells(grid, versionId) {
  const rendered = renderVersionQ(grid, versionId);
  const cells = new Array(grid.count);
  for (let i = 0; i < grid.count; i++) {
    const col = i % grid.cols;
    const row = Math.floor(i / grid.cols);
    const q = rendered.q[i];
    cells[i] = {
      index: i,
      cellId: cellIdAt(col, row),
      col,
      row,
      q,
      fingerprint: cellFingerprint(versionId, grid.frame, i, q),
    };
  }
  return cells;
}

// Issue the sign-off record for exactly ONE chosen set (只定了其中一套).
// `enforceConformance` refuses a version whose final-window metrics are out of
// the physical-sample bands; the canonical pipeline signs the compliant set.
export function issueSignOff(grid, windowReport, options = {}) {
  const versionId = options.versionId ?? windowReport.recommendedVersionId;
  if (!VERSION_IDS.includes(versionId)) throw new Error(`cannot sign unknown version ${versionId}`);
  const evaluation = windowReport.versions.find((v) => v.versionId === versionId);
  if (!evaluation) throw new Error(`final window has no evaluation for ${versionId}`);
  if (options.enforceConformance !== false && !evaluation.conforms) {
    throw new Error(
      `版本 ${VERSION_META[versionId].label} 未通过实物透射样片标定范围（失败：${evaluation.failedSampleIds.join(', ')}），不予签发`,
    );
  }
  const grayCheckPass = options.grayCheck ? options.grayCheck.pass : true;
  if (options.requireGrayCheck !== false && options.grayCheck && !grayCheckPass) {
    throw new Error('灰片曝光复核未通过，不能进入签样签发');
  }

  const cells = buildVersionCells(grid, versionId);
  const signedAt = options.signedAt ?? '2026-12-10T00:00:00.000Z';
  const signer = options.signer ?? '修复师（Restorer）';
  const signOffId = options.signOffId ?? `SIGNOFF-${versionId}-f${grid.frame}`;

  return {
    kind: 'version-sign-off',
    workflowId: WORKFLOW_ID,
    signOffId,
    revision: 1,
    signedAt,
    signer,
    frame: grid.frame,
    tSec: grid.tSec,
    // Exactly one set is signed in the single-selection case.
    signedVersionIds: [versionId],
    versionId,
    versionLabel: VERSION_META[versionId].label,
    exposurePeriodId: options.exposurePeriodId ?? 'EP-90S-1080P-01',
    sharedExposurePeriod: true,
    grayCheckPass,
    calibrationConformance: {
      conforms: evaluation.conforms,
      sampleChecks: evaluation.sampleChecks,
    },
    cellGrid: { cols: grid.cols, rows: grid.rows, cellCount: cells.length },
    cellFingerprintAlgorithm: 'fnv1a32-isomorphic',
    cells,
    cellCount: cells.length,
  };
}

export const signVersion = issueSignOff;
export const issueVersionSignOff = issueSignOff;

// The delivered master 成片 is a copy of the signed set, cell by cell.
export function buildDeliveryMaster(grid, signOff) {
  const versionId = signOff.versionId;
  const cells = buildVersionCells(grid, versionId);
  return {
    kind: 'delivery-master',
    deliveryId: `DELIVERY-${signOff.signOffId}`,
    signOffId: signOff.signOffId,
    versionId,
    versionLabel: signOff.versionLabel,
    frame: signOff.frame,
    tSec: signOff.tSec,
    signedVersionIds: [...signOff.signedVersionIds],
    raster: {
      sourceWidth: SOURCE_WIDTH,
      sourceHeight: SOURCE_HEIGHT,
      previewScale: PREVIEW_SCALE,
      width: PREVIEW_WIDTH,
      height: PREVIEW_HEIGHT,
      gridCols: GRID_COLS,
      gridRows: GRID_ROWS,
    },
    cellCount: cells.length,
    cells,
  };
}

export const buildDelivery = buildDeliveryMaster;

// Exact parity check between a delivered master and the signed set.  Every
// cell index / id / q / fingerprint must match; returns the first mismatches.
export function verifyDeliveryParity(delivery, signOff, { maxMismatches = 20 } = {}) {
  const signedCells = signOff.cells;
  const deliveredCells = delivery.cells;
  const mismatches = [];
  if (delivery.versionId !== signOff.versionId) {
    mismatches.push({ kind: 'version', expected: signOff.versionId, actual: delivery.versionId });
  }
  if (delivery.signOffId !== signOff.signOffId) {
    mismatches.push({ kind: 'signOffId', expected: signOff.signOffId, actual: delivery.signOffId });
  }
  if (deliveredCells.length !== signedCells.length) {
    mismatches.push({ kind: 'cellCount', expected: signedCells.length, actual: deliveredCells.length });
  }
  const n = Math.min(deliveredCells.length, signedCells.length);
  let compared = 0;
  for (let i = 0; i < n; i++) {
    const d = deliveredCells[i];
    const s = signedCells[i];
    compared++;
    const problems = [];
    if (d.index !== s.index) problems.push(`index ${d.index} != ${s.index}`);
    if (d.cellId !== s.cellId) problems.push(`cellId ${d.cellId} != ${s.cellId}`);
    if (d.q !== s.q) problems.push(`q ${d.q} != ${s.q}`);
    if (d.fingerprint !== s.fingerprint) problems.push('fingerprint mismatch');
    if (problems.length) {
      mismatches.push({
        index: i,
        cellId: s.cellId,
        expectedQ: s.q,
        actualQ: d.q,
        reasons: problems,
      });
      if (mismatches.length >= maxMismatches) break;
    }
  }
  const exact = mismatches.length === 0 && deliveredCells.length === signedCells.length;
  return {
    kind: 'delivery-parity',
    signOffId: signOff.signOffId,
    deliveryId: delivery.deliveryId,
    signedVersionId: signOff.versionId,
    deliveredVersionId: delivery.versionId,
    comparedCells: compared,
    signedCellCount: signedCells.length,
    deliveredCellCount: deliveredCells.length,
    mismatchCount: countAllMismatches(delivery, signOff),
    mismatches,
    exactCellForCellSameVersion: exact,
    pass: exact,
  };
}

function countAllMismatches(delivery, signOff) {
  const n = Math.min(delivery.cells.length, signOff.cells.length);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (delivery.cells[i].q !== signOff.cells[i].q || delivery.cells[i].fingerprint !== signOff.cells[i].fingerprint) {
      count++;
    }
  }
  if (delivery.cells.length !== signOff.cells.length) count += Math.abs(delivery.cells.length - signOff.cells.length);
  return count;
}

// Recompute the expected signed version straight from the deterministic scene
// and compare against a delivery (stronger than comparing two manifests).
export function verifyDeliveryAgainstScene(delivery, frame = SIGN_OFF_FRAME) {
  const grid = buildFragmentGrid(frame);
  const expected = buildVersionCells(grid, delivery.versionId);
  const parity = verifyDeliveryParity(
    { ...delivery, cells: delivery.cells },
    { signOffId: delivery.signOffId, versionId: delivery.versionId, cells: expected },
  );
  return { ...parity, checkedAgainst: 'deterministic-fragment-scene', frame };
}

// ----------------------------------------------------------------------------
// Half-resolution dual-scheme preview raster + seek latency benchmark (P95).
// ----------------------------------------------------------------------------

// Rasterize a q cell grid into a real RGBA buffer at the half-res size by
// filling each cell's block (10x10).  Works in Node (PNG endpoint) and the
// browser (putImageData / ImageData).
export function rasterizeCellQ(q, options = {}) {
  const cols = options.cols ?? GRID_COLS;
  const rows = options.rows ?? GRID_ROWS;
  const width = options.width ?? PREVIEW_WIDTH;
  const height = options.height ?? PREVIEW_HEIGHT;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const blockW = width / cols;
  const blockH = height / rows;
  for (let r = 0; r < rows; r++) {
    const y0 = Math.round(r * blockH);
    const y1 = Math.round((r + 1) * blockH);
    for (let c = 0; c < cols; c++) {
      const v = q[r * cols + c];
      const yv = v;
      const x0 = Math.round(c * blockW);
      const x1 = Math.round((c + 1) * blockW);
      for (let y = y0; y < y1; y++) {
        let p = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++) {
          rgba[p] = yv;
          rgba[p + 1] = yv;
          rgba[p + 2] = yv;
          rgba[p + 3] = 255;
          p += 4;
        }
      }
    }
  }
  return rgba;
}

// One interactive seek: rebuild the shared frame grid and render BOTH schemes
// at half resolution.  Returns per-stage timings plus the total seek latency.
export function seekDualPreview(frame, options = {}) {
  const withRaster = options.raster !== false;
  const t0 = nowMs();
  const grid = buildFragmentGrid(frame);
  const tGrid = nowMs();
  const lamp = renderVersionQ(grid, VERSION_LAMP);
  const plate = renderVersionQ(grid, VERSION_PLATE);
  const tTone = nowMs();
  let lampRgba = null;
  let plateRgba = null;
  if (withRaster) {
    lampRgba = rasterizeCellQ(lamp.q);
    plateRgba = rasterizeCellQ(plate.q);
  }
  const tEnd = nowMs();
  return {
    frame,
    tSec: Number((frame / TRIAL_FPS).toFixed(4)),
    latencyMs: Number((tEnd - t0).toFixed(3)),
    gridBuildMs: Number((tGrid - t0).toFixed(3)),
    toneMs: Number((tTone - tGrid).toFixed(3)),
    rasterMs: Number((tEnd - tTone).toFixed(3)),
    width: PREVIEW_WIDTH,
    height: PREVIEW_HEIGHT,
    schemes: {
      [VERSION_LAMP]: { q: lamp.q, rgba: lampRgba },
      [VERSION_PLATE]: { q: plate.q, rgba: plateRgba },
    },
  };
}

// Deterministic drag/seek point list: every annotated sign-off point plus a
// fixed spread of arbitrary frames across the 90 s reel.
export function defaultSeekPoints(count = 101) {
  const points = [...SIGN_OFF_POINTS];
  const seen = new Set(points);
  let x = 0x5eee;
  while (points.length < count) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const f = x % TRIAL_FRAME_COUNT;
    if (!seen.has(f)) {
      seen.add(f);
      points.push(f);
    }
  }
  return points.slice(0, count).sort((a, b) => a - b);
}

// Measure seek latency across drag positions and report P50/P95/P99 vs the
// 220 ms interactive budget.  Warm-up seeks are excluded from the statistics.
export function runPreviewLatencyBenchmark(options = {}) {
  const points = options.points ?? defaultSeekPoints(options.sampleCount ?? 101);
  const warmup = options.warmup ?? 5;
  const budgetP95Ms = options.budgetP95Ms ?? PREVIEW_P95_BUDGET_MS;
  const raster = options.raster !== false;

  for (let i = 0; i < warmup; i++) seekDualPreview(points[i % points.length], { raster });

  const samples = [];
  for (const frame of points) {
    const s = seekDualPreview(frame, { raster });
    samples.push({
      frame,
      tSec: s.tSec,
      atSignOffPoint: SIGN_OFF_POINTS.includes(frame),
      latencyMs: s.latencyMs,
      gridBuildMs: s.gridBuildMs,
      toneMs: s.toneMs,
      rasterMs: s.rasterMs,
    });
  }
  const lat = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
  const p50 = Number(percentileNearestRank(lat, 50).toFixed(3));
  const p95 = Number(percentileNearestRank(lat, 95).toFixed(3));
  const p99 = Number(percentileNearestRank(lat, 99).toFixed(3));
  const max = Number(lat[lat.length - 1].toFixed(3));
  const meanMs = Number(mean(lat).toFixed(3));
  const signOffSamples = samples.filter((s) => s.atSignOffPoint).map((s) => s.latencyMs);
  const signOffP95 = signOffSamples.length
    ? Number(percentileNearestRank([...signOffSamples].sort((a, b) => a - b), 95).toFixed(3))
    : null;

  return {
    kind: 'half-res-dual-preview-seek-latency',
    workflowId: WORKFLOW_ID,
    trial: { fps: TRIAL_FPS, durationSec: TRIAL_DURATION_SEC, frameCount: TRIAL_FRAME_COUNT, source: `${SOURCE_WIDTH}x${SOURCE_HEIGHT}` },
    preview: { scale: PREVIEW_SCALE, width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT, gridCols: GRID_COLS, gridRows: GRID_ROWS, schemes: VERSION_IDS.length },
    coreBudget: QUAD_CORE_BUDGET,
    samples: samples.length,
    warmup,
    rasterized: raster,
    latency: {
      meanMs,
      p50Ms: p50,
      p95Ms: p95,
      p99Ms: p99,
      maxMs: max,
      signOffPointP95Ms: signOffP95,
    },
    budgetP95Ms,
    pass: p95 <= budgetP95Ms,
    // Per-seek rows are retained so a checker can re-derive any percentile.
    seeks: samples,
  };
}

export const benchmarkHalfResDualPreview = runPreviewLatencyBenchmark;
export function measureSeekP95(options) {
  const r = runPreviewLatencyBenchmark(options);
  return { p95Ms: r.latency.p95Ms, budgetP95Ms: r.budgetP95Ms, pass: r.pass, report: r };
}

// ----------------------------------------------------------------------------
// One-call canonical workflow used by the generation script / HTTP API.
// ----------------------------------------------------------------------------

export function runVersionSelectionPipeline(options = {}) {
  const frame = options.frame ?? SIGN_OFF_FRAME;
  const grayCheck = runGrayChartExposureCheck({ frame, grid: options.grid });
  const finalWindow = evaluateFinalWindow({ frame });
  const signedVersionId = options.signVersion ?? finalWindow.recommendedVersionId;
  if (!signedVersionId) {
    throw new Error('no version satisfies both physical-sample calibration bands; cannot sign');
  }
  const grid = options.grid ?? buildFragmentGrid(frame);
  const signOff = issueSignOff(grid, finalWindow, {
    versionId: signedVersionId,
    grayCheck,
    enforceConformance: options.enforceConformance !== false,
  });
  const delivery = buildDeliveryMaster(grid, signOff);
  const parity = verifyDeliveryParity(delivery, signOff);

  // Explicit negative control: a delivery built from the OTHER signed set must
  // diverge cell-by-cell (the workflow never silently swaps versions).
  const otherVersionId = VERSION_IDS.find((id) => id !== signedVersionId);
  const otherCells = buildVersionCells(grid, otherVersionId);
  const crossParity = verifyDeliveryParity(
    { deliveryId: 'DELIVERY-CROSS-CHECK', signOffId: signOff.signOffId, versionId: otherVersionId, cells: otherCells },
    signOff,
  );

  const latency = options.skipBenchmark
    ? null
    : runPreviewLatencyBenchmark({ points: options.benchmarkPoints, sampleCount: options.benchmarkSampleCount });

  const pass =
    grayCheck.pass &&
    finalWindow.allRequiredMetricsInRange &&
    parity.pass &&
    crossParity.pass === false && // the wrong version MUST be detected
    (latency ? latency.pass : true);

  return {
    kind: WORKFLOW_ID,
    workflowLabel: WORKFLOW_LABEL,
    generatedAt: options.generatedAt ?? null,
    frame,
    tSec: frame / TRIAL_FPS,
    constants: {
      trialFps: TRIAL_FPS,
      trialDurationSec: TRIAL_DURATION_SEC,
      trialFrameCount: TRIAL_FRAME_COUNT,
      sourceWidth: SOURCE_WIDTH,
      sourceHeight: SOURCE_HEIGHT,
      previewWidth: PREVIEW_WIDTH,
      previewHeight: PREVIEW_HEIGHT,
      gridCols: GRID_COLS,
      gridRows: GRID_ROWS,
      exposureRoundtripTolerancePct: EXPOSURE_ROUNDTRIP_TOLERANCE_PCT,
      maskedCellMinClearDropPct: MASKED_CELL_MIN_CLEAR_DROP_PCT,
      previewP95BudgetMs: PREVIEW_P95_BUDGET_MS,
      quadCoreBudget: QUAD_CORE_BUDGET,
    },
    grayCheck,
    finalWindow: {
      ...finalWindow,
      // Strip per-stroke verbosity? keep everything; JSON is small enough.
    },
    selection: {
      versionIds: VERSION_IDS,
      recommendedVersionId: finalWindow.recommendedVersionId,
      signedVersionId,
      signedSetCount: signOff.signedVersionIds.length,
      note: '同一曝光时段两套亮度样片对照后，仅签发标定全过的一套',
    },
    // Full sign-off record (including manifest metadata and cells); API
    // consumers use summarizePipeline to get the cell-free lean view.
    signOff,
    delivery: {
      deliveryId: delivery.deliveryId,
      versionId: delivery.versionId,
      cellCount: delivery.cellCount,
      raster: delivery.raster,
      cells: delivery.cells,
    },
    parity,
    crossVersionNegativeControl: {
      otherVersionId,
      detectedMismatch: crossParity.mismatchCount > 0 || crossParity.pass === false,
      mismatchCellCount: crossParity.mismatchCount,
      pass: crossParity.pass, // expected false
    },
    latency,
    pass,
  };
}

// Convenience summary without the 2x5184 cell arrays (for lightweight APIs).
export function summarizePipeline(report) {
  return {
    kind: report.kind,
    frame: report.frame,
    tSec: report.tSec,
    pass: report.pass,
    grayCheck: {
      pass: report.grayCheck.pass,
      doorplateGapPct: report.grayCheck.doorplate.gapPct,
      tolerancePct: report.grayCheck.tolerancePct,
      grayChartMaxGapPct: report.grayCheck.grayChart.maxRoundTripGapPct,
      maskedCellDropPct: report.grayCheck.maskedStrokeProbe.clearestCell.dropPct,
      maskedDetected: report.grayCheck.maskedStrokeProbe.detected,
    },
    finalWindow: {
      frame: report.finalWindow.frame,
      recommendedVersionId: report.finalWindow.recommendedVersionId,
      versions: report.finalWindow.versions.map((v) => ({
        versionId: v.versionId,
        conforms: v.conforms,
        lampCoreSaturatedCells: v.metrics.lampCoreSaturatedCells,
        lampCoreSaturatedFraction: v.metrics.lampCoreSaturatedFraction,
        recognizableStrokeCount: v.metrics.recognizableStrokeCount,
        sampleChecks: v.sampleChecks.map((c) => ({
          sampleId: c.sampleId,
          value: c.value,
          range: c.range,
          withinRange: c.withinRange,
        })),
      })),
    },
    signOff: {
      signOffId: report.signOff.signOffId,
      versionId: report.signOff.versionId,
      cellCount: report.signOff.cellCount,
    },
    parity: {
      pass: report.parity.pass,
      exactCellForCellSameVersion: report.parity.exactCellForCellSameVersion,
      comparedCells: report.parity.comparedCells,
      mismatchCount: report.parity.mismatchCount,
    },
    crossVersionNegativeControl: report.crossVersionNegativeControl,
    latency: report.latency ? {
      p95Ms: report.latency.latency.p95Ms,
      p50Ms: report.latency.latency.p50Ms,
      maxMs: report.latency.latency.maxMs,
      budgetP95Ms: report.latency.budgetP95Ms,
      pass: report.latency.pass,
      samples: report.latency.samples,
    } : null,
  };
}
