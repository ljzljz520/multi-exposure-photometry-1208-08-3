// Dimming certificates.
//
// Issuance policy (the acceptance rule from the task):
//  * Every detected change receives a CONFIRMABLE start range built from the
//    intersection of all channel-localization constraints.
//  * A frame-precise certificate ("精确到帧的调光凭证") is issued only when:
//      - stable evidence exists on BOTH temporal sides of the change,
//      - at least two independent source streams return tight intervals
//        (width <= 2 frames), and
//      - their consensus interval is at most PRECISE_MAX_WIDTH frames.
//  * Otherwise the certificate is `range_only` with startFrame = null.
//  * With no usable two-sided evidence at all it is `unsubstantiated`.

import { clusterTransitions, channelsFromRecords, findChannelTransitions, PRECISE_MAX_WIDTH } from './detect.js';

export function issueCertificate(cluster, { eventId = null, revision = 1 } = {}) {
  const evidence = cluster.items;
  const usable = evidence.filter((e) => e.quality !== 'weak' || e.estimate != null);
  const bothSides = evidence.some((e) => e.hasPreSide) && evidence.some((e) => e.hasPostSide);
  const directions = new Set(evidence.map((e) => e.direction).filter(Boolean));
  const direction = directions.size === 1 ? [...directions][0] : inferDirection(evidence);

  if (evidence.length === 0 || !bothSides) {
    return {
      certificateId: eventId ? `CERT-${eventId}` : 'CERT-UNKNOWN',
      eventId,
      revision,
      status: 'unsubstantiated',
      direction: direction || null,
      startFrame: null,
      startRange: null,
      rule: '缺少调光两侧的稳定证据，不予签发起始范围/精确凭证',
      evidence: evidence.map(summarizeEvidence),
      issuedAt: null,
    };
  }

  // Consensus = intersection of every source's confirmed interval (the set
  // consistent with all constraints).  The conservative envelope is the
  // outer bound any single source guarantees; it is what a range-only
  // certificate may publish as its confirmable start range.
  const interLo = Math.max(...evidence.map((e) => e.interval[0]));
  const interHi = Math.min(...evidence.map((e) => e.interval[1]));
  const envLo = Math.min(...evidence.map((e) => e.interval[0]));
  const envHi = Math.max(...evidence.map((e) => e.interval[1]));
  let consensusRange = [interLo, interHi];
  let fusion = 'intersection';
  if (interLo > interHi) {
    consensusRange = [envLo, envHi];
    fusion = 'envelope-fallback';
  }
  const lo = consensusRange[0];
  const hi = consensusRange[1];

  const tightSources = evidence.filter((e) => e.tight && e.estimate != null);
  const independentTight = new Set(tightSources.map((e) => e.sourceId));
  const consensusWidth = hi - lo;

  const canPrecise =
    bothSides &&
    independentTight.size >= 2 &&
    consensusWidth <= PRECISE_MAX_WIDTH &&
    directions.size <= 1;

  if (canPrecise) {
    const estimates = tightSources.map((e) => e.estimate).sort((a, b) => a - b);
    const startFrame = estimates[estimates.length >> 1];
    return {
      certificateId: eventId ? `CERT-${eventId}` : `CERT-${cluster.anchor}`,
      eventId,
      revision,
      status: 'frame_precise',
      direction,
      startFrame,
      startTimestampSec: Number((startFrame / 60).toFixed(4)),
      startRange: [startFrame, startFrame],
      consensusRange: [lo, hi],
      fusion,
      precisionRule: `>=2 个独立紧证据源（${[...independentTight].join(' + ')}）一致，共识宽度 ${consensusWidth} 帧`,
      confidence: computeConfidence(tightSources, consensusWidth),
      evidence: evidence.map(summarizeEvidence),
      issuedAt: 'analysis',
    };
  }

  const reasons = [];
  if (independentTight.size < 2) reasons.push(`独立紧证据源仅 ${independentTight.size} 个（需 >=2）`);
  if (consensusWidth > PRECISE_MAX_WIDTH) reasons.push(`共识起始范围宽度 ${consensusWidth} 帧 > ${PRECISE_MAX_WIDTH}`);
  if (directions.size > 1) reasons.push('各通道方向不一致');
  return {
    certificateId: eventId ? `CERT-${eventId}` : `CERT-${cluster.anchor}`,
    eventId,
    revision,
    status: 'range_only',
    direction,
    startFrame: null,
    // Publish the conservative confirmable envelope; the narrow intersection
    // is retained as consensusRange for inspection.
    startRange: [envLo, envHi],
    consensusRange: [lo, hi],
    conservativeEnvelope: [envLo, envHi],
    fusion,
    precisionRule: reasons.join('；') || '证据不足，仅输出可确认起始范围',
    confidence: 0,
    evidence: evidence.map(summarizeEvidence),
    issuedAt: 'analysis',
  };
}

