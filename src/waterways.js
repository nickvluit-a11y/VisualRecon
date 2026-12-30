// Canals, rivers, lakes with their banks, plus bridges and railway tracks.
import * as THREE from 'three';
import { TessellateModifier } from 'three/addons/modifiers/TessellateModifier.js';
import { createWaterMaterial } from './materials.js';
import { signedArea } from './roofs.js';

const STONE = [0.3, 0.27, 0.23];
const COPING = [0.42, 0.4, 0.36];
const GRASS = [0.1, 0.15, 0.05];
const GRASS_TOP = [0.13, 0.19, 0.065];
const STEEL = [0.045, 0.07, 0.06];

class Colored {
  constructor() {
    this.pos = [];
    this.norm = [];
    this.col = [];
  }

  quad(a, b, c, d, n, col) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const face = (u[1] * v[2] - u[2] * v[1]) * n[0] + (u[2] * v[0] - u[0] * v[2]) * n[1] + (u[0] * v[1] - u[1] * v[0]) * n[2];
    for (const p of face < 0 ? [a, c, b, a, d, c] : [a, b, c, a, c, d]) {
      this.pos.push(...p);
      this.norm.push(...n);
      this.col.push(...col);
    }
  }

  /** Upright box between two points, `w` wide. */
  beam(a, b, w, h, col) {
    const l = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
    const sx = (-(b[2] - a[2]) / l) * w * 0.5;
    const sz = ((b[0] - a[0]) / l) * w * 0.5;
    const P = (p, s, y) => [p[0] + sx * s, p[1] + y, p[2] + sz * s];
    const n = [sx / (w * 0.5), 0, sz / (w * 0.5)];
    this.quad(P(a, 1, 0), P(b, 1, 0), P(b, 1, h), P(a, 1, h), n, col);
    this.quad(P(a, -1, 0), P(b, -1, 0), P(b, -1, h), P(a, -1, h), [-n[0], 0, -n[2]], col);
    this.quad(P(a, -1, h), P(b, -1, h), P(b, 1, h), P(a, 1, h), [0, 1, 0], col);
  }

  mesh(material) {
    if (!this.pos.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.norm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    const m = new THREE.Mesh(g, material);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  }
}

const vertexColorMat = () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, side: THREE.DoubleSide });

