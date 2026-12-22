// Exact "what is here?" lookups (building, road, water, wood…) in metres, independent of route length.
import { pointInRing } from './roofs.js';

const CELL = 24;

export class Occupancy {
  constructor() {
    this.segs = new Map();
    this.polys = new Map();
    this.wide = [];
  }

  addSegment(kind, ax, az, bx, bz, halfWidth) {
    const s = { kind, ax, az, bx, bz, w: halfWidth };
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / (CELL * 0.5)));
    let last = '';
    for (let i = 0; i <= n; i++) {
      const k = `${Math.floor((ax + ((bx - ax) * i) / n) / CELL)}:${Math.floor((az + ((bz - az) * i) / n) / CELL)}`;
      if (k === last) continue;
      last = k;
      if (!this.segs.has(k)) this.segs.set(k, []);
      this.segs.get(k).push(s);
    }
  }

  addPolygon(kind, ring, holes = []) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const [x, z] of ring) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      z0 = Math.min(z0, z);
      z1 = Math.max(z1, z);
    }
    const p = { kind, ring, holes, x0, x1, z0, z1 };
    if ((x1 - x0) * (z1 - z0) > (CELL * 8) ** 2) {
      this.wide.push(p);
      return;
    }
    for (let gz = Math.floor((z0 - 6) / CELL); gz <= Math.floor((z1 + 6) / CELL); gz++) {
      for (let gx = Math.floor((x0 - 6) / CELL); gx <= Math.floor((x1 + 6) / CELL); gx++) {
        const k = `${gx}:${gz}`;
        if (!this.polys.has(k)) this.polys.set(k, []);
        this.polys.get(k).push(p);
      }
    }
  }

  inPolygon(kind, x, z, margin = 0) {
    const test = (p) => {
      if (p.kind !== kind || x < p.x0 - margin || x > p.x1 + margin || z < p.z0 - margin || z > p.z1 + margin) return false;
      if (pointInRing(x, z, p.ring)) return !p.holes.some((h) => pointInRing(x, z, h));
      return margin > 0 && p.ring.some((a, i) => segDist(x, z, a, p.ring[(i + 1) % p.ring.length]) < margin);
    };
    return (this.polys.get(`${Math.floor(x / CELL)}:${Math.floor(z / CELL)}`) || []).some(test) || this.wide.some(test);
  }

  nearSegment(kind, x, z, margin = 0) {
    const gx = Math.floor(x / CELL);
    const gz = Math.floor(z / CELL);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const s of this.segs.get(`${gx + dx}:${gz + dz}`) || []) {
        if (s.kind === kind && segDist(x, z, [s.ax, s.az], [s.bx, s.bz]) < s.w + margin) return true;
      }
    }
    return false;
  }
}

function segDist(x, z, a, b) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / l2)) : 0;
  return Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t);
}
