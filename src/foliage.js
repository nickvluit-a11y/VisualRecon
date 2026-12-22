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

export function createBarkTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#4e3f33';
  ctx.fillRect(0, 0, 256, 256);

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

  // 280 layered individual botanical leaves (shaded inner -> sunlit outer tips)
  const totalLeaves = 280;
  for (let i = 0; i < totalLeaves; i++) {
    const layerT = i / totalLeaves; // 0 = deep shaded interior, 1 = sunlit outer leaves
    const r1 = seeded(i * 5 + 1);
    const r2 = seeded(i * 5 + 2);
    const r3 = seeded(i * 5 + 3);
    const r4 = seeded(i * 5 + 4);

    // Organic irregular bough silhouette (airy openings so sky filters through!)
    const clusterIdx = i % 4;
    const cxOff = [-72, 68, -22, 26][clusterIdx];
    const cyOff = [-38, -26, -88, 34][clusterIdx];

    const rad = Math.pow(r1, 0.58) * 145;
    const theta = r2 * Math.PI * 2;
    const lx = size * 0.5 + cxOff + Math.cos(theta) * rad;
    const ly = size * 0.5 + cyOff + Math.sin(theta) * rad * 0.88;

    const leafLen = 20 + r3 * 18;
    const leafWid = leafLen * (0.44 + r4 * 0.16);
    const rot = theta + (r3 - 0.5) * 1.3;

    // Realistic chlorophyll palette: deep olive interior -> lush mid green -> warm sunlit leaf tips
    const shade = 0.52 + layerT * 0.54 + (r4 - 0.5) * 0.14;
    const red = Math.min(255, Math.round((74 + layerT * 34) * shade));
    const grn = Math.min(255, Math.round((112 + layerT * 38) * shade));
    const blu = Math.min(255, Math.round((48 + layerT * 12) * shade));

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

  // 340 radiating needle fascicles
  for (let i = 0; i < 340; i++) {
    const t = i / 340;
    const r1 = seeded(i * 7 + 1);
    const r2 = seeded(i * 7 + 2);
    const r3 = seeded(i * 7 + 3);

    const cx = size * 0.5 + (r1 - 0.5) * 240;
    const cy = size * 0.52 + (r2 - 0.5) * 220;
    if (Math.hypot(cx - size * 0.5, cy - size * 0.5) > 215) continue;

    const shade = 0.48 + t * 0.55;
    const r = Math.round(46 * shade);
    const g = Math.round(86 * shade);
    const b = Math.round(54 * shade);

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
    const cr = Math.round((dry ? 138 : 82) * shade);
    const cg = Math.round((dry ? 124 : 114) * shade);
    const cb = Math.round((dry ? 72 : 52) * shade);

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

function makeBoughCard(cx, cy, cz, size, rx, ry, rz, crownCenter, crownRadius) {
  const g = new THREE.PlaneGeometry(size, size, 1, 1);
  const euler = new THREE.Euler(rx, ry, rz);
  const mat = new THREE.Matrix4().makeRotationFromEuler(euler);
  mat.setPosition(cx, cy, cz);
  g.applyMatrix4(mat);

  // Spherize normals outward from tree crown center so sunlight & sky IBL shade the tree
  // volumetrically without harsh flat-card dark edges!
  const pos = g.attributes.position;
  const norm = g.attributes.normal;
  const ao = new Float32Array(pos.count);
  const tmp = new THREE.Vector3();
  const cardN = new THREE.Vector3();

  for (let i = 0; i < pos.count; i++) {
    tmp.set(pos.getX(i), pos.getY(i), pos.getZ(i));
    cardN.set(norm.getX(i), norm.getY(i), norm.getZ(i));

    const outDir = tmp.clone().sub(crownCenter);
    const distRatio = Math.min(1.2, outDir.length() / Math.max(0.5, crownRadius));
    outDir.y = Math.max(0.15, outDir.y + 0.55);
    outDir.normalize().lerp(cardN, 0.18).normalize();

    norm.setXYZ(i, outDir.x, outDir.y, outDir.z);
    // Deep inner & lower boughs get natural self-occlusion; outer upper boughs catch bright sun
    const heightBoost = THREE.MathUtils.clamp((tmp.y - (crownCenter.y - crownRadius)) / (crownRadius * 2), 0, 1);
    ao[i] = 0.54 + distRatio * 0.30 + heightBoost * 0.24;
  }
  g.setAttribute('aAo', new THREE.BufferAttribute(ao, 1));
  return g;
}

/**
 * Builds a realistic multi-limb European broadleaf tree (Oak / Linden / Plane):
 * Returns { woodGeo, foliageGeo }.
 */
export function buildBroadleafTreePrototype() {
  const woodParts = [];
  // Tapered root flare + lower trunk + upper trunk
  woodParts.push(makeBranchSegment(0, -0.1, 0, 0.04, 1.35, 0.02, 0.30, 0.21, 7));
  woodParts.push(makeBranchSegment(0.04, 1.35, 0.02, 0.08, 2.75, -0.03, 0.21, 0.15, 7));

  const limbTips = [
    { x: -1.35, y: 4.5, z: 0.65 },
    { x: 1.28, y: 4.7, z: 0.72 },
    { x: 0.25, y: 5.0, z: -1.35 },
    { x: -0.95, y: 5.2, z: -0.95 },
    { x: 0.32, y: 6.1, z: 0.22 },
  ];

  for (let i = 0; i < limbTips.length; i++) {
    const tip = limbTips[i];
    const startY = 2.35 + (i % 2) * 0.4;
    woodParts.push(makeBranchSegment(0.06, startY, -0.02, tip.x, tip.y, tip.z, 0.13, 0.055, 5));
    // Sub-branch fork
    const forkX = tip.x * 1.35 + (seeded(i * 13) - 0.5) * 0.8;
    const forkZ = tip.z * 1.35 + (seeded(i * 17) - 0.5) * 0.8;
    woodParts.push(makeBranchSegment(tip.x * 0.7, (startY + tip.y) * 0.5, tip.z * 0.7, forkX, tip.y + 0.85, forkZ, 0.07, 0.03, 4));
  }

  const crownCenter = new THREE.Vector3(0, 5.1, 0);
  const crownRadius = 2.75;
  const boughCards = [];

  const subClusters = [
    { x: -1.45, y: 4.4, z: 0.75, r: 1.65, n: 6 },
    { x: 1.4, y: 4.6, z: 0.8, r: 1.65, n: 6 },
    { x: 0.25, y: 4.8, z: -1.45, r: 1.6, n: 6 },
    { x: -1.05, y: 5.1, z: -1.0, r: 1.55, n: 6 },
    { x: 0.15, y: 6.25, z: 0.15, r: 1.85, n: 8 },
    { x: 0.0, y: 4.9, z: 0.0, r: 1.75, n: 4 },
  ];

  let seedIdx = 1;
  for (const cl of subClusters) {
    for (let k = 0; k < cl.n; k++) {
      seedIdx++;
      const r1 = seeded(seedIdx * 3);
      const r2 = seeded(seedIdx * 5);
      const r3 = seeded(seedIdx * 7);
      const ox = cl.x + (r1 - 0.5) * cl.r * 0.95;
      const oy = cl.y + (r2 - 0.5) * cl.r * 0.75;
      const oz = cl.z + (r3 - 0.5) * cl.r * 0.95;
      const cardSize = 2.15 + r1 * 0.85;
      const rx = (r2 - 0.5) * 1.15;
      const ry = (k / cl.n) * Math.PI + r3 * 1.6;
      const rz = (r1 - 0.5) * 0.65;
      boughCards.push(makeBoughCard(ox, oy, oz, cardSize, rx, ry, rz, crownCenter, crownRadius));
    }
  }

  return {
    woodGeo: mergeBufferGeometries(woodParts),
    foliageGeo: mergeBufferGeometries(boughCards),
  };
}

/**
 * Builds an authentic European Scots Pine (Pinus sylvestris — Veluwe / Ardennes):
 * Tall slightly curved trunk bare on lower half, irregular spreading upper boughs.
 */
export function buildScotsPinePrototype() {
  const woodParts = [];
  woodParts.push(makeBranchSegment(0, -0.1, 0, 0.08, 2.4, 0.04, 0.25, 0.19, 7));
  woodParts.push(makeBranchSegment(0.08, 2.4, 0.04, -0.05, 5.0, 0.08, 0.19, 0.13, 6));
  woodParts.push(makeBranchSegment(-0.05, 5.0, 0.08, 0.06, 7.3, -0.04, 0.13, 0.06, 5));

  const boughTiers = [
    { x: -1.3, y: 4.9, z: 0.5, sy: 4.5 },
    { x: 1.25, y: 5.3, z: -0.6, sy: 4.8 },
    { x: 0.4, y: 5.9, z: 1.25, sy: 5.4 },
    { x: -0.85, y: 6.4, z: -1.05, sy: 5.9 },
    { x: 0.95, y: 7.0, z: 0.45, sy: 6.5 },
    { x: 0.05, y: 7.8, z: -0.05, sy: 7.1 },
  ];

  const crownCenter = new THREE.Vector3(0, 6.3, 0);
  const crownRadius = 2.4;
  const boughCards = [];
  let s = 100;

  for (const tier of boughTiers) {
    woodParts.push(makeBranchSegment(0, tier.sy, 0, tier.x, tier.y, tier.z, 0.085, 0.03, 4));
    for (let k = 0; k < 5; k++) {
      s++;
      const r1 = seeded(s * 3);
      const r2 = seeded(s * 7);
      const r3 = seeded(s * 11);
      const ox = tier.x + (r1 - 0.5) * 1.25;
      const oy = tier.y + (r2 - 0.5) * 0.65;
      const oz = tier.z + (r3 - 0.5) * 1.25;
      const sz = 2.35 + r1 * 0.85;
      boughCards.push(
        makeBoughCard(ox, oy, oz, sz, 0.55 + (r2 - 0.5) * 0.8, (k / 5) * Math.PI + r3, (r1 - 0.5) * 0.5, crownCenter, crownRadius)
      );
    }
  }

  return {
    woodGeo: mergeBufferGeometries(woodParts),
    foliageGeo: mergeBufferGeometries(boughCards),
  };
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
      ao[i] = p.getY(i) < 0.1 ? 0.55 : 1.05;
    }
    g.setAttribute('aAo', new THREE.BufferAttribute(ao, 1));
    parts.push(g);
  }
  return mergeBufferGeometries(parts);
}