export function buildWater({ recon, project, groundY, occ, terrain, uTime }) {
  const group = new THREE.Group();
  const mat = createWaterMaterial(uTime);
  const isCity = Boolean(recon?.isCityPack);
  const hasUrbanBlocks = (recon?.urbanPolys?.length || 0) > 0 && terrain.maxEle - terrain.minEle < 28;
  // In historic Utrecht Centrum, canals sit ~1.35m sunken for two-level wharves; flat urban canal cities sit ~0.38m below street quays
  const WATER_OFFSET_Y = isCity ? -1.35 : hasUrbanBlocks ? -0.35 : 0.05;
  const halfW = terrain.widthM / 2;
  const halfD = terrain.depthM / 2;
  const maxEdge = Math.max(9, terrain.cellM * 1.2);
  const banks = new Colored();
  const BRICK_QUAY = [0.36, 0.21, 0.16];
  const WHARF_STONE = [0.34, 0.33, 0.31];
  const CELLAR_DOOR = [0.07, 0.09, 0.08];
  const RAIL_IRON = [0.09, 0.11, 0.12];

  const canalBikeSpots = [];
  const houseboatSpots = [];
  let bankCounter = 0;

  const bank = (a, b, side) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.8) return;
    const steps = Math.max(1, Math.ceil(len / 3.8));
    // Unit vector pointing outward from water onto the bank
    const ox = ((b[1] - a[1]) / (len || 1)) * side;
    const oz = (-(b[0] - a[0]) / (len || 1)) * side;
    const segYaw = Math.atan2(b[0] - a[0], b[1] - a[1]);

    for (let i = 0; i < steps; i++) {
      const at = (t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const p = at(i / steps);
      const q = at((i + 1) / steps);
      const mx = (p[0] + q[0]) / 2;
      const mz = (p[1] + q[1]) / 2;
      if (Math.abs(mx) > halfW || Math.abs(mz) > halfD) continue;
      if (!isCity && occ.nearSegment('road', mx, mz, 0.35)) continue;
      const town = isCity || occ.inPolygon('building', mx, mz, 10) || occ.inPolygon('urban', mx, mz);
      const V = (s, off, y) => {
        const x = s[0] + ox * off;
        const z = s[1] + oz * off;
        return [x, groundY(x, z) + y, z];
      };
      if (town) {
        bankCounter++;
        const n = [-ox, 0, -oz]; // Facing toward canal water
        if (isCity) {
          // Authentic Utrecht Two-Level Wharf Canal (Oudegracht / Nieuwegracht):
          // 1) Lower water-edge masonry wall (-1.45m .. -0.95m)
          banks.quad(V(p, 0, -1.48), V(q, 0, -1.48), V(q, 0, -0.96), V(p, 0, -0.96), n, STONE);
          // 2) Sunken waterside stone wharf terrace (werf, 0 .. 1.55m recessed, at y = -0.96m)
          banks.quad(V(p, 0, -0.96), V(q, 0, -0.96), V(q, 1.55, -0.94), V(p, 1.55, -0.94), [0, 1, 0], WHARF_STONE);
          // 3) Historic brick upper quay wall rising from wharf (-0.94m) to street level (+0.14m)
          banks.quad(V(p, 1.55, -0.96), V(q, 1.55, -0.96), V(q, 1.55, 0.14), V(p, 1.55, 0.14), n, BRICK_QUAY);
          // Dark recessed werfkelder (wharf cellar) doorway every other bay!
          if (bankCounter % 2 === 0 && len / steps >= 2.2) {
            const c0 = at((i + 0.24) / steps);
            const c1 = at((i + 0.76) / steps);
            banks.quad(V(c0, 1.52, -0.94), V(c1, 1.52, -0.94), V(c1, 1.52, -0.14), V(c0, 1.52, -0.14), n, CELLAR_DOOR);
          }
          // 4) Bluestone street-level coping + cast-iron Dutch canal railing along street edge!
          banks.quad(V(p, 1.5, 0.14), V(q, 1.5, 0.14), V(q, 2.05, 0.11), V(p, 2.05, 0.11), [0, 1, 0], COPING);
          const rA = V(p, 1.62, 0.14);
          const rB = V(q, 1.62, 0.14);
          if (!occ.nearSegment('road', mx + ox * 1.6, mz + oz * 1.6, -0.8)) {
            banks.beam([rA[0], rA[1] + 0.86, rA[2]], [rB[0], rB[1] + 0.86, rB[2]], 0.05, 0.045, RAIL_IRON);
            banks.beam([rA[0], rA[1] + 0.46, rA[2]], [rB[0], rB[1] + 0.46, rB[2]], 0.035, 0.035, RAIL_IRON);
            banks.beam([rA[0] - 0.02, rA[1], rA[2]], [rA[0] + 0.02, rA[1], rA[2]], 0.05, 0.9, RAIL_IRON);

            // Lock parked Dutch omafietsen along the canal railing!
            if (bankCounter % 5 === 0 && canalBikeSpots.length < 220) {
              const bx = mx + ox * 1.92;
              const bz = mz + oz * 1.92;
              if (!occ.inPolygon('building', bx, bz, 0.6) && !occ.inPolygon('water', bx, bz, 0.4)) {
                canalBikeSpots.push({ x: bx, y: groundY(bx, bz) + 0.11, z: bz, rotY: segYaw });
              }
            }
          }
          // Moored Dutch houseboats (woonboten) along wide outer Singel canals
          if (bankCounter % 31 === 0 && houseboatSpots.length < 26) {
            const hx = mx - ox * 3.1;
            const hz = mz - oz * 3.1;
            if (occ.inPolygon('water', hx, hz) && occ.inPolygon('water', hx - ox * 2.5, hz - oz * 2.5)) {
              houseboatSpots.push({ x: hx, y: groundY(hx, hz) + WATER_OFFSET_Y, z: hz, rotY: segYaw });
            }
          }
        } else {
          // Classic Amsterdam / European Brick Canal Quay Wall, Bluestone Coping, Cast-Iron Railing & Houseboats!
          const wBot = WATER_OFFSET_Y - 0.25;
          banks.quad(V(p, 0, wBot), V(q, 0, wBot), V(q, 0, 0.26), V(p, 0, 0.26), n, BRICK_QUAY);
          banks.quad(V(p, 0, 0.26), V(q, 0, 0.26), V(q, 0.58, 0.14), V(p, 0.58, 0.14), [0, 1, 0], COPING);
          banks.quad(V(p, 0.58, 0.14), V(q, 0.58, 0.14), V(q, 1.45, 0.04), V(p, 1.45, 0.04), [0, 1, 0], WHARF_STONE);

          if (!occ.nearSegment('road', mx + ox * 0.3, mz + oz * 0.3, 0.2)) {
            const rA = V(p, 0.22, 0.24);
            const rB = V(q, 0.22, 0.24);
            banks.beam([rA[0], rA[1] + 0.82, rA[2]], [rB[0], rB[1] + 0.82, rB[2]], 0.048, 0.042, RAIL_IRON);
            banks.beam([rA[0], rA[1] + 0.44, rA[2]], [rB[0], rB[1] + 0.44, rB[2]], 0.032, 0.032, RAIL_IRON);
            banks.beam([rA[0] - 0.02, rA[1], rA[2]], [rA[0] + 0.02, rA[1], rA[2]], 0.048, 0.86, RAIL_IRON);

            if (bankCounter % 6 === 0 && canalBikeSpots.length < 180) {
              const bx = mx + ox * 0.65;
              const bz = mz + oz * 0.65;
              if (!occ.inPolygon('building', bx, bz, 0.6) && !occ.inPolygon('water', bx, bz, 0.4)) {
                canalBikeSpots.push({ x: bx, y: groundY(bx, bz) + 0.11, z: bz, rotY: segYaw });
              }
            }
          }
          if (bankCounter % 28 === 0 && houseboatSpots.length < 24) {
            const hx = mx - ox * 3.0;
            const hz = mz - oz * 3.0;
            if (occ.inPolygon('water', hx, hz) && occ.inPolygon('water', hx - ox * 2.5, hz - oz * 2.5)) {
              houseboatSpots.push({ x: hx, y: groundY(hx, hz) + WATER_OFFSET_Y, z: hz, rotY: segYaw });
            }
          }
        }
      } else {
        const up = [-ox * 0.45, 0.89, -oz * 0.45];
        banks.quad(V(p, -0.3, 0.03), V(q, -0.3, 0.03), V(q, 0.7, 0.42), V(p, 0.7, 0.42), up, GRASS);
        banks.quad(V(p, 0.7, 0.42), V(q, 0.7, 0.42), V(q, 2.6, 0.01), V(p, 2.6, 0.01), [0, 1, 0], GRASS_TOP);
      }
    }
  };

  const pos = [];
  for (const wp of recon.waterPolys || []) {
    let ring = wp.outer.map(project);
    let clipped = wp.clipped || [];
    if (ring.length < 3) continue;
    if (signedArea(ring) < 0) {
      ring = [...ring].reverse();
      clipped = [...clipped].reverse();
    }
    const holes = (wp.holes || []).map((h) => h.map(project)).filter((h) => h.length >= 3);
    const v2 = (r) => r.map((p) => new THREE.Vector2(p[0], p[1]));
    const all = [ring, ...holes].flat();
    for (const tri of THREE.ShapeUtils.triangulateShape(v2(ring), holes.map(v2))) {
      const t = tri.map((i) => all[i]);
      if (t.every((p) => p[0] < -halfW) || t.every((p) => p[0] > halfW) || t.every((p) => p[1] < -halfD) || t.every((p) => p[1] > halfD)) continue;
      for (const p of t) pos.push(p[0], 0, p[1]);
    }
    ring.forEach((a, i) => {
      const j = (i + 1) % ring.length;
      if (clipped[i] && clipped[j]) return;
      bank(a, ring[j], 1);
    });
    for (const h of holes) {
      const r = signedArea(h) > 0 ? [...h].reverse() : h;
      r.forEach((a, i) => bank(a, r[(i + 1) % r.length], 1));
    }
  }

  const finish = (geom) => {
    const p = geom.attributes.position;
    const n = new Float32Array(p.count * 3);
    for (let i = 0; i < p.count; i++) {
      p.setY(i, groundY(p.getX(i), p.getZ(i)) + WATER_OFFSET_Y);
      n[i * 3 + 1] = 1;
    }
    geom.setAttribute('normal', new THREE.BufferAttribute(n, 3));
    const m = new THREE.Mesh(geom, mat);
    m.receiveShadow = true;
    m.renderOrder = 1;
    group.add(m);
  };

  if (pos.length) {
    let g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g = new TessellateModifier(maxEdge, 9).modify(g);
    finish(g);
  }

  const ribbon = [];
  for (const w of recon.waterways || []) {
    const pts = roundCorners(w.coords.map(project), 4);
    const hw = (w.widthM || 4) / 2;
    const { left, right } = offsetLine(densify(pts, maxEdge), hw);
    for (let i = 0; i < left.length - 1; i++) {
      const mid = [(left[i][0] + right[i + 1][0]) / 2, (left[i][1] + right[i + 1][1]) / 2];
      if (occ.inPolygon('water', mid[0], mid[1])) continue; // already covered by the mapped surface
      const [a, b, c, d] = [left[i], right[i], right[i + 1], left[i + 1]];
      ribbon.push(a[0], 0, a[1], b[0], 0, b[1], c[0], 0, c[1], a[0], 0, a[1], c[0], 0, c[1], d[0], 0, d[1]);
      bank(a, d, 1);
      bank(b, c, -1);
    }
  }
  if (ribbon.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(ribbon, 3));
    finish(g);
  }
  const bm = banks.mesh(vertexColorMat());
  if (bm) group.add(bm);

  // Build moored Dutch Singel houseboats (woonboten)
  if (houseboatSpots.length) {
    const hullGeo = new THREE.BoxGeometry(3.8, 1.15, 11.5);
    hullGeo.translate(0, 0.35, 0);
    const cabinGeo = new THREE.BoxGeometry(3.3, 2.05, 9.2);
    cabinGeo.translate(0, 1.75, 0);
    const roofGeo = new THREE.BoxGeometry(3.55, 0.16, 9.6);
    roofGeo.translate(0, 2.82, 0);

    const hullMat = new THREE.MeshStandardMaterial({ color: 0x22262b, roughness: 0.65, metalness: 0.35 });
    const cabinMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.78 });
    const roofMat = new THREE.MeshStandardMaterial({ color: 0x3b4046, roughness: 0.7 });

    const nHb = houseboatSpots.length;
    const mHull = new THREE.InstancedMesh(hullGeo, hullMat, nHb);
    const mCabin = new THREE.InstancedMesh(cabinGeo, cabinMat, nHb);
    const mRoof = new THREE.InstancedMesh(roofGeo, roofMat, nHb);
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    const cabinTones = [0xd8d2c5, 0x5c6e64, 0x735240, 0xc7ced4, 0x455566];

    houseboatSpots.forEach((hb, i) => {
      dummy.position.set(hb.x, hb.y, hb.z);
      dummy.rotation.set(0, hb.rotY, 0);
      dummy.updateMatrix();
      mHull.setMatrixAt(i, dummy.matrix);
      mCabin.setMatrixAt(i, dummy.matrix);
      mRoof.setMatrixAt(i, dummy.matrix);
      col.setHex(cabinTones[i % cabinTones.length]);
      mCabin.setColorAt(i, col);
    });
    for (const im of [mHull, mCabin, mRoof]) {
      im.castShadow = true;
      im.receiveShadow = true;
      group.add(im);
    }
  }

  group.userData.canalBikeSpots = canalBikeSpots;
  return group;
}

