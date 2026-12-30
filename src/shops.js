// BikeNYC-grade street-level urban detail:
// 1. Ground-floor shopfronts with warm lit display windows, 3D sloped fabric awnings, and a single
//    2048x2048 sign-atlas texture rendering up to 256 real OSM Utrecht shop/café names in 1 draw call.
// 2. White zebra crosswalks, painted Dutch bicycle lane stencils, cast-iron manholes, and gutter autumn leaves.
// 3. Instanced parked upright Dutch city bicycles (stadsfietsen) along canal railings & bike racks.

import * as THREE from 'three';

const AWNING_PALETTE = [
  [0.11, 0.27, 0.19], // Forest green (classic café / bookstore)
  [0.39, 0.11, 0.14], // Deep burgundy wine
  [0.11, 0.19, 0.31], // Dutch royal navy
  [0.48, 0.20, 0.13], // Warm terracotta bakery
  [0.15, 0.17, 0.19], // Charcoal boutique
  [0.16, 0.31, 0.26], // Canal bottle green
];

function pushQuad(pos, norm, uv, col, a, b, c, d, n, uvRect, rgb) {
  const [u0, v0, u1, v1] = uvRect;
  const tris = [
    [a, [u0, v0]],
    [b, [u1, v0]],
    [c, [u1, v1]],
    [a, [u0, v0]],
    [c, [u1, v1]],
    [d, [u0, v1]],
  ];
  for (const [p, t] of tris) {
    pos.push(p[0], p[1], p[2]);
    norm.push(n[0], n[1], n[2]);
    uv.push(t[0], t[1]);
    col.push(rgb[0], rgb[1], rgb[2]);
  }
}

