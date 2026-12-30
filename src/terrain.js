// High-Resolution True-Color Orthophoto (PDOK 8-25cm NL + Esri Global) + DEM Terrain Compiler

const EARTH_CIRCUM_M = 40075016.686;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function lonToTileX(lon, z) {
  return ((lon + 180) / 360) * 2 ** z;
}

export function latToTileY(lat, z) {
  const rad = lat * DEG_TO_RAD;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z;
}

export function tileXToLon(fx, z) {
  return (fx / 2 ** z) * 360 - 180;
}

export function tileYToLat(fy, z) {
  const n = Math.PI - (2 * Math.PI * fy) / 2 ** z;
  return RAD_TO_DEG * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function isInsideNetherlandsInterior(lat, lon) {
  return lat >= 50.82 && lat <= 53.54 && lon >= 3.38 && lon <= 7.18;
}

export function isMobileOrLowMemDevice() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isTouchMac = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  const isMobileUa = /iPhone|iPad|iPod|Android|Mobile/i.test(ua);
  const isCoarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
  const lowRam = Boolean(navigator.deviceMemory && navigator.deviceMemory <= 4);
  return isMobileUa || isTouchMac || isCoarse || lowRam;
}

function chooseTileRange(minLat, maxLat, minLon, maxLon, maxZ, minZ, maxTiles) {
  for (let z = maxZ; z >= minZ; z--) {
    const x0 = Math.floor(lonToTileX(minLon, z));
    const x1 = Math.floor(lonToTileX(maxLon, z));
    const y0 = Math.floor(latToTileY(maxLat, z));
    const y1 = Math.floor(latToTileY(minLat, z));
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (count <= maxTiles) {
      return { z, x0, x1, y0, y1 };
    }
  }
  const z = minZ;
  return {
    z,
    x0: Math.floor(lonToTileX(minLon, z)),
    x1: Math.floor(lonToTileX(maxLon, z)),
    y0: Math.floor(latToTileY(maxLat, z)),
    y1: Math.floor(latToTileY(minLat, z)),
  };
}

function loadImage(url, timeoutMs = 7000) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => {
      img.src = '';
      resolve(null);
    }, timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = url;
  });
}

// Reusable 16x16 scratch canvas to detect blank white border tiles from national WMTS
const checkCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
if (checkCanvas) {
  checkCanvas.width = 16;
  checkCanvas.height = 16;
}
const checkCtx = checkCanvas ? checkCanvas.getContext('2d', { willReadFrequently: true }) : null;

function hasBlankBorderCorners(img) {
  if (!checkCtx) return false;
  checkCtx.clearRect(0, 0, 16, 16);
  checkCtx.drawImage(img, 0, 0, 16, 16);
  const d = checkCtx.getImageData(0, 0, 16, 16).data;
  const corners = [0, 15, 16 * 15, 16 * 16 - 1];
  for (const idx of corners) {
    const o = idx * 4;
    if (d[o + 3] < 200) return true;
    // Pure white or pure black no-data border fill
    if (d[o] > 250 && d[o + 1] > 250 && d[o + 2] > 250) return true;
    if (d[o] < 3 && d[o + 1] < 3 && d[o + 2] < 3) return true;
  }
  return false;
}

/**
 * Loads the sharpest available aerial orthophoto tile:
 * - Inside the Netherlands: official PDOK Actueel_orthoHR (8-25cm true-color RGB!)
 * - Border/International fallback: Esri World Imagery
 */
export async function loadTileBatchImages(kind, z, tileCoords, preferPdok = false) {
  if (!tileCoords.length) return [];
  const results = [];
  const chunkSize = 32;

  for (let i = 0; i < tileCoords.length; i += chunkSize) {
    const slice = tileCoords.slice(i, i + chunkSize);
    const tilesParam = slice.map(([tx, ty]) => `${tx},${ty}`).join(';');
    const url = `/api/tile-batch?kind=${kind}&z=${z}&pdok=${preferPdok ? '1' : '0'}&tiles=${encodeURIComponent(tilesParam)}`;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 45000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = await res.json();
      if (!Array.isArray(json?.tiles)) continue;

      const decoded = await Promise.all(
        json.tiles.map(async (item) => {
          const img = await loadImage(`data:${item.mime || 'image/jpeg'};base64,${item.b64}`, 4000);
          if (!img) return null;
          if (kind === 'ortho' && hasBlankBorderCorners(img)) return null;
          return { tx: item.tx, ty: item.ty, img };
        })
      );
      for (const d of decoded) {
        if (d) results.push(d);
      }
    } catch {
      /* continue remaining chunks */
    }
  }
  return results;
}

