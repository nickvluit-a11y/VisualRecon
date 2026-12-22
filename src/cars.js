// Parked cars with rounded bodywork, instanced.
import * as THREE from 'three';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const PAINT = [0x2b3138, 0x9aa1a7, 0x15191f, 0xd9dcdd, 0x1b2c44, 0x53585c, 0x5a1d1c, 0x29433a, 0xe9e9e6];

function extrude(points, width, bevel, curve = 0.5) {
  const pts = points.map(([z, y]) => new THREE.Vector2(z, y));
  const s = new THREE.Shape();
  // Rounded corners all along the silhouette
  pts.forEach((p, i) => {
    const a = pts[(i + pts.length - 1) % pts.length];
    const b = pts[(i + 1) % pts.length];
    const r = Math.min(0.24, a.distanceTo(p) * curve, b.distanceTo(p) * curve);
    const p0 = p.clone().add(a.clone().sub(p).setLength(r));
    const p1 = p.clone().add(b.clone().sub(p).setLength(r));
    if (i === 0) s.moveTo(p0.x, p0.y);
    else s.lineTo(p0.x, p0.y);
    s.quadraticCurveTo(p.x, p.y, p1.x, p1.y);
  });
  const g = new THREE.ExtrudeGeometry(s, { depth: width - bevel * 2, bevelThickness: bevel, bevelSize: bevel * 0.55, bevelOffset: -bevel * 0.55, bevelSegments: 4, curveSegments: 5 });
  g.translate(0, 0, -(width - bevel * 2) / 2);
  g.rotateY(-Math.PI / 2); // silhouette z -> car length
  return toCreasedNormals(g, 0.75);
}

export function buildParkedCars(cars) {
  const group = new THREE.Group();
  const n = cars.length;
  if (!n) return group;
  const body = extrude([[-2.05, 0.26], [2.05, 0.26], [2.1, 0.62], [1.95, 0.8], [1.0, 0.96], [-1.72, 1.0], [-2.08, 0.9]], 1.78, 0.17);
  const cabin = extrude([[-1.86, 0.9], [1.12, 0.9], [0.3, 1.44], [-1.35, 1.46]], 1.56, 0.2);
  const roof = extrude([[-1.4, 1.415], [0.26, 1.4], [0.16, 1.5], [-1.3, 1.51]], 1.3, 0.05, 0.3);
  const tyre = new THREE.CylinderGeometry(0.32, 0.32, 0.21, 20).rotateZ(Math.PI / 2);
  const rim = new THREE.CylinderGeometry(0.2, 0.2, 0.22, 14).rotateZ(Math.PI / 2);
  const lamp = new THREE.BoxGeometry(0.34, 0.13, 0.08);

  const paint = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.4, metalness: 0.35, clearcoat: 1, clearcoatRoughness: 0.08 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0b0f13, roughness: 0.06, metalness: 0, envMapIntensity: 1.3 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x141516, roughness: 0.9 });
  const alloy = new THREE.MeshStandardMaterial({ color: 0x9da2a6, roughness: 0.35, metalness: 0.8 });
  const white = new THREE.MeshStandardMaterial({ color: 0xe8eef2, roughness: 0.15 });
  const red = new THREE.MeshStandardMaterial({ color: 0x8e0f0f, roughness: 0.25 });

  const mesh = (geo, mat, count) => {
    const m = new THREE.InstancedMesh(geo, mat, count);
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;
    group.add(m);
    return m;
  };
  const mBody = mesh(body, paint, n);
  const mRoof = mesh(roof, paint, n);
  const mCabin = mesh(cabin, glass, n);
  const mTyre = mesh(tyre, rubber, n * 4);
  const mRim = mesh(rim, alloy, n * 4);
  const mFront = mesh(lamp, white, n * 2);
  const mRear = mesh(lamp, red, n * 2);

  const base = new THREE.Matrix4();
  const part = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const color = new THREE.Color();
  cars.forEach((c, i) => {
    q.setFromAxisAngle(up, c.rotY);
    const s = 0.95 + (i % 4) * 0.03;
    base.compose(new THREE.Vector3(c.x, c.y, c.z), q, new THREE.Vector3(s, s * (1 + (i % 3) * 0.035), s));
    for (const m of [mBody, mRoof, mCabin]) m.setMatrixAt(i, base);
    color.setHex(PAINT[Math.floor(Math.abs(Math.sin(c.x * 3.3 + c.z * 1.7)) * 1000) % PAINT.length]);
    mBody.setColorAt(i, color);
    mRoof.setColorAt(i, color);
    let k = 0;
    for (const z of [-1.28, 1.3]) for (const x of [-0.8, 0.8]) {
      part.makeTranslation(x, 0.32, z).premultiply(base);
      mTyre.setMatrixAt(i * 4 + k, part);
      mRim.setMatrixAt(i * 4 + k, part);
      k++;
    }
    [-0.6, 0.6].forEach((x, j) => {
      mFront.setMatrixAt(i * 2 + j, part.makeTranslation(x, 0.67, 2.03).premultiply(base));
      mRear.setMatrixAt(i * 2 + j, part.makeTranslation(x, 0.76, -2.06).premultiply(base));
    });
  });
  return group;
}
