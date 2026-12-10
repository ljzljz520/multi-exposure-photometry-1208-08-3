// Canonical JSON + SHA-256 sealing for the photometer ground truth and the
// revision manifest.  A seal lets the verifier prove the truth file was not
// edited after the certificate analysis.

import crypto from 'node:crypto';

export function canonicalString(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalString).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalString(value[k])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sealObject(obj) {
  return { algorithm: 'sha256', canonicalSha256: sha256Hex(canonicalString(obj)) };
}

export function verifySeal(obj, seal) {
  if (!seal || seal.algorithm !== 'sha256' || !seal.canonicalSha256) return false;
  return sha256Hex(canonicalString(obj)) === seal.canonicalSha256;
}

export function hashRecord(record) {
  return sha256Hex(canonicalString(record));
}
