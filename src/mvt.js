// High-Precision OpenMapTiles / OpenFreeMap Vector Tile World Extractor
// Streams real building footprints + heights, road/cycleway network, canals/lakes, and woods/parks.

import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { lonToTileX, latToTileY } from './terrain.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

let cachedTemplateUrl = null;
const tileBufferCache = new Map();

function tileXYToLatLon(fx, fy, z) {
  const n = 2 ** z;
  const lon = (fx / n) * 360 - 180;
  const mercN = Math.PI - (2 * Math.PI * fy) / n;
  const lat = RAD_TO_DEG * Math.atan(0.5 * (Math.exp(mercN) - Math.exp(-mercN)));
  return [lat, lon];
}

async function getVectorTileTemplate() {
  if (cachedTemplateUrl) return cachedTemplateUrl;
  try {
    const res = await fetch('/proxy/ofm/planet');
    if (res.ok) {
      const json = await res.json();
      const raw = json?.tiles?.[0];
      if (raw) {
        cachedTemplateUrl = raw.replace('https://tiles.openfreemap.org', '/proxy/ofm');
        return cachedTemplateUrl;
      }
    }
  } catch {
    /* fallback below */
  }
  return null;
}

async function fetchPbfTile(template, z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (tileBufferCache.has(key)) return tileBufferCache.get(key);
  const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    tileBufferCache.set(key, buf);
    return buf;
  } catch {
    return null;
  }
}

function classifyMvtRings(rings) {
  const polys = [];
  for (const ring of rings) {
    if (ring.length < 4) continue;
    let area2 = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      area2 += ring[i].x * ring[i + 1].y - ring[i + 1].x * ring[i].y;
    }
    if (area2 > 0) {
      polys.push({ outer: ring, holes: [] });
    } else if (area2 < 0 && polys.length > 0) {
      polys[polys.length - 1].holes.push(ring);
    }
  }
  return polys;
}