export function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

/** Replaces sharp bends by a short curve of about `r` metres. */
export function roundCorners(pts, r) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const a = pts[i - 1];
    const b = pts[i + 1];
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    if (la < 0.5 || lb < 0.5) continue;
    const dot = ((a[0] - p[0]) * (b[0] - p[0]) + (a[1] - p[1]) * (b[1] - p[1])) / (la * lb);
    if (dot < -0.985) {
      out.push(p);
      continue;
    }
    const d = Math.min(r, la * 0.45, lb * 0.45);
    const s = [p[0] + ((a[0] - p[0]) / la) * d, p[1] + ((a[1] - p[1]) / la) * d];
    const e = [p[0] + ((b[0] - p[0]) / lb) * d, p[1] + ((b[1] - p[1]) / lb) * d];
    for (let k = 0; k <= 4; k++) {
      const t = k / 4;
      const m = 1 - t;
      out.push([m * m * s[0] + 2 * m * t * p[0] + t * t * e[0], m * m * s[1] + 2 * m * t * p[1] + t * t * e[1]]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

export function offsetLine(pts, d) {
  const left = [];
  const right = [];
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const nx = -(b[1] - a[1]) / l;
    const nz = (b[0] - a[0]) / l;
    left.push([p[0] - nx * d, p[1] - nz * d]);
    right.push([p[0] + nx * d, p[1] + nz * d]);
  });
  return { left, right };
}

