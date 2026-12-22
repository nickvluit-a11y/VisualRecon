// High-Precision OSM Micro-Corridor + Global MVT Vector World Scanner + 72h Weather + Hotspot Triage

import { fetchWorldVectorTiles } from './mvt.js';

export const SURFACE_CATEGORIES = {
  fast_gravel: {
    key: 'fast_gravel',
    label: 'Champagne Gravel',
    shortLabel: 'Fast Gravel',
    color: '#34b372',
    poleHex: 0x34b372,
    surfaceId: 1.0,
    offroad: true,
  },
  rough_gravel: {
    key: 'rough_gravel',
    label: 'Forest / Dirt Track',
    shortLabel: 'Dirt / Rough',
    color: '#d98a2b',
    poleHex: 0xd98a2b,
    surfaceId: 2.0,
    offroad: true,
  },
  hazard: {
    key: 'hazard',
    label: 'Loose Sand / Tech',
    shortLabel: 'Sand / Tech',
    color: '#e55343',
    poleHex: 0xe55343,
    surfaceId: 3.0,
    offroad: true,
  },
  mystery: {
    key: 'mystery',
    label: 'Untagged OSM Track',
    shortLabel: 'Untagged ?',
    color: '#2da8d8',
    poleHex: 0x2da8d8,
    surfaceId: 1.5,
    offroad: true,
  },
  paved: {
    key: 'paved',
    label: 'Paved Road',
    shortLabel: 'Paved',
    color: '#64748b',
    poleHex: 0x64748b,
    surfaceId: 0.0,
    offroad: false,
  },
};

function classifyOsmWay(tags) {
  const hw = tags.highway || '';
  const surf = (tags.surface || '').toLowerCase();
  const tt = (tags.tracktype || '').toLowerCase();
  const smooth = (tags.smoothness || '').toLowerCase();
  const mtb = tags['mtb:scale'] || '';
  const bike = (tags.bicycle || '').toLowerCase();
  const access = (tags.access || '').toLowerCase();

  if (
    bike === 'no' ||
    bike === 'dismount' ||
    access === 'private' ||
    access === 'no' ||
    hw === 'steps' ||
    ['sand', 'mud', 'rock', 'stones', 'boulders'].includes(surf) ||
    tt === 'grade5' ||
    ['very_bad', 'horrible', 'very_horrible', 'impassable'].includes(smooth) ||
    (mtb !== '' && parseInt(mtb, 10) >= 1)
  ) {
    const detail =
      bike === 'no' || access === 'private'
        ? 'Restricted / No-Bike Tag'
        : surf === 'sand'
          ? 'Loose Sand (Klapzand)'
          : surf === 'mud'
            ? 'Mud Sector'
            : hw === 'steps'
              ? 'Stairs (Hike-a-Bike)'
              : 'Rough / Technical Track';
    return { cat: 'hazard', label: detail, subId: 3.0 };
  }

  // Unpaved explicit tags take precedence even on highway=cycleway or unclassified
  if (['fine_gravel', 'compacted', 'gravel', 'shells'].includes(surf) || tt === 'grade1' || tt === 'grade2') {
    return {
      cat: 'fast_gravel',
      label: surf ? `Gravel (${surf.replace('_', ' ')})` : `Compacted (${tt})`,
      subId: 1.0,
    };
  }

  if (
    ['unpaved', 'dirt', 'earth', 'ground', 'grass', 'pebblestone', 'cobblestone', 'woodchips', 'clay'].includes(
      surf
    ) ||
    tt === 'grade3' ||
    tt === 'grade4'
  ) {
    return {
      cat: 'rough_gravel',
      label: surf ? `Unpaved (${surf})` : `Forest Track (${tt})`,
      subId: 2.0,
    };
  }

  // Brick / pavers / klinkers
  if (['paving_stones', 'bricks', 'sett'].includes(surf)) {
    return { cat: 'paved', label: `Brick / Pavers (${surf.replace('_', ' ')})`, subId: 0.55 };
  }

  // Cycleways (Dutch/European fietspaden are paved asphalt unless tagged unpaved above)
  if (hw === 'cycleway') {
    return {
      cat: 'paved',
      label: surf ? `Cycleway (${surf})` : 'Paved Cycleway',
      subId: 0.35,
    };
  }

  if (
    ['asphalt', 'paved', 'concrete', 'concrete:plates', 'concrete:lanes'].includes(surf) ||
    [
      'primary',
      'secondary',
      'tertiary',
      'unclassified',
      'residential',
      'living_street',
      'service',
      'pedestrian',
      'footway',
    ].includes(hw)
  ) {
    return { cat: 'paved', label: surf ? `Paved (${surf})` : `Paved (${hw.replace('_', ' ')})`, subId: 0.0 };
  }

  if (['track', 'path', 'bridleway'].includes(hw)) {
    return {
      cat: 'mystery',
      label: `Untagged ${hw} (check surface)`,
      subId: 1.5,
    };
  }

  return { cat: 'paved', label: hw || 'Paved Road', subId: 0.0 };
}

