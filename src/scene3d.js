import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { SURFACE_CATEGORIES } from './recon.js';
import {
  lonToTileX,
  latToTileY,
  isInsideNetherlandsInterior,
  loadTileBatchImages,
} from './terrain.js';
import { createGravelCyclist } from './cyclist.js';
import {
  createBarkTexture,
  createBroadleafBoughTexture,
  createPineBoughTexture,
  createVergeTuftTexture,
  buildBroadleafTreePrototype,
  buildScotsPinePrototype,
  buildVergeTuftPrototype,
} from './foliage.js';

// Reusable GLSL screen-space derivative bump-normal perturbation (Mikkelsen surface gradient)
const GLSL_BUMP_HELPER = `
  vec3 perturbNormalFromBump(vec3 surfNorm, vec3 viewPos, float heightVal, float strength) {
    vec3 dpdx = dFdx(viewPos);
    vec3 dpdy = dFdy(viewPos);
    float dhdx = dFdx(heightVal);
    float dhdy = dFdy(heightVal);
    vec3 r1 = cross(dpdy, surfNorm);
    vec3 r2 = cross(surfNorm, dpdx);
    float det = dot(dpdx, r1);
    vec3 grad = sign(det) * (dhdx * r1 + dhdy * r2);
    return normalize(abs(det) * surfNorm - grad * strength);
  }
`;