/** Bridge decks: a gentle arch between both banks. Used for the road surface and for the rider. */
export class Bridges {
  constructor(roads, project, groundY) {
    this.list = [];
    for (const r of roads) {
      if (r.brunnel !== 'bridge' || r.coords.length < 2) continue;
      const pts = r.coords.map(project);
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const len = cum[cum.length - 1];
      if (len < 3) continue;
      const b = {
        pts, cum, len, road: r,
        hw: (r.widthM || 4) / 2,
        rise: Math.min(3.2, 0.35 + len * 0.028),
        y0: groundY(...pts[0]),
        y1: groundY(...pts[pts.length - 1]),
      };
      r.bridge = b;
      this.list.push(b);
    }
    this.groundY = groundY;
  }

  deckY(b, s, x, z) {
    const t = Math.max(0, Math.min(1, s / b.len));
    const line = b.y0 + (b.y1 - b.y0) * t;
    return Math.max(line, this.groundY(x, z)) + b.rise * Math.sin(Math.PI * t) ** 0.8;
  }

  /** Deck height at a spot when travelling in direction (dx, dz), or null when no bridge carries that line. */
  heightAt(x, z, dx, dz) {
    let best = null;
    for (const b of this.list) {
      if (Math.hypot(b.pts[0][0] - x, b.pts[0][1] - z) > b.len + 12) continue;
      for (let i = 0; i < b.pts.length - 1; i++) {
        const [ax, az] = b.pts[i];
        const ex = b.pts[i + 1][0] - ax;
        const ez = b.pts[i + 1][1] - az;
        const l = Math.hypot(ex, ez);
        if (l < 0.1) continue;
        const t = ((x - ax) * ex + (z - az) * ez) / (l * l);
        if (t < 0 || t > 1) continue;
        const off = Math.abs((x - ax) * ez - (z - az) * ex) / l;
        if (off > b.hw + 2.5 || Math.abs(ex * dx + ez * dz) / l < 0.7) continue;
        const y = this.deckY(b, b.cum[i] + t * l, x, z);
        if (best === null || off < best.off) best = { y, off };
      }
    }
    return best ? best.y : null;
  }

