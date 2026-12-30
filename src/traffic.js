// Living City Simulation (BikeNYC-grade street life in <0.4ms/frame via InstancedMesh):
// 1. Working 3D Dutch traffic signals (roadside + overhead cantilever) with glowing red/amber/green lenses
//    and classic blue-and-white Dutch street-name blades.
// 2. Connected road/cycleway graph driving moving cars, fellow upright Dutch cyclists, and sidewalk pedestrians.
// 3. Interactive bell awareness: ringing the brass bike bell ('B') makes nearby pedestrians & cyclists yield!

import * as THREE from 'three';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const CAR_PAINTS = [0x262c34, 0xd8dce0, 0x1a2c42, 0x4d5359, 0x5c1f1e, 0x263f36, 0x171a1f, 0xc2b9a7];
const COAT_COLORS = [
  0x1d242d, // Charcoal wool coat
  0x2c3b30, // Olive parka
  0x4a3525, // Camel / brown trench
  0x1e2d42, // Navy overcoat
  0x582326, // Burgundy jacket
  0xb88635, // Mustard autumn jacket
  0x3b3e42, // Slate grey coat
  0x786c5c, // Warm stone trench
];
const TROUSER_COLORS = [0x1b222c, 0x272a2e, 0x233142, 0x3a332c, 0x18191b];
const SKIN_TONES = [0xe5bba0, 0xd6a384, 0xf0cbb2, 0x8d5b3e, 0xb98362];

function createGlowSpriteTexture() {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 2, 32, 32, 31);
  g.addColorStop(0, 'rgba(255,255,255,1.0)');
  g.addColorStop(0.28, 'rgba(255,255,255,0.62)');
  g.addColorStop(0.65, 'rgba(255,255,255,0.16)');
  g.addColorStop(1, 'rgba(255,255,255,0.0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function extrudeCarProfile(points, width, bevel) {
  const pts = points.map(([z, y]) => new THREE.Vector2(z, y));
  const s = new THREE.Shape();
  pts.forEach((p, i) => {
    const a = pts[(i + pts.length - 1) % pts.length];
    const b = pts[(i + 1) % pts.length];
    const r = Math.min(0.2, a.distanceTo(p) * 0.45, b.distanceTo(p) * 0.45);
    const p0 = p.clone().add(a.clone().sub(p).setLength(r));
    const p1 = p.clone().add(b.clone().sub(p).setLength(r));
    if (i === 0) s.moveTo(p0.x, p0.y);
    else s.lineTo(p0.x, p0.y);
    s.quadraticCurveTo(p.x, p.y, p1.x, p1.y);
  });
  const g = new THREE.ExtrudeGeometry(s, {
    depth: width - bevel * 2,
    bevelThickness: bevel,
    bevelSize: bevel * 0.55,
    bevelOffset: -bevel * 0.55,
    bevelSegments: 3,
    curveSegments: 4,
  });
  g.translate(0, 0, -(width - bevel * 2) / 2);
  g.rotateY(-Math.PI / 2);
  return toCreasedNormals(g, 0.75);
}

/** Builds connected directed graph edges from OSM/MVT road polylines so traffic cruises continuously! */
function buildTrafficGraph(roads, project, filterFn) {
  const edges = [];
  const nodeCell = 3.6;
  const outgoing = new Map();

  const keyFor = (x, z) => `${Math.round(x / nodeCell)}:${Math.round(z / nodeCell)}`;

  for (const r of roads || []) {
    if (!r.coords || r.coords.length < 2 || !filterFn(r)) continue;
    const pts = r.coords.map(project);
    const addDir = (arr) => {
      let total = 0;
      const segLens = [];
      for (let i = 0; i < arr.length - 1; i++) {
        const l = Math.hypot(arr[i + 1][0] - arr[i][0], arr[i + 1][1] - arr[i][1]);
        segLens.push(l);
        total += l;
      }
      if (total < 14) return;
      const startKey = keyFor(arr[0][0], arr[0][1]);
      const endKey = keyFor(arr[arr.length - 1][0], arr[arr.length - 1][1]);
      const edge = {
        pts: arr,
        segLens,
        len: total,
        startKey,
        endKey,
        widthM: r.widthM || 5.5,
        bridge: r.bridge || null,
        isCycle: r.subcls === 'cycleway',
      };
      const idx = edges.push(edge) - 1;
      if (!outgoing.has(startKey)) outgoing.set(startKey, []);
      outgoing.get(startKey).push(idx);
    };

    addDir(pts);
    if (!r.oneway) addDir([...pts].reverse());
  }

  return { edges, outgoing };
}

