import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { SURFACE_CATEGORIES } from './recon.js';
import { lonToTileX, latToTileY, isInsideNetherlandsInterior, loadTileBatchImages } from './terrain.js';
import { createGravelCyclist } from './cyclist.js';
import { BagStreamer, BuildingField } from './buildings.js';
import { buildParkedCars } from './cars.js';
import { buildWindmill, LandmarkLabels } from './landmarks.js';
import { GLSL_BUMP_HELPER } from './materials.js';
import { Occupancy } from './occupancy.js';
import { Vegetation } from './vegetation.js';
import { Bridges, buildRails, buildWater, densify, roundCorners } from './waterways.js';

const fract = (x) => x - Math.floor(x);

export class GravelReconScene {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      stencil: true,
      powerPreference: 'high-performance',
    });

    const gl = this.renderer.getContext();
    const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
    const gpuStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
    this.isSoftwareWebGL = /SwiftShader|llvmpipe|Software/i.test(gpuStr);

    // Phones get the same world with fewer blades of grass and far trees
    this.isPhone = window.matchMedia('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) < 600;
    this.renderer.setPixelRatio(this.isSoftwareWebGL ? 1 : Math.min(window.devicePixelRatio || 1, this.isPhone ? 1.5 : 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = !this.isSoftwareWebGL;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xb8d4ee);
    this.scene.fog = new THREE.FogExp2(0xcbdbe9, 0.00018);

    this.camera = new THREE.PerspectiveCamera(
      50,
      window.innerWidth / window.innerHeight,
      0.35,
      36000
    );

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

    this._setupSkyDome();
    this._setupLights();
    this._rebuildSkyEnvironmentIBL();
    this._setupPostProcessing();

    this.uTime = { value: 0 };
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

    this.visualStyle = 'daylight';
    this.cameraMode = 'chase';

    this.routeCurve = null;
    this.progressU = 0;
    this.lateralOffsetM = 0;
    this.chaseOrbitYaw = 0;
    this.chaseOrbitPitch = 0.21;
    this.chaseDist = 5.2;

    this.cyclist = null;
    this.hotspotBeacons = [];
    this.keys = new Set();
    this.isPointerDragging = false;
    this.lastPtr = { x: 0, y: 0 };
    this.downPtr = { x: 0, y: 0 };

    this.raycaster = new THREE.Raycaster();
    this.lastTickMs = performance.now();
    this.activeRenderUntil = performance.now() + 4500;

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
    this.sunLight.shadow.mapSize.width = 2048;
    this.sunLight.shadow.mapSize.height = 2048;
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
  }

  /**
   * Ground-Truth Ambient Occlusion (GTAO) Post-Processing on Hardware GPUs:
   * Anchors every building corner, curb step, parked car, tree base, and cyclist wheel with rich contact depth!
   */
  _setupPostProcessing() {
    this.composer = null;
    if (this.isSoftwareWebGL) return;
    try {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const pr = this.renderer.getPixelRatio();
      // The canvas' own antialiasing does not apply to post-processing, so ask for it here:
      // without `samples`, every roof line and leaf shows staircase edges.
      const target = new THREE.WebGLRenderTarget(w * pr, h * pr, {
        type: THREE.HalfFloatType,
        samples: 4,
        stencilBuffer: true,
      });
      const composer = new EffectComposer(this.renderer, target);
      composer.addPass(new RenderPass(this.scene, this.camera));

      const gtaoPass = new GTAOPass(this.scene, this.camera, w, h);
      gtaoPass.output = GTAOPass.OUTPUT.Default;
      gtaoPass.blendIntensity = 0.82;
      // The occlusion pre-pass ignores leaf cut-outs and would draw grey squares around every tree
      const hideLinesAndPoints = gtaoPass._overrideVisibility.bind(gtaoPass);
      gtaoPass._overrideVisibility = () => {
        hideLinesAndPoints();
        this.scene.traverse((o) => {
          if (o.userData.noAO && o.visible) {
            o.visible = false;
            gtaoPass._visibilityCache.push(o);
          }
        });
      };
      gtaoPass.updateGtaoMaterial({
        radius: 0.65,
        distanceExponent: 1.4,
        thickness: 1.2,
        scale: 0.9,
        samples: 12,
        distanceFallOff: 1.0,
      });
      composer.addPass(gtaoPass);
      const output = new OutputPass();
      // Soft leaf edges leave partial alpha behind; without this the page shows through as a white halo
      output.material.fragmentShader = output.material.fragmentShader.replace(/}\s*$/, 'gl_FragColor.a = 1.0;\n}');
      composer.addPass(output);

      this.gtaoPass = gtaoPass;
      this.composer = composer;
    } catch {
      this.composer = null;
    }
  }

  _bindEvents() {
    window.addEventListener('resize', () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
      if (this.composer) {
        this.composer.setSize(w, h);
        this.gtaoPass?.setSize?.(w, h);
      }
      this.wakeRender(1.0);
    });

    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      this.downPtr = { x: e.clientX, y: e.clientY };
      this.lastPtr = { x: e.clientX, y: e.clientY };
      if (this.cameraMode !== 'overview') {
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

  loadWorld(route, terrain, recon) {
    this._clearWorld();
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
    this.roadLines = (recon.roads || []).map((r) => {
      const pts = r.coords.map(this.project);
      const xs = pts.map((p) => p[0]);
      const zs = pts.map((p) => p[1]);
      return { pts, x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
    });
    this.bridges = new Bridges(recon.roads || [], this.project, this.groundY);
    this._buildOccupancy();

    this._buildOrthoTerrainMesh();
    this.worldGroup.add(
      buildWater({ recon, project: this.project, groundY: this.groundY, occ: this.occ, terrain, uTime: this.uTime })
    );
    this._build3DStreetNetwork();
    const decks = this.bridges.buildStructures((r) => (r.isPaved ? this._sidewalkWidth(r) : 0.2));
    if (decks) this.worldGroup.add(decks);
    const rails = buildRails({ rails: recon.rails, project: this.project, groundY: this.groundY, occ: this.occ });
    if (rails) this.worldGroup.add(rails);
    this._buildRouteSurfaceAndGuide();
    this._buildLandmarks();

    this.buildings = new BuildingField({ terrain, exag: this.exag, maxBuildings: this.isSoftwareWebGL ? 2500 : 8500 });
    this.buildings.load(
      recon.buildings || [],
      this.windmills.map((m) => ({ x: m.position.x, z: m.position.z, r: 8 }))
    );
    this.scene.add(this.buildings.group);
    const mid = route.points[Math.floor(route.points.length / 2)];
    this.bag = isInsideNetherlandsInterior(mid.lat, mid.lon)
      ? new BagStreamer(this.buildings, terrain, () => this.wakeRender(0.6))
      : null;

    this._buildRoadsideMarkersAndGates();
    this._buildStreetLife();
    this.vegetation.plant({
      recon, terrain, project: this.project, groundY: this.groundY, occ: this.occ,
      routeAt: (u) => this._routeAt(u), totalM: route.totalDistM,
    });

    this.cyclist = createGravelCyclist();
    this.worldGroup.add(this.cyclist.mesh);

    this.applyVisualStyle(this.visualStyle);
    this.progressU = 0;
    this.setProgressIndex(0);
    this.setCameraMode('chase', true);
  }

  _clearWorld() {
    this.hotspotBeacons = [];
    this.lastHdCenterKey = '';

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
    if (!this.terrain || this.visualStyle === 'xray') return;
    if (this._hdDebounceTimer) clearTimeout(this._hdDebounceTimer);
    const targetPos = worldPos.clone();
    this._hdDebounceTimer = setTimeout(() => this._flushHdGroundTiles(targetPos), 320);
  }

  _flushHdGroundTiles(worldPos) {
    if (!this.terrain || this.visualStyle === 'xray') return;

    const { lat, lon } = this.terrain.worldToLatLon(worldPos.x, worldPos.z);
    const tryPdok = isInsideNetherlandsInterior(lat, lon);
    const z = tryPdok && !this.isSoftwareWebGL ? 19 : 18;
    const radius = z === 19 ? 2 : 1; // 5x5 z19 (12cm/px) on real GPUs in NL; fast 9-tile 3x3 z18 on software/global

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
    if (this.hdTileCache.size > 95) {
      for (const [key, entry] of this.hdTileCache.entries()) {
        if (activeKeys.has(key)) continue;
        if (entry.mesh) {
          this.hdTilesGroup.remove(entry.mesh);
          entry.mesh.geometry?.dispose?.();
          entry.mesh.material?.map?.dispose?.();
          entry.mesh.material?.dispose?.();
        }
        this.hdTileCache.delete(key);
        if (this.hdTileCache.size <= 65) break;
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

    const pos = [];
    const uvs = []; // x: -2..+2 (-2..-1 left stoep, -1..+1 carriageway, +1..+2 right stoep), y: meters along
    const kinds = []; // 0=main asphalt w/ dashes, 1=Dutch brick klinkers residential, 2=red Dutch cycleway, 3=service asphalt
    const idx = []; // carriageway
    const sideIdx = []; // curbs and sidewalks
    let vBase = 0;

    for (const r of roads) {
      if (!r.coords || r.coords.length < 2) continue;
      if (!r.bridge && (!r.isPaved || (r.cls === 'path' && r.subcls !== 'cycleway'))) continue;

      const isCycle = r.subcls === 'cycleway';
      const isMain = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(r.cls);
      const isResidentialStreet = r.cls === 'minor' || r.subcls === 'living_street';
      const kindId = isCycle ? 2.0 : isMain ? 0.0 : isResidentialStreet ? 1.0 : 3.0;

      const hw = (r.widthM || 5.0) * 0.5;
      const hasSidewalk = isResidentialStreet || r.cls === 'secondary' || r.cls === 'tertiary';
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
      if (vBase > (this.isSoftwareWebGL ? 85000 : 240000)) break;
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
               // Authentic Dutch Red-Brown Brick Street (Straatklinkers) on residential/living streets!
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
               // Dutch Red-Oxide Cycleway (Fietspad) with crisp white edge stripes
               col = vec3(0.50, 0.23, 0.20) * (0.92 + grain * 0.15 - tireTrack * 0.08);
               float edgeStripe = smoothstep(0.83, 0.86, cd) * (1.0 - smoothstep(0.90, 0.93, cd));
               col = mix(col, vec3(0.91, 0.91, 0.89), edgeStripe * 0.78);
               pStRough = 0.76 - tireTrack * 0.16;
               pStBump = grain * 0.4;
             } else {
               // Weathered Dark European Asphalt + Tire Polish + Center Line Dashes
               col = vec3(0.21, 0.22, 0.24) * (0.90 + grain * 0.18 + macroVar * 0.08);
               col *= (1.0 - tireTrack * 0.11) * gutterAO;
               pStRough = 0.82 - tireTrack * 0.24; // specular sky road-sheen in wheel tracks!
               pStBump = grain * 0.45;
               if (vStKind < 0.5) {
                 float dash = step(0.48, fract(al / 8.0)) * (1.0 - smoothstep(0.0, 0.028, cd));
                 col = mix(col, vec3(0.89, 0.90, 0.88), dash * 0.80);
               }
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
    Object.assign(stMat, { stencilWrite: true, stencilRef: 1, stencilZPass: THREE.ReplaceStencilOp });
    Object.assign(sideMat, { stencilWrite: true, stencilRef: 1, stencilFunc: THREE.NotEqualStencilFunc });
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
    for (const b of recon.buildings || []) occ.addPolygon('building', ring(b.outer), (b.holes || []).map(ring));
    const line = (coords, kind, half) => {
      const p = coords.map(this.project);
      for (let i = 1; i < p.length; i++) occ.addSegment(kind, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1], half);
    };
    for (const r of recon.roads || []) {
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
      const light = new THREE.MeshStandardMaterial({ color: 0xc9ced0, roughness: 0.3 });
      const o = new THREE.Object3D();
      for (const [geo, mat] of [[pole, metal], [arm, metal], [head, light]]) {
        const m = new THREE.InstancedMesh(geo, mat, lamps.length);
        lamps.forEach((lp, i) => {
          o.position.set(lp.x, lp.y, lp.z);
          o.rotation.y = lp.rotY;
          o.updateMatrix();
          m.setMatrixAt(i, o.matrix);
        });
        m.castShadow = true;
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
    this.labels?.set(this.recon.landmarks || [], (lm) => {
      const [x, z] = this.project([lm.lat, lm.lon]);
      const above = lm.heightM || { church: 24, windmill: 19, castle: 16, tower: 28, station: 9 }[lm.kind] || 8;
      return { x, y: this.groundY(x, z) + above + 3, z };
    });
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
    } else if (styleKey === 'golden') {
      this.terrainMesh.material = this.daylightTerrainMat;
      this.hdTilesGroup.visible = true;
      if (this.streetMesh) this.streetMesh.visible = true;
      if (this.roadUniforms) this.roadUniforms.uXray.value = 0.0;
      this.skyUniforms.uZenith.value.setHex(0x325b8c);
      this.skyUniforms.uHorizon.value.setHex(0xedb782);
      this.skyUniforms.uSunColor.value.setHex(0xffb469);
      this.scene.fog.color.setHex(0xe3bf98);
      this.sunOffset.set(-185, 68, -110);
      this.sunLight.color.setHex(0xffcca0);
      this.sunLight.intensity = 3.0;
    } else {
      this.terrainMesh.material = this.daylightTerrainMat;
      this.hdTilesGroup.visible = true;
      if (this.streetMesh) this.streetMesh.visible = true;
      if (this.roadUniforms) this.roadUniforms.uXray.value = 0.0;
      this.skyUniforms.uZenith.value.setHex(0x3772ba);
      this.skyUniforms.uHorizon.value.setHex(0xcfe0ef);
      this.skyUniforms.uSunColor.value.setHex(0xfff4de);
      this.scene.fog.color.setHex(0xcbdbe9);
      this.sunOffset.set(-135, 145, -105);
      this.sunLight.color.setHex(0xfff1da);
      this.sunLight.intensity = 2.9;
    }
    this.skyUniforms.uSunDir.value.copy(this.sunOffset).normalize();
    this._rebuildSkyEnvironmentIBL();
    this.wakeRender(1.6);
  }

  setCameraMode(mode, instant = false) {
    this.cameraMode = mode;
    this.chaseOrbitYaw = 0;
    this.chaseOrbitPitch = 0.21;
    this.wakeRender(1.8);

    if (mode === 'overview') {
      this.controls.enabled = true;
      if (this.cyclist) this.cyclist.mesh.visible = true;
      const pose = this._getRiderPose(this.progressU);
      const span = Math.max(300, Math.min(2000, Math.max(this.terrain.widthM, this.terrain.depthM) * 0.34));
      this.controls.target.copy(pose.pos);
      this.camera.position.set(pose.pos.x + span * 0.34, pose.pos.y + span * 0.44, pose.pos.z + span * 0.52);
      this.controls.update();
    } else if (mode === 'pov') {
      this.controls.enabled = false;
      if (this.cyclist) this.cyclist.mesh.visible = false;
    } else {
      this.controls.enabled = false;
      if (this.cyclist) this.cyclist.mesh.visible = true;
      if (instant) {
        const pose = this._getRiderPose(this.progressU);
        this.camera.position.set(
          pose.pos.x - pose.fwd.x * this.chaseDist,
          pose.pos.y + 2.15,
          pose.pos.z - pose.fwd.z * this.chaseDist
        );
        this.camera.lookAt(pose.pos.x + pose.fwd.x * 8, pose.pos.y + 1.25, pose.pos.z + pose.fwd.z * 8);
      }
    }
  }

  jumpToHotspot(hs) {
    if (!this.route) return;
    this.setProgressIndex(hs.pointIdx);
    this.wakeRender(2.0);
    if (this.cameraMode === 'overview') {
      const pose = this._getRiderPose(this.progressU);
      this.controls.target.copy(pose.pos);
      this.camera.position.set(pose.pos.x + 110, pose.pos.y + 85, pose.pos.z + 130);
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
      this.snapCamera = true; // jump along instead of flying over
      if (this.cameraMode === 'overview' && this.cyclist) {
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

  _syncCyclistToCurve(movedMeters = 0, dt = 0.016) {
    if (!this.cyclist || !this.routeCurve) return;
    const pose = this._getRiderPose(this.progressU);
    this.cyclist.mesh.position.copy(pose.pos);

    const yaw = Math.atan2(pose.fwd.x, pose.fwd.z);
    this.cyclist.mesh.rotation.set(0, yaw, 0);
    this.cyclist.mesh.rotateX(-pose.slopePitch * 0.75);

    const speedFactor = Math.min(1.5, Math.abs(movedMeters) / Math.max(0.001, dt * 8));
    const lean = Math.max(-0.34, Math.min(0.34, -pose.curvature * 1.8 * speedFactor));
    this.cyclist.advance(movedMeters, lean, dt);

    this._placeSun(pose);
    this.vegetation.updateLod(pose.pos.x, pose.pos.z);
    this.vegetation.updateGrass(pose.pos.x + pose.fwd.x * 12, pose.pos.z + pose.fwd.z * 12);
    this._requestMeasuredBuildings(pose.pos);
    this._updateHdGroundTiles(pose.pos);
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
    const ahead = [180, 360, 540].map((d) => this.routeCurve.getPoint(Math.min(0.9995, this.progressU + d / this.route.totalDistM)));
    this.bag.request([pos, ...ahead]);
  }

  wakeRender(seconds = 1.6) {
    this.activeRenderUntil = Math.max(this.activeRenderUntil || 0, performance.now() + seconds * 1000);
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
    else if (this.gtaoPass?.enabled) this.gtaoPass.enabled = false;
    else if (pr > 0.75) this._setPixelRatio(0.75);
  }

  _setPixelRatio(pr) {
    this.renderer.setPixelRatio(pr);
    this.composer?.setPixelRatio(pr);
  }

  _renderFrame() {
    if (this.route) {
      const focus = this.cyclist?.mesh.position || this.camera.position;
      this.labels.update(this.camera, window.innerWidth, window.innerHeight, focus, this.cameraMode === 'overview');
    }
    if (this.composer) {
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  _animate() {
    requestAnimationFrame(this._animate);
    const now = performance.now();
    const hasInput =
      this.isPointerDragging ||
      this.keys.has('KeyW') ||
      this.keys.has('ArrowUp') ||
      this.keys.has('KeyS') ||
      this.keys.has('ArrowDown') ||
      this.keys.has('KeyA') ||
      this.keys.has('ArrowLeft') ||
      this.keys.has('KeyD') ||
      this.keys.has('ArrowRight');

    if (hasInput) {
      this.wakeRender(1.0);
    } else if (now > this.activeRenderUntil) {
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

    let manualMeters = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) {
      manualMeters = 13.5 * dt;
    } else if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) {
      manualMeters = -11.0 * dt;
    }

    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) {
      this.lateralOffsetM = Math.max(-1.35, this.lateralOffsetM - 2.4 * dt);
    }
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) {
      this.lateralOffsetM = Math.min(1.35, this.lateralOffsetM + 2.4 * dt);
    }

    if (manualMeters !== 0) {
      this.progressU = Math.max(0, Math.min(0.9995, this.progressU + manualMeters / this.route.totalDistM));
      this._syncCyclistToCurve(manualMeters, dt);
      this.callbacks.onScrubPoint?.(Math.round(this.getProgressIndex()));
    }

    const pose = this._getRiderPose(this.progressU);

    if (this.cameraMode === 'overview') {
      this.controls.update();
    } else if (this.cameraMode === 'pov') {
      const eye = pose.pos.clone();
      eye.y += 1.54;
      eye.addScaledVector(pose.fwd, 0.32);
      this.camera.position.copy(eye);

      const baseYaw = Math.atan2(pose.fwd.x, pose.fwd.z) + this.chaseOrbitYaw;
      const pitch = pose.slopePitch * 0.7 - (this.chaseOrbitPitch - 0.21) * 0.8;
      const look = new THREE.Vector3(
        eye.x + Math.sin(baseYaw) * Math.cos(pitch) * 25,
        eye.y + Math.sin(pitch) * 25,
        eye.z + Math.cos(baseYaw) * Math.cos(pitch) * 25
      );
      this.camera.lookAt(look);
    } else {
      const baseYaw = Math.atan2(pose.fwd.x, pose.fwd.z) + this.chaseOrbitYaw;
      const horizDist = Math.cos(this.chaseOrbitPitch) * this.chaseDist;
      const vertDist = Math.sin(this.chaseOrbitPitch) * this.chaseDist + 0.98;

      const desiredCam = new THREE.Vector3(
        pose.pos.x - Math.sin(baseYaw) * horizDist,
        pose.pos.y + vertDist,
        pose.pos.z - Math.cos(baseYaw) * horizDist
      );
      const groundAtCam =
        (this.terrain.worldXZToElevation(desiredCam.x, desiredCam.z) - this.terrain.minEle) * this.exag;
      desiredCam.y = Math.max(desiredCam.y, groundAtCam + 0.88);

      if (this.buildings?.wallGrid.size) {
        const ax = pose.pos.x;
        const az = pose.pos.z;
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

      const lookTarget = new THREE.Vector3(
        pose.pos.x + pose.fwd.x * 5.2,
        pose.pos.y + 1.28 + pose.slopePitch * 2.2,
        pose.pos.z + pose.fwd.z * 5.2
      );
      this.camera.lookAt(lookTarget);
    }

    this._renderFrame();
  }
}
