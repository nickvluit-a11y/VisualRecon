// Shared surface materials for buildings, foliage and water.
import * as THREE from 'three';

// Screen-space bump mapping (Mikkelsen surface gradient)
export const GLSL_BUMP_HELPER = `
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

const patch = (src, pairs) => pairs.reduce((s, [a, b]) => s.replace(a, b), src);

export function createTrimMaterial() {
  return new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide });
}

/** Brick or plaster facades with doors, windows, sills and curtains, drawn per pixel. */
export function createFacadeMaterial(uNight = { value: 0 }) {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.03, envMapIntensity: 1.0, side: THREE.DoubleSide });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uNight;
    shader.vertexShader = `
      attribute vec2 aWallUv;
      attribute vec4 aWallMeta;
      attribute vec4 aWallCol;
      varying vec2 vWallUv;
      varying vec4 vWallMeta;
      varying vec4 vWallCol;
      varying float vCamDist;
      ${shader.vertexShader}`.replace('#include <begin_vertex>', `#include <begin_vertex>
        vWallUv = aWallUv;
        vWallMeta = aWallMeta;
        vWallCol = aWallCol;
        vCamDist = -(modelViewMatrix * vec4(transformed, 1.0)).z;`);

    shader.fragmentShader = patch(`
      uniform float uNight;
      varying vec2 vWallUv;
      varying vec4 vWallMeta;
      varying vec4 vWallCol;
      varying float vCamDist;
      float pWallRough;
      float pWallMetal;
      float pWallBump;
      vec3 pWallEmit;
      float bHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float bNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(bHash(i), bHash(i + vec2(1, 0)), f.x), mix(bHash(i + vec2(0, 1)), bHash(i + vec2(1, 1)), f.x), f.y);
      }
      float box(vec2 p, vec2 lo, vec2 hi, vec2 aa) {
        vec2 a = smoothstep(lo - aa, lo + aa, p) * (1.0 - smoothstep(hi - aa, hi + aa, p));
        return a.x * a.y;
      }
      // Window in metres: p from its lower-left corner, sz its size. Writes colour, roughness, relief.
      void drawWindow(inout vec3 col, vec2 p, vec2 sz, vec2 aa, float id, vec3 frame, float bars) {
        float hole = box(p, vec2(0.0), sz, aa);
        if (hole < 0.004) return;
        float fw = 0.065;
        float glass = box(p, vec2(fw), sz - fw, aa);
        if (bars > 0.5) glass *= 1.0 - box(p, vec2(sz.x * 0.5 - 0.028, 0.0), vec2(sz.x * 0.5 + 0.028, sz.y), aa);
        if (bars > 1.5) glass *= 1.0 - box(p, vec2(0.0, sz.y * 0.68 - 0.026), vec2(sz.x, sz.y * 0.68 + 0.026), aa);
        float rnd = bHash(vec2(id, 3.7));
        vec2 q = p / sz;
        float litRoom = step(0.52, rnd) * uNight;
        vec3 warmLamp = mix(vec3(0.96, 0.72, 0.38), vec3(0.92, 0.84, 0.64), fract(rnd * 13.7));
        vec3 room = mix(vec3(0.030, 0.038, 0.048), vec3(0.16, 0.125, 0.085), smoothstep(0.72, 1.0, rnd));
        room = mix(room, warmLamp * (0.55 + 0.45 * q.y), litRoom * 0.85);
        float drape = smoothstep(0.26, 0.15, min(q.x, 1.0 - q.x)) * step(0.3, rnd);
        room = mix(room, vec3(0.42, 0.41, 0.38) * (0.8 + 0.2 * sin(q.x * 90.0)), drape * 0.75);
        float blind = step(1.0 - 0.34 * fract(rnd * 9.1), q.y) * step(0.55, fract(rnd * 5.3));
        room = mix(room, vec3(0.48, 0.47, 0.43), blind * 0.7);
        float reveal = smoothstep(0.0, 0.10, sz.y - p.y) * (0.55 + 0.45 * smoothstep(0.0, 0.07, p.x));
        vec3 inner = mix(frame * (0.55 + 0.45 * reveal), room * (0.55 + 0.45 * reveal), glass);
        col = mix(col, inner, hole);
        pWallEmit = mix(pWallEmit, warmLamp * glass * litRoom * (1.0 - blind * 0.55) * 0.85, hole);
        pWallRough = mix(pWallRough, mix(0.45, 0.06, glass), hole);
        pWallMetal = mix(pWallMetal, 0.0, hole);
        pWallBump = mix(pWallBump, mix(-0.5, -1.0, glass), hole);
      }
      ${GLSL_BUMP_HELPER}
      ${shader.fragmentShader}`, [
      ['#include <color_fragment>', `#include <color_fragment>
        float uM = vWallUv.x;
        float vM = vWallUv.y;
        float wallLen = vWallMeta.x;
        float wallH = vWallMeta.y;
        float seed = vWallMeta.z;
        float kind = floor(vWallMeta.w + 0.5);
        vec2 aa = max(fwidth(vWallUv) * 0.7, vec2(0.004));
        pWallRough = 0.9;
        pWallMetal = 0.0;
        pWallBump = 0.0;
        pWallEmit = vec3(0.0);

        vec3 base = vWallCol.rgb;
        // Weathering keeps large walls from looking like flat paint
        base *= 0.90 + 0.20 * bNoise(vWallUv * vec2(0.45, 0.7) + seed * 37.0);
        base *= 0.96 + 0.08 * bNoise(vWallUv * 5.0 + seed * 11.0);

        float brickFade = vWallCol.a * (1.0 - smoothstep(0.10, 0.34, max(aa.x / 0.21, aa.y / 0.066)));
        if (brickFade > 0.01) {
          float row = floor(vM / 0.066);
          float bx = uM / 0.21 + mod(row, 2.0) * 0.5;
          vec2 f = vec2(fract(bx), fract(vM / 0.066));
          vec2 w = vec2(aa.x / 0.21, aa.y / 0.066);
          float joint = max(1.0 - smoothstep(0.045, 0.045 + w.x + 0.03, f.x), 1.0 - smoothstep(0.13, 0.13 + w.y + 0.05, f.y));
          float tone = 0.80 + 0.40 * bHash(vec2(floor(bx), row));
          vec3 mortar = mix(base, vec3(0.45, 0.42, 0.37), 0.6);
          base = mix(base, mix(base * tone, mortar, joint * 0.75), brickFade);
          pWallBump = (1.0 - joint) * 0.5 * brickFade;
        }

        bool isHouse = kind < 0.5;
        vec3 col = base;
        if (kind < 1.5 || kind > 3.5) {
          float plinth = 1.0 - smoothstep(0.34 - aa.y, 0.34 + aa.y, vM);
          col = mix(col, vec3(0.12, 0.12, 0.12), plinth * 0.7);
          col *= 0.72 + 0.28 * smoothstep(0.0, 1.4, vM);
        }

        float winId = floor(seed * 511.0);
        vec3 frame = seed > 0.84 ? vec3(0.05, 0.055, 0.06) : vec3(0.72, 0.71, 0.67);

        if (isHouse && wallH >= 2.2 && wallLen >= 1.9) {
          float storyH = wallH < 3.6 ? wallH : 2.85;
          float ground = wallH < 3.6 ? wallH : 3.0;
          float story = vM < ground ? 0.0 : 1.0 + floor((vM - ground) / storyH);
          float sy = vM < ground ? vM : mod(vM - ground, storyH);
          float topOfStory = vM < ground ? ground : ground + story * storyH;
          bool fits = topOfStory < wallH + 0.25;
          bool block = wallH > 9.5;
          float target = block ? 3.1 : 2.45;
          float n = max(1.0, floor((wallLen - 0.5) / target + 0.35));
          float bay = (wallLen - 0.5) / n;
          float lx = uM - 0.25;
          float idx = floor(lx / bay);
          float x = lx - idx * bay;
          if (fits && lx > 0.0 && idx < n && sy > 0.0) {
            float id = idx * 13.0 + story * 71.0 + winId;
            float unit = floor(uM / 5.6);
            bool door = story < 0.5 && wallLen > 3.6 && !block && mod(idx + floor(seed * 5.0), max(2.0, min(n, 3.0))) < 0.5;
            float wide = story < 0.5 && !block ? min(bay - 0.55, 1.9) : min(bay - 0.7, block ? 2.0 : 1.35);
            float sill = story < 0.5 ? (block ? 0.9 : 0.62) : 0.85;
            float high = min(story < 0.5 ? 1.75 : 1.4, (vM < ground ? ground : storyH) - sill - 0.35);
            if (door) {
              vec2 sz = vec2(0.98, 2.35);
              vec2 p = vec2(x - (bay - sz.x) * 0.5, sy - 0.08);
              float hole = box(p, vec2(-0.08, 0.0), sz + vec2(0.08, 0.08), aa);
              float leaf = box(p, vec2(0.0), vec2(sz.x, 2.0), aa);
              float light = box(p, vec2(0.06, 2.06), vec2(sz.x - 0.06, sz.y - 0.02), aa) + box(p, vec2(0.26, 1.15), vec2(sz.x - 0.26, 1.8), aa) * step(0.4, bHash(vec2(unit, winId)));
              float pick = bHash(vec2(unit + 5.0, winId));
              vec3 paint = pick > 0.75 ? vec3(0.02, 0.07, 0.05) : pick > 0.5 ? vec3(0.02, 0.04, 0.09) : pick > 0.25 ? vec3(0.13, 0.05, 0.03) : vec3(0.10, 0.11, 0.12);
              vec3 dc = mix(frame, paint, leaf);
              dc = mix(dc, vec3(0.03, 0.04, 0.05), clamp(light, 0.0, 1.0));
              col = mix(col, dc, hole);
              pWallRough = mix(pWallRough, light > 0.5 ? 0.07 : 0.38, hole);
              pWallBump = mix(pWallBump, -0.6, hole);
            } else if (wide > 0.45 && high > 0.5) {
              vec2 p = vec2(x - (bay - wide) * 0.5, sy - sill);
              // Soldier-course lintel above and stone sill below
              float lintel = box(p, vec2(-0.08, high), vec2(wide + 0.08, high + 0.21), aa) * vWallCol.a;
              col = mix(col, base * (0.82 + 0.2 * step(0.12, fract(uM / 0.07))), lintel * 0.8);
              float sillMask = box(p, vec2(-0.07, -0.09), vec2(wide + 0.07, 0.0), aa);
              col = mix(col, vec3(0.42, 0.41, 0.38), sillMask);
              pWallBump = mix(pWallBump, 1.0, sillMask);
              drawWindow(col, p, vec2(wide, high), aa, id, frame, wide > 1.0 ? (seed < 0.45 ? 2.0 : 1.0) : 0.0);
            }
          }
          if (wallH > 9.5 && story > 0.5 && vWallCol.a > 0.5) {
            float band = 1.0 - smoothstep(0.10, 0.10 + aa.y, sy);
            col = mix(col, vec3(0.46, 0.45, 0.42), band * 0.45);
          }
          // Rainwater pipe between neighbours
          float pipe = 1.0 - smoothstep(0.04, 0.04 + aa.x, abs(uM - 0.14));
          col = mix(col, vec3(0.24, 0.26, 0.28), pipe * step(4.0, wallLen));
        } else if (kind > 0.5 && kind < 1.5 && wallLen > 4.5) {
          vec2 sz = vec2(0.95, 1.15);
          vec2 p = vec2(uM - (wallLen - sz.x) * 0.5, vM - wallH - 0.55);
          drawWindow(col, p, sz, aa, winId + 3.0, frame, 1.0);
        } else if (kind > 1.5 && kind < 2.5) {
          float n = max(1.0, floor(wallLen / 1.0 + 0.3));
          float bay = (wallLen - 0.12) / n;
          float lx = uM - 0.06;
          float i = floor(lx / bay);
          drawWindow(col, vec2(lx - i * bay - 0.03, vM - 0.2), vec2(bay - 0.06, max(0.3, wallH - 0.34)), aa, i + winId, frame, 0.0);
        } else if (kind > 3.5 && wallLen > 3.0 && wallH > 4.0) {
          // Pointed church windows with tracery, between buttress strips
          float n = max(1.0, floor(wallLen / 4.2 + 0.4));
          float bay = wallLen / n;
          float i = floor(uM / bay);
          float cx = uM - (i + 0.5) * bay;
          float w = min(0.95, bay * 0.28);
          float y0 = min(2.4, wallH * 0.25);
          float y1 = wallH * 0.80;
          float yy = (vM - (y1 - w * 1.7)) / (w * 1.7);
          float halfW = yy > 0.0 ? w * sqrt(max(0.0, 1.0 - yy * yy * 0.98)) * (1.0 - 0.25 * yy) : w;
          float inside = (1.0 - smoothstep(halfW - aa.x, halfW + aa.x, abs(cx))) * smoothstep(y0 - aa.y, y0 + aa.y, vM) * (1.0 - smoothstep(y1 - aa.y, y1 + aa.y, vM));
          float edge = (1.0 - smoothstep(halfW + 0.16, halfW + 0.16 + aa.x, abs(cx))) * step(y0 - 0.2, vM) * step(vM, y1 + 0.3);
          float strip = 1.0 - smoothstep(0.28, 0.28 + aa.x, bay * 0.5 - abs(cx));
          col = mix(col, base * 0.85, strip);
          pWallBump = mix(pWallBump, 1.0, strip);
          col = mix(col, vec3(0.44, 0.41, 0.34), edge * 0.8);
          float lead = max(1.0 - smoothstep(0.035, 0.035 + aa.x, abs(cx)), 1.0 - smoothstep(0.03, 0.03 + aa.y, abs(fract(vM / 0.9) - 0.5) * 0.9));
          vec3 glass = mix(vec3(0.03, 0.04, 0.055), vec3(0.09, 0.05, 0.06), bHash(floor(vec2(cx * 4.0, vM * 3.0)) + i));
          col = mix(col, mix(glass, vec3(0.3, 0.28, 0.24), lead), inside);
          pWallRough = mix(pWallRough, 0.2, inside);
          pWallBump = mix(pWallBump, -1.0, inside);
        }
        if (isHouse || kind > 3.5) col *= 1.0 - 0.38 * smoothstep(wallH - 0.55, wallH - 0.02, vM) * step(vM, wallH + 0.02);
        diffuseColor.rgb = col;`],
      ['#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += pWallEmit;'],
      ['#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = pWallRough;'],
      ['#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = pWallMetal;'],
      ['#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        if (vCamDist < 60.0) normal = perturbNormalFromBump(normal, vViewPosition, pWallBump, 0.022 * (1.0 - vCamDist / 60.0));`],
    ]);
  };
  return mat;
}

