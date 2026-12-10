// ============================================================================
// Joint photometric window - canonical sample scenario.
//
// Timeline convention
// -------------------
//  * Frame index f labels the time slot [f / FPS, (f+1) / FPS) seconds.
//  * An exposure record keyed by start frame f with length L frames integrates
//    source slots [f, f + L).  This makes "the long exposure has not ended"
//    explicit: an LE frame started before the change at b still covers slots
//    at/after b.
//  * A dimming event with startFrame b means slot b is the FIRST frame at the
//    new lamp level (photometer truth uses the same frame clock).
//
// The sample contains exactly:
//  * 6 annotated stable-light records (stable groups G1..G6),
//  * 3 real dimming events E1..E3 with sealed photometer truth,
//  * one full observation gap of camera CAM-B (both exposures),
//  * the tricky E2 geometry: CAM-A long exposure straddles b=1500 while the
//    CAM-A short-exposure stream has already started dropping frames at 1488.
// ============================================================================

import { mulberry32, gaussian, hash32 } from './rng.js';

export const FPS = 60;
export const N_FRAMES = 3600; // 60 s common timeline
export const SEALED_AT = '2026-12-10T00:00:00.000Z';

export const JOINT_UNIT = 'PU'; // joint photometric unit after per-camera calibration

// Lamp level (PU) is piecewise constant; boundaries are the three real dims.
export const LEVEL_PIECES = [
  { from: 0, to: 600, level: 1000.0 },
  { from: 600, to: 1500, level: 620.0 },
  { from: 1500, to: 2100, level: 970.0 },
  { from: 2100, to: N_FRAMES, level: 480.0 },
];

export const EVENTS = [
  {
    id: 'E1',
    startFrame: 600,
    direction: 'dim', // 调暗
    label: '第一次调光（调暗）',
    levelBefore: 1000.0,
    levelAfter: 620.0,
    note: '干净的瞬时调光，四通道均可定位',
  },
  {
    id: 'E2',
    startFrame: 1500,
    direction: 'brighten', // 调亮
    label: '第二次调光（调亮，跨长曝光+短曝光漏帧）',
    levelBefore: 620.0,
    levelAfter: 970.0,
    tricky: true,
    note: 'b=1500 落在 CAM-A 18 帧长曝光积分窗内；CAM-A 短曝光自 1488 起漏帧',
  },
  {
    id: 'E3',
    startFrame: 2100,
    direction: 'dim', // 调暗
    label: '第三次调光（调暗）',
    levelBefore: 970.0,
    levelAfter: 480.0,
    note: '干净的瞬时调光，四通道均可定位',
  },
];

// Six stable-light records.  Ranges are half-open [start,end).  G2 spans the
// CAM-B gap; calibration aggregation ignores missing observations.
export const STABLE_GROUPS = [
  { id: 'stable-01', recordId: 'REC-G1', startFrame: 40, endFrame: 560, phase: 'P0', nominalLevel: 1000.0 },
  { id: 'stable-02', recordId: 'REC-G2', startFrame: 660, endFrame: 1440, phase: 'P1', nominalLevel: 620.0 },
  { id: 'stable-03', recordId: 'REC-G3', startFrame: 1560, endFrame: 2020, phase: 'P2', nominalLevel: 970.0 },
  { id: 'stable-04', recordId: 'REC-G4', startFrame: 2160, endFrame: 2460, phase: 'P3', nominalLevel: 480.0 },
  { id: 'stable-05', recordId: 'REC-G5', startFrame: 2500, endFrame: 2820, phase: 'P3', nominalLevel: 480.0 },
  { id: 'stable-06', recordId: 'REC-G6', startFrame: 2860, endFrame: 3400, phase: 'P3', nominalLevel: 480.0 },
];

// Camera observation holes on the common timeline.
//  - CAM-B loses BOTH exposures for 120 frames (mid-record camera outage).
//  - CAM-A short exposure drops frames across the E2 approach (漏帧).
export const OBSERVATION_HOLES = [
  {
    id: 'HOLE-CAMB-GAP',
    cameraId: 'CAM-B',
    exposures: ['long', 'short'],
    startFrame: 1240,
    endFrame: 1360,
    kind: 'camera_outage',
    label: '二号机 CAM-B 整路观测缺失',
  },
  {
    id: 'HOLE-CAMA-SE-DROP',
    cameraId: 'CAM-A',
    exposures: ['short'],
    startFrame: 1488,
    endFrame: 1512,
    kind: 'frame_drop',
    label: '一号机 CAM-A 短曝光漏帧区间',
    linkedEvent: 'E2',
  },
];