  buildStructures(sidewalkFor) {
    const g = new Colored();
    for (const b of this.list) {
      const line = densify(b.pts, 2);
      const hw = b.hw + sidewalkFor(b.road);
      const { left, right } = offsetLine(line, hw);
      let s = 0;
      const ys = line.map((p, i) => {
        if (i) s += Math.hypot(p[0] - line[i - 1][0], p[1] - line[i - 1][1]);
        return this.deckY(b, s, p[0], p[1]) + 0.09;
      });
      for (const [side, sign] of [[left, -1], [right, 1]]) {
        for (let i = 0; i < line.length - 1; i++) {
          const p = side[i];
          const q = side[i + 1];
          const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
          const n = [(-(q[1] - p[1]) / l) * sign, 0, ((q[0] - p[0]) / l) * sign];
          const A = [p[0], ys[i], p[1]];
          const B = [q[0], ys[i + 1], q[1]];
          const down = (v, d) => [v[0], v[1] - d, v[2]];
          g.quad(down(A, 0.42), down(B, 0.42), down(B, -0.1), down(A, -0.1), n, STONE);
          g.beam(down(A, -0.1), down(B, -0.1), 0.3, 0.07, COPING);
          for (const h of [0.5, 0.98]) g.beam([A[0], A[1] + h, A[2]], [B[0], B[1] + h, B[2]], 0.055, 0.05, STEEL);
          g.beam([A[0] - 0.03, A[1] + 0.1, A[2]], [A[0] + 0.03, A[1] + 0.1, A[2]], 0.06, 0.92, STEEL);
        }
      }
      for (let i = 0; i < line.length - 1; i++) {
        const d = 0.42;
        g.quad([left[i][0], ys[i] - d, left[i][1]], [right[i][0], ys[i] - d, right[i][1]], [right[i + 1][0], ys[i + 1] - d, right[i + 1][1]], [left[i + 1][0], ys[i + 1] - d, left[i + 1][1]], [0, -1, 0], STONE);
      }
      // Piers under longer spans
      const piers = Math.floor(b.len / 16);
      for (let k = 1; k <= piers; k++) {
        const i = Math.round((k / (piers + 1)) * (line.length - 1));
        const y = this.groundY(...line[i]) - 0.3;
        if (ys[i] - 0.42 - y < 0.5) continue;
        const shrink = (p) => [line[i][0] + (p[0] - line[i][0]) * 0.86, y, line[i][1] + (p[1] - line[i][1]) * 0.86];
        g.beam(shrink(left[i]), shrink(right[i]), 0.9, ys[i] - 0.42 - y, STONE);
      }
    }
    return g.mesh(vertexColorMat());
  }
}