export function createRoofMaterial() {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.74, metalness: 0.0, envMapIntensity: 0.7, side: THREE.DoubleSide });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = patch(shader.vertexShader, [
      ['#include <common>', '#include <common>\nvarying vec3 vRoofPos;\nvarying vec3 vRoofNorm;\nvarying float vRoofDist;'],
      ['#include <begin_vertex>', `#include <begin_vertex>
        vRoofPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vRoofNorm = normalize(mat3(modelMatrix) * objectNormal);
        vRoofDist = -(modelViewMatrix * vec4(transformed, 1.0)).z;`],
    ]);
    shader.fragmentShader = patch(shader.fragmentShader, [
      ['#include <common>', `#include <common>
        varying vec3 vRoofPos;
        varying vec3 vRoofNorm;
        varying float vRoofDist;
        float pRoofBump;
        float roofHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        ${GLSL_BUMP_HELPER}`],
      ['#include <color_fragment>', `#include <color_fragment>
        pRoofBump = 0.0;
        vec3 rn = normalize(vRoofNorm);
        float flatness = abs(rn.y);
        if (flatness < 0.97) {
          // Rows of clay tiles: courses follow the slope, waves run across it
          vec2 dir = normalize(vec2(rn.z, -rn.x) + 1e-5);
          float across = dot(vRoofPos.xz, dir) / 0.225;
          float down = vRoofPos.y / max(0.2, sqrt(1.0 - flatness * flatness)) / 0.33;
          float fw = max(fwidth(across), fwidth(down));
          float detail = 1.0 - smoothstep(0.25, 0.75, fw);
          float wave = sin(across * 6.2832) * 0.5 + 0.5;
          float course = fract(down);
          float tone = 0.84 + 0.32 * roofHash(floor(vec2(across, down)));
          diffuseColor.rgb *= mix(1.0, tone * (0.80 + 0.24 * wave) * (0.72 + 0.32 * smoothstep(0.0, 0.22, course)), detail);
          pRoofBump = (wave * 0.55 + (1.0 - course) * 0.45) * detail;
        }
        diffuseColor.rgb *= 0.95 + 0.1 * sin(vRoofPos.x * 0.7 + 1.3 * sin(vRoofPos.z * 0.9));`],
      ['#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        if (vRoofDist < 90.0) normal = perturbNormalFromBump(normal, vViewPosition, pRoofBump, 0.03 * (1.0 - vRoofDist / 90.0));`],
    ]);
  };
  return mat;
}

