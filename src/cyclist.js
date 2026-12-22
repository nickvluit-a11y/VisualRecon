import * as THREE from 'three';

function createBikeContactShadowTexture() {
  const w = 128;
  const h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  // Soft elliptical ambient contact occlusion directly under tires & rider center of mass
  const drawBlob = (cx, cy, rx, ry, alpha) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, `rgba(10, 14, 18, ${alpha})`);
    g.addColorStop(0.55, `rgba(10, 14, 18, ${alpha * 0.45})`);
    g.addColorStop(1, 'rgba(10, 14, 18, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  drawBlob(64, 128, 38, 108, 0.42); // soft rider + frame shadow
  drawBlob(64, 56, 16, 44, 0.55); // front tire contact patch
  drawBlob(64, 198, 16, 44, 0.55); // rear tire contact patch

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * High-Detail Sculpted Gravel Cyclist & Carbon Gravel Bike Rig
 * Includes deep-section rims, disc rotors, cassette, water bottles, saddle pack,
 * contoured jersey w/ rear pockets, vented aero helmet, socks/shoes, and grounded contact shadow.
 */
export function createGravelCyclist() {
  const root = new THREE.Group();

  // Always-present soft ground contact shadow right under both wheels!
  const shadowPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.95, 1.95),
    new THREE.MeshBasicMaterial({
      map: createBikeContactShadowTexture(),
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    })
  );
  shadowPlane.rotation.x = -Math.PI / 2;
  shadowPlane.position.set(0, 0.015, 0.01);
  root.add(shadowPlane);

  const leanGroup = new THREE.Group();
  root.add(leanGroup);

  const tireMat = new THREE.MeshStandardMaterial({ color: 0x1a1d20, roughness: 0.86 });
  const tanwallMat = new THREE.MeshStandardMaterial({ color: 0xa87c4f, roughness: 0.72 });
  const carbonRimMat = new THREE.MeshStandardMaterial({
    color: 0x202428,
    roughness: 0.34,
    metalness: 0.35,
  });
  const alloyMat = new THREE.MeshStandardMaterial({
    color: 0x282d33,
    roughness: 0.36,
    metalness: 0.65,
  });
  const steelMat = new THREE.MeshStandardMaterial({
    color: 0xb8c0c8,
    roughness: 0.25,
    metalness: 0.88,
  });
  const frameMat = new THREE.MeshStandardMaterial({
    color: 0x2f4a3c, // metallic forest-emerald carbon frame
    roughness: 0.26,
    metalness: 0.35,
  });
  const jerseyMat = new THREE.MeshStandardMaterial({
    color: 0xb85d28, // muted burnt-terracotta wool cycling jersey
    roughness: 0.78,
  });
  const pocketMat = new THREE.MeshStandardMaterial({
    color: 0x9c4c1e,
    roughness: 0.82,
  });
  const bibMat = new THREE.MeshStandardMaterial({ color: 0x181c22, roughness: 0.74 });
  const sockMat = new THREE.MeshStandardMaterial({ color: 0xedeff2, roughness: 0.8 });
  const shoeMat = new THREE.MeshStandardMaterial({ color: 0x23272c, roughness: 0.45 });
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xcf9b78, roughness: 0.66 });
  const helmetMat = new THREE.MeshStandardMaterial({
    color: 0xe6e9ec,
    roughness: 0.28,
    metalness: 0.08,
  });
  const rearLightMat = new THREE.MeshBasicMaterial({ color: 0xff2a1a });

  const wheelRadius = 0.342;
  const rearZ = -0.525;
  const frontZ = 0.545;

  function makeWheel(isRear) {
    const wg = new THREE.Group();

    // Knobby 42mm gravel tire
    const tire = new THREE.Mesh(new THREE.TorusGeometry(wheelRadius, 0.024, 14, 36), tireMat);
    tire.rotation.y = Math.PI / 2;
    tire.castShadow = true;
    wg.add(tire);

    // Tan sidewall
    const sidewall = new THREE.Mesh(new THREE.TorusGeometry(wheelRadius - 0.013, 0.013, 10, 36), tanwallMat);
    sidewall.rotation.y = Math.PI / 2;
    wg.add(sidewall);

    // 38mm deep-section carbon gravel rim
    const rim = new THREE.Mesh(new THREE.TorusGeometry(wheelRadius - 0.032, 0.013, 10, 36), carbonRimMat);
    rim.rotation.y = Math.PI / 2;
    wg.add(rim);

    // Fine stainless spokes (12 crossed lines = 24 spokes)
    const spokeGeo = new THREE.CylinderGeometry(0.0022, 0.0022, (wheelRadius - 0.035) * 1.96, 4);
    for (let s = 0; s < 12; s++) {
      const sp = new THREE.Mesh(spokeGeo, steelMat);
      sp.rotation.x = (s * Math.PI) / 12;
      sp.position.x = (s % 2 === 0 ? 1 : -1) * 0.012;
      wg.add(sp);
    }

    // Hub + 160mm Stainless Disc Brake Rotor (left side)
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.095, 10), alloyMat);
    hub.rotation.z = Math.PI / 2;
    wg.add(hub);

    const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.003, 18), steelMat);
    rotor.rotation.z = Math.PI / 2;
    rotor.position.x = -0.036;
    wg.add(rotor);

    if (isRear) {
      // 12-speed wide-range gravel cassette (right side)
      const cassette = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.072, 0.022, 16), steelMat);
      cassette.rotation.z = Math.PI / 2;
      cassette.position.x = 0.036;
      wg.add(cassette);
    }

    return wg;
  }

  const rearWheel = makeWheel(true);
  rearWheel.position.set(0, wheelRadius, rearZ);
  leanGroup.add(rearWheel);

  const frontWheel = makeWheel(false);
  frontWheel.position.set(0, wheelRadius, frontZ);
  leanGroup.add(frontWheel);

  function makeTube(p1, p2, rTop, rBot, mat) {
    const v1 = new THREE.Vector3(...p1);
    const v2 = new THREE.Vector3(...p2);
    const dir = new THREE.Vector3().subVectors(v2, v1);
    const len = dir.length();
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, len, 10), mat);
    mesh.position.copy(v1).add(v2).multiplyScalar(0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    mesh.castShadow = true;
    return mesh;
  }

  const bb = [0, 0.285, -0.065];
  const seatCluster = [0, 0.77, -0.235];
  const headTop = [0, 0.84, 0.365];
  const headBot = [0, 0.69, 0.415];

  // Hydroformed carbon frame tubes
  leanGroup.add(makeTube(bb, seatCluster, 0.017, 0.021, frameMat));
  leanGroup.add(makeTube(bb, headBot, 0.023, 0.026, frameMat));
  leanGroup.add(makeTube(seatCluster, headTop, 0.017, 0.021, frameMat));
  leanGroup.add(makeTube(headBot, headTop, 0.022, 0.023, frameMat));

  // Dropped gravel chainstays & slim seatstays
  for (const s of [-1, 1]) {
    leanGroup.add(makeTube([s * 0.042, wheelRadius, rearZ], [s * 0.026, 0.275, -0.065], 0.011, 0.013, frameMat));
    leanGroup.add(makeTube([s * 0.042, wheelRadius, rearZ], [s * 0.014, 0.71, -0.215], 0.0085, 0.0095, frameMat));
    leanGroup.add(makeTube([s * 0.042, wheelRadius, frontZ], [s * 0.018, 0.69, 0.415], 0.016, 0.011, frameMat));
  }

  // 1x Chainring + Bidon water bottle inside main triangle
  const chainring = new THREE.Mesh(new THREE.CylinderGeometry(0.082, 0.082, 0.006, 20), alloyMat);
  chainring.rotation.z = Math.PI / 2;
  chainring.position.set(0.046, 0.285, -0.065);
  leanGroup.add(chainring);

  const bottle = makeTube([0, 0.39, 0.03], [0, 0.54, 0.17], 0.034, 0.034, carbonRimMat);
  leanGroup.add(bottle);

  // Carbon seatpost, sculpted saddle, compact saddlebag & glowing red rear safety LED
  leanGroup.add(makeTube(seatCluster, [0, 0.94, -0.288], 0.0135, 0.0135, carbonRimMat));
  const saddle = new THREE.Mesh(new THREE.CapsuleGeometry(0.022, 0.19, 6, 10), bibMat);
  saddle.rotation.x = Math.PI / 2;
  saddle.scale.set(2.4, 1.0, 0.72);
  saddle.position.set(0, 0.955, -0.295);
  leanGroup.add(saddle);

  const saddleBag = new THREE.Mesh(new THREE.CapsuleGeometry(0.034, 0.075, 6, 8), shoeMat);
  saddleBag.rotation.x = Math.PI / 2 - 0.25;
  saddleBag.position.set(0, 0.905, -0.35);
  leanGroup.add(saddleBag);

  const tailLight = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.032, 0.012), rearLightMat);
  tailLight.position.set(0, 0.865, -0.278);
  leanGroup.add(tailLight);

  // Stem, Out-front GPS bike computer & Flared Drop Bars
  const barPos = [0, 0.935, 0.455];
  leanGroup.add(makeTube(headTop, barPos, 0.015, 0.015, alloyMat));
  const gpsMount = new THREE.Mesh(new THREE.BoxGeometry(0.044, 0.01, 0.068), alloyMat);
  gpsMount.position.set(0, 0.945, 0.51);
  gpsMount.rotation.x = -0.2;
  leanGroup.add(gpsMount);

  const barTop = new THREE.Mesh(new THREE.CylinderGeometry(0.0135, 0.0135, 0.42, 10), bibMat);
  barTop.rotation.z = Math.PI / 2;
  barTop.position.set(...barPos);
  leanGroup.add(barTop);

  for (const side of [-1, 1]) {
    const hood = new THREE.Mesh(new THREE.CapsuleGeometry(0.019, 0.075, 5, 8), bibMat);
    hood.rotation.x = 1.15;
    hood.position.set(side * 0.205, 0.935, 0.505);
    leanGroup.add(hood);
    // Flared lower drop hook
    const drop = makeTube([side * 0.205, 0.93, 0.51], [side * 0.23, 0.82, 0.43], 0.012, 0.012, bibMat);
    leanGroup.add(drop);
  }

  // Sculpted Athletic Rider Body
  // Contoured Bib Pelvis / Hips
  const hips = new THREE.Mesh(new THREE.SphereGeometry(0.132, 16, 14), bibMat);
  hips.scale.set(1.06, 0.88, 1.1);
  hips.position.set(0, 1.01, -0.268);
  hips.castShadow = true;
  leanGroup.add(hips);

  // Sculpted Multi-Section Torso (lower back -> mid ribcage -> upper shoulders + 3 rear jersey pockets!)
  const lowerTorso = new THREE.Mesh(new THREE.CapsuleGeometry(0.122, 0.2, 8, 14), jerseyMat);
  lowerTorso.position.set(0, 1.12, -0.14);
  lowerTorso.rotation.x = 0.86;
  lowerTorso.scale.set(1.12, 1.0, 0.82);
  lowerTorso.castShadow = true;
  leanGroup.add(lowerTorso);

  const upperTorso = new THREE.Mesh(new THREE.CapsuleGeometry(0.134, 0.18, 8, 14), jerseyMat);
  upperTorso.position.set(0, 1.265, 0.045);
  upperTorso.rotation.x = 0.92;
  upperTorso.scale.set(1.18, 1.0, 0.8);
  upperTorso.castShadow = true;
  leanGroup.add(upperTorso);

  // Contoured Rear Jersey Cargo Pockets (smooth fabric bulge, no sharp box corners!)
  const pocketBulge = new THREE.Mesh(new THREE.CapsuleGeometry(0.036, 0.13, 6, 10), pocketMat);
  pocketBulge.rotation.z = Math.PI / 2;
  pocketBulge.position.set(0, 1.115, -0.205);
  pocketBulge.scale.set(1.0, 1.0, 0.72);
  leanGroup.add(pocketBulge);

  // Collar & Neck
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.056, 0.068, 0.05, 12), jerseyMat);
  collar.position.set(0, 1.38, 0.165);
  collar.rotation.x = 0.55;
  leanGroup.add(collar);

  const neck = makeTube([0, 1.37, 0.16], [0, 1.455, 0.215], 0.042, 0.048, skinMat);
  leanGroup.add(neck);

  // Articulated Arms (Jersey sleeve -> muscular forearm -> cycling glove on hoods)
  for (const side of [-1, 1]) {
    const sh = [side * 0.168, 1.32, 0.125];
    const sleeveEnd = [side * 0.186, 1.205, 0.245];
    const elbow = [side * 0.196, 1.115, 0.338];
    const wrist = [side * 0.205, 0.96, 0.50];

    const delt = new THREE.Mesh(new THREE.SphereGeometry(0.052, 10, 10), jerseyMat);
    delt.position.set(...sh);
    leanGroup.add(delt);

    leanGroup.add(makeTube(sh, sleeveEnd, 0.042, 0.048, jerseyMat));
    leanGroup.add(makeTube(sleeveEnd, elbow, 0.036, 0.039, skinMat));

    const elbowJoint = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 8), skinMat);
    elbowJoint.position.set(...elbow);
    leanGroup.add(elbowJoint);

    leanGroup.add(makeTube(elbow, wrist, 0.026, 0.035, skinMat));

    const glove = new THREE.Mesh(new THREE.SphereGeometry(0.028, 8, 8), shoeMat);
    glove.scale.set(0.85, 0.75, 1.25);
    glove.position.set(side * 0.205, 0.952, 0.508);
    leanGroup.add(glove);
  }

  // Head, Aero Vented Gravel Helmet, Retention Cradle & Wraparound Eyewear
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.094, 14, 12), skinMat);
  head.scale.set(0.92, 1.04, 1.06);
  head.position.set(0, 1.475, 0.23);
  head.castShadow = true;
  leanGroup.add(head);

  const helmetShell = new THREE.Mesh(
    new THREE.SphereGeometry(0.114, 18, 14, 0, Math.PI * 2, 0, Math.PI * 0.6),
    helmetMat
  );
  helmetShell.position.set(0, 1.495, 0.222);
  helmetShell.rotation.x = -0.22;
  helmetShell.scale.set(0.93, 0.94, 1.18);
  helmetShell.castShadow = true;
  leanGroup.add(helmetShell);

  // Black EPS foam inner liner & rear aero vent ports (breaks up solid white ball look from behind!)
  const epsCradle = new THREE.Mesh(
    new THREE.SphereGeometry(0.109, 16, 12, 0, Math.PI * 2, Math.PI * 0.42, Math.PI * 0.22),
    shoeMat
  );
  epsCradle.position.set(0, 1.492, 0.222);
  epsCradle.rotation.x = -0.22;
  epsCradle.scale.set(0.93, 0.94, 1.19);
  leanGroup.add(epsCradle);

  for (const vx of [-0.038, 0, 0.038]) {
    const vent = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.028, 0.03), bibMat);
    vent.position.set(vx, 1.515, 0.105);
    vent.rotation.x = -0.3;
    leanGroup.add(vent);
  }

  const glasses = new THREE.Mesh(new THREE.BoxGeometry(0.135, 0.036, 0.045), carbonRimMat);
  glasses.position.set(0, 1.478, 0.312);
  leanGroup.add(glasses);

  // Anatomical Pedaling Legs (Sculpted Bib Thigh + Knee + Muscular Calf + White Cycling Sock + Shoe)
  const legs = [-1, 1].map((side) => {
    const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.072, 0.37, 12), bibMat);
    const knee = new THREE.Mesh(new THREE.SphereGeometry(0.048, 10, 10), skinMat);
    const upperCalf = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.049, 0.23, 12), skinMat);
    const sock = new THREE.Mesh(new THREE.CylinderGeometry(0.031, 0.036, 0.14, 10), sockMat);
    const shoe = new THREE.Mesh(new THREE.CapsuleGeometry(0.032, 0.095, 6, 10), shoeMat);
    shoe.rotation.x = Math.PI / 2 + 0.14;
    shoe.scale.set(1.05, 1.0, 0.82);

    thigh.castShadow = true;
    upperCalf.castShadow = true;
    sock.castShadow = true;
    shoe.castShadow = true;
    leanGroup.add(thigh, knee, upperCalf, sock, shoe);
    return { side, thigh, knee, upperCalf, sock, shoe };
  });

  let crankAngle = 0.4;
  let wheelAngle = 0;
  let currentLean = 0;

  function alignBone(mesh, pFrom, pTo, baseLen) {
    const dir = new THREE.Vector3().subVectors(pFrom, pTo); // Cylinder top (rTop) at pFrom, bottom (rBot) at pTo
    const actualLen = dir.length() || 0.001;
    mesh.position.copy(pFrom).add(pTo).multiplyScalar(0.5);
    mesh.scale.set(1, actualLen / baseLen, 1);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  }

  function updateLegs(angle) {
    const crankR = 0.165;
    for (const leg of legs) {
      const a = angle + (leg.side === 1 ? 0 : Math.PI);
      const hipPos = new THREE.Vector3(leg.side * 0.098, 0.985, -0.25);
      const pedalPos = new THREE.Vector3(
        leg.side * 0.104,
        0.285 + Math.sin(a) * crankR,
        -0.065 + Math.cos(a) * crankR
      );

      const dy = pedalPos.y - hipPos.y;
      const dz = pedalPos.z - hipPos.z;
      const dist = Math.min(0.73, Math.hypot(dy, dz));
      const baseAngle = Math.atan2(dz, dy);
      const bend = Math.acos(Math.max(-1, Math.min(1, dist / 0.75)));
      const kneeAngle = baseAngle + bend;

      const kneePos = new THREE.Vector3(
        leg.side * 0.102,
        hipPos.y + Math.cos(kneeAngle) * 0.375,
        hipPos.z + Math.sin(kneeAngle) * 0.375
      );

      const sockSplit = kneePos.clone().lerp(pedalPos, 0.62);

      // Thigh tapers from hip (rBot=0.072) down to knee (rTop=0.052)
      alignBone(leg.thigh, kneePos, hipPos, 0.37);
      leg.knee.position.copy(kneePos);
      // Calf tapers from upper gastrocnemius down to sock cuff
      alignBone(leg.upperCalf, sockSplit, kneePos, 0.23);
      alignBone(leg.sock, pedalPos, sockSplit, 0.14);
      leg.shoe.position.set(pedalPos.x, pedalPos.y - 0.008, pedalPos.z + 0.025);
    }
  }

  updateLegs(crankAngle);

  return {
    mesh: root,
    advance(metersMoved, targetLeanRad = 0, dt = 0.016) {
      wheelAngle += metersMoved / wheelRadius;
      rearWheel.rotation.x = wheelAngle;
      frontWheel.rotation.x = wheelAngle;

      crankAngle -= (metersMoved / 5.4) * Math.PI * 2;
      updateLegs(crankAngle);

      currentLean += (targetLeanRad - currentLean) * Math.min(1, dt * 8);
      leanGroup.rotation.z = currentLean;
    },
  };
}