export const CAMERAS = [
  {
    id: 'CAM-A',
    label: '一号机 CAM-A',
    nativeUnit: 'A-cal',
    long: { exposureFrames: 18, key: 'long' },
    short: { exposureFrames: 2, key: 'short' },
  },
  {
    id: 'CAM-B',
    label: '二号机 CAM-B',
    nativeUnit: 'B-cal',
    long: { exposureFrames: 10, key: 'long' },
    short: { exposureFrames: 1, key: 'short' },
  },
];

export const EXPOSURES = ['long', 'short'];

// Physical raw-count model coefficients (the TRUE sensor chain used by the
// generator).  Shipped calibration.json carries small gain errors so the
// measured long/short mean deviation in stable segments is real but <=0.3%.
export const TRUE_CHAIN = {
  'CAM-A/long': { dark: 120.0, gain: 9.6, noisePU: 0.0007, readNoise: 0.9, seed: 0xa101 },
  'CAM-A/short': { dark: 118.0, gain: 9.6, noisePU: 0.0010, readNoise: 0.8, seed: 0xa102 },
  'CAM-B/long': { dark: 124.0, gain: 10.4, noisePU: 0.0006, readNoise: 1.0, seed: 0xb201 },
  'CAM-B/short': { dark: 122.0, gain: 10.4, noisePU: 0.0011, readNoise: 0.8, seed: 0xb202 },
};

// Calibration as delivered to the analysis pipeline (per camera own units,
// then mapped to the joint PU axis).  gainError is the relative coefficient
// error of the shipped calibration vs the true chain.  The resulting
// long-vs-short stable mean deviation stays well under 0.3%.
export const CALIBRATION = {
  version: 'cal-2026-12-10',
  jointUnit: JOINT_UNIT,
  frameRateHz: FPS,
  cameras: {
    'CAM-A': {
      label: '一号机 CAM-A',
      calibrationUnit: 'A-cal',
      toJoint: 1.0,
      exposures: {
        long: { exposureFrames: 18, dark: 120.0, gain: 9.6 * (1 + 0.0008), gainErrorPct: 0.08 },
        short: { exposureFrames: 2, dark: 118.0, gain: 9.6 * (1 - 0.0005), gainErrorPct: -0.05 },
      },
    },
    'CAM-B': {
      label: '二号机 CAM-B',
      calibrationUnit: 'B-cal',
      toJoint: 0.9992,
      exposures: {
        long: { exposureFrames: 10, dark: 124.0, gain: 10.4 * (1 + 0.0004), gainErrorPct: 0.04 },
        short: { exposureFrames: 1, dark: 122.0, gain: 10.4 * (1 - 0.0008), gainErrorPct: -0.08 },
      },
    },
  },
};

// Revision episode (the E2 workspace where the independent short exposure is
// added back later).  Global frame indices are retained so the certificate
// still speaks the common timeline.
export const REVISION_EPISODE = {
  workspaceId: 'rev-episode-E2',
  frameStart: 1400,
  frameEnd: 1620, // half-open
  cameraId: 'CAM-A',
  eventId: 'E2',
  onboardShortHole: { startFrame: 1488, endFrame: 1512 },
  // The supplemented independent short-exposure path: its own acquisition
  // clock/seed, 1-frame integration, no dropped frames over the episode.
  independentShort: {
    sourceId: 'CAM-A/short-independent',
    cameraId: 'CAM-A',
    exposure: 'short',
    streamLabel: '独立短曝光补录通道',
    exposureFrames: 1,
    seed: 0xc105,
  },
  // Stable-neighbour intervals that must remain byte/record untouched by the
  // revision (slices of stable-02 tail and stable-03 head).
  stableNeighborZones: [
    { id: 'neighbor-G2-tail', startFrame: 1400, endFrame: 1440, stableGroupId: 'stable-02' },
    { id: 'neighbor-G3-head', startFrame: 1560, endFrame: 1620, stableGroupId: 'stable-03' },
  ],
};

export function frameToSeconds(f) {
  return f / FPS;
}

export function levelAtSlot(f, pieces = LEVEL_PIECES) {
  for (const p of pieces) {
    if (f >= p.from && f < p.to) return p.level;
  }
  return pieces[pieces.length - 1].level;
}