export function buildRails({ rails, project, groundY, occ }) {
  if (!rails?.length) return null;
  const pos = [];
  const uv = [];
  const steel = new Colored();
  for (const r of rails) {
    const line = densify(roundCorners(r.coords.map(project), 12), 5);
    const { left, right } = offsetLine(line, 1.7);
    const h = line.map((p) => groundY(p[0], p[1]) + (occ.nearSegment('road', p[0], p[1], 1) ? 0.07 : 0.32));
    let s = 0;
    for (let i = 0; i < line.length - 1; i++) {
      const l = Math.hypot(line[i + 1][0] - line[i][0], line[i + 1][1] - line[i][1]);
      const V = (p, y, u, v) => {
        pos.push(p[0], y, p[1]);
        uv.push(u, v);
      };
      const v0 = s / 2.4;
      const v1 = (s + l) / 2.4;
      V(left[i], h[i], 0, v0); V(right[i], h[i], 1, v0); V(right[i + 1], h[i + 1], 1, v1);
      V(left[i], h[i], 0, v0); V(right[i + 1], h[i + 1], 1, v1); V(left[i + 1], h[i + 1], 0, v1);
      const nx = (right[i][0] - left[i][0]) / 3.4;
      const nz = (right[i][1] - left[i][1]) / 3.4;
      for (const o of [-0.72, 0.72]) {
        steel.beam([line[i][0] + nx * o, h[i], line[i][1] + nz * o], [line[i + 1][0] + nx * o, h[i + 1], line[i + 1][1] + nz * o], 0.07, 0.14, [0.26, 0.23, 0.21]);
      }
      s += l;
    }
  }
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const x = c.getContext('2d');
  x.fillStyle = '#6f675e';
  x.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 5200; i++) {
    const g = 70 + Math.random() * 85;
    x.fillStyle = `rgb(${g + 8},${g + 2},${g - 6})`;
    x.fillRect(Math.random() * 256, Math.random() * 256, 3, 3);
  }
  for (let i = 0; i < 4; i++) {
    x.fillStyle = '#948f86';
    x.fillRect(36, i * 64 + 20, 184, 24);
    x.fillStyle = 'rgba(0,0,0,.35)';
    x.fillRect(36, i * 64 + 44, 184, 4);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(pos.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  const group = new THREE.Group();
  const bed = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95, side: THREE.DoubleSide }));
  bed.receiveShadow = true;
  const sm = steel.mesh(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.35, metalness: 0.7, side: THREE.DoubleSide }));
  group.add(bed, sm);
  return group;
}