function inferDirection(evidence) {
  let best = null;
  let bestDelta = 0;
  for (const e of evidence) {
    if (e.delta != null && Math.abs(e.delta) > Math.abs(bestDelta)) {
      bestDelta = e.delta;
      best = e.direction;
    }
  }
  return best;
}

function computeConfidence(tightSources, width) {
  const agree = tightSources.filter((e) => e.estimate === tightSources[0].estimate).length / tightSources.length;
  const quality = tightSources.every((e) => e.quality === 'strong') ? 1 : 0.9;
  return Number((0.9 + 0.09 * agree * quality - width * 0.01).toFixed(4));
}

function summarizeEvidence(e) {
  return {
    sourceId: e.sourceId,
    cameraId: e.cameraId,
    exposure: e.exposure,
    lengthFrames: e.lengthFrames,
    estimate: e.estimate,
    interval: e.interval,
    fitInterval: e.fitInterval,
    tight: e.tight,
    quality: e.quality,
    direction: e.direction,
    muBefore: e.muBefore,
    muAfter: e.muAfter,
    hasPreSide: e.hasPreSide,
    hasPostSide: e.hasPostSide,
    geometric: e.geometric,
  };
}

// Full analysis over calibrated records. Event ids are assigned by matching
// cluster order to the known scenario event order when `eventOrder` is given
// (the analysis script passes the sealed/scenario event list; the detector
// itself only sees readings).
export function analyzeRecords(records, { eventOrder = [], fps = 60, lengthByKey = null, quantStepByKey = null, revision = 1, matchRadius = 120 } = {}) {
  const channels = channelsFromRecords(records, { lengthByKey, quantStepByKey });
  const transitionsByChannel = channels.map((ch) => ({ ch, transitions: findChannelTransitions(ch) }));
  const transitionLists = transitionsByChannel.map((t) => t.transitions);
  const clusters = clusterTransitions(transitionLists);

  // Assign known scenario events to clusters by nearest frame (greedy, one
  // event per cluster) rather than by ordinal position.
  const usedEvents = new Set();
  const assignments = new Map();
  const ordered = [...clusters].sort((a, b) => a.anchor - b.anchor);
  for (const cluster of ordered) {
    let best = null;
    for (const ev of eventOrder) {
      if (usedEvents.has(ev.id)) continue;
      const d = Math.abs(ev.startFrame - cluster.anchor);
      if (d <= matchRadius && (!best || d < best.d)) best = { ev, d };
    }
    if (best) {
      assignments.set(cluster, best.ev);
      usedEvents.add(best.ev.id);
    }
  }

  const certificates = clusters.map((cluster) => {
    const known = assignments.get(cluster) || null;
    const cert = issueCertificate(cluster, { eventId: known?.id ?? null, revision });
    if (known) {
      cert.expectedEvent = {
        id: known.id,
        startFrame: known.startFrame,
        direction: known.direction,
      };
    }
    return cert;
  });

  return {
    fps,
    channelCount: channels.length,
    channels: channels.map((c) => ({ id: c.id, cameraId: c.cameraId, exposure: c.exposure, lengthFrames: c.lengthFrames, samples: c.points.length })),
    transitions: transitionLists.flat(),
    certificates,
  };
}
