// Deterministic synthetic RAW frame renderer.  Produces an RGBA buffer for a
// logical frame record so "click a curve point -> inspect the original frame"
// works for every frame without shipping thousands of image files.  Pixel
// brightness follows the actual raw count / exposure integration, and the
// per-frame seed makes frames reproducible and content-hashable.

import { hash32 } from './rng.js';

export const FRAME_W = 320;
export const FRAME_H = 240;
const RAW_FULL_SCALE = 4095; // 12-bit raw display scale shared by both exposures

function pixelRand(seed, x, y) {
  return hash32(`${seed}:${x}:${y}`) / 4294967296;
}

// record: frame manifest/reading record (raw may be null for missing).
export function renderRawRGBA(record, { width = FRAME_W, height = FRAME_H } = {}) {
  const buf = new Uint8ClampedArray(width * height * 4);
  const seed = record.frameSeed ?? hash32(record.id || 'frame');
  const raw = record.raw ?? 0;
  // Tone map the raw count on a fixed 12-bit scale (no per-channel gain
  // normalization): long exposures look bright, short exposures look dark,
  // exactly as raw frames should.
  const tone = Math.pow(Math.max(0, Math.min(1, raw / RAW_FULL_SCALE)), 0.85);
  const lampGray = 40 + 215 * tone;
  const darkGray = 6 + (record.exposureFrames <= 2 ? 2 : 6);

  // Lamp softbox geometry (normalized to the fixed 320x240 design grid).
  const sx = width / FRAME_W;
  const sy = height / FRAME_H;
  const lamp = { x0: Math.round(64 * sx), y0: Math.round(52 * sy), x1: Math.round(256 * sx), y1: Math.round(182 * sy) };
  const bezel = { x0: Math.round(52 * sx), y0: Math.round(40 * sy), x1: Math.round(268 * sx), y1: Math.round(194 * sy) };

  const hotPixels = new Set();
  for (let k = 0; k < 24; k++) {
    const hx = Math.floor(pixelRand(seed ^ 0x9e37, k, 1) * width);
    const hy = Math.floor(pixelRand(seed ^ 0x9e37, k, 2) * height);
    hotPixels.add(hy * width + hx);
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let gray;

      const inBezel = x >= bezel.x0 && x < bezel.x1 && y >= bezel.y0 && y < bezel.y1;
      const inLamp = x >= lamp.x0 && x < lamp.x1 && y >= lamp.y0 && y < lamp.y1;

      // Vignette + lab background gradient.
      const dx = (x / width - 0.5) * 2;
      const dy = (y / height - 0.5) * 2;
      const vig = 1 - 0.28 * Math.min(1, dx * dx + dy * dy);
      const rowBand = (y % 3 === 0) ? -1.2 : 0; // faint readout banding

      if (inLamp) {
        // Soft radial falloff inside the lamp panel.
        const lx = (x - lamp.x0) / (lamp.x1 - lamp.x0);
        const ly = (y - lamp.y0) / (lamp.y1 - lamp.y0);
        const radial = 1 - 0.22 * Math.min(1, (lx - 0.5) ** 2 * 2 + (ly - 0.5) ** 2 * 2);
        gray = lampGray * radial;
      } else if (inBezel) {
        gray = 18 + tone * 18; // dark fixture housing
      } else {
        gray = darkGray * vig + 4 * (1 - y / height);
      }

      // Sensor noise, scaled by signal level.
      const rnd = pixelRand(seed, x, y);
      const noiseAmp = 2.2 + (raw / RAW_FULL_SCALE) * 10;
      gray += (rnd - 0.5) * 2 * noiseAmp + rowBand;

      if (hotPixels.has(y * width + x)) gray = 245;

      gray = Math.max(0, Math.min(255, Math.round(gray)));
      // Slight sensor tint per camera so the two cameras are distinguishable.
      const tint = record.cameraId === 'CAM-B' ? [gray + 2, gray, gray - 3] : [gray - 1, gray, gray + 2];
      buf[idx] = Math.max(0, Math.min(255, tint[0]));
      buf[idx + 1] = Math.max(0, Math.min(255, tint[1]));
      buf[idx + 2] = Math.max(0, Math.min(255, tint[2]));
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

// SVG placeholder for missing / dropped frames (served as image/svg+xml).
export function renderMissingSVG(record) {
  const label = record.status === 'dropped' ? '短曝光漏帧 · DROPPED' : '观测缺失 · NO OBSERVATION';
  const sub = `${record.cameraId ?? ''} / ${record.exposure ?? ''} · frame ${record.f}`;
  const hatch = `
    <pattern id="h" width="14" height="14" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
      <rect width="14" height="14" fill="#2a2118"/>
      <line x1="0" y1="0" x2="0" y2="14" stroke="#c98a2b" stroke-width="3" opacity="0.55"/>
    </pattern>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${FRAME_W}" height="${FRAME_H}" viewBox="0 0 ${FRAME_W} ${FRAME_H}" font-family="ui-monospace, Menlo, Consolas, monospace">
  <defs>${hatch}</defs>
  <rect width="320" height="240" fill="url(#h)"/>
  <rect x="24" y="96" width="272" height="52" rx="8" fill="#1c1710" opacity="0.88" stroke="#e0a94f" stroke-width="1.5"/>
  <text x="160" y="120" text-anchor="middle" fill="#ffd9a0" font-size="17" font-weight="700">${label}</text>
  <text x="160" y="140" text-anchor="middle" fill="#e8c98f" font-size="12">${escapeXml(sub)}</text>
</svg>`;
}

function escapeXml(s) {
  return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}