export async function fetchWorldVectorTiles(route, onProgress) {
  const empty = {
    available: false,
    buildings: [],
    roads: [],
    roadNames: [],
    waterPolys: [],
    waterways: [],
    woodPolys: [],
    parkPolys: [],
    urbanPolys: [],
    rails: [],
    pois: [],
  };

  const z = 14;
  const centerLat = route.bounds.centerLat;
  const cosLat = Math.cos(centerLat * DEG_TO_RAD);

  const padLat = 0.009;
  const padLon = 0.014;
  const tileSet = new Map();

  for (let i = 0; i < route.points.length; i += 3) {
    const p = route.points[i];
    const x0 = Math.floor(lonToTileX(p.lon - padLon, z));
    const x1 = Math.floor(lonToTileX(p.lon + padLon, z));
    const y0 = Math.floor(latToTileY(p.lat + padLat, z));
    const y1 = Math.floor(latToTileY(p.lat - padLat, z));
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const k = `${tx}:${ty}`;
        if (!tileSet.has(k)) tileSet.set(k, { tx, ty });
      }
    }
  }

  let tilesToFetch = [...tileSet.values()];
  const MAX_TILES = 88;
  if (tilesToFetch.length > MAX_TILES) {
    const picked = [];
    for (let i = 0; i < MAX_TILES; i++) {
      picked.push(tilesToFetch[Math.round((i / (MAX_TILES - 1)) * (tilesToFetch.length - 1))]);
    }
    tilesToFetch = picked;
  }

  onProgress?.(`Streaming 3D buildings, streets & canals (${tilesToFetch.length} vector tiles)…`);

  const routeCellDeg = 0.005;
  const routeGrid = new Map();
  for (let i = 0; i < route.points.length; i += 2) {
    const p = route.points[i];
    const k = `${Math.floor(p.lat / routeCellDeg)}:${Math.floor(p.lon / routeCellDeg)}`;
    if (!routeGrid.has(k)) routeGrid.set(k, []);
    routeGrid.get(k).push(p);
  }

  function minDistToRouteM(lat, lon) {
    const gy = Math.floor(lat / routeCellDeg);
    const gx = Math.floor(lon / routeCellDeg);
    let best = Infinity;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const arr = routeGrid.get(`${gy + dy}:${gx + dx}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const d = Math.hypot((arr[i].lat - lat) * 111320, (arr[i].lon - lon) * cosLat * 111320);
          if (d < best) best = d;
        }
      }
    }
    return best;
  }

  let buffers = [];
  try {
    for (let start = 0; start < tilesToFetch.length; start += 22) {
      const tileQuery = tilesToFetch
        .slice(start, start + 22)
        .map(({ tx, ty }) => `${tx},${ty}`)
        .join(';');
      const batchRes = await fetch(`/api/mvt-batch?z=${z}&tiles=${encodeURIComponent(tileQuery)}`);
      if (!batchRes.ok) continue;
      const json = await batchRes.json();
      if (Array.isArray(json?.tiles) && json.tiles.length > 0) {
        const part = json.tiles.map(({ tx, ty, b64 }) => {
          const bin = atob(b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          return { tx, ty, buf: arr };
        });
        buffers.push(...part);
      }
    }
  } catch {
    /* fallback below */
  }

  if (!buffers.length) {
    const template = await getVectorTileTemplate();
    if (!template) return empty;
    buffers = await Promise.all(
      tilesToFetch.map(({ tx, ty }) => fetchPbfTile(template, z, tx, ty).then((buf) => ({ tx, ty, buf })))
    );
  }

  const buildings = [];
  const roads = [];
  const waterPolys = [];
  const waterways = [];
  const woodPolys = [];
  const parkPolys = [];
  const urbanPolys = [];
  const rails = [];
  const pois = [];
  let loadedTiles = 0;

  for (const { tx, ty, buf } of buffers) {
    if (!buf) continue;
    loadedTiles++;
    let vt;
    try {
      vt = new VectorTile(new PbfReader(buf));
    } catch {
      continue;
    }

    const ringToLatLon = (ring, extent) => {
      const out = [];
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        // Drop closing duplicate vertex if identical to previous
        if (i > 0 && pt.x === ring[i - 1].x && pt.y === ring[i - 1].y) continue;
        out.push(tileXYToLatLon(tx + pt.x / extent, ty + pt.y / extent, z));
      }
      if (out.length > 2) {
        const first = out[0];
        const last = out[out.length - 1];
        if (Math.abs(first[0] - last[0]) < 1e-8 && Math.abs(first[1] - last[1]) < 1e-8) {
          out.pop();
        }
      }
      return out;
    };

    // 1. Buildings (exact polygon footprints + heights)
    const bLayer = vt.layers.building;
    if (bLayer) {
      for (let i = 0; i < bLayer.length; i++) {
        const feat = bLayer.feature(i);
        const extent = feat.extent || 4096;
        if (feat.properties.hide_3d) continue; // outline that is replaced by its detailed parts
        const rawH = Number(feat.properties.render_height) || 0;
        const minH = Number(feat.properties.render_min_height) || 0;
        const polys = classifyMvtRings(feat.loadGeometry());

        for (const poly of polys) {
          // Tiles overlap slightly: only keep a building in the tile that holds its centre
          let mx = 0;
          let my = 0;
          for (const q of poly.outer) {
            mx += q.x;
            my += q.y;
          }
          mx /= poly.outer.length;
          my /= poly.outer.length;
          if (mx < 0 || my < 0 || mx >= extent || my >= extent) continue;

          const outer = ringToLatLon(poly.outer, extent);
          if (outer.length < 3) continue;

          let sumLat = 0;
          let sumLon = 0;
          for (const [la, lo] of outer) {
            sumLat += la;
            sumLon += lo;
          }
          const cLat = sumLat / outer.length;
          const cLon = sumLon / outer.length;
          const distM = minDistToRouteM(cLat, cLon);
          if (distM > 780) continue;

          // Compute approximate footprint area (m^2) for realistic height & roof synthesis
          let areaM2 = 0;
          for (let k = 0; k < outer.length; k++) {
            const [la1, lo1] = outer[k];
            const [la2, lo2] = outer[(k + 1) % outer.length];
            const x1 = (lo1 - cLon) * cosLat * 111320;
            const y1 = (la1 - cLat) * 111320;
            const x2 = (lo2 - cLon) * cosLat * 111320;
            const y2 = (la2 - cLat) * 111320;
            areaM2 += x1 * y2 - x2 * y1;
          }
          areaM2 = Math.abs(areaM2) * 0.5;
          if (areaM2 < 4.5) continue;

          // OpenMapTiles writes 5 m when nobody recorded a height, so treat that as unknown
          const heightKnown = rawH > 1.5 && rawH !== 5;

          const holes = poly.holes.map((h) => ringToLatLon(h, extent)).filter((h) => h.length >= 3);
          buildings.push({
            outer,
            holes,
            heightM: heightKnown ? rawH : 0,
            heightKnown,
            colour: feat.properties.colour || '',
            minHeightM: minH,
            areaM2,
            centerLat: cLat,
            centerLon: cLon,
            distToRouteM: distM,
          });
        }
      }
    }

    // 2. Transportation network (all streets, cycleways, tracks, bridges)
    const tLayer = vt.layers.transportation;
    if (tLayer) {
      for (let i = 0; i < tLayer.length; i++) {
        const feat = tLayer.feature(i);
        if (feat.type !== 2) continue; // LineString
        const extent = feat.extent || 4096;
        const p = feat.properties;
        const cls = p.class || '';
        const subcls = p.subclass || '';
        const brunnel = p.brunnel || '';
        if (cls === 'ferry' || brunnel === 'tunnel') continue;
        const isRail = cls === 'rail' || cls === 'transit';

        const widthM =
          cls === 'motorway' || cls === 'trunk'
            ? 11.0
            : cls === 'primary'
              ? 8.5
              : cls === 'secondary' || cls === 'tertiary'
                ? 6.8
                : cls === 'minor'
                  ? 5.4
                  : cls === 'service'
                    ? 3.8
                    : subcls === 'cycleway'
                      ? 2.8
                      : cls === 'track'
                        ? 3.0
                        : 2.0;

        const isPaved = !['track', 'path'].includes(cls) || subcls === 'cycleway' || subcls === 'pedestrian';

        const lines = feat.loadGeometry();
        for (const line of lines) {
          if (line.length < 2) continue;
          const coords = [];
          for (let k = 0; k < line.length; k++) {
            coords.push(tileXYToLatLon(tx + line[k].x / extent, ty + line[k].y / extent, z));
          }
          if (!coords.some((c, k) => (k % 3 === 0 || k === coords.length - 1) && minDistToRouteM(c[0], c[1]) < 820)) continue;
          if (isRail) {
            rails.push({ coords, brunnel });
            continue;
          }
          roads.push({ coords, cls, subcls, brunnel, widthM, isPaved, surface: p.surface || '' });
        }
      }
    }

    // 3. Water polygons (canals, rivers, ponds, lakes)
    const wLayer = vt.layers.water;
    if (wLayer) {
      for (let i = 0; i < wLayer.length; i++) {
        const feat = wLayer.feature(i);
        const extent = feat.extent || 4096;
        const polys = classifyMvtRings(feat.loadGeometry());
        for (const poly of polys) {
          const outer = ringToLatLon(poly.outer, extent);
          if (outer.length < 3) continue;
          const holes = poly.holes.map((h) => ringToLatLon(h, extent)).filter((h) => h.length >= 3);
          // Mark edges created by tile clipping, so no river bank is drawn across open water
          const edge = (la, lo) => {
            const ex = lonToTileX(lo, z) - tx;
            const ey = latToTileY(la, z) - ty;
            return ex <= 1e-4 || ey <= 1e-4 || ex >= 1 - 1e-4 || ey >= 1 - 1e-4;
          };
          waterPolys.push({ outer, holes, clipped: outer.map(([la, lo]) => edge(la, lo)) });
        }
      }
    }

    // 4. Waterway centerlines (canals, streams, Dutch sloten/ditches)
    const wwLayer = vt.layers.waterway;
    if (wwLayer) {
      for (let i = 0; i < wwLayer.length; i++) {
        const feat = wwLayer.feature(i);
        if (feat.type !== 2) continue;
        const extent = feat.extent || 4096;
        const cls = feat.properties.class || 'stream';
        const widthM = cls === 'river' ? 13 : cls === 'canal' ? 10 : cls === 'stream' ? 3.8 : 2.3;
        for (const line of feat.loadGeometry()) {
          if (line.length < 2) continue;
          const coords = line.map((pt) => tileXYToLatLon(tx + pt.x / extent, ty + pt.y / extent, z));
          if (!coords.some((c) => minDistToRouteM(c[0], c[1]) < 850)) continue;
          waterways.push({ coords, cls, widthM });
        }
      }
    }

    // 5. Landcover (exact wood / forest polygons)
    const lcLayer = vt.layers.landcover;
    if (lcLayer) {
      for (let i = 0; i < lcLayer.length; i++) {
        const feat = lcLayer.feature(i);
        const cls = feat.properties.class || '';
        if (cls !== 'wood') continue;
        const extent = feat.extent || 4096;
        for (const poly of classifyMvtRings(feat.loadGeometry())) {
          const outer = ringToLatLon(poly.outer, extent);
          if (outer.length >= 3) woodPolys.push({ outer, subcls: feat.properties.subclass || 'wood' });
        }
      }
    }

    // 6. Landuse (residential / commercial / industrial / park / forest)
    const luLayer = vt.layers.landuse;
    if (luLayer) {
      for (let i = 0; i < luLayer.length; i++) {
        const feat = luLayer.feature(i);
        const cls = feat.properties.class || '';
        const extent = feat.extent || 4096;
        for (const poly of classifyMvtRings(feat.loadGeometry())) {
          const outer = ringToLatLon(poly.outer, extent);
          if (outer.length < 3) continue;
          if (cls === 'forest' || cls === 'wood') {
            woodPolys.push({ outer, subcls: cls });
          } else if (['park', 'cemetery', 'allotments', 'village_green', 'recreation_ground'].includes(cls)) {
            parkPolys.push({ outer, cls });
          } else if (['residential', 'commercial', 'retail', 'industrial', 'suburb', 'neighbourhood'].includes(cls)) {
            urbanPolys.push({ outer, cls });
          }
        }
      }
    }
  }

  // Named places, used for landmark labels
  for (const { tx, ty, buf } of buffers) {
    if (!buf) continue;
    try {
      const layer = new VectorTile(new PbfReader(buf)).layers.poi;
      if (!layer) continue;
      for (let i = 0; i < layer.length; i++) {
        const f = layer.feature(i);
        const name = f.properties['name:nl'] || f.properties.name;
        if (f.type !== 1 || !name) continue;
        const q = f.loadGeometry()[0][0];
        const [lat, lon] = tileXYToLatLon(tx + q.x / f.extent, ty + q.y / f.extent, z);
        if (minDistToRouteM(lat, lon) > 800) continue;
        pois.push({ lat, lon, name, cls: f.properties.class || '', sub: f.properties.subclass || '', rank: Number(f.properties.rank) || 99 });
      }
    } catch {
      /* tile without readable places */
    }
  }

  // Prioritize closest buildings to the route so rider corridor is 100% complete at locked 60fps
  buildings.sort((a, b) => a.distToRouteM - b.distToRouteM);
  const cappedBuildings = buildings.slice(0, 8500);

  return {
    available: loadedTiles > 0,
    buildings: cappedBuildings,
    roads,
    waterPolys,
    waterways,
    woodPolys,
    parkPolys,
    urbanPolys,
    rails,
    pois,
  };
}