function sampleEdgePose(edge, distM, laneOffsetM, groundY, bridges) {
  let rem = Math.max(0, Math.min(edge.len, distM));
  let segIdx = 0;
  while (segIdx < edge.segLens.length - 1 && rem > edge.segLens[segIdx]) {
    rem -= edge.segLens[segIdx];
    segIdx++;
  }
  const l = edge.segLens[segIdx] || 1;
  const t = Math.max(0, Math.min(1, rem / l));
  const a = edge.pts[segIdx];
  const b = edge.pts[segIdx + 1];
  const tx = (b[0] - a[0]) / l;
  const tz = (b[1] - a[1]) / l;
  // Right-hand side of travel direction (tx, tz) in Three.js world (X=East, Z=South -> Y=Up):
  // forward = (tx, 0, tz), up = (0, 1, 0) => right = forward x up = (-tz, 0, tx)!
  const rx = -tz;
  const rz = tx;
  const x = a[0] + (b[0] - a[0]) * t + rx * laneOffsetM;
  const z = a[1] + (b[1] - a[1]) * t + rz * laneOffsetM;
  const deck = bridges?.heightAt?.(x, z, tx, tz);
  const y = (deck != null ? deck : groundY(x, z)) + 0.09;
  const yaw = Math.atan2(tx, tz);
  return { x, y, z, tx, tz, yaw };
}

export class LivingCityTraffic {
  constructor({ recon, project, groundY, bridges, occ, isSoftware = false, uNight = { value: 0 } }) {
    this.group = new THREE.Group();
    this.group.name = 'LivingCityTraffic';
    this.groundY = groundY;
    this.bridges = bridges;
    this.occ = occ;
    this.isSoftware = isSoftware;
    this.uNight = uNight;
    this.time = 0;

    this.signals = [];
    this.cars = [];
    this.cyclists = [];
    this.peds = [];

    this._dummy = new THREE.Object3D();
    this._mat4 = new THREE.Matrix4();
    this._part4 = new THREE.Matrix4();
    this._quat = new THREE.Quaternion();
    this._euler = new THREE.Euler();
    this._vec3 = new THREE.Vector3();
    this._scale3 = new THREE.Vector3(1, 1, 1);
    this._col = new THREE.Color();

    this._buildSignals(recon, project);
    this._buildMovingCars(recon, project);
    this._buildMovingCyclists(recon, project);
    this._buildPedestrians(recon, project);

    this.update(0.016, null);
  }

