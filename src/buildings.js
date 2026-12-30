// Buildings: terraces, wings, pitched roofs with eaves, and streamed 3DBAG shapes.
// Geometry is split into map cells, so the graphics card can skip everything off-screen and
// a single cell can be rebuilt when measured shapes arrive.
import * as THREE from 'three';
import { cleanRing, findTerraces, guessEaveHeight, planRoof, pointInRing, signedArea } from './roofs.js';
import { createFacadeMaterial, createRoofMaterial, createTrimMaterial } from './materials.js';
import { rdToWgs84, wgs84ToRd } from './rd.js';
import { isMobileOrLowMemDevice } from './terrain.js';

const CELL = 150;
export const WALL = { NORMAL: 0, GABLE: 1, DORMER: 2, PLAIN: 3, CHURCH: 4 };
const fract = (x) => x - Math.floor(x);
const cellKey = (x, z) => `${Math.floor(x / CELL)}:${Math.floor(z / CELL)}`;

// Facade colours by building period: [r, g, b, isBrick]
const PALETTES = [
  [1850, [[0.42, 0.25, 0.19, 1], [0.35, 0.22, 0.18, 1], [0.8, 0.77, 0.7, 0], [0.5, 0.31, 0.22, 1], [0.66, 0.6, 0.5, 0]]],
  [1920, [[0.47, 0.25, 0.18, 1], [0.4, 0.23, 0.18, 1], [0.55, 0.32, 0.22, 1], [0.79, 0.76, 0.69, 0]]],
  [1946, [[0.44, 0.25, 0.18, 1], [0.38, 0.23, 0.18, 1], [0.52, 0.34, 0.23, 1]]],
  [1976, [[0.56, 0.43, 0.31, 1], [0.49, 0.33, 0.24, 1], [0.62, 0.52, 0.4, 1]]],
  [2002, [[0.5, 0.31, 0.23, 1], [0.61, 0.5, 0.38, 1], [0.44, 0.29, 0.24, 1], [0.8, 0.78, 0.74, 0]]],
  [9999, [[0.36, 0.29, 0.26, 1], [0.58, 0.5, 0.42, 1], [0.3, 0.29, 0.29, 1], [0.84, 0.83, 0.8, 0]]],
];

const colorCache = new Map();
function cssColor(str) {
  if (!str) return null;
  if (!colorCache.has(str)) {
    const c = new THREE.Color();
    const ok = /^#[0-9a-f]{3,8}$/i.test(str) || str.toLowerCase() in THREE.Color.NAMES;
    colorCache.set(str, ok ? c.setStyle(str.toLowerCase()) : null);
  }
  return colorCache.get(str);
}

function facadeColor(b, seed) {
  const own = cssColor(b.colour);
  if (own) return [own.r, own.g, own.b, /plaster|stucco|render/.test(b.material || '') ? 0 : 1];
  const type = b.type || '';
  if (/church|cathedral|chapel|castle|tower/.test(type)) return seed < 0.7 ? [0.5, 0.35, 0.27, 1] : [0.62, 0.57, 0.48, 1];
  if (/industrial|warehouse/.test(type)) return [0.62, 0.64, 0.66, 0];
  if (/shed|garage/.test(type)) return [0.36, 0.28, 0.21, 0];
  const year = b.year || 1890 + Math.floor(fract(seed * 7.7) * 115);
  const list = PALETTES.find(([until]) => year < until)[1];
  return list[Math.floor(seed * list.length) % list.length];
}

function roofColor(sample, own, seed, sloped) {
  const c = cssColor(own);
  if (c) return [c.r, c.g, c.b];
  const tiles = [[0.42, 0.17, 0.1], [0.36, 0.15, 0.1], [0.16, 0.16, 0.17], [0.24, 0.15, 0.12]];
  if (!sloped) {
    const g = sample.valid ? Math.min(0.5, Math.max(0.12, (sample.r + sample.g + sample.b) / 3)) ** 1.6 : 0.2;
    return [g, g, g * 1.02];
  }
  if (!sample.valid) return tiles[Math.floor(seed * 4)];
  const { r, g, b } = sample;
  const lum = r * 0.3 + g * 0.59 + b * 0.11;
  // Aerial photos include shadow and haze: decide on the tile type, then lean towards the photo's tint
  const base = r > g * 1.13 && r > b * 1.18 ? tiles[seed < 0.5 ? 0 : 1] : lum < 0.36 ? tiles[2] : r > b * 1.08 ? tiles[3] : [0.2, 0.2, 0.21];
  const lin = [r ** 2.2, g ** 2.2, b ** 2.2];
  return base.map((v, i) => v * 0.68 + Math.min(0.45, lin[i]) * 0.32);
}

class CellGeometry {
  constructor() {
    this.wall = { pos: [], norm: [], uv: [], meta: [], col: [] };
    this.roof = { pos: [], norm: [], col: [] };
    this.trim = { pos: [], norm: [], col: [] };
  }