function classifyMvtRoad(road) {
  const cls = road.cls || '';
  const sub = road.subcls || '';
  const surf = (road.surface || '').toLowerCase();

  if (surf === 'unpaved' || cls === 'track') {
    return { cat: 'rough_gravel', label: 'Unpaved / Farm Track', subId: 2.0 };
  }
  if (sub === 'cycleway') {
    return { cat: 'paved', label: 'Paved Cycleway', subId: 0.35 };
  }
  if (cls === 'path' && !['cycleway', 'pedestrian', 'footway'].includes(sub)) {
    return { cat: 'fast_gravel', label: 'Park / Trail Path', subId: 1.0 };
  }
  return { cat: 'paved', label: `Paved (${sub || cls || 'street'})`, subId: 0.0 };
}

/**
 * Compact ~650m x 650m micro-tiles along the GPX route:
 * Small enough that even dense city centers (Utrecht, Amsterdam, Valkenburg) never trip
 * OSM API 0.6's 50,000-node cap!
 */
function buildRouteCorridorTiles(route, maxTiles = 12) {
  const tileLat = 0.0030;
  const tileLon = 0.0045;
  const seen = new Set();
  const allTiles = [];

  for (const p of route.points) {
    const gx = Math.floor(p.lon / tileLon);
    const gy = Math.floor(p.lat / tileLat);
    const key = `${gx}:${gy}`;
    if (!seen.has(key)) {
      seen.add(key);
      // Look ~70 m past the edge, so landmarks just beside the route are included
      const minLon = gx * tileLon - 0.001;
      const minLat = gy * tileLat - 0.00065;
      const maxLon = (gx + 1) * tileLon + 0.001;
      const maxLat = (gy + 1) * tileLat + 0.00065;
      allTiles.push({
        bbox: [minLon, minLat, maxLon, maxLat],
        centerLat: (minLat + maxLat) / 2,
        centerLon: (minLon + maxLon) / 2,
      });
    }
  }

  if (allTiles.length <= maxTiles) return allTiles;

  const picked = [];
  for (let i = 0; i < maxTiles; i++) {
    const idx = Math.min(allTiles.length - 1, Math.round((i / (maxTiles - 1)) * (allTiles.length - 1)));
    picked.push(allTiles[idx]);
  }
  return picked;
}

async function fetchJsonWithTimeout(url, timeoutMs = 5500, retries = 1) {
  const cacheKey = `gp4:${url}`;
  try {
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    /* ignore */
  }
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (res.ok) {
        const json = await res.json();
        try {
          const txt = JSON.stringify(json);
          if (txt.length < 1_200_000) sessionStorage.setItem(cacheKey, txt);
        } catch {
          /* quota full */
        }
        return json;
      }
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      /* retry */
    } finally {
      clearTimeout(timer);
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
  }
  return null;
}