function buildShopSignAtlas(names) {
  const cols = 8;
  const rows = 32; // 256 crisp 128x32 sign slots on one lean 1024x1024 canvas (4x less VRAM than 2048x2048!)
  const cellW = 128;
  const cellH = 32;
  const canvas = document.createElement('canvas');
  canvas.width = cols * cellW;
  canvas.height = rows * cellH;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const slotForName = new Map();
  const unique = [];
  for (const raw of names) {
    const clean = String(raw || '').trim();
    if (!clean || slotForName.has(clean) || unique.length >= cols * rows) continue;
    slotForName.set(clean, unique.length);
    unique.push(clean);
  }

  unique.forEach((name, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x0 = col * cellW;
    const y0 = row * cellH;

    // Subtle dark fabric valance backing strip
    ctx.fillStyle = 'rgba(15, 19, 23, 0.32)';
    ctx.fillRect(x0 + 1, y0 + 3, cellW - 2, cellH - 6);

    // Crisp uppercase/title lettering like BikeNYC's "UMBITE" awning valence
    const label = name.length > 20 ? `${name.slice(0, 19)}…` : name.toUpperCase();
    ctx.fillStyle = '#f5f2e9';
    ctx.font = '700 13px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x0 + cellW * 0.5, y0 + cellH * 0.53, cellW - 10);
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;

  const getUvRect = (name) => {
    const idx = slotForName.get(String(name || '').trim()) ?? 0;
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const u0 = (col * cellW + 2) / canvas.width;
    const u1 = ((col + 1) * cellW - 2) / canvas.width;
    // Canvas Y=0 is top; WebGL texture V=1 is top
    const v1 = 1 - (row * cellH + 3) / canvas.height;
    const v0 = 1 - ((row + 1) * cellH - 3) / canvas.height;
    return [u0, v0, u1, v1];
  };

  return { tex, getUvRect };
}

/**
 * Snaps real OSM shops & cafés onto their nearest street-facing ground-floor building walls,
 * generating 3D sloped awnings, printed shop-name valances, mullioned display windows, and warm lit interiors.
 */
export function buildShopfronts({ shops, wallGrid, wallCell = 12, occ, project, groundY, uNight }) {
  const group = new THREE.Group();
  if (!shops?.length || !wallGrid?.size) return group;

  const takenSlots = new Set();
  const placed = [];

  for (const sh of shops) {
    if (!sh.name || placed.length >= 460) continue;
    const [sx, sz] = project([sh.lat, sh.lon]);
    const gx = Math.floor(sx / wallCell);
    const gz = Math.floor(sz / wallCell);

    let best = null;
    let bestScore = 16.5;

    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const segs = wallGrid.get(`${gx + dx}:${gz + dz}`);
        if (!segs) continue;
        for (let i = 0; i < segs.length; i++) {
          const s = segs[i];
          if (s.owner?.dead) continue;
          const ex = s.bx - s.ax;
          const ez = s.bz - s.az;
          const len = Math.hypot(ex, ez);
          if (len < 3.1) continue;

          // Outward normal of CCW building footprint wall in world XZ
          const nx = -ez / len;
          const nz = ex / len;

          const t = Math.max(0.18, Math.min(0.82, ((sx - s.ax) * ex + (sz - s.az) * ez) / (len * len)));
          const wx = s.ax + ex * t;
          const wz = s.az + ez * t;
          const d = Math.hypot(sx - wx, sz - wz);
          if (d >= bestScore) continue;

          // Reject shared party walls: space 1.6m outside the wall must be open street/sidewalk, not inside a neighbor building!
          const frontX = wx + nx * 1.6;
          const frontZ = wz + nz * 1.6;
          if (occ.inPolygon('building', frontX, frontZ, 0.2) || occ.inPolygon('water', frontX, frontZ, 0.3)) continue;

          // Prefer walls directly bordering a paved street
          const nearRoad = occ.nearSegment('road', frontX + nx * 1.5, frontZ + nz * 1.5, 4.5);
          const score = d - (nearRoad ? 3.5 : 0);
          if (score < bestScore) {
            bestScore = score;
            best = { s, len, tx: ex / len, tz: ez / len, nx, nz, wx, wz, alongM: t * len };
          }
        }
      }
    }

    if (!best) continue;
    const slotKey = `${Math.round(best.wx / 4.2)}:${Math.round(best.wz / 4.2)}`;
    if (takenSlots.has(slotKey)) continue;
    takenSlots.add(slotKey);

    const maxHalfW = Math.min(2.45, best.alongM - 0.25, best.len - best.alongM - 0.25);
    if (maxHalfW < 1.25) continue;

    placed.push({
      ...sh,
      ...best,
      halfW: maxHalfW,
      y0: groundY(best.wx, best.wz),
    });
  }

  if (!placed.length) return group;

  const { tex: signAtlasTex, getUvRect } = buildShopSignAtlas(placed.map((p) => p.name));

  // Geometry buffers:
  // 1) Solid awning canopy + storefront wooden/metal frames + warm display windows
  const awPos = [], awNorm = [], awUv = [], awCol = [];
  // 2) Text-mapped front awning valances (1 single draw call using signAtlasTex!)
  const sgPos = [], sgNorm = [], sgUv = [], sgCol = [];
  // 3) Warm lit shop display glass windows (glow warmly at golden hour & dusk!)
  const glPos = [], glNorm = [], glUv = [], glCol = [];

  placed.forEach((p, idx) => {
    const hash = Math.abs(Math.sin(p.wx * 12.7 + p.wz * 31.3 + idx));
    const awColor = AWNING_PALETTE[Math.floor(hash * AWNING_PALETTE.length) % AWNING_PALETTE.length];
    const frameColor = hash > 0.5 ? [0.13, 0.16, 0.15] : [0.22, 0.15, 0.11];
    const warmInterior =
      /cafe|bakery|restaurant|bar|pub/.test(p.kind)
        ? [0.95, 0.72, 0.42]
        : [0.86, 0.84, 0.76];

    const P = (along, up, out) => [
      p.wx + p.tx * along + p.nx * out,
      p.y0 + up,
      p.wz + p.tz * along + p.nz * out,
    ];

    const hw = p.halfW;
    const outWall = 0.055;
    const awOut = 0.88;
    const awTopY = 3.16;
    const awFrontY = 2.62;
    const valBotY = 2.37;

    // Sloped top fabric canopy
    const slopeLen = Math.hypot(awOut - outWall, awTopY - awFrontY);
    const snY = (awOut - outWall) / slopeLen;
    const snOut = (awTopY - awFrontY) / slopeLen;
    const slopeNorm = [p.nx * snOut, snY, p.nz * snOut];

    pushQuad(
      awPos, awNorm, awUv, awCol,
      P(-hw, awFrontY, awOut),
      P(hw, awFrontY, awOut),
      P(hw, awTopY, outWall),
      P(-hw, awTopY, outWall),
      slopeNorm,
      [0, 0, hw * 2, 1],
      awColor
    );

    // Triangular left & right fabric side cheeks
    const sideLNorm = [-p.tx, 0, -p.tz];
    const sideRNorm = [p.tx, 0, p.tz];
    pushQuad(
      awPos, awNorm, awUv, awCol,
      P(-hw, awFrontY, outWall),
      P(-hw, awFrontY, awOut),
      P(-hw, awTopY, outWall),
      P(-hw, awTopY, outWall),
      sideLNorm,
      [0, 0, 1, 1],
      awColor.map((c) => c * 0.88)
    );
    pushQuad(
      awPos, awNorm, awUv, awCol,
      P(hw, awFrontY, awOut),
      P(hw, awFrontY, outWall),
      P(hw, awTopY, outWall),
      P(hw, awTopY, outWall),
      sideRNorm,
      [0, 0, 1, 1],
      awColor.map((c) => c * 0.88)
    );

    // Front vertical valance carrying the shop's real printed name!
    const frontNorm = [p.nx, 0, p.nz];
    // Backing fabric of valance
    pushQuad(
      awPos, awNorm, awUv, awCol,
      P(-hw, valBotY, awOut),
      P(hw, valBotY, awOut),
      P(hw, awFrontY, awOut),
      P(-hw, awFrontY, awOut),
      frontNorm,
      [0, 0, 1, 0.25],
      awColor.map((c) => c * 0.92)
    );
    // Crisp centered shop-name lettering overlay on the valance (capped width so letters stay sharp & proportional)
    const signHalfW = Math.min(hw * 0.92, 1.55);
    pushQuad(
      sgPos, sgNorm, sgUv, sgCol,
      P(-signHalfW, valBotY + 0.01, awOut + 0.008),
      P(signHalfW, valBotY + 0.01, awOut + 0.008),
      P(signHalfW, awFrontY - 0.01, awOut + 0.008),
      P(-signHalfW, awFrontY - 0.01, awOut + 0.008),
      frontNorm,
      getUvRect(p.name),
      [1, 1, 1]
    );

    // Ground-floor dark timber/metal storefront surround + kickplate (0.04m .. 2.55m)
    pushQuad(
      awPos, awNorm, awUv, awCol,
      P(-hw, 0.02, outWall),
      P(hw, 0.02, outWall),
      P(hw, 2.58, outWall),
      P(-hw, 2.58, outWall),
      frontNorm,
      [0, 0, 1, 1],
      frameColor
    );

    // Two or three large warm-lit display window panes divided by crisp vertical mullions
    const bays = hw > 1.85 ? 3 : 2;
    const innerW = (hw - 0.14) * 2;
    const bayW = innerW / bays;
    for (let b = 0; b < bays; b++) {
      const xA = -hw + 0.14 + b * bayW + 0.05;
      const xB = xA + bayW - 0.10;
      const isDoor = b === (bays === 3 ? 1 : 0);
      const yBot = isDoor ? 0.08 : 0.46;
      pushQuad(
        glPos, glNorm, glUv, glCol,
        P(xA, yBot, outWall + 0.014),
        P(xB, yBot, outWall + 0.014),
        P(xB, 2.38, outWall + 0.014),
        P(xA, 2.38, outWall + 0.014),
        frontNorm,
        [0, 0, 1, 1],
        isDoor ? warmInterior.map((v) => v * 0.68) : warmInterior
      );
    }
  });

  const makeMesh = (pos, norm, uv, col, mat) => {
    if (!pos.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const m = new THREE.Mesh(g, mat);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  };

  // Subtle woven canvas stripe detail on awnings
  const awningMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.86,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  awningMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vAwUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAwUv = uv;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vAwUv;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         if (vAwUv.x > 1.2) {
           float stripe = sin(vAwUv.x * 26.0) * 0.5 + 0.5;
           diffuseColor.rgb *= 0.93 + 0.12 * smoothstep(0.35, 0.65, stripe);
         }`
      );
  };

  const signMat = new THREE.MeshStandardMaterial({
    map: signAtlasTex,
    transparent: true,
    alphaTest: 0.08,
    roughness: 0.75,
    depthWrite: false,
  });

  const displayGlassMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.11,
    metalness: 0.08,
    envMapIntensity: 1.35,
  });
  displayGlassMat.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = uNight || { value: 0 };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGlUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlUv = uv;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nvarying vec2 vGlUv;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         // Interior shelves & warm ceiling spotlight gradient inside display window
         float shelf = smoothstep(0.03, 0.0, abs(fract(vGlUv.y * 3.0) - 0.5));
         float warmGlow = (0.36 + 0.78 * uNight) * (0.65 + 0.35 * vGlUv.y);
         vec3 interior = diffuseColor.rgb * warmGlow * (1.0 - shelf * 0.28);
         diffuseColor.rgb = mix(vec3(0.11, 0.14, 0.17), interior, 0.62 + 0.32 * uNight);`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
         totalEmissiveRadiance += vColor.rgb * (0.18 + 0.95 * uNight) * (0.6 + 0.4 * vGlUv.y);`
      );
  };

  const mAw = makeMesh(awPos, awNorm, awUv, awCol, awningMat);
  const mSg = makeMesh(sgPos, sgNorm, sgUv, sgCol, signMat);
  const mGl = makeMesh(glPos, glNorm, glUv, glCol, displayGlassMat);
  if (mAw) group.add(mAw);
  if (mGl) group.add(mGl);
  if (mSg) {
    mSg.renderOrder = 3;
    group.add(mSg);
  }
  return group;
}

function createBikeStencilTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 512;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 256, 512);

  ctx.strokeStyle = 'rgba(244, 244, 240, 0.86)';
  ctx.fillStyle = 'rgba(244, 244, 240, 0.86)';
  ctx.lineWidth = 13;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Directional forward arrow at top of stencil
  ctx.beginPath();
  ctx.moveTo(128, 138);
  ctx.lineTo(128, 44);
  ctx.moveTo(86, 84);
  ctx.lineTo(128, 40);
  ctx.lineTo(170, 84);
  ctx.stroke();

  // Crisp Dutch road-paint bicycle icon (rotated upright along lane travel direction)
  // Rear wheel (bottom) & front wheel (top-ish) — drawn sideways or upright? Real Dutch fietspad stencils face forward along the lane!
  // Let's draw a classic recognizable bicycle silhouette viewed from the side, rotated 90 deg so wheels align along travel or across:
  // Actually in NL & NYC (see /tmp/bikenyc_share.jpg left lane!), the bike icon sits upright facing across/along with arrow ahead!
  const wy = 345;
  // Left & right wheels
  ctx.beginPath();
  ctx.arc(74, wy, 38, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(184, wy, 38, 0, Math.PI * 2);
  ctx.stroke();

  // Diamond frame + fork + handlebars
  ctx.beginPath();
  ctx.moveTo(74, wy);
  ctx.lineTo(120, wy);
  ctx.lineTo(154, wy - 56);
  ctx.lineTo(100, wy - 56);
  ctx.closePath();
  ctx.stroke();

  // Seatpost + saddle
  ctx.beginPath();
  ctx.moveTo(120, wy);
  ctx.lineTo(96, wy - 74);
  ctx.moveTo(82, wy - 74);
  ctx.lineTo(110, wy - 74);
  ctx.stroke();

  // Fork + handlebar stem
  ctx.beginPath();
  ctx.moveTo(184, wy);
  ctx.lineTo(150, wy - 78);
  ctx.lineTo(166, wy - 78);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Builds realistic street-level road markings & urban micro-details:
 * - White thermoplastic zebra crosswalks at crossings & traffic signals
 * - Painted white bicycle + arrow stencils along cycleways & bike-lane streets
 * - Cast-iron manhole covers & scattered golden-amber autumn leaves along gutters
 */
export function buildStreetMarkings({ recon, project, groundY, bridges, occ, isSoftware = false }) {
  const group = new THREE.Group();
  const roads = recon?.roads || [];
  if (!roads.length) return group;

  // Build quick road segment lookup so crosswalks align perpendicular to the carriageway
  const roadSegs = [];
  for (const r of roads) {
    if (!r.isPaved || !r.coords || r.coords.length < 2) continue;
    const pts = r.coords.map(project);
    for (let i = 0; i < pts.length - 1; i++) {
      const len = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
      if (len < 2) continue;
      roadSegs.push({
        ax: pts[i][0],
        az: pts[i][1],
        bx: pts[i + 1][0],
        bz: pts[i + 1][1],
        tx: (pts[i + 1][0] - pts[i][0]) / len,
        tz: (pts[i + 1][1] - pts[i][1]) / len,
        len,
        widthM: r.widthM || 6,
        isCycle: r.subcls === 'cycleway' || Boolean(r.hasBikeLane),
        isMain: ['primary', 'secondary', 'tertiary'].includes(r.cls),
        bridge: r.bridge || null,
      });
    }
  }

  // 1. White Zebra Crosswalks at crossings & traffic signals
  const crossCandidates = [...(recon.crossings || []), ...(recon.signals || [])];
  const zebraPos = [];
  const zebraNorm = [];
  const usedCross = new Set();

  for (const c of crossCandidates) {
    if (zebraPos.length > 18000) break;
    const [cx, cz] = project([c.lat, c.lon]);
    const ck = `${Math.floor(cx / 11)}:${Math.floor(cz / 11)}`;
    if (usedCross.has(ck)) continue;

    let bestSeg = null;
    let bestD = 9.5;
    for (let i = 0; i < roadSegs.length; i++) {
      const s = roadSegs[i];
      if (s.widthM < 4.5) continue;
      const dx = cx - s.ax;
      const dz = cz - s.az;
      const t = Math.max(0, Math.min(s.len, dx * s.tx + dz * s.tz));
      const d = Math.hypot(cx - (s.ax + s.tx * t), cz - (s.az + s.tz * t));
      if (d < bestD) {
        bestD = d;
        bestSeg = { ...s, px: s.ax + s.tx * t, pz: s.az + s.tz * t };
      }
    }
    if (!bestSeg) continue;
    usedCross.add(ck);

    const { px, pz, tx, tz, widthM } = bestSeg;
    if (bridges?.heightAt?.(px, pz, tx, tz) != null) continue;
    const nx = -tz;
    const nz = tx;
    const y = groundY(px, pz) + 0.105;
    const halfSpan = Math.min(5.2, widthM * 0.46);
    const stripeLen = 1.35; // half-length -> 2.7m zebra bars
    for (let lat = -halfSpan + 0.35; lat <= halfSpan - 0.35; lat += 0.82) {
      const hw = 0.21;
      const P = (al, la) => [px + tx * al + nx * la, y, pz + tz * al + nz * la];
      const a = P(-stripeLen, lat - hw);
      const b = P(stripeLen, lat - hw);
      const cPt = P(stripeLen, lat + hw);
      const dPt = P(-stripeLen, lat + hw);
      for (const v of [a, b, cPt, a, cPt, dPt]) {
        zebraPos.push(v[0], v[1], v[2]);
        zebraNorm.push(0, 1, 0);
      }
    }
  }

  if (zebraPos.length) {
    const zg = new THREE.BufferGeometry();
    zg.setAttribute('position', new THREE.Float32BufferAttribute(zebraPos, 3));
    zg.setAttribute('normal', new THREE.Float32BufferAttribute(zebraNorm, 3));
    const zm = new THREE.Mesh(
      zg,
      new THREE.MeshStandardMaterial({
        color: 0xe3e5e2,
        roughness: 0.78,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      })
    );
    zm.receiveShadow = true;
    zm.renderOrder = 2;
    group.add(zm);
  }

  // 2. White Painted Dutch Bicycle Stencils on Fietspaden & Bike Lanes
  const stPos = [];
  const stNorm = [];
  const stUv = [];
  let accum = 0;

  for (const s of roadSegs) {
    if (!s.isCycle || s.bridge || stPos.length > 14000) continue;
    accum += s.len;
    if (accum < 34 || s.len < 8) continue;
    accum = 0;

    const midX = (s.ax + s.bx) * 0.5;
    const midZ = (s.az + s.bz) * 0.5;
    if (bridges?.heightAt?.(midX, midZ, s.tx, s.tz) != null) continue;
    const nx = -s.tz;
    const nz = s.tx;
    // On wide streets with bike lanes, place stencil in the right-hand bike lane; on dedicated cycleways, center it
    const laneOff = s.widthM > 4.5 ? s.widthM * 0.33 : 0;
    const cx = midX + nx * laneOff;
    const cz = midZ + nz * laneOff;
    const y = groundY(cx, cz) + 0.104;

    const hw = 0.46;
    const hl = 0.92;
    const P = (al, la) => [cx + s.tx * al + nx * la, y, cz + s.tz * al + nz * la];
    const a = P(-hl, -hw);
    const b = P(-hl, hw);
    const c = P(hl, hw);
    const d = P(hl, -hw);
    const tris = [
      [a, [0, 0]],
      [b, [1, 0]],
      [c, [1, 1]],
      [a, [0, 0]],
      [c, [1, 1]],
      [d, [0, 1]],
    ];
    for (const [v, t] of tris) {
      stPos.push(v[0], v[1], v[2]);
      stNorm.push(0, 1, 0);
      stUv.push(t[0], t[1]);
    }
  }

  if (stPos.length) {
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.Float32BufferAttribute(stPos, 3));
    sg.setAttribute('normal', new THREE.Float32BufferAttribute(stNorm, 3));
    sg.setAttribute('uv', new THREE.Float32BufferAttribute(stUv, 2));
    const sm = new THREE.Mesh(
      sg,
      new THREE.MeshStandardMaterial({
        map: createBikeStencilTexture(),
        transparent: true,
        depthWrite: false,
        roughness: 0.78,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -5,
      })
    );
    sm.receiveShadow = true;
    sm.renderOrder = 2;
    group.add(sm);
  }

  // 3. Cast-Iron Manhole Covers & Scattered Golden Autumn Gutter Leaves
  if (!isSoftware) {
    const manholes = [];
    const leaves = [];
    let mhAcc = 0;
    for (const s of roadSegs) {
      if (s.bridge) continue;
      mhAcc += s.len;
      if (s.isMain && mhAcc > 42 && manholes.length < 280) {
        mhAcc = 0;
        const t = 0.5;
        const mx = s.ax + s.tx * s.len * t - s.tz * 0.6;
        const mz = s.az + s.tz * s.len * t + s.tx * 0.6;
        manholes.push({ x: mx, y: groundY(mx, mz) + 0.098, z: mz });
      }
      if (leaves.length < 900 && s.widthM >= 4.2 && Math.sin(s.ax * 3.1 + s.az * 1.7) > 0.25) {
        const side = Math.sin(s.ax * 7.3) > 0 ? 1 : -1;
        const gutter = s.widthM * 0.46 * side;
        for (let k = 0; k < 3; k++) {
          const al = (0.2 + k * 0.28) * s.len;
          const jitter = Math.sin(al * 13.7 + k) * 0.28;
          const lx = s.ax + s.tx * al - s.tz * (gutter + jitter);
          const lz = s.az + s.tz * al + s.tx * (gutter + jitter);
          if (occ?.inPolygon?.('water', lx, lz, 0.5)) continue;
          leaves.push({ x: lx, y: groundY(lx, lz) + 0.092, z: lz, rot: al * 2.3 + k });
        }
      }
    }

    const dummy = new THREE.Object3D();
    if (manholes.length) {
      const mhGeo = new THREE.CircleGeometry(0.34, 14).rotateX(-Math.PI / 2);
      const mhMat = new THREE.MeshStandardMaterial({
        color: 0x323538,
        roughness: 0.62,
        metalness: 0.55,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      });
      const mhMesh = new THREE.InstancedMesh(mhGeo, mhMat, manholes.length);
      manholes.forEach((m, i) => {
        dummy.position.set(m.x, m.y, m.z);
        dummy.rotation.set(0, i * 0.7, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        mhMesh.setMatrixAt(i, dummy.matrix);
      });
      mhMesh.receiveShadow = true;
      group.add(mhMesh);
    }

    if (leaves.length) {
      const lfGeo = new THREE.CircleGeometry(0.085, 5).rotateX(-Math.PI / 2);
      const lfMat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.85,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      });
      const lfMesh = new THREE.InstancedMesh(lfGeo, lfMat, leaves.length);
      const col = new THREE.Color();
      const leafTones = [0xb97a28, 0x9c5221, 0xc89632, 0x7d4922];
      leaves.forEach((l, i) => {
        dummy.position.set(l.x, l.y, l.z);
        dummy.rotation.set(0, l.rot, 0);
        dummy.scale.setScalar(0.75 + (i % 4) * 0.22);
        dummy.updateMatrix();
        lfMesh.setMatrixAt(i, dummy.matrix);
        col.setHex(leafTones[i % leafTones.length]);
        lfMesh.setColorAt(i, col);
      });
      lfMesh.receiveShadow = true;
      group.add(lfMesh);
    }
  }

  return group;
}

/**
 * Instanced Parked Upright Dutch City Bicycles (Omafietsen) locked along canal railings & bike parking racks!
 * Essential for authentic Utrecht street & Oudegracht atmosphere.
 */
export function buildParkedDutchBikes({ bikeParkings = [], canalBikeSpots = [], project, groundY, occ, maxBikes = 420 }) {
  const group = new THREE.Group();
  const spots = [...canalBikeSpots];

  for (const bp of bikeParkings) {
    if (spots.length >= maxBikes) break;
    const [bx, bz] = project([bp.lat, bp.lon]);
    const count = Math.min(7, Math.max(2, Math.round((bp.cap || 6) * 0.4)));
    const baseYaw = (Math.sin(bx * 2.1 + bz * 1.3) * Math.PI);
    const tx = Math.cos(baseYaw);
    const tz = Math.sin(baseYaw);
    for (let k = 0; k < count && spots.length < maxBikes; k++) {
      const off = (k - (count - 1) * 0.5) * 0.62;
      const x = bx + tx * off;
      const z = bz + tz * off;
      if (occ?.inPolygon?.('building', x, z, 0.4) || occ?.inPolygon?.('water', x, z, 0.4)) continue;
      spots.push({ x, y: groundY(x, z) + 0.08, z, rotY: baseYaw + Math.PI * 0.5 + (k % 2 ? 0.12 : -0.08) });
    }
  }

  if (!spots.length) return group;

  const wheelGeo = new THREE.TorusGeometry(0.33, 0.022, 7, 18);
  const frameShapes = [];
  // Merge diamond/step-through frame tubes into one compact geometry per bike
  const addTube = (ax, ay, bx, by, r = 0.016) => {
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    const g = new THREE.CylinderGeometry(r, r, len, 6);
    g.rotateZ(-Math.atan2(dx, dy));
    g.translate((ax + bx) * 0.5, (ay + by) * 0.5, 0);
    frameShapes.push(g);
  };
  // Rear triangle + step-through omafiets down-tube + fork + swept handlebar + rear rack
  addTube(-0.54, 0.34, -0.05, 0.34);
  addTube(-0.54, 0.34, -0.14, 0.78);
  addTube(-0.05, 0.34, -0.16, 0.84);
  addTube(-0.05, 0.34, 0.41, 0.82, 0.019);
  addTube(-0.14, 0.68, 0.41, 0.82, 0.016);
  addTube(0.54, 0.34, 0.39, 0.98, 0.018);
  // Rear luggage rack
  addTube(-0.62, 0.72, -0.20, 0.72, 0.013);

  // Merge frame tubes manually into one BufferGeometry
  let totalVerts = 0;
  for (const fg of frameShapes) totalVerts += fg.attributes.position.count;
  const fPos = new Float32Array(totalVerts * 3);
  const fNorm = new Float32Array(totalVerts * 3);
  const fIdx = [];
  let vOff = 0;
  for (const fg of frameShapes) {
    fPos.set(fg.attributes.position.array, vOff * 3);
    fNorm.set(fg.attributes.normal.array, vOff * 3);
    const ix = fg.getIndex();
    if (ix) {
      for (let i = 0; i < ix.count; i++) fIdx.push(ix.getX(i) + vOff);
    }
    vOff += fg.attributes.position.count;
    fg.dispose();
  }
  const frameGeo = new THREE.BufferGeometry();
  frameGeo.setAttribute('position', new THREE.BufferAttribute(fPos, 3));
  frameGeo.setAttribute('normal', new THREE.BufferAttribute(fNorm, 3));
  frameGeo.setIndex(fIdx);

  const saddleGeo = new THREE.BoxGeometry(0.22, 0.055, 0.14);
  saddleGeo.translate(-0.17, 0.88, 0);

  const tyreMat = new THREE.MeshStandardMaterial({ color: 0x1a1c1e, roughness: 0.85 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.38, metalness: 0.55 });
  const saddleMat = new THREE.MeshStandardMaterial({ color: 0x2c2119, roughness: 0.8 });

  const n = spots.length;
  const mWheels = new THREE.InstancedMesh(wheelGeo, tyreMat, n * 2);
  const mFrames = new THREE.InstancedMesh(frameGeo, frameMat, n);
  const mSaddles = new THREE.InstancedMesh(saddleGeo, saddleMat, n);

  for (const im of [mWheels, mFrames, mSaddles]) {
    im.castShadow = true;
    im.receiveShadow = true;
    group.add(im);
  }

  const bikeColors = [0x14181d, 0x1e3529, 0x1a283d, 0x4d1b1e, 0x2f343a, 0x6b7278];
  const base = new THREE.Matrix4();
  const part = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const eul = new THREE.Euler();
  const col = new THREE.Color();

  spots.forEach((s, i) => {
    eul.set((i % 2 ? 0.06 : -0.05), s.rotY, 0);
    q.setFromEuler(eul);
    base.compose(new THREE.Vector3(s.x, s.y, s.z), q, new THREE.Vector3(1, 1, 1));

    mFrames.setMatrixAt(i, base);
    mSaddles.setMatrixAt(i, base);
    col.setHex(bikeColors[i % bikeColors.length]);
    mFrames.setColorAt(i, col);

    part.makeTranslation(-0.54, 0.34, 0).premultiply(base);
    mWheels.setMatrixAt(i * 2, part);
    part.makeTranslation(0.54, 0.34, 0).premultiply(base);
    mWheels.setMatrixAt(i * 2 + 1, part);
  });

  return group;
}