  /** Points are [x, y, z]; the triangle is wound to face `n`, since double-sided lighting depends on it. */
  static tri(buf, a, b, c, n) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const flip = (uy * vz - uz * vy) * n[0] + (uz * vx - ux * vz) * n[1] + (ux * vy - uy * vx) * n[2] < 0;
    const order = flip ? [0, 2, 1] : [0, 1, 2];
    const p = [a, b, c];
    for (const i of order) {
      buf.pos.push(p[i][0], p[i][1], p[i][2]);
      buf.norm.push(n[0], n[1], n[2]);
    }
    return order;
  }

  wallTri(a, b, c, n, uvs, len, eave, seed, kind, col) {
    for (const i of CellGeometry.tri(this.wall, a, b, c, n)) {
      this.wall.uv.push(uvs[i][0], uvs[i][1]);
      this.wall.meta.push(len, eave, seed, kind);
      this.wall.col.push(col[0], col[1], col[2], col[3]);
    }
  }

  /** Vertical wall between plan points p and q (x, north) with the outside on the right-hand side. */
  wallQuad(p, q, y0, y1, eave, seed, kind, col, uvBase = y0) {
    const dx = q[0] - p[0];
    const dn = q[1] - p[1];
    const len = Math.hypot(dx, dn);
    if (len < 0.04 || y1 - y0 < 0.02) return;
    const n = [dn / len, 0, dx / len];
    const a = [p[0], y0, -p[1]], b = [q[0], y0, -q[1]], c = [q[0], y1, -q[1]], d = [p[0], y1, -p[1]];
    const v0 = y0 - uvBase, v1 = y1 - uvBase;
    this.wallTri(a, b, c, n, [[0, v0], [len, v0], [len, v1]], len, eave, seed, kind, col);
    this.wallTri(a, c, d, n, [[0, v0], [len, v1], [0, v1]], len, eave, seed, kind, col);
  }

  colorTri(buf, a, b, c, col, up = null) {
    let n = up;
    if (!n) {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const l = Math.hypot(...n);
      if (l < 1e-7) return;
      const s = n[1] < 0 ? -1 / l : 1 / l;
      n = n.map((v) => v * s);
    }
    CellGeometry.tri(buf, a, b, c, n);
    for (let i = 0; i < 3; i++) buf.col.push(col[0], col[1], col[2]);
  }

  roofQuad(a, b, c, d, col) {
    this.colorTri(this.roof, a, b, c, col);
    this.colorTri(this.roof, a, c, d, col);
  }

  /** Slim board or gutter hanging `drop` below the line a-b and sticking `out` metres outwards. */
  trimStrip(a, b, out, drop, col) {
    const l = Math.hypot(out[0], out[2]) || 1;
    const n = [out[0] / l, 0, out[2] / l];
    const a1 = [a[0] + out[0], a[1], a[2] + out[2]], b1 = [b[0] + out[0], b[1], b[2] + out[2]];
    const low = (p) => [p[0], p[1] - drop, p[2]];
    const quad = (p, q, r, s, nn) => {
      this.colorTri(this.trim, p, q, r, col, nn);
      this.colorTri(this.trim, p, r, s, col, nn);
    };
    quad(a1, b1, low(b1), low(a1), n);
    quad(a, b, b1, a1, [0, 1, 0]);
    quad(low(a), low(b), low(b1), low(a1), [0, -1, 0]);
  }

  toMeshes(mats) {
    const make = (buf, mat, extra) => {
      if (!buf.pos.length) return null;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(buf.norm, 3));
      extra(g);
      const m = new THREE.Mesh(g, mat);
      m.castShadow = true;
      m.receiveShadow = true;
      return m;
    };
    return [
      make(this.wall, mats.wall, (g) => {
        g.setAttribute('aWallUv', new THREE.Float32BufferAttribute(this.wall.uv, 2));
        g.setAttribute('aWallMeta', new THREE.Float32BufferAttribute(this.wall.meta, 4));
        g.setAttribute('aWallCol', new THREE.Float32BufferAttribute(this.wall.col, 4));
      }),
      make(this.roof, mats.roof, (g) => g.setAttribute('color', new THREE.Float32BufferAttribute(this.roof.col, 3))),
      make(this.trim, mats.trim, (g) => g.setAttribute('color', new THREE.Float32BufferAttribute(this.trim.col, 3))),
    ].filter(Boolean);
  }
}

const WHITE = [0.72, 0.71, 0.67];
const ZINC = [0.3, 0.32, 0.34];
const DARK = [0.07, 0.075, 0.08];