/** Leaf cards: soft cut-out edges, crown-shaped shading from both sides, light shining through, wind. */
export function createFoliageMaterial(map, uTime, { sway = 0.05, translucency = 0.35 } = {}) {
  const mat = new THREE.MeshStandardMaterial({ map, alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.86, metalness: 0, envMapIntensity: 0.8 });
  mat.alphaToCoverage = true;
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.vertexShader = `
      attribute float aAo;
      uniform float uTime;
      varying float vLeafAo;
      ${sh.vertexShader}`.replace('#include <begin_vertex>', `#include <begin_vertex>
        vLeafAo = aAo;
        #ifdef USE_INSTANCING
          float phase = instanceMatrix[3].x * 0.35 + instanceMatrix[3].z * 0.27;
          float bend = ${sway.toFixed(3)} * smoothstep(0.0, 4.0, position.y + ${sway > 0.06 ? '3.0' : '0.0'});
          transformed.x += sin(uTime * 1.5 + phase + position.y * 0.5) * bend;
          transformed.z += cos(uTime * 1.2 + phase + position.x * 0.7) * bend * 0.7;
        #endif`);
    sh.fragmentShader = patch(`varying float vLeafAo;\n${sh.fragmentShader}`, [
      ['#include <color_fragment>', `#include <color_fragment>
        diffuseColor.rgb *= vLeafAo;
        // Smaller mip levels average leaves away; boost alpha so distant crowns stay full
        vec2 leafPx = fwidth(vMapUv) * 512.0;
        diffuseColor.a *= 1.0 + max(0.0, log2(max(leafPx.x, leafPx.y))) * 0.42;`],
      // Crown normals must not flip on the back of a card, or half the leaves turn black
      ['#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal = normalize(vNormal);\nnonPerturbedNormal = normal;'],
      ['#include <lights_fragment_end>', `#include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
          float through = pow(max(0.0, dot(-geometryNormal, directionalLights[0].direction)), 1.0) * 0.6
                        + 0.4 * pow(max(0.0, dot(-geometryViewDir, directionalLights[0].direction)), 3.0);
          reflectedLight.directDiffuse += diffuseColor.rgb * vec3(1.05, 1.1, 0.55) * directionalLights[0].color * through * ${translucency.toFixed(2)} * RECIPROCAL_PI;
        #endif`],
    ]);
  };
  return mat;
}