export async function runOsmAndWeatherRecon(route, onProgress, terrainReady = null) {
  const corridorTiles = buildRouteCorridorTiles(route, 36);
  const { centerLat, centerLon } = route.bounds;

  const weatherUrl = `/api/weather/forecast?latitude=${centerLat.toFixed(4)}&longitude=${centerLon.toFixed(4)}&past_days=3&forecast_days=1&hourly=precipitation&current=temperature_2m,wind_speed_10m,wind_direction_10m`;
  const weatherPromise = fetchJsonWithTimeout(weatherUrl, 5000);
  const vectorWorldPromise = fetchWorldVectorTiles(route, onProgress);

  const osmPayloads = [];
  const OSM_BATCH = 12;
  const batches = [];
  for (let i = 0; i < corridorTiles.length; i += OSM_BATCH) {
    batches.push(corridorTiles.slice(i, i + OSM_BATCH).map((t) => t.bbox.map((v) => v.toFixed(5)).join(',')).join(';'));
  }
  // One batch at a time, to stay polite towards the OpenStreetMap servers
  for (const boxes of batches) {
    const batch = await fetchJsonWithTimeout(`/api/osm-batch?boxes=${encodeURIComponent(boxes)}`, 20000, 0);
    for (const item of batch?.payloads || []) {
      if (item?.elements && item?.bbox) osmPayloads.push({ tile: { bbox: item.bbox }, elements: item.elements });
    }
  }

  const [weatherData, worldVector] = await Promise.all([weatherPromise, vectorWorldPromise]);

  const nodes = new Map();
  const ways = new Map();
  const coveredBoxes = osmPayloads.map((p) => p.tile.bbox);
  const osmAvailable = osmPayloads.length > 0 || worldVector.available;

  for (const payload of osmPayloads) {
    for (const el of payload.elements) {
      if (el.type === 'node') nodes.set(el.id, el);
      else if (el.type === 'way') ways.set(el.id, el);
    }
  }

  const highwaySegs = [];
  const sideRoads = [];
  const waterways = [];
  const pavedPoints = [];
  const barriers = [];
  const osmBuildings = [];
  const landmarks = [];
  const windmills = [];
  const forestPolys = [];
  const treeNodes = [];
  const treeRows = [];
  const streetLamps = [];

  for (const node of nodes.values()) {
    if (!node.tags) continue;
    const t = node.tags;
    if (
      t.barrier &&
      ['gate', 'lift_gate', 'swing_gate', 'cattle_grid', 'bollard', 'stile', 'chain', 'cycle_barrier'].includes(
        t.barrier
      )
    ) {
      barriers.push({
        lat: node.lat,
        lon: node.lon,
        type: t.barrier.replace('_', ' '),
        access: t.access || t.bicycle || '',
        tags: t,
      });
    } else if (t.natural === 'tree' && treeNodes.length < 4500) {
      treeNodes.push({
        lat: node.lat,
        lon: node.lon,
        conifer: t.leaf_type === 'needleleaved',
        genus: (t.genus || (t.species || t.taxon || '').split(' ')[0]).toLowerCase(),
        heightM: parseFloat(t.height || '0') || 0,
        pollard: /pollard/.test(t['tree:shape'] || t.shape || ''),
      });
    } else if (t.highway === 'street_lamp' && streetLamps.length < 1800) {
      streetLamps.push({ lat: node.lat, lon: node.lon });
    }
    if (t.man_made === 'windmill') windmills.push({ lat: node.lat, lon: node.lon, name: t.name || '', heightM: parseFloat(t.height || '0') || 0 });
    const lm = landmarkFromTags(t, node.lat, node.lon);
    if (lm) landmarks.push(lm);
  }

  for (const way of ways.values()) {
    const t = way.tags || {};
    const wayCoords = (way.nodes || []).map((id) => nodes.get(id)).filter(Boolean);
    if (wayCoords.length < 2) continue;

    if (t.name || t.man_made === 'windmill' || t.building === 'windmill') {
      const la = wayCoords.reduce((s, c) => s + c.lat, 0) / wayCoords.length;
      const lo = wayCoords.reduce((s, c) => s + c.lon, 0) / wayCoords.length;
      const lm = landmarkFromTags(t, la, lo);
      if (lm) landmarks.push(lm);
      if (t.man_made === 'windmill' || t.building === 'windmill') {
        windmills.push({ lat: la, lon: lo, name: t.name || '', heightM: parseFloat(t.height || '0') || 0 });
      }
    }

    if (t.highway) {
      const cls = classifyOsmWay(t);
      for (let i = 0; i < wayCoords.length - 1; i++) {
        const a = wayCoords[i];
        const b = wayCoords[i + 1];
        highwaySegs.push({
          aLat: a.lat,
          aLon: a.lon,
          bLat: b.lat,
          bLon: b.lon,
          cls,
          tags: t,
        });
      }
      if (['primary', 'secondary', 'tertiary', 'residential', 'cycleway'].includes(t.highway)) {
        for (let i = 0; i < wayCoords.length; i += 2) {
          pavedPoints.push(wayCoords[i]);
        }
      }
    } else if (t.natural === 'tree_row') {
      treeRows.push(wayCoords.map((n) => [n.lat, n.lon]));
    } else if (t.waterway && ['river', 'canal', 'stream', 'ditch'].includes(t.waterway) && waterways.length < 300) {
      waterways.push({
        coords: wayCoords.map((n) => [n.lat, n.lon]),
        widthM: t.waterway === 'river' || t.waterway === 'canal' ? 11 : 4.0,
      });
    } else if ((t.building || t['building:part']) && wayCoords.length >= 4 && osmBuildings.length < 3500) {
      const coords = wayCoords.map((n) => [n.lat, n.lon]);
      if (
        coords.length > 3 &&
        Math.abs(coords[0][0] - coords[coords.length - 1][0]) < 1e-8 &&
        Math.abs(coords[0][1] - coords[coords.length - 1][1]) < 1e-8
      ) {
        coords.pop();
      }
      const rawH = parseFloat(t.height || '0');
      const lvls = parseInt(t['building:levels'] || '0', 10);
      const heightM = rawH > 1.5 ? rawH : lvls > 0 ? lvls * 3.1 + 0.6 : 0;
      osmBuildings.push({
        outer: coords,
        holes: [],
        heightM,
        roofShape: t['roof:shape'] || '',
        material: t['building:material'] || '',
        colour: t['building:colour'] || '',
        roofColour: t['roof:colour'] || '',
        buildingType: t['tower:type'] || t.man_made === 'tower' ? 'tower' : t.building || '',
        year: parseInt(t.start_date || '0', 10) || 0,
      });
    } else if ((t.natural === 'wood' || t.landuse === 'forest') && forestPolys.length < 300) {
      forestPolys.push({
        outer: wayCoords.map((n) => [n.lat, n.lon]),
      });
    }
  }

  // Also index MVT roads as fallback highway segments so unscanned micro-boxes ALWAYS match accurately!
  const mvtSegs = [];
  for (const r of worldVector.roads) {
    const cls = classifyMvtRoad(r);
    for (let i = 0; i < r.coords.length - 1; i++) {
      const a = r.coords[i];
      const b = r.coords[i + 1];
      mvtSegs.push({
        aLat: a[0],
        aLon: a[1],
        bLat: b[0],
        bLon: b[1],
        cls,
        tags: { highway: r.subcls || r.cls, ...(r.surface ? { surface: r.surface } : {}) },
      });
      if (r.isPaved && i % 2 === 0) {
        pavedPoints.push({ lat: a[0], lon: a[1] });
      }
    }
  }

  const cellSize = 0.0025;
  // Register each segment in every cell it passes, so long straight roads are found along their full length
  const indexSegments = (segs) => {
    const grid = new Map();
    for (const seg of segs) {
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(seg.bLat - seg.aLat), Math.abs(seg.bLon - seg.aLon)) / (cellSize * 0.5)));
      let last = '';
      for (let i = 0; i <= n; i++) {
        const la = seg.aLat + ((seg.bLat - seg.aLat) * i) / n;
        const lo = seg.aLon + ((seg.bLon - seg.aLon) * i) / n;
        const k = `${Math.floor(la / cellSize)}:${Math.floor(lo / cellSize)}`;
        if (k === last) continue;
        last = k;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(seg);
      }
    }
    return grid;
  };
  const osmGrid = indexSegments(highwaySegs);
  const mvtGrid = indexSegments(mvtSegs);

  const cosLat = Math.cos(centerLat * (Math.PI / 180));
  const isInsideCoveredTile = (lat, lon) =>
    coveredBoxes.some(
      ([minLon, minLat, maxLon, maxLat]) => lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat
    );

  function pointToSegMeters(pLat, pLon, seg) {
    const px = pLon * cosLat * 111320;
    const py = pLat * 111320;
    const ax = seg.aLon * cosLat * 111320;
    const ay = seg.aLat * 111320;
    const bx = seg.bLon * cosLat * 111320;
    const by = seg.bLat * 111320;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function findNearestInGrid(gridMap, lat, lon, maxM) {
    const glat = Math.floor(lat / cellSize);
    const glon = Math.floor(lon / cellSize);
    let best = null;
    let bestD = maxM;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = gridMap.get(`${glat + dy}:${glon + dx}`);
        if (!list) continue;
        for (const seg of list) {
          const d = pointToSegMeters(lat, lon, seg);
          if (d < bestD) {
            bestD = d;
            best = seg;
          }
        }
      }
    }
    return best;
  }

  let lastMatched = { cat: 'paved', label: 'Paved Road', subId: 0.0, tags: {} };

  for (const p of route.points) {
    const osmHit = findNearestInGrid(osmGrid, p.lat, p.lon, 32);
    const mvtHit = osmHit ? null : findNearestInGrid(mvtGrid, p.lat, p.lon, 36);
    const hit = osmHit || mvtHit;

    if (hit) {
      p.surfaceCat = hit.cls.cat;
      p.surfaceLabel = hit.cls.label;
      p.subSurfaceId = hit.cls.subId;
      p.osmTags = hit.tags;
      lastMatched = { cat: p.surfaceCat, label: p.surfaceLabel, subId: p.subSurfaceId, tags: p.osmTags };
    } else if (isInsideCoveredTile(p.lat, p.lon)) {
      p.surfaceCat = 'mystery';
      p.surfaceLabel = 'Off-Grid / Unmapped Path';
      p.subSurfaceId = 1.5;
      p.osmTags = { highway: 'unmapped' };
    } else {
      p.surfaceCat = lastMatched.cat;
      p.surfaceLabel = lastMatched.label;
      p.subSurfaceId = lastMatched.subId;
      p.osmTags = lastMatched.tags;
    }

    if (p.surfaceCat === 'paved') {
      p.bailoutDistM = 0;
    } else if (pavedPoints.length > 0) {
      let minB = Infinity;
      const step = Math.max(1, Math.floor(pavedPoints.length / 400));
      for (let i = 0; i < pavedPoints.length; i += step) {
        const bp = pavedPoints[i];
        const d = Math.hypot((bp.lat - p.lat) * 111320, (bp.lon - p.lon) * cosLat * 111320);
        if (d < minB) minB = d;
      }
      p.bailoutDistM = Math.round(minB);
    }
  }

  // Route heights and gradients come from the terrain, so wait for it before looking for steep pitches
  await terrainReady;

  // Merge buildings: prefer complete MVT footprints (covers full neighborhood!), falling back to OSM buildings if MVT unavailable
  const distToRoute = (lat, lon) => {
    let best = Infinity;
    for (const p of route.points) {
      const d = Math.hypot((p.lat - lat) * 111320, (p.lon - lon) * cosLat * 111320);
      if (d < best) best = d;
    }
    return best;
  };
  let mergedBuildings = worldVector.buildings;
  if (!mergedBuildings.length && osmBuildings.length) {
    mergedBuildings = osmBuildings.map((b) => {
      const cLat = b.outer.reduce((s, c) => s + c[0], 0) / b.outer.length;
      const cLon = b.outer.reduce((s, c) => s + c[1], 0) / b.outer.length;
      return {
        ...b,
        heightKnown: b.heightM > 1.5,
        minHeightM: 0,
        areaM2: ringAreaM2(b.outer, cosLat),
        centerLat: cLat,
        centerLon: cLon,
        distToRouteM: distToRoute(cLat, cLon),
      };
    });
  } else if (mergedBuildings.length && osmBuildings.length) {
    // Enrich near-route MVT buildings with exact OSM roof:shape / building:levels / colour tags via centroid hash
    const osmByCell = new Map();
    const bCell = 0.0004;
    for (const ob of osmBuildings) {
      const cLat = ob.outer.reduce((s, c) => s + c[0], 0) / ob.outer.length;
      const cLon = ob.outer.reduce((s, c) => s + c[1], 0) / ob.outer.length;
      ob.centerLat = cLat;
      ob.centerLon = cLon;
      const k = `${Math.floor(cLat / bCell)}:${Math.floor(cLon / bCell)}`;
      if (!osmByCell.has(k)) osmByCell.set(k, []);
      osmByCell.get(k).push(ob);
    }
    for (const mb of mergedBuildings) {
      if (mb.distToRouteM > 220) continue;
      const gy = Math.floor(mb.centerLat / bCell);
      const gx = Math.floor(mb.centerLon / bCell);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const arr = osmByCell.get(`${gy + dy}:${gx + dx}`);
          if (!arr) continue;
          for (const ob of arr) {
            const d = Math.hypot((ob.centerLat - mb.centerLat) * 111320, (ob.centerLon - mb.centerLon) * cosLat * 111320);
            if (d < 6.5) {
              if (ob.heightM > 1.5) {
                mb.heightM = ob.heightM;
                mb.heightKnown = true;
              }
              if (ob.buildingType) mb.buildingType = ob.buildingType;
              if (ob.year) mb.year = ob.year;
              if (ob.roofShape) mb.roofShape = ob.roofShape;
              if (ob.colour) mb.colour = ob.colour;
              if (ob.roofColour) mb.roofColour = ob.roofColour;
              if (ob.material) mb.material = ob.material;
            }
          }
        }
      }
    }
  }

  const weather = summarizeWeather(weatherData, route.points);

  const elevGainM = climbMeters(route.points);
  const catCounts = { fast_gravel: 0, rough_gravel: 0, mystery: 0, hazard: 0, paved: 0 };
  let maxPitchPct = 0;

  for (let i = 0; i < route.points.length; i++) {
    const p = route.points[i];
    catCounts[p.surfaceCat] = (catCounts[p.surfaceCat] || 0) + 1;
    if (Math.abs(p.gradePct) > Math.abs(maxPitchPct)) maxPitchPct = p.gradePct;
  }

  const totalPts = Math.max(1, route.points.length);
  const surfaceDistribution = Object.values(SURFACE_CATEGORIES).map((c) => ({
    ...c,
    pct: Math.round(((catCounts[c.key] || 0) / totalPts) * 100),
  }));

  const offroadPct = Math.round(((totalPts - (catCounts.paved || 0)) / totalPts) * 100);
  const hotspots = detectHotspots(route, barriers, weather, cosLat);

  return {
    osmAvailable,
    elevGainM: Math.round(elevGainM),
    offroadPct,
    maxPitchPct,
    surfaceDistribution,
    weather,
    hotspots,
    barriers,
    buildings: mergedBuildings,
    roads: worldVector.roads,
    sideRoads,
    waterPolys: worldVector.waterPolys,
    waterways: worldVector.waterways.length ? worldVector.waterways : waterways,
    woodPolys: [...worldVector.woodPolys, ...forestPolys],
    parkPolys: worldVector.parkPolys,
    urbanPolys: worldVector.urbanPolys,
    treeNodes,
    treeRows,
    streetLamps,
    rails: worldVector.rails,
    windmills: dedupeByDistance(windmills, 25, cosLat),
    landmarks: mergeLandmarks(landmarks, worldVector.pois, cosLat),
  };
}