// Mean lamp level integrated by an exposure that starts at `startFrame` and
// covers L consecutive slots [startFrame, startFrame + L).
export function integratedLevel(startFrame, lengthFrames, pieces = LEVEL_PIECES) {
  const end = startFrame + lengthFrames;
  let acc = 0;
  for (let f = startFrame; f < end; f++) acc += levelAtSlot(f, pieces);
  return acc / lengthFrames;
}

export function holeFor(cameraId, exposure, holes = OBSERVATION_HOLES) {
  return holes.find(
    (h) => h.cameraId === cameraId && h.exposures.includes(exposure),
  ) || null;
}

export function isMissingFrame(cameraId, exposure, f, holes = OBSERVATION_HOLES) {
  const h = holeFor(cameraId, exposure, holes);
  return !!h && f >= h.startFrame && f < h.endFrame;
}

// Calibrated PU from a raw count using the SHIPPED calibration chain.
export function rawToPU(raw, cameraId, exposure, calib = CALIBRATION) {
  const ce = calib.cameras[cameraId].exposures[exposure];
  const tSec = ce.exposureFrames / FPS;
  const native = (raw - ce.dark) / (ce.gain * tSec);
  return native * calib.cameras[cameraId].toJoint;
}

function makeRawRecord(cameraId, exposure, f) {
  const cam = CAMERAS.find((c) => c.id === cameraId);
  const L = cam[exposure].exposureFrames;
  const chain = TRUE_CHAIN[`${cameraId}/${exposure}`];
  const missing = isMissingFrame(cameraId, exposure, f);
  const id = `${cameraId}:${exposure}:f${f}`;
  const frameSeed = hash32(`${id}:v1`);

  if (missing) {
    const hole = holeFor(cameraId, exposure);
    return {
      id,
      f,
      t: frameToSeconds(f),
      cameraId,
      exposure,
      exposureFrames: L,
      integrationStart: f,
      integrationEnd: f + L,
      status: hole.kind === 'frame_drop' ? 'dropped' : 'missing',
      holeId: hole.id,
      raw: null,
      pu: null,
      frameSeed,
    };
  }

  const pInt = integratedLevel(f, L);
  const rng = mulberry32(chain.seed ^ Math.imul(f + 1, 2654435761));
  const sigmaPU = chain.noisePU * pInt + 0.15;
  const noisePU = gaussian(rng) * sigmaPU;
  const noiseRaw = gaussian(mulberry32(frameSeed ^ chain.seed)) * chain.readNoise;
  const raw = Math.max(0, Math.round(chain.dark + chain.gain * (L / FPS) * (pInt + noisePU) + noiseRaw));
  const pu = rawToPU(raw, cameraId, exposure);

  return {
    id,
    f,
    t: frameToSeconds(f),
    cameraId,
    exposure,
    exposureFrames: L,
    integrationStart: f,
    integrationEnd: f + L,
    status: 'ok',
    raw,
    pu: Number(pu.toFixed(4)),
    physicalPU: Number(pInt.toFixed(4)),
    frameSeed,
  };
}

// Build the complete canonical sample bundle (all four channels x N frames).
export function buildSampleRecords() {
  const records = [];
  for (const cam of CAMERAS) {
    for (const exposure of EXPOSURES) {
      for (let f = 0; f < N_FRAMES; f++) {
        records.push(makeRawRecord(cam.id, exposure, f));
      }
    }
  }
  return records;
}

// Build the revision-episode workspace records (CAM-A only, global frames).
// `includeIndependentShort` adds the clean supplemental stream.
export function buildRevisionRecords({ includeIndependentShort = false } = {}) {
  const ep = REVISION_EPISODE;
  const records = [];
  const pieces = LEVEL_PIECES;

  for (let f = ep.frameStart; f < ep.frameEnd; f++) {
    // CAM-A long exposure (18-frame rolling integration straddling E2).
    records.push(makeEpisodeRecord('CAM-A', 'long', f, 18, TRUE_CHAIN['CAM-A/long'], pieces, {
      missing: false,
    }));

    // On-board CAM-A short exposure (2 frames) with the frame-drop hole.
    const dropped = f >= ep.onboardShortHole.startFrame && f < ep.onboardShortHole.endFrame;
    records.push(makeEpisodeRecord('CAM-A', 'short', f, 2, TRUE_CHAIN['CAM-A/short'], pieces, {
      missing: dropped,
      status: dropped ? 'dropped' : 'ok',
      holeId: 'HOLE-CAMA-SE-DROP',
    }));
  }

  if (includeIndependentShort) {
    const ind = ep.independentShort;
    for (let f = ep.frameStart; f < ep.frameEnd; f++) {
      records.push(
        makeEpisodeRecord(ind.cameraId, 'short-independent', f, ind.exposureFrames, {
          dark: 117.5,
          gain: 9.6 * (1 + 0.0003),
          noisePU: 0.0012,
          readNoise: 1.0,
          seed: ind.seed,
        }, pieces, { missing: false, sourceId: ind.sourceId }),
      );
    }
  }

  return records;
}