export async function loadBestOrthoTile(z, tx, ty, tryPdok = false) {
  const arr = await loadTileBatchImages('ortho', z, [[tx, ty]], tryPdok);
  return arr[0]?.img || null;
}

export async function compileTerrainForRoute(route, onProgress) {
  const padLat = Math.max(0.0045, (route.bounds.maxLat - route.bounds.minLat) * 0.22);
  const padLon = Math.max(0.007, (route.bounds.maxLon - route.bounds.minLon) * 0.22);
  const minLat = route.bounds.minLat - padLat;
  const maxLat = route.bounds.maxLat + padLat;
  const minLon = route.bounds.minLon - padLon;
  const maxLon = route.bounds.maxLon + padLon;

  const centerLat = (minLat + maxLat) / 2;
  const centerLon = (minLon + maxLon) / 2;
  const usePdok = isInsideNetherlandsInterior(centerLat, centerLon);

  const isLean = isMobileOrLowMemDevice();
  const demSpec = chooseTileRange(minLat, maxLat, minLon, maxLon, 14, 9, 16);
  const orthoSpec = chooseTileRange(minLat, maxLat, minLon, maxLon, 16, 11, isLean ? 20 : 36);

  const z = demSpec.z;
  const n = 2 ** z;
  const fxMin = lonToTileX(minLon, z);
  const fxMax = lonToTileX(maxLon, z);
  const fyMin = latToTileY(maxLat, z);
  const fyMax = latToTileY(minLat, z);

  const metersPerTile = (EARTH_CIRCUM_M * Math.cos(centerLat * DEG_TO_RAD)) / n;
  const widthM = (fxMax - fxMin) * metersPerTile;
  const depthM = (fyMax - fyMin) * metersPerTile;

  const demCols = demSpec.x1 - demSpec.x0 + 1;
  const demRows = demSpec.y1 - demSpec.y0 + 1;
  const orthoCols = orthoSpec.x1 - orthoSpec.x0 + 1;
  const orthoRows = orthoSpec.y1 - orthoSpec.y0 + 1;

  onProgress?.(
    `Streaming ${usePdok ? 'PDOK HD Dutch orthophotos' : 'high-res aerial imagery'} & elevation…`
  );

  const demCanvas = document.createElement('canvas');
  demCanvas.width = demCols * 256;
  demCanvas.height = demRows * 256;
  const demCtx = demCanvas.getContext('2d', { willReadFrequently: true });

  const satRawCanvas = document.createElement('canvas');
  satRawCanvas.width = orthoCols * 256;
  satRawCanvas.height = orthoRows * 256;
  const satRawCtx = satRawCanvas.getContext('2d');
  satRawCtx.fillStyle = '#536148';
  satRawCtx.fillRect(0, 0, satRawCanvas.width, satRawCanvas.height);

  const demCoords = [];
  for (let ty = demSpec.y0; ty <= demSpec.y1; ty++) {
    for (let tx = demSpec.x0; tx <= demSpec.x1; tx++) {
      demCoords.push([tx, ty]);
    }
  }

  const orthoCoords = [];
  for (let ty = orthoSpec.y0; ty <= orthoSpec.y1; ty++) {
    for (let tx = orthoSpec.x0; tx <= orthoSpec.x1; tx++) {
      orthoCoords.push([tx, ty]);
    }
  }

  const [demTiles, orthoTiles] = await Promise.all([
    loadTileBatchImages('dem', z, demCoords, false),
    loadTileBatchImages('ortho', orthoSpec.z, orthoCoords, usePdok),
  ]);

  let demLoadedCount = 0;
  for (const { tx, ty, img } of demTiles) {
    demCtx.drawImage(img, (tx - demSpec.x0) * 256, (ty - demSpec.y0) * 256, 256, 256);
    demLoadedCount++;
  }

  let satLoadedCount = 0;
  for (const { tx, ty, img } of orthoTiles) {
    satRawCtx.drawImage(img, (tx - orthoSpec.x0) * 256, (ty - orthoSpec.y0) * 256, 256, 256);
    satLoadedCount++;
  }

  // Aim for ~12 m terrain cells so hills stay round; lean mobile tier caps at 256x256
  const maxGrid = isLean ? 256 : 384;
  const gridX = Math.max(128, Math.min(maxGrid, Math.round(widthM / 12)));
  const gridY = Math.max(128, Math.min(maxGrid, Math.round(depthM / 12)));
  const gw = gridX + 1;
  const gh = gridY + 1;
  const rawGrid = new Float32Array(gw * gh);

  if (demLoadedCount > 0) {
    const rawW = demCanvas.width;
    const rawH = demCanvas.height;
    const imgData = demCtx.getImageData(0, 0, rawW, rawH).data;

    const sampleDemPixel = (fx, fy) => {
      const px = Math.max(0, Math.min(rawW - 1.001, (fx - demSpec.x0) * 256));
      const py = Math.max(0, Math.min(rawH - 1.001, (fy - demSpec.y0) * 256));
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      const tx = px - ix;
      const ty = py - iy;

      const decode = (x, y) => {
        const off = (y * rawW + x) * 4;
        if (imgData[off + 3] === 0) return 0;
        const h = imgData[off] * 256 + imgData[off + 1] + imgData[off + 2] / 256 - 32768;
        return h < -500 || h > 9000 ? 0 : h;
      };

      const h00 = decode(ix, iy);
      const h10 = decode(ix + 1, iy);
      const h01 = decode(ix, iy + 1);
      const h11 = decode(ix + 1, iy + 1);
      return (h00 + (h10 - h00) * tx) * (1 - ty) + (h01 + (h11 - h01) * tx) * ty;
    };

    for (let iy = 0; iy < gh; iy++) {
      const fy = fyMin + (iy / gridY) * (fyMax - fyMin);
      for (let ix = 0; ix < gw; ix++) {
        const fx = fxMin + (ix / gridX) * (fxMax - fxMin);
        rawGrid[iy * gw + ix] = sampleDemPixel(fx, fy);
      }
    }
  } else {
    const base = route.points[0]?.gpxEle ?? 12;
    rawGrid.fill(base);
  }
  // Free native 2D canvas backing store immediately (essential for WebKit / iOS Safari!)
  demCanvas.width = 0;
  demCanvas.height = 0;

  // Gaussian smoothing removes canopy/roof lumps in the elevation data so streets stay smooth
  const smoothed = new Float32Array(rawGrid);
  const temp = new Float32Array(gw * gh);
  const cellM = Math.max(widthM / gridX, depthM / gridY);
  const smoothPasses = Math.max(3, Math.min(10, Math.round((26 / cellM) ** 2)));
  for (let pass = 0; pass < smoothPasses; pass++) {
    for (let iy = 0; iy < gh; iy++) {
      for (let ix = 0; ix < gw; ix++) {
        let sum = 0;
        let wSum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = Math.max(0, Math.min(gh - 1, iy + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const nx = Math.max(0, Math.min(gw - 1, ix + dx));
            const w = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
            sum += smoothed[ny * gw + nx] * w;
            wSum += w;
          }
        }
        temp[iy * gw + ix] = sum / wSum;
      }
    }
    smoothed.set(temp);
  }

  let minEle = Infinity;
  let maxEle = -Infinity;
  for (let i = 0; i < smoothed.length; i++) {
    if (smoothed[i] < minEle) minEle = smoothed[i];
    if (smoothed[i] > maxEle) maxEle = smoothed[i];
  }

  // Build crisp True-Color Macro Orthophoto Canvas (1024 on mobile = 4 MB, 2048 on desktop = 16 MB; never 67 MB 4096!)
  const ofxMin = lonToTileX(minLon, orthoSpec.z);
  const ofxMax = lonToTileX(maxLon, orthoSpec.z);
  const ofyMin = latToTileY(maxLat, orthoSpec.z);
  const ofyMax = latToTileY(minLat, orthoSpec.z);

  const cropX = (ofxMin - orthoSpec.x0) * 256;
  const cropY = (ofyMin - orthoSpec.y0) * 256;
  const cropW = (ofxMax - ofxMin) * 256;
  const cropH = (ofyMax - ofyMin) * 256;

  const orthoSize = isLean ? 1024 : 2048;
  const orthoCanvas = document.createElement('canvas');
  orthoCanvas.width = orthoSize;
  orthoCanvas.height = orthoSize;
  const orthoCtx = orthoCanvas.getContext('2d');
  orthoCtx.imageSmoothingEnabled = true;
  orthoCtx.imageSmoothingQuality = 'high';
  orthoCtx.drawImage(satRawCanvas, cropX, cropY, cropW, cropH, 0, 0, orthoSize, orthoSize);
  // Immediately release raw stitched satellite canvas (~25-32 MB saved!)
  satRawCanvas.width = 0;
  satRawCanvas.height = 0;

  // Compact 512x512 (1 MB) pixel buffer for fast roof-colour & tree-crown lookups
  const sampleSize = 512;
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = sampleSize;
  sampleCanvas.height = sampleSize;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  sampleCtx.drawImage(orthoCanvas, 0, 0, sampleSize, sampleSize);
  const sampleData = new Uint8Array(sampleCtx.getImageData(0, 0, sampleSize, sampleSize).data);
  sampleCanvas.width = 0;
  sampleCanvas.height = 0;

  function latLonToUV(lat, lon) {
    const fx = lonToTileX(lon, z);
    const fy = latToTileY(lat, z);
    return {
      u: (fx - fxMin) / (fxMax - fxMin),
      v: (fy - fyMin) / (fyMax - fyMin),
    };
  }

  function uvToLatLon(u, v) {
    const fx = fxMin + u * (fxMax - fxMin);
    const fy = fyMin + v * (fyMax - fyMin);
    return {
      lat: tileYToLat(fy, z),
      lon: tileXToLon(fx, z),
    };
  }

  function sampleColorAtUV(u, v) {
    if (satLoadedCount === 0) return { r: 0.48, g: 0.34, b: 0.27, valid: false };
    const px = Math.max(0, Math.min(sampleSize - 1, Math.floor(u * sampleSize)));
    const py = Math.max(0, Math.min(sampleSize - 1, Math.floor(v * sampleSize)));
    const off = (py * sampleSize + px) * 4;
    return {
      r: sampleData[off] / 255,
      g: sampleData[off + 1] / 255,
      b: sampleData[off + 2] / 255,
      valid: true,
    };
  }

  function sampleColorAtLatLon(lat, lon) {
    const { u, v } = latLonToUV(lat, lon);
    if (u < 0 || u > 1 || v < 0 || v > 1) return { r: 0.48, g: 0.34, b: 0.27, valid: false };
    return sampleColorAtUV(u, v);
  }

  /** Aerial-photo colour at a world position, averaged over a few metres. */
  function sampleColorAtWorld(x, zPos) {
    const u = x / widthM + 0.5;
    const v = zPos / depthM + 0.5;
    if (satLoadedCount === 0 || u < 0 || u > 1 || v < 0 || v > 1) return { r: 0.4, g: 0.42, b: 0.3, valid: false };
    const sum = { r: 0, g: 0, b: 0, valid: true };
    for (const [du, dv] of [[0, 0], [1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]]) {
      const c = sampleColorAtUV(u + du / widthM, v + dv / depthM);
      sum.r += c.r / 5;
      sum.g += c.g / 5;
      sum.b += c.b / 5;
    }
    return sum;
  }

  function sampleLandcoverAtUV(u, v) {
    if (satLoadedCount === 0) return { isTreeCanopy: false, isWater: false, lum: 0.4, greenExcess: 0 };
    const { r, g, b } = sampleColorAtUV(u, v);
    const lum = r * 0.299 + g * 0.587 + b * 0.114;
    const greenExcess = g - Math.max(r, b);
    // Strict dark tree-crown chromaticity (rejects bright mowed lawns, sports pitches, grey roofs & asphalt!)
    const isTreeCanopy = lum > 0.06 && lum < 0.27 && g > r * 1.06 && g > b * 1.12 && greenExcess > 0.018;
    const isWater = lum < 0.22 && b >= r * 1.06 && g >= r * 0.98;
    return { isTreeCanopy, isWater, lum, greenExcess };
  }

  const xrayCanvas = buildSlopeXrayCanvas(smoothed, gw, gh, widthM, depthM, minEle, maxEle, isLean ? 256 : 512);

  function getElevationAtUV(u, v) {
    const cu = Math.max(0, Math.min(1, u)) * gridX;
    const cv = Math.max(0, Math.min(1, v)) * gridY;
    const ix = Math.min(gridX - 1, Math.floor(cu));
    const iy = Math.min(gridY - 1, Math.floor(cv));
    const tx = cu - ix;
    const ty = cv - iy;

    const h10 = smoothed[iy * gw + ix + 1];
    const h01 = smoothed[(iy + 1) * gw + ix];
    // Follow the two triangles the mesh is drawn with, so roads and water never sink into the ground
    if (tx + ty <= 1) {
      const h00 = smoothed[iy * gw + ix];
      return h00 + (h10 - h00) * tx + (h01 - h00) * ty;
    }
    const h11 = smoothed[(iy + 1) * gw + ix + 1];
    return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - ty);
  }

  function getElevationAt(lat, lon) {
    const { u, v } = latLonToUV(lat, lon);
    return getElevationAtUV(u, v);
  }

  // True-to-life 1:1 architectural proportions (no 2.4x exaggeration warping flat Dutch city streets!)
  const eleRange = maxEle - minEle;
  const naturalExag = eleRange < 22 ? 1.05 : eleRange < 90 ? 1.18 : 1.08;

  function latLonToWorld(lat, lon, exagOverride = null) {
    const ex = exagOverride ?? naturalExag;
    const { u, v } = latLonToUV(lat, lon);
    const ele = getElevationAtUV(u, v);
    return {
      x: (u - 0.5) * widthM,
      y: (ele - minEle) * ex,
      z: (v - 0.5) * depthM,
      ele,
      u,
      v,
    };
  }

  function worldToLatLon(x, zPos) {
    const u = x / widthM + 0.5;
    const v = zPos / depthM + 0.5;
    return uvToLatLon(u, v);
  }

  function worldXZToElevation(x, zPos) {
    const u = x / widthM + 0.5;
    const v = zPos / depthM + 0.5;
    return getElevationAtUV(u, v);
  }

  // Compute exact world XZ rectangle for any slippy tile (tx, ty, tz) for dynamic HD z18 tile streaming
  function slippyTileToWorldBounds(tx, ty, tz) {
    const nwLat = tileYToLat(ty, tz);
    const nwLon = tileXToLon(tx, tz);
    const seLat = tileYToLat(ty + 1, tz);
    const seLon = tileXToLon(tx + 1, tz);
    const nw = latLonToUV(nwLat, nwLon);
    const se = latLonToUV(seLat, seLon);
    return {
      minX: (nw.u - 0.5) * widthM,
      maxX: (se.u - 0.5) * widthM,
      minZ: (nw.v - 0.5) * depthM,
      maxZ: (se.v - 0.5) * depthM,
      centerLat: (nwLat + seLat) * 0.5,
      centerLon: (nwLon + seLon) * 0.5,
    };
  }

  for (const p of route.points) {
    p.ele = getElevationAt(p.lat, p.lon);
  }

  const windowSteps = Math.max(1, Math.round(20 / route.stepM));
  for (let i = 0; i < route.points.length; i++) {
    const a = route.points[Math.max(0, i - windowSteps)];
    const b = route.points[Math.min(route.points.length - 1, i + windowSteps)];
    const run = b.distM - a.distM;
    route.points[i].gradePct = run >= 5 ? ((b.ele - a.ele) / run) * 100 : 0;
  }

  return {
    zoom: z,
    orthoZoom: orthoSpec.z,
    usePdok,
    widthM,
    depthM,
    gridX,
    gridY,
    cellM,
    heights: smoothed,
    minEle,
    maxEle,
    naturalExag,
    satLoadedCount,
    orthoCanvas,
    biomeCanvas: orthoCanvas,
    xrayCanvas,
    sampleLandcoverAtUV,
    sampleColorAtLatLon,
    sampleColorAtWorld,
    latLonToUV,
    uvToLatLon,
    getElevationAt,
    latLonToWorld,
    worldToLatLon,
    worldXZToElevation,
    slippyTileToWorldBounds,
  };
}