/** Total climb, ignoring wobbles under 3 m so noise is not counted and long gentle climbs are. */
export function climbMeters(points, threshold = 3) {
  if (!points.length) return 0;
  let gain = 0;
  let low = points[0].ele;
  let high = low;
  let climbing = false;
  for (const { ele } of points) {
    if (climbing) {
      if (ele > high) {
        gain += ele - high;
        high = ele;
      } else if (high - ele >= threshold) {
        climbing = false;
        low = ele;
      }
    } else if (ele < low) {
      low = ele;
    } else if (ele - low >= threshold) {
      gain += ele - low;
      high = ele;
      climbing = true;
    }
  }
  return Math.round(gain);
}

function ringAreaM2(ring, cosLat) {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [la1, lo1] = ring[i];
    const [la2, lo2] = ring[(i + 1) % ring.length];
    a += ((lo1 - ring[0][1]) * (la2 - ring[0][0]) - (lo2 - ring[0][1]) * (la1 - ring[0][0])) * cosLat * 111320 ** 2;
  }
  return Math.abs(a) / 2;
}

const LANDMARK_POI = {
  place_of_worship: 'church',
  castle: 'castle',
  attraction: 'sight',
  museum: 'museum',
  art_gallery: 'museum',
  monument: 'monument',
  railway: 'station',
  town_hall: 'sight',
  stadium: 'sight',
  theatre: 'sight',
  zoo: 'sight',
  viewpoint: 'viewpoint',
};