export class BuildingField {
  constructor({ terrain, exag, maxBuildings = 8500, uNight = { value: 0 } }) {
    this.terrain = terrain;
    this.exag = exag;
    this.maxBuildings = maxBuildings;
    this.group = new THREE.Group();
    this.mats = { wall: createFacadeMaterial(uNight), roof: createRoofMaterial(), trim: createTrimMaterial() };
    this.cells = new Map(); // key -> { records, bag, meshes }
    this.finder = new Map(); // 40 m grid of records, to match 3DBAG buildings
    this.wallGrid = new Map(); // 12 m grid of walls for free-roam collisions, camera & shopfronts
    this.excluded = []; // spots drawn by something else, such as windmills or Domtoren
    this.bagCount = 0;
  }

  groundY(x, z) {
    return (this.terrain.worldXZToElevation(x, z) - this.terrain.minEle) * this.exag;
  }

  cell(key) {
    if (!this.cells.has(key)) this.cells.set(key, { records: [], bag: [], meshes: [] });
    return this.cells.get(key);
  }

  load(source, excluded = []) {
    this.excluded = excluded;
    const toPlan = (ring) => ring.map(([la, lo]) => {
      const w = this.terrain.latLonToWorld(la, lo, this.exag);
      return [w.x, -w.z];
    });
    const houses = [];
    const seenCentroids = new Map();
    for (const b of source.slice(0, this.maxBuildings)) {
      let ring = cleanRing(toPlan(b.outer));
      if (ring.length < 3) continue;
      if (signedArea(ring) < 0) ring = ring.reverse();
      const area = signedArea(ring);
      if (area < 4) continue;
      const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length;
      const cn = ring.reduce((s, p) => s + p[1], 0) / ring.length;
      if (excluded.some((e) => Math.hypot(e.x - cx, e.z + cn) < e.r)) continue;

      // Skip coplanar duplicate MVT building + building:part footprints so walls never z-fight!
      const cKey = `${Math.floor(cx / 8)}:${Math.floor(cn / 8)}`;
      const bucket = seenCentroids.get(cKey) || [];
      if (bucket.some((o) => Math.hypot(o.cx - cx, o.cn - cn) < 1.3 && Math.abs(o.area - area) / Math.max(area, 1) < 0.12 && Math.abs(o.minH - (b.minHeightM || 0)) < 0.4)) {
        continue;
      }
      bucket.push({ cx, cn, area, minH: b.minHeightM || 0 });
      seenCentroids.set(cKey, bucket);

      houses.push({
        ring,
        holes: (b.holes || []).map(toPlan).filter((h) => h.length >= 3),
        area,
        cx,
        cz: -cn,
        type: b.buildingType || '',
        roofShape: b.roofShape || '',
        roofColour: b.roofColour || '',
        colour: b.colour || '',
        material: b.material || '',
        year: b.year || 0,
        heightM: b.heightM,
        heightKnown: b.heightKnown,
        minHeightM: b.minHeightM || 0,
        isPart: b.minHeightM > 0,
        near: (b.distToRouteM ?? 0) < 45,
        detail: (b.distToRouteM ?? 0) < (isMobileOrLowMemDevice() ? 150 : 240),
        seed: fract(Math.sin(cx * 12.9898 + cn * 78.233) * 43758.5453),
        dead: false,
      });
    }
    findTerraces(houses);

    // Houses in one terrace share height, colours and roof line
    const rows = new Map();
    houses.forEach((h) => {
      if (!rows.has(h.row)) rows.set(h.row, []);
      rows.get(h.row).push(h);
    });
    for (const row of rows.values()) {
      const rowSeed = row[0].seed;
      const known = row.filter((h) => h.heightKnown);
      const rowH = known.length ? known.reduce((s, h) => s + h.heightM, 0) / known.length : 0;
      const groundMax = row.length > 1 ? Math.max(...row.map((h) => this.groundY(h.cx, h.cz))) : null;
      const groundMin = row.length > 1 ? Math.min(...row.map((h) => this.groundY(h.cx, h.cz))) : null;
      for (const h of row) {
        h.styleSeed = row.length > 1 ? rowSeed : h.seed;
        if (row.length > 1 && groundMax - groundMin < 0.8) h.rowGround = groundMax;
        if (!h.heightKnown) {
          h.heightM = rowH || guessEaveHeight(h.area, h.type, h.styleSeed);
          h.heightKnown = rowH > 0;
        } else if (rowH && Math.abs(h.heightM - rowH) < 1.2) h.heightM = rowH;
      }
    }

    for (const h of houses) {
      this.cell(cellKey(h.cx, h.cz)).records.push(h);
      const k = `${Math.floor(h.cx / 40)}:${Math.floor(h.cz / 40)}`;
      if (!this.finder.has(k)) this.finder.set(k, []);
      this.finder.get(k).push(h);
    }
    for (const key of this.cells.keys()) this.rebuild(key);
  }

  rebuild(key) {
    const cell = this.cell(key);
    for (const m of cell.meshes) {
      this.group.remove(m);
      m.geometry.dispose();
    }
    const g = new CellGeometry();
    for (const h of cell.records) if (!h.dead) this.addFootprint(g, h);
    for (const b of cell.bag) this.addMeasured(g, b);
    cell.meshes = g.toMeshes(this.mats);
    cell.meshes.forEach((m) => this.group.add(m));
  }

