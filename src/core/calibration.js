// Per-camera calibration conversion: raw counts -> camera-native calibrated
// units -> joint photometric unit (PU).  Every camera carries its own
// dark offset / gain / exposure normalization / unit scale.

export function calibrateRaw(raw, cameraId, exposure, calibration) {
  const cam = calibration.cameras[cameraId];
  if (!cam) throw new Error(`unknown camera ${cameraId}`);
  const ce = cam.exposures[exposure];
  if (!ce) throw new Error(`unknown exposure ${exposure} for ${cameraId}`);
  const tSec = ce.exposureFrames / calibration.frameRateHz;
  const native = (raw - ce.dark) / (ce.gain * tSec);
  return native * (cam.toJoint ?? 1);
}

// Returns a new record with `pu` filled from raw using the delivered
// calibration.  Missing/dropped records stay null.
export function calibrateRecord(record, calibration) {
  if (record.status !== 'ok' || record.raw == null) {
    return { ...record, pu: null };
  }
  return { ...record, pu: calibrateRaw(record.raw, record.cameraId, record.exposure, calibration) };
}

export function calibrateAll(records, calibration) {
  return records.map((r) => calibrateRecord(r, calibration));
}

// Long-vs-short mean deviation inside annotated stable segments.
// Metric per (group, camera): signed relative deviation of the long mean
// against the short mean, and the absolute percentage.
export function stableCalibrationDeviation(records, stableGroups, calibration) {
  const cal = calibrateAll(records, calibration);
  const rows = [];
  let maxAbsPct = 0;

  for (const g of stableGroups) {
    for (const cameraId of Object.keys(calibration.cameras)) {
      const out = {
        groupId: g.id,
        recordId: g.recordId,
        startFrame: g.startFrame,
        endFrame: g.endFrame,
        cameraId,
        longMeanPU: null,
        shortMeanPU: null,
        longSamples: 0,
        shortSamples: 0,
        deviationPct: null,
        absDeviationPct: null,
        pass: null,
      };
      for (const exposure of ['long', 'short']) {
        const vals = [];
        for (const r of cal) {
          if (
            r.cameraId === cameraId &&
            r.exposure === exposure &&
            r.status === 'ok' &&
            r.f >= g.startFrame &&
            r.f < g.endFrame
          ) {
            vals.push(r.pu);
          }
        }
        const m = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
        if (exposure === 'long') { out.longMeanPU = m; out.longSamples = vals.length; }
        else { out.shortMeanPU = m; out.shortSamples = vals.length; }
      }
      if (out.longMeanPU != null && out.shortMeanPU != null && out.shortMeanPU !== 0) {
        const signed = ((out.longMeanPU - out.shortMeanPU) / out.shortMeanPU) * 100;
        out.deviationPct = Number(signed.toFixed(4));
        out.absDeviationPct = Number(Math.abs(signed).toFixed(4));
        out.pass = out.absDeviationPct <= 0.3;
        maxAbsPct = Math.max(maxAbsPct, out.absDeviationPct);
      } else {
        out.pass = false;
      }
      rows.push(out);
    }
  }

  return {
    tolerancePct: 0.3,
    maxAbsDeviationPct: Number(maxAbsPct.toFixed(4)),
    allPass: rows.every((r) => r.pass === true),
    rows,
  };
}
