// Compare analysis certificates / calibration against the SEALED photometer
// ground truth.  The detector never sees the truth; this verifier does.

import { stableCalibrationDeviation } from './calibration.js';

export function verifyAgainstTruth({ analysis, truth, records, stableGroups, calibration }) {
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok: !!ok, detail });

  // 1) Sealed non-crossing takes: stable-light mean agreement within 0.3%.
  const dev = stableCalibrationDeviation(records, stableGroups, calibration);
  add(
    'stable-deviation<=0.3%',
    dev.allPass && dev.maxAbsDeviationPct <= 0.3,
    `max long/short mean deviation across ${dev.rows.length} group×camera rows = ${dev.maxAbsDeviationPct}%`,
  );

  for (const take of truth.stableTakes) {
    const row = dev.rows.find((r) => r.groupId === take.stableGroupId && r.cameraId === 'CAM-A');
    if (row && row.longMeanPU != null) {
      const errPct = Math.abs(row.longMeanPU - take.meanPU) / take.meanPU * 100;
      add(`photometer-stable-${take.takeId}`, errPct <= 0.3,
        `CAM-A long mean ${row.longMeanPU.toFixed(3)} PU vs sealed ${take.meanPU} PU (${errPct.toFixed(4)}%)`);
    }
  }

  // 2) Crossing takes: direction and start frame/range must be recovered.
  for (const take of truth.crossingTakes) {
    const cert = analysis.certificates.find((c) => c.eventId === take.eventId);
    if (!cert) {
      add(`event-${take.eventId}-detected`, false, 'certificate missing');
      continue;
    }
    add(`event-${take.eventId}-detected`, true, `certificate ${cert.certificateId} status=${cert.status}`);
    add(`event-${take.eventId}-direction`, cert.direction === take.direction,
      `detected=${cert.direction} sealed=${take.direction}`);

    if (cert.status === 'frame_precise' && cert.startFrame != null) {
      add(`event-${take.eventId}-start-frame`, cert.startFrame === take.startFrame,
        `detected startFrame=${cert.startFrame} sealed=${take.startFrame}`);
    } else if (cert.startRange) {
      const [lo, hi] = cert.startRange;
      add(`event-${take.eventId}-range-contains-truth`, lo <= take.startFrame && take.startFrame <= hi,
        `certificate range [${lo},${hi}] contains sealed startFrame=${take.startFrame} (status=${cert.status})`);
    } else {
      add(`event-${take.eventId}-range-contains-truth`, false, 'no start range issued');
    }
  }

  const passed = checks.filter((c) => c.ok).length;
  return {
    totalChecks: checks.length,
    passedChecks: passed,
    allPass: passed === checks.length,
    checks,
    deviation: dev,
  };
}