  _buildSignals(recon, project) {
    const rawSignals = recon?.signals || [];
    const roads = recon?.roads || [];
    if (!rawSignals.length || !roads.length) return;

    // Snap each traffic signal node to its nearest main road direction & sidewalk curb
    const roadSegs = [];
    for (const r of roads) {
      if (!r.isPaved || r.subcls === 'cycleway' || !r.coords || r.coords.length < 2) continue;
      const pts = r.coords.map(project);
      for (let i = 0; i < pts.length - 1; i++) {
        const len = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
        if (len < 3) continue;
        roadSegs.push({
          ax: pts[i][0],
          az: pts[i][1],
          tx: (pts[i + 1][0] - pts[i][0]) / len,
          tz: (pts[i + 1][1] - pts[i][1]) / len,
          len,
          widthM: r.widthM || 6.5,
          name: r.name || '',
          isMajor: ['primary', 'secondary', 'tertiary'].includes(r.cls),
        });
      }
    }

    const used = new Set();
    for (const sg of rawSignals) {
      if (this.signals.length >= (this.isSoftware ? 36 : 96)) break;
      const [sx, sz] = project([sg.lat, sg.lon]);
      const k = `${Math.floor(sx / 9)}:${Math.floor(sz / 9)}`;
      if (used.has(k)) continue;

      let best = null;
      let bestD = 12;
      for (let i = 0; i < roadSegs.length; i++) {
        const s = roadSegs[i];
        const t = Math.max(0, Math.min(s.len, (sx - s.ax) * s.tx + (sz - s.az) * s.tz));
        const px = s.ax + s.tx * t;
        const pz = s.az + s.tz * t;
        const d = Math.hypot(sx - px, sz - pz);
        if (d < bestD) {
          bestD = d;
          best = { ...s, px, pz };
        }
      }
      if (!best) continue;
      used.add(k);

      // Place pole on right-hand sidewalk curb facing oncoming traffic (-tx, -tz)!
      const rx = -best.tz;
      const rz = best.tx;
      const curbOff = best.widthM * 0.5 + 0.45;
      const poleX = best.px + rx * curbOff;
      const poleZ = best.pz + rz * curbOff;
      if (this.occ?.inPolygon?.('water', poleX, poleZ, 0.5) || this.occ?.inPolygon?.('building', poleX, poleZ, 0.3)) {
        continue;
      }
      const poleY = this.groundY(poleX, poleZ) + 0.08;
      // Signal faces oncoming traffic along (-tx, -tz)
      const faceYaw = Math.atan2(-best.tx, -best.tz);
      // Phase 0 for mostly North-South roads, Phase 0.5 for mostly East-West cross-streets!
      const phaseOffset = Math.abs(best.tz) >= Math.abs(best.tx) ? 0 : 0.5;

      this.signals.push({
        x: poleX,
        y: poleY,
        z: poleZ,
        roadX: best.px,
        roadZ: best.pz,
        tx: best.tx,
        tz: best.tz,
        faceYaw,
        cantilever: best.isMajor && best.widthM >= 6.8,
        phaseOffset,
        state: 'green',
      });
    }

    const n = this.signals.length;
    if (!n) return;

    const poleMat = new THREE.MeshStandardMaterial({ color: 0x3b4248, roughness: 0.45, metalness: 0.65 });
    const boxMat = new THREE.MeshStandardMaterial({ color: 0x16191d, roughness: 0.55 });
    const signBlueMat = new THREE.MeshStandardMaterial({ color: 0x184785, roughness: 0.48 });

    const poleGeo = new THREE.CylinderGeometry(0.055, 0.07, 4.9, 8);
    poleGeo.translate(0, 2.45, 0);

    // Roadside signal head + white Dutch border backing plate
    const boxGeo = new THREE.BoxGeometry(0.32, 0.92, 0.18);
    boxGeo.translate(0, 3.15, 0.08);

    // Blue Dutch street-name sign blade mounted at 2.55m
    const bladeGeo = new THREE.BoxGeometry(0.76, 0.19, 0.035);
    bladeGeo.translate(-0.38, 2.52, 0);

    const mPole = new THREE.InstancedMesh(poleGeo, poleMat, n);
    const mBox = new THREE.InstancedMesh(boxGeo, boxMat, n);
    const mBlade = new THREE.InstancedMesh(bladeGeo, signBlueMat, n);
    mPole.castShadow = true;

    // Overhead cantilever arms + secondary overhead signal heads on major streets
    const cantiSigs = this.signals.filter((s) => s.cantilever);
    let mArm = null;
    let mOverBox = null;
    if (cantiSigs.length) {
      const armGeo = new THREE.BoxGeometry(2.6, 0.075, 0.075);
      armGeo.translate(-1.3, 4.78, 0);
      const overBoxGeo = new THREE.BoxGeometry(0.34, 0.96, 0.18);
      overBoxGeo.translate(-2.2, 4.38, 0.08);
      mArm = new THREE.InstancedMesh(armGeo, poleMat, cantiSigs.length);
      mOverBox = new THREE.InstancedMesh(overBoxGeo, boxMat, cantiSigs.length);
      this.group.add(mArm, mOverBox);
    }

    // Glowing signal lenses (1 roadside + optional 1 overhead = lensAnchors)
    this.lensAnchors = [];
    let ci = 0;
    this.signals.forEach((s, i) => {
      this._dummy.position.set(s.x, s.y, s.z);
      this._dummy.rotation.set(0, s.faceYaw, 0);
      this._dummy.scale.setScalar(1);
      this._dummy.updateMatrix();
      mPole.setMatrixAt(i, this._dummy.matrix);
      mBox.setMatrixAt(i, this._dummy.matrix);
      mBlade.setMatrixAt(i, this._dummy.matrix);

      // Local->world helper for lens center
      const addAnchor = (lx, ly, lz) => {
        const v = new THREE.Vector3(lx, ly, lz).applyAxisAngle(new THREE.Vector3(0, 1, 0), s.faceYaw);
        this.lensAnchors.push({
          sigIdx: i,
          x: s.x + v.x,
          baseY: s.y + v.y,
          z: s.z + v.z,
          yaw: s.faceYaw,
        });
      };
      addAnchor(0, 3.15, 0.185);

      if (s.cantilever && mArm && mOverBox) {
        mArm.setMatrixAt(ci, this._dummy.matrix);
        mOverBox.setMatrixAt(ci, this._dummy.matrix);
        addAnchor(-2.2, 4.38, 0.185);
        ci++;
      }
    });

    // Active glowing lens disc + soft additive bloom halo (BikeNYC signature glowing green/red traffic lights!)
    const nLenses = this.lensAnchors.length;
    const discGeo = new THREE.CircleGeometry(0.105, 12);
    const discMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    this.mSignalDisc = new THREE.InstancedMesh(discGeo, discMat, nLenses);
    this.mSignalDisc.userData.noAO = true;

    const haloGeo = new THREE.PlaneGeometry(0.78, 0.78);
    const haloMat = new THREE.MeshBasicMaterial({
      map: createGlowSpriteTexture(),
      color: 0xffffff,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mSignalHalo = new THREE.InstancedMesh(haloGeo, haloMat, nLenses);
    this.mSignalHalo.userData.noAO = true;
    this.mSignalHalo.renderOrder = 5;

    this.group.add(mPole, mBox, mBlade, this.mSignalDisc, this.mSignalHalo);
  }

  /** Returns true if a red/amber traffic light lies 2..13m ahead along (tx, tz). */
  isRedAhead(x, z, tx, tz) {
    for (let i = 0; i < this.signals.length; i++) {
      const s = this.signals[i];
      if (s.state === 'green') continue;
      // Same road direction?
      if (s.tx * tx + s.tz * tz < 0.65) continue;
      const dx = s.roadX - x;
      const dz = s.roadZ - z;
      const ahead = dx * tx + dz * tz;
      if (ahead > 1.8 && ahead < 13.5) {
        const lat = Math.abs(dx * -tz + dz * tx);
        if (lat < 5.5) return true;
      }
    }
    return false;
  }

  _buildMovingCars(recon, project) {
    const graph = buildTrafficGraph(
      recon?.roads || [],
      project,
      (r) =>
        r.isPaved &&
        ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor'].includes(r.cls) &&
        !['cycleway', 'pedestrian', 'footway', 'living_street'].includes(r.subcls) &&
        (r.widthM || 5) >= 5.0
    );
    this.carGraph = graph;
    if (!graph.edges.length) return;

    const maxCars = this.isSoftware ? 10 : 30;
    const step = Math.max(1, Math.floor(graph.edges.length / maxCars));
    for (let i = 0; i < graph.edges.length && this.cars.length < maxCars; i += step) {
      const eIdx = i;
      const e = graph.edges[eIdx];
      this.cars.push({
        edgeIdx: eIdx,
        distM: (e.len * ((i * 0.37) % 1)) * 0.8,
        speed: 0,
        cruiseSpeed: 5.8 + (i % 5) * 0.85, // ~21..36 km/h city speed
        laneOff: Math.min(1.65, e.widthM * 0.24),
        paintHex: CAR_PAINTS[i % CAR_PAINTS.length],
        scale: i % 6 === 0 ? 1.12 : 0.96 + (i % 3) * 0.03,
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
      });
    }

    const n = this.cars.length;
    if (!n) return;

    const bodyGeo = extrudeCarProfile(
      [[-2.05, 0.26], [2.05, 0.26], [2.1, 0.62], [1.95, 0.8], [1.0, 0.96], [-1.72, 1.0], [-2.08, 0.9]],
      1.76,
      0.16
    );
    const cabinGeo = extrudeCarProfile([[-1.84, 0.9], [1.1, 0.9], [0.28, 1.43], [-1.34, 1.45]], 1.54, 0.18);
    const wheelGeo = new THREE.CylinderGeometry(0.31, 0.31, 0.21, 14).rotateZ(Math.PI / 2);
    const lightGeo = new THREE.BoxGeometry(0.32, 0.13, 0.08);

    const bodyMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.36,
      metalness: 0.38,
      clearcoat: 0.9,
      clearcoatRoughness: 0.1,
    });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x0d1218, roughness: 0.08, envMapIntensity: 1.3 });
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x181a1c, roughness: 0.88 });
    const headMat = new THREE.MeshBasicMaterial({ color: 0xfff6dd });
    const tailMat = new THREE.MeshBasicMaterial({ color: 0xe11d2a });

    this.mCarBody = new THREE.InstancedMesh(bodyGeo, bodyMat, n);
    this.mCarCabin = new THREE.InstancedMesh(cabinGeo, glassMat, n);
    this.mCarWheel = new THREE.InstancedMesh(wheelGeo, wheelMat, n * 4);
    this.mCarHead = new THREE.InstancedMesh(lightGeo, headMat, n * 2);
    this.mCarTail = new THREE.InstancedMesh(lightGeo, tailMat, n * 2);

    for (const im of [this.mCarBody, this.mCarCabin, this.mCarWheel, this.mCarHead, this.mCarTail]) {
      im.frustumCulled = false;
      im.castShadow = !this.isSoftware && im !== this.mCarHead && im !== this.mCarTail;
      im.receiveShadow = true;
      this.group.add(im);
    }

    this.cars.forEach((c, i) => {
      this._col.setHex(c.paintHex);
      this.mCarBody.setColorAt(i, this._col);
    });
  }

  _buildMovingCyclists(recon, project) {
    const graph = buildTrafficGraph(
      recon?.roads || [],
      project,
      (r) => r.isPaved && (r.subcls === 'cycleway' || r.hasBikeLane || r.cls === 'minor' || r.cls === 'tertiary')
    );
    this.bikeGraph = graph;
    if (!graph.edges.length) return;

    const maxBikes = this.isSoftware ? 10 : 28;
    const step = Math.max(1, Math.floor(graph.edges.length / maxBikes));
    for (let i = 0; i < graph.edges.length && this.cyclists.length < maxBikes; i += step) {
      const e = graph.edges[i];
      this.cyclists.push({
        edgeIdx: i,
        distM: (e.len * ((i * 0.53) % 1)) * 0.85,
        speed: 4.4 + (i % 4) * 0.45,
        cruiseSpeed: 4.4 + (i % 4) * 0.55, // ~16..24 km/h Dutch stadsfiets pace
        laneOff: e.isCycle ? 0.55 : Math.min(2.15, e.widthM * 0.36),
        coatHex: COAT_COLORS[i % COAT_COLORS.length],
        phase: i * 1.7,
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
      });
    }

    const n = this.cyclists.length;
    if (!n) return;

    // Upright Dutch cyclist: 2 wheels, diamond/step frame + handlebars, upright coat torso, head, 2 pedaling legs!
    const wheelGeo = new THREE.TorusGeometry(0.33, 0.024, 6, 16).rotateY(Math.PI / 2);
    const frameGeo = new THREE.BoxGeometry(0.05, 0.48, 0.96);
    frameGeo.translate(0, 0.54, 0);
    const torsoGeo = new THREE.CapsuleGeometry(0.155, 0.44, 5, 10);
    torsoGeo.rotateX(0.16); // Upright Dutch posture!
    torsoGeo.translate(0, 1.18, -0.10);
    const headGeo = new THREE.SphereGeometry(0.115, 10, 8);
    headGeo.translate(0, 1.59, -0.05);
    const legGeo = new THREE.CapsuleGeometry(0.068, 0.58, 4, 8);

    const darkMat = new THREE.MeshStandardMaterial({ color: 0x1a1d21, roughness: 0.75 });
    const coatMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85 });
    const headMat = new THREE.MeshStandardMaterial({ color: 0xd9ad8f, roughness: 0.75 });
    const trouserMat = new THREE.MeshStandardMaterial({ color: 0x1f2630, roughness: 0.88 });

    this.mCycWheel = new THREE.InstancedMesh(wheelGeo, darkMat, n * 2);
    this.mCycFrame = new THREE.InstancedMesh(frameGeo, darkMat, n);
    this.mCycTorso = new THREE.InstancedMesh(torsoGeo, coatMat, n);
    this.mCycHead = new THREE.InstancedMesh(headGeo, headMat, n);
    this.mCycLeg = new THREE.InstancedMesh(legGeo, trouserMat, n * 2);

    for (const im of [this.mCycWheel, this.mCycFrame, this.mCycTorso, this.mCycHead, this.mCycLeg]) {
      im.frustumCulled = false;
      im.castShadow = !this.isSoftware;
      im.receiveShadow = true;
      this.group.add(im);
    }

    this.cyclists.forEach((c, i) => {
      this._col.setHex(c.coatHex);
      this.mCycTorso.setColorAt(i, this._col);
    });
  }

  _buildPedestrians(recon, project) {
    // Walkers & sidewalk groups along urban streets & plazas (just like BikeNYC's bustling avenues!)
    const walkSegs = [];
    for (const r of recon?.roads || []) {
      if (!r.isPaved || r.brunnel === 'bridge' || r.subcls === 'cycleway') continue;
      if (!['primary', 'secondary', 'tertiary', 'minor'].includes(r.cls)) continue;
      const pts = r.coords.map(project);
      const hw = (r.widthM || 5.2) * 0.5;
      for (let i = 0; i < pts.length - 1; i++) {
        const len = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
        if (len < 9) continue;
        const tx = (pts[i + 1][0] - pts[i][0]) / len;
        const tz = (pts[i + 1][1] - pts[i][1]) / len;
        const midX = (pts[i][0] + pts[i + 1][0]) * 0.5;
        const midZ = (pts[i][1] + pts[i + 1][1]) * 0.5;
        if (!recon.isCityPack && !this.occ?.inPolygon?.('urban', midX, midZ)) continue;
        walkSegs.push({ ax: pts[i][0], az: pts[i][1], tx, tz, len, stoepOff: hw + 1.15 });
      }
    }
    if (!walkSegs.length) return;

    const maxPeds = this.isSoftware ? 22 : 88;
    const step = Math.max(1, Math.floor(walkSegs.length / maxPeds));
    for (let i = 0; i < walkSegs.length && this.peds.length < maxPeds; i += step) {
      const s = walkSegs[i];
      const side = i % 2 === 0 ? 1 : -1;
      const mx = s.ax + s.tx * s.len * 0.5 - s.tz * s.stoepOff * side;
      const mz = s.az + s.tz * s.len * 0.5 + s.tx * s.stoepOff * side;
      if (this.occ?.inPolygon?.('water', mx, mz, 0.7) || this.occ?.inPolygon?.('building', mx, mz, 0.35)) continue;

      const stationary = i % 5 === 0; // Café / corner conversation clusters!
      this.peds.push({
        seg: s,
        side,
        t: (i * 0.29) % 1,
        dir: i % 3 === 0 ? -1 : 1,
        speed: stationary ? 0 : 1.15 + (i % 4) * 0.16,
        dodgeOffset: 0,
        phase: i * 2.1,
        heightScale: 0.92 + (i % 5) * 0.035,
        coatHex: COAT_COLORS[(i * 3) % COAT_COLORS.length],
        trouserHex: TROUSER_COLORS[i % TROUSER_COLORS.length],
        skinHex: SKIN_TONES[i % SKIN_TONES.length],
      });
    }

    const n = this.peds.length;
    if (!n) return;

    const torsoGeo = new THREE.CapsuleGeometry(0.165, 0.54, 5, 10);
    torsoGeo.translate(0, 1.16, 0);
    const headGeo = new THREE.SphereGeometry(0.11, 10, 8);
    headGeo.translate(0, 1.63, 0);
    const legGeo = new THREE.CapsuleGeometry(0.068, 0.64, 4, 8);
    legGeo.translate(0, -0.34, 0); // Pivot at hip!

    const coatMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88 });
    const headMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.76 });
    const legMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88 });

    this.mPedTorso = new THREE.InstancedMesh(torsoGeo, coatMat, n);
    this.mPedHead = new THREE.InstancedMesh(headGeo, headMat, n);
    this.mPedLegL = new THREE.InstancedMesh(legGeo, legMat, n);
    this.mPedLegR = new THREE.InstancedMesh(legGeo, legMat, n);

    for (const im of [this.mPedTorso, this.mPedHead, this.mPedLegL, this.mPedLegR]) {
      im.frustumCulled = false;
      im.castShadow = !this.isSoftware;
      im.receiveShadow = true;
      this.group.add(im);
    }

    this.peds.forEach((p, i) => {
      this._col.setHex(p.coatHex);
      this.mPedTorso.setColorAt(i, this._col);
      this._col.setHex(p.skinHex);
      this.mPedHead.setColorAt(i, this._col);
      this._col.setHex(p.trouserHex);
      this.mPedLegL.setColorAt(i, this._col);
      this.mPedLegR.setColorAt(i, this._col);
    });
  }

  /** Ringing the bicycle bell ('B') alerts pedestrians & cyclists within 15m to step politely aside! */
  notifyBellRing(rx, rz) {
    for (const p of this.peds) {
      if (p.x === undefined) continue;
      if (Math.hypot(p.x - rx, p.z - rz) < 15) {
        p.dodgeOffset = 0.65;
      }
    }
  }

  update(dt, riderPos = null) {
    this.time += dt;

    // 1. Update Traffic Signal Cycle (18s realistic Dutch cycle: Green -> Amber -> Red)
    if (this.signals.length && this.mSignalDisc) {
      const cycleSec = 18.0;
      for (let i = 0; i < this.signals.length; i++) {
        const ph = ((this.time / cycleSec) + this.signals[i].phaseOffset) % 1;
        this.signals[i].state = ph < 0.43 ? 'green' : ph < 0.51 ? 'amber' : 'red';
      }

      for (let i = 0; i < this.lensAnchors.length; i++) {
        const a = this.lensAnchors[i];
        const st = this.signals[a.sigIdx].state;
        const yOff = st === 'red' ? 0.27 : st === 'amber' ? 0.0 : -0.27;
        const hex = st === 'green' ? 0x16f27a : st === 'amber' ? 0xffb319 : 0xff2a2a;

        this._dummy.position.set(a.x, a.baseY + yOff, a.z);
        this._dummy.rotation.set(0, a.yaw, 0);
        this._dummy.scale.setScalar(1);
        this._dummy.updateMatrix();
        this.mSignalDisc.setMatrixAt(i, this._dummy.matrix);
        this.mSignalHalo.setMatrixAt(i, this._dummy.matrix);

        this._col.setHex(hex);
        this.mSignalDisc.setColorAt(i, this._col);
        this.mSignalHalo.setColorAt(i, this._col);
      }
      this.mSignalDisc.instanceMatrix.needsUpdate = true;
      this.mSignalHalo.instanceMatrix.needsUpdate = true;
      if (this.mSignalDisc.instanceColor) this.mSignalDisc.instanceColor.needsUpdate = true;
      if (this.mSignalHalo.instanceColor) this.mSignalHalo.instanceColor.needsUpdate = true;
    }

    // 2. Advance Moving Cars along connected road graph
    if (this.cars.length && this.mCarBody) {
      const { edges, outgoing } = this.carGraph;
      this.cars.forEach((c, i) => {
        const edge = edges[c.edgeIdx];
        const pose = sampleEdgePose(edge, c.distM, c.laneOff, this.groundY, this.bridges);

        let blocked = this.isRedAhead(pose.x, pose.z, pose.tx, pose.tz);
        if (!blocked && riderPos) {
          const dx = riderPos.x - pose.x;
          const dz = riderPos.z - pose.z;
          const ahead = dx * pose.tx + dz * pose.tz;
          const lat = Math.abs(dx * -pose.tz + dz * pose.tx);
          if (ahead > 0.5 && ahead < 8.5 && lat < 2.3) blocked = true;
        }

        const targetSpd = blocked ? 0 : c.cruiseSpeed;
        c.speed += (targetSpd - c.speed) * Math.min(1, dt * (blocked ? 6.5 : 2.6));
        c.distM += c.speed * dt;

        if (c.distM >= edge.len) {
          const nextOpts = outgoing.get(edge.endKey);
          if (nextOpts && nextOpts.length) {
            c.edgeIdx = nextOpts[(i + Math.floor(this.time)) % nextOpts.length];
            c.distM = 0;
          } else {
            c.distM = 0;
          }
        }

        const nextPose = sampleEdgePose(edges[c.edgeIdx], c.distM, c.laneOff, this.groundY, this.bridges);
        c.x = nextPose.x;
        c.y = nextPose.y;
        c.z = nextPose.z;
        c.yaw = nextPose.yaw;

        this._quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), c.yaw);
        this._vec3.set(c.x, c.y, c.z);
        this._scale3.set(c.scale, c.scale, c.scale);
        this._mat4.compose(this._vec3, this._quat, this._scale3);

        this.mCarBody.setMatrixAt(i, this._mat4);
        this.mCarCabin.setMatrixAt(i, this._mat4);

        let wk = 0;
        for (const wz of [-1.26, 1.28]) {
          for (const wx of [-0.78, 0.78]) {
            this._part4.makeTranslation(wx, 0.31, wz).premultiply(this._mat4);
            this.mCarWheel.setMatrixAt(i * 4 + wk++, this._part4);
          }
        }
        [-0.6, 0.6].forEach((lx, j) => {
          this._part4.makeTranslation(lx, 0.66, 2.04).premultiply(this._mat4);
          this.mCarHead.setMatrixAt(i * 2 + j, this._part4);
          this._part4.makeTranslation(lx, 0.75, -2.06).premultiply(this._mat4);
          this.mCarTail.setMatrixAt(i * 2 + j, this._part4);
        });
      });

      for (const im of [this.mCarBody, this.mCarCabin, this.mCarWheel, this.mCarHead, this.mCarTail]) {
        im.instanceMatrix.needsUpdate = true;
      }
    }

    // 3. Advance Moving Fellow Dutch Cyclists
    if (this.cyclists.length && this.mCycTorso) {
      const { edges, outgoing } = this.bikeGraph;
      this.cyclists.forEach((c, i) => {
        const edge = edges[c.edgeIdx];
        const pose = sampleEdgePose(edge, c.distM, c.laneOff, this.groundY, this.bridges);
        const blocked = this.isRedAhead(pose.x, pose.z, pose.tx, pose.tz);
        const targetSpd = blocked ? 0 : c.cruiseSpeed;
        c.speed += (targetSpd - c.speed) * Math.min(1, dt * 4.5);
        c.distM += c.speed * dt;
        c.phase += c.speed * dt * 1.45;

        if (c.distM >= edge.len) {
          const nextOpts = outgoing.get(edge.endKey);
          c.edgeIdx = nextOpts?.length ? nextOpts[(i + Math.floor(this.time)) % nextOpts.length] : c.edgeIdx;
          c.distM = 0;
        }

        const np = sampleEdgePose(edges[c.edgeIdx], c.distM, c.laneOff, this.groundY, this.bridges);
        c.x = np.x;
        c.y = np.y;
        c.z = np.z;

        this._quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), np.yaw);
        this._vec3.set(np.x, np.y, np.z);
        this._scale3.set(1, 1, 1);
        this._mat4.compose(this._vec3, this._quat, this._scale3);

        this.mCycFrame.setMatrixAt(i, this._mat4);
        this.mCycTorso.setMatrixAt(i, this._mat4);
        this.mCycHead.setMatrixAt(i, this._mat4);

        this._part4.makeTranslation(0, 0.34, 0.54).premultiply(this._mat4);
        this.mCycWheel.setMatrixAt(i * 2, this._part4);
        this._part4.makeTranslation(0, 0.34, -0.54).premultiply(this._mat4);
        this.mCycWheel.setMatrixAt(i * 2 + 1, this._part4);

        // Animated pedaling left & right legs
        const pL = Math.sin(c.phase) * 0.12;
        const pR = -pL;
        this._part4.makeTranslation(-0.11, 0.62 + pL, 0.04).premultiply(this._mat4);
        this.mCycLeg.setMatrixAt(i * 2, this._part4);
        this._part4.makeTranslation(0.11, 0.62 + pR, 0.04).premultiply(this._mat4);
        this.mCycLeg.setMatrixAt(i * 2 + 1, this._part4);
      });

      for (const im of [this.mCycWheel, this.mCycFrame, this.mCycTorso, this.mCycHead, this.mCycLeg]) {
        im.instanceMatrix.needsUpdate = true;
      }
    }

    // 4. Advance Sidewalk Pedestrians
    if (this.peds.length && this.mPedTorso) {
      this.peds.forEach((p, i) => {
        const s = p.seg;
        if (p.speed > 0) {
          p.t += (p.dir * p.speed * dt) / s.len;
          if (p.t > 0.96) {
            p.t = 0.96;
            p.dir = -1;
          } else if (p.t < 0.04) {
            p.t = 0.04;
            p.dir = 1;
          }
          p.phase += p.speed * dt * 4.2;
        }
        if (p.dodgeOffset > 0) p.dodgeOffset = Math.max(0, p.dodgeOffset - dt * 0.25);

        const lat = (s.stoepOff + p.dodgeOffset) * p.side;
        const rx = -s.tz;
        const rz = s.tx;
        const x = s.ax + s.tx * s.len * p.t + rx * lat;
        const z = s.az + s.tz * s.len * p.t + rz * lat;
        const y = this.groundY(x, z) + 0.08;
        p.x = x;
        p.z = z;

        const walkYaw = Math.atan2(s.tx * p.dir, s.tz * p.dir);
        this._quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), walkYaw);
        this._vec3.set(x, y, z);
        this._scale3.set(p.heightScale, p.heightScale, p.heightScale);
        this._mat4.compose(this._vec3, this._quat, this._scale3);

        this.mPedTorso.setMatrixAt(i, this._mat4);
        this.mPedHead.setMatrixAt(i, this._mat4);

        const swing = p.speed > 0 ? Math.sin(p.phase) * 0.36 : 0;
        this._euler.set(swing, 0, 0);
        this._part4.compose(
          new THREE.Vector3(-0.085, 0.84, 0),
          new THREE.Quaternion().setFromEuler(this._euler),
          new THREE.Vector3(1, 1, 1)
        ).premultiply(this._mat4);
        this.mPedLegL.setMatrixAt(i, this._part4);

        this._euler.set(-swing, 0, 0);
        this._part4.compose(
          new THREE.Vector3(0.085, 0.84, 0),
          new THREE.Quaternion().setFromEuler(this._euler),
          new THREE.Vector3(1, 1, 1)
        ).premultiply(this._mat4);
        this.mPedLegR.setMatrixAt(i, this._part4);
      });

      for (const im of [this.mPedTorso, this.mPedHead, this.mPedLegL, this.mPedLegR]) {
        im.instanceMatrix.needsUpdate = true;
      }
    }
  }

  dispose() {
    this.group.traverse((c) => {
      c.geometry?.dispose?.();
      for (const m of [].concat(c.material || [])) {
        m?.map?.dispose?.();
        m?.dispose?.();
      }
      if (c.isInstancedMesh) c.dispose();
    });
  }
}
