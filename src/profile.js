import { SURFACE_CATEGORIES } from './recon.js';

export class ElevationProfile {
  constructor(canvas, onScrubIndex) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onScrubIndex = onScrubIndex;
    this.route = null;
    this.hotspots = [];
    this.activeIdx = 0;
    this.isScrubbing = false;

    this._bindEvents();
  }

  _bindEvents() {
    const pick = (e) => {
      if (!this.route) return;
      const rect = this.canvas.getBoundingClientRect();
      const padL = 34;
      const padR = 22;
      const w = Math.max(10, rect.width - padL - padR);
      const t = Math.max(0, Math.min(1, (e.clientX - rect.left - padL) / w));
      const idx = Math.round(t * (this.route.points.length - 1));
      this.setActiveIndex(idx);
      this.onScrubIndex?.(idx);
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      this.isScrubbing = true;
      this.canvas.setPointerCapture?.(e.pointerId);
      pick(e);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (this.isScrubbing) pick(e);
    });
    window.addEventListener('pointerup', () => {
      this.isScrubbing = false;
    });
    window.addEventListener('resize', () => this.draw());
  }

  setData(route, hotspots) {
    this.route = route;
    this.hotspots = hotspots || [];
    this.activeIdx = 0;
    this.draw();
  }

  setActiveIndex(idx) {
    if (!this.route) return;
    this.activeIdx = Math.max(0, Math.min(this.route.points.length - 1, Math.round(idx)));
    this.draw();
  }

  draw() {
    if (!this.route) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const W = rect.width;
    const H = rect.height;
    ctx.clearRect(0, 0, W, H);

    const padL = 34;
    const padR = 22;
    const padT = 8;
    const padB = 15;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const pts = this.route.points;
    let minE = Infinity,
      maxE = -Infinity;
    for (const p of pts) {
      if (p.ele < minE) minE = p.ele;
      if (p.ele > maxE) maxE = p.ele;
    }
    const spanE = Math.max(8, maxE - minE);

    const xOf = (i) => padL + (i / Math.max(1, pts.length - 1)) * plotW;
    const yOf = (ele) => padT + plotH - ((ele - minE) / spanE) * plotH;

    ctx.fillStyle = '#8a99a8';
    ctx.font = '500 9.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(maxE)}m`, padL - 4, padT + 7);
    ctx.fillText(`${Math.round(minE)}m`, padL - 4, padT + plotH);

    const baseY = padT + plotH;
    for (let i = 0; i < pts.length - 1; i++) {
      const x0 = xOf(i);
      const x1 = xOf(i + 1);
      const y0 = yOf(pts[i].ele);
      const y1 = yOf(pts[i + 1].ele);
      const col = (SURFACE_CATEGORIES[pts[i].surfaceCat] || SURFACE_CATEGORIES.fast_gravel).color;

      ctx.fillStyle = col + '44';
      ctx.beginPath();
      ctx.moveTo(x0, baseY);
      ctx.lineTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.lineTo(x1, baseY);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }

    // Unclipped distance labels along bottom
    ctx.fillStyle = '#8a99a8';
    ctx.textAlign = 'center';
    const totalKm = this.route.totalKm;
    const ticks = Math.min(6, Math.max(2, Math.floor(plotW / 95)));
    for (let t = 0; t <= ticks; t++) {
      const frac = t / ticks;
      ctx.fillText(`${(frac * totalKm).toFixed(1)} km`, padL + frac * plotW, H - 2);
    }

    for (const hs of this.hotspots) {
      const hx = xOf(hs.pointIdx);
      const hy = yOf(pts[hs.pointIdx]?.ele ?? minE);
      ctx.fillStyle =
        hs.type === 'mystery' ? '#2da8d8' : hs.type === 'steep' || hs.type === 'gate' ? '#e55343' : '#e58e26';
      ctx.beginPath();
      ctx.arc(hx, Math.max(padT + 3, hy - 4), 3, 0, Math.PI * 2);
      ctx.fill();
    }

    const ax = xOf(this.activeIdx);
    const ay = yOf(pts[this.activeIdx].ele);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(ax, padT - 1);
    ctx.lineTo(ax, baseY);
    ctx.stroke();

    ctx.fillStyle = '#e58e26';
    ctx.strokeStyle = '#101418';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(ax, ay, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}