  addToWallGrid(owner, p, q, yTop) {
    const C = 12;
    const seg = { ax: p[0], az: -p[1], bx: q[0], bz: -q[1], yTop, owner };
    for (let gz = Math.floor(Math.min(seg.az, seg.bz) / C); gz <= Math.floor(Math.max(seg.az, seg.bz) / C); gz++) {
      for (let gx = Math.floor(Math.min(seg.ax, seg.bx) / C); gx <= Math.floor(Math.max(seg.ax, seg.bx) / C); gx++) {
        const k = `${gx}:${gz}`;
        if (!this.wallGrid.has(k)) this.wallGrid.set(k, []);
        this.wallGrid.get(k).push(seg);
      }
    }
  }

  /** Building from map data: footprint plus a planned roof. */
  addFootprint(g, h) {
    const { ring, holes, styleSeed: seed } = h;
    let lo = Infinity;
    let hi = -Infinity;
    for (const [x, n] of ring) {
      const y = this.groundY(x, -n);
      lo = Math.min(lo, y);
      hi = Math.max(hi, y);
    }
    if (h.rowGround != null) hi = Math.max(hi, h.rowGround);
    const roof = planRoof(h, Math.max(2.3, h.heightM));
    const yEave = hi + roof.eaveM;
    const y0 = h.minHeightM > 0 ? hi + h.minHeightM : lo - 0.3;
    const top = roof.flat ? yEave + (h.area > 26 ? 0.32 : 0) : yEave;
    const wallCol = facadeColor(h, seed);
    const church = /church|cathedral|chapel/.test(h.type);
    const kind = church ? WALL.CHURCH : h.isPart || h.area < 20 || h.type === 'tower' ? WALL.PLAIN : WALL.NORMAL;

    const uvBase = Math.min(hi, y0 + 0.3);
    const hasGroundCornice = h.detail && kind === WALL.NORMAL && roof.eaveM > 6.8 && h.area > 35;
    const wallRing = (r) => r.forEach((p, i) => {
      const q = r[(i + 1) % r.length];
      g.wallQuad(p, q, y0, top, roof.eaveM, seed, kind, wallCol, uvBase);
      if ((h.near || h.detail) && !h.registered) this.addToWallGrid(h, p, q, top);
      if (hasGroundCornice && !(h.partyEdges && h.partyEdges.has(i))) {
        const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
        if (l >= 3.2) {
          const cy = uvBase + 3.16;
          g.trimStrip([p[0], cy, -p[1]], [q[0], cy, -q[1]], [((q[1] - p[1]) / l) * 0.11, 0, ((q[0] - p[0]) / l) * 0.11], 0.16, WHITE);
        }
      }
    });
    wallRing(ring);
    holes.forEach((r) => wallRing(signedArea(r) > 0 ? [...r].reverse() : r));
    h.registered = true;

    const sample = this.terrain.sampleColorAtWorld(h.cx, h.cz);
    if (roof.flat || roof.pyramid === 0) this.addCap(g, ring, holes, yEave, roofColor(sample, h.roofColour, seed, false));
    if (roof.flat && h.detail) {
      // Metal edge around flat roofs
      ring.forEach((p, i) => {
        const q = ring[(i + 1) % ring.length];
        const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
        g.trimStrip([p[0], top + 0.05, -p[1]], [q[0], top + 0.05, -q[1]], [((q[1] - p[1]) / l) * 0.09, 0, ((q[0] - p[0]) / l) * 0.09], 0.2, h.area < 26 ? DARK : ZINC);
      });
    }
    const col = roofColor(sample, h.roofColour, seed, true);
    if (roof.pyramid) this.addPyramid(g, h, yEave, roof.pyramid, col);
    for (const q of roof.quads) this.addRidgeRoof(g, h, q, yEave, uvBase, col, wallCol, seed);
  }

