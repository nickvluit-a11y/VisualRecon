// Pre-compiled Utrecht Centrum City Pack loader, vector-paved urban terrain builder,
// O(1) spatial-grid street lookup, wall/canal collision sliding, and GPX turn-by-turn guidance.

import { isMobileOrLowMemDevice, lonToTileX, latToTileY, tileXToLon, tileYToLat } from './terrain.js';
import { SURFACE_CATEGORIES } from './recon.js';

const EARTH_CIRCUM_M = 40075016.686;
const DEG_TO_RAD = Math.PI / 180;

let cachedUtrechtPack = null;

export async function loadUtrechtPack(url = '/packs/utrecht.json') {
  if (cachedUtrechtPack) return cachedUtrechtPack;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load Utrecht city pack (${res.status})`);
  const raw = await res.json();

  // Sort & trim in-place ONCE so we never keep 20,776 raw buildings + a 20,776 clone in JS RAM!
  const isLean = isMobileOrLowMemDevice();
  const coreLat = 52.0912;
  const coreLon = 5.1204;
  const cosLat = Math.cos(coreLat * DEG_TO_RAD);
  if (Array.isArray(raw.buildings)) {
    for (const b of raw.buildings) {
      const d = Math.hypot((b.centerLat - coreLat) * 111320, (b.centerLon - coreLon) * cosLat * 111320);
      b._radialM = d;
      b.distToRouteM = d < (isLean ? 360 : 540) ? 20 : d;
    }
    raw.buildings.sort((a, b) => a._radialM - b._radialM);
    raw.buildings.length = Math.min(raw.buildings.length, isLean ? 4200 : 9000);
  }
  if (Array.isArray(raw.roads)) {
    raw.roads.sort((a, b) => {
      const ca = a.coords[0];
      const cb = b.coords[0];
      const da = (ca[0] - coreLat) ** 2 + ((ca[1] - coreLon) * cosLat) ** 2;
      const db = (cb[0] - coreLat) ** 2 + ((cb[1] - coreLon) * cosLat) ** 2;
      return da - db;
    });
  }

  cachedUtrechtPack = raw;
  return cachedUtrechtPack;
}

export function isRouteInsidePack(route, pack) {
  if (!route?.points?.length || !pack?.bounds) return false;
  const b = pack.bounds;
  let inside = 0;
  const step = Math.max(1, Math.floor(route.points.length / 40));
  let total = 0;
  for (let i = 0; i < route.points.length; i += step) {
    const p = route.points[i];
    total++;
    if (p.lat >= b.minLat - 0.002 && p.lat <= b.maxLat + 0.002 && p.lon >= b.minLon - 0.002 && p.lon <= b.maxLon + 0.002) {
      inside++;
    }
  }
  return total > 0 && inside / total >= 0.55;
}

/** Curated scenic loop through Utrecht Centrum's highlights for optional GPX guidance / auto-cruise. */
export const UTRECHT_CENTRUM_LOOP_COORDS = [
  [52.09196, 5.11872], // Oudegracht (Stadhuisbrug)
  [52.09145, 5.11965], // Oudkerkhof
  [52.09062, 5.12082], // Domplein square facing Domtoren
  [52.09068, 5.12146], // Under Domtoren Gothic arch!
  [52.09165, 5.12232], // Domstraat -> Janskerkhof
  [52.09372, 5.12158], // Janskerkhof
  [52.09338, 5.11915], // Neude
  [52.09392, 5.12185], // Voorstraat / Nobelstraat
  [52.09338, 5.12685], // Lucasbolwerk / Stadsschouwburg
  [52.09185, 5.13195], // Nachtegaalstraat -> Maliebaan
  [52.08855, 5.13335], // Maliebaan Tree Avenue
  [52.08675, 5.12925], // Lepelenburg Park & Singel
  [52.08312, 5.12465], // Tolsteegsingel / Ledig Erf
  [52.08465, 5.12312], // Twijnstraat
  [52.08795, 5.12115], // Oudegracht South Wharves
  [52.09017, 5.12036], // Maartensbrug / Zadelstraat
  [52.09115, 5.11915], // Oudegracht East Quay
  [52.09196, 5.11872], // Back to Stadhuisbrug
];

/**
 * Builds a `terrain` object directly from the pre-compiled city pack in <20ms with zero network requests.
 * Paints a clean vector-derived Dutch stone/plaza/park ground canvas so blurry aerial car roofs never bleed onto streets.
 */
export function buildTerrainFromCityPack(pack, route = null) {
  const isLean = isMobileOrLowMemDevice();
  const { elevation, bounds } = pack;
  const { minLat, maxLat, minLon, maxLon } = elevation.demBounds;
  const centerLat = (minLat + maxLat) / 2;
  const z = 14;
  const n = 2 ** z;
  const fxMin = lonToTileX(minLon, z);
  const fxMax = lonToTileX(maxLon, z);
  const fyMin = latToTileY(maxLat, z);
  const fyMax = latToTileY(minLat, z);

  const metersPerTile = (EARTH_CIRCUM_M * Math.cos(centerLat * DEG_TO_RAD)) / n;
  const widthM = (fxMax - fxMin) * metersPerTile;
  const depthM = (fyMax - fyMin) * metersPerTile;

  const { gridX, gridY, minEle, maxEle } = elevation;
  const gw = gridX + 1;
  const heights = Float32Array.from(elevation.heights);
  const cellM = Math.max(widthM / gridX, depthM / gridY);
  const naturalExag = 1.02;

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

  function getElevationAtUV(u, v) {
    const cu = Math.max(0, Math.min(1, u)) * gridX;
    const cv = Math.max(0, Math.min(1, v)) * gridY;
    const ix = Math.min(gridX - 1, Math.floor(cu));
    const iy = Math.min(gridY - 1, Math.floor(cv));
    const tx = cu - ix;
    const ty = cv - iy;
    const h10 = heights[iy * gw + ix + 1];
    const h01 = heights[(iy + 1) * gw + ix];
    if (tx + ty <= 1) {
      const h00 = heights[iy * gw + ix];
      return h00 + (h10 - h00) * tx + (h01 - h00) * ty;
    }
    const h11 = heights[(iy + 1) * gw + ix + 1];
    return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - ty);
  }

  function getElevationAt(lat, lon) {
    const { u, v } = latLonToUV(lat, lon);
    return getElevationAtUV(u, v);
  }

  // Paint clean vector-based Dutch urban paving, courtyards, parks & canal beds onto orthoCanvas
  const size = isLean ? 1024 : 2048;
  const orthoCanvas = document.createElement('canvas');
  orthoCanvas.width = size;
  orthoCanvas.height = size;
  const ctx = orthoCanvas.getContext('2d');

  // Outer green/parkland surround, warm Dutch clinker/stone urban fabric inside city core
  ctx.fillStyle = '#4a5d3b';
  ctx.fillRect(0, 0, size, size);

  const fillPolys = (polys, fillStyle) => {
    ctx.fillStyle = fillStyle;
    for (const p of polys || []) {
      if (!p.outer || p.outer.length < 3) continue;
      ctx.beginPath();
      p.outer.forEach(([la, lo], idx) => {
        const { u, v } = latLonToUV(la, lo);
        const px = u * size;
        const py = v * size;
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.fill();
    }
  };

  // Fill core Utrecht Centrum bounds with clean warm grey Dutch plaza/courtyard stone
  const nwCore = latLonToUV(bounds.maxLat + 0.001, bounds.minLon - 0.001);
  const seCore = latLonToUV(bounds.minLat - 0.001, bounds.maxLon + 0.001);
  ctx.fillStyle = '#625e58';
  ctx.fillRect(
    nwCore.u * size,
    nwCore.v * size,
    (seCore.u - nwCore.u) * size,
    (seCore.v - nwCore.v) * size
  );

  fillPolys(pack.urbanPolys, '#66625c');
  fillPolys(pack.parkPolys, '#4e683d');
  fillPolys(pack.woodPolys, '#3d5630');
  fillPolys(pack.waterPolys, '#1e3338');

  const xrayCanvas = document.createElement('canvas');
  xrayCanvas.width = 256;
  xrayCanvas.height = 256;
  const xCtx = xrayCanvas.getContext('2d');
  xCtx.fillStyle = '#2c564c';
  xCtx.fillRect(0, 0, 256, 256);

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
    return uvToLatLon(x / widthM + 0.5, zPos / depthM + 0.5);
  }

  function worldXZToElevation(x, zPos) {
    return getElevationAtUV(x / widthM + 0.5, zPos / depthM + 0.5);
  }

  function slippyTileToWorldBounds(tx, ty, tz) {
    const nw = latLonToUV(tileYToLat(ty, tz), tileXToLon(tx, tz));
    const se = latLonToUV(tileYToLat(ty + 1, tz), tileXToLon(tx + 1, tz));
    return {
      minX: (nw.u - 0.5) * widthM,
      maxX: (se.u - 0.5) * widthM,
      minZ: (nw.v - 0.5) * depthM,
      maxZ: (se.v - 0.5) * depthM,
    };
  }

  if (route?.points) {
    for (const p of route.points) {
      p.ele = getElevationAt(p.lat, p.lon);
    }
    const windowSteps = Math.max(1, Math.round(20 / (route.stepM || 10)));
    for (let i = 0; i < route.points.length; i++) {
      const a = route.points[Math.max(0, i - windowSteps)];
      const b = route.points[Math.min(route.points.length - 1, i + windowSteps)];
      const run = b.distM - a.distM;
      route.points[i].gradePct = run >= 5 ? ((b.ele - a.ele) / run) * 100 : 0;
    }
  }

  // Return valid=false for roof aerial tint so buildings use authentic Dutch period clay/slate tile colors!
  const noAerialSample = () => ({ r: 0.44, g: 0.3, b: 0.22, valid: false });

  return {
    isCityPack: true,
    cityBounds: bounds,
    zoom: z,
    orthoZoom: 17,
    usePdok: true,
    widthM,
    depthM,
    gridX,
    gridY,
    cellM,
    heights,
    minEle,
    maxEle,
    naturalExag,
    satLoadedCount: 0,
    orthoCanvas,
    biomeCanvas: orthoCanvas,
    xrayCanvas,
    sampleLandcoverAtUV: () => ({ isTreeCanopy: false, isWater: false, lum: 0.4, greenExcess: 0 }),
    sampleColorAtLatLon: noAerialSample,
    sampleColorAtWorld: noAerialSample,
    latLonToUV,
    uvToLatLon,
    getElevationAt,
    latLonToWorld,
    worldToLatLon,
    worldXZToElevation,
    slippyTileToWorldBounds,
  };
}

/** Builds a complete `recon` object from the Utrecht city pack and annotates any active GPX route. */
export function buildReconFromCityPack(pack, route) {
  const cosLat = Math.cos(pack.bounds.centerLat * DEG_TO_RAD);
  const cell = 0.002;
  const roadGrid = new Map();

  for (const r of pack.roads) {
    for (let i = 0; i < r.coords.length - 1; i++) {
      const a = r.coords[i];
      const b = r.coords[i + 1];
      const seg = { aLat: a[0], aLon: a[1], bLat: b[0], bLon: b[1], road: r };
      const k = `${Math.floor(a[0] / cell)}:${Math.floor(a[1] / cell)}`;
      if (!roadGrid.has(k)) roadGrid.set(k, []);
      roadGrid.get(k).push(seg);
    }
  }

  let brickCount = 0;
  let cycleCount = 0;
  for (const p of route.points) {
    const gy = Math.floor(p.lat / cell);
    const gx = Math.floor(p.lon / cell);
    let best = null;
    let bestD = 38;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const s of roadGrid.get(`${gy + dy}:${gx + dx}`) || []) {
          const px = (p.lon - s.aLon) * cosLat * 111320;
          const py = (p.lat - s.aLat) * 111320;
          const ex = (s.bLon - s.aLon) * cosLat * 111320;
          const ey = (s.bLat - s.aLat) * 111320;
          const l2 = ex * ex + ey * ey || 1;
          const t = Math.max(0, Math.min(1, (px * ex + py * ey) / l2));
          const d = Math.hypot(px - ex * t, py - ey * t);
          if (d < bestD) {
            bestD = d;
            best = s.road;
          }
        }
      }
    }
    p.surfaceCat = 'paved';
    p.bailoutDistM = 0;
    if (best) {
      if (best.isBrick) brickCount++;
      if (best.subcls === 'cycleway' || best.hasBikeLane) cycleCount++;
      p.surfaceLabel = best.isBrick
        ? 'Dutch Brick Klinkers'
        : best.subcls === 'cycleway' || best.hasBikeLane
          ? 'Red Fietspad Cycleway'
          : 'City Asphalt';
      p.subSurfaceId = best.isBrick ? 0.55 : best.subcls === 'cycleway' ? 0.35 : 0.0;
      p.osmTags = {
        ...(best.name ? { name: best.name } : {}),
        highway: best.hw || best.subcls || best.cls,
        ...(best.surface ? { surface: best.surface } : {}),
      };
    } else {
      p.surfaceLabel = 'City Paving';
      p.subSurfaceId = 0;
      p.osmTags = {};
    }
  }

  const buildings = pack.buildings;

  const hotspots = [
    {
      id: 'utr-hs-1',
      number: 1,
      pointIdx: Math.round(route.points.length * 0.03),
      km: route.points[Math.round(route.points.length * 0.03)]?.km || 0.1,
      type: 'mystery',
      badge: 'WHARF CANAL',
      title: 'Oudegracht sunken wharves & arched bridges',
      tags: { name: 'Oudegracht', surface: 'bricks' },
    },
    {
      id: 'utr-hs-2',
      number: 2,
      pointIdx: Math.round(route.points.length * 0.15),
      km: route.points[Math.round(route.points.length * 0.15)]?.km || 0.6,
      type: 'steep',
      badge: 'LANDMARK',
      title: 'Domtoren (112m Gothic underpass & cobbles)',
      tags: { name: 'Domplein', surface: 'sett' },
    },
    {
      id: 'utr-hs-3',
      number: 3,
      pointIdx: Math.round(route.points.length * 0.36),
      km: route.points[Math.round(route.points.length * 0.36)]?.km || 1.4,
      type: 'wind',
      badge: 'BUSY SQUARE',
      title: 'Neude & Voorstraat bike-lane junction',
      tags: { name: 'Neude', highway: 'cycleway' },
    },
    {
      id: 'utr-hs-4',
      number: 4,
      pointIdx: Math.round(route.points.length * 0.62),
      km: route.points[Math.round(route.points.length * 0.62)]?.km || 2.8,
      type: 'mystery',
      badge: 'BOULEVARD',
      title: 'Maliebaan triple tree-lined fietspad',
      tags: { name: 'Maliebaan', highway: 'cycleway' },
    },
  ];

  const surfaceDistribution = Object.values(SURFACE_CATEGORIES).map((c) => ({
    ...c,
    pct: c.key === 'paved' ? 100 : 0,
  }));

  const sortedRoads = pack.roads;

  const curatedPins = [
    {
      id: 'oudegracht',
      name: 'Oudegracht Canals',
      subtitle: 'Sunken wharves, arched bridges & canal cafés',
      lat: 52.09196,
      lon: 5.11872,
      headingDeg: 158,
    },
    {
      id: 'domplein',
      name: 'Domtoren & Domplein',
      subtitle: 'Facing the 112m Gothic cathedral tower arch',
      lat: 52.09058,
      lon: 5.12082,
      headingDeg: 64,
    },
    {
      id: 'neude',
      name: 'Neude & Voorstraat',
      subtitle: 'Bustling café square & red fietspad street life',
      lat: 52.09338,
      lon: 5.11915,
      headingDeg: 78,
    },
    {
      id: 'maliebaan',
      name: 'Maliebaan Avenue',
      subtitle: 'Grand triple-tree cycling boulevard',
      lat: 52.08895,
      lon: 5.13372,
      headingDeg: 28,
    },
    {
      id: 'ledig-erf',
      name: 'Twijnstraat & Singel',
      subtitle: 'Historic brick shopping lane & southern moat',
      lat: 52.08305,
      lon: 5.12352,
      headingDeg: 345,
    },
    {
      id: 'catharijne',
      name: 'Catharijnesingel',
      subtitle: 'Waterside cycleway & moored houseboats',
      lat: 52.08845,
      lon: 5.11285,
      headingDeg: 8,
    },
  ];

  // If the user uploaded a custom GPX inside Utrecht, prepend a GPX Start pin right at km 0.0!
  const p0 = route.points[0];
  const isDefaultLoop = Math.hypot((p0.lat - 52.09196) * 111320, (p0.lon - 5.11872) * 70000) < 35;
  const startPins = isDefaultLoop
    ? curatedPins
    : [
        {
          id: 'gpx-start',
          name: 'GPX Start · km 0.0',
          subtitle: p0.osmTags?.name || route.name,
          lat: p0.lat,
          lon: p0.lon,
          headingDeg: p0.bearing || 0,
          pointIdx: 0,
        },
        ...curatedPins,
      ];

  return {
    isCityPack: true,
    cityPack: pack,
    osmAvailable: true,
    elevGainM: 14,
    offroadPct: 0,
    maxPitchPct: 3.4,
    brickPct: Math.round((brickCount / Math.max(1, route.points.length)) * 100),
    cyclePct: Math.round((cycleCount / Math.max(1, route.points.length)) * 100),
    surfaceDistribution,
    weather: {
      available: true,
      rain72hMm: 1.2,
      windKmh: 14,
      windDirDeg: 235,
      windCompass: 'SW',
      tempC: 15,
      verdict: 'Dry Klinkers & Red Fietspaden',
      severity: 'good',
      tireAdvice: '28–38mm City / All-Road',
    },
    hotspots,
    barriers: [],
    buildings,
    roads: sortedRoads,
    shops: pack.shops || [],
    signals: pack.signals || [],
    crossings: pack.crossings || [],
    bikeParkings: pack.bikeParkings || [],
    domtoren: pack.domtoren || null,
    startPins,
    waterPolys: pack.waterPolys,
    waterways: pack.waterways,
    woodPolys: pack.woodPolys,
    parkPolys: pack.parkPolys,
    urbanPolys: pack.urbanPolys,
    treeNodes: pack.treeNodes,
    treeRows: pack.treeRows,
    streetLamps: pack.streetLamps,
    rails: pack.rails,
    windmills: pack.windmills,
    landmarks: pack.landmarks,
  };
}

/** Fast O(1) spatial hash for street name, surface & bike-lane lookup at any (x, z) world coordinate. */
export class StreetIndex {
  constructor(roads, project) {
    this.cell = 28;
    this.grid = new Map();
    this.addRoads(roads, project);
  }

  addRoads(roads, project) {
    for (const r of roads || []) {
      if (!r.coords || r.coords.length < 2) continue;
      const pts = r.coords.map(project);
      for (let i = 0; i < pts.length - 1; i++) {
        const [ax, az] = pts[i];
        const [bx, bz] = pts[i + 1];
        const seg = {
          ax,
          az,
          bx,
          bz,
          name: r.name || '',
          isBrick: Boolean(r.isBrick || ['bricks', 'paving_stones', 'sett'].includes(r.surface)),
          isCycleway: r.subcls === 'cycleway' || Boolean(r.hasBikeLane),
          hw: r.hw || r.subcls || r.cls || '',
          widthM: r.widthM || 5,
        };
        const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 14));
        let prevKey = '';
        for (let s = 0; s <= steps; s++) {
          const x = ax + ((bx - ax) * s) / steps;
          const z = az + ((bz - az) * s) / steps;
          const k = `${Math.floor(x / this.cell)}:${Math.floor(z / this.cell)}`;
          if (k === prevKey) continue;
          prevKey = k;
          if (!this.grid.has(k)) this.grid.set(k, []);
          this.grid.get(k).push(seg);
        }
      }
    }
  }

  lookup(x, z) {
    const gx = Math.floor(x / this.cell);
    const gz = Math.floor(z / this.cell);
    let best = null;
    let bestScore = Infinity;
    let nearestNamed = '';
    let nearestNamedD = 36;

    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const arr = this.grid.get(`${gx + dx}:${gz + dz}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const s = arr[i];
          const ex = s.bx - s.ax;
          const ez = s.bz - s.az;
          const len = Math.hypot(ex, ez) || 1;
          const l2 = len * len;
          const t = Math.max(0, Math.min(1, ((x - s.ax) * ex + (z - s.az) * ez) / l2));
          const projX = s.ax + ex * t;
          const projZ = s.az + ez * t;
          const d = Math.hypot(x - projX, z - projZ);
          if (s.name && d < nearestNamedD) {
            nearestNamedD = d;
            nearestNamed = s.name;
          }
          const score = d - (s.name ? 0.5 : 0) + (s.hw === 'footway' ? 5.5 : 0);
          if (d < 24 && score < bestScore) {
            bestScore = score;
            best = { ...s, distM: d, projX, projZ, tx: ex / len, tz: ez / len };
          }
        }
      }
    }
    if (!best) return { name: nearestNamed || '', isBrick: false, isCycleway: false, distM: 99, projX: x, projZ: z, tx: null, tz: null };
    if (!best.name && nearestNamed) best.name = nearestNamed;
    return best;
  }
}

