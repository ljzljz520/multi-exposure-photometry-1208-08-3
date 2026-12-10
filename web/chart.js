// Joint photometric chart: Canvas 2D renderer with zoom/pan, min-max LOD,
// gap-aware path breaks, event/range overlays, playheads and hit testing.
// Pure coordinate math lives in /core/chart-model.js and /core/lod.js.

import {
  createLayout, linearScale, niceTicks, computeYDomain, zoomView, panView, hitTest,
} from '/core/chart-model.js';
import { decimateMinMax, lowerBound, upperBound } from '/core/lod.js';
import { formatFrameTime } from '/core/timeline.js';

export const CHANNEL_STYLE = {
  'CAM-A/long': { color: '#6ea1ff', width: 1.8, dash: null, label: 'CAM-A 长曝光 (18f)' },
  'CAM-A/short': { color: '#a9c6ff', width: 1.3, dash: [6, 4], label: 'CAM-A 短曝光 (2f)' },
  'CAM-B/long': { color: '#ff9d4d', width: 1.8, dash: null, label: 'CAM-B 长曝光 (10f)' },
  'CAM-B/short': { color: '#ffc98f', width: 1.3, dash: [6, 4], label: 'CAM-B 短曝光 (1f)' },
  stress: { color: '#3fe0a4', width: 1.1, dash: null, label: '600 万对压力曲线' },
};

const DIR_COLOR = { dim: '#ff6b6b', brighten: '#3ddc84' };

function makeHatch(color) {
  const c = document.createElement('canvas');
  c.width = 10; c.height = 10;
  const g = c.getContext('2d');
  g.strokeStyle = color;
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(-2, 12); g.lineTo(12, -2);
  g.moveTo(-2, 2); g.lineTo(2, -2);
  g.moveTo(8, 12); g.lineTo(12, 8);
  g.stroke();
  return c;
}

export class JointChart {
  constructor(canvas, overviewCanvas, handlers = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.overview = overviewCanvas;
    this.octx = overviewCanvas?.getContext('2d') ?? null;
    this.handlers = handlers;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    this.mode = 'joint'; // joint | split | stress
    this.view = { startFrame: 0, endFrame: 3600 };
    this.fullRange = { minFrame: 0, maxFrame: 3600 };
    this.series = []; // {id,cameraId,exposure,xs,ys,holes:[],visible}
    this.cameraGaps = [];
    this.channelHoles = [];
    this.certs = [];
    this.stableGroups = [];
    this.toggles = { long: true, short: true, gaps: true, events: true, ranges: true };
    this.playheads = { 'CAM-A': null, 'CAM-B': null, joint: null };
    this.selectedCertId = null;
    this.hover = null;
    this.hitTargets = [];
    this.markerTargets = [];
    this._raf = 0;
    this._drag = null;
    this._overviewDrag = null;
    this.renderTiming = {};

    this.gapPattern = this.ctx.createPattern(makeHatch('rgba(255,107,107,0.55)'), 'repeat');
    this.dropPattern = this.ctx.createPattern(makeHatch('rgba(240,180,70,0.5)'), 'repeat');

    this._bindEvents();
    this._resize();
    this.ro = new ResizeObserver(() => this._resize());
    this.ro.observe(canvas.parentElement);
    if (overviewCanvas) {
      this.orob = new ResizeObserver(() => this._resizeOverview());
      this.orob.observe(overviewCanvas.parentElement);
    }
    this.requestRender();
  }

  setData(model) {
    this.series = model.series || [];
    this.cameraGaps = model.cameraGaps || [];
    this.channelHoles = model.channelHoles || [];
    this.certs = model.certs || [];
    this.stableGroups = model.stableGroups || [];
    if (model.fullRange) this.fullRange = model.fullRange;
    if (model.view) this.view = { ...model.view };
    this.requestRender();
    this.requestOverview();
  }