  addCap(g, ring, holes, y, col) {
    const all = [ring, ...holes].flat();
    const v2 = (r) => r.map((p) => new THREE.Vector2(p[0], p[1]));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(v2(ring), holes.map(v2))) {
      const P = (i) => [all[i][0], y, -all[i][1]];
      g.colorTri(g.roof, P(a), P(b), P(c), col, [0, 1, 0]);
    }
  }

  addPyramid(g, h, yEave, rise, col) {
    const cx = h.cx;
    const cn = -h.cz;
    const r = Math.sqrt(h.area / Math.PI);
    const k = 1 + 0.28 / r;
    const drop = (rise / r) * 0.28;
    const P = ([x, n]) => [cx + (x - cx) * k, yEave - drop, -(cn + (n - cn) * k)];
    h.ring.forEach((p, i) => {
      const q = h.ring[(i + 1) % h.ring.length];
      const a = P(p);
      const b = P(q);
      g.colorTri(g.roof, a, b, [cx, yEave + rise, -cn], col);
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      g.trimStrip(a, b, [((q[1] - p[1]) / l) * 0.08, 0, ((q[0] - p[0]) / l) * 0.08], 0.13, WHITE);
    });
  }

  addRidgeRoof(g, h, { corners: [A, B, C, D], ends, riseM }, yE, uvBase, col, wallCol, seed) {
    const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    const add = (p, d, s) => [p[0] + d[0] * s, p[1] + d[1] * s];
    const unit = (p, q) => {
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      return [(q[0] - p[0]) / l, (q[1] - p[1]) / l];
    };
    const m0 = mid(D, A);
    const m1 = mid(B, C);
    const r = unit(m0, m1);
    const ridgeLen = Math.hypot(m1[0] - m0[0], m1[1] - m0[1]);
    const half = Math.hypot(C[0] - B[0], C[1] - B[1]) / 2;
    const slope = riseM / half;
    const over = h.detail ? 0.34 : 0.2;
    const outAB = [r[1], -r[0]];
    const outCD = [-r[1], r[0]];
    const ext = (e) => (e === 'gable' ? 0.16 : e === 'hip' ? over : 0);
    const [e0, e1] = ends;
    const yLow = yE - over * slope;
    const yR = yE + riseM;
    const P = (p, y) => [p[0], y, -p[1]];

    const a = P(add(add(A, outAB, over), r, -ext(e0)), yLow);
    const b = P(add(add(B, outAB, over), r, ext(e1)), yLow);
    const c = P(add(add(C, outCD, over), r, ext(e1)), yLow);
    const d = P(add(add(D, outCD, over), r, -ext(e0)), yLow);
    const inset = Math.min(half * 0.92, ridgeLen * 0.48);
    const r0 = P(add(m0, r, e0 === 'hip' ? inset : -ext(e0)), yR);
    const r1 = P(add(m1, r, e1 === 'hip' ? -inset : ext(e1)), yR);

    g.roofQuad(a, b, r1, r0, col);
    g.roofQuad(c, d, r0, r1, col);
    if (e0 === 'hip') g.colorTri(g.roof, d, a, r0, col);
    if (e1 === 'hip') g.colorTri(g.roof, b, c, r1, col);

    const w3 = (n, s) => [n[0] * s, 0, -n[1] * s];
    g.trimStrip(a, b, w3(outAB, 0.1), 0.14, ZINC);
    g.trimStrip(c, d, w3(outCD, 0.1), 0.14, ZINC);
    if (e0 === 'hip') g.trimStrip(d, a, w3(r, -0.1), 0.14, ZINC);
    if (e1 === 'hip') g.trimStrip(b, c, w3(r, 0.1), 0.14, ZINC);

    const kind = /church|cathedral|chapel/.test(h.type) ? WALL.PLAIN : WALL.GABLE;
    const isHistoricTownhouse = h.detail && (!h.year || h.year < 1928) && kind === WALL.GABLE;

    const gable = (p, q, apex, e, dir) => {
      if (e !== 'gable' && e !== 'party') return;
      const n = [dir[0], 0, -dir[1]];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const v = yE - uvBase;
      g.wallTri(P(p, yE), P(q, yE), P(apex, yR), n, [[0, v], [len, v], [len / 2, v + riseM]], len, v, seed, kind, wallCol);
      if (e === 'gable' && h.detail) {
        // Authentic Dutch Stepped Gable (Trapgevel) & Timber Hoisting Beam (Hijsbalk) on narrow historic houses!
        if (isHistoricTownhouse && len >= 3.5 && len <= 9.2 && riseM >= 1.8 && fract(h.seed * 17.3) > 0.38) {
          const steps = 3;
          const across = unit(p, q);
          const stepCol = wallCol;
          for (let s = 0; s < steps; s++) {
            const t0 = (s / steps) * 0.5;
            const t1 = ((s + 1) / steps) * 0.5;
            const yTopStep = yE + ((s + 1) / steps) * riseM + 0.28;
            const yBotStep = yE + (s / steps) * riseM;
            // Left step merlon + white sandstone coping cap
            const lA = add(p, across, len * t0);
            const lB = add(p, across, len * t1);
            g.wallQuad(lA, lB, yBotStep, yTopStep, 1, seed, WALL.PLAIN, stepCol);
            g.trimStrip(P(lA, yTopStep + 0.04), P(lB, yTopStep + 0.04), w3(dir, 0.08), 0.11, WHITE);
            // Right step merlon + white sandstone coping cap
            const rA = add(q, across, -len * t1);
            const rB = add(q, across, -len * t0);
            g.wallQuad(rA, rB, yBotStep, yTopStep, 1, seed, WALL.PLAIN, stepCol);
            g.trimStrip(P(rA, yTopStep + 0.04), P(rB, yTopStep + 0.04), w3(dir, 0.08), 0.11, WHITE);
          }
          // Protruding Dutch timber hoisting beam (hijsbalk) just below the gable peak
          const beamBase = P(apex, yR - 0.38);
          const beamTip = [beamBase[0] + dir[0] * 0.62, beamBase[1], beamBase[2] - dir[1] * 0.62];
          g.trimStrip(beamBase, beamTip, [across[0] * 0.07, 0, -across[1] * 0.07], 0.13, DARK);
        } else {
          const o = w3(dir, 0.03);
          const lo1 = e === e0 && dir[0] === -r[0] && dir[1] === -r[1] ? [a, d, r0] : [b, c, r1];
          g.trimStrip(lo1[0], lo1[2], o, 0.17, WHITE);
          g.trimStrip(lo1[1], lo1[2], o, 0.17, WHITE);
        }
      }
    };
    gable(D, A, m0, e0, [-r[0], -r[1]]);
    gable(B, C, m1, e1, r);

    if (!h.detail || riseM < 2.2 || kind === WALL.PLAIN) return;

    // Chimney on or next to the ridge
    const s1 = fract(h.seed * 29.1);
    if (s1 > 0.35 && ridgeLen > 4) {
      const at = add(add(m0, r, h.rowAxis ? 0.55 : ridgeLen * (0.25 + s1 * 0.4)), outAB, 0.15);
      this.addBox(g, at, r, 0.42, 0.3, yR - 0.8, yR + 0.75, seed, [0.4, 0.24, 0.18, 1], DARK);
    }
    // Dormer (dakkapel) on a share of the houses
    const s2 = fract(h.seed * 53.7);
    if (s2 > 0.62 && ridgeLen > 4.4 && half > 3.2) this.addDormer(g, h, m0, r, s2 > 0.8 ? outAB : outCD, ridgeLen, half, yE, slope, seed);
  }

  addBox(g, at, r, hw, hd, y0, y1, seed, wallCol, capCol) {
    const s = [r[1], -r[0]];
    const c = (a, b) => [at[0] + r[0] * a + s[0] * b, at[1] + r[1] * a + s[1] * b];
    let ring = [c(-hw, -hd), c(hw, -hd), c(hw, hd), c(-hw, hd)];
    if (signedArea(ring) < 0) ring = ring.reverse();
    ring.forEach((p, i) => g.wallQuad(p, ring[(i + 1) % 4], y0, y1, 1, seed, WALL.PLAIN, wallCol));
    this.addCap(g, ring, [], y1, capCol);
  }

  addDormer(g, h, m0, r, out, ridgeLen, half, yE, slope, seed) {
    const w = Math.min(2.9, ridgeLen - 1.6) / 2;
    const c = ridgeLen / 2;
    const front = half - 0.75;
    const y0 = yE + (half - front) * slope;
    const y1 = Math.min(y0 + 1.45, yE + half * slope - 0.25);
    if (y1 - y0 < 1) return;
    const back = half - (y1 - yE) / slope;
    const at = (a, b) => [m0[0] + r[0] * a + out[0] * b, m0[1] + r[1] * a + out[1] * b];
    let ring = [at(c - w, front), at(c + w, front), at(c + w, back), at(c - w, back)];
    const flip = signedArea(ring) < 0;
    if (flip) ring = ring.reverse();
    const col = [0.8, 0.79, 0.76, 0];
    ring.forEach((p, i) => {
      const q = ring[(i + 1) % 4];
      const m = [(p[0] + q[0]) / 2 - m0[0], (p[1] + q[1]) / 2 - m0[1]];
      const isFront = m[0] * out[0] + m[1] * out[1] > front - 0.05;
      g.wallQuad(p, q, isFront ? y0 - 0.05 : y0 - 0.2, y1, y1 - y0, seed, isFront ? WALL.DORMER : WALL.PLAIN, col);
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
      g.trimStrip([p[0], y1 + 0.1, -p[1]], [q[0], y1 + 0.1, -q[1]], [((q[1] - p[1]) / l) * 0.12, 0, ((q[0] - p[0]) / l) * 0.12], 0.16, WHITE);
    });
    this.addCap(g, ring, [], y1 + 0.1, ZINC);
  }

  /** Adds measured buildings for one 3DBAG map cell and retires the approximations they replace. */
  addBagBuildings(list) {
    const dirty = new Set();
    for (const src of list) {
      const pts = src.v.map(([x, y, z]) => {
        const [lat, lon] = rdToWgs84(x, y);
        const { u, v } = this.terrain.latLonToUV(lat, lon);
        return [(u - 0.5) * this.terrain.widthM, z, (v - 0.5) * this.terrain.depthM];
      });
      const roofs = src.s.filter((s) => s[0] === 'r').map((s) => s[1][0]);
      if (!roofs.length) continue;
      let cx = 0;
      let cz = 0;
      let k = 0;
      for (const ring of roofs) for (const i of ring) {
        cx += pts[i][0];
        cz += pts[i][2];
        k++;
      }
      cx /= k;
      cz /= k;
      if (Math.abs(cx) > this.terrain.widthM / 2 || Math.abs(cz) > this.terrain.depthM / 2) continue;
      if (this.excluded.some((e) => Math.hypot(e.x - cx, e.z - cz) < e.r)) continue;

      const plans = roofs.map((ring) => ring.map((i) => [pts[i][0], -pts[i][2]]));
      let match = null;
      const gx = Math.floor(cx / 40);
      const gz = Math.floor(cz / 40);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        for (const h of this.finder.get(`${gx + dx}:${gz + dz}`) || []) {
          const hit = pointInRing(cx, -cz, h.ring) || plans.some((r) => pointInRing(h.cx, -h.cz, r));
          if (!hit) continue;
          h.dead = true;
          dirty.add(cellKey(h.cx, h.cz));
          if (!match || h.area > match.area) match = h;
        }
      }
      const key = cellKey(cx, cz);
      this.cell(key).bag.push({
        pts, surfaces: src.s, ground: src.ground, cx, cz,
        year: src.year,
        type: match?.type || '',
        colour: match?.colour || '',
        material: match?.material || '',
        roofColour: match?.roofColour || '',
        near: match ? match.near : false,
        shed: plans.reduce((s, r) => s + Math.abs(signedArea(r)), 0) < 24,
        // Older streets were built house by house, later ones as a single row
        seed: src.year && src.year < 1900 ? fract(Math.sin(cx * 12.9 + cz * 78.2) * 43758.5) : match?.styleSeed ?? fract(Math.sin(src.year * 3.1 + Math.floor(cx / 60) * 7.7 + Math.floor(cz / 60)) * 43758.5),
      });
      this.bagCount++;
      dirty.add(key);
    }
    for (const key of dirty) this.rebuild(key);
    return dirty.size;
  }

  addMeasured(g, b) {
    const base = this.groundY(b.cx, b.cz);
    const Y = (z) => base + (z - b.ground);
    const V = (i) => {
      const [x, z, wz] = b.pts[i];
      return [x, z <= b.ground + 0.35 ? Y(z) - 0.7 : Y(z), wz];
    };
    const wallCol = b.shed ? [0.3, 0.24, 0.18, 0] : facadeColor(b, b.seed);
    const church = /church|cathedral|chapel|tower/.test(b.type);
    const newell = (pts) => {
      const n = [0, 0, 0];
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        n[0] += (p[1] - q[1]) * (p[2] + q[2]);
        n[1] += (p[2] - q[2]) * (p[0] + q[0]);
        n[2] += (p[0] - q[0]) * (p[1] + q[1]);
      });
      const l = Math.hypot(...n);
      return l < 1e-6 ? null : n.map((v) => v / l);
    };
    const eaveOf = [];

    for (const [kind, rings] of b.surfaces) {
      if (kind === 'r') continue;
      const loops = rings.map((r) => r.map(V));
      let n = newell(loops[0]);
      if (!n) continue;
      const nl = Math.hypot(n[0], n[2]);
      if (nl < 0.2) continue;
      n = [n[0] / nl, 0, n[2] / nl];
      const t = [n[2], 0, -n[0]]; // along the wall, seen from outside
      const S = (p) => p[0] * t[0] + p[2] * t[2];
      const flat = loops.flat();
      const s0 = Math.min(...flat.map(S));
      const len = Math.max(...flat.map(S)) - s0;
      const lowY = Math.min(...flat.map((p) => p[1]));
      const tops = loops[0].filter((p) => p[1] > lowY + 0.5).map((p) => p[1]);
      if (!tops.length) continue;
      const eave = Math.min(...tops);
      const outer = kind === 'w';
      if (outer) eaveOf.push(eave - base);
      const uvBase = outer ? base : lowY;
      const height = Math.max(...tops) - lowY;
      const wk = b.shed ? WALL.PLAIN : church && outer ? WALL.CHURCH : outer && lowY < base + 1 ? WALL.NORMAL : height > 0.9 && height < 2 && len > 1.1 && len < 6 ? WALL.DORMER : WALL.PLAIN;
      const col = wk === WALL.DORMER ? [0.8, 0.79, 0.76, 0] : wallCol;
      const v2 = loops.map((r) => r.map((p) => new THREE.Vector2(S(p) - s0, p[1])));
      for (const [i0, i1, i2] of THREE.ShapeUtils.triangulateShape(v2[0], v2.slice(1))) {
        const q = [flat[i0], flat[i1], flat[i2]];
        g.wallTri(q[0], q[1], q[2], n, q.map((p) => [S(p) - s0, p[1] - uvBase]), len, wk === WALL.DORMER ? height : eave - uvBase, b.seed, wk, col);
      }
      if (outer && b.near && !b.registered) {
        const at = (s) => [flat[0][0] + t[0] * (s - S(flat[0])), -(flat[0][2] + t[2] * (s - S(flat[0])))];
        this.addToWallGrid(b, at(s0), at(s0 + len), eave);
      }
    }
    b.registered = true;

    const sample = this.terrain.sampleColorAtWorld(b.cx, b.cz);
    const sloped = roofColor(sample, b.roofColour, b.seed, true);
    const flatCol = roofColor(sample, b.roofColour, b.seed, false);
    for (const [kind, rings] of b.surfaces) {
      if (kind !== 'r') continue;
      const loops = rings.map((r) => r.map(V));
      const n = newell(loops[0]);
      if (!n || Math.abs(n[1]) < 0.05) continue;
      const isFlat = Math.abs(n[1]) > 0.985;
      const flat = loops.flat();
      const v2 = loops.map((r) => r.map((p) => new THREE.Vector2(p[0], -p[2])));
      for (const [a, c, d] of THREE.ShapeUtils.triangulateShape(v2[0], v2.slice(1))) g.colorTri(g.roof, flat[a], flat[c], flat[d], isFlat ? flatCol : sloped);
      // Gutter along the low edge of sloped roofs, metal edge around flat ones
      const loop = loops[0];
      const lowest = Math.min(...loop.map((p) => p[1]));
      const turn = signedArea(v2[0].map((p) => [p.x, p.y])) > 0 ? 1 : -1;
      loop.forEach((p, i) => {
        const q = loop[(i + 1) % loop.length];
        const l = Math.hypot(q[0] - p[0], q[2] - p[2]);
        if (l < 0.6) return;
        if (!isFlat && (p[1] > lowest + 0.2 || q[1] > lowest + 0.2)) return;
        const o = isFlat ? 0.07 : 0.17;
        const out = [((p[2] - q[2]) / l) * o * turn, 0, ((q[0] - p[0]) / l) * o * turn];
        const lift = isFlat ? 0.1 : 0.03;
        g.trimStrip([p[0], p[1] + lift, p[2]], [q[0], q[1] + lift, q[2]], out, isFlat ? 0.24 : 0.15, ZINC);
      });
    }
  }

  dispose() {
    for (const cell of this.cells.values()) cell.meshes.forEach((m) => m.geometry.dispose());
    Object.values(this.mats).forEach((m) => m.dispose());
  }
}

