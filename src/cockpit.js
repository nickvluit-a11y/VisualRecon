// First-person over-the-handlebars 3D Dutch/city bike cockpit (BikeNYC-style hero POV):
// Swept alloy handlebars, knit winter gloves, brake levers & cables, gleaming brass bell
// with WebAudio "tring-tring" chime, front mesh basket, and live OLED stem computer.

import * as THREE from 'three';

let audioCtx = null;

/** Plays a crisp two-stroke Dutch bicycle bell ("tring-tring!") using WebAudio metallic partials. */
export function ringBicycleBell() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();

    const now = audioCtx.currentTime;
    const strikes = [0, 0.085];
    const partials = [
      [2340, 0.16, 0.65],
      [3520, 0.11, 0.48],
      [4890, 0.07, 0.35],
      [6210, 0.04, 0.22],
    ];

    for (const offset of strikes) {
      for (const [freq, gainPeak, decay] of partials) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq * (offset > 0 ? 1.012 : 1.0), now + offset);
        gain.gain.setValueAtTime(0.0001, now + offset);
        gain.gain.exponentialRampToValueAtTime(gainPeak, now + offset + 0.004);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + decay);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + decay + 0.02);
      }
    }
  } catch {
    /* audio blocked or unsupported */
  }
}

function createKnitGloveTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const x = c.getContext('2d');
  x.fillStyle = '#252422';
  x.fillRect(0, 0, 128, 128);
  for (let y = 0; y < 128; y += 4) {
    for (let i = 0; i < 128; i += 4) {
      const v = 30 + ((i + y) % 8 === 0 ? 12 : -4) + Math.floor(Math.random() * 10);
      x.fillStyle = `rgb(${v + 2},${v},${v - 2})`;
      x.fillRect(i, y, 3, 3);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBasketMeshTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const x = c.getContext('2d');
  x.clearRect(0, 0, 128, 128);
  x.fillStyle = 'rgba(28, 32, 36, 0.72)';
  x.fillRect(0, 0, 128, 128);
  x.strokeStyle = '#2b3036';
  x.lineWidth = 3;
  for (let i = -128; i < 256; i += 16) {
    x.beginPath();
    x.moveTo(i, 0);
    x.lineTo(i + 128, 128);
    x.stroke();
    x.beginPath();
    x.moveTo(i + 128, 0);
    x.lineTo(i, 128);
    x.stroke();
  }
  // Punch diamond holes
  x.globalCompositeOperation = 'destination-out';
  for (let py = 8; py < 128; py += 16) {
    for (let px = 8; px < 128; px += 16) {
      x.beginPath();
      x.arc(px, py, 3.6, 0, Math.PI * 2);
      x.fill();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(5, 3);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createHandlebarCockpit() {
  const root = new THREE.Group();
  root.name = 'HandlebarCockpit';

  // At FOV 60° (half-angle 30°), bottom of screen at z=-0.47 is y=-0.271m.
  // Placing steerPivot at y=-0.212, z=-0.47 frames gloves, swept bar, brass bell, stem LCD & basket top right in the lower 24% like BikeNYC!
  const BASE_Y = -0.212;
  const BASE_Z = -0.47;
  const steerPivot = new THREE.Group();
  steerPivot.position.set(0, BASE_Y, BASE_Z);
  root.add(steerPivot);

  const alloyMat = new THREE.MeshStandardMaterial({
    color: 0xaab2ba,
    roughness: 0.32,
    metalness: 0.78,
    envMapIntensity: 1.25,
  });
  const darkClampMat = new THREE.MeshStandardMaterial({
    color: 0x20252b,
    roughness: 0.5,
    metalness: 0.38,
  });
  const gripMat = new THREE.MeshStandardMaterial({
    color: 0x191b1d,
    roughness: 0.88,
    metalness: 0.04,
  });
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xe3b142,
    roughness: 0.22,
    metalness: 0.86,
    envMapIntensity: 1.45,
  });
  const gloveTex = createKnitGloveTexture();
  const gloveMat = new THREE.MeshStandardMaterial({
    map: gloveTex,
    bumpMap: gloveTex,
    bumpScale: 0.004,
    color: 0xffffff,
    roughness: 0.9,
    metalness: 0.0,
  });
  const cableMat = new THREE.MeshStandardMaterial({
    color: 0x141618,
    roughness: 0.6,
    metalness: 0.15,
  });

  // 1. Swept Dutch/City Aluminum Handlebar
  const barCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.305, -0.032, 0.105),
    new THREE.Vector3(-0.215, -0.008, 0.042),
    new THREE.Vector3(-0.11, 0.01, -0.012),
    new THREE.Vector3(0.0, 0.012, -0.018),
    new THREE.Vector3(0.11, 0.01, -0.012),
    new THREE.Vector3(0.215, -0.008, 0.042),
    new THREE.Vector3(0.305, -0.032, 0.105),
  ]);
  const barMesh = new THREE.Mesh(new THREE.TubeGeometry(barCurve, 40, 0.0125, 14, false), alloyMat);
  steerPivot.add(barMesh);

  // Rubber grips & clamp collars on left & right ends
  for (const sign of [-1, 1]) {
    const gripCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(sign * 0.20, -0.005, 0.032),
      new THREE.Vector3(sign * 0.255, -0.019, 0.072),
      new THREE.Vector3(sign * 0.312, -0.035, 0.112),
    ]);
    const grip = new THREE.Mesh(new THREE.TubeGeometry(gripCurve, 14, 0.0165, 14, false), gripMat);
    steerPivot.add(grip);

    // Inner lock-on collar & brake clamp assembly
    for (const t of [0.158, 0.19]) {
      const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.0175, 0.0175, 0.014, 14), darkClampMat);
      collar.position.set(sign * t, 0.002, 0.01 + (t - 0.155) * 0.55);
      collar.rotation.z = Math.PI * 0.5;
      collar.rotation.y = -sign * 0.52;
      steerPivot.add(collar);
    }
  }

  // 2. Brake Levers & Bowden Cables
  const levers = [];
  for (const sign of [-1, 1]) {
    const leverPivot = new THREE.Group();
    leverPivot.position.set(sign * 0.178, 0.0, 0.014);
    leverPivot.rotation.y = -sign * 0.52;

    const bracket = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.024, 0.034), darkClampMat);
    bracket.position.set(0, -0.002, -0.018);
    leverPivot.add(bracket);

    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.092, 0.009, 0.014), alloyMat);
    blade.position.set(sign * 0.048, -0.006, -0.036);
    blade.rotation.y = sign * 0.24;
    leverPivot.add(blade);

    steerPivot.add(leverPivot);
    levers.push({ blade, sign });

    // Brake cable arcing forward & down toward the fork crown
    const cCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(sign * 0.162, -0.003, -0.006),
      new THREE.Vector3(sign * 0.095, -0.028, -0.082),
      new THREE.Vector3(sign * 0.032, -0.095, -0.112),
      new THREE.Vector3(sign * 0.018, -0.19, -0.08),
    ]);
    steerPivot.add(new THREE.Mesh(new THREE.TubeGeometry(cCurve, 16, 0.0032, 8, false), cableMat));
  }

  // 3. Gleaming Brass Dutch Bike Bell (Left handlebar)
  const bellGroup = new THREE.Group();
  bellGroup.position.set(-0.122, 0.026, -0.012);
  bellGroup.rotation.set(0.22, 0.16, 0.1);
  const bellDome = new THREE.Mesh(
    new THREE.SphereGeometry(0.0235, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.58),
    brassMat
  );
  bellDome.scale.set(1, 0.84, 1);
  const bellBase = new THREE.Mesh(new THREE.CylinderGeometry(0.021, 0.015, 0.012, 16), darkClampMat);
  bellBase.position.y = -0.005;
  const bellStriker = new THREE.Mesh(new THREE.BoxGeometry(0.011, 0.006, 0.026), darkClampMat);
  bellStriker.position.set(0.014, -0.002, 0.018);
  bellGroup.add(bellDome, bellBase, bellStriker);
  steerPivot.add(bellGroup);

  // 4. Gloved Hands Gripping Left & Right Bars (BikeNYC charcoal knit winter gloves)
  for (const sign of [-1, 1]) {
    const hand = new THREE.Group();
    hand.position.set(sign * 0.248, -0.016, 0.068);
    hand.rotation.set(0.24, -sign * 0.54, -sign * 0.12);

    // Sculpted palm / back of hand
    const palm = new THREE.Mesh(new THREE.SphereGeometry(0.044, 18, 14), gloveMat);
    palm.scale.set(1.1, 0.7, 1.28);
    palm.position.set(0, 0.012, 0.022);
    hand.add(palm);

    // Four wrapped fingers curling over the front of the grip
    for (let f = 0; f < 4; f++) {
      const fx = (f - 1.5) * 0.019 * -sign;
      const knuckle = new THREE.Mesh(new THREE.CapsuleGeometry(0.0098, 0.032, 6, 10), gloveMat);
      knuckle.position.set(fx, 0.003, -0.016);
      knuckle.rotation.x = Math.PI * 0.36;
      hand.add(knuckle);
    }

    // Thumb wrapping underneath/inward
    const thumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.0105, 0.034, 6, 10), gloveMat);
    thumb.position.set(-sign * 0.036, -0.006, 0.012);
    thumb.rotation.set(0.25, sign * 0.55, Math.PI * 0.38 * sign);
    hand.add(thumb);

    // Jacket cuff / wrist sleeve extending slightly toward rider
    const cuff = new THREE.Mesh(
      new THREE.CylinderGeometry(0.039, 0.045, 0.11, 14),
      new THREE.MeshStandardMaterial({ color: 0x1b2026, roughness: 0.88 })
    );
    cuff.rotation.x = Math.PI * 0.44;
    cuff.position.set(sign * 0.008, -0.008, 0.088);
    hand.add(cuff);

    steerPivot.add(hand);
  }

  // 5. Center Stem Housing & Backlit OLED Digital Bike Computer (angled directly toward camera at (0,0,0)!)
  const stemGroup = new THREE.Group();
  stemGroup.position.set(0, 0.018, -0.022);
  // Tilt top face toward rider's eyes (angle from (0,-0.19,-0.49) to (0,0,0) is ~21 deg -> tilt +0.95 rad from horizontal)
  stemGroup.rotation.x = 0.72;
  steerPivot.add(stemGroup);

  const stemBody = new THREE.Mesh(new THREE.BoxGeometry(0.084, 0.028, 0.092), darkClampMat);
  stemGroup.add(stemBody);

  const lcdCanvas = document.createElement('canvas');
  lcdCanvas.width = 256;
  lcdCanvas.height = 192;
  const lcdCtx = lcdCanvas.getContext('2d');
  const lcdTex = new THREE.CanvasTexture(lcdCanvas);
  lcdTex.colorSpace = THREE.SRGBColorSpace;

  const lcdScreen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.070, 0.052),
    new THREE.MeshBasicMaterial({ map: lcdTex })
  );
  lcdScreen.position.set(0, 0.0148, 0.002);
  lcdScreen.rotation.x = -Math.PI * 0.5;
  stemGroup.add(lcdScreen);

  const stemPost = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.021, 0.18, 14), darkClampMat);
  stemPost.position.set(0, -0.075, -0.014);
  stemPost.rotation.x = 0.22;
  steerPivot.add(stemPost);

  // 6. Perforated Dark Matte Front City Basket ahead of the stem
  const basketGroup = new THREE.Group();
  basketGroup.position.set(0, -0.098, -0.155);
  const basketTex = createBasketMeshTexture();
  const basketWallMat = new THREE.MeshStandardMaterial({
    map: basketTex,
    transparent: true,
    alphaTest: 0.15,
    roughness: 0.65,
    metalness: 0.25,
    side: THREE.DoubleSide,
  });

  // Open-top tapered rectangular basket walls
  const bw = 0.29;
  const bd = 0.20;
  const bh = 0.16;
  const backPanel = new THREE.Mesh(new THREE.PlaneGeometry(bw, bh), basketWallMat);
  backPanel.position.set(0, 0, bd * 0.5);
  const frontPanel = new THREE.Mesh(new THREE.PlaneGeometry(bw * 0.92, bh), basketWallMat);
  frontPanel.position.set(0, 0, -bd * 0.5);
  const leftPanel = new THREE.Mesh(new THREE.PlaneGeometry(bd, bh), basketWallMat);
  leftPanel.rotation.y = Math.PI * 0.5;
  leftPanel.position.set(-bw * 0.48, 0, 0);
  const rightPanel = new THREE.Mesh(new THREE.PlaneGeometry(bd, bh), basketWallMat);
  rightPanel.rotation.y = Math.PI * 0.5;
  rightPanel.position.set(bw * 0.48, 0, 0);
  const floorPanel = new THREE.Mesh(
    new THREE.PlaneGeometry(bw * 0.9, bd * 0.9),
    new THREE.MeshStandardMaterial({ color: 0x1b1f24, roughness: 0.8 })
  );
  floorPanel.rotation.x = -Math.PI * 0.5;
  floorPanel.position.y = -bh * 0.5;
  basketGroup.add(backPanel, frontPanel, leftPanel, rightPanel, floorPanel);

  // Top tubular rim around the basket
  const rimPts = [
    new THREE.Vector3(-bw * 0.5, bh * 0.5, bd * 0.5),
    new THREE.Vector3(bw * 0.5, bh * 0.5, bd * 0.5),
    new THREE.Vector3(bw * 0.46, bh * 0.5, -bd * 0.5),
    new THREE.Vector3(-bw * 0.46, bh * 0.5, -bd * 0.5),
  ];
  const rimCurve = new THREE.CatmullRomCurve3(rimPts, true, 'catmullrom', 0.12);
  basketGroup.add(new THREE.Mesh(new THREE.TubeGeometry(rimCurve, 32, 0.0055, 8, true), darkClampMat));
  steerPivot.add(basketGroup);

  // Exclude foreground cockpit from GTAO occlusion pass so hands/bars stay crisp without screen-space halos
  root.traverse((o) => {
    if (o.isMesh) {
      o.userData.noAO = true;
      o.castShadow = false;
      o.receiveShadow = true;
    }
  });

  let lastDrawKey = '';
  let cadencePhase = 0;
  let smoothSteer = 0;
  let smoothBrake = 0;
  let bellAnim = 0;

  function drawStemComputer({ speedKmh = 0, streetName = 'Utrecht Centrum', navCue = '', powerPct = 0.35 }) {
    const roundedSpd = Math.round(speedKmh);
    const key = `${roundedSpd}|${streetName}|${navCue}|${Math.round(powerPct * 10)}`;
    if (key === lastDrawKey) return;
    lastDrawKey = key;

    const ctx = lcdCtx;
    ctx.fillStyle = '#14191e';
    ctx.fillRect(0, 0, 256, 192);

    // Subtle recessed screen bezel
    ctx.strokeStyle = '#2d3741';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 248, 184);

    // Top bar: Navigation turn cue OR current street name + battery icon
    ctx.fillStyle = navCue ? '#34d399' : '#9fb0c0';
    ctx.font = '700 21px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const topLabel = (navCue || streetName || 'Free Roam').slice(0, 17);
    ctx.fillText(topLabel, 16, 15);

    // Battery / GPS lock pill top-right
    ctx.strokeStyle = '#d5e0ea';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(204, 17, 30, 15);
    ctx.fillStyle = '#d5e0ea';
    ctx.fillRect(235, 21, 3, 7);
    ctx.fillStyle = '#5eead4';
    ctx.fillRect(207, 20, 22, 9);

    // Big BikeNYC-style crisp digital speed readout
    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 84px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(String(roundedSpd).padStart(2, ' '), 14, 128);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '700 24px "Plus Jakarta Sans", sans-serif';
    ctx.fillText('km/h', 142, 124);

    // Sub-street line when navCue occupies top
    if (navCue && streetName) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 18px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(streetName.slice(0, 21), 16, 151);
    } else {
      // Segmented cadence/effort bar at bottom
      const bars = 10;
      const activeBars = Math.max(1, Math.min(bars, Math.round(powerPct * bars)));
      for (let i = 0; i < bars; i++) {
        ctx.fillStyle = i < activeBars ? '#e2e8f0' : 'rgba(255,255,255,0.14)';
        ctx.fillRect(16 + i * 22, 156, 17, 11);
      }
    }

    lcdTex.needsUpdate = true;
  }

  drawStemComputer({ speedKmh: 0, streetName: 'Oudegracht', navCue: '', powerPct: 0.1 });

  return {
    mesh: root,
    triggerBell() {
      bellAnim = 1.0;
      ringBicycleBell();
    },
    update({
      dt = 0.016,
      speedMps = 0,
      steerInput = 0,
      braking = false,
      cobbleFactor = 0,
      streetName = '',
      navCue = '',
    }) {
      const absSpd = Math.abs(speedMps);
      const speedKmh = absSpd * 3.6;

      smoothSteer += (steerInput - smoothSteer) * Math.min(1, dt * 11);
      smoothBrake += ((braking ? 1 : 0) - smoothBrake) * Math.min(1, dt * 14);

      if (absSpd > 0.15) {
        cadencePhase += dt * (3.2 + absSpd * 0.62);
      }

      // Natural pedaling sway + brick klinker / gravel micro-vibration
      const swayX = Math.sin(cadencePhase) * 0.0045 * Math.min(1, absSpd / 4);
      const bobY = Math.abs(Math.cos(cadencePhase)) * 0.004 * Math.min(1, absSpd / 4);
      const chatter =
        cobbleFactor > 0.05 && absSpd > 0.5
          ? (Math.sin(cadencePhase * 9.7) * 0.0018 + Math.cos(cadencePhase * 14.3) * 0.0014) *
            cobbleFactor *
            Math.min(1, absSpd / 5)
          : 0;

      steerPivot.position.set(swayX, BASE_Y + bobY + chatter, BASE_Z);
      steerPivot.rotation.y = smoothSteer * 0.34;
      steerPivot.rotation.z = smoothSteer * 0.09 + swayX * 1.4;

      for (const lv of levers) {
        lv.blade.rotation.y = lv.sign * (0.24 - smoothBrake * 0.18);
      }

      if (bellAnim > 0) {
        bellAnim = Math.max(0, bellAnim - dt * 4.5);
        bellStriker.rotation.y = Math.sin(bellAnim * Math.PI * 3) * 0.38;
      } else {
        bellStriker.rotation.y = 0;
      }

      drawStemComputer({
        speedKmh,
        streetName,
        navCue,
        powerPct: Math.min(1, absSpd / 8.5),
      });
    },
  };
}
