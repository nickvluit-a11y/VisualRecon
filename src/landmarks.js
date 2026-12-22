// Recognisable places: windmill models and name labels floating above landmarks.
import * as THREE from 'three';

const ICONS = { church: '⛪', windmill: '🌾', castle: '🏰', tower: '🗼', station: '🚉', museum: '🏛', monument: '🗿', viewpoint: '🔭', peak: '⛰', sight: '★' };
const WEIGHT = { windmill: 5, castle: 5, church: 4, tower: 4, station: 3, viewpoint: 3, peak: 3, monument: 2, museum: 2, sight: 2 };

/** Dutch tower mill with stage, thatched body, cap and four sails. */
export function buildWindmill(x, y, z, heightM = 0, facing = 0.6) {
  const group = new THREE.Group();
  const bodyH = Math.max(9, Math.min(24, heightM > 6 ? heightM * 0.82 : 13));
  const k = bodyH / 13;
  const mat = (color, roughness = 0.9) => new THREE.MeshStandardMaterial({ color, roughness });
  const add = (geo, m, px = 0, py = 0, pz = 0, parent = group) => {
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(px, py, pz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };
  const brick = mat(0x7a4a36);
  const thatch = mat(0x4b4030, 1);
  const white = mat(0xe8e4d8, 0.6);
  const green = mat(0x1f4634, 0.5);

  add(new THREE.CylinderGeometry(3.7 * k, 4.2 * k, 4.2 * k, 24), brick, 0, 2.1 * k, 0);
  const curve = [];
  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    curve.push(new THREE.Vector2((3.55 - 1.55 * t ** 0.8) * k, t * 8.6 * k));
  }
  add(new THREE.LatheGeometry(curve, 8), thatch, 0, 4.3 * k, 0);
  add(new THREE.CylinderGeometry(5.6 * k, 5.6 * k, 0.16, 32), mat(0x5d4a38), 0, 4.3 * k, 0);
  add(new THREE.TorusGeometry(5.5 * k, 0.05, 6, 40).rotateX(Math.PI / 2), white, 0, 5.3 * k, 0);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    add(new THREE.CylinderGeometry(0.05, 0.05, 1, 6), white, Math.cos(a) * 5.5 * k, 4.8 * k, Math.sin(a) * 5.5 * k);
    if (i % 2 === 0) {
      const strut = add(new THREE.CylinderGeometry(0.09, 0.09, 2.9 * k, 6), green, Math.cos(a) * 4.8 * k, 3.2 * k, Math.sin(a) * 4.8 * k);
      strut.rotation.set(Math.sin(a) * 0.55, 0, -Math.cos(a) * 0.55);
    }
  }
  add(new THREE.BoxGeometry(1.2, 2.3, 0.2), green, 0, 1.15, 4.12 * k);

  const head = new THREE.Group();
  head.position.y = 12.8 * k;
  head.rotation.y = facing;
  group.add(head);
  const cap = add(new THREE.SphereGeometry(2.25 * k, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.55), thatch, 0, 0, 0, head);
  cap.scale.set(1, 1.05, 1.3);
  add(new THREE.CylinderGeometry(2.1 * k, 2.1 * k, 0.35, 24), white, 0, -0.1, 0, head);
  add(new THREE.CylinderGeometry(0.24 * k, 0.24 * k, 3.4 * k, 10).rotateX(Math.PI / 2), mat(0x3c2f26), 0, 0.9 * k, 2 * k, head);

  const sails = new THREE.Group();
  sails.position.set(0, 0.9 * k, 3.7 * k);
  head.add(sails);
  const spar = mat(0x5a2a22, 0.7);
  const lattice = mat(0xcfc3a8, 0.9);
  const L = 10.2 * k;
  for (let i = 0; i < 4; i++) {
    const arm = new THREE.Group();
    arm.rotation.z = (i * Math.PI) / 2 + 0.5;
    add(new THREE.BoxGeometry(0.26 * k, L, 0.2 * k), spar, 0, L / 2, 0, arm);
    for (const side of [0.35, 0.95, 1.6]) add(new THREE.BoxGeometry(0.05, L * 0.78, 0.05), lattice, side * k, L * 0.58, 0.05, arm);
    for (let s = 0; s < 17; s++) add(new THREE.BoxGeometry(1.75 * k, 0.05, 0.05), lattice, 0.8 * k, L * (0.2 + s * 0.047), 0.05, arm);
    sails.add(arm);
  }
  group.position.set(x, y, z);
  group.userData.sails = sails;
  return group;
}

/** Name labels drawn as HTML above the 3D view: the most relevant few, without overlaps. */
export class LandmarkLabels {
  constructor(container) {
    this.root = document.createElement('div');
    this.root.className = 'landmark-layer';
    this.root.setAttribute('aria-hidden', 'true');
    container.appendChild(this.root);
    this.items = [];
    this.enabled = true;
    this.v = new THREE.Vector3();
  }

  set(landmarks, toWorld) {
    this.root.textContent = '';
    this.items = landmarks.map((lm) => {
      const w = toWorld(lm);
      const el = document.createElement('div');
      el.className = 'landmark';
      const icon = document.createElement('span');
      icon.textContent = ICONS[lm.kind] || '★';
      const name = document.createElement('span');
      name.className = 'landmark-name';
      name.textContent = lm.name;
      const dist = document.createElement('span');
      dist.className = 'landmark-dist mono';
      el.append(icon, name, dist);
      el.style.display = 'none';
      this.root.appendChild(el);
      return { ...lm, x: w.x, y: w.y, z: w.z, el, dist, width: 0 };
    });
  }

  setEnabled(on) {
    this.enabled = on;
    this.root.style.display = on ? '' : 'none';
  }

  update(camera, width, height, focus, overview) {
    if (!this.enabled || !this.items.length) return;
    const reach = overview ? 6000 : 1100;
    const shown = [];
    for (const it of this.items) {
      const d = Math.hypot(it.x - focus.x, it.z - focus.z);
      it.score = -1;
      if (d > reach) continue;
      this.v.set(it.x, it.y, it.z).project(camera);
      if (this.v.z > 1 || Math.abs(this.v.x) > 0.97 || Math.abs(this.v.y) > 1.6) continue;
      it.sx = (this.v.x * 0.5 + 0.5) * width;
      it.sy = Math.max(92, (-this.v.y * 0.5 + 0.5) * height);
      if (it.sy > height * 0.72) continue;
      it.d = d;
      it.score = (WEIGHT[it.kind] || 1) * 160 - d;
      shown.push(it);
    }
    shown.sort((a, b) => b.score - a.score);
    const placed = [];
    for (const it of shown) {
      const w = it.name.length * 6.6 + 78;
      const free = placed.length < (width < 720 ? 4 : 8) && !placed.some((p) => Math.abs(p.sx - it.sx) < (p.w + w) / 2 && Math.abs(p.sy - it.sy) < 28);
      if (!free) {
        it.score = -1;
        continue;
      }
      placed.push({ sx: it.sx, sy: it.sy, w });
      it.dist.textContent = it.d < 950 ? `${Math.max(10, Math.round(it.d / 10) * 10)} m` : `${(it.d / 1000).toFixed(1)} km`;
      it.el.style.transform = `translate(-50%, -100%) translate(${it.sx.toFixed(1)}px, ${it.sy.toFixed(1)}px)`;
      it.el.style.opacity = overview ? 1 : Math.max(0.45, 1.15 - it.d / reach).toFixed(2);
    }
    for (const it of this.items) {
      const show = it.score !== -1 ? '' : 'none';
      if (it.el.style.display !== show) it.el.style.display = show;
    }
  }
}