/** Loads measured 3DBAG shapes around the rider, nearest map cell first. */
export class BagStreamer {
  constructor(field, terrain, onUpdate) {
    this.field = field;
    this.terrain = terrain;
    this.onUpdate = onUpdate;
    this.size = 140;
    this.state = new Map();
    this.seen = new Set();
    this.queue = [];
    this.active = 0;
    this.failures = 0;
    this.stopped = false;
  }

  /** `points` are world positions: the rider first, then spots further along the route. */
  request(points) {
    if (this.stopped) return;
    const wanted = new Map();
    points.forEach((p, order) => {
      const { lat, lon } = this.terrain.worldToLatLon(p.x, p.z);
      const [x, y] = wgs84ToRd(lat, lon);
      const reach = order === 0 ? 190 : 110;
      for (let gy = Math.floor((y - reach) / this.size); gy <= Math.floor((y + reach) / this.size); gy++) {
        for (let gx = Math.floor((x - reach) / this.size); gx <= Math.floor((x + reach) / this.size); gx++) {
          const key = `${gx}:${gy}`;
          if (this.state.has(key)) continue;
          const d = Math.hypot((gx + 0.5) * this.size - x, (gy + 0.5) * this.size - y) + order * 90;
          if (!wanted.has(key) || wanted.get(key).d > d) wanted.set(key, { key, gx, gy, d });
        }
      }
    });
    this.queue = [...wanted.values()].sort((a, b) => a.d - b.d);
    this.pump();
  }

  pump() {
    while (this.active < 1 && this.queue.length && !this.stopped) {
      const c = this.queue.shift();
      this.active++;
      this.state.set(c.key, 'loading');
      this.fetchCell(c).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  async fetchCell({ key, gx, gy }) {
    const s = this.size;
    try {
      const res = await fetch(`/api/3dbag?bbox=${gx * s},${gy * s},${(gx + 1) * s},${(gy + 1) * s}`, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(String(res.status));
      const { buildings } = await res.json();
      if (this.stopped) return;
      const fresh = buildings.filter((b) => !this.seen.has(b.id));
      fresh.forEach((b) => this.seen.add(b.id));
      if (fresh.length) this.field.addBagBuildings(fresh);
      this.state.set(key, 'done');
      this.failures = 0;
      this.onUpdate?.();
    } catch {
      this.state.delete(key); // may be retried when the rider comes near again
      if (++this.failures >= 4) this.stopped = true; // service is down: keep the approximated buildings
    }
  }

  dispose() {
    this.stopped = true;
  }
}