  setMode(mode) { this.mode = mode; this.requestRender(); this.requestOverview(); }
  setToggles(t) { this.toggles = { ...this.toggles, ...t }; this.requestRender(); }
  setView(view) { this.view = { ...view }; this.requestRender(); this.requestOverview(); }
  getView() { return { ...this.view }; }
  setPlayhead(where, f) { this.playheads[where] = f; this.requestRender(); }
  selectCert(id) { this.selectedCertId = id; this.requestRender(); }

  resetView() {
    this.view = { startFrame: this.fullRange.minFrame, endFrame: this.fullRange.maxFrame };
    this.requestRender(); this.requestOverview();
  }

  zoomAround(px, factor) {
    const layout = this._layout();
    const lanes = this._lanes || this._laneScales(layout);
    const pivot = Math.round(lanes[0].x.invert(px));
    this.view = zoomView(this.view, pivot, factor, {
      minFrame: this.fullRange.minFrame, maxFrame: this.fullRange.maxFrame, minSpan: 4,
    });
    this.requestRender(); this.requestOverview();
    this.handlers.onViewChange?.(this.getView());
  }

  _layout() {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(320, rect.width);
    const h = Math.max(220, rect.height);
    return createLayout(w, h, { left: 62, right: 18, top: 26, bottom: 34 });
  }

  _resize() {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(320, rect.width);
    const h = Math.max(220, rect.height);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.cssW = w; this.cssH = h;
    this.requestRender();
  }

  _resizeOverview() {
    if (!this.overview) return;
    const rect = this.overview.getBoundingClientRect();
    this.overview.width = Math.round(Math.max(100, rect.width) * this.dpr);
    this.overview.height = Math.round(Math.max(28, rect.height) * this.dpr);
    this.octx?.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.requestOverview();
  }

  _laneScales(layout) {
    // Returns [{key, layout(lane rect), x, yDomain}] for the current mode.
    if (this.mode === 'split') {
      const gap = 26;
      const laneH = (layout.plotH - gap) / 2;
      const lanes = [
        { key: 'CAM-A', top: layout.plotTop, h: laneH, series: this.series.filter((s) => s.cameraId === 'CAM-A') },
        { key: 'CAM-B', top: layout.plotTop + laneH + gap, h: laneH, series: this.series.filter((s) => s.cameraId === 'CAM-B') },
      ];
      return lanes.map((l) => {
        const laneLayout = { ...layout, plotTop: l.top, plotH: l.h, plotLeft: layout.plotLeft, plotW: layout.plotW, height: l.top + l.h + layout.margins.bottom };
        const yDomain = computeYDomain(l.series.filter((s) => s.visible !== false), 0.1);
        return { key: l.key, layout: laneLayout, series: l.series, x: linearScale(this.view.startFrame, this.view.endFrame, layout.plotLeft, layout.plotLeft + layout.plotW), y: linearScale(yDomain[0], yDomain[1], l.top + l.h, l.top), yDomain };
      });
    }
    const visible = this.series.filter((s) => s.visible !== false && (this.mode === 'stress' || this._exposureEnabled(s.exposure)));
    const yDomain = computeYDomain(visible, 0.08);
    return [{ key: 'joint', layout, series: this.series, x: linearScale(this.view.startFrame, this.view.endFrame, layout.plotLeft, layout.plotLeft + layout.plotW), y: linearScale(yDomain[0], yDomain[1], layout.plotTop + layout.plotH, layout.plotTop), yDomain }];
  }

  _exposureEnabled(exp) {
    if (exp === 'long') return this.toggles.long;
    if (exp === 'short') return this.toggles.short;
    return true;
  }

