// Small deterministic statistics helpers (no dependencies).

export function mean(values) {
  if (values.length === 0) return null;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

export function medianSorted(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = n >> 1;
  return n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function median(values) {
  return medianSorted([...values].sort((a, b) => a - b));
}

export function robustMean(values) {
  // Trimmed mean around median +- 4 MAD-ish band; used for level estimates.
  if (values.length === 0) return null;
  const med = median(values);
  const devs = values.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = medianSorted(devs) || 1e-9;
  const lo = med - 6 * 1.4826 * mad + 1e-9;
  const hi = med + 6 * 1.4826 * mad - 1e-9;
  const kept = values.filter((v) => v >= lo && v <= hi);
  return mean(kept.length ? kept : values);
}

export function variance(values, m) {
  if (values.length < 2) return 0;
  const mu = m ?? mean(values);
  let s = 0;
  for (const v of values) s += (v - mu) * (v - mu);
  return s / (values.length - 1);
}

// Linear least squares fit y = a + b*x.
export function linearFit(points) {
  const n = points.length;
  if (n < 2) return { slope: 0, intercept: points[0]?.y ?? 0 };
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const { x, y } of points) {
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const den = n * sxx - sx * sx;
  if (Math.abs(den) < 1e-12) return { slope: 0, intercept: sy / n };
  const slope = (n * sxy - sx * sy) / den;
  const intercept = (sy - slope * sx) / n;
  return { slope, intercept };
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function roundTo(v, digits = 0) {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}
