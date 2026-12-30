import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import { streamOsmDetailAroundLatLon, SURFACE_CATEGORIES } from './recon.js';
import {
  isInsideNetherlandsInterior,
  isMobileOrLowMemDevice,
  latToTileY,
  loadTileBatchImages,
  lonToTileX,
} from './terrain.js';
import { createGravelCyclist } from './cyclist.js';
import { BagStreamer, BuildingField } from './buildings.js';
import { buildParkedCars } from './cars.js';
import { buildDomtoren, buildWindmill, LandmarkLabels } from './landmarks.js';
import { GLSL_BUMP_HELPER } from './materials.js';
import { Occupancy } from './occupancy.js';
import { Vegetation } from './vegetation.js';
import { Bridges, buildRails, buildWater, densify, roundCorners } from './waterways.js';
import { createHandlebarCockpit } from './cockpit.js';
import { computeGpxGuidance, resolveRiderStep, StreetIndex } from './citypack.js';
import { buildParkedDutchBikes, buildShopfronts, buildStreetMarkings } from './shops.js';
import { LivingCityTraffic } from './traffic.js';

const fract = (x) => x - Math.floor(x);

function pickSafeWebGLOptions(canvas) {
  const isLean = isMobileOrLowMemDevice();
  const candidates = isLean
    ? [
        { antialias: true, stencil: true, powerPreference: 'default' },
        { antialias: false, stencil: true },
        { antialias: false, stencil: false },
      ]
    : [
        { antialias: true, stencil: true, powerPreference: 'high-performance' },
        { antialias: true, stencil: true },
        { antialias: true, stencil: false },
        { antialias: false, stencil: false },
      ];
  for (const opts of candidates) {
    try {
      const probe = document.createElement('canvas');
      const gl = probe.getContext('webgl2', opts);
      if (gl) {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
        const isSw = /SwiftShader|llvmpipe|Software/i.test(gpu);
        gl.getExtension('WEBGL_lose_context')?.loseContext?.();
        probe.width = 0;
        probe.height = 0;
        return isSw ? { canvas, antialias: false, stencil: opts.stencil } : { canvas, ...opts };
      }
    } catch {
      /* try next candidate */
    }
  }
  return { canvas };
}

export class GravelReconScene {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.contextLost = false;

    this.renderer = new THREE.WebGLRenderer(pickSafeWebGLOptions(canvas));

    const gl = this.renderer.getContext();
    this.hasStencil = Boolean(gl?.getContextAttributes?.()?.stencil);
    const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
    const gpuStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
    this.isSoftwareWebGL = /SwiftShader|llvmpipe|Software/i.test(gpuStr);

