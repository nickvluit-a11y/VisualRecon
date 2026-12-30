// Trees by species with near/far detail, plus a carpet of grass that follows the rider.
import * as THREE from 'three';
import {
  buildTreePrototype, buildVergeTuftPrototype, createBarkTexture, createBroadleafBoughTexture,
  createPineBoughTexture, createVergeTuftTexture, TREE_HEIGHTS,
} from './foliage.js';
import { createFoliageMaterial } from './materials.js';

const fract = (x) => x - Math.floor(x);
const hash = (a, b, c = 0) => fract(Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453);
const smoothNoise = (x, y) => {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const mix = (a, b, t) => a + (b - a) * t * t * (3 - 2 * t);
  return mix(mix(hash(ix, iy), hash(ix + 1, iy), fx), mix(hash(ix, iy + 1), hash(ix + 1, iy + 1), fx), fy);
};

const GENUS = {
  quercus: 'oak', fagus: 'oak', acer: 'oak', aesculus: 'oak', platanus: 'oak', castanea: 'oak', juglans: 'oak',
  tilia: 'linden', ulmus: 'linden', fraxinus: 'linden', carpinus: 'linden', prunus: 'linden', alnus: 'linden',
  betula: 'birch', populus: 'poplar', salix: 'willow',
  pinus: 'pine', larix: 'spruce', picea: 'spruce', abies: 'spruce', pseudotsuga: 'spruce',
};
const TINTS = {
  oak: [0.86, 0.9, 0.78], linden: [0.98, 1.02, 0.8], birch: [1.12, 1.12, 0.86], poplar: [0.98, 1, 0.9],
  willow: [1.08, 1.12, 1.02], shrub: [0.86, 0.95, 0.76], pine: [1, 1, 1], spruce: [0.78, 0.9, 0.88],
};
const NEAR_M = 95;

export class Vegetation {
  constructor({ software, phone, uTime }) {
    this.software = software;
    this.phone = phone;
    this.group = new THREE.Group();
    this.trees = [];
    this.meshes = [];
    this.lastLod = null;
    this.lastGrass = null;
    this.tex = {
      bark: createBarkTexture(), birch: createBarkTexture(true), leaf: createBroadleafBoughTexture(),
      pine: createPineBoughTexture(), tuft: createVergeTuftTexture(),
    };
    for (const t of [this.tex.leaf, this.tex.pine, this.tex.tuft]) t.anisotropy = 8;
    this.mats = {
      bark: new THREE.MeshStandardMaterial({ map: this.tex.bark, roughness: 0.95 }),
      birch: new THREE.MeshStandardMaterial({ map: this.tex.birch, roughness: 0.8 }),
      pineBark: new THREE.MeshStandardMaterial({ map: this.tex.bark, color: 0xd09a78, roughness: 0.95 }),
      leaf: createFoliageMaterial(this.tex.leaf, uTime),
      needle: createFoliageMaterial(this.tex.pine, uTime, { translucency: 0.2 }),
      grass: createFoliageMaterial(this.tex.tuft, uTime, { sway: 0.03, translucency: 0.3 }),
    };
    this.protos = new Map();
    this.tuftGeo = buildVergeTuftPrototype();
  }

  proto(kind, detail) {
    const k = `${kind}:${detail}`;
    if (!this.protos.has(k)) this.protos.set(k, buildTreePrototype(kind, detail));
    return this.protos.get(k);
  }

  clear() {
    for (const m of this.meshes) {
      this.group.remove(m);
      m.dispose();
    }
    this.meshes = [];
    this.pool?.clear();
    this.trees = [];
    if (this.grass) {
      this.group.remove(this.grass);
      this.grass.dispose();
      this.grass = null;
    }
    this.lastLod = null;
    this.lastGrass = null;
  }