/**
 * Hybrid Vector + Orthophoto Ground Finish (fietsendoorutrecht clarity anywhere on Earth):
 * - Preserves 100% true-color aerial orthophotos across countryside fields, farm tracks, sand, hills & forests.
 * - Paints clean vector European courtyard stone, park turf, and canal beds inside mapped urban/town blocks
 *   and under 3D building footprints so squashed 2D satellite car roofs & roof parallax ghosts never bleed onto city streets!
 */
export function applyHybridVectorUrbanOverlay(terrain, recon) {
  if (!terrain?.orthoCanvas || terrain.isCityPack || !recon) return;
  const hasUrban = (recon.urbanPolys?.length || 0) > 0 || (recon.buildings?.length || 0) > 40;
  if (!hasUrban) return;

  const canvas = terrain.orthoCanvas;
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const fillPolys = (polys, fillStyle, alpha = 1, strokePadPx = 0) => {
    if (!polys?.length) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = fillStyle;
    if (strokePadPx > 0) {
      ctx.strokeStyle = fillStyle;
      ctx.lineWidth = strokePadPx;
      ctx.lineJoin = 'round';
    }
    for (const p of polys) {
      if (!p.outer || p.outer.length < 3) continue;
      ctx.beginPath();
      for (let i = 0; i < p.outer.length; i++) {
        const { u, v } = terrain.latLonToUV(p.outer[i][0], p.outer[i][1]);
        const px = u * w;
        const py = v * h;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      if (strokePadPx > 0) ctx.stroke();
    }
    ctx.restore();
  };

  // 1. Clean warm Dutch/European plaza & courtyard stone over residential/commercial/retail blocks
  fillPolys(recon.urbanPolys, '#646059', 0.88);
  // 2. Clean building-pad halo (erases oblique satellite roof lean & dark roof shadows beside 3D walls!)
  const pxPerMeter = w / Math.max(200, terrain.widthM);
  fillPolys((recon.buildings || []).slice(0, 9000), '#5f5b54', 0.94, Math.max(1.5, pxPerMeter * 3.2));
  // 3. Crisp green parks & deep canal/river beds on top
  fillPolys(recon.parkPolys, '#4c663c', 0.86);
  fillPolys(recon.waterPolys, '#1e3338', 0.95);
}

function buildSlopeXrayCanvas(heights, gw, gh, widthM, depthM, minEle, maxEle, size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);

  const cellW = widthM / (gw - 1);
  const cellH = depthM / (gh - 1);
  const du = 1 / (gw - 1);
  const dv = 1 / (gh - 1);
  const contourStep = maxEle - minEle < 35 ? 2 : 10;

  const sampleH = (u, v) => {
    const gx = Math.max(0, Math.min(gw - 1.001, u * (gw - 1)));
    const gy = Math.max(0, Math.min(gh - 1.001, v * (gh - 1)));
    const ix = Math.floor(gx);
    const iy = Math.floor(gy);
    const tx = gx - ix;
    const ty = gy - iy;
    const h00 = heights[iy * gw + ix];
    const h10 = heights[iy * gw + ix + 1];
    const h01 = heights[(iy + 1) * gw + ix];
    const h11 = heights[(iy + 1) * gw + ix + 1];
    return (h00 + (h10 - h00) * tx) * (1 - ty) + (h01 + (h11 - h01) * tx) * ty;
  };

  for (let py = 0; py < size; py++) {
    const v = py / (size - 1);
    for (let px = 0; px < size; px++) {
      const u = px / (size - 1);
      const hC = sampleH(u, v);
      const hL = sampleH(u - du, v);
      const hR = sampleH(u + du, v);
      const hU = sampleH(u, v - dv);
      const hD = sampleH(u, v + dv);

      const dzdx = (hR - hL) / (2 * cellW);
      const dzdy = (hD - hU) / (2 * cellH);
      const gradePct = Math.hypot(dzdx, dzdy) * 100;

      const sun = Math.max(0.28, Math.min(1.12, 0.78 + (-dzdx * 0.65 - dzdy * 0.55) * 2.4));

      let r = 38;
      let g = 58;
      let b = 72;
      if (gradePct < 4) {
        r = 44;
        g = 86;
        b = 76;
      } else if (gradePct < 9) {
        const t = (gradePct - 4) / 5;
        r = 44 + t * 145;
        g = 86 + t * 72;
        b = 76 - t * 30;
      } else if (gradePct < 16) {
        const t = (gradePct - 9) / 7;
        r = 189 + t * 46;
        g = 158 - t * 75;
        b = 46 - t * 10;
      } else {
        r = 235;
        g = 68;
        b = 58;
      }

      const cPhase = Math.abs(((hC / contourStep) % 1 + 1) % 1);
      const isContour = cPhase < 0.055 || cPhase > 0.945;
      const shade = isContour ? sun * 0.62 : sun;

      const o = (py * size + px) * 4;
      img.data[o] = Math.min(255, Math.round(r * shade));
      img.data[o + 1] = Math.min(255, Math.round(g * shade));
      img.data[o + 2] = Math.min(255, Math.round(b * shade));
      img.data[o + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas;
}