  _frameAtPx(px, layout, scale) {
    return Math.round(scale.x.invert(px));
  }

  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
  }

  render() {
    const t0 = performance.now();
    const ctx = this.ctx;
    const layout = this._layout();
    this.renderTiming = { lodMs: 0, drawMs: 0 };
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    this.hitTargets = [];
    this.markerTargets = [];

    const lanes = this._laneScales(layout);
    this._lanes = lanes;
    this._drawBackground(ctx, layout);

    if (this.mode === 'split') {
      lanes.forEach((lane) => this._renderLane(ctx, lane, layout, true));
    } else {
      this._renderLane(ctx, lanes[0], layout, false);
    }

    this._drawAxes(ctx, layout, lanes);
    this._drawLegend(ctx, layout);
    this._drawPlayheads(ctx, lanes);
    this.renderTiming.drawMs = Number((performance.now() - t0).toFixed(2));
    this.handlers.onRendered?.({ ...this.renderTiming });
  }

  _drawBackground(ctx, layout) {
    ctx.fillStyle = '#0d1424';
    ctx.fillRect(0, 0, this.cssW, this.cssH);
    ctx.fillStyle = '#111a2e';
    ctx.fillRect(layout.plotLeft, layout.plotTop, layout.plotW, layout.plotH);
  }

  _renderLane(ctx, lane, layout, split) {
    const { x, y, yDomain, layout: ll } = lane;
    const top = ll.plotTop, h = ll.plotH;

    // Stable group bands.
    if (this.toggles.gaps || true) {
      this.stableGroups.forEach((g, i) => {
        const x0 = x.map(Math.max(this.view.startFrame, g.startFrame));
        const x1 = x.map(Math.min(this.view.endFrame, g.endFrame));
        if (x1 < layout.plotLeft || x0 > layout.plotLeft + layout.plotW) return;
        ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.025)' : 'rgba(110,161,255,0.045)';
        ctx.fillRect(x0, top, Math.max(1, x1 - x0), h);
        if (!split && x1 - x0 > 46) {
          ctx.fillStyle = 'rgba(180,200,235,0.5)';
          ctx.font = '10px ui-monospace, monospace';
          ctx.textAlign = 'left';
          ctx.fillText(g.id.replace('stable-', 'G'), x0 + 4, top + 12);
        }
      });
    }

    // Gap bands (camera-level full gaps + channel holes).
    if (this.toggles.gaps) this._drawGapBands(ctx, lane);

    // Grid + y ticks.
    ctx.strokeStyle = 'rgba(148,173,220,0.10)';
    ctx.fillStyle = 'rgba(176,196,232,0.75)';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    const yTicks = niceTicks(yDomain[0], yDomain[1], 5);
    for (const t of yTicks) {
      const py = y.map(t);
      if (py < top - 1 || py > top + h + 1) continue;
      ctx.beginPath(); ctx.moveTo(layout.plotLeft, py); ctx.lineTo(layout.plotLeft + layout.plotW, py); ctx.stroke();
      ctx.fillText(t.toFixed(0), layout.plotLeft - 7, py + 3);
    }

    // Series.
    const seriesList = this.mode === 'stress'
      ? this.series
      : lane.series.filter((s) => s.visible !== false && this._exposureEnabled(s.exposure));
    for (const s of seriesList) this._strokeSeries(ctx, s, lane);

    // Event overlays for this lane's frame axis.
    if (this.toggles.events || this.toggles.ranges) this._drawEventOverlays(ctx, lane);
  }

  _drawGapBands(ctx, lane) {
    const { x, layout } = lane;
    const top = layout.plotTop, h = layout.plotH;
    for (const g of this.cameraGaps) {
      if (this.mode === 'split' && g.cameraId !== lane.key) continue;
      const x0 = x.map(Math.max(this.view.startFrame, g.startFrame));
      const x1 = x.map(Math.min(this.view.endFrame, g.endFrame));
      if (x1 <= layout.plotLeft || x0 >= layout.plotLeft + layout.plotW) continue;
      const px0 = Math.max(layout.plotLeft, x0);
      const px1 = Math.min(layout.plotLeft + layout.plotW, x1);
      ctx.save();
      ctx.fillStyle = 'rgba(255,80,80,0.10)';
      ctx.fillRect(px0, top, px1 - px0, h);
      ctx.fillStyle = this.gapPattern;
      ctx.fillRect(px0, top, px1 - px0, h);
      ctx.strokeStyle = 'rgba(255,107,107,0.8)';
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(px0 + 0.5, top + 0.5, px1 - px0 - 1, h - 1);
      ctx.setLineDash([]);
      if (px1 - px0 > 16) this._drawBandLabel(ctx, (px0 + px1) / 2, top + h - 10, `${g.cameraId} 观测缺口 ${g.startFrame}–${g.endFrame}`, '#ffb4b4');
      ctx.restore();
    }
    for (const hole of this.channelHoles) {
      if (!['frame_drop', 'dropped'].includes(hole.kind)) continue;
      if (this.mode === 'split' && hole.cameraId !== lane.key) continue;
      const x0 = x.map(Math.max(this.view.startFrame, hole.startFrame));
      const x1 = x.map(Math.min(this.view.endFrame, hole.endFrame));
      const px0 = Math.max(layout.plotLeft, x0);
      const px1 = Math.min(layout.plotLeft + layout.plotW, x1);
      if (px1 <= layout.plotLeft || px0 >= layout.plotLeft + layout.plotW) continue;
      ctx.save();
      ctx.fillStyle = 'rgba(240,180,70,0.08)';
      ctx.fillRect(px0, top, px1 - px0, h);
      ctx.fillStyle = this.dropPattern;
      ctx.globalAlpha = 0.5;
      ctx.fillRect(px0, top, px1 - px0, h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(240,180,70,0.75)';
      ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(px0, top); ctx.lineTo(px0, top + h); ctx.moveTo(px1, top); ctx.lineTo(px1, top + h); ctx.stroke();
      ctx.setLineDash([]);
      if (px1 - px0 > 14) this._drawBandLabel(ctx, (px0 + px1) / 2, top + h - 10, '短曝光漏帧', '#f3cf8a');
      ctx.restore();
    }
  }

  // Compact pill label centered on a narrow gap band (may overflow the band).
  _drawBandLabel(ctx, cx, baselineY, text, color) {
    ctx.save();
    ctx.font = '600 10.5px system-ui, sans-serif';
    const tw = ctx.measureText(text).width;
    const w = tw + 12;
    let x0 = cx - w / 2;
    x0 = Math.max(this._layout().plotLeft + 2, Math.min(x0, this._layout().plotLeft + this._layout().plotW - w - 2));
    ctx.fillStyle = 'rgba(8,13,28,0.82)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    const y0 = baselineY - 11;
    ctx.beginPath();
    ctx.roundRect(x0, y0, w, 16, 8);
    ctx.fill();
    ctx.globalAlpha = 0.55;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.fillText(text, x0 + 6, baselineY + 1);
    ctx.restore();
  }

  _strokeSeries(ctx, s, lane) {
    const style = CHANNEL_STYLE[s.id] || { color: '#ffffff', width: 1.4, dash: null };
    const { x, y, layout } = lane;
    const widthPx = layout.plotW;
    const t0 = performance.now();
    let lod;
    if (s.dense) {
      lod = bucketDense(s.dense, this.view, widthPx);
    } else {
      const i0 = lowerBound(s.xs, this.view.startFrame);
      const i1 = upperBound(s.xs, this.view.endFrame);
      lod = decimateMinMax(s.xs, s.ys, i0, i1, Math.ceil(widthPx));
    }
    this.renderTiming.lodMs = Number(((this.renderTiming.lodMs || 0) + (performance.now() - t0)).toFixed(2));

    ctx.save();
    ctx.beginPath();
    ctx.rect(layout.plotLeft, layout.plotTop, layout.plotW, layout.plotH);
    ctx.clip();
    ctx.beginPath();
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (style.dash) ctx.setLineDash(style.dash);

    // Break the polyline whenever the segment between two LOD points crosses
    // a tombstone hole, so missing observations never get bridged by a line.
    const holes = s.holes || [];
    let pen = false;
    let prevF = null;
    for (let i = 0; i < lod.x.length; i++) {
      const f = lod.x[i];
      const px = x.map(f);
      const py = y.map(lod.y[i]);
      let breakHere = false;
      if (prevF != null) {
        for (const h of holes) {
          if (prevF < h.endFrame && f > h.startFrame) { breakHere = true; break; }
        }
      }
      if (!pen || breakHere) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
      pen = true;
      prevF = f;
    }
    ctx.stroke();
    ctx.restore();
  }

  _drawEventOverlays(ctx, lane) {
    const { x, layout } = lane;
    const top = layout.plotTop, h = layout.plotH;
    for (const cert of this.certs) {
      const color = DIR_COLOR[cert.direction] || '#c9a7ff';
      const isSel = cert.certificateId === this.selectedCertId || cert.eventId === this.selectedCertId;
      if (cert.status === 'frame_precise' && cert.startFrame != null && this.toggles.events) {
        const px = x.map(cert.startFrame);
        if (px < layout.plotLeft - 20 || px > layout.plotLeft + layout.plotW + 20) continue;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = isSel ? 2.4 : 1.6;
        ctx.setLineDash([7, 4]);
        ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, top + h); ctx.stroke();
        ctx.setLineDash([]);
        // Direction arrow at top.
        const up = cert.direction === 'brighten';
        ctx.fillStyle = color;
        ctx.beginPath();
        if (up) { ctx.moveTo(px, top + 2); ctx.lineTo(px - 7, top + 12); ctx.lineTo(px + 7, top + 12); }
        else { ctx.moveTo(px, top + 14); ctx.lineTo(px - 7, top + 4); ctx.lineTo(px + 7, top + 4); }
        ctx.closePath(); ctx.fill();
        const label = `${cert.eventId || cert.certificateId} ${up ? '↑调亮' : '↓调暗'} f${cert.startFrame}`;
        ctx.font = `${isSel ? '700' : '600'} 11px system-ui, sans-serif`;
        const tw = ctx.measureText(label).width;
        const lx = Math.min(layout.plotLeft + layout.plotW - tw - 10, Math.max(layout.plotLeft + 4, px + 8));
        ctx.fillStyle = 'rgba(10,16,30,0.82)';
        ctx.fillRect(lx - 5, top + 16, tw + 10, 18);
        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.fillText(label, lx, top + 29);
        this.markerTargets.push({ kind: 'event', certId: cert.certificateId, eventId: cert.eventId, x: px, y: top + 20, r: 16 });
        ctx.restore();
      } else if (cert.startRange && this.toggles.ranges) {
        const [lo, hi] = cert.startRange;
        const x0 = x.map(lo), x1 = x.map(hi);
        const px0 = Math.max(layout.plotLeft, Math.min(x0, x1));
        const px1 = Math.min(layout.plotLeft + layout.plotW, Math.max(x0, x1));
        if (px1 < layout.plotLeft || px0 > layout.plotLeft + layout.plotW) continue;
        ctx.save();
        ctx.fillStyle = 'rgba(167,139,250,0.16)';
        ctx.fillRect(px0, top, Math.max(2, px1 - px0), h);
        ctx.strokeStyle = 'rgba(167,139,250,0.9)';
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(px0 + 0.5, top + 0.5, Math.max(2, px1 - px0 - 1), h - 1);
        ctx.setLineDash([]);
        const label = `${cert.eventId || cert.certificateId} 起始范围 [${lo}, ${hi}]`;
        ctx.fillStyle = '#d7ccff';
        ctx.font = '600 11px system-ui, sans-serif';
        ctx.textAlign = 'center';
        const cx = (px0 + px1) / 2;
        ctx.fillText(label, cx, top + 16);
        this.markerTargets.push({ kind: 'range', certId: cert.certificateId, eventId: cert.eventId, x: cx, y: top + 10, r: 14 });
        ctx.restore();
      }
    }
  }

  _drawAxes(ctx, layout, lanes) {
    ctx.strokeStyle = 'rgba(148,173,220,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(layout.plotLeft, layout.plotTop + layout.plotH);
    ctx.lineTo(layout.plotLeft + layout.plotW, layout.plotTop + layout.plotH);
    ctx.stroke();

    const xScale = lanes[0].x;
    const ticks = niceTicks(this.view.startFrame, this.view.endFrame, 10);
    ctx.fillStyle = 'rgba(176,196,232,0.85)';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    for (const t of ticks) {
      const px = xScale.map(t);
      if (px < layout.plotLeft - 1 || px > layout.plotLeft + layout.plotW + 1) continue;
      ctx.strokeStyle = 'rgba(148,173,220,0.18)';
      ctx.beginPath(); ctx.moveTo(px, layout.plotTop); ctx.lineTo(px, layout.plotTop + layout.plotH); ctx.stroke();
      ctx.fillText(formatFrameTime(Math.round(t)), px, layout.plotTop + layout.plotH + 16);
    }
    ctx.fillStyle = 'rgba(176,196,232,0.6)';
    ctx.textAlign = 'right';
    ctx.fillText('时间 (mm:ss.mmm @60fps)', layout.plotLeft + layout.plotW, layout.plotTop + layout.plotH + 30);

    if (this.mode === 'split') {
      for (const lane of lanes) {
        ctx.fillStyle = '#dbe6ff';
        ctx.font = '700 12px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(lane.key === 'CAM-A' ? '一号机 CAM-A（长/短曝光带）' : '二号机 CAM-B（长/短曝光带）', layout.plotLeft + 8, lane.layout.plotTop + 16);
      }
    } else {
      ctx.save();
      ctx.translate(14, layout.plotTop + layout.plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = 'rgba(176,196,232,0.6)';
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('标定光度 PU（各机自有标定折算后）', 0, 0);
      ctx.restore();
    }
  }

  _drawLegend(ctx, layout) {
    if (this.mode === 'stress') {
      const s = CHANNEL_STYLE.stress;
      ctx.strokeStyle = s.color; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(layout.plotLeft + 10, 12); ctx.lineTo(layout.plotLeft + 34, 12); ctx.stroke();
      ctx.fillStyle = s.color; ctx.font = '11px system-ui'; ctx.textAlign = 'left';
      ctx.fillText(s.label, layout.plotLeft + 40, 16);
      return;
    }
    let x = layout.plotLeft + 8;
    const keys = this.mode === 'split'
      ? ['CAM-A/long', 'CAM-A/short', 'CAM-B/long', 'CAM-B/short']
      : ['CAM-A/long', 'CAM-A/short', 'CAM-B/long', 'CAM-B/short'];
    ctx.font = '11px system-ui, sans-serif';
    for (const k of keys) {
      const s = this.series.find((z) => z.id === k);
      if (!s || s.visible === false || !this._exposureEnabled(s.exposure)) continue;
      const st = CHANNEL_STYLE[k];
      ctx.strokeStyle = st.color; ctx.lineWidth = st.width + 0.6;
      if (st.dash) ctx.setLineDash(st.dash);
      ctx.beginPath(); ctx.moveTo(x, 12); ctx.lineTo(x + 22, 12); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(214,226,255,0.92)';
      ctx.textAlign = 'left';
      const label = st.label;
      ctx.fillText(label, x + 27, 16);
      x += ctx.measureText(label).width + 44;
      if (x > layout.plotLeft + layout.plotW - 120) break;
    }
  }

  _drawPlayheads(ctx, lanes) {
    const draw = (where, f, lane) => {
      if (f == null || !lane) return;
      const px = lane.x.map(f);
      if (px < lane.layout.plotLeft || px > lane.layout.plotLeft + lane.layout.plotW) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, lane.layout.plotTop); ctx.lineTo(px, lane.layout.plotTop + lane.layout.plotH); ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(px, lane.layout.plotTop + lane.layout.plotH, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    };
    if (this.mode === 'split') {
      draw('CAM-A', this.playheads['CAM-A'], lanes[0]);
      draw('CAM-B', this.playheads['CAM-B'], lanes[1]);
    } else {
      draw('joint', this.playheads.joint, lanes[0]);
    }
  }

  requestOverview() {
    if (!this.overview) return;
    if (this._oraf) return;
    this._oraf = requestAnimationFrame(() => { this._oraf = 0; this.renderOverview(); });
  }

  renderOverview() {
    if (!this.octx) return;
    const ctx = this.octx;
    const w = this.overview.clientWidth, h = this.overview.clientHeight;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0a1120'; ctx.fillRect(0, 0, w, h);
    const ml = 6, mr = 6, mt = 6, mb = 6;
    const pw = w - ml - mr, ph = h - mt - mb;
    const all = this.series.filter((s) => this.mode === 'stress' || s.visible !== false);
    const yd = computeYDomain(all, 0.1);
    const x = linearScale(this.fullRange.minFrame, this.fullRange.maxFrame, ml, ml + pw);
    const y = linearScale(yd[0], yd[1], mt + ph, mt);
    for (const g of this.cameraGaps) {
      const x0 = x.map(g.startFrame), x1 = x.map(g.endFrame);
      ctx.fillStyle = 'rgba(255,107,107,0.35)';
      ctx.fillRect(x0, mt, Math.max(1, x1 - x0), ph);
    }
    for (const s of all) {
      const st = CHANNEL_STYLE[s.id] || { color: '#fff' };
      ctx.strokeStyle = st.color; ctx.lineWidth = 1;
      ctx.beginPath();
      const lod = s.dense ? bucketDense(s.dense, this.fullRange, pw) : decimateMinMax(s.xs, s.ys, 0, s.xs.length, pw);
      for (let i = 0; i < lod.x.length; i++) {
        const px = x.map(lod.x[i]), py = y.map(lod.y[i]);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    // Viewport window.
    const vx0 = x.map(this.view.startFrame), vx1 = x.map(this.view.endFrame);
    ctx.fillStyle = 'rgba(120,170,255,0.18)';
    ctx.fillRect(vx0, mt, Math.max(2, vx1 - vx0), ph);
    ctx.strokeStyle = 'rgba(160,195,255,0.9)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(vx0 + 0.5, mt + 0.5, Math.max(2, vx1 - vx0 - 1), ph - 1);
  }

  // ---- pointer interactions -------------------------------------------------
  _bindEvents() {
    const canvas = this.canvas;
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const factor = e.deltaY < 0 ? 0.82 : 1 / 0.82;
      this.zoomAround(px, factor);
      this.handlers.onUserZoom?.();
    }, { passive: false });

    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      const rect = canvas.getBoundingClientRect();
      this._drag = { x: e.clientX, y: e.clientY, px: e.clientX - rect.left, py: e.clientY - rect.top, moved: false, view: { ...this.view } };
    });
    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left, py = e.clientY - rect.top;
      if (this._drag) {
        const dx = e.clientX - this._drag.x;
        const dy = e.clientY - this._drag.y;
        if (Math.hypot(dx, dy) > 5) this._drag.moved = true;
        if (this._drag.moved) {
          const layout = this._layout();
          const framesPerPx = (this._drag.view.endFrame - this._drag.view.startFrame) / layout.plotW;
          this.view = panView(this._drag.view, -dx * framesPerPx, {
            minFrame: this.fullRange.minFrame, maxFrame: this.fullRange.maxFrame,
          });
          this.requestRender(); this.requestOverview();
        }
      } else {
        this._updateHover(px, py);
      }
    });
    canvas.addEventListener('pointerup', (e) => {
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left, py = e.clientY - rect.top;
      const drag = this._drag;
      this._drag = null;
      if (drag && !drag.moved) this._handleClick(px, py);
    });
    canvas.addEventListener('pointerleave', () => { this.hover = null; this.handlers.onHover?.(null); });
    canvas.addEventListener('dblclick', () => this.resetView());

    if (this.overview) {
      this.overview.addEventListener('pointerdown', (e) => {
        this.overview.setPointerCapture(e.pointerId);
        this._overviewDrag = { x: e.clientX };
        this._overviewPanTo(e);
      });
      this.overview.addEventListener('pointermove', (e) => { if (this._overviewDrag) this._overviewPanTo(e); });
      this.overview.addEventListener('pointerup', () => { this._overviewDrag = null; });
    }
  }

  _overviewPanTo(e) {
    const rect = this.overview.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const ml = 6, mr = 6, pw = rect.width - ml - mr;
    const f = this.fullRange.minFrame + ((px - ml) / pw) * (this.fullRange.maxFrame - this.fullRange.minFrame);
    const span = this.view.endFrame - this.view.startFrame;
    this.view = { startFrame: f - span / 2, endFrame: f + span / 2 };
    if (this.view.startFrame < this.fullRange.minFrame) {
      this.view = { startFrame: this.fullRange.minFrame, endFrame: this.fullRange.minFrame + span };
    }
    if (this.view.endFrame > this.fullRange.maxFrame) {
      this.view = { endFrame: this.fullRange.maxFrame, startFrame: this.fullRange.maxFrame - span };
    }
    this.requestRender(); this.requestOverview();
    this.handlers.onViewChange?.(this.getView());
  }

  _updateHover(px, py) {
    const layout = this._layout();
    const lanes = this._lanes || this._laneScales(layout);
    let hit = null;
    if (this.mode === 'split') {
      const lane = lanes.find((l) => py >= l.layout.plotTop && py <= l.layout.plotTop + l.layout.plotH);
      if (lane) hit = this._pickInLane(px, py, lane);
    } else {
      hit = this._pickInLane(px, py, lanes[0]);
    }
    this.hover = hit;
    this.handlers.onHover?.(hit, { px, py });
    this.canvas.style.cursor = hit ? 'crosshair' : 'default';
  }

  _pickInLane(px, py, lane) {
    const candidates = this.markerTargets.filter((m) => Math.abs(m.y - py) < 40 && Math.abs(m.x - px) < 24);
    const marker = candidates.sort((a, b) => Math.hypot(a.x - px, a.y - py) - Math.hypot(b.x - px, b.y - py))[0];
    if (marker) return { kind: 'marker', ...marker };
    const seriesList = lane.series
      .filter((s) => s.visible !== false && (this.mode === 'stress' || this._exposureEnabled(s.exposure)))
      .map((s) => ({ id: s.id, cameraId: s.cameraId, exposure: s.exposure, xs: s.xs, ys: s.ys }));
    return hitTest(px, py, this.view, lane.layout, lane.yDomain, seriesList, 16);
  }

  _handleClick(px, py) {
    const layout = this._layout();
    const lanes = this._lanes || this._laneScales(layout);
    if (this.mode === 'split') {
      const lane = lanes.find((l) => py >= l.layout.plotTop && py <= l.layout.plotTop + l.layout.plotH);
      if (!lane) return;
      const marker = this.markerTargets.find((m) => Math.hypot(m.x - px, m.y - py) < 18);
      if (marker) return this.handlers.onEventPick?.(marker);
      const hit = this._pickInLane(px, py, lane);
      if (hit && hit.f != null) this.handlers.onFramePick?.(hit, lane.key);
    } else {
      const marker = this.markerTargets.find((m) => Math.hypot(m.x - px, m.y - py) < 18);
      if (marker) return this.handlers.onEventPick?.(marker);
      const hit = this._pickInLane(px, py, lanes[0]);
      if (hit && hit.f != null) this.handlers.onFramePick?.(hit, null);
    }
  }
}

// Pixel-bucket decimation for dense grids (array indexed by frame, null=hole).
function bucketDense(dense, view, widthPx) {
  const f0 = Math.max(0, Math.floor(view.startFrame));
  const f1 = Math.min(dense.length - 1, Math.ceil(view.endFrame));
  const span = Math.max(1, f1 - f0);
  const buckets = Math.max(2, Math.floor(widthPx));
  const x = [], y = [];
  for (let b = 0; b < buckets; b++) {
    const bs = f0 + Math.floor((b * span) / buckets);
    const be = f0 + Math.floor(((b + 1) * span) / buckets);
    let yMin = Infinity, yMax = -Infinity, iMin = bs, iMax = bs, first = null, last = null;
    for (let f = bs; f < be; f++) {
      const v = dense[f];
      if (v == null || !Number.isFinite(v)) continue;
      if (first === null) first = f;
      last = f;
      if (v < yMin) { yMin = v; iMin = f; }
      if (v > yMax) { yMax = v; iMax = f; }
    }
    if (first === null) continue;
    const idxs = [...new Set([first, last, iMin, iMax])].sort((a, c) => a - c);
    for (const f of idxs) { x.push(f); y.push(dense[f]); }
  }
  return { x, y };
}