  /** Decides where every tree stands: mapped trees first, then rows, woods and tree crowns seen from the air. */
  plant({ recon, terrain, project, groundY, occ, routeAt, totalM }) {
    this.occ = occ;
    this.groundY = groundY;
    this.terrain = terrain;
    const taken = new Set();
    const limit = this.software ? 1100 : this.phone ? 1800 : 5200;
    const halfW = terrain.widthM * 0.49;
    const halfD = terrain.depthM * 0.49;

    const put = (x, z, kind, heightM, gap, roadGap = 1.3) => {
      if (this.trees.length >= limit || Math.abs(x) > halfW || Math.abs(z) > halfD) return false;
      const gx = Math.floor(x / gap);
      const gz = Math.floor(z / gap);
      const key = `${gx}:${gz}`;
      if (taken.has(key)) return false;
      if (occ.inPolygon('building', x, z, kind === 'shrub' ? 0.8 : 1.7) || occ.inPolygon('water', x, z, 0.2)) return false;
      if (occ.nearSegment('road', x, z, roadGap) || occ.nearSegment('water', x, z, 0.4) || occ.nearSegment('rail', x, z, 3)) return false;
      taken.add(key);
      this.trees.push({ x, z, y: groundY(x, z) - 0.05, kind, s: heightM / TREE_HEIGHTS[kind], r: hash(x, z, 5), far: null });
      return true;
    };

    const plantMapped = (x, z, genus, h, conifer, pollard) => {
      let kind = GENUS[genus] || (conifer ? 'spruce' : hash(x, z) < 0.55 ? 'linden' : 'oak');
      let height = h > 1.5 ? h : TREE_HEIGHTS[kind] * (0.62 + hash(x, z, 2) * 0.3);
      if (kind === 'willow' && !pollard && height > 7) kind = 'oak';
      if (pollard) {
        kind = 'willow';
        height = Math.min(height, 5.4);
      }
      put(x, z, kind, height, 1.6, 0.1);
    };
    for (const t of recon.treeNodes || []) {
      const [x, z] = project([t.lat, t.lon]);
      plantMapped(x, z, t.genus, t.heightM, t.conifer, t.pollard);
    }
    for (const row of recon.treeRows || []) {
      const pts = row.map(project);
      for (let i = 1; i < pts.length; i++) {
        const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        const n = Math.max(1, Math.round(l / 8));
        for (let k = 0; k <= n; k++) {
          const x = pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * k) / n;
          const z = pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * k) / n;
          put(x, z, 'linden', 9 + hash(x, z) * 3, 4, 0.2);
        }
      }
    }

    // Walk along the route and look sideways, nearest strips first, so the budget goes to what the rider sees
    const reach = Math.max(50, Math.min(230, (230 * 9000) / totalM));
    const step = Math.max(6, totalM / 2600);
    for (let off = 3; off < reach; off += 5.5) {
      for (let d = 0; d <= totalM; d += step) {
        const { x: px, z: pz, nx, nz } = routeAt(Math.min(1, d / totalM));
        for (const side of [-1, 1]) {
          const j1 = hash(d, off, side) - 0.5;
          const j2 = hash(off, d, side + 3) - 0.5;
          const x = px + nx * side * (off + j1 * 5) + nz * j2 * step;
          const z = pz + nz * side * (off + j1 * 5) - nx * j2 * step;
          const u = x / terrain.widthM + 0.5;
          const v = z / terrain.depthM + 0.5;
          if (u < 0.01 || u > 0.99 || v < 0.01 || v > 0.99) continue;
          const wood = occ.inPolygon('wood', x, z);
          const seed = hash(x, z, 9);
          if (wood) {
            // Stands of pine, spruce and broadleaf rather than an even mix
            const stand = smoothNoise(x / 130, z / 130);
            if (off < 9 && seed < 0.4) {
              put(x, z, 'shrub', 1.1 + seed * 2.4, 2.4);
              continue;
            }
            const kind = stand < 0.33 ? 'pine' : stand > 0.74 ? 'spruce' : seed < 0.24 ? 'birch' : 'oak';
            put(x, z, kind, TREE_HEIGHTS[kind] * (0.75 + seed * 0.45), 4.4, 1.6);
            continue;
          }
          const lc = terrain.sampleLandcoverAtUV(u, v);
          if (!lc.isTreeCanopy || lc.isWater) continue;
          const urban = occ.inPolygon('urban', x, z);
          if (urban && seed > 0.7) continue;
          const kind = seed < 0.2 ? 'shrub' : seed < 0.3 ? 'birch' : seed < 0.65 ? 'linden' : 'oak';
          put(x, z, kind, kind === 'shrub' ? 1.6 + seed * 5 : TREE_HEIGHTS[kind] * (0.6 + hash(x, z, 4) * 0.4), 5.2);
        }
      }
    }
  }

  /** Close-up models near the rider, light ones further away, culling distant unseen trees. */
  updateLod(px, pz, force = false) {
    if (!force && this.lastLod && Math.hypot(px - this.lastLod[0], pz - this.lastLod[1]) < 22) return;
    this.lastLod = [px, pz];
    const nearDist = this.software ? 45 : this.phone ? 50 : NEAR_M;
    const maxDrawDist = this.software ? 380 : this.phone ? 420 : 760;
    const groups = new Map();
    for (const t of this.trees) {
      const dist = Math.hypot(t.x - px, t.z - pz);
      if (dist > maxDrawDist) continue;
      const near = dist < nearDist;
      const k = `${t.kind}:${near ? 1 : 0}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(t);
    }
    if (!this.pool) this.pool = new Map();
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    const total = {};
    for (const t of this.trees) total[t.kind] = (total[t.kind] || 0) + 1;
    for (const m of this.meshes) m.visible = false;

    for (const [k, list] of groups) {
      const [kind, detail] = k.split(':');
      const conifer = kind === 'pine' || kind === 'spruce';
      let pair = this.pool.get(k);
      if (!pair || pair[0].instanceMatrix.count < list.length || !this.meshes.includes(pair[0])) {
        if (pair) {
          for (const m of pair) {
            this.group.remove(m);
            m.dispose();
          }
          this.meshes = this.meshes.filter((m) => !pair.includes(m));
        }
        const { woodGeo, foliageGeo } = this.proto(kind, Number(detail));
        const cap = Math.min(total[kind], Math.ceil(list.length * 1.3) + 16);
        const bark = kind === 'birch' ? this.mats.birch : kind === 'pine' ? this.mats.pineBark : this.mats.bark;
        pair = [new THREE.InstancedMesh(woodGeo, bark, cap), new THREE.InstancedMesh(foliageGeo, conifer ? this.mats.needle : this.mats.leaf, cap)];
        for (const m of pair) {
          m.frustumCulled = false;
          m.castShadow = detail === '1';
          m.receiveShadow = true;
          this.group.add(m);
          this.meshes.push(m);
        }
        pair[1].userData.noAO = true;
        this.pool.set(k, pair);
      }
      const tint = TINTS[kind];
      list.forEach((t, i) => {
        dummy.position.set(t.x, t.y, t.z);
        const wide = t.s * (0.9 + 0.22 * hash(t.x, t.z, 6));
        dummy.scale.set(wide, t.s, wide);
        dummy.rotation.set((t.r - 0.5) * 0.05, t.r * 6.283, (hash(t.z, t.x) - 0.5) * 0.05);
        dummy.updateMatrix();
        pair[0].setMatrixAt(i, dummy.matrix);
        pair[1].setMatrixAt(i, dummy.matrix);
        const f = 0.88 + 0.26 * hash(t.x, t.z, 7);
        const warm = (hash(t.x, t.z, 8) - 0.5) * 0.16;
        pair[1].setColorAt(i, col.setRGB(tint[0] * (f + warm), tint[1] * f, tint[2] * (f - warm)));
      });
      for (const m of pair) {
        m.count = list.length;
        m.visible = true;
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    }
  }

  updateGrass(px, pz, force = false) {
    // Skip rural grass-tuft carpet on paved urban city packs (parks already have trees & lush turf!)
    if (this.terrain?.isCityPack) return;
    if (!force && this.lastGrass && Math.hypot(px - this.lastGrass[0], pz - this.lastGrass[1]) < 5) return;
    this.lastGrass = [px, pz];
    const max = this.software ? 1500 : this.phone ? 2400 : 7500;
    if (!this.grass) {
      this.grass = new THREE.InstancedMesh(this.tuftGeo, this.mats.grass, max);
      this.grass.frustumCulled = false;
      this.grass.receiveShadow = true;
      this.grass.userData.noAO = true;
      this.group.add(this.grass);
    }
    const R = this.software ? 18 : this.phone ? 22 : 34;
    const S = this.software ? 0.95 : 0.72;
    const dummy = this._dummy || (this._dummy = new THREE.Object3D());
    const col = new THREE.Color();
    let n = 0;
    const cx = Math.round(px / S);
    const cz = Math.round(pz / S);
    const span = Math.ceil(R / S);
    for (let gz = cz - span; gz <= cz + span && n < max; gz++) {
      for (let gx = cx - span; gx <= cx + span && n < max; gx++) {
        const h1 = hash(gx, gz, 1);
        const h2 = hash(gx, gz, 2);
        const x = (gx + h1 - 0.5) * S;
        const z = (gz + h2 - 0.5) * S;
        const d = Math.hypot(x - px, z - pz);
        if (d > R || hash(gx, gz, 3) < (d / R) ** 2 * 0.8) continue;
        const town = this.occ.inPolygon('urban', x, z);
        if (town) continue;
        const c = this.terrain.sampleColorAtWorld(x, z);
        const green = c.valid && c.g > c.r * 0.97;
        const wood = this.occ.inPolygon('wood', x, z);
        if (!green && !wood) continue;
        if (this.occ.nearSegment('road', x, z, 0.15) || this.occ.nearSegment('paved', x, z, 0.2)) continue;
        if (this.occ.inPolygon('building', x, z, 0.3) || this.occ.inPolygon('water', x, z, 0) || this.occ.nearSegment('water', x, z, 0) || this.occ.nearSegment('rail', x, z, 0.4)) continue;
        const wild = smoothNoise(x * 0.18, z * 0.18);
        const s = 0.34 + wild * 0.4 + h2 * 0.18;
        const grow = 1 - Math.max(0, d / R - 0.7) * 2.4;
        dummy.position.set(x, this.groundY(x, z) + 0.01, z);
        dummy.scale.set(s * 1.25, s * grow * (wood ? 0.8 : 1), s * 1.25);
        dummy.rotation.set(0, h1 * 6.283, 0);
        dummy.updateMatrix();
        this.grass.setMatrixAt(n, dummy.matrix);
        // Take the tint of the ground below, so the blades blend into the aerial photo
        const dry = 0.92 + h2 * 0.25;
        const tint = (v, tex) => Math.min(2.4, Math.max(0.45, (v ** 2.2 / tex) * 1.3));
        col.setRGB(tint(c.r, 0.165) * dry, tint(c.g, 0.185), tint(c.b, 0.05));
        this.grass.setColorAt(n, col);
        n++;
      }
    }
    this.grass.count = n;
    this.grass.instanceMatrix.needsUpdate = true;
    if (this.grass.instanceColor) this.grass.instanceColor.needsUpdate = true;
  }
}