function landmarkFromTags(t, lat, lon) {
  if (!t.name) return null;
  let kind = '';
  if (t.man_made === 'windmill' || t.building === 'windmill') kind = 'windmill';
  else if (t.historic === 'castle' || t.building === 'castle') kind = 'castle';
  else if (t.man_made === 'tower' || t.man_made === 'water_tower' || t.man_made === 'lighthouse') kind = 'tower';
  else if (t.amenity === 'place_of_worship' || ['church', 'cathedral', 'chapel'].includes(t.building)) kind = 'church';
  else if (t.railway === 'station') kind = 'station';
  else if (t.tourism === 'museum') kind = 'museum';
  else if (t.tourism === 'viewpoint') kind = 'viewpoint';
  else if (t.tourism === 'attraction') kind = 'sight';
  else if (t.natural === 'peak') kind = 'peak';
  else if (['monument', 'memorial', 'ruins', 'city_gate', 'fort'].includes(t.historic)) kind = 'monument';
  if (!kind) return null;
  return { lat, lon, name: t.name, kind, heightM: parseFloat(t.height || '0') || 0 };
}

function dedupeByDistance(list, meters, cosLat) {
  const out = [];
  for (const a of list) {
    if (!out.some((b) => Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * cosLat * 111320) < meters)) out.push(a);
  }
  return out;
}