function makeEpisodeRecord(cameraId, exposure, f, L, chain, pieces, opts) {
  const id = `${cameraId}:${exposure}:f${f}`;
  const frameSeed = hash32(`${id}:rev`);
  if (opts.missing) {
    return {
      id, f, t: frameToSeconds(f), cameraId, exposure,
      exposureFrames: L, integrationStart: f, integrationEnd: f + L,
      status: opts.status || 'missing', holeId: opts.holeId || null,
      sourceId: opts.sourceId || `${cameraId}/${exposure}`,
      raw: null, pu: null, frameSeed,
    };
  }
  const pInt = integratedLevel(f, L, pieces);
  const rng = mulberry32(chain.seed ^ Math.imul(f + 1, 2654435761));
  const sigmaPU = chain.noisePU * pInt + 0.15;
  const noisePU = gaussian(rng) * sigmaPU;
  const noiseRaw = gaussian(mulberry32(frameSeed ^ chain.seed)) * chain.readNoise;
  const raw = Math.max(0, Math.round(chain.dark + chain.gain * (L / FPS) * (pInt + noisePU) + noiseRaw));
  // Episode records are calibrated with the same shipped CAM-A chain for the
  // two standard exposures; the independent path uses its own near-ideal map.
  let pu;
  if (exposure === 'short-independent') {
    const tSec = L / FPS;
    pu = ((raw - chain.dark) / (chain.gain * tSec)); // near-exact joint PU
  } else {
    pu = rawToPU(raw, cameraId, exposure);
  }
  return {
    id, f, t: frameToSeconds(f), cameraId, exposure,
    exposureFrames: L, integrationStart: f, integrationEnd: f + L,
    status: 'ok', sourceId: opts.sourceId || `${cameraId}/${exposure}`,
    raw, pu: Number(pu.toFixed(4)), physicalPU: Number(pInt.toFixed(4)), frameSeed,
  };
}

// Sealed photometer ground truth (the generator writes + seals this before
// analysis; the detector never receives it).
export function buildPhotometerTruth() {
  return {
    sealVersion: 1,
    sealedAt: SEALED_AT,
    instrument: {
      id: 'PM-SEALED-01',
      model: 'Sealed Reference Photometer',
      unit: JOINT_UNIT,
      sampleRateHz: FPS,
      note: '光电计独立参考通道，帧时钟与相机共钟；真值在分析前封存。',
    },
    frameClock: { fps: FPS, frameIndexBase: 0, convention: 'slot f = [f/FPS,(f+1)/FPS)' },
    stableTakes: STABLE_GROUPS.map((g) => ({
      takeId: `PM-TAKE-${g.id.toUpperCase()}`,
      recordId: g.recordId,
      stableGroupId: g.id,
      crossesDimming: false,
      startFrame: g.startFrame,
      endFrame: g.endFrame,
      meanPU: g.nominalLevel,
      referenceSigmaPU: 0.01,
      sampleCount: g.endFrame - g.startFrame,
    })),
    crossingTakes: EVENTS.map((e) => ({
      takeId: `PM-CROSS-${e.id}`,
      eventId: e.id,
      crossesDimming: true,
      windowStartFrame: Math.max(0, e.startFrame - 60),
      windowEndFrame: Math.min(N_FRAMES, e.startFrame + 120),
      direction: e.direction,
      startFrame: e.startFrame,
      startTimestampSec: Number(frameToSeconds(e.startFrame).toFixed(4)),
      levelBeforePU: e.levelBefore,
      levelAfterPU: e.levelAfter,
      changePct: Number(((e.levelAfter - e.levelBefore) / e.levelBefore * 100).toFixed(2)),
    })),
  };
}
