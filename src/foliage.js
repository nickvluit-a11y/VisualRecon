// Procedural Botanical Atlas & Realistic Multi-Branch Alpha-Cutout Tree / Grass / Heather Builder
import * as THREE from 'three';

function seeded(i) {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function mergeBufferGeometries(geoms) {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const g of geoms) {
    totalVerts += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }

  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  const ao = new Float32Array(totalVerts);
  const idx = new Uint32Array(totalIdx);

  let vOff = 0;
  let iOff = 0;

  for (const g of geoms) {
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const u = g.attributes.uv;
    const a = g.attributes.aAo;
    const count = p.count;

    for (let i = 0; i < count; i++) {
      pos[(vOff + i) * 3] = p.getX(i);
      pos[(vOff + i) * 3 + 1] = p.getY(i);
      pos[(vOff + i) * 3 + 2] = p.getZ(i);

      norm[(vOff + i) * 3] = n ? n.getX(i) : 0;
      norm[(vOff + i) * 3 + 1] = n ? n.getY(i) : 1;
      norm[(vOff + i) * 3 + 2] = n ? n.getZ(i) : 0;

      uv[(vOff + i) * 2] = u ? u.getX(i) : 0;
      uv[(vOff + i) * 2 + 1] = u ? u.getY(i) : 0;

      ao[vOff + i] = a ? a.getX(i) : 1.0;
    }

    if (g.index) {
      const gi = g.index;
      for (let i = 0; i < gi.count; i++) {
        idx[iOff + i] = vOff + gi.getX(i);
      }
      iOff += gi.count;
    } else {
      for (let i = 0; i < count; i++) {
        idx[iOff + i] = vOff + i;
      }
      iOff += count;
    }
    vOff += count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setAttribute('aAo', new THREE.BufferAttribute(ao, 1));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

export function createBarkTexture(pale = false) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');

  ctx.fillStyle = pale ? '#cfccc2' : '#4e3f33';
  ctx.fillRect(0, 0, 256, 256);
  if (pale) {
    for (let i = 0; i < 70; i++) {
      ctx.fillStyle = `rgba(38, 34, 30, ${0.35 + seeded(i * 5) * 0.5})`;
      ctx.fillRect(seeded(i * 3) * 256, seeded(i * 7) * 256, 10 + seeded(i * 11) * 46, 2 + seeded(i * 13) * 5);
    }
    const birch = new THREE.CanvasTexture(c);
    birch.colorSpace = THREE.SRGBColorSpace;
    birch.wrapS = birch.wrapT = THREE.RepeatWrapping;
    return birch;
  }

  // Deep vertical bark fissures & ridges
  for (let i = 0; i < 380; i++) {
    const x = seeded(i * 3) * 256;
    const y = seeded(i * 3 + 1) * 256;
    const w = 2 + seeded(i * 3 + 2) * 5;
    const h = 18 + seeded(i * 7) * 55;
    const dark = seeded(i * 11) < 0.45;
    ctx.fillStyle = dark ? 'rgba(34, 26, 20, 0.55)' : 'rgba(108, 92, 76, 0.35)';
    ctx.fillRect(x, y, w, h);
  }
  // Subtle pale grey-green bark lichen patches
  for (let i = 0; i < 45; i++) {
    ctx.fillStyle = 'rgba(130, 136, 115, 0.18)';
    ctx.beginPath();
    ctx.arc(seeded(i * 19) * 256, seeded(i * 23) * 256, 4 + seeded(i * 29) * 9, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function createBroadleafBoughTexture() {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  // Subtle branching woody twigs inside the bough cluster
  ctx.strokeStyle = 'rgba(72, 54, 38, 0.85)';
  ctx.lineCap = 'round';
  for (let b = 0; b < 5; b++) {
    const ang = -Math.PI * 0.5 + (b - 2) * 0.36;
    ctx.lineWidth = 4.5 - Math.abs(b - 2) * 0.8;
    ctx.beginPath();
    ctx.moveTo(size * 0.5, size * 0.86);
    ctx.quadraticCurveTo(
      size * 0.5 + Math.cos(ang) * 90,
      size * 0.62,
      size * 0.5 + Math.cos(ang) * 175,
      size * 0.82 + Math.sin(ang) * 285
    );
    ctx.stroke();
  }

  // Layered individual botanical leaves (shaded inner -> sunlit outer tips)
  const totalLeaves = 620;
  for (let i = 0; i < totalLeaves; i++) {
    const layerT = i / totalLeaves; // 0 = deep shaded interior, 1 = sunlit outer leaves
    const r1 = seeded(i * 5 + 1);
    const r2 = seeded(i * 5 + 2);
    const r3 = seeded(i * 5 + 3);
    const r4 = seeded(i * 5 + 4);

    // Organic irregular bough silhouette (airy openings so sky filters through!)
    const clusterIdx = i % 4;
    const cxOff = [-62, 62, -20, 24][clusterIdx];
    const cyOff = [-20, -8, -64, 58][clusterIdx];

    const rad = Math.pow(r1, 0.58) * 145;
    const theta = r2 * Math.PI * 2;
    const lx = size * 0.5 + cxOff + Math.cos(theta) * rad;
    const ly = size * 0.5 + cyOff + Math.sin(theta) * rad * 0.88;

    const leafLen = 19 + r3 * 15;
    const leafWid = leafLen * (0.44 + r4 * 0.16);
    const rot = theta + (r3 - 0.5) * 1.3;

    // Realistic chlorophyll palette: deep olive interior -> lush mid green -> warm sunlit leaf tips
    const shade = 0.52 + layerT * 0.54 + (r4 - 0.5) * 0.14;
    const red = Math.min(255, Math.round((84 + layerT * 40) * shade));
    const grn = Math.min(255, Math.round((118 + layerT * 40) * shade));
    const blu = Math.min(255, Math.round((44 + layerT * 12) * shade));

    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(rot);

    ctx.fillStyle = `rgb(${red}, ${grn}, ${blu})`;
    ctx.beginPath();
    ctx.moveTo(-leafLen * 0.5, 0);
    ctx.quadraticCurveTo(-leafLen * 0.1, -leafWid, leafLen * 0.5, 0);
    ctx.quadraticCurveTo(-leafLen * 0.1, leafWid, -leafLen * 0.5, 0);
    ctx.fill();

    // Subtle sunlit midrib vein
    ctx.strokeStyle = `rgba(${Math.min(255, red + 26)}, ${Math.min(255, grn + 28)}, ${Math.min(255, blu + 14)}, 0.45)`;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(-leafLen * 0.42, 0);
    ctx.lineTo(leafLen * 0.38, 0);
    ctx.stroke();

    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createPineBoughTexture() {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  // Warm reddish-brown Scots pine twigs
  ctx.strokeStyle = 'rgba(104, 64, 42, 0.88)';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(size * 0.5, size * 0.85);
  ctx.lineTo(size * 0.5, size * 0.22);
  ctx.stroke();

  // Radiating needle fascicles
  for (let i = 0; i < 1100; i++) {
    const t = i / 1100;
    const r1 = seeded(i * 7 + 1);
    const r2 = seeded(i * 7 + 2);
    const r3 = seeded(i * 7 + 3);

    const cx = size * 0.5 + (r1 - 0.5) * 420;
    const cy = size * 0.52 + (r2 - 0.5) * 420;
    if (Math.hypot(cx - size * 0.5, cy - size * 0.5) > 215) continue;

    const shade = 0.48 + t * 0.55;
    const r = Math.round(66 * shade);
    const g = Math.round(102 * shade);
    const b = Math.round(60 * shade);

    ctx.strokeStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.lineWidth = 2.1;
    const baseAng = r3 * Math.PI * 2;
    for (let n = -2; n <= 2; n++) {
      const a = baseAng + n * 0.24;
      const len = 18 + r1 * 16;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a) * len, cy + Math.sin(a) * len);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createVergeTuftTexture() {
  const w = 256;
  const h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  // 85 tapering wild grass & heathland stalks rising from grounded root base
  for (let i = 0; i < 85; i++) {
    const r1 = seeded(i * 3 + 1);
    const r2 = seeded(i * 3 + 2);
    const r3 = seeded(i * 3 + 3);

    const x0 = w * 0.16 + r1 * w * 0.68;
    const y0 = h - 4;
    const lean = (r1 - 0.5) * 68 + (r2 - 0.5) * 32;
    const bladeH = h * (0.24 + Math.pow(r3, 1.35) * 0.56); // uneven natural tips well below canvas top!

    const dry = r2 > 0.72;
    const shade = 0.58 + (i / 85) * 0.45;
    const cr = Math.round((dry ? 168 : 112) * shade);
    const cg = Math.round((dry ? 156 : 142) * shade);
    const cb = Math.round((dry ? 96 : 64) * shade);

    ctx.strokeStyle = `rgb(${cr}, ${cg}, ${cb})`;
    ctx.lineWidth = 2.4 + (1 - r3) * 1.8;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo(x0 + lean * 0.35, y0 - bladeH * 0.55, x0 + lean, y0 - bladeH);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeBranchSegment(x0, y0, z0, x1, y1, z1, r0, r1, radialSegs = 6) {
  const start = new THREE.Vector3(x0, y0, z0);
  const end = new THREE.Vector3(x1, y1, z1);
  const dir = end.clone().sub(start);
  const len = dir.length();
  const g = new THREE.CylinderGeometry(r1, r0, len, radialSegs, 1);

  const mid = start.clone().add(end).multiplyScalar(0.5);
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  const mat = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
  g.applyMatrix4(mat);
  return g;
}

// Tree habits, in metres. Blobs are [x, y, z, radius, squash] volumes that together form the crown.
const SPECIES = {
  oak: { h: 12, trunk: 0.34, clear: 2.6, blobs: [[0, 7.2, 0, 3.4, 0.85], [-2.3, 6.1, 0.9, 2.2, 0.85], [2.2, 6.4, 0.7, 2.2, 0.85], [0.4, 6.2, -2.3, 2.2, 0.85], [0.2, 9.6, 0.1, 2.3, 0.85]] },
  linden: { h: 13, trunk: 0.27, clear: 2.5, blobs: [[0, 5.4, 0, 2.7, 0.9], [0, 7.8, 0, 2.7, 1], [0.1, 10.2, 0, 1.9, 1.2]] },
  birch: { h: 12, trunk: 0.15, clear: 3, pale: true, blobs: [[0, 5.6, 0, 1.6, 1.1], [0.5, 7.6, 0.2, 1.6, 1.1], [-0.3, 9.6, -0.2, 1.2, 1.3]] },
  poplar: { h: 19, trunk: 0.3, clear: 3.2, blobs: [[0, 5.6, 0, 1.7, 1.3], [0, 9, 0, 2, 1.4], [0, 13, 0, 1.75, 1.4], [0, 16.6, 0, 1.05, 1.7]] },
  willow: { h: 4.6, trunk: 0.42, clear: 1.9, blobs: [[0, 3.1, 0, 1.45, 0.9], [0.1, 3.9, 0, 1.1, 0.75]] },
  shrub: { h: 2, trunk: 0.05, clear: 0.1, blobs: [[0, 0.9, 0, 1, 0.9], [0.8, 0.7, 0.3, 0.75, 0.9], [-0.7, 0.75, -0.3, 0.8, 0.9]] },
};
export const TREE_HEIGHTS = { ...Object.fromEntries(Object.entries(SPECIES).map(([k, v]) => [k, v.h])), pine: 15, spruce: 17 };

const V = (x, y, z) => new THREE.Vector3(x, y, z);

/** Leaf cards spread over the surface of the crown volumes, facing outwards. */
function crownCards(blobs, density, size, seedBase) {
  const cards = [];
  const c = V(0, 0, 0);
  let weight = 0;
  for (const [x, y, z, r] of blobs) {
    c.add(V(x, y, z).multiplyScalar(r));
    weight += r;
  }
  c.divideScalar(weight);
  const top = Math.max(...blobs.map((b) => b[1] + b[3] * b[4]));
  const bottom = Math.min(...blobs.map((b) => b[1] - b[3] * b[4]));
  let s = seedBase;
  for (const [bx, by, bz, r, squash] of blobs) {
    const n = Math.max(3, Math.round(density * r * r));
    for (let k = 0; k < n; k++) {
      s++;
      const u = 1 - (2 * (k + 0.5)) / n;
      const phi = k * 2.399963 + seeded(s) * 0.6;
      const ring = Math.sqrt(1 - u * u);
      const dir = V(Math.cos(phi) * ring, u, Math.sin(phi) * ring);
      const rr = r * (0.66 + 0.34 * seeded(s * 3 + 1));
      const p = V(bx + dir.x * rr, by + dir.y * rr * squash, bz + dir.z * rr);
      // Skip leaves buried deep inside a neighbouring volume
      if (blobs.some(([ox, oy, oz, or, os]) => Math.hypot(p.x - ox, (p.y - oy) / os, p.z - oz) < or * 0.5)) continue;
      const g = new THREE.PlaneGeometry(1, 1);
      const sz = size * (0.8 + 0.45 * seeded(s * 7 + 2));
      const look = dir.clone().add(V(seeded(s * 11) - 0.5, seeded(s * 13) - 0.3, seeded(s * 17) - 0.5).multiplyScalar(1.1)).normalize();
      const q = new THREE.Quaternion().setFromUnitVectors(V(0, 0, 1), look);
      q.multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), seeded(s * 19) * 6.283));
      g.applyMatrix4(new THREE.Matrix4().compose(p, q, V(sz, sz, sz)));
      const pos = g.attributes.position;
      const nor = g.attributes.normal;
      const ao = new Float32Array(4);
      for (let i = 0; i < 4; i++) {
        const v = V(pos.getX(i), pos.getY(i), pos.getZ(i));
        const local = V(v.x - bx, (v.y - by) / squash, v.z - bz).normalize();
        const whole = v.clone().sub(c).normalize();
        const nn = local.multiplyScalar(0.62).add(whole.multiplyScalar(0.38));
        nn.y += 0.12;
        nn.normalize();
        nor.setXYZ(i, nn.x, nn.y, nn.z);
        const high = (v.y - bottom) / (top - bottom);
        ao[i] = 0.62 + 0.42 * THREE.MathUtils.clamp(high, 0, 1) + 0.12 * (seeded(s * 23) - 0.5);
      }
      g.setAttribute('aAo', new THREE.BufferAttribute(ao, 1));
      cards.push(g);
    }
  }
  return cards;
}

/** Returns { woodGeo, foliageGeo } for one species; `detail` 1 is close-up, 0 is for the distance. */
export function buildTreePrototype(kind, detail) {
  if (kind === 'pine') return buildScotsPine(detail);
  if (kind === 'spruce') return buildSpruce(detail);
  const sp = SPECIES[kind];
  const sides = detail ? 8 : 5;
  const wood = [];
  const t = sp.trunk;
  const crownY = sp.blobs[0][1];
  wood.push(makeBranchSegment(0, -0.2, 0, 0.02, 0.5, 0.01, t * 1.5, t * 1.02, sides));
  wood.push(makeBranchSegment(0.02, 0.5, 0.01, 0.06, sp.clear, -0.03, t * 1.02, t * 0.8, sides));
  wood.push(makeBranchSegment(0.06, sp.clear, -0.03, 0, Math.max(crownY, sp.clear + 0.3), 0, t * 0.8, t * 0.42, sides));
  if (detail) {
    for (const [x, y, z, r] of sp.blobs) {
      wood.push(makeBranchSegment(0.04, Math.min(y - r * 0.4, sp.clear + (y - sp.clear) * 0.45), 0, x, y, z, t * 0.42, t * 0.12, 5));
      for (let k = 0; k < 3; k++) {
        const a = k * 2.1 + x;
        wood.push(makeBranchSegment(x * 0.7, y - r * 0.25, z * 0.7, x + Math.cos(a) * r * 0.7, y + r * 0.3, z + Math.sin(a) * r * 0.7, t * 0.2, t * 0.05, 4));
      }
    }
  }
  const small = kind === 'willow' || kind === 'shrub';
  const cards = crownCards(sp.blobs, detail ? (small ? 26 : 9.5) : small ? 9 : 2.6, detail ? (small ? 0.85 : 1.5) : small ? 1.4 : 2.9, kind.length * 101);
  return { woodGeo: mergeBufferGeometries(wood), foliageGeo: mergeBufferGeometries(cards) };
}

function buildScotsPine(detail) {
  const wood = [
    makeBranchSegment(0, -0.2, 0, 0.1, 5, 0.05, 0.27, 0.2, detail ? 8 : 5),
    makeBranchSegment(0.1, 5, 0.05, -0.05, 10, 0.1, 0.2, 0.14, detail ? 7 : 5),
    makeBranchSegment(-0.05, 10, 0.1, 0.05, 14, 0, 0.14, 0.05, 5),
  ];
  const blobs = [[-1.5, 9.4, 0.6, 1.4, 0.55], [1.6, 10.2, -0.6, 1.5, 0.55], [0.3, 11.3, 1.4, 1.4, 0.55], [-0.9, 12.2, -1, 1.5, 0.6], [0.4, 13.7, 0.1, 1.5, 0.7]];
  if (detail) for (const [x, y, z] of blobs) wood.push(makeBranchSegment(0, y - 1, 0, x, y, z, 0.09, 0.03, 4));
  return { woodGeo: mergeBufferGeometries(wood), foliageGeo: mergeBufferGeometries(crownCards(blobs, detail ? 17 : 5, detail ? 1.35 : 2.3, 901)) };
}

function buildSpruce(detail) {
  const wood = [makeBranchSegment(0, -0.2, 0, 0, 16.4, 0, 0.26, 0.03, detail ? 7 : 5)];
  const cards = [];
  const tiers = detail ? 15 : 7;
  let s = 700;
  for (let i = 0; i < tiers; i++) {
    const f = i / (tiers - 1);
    const y = 1.7 + f * 14;
    const r = 3.1 * (1 - f) ** 0.85 + 0.35;
    const n = Math.max(3, Math.round((detail ? 9 : 5) * (1 - f * 0.6)));
    for (let k = 0; k < n; k++) {
      s++;
      const a = (k / n) * Math.PI * 2 + i * 0.7 + seeded(s) * 0.4;
      const len = r * (0.85 + 0.3 * seeded(s * 3));
      const g = new THREE.PlaneGeometry(len * 0.95, len * 1.25);
      g.translate(0, len * 0.55, 0);
      g.rotateX(Math.PI / 2 + 0.42);
      g.rotateY(-a + Math.PI / 2);
      g.translate(0, y, 0);
      const pos = g.attributes.position;
      const nor = g.attributes.normal;
      const ao = new Float32Array(4);
      for (let v = 0; v < 4; v++) {
        const d = Math.hypot(pos.getX(v), pos.getZ(v)) / Math.max(0.3, r);
        const nn = V(pos.getX(v), 0.6 * r + 0.3, pos.getZ(v)).normalize();
        nor.setXYZ(v, nn.x, nn.y, nn.z);
        ao[v] = 0.45 + 0.5 * Math.min(1.1, d) + 0.12 * f;
      }
      g.setAttribute('aAo', new THREE.BufferAttribute(ao, 1));
      cards.push(g);
    }
  }
  return { woodGeo: mergeBufferGeometries(wood), foliageGeo: mergeBufferGeometries(cards) };
}

/**
 * Crossed botanical grass / heather verge clump with upward-blended ground normals.
 */
export function buildVergeTuftPrototype() {
  const parts = [];
  for (let k = 0; k < 3; k++) {
    const g = new THREE.PlaneGeometry(0.95, 0.58, 1, 1);
    g.translate(0, 0.27, 0);
    g.rotateY((k / 3) * Math.PI);
    g.rotateX((k - 1) * 0.14);
    const n = g.attributes.normal;
    const ao = new Float32Array(n.count);
    const p = g.attributes.position;
    for (let i = 0; i < n.count; i++) {
      n.setXYZ(i, 0, 1, 0);
      ao[i] = p.getY(i) < 0.1 ? 0.72 : 1.12;
    }
    g.setAttribute('aAo', new THREE.BufferAttribute(ao, 1));
    parts.push(g);
  }
  return mergeBufferGeometries(parts);
}