function mergeLandmarks(fromOsm, pois, cosLat) {
  const all = [...fromOsm];
  for (const p of pois || []) {
    const kind = LANDMARK_POI[p.cls];
    if (kind && p.rank < 60) all.push({ lat: p.lat, lon: p.lon, name: p.name, kind, heightM: 0 });
  }
  const out = [];
  for (const a of all) {
    const dup = out.some(
      (b) => b.name === a.name && Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * cosLat * 111320) < 250
    );
    if (!dup) out.push(a);
  }
  return out;
}

function summarizeWeather(weatherData, points) {
  if (!weatherData) {
    return {
      available: false,
      rain72hMm: null,
      windKmh: 0,
      windDirDeg: 0,
      windCompass: '',
      tempC: null,
      verdict: 'No weather data',
      severity: 'warn',
      tireAdvice: '—',
    };
  }

  const precipArr = weatherData.hourly?.precipitation || [];
  // The series starts at midnight three days ago, so pick the 72 hours that end now
  const times = weatherData.hourly?.time || [];
  const nowIso = weatherData.current?.time || new Date().toISOString().slice(0, 16);
  let endIdx = times.findIndex((t) => t > nowIso);
  if (endIdx < 0) endIdx = precipArr.length;
  const rain72hMm = Number(
    precipArr.slice(Math.max(0, endIdx - 72), endIdx).reduce((s, v) => s + (v || 0), 0).toFixed(1)
  );
  const windKmh = Math.round(weatherData.current?.wind_speed_10m ?? 14);
  const windDirDeg = Math.round(weatherData.current?.wind_direction_10m ?? 240);
  const tempC = Math.round(weatherData.current?.temperature_2m ?? 12);
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const windCompass = dirs[Math.round(windDirDeg / 45) % 8];

  const hasSand = points.some((p) => p.osmTags?.surface === 'sand');
  const mostlyPaved = points.filter((p) => p.surfaceCat === 'paved').length > points.length * 0.72;
  let verdict = mostlyPaved ? 'Dry Road & Cycleways' : 'Hero Fast Gravel';
  let severity = 'good';
  let tireAdvice = mostlyPaved ? '32–38mm All-Road' : '38–40mm Semi-Slick';

  if (rain72hMm >= 14) {
    verdict = mostlyPaved ? 'Wet Roads' : 'Wet Mud Alert';
    severity = 'alert';
    tireAdvice = mostlyPaved ? '35mm Wet Grip' : '42–45mm Knobby';
  } else if (rain72hMm >= 5) {
    verdict = mostlyPaved ? 'Damp Pavement' : 'Damp Forest Tack';
    severity = 'warn';
    tireAdvice = '40mm Mixed';
  } else if (rain72hMm < 1.5 && hasSand) {
    verdict = 'Dry Loose Sand';
    severity = 'warn';
    tireAdvice = '45mm Low PSI';
  }

  return { available: true, rain72hMm, windKmh, windDirDeg, windCompass, tempC, verdict, severity, tireAdvice };
}