/** Water with moving ripples that reflects the sky and shows a darker, greener depth. */
export function createWaterMaterial(uTime) {
  const mat = new THREE.MeshStandardMaterial({
    color: 0x1d3338, roughness: 0.08, metalness: 0, envMapIntensity: 1.25, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
  });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.vertexShader = patch(sh.vertexShader, [
      ['#include <common>', '#include <common>\nvarying vec3 vWaterPos;'],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvWaterPos = (modelMatrix * vec4(transformed, 1.0)).xyz;'],
    ]);
    sh.fragmentShader = patch(sh.fragmentShader, [
      ['#include <common>', `#include <common>
        uniform float uTime;
        varying vec3 vWaterPos;
        float wHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float wNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
          return mix(mix(wHash(i), wHash(i + vec2(1, 0)), f.x), mix(wHash(i + vec2(0, 1)), wHash(i + vec2(1, 1)), f.x), f.y);
        }
        float wHeight(vec2 p) {
          return wNoise(p * 0.55 + vec2(uTime * 0.16, uTime * 0.10)) * 0.55
               + wNoise(p * 1.7 - vec2(uTime * 0.28, -uTime * 0.17)) * 0.28
               + wNoise(p * 4.6 + vec2(-uTime * 0.4, uTime * 0.45)) * 0.10;
        }`],
      ['#include <color_fragment>', `#include <color_fragment>
        diffuseColor.rgb *= 0.8 + 0.5 * wNoise(vWaterPos.xz * 0.06);`],
      ['#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        float wd = length(vViewPosition);
        float e = 0.08 + wd * 0.002;
        float amp = 0.20 / (1.0 + wd * 0.022);
        float h0 = wHeight(vWaterPos.xz);
        vec3 wn = normalize(vec3((h0 - wHeight(vWaterPos.xz + vec2(e, 0.0))) / e * amp, 1.0, (h0 - wHeight(vWaterPos.xz + vec2(0.0, e))) / e * amp));
        normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);`],
    ]);
  };
  return mat;
}