/**
 * Slides a circular rider collider smoothly along 2D building wall segments and canal water edges
 * so free-roam steering never clips inside buildings or falls into Utrecht's canals.
 */
export function resolveRiderStep({
  x,
  z,
  nx,
  nz,
  radius = 0.62,
  wallGrid = null,
  wallCell = 12,
  occ = null,
  bridges = null,
}) {
  let rx = nx;
  let rz = nz;

  // 1. Push out of any nearby building wall segments (2 passes for concave corners)
  if (wallGrid && wallGrid.size > 0) {
    for (let pass = 0; pass < 2; pass++) {
      const gx = Math.floor(rx / wallCell);
      const gz = Math.floor(rz / wallCell);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const segs = wallGrid.get(`${gx + dx}:${gz + dz}`);
          if (!segs) continue;
          for (let i = 0; i < segs.length; i++) {
            const s = segs[i];
            if (s.owner?.dead) continue;
            const ex = s.bx - s.ax;
            const ez = s.bz - s.az;
            const l2 = ex * ex + ez * ez;
            if (l2 < 1e-5) continue;
            const t = Math.max(0, Math.min(1, ((rx - s.ax) * ex + (rz - s.az) * ez) / l2));
            const cx = s.ax + ex * t;
            const cz = s.az + ez * t;
            const dxP = rx - cx;
            const dzP = rz - cz;
            const dist = Math.hypot(dxP, dzP);
            if (dist < radius && dist > 1e-5) {
              const push = radius - dist;
              rx += (dxP / dist) * push;
              rz += (dzP / dist) * push;
            }
          }
        }
      }
    }
  }

  // 2. Keep rider out of open canal water unless crossing a bridge deck
  if (occ) {
    const dirX = rx - x;
    const dirZ = rz - z;
    const dl = Math.hypot(dirX, dirZ) || 1;
    const onBridge = bridges?.heightAt?.(rx, rz, dirX / dl, dirZ / dl) != null;
    if (!onBridge && occ.inPolygon('water', rx, rz, 0.55)) {
      // Try sliding along X or Z independently before stopping at the canal railing
      const xOnlyBridge = bridges?.heightAt?.(rx, z, Math.sign(dirX) || 1, 0) != null;
      const zOnlyBridge = bridges?.heightAt?.(x, rz, 0, Math.sign(dirZ) || 1) != null;
      if ((xOnlyBridge || !occ.inPolygon('water', rx, z, 0.55)) && Math.abs(dirX) > 1e-4) {
        rz = z;
      } else if ((zOnlyBridge || !occ.inPolygon('water', x, rz, 0.55)) && Math.abs(dirZ) > 1e-4) {
        rx = x;
      } else {
        rx = x;
        rz = z;
      }
    }
  }

  return { x: rx, z: rz };
}