function detectHotspots(route, barriers, weather, cosLat) {
  const candidates = [];
  const pts = route.points;
  const minSpacingM = Math.max(240, route.totalDistM * 0.05);

  for (const b of barriers) {
    let bestP = null;
    let bestD = 20;
    for (const p of pts) {
      const d = Math.hypot((b.lat - p.lat) * 111320, (b.lon - p.lon) * cosLat * 111320);
      if (d < bestD) {
        bestD = d;
        bestP = p;
      }
    }
    if (bestP) {
      candidates.push({
        pointIdx: bestP.idx,
        km: bestP.km,
        distM: bestP.distM,
        lat: bestP.lat,
        lon: bestP.lon,
        type: 'gate',
        badge: 'GATE / BARRIER',
        priority: 97,
        title: `${b.type[0].toUpperCase() + b.type.slice(1)}${b.access ? ` (${b.access})` : ''} on route`,
        detail: `Barrier mapped at km ${bestP.km.toFixed(2)} — check cyclist pass-through.`,
        tags: b.tags,
      });
    }
  }

  let i = 0;
  while (i < pts.length) {
    if (pts[i].surfaceCat === 'hazard') {
      let j = i;
      while (j < pts.length && pts[j].surfaceCat === 'hazard') j++;
      const lenM = Math.round((j - i) * route.stepM);
      if (lenM >= 30) {
        const mid = pts[Math.floor((i + j) / 2)];
        candidates.push({
          pointIdx: mid.idx,
          km: mid.km,
          distM: mid.distM,
          lat: mid.lat,
          lon: mid.lon,
          type: 'hazard',
          badge: 'SURFACE HAZARD',
          priority: 92 + Math.min(6, lenM / 120),
          title: `${mid.surfaceLabel} (${lenM}m)`,
          detail: `High rolling resistance or dismount risk. Inspect line & width at rider level.`,
          tags: mid.osmTags,
        });
      }
      i = j;
    } else {
      i++;
    }
  }

  i = 0;
  while (i < pts.length) {
    if (pts[i].surfaceCat === 'mystery') {
      let j = i;
      while (j < pts.length && pts[j].surfaceCat === 'mystery') j++;
      const lenM = Math.round((j - i) * route.stepM);
      if (lenM >= 95) {
        const mid = pts[Math.floor((i + j) / 2)];
        candidates.push({
          pointIdx: mid.idx,
          km: mid.km,
          distM: mid.distM,
          lat: mid.lat,
          lon: mid.lon,
          type: 'mystery',
          badge: 'UNKNOWN SURFACE',
          priority: 82 + Math.min(7, lenM / 160),
          title: `${mid.surfaceLabel} (${lenM}m)`,
          detail: `OSM has no surface tag recorded here. Check track character & bailout road.`,
          tags: mid.osmTags,
        });
      }
      i = j;
    } else {
      i++;
    }
  }

  const unpavedGrades = pts
    .filter((p) => p.surfaceCat !== 'paved')
    .map((p) => Math.abs(p.gradePct))
    .sort((a, b) => b - a);
  const climbThresh = Math.max(
    3.5,
    Math.min(11, (unpavedGrades[Math.floor(unpavedGrades.length * 0.06)] || 7) * 0.85)
  );

  for (let k = 2; k < pts.length - 2; k++) {
    const p = pts[k];
    if (p.surfaceCat === 'paved') continue;
    const g = p.gradePct;
    if (
      Math.abs(g) >= climbThresh &&
      Math.abs(g) >= Math.abs(pts[k - 1].gradePct) &&
      Math.abs(g) >= Math.abs(pts[k + 1].gradePct)
    ) {
      const isClimb = g > 0;
      candidates.push({
        pointIdx: p.idx,
        km: p.km,
        distM: p.distM,
        lat: p.lat,
        lon: p.lon,
        type: 'steep',
        badge: isClimb ? 'STEEP PITCH' : 'FAST DESCENT',
        priority: 75 + Math.min(20, Math.abs(g) * 1.3),
        title: `${g > 0 ? '+' : ''}${g.toFixed(1)}% on ${p.surfaceLabel}`,
        detail: isClimb ? `Seated traction pitch on loose surface.` : `Off-road braking zone into ${p.surfaceLabel.toLowerCase()}.`,
        tags: p.osmTags,
      });
    }
  }

  if (weather.windKmh >= 13) {
    let bestWindPt = null;
    let bestScore = -1;
    for (const p of pts) {
      const diff = Math.abs(((p.bearing - weather.windDirDeg + 540) % 360) - 180);
      const headness = 180 - diff;
      if (headness > 152) {
        const score = headness + p.ele * 0.08;
        if (score > bestScore) {
          bestScore = score;
          bestWindPt = p;
        }
      }
    }
    if (bestWindPt) {
      candidates.push({
        pointIdx: bestWindPt.idx,
        km: bestWindPt.km,
        distM: bestWindPt.distM,
        lat: bestWindPt.lat,
        lon: bestWindPt.lon,
        type: 'wind',
        badge: 'HEADWIND',
        priority: 68,
        title: `${weather.windKmh} km/h ${weather.windCompass} headwind sector`,
        detail: `Exposed stretch heading directly into live ${weather.windCompass} wind.`,
        tags: bestWindPt.osmTags,
      });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  const selected = [];
  for (const c of candidates) {
    if (selected.length >= 8) break;
    if (selected.some((s) => Math.abs(s.distM - c.distM) < minSpacingM)) continue;
    selected.push(c);
  }
  selected.sort((a, b) => a.distM - b.distM);
  selected.forEach((h, idx) => {
    h.id = `hs-${idx + 1}`;
    h.number = idx + 1;
  });

  return selected;
}