export class GravelReconScene {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });

    const gl = this.renderer.getContext();
    const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
    const gpuStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
    this.isSoftwareWebGL = /SwiftShader|llvmpipe|Software/i.test(gpuStr);

    this.renderer.setPixelRatio(this.isSoftwareWebGL ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = !this.isSoftwareWebGL;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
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

    // Pre-build reusable high-detail botanical textures & prototypes once
    this.botanicalAssets = {
      barkTex: createBarkTexture(),
      broadleafTex: createBroadleafBoughTexture(),
      pineTex: createPineBoughTexture(),
      tuftTex: createVergeTuftTexture(),
      broadleafProto: buildBroadleafTreePrototype(),
      pineProto: buildScotsPinePrototype(),
      tuftProto: buildVergeTuftPrototype(),
    };
    const maxAniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy?.() || 4);
    this.botanicalAssets.broadleafTex.anisotropy = maxAniso;
    this.botanicalAssets.pineTex.anisotropy = maxAniso;
    this.botanicalAssets.tuftTex.anisotropy = maxAniso;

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
    this.buildingWallMesh = null;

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
    this.clock = new THREE.Clock();
    this.activeRenderUntil = performance.now() + 4500;
    this.lastFrameRenderMs = 0;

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
      uGround: { value: new THREE.Color(0x50594e) },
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
      this.scene.environmentIntensity = this.visualStyle === 'xray' ? 0.35 : 0.82;
      envSky.geometry.dispose();
      envSky.material.dispose();
    } catch {
      /* fallback to direct hemisphere + sun lighting */
    }
  }

  _setupLights() {
    this.hemiLight = new THREE.HemisphereLight(0xdceeff, 0x5c584e, 0.68);
    this.scene.add(this.hemiLight);

    this.sunOffset = new THREE.Vector3(-135, 145, -105);
    this.sunLight = new THREE.DirectionalLight(0xfff5e4, 2.05);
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
      const composer = new EffectComposer(this.renderer);
      composer.addPass(new RenderPass(this.scene, this.camera));

      const gtaoPass = new GTAOPass(this.scene, this.camera, w, h);
      gtaoPass.output = GTAOPass.OUTPUT.Default;
      gtaoPass.blendIntensity = 0.82;
      gtaoPass.updateGtaoMaterial({
        radius: 0.65,
        distanceExponent: 1.4,
        thickness: 1.2,
        scale: 0.9,
        samples: 12,
        distanceFallOff: 1.0,
      });
      composer.addPass(gtaoPass);
      composer.addPass(new OutputPass());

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

    this._buildOrthoTerrainMesh();
    this._buildWaterBodies();
    this._build3DStreetNetwork();
    this._buildRouteSurfaceAndGuide();
    this._buildReal3DBuildings();
    this._buildRoadsideMarkersAndGates();
    this._buildPrecisionVegetationAndStreetscape();

    this.cyclist = createGravelCyclist();
    this.worldGroup.add(this.cyclist.mesh);

    this.applyVisualStyle(this.visualStyle);
    this.setProgressIndex(0);
    this.setCameraMode('chase', true);
  }

  _clearWorld() {
    this.hotspotBeacons = [];
    this.buildingWallMesh = null;
    this.lastHdCenterKey = '';

    while (this.hdTilesGroup.children.length > 0) {
      const obj = this.hdTilesGroup.children[0];
      this.hdTilesGroup.remove(obj);
      obj.geometry?.dispose?.();
      obj.material?.map?.dispose?.();
      obj.material?.dispose?.();
    }
    this.hdTileCache.clear();

    const sharedMaps = new Set([
      this.botanicalAssets?.barkTex,
      this.botanicalAssets?.broadleafTex,
      this.botanicalAssets?.pineTex,
      this.botanicalAssets?.tuftTex,
    ]);
    const sharedGeoms = new Set([
      this.botanicalAssets?.broadleafProto?.woodGeo,
      this.botanicalAssets?.broadleafProto?.foliageGeo,
      this.botanicalAssets?.pineProto?.woodGeo,
      this.botanicalAssets?.pineProto?.foliageGeo,
      this.botanicalAssets?.tuftProto,
    ]);

    while (this.worldGroup.children.length > 0) {
      const obj = this.worldGroup.children[0];
      this.worldGroup.remove(obj);
      obj.traverse?.((c) => {
        if (c.geometry && !sharedGeoms.has(c.geometry)) {
          c.geometry.dispose?.();
        }
        const disposeMat = (m) => {
          if (!m) return;
          if (m.map && !sharedMaps.has(m.map) && m.map !== this.orthoTex && m.map !== this.xrayTex) {
            m.map.dispose?.();
          }
          m.dispose?.();
        };
        if (Array.isArray(c.material)) c.material.forEach(disposeMat);
        else disposeMat(c.material);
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

          const segs = 8;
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
   * Real Canals, Rivers, Ponds & Lakes with Sky-Reflecting Rippled Water Normal Relief.
   */
  _buildWaterBodies() {
    if (!this.recon) return;

    const waterMat = new THREE.MeshStandardMaterial({
      color: 0x264857,
      roughness: 0.11,
      metalness: 0.18,
      envMapIntensity: 1.35,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    waterMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vWaterWPos;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           vWaterWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vWaterWPos;
           ${GLSL_BUMP_HELPER}`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           float wWave = sin(vWaterWPos.x * 2.8 + vWaterWPos.z * 1.9) * 0.5
                       + sin(vWaterWPos.x * 6.4 - vWaterWPos.z * 5.1) * 0.35
                       + cos(vWaterWPos.z * 11.0 + vWaterWPos.x * 3.7) * 0.15;
           normal = perturbNormalFromBump(normal, vViewPosition, wWave, 0.018);`
        );
    };

    const polyPos = [];
    const polyIdx = [];
    let pVertOffset = 0;

    for (const wp of this.recon.waterPolys || []) {
      const outerPts = wp.outer.map(([la, lo]) => this.terrain.latLonToWorld(la, lo, this.exag));
      if (outerPts.length < 3) continue;

      const shapePts = outerPts.map((p) => new THREE.Vector2(p.x, -p.z));
      if (THREE.ShapeUtils.isClockWise(shapePts)) shapePts.reverse();

      const holePtsArr = [];
      for (const h of wp.holes || []) {
        const hw = h.map(([la, lo]) => {
          const p = this.terrain.latLonToWorld(la, lo, this.exag);
          return new THREE.Vector2(p.x, -p.z);
        });
        if (hw.length >= 3) {
          if (!THREE.ShapeUtils.isClockWise(hw)) hw.reverse();
          holePtsArr.push(hw);
        }
      }

      let tris;
      try {
        tris = THREE.ShapeUtils.triangulateShape(shapePts, holePtsArr);
      } catch {
        continue;
      }
      if (!tris.length) continue;

      const all2d = [...shapePts];
      for (const h of holePtsArr) all2d.push(...h);

      for (const v2 of all2d) {
        const wx = v2.x;
        const wz = -v2.y;
        const wy = (this.terrain.worldXZToElevation(wx, wz) - this.terrain.minEle) * this.exag + 0.045;
        polyPos.push(wx, wy, wz);
      }
      for (const [a, b, c] of tris) {
        polyIdx.push(pVertOffset + a, pVertOffset + b, pVertOffset + c);
      }
      pVertOffset += all2d.length;
      if (pVertOffset > 80000) break;
    }

    if (polyPos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(polyPos, 3));
      g.setIndex(polyIdx);
      g.computeVertexNormals();
      const m = new THREE.Mesh(g, waterMat);
      m.receiveShadow = true;
      this.worldGroup.add(m);
    }

    const rPos = [];
    const rIdx = [];
    let rVert = 0;
    for (const item of this.recon.waterways || []) {
      const pts = item.coords;
      if (!pts || pts.length < 2) continue;
      const hw = (item.widthM || 4.0) * 0.5;
      const wPts = pts.map(([la, lo]) => this.terrain.latLonToWorld(la, lo, this.exag));

      for (let i = 0; i < wPts.length; i++) {
        const cur = wPts[i];
        const prev = wPts[Math.max(0, i - 1)];
        const next = wPts[Math.min(wPts.length - 1, i + 1)];
        let nx = -(next.z - prev.z);
        let nz = next.x - prev.x;
        const l = Math.hypot(nx, nz) || 1;
        nx /= l;
        nz /= l;
        rPos.push(
          cur.x - nx * hw,
          cur.y + 0.045,
          cur.z - nz * hw,
          cur.x + nx * hw,
          cur.y + 0.045,
          cur.z + nz * hw
        );
        if (i < wPts.length - 1) {
          const b = rVert + i * 2;
          rIdx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
        }
      }
      rVert += wPts.length * 2;
      if (rVert > 65000) break;
    }

    if (rPos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
      g.setIndex(rIdx);
      g.computeVertexNormals();
      const m = new THREE.Mesh(g, waterMat);
      m.receiveShadow = true;
      this.worldGroup.add(m);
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
    const idx = [];
    let vBase = 0;

    for (const r of roads) {
      if (!r.isPaved || !r.coords || r.coords.length < 2) continue;
      if (r.cls === 'path' && r.subcls !== 'cycleway') continue;

      const isCycle = r.subcls === 'cycleway';
      const isMain = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(r.cls);
      const isResidentialStreet = r.cls === 'minor' || r.subcls === 'living_street';
      const kindId = isCycle ? 2.0 : isMain ? 0.0 : isResidentialStreet ? 1.0 : 3.0;

      const hw = (r.widthM || 5.0) * 0.5;
      const hasSidewalk = isResidentialStreet || r.cls === 'secondary' || r.cls === 'tertiary';
      const stoepW = hasSidewalk ? 3.8 : 0.35;

      const denseWorld = [];
      for (let i = 0; i < r.coords.length - 1; i++) {
        const a = this.terrain.latLonToWorld(r.coords[i][0], r.coords[i][1], this.exag);
        const b = this.terrain.latLonToWorld(r.coords[i + 1][0], r.coords[i + 1][1], this.exag);
        if (i === 0) denseWorld.push(a);
        const segL = Math.hypot(b.x - a.x, b.z - a.z);
        const subs = Math.min(18, Math.max(1, Math.ceil(segL / 14)));
        for (let s = 1; s <= subs; s++) {
          const t = s / subs;
          const wx = a.x + (b.x - a.x) * t;
          const wz = a.z + (b.z - a.z) * t;
          const wy = (this.terrain.worldXZToElevation(wx, wz) - this.terrain.minEle) * this.exag;
          denseWorld.push({ x: wx, y: wy, z: wz });
        }
      }
      if (denseWorld.length < 2) continue;

      let dist = 0;
      const roadY = isCycle ? 0.082 : 0.068;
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
            idx.push(b + c, b + c + 1, b + c + 6, b + c + 1, b + c + 7, b + c + 6);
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
    g.setIndex(idx);
    g.computeVertexNormals();

    const stMat = new THREE.MeshStandardMaterial({
      roughness: 0.84,
      metalness: 0.03,
      envMapIntensity: 0.65,
      transparent: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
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
             col = mix(vec3(0.60, 0.59, 0.57) * (0.94 + grain * 0.12), vec3(0.32, 0.31, 0.30), curbJoint * 0.65);
             pStRough = 0.84;
             pStBump = (1.0 - curbJoint) * 0.7 + grain * 0.2;
           } else {
             // 30x30cm DUTCH CONCRETE SIDEWALK PAVING TILES (Stoeptegels) reaching under building fronts!
             float stoepM = (cd - 1.055) * 3.8;
             float fadeTile = 1.0 - smoothstep(28.0, 65.0, vStCamDist);
             vec3 tileBase = vec3(0.51, 0.51, 0.49) * (0.94 + macroVar * 0.10);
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

           diffuseColor.rgb = col;
           diffuseColor.a = (1.0 - smoothstep(1.82, 2.0, cd)) * 0.96;`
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

    const stMesh = new THREE.Mesh(g, stMat);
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
      const centerY = Math.max(pt.y, (groundL + groundR) * 0.5) + 0.105;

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
   * Photorealistic Real-Footprint 3D Architecture:
   * - Exact polygon footprints with +26cm 3D roof eave overhangs & brick chimneys.
   * - Per-pixel normal-mapped running-bond brickwork, recessed 14cm window reveals, protruding stone sills,
   *   soldier-course brick lintels, zinc rainwater downpipes, sheer interior curtains/blinds,
   *   and low-roughness sky-reflecting architectural glass!
   */
  _buildReal3DBuildings() {
    this.nearWallGrid = new Map();
    const rawBuildings = this.recon?.buildings || [];
    const buildings = this.isSoftwareWebGL ? rawBuildings.slice(0, 2200) : rawBuildings;
    if (!buildings.length) return;

    const wallPos = [];
    const wallNorm = [];
    const wallUv = [];
    const wallMeta = [];

    const roofPos = [];
    const roofNorm = [];
    const roofCol = [];
    let currentNearRoute = false;

    const addWallQuad = (ax, az, bx, bz, y0, y1, eaveH, seed, isChimney = 0) => {
      const dx = bx - ax;
      const dz = bz - az;
      const segLen = Math.hypot(dx, dz);
      if (segLen < 0.2 || y1 - y0 < 0.35) return;
      const nx = -dz / segLen;
      const nz = dx / segLen;
      const h = y1 - y0;

      if (currentNearRoute && isChimney === 0) {
        const cell = 12;
        const gx0 = Math.floor(Math.min(ax, bx) / cell);
        const gx1 = Math.floor(Math.max(ax, bx) / cell);
        const gz0 = Math.floor(Math.min(az, bz) / cell);
        const gz1 = Math.floor(Math.max(az, bz) / cell);
        const seg = { ax, az, bx, bz, yTop: y1 };
        for (let gz = gz0; gz <= gz1; gz++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            const k = `${gx}:${gz}`;
            let arr = this.nearWallGrid.get(k);
            if (!arr) {
              arr = [];
              this.nearWallGrid.set(k, arr);
            }
            arr.push(seg);
          }
        }
      }

      wallPos.push(ax, y0, az, bx, y0, bz, bx, y1, bz, ax, y0, az, bx, y1, bz, ax, y1, az);
      for (let k = 0; k < 6; k++) {
        wallNorm.push(nx, 0, nz);
        wallMeta.push(segLen, eaveH, seed, isChimney);
      }
      wallUv.push(0, 0, segLen, 0, segLen, h, 0, 0, segLen, h, 0, h);
    };

    const addWallTri = (ax, ay, az, bx, by, bz, cx, cy, cz, eaveH, seed) => {
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      const baseLen = Math.hypot(bx - ax, bz - az);
      wallPos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      for (let k = 0; k < 3; k++) {
        wallNorm.push(nx, ny, nz);
        wallMeta.push(baseLen, eaveH, seed, 1.0);
      }
      wallUv.push(0, eaveH, baseLen, eaveH, baseLen * 0.5, eaveH + (cy - ay));
    };

    const addRoofTri = (ax, ay, az, bx, by, bz, cx, cy, cz, r, g, b) => {
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      if (ny < 0) {
        roofPos.push(ax, ay, az, cx, cy, cz, bx, by, bz);
        nx = -nx; ny = -ny; nz = -nz;
      } else {
        roofPos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      }
      nx /= l; ny /= l; nz /= l;
      for (let k = 0; k < 3; k++) {
        roofNorm.push(nx, ny, nz);
        roofCol.push(r, g, b);
      }
    };

    for (let bi = 0; bi < buildings.length; bi++) {
      const b = buildings[bi];
      if (!b.outer || b.outer.length < 3) continue;
      currentNearRoute = (b.distToRouteM ?? 0) < 38;

      const worldOuter = b.outer.map(([la, lo]) => this.terrain.latLonToWorld(la, lo, this.exag));
      let minBaseY = Infinity;
      let maxBaseY = -Infinity;
      for (const wp of worldOuter) {
        if (wp.y < minBaseY) minBaseY = wp.y;
        if (wp.y > maxBaseY) maxBaseY = wp.y;
      }
      const groundY = minBaseY - 0.15;
      const rawH = Math.max(2.6, Math.min(75, b.heightM || 6.8));
      const baseOffset = b.minHeightM > 0 ? b.minHeightM : 0;
      const y0 = groundY + baseOffset;

      const seed = fract(Math.sin(b.centerLat * 12989.8 + b.centerLon * 7823.3) * 43758.5453);

      const orthoSample = this.terrain.sampleColorAtLatLon(b.centerLat, b.centerLon);
      const isResidentialPitch = b.areaM2 >= 24 && b.areaM2 <= 240 && rawH >= 4.2 && rawH <= 12.2;
      let rr = 0.28, rg = 0.28, rb = 0.30;

      if (orthoSample.valid) {
        const sr = orthoSample.r, sg = orthoSample.g, sb = orthoSample.b;
        const lum = sr * 0.299 + sg * 0.587 + sb * 0.114;
        if (sr > sg * 1.06 && sr > sb * 1.12) {
          rr = 0.58 * 0.55 + sr * 0.45;
          rg = 0.27 * 0.55 + sg * 0.45;
          rb = 0.19 * 0.55 + sb * 0.45;
        } else if (lum < 0.37) {
          rr = 0.20 * 0.55 + sr * 0.45;
          rg = 0.21 * 0.55 + sg * 0.45;
          rb = 0.24 * 0.55 + sb * 0.45;
        } else if (isResidentialPitch && seed < 0.54) {
          rr = 0.47 * 0.52 + sr * 0.48;
          rg = 0.26 * 0.52 + sg * 0.48;
          rb = 0.20 * 0.52 + sb * 0.48;
        } else {
          const scale = lum > 0.58 ? 0.58 / lum : 1.0;
          rr = sr * scale * 0.84;
          rg = sg * scale * 0.84;
          rb = sb * scale * 0.84;
        }
      } else {
        const terracotta = seed > 0.42;
        rr = terracotta ? 0.55 : 0.22;
        rg = terracotta ? 0.27 : 0.23;
        rb = terracotta ? 0.19 : 0.25;
      }

      const shapePts = worldOuter.map((p) => new THREE.Vector2(p.x, -p.z));
      if (THREE.ShapeUtils.isClockWise(shapePts)) shapePts.reverse();

      const holePtsArr = [];
      for (const h of b.holes || []) {
        const hw = h.map(([la, lo]) => {
          const p = this.terrain.latLonToWorld(la, lo, this.exag);
          return new THREE.Vector2(p.x, -p.z);
        });
        if (hw.length >= 3) {
          if (!THREE.ShapeUtils.isClockWise(hw)) hw.reverse();
          holePtsArr.push(hw);
        }
      }

      let pitchedBuilt = false;
      const canPitch =
        holePtsArr.length === 0 &&
        shapePts.length >= 4 &&
        shapePts.length <= 6 &&
        b.areaM2 >= 26 &&
        b.areaM2 <= 235 &&
        rawH >= 4.4 &&
        rawH <= 11.8 &&
        b.roofShape !== 'flat';

      if (canPitch) {
        let bestLen = 0;
        let ux = 1, uz = 0;
        for (let i = 0; i < shapePts.length; i++) {
          const a = shapePts[i];
          const c = shapePts[(i + 1) % shapePts.length];
          const dx = c.x - a.x;
          const dz = -c.y - -a.y;
          const l = Math.hypot(dx, dz);
          if (l > bestLen) {
            bestLen = l;
            ux = dx / l;
            uz = dz / l;
          }
        }
        const vx = -uz;
        const vz = ux;

        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (const p of shapePts) {
          const wx = p.x, wz = -p.y;
          const pu = wx * ux + wz * uz;
          const pv = wx * vx + wz * vz;
          if (pu < minU) minU = pu;
          if (pu > maxU) maxU = pu;
          if (pv < minV) minV = pv;
          if (pv > maxV) maxV = pv;
        }
        const obbLen = maxU - minU;
        const obbWid = maxV - minV;
        const rectFill = b.areaM2 / Math.max(1, obbLen * obbWid);

        if (rectFill > 0.90 && obbWid >= 3.6 && obbWid <= 13.0 && obbLen / obbWid < 3.4) {
          const pitchH = Math.min(2.75, Math.max(1.4, obbWid * 0.27));
          const eaveH = Math.max(3.1, rawH - pitchH * 0.55);
          const yEave = maxBaseY + eaveH;
          const yRidge = yEave + pitchH;

          for (let i = 0; i < shapePts.length; i++) {
            const p1 = shapePts[i];
            const p2 = shapePts[(i + 1) % shapePts.length];
            addWallQuad(p1.x, -p1.y, p2.x, -p2.y, y0, yEave, yEave - y0, seed);
          }

          const midV = (minV + maxV) * 0.5;
          const hipInset = seed > 0.50 ? Math.min(obbWid * 0.38, obbLen * 0.25) : 0.0;
          const toXZ = (uVal, vVal) => [ux * uVal + vx * vVal, uz * uVal + vz * vVal];

          // +24cm 3D Eave Overhang (dakoverstek) past brick walls for authentic architectural shadow line!
          const ovU = hipInset > 0.05 ? 0.22 : 0.16;
          const ovV = 0.24;
          const yEaveDrop = yEave - 0.08;

          const [c00x, c00z] = toXZ(minU - ovU, minV - ovV);
          const [c10x, c10z] = toXZ(maxU + ovU, minV - ovV);
          const [c11x, c11z] = toXZ(maxU + ovU, maxV + ovV);
          const [c01x, c01z] = toXZ(minU - ovU, maxV + ovV);
          const [r0x, r0z] = toXZ(minU + hipInset - (hipInset > 0.05 ? 0 : ovU), midV);
          const [r1x, r1z] = toXZ(maxU - hipInset + (hipInset > 0.05 ? 0 : ovU), midV);

          addRoofTri(c00x, yEaveDrop, c00z, c10x, yEaveDrop, c10z, r1x, yRidge, r1z, rr, rg, rb);
          addRoofTri(c00x, yEaveDrop, c00z, r1x, yRidge, r1z, r0x, yRidge, r0z, rr, rg, rb);

          addRoofTri(c11x, yEaveDrop, c11z, c01x, yEaveDrop, c01z, r0x, yRidge, r0z, rr * 0.93, rg * 0.93, rb * 0.93);
          addRoofTri(c11x, yEaveDrop, c11z, r0x, yRidge, r0z, r1x, yRidge, r1z, rr * 0.93, rg * 0.93, rb * 0.93);

          if (hipInset > 0.05) {
            addRoofTri(c01x, yEaveDrop, c01z, c00x, yEaveDrop, c00z, r0x, yRidge, r0z, rr * 0.89, rg * 0.89, rb * 0.89);
            addRoofTri(c10x, yEaveDrop, c10z, c11x, yEaveDrop, c11z, r1x, yRidge, r1z, rr * 0.89, rg * 0.89, rb * 0.89);
          } else {
            const [g00x, g00z] = toXZ(minU, minV);
            const [g01x, g01z] = toXZ(minU, maxV);
            const [g10x, g10z] = toXZ(maxU, minV);
            const [g11x, g11z] = toXZ(maxU, maxV);
            const [gr0x, gr0z] = toXZ(minU, midV);
            const [gr1x, gr1z] = toXZ(maxU, midV);
            addWallTri(g00x, yEave, g00z, g01x, yEave, g01z, gr0x, yRidge, gr0z, yEave - y0, seed);
            addWallTri(g11x, yEave, g11z, g10x, yEave, g10z, gr1x, yRidge, gr1z, yEave - y0, seed);
          }

          // Brick roof chimney stack on ~45% of nearby residential houses
          if (b.distToRouteM < 180 && fract(seed * 29.1) > 0.52) {
            const chU = minU + obbLen * (0.28 + fract(seed * 11.7) * 0.44);
            const chV = midV + (fract(seed * 5.3) - 0.5) * obbWid * 0.25;
            const [chX, chZ] = toXZ(chU, chV);
            const chS = 0.26;
            const chTop = yRidge + 0.62;
            const chBot = yRidge - 0.65;
            addWallQuad(chX - chS, chZ - chS, chX + chS, chZ - chS, chBot, chTop, 1.2, seed, 1);
            addWallQuad(chX + chS, chZ - chS, chX + chS, chZ + chS, chBot, chTop, 1.2, seed, 1);
            addWallQuad(chX + chS, chZ + chS, chX - chS, chZ + chS, chBot, chTop, 1.2, seed, 1);
            addWallQuad(chX - chS, chZ + chS, chX - chS, chZ - chS, chBot, chTop, 1.2, seed, 1);
          }

          pitchedBuilt = true;
        }
      }

      if (!pitchedBuilt) {
        const yTop = maxBaseY + rawH;
        for (let i = 0; i < shapePts.length; i++) {
          const p1 = shapePts[i];
          const p2 = shapePts[(i + 1) % shapePts.length];
          addWallQuad(p1.x, -p1.y, p2.x, -p2.y, y0, yTop, yTop - y0, seed);
        }
        for (const hole of holePtsArr) {
          for (let i = 0; i < hole.length; i++) {
            const p1 = hole[i];
            const p2 = hole[(i + 1) % hole.length];
            addWallQuad(p1.x, -p1.y, p2.x, -p2.y, y0, yTop, yTop - y0, seed);
          }
        }

        let tris;
        try {
          tris = THREE.ShapeUtils.triangulateShape(shapePts, holePtsArr);
        } catch {
          tris = null;
        }
        if (tris && tris.length) {
          const all2d = [...shapePts];
          for (const h of holePtsArr) all2d.push(...h);
          for (const [ia, ib, ic] of tris) {
            const va = all2d[ia], vb = all2d[ib], vc = all2d[ic];
            addRoofTri(va.x, yTop, -va.y, vb.x, yTop, -vb.y, vc.x, yTop, -vc.y, rr, rg, rb);
          }
        }
      }

      if (wallPos.length > 1_350_000) break;
    }

    // 1. Batched PBR Normal-Mapped Architectural Facade Mesh
    if (wallPos.length > 0) {
      const wg = new THREE.BufferGeometry();
      wg.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
      wg.setAttribute('normal', new THREE.Float32BufferAttribute(wallNorm, 3));
      wg.setAttribute('aWallUv', new THREE.Float32BufferAttribute(wallUv, 2));
      wg.setAttribute('aWallMeta', new THREE.Float32BufferAttribute(wallMeta, 4));

      const wallMat = new THREE.MeshStandardMaterial({
        roughness: 0.85,
        metalness: 0.05,
        envMapIntensity: 1.1,
        side: THREE.DoubleSide,
      });

      wallMat.onBeforeCompile = (shader) => {
        shader.vertexShader = `
          attribute vec2 aWallUv;
          attribute vec4 aWallMeta;
          varying vec2 vWallUv;
          varying vec4 vWallMeta;
          varying float vCamDist;
        ${shader.vertexShader}`.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           vWallUv = aWallUv;
           vWallMeta = aWallMeta;
           vec4 mvP = modelViewMatrix * vec4(transformed, 1.0);
           vCamDist = -mvP.z;`
        );

        shader.fragmentShader = `
          varying vec2 vWallUv;
          varying vec4 vWallMeta;
          varying float vCamDist;
          float pWallRough;
          float pWallMetal;
          float pWallBump;

          float bHash(vec2 p) {
            return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
          }
          ${GLSL_BUMP_HELPER}
        ${shader.fragmentShader}`
          .replace(
            '#include <color_fragment>',
            `#include <color_fragment>
             float uM = vWallUv.x;
             float vM = vWallUv.y;
             float wallLen = vWallMeta.x;
             float wallH = vWallMeta.y;
             float seed = vWallMeta.z;
             float isGable = vWallMeta.w;

             pWallRough = 0.88;
             pWallMetal = 0.03;
             pWallBump = 0.0;

             // Authentic Dutch & Belgian masonry/plaster palette
             vec3 brickRed    = vec3(0.49, 0.25, 0.19);
             vec3 brickWarm   = vec3(0.37, 0.24, 0.20);
             vec3 brickOchre  = vec3(0.61, 0.50, 0.37);
             vec3 stuccoCream = vec3(0.81, 0.78, 0.72);
             vec3 brickSlate  = vec3(0.28, 0.29, 0.31);

             // Subtle per-rowhouse-unit brick shift every ~5.9m along long terraced blocks!
             float unitIdx = floor(uM / 5.9);
             float unitSeed = fract(seed + unitIdx * 0.271);

             vec3 wallBase = unitSeed < 0.36 ? brickRed
                           : unitSeed < 0.62 ? brickWarm
                           : unitSeed < 0.79 ? brickOchre
                           : unitSeed < 0.91 ? stuccoCream
                           : brickSlate;

             float detailFade = 1.0 - smoothstep(45.0, 105.0, vCamDist);
             bool isMasonry = (unitSeed < 0.79 || unitSeed >= 0.91);
             if (detailFade > 0.01 && isMasonry) {
               float row = floor(vM / 0.068);
               float brickX = uM / 0.215 + mod(row, 2.0) * 0.5;
               float fx = fract(brickX);
               float fy = fract(vM / 0.068);
               float mortar = (1.0 - smoothstep(0.0, 0.10, fx)) + smoothstep(0.90, 1.0, fx)
                            + (1.0 - smoothstep(0.0, 0.16, fy));
               mortar = clamp(mortar, 0.0, 1.0);
               float bTone = 0.88 + 0.24 * bHash(vec2(floor(brickX), row + floor(unitSeed * 97.0)));
               vec3 mortarCol = unitSeed < 0.62 ? vec3(0.69, 0.66, 0.61) : vec3(0.58, 0.56, 0.53);
               vec3 brickDetail = mix(wallBase * bTone, mortarCol, mortar * 0.44);
               wallBase = mix(wallBase, brickDetail, detailFade);
               pWallBump = (1.0 - mortar) * 0.55 * detailFade;
             }

             // Stone ground plinth (0..0.46m), under-eave shadow band, and ground contact AO
             float plinth = 1.0 - smoothstep(0.42, 0.47, vM);
             wallBase = mix(wallBase, vec3(0.36, 0.36, 0.35), plinth * 0.58);
             if (plinth > 0.5) pWallBump += 0.25;

             float groundAO = 0.62 + 0.38 * smoothstep(0.0, 1.65, vM);
             float eaveShadow = isGable < 0.5 ? (0.66 + 0.34 * (1.0 - smoothstep(wallH - 0.52, wallH - 0.04, vM))) : 1.0;
             // Dark fascia gutter bar right under roof eaves
             float gutterTrim = isGable < 0.5 ? smoothstep(wallH - 0.13, wallH - 0.09, vM) : 0.0;

             vec3 finalFacade = mix(wallBase * groundAO * eaveShadow, vec3(0.18, 0.20, 0.22), gutterTrim * 0.82);

             if (wallH > 11.5 && isGable < 0.5) {
               float slabBand = smoothstep(0.93, 0.97, fract(vM / 3.05));
               finalFacade = mix(finalFacade, vec3(0.72, 0.71, 0.68), slabBand * 0.6);
             }

             // Zinc rainwater downpipe (regenpijp) at terraced rowhouse party-wall seams every 5.9m
             if (isGable < 0.5 && wallLen > 6.5) {
               float pipeDist = abs(fract(uM / 5.9) * 5.9 - 0.12);
               if (pipeDist < 0.045) {
                 float cyl = sqrt(max(0.0, 1.0 - pow(pipeDist / 0.045, 2.0)));
                 finalFacade = mix(finalFacade, vec3(0.44, 0.47, 0.50) * (0.65 + 0.45 * cyl), 0.9);
                 pWallRough = 0.34;
                 pWallMetal = 0.72;
                 pWallBump = 0.85 * cyl;
               }
             }

             // Architectural Windows, Protruding Stone Sills, Deep Reveals, Curtains & Doors
             if (isGable < 0.5 && wallH >= 3.5 && wallLen >= 2.1 && vM < wallH - 0.32 && vM > 0.06) {
               float margin = 0.46;
               float usableW = max(0.5, wallLen - 2.0 * margin);
               float nBays = max(1.0, floor(usableW / 1.85 + 0.35));
               float bayW = usableW / nBays;
               float localX = uM - margin;

               if (localX > 0.0 && localX < usableW) {
                 float bayIdx = floor(localX / bayW);
                 float bx = fract(localX / bayW);
                 float storyH = 3.05;
                 float storyIdx = floor(vM / storyH);
                 float sy = fract(vM / storyH);

                 bool isDoorBay = (storyIdx < 0.5) && (mod(bayIdx + floor(unitSeed * 7.0), 3.0) < 0.5) && (wallH < 12.0);

                 if (isDoorBay) {
                   if (bx > 0.23 && bx < 0.77 && sy > 0.02 && sy < 0.74) {
                     float dFrame = 1.0 - (step(0.28, bx) * step(bx, 0.72) * step(0.03, sy) * step(sy, 0.70));
                     // Classic Dutch lacquered canal-green, navy, or warm timber front door + glass transom!
                     vec3 doorCol = unitSeed > 0.6 ? vec3(0.11, 0.21, 0.17)
                                  : unitSeed > 0.3 ? vec3(0.14, 0.19, 0.26)
                                  : vec3(0.28, 0.17, 0.12);
                     bool isTransom = sy > 0.57 && sy < 0.68 && bx > 0.30 && bx < 0.70;
                     vec3 innerDoor = isTransom ? vec3(0.22, 0.31, 0.38) : doorCol;
                     finalFacade = mix(innerDoor, vec3(0.92, 0.91, 0.88), dFrame);
                     pWallRough = isTransom ? 0.09 : (dFrame > 0.5 ? 0.45 : 0.38);
                     pWallBump = dFrame > 0.5 ? 0.4 : -0.45;
                   }
                 } else {
                   float wx0 = 0.19, wx1 = 0.81;
                   float wy0 = storyIdx < 0.5 ? 0.23 : 0.27;
                   float wy1 = 0.81;

                   // Protruding natural stone window sill (waterslag) directly underneath window
                   if (bx > wx0 - 0.03 && bx < wx1 + 0.03 && sy >= wy0 - 0.038 && sy <= wy0) {
                     finalFacade = vec3(0.74, 0.73, 0.70) * groundAO;
                     pWallRough = 0.72;
                     pWallBump = 0.95;
                   } else if (bx > wx0 && bx < wx1 && sy > wy0 && sy < wy1) {
                     float nwx = (bx - wx0) / (wx1 - wx0);
                     float nwy = (sy - wy0) / (wy1 - wy0);

                     // Deep brick reveal shadow around outer window perimeter
                     float revealShadow = smoothstep(0.0, 0.09, nwx) * smoothstep(0.0, 0.12, 1.0 - nwy);

                     float outerFrame = 1.0 - (step(0.085, nwx) * step(nwx, 0.915) * step(0.075, nwy) * step(nwy, 0.925));
                     float mullionV = 1.0 - smoothstep(0.0, 0.028, abs(nwx - 0.5));
                     float transomH = 1.0 - smoothstep(0.0, 0.026, abs(nwy - 0.66));
                     float frameMask = clamp(outerFrame + (mullionV + transomH) * 0.88, 0.0, 1.0);

                     vec3 frameCol = (unitSeed > 0.80 ? vec3(0.18, 0.20, 0.22) : vec3(0.93, 0.92, 0.89)) * (0.72 + 0.28 * revealShadow);

                     // Interior depth: sheer curtains / blinds + warm room depth + sky-reflecting low-roughness glass!
                     float roomRand = bHash(vec2(bayIdx + floor(unitSeed * 31.0), storyIdx * 7.0));
                     float blindHeight = 0.68 + fract(roomRand * 13.7) * 0.30;
                     float sheerCurtain = (smoothstep(0.32, 0.08, nwx) + smoothstep(0.68, 0.92, nwx)) * (0.5 + 0.5 * sin(nwx * 38.0));

                     vec3 deepInterior = mix(vec3(0.08, 0.11, 0.15), vec3(0.32, 0.27, 0.21), smoothstep(0.55, 0.98, roomRand));
                     deepInterior = mix(deepInterior, vec3(0.66, 0.65, 0.62), clamp(sheerCurtain * 0.42, 0.0, 0.45));
                     if (nwy > blindHeight && roomRand > 0.35) {
                       deepInterior = mix(deepInterior, vec3(0.72, 0.70, 0.65), 0.55);
                     }
                     // Top sash interior shadow
                     deepInterior *= (0.62 + 0.38 * (1.0 - nwy)) * (0.68 + 0.32 * revealShadow);

                     finalFacade = mix(deepInterior, frameCol, frameMask);
                     // Mirror-smooth glass panes reflect real sky IBL cubemap!
                     pWallRough = mix(0.07, 0.42, frameMask);
                     pWallMetal = mix(0.14, 0.04, frameMask);
                     pWallBump = mix(-1.1, -0.25, frameMask);
                   }
                 }
               }
             }

             diffuseColor.rgb = finalFacade;`
          )
          .replace(
            '#include <roughnessmap_fragment>',
            `#include <roughnessmap_fragment>
             roughnessFactor = pWallRough;`
          )
          .replace(
            '#include <metalnessmap_fragment>',
            `#include <metalnessmap_fragment>
             metalnessFactor = pWallMetal;`
          )
          .replace(
            '#include <normal_fragment_maps>',
            `#include <normal_fragment_maps>
             if (vCamDist < 75.0) {
               normal = perturbNormalFromBump(normal, vViewPosition, pWallBump, 0.032 * (1.0 - vCamDist / 75.0));
             }`
          );
      };

      const wallMesh = new THREE.Mesh(wg, wallMat);
      wallMesh.castShadow = true;
      wallMesh.receiveShadow = true;
      this.buildingWallMesh = wallMesh;
      this.worldGroup.add(wallMesh);
    }

    // 2. Batched Ceramic / Slate Roof Mesh with 3D S-Pan Tile Normal Relief
    if (roofPos.length > 0) {
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(roofPos, 3));
      rg.setAttribute('normal', new THREE.Float32BufferAttribute(roofNorm, 3));
      rg.setAttribute('color', new THREE.Float32BufferAttribute(roofCol, 3));

      const roofMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.64,
        metalness: 0.05,
        envMapIntensity: 0.85,
        side: THREE.DoubleSide,
      });

      roofMat.onBeforeCompile = (shader) => {
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            `#include <common>
             varying vec3 vRoofWPos;
             varying vec3 vRoofWNorm;
             varying float vRoofCamDist;`
          )
          .replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
             vRoofWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
             vRoofWNorm = normalize(mat3(modelMatrix) * objectNormal);
             vRoofCamDist = -(modelViewMatrix * vec4(transformed, 1.0)).z;`
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            `#include <common>
             varying vec3 vRoofWPos;
             varying vec3 vRoofWNorm;
             varying float vRoofCamDist;
             float pRoofBump;
             ${GLSL_BUMP_HELPER}`
          )
          .replace(
            '#include <color_fragment>',
            `#include <color_fragment>
             pRoofBump = 0.0;
             float isSloped = 1.0 - step(0.97, abs(vRoofWNorm.y));
             if (isSloped > 0.5) {
               // Interlocking Dutch ceramic S-pan roof tiles (32cm courses x 22cm wave)
               float panWave = sin((vRoofWPos.x * vRoofWNorm.z - vRoofWPos.z * vRoofWNorm.x) * 28.0);
               float courseStep = fract(vRoofWPos.y * 3.6);
               float courseOverlap = smoothstep(0.0, 0.16, courseStep);
               pRoofBump = panWave * 0.45 + courseOverlap * 0.55;
               diffuseColor.rgb *= (0.92 + panWave * 0.05 + courseOverlap * 0.09);
             }`
          )
          .replace(
            '#include <normal_fragment_maps>',
            `#include <normal_fragment_maps>
             if (vRoofCamDist < 90.0 && pRoofBump != 0.0) {
               normal = perturbNormalFromBump(normal, vViewPosition, pRoofBump, 0.028 * (1.0 - vRoofCamDist / 90.0));
             }`
          );
      };

      const roofMesh = new THREE.Mesh(rg, roofMat);
      roofMesh.castShadow = true;
      roofMesh.receiveShadow = true;
      this.worldGroup.add(roofMesh);
    }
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

  /**
   * High-Precision Botanical Trees, Forest Understory, Trailside Wild Grass/Heather Verges,
   * Clipped Front-Garden Hedges, Parked European Cars & Street Lamps.
   */
  _buildPrecisionVegetationAndStreetscape() {
    const G = 1024;
    // Bitmask: 1=building, 2=road, 4=water, 8=wood/forest, 16=park, 32=urban
    const mask = new Uint8Array(G * G);
    const wM = this.terrain.widthM;
    const dM = this.terrain.depthM;

    const toGridX = (wx) => Math.max(0, Math.min(G - 1, Math.floor((wx / wM + 0.5) * G)));
    const toGridY = (wz) => Math.max(0, Math.min(G - 1, Math.floor((wz / dM + 0.5) * G)));

    const stampDisc = (gx, gy, rCells, bit) => {
      const y0 = Math.max(0, gy - rCells);
      const y1 = Math.min(G - 1, gy + rCells);
      const x0 = Math.max(0, gx - rCells);
      const x1 = Math.min(G - 1, gx + rCells);
      for (let y = y0; y <= y1; y++) {
        const row = y * G;
        for (let x = x0; x <= x1; x++) {
          mask[row + x] |= bit;
        }
      }
    };

    const stampSegment = (x0, z0, x1, z1, marginM, bit) => {
      const len = Math.hypot(x1 - x0, z1 - z0);
      const steps = Math.max(1, Math.ceil(len / Math.max(2.5, wM / G)));
      const rCells = Math.max(1, Math.ceil(marginM / (wM / G)));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        stampDisc(toGridX(x0 + (x1 - x0) * t), toGridY(z0 + (z1 - z0) * t), rCells, bit);
      }
    };

    const fillPolyBit = (coordsLatLon, bit) => {
      if (!coordsLatLon || coordsLatLon.length < 3) return;
      const pts = coordsLatLon.map(([la, lo]) => {
        const w = this.terrain.latLonToWorld(la, lo, this.exag);
        return [toGridX(w.x), toGridY(w.z)];
      });
      let minY = G - 1, maxY = 0;
      for (const [, gy] of pts) {
        if (gy < minY) minY = gy;
        if (gy > maxY) maxY = gy;
      }
      minY = Math.max(0, minY);
      maxY = Math.min(G - 1, maxY);
      for (let y = minY; y <= maxY; y++) {
        const xs = [];
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const [xi, yi] = pts[i];
          const [xj, yj] = pts[j];
          if ((yi <= y && yj > y) || (yj <= y && yi > y)) {
            xs.push(xi + ((y - yi) / (yj - yi)) * (xj - xi));
          }
        }
        xs.sort((a, b) => a - b);
        const row = y * G;
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const xStart = Math.max(0, Math.floor(xs[k]));
          const xEnd = Math.min(G - 1, Math.ceil(xs[k + 1]));
          for (let x = xStart; x <= xEnd; x++) mask[row + x] |= bit;
        }
      }
    };

    const bPadCells = Math.max(1, Math.ceil(3.4 / (wM / G)));
    const uPadCells = Math.max(2, Math.ceil(28 / (wM / G)));
    for (const b of this.recon?.buildings || []) {
      let minGX = G - 1, maxGX = 0, minGY = G - 1, maxGY = 0;
      for (const [la, lo] of b.outer) {
        const w = this.terrain.latLonToWorld(la, lo, this.exag);
        const gx = toGridX(w.x);
        const gy = toGridY(w.z);
        if (gx < minGX) minGX = gx;
        if (gx > maxGX) maxGX = gx;
        if (gy < minGY) minGY = gy;
        if (gy > maxGY) maxGY = gy;
      }
      for (let y = Math.max(0, minGY - bPadCells); y <= Math.min(G - 1, maxGY + bPadCells); y++) {
        const row = y * G;
        for (let x = Math.max(0, minGX - bPadCells); x <= Math.min(G - 1, maxGX + bPadCells); x++) {
          mask[row + x] |= 1;
        }
      }
      stampDisc((minGX + maxGX) >> 1, (minGY + maxGY) >> 1, uPadCells, 32);
    }

    const totalM = this.route.totalDistM;
    const rSteps = Math.min(3500, Math.ceil(totalM / 4));
    let prevP = this.routeCurve.getPoint(0);
    for (let i = 1; i <= rSteps; i++) {
      const curP = this.routeCurve.getPoint(i / rSteps);
      stampSegment(prevP.x, prevP.z, curP.x, curP.z, 4.8, 2);
      prevP = curP;
    }
    for (const r of this.recon?.roads || []) {
      const margin = (r.widthM || 4.5) * 0.5 + 2.8;
      for (let i = 0; i < r.coords.length - 1; i++) {
        const a = this.terrain.latLonToWorld(r.coords[i][0], r.coords[i][1], this.exag);
        const b = this.terrain.latLonToWorld(r.coords[i + 1][0], r.coords[i + 1][1], this.exag);
        stampSegment(a.x, a.z, b.x, b.z, margin, 2);
      }
    }

    for (const wp of this.recon?.waterPolys || []) fillPolyBit(wp.outer, 4);
    for (const ww of this.recon?.waterways || []) {
      for (let i = 0; i < ww.coords.length - 1; i++) {
        const a = this.terrain.latLonToWorld(ww.coords[i][0], ww.coords[i][1], this.exag);
        const b = this.terrain.latLonToWorld(ww.coords[i + 1][0], ww.coords[i + 1][1], this.exag);
        stampSegment(a.x, a.z, b.x, b.z, (ww.widthM || 4) * 0.5 + 2.0, 4);
      }
    }
    for (const fp of this.recon?.woodPolys || []) fillPolyBit(fp.outer, 8);
    for (const pp of this.recon?.parkPolys || []) fillPolyBit(pp.outer, 16);
    for (const up of this.recon?.urbanPolys || []) fillPolyBit(up.outer, 32);

    const broadleafTrees = [];
    const coniferTrees = [];
    const treeCellTaken = new Set();
    const maxTrees = this.isSoftwareWebGL ? 950 : 4800;

    const tryPlaceTree = (wx, wz, seed, source) => {
      if (broadleafTrees.length + coniferTrees.length >= maxTrees) return;
      const u = wx / wM + 0.5;
      const v = wz / dM + 0.5;
      if (u < 0.015 || u > 0.985 || v < 0.015 || v > 0.985) return;

      const gx = toGridX(wx);
      const gy = toGridY(wz);
      const bits = mask[gy * G + gx];
      if ((bits & (1 | 2 | 4)) !== 0) return;

      const cellKey = `${Math.floor(wx / 4.6)}:${Math.floor(wz / 4.6)}`;
      if (treeCellTaken.has(cellKey)) return;

      const isWood = (bits & 8) !== 0;
      const isPark = (bits & 16) !== 0;
      const isUrban = (bits & 32) !== 0;
      const lc = this.terrain.sampleLandcoverAtUV(u, v);
      if (lc.isWater) return;

      if (source === 'scatter') {
        if (!isWood && !lc.isTreeCanopy) return;
        if (isUrban && !isWood && !isPark && (lc.greenExcess < 0.024 || seed > 0.58)) return;
      }

      treeCellTaken.add(cellKey);
      const wy = (this.terrain.worldXZToElevation(wx, wz) - this.terrain.minEle) * this.exag;
      const scale = 0.82 + fract(seed * 17.31) * 0.58;

      const allowConifer = source === 'osm_conifer' || (isWood && !isUrban && fract(seed * 43.7) < 0.42);
      if (allowConifer) {
        coniferTrees.push({ x: wx, y: wy, z: wz, scale });
      } else {
        broadleafTrees.push({ x: wx, y: wy, z: wz, scale: isUrban ? scale * 0.86 : scale });
      }
    };

    // 1. Mapped OSM street & park trees + tree rows
    for (let i = 0; i < (this.recon?.treeNodes?.length || 0); i++) {
      const tn = this.recon.treeNodes[i];
      const w = this.terrain.latLonToWorld(tn.lat, tn.lon, this.exag);
      tryPlaceTree(w.x, w.z, fract(i * 0.371), tn.conifer ? 'osm_conifer' : 'osm_tree');
    }
    for (const row of this.recon?.treeRows || []) {
      for (let i = 0; i < row.length - 1; i++) {
        const a = this.terrain.latLonToWorld(row[i][0], row[i][1], this.exag);
        const b = this.terrain.latLonToWorld(row[i + 1][0], row[i + 1][1], this.exag);
        const segL = Math.hypot(b.x - a.x, b.z - a.z);
        const nTrees = Math.max(1, Math.floor(segL / 8.5));
        for (let k = 0; k <= nTrees; k++) {
          const t = k / nTrees;
          tryPlaceTree(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t, fract(i * 0.29 + k * 0.17), 'osm_row');
        }
      }
    }

    // 2. Corridor ground-truth tree scatter (strictly inside real wood polygons or verified dark tree crowns!)
    const corridorSamples = Math.min(9500, Math.max(2800, Math.round(totalM * 0.8)));
    for (let i = 0; i < corridorSamples; i++) {
      const s1 = fract(Math.sin((i + 1) * 12.9898) * 43758.5453);
      const s2 = fract(Math.sin((i + 1) * 78.233) * 29432.1234);
      const s3 = fract(Math.sin((i + 1) * 41.712) * 19283.4567);

      const center = this.routeCurve.getPoint(s1);
      const side = s2 < 0.5 ? -1 : 1;
      const dist = 5.5 + Math.pow(s3, 1.35) * 250;
      const ang = s2 * Math.PI * 2;
      tryPlaceTree(center.x + Math.cos(ang) * dist * side, center.z + Math.sin(ang) * dist, s3, 'scatter');
    }

    const dummy = new THREE.Object3D();
    const col = new THREE.Color();

    const makeAlphaFoliageMat = (mapTex) => {
      const m = new THREE.MeshStandardMaterial({
        map: mapTex,
        alphaTest: 0.38,
        side: THREE.DoubleSide,
        roughness: 0.8,
        metalness: 0.0,
        envMapIntensity: 0.75,
      });
      m.onBeforeCompile = (sh) => {
        sh.vertexShader = `
          attribute float aAo;
          varying float vLeafAo;
        ${sh.vertexShader}`.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           vLeafAo = aAo;`
        );
        sh.fragmentShader = `
          varying float vLeafAo;
        ${sh.fragmentShader}`.replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           diffuseColor.rgb *= vLeafAo;`
        );
      };
      return m;
    };

    const barkMat = new THREE.MeshStandardMaterial({
      map: this.botanicalAssets.barkTex,
      roughness: 0.92,
      metalness: 0.0,
    });
    const pineBarkMat = new THREE.MeshStandardMaterial({
      map: this.botanicalAssets.barkTex,
      color: 0xb88464, // warm Scots-pine reddish bark tint
      roughness: 0.9,
    });

    // Render Multi-Branch Botanical Broadleaf Trees
    if (broadleafTrees.length > 0) {
      const { woodGeo, foliageGeo } = this.botanicalAssets.broadleafProto;
      const leafMat = makeAlphaFoliageMat(this.botanicalAssets.broadleafTex);
      const n = broadleafTrees.length;

      const mWood = new THREE.InstancedMesh(woodGeo, barkMat, n);
      const mLeaves = new THREE.InstancedMesh(foliageGeo, leafMat, n);
      mWood.castShadow = true;
      mLeaves.castShadow = true;
      mLeaves.receiveShadow = true;

      const tints = [0xffffff, 0xeef5e4, 0xf5f0dc, 0xe6f0df, 0xf7f7e8];
      broadleafTrees.forEach((t, i) => {
        dummy.position.set(t.x, t.y, t.z);
        dummy.scale.set(t.scale, t.scale * (0.94 + (i % 4) * 0.04), t.scale);
        dummy.rotation.set(0, (i * 2.399) % (Math.PI * 2), 0);
        dummy.updateMatrix();
        mWood.setMatrixAt(i, dummy.matrix);
        mLeaves.setMatrixAt(i, dummy.matrix);
        mLeaves.setColorAt(i, col.setHex(tints[i % tints.length]));
      });
      this.worldGroup.add(mWood, mLeaves);
    }

    // Render Multi-Branch Botanical Scots Pines
    if (coniferTrees.length > 0) {
      const { woodGeo, foliageGeo } = this.botanicalAssets.pineProto;
      const pineMat = makeAlphaFoliageMat(this.botanicalAssets.pineTex);
      const n = coniferTrees.length;

      const mWood = new THREE.InstancedMesh(woodGeo, pineBarkMat, n);
      const mNeedles = new THREE.InstancedMesh(foliageGeo, pineMat, n);
      mWood.castShadow = true;
      mNeedles.castShadow = true;
      mNeedles.receiveShadow = true;

      coniferTrees.forEach((t, i) => {
        dummy.position.set(t.x, t.y, t.z);
        dummy.scale.set(t.scale, t.scale * (0.95 + (i % 3) * 0.05), t.scale);
        dummy.rotation.set(0, (i * 1.91) % (Math.PI * 2), 0);
        dummy.updateMatrix();
        mWood.setMatrixAt(i, dummy.matrix);
        mNeedles.setMatrixAt(i, dummy.matrix);
        const s = 0.9 + (i % 4) * 0.05;
        mNeedles.setColorAt(i, col.setRGB(s, s, s));
      });
      this.worldGroup.add(mWood, mNeedles);
    }

    // 3. Trailside Botanical Grass & Heather Verge Tufts ( strictly off paved urban streets & buildings!)
    const tufts = [];
    const maxTufts = this.isSoftwareWebGL ? 1100 : 2800;
    const tuftTries = maxTufts * 3;
    for (let i = 0; i < tuftTries && tufts.length < maxTufts; i++) {
      const s1 = fract(Math.sin((i + 11) * 31.415) * 43758.54);
      const s2 = fract(Math.sin((i + 11) * 73.19) * 19384.21);
      const s3 = fract(Math.sin((i + 11) * 53.77) * 29481.77);

      const rIdx = Math.min(this.route.points.length - 1, Math.round(s1 * (this.route.points.length - 1)));
      // Only spawn wild grass/heather tufts along off-road sectors or open park verges!
      const isOffroadPt = this.route.points[rIdx].surfaceCat !== 'paved';
      if (!isOffroadPt && s3 > 0.25) continue;

      const pt = this.routeCurve.getPoint(s1);
      const tan = this.routeCurve.getTangent(s1);
      let nx = -tan.z;
      let nz = tan.x;
      const l = Math.hypot(nx, nz) || 1;
      nx /= l;
      nz /= l;

      const side = s2 < 0.5 ? -1 : 1;
      const offset = (isOffroadPt ? 1.95 : 4.6) + Math.pow(s3, 1.8) * 13.0;
      const tx = pt.x + nx * offset * side;
      const tz = pt.z + nz * offset * side;

      const gx = toGridX(tx);
      const gy = toGridY(tz);
      const bits = mask[gy * G + gx];
      if ((bits & (1 | 4)) !== 0) continue; // never on buildings or water
      if (!isOffroadPt && (bits & 2) !== 0) continue;

      const ty = (this.terrain.worldXZToElevation(tx, tz) - this.terrain.minEle) * this.exag;
      tufts.push({ x: tx, y: ty, z: tz, scale: 0.72 + s3 * 0.65, isHeath: (bits & 8) === 0 && s2 > 0.68 });
    }

    if (tufts.length > 0) {
      const tuftMat = makeAlphaFoliageMat(this.botanicalAssets.tuftTex);
      const mTufts = new THREE.InstancedMesh(this.botanicalAssets.tuftProto, tuftMat, tufts.length);
      tufts.forEach((tf, i) => {
        dummy.position.set(tf.x, tf.y - 0.03, tf.z);
        dummy.scale.set(tf.scale, tf.scale, tf.scale);
        dummy.rotation.set(0, (i * 1.73) % (Math.PI * 2), 0);
        dummy.updateMatrix();
        mTufts.setMatrixAt(i, dummy.matrix);
        // Subtle Veluwe heather-violet or natural meadow-olive tinting
        mTufts.setColorAt(i, tf.isHeath ? col.setHex(0xc9b4c4) : col.setHex(0xdfe8cf));
      });
      this.worldGroup.add(mTufts);
    }

    // 4. Urban Street Life: Realistic Parked European Cars & Slim Dutch Street Lamps
    const lamps = [];
    const lampTaken = new Set();
    const parkedCars = [];
    const carTaken = new Set();

    for (const sl of this.recon?.streetLamps || []) {
      const w = this.terrain.latLonToWorld(sl.lat, sl.lon, this.exag);
      const k = `${Math.floor(w.x / 18)}:${Math.floor(w.z / 18)}`;
      if (!lampTaken.has(k)) {
        lampTaken.add(k);
        lamps.push({ x: w.x, y: w.y, z: w.z, rotY: 0 });
      }
      if (lamps.length >= 600) break;
    }

    for (let d = 20; d < totalM - 20; d += 18) {
      const u = d / totalM;
      const idx = Math.min(this.route.points.length - 1, Math.round(u * (this.route.points.length - 1)));
      const rPt = this.route.points[idx];
      if (rPt.surfaceCat !== 'paved') continue;

      const pt = this.routeCurve.getPoint(u);
      const gx = toGridX(pt.x);
      const gy = toGridY(pt.z);
      if ((mask[gy * G + gx] & 32) === 0) continue; // urban zones only

      const tan = this.routeCurve.getTangent(u);
      let nx = -tan.z;
      let nz = tan.x;
      const l = Math.hypot(nx, nz) || 1;
      nx /= l;
      nz /= l;

      // Street lamp every ~36m on curb
      if (Math.round(d) % 36 < 18 && lamps.length < 700) {
        const lx = pt.x + nx * 3.15;
        const lz = pt.z + nz * 3.15;
        if ((mask[toGridY(lz) * G + toGridX(lx)] & 1) === 0) {
          const lk = `${Math.floor(lx / 22)}:${Math.floor(lz / 22)}`;
          if (!lampTaken.has(lk)) {
            lampTaken.add(lk);
            const ly = (this.terrain.worldXZToElevation(lx, lz) - this.terrain.minEle) * this.exag;
            lamps.push({ x: lx, y: ly + 0.12, z: lz, rotY: Math.atan2(-nx, -nz) });
          }
        }
      }

      // Parallel-parked European hatchback car every ~54m along residential streets (strictly clear of rider lane & walls!)
      const hwTag = rPt.osmTags?.highway || '';
      if (
        ['residential', 'living_street', 'tertiary', 'unclassified', 'minor'].includes(hwTag) &&
        fract(Math.sin(d * 19.3) * 43758.5) > 0.62 &&
        parkedCars.length < 180
      ) {
        const side = fract(d * 0.13) > 0.5 ? 1 : -1;
        const cx = pt.x + nx * 2.85 * side;
        const cz = pt.z + nz * 2.85 * side;
        // Ensure car bay doesn't overlap a building wall (+3.4m mask) or canal!
        const cBits = mask[toGridY(cz) * G + toGridX(cx)];
        if ((cBits & (1 | 4)) === 0) {
          const ck = `${Math.floor(cx / 18)}:${Math.floor(cz / 18)}`;
          if (!carTaken.has(ck)) {
            carTaken.add(ck);
            const cy = (this.terrain.worldXZToElevation(cx, cz) - this.terrain.minEle) * this.exag + 0.08;
            parkedCars.push({ x: cx, y: cy, z: cz, rotY: Math.atan2(tan.x, tan.z) });
          }
        }
      }
    }

    if (lamps.length > 0) {
      const poleGeo = new THREE.CylinderGeometry(0.042, 0.064, 5.1, 7);
      poleGeo.translate(0, 2.55, 0);
      const armGeo = new THREE.BoxGeometry(0.055, 0.055, 0.92);
      armGeo.translate(0, 5.08, 0.41);

      const metalMat = new THREE.MeshStandardMaterial({
        color: 0x4b5258,
        roughness: 0.36,
        metalness: 0.72,
      });

      const mPoles = new THREE.InstancedMesh(poleGeo, metalMat, lamps.length);
      const mArms = new THREE.InstancedMesh(armGeo, metalMat, lamps.length);
      mPoles.castShadow = true;

      lamps.forEach((lp, i) => {
        dummy.position.set(lp.x, lp.y, lp.z);
        dummy.scale.set(1, 1, 1);
        dummy.rotation.set(0, lp.rotY, 0);
        dummy.updateMatrix();
        mPoles.setMatrixAt(i, dummy.matrix);
        mArms.setMatrixAt(i, dummy.matrix);
      });
      this.worldGroup.add(mPoles, mArms);
    }

    if (parkedCars.length > 0) {
      this._addInstancedParkedCars(parkedCars);
    }
  }

  _addInstancedParkedCars(cars) {
    const n = cars.length;
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();

    // Sculpted European compact hatchback/wagon lower body + greenhouse cabin + wheels
    const lowerGeo = new THREE.BoxGeometry(1.78, 0.56, 4.15);
    lowerGeo.translate(0, 0.50, 0);
    const cabinGeo = new THREE.BoxGeometry(1.52, 0.50, 2.25);
    cabinGeo.translate(0, 0.98, -0.18);
    const glassGeo = new THREE.BoxGeometry(1.54, 0.40, 2.05);
    glassGeo.translate(0, 0.99, -0.18);

    const paintMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.24,
      metalness: 0.55,
      envMapIntensity: 1.25,
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x162029,
      roughness: 0.08,
      metalness: 0.2,
      envMapIntensity: 1.4,
    });
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x1c1f22, roughness: 0.8 });

    const mLower = new THREE.InstancedMesh(lowerGeo, paintMat, n);
    const mCabin = new THREE.InstancedMesh(cabinGeo, paintMat, n);
    const mGlass = new THREE.InstancedMesh(glassGeo, glassMat, n);
    mLower.castShadow = true;
    mCabin.castShadow = true;
    mLower.receiveShadow = true;

    const wheelGeo = new THREE.CylinderGeometry(0.31, 0.31, 1.84, 12);
    wheelGeo.rotateZ(Math.PI / 2);
    wheelGeo.translate(0, 0.31, 0);
    const mAxleF = new THREE.InstancedMesh(wheelGeo, wheelMat, n);
    const mAxleR = new THREE.InstancedMesh(wheelGeo, wheelMat, n);

    const carPaints = [0x3d444d, 0xb8bec4, 0x1f2630, 0xdde1e4, 0x243447, 0x5c6166, 0x4a2525];

    cars.forEach((c, i) => {
      dummy.position.set(c.x, c.y, c.z);
      dummy.rotation.set(0, c.rotY, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mLower.setMatrixAt(i, dummy.matrix);
      mCabin.setMatrixAt(i, dummy.matrix);
      mGlass.setMatrixAt(i, dummy.matrix);

      col.setHex(carPaints[i % carPaints.length]);
      mLower.setColorAt(i, col);
      mCabin.setColorAt(i, col);

      const fwdX = Math.sin(c.rotY);
      const fwdZ = Math.cos(c.rotY);
      dummy.position.set(c.x + fwdX * 1.28, c.y, c.z + fwdZ * 1.28);
      dummy.updateMatrix();
      mAxleF.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x - fwdX * 1.28, c.y, c.z - fwdZ * 1.28);
      dummy.updateMatrix();
      mAxleR.setMatrixAt(i, dummy.matrix);
    });

    this.worldGroup.add(mLower, mCabin, mGlass, mAxleF, mAxleR);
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
      this.sunLight.intensity = 2.2;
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
      this.sunLight.color.setHex(0xfff5e4);
      this.sunLight.intensity = 2.05;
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
    pos.y = Math.max(pt.y, groundY) + 0.085;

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

    this.sunLight.target.position.copy(pose.pos);
    this.sunLight.position.copy(pose.pos).add(this.sunOffset);
    this._updateHdGroundTiles(pose.pos);
  }

  wakeRender(seconds = 1.6) {
    this.activeRenderUntil = Math.max(this.activeRenderUntil || 0, performance.now() + seconds * 1000);
  }

  _renderFrame() {
    if (this.composer && this.cameraMode !== 'overview') {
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
      this.clock.getDelta();
      return;
    }

    this.lastFrameRenderMs = now;
    const dt = Math.min(0.05, this.clock.getDelta());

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

      if (this.nearWallGrid && this.nearWallGrid.size > 0) {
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
            const segs = this.nearWallGrid.get(`${gx}:${gz}`);
            if (!segs) continue;
            for (let s = 0; s < segs.length; s++) {
              const seg = segs[s];
              if (desiredCam.y > seg.yTop + 0.35) continue;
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

      this.camera.position.lerp(desiredCam, Math.min(1, dt * 10));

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

function fract(x) {
  return x - Math.floor(x);
}