/**
 * Computes live turn-by-turn GPX navigation cues for the handlebar stem computer & radar HUD.
 * Works both when riding along the GPX route AND when free-roaming off-route!
 */
export function computeGpxGuidance(x, z, yaw, routeWorld, stepM = 10) {
  if (!routeWorld || routeWorld.length < 3) {
    return { onRoute: false, nearestIdx: 0, distToRouteM: Infinity, cue: '', turnType: 'none' };
  }

  let bestIdx = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < routeWorld.length; i++) {
    const dx = routeWorld[i][0] - x;
    const dz = routeWorld[i][1] - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIdx = i;
    }
  }

  const distM = Math.sqrt(bestD2);
  const normAngle = (a) => {
    let r = a;
    while (r > Math.PI) r -= Math.PI * 2;
    while (r < -Math.PI) r += Math.PI * 2;
    return r;
  };

  // Off-route: point compass arrow back toward nearest GPX waypoint
  if (distM > 32) {
    const tx = routeWorld[bestIdx][0] - x;
    const tz = routeWorld[bestIdx][1] - z;
    const targetYaw = Math.atan2(tx, tz);
    const rel = normAngle(targetYaw - yaw);
    const arrow =
      Math.abs(rel) < 0.4
        ? '↑'
        : Math.abs(rel) > 2.6
          ? '↓'
          : rel > 0
            ? rel > 1.5
              ? '↙'
              : '↖'
            : rel < -1.5
              ? '↘'
              : '↗';
    return {
      onRoute: false,
      nearestIdx: bestIdx,
      distToRouteM: Math.round(distM),
      cue: `${arrow} ${Math.round(distM)}m to GPX`,
      turnType: 'rejoin',
    };
  }

  // On-route: scan 15..140m ahead for the next meaningful turn (>30 degrees)
  const lookSteps = Math.max(2, Math.round(18 / Math.max(2, stepM)));
  const maxScan = Math.min(routeWorld.length - 1 - lookSteps, bestIdx + Math.round(150 / Math.max(2, stepM)));

  for (let i = bestIdx + 1; i <= maxScan; i++) {
    const p0 = routeWorld[Math.max(0, i - lookSteps)];
    const p1 = routeWorld[i];
    const p2 = routeWorld[Math.min(routeWorld.length - 1, i + lookSteps)];
    const yaw1 = Math.atan2(p1[0] - p0[0], p1[1] - p0[1]);
    const yaw2 = Math.atan2(p2[0] - p1[0], p2[1] - p1[1]);
    const turn = normAngle(yaw2 - yaw1);
    if (Math.abs(turn) > 0.54) {
      const aheadM = Math.max(5, Math.round((i - bestIdx) * stepM));
      // In Three.js world (x=East, z=South), yaw=atan2(dx,dz): increasing yaw turns counter-clockwise (Left), decreasing turns Right
      const isLeft = turn > 0;
      const arrow = isLeft ? '↰' : '↱';
      return {
        onRoute: true,
        nearestIdx: bestIdx,
        distToRouteM: Math.round(distM),
        cue: `${arrow} ${aheadM}m ${isLeft ? 'Left' : 'Right'}`,
        turnType: isLeft ? 'left' : 'right',
      };
    }
  }

  const remM = Math.max(0, Math.round((routeWorld.length - 1 - bestIdx) * stepM));
  const remStr = remM >= 1000 ? `${(remM / 1000).toFixed(1)}km` : `${remM}m`;
  return {
    onRoute: true,
    nearestIdx: bestIdx,
    distToRouteM: Math.round(distM),
    cue: remM < 25 ? '★ Finish' : `↑ ${remStr}`,
    turnType: 'straight',
  };
}
