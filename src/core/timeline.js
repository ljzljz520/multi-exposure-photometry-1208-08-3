// Timeline alignment helpers: channel series, missing-interval merging and
// camera-level gap aggregation for the joint window.

export function channelKey(cameraId, exposure) {
  return `${cameraId}/${exposure}`;
}

// Map of channelKey -> records sorted by frame.
export function groupChannels(records) {
  const map = new Map();
  for (const r of records) {
    const key = channelKey(r.cameraId, r.exposure);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  for (const list of map.values()) list.sort((a, b) => a.f - b.f);
  return map;
}

export function validPoints(records, cameraId, exposure) {
  return records
    .filter((r) => r.cameraId === cameraId && r.exposure === exposure && r.status === 'ok' && r.pu != null)
    .map((r) => ({ f: r.f, t: r.t, v: r.pu }))
    .sort((a, b) => a.f - b.f);
}

// Merge contiguous missing/dropped frame tombstones into [start,end) holes.
export function findChannelHoles(records) {
  const byChannel = groupChannels(records);
  const holes = [];
  for (const [key, list] of byChannel) {
    let run = null;
    for (const r of list) {
      if (r.status !== 'ok') {
        if (!run) run = { key, cameraId: r.cameraId, exposure: r.exposure, startFrame: r.f, endFrame: r.f + 1, kind: r.status, holeId: r.holeId || null };
        else run.endFrame = r.f + 1;
      } else if (run) {
        holes.push(run);
        run = null;
      }
    }
    if (run) holes.push(run);
  }
  return holes.sort((a, b) => a.startFrame - b.startFrame);
}

// Camera-level gaps where EVERY exposure channel of that camera is absent over
// the same frame range (the conspicuous "one camera went dark" band).
export function findCameraGaps(records, cameras) {
  const holes = findChannelHoles(records);
  const result = [];
  for (const cam of cameras) {
    const camHoles = holes.filter((h) => h.cameraId === cam.id);
    const exps = [...new Set(camHoles.map((h) => h.exposure))];
    if (exps.length < 2) continue;
    const longs = camHoles.filter((h) => h.exposure === 'long');
    const shorts = camHoles.filter((h) => h.exposure === 'short');
    for (const lh of longs) {
      for (const sh of shorts) {
        const s = Math.max(lh.startFrame, sh.startFrame);
        const e = Math.min(lh.endFrame, sh.endFrame);
        if (e > s) {
          result.push({
            id: `camera-gap-${cam.id}-${s}-${e}`,
            cameraId: cam.id,
            startFrame: s,
            endFrame: e,
            durationFrames: e - s,
            durationSec: Number(((e - s) / 60).toFixed(3)),
            label: `${cam.label} 观测缺口`,
          });
        }
      }
    }
  }
  return result.sort((a, b) => a.startFrame - b.startFrame);
}

// Align all channels onto one frame axis (union of frame indices present).
export function alignedFrameAxis(records) {
  const set = new Set();
  for (const r of records) set.add(r.f);
  return [...set].sort((a, b) => a - b);
}

export function frameToTime(f, fps = 60) {
  return f / fps;
}

export function formatFrameTime(f, fps = 60) {
  const total = f / fps;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`;
}