    // Accurate mobile / tablet / iPadOS / low-RAM tier detection so WebKit never exceeds VRAM limits
    this.isPhone = isMobileOrLowMemDevice();
    this.renderer.setPixelRatio(
      this.isSoftwareWebGL ? 1 : Math.min(window.devicePixelRatio || 1, this.isPhone ? 1.35 : 1.75)
    );
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = !this.isSoftwareWebGL;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xb8d4ee);
    this.scene.fog = new THREE.FogExp2(0xcbdbe9, 0.00018);

    this.camera = new THREE.PerspectiveCamera(
      60,
      window.innerWidth / window.innerHeight,
      0.08,
      36000
    );
    this.scene.add(this.camera);

    // First-person BikeNYC-style 3D handlebar, gloved hands, brass bell, basket & OLED stem computer
    this.cockpit = createHandlebarCockpit();
    this.camera.add(this.cockpit.mesh);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.488;
    this.controls.minDistance = 2.4;
    this.controls.maxDistance = 14000;
    this.controls.addEventListener('change', () => this.wakeRender(1.2));

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.pmremGenerator.compileEquirectangularShader();
    this.envRT = null;

    this.uTime = { value: 0 };
    this.uNight = { value: 0 };
    this.timeOfDayHours = 14.5;

    this._setupSkyDome();
    this._setupLights();
    this._rebuildSkyEnvironmentIBL();
    this.composer = null;
    this.gtaoPass = null;

    this.vegetation = new Vegetation({ software: this.isSoftwareWebGL, phone: this.isPhone, uTime: this.uTime });
    this.scene.add(this.vegetation.group);
    this.labels = new LandmarkLabels(canvas.parentElement);

    this.worldGroup = new THREE.Group();
    this.scene.add(this.worldGroup);

    this.hdTilesGroup = new THREE.Group();
    this.scene.add(this.hdTilesGroup);
    this.hdTileCache = new Map();
    this.lastHdCenterKey = '';
    this.worldGeneration = 0;

    this.terrain = null;
    this.route = null;
    this.recon = null;
    this.traffic = null;
    this.streetIndex = null;
    this.lampBulbMat = null;

    this.visualStyle = 'daylight';
    this.cameraMode = 'pov';
    this.swoopAnim = null;

    this.routeCurve = null;
    this.progressU = 0;
    this.lateralOffsetM = 0;
    this.chaseOrbitYaw = 0;
    this.chaseOrbitPitch = 0.21;
    this.chaseDist = 5.2;

    // Free-roam + GPX unified rider physics state
    this.rider = {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      speedMps: 0,
      steerInput: 0,
      lean: 0,
      slopePitch: 0,
      streetName: 'Utrecht Centrum',
      isBrick: false,
      isCycleway: false,
      navCue: '',
      onRoute: true,
    };
    this.touchInput = { pedal: 0, brake: false, steer: 0 };

    this.cyclist = null;
    this.hotspotBeacons = [];
    this.keys = new Set();
    this.isPointerDragging = false;
    this.lastPtr = { x: 0, y: 0 };
    this.downPtr = { x: 0, y: 0 };

    this.raycaster = new THREE.Raycaster();
    this.lastTickMs = performance.now();
    this.activeRenderUntil = performance.now() + (this.isSoftwareWebGL ? 80 : 1200);
    this.lastIblRebuildMs = 0;

    this._bindEvents();
    this._animate = this._animate.bind(this);
    requestAnimationFrame(this._animate);
  }

  _createSkyShaderMaterial(uniforms) {
    return new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms,
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vDir = position;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uZenith;
        uniform vec3 uHorizon;
        uniform vec3 uGround;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        varying vec3 vDir;

        float hash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float noise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
            mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }
        float fbmCloud(vec2 p) {
          return noise(p) * 0.52 + noise(p * 2.15 + 11.3) * 0.28 + noise(p * 4.4 - 7.1) * 0.14 + noise(p * 8.8) * 0.06;
        }

        void main() {
          vec3 d = normalize(vDir);
          float h = d.y;
          vec3 sunN = normalize(uSunDir);
          float sunAmt = max(dot(d, sunN), 0.0);

          // Rayleigh-Mie atmospheric sky scattering + warm solar horizon scatter
          vec3 skyGrad = mix(uHorizon, uZenith, pow(clamp(h * 1.42, 0.0, 1.0), 0.58));
          skyGrad += uSunColor * pow(sunAmt, 6.0) * 0.14 * (1.0 - clamp(h, 0.0, 1.0) * 0.65);

          vec3 col = h >= 0.0
            ? skyGrad
            : mix(uHorizon * 0.88, uGround, clamp(-h * 3.5, 0.0, 1.0));

          // Volumetric cumulus & cirrus cloud deck with silver-lined sunlit tops & shaded bases
          if (h > 0.015) {
            vec2 cUv = d.xz / (h + 0.15) * 1.25;
            float cDensity = fbmCloud(cUv);
            float cDetail = fbmCloud(cUv * 2.4 + vec2(0.35, -0.22));
            float cloudMask = smoothstep(0.49, 0.78, cDensity) * smoothstep(0.015, 0.18, h);

            vec3 cloudShadow = mix(uZenith * 0.72 + vec3(0.18), vec3(0.76, 0.80, 0.86), 0.55);
            vec3 cloudLit = mix(vec3(0.97, 0.98, 1.0), uSunColor, 0.22) * (1.0 + pow(sunAmt, 5.0) * 0.25);
            vec3 cloudCol = mix(cloudShadow, cloudLit, smoothstep(0.38, 0.75, cDetail));

            col = mix(col, cloudCol, cloudMask * 0.68);
          }

          col += uSunColor * pow(sunAmt, 24.0) * 0.22;
          col += uSunColor * pow(sunAmt, 380.0) * 0.85;

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
  }

  _setupSkyDome() {
    const skyGeo = new THREE.SphereGeometry(24000, 36, 22);
    this.skyUniforms = {
      uZenith: { value: new THREE.Color(0x3772ba) },
      uHorizon: { value: new THREE.Color(0xcfe0ef) },
      uGround: { value: new THREE.Color(0x93a08c) },
      uSunDir: { value: new THREE.Vector3(-0.55, 0.58, -0.46).normalize() },
      uSunColor: { value: new THREE.Color(0xfff4de) },
    };

    this.skyDome = new THREE.Mesh(skyGeo, this._createSkyShaderMaterial(this.skyUniforms));
    this.scene.add(this.skyDome);
  }

  /**
   * Generates a real PBR Image-Based Lighting (IBL) environment cubemap from our physical sky
   * so window glass, canal water, bike carbon/steel, and road asphalt reflect realistic sky light!
   */
  _rebuildSkyEnvironmentIBL() {
    try {
      const envScene = new THREE.Scene();
      const envSky = new THREE.Mesh(
        new THREE.SphereGeometry(80, 24, 16),
        this._createSkyShaderMaterial(this.skyUniforms)
      );
      envScene.add(envSky);
      const nextRT = this.pmremGenerator.fromScene(envScene, 0.02);
      if (this.envRT) this.envRT.dispose();
      this.envRT = nextRT;
      this.scene.environment = nextRT.texture;
      this.scene.environmentIntensity = this.visualStyle === 'xray' ? 0.35 : 0.62;
      envSky.geometry.dispose();
      envSky.material.dispose();
    } catch {
      /* fallback to direct hemisphere + sun lighting */
    }
  }

  _setupLights() {
    this.hemiLight = new THREE.HemisphereLight(0xf1f0ea, 0x6b6250, 0.45);
    this.scene.add(this.hemiLight);

    this.sunOffset = new THREE.Vector3(-135, 145, -105);
    this.sunLight = new THREE.DirectionalLight(0xfff1da, 2.9);
    this.sunLight.position.copy(this.sunOffset);
    this.sunLight.castShadow = !this.isSoftwareWebGL;
    const shadowSize = this.isPhone ? 1024 : 2048;
    this.sunLight.shadow.mapSize.width = shadowSize;
    this.sunLight.shadow.mapSize.height = shadowSize;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 550;
    this.sunLight.shadow.bias = -0.00035;
    this.sunLight.shadow.normalBias = 0.02;

    const r = 95;
    this.sunLight.shadow.camera.left = -r;
    this.sunLight.shadow.camera.right = r;
    this.sunLight.shadow.camera.top = r;
    this.sunLight.shadow.camera.bottom = -r;

    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Subtle near-field fill light on the camera so 3D gloves, brass bell & handlebars keep tactile highlights in shadow/dusk
    this.cockpitFillLight = new THREE.PointLight(0xfff5e8, 0.42, 1.65, 1.2);
    this.cockpitFillLight.position.set(0.06, -0.02, -0.16);
    this.camera.add(this.cockpitFillLight);
  }

  _bindEvents() {
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this._rebuildSkyEnvironmentIBL();
      this.wakeRender(2.0);
    });

    window.addEventListener('resize', () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
      this.wakeRender(1.0);
    });

    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
      if (e.code === 'KeyB' && !e.repeat) {
        this.ringBell();
      }
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      this.downPtr = { x: e.clientX, y: e.clientY };
      this.lastPtr = { x: e.clientX, y: e.clientY };
      if (this.cameraMode !== 'overview' && this.cameraMode !== 'overlook') {
        this.isPointerDragging = true;
      }
      this.wakeRender(1.0);
    });

    window.addEventListener('pointermove', (e) => {
      if (!this.isPointerDragging) return;
      const dx = e.clientX - this.lastPtr.x;
      const dy = e.clientY - this.lastPtr.y;
      this.lastPtr = { x: e.clientX, y: e.clientY };

      this.chaseOrbitYaw -= dx * 0.0055;
      this.chaseOrbitPitch = Math.max(0.05, Math.min(1.05, this.chaseOrbitPitch + dy * 0.0045));
      this.wakeRender(1.0);
    });

    window.addEventListener('pointerup', (e) => {
      this.isPointerDragging = false;
      if (Math.hypot(e.clientX - this.downPtr.x, e.clientY - this.downPtr.y) < 5 && e.target === this.canvas) {
        this._handleTap(e);
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        if (this.cameraMode === 'chase') {
          e.preventDefault();
          this.chaseDist = Math.max(2.6, Math.min(95, this.chaseDist + e.deltaY * 0.018));
          this.wakeRender(1.0);
        }
      },
      { passive: false }
    );
  }

  ringBell() {
    this.cockpit?.triggerBell();
    this.traffic?.notifyBellRing(this.rider.x, this.rider.z);
    this.wakeRender(1.8);
  }

  _handleTap(e) {
    if (!this.route || !this.hotspotBeacons.length) return;
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.hotspotBeacons, false);
    if (hits.length > 0 && hits[0].object.userData.hotspot) {
      this.callbacks.onSelectHotspot?.(hits[0].object.userData.hotspot);
    }
  }

  groundY = (x, z) => (this.terrain.worldXZToElevation(x, z) - this.terrain.minEle) * this.exag;

  loadWorld(route, terrain, recon, options = {}) {
    this._clearWorld(terrain);
    this.worldGeneration++;

    this.route = route;
    this.terrain = terrain;
    this.recon = recon;
    this.exag = terrain.naturalExag;

    const ctrlPts = route.points.map((p) => {
      const w = terrain.latLonToWorld(p.lat, p.lon, this.exag);
      return new THREE.Vector3(w.x, w.y, w.z);
    });
    this.routeCurve = new THREE.CatmullRomCurve3(ctrlPts, false, 'centripetal', 0.35);

    const maxAniso = Math.min(16, this.renderer.capabilities.getMaxAnisotropy?.() || 4);
    this.orthoTex = new THREE.CanvasTexture(terrain.orthoCanvas);
    this.orthoTex.colorSpace = THREE.SRGBColorSpace;
    this.orthoTex.anisotropy = maxAniso;

    this.xrayTex = new THREE.CanvasTexture(terrain.xrayCanvas);
    this.xrayTex.colorSpace = THREE.SRGBColorSpace;
    this.xrayTex.anisotropy = maxAniso;

    // [lat, lon] -> [x, z] in metres
    this.project = ([la, lo]) => {
      const { u, v } = terrain.latLonToUV(la, lo);
      return [(u - 0.5) * terrain.widthM, (v - 0.5) * terrain.depthM];
    };
    this.routeWorld = route.points.map((p) => this.project([p.lat, p.lon]));
    this.streetIndex = new StreetIndex(recon.roads || [], this.project);

    this.roadLines = (recon.roads || []).map((r) => {
      const pts = r.coords.map(this.project);
      let x0 = Infinity,
        x1 = -Infinity,
        z0 = Infinity,
        z1 = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const [px, pz] = pts[i];
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (pz < z0) z0 = pz;
        if (pz > z1) z1 = pz;
      }
      return { pts, x0, x1, z0, z1 };
    });
    this.bridges = new Bridges(recon.roads || [], this.project, this.groundY);
    this._buildOccupancy();

    this._buildOrthoTerrainMesh();
    const waterGroup = buildWater({
      recon,
      project: this.project,
      groundY: this.groundY,
      occ: this.occ,
      terrain,
      uTime: this.uTime,
    });
    this.worldGroup.add(waterGroup);

    this._build3DStreetNetwork();
    const decks = this.bridges.buildStructures((r) => (r.isPaved ? this._sidewalkWidth(r) : 0.2));
    if (decks) this.worldGroup.add(decks);
    const rails = buildRails({ rails: recon.rails, project: this.project, groundY: this.groundY, occ: this.occ });
    if (rails) this.worldGroup.add(rails);

    const leanCounts = this.isSoftwareWebGL || this.isPhone;

    // Street markings: zebra crosswalks, painted Dutch bicycle stencils, manholes & autumn leaves
    this.worldGroup.add(
      buildStreetMarkings({
        recon,
        project: this.project,
        groundY: this.groundY,
        bridges: this.bridges,
        occ: this.occ,
        isSoftware: leanCounts,
      })
    );

    this._buildRouteSurfaceAndGuide();
    this._buildLandmarks();

    const excludedSpots = this.windmills.map((m) => ({ x: m.position.x, z: m.position.z, r: 9 }));
    if (this.domtorenMesh) {
      excludedSpots.push({ x: this.domtorenMesh.position.x, z: this.domtorenMesh.position.z, r: 16 });
    }

    this.buildings = new BuildingField({
      terrain,
      exag: this.exag,
      maxBuildings: this.isSoftwareWebGL ? 3200 : this.isPhone ? 3600 : 8500,
      uNight: this.uNight,
    });
    this.buildings.load(recon.buildings || [], excludedSpots);
    this.scene.add(this.buildings.group);

    this.streamedDetailGroup = new THREE.Group();
    this.worldGroup.add(this.streamedDetailGroup);
    this._placedShopKeys = new Set(
      (recon.shops || []).map((s) => `${s.name}:${s.lat.toFixed(4)}:${s.lon.toFixed(4)}`)
    );
    this._lastOsmStreamPos = null;
    this._osmStreamInFlight = false;
    this._streamedShopBatches = 0;

    // Ground-floor shopfronts with 3D sloped awnings & real printed OSM shop/café names anywhere on Earth
    if (recon.shops?.length) {
      this.worldGroup.add(
        buildShopfronts({
          shops: this.isPhone ? recon.shops.slice(0, 220) : recon.shops,
          wallGrid: this.buildings.wallGrid,
          occ: this.occ,
          project: this.project,
          groundY: this.groundY,
          uNight: this.uNight,
        })
      );
    }

    // Parked upright Dutch/city omafietsen along canal railings & bike racks
    this.worldGroup.add(
      buildParkedDutchBikes({
        bikeParkings: recon.bikeParkings || [],
        canalBikeSpots: waterGroup.userData.canalBikeSpots || [],
        project: this.project,
        groundY: this.groundY,
        occ: this.occ,
        maxBikes: leanCounts ? 120 : 340,
      })
    );

    // Stream 3DBAG LoD 2.2 roofs only on desktop live-compiled Dutch GPX routes (skip on mobile & pre-compiled city packs!)
    const mid = route.points[Math.floor(route.points.length / 2)];
    this.bag =
      !this.isSoftwareWebGL &&
      !this.isPhone &&
      !recon.isCityPack &&
      isInsideNetherlandsInterior(mid.lat, mid.lon)
        ? new BagStreamer(this.buildings, terrain, () => this.wakeRender(0.6))
        : null;

    this._buildRoadsideMarkersAndGates();
    this._buildStreetLife();

    // Living City Traffic: cycling traffic lights, moving cars, fellow Dutch cyclists & sidewalk pedestrians
    this.traffic = new LivingCityTraffic({
      recon,
      project: this.project,
      groundY: this.groundY,
      bridges: this.bridges,
      occ: this.occ,
      isSoftware: leanCounts,
      uNight: this.uNight,
    });
    this.worldGroup.add(this.traffic.group);

    this.vegetation.plant({
      recon, terrain, project: this.project, groundY: this.groundY, occ: this.occ,
      routeAt: (u) => this._routeAt(u), totalM: route.totalDistM,
    });

    this.cyclist = createGravelCyclist();
    this.worldGroup.add(this.cyclist.mesh);

    this.setTimeOfDay(this.timeOfDayHours, true);
    if (this.visualStyle === 'xray') this.applyVisualStyle('xray');

    this.rider.streetName = route.points[0]?.osmTags?.name || route.name;
    this.progressU = 0;
    this.setProgressIndex(0);

    const initialMode = options.initialCameraMode || 'pov';
    if (options.spawnPin) {
      this.spawnAtLatLon(options.spawnPin.lat, options.spawnPin.lon, options.spawnPin.headingDeg, false);
    } else {
      this._snapRiderToOpenStreetCanyon();
    }
    this.setCameraMode(initialMode, true);
  }

  _clearWorld(nextTerrain = null) {
    this.hotspotBeacons = [];
    this.lastHdCenterKey = '';
    this.domtorenMesh = null;
    this.swoopAnim = null;
    if (this._hdDebounceTimer) {
      clearTimeout(this._hdDebounceTimer);
      this._hdDebounceTimer = null;
    }

    if (this.traffic) {
      this.worldGroup.remove(this.traffic.group);
      this.traffic.dispose();
      this.traffic = null;
    }

    while (this.hdTilesGroup.children.length > 0) {
      const obj = this.hdTilesGroup.children[0];
      this.hdTilesGroup.remove(obj);
      obj.geometry?.dispose?.();
      obj.material?.map?.dispose?.();
      obj.material?.dispose?.();
    }
    this.hdTileCache.clear();

    this.bag?.dispose();
    this.bag = null;
    if (this.buildings) {
      this.scene.remove(this.buildings.group);
      this.buildings.dispose();
      this.buildings = null;
    }
    this.vegetation.clear();

    while (this.worldGroup.children.length > 0) {
      const obj = this.worldGroup.children[0];
      this.worldGroup.remove(obj);
      obj.traverse((c) => {
        c.geometry?.dispose();
        for (const m of [].concat(c.material || [])) {
          if (m.map !== this.orthoTex && m.map !== this.xrayTex) m.map?.dispose();
          m.dispose();
        }
        if (c.isInstancedMesh) c.dispose();
      });
    }
    this.orthoTex?.dispose?.();
    this.xrayTex?.dispose?.();
    // Release native 2D canvas backing stores from retiring world immediately (vital on WebKit / iOS Safari!)
    if (this.terrain && this.terrain !== nextTerrain) {
      if (this.terrain.orthoCanvas) {
        this.terrain.orthoCanvas.width = 0;
        this.terrain.orthoCanvas.height = 0;
      }
      if (this.terrain.xrayCanvas) {
        this.terrain.xrayCanvas.width = 0;
        this.terrain.xrayCanvas.height = 0;
      }
    }
    this.terrain = null;
  }

  /**
   * True-Color High-Resolution Orthophoto Terrain with Per-Pixel Turf/Soil Micro-Bump Relief.
   */
  _buildOrthoTerrainMesh() {
    const { widthM, depthM, gridX, gridY, heights, minEle } = this.terrain;
    const geom = new THREE.PlaneGeometry(widthM, depthM, gridX, gridY);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, (heights[i] - minEle) * this.exag);
    }
    geom.computeVertexNormals();

    this.daylightTerrainMat = new THREE.MeshStandardMaterial({
      map: this.orthoTex,
      roughness: 0.9,
      metalness: 0.0,
      envMapIntensity: 0.45,
    });

    this.daylightTerrainMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vWorldPos;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vWorldPos;
           float pGroundBump;
           float tHash(vec2 p) {
             return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
           }
           float tNoise(vec2 p) {
             vec2 i = floor(p);
             vec2 f = fract(p);
             f = f * f * (3.0 - 2.0 * f);
             return mix(
               mix(tHash(i), tHash(i + vec2(1.0, 0.0)), f.x),
               mix(tHash(i + vec2(0.0, 1.0)), tHash(i + vec2(1.0, 1.0)), f.x),
               f.y
             );
           }
           ${GLSL_BUMP_HELPER}`
        )
        .replace(
          '#include <map_fragment>',
          `#ifdef USE_MAP
             vec3 realCol = texture2D(map, vMapUv).rgb;
             realCol = pow(max(realCol, vec3(0.0)), vec3(0.93)) * 1.05;
             float nFine = tNoise(vWorldPos.xz * 4.5);
             float nMid  = tNoise(vWorldPos.xz * 1.1);
             pGroundBump = nFine * 0.6 + nMid * 0.4;
             diffuseColor.rgb *= clamp(realCol + (nFine - 0.5) * 0.05 + (nMid - 0.5) * 0.04, 0.0, 1.0);
           #endif`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           float camD = length(vViewPosition);
           if (camD < 65.0) {
             normal = perturbNormalFromBump(normal, vViewPosition, pGroundBump, 0.035 * (1.0 - camD / 65.0));
           }`
        );
    };

    this.xrayTerrainMat = new THREE.MeshStandardMaterial({
      map: this.xrayTex,
      roughness: 0.88,
    });

    this.terrainMesh = new THREE.Mesh(geom, this.daylightTerrainMat);
    this.terrainMesh.receiveShadow = true;
    this.worldGroup.add(this.terrainMesh);

    const slabH = Math.max(36, widthM * 0.015);
    const slab = new THREE.Mesh(
      new THREE.BoxGeometry(widthM * 1.001, slabH, depthM * 1.001),
      new THREE.MeshStandardMaterial({ color: 0x38322b, roughness: 0.96 })
    );
    slab.position.y = -slabH / 2 - 0.35;
    this.worldGroup.add(slab);
  }

  /**
   * Streams Ultra-HD Zoom-19 (~12cm/px PDOK Actueel_orthoHR in NL) or Zoom-18 (Esri globally)
   * ground patches around the rider via chunked /api/tile-batch!
   */
  _updateHdGroundTiles(worldPos) {
    if (!this.terrain || this.terrain.isCityPack || this.visualStyle === 'xray') return;
    if (this._hdDebounceTimer) clearTimeout(this._hdDebounceTimer);
    const targetPos = worldPos.clone();
    this._hdDebounceTimer = setTimeout(() => this._flushHdGroundTiles(targetPos), 320);
  }

  _flushHdGroundTiles(worldPos) {
    if (!this.terrain || this.terrain.isCityPack || this.visualStyle === 'xray') return;

    const { lat, lon } = this.terrain.worldToLatLon(worldPos.x, worldPos.z);
    const tryPdok = isInsideNetherlandsInterior(lat, lon);
    const z = tryPdok && !this.isSoftwareWebGL && !this.isPhone ? 19 : 18;
    const radius = z === 19 ? 2 : 1; // 5x5 z19 on desktop GPUs in NL; lean 9-tile 3x3 z18 on mobile/tablet/global

    const cx = Math.floor(lonToTileX(lon, z));
    const cy = Math.floor(latToTileY(lat, z));
    const centerKey = `${z}:${cx}:${cy}`;
    if (centerKey === this.lastHdCenterKey) return;
    this.lastHdCenterKey = centerKey;

    const gen = this.worldGeneration;
    const activeKeys = new Set();
    const toFetch = [];
    const boundsByKey = new Map();
    const halfW = this.terrain.widthM * 0.5;
    const halfD = this.terrain.depthM * 0.5;

    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const tx = cx + dx;
        const ty = cy + dy;
        const key = `${z}/${tx}/${ty}`;
        activeKeys.add(key);

        if (this.hdTileCache.has(key)) {
          const entry = this.hdTileCache.get(key);
          if (entry.mesh) entry.mesh.visible = true;
          continue;
        }

        const bounds = this.terrain.slippyTileToWorldBounds(tx, ty, z);
        if (bounds.maxX < -halfW || bounds.minX > halfW || bounds.maxZ < -halfD || bounds.minZ > halfD) {
          continue;
        }
        // Keep clean vector plaza/sidewalk/street fabric inside mapped urban blocks (zero smeared 2D aerial cars!)
        const midTileX = (bounds.minX + bounds.maxX) * 0.5;
        const midTileZ = (bounds.minZ + bounds.maxZ) * 0.5;
        if (this.occ?.inPolygon?.('urban', midTileX, midTileZ)) {
          continue;
        }

        this.hdTileCache.set(key, { loading: true, mesh: null });
        boundsByKey.set(key, bounds);
        toFetch.push([tx, ty]);
      }
    }

    if (toFetch.length > 0) {
      loadTileBatchImages('ortho', z, toFetch, tryPdok).then((loadedArr) => {
        if (gen !== this.worldGeneration || !this.terrain) return;
        // Forget tiles that failed, so they are tried again on the next pass
        const got = new Set(loadedArr.map((t) => `${z}/${t.tx}/${t.ty}`));
        for (const [tx, ty] of toFetch) {
          const key = `${z}/${tx}/${ty}`;
          if (!got.has(key)) this.hdTileCache.delete(key);
        }
        for (const { tx, ty, img } of loadedArr) {
          const key = `${z}/${tx}/${ty}`;
          const entry = this.hdTileCache.get(key);
          const bounds = boundsByKey.get(key);
          if (!entry || !bounds) continue;

          const tex = new THREE.Texture(img);
          tex.needsUpdate = true;
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.anisotropy = Math.min(16, this.renderer.capabilities.getMaxAnisotropy?.() || 4);

          const segs = z === 19 ? 20 : 32;
          const tileW = bounds.maxX - bounds.minX;
          const tileD = bounds.maxZ - bounds.minZ;
          const g = new THREE.PlaneGeometry(tileW, tileD, segs, segs);
          g.rotateX(-Math.PI / 2);

          const centerX = (bounds.minX + bounds.maxX) * 0.5;
          const centerZ = (bounds.minZ + bounds.maxZ) * 0.5;
          const pos = g.attributes.position;
          for (let i = 0; i < pos.count; i++) {
            const wx = centerX + pos.getX(i);
            const wz = centerZ + pos.getZ(i);
            const wy = (this.terrain.worldXZToElevation(wx, wz) - this.terrain.minEle) * this.exag + 0.028;
            pos.setXYZ(i, wx, wy, wz);
          }
          g.computeVertexNormals();

          const mat = new THREE.MeshStandardMaterial({
            map: tex,
            roughness: 0.89,
            metalness: 0.0,
            envMapIntensity: 0.45,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
          });
          mat.onBeforeCompile = (sh) => {
            sh.fragmentShader = sh.fragmentShader.replace(
              '#include <map_fragment>',
              `#ifdef USE_MAP
                 vec3 hc = texture2D(map, vMapUv).rgb;
                 hc = pow(max(hc, vec3(0.0)), vec3(0.93)) * 1.05;
                 diffuseColor.rgb *= clamp(hc, 0.0, 1.0);
               #endif`
            );
          };

          const mesh = new THREE.Mesh(g, mat);
          mesh.receiveShadow = true;
          mesh.visible = this.visualStyle !== 'xray' && activeKeys.has(key);
          entry.mesh = mesh;
          entry.loading = false;
          this.hdTilesGroup.add(mesh);
        }
        this.wakeRender(1.0);
      });
    }

    for (const [key, entry] of this.hdTileCache.entries()) {
      if (!activeKeys.has(key) && entry.mesh) {
        entry.mesh.visible = false;
      }
    }
    const maxCache = this.isPhone ? 26 : 60;
    const keepCache = this.isPhone ? 16 : 42;
    if (this.hdTileCache.size > maxCache) {
      for (const [key, entry] of this.hdTileCache.entries()) {
        if (activeKeys.has(key)) continue;
        if (entry.mesh) {
          this.hdTilesGroup.remove(entry.mesh);
          entry.mesh.geometry?.dispose?.();
          entry.mesh.material?.map?.dispose?.();
          entry.mesh.material?.dispose?.();
        }
        this.hdTileCache.delete(key);
        if (this.hdTileCache.size <= keepCache) break;
      }
    }
  }

  /**
   * Full 3D Street, Raised Concrete Curb (Stoeprand), Tiled Dutch Sidewalk (Stoep),
   * Brick Klinkers & Red Cycleway (Fietspad) Network:
   * Builds a 6-vertex 3D street cross-section so 30x30cm grey Dutch concrete sidewalks reach cleanly
   * under rowhouse front doors with an authentic +11cm raised concrete curb step!
   */
  _build3DStreetNetwork() {
    const roads = this.recon?.roads || [];
    if (!roads.length) return;

    const isNl = Boolean(
      this.route?.bounds &&
        isInsideNetherlandsInterior(this.route.bounds.centerLat, this.route.bounds.centerLon)
    );

    const pos = [];
    const uvs = []; // x: -2..+2 (-2..-1 left stoep, -1..+1 carriageway, +1..+2 right stoep), y: meters along
    const kinds = []; // 0=main asphalt, 1=Dutch brick klinkers, 2=red Dutch cycleway, 3=service asphalt, 4=asphalt w/ red Dutch bike lanes!
    const idx = []; // carriageway
    const sideIdx = []; // curbs and sidewalks
    let vBase = 0;

    for (const r of roads) {
      if (!r.coords || r.coords.length < 2) continue;
      if (!r.bridge && (!r.isPaved || (r.cls === 'path' && r.subcls !== 'cycleway'))) continue;

      const isCycle = r.subcls === 'cycleway';
      const isMain = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(r.cls);
      const isResidentialStreet = r.cls === 'minor' || r.subcls === 'living_street';
      const isBrick = Boolean(r.isBrick) || (isResidentialStreet && !r.hasBikeLane && r.surface !== 'asphalt');
      const hasPaintedBikeLanes =
        !isCycle &&
        (Boolean(r.hasBikeLane) || ((this.recon?.isCityPack || isNl) && (r.cls === 'secondary' || r.cls === 'tertiary') && !isBrick));
      const kindId = isCycle ? 2.0 : hasPaintedBikeLanes ? 4.0 : isBrick ? 1.0 : isMain ? 0.0 : 3.0;

      const hw = (r.widthM || 5.0) * 0.5;
      const hasSidewalk = isResidentialStreet || r.cls === 'primary' || r.cls === 'secondary' || r.cls === 'tertiary';
      const stoepW = this._sidewalkWidth(r);

      const plan = r.bridge ? densify(r.bridge.pts, 2) : densify(roundCorners(r.coords.map(this.project), isMain ? 9 : 5), 9);
      let run = 0;
      const denseWorld = plan.map((p, i) => {
        if (i) run += Math.hypot(p[0] - plan[i - 1][0], p[1] - plan[i - 1][1]);
        return { x: p[0], y: r.bridge ? this.bridges.deckY(r.bridge, run, p[0], p[1]) + 0.03 : this.groundY(p[0], p[1]), z: p[1] };
      });
      if (denseWorld.length < 2) continue;

      let dist = 0;
      const roadY = isCycle ? 0.082 : isMain ? 0.09 : 0.068;
      const curbTopY = hasSidewalk ? roadY + 0.105 : roadY + 0.015;
      const stoepOuterY = hasSidewalk ? roadY + 0.04 : roadY;

      // 6-vertex cross-section: outer-L stoep, top-L curb, gutter-L, gutter-R, top-R curb, outer-R stoep
      const latOffsets = [-(hw + stoepW), -(hw + 0.11), -hw, hw, hw + 0.11, hw + stoepW];
      const yOffsets = [stoepOuterY, curbTopY, roadY, roadY, curbTopY, stoepOuterY];
      const uCoords = [-2.0, -1.03, -1.0, 1.0, 1.03, 2.0];

      for (let i = 0; i < denseWorld.length; i++) {
        const cur = denseWorld[i];
        if (i > 0) {
          dist += Math.hypot(cur.x - denseWorld[i - 1].x, cur.z - denseWorld[i - 1].z);
        }
        const prev = denseWorld[Math.max(0, i - 1)];
        const next = denseWorld[Math.min(denseWorld.length - 1, i + 1)];
        let nx = -(next.z - prev.z);
        let nz = next.x - prev.x;
        const l = Math.hypot(nx, nz) || 1;
        nx /= l;
        nz /= l;

        for (let c = 0; c < 6; c++) {
          pos.push(cur.x + nx * latOffsets[c], cur.y + yOffsets[c], cur.z + nz * latOffsets[c]);
          uvs.push(uCoords[c], dist);
          kinds.push(kindId);
        }

        if (i < denseWorld.length - 1) {
          const b = vBase + i * 6;
          for (let c = 0; c < 5; c++) {
            (c === 2 ? idx : sideIdx).push(b + c, b + c + 1, b + c + 6, b + c + 1, b + c + 7, b + c + 6);
          }
        }
      }
      vBase += denseWorld.length * 6;
      if (vBase > (this.isSoftwareWebGL ? 65000 : this.isPhone ? 95000 : 210000)) break;
    }

    if (!pos.length) return;

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aStUv', new THREE.Float32BufferAttribute(uvs, 2));
    g.setAttribute('aStKind', new THREE.Float32BufferAttribute(kinds, 1));
    g.setIndex(idx.concat(sideIdx));
    g.computeVertexNormals();
    g.addGroup(0, idx.length, 0);
    g.addGroup(idx.length, sideIdx.length, 1);

    const stMat = new THREE.MeshStandardMaterial({
      roughness: 0.84,
      metalness: 0.03,
      envMapIntensity: 0.65,
      transparent: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });

    stMat.onBeforeCompile = (shader) => {
      shader.vertexShader = `
        attribute vec2 aStUv;
        attribute float aStKind;
        varying vec2 vStUv;
        varying float vStKind;
        varying float vStCamDist;
      ${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         vStUv = aStUv;
         vStKind = aStKind;
         vStCamDist = -(modelViewMatrix * vec4(transformed, 1.0)).z;`
      );

      shader.fragmentShader = `
        varying vec2 vStUv;
        varying float vStKind;
        varying float vStCamDist;
        float pStRough;
        float pStBump;
        float sHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float sNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(sHash(i), sHash(i + vec2(1.0, 0.0)), f.x),
            mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }
        ${GLSL_BUMP_HELPER}
      ${shader.fragmentShader}`
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           float uX = vStUv.x; // -2..+2
           float al = vStUv.y; // meters along
           float cd = abs(uX); // 0..1 carriageway, 1..1.03 curb step, 1.03..2.0 sidewalk (stoep)
           float grain = sNoise(vec2(uX * 22.0, al * 14.0));
           float macroVar = sNoise(vec2(uX * 1.5, al * 0.25));

           pStRough = 0.85;
           pStBump = grain * 0.35;
           vec3 col = vec3(0.22, 0.23, 0.25);

           if (cd <= 1.0) {
             // CARRIAGEWAY
             float tireTrack = exp(-pow((cd - 0.45) * 4.2, 2.0));
             float gutterAO = 1.0 - 0.26 * smoothstep(0.88, 1.0, cd);

             if (vStKind > 0.5 && vStKind < 1.5) {
               // Authentic Dutch Red-Brown Brick Street (Straatklinkers) on residential/historic streets!
               float fadeBrick = 1.0 - smoothstep(32.0, 75.0, vStCamDist);
               vec3 klinkerBase = mix(vec3(0.42, 0.28, 0.23), vec3(0.36, 0.26, 0.23), macroVar);
               if (fadeBrick > 0.01) {
                 float row = floor(al / 0.11);
                 float colIdx = (uX * 2.6) / 0.21 + mod(row, 2.0) * 0.5;
                 float fx = fract(colIdx);
                 float fy = fract(al / 0.11);
                 float joint = (1.0 - smoothstep(0.0, 0.12, fx)) + smoothstep(0.88, 1.0, fx)
                             + (1.0 - smoothstep(0.0, 0.15, fy));
                 joint = clamp(joint, 0.0, 1.0);
                 float bVar = 0.88 + 0.24 * sHash(vec2(floor(colIdx), row));
                 vec3 brickDetailed = mix(klinkerBase * bVar, vec3(0.55, 0.52, 0.47), joint * 0.42);
                 col = mix(klinkerBase, brickDetailed, fadeBrick);
                 pStBump = mix(grain * 0.3, (1.0 - joint) * 0.85 + grain * 0.2, fadeBrick);
               } else {
                 col = klinkerBase;
               }
               col *= (1.0 - tireTrack * 0.10) * gutterAO;
               pStRough = 0.80 - tireTrack * 0.14;
             } else if (vStKind > 1.5 && vStKind < 2.5) {
               // Dedicated Dutch Red-Oxide Cycleway (Fietspad) with crisp white edge stripes & center dashes
               col = vec3(0.52, 0.23, 0.20) * (0.92 + grain * 0.15 - tireTrack * 0.08);
               float edgeStripe = smoothstep(0.84, 0.87, cd) * (1.0 - smoothstep(0.91, 0.94, cd));
               float centerDash = step(0.62, fract(al / 4.5)) * (1.0 - smoothstep(0.0, 0.025, cd));
               col = mix(col, vec3(0.91, 0.91, 0.89), max(edgeStripe * 0.78, centerDash * 0.55));
               pStRough = 0.76 - tireTrack * 0.16;
               pStBump = grain * 0.4;
             } else {
               // Weathered Dark European Asphalt + Tar Crack Lines + Tire Polish + Optional Red Dutch Bike Lanes!
               col = vec3(0.22, 0.23, 0.25) * (0.90 + grain * 0.18 + macroVar * 0.09);
               float tarWiggle = uX + (sNoise(vec2(al * 0.65, 3.1)) - 0.5) * 0.22;
               float tarCrack = (1.0 - smoothstep(0.0, 0.014, abs(tarWiggle - 0.24))) * step(0.52, sNoise(vec2(al * 0.18, 7.7)));
               col = mix(col, vec3(0.11, 0.115, 0.12), tarCrack * 0.65);

               if (vStKind > 3.5) {
                 // Dutch Fietsstroken: red-oxide painted bike lanes on outer sides (cd = 0.58..0.96) with white dashed divider!
                 float bikeZone = smoothstep(0.57, 0.60, cd) * (1.0 - smoothstep(0.95, 0.98, cd));
                 vec3 redLane = vec3(0.51, 0.22, 0.19) * (0.90 + grain * 0.16 + macroVar * 0.08);
                 col = mix(col, redLane, bikeZone * 0.88);
                 float laneDash = step(0.45, fract(al / 3.2)) * smoothstep(0.55, 0.57, cd) * (1.0 - smoothstep(0.59, 0.61, cd));
                 col = mix(col, vec3(0.90, 0.91, 0.89), laneDash * 0.85);
               } else if (vStKind < 0.5) {
                 float dash = step(0.48, fract(al / 8.0)) * (1.0 - smoothstep(0.0, 0.028, cd));
                 col = mix(col, vec3(0.89, 0.90, 0.88), dash * 0.80);
               }
               col *= (1.0 - tireTrack * 0.11) * gutterAO;
               pStRough = 0.81 - tireTrack * 0.24 - tarCrack * 0.25;
               pStBump = grain * 0.45;
             }
           } else if (cd <= 1.055) {
             // RAISED CONCRETE CURB STONE (Stoeprand, +11cm bevel with 1.0m block joints!)
             float curbJoint = 1.0 - smoothstep(0.0, 0.035, fract(al / 1.0));
             col = mix(vec3(0.44, 0.43, 0.40) * (0.94 + grain * 0.12), vec3(0.32, 0.31, 0.30), curbJoint * 0.65);
             pStRough = 0.84;
             pStBump = (1.0 - curbJoint) * 0.7 + grain * 0.2;
           } else {
             // 30x30cm DUTCH CONCRETE SIDEWALK PAVING TILES (Stoeptegels) reaching under building fronts!
             float stoepM = (cd - 1.055) * 2.6;
             float fadeTile = 1.0 - smoothstep(28.0, 65.0, vStCamDist);
             vec3 tileBase = vec3(0.36, 0.35, 0.325) * (0.94 + macroVar * 0.10);
             if (fadeTile > 0.01) {
               float tx = fract(stoepM / 0.30);
               float ty = fract(al / 0.30);
               float tJoint = (1.0 - smoothstep(0.0, 0.08, tx)) + smoothstep(0.92, 1.0, tx)
                            + (1.0 - smoothstep(0.0, 0.08, ty)) + smoothstep(0.92, 1.0, ty);
               tJoint = clamp(tJoint, 0.0, 1.0);
               float tVar = 0.94 + 0.12 * sHash(vec2(floor(stoepM / 0.30), floor(al / 0.30)));
               vec3 tileDetail = mix(tileBase * tVar, vec3(0.34, 0.35, 0.33), tJoint * 0.48);
               col = mix(tileBase, tileDetail, fadeTile);
               pStBump = mix(grain * 0.2, (1.0 - tJoint) * 0.65 + grain * 0.15, fadeTile);
             } else {
               col = tileBase;
             }
             pStRough = 0.88;
           }

           float edgeFade = 1.0 - smoothstep(1.82, 2.0, cd);
           if (vStKind > 1.5 && cd > 1.0) {
             // Cycle paths and service roads have no sidewalk: just a worn edge fading into the grass
             col = mix(vec3(0.20, 0.19, 0.15), vec3(0.14, 0.15, 0.08), smoothstep(1.03, 1.7, cd)) * (0.8 + grain * 0.4);
             pStBump = 0.0;
             edgeFade = 1.0 - smoothstep(1.1, 1.95, cd + (grain - 0.5) * 0.5);
           }
           diffuseColor.rgb = col;
           diffuseColor.a = edgeFade;`
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           roughnessFactor = pStRough;`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           if (vStCamDist < 55.0) {
             normal = perturbNormalFromBump(normal, vViewPosition, pStBump, 0.026 * (1.0 - vStCamDist / 55.0));
           }`
        );
    };

    // Roads mark their pixels first and sidewalks skip those, so no curb runs across a junction
    const sideMat = stMat.clone();
    sideMat.onBeforeCompile = stMat.onBeforeCompile;
    if (this.hasStencil) {
      Object.assign(stMat, { stencilWrite: true, stencilRef: 1, stencilZPass: THREE.ReplaceStencilOp });
      Object.assign(sideMat, { stencilWrite: true, stencilRef: 1, stencilFunc: THREE.NotEqualStencilFunc });
    }
    stMat.transparent = false;

    const stMesh = new THREE.Mesh(g, [stMat, sideMat]);
    stMesh.renderOrder = 1;
    stMesh.receiveShadow = true;
    this.streetMesh = stMesh;
    this.worldGroup.add(stMesh);
  }

  /**
   * Context-Aware Route Surface & Sleek Minimalist GPS Trace:
   * - On PAVED streets & cycleways: renders ONLY a crisp, slim 24cm GPS route line (no wide arcade conveyor belt!)
   *   so 96% of the real brick/asphalt/cycleway street and concrete curbs stay natural and unobstructed!
   * - On UNPAVED gravel, forest dirt & sand sectors: renders a full 3.7m physical 3D gravel/dirt/sand roadbed
   *   with per-pixel pebble & wheel-rut bump normals and specular tire-track roughness.
   */
  _buildRouteSurfaceAndGuide() {
    const totalM = this.route.totalDistM;
    const sampleStepM = Math.max(1.8, Math.min(5.0, totalM / 5000));
    const steps = Math.max(80, Math.ceil(totalM / sampleStepM));

    const halfRoadW = 1.95;
    const positions = [];
    const roadUvs = [];
    const surfIds = [];
    const xrayColors = [];
    const indices = [];
    const tmpCol = new THREE.Color();

    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const pt = this.routeCurve.getPoint(u);
      const tan = this.routeCurve.getTangent(u);

      let nx = -tan.z;
      let nz = tan.x;
      const len = Math.hypot(nx, nz) || 1;
      nx /= len;
      nz /= len;

      const routeIdx = Math.min(
        this.route.points.length - 1,
        Math.round(u * (this.route.points.length - 1))
      );
      const rPt = this.route.points[routeIdx];
      const cat = SURFACE_CATEGORIES[rPt.surfaceCat] || SURFACE_CATEGORIES.paved;
      const subId = rPt.subSurfaceId ?? cat.surfaceId;

      const groundL =
        (this.terrain.worldXZToElevation(pt.x - nx * halfRoadW, pt.z - nz * halfRoadW) - this.terrain.minEle) *
        this.exag;
      const groundR =
        (this.terrain.worldXZToElevation(pt.x + nx * halfRoadW, pt.z + nz * halfRoadW) - this.terrain.minEle) *
        this.exag;
      const deck = this.bridges.heightAt(pt.x, pt.z, -nz, nx);
      const centerY = Math.max(pt.y, (groundL + groundR) * 0.5, deck ?? -Infinity) + (deck === null ? 0.105 : 0.14);

      const offsets = [-halfRoadW, -halfRoadW * 0.55, halfRoadW * 0.55, halfRoadW];
      const heights = [
        Math.max(groundL + 0.05, centerY - 0.11),
        centerY,
        centerY,
        Math.max(groundR + 0.05, centerY - 0.11),
      ];
      const vAcross = [0.0, 0.22, 0.78, 1.0];

      tmpCol.setHex(cat.poleHex);
      const distAlong = u * totalM;

      for (let c = 0; c < 4; c++) {
        positions.push(pt.x + nx * offsets[c], heights[c], pt.z + nz * offsets[c]);
        roadUvs.push(vAcross[c], distAlong);
        surfIds.push(subId);
        xrayColors.push(tmpCol.r, tmpCol.g, tmpCol.b);
      }

      if (i < steps) {
        const b = i * 4;
        for (let c = 0; c < 3; c++) {
          indices.push(b + c, b + c + 1, b + c + 4, b + c + 1, b + c + 5, b + c + 4);
        }
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('aRoadUv', new THREE.Float32BufferAttribute(roadUvs, 2));
    geom.setAttribute('aSurfaceId', new THREE.Float32BufferAttribute(surfIds, 1));
    geom.setAttribute('aXrayColor', new THREE.Float32BufferAttribute(xrayColors, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();

    this.roadUniforms = {
      uXray: { value: 0.0 },
    };

    const roadMat = new THREE.MeshStandardMaterial({
      roughness: 0.86,
      metalness: 0.02,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });

    roadMat.onBeforeCompile = (shader) => {
      shader.uniforms.uXray = this.roadUniforms.uXray;
      shader.vertexShader = `
        attribute float aSurfaceId;
        attribute vec2 aRoadUv;
        attribute vec3 aXrayColor;
        varying float vSurfaceId;
        varying vec3 vXrayColor;
        varying vec2 vRoadUv;
        varying float vRdCamDist;
      ${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         vSurfaceId = aSurfaceId;
         vXrayColor = aXrayColor;
         vRoadUv = aRoadUv;
         vRdCamDist = -(modelViewMatrix * vec4(transformed, 1.0)).z;`
      );

      shader.fragmentShader = `
        uniform float uXray;
        varying float vSurfaceId;
        varying vec3 vXrayColor;
        varying vec2 vRoadUv;
        varying float vRdCamDist;
        float pRdRough;
        float pRdBump;

        float rHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float rNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(rHash(i), rHash(i + vec2(1.0, 0.0)), f.x),
            mix(rHash(i + vec2(0.0, 1.0)), rHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }
        ${GLSL_BUMP_HELPER}
      ${shader.fragmentShader}`
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           float across = vRoadUv.x;
           float along = vRoadUv.y;
           float centerDist = abs(across - 0.5) * 2.0;

           float fineGrain = rNoise(vec2(across * 64.0, along * 18.0));
           float pebbles = rNoise(vec2(across * 155.0, along * 42.0));
           float macro = rNoise(vec2(across * 4.0, along * 0.45));
           float wheelTrack = exp(-pow((centerDist - 0.36) * 5.2, 2.0));

           // Physical 3D unpaved surfaces with genuine pebble & rut height relief
           vec3 fastGravel = mix(vec3(0.66, 0.59, 0.47), vec3(0.57, 0.50, 0.39), wheelTrack * 0.6 + macro * 0.25);
           fastGravel *= (0.86 + pebbles * 0.26 + fineGrain * 0.12);

           vec3 dirtRut = vec3(0.39, 0.30, 0.21) * (0.80 + pebbles * 0.30 + macro * 0.18);
           vec3 grassCrown = vec3(0.31, 0.43, 0.21) * (0.84 + fineGrain * 0.28);
           float grassMask = (1.0 - smoothstep(0.0, 0.21, centerDist)) * 0.80;
           vec3 roughTrack = mix(dirtRut, grassCrown, grassMask);

           float ripple = sin(along * 3.8 + rNoise(vec2(across * 4.5, along * 0.7)) * 4.2) * 0.5 + 0.5;
           vec3 sandCol = vec3(0.77, 0.67, 0.48) * (0.87 + ripple * 0.16 + pebbles * 0.14);

           vec3 unpavedSurf = fastGravel;
           pRdBump = pebbles * 0.65 + fineGrain * 0.35 - wheelTrack * 0.45;
           pRdRough = 0.88 - wheelTrack * 0.14;

           if (vSurfaceId > 1.75 && vSurfaceId < 2.5) {
             unpavedSurf = roughTrack;
             pRdBump = pebbles * 0.7 - wheelTrack * 0.75 + grassMask * 0.5;
             pRdRough = 0.91 - wheelTrack * 0.12;
           } else if (vSurfaceId >= 2.5) {
             unpavedSurf = sandCol;
             pRdBump = ripple * 0.75 + pebbles * 0.25;
             pRdRough = 0.93;
           } else if (vSurfaceId > 1.25 && vSurfaceId <= 1.75) {
             unpavedSurf = mix(fastGravel, dirtRut, 0.48);
           }

           float isOffroad = smoothstep(0.72, 0.95, vSurfaceId);

           // On paved streets: ultra-clean slim 22cm GPS route trace (centerDist < 0.065) — zero glowing ladder!
           float slimLine = 1.0 - smoothstep(0.048, 0.078, centerDist);
           float microTick = smoothstep(0.72, 0.82, fract(along / 4.0)) * slimLine;
           vec3 gpsCol = mix(vec3(0.92, 0.54, 0.14), vec3(1.0, 0.96, 0.88), microTick * 0.65);
           float pavedAlpha = slimLine * 0.68;

           // On unpaved tracks: full 3D gravel/dirt/sand bed with feathered organic edges
           float unpavedAlpha = 1.0 - smoothstep(0.70, 0.99, centerDist + (fineGrain - 0.5) * 0.12);

           vec3 finalCol = mix(gpsCol, unpavedSurf, isOffroad);
           float finalAlpha = mix(pavedAlpha, unpavedAlpha, isOffroad);
           pRdBump *= isOffroad;

           diffuseColor.rgb = mix(finalCol, vXrayColor, uXray * 0.85);
           diffuseColor.a = mix(finalAlpha, 1.0 - smoothstep(0.68, 0.96, centerDist), uXray);`
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           roughnessFactor = pRdRough;`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           if (vRdCamDist < 48.0 && pRdBump != 0.0) {
             normal = perturbNormalFromBump(normal, vViewPosition, pRdBump, 0.032 * (1.0 - vRdCamDist / 48.0));
           }`
        );
    };

    this.roadMesh = new THREE.Mesh(geom, roadMat);
    this.roadMesh.receiveShadow = true;
    this.roadMesh.renderOrder = 2;
    this.worldGroup.add(this.roadMesh);
  }

  /**
   * Compact Discrete Waymarkers, Clickable Hotspot Posts & Realistic Barriers / Dutch Cycling Bollards.
   */
  _buildRoadsideMarkersAndGates() {
    const totalM = this.route.totalDistM;
    const poleSpacingM = 70;
    const polePositions = [];
    const poleColors = [];
    const col = new THREE.Color();

    for (let d = 30; d < totalM - 15; d += poleSpacingM) {
      const u = d / totalM;
      const idx = Math.min(this.route.points.length - 1, Math.round(u * (this.route.points.length - 1)));
      const rPt = this.route.points[idx];
      if (rPt.surfaceCat === 'paved') continue;

      const pt = this.routeCurve.getPoint(u);
      const tan = this.routeCurve.getTangent(u);
      let nx = -tan.z;
      let nz = tan.x;
      const l = Math.hypot(nx, nz) || 1;
      nx /= l;
      nz /= l;

      const cat = SURFACE_CATEGORIES[rPt.surfaceCat] || SURFACE_CATEGORIES.fast_gravel;
      const px = pt.x + nx * 2.35;
      const pz = pt.z + nz * 2.35;
      const py = (this.terrain.worldXZToElevation(px, pz) - this.terrain.minEle) * this.exag;
      polePositions.push({ x: px, y: py, z: pz });
      col.setHex(cat.poleHex);
      poleColors.push(col.clone());
    }

    if (polePositions.length > 0) {
      const dummy = new THREE.Object3D();
      const postGeo = new THREE.CylinderGeometry(0.038, 0.045, 0.88, 6);
      postGeo.translate(0, 0.44, 0);
      const capGeo = new THREE.CylinderGeometry(0.041, 0.041, 0.16, 6);
      capGeo.translate(0, 0.81, 0);

      const postMesh = new THREE.InstancedMesh(
        postGeo,
        new THREE.MeshStandardMaterial({ color: 0x543d2b, roughness: 0.92 }),
        polePositions.length
      );
      const capMesh = new THREE.InstancedMesh(
        capGeo,
        new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45 }),
        polePositions.length
      );
      postMesh.castShadow = true;

      polePositions.forEach((p, i) => {
        dummy.position.set(p.x, p.y, p.z);
        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        postMesh.setMatrixAt(i, dummy.matrix);
        capMesh.setMatrixAt(i, dummy.matrix);
        capMesh.setColorAt(i, poleColors[i]);
      });
      this.worldGroup.add(postMesh, capMesh);
    }

    if (!this.recon?.hotspots?.length) return;

    const badgeHex = {
      gate: 0xc93b3b,
      hazard: 0xc94a38,
      mystery: 0x268cb5,
      steep: 0xc88428,
      wind: 0x5b6b82,
    };

    for (const hs of this.recon.hotspots) {
      const u = hs.pointIdx / Math.max(1, this.route.points.length - 1);
      const pt = this.routeCurve.getPoint(u);
      const tan = this.routeCurve.getTangent(u);
      let nx = -tan.z;
      let nz = tan.x;
      const l = Math.hypot(nx, nz) || 1;
      nx /= l;
      nz /= l;

      const hex = badgeHex[hs.type] || 0xc87d20;
      const sx = pt.x - nx * 2.65;
      const sz = pt.z - nz * 2.65;
      const sy = (this.terrain.worldXZToElevation(sx, sz) - this.terrain.minEle) * this.exag;

      // Sleek realistic European route-marker post (subtle 32cm sign plate instead of huge cartoon billboard)
      const signGroup = new THREE.Group();
      signGroup.position.set(sx, sy, sz);

      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.032, 0.038, 1.45, 8),
        new THREE.MeshStandardMaterial({ color: 0x363b40, roughness: 0.5, metalness: 0.6 })
      );
      post.position.y = 0.725;
      post.castShadow = true;
      signGroup.add(post);

      const signCanvas = document.createElement('canvas');
      signCanvas.width = 128;
      signCanvas.height = 128;
      const ctx = signCanvas.getContext('2d');
      ctx.fillStyle = '#1d232a';
      ctx.beginPath();
      ctx.roundRect(10, 10, 108, 108, 22);
      ctx.fill();
      ctx.lineWidth = 8;
      ctx.strokeStyle = `#${hex.toString(16).padStart(6, '0')}`;
      ctx.stroke();
      ctx.fillStyle = '#f4f6f8';
      ctx.font = 'bold 54px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${hs.number}`, 64, 67);

      const signTex = new THREE.CanvasTexture(signCanvas);
      signTex.colorSpace = THREE.SRGBColorSpace;
      const board = new THREE.Mesh(
        new THREE.BoxGeometry(0.34, 0.34, 0.035),
        new THREE.MeshStandardMaterial({ map: signTex, roughness: 0.38 })
      );
      board.position.y = 1.52;
      board.rotation.y = Math.atan2(tan.x, tan.z);
      board.castShadow = true;
      board.userData = { hotspot: hs };
      signGroup.add(board);
      this.hotspotBeacons.push(board);

      this.worldGroup.add(signGroup);

      if (hs.type === 'gate') {
        const bTag = (hs.tags?.barrier || '').toLowerCase();
        const isPavedStreet = this.route.points[hs.pointIdx]?.surfaceCat === 'paved';
        const gateGroup = new THREE.Group();
        gateGroup.position.set(pt.x, pt.y + 0.06, pt.z);
        gateGroup.rotation.y = Math.atan2(tan.x, tan.z);

        const isSwingGate =
          !isPavedStreet && ['gate', 'lift_gate', 'swing_gate', 'chain', 'cattle_grid'].includes(bTag);
        if (isSwingGate) {
          // Authentic galvanized steel / timber forestry barrier gate
          const woodGateMat = new THREE.MeshStandardMaterial({ color: 0x6b533b, roughness: 0.85 });
          const redReflMat = new THREE.MeshStandardMaterial({ color: 0xb8352c, roughness: 0.4 });
          const bar1 = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.11, 0.07), woodGateMat);
          bar1.position.y = 0.92;
          bar1.castShadow = true;
          const refl = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.115, 0.076), redReflMat);
          refl.position.y = 0.92;
          const pL = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.085, 1.15, 7), woodGateMat);
          pL.position.set(-1.5, 0.56, 0);
          const pR = pL.clone();
          pR.position.x = 1.5;
          gateGroup.add(bar1, refl, pL, pR);
        } else {
          // Dutch red-and-white cycling bollards (fietspaaltjes) with 1.55m ride-through gap
          const redMat = new THREE.MeshStandardMaterial({ color: 0xb8322a, roughness: 0.42 });
          const whiteMat = new THREE.MeshStandardMaterial({ color: 0xeeeff2, roughness: 0.38 });
          for (const sideX of [-0.82, 0.82]) {
            const body = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.056, 0.86, 10), redMat);
            body.position.set(sideX, 0.43, 0);
            body.castShadow = true;
            const stripe1 = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.11, 10), whiteMat);
            stripe1.position.set(sideX, 0.68, 0);
            const stripe2 = stripe1.clone();
            stripe2.position.y = 0.48;
            gateGroup.add(body, stripe1, stripe2);
          }
        }
        this.worldGroup.add(gateGroup);
      }
    }
  }

  /** Registers everything that takes up space, so trees, grass and cars only go where they fit. */
  _buildOccupancy() {
    const occ = new Occupancy();
    const { recon } = this;
    const ring = (r) => r.map(this.project);
    const maxOccBldgs = this.isSoftwareWebGL ? 3200 : this.isPhone ? 3600 : 8500;
    for (const b of (recon.buildings || []).slice(0, maxOccBldgs)) {
      occ.addPolygon('building', ring(b.outer), (b.holes || []).map(ring));
    }
    const line = (coords, kind, half) => {
      const p = coords.map(this.project);
      for (let i = 1; i < p.length; i++) occ.addSegment(kind, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1], half);
    };
    const maxOccRoads = this.isSoftwareWebGL ? 2200 : this.isPhone ? 2800 : 6500;
    for (const r of (recon.roads || []).slice(0, maxOccRoads)) {
      line(r.coords, 'road', (r.widthM || 4) / 2);
      if (r.isPaved && this._sidewalkWidth(r) > 1) line(r.coords, 'paved', r.widthM / 2 + this._sidewalkWidth(r) - 0.4);
    }
    for (const w of recon.waterways || []) line(w.coords, 'water', (w.widthM || 4) / 2);
    for (const r of recon.rails || []) line(r.coords, 'rail', 1.8);
    const step = Math.max(4, this.route.totalDistM / 4000);
    let prev = this.routeCurve.getPoint(0);
    for (let d = step; d <= this.route.totalDistM; d += step) {
      const p = this.routeCurve.getPoint(d / this.route.totalDistM);
      occ.addSegment('road', prev.x, prev.z, p.x, p.z, 1.7);
      prev = p;
    }
    for (const w of recon.waterPolys || []) occ.addPolygon('water', ring(w.outer), (w.holes || []).map(ring));
    for (const w of recon.woodPolys || []) occ.addPolygon('wood', ring(w.outer));
    for (const w of recon.urbanPolys || []) occ.addPolygon('urban', ring(w.outer));
    this.occ = occ;
  }

  _sidewalkWidth(r) {
    const residential = r.cls === 'minor' || r.subcls === 'living_street';
    return residential || r.cls === 'secondary' || r.cls === 'tertiary' ? (residential ? 2.6 : 2.2) : 0.35;
  }

  /** Position and sideways direction along the route, u = 0..1. */
  _routeAt(u) {
    const p = this.routeCurve.getPoint(u);
    const t = this.routeCurve.getTangent(u);
    const l = Math.hypot(t.x, t.z) || 1;
    return { x: p.x, z: p.z, nx: -t.z / l, nz: t.x / l, rotY: Math.atan2(t.x, t.z) };
  }

  _buildStreetLife() {
    const { recon, occ } = this;
    const totalM = this.route.totalDistM;
    const lamps = [];
    const lampTaken = new Set();
    const addLamp = (x, z, rotY) => {
      const k = `${Math.floor(x / 14)}:${Math.floor(z / 14)}`;
      if (lampTaken.has(k) || lamps.length >= 900) return;
      lampTaken.add(k);
      lamps.push({ x, y: this.groundY(x, z) + 0.05, z, rotY });
    };
    const mapped = recon.streetLamps || [];
    for (const sl of mapped) {
      const [x, z] = this.project([sl.lat, sl.lon]);
      addLamp(x, z, this._yawToRoute(x, z));
    }
    const cars = [];
    const carTaken = new Set();
    for (let d = 14; d < totalM - 14; d += 7) {
      const u = d / totalM;
      const at = this._routeAt(u);
      const pt = this.route.points[Math.min(this.route.points.length - 1, Math.round(u * (this.route.points.length - 1)))];
      if (pt.surfaceCat !== 'paved' || !occ.inPolygon('urban', at.x, at.z)) continue;
      if (this.bridges.heightAt(at.x, at.z, at.nz, -at.nx) !== null) continue;
      const hw = pt.osmTags?.highway || '';
      if (!mapped.length && d % 35 < 7) addLamp(at.x + at.nx * 3.6, at.z + at.nz * 3.6, Math.atan2(-at.nx, -at.nz));

      if (!['residential', 'living_street', 'unclassified', 'minor'].includes(hw) || cars.length >= 220) continue;
      if (fract(Math.sin(d * 19.3) * 43758.5) < 0.55) continue;
      const side = fract(Math.sin(d * 3.7) * 9631.7) > 0.5 ? 1 : -1;
      const x = at.x + at.nx * side * 3.75;
      const z = at.z + at.nz * side * 3.75;
      const k = `${Math.floor(x / 6)}:${Math.floor(z / 6)}`;
      if (carTaken.has(k) || occ.inPolygon('building', x, z, 1.4) || occ.inPolygon('water', x, z, 1.5)) continue;
      // Keep junctions free: only park where no other street crosses
      if (this._roadsNear(x, z) > 1) continue;
      carTaken.add(k);
      cars.push({ x, y: this.groundY(x, z) + 0.13, z, rotY: at.rotY + (side > 0 ? 0 : Math.PI) });
    }

    if (lamps.length) {
      const pole = new THREE.CylinderGeometry(0.04, 0.07, 5.2, 8).translate(0, 2.6, 0);
      const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, 5.1, 0), new THREE.Vector3(0, 5.6, 0.1), new THREE.Vector3(0, 5.55, 0.85));
      const arm = new THREE.TubeGeometry(curve, 8, 0.032, 6);
      const head = new THREE.SphereGeometry(0.17, 12, 8).scale(0.8, 0.42, 1.7).translate(0, 5.52, 1);
      const metal = new THREE.MeshStandardMaterial({ color: 0x3f474c, roughness: 0.45, metalness: 0.6 });
      const light = new THREE.MeshStandardMaterial({
        color: 0xdce2e6,
        emissive: 0xffb85c,
        emissiveIntensity: this.uNight.value * 2.2,
        roughness: 0.25,
      });
      this.lampBulbMat = light;
      const o = new THREE.Object3D();
      for (const [geo, mat] of [[pole, metal], [arm, metal], [head, light]]) {
        const m = new THREE.InstancedMesh(geo, mat, lamps.length);
        lamps.forEach((lp, i) => {
          o.position.set(lp.x, lp.y, lp.z);
          o.rotation.y = lp.rotY;
          o.updateMatrix();
          m.setMatrixAt(i, o.matrix);
        });
        m.castShadow = geo !== head;
        this.worldGroup.add(m);
      }
    }
    this.worldGroup.add(buildParkedCars(cars));
  }

  _yawToRoute(x, z) {
    let best = Infinity;
    let yaw = 0;
    for (const p of this.routeWorld) {
      const d = (p[0] - x) ** 2 + (p[1] - z) ** 2;
      if (d < best) {
        best = d;
        yaw = Math.atan2(p[0] - x, p[1] - z);
      }
    }
    return yaw;
  }

  _roadsNear(x, z) {
    let n = 0;
    for (const line of this.roadLines) {
      if (x < line.x0 - 7 || x > line.x1 + 7 || z < line.z0 - 7 || z > line.z1 + 7) continue;
      for (let i = 1; i < line.pts.length; i++) {
        const [ax, az] = line.pts[i - 1];
        const dx = line.pts[i][0] - ax;
        const dz = line.pts[i][1] - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
        if (Math.hypot(x - ax - dx * t, z - az - dz * t) < 7) {
          n++;
          break;
        }
      }
    }
    return n;
  }

  _buildLandmarks() {
    this.windmills = [];
    for (const m of this.recon.windmills || []) {
      const [x, z] = this.project([m.lat, m.lon]);
      const mill = buildWindmill(x, this.groundY(x, z), z, m.heightM, this._yawToRoute(x, z) + 0.5);
      this.windmills.push(mill);
      this.worldGroup.add(mill);
    }

    // Build Utrecht's 112.3m 3D Gothic Domtoren when riding in Utrecht!
    const domSpec =
      this.recon.domtoren ||
      (this.recon.landmarks || []).find((l) => /domtoren/i.test(l.name) && Math.abs(l.lat - 52.0906) < 0.01);
    if (domSpec) {
      const [dx, dz] = this.project([domSpec.lat, domSpec.lon]);
      if (Math.abs(dx) < this.terrain.widthM * 0.48 && Math.abs(dz) < this.terrain.depthM * 0.48) {
        this.domtorenMesh = buildDomtoren(dx, this.groundY(dx, dz), dz);
        this.worldGroup.add(this.domtorenMesh);
      }
    }

    this.labels?.set(this.recon.landmarks || [], (lm) => {
      const [x, z] = this.project([lm.lat, lm.lon]);
      const above = lm.heightM || { church: 24, windmill: 19, castle: 16, tower: 28, station: 9 }[lm.kind] || 8;
      return { x, y: this.groundY(x, z) + above + 3, z };
    });
  }

  /**
   * Continuous Time-of-Day atmosphere (5.5 = Dawn .. 14.5 = Daylight .. 18.8 = Golden Sunset .. 21.2 = Blue-Hour Dusk):
   * Smoothly drives physical sky scattering, sun shadows, shopfront windows, canal-house windows, and streetlamps!
   */
  setTimeOfDay(hours, forceIbl = false) {
    this.timeOfDayHours = Math.max(5.5, Math.min(21.5, Number(hours) || 14.5));
    const h = this.timeOfDayHours;

    // Solar elevation & azimuth across the Dutch sky
    const dayPhase = (h - 6.0) / 14.5; // 0 at 06:00, ~0.52 at 13:30, 1.0 at 20:30
    const elevAngle = Math.sin(Math.max(0.03, Math.min(0.98, dayPhase)) * Math.PI);
    const azim = -0.85 + dayPhase * 2.15;
    const sunY = Math.max(12, elevAngle * 165);
    const horizR = 175 - elevAngle * 35;
    this.sunOffset.set(Math.cos(azim) * horizR, sunY, Math.sin(azim) * horizR);

    // Night / dusk factor (0 in full day, 0.35 at golden sunset, 1.0 at blue-hour dusk)
    const dusk = h > 17.8 ? Math.min(1, (h - 17.8) / 2.8) : h < 7.2 ? Math.min(0.75, (7.2 - h) / 1.8) : 0;
    const golden = Math.exp(-(((h - 18.6) / 1.15) ** 2)) + Math.exp(-(((h - 6.8) / 0.95) ** 2)) * 0.75;
    this.uNight.value = dusk;

    if (this.visualStyle !== 'xray') {
      const cZenDay = new THREE.Color(0x3772ba);
      const cZenGold = new THREE.Color(0x2d5382);
      const cZenDusk = new THREE.Color(0x132238);

      const cHorDay = new THREE.Color(0xcfe0ef);
      const cHorGold = new THREE.Color(0xf0b27a);
      const cHorDusk = new THREE.Color(0x324660);

      const cSunDay = new THREE.Color(0xfff3dc);
      const cSunGold = new THREE.Color(0xffa95c);
      const cSunDusk = new THREE.Color(0x6e8cb2);

      const zen = cZenDay.clone().lerp(cZenGold, Math.min(1, golden)).lerp(cZenDusk, dusk * 0.88);
      const hor = cHorDay.clone().lerp(cHorGold, Math.min(1, golden)).lerp(cHorDusk, dusk * 0.85);
      const sunC = cSunDay.clone().lerp(cSunGold, Math.min(1, golden)).lerp(cSunDusk, dusk * 0.82);

      this.skyUniforms.uZenith.value.copy(zen);
      this.skyUniforms.uHorizon.value.copy(hor);
      this.skyUniforms.uSunColor.value.copy(sunC);
      this.skyUniforms.uSunDir.value.copy(this.sunOffset).normalize();

      this.scene.fog.color.copy(hor).lerp(zen, 0.14);
      this.scene.background.copy(hor);

      this.sunLight.color.copy(sunC);
      this.sunLight.intensity = (2.95 + golden * 0.35) * (1 - dusk * 0.76);
      this.hemiLight.intensity = 0.48 - dusk * 0.16;
      this.hemiLight.color.copy(hor).lerp(new THREE.Color(0xffffff), 0.55);
    }

    if (this.lampBulbMat) {
      this.lampBulbMat.emissiveIntensity = dusk * 2.6;
    }

    const now = performance.now();
    if (forceIbl || now - this.lastIblRebuildMs > 260) {
      this.lastIblRebuildMs = now;
      this._rebuildSkyEnvironmentIBL();
    }
    if (this.rider && this.terrain) {
      const fwd = new THREE.Vector3(Math.sin(this.rider.yaw), 0, Math.cos(this.rider.yaw));
      this._placeSun({ pos: new THREE.Vector3(this.rider.x, this.rider.y, this.rider.z), fwd });
    }
    this.wakeRender(1.6);
  }

  applyVisualStyle(styleKey) {
    this.visualStyle = styleKey;
    if (!this.terrainMesh) return;

    if (styleKey === 'xray') {
      this.terrainMesh.material = this.xrayTerrainMat;
      this.hdTilesGroup.visible = false;
      if (this.streetMesh) this.streetMesh.visible = false;
      if (this.roadUniforms) this.roadUniforms.uXray.value = 1.0;
      this.skyUniforms.uZenith.value.setHex(0x6996c2);
      this.skyUniforms.uHorizon.value.setHex(0xdbe8f2);
      this.scene.fog.color.setHex(0xdbe8f2);
      this.sunOffset.set(-130, 185, -100);
      this.sunLight.color.setHex(0xffffff);
      this.sunLight.intensity = 1.55;
      this.skyUniforms.uSunDir.value.copy(this.sunOffset).normalize();
      this._rebuildSkyEnvironmentIBL();
    } else {
      this.terrainMesh.material = this.daylightTerrainMat;
      this.hdTilesGroup.visible = !this.terrain?.isCityPack;
      if (this.streetMesh) this.streetMesh.visible = true;
      if (this.roadUniforms) this.roadUniforms.uXray.value = 0.0;
      if (styleKey === 'golden') {
        this.setTimeOfDay(18.6, true);
      } else if (styleKey === 'dusk') {
        this.setTimeOfDay(20.6, true);
      } else {
        this.setTimeOfDay(14.5, true);
      }
    }
    this.wakeRender(1.6);
  }

  /**
   * Ensures any spawn point (drop-in pin or noisy GPS start coordinate inside an urban canyon)
   * sits cleanly on the street carriageway and faces down the open street vista instead of a nearby facade!
   */
  _snapRiderToOpenStreetCanyon() {
    if (!this.terrain || !this.occ || !this.streetIndex) return;

    const clearDist = (ox, oz, dirX, dirZ) => {
      for (const d of [1.8, 3.5, 6.0, 9.5, 14.0, 20.0, 28.0]) {
        const tx = ox + dirX * d;
        const tz = oz + dirZ * d;
        if (this.occ.inPolygon('building', tx, tz, 1.85)) return d;
        if (
          this.occ.inPolygon('water', tx, tz, 0.35) &&
          this.bridges?.heightAt?.(tx, tz, dirX, dirZ) == null
        ) {
          return d;
        }
      }
      return 35.0;
    };

    let rx = this.rider.x;
    let rz = this.rider.z;
    let fx = Math.sin(this.rider.yaw);
    let fz = Math.cos(this.rider.yaw);

    const inBldgOrWater =
      this.occ.inPolygon('building', rx, rz, 2.4) ||
      (this.occ.inPolygon('water', rx, rz, 0.8) && this.bridges?.heightAt?.(rx, rz, fx, fz) == null);
    const curClear = clearDist(rx, rz, fx, fz);

    if (!inBldgOrWater && curClear >= 22.0) return;

    const st = this.streetIndex.lookup(rx, rz);
    if (st && st.distM < 22 && !this.occ.inPolygon('building', st.projX, st.projZ, 1.2)) {
      rx = st.projX;
      rz = st.projZ;
    }

    let bestYaw = this.rider.yaw;
    let bestScore = clearDist(rx, rz, fx, fz);

    if (bestScore < 24.0) {
      const candidates = [];
      if (st?.tx != null) {
        candidates.push([st.tx, st.tz], [-st.tx, -st.tz]);
      }
      // Also sweep 12 compass directions around the street intersection for wide squares like Domplein!
      for (let k = 0; k < 12; k++) {
        const ang = (k / 12) * Math.PI * 2;
        candidates.push([Math.sin(ang), Math.cos(ang)]);
      }

      for (const [cx, cz] of candidates) {
        const clr = clearDist(rx, rz, cx, cz);
        const align = cx * fx + cz * fz; // -1..+1 alignment with requested heading
        const score = clr + align * 4.5;
        if (clr >= 10.0 && score > bestScore) {
          bestScore = score;
          bestYaw = Math.atan2(cx, cz);
        }
      }
    }

    const nfx = Math.sin(bestYaw);
    const nfz = Math.cos(bestYaw);
    const deck = this.bridges?.heightAt?.(rx, rz, nfx, nfz);
    this.rider.x = rx;
    this.rider.z = rz;
    this.rider.y = Math.max(this.groundY(rx, rz), deck ?? -Infinity) + 0.085;
    this.rider.yaw = bestYaw;
    this._refreshRiderContext(0, 0.016);
  }

  /**
   * Places the rider at any geographic coordinate & compass heading (e.g. clicking a neighborhood or GPX pin!)
   * and optionally plays a cinematic 1.15s swoop from the aerial overlook down into the handlebars.
   */
  spawnAtLatLon(lat, lon, headingDeg = 155, swoop = true) {
    if (!this.terrain) return;
    const [wx, wz] = this.project([lat, lon]);
    const headRad = (headingDeg * Math.PI) / 180;
    const fx = Math.sin(headRad);
    const fz = -Math.cos(headRad);
    const yaw = Math.atan2(fx, fz);
    const deck = this.bridges?.heightAt?.(wx, wz, fx, fz);
    const wy = Math.max(this.groundY(wx, wz), deck ?? -Infinity) + 0.085;

    const fromCamPos = this.camera.position.clone();
    const fromQuat = this.camera.quaternion.clone();

    this.rider.x = wx;
    this.rider.y = wy;
    this.rider.z = wz;
    this.rider.yaw = yaw;
    this.rider.speedMps = 0;
    this.rider.steerInput = 0;
    this.rider.lean = 0;
    this.rider.slopePitch = 0;

    this._snapRiderToOpenStreetCanyon();
    this._refreshRiderContext(0, 0.016);

    if (swoop) {
      this.setCameraMode('pov', false);
      this.swoopAnim = {
        startPos: fromCamPos,
        startQuat: fromQuat,
        elapsed: 0,
        duration: 1.15,
      };
      this.wakeRender(2.4);
    } else {
      this.snapCamera = true;
      if (this.cameraMode === 'pov') {
        this._applyPovCamera();
      }
      this.wakeRender(1.6);
    }
  }

  setTouchControls({ pedal = 0, brake = false, steer = 0 }) {
    this.touchInput.pedal = pedal;
    this.touchInput.brake = brake;
    this.touchInput.steer = steer;
    if (pedal || brake || steer) this.wakeRender(1.0);
  }

  setCameraMode(mode, instant = false) {
    this.cameraMode = mode;
    this.chaseOrbitYaw = 0;
    this.chaseOrbitPitch = 0.21;
    this.swoopAnim = null;
    this.wakeRender(2.2);

    const targetFov = mode === 'pov' ? 60 : mode === 'overlook' || mode === 'overview' ? 46 : 50;
    if (this.camera.fov !== targetFov) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }

    if (this.cockpit) {
      this.cockpit.mesh.visible = mode === 'pov';
    }

    if (mode === 'overview' || mode === 'overlook') {
      this.controls.enabled = true;
      if (this.cyclist) this.cyclist.mesh.visible = true;
      const focusX = mode === 'overlook' && this.domtorenMesh ? this.domtorenMesh.position.x : this.rider.x;
      const focusZ = mode === 'overlook' && this.domtorenMesh ? this.domtorenMesh.position.z : this.rider.z;
      const focusY = this.groundY(focusX, focusZ);
      const span = mode === 'overlook'
        ? 620
        : Math.max(280, Math.min(1800, Math.max(this.terrain.widthM, this.terrain.depthM) * 0.32));
      this.controls.target.set(focusX, focusY + 12, focusZ);
      this.camera.position.set(focusX - span * 0.38, focusY + span * 0.54, focusZ + span * 0.58);
      this.controls.update();
    } else if (mode === 'pov') {
      this.controls.enabled = false;
      if (this.cyclist) this.cyclist.mesh.visible = false;
      if (instant) {
        this._applyPovCamera();
      }
    } else {
      this.controls.enabled = false;
      if (this.cyclist) this.cyclist.mesh.visible = true;
      if (instant) {
        const fx = Math.sin(this.rider.yaw);
        const fz = Math.cos(this.rider.yaw);
        this.camera.position.set(
          this.rider.x - fx * this.chaseDist,
          this.rider.y + 2.15,
          this.rider.z - fz * this.chaseDist
        );
        this.camera.lookAt(this.rider.x + fx * 8, this.rider.y + 1.25, this.rider.z + fz * 8);
      }
    }
  }

  _applyPovCamera() {
    const fx = Math.sin(this.rider.yaw);
    const fz = Math.cos(this.rider.yaw);
    const eyeX = this.rider.x + fx * 0.18;
    const eyeY = this.rider.y + 1.56;
    const eyeZ = this.rider.z + fz * 0.18;
    this.camera.position.set(eyeX, eyeY, eyeZ);

    const lookYaw = this.rider.yaw + this.chaseOrbitYaw;
    const pitch = this.rider.slopePitch * 0.65 - (this.chaseOrbitPitch - 0.21) * 0.75 - 0.045;
    const look = new THREE.Vector3(
      eyeX + Math.sin(lookYaw) * Math.cos(pitch) * 28,
      eyeY + Math.sin(pitch) * 28,
      eyeZ + Math.cos(lookYaw) * Math.cos(pitch) * 28
    );
    this.camera.up.set(Math.sin(this.rider.lean * 0.35), Math.cos(this.rider.lean * 0.35), 0);
    this.camera.lookAt(look);
    this.camera.up.set(0, 1, 0);
  }

  jumpToHotspot(hs) {
    if (!this.route) return;
    this.setProgressIndex(hs.pointIdx);
    this.wakeRender(2.0);
    if (this.cameraMode === 'overview' || this.cameraMode === 'overlook') {
      this.controls.target.set(this.rider.x, this.rider.y, this.rider.z);
      this.camera.position.set(this.rider.x + 110, this.rider.y + 85, this.rider.z + 130);
      this.controls.update();
    }
  }

  setProgressIndex(idxFloat) {
    if (!this.route || !this.routeCurve) return;
    const prevU = this.progressU;
    const maxIdx = Math.max(1, this.route.points.length - 1);
    this.progressU = Math.max(0, Math.min(0.9995, idxFloat / maxIdx));
    const movedMeters = (this.progressU - prevU) * this.route.totalDistM;
    this._syncCyclistToCurve(movedMeters, 0.016);
    if (Math.abs(movedMeters) > 25) {
      this.snapCamera = true;
      if ((this.cameraMode === 'overview' || this.cameraMode === 'overlook') && this.cyclist) {
        const shift = this.cyclist.mesh.position.clone().sub(this.controls.target);
        this.controls.target.add(shift);
        this.camera.position.add(shift);
      }
    }
    this.wakeRender(1.0);
  }

  getProgressIndex() {
    if (!this.route) return 0;
    return this.progressU * (this.route.points.length - 1);
  }

  _getRiderPose(u) {
    const cu = Math.max(0, Math.min(0.9995, u));
    const pt = this.routeCurve.getPoint(cu);
    const tan = this.routeCurve.getTangent(cu);
    const fwd = new THREE.Vector3(tan.x, 0, tan.z).normalize();
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);

    const pos = pt.clone().addScaledVector(right, this.lateralOffsetM);
    const groundY = (this.terrain.worldXZToElevation(pos.x, pos.z) - this.terrain.minEle) * this.exag;
    const deck = this.bridges.heightAt(pos.x, pos.z, fwd.x, fwd.z);
    pos.y = Math.max(pt.y, groundY, deck ?? -Infinity) + 0.085;

    const tanAhead = this.routeCurve.getTangent(Math.min(0.9999, cu + 0.003));
    const crossY = tan.x * tanAhead.z - tan.z * tanAhead.x;
    const slopePitch = Math.atan2(tan.y, Math.hypot(tan.x, tan.z) || 1);

    return { pos, fwd, right, slopePitch, curvature: crossY };
  }

  /** Syncs rider state onto the GPX curve (used by Auto-Cruise GPX, Hotspot jumps, and Elevation Scrubbing). */
  _syncCyclistToCurve(movedMeters = 0, dt = 0.016) {
    if (!this.cyclist || !this.routeCurve) return;
    const pose = this._getRiderPose(this.progressU);
    const yaw = Math.atan2(pose.fwd.x, pose.fwd.z);

    this.rider.x = pose.pos.x;
    this.rider.y = pose.pos.y;
    this.rider.z = pose.pos.z;
    this.rider.yaw = yaw;
    this.rider.slopePitch = pose.slopePitch;
    this.rider.speedMps = dt > 0 ? movedMeters / dt : 0;

    const speedFactor = Math.min(1.5, Math.abs(movedMeters) / Math.max(0.001, dt * 8));
    this.rider.lean = Math.max(-0.34, Math.min(0.34, -pose.curvature * 1.8 * speedFactor));
    this.rider.steerInput = -pose.curvature * 1.2;

    this._refreshRiderContext(movedMeters, dt);
  }

  /** Updates 3D cyclist mesh, street lookup, GPX turn-by-turn cue, stem computer, sun shadows & 3DBAG streaming. */
  _refreshRiderContext(movedMeters = 0, dt = 0.016) {
    if (!this.terrain) return;
    const fx = Math.sin(this.rider.yaw);
    const fz = Math.cos(this.rider.yaw);
    const pos = new THREE.Vector3(this.rider.x, this.rider.y, this.rider.z);
    const fwd = new THREE.Vector3(fx, 0, fz);

    if (this.cyclist) {
      this.cyclist.mesh.position.copy(pos);
      this.cyclist.mesh.rotation.set(0, this.rider.yaw, 0);
      this.cyclist.mesh.rotateX(-this.rider.slopePitch * 0.75);
      this.cyclist.advance(movedMeters, this.rider.lean, dt);
    }

    if (this.streetIndex) {
      const st = this.streetIndex.lookup(this.rider.x, this.rider.z);
      if (st.name) this.rider.streetName = st.name;
      this.rider.isBrick = st.isBrick;
      this.rider.isCycleway = st.isCycleway;
    }

    if (this.routeWorld?.length) {
      const gpx = computeGpxGuidance(
        this.rider.x,
        this.rider.z,
        this.rider.yaw,
        this.routeWorld,
        this.route?.stepM || 10
      );
      this.rider.navCue = gpx.cue;
      this.rider.onRoute = gpx.onRoute;
      this.rider.nearestRouteIdx = gpx.nearestIdx;
    }

    this.cockpit?.update({
      dt,
      speedMps: this.rider.speedMps,
      steerInput: this.rider.steerInput,
      braking: this.keys.has('KeyS') || this.keys.has('ArrowDown') || this.touchInput.brake,
      cobbleFactor: this.rider.isBrick ? 1.0 : 0.15,
      streetName: this.rider.streetName,
      navCue: this.rider.navCue,
    });

    this._placeSun({ pos, fwd });
    this.vegetation.updateLod(pos.x, pos.z);
    this.vegetation.updateGrass(pos.x + fx * 12, pos.z + fz * 12);
    this._requestMeasuredBuildings(pos);
    this._requestLocalOsmDetail(pos);
    this._updateHdGroundTiles(pos);
    this.callbacks.onRiderUpdate?.(this.rider, this.traffic);
  }

  /** Moves the shadow area in whole shadow-map pixels, which stops shadow edges from shimmering. */
  _placeSun(pose) {
    const texel = (this.sunLight.shadow.camera.right * 2) / this.sunLight.shadow.mapSize.width;
    const c = pose.pos.clone().addScaledVector(pose.fwd, 45);
    const m = this._sunMatrix || (this._sunMatrix = new THREE.Matrix4());
    m.lookAt(this.sunOffset, new THREE.Vector3(), new THREE.Vector3(0, 1, 0));
    const inv = m.clone().invert();
    c.applyMatrix4(inv);
    c.x = Math.round(c.x / texel) * texel;
    c.y = Math.round(c.y / texel) * texel;
    c.applyMatrix4(m);
    this.sunLight.target.position.copy(c);
    this.sunLight.position.copy(c).add(this.sunOffset);
  }

  _requestMeasuredBuildings(pos) {
    if (!this.bag) return;
    if (this._bagPos && this._bagPos.gen === this.worldGeneration && this._bagPos.distanceTo(pos) < 45) return;
    this._bagPos = pos.clone();
    this._bagPos.gen = this.worldGeneration;
    const fx = Math.sin(this.rider.yaw);
    const fz = Math.cos(this.rider.yaw);
    const ahead = [140, 280].map((d) => new THREE.Vector3(pos.x + fx * d, pos.y, pos.z + fz * d));
    this.bag.request([pos, ...ahead]);
  }

  /**
   * Streams local OSM 0.6 street detail (shopfronts, crosswalks, parked bikes, street names)
   * on the fly whenever the rider pedals, free-roams, or scrubs into an un-detailed sector of a long GPX!
   */
  _requestLocalOsmDetail(pos) {
    if (!this.terrain || !this.recon?.fetchedOsmTileKeys || this.recon.isCityPack || this._osmStreamInFlight) return;
    if (
      this._lastOsmStreamPos &&
      this._lastOsmStreamPos.gen === this.worldGeneration &&
      this._lastOsmStreamPos.distanceTo(pos) < 135
    ) {
      return;
    }
    this._lastOsmStreamPos = pos.clone();
    this._lastOsmStreamPos.gen = this.worldGeneration;

    const { lat, lon } = this.terrain.worldToLatLon(pos.x, pos.z);
    const gen = this.worldGeneration;
    this._osmStreamInFlight = true;

    streamOsmDetailAroundLatLon(lat, lon, this.recon.fetchedOsmTileKeys)
      .then((detail) => {
        if (gen !== this.worldGeneration || !detail || !this.streamedDetailGroup) return;

        if (detail.osmRoads?.length && this.streetIndex) {
          this.streetIndex.addRoads(detail.osmRoads, this.project);
        }

        const newShops = (detail.shops || []).filter((s) => {
          const k = `${s.name}:${s.lat.toFixed(4)}:${s.lon.toFixed(4)}`;
          if (this._placedShopKeys.has(k)) return false;
          this._placedShopKeys.add(k);
          return true;
        });

        if (newShops.length && this.buildings?.wallGrid?.size) {
          this._streamedShopBatches = (this._streamedShopBatches || 0) + 1;
          if (this._streamedShopBatches <= (this.isPhone ? 2 : 5)) {
            this.streamedDetailGroup.add(
              buildShopfronts({
                shops: newShops.slice(0, 120),
                wallGrid: this.buildings.wallGrid,
                occ: this.occ,
                project: this.project,
                groundY: this.groundY,
                uNight: this.uNight,
              })
            );
          }
        }

        if (detail.crossings?.length) {
          this.streamedDetailGroup.add(
            buildStreetMarkings({
              recon: { roads: detail.osmRoads || this.recon.roads, crossings: detail.crossings },
              project: this.project,
              groundY: this.groundY,
              bridges: this.bridges,
              occ: this.occ,
              isSoftware: this.isSoftwareWebGL || this.isPhone,
            })
          );
        }

        if (detail.bikeParkings?.length) {
          this.streamedDetailGroup.add(
            buildParkedDutchBikes({
              bikeParkings: detail.bikeParkings,
              canalBikeSpots: [],
              project: this.project,
              groundY: this.groundY,
              occ: this.occ,
              maxBikes: 35,
            })
          );
        }

        this.wakeRender(1.0);
      })
      .catch(() => {
        /* ignore transient network errors */
      })
      .finally(() => {
        this._osmStreamInFlight = false;
      });
  }

  wakeRender(seconds = 1.6) {
    const dur = this.isSoftwareWebGL ? Math.min(seconds, 0.35) : seconds;
    this.activeRenderUntil = Math.max(this.activeRenderUntil || 0, performance.now() + dur * 1000);
  }

  /** Lowers the resolution step by step when a device can't keep up, so riding stays smooth. */
  _adaptQuality(frameMs) {
    if (this.isSoftwareWebGL || frameMs > 400) return;
    this.frameAvg = (this.frameAvg ?? 16) * 0.95 + frameMs * 0.05;
    this.frameCount = (this.frameCount || 0) + 1;
    if (this.frameCount < 90 || this.frameAvg < 30) return;
    this.frameCount = 0;
    this.frameAvg = 16;
    const pr = this.renderer.getPixelRatio();
    if (pr > 1) this._setPixelRatio(Math.max(1, pr - 0.35));
    else if (pr > 0.75) this._setPixelRatio(0.75);
  }

  _setPixelRatio(pr) {
    this.renderer.setPixelRatio(pr);
  }

  /** Projects a geographic [lat, lon] point to screen pixels { x, y, visible } for Overlook Map start pins. */
  projectLatLonToScreen(lat, lon, liftM = 14) {
    if (!this.terrain || !this.project) return { x: -999, y: -999, visible: false };
    const [wx, wz] = this.project([lat, lon]);
    const wy = this.groundY(wx, wz) + liftM;
    const v = new THREE.Vector3(wx, wy, wz).project(this.camera);
    if (v.z > 1 || v.z < -1) return { x: -999, y: -999, visible: false };
    return {
      x: (v.x * 0.5 + 0.5) * window.innerWidth,
      y: (-v.y * 0.5 + 0.5) * window.innerHeight,
      visible: Math.abs(v.x) < 0.96 && Math.abs(v.y) < 0.92,
    };
  }

  _renderFrame() {
    if (this.contextLost) return;
    if (this.route) {
      const focus = new THREE.Vector3(this.rider.x, this.rider.y, this.rider.z);
      const isOverlook = this.cameraMode === 'overview' || this.cameraMode === 'overlook';
      this.labels.update(this.camera, window.innerWidth, window.innerHeight, focus, isOverlook);
      if (isOverlook) {
        this.callbacks.onUpdateOverlookPins?.();
      }
    }
    this.renderer.render(this.scene, this.camera);
  }

  _animate() {
    requestAnimationFrame(this._animate);
    if (this.contextLost) return;
    const now = performance.now();
    const pedalKey = this.keys.has('KeyW') || this.keys.has('ArrowUp') || this.touchInput.pedal > 0;
    const brakeKey = this.keys.has('KeyS') || this.keys.has('ArrowDown') || this.touchInput.brake;
    const leftKey = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const rightKey = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    const hasInput =
      this.isPointerDragging ||
      pedalKey ||
      brakeKey ||
      leftKey ||
      rightKey ||
      Math.abs(this.touchInput.steer) > 0.02 ||
      Math.abs(this.rider.speedMps) > 0.05 ||
      Boolean(this.swoopAnim);

    if (hasInput) {
      this.wakeRender(1.2);
    } else if (this.isSoftwareWebGL && now > this.activeRenderUntil) {
      // On CPU software WebGL (headless QA), sleep when idle so page captures stay instantaneous
      this.lastTickMs = now;
      return;
    }

    const frameMs = now - this.lastTickMs;
    const dt = Math.min(0.05, frameMs / 1000);
    this.lastTickMs = now;
    this.uTime.value += dt;
    this._adaptQuality(frameMs);
    for (const m of this.windmills || []) m.userData.sails.rotation.z -= dt * 0.55;

    if (!this.route || !this.terrain || !this.routeCurve) {
      this._renderFrame();
      return;
    }

    // Advance living city traffic signals, cars, fellow cyclists & sidewalk pedestrians
    this.traffic?.update(dt, this.rider);

    // Gentle scenic orbit when on the Overlook start map and user is not dragging OrbitControls
    if (this.cameraMode === 'overlook' && !this.isPointerDragging) {
      const t = this.controls.target;
      const dx = this.camera.position.x - t.x;
      const dz = this.camera.position.z - t.z;
      const ang = dt * 0.045;
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      this.camera.position.x = t.x + dx * cos - dz * sin;
      this.camera.position.z = t.z + dx * sin + dz * cos;
    }

    // Free-Roam Bike Physics (steerable anywhere across Utrecht's streets, bridges & squares!)
    const steerCmd = (leftKey ? 1 : 0) - (rightKey ? 1 : 0) + this.touchInput.steer;
    const isManualControl = pedalKey || brakeKey || Math.abs(steerCmd) > 0.01;
    if (isManualControl && this.callbacks.onManualTakeover) {
      this.callbacks.onManualTakeover();
    }

    if (isManualControl || Math.abs(this.rider.speedMps) > 0.02) {
      const sprint = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
      const maxSpd = sprint ? 9.8 : 7.6; // ~27.4 km/h city/gravel cruise, 35 km/h sprint

      if (pedalKey) {
        const accel = this.rider.speedMps < 3.5 ? 5.2 : 3.4;
        this.rider.speedMps = Math.min(maxSpd, this.rider.speedMps + accel * dt);
      } else if (brakeKey) {
        if (this.rider.speedMps > 0.15) {
          this.rider.speedMps = Math.max(0, this.rider.speedMps - 10.5 * dt);
        } else {
          this.rider.speedMps = Math.max(-1.6, this.rider.speedMps - 2.8 * dt);
        }
      } else {
        // Natural Dutch bike coasting roll
        const drag = 1.35 * dt;
        if (Math.abs(this.rider.speedMps) <= drag) this.rider.speedMps = 0;
        else this.rider.speedMps -= Math.sign(this.rider.speedMps) * drag;
      }

      // Speed-adaptive handlebar steering + banking lean
      this.rider.steerInput += (steerCmd - this.rider.steerInput) * Math.min(1, dt * 10);
      const speedNorm = Math.min(1, Math.abs(this.rider.speedMps) / 2.2);
      const turnRate = (1.65 - Math.min(0.65, Math.abs(this.rider.speedMps) * 0.06)) * Math.max(0.32, speedNorm);
      const dirSign = this.rider.speedMps >= -0.05 ? 1 : -1;
      this.rider.yaw += this.rider.steerInput * turnRate * dirSign * dt;
      this.rider.lean = -this.rider.steerInput * Math.min(0.26, Math.abs(this.rider.speedMps) * 0.032);

      const stepDist = this.rider.speedMps * dt;
      if (Math.abs(stepDist) > 1e-5) {
        const fx = Math.sin(this.rider.yaw);
        const fz = Math.cos(this.rider.yaw);
        const desiredX = this.rider.x + fx * stepDist;
        const desiredZ = this.rider.z + fz * stepDist;

        const resolved = resolveRiderStep({
          x: this.rider.x,
          z: this.rider.z,
          nx: desiredX,
          nz: desiredZ,
          radius: 0.62,
          wallGrid: this.buildings?.wallGrid,
          occ: this.occ,
          bridges: this.bridges,
        });

        const actualMoved = Math.hypot(resolved.x - this.rider.x, resolved.z - this.rider.z) * Math.sign(stepDist);
        const prevY = this.rider.y;
        this.rider.x = resolved.x;
        this.rider.z = resolved.z;

        const deck = this.bridges.heightAt(this.rider.x, this.rider.z, fx, fz);
        const gY = this.groundY(this.rider.x, this.rider.z);
        this.rider.y = Math.max(gY, deck ?? -Infinity) + 0.085;

        if (Math.abs(actualMoved) > 0.02) {
          const pitchSample = Math.atan2(this.rider.y - prevY, Math.abs(actualMoved));
          this.rider.slopePitch += (Math.max(-0.22, Math.min(0.22, pitchSample)) - this.rider.slopePitch) * Math.min(1, dt * 8);
        }

        this._refreshRiderContext(actualMoved, dt);

        // If riding on the GPX route, keep elevation scrubber synced automatically!
        if (this.rider.onRoute && this.rider.nearestRouteIdx != null && this.route?.points?.length > 1) {
          this.progressU = this.rider.nearestRouteIdx / (this.route.points.length - 1);
          this.callbacks.onScrubPoint?.(this.rider.nearestRouteIdx);
        }
      } else {
        this.cockpit?.update({
          dt,
          speedMps: 0,
          steerInput: this.rider.steerInput,
          braking: brakeKey,
          cobbleFactor: 0,
          streetName: this.rider.streetName,
          navCue: this.rider.navCue,
        });
      }
    }

    // Camera positioning (Overlook/Map, Cinematically Swooping into Handlebars, Handlebars POV, or Chase 3D)
    if (this.cameraMode === 'overview' || this.cameraMode === 'overlook') {
      this.controls.update();
    } else if (this.swoopAnim) {
      this.swoopAnim.elapsed += dt;
      const rawT = Math.min(1, this.swoopAnim.elapsed / this.swoopAnim.duration);
      const ease = 1 - (1 - rawT) ** 3;
      this._applyPovCamera();
      const targetPos = this.camera.position.clone();
      const targetQuat = this.camera.quaternion.clone();
      this.camera.position.lerpVectors(this.swoopAnim.startPos, targetPos, ease);
      this.camera.quaternion.slerpQuaternions(this.swoopAnim.startQuat, targetQuat, ease);
      if (rawT >= 1) this.swoopAnim = null;
    } else if (this.cameraMode === 'pov') {
      this._applyPovCamera();
    } else {
      const baseYaw = this.rider.yaw + this.chaseOrbitYaw;
      const horizDist = Math.cos(this.chaseOrbitPitch) * this.chaseDist;
      const vertDist = Math.sin(this.chaseOrbitPitch) * this.chaseDist + 0.98;

      const desiredCam = new THREE.Vector3(
        this.rider.x - Math.sin(baseYaw) * horizDist,
        this.rider.y + vertDist,
        this.rider.z - Math.cos(baseYaw) * horizDist
      );
      const groundAtCam =
        (this.terrain.worldXZToElevation(desiredCam.x, desiredCam.z) - this.terrain.minEle) * this.exag;
      desiredCam.y = Math.max(desiredCam.y, groundAtCam + 0.88);

      if (this.buildings?.wallGrid.size) {
        const ax = this.rider.x;
        const az = this.rider.z;
        const rx = desiredCam.x - ax;
        const rz = desiredCam.z - az;
        const cell = 12;
        const gx0 = Math.floor(Math.min(ax, desiredCam.x) / cell);
        const gx1 = Math.floor(Math.max(ax, desiredCam.x) / cell);
        const gz0 = Math.floor(Math.min(az, desiredCam.z) / cell);
        const gz1 = Math.floor(Math.max(az, desiredCam.z) / cell);
        let minT = 1.0;

        for (let gz = gz0; gz <= gz1; gz++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            const segs = this.buildings.wallGrid.get(`${gx}:${gz}`);
            if (!segs) continue;
            for (let s = 0; s < segs.length; s++) {
              const seg = segs[s];
              if (seg.owner.dead || desiredCam.y > seg.yTop + 0.35) continue;
              const sx = seg.bx - seg.ax;
              const sz = seg.bz - seg.az;
              const denom = rx * sz - rz * sx;
              if (Math.abs(denom) < 1e-6) continue;
              const cax = seg.ax - ax;
              const caz = seg.az - az;
              const t = (cax * sz - caz * sx) / denom;
              const u = (cax * rz - caz * rx) / denom;
              if (t > 0.04 && t < minT && u >= -0.02 && u <= 1.02) {
                minT = t;
              }
            }
          }
        }

        if (minT < 1.0) {
          const safeT = Math.max(0.32, minT - 0.12);
          desiredCam.x = ax + rx * safeT;
          desiredCam.z = az + rz * safeT;
        }
      }

      this.camera.position.lerp(desiredCam, this.snapCamera ? 1 : Math.min(1, dt * 10));
      this.snapCamera = false;

      const fx = Math.sin(this.rider.yaw);
      const fz = Math.cos(this.rider.yaw);
      const lookTarget = new THREE.Vector3(
        this.rider.x + fx * 5.2,
        this.rider.y + 1.28 + this.rider.slopePitch * 2.2,
        this.rider.z + fz * 5.2
      );
      this.camera.lookAt(lookTarget);
    }

    this._renderFrame();
  }
}
