#!/usr/bin/env node
// Pre-compiles a contiguous BikeNYC-style 3D city pack for Utrecht Centrum & Singels
// from OpenFreeMap z14 MVT vector tiles, tiled OSM API 0.6 micro-boxes, and AWS Terrarium z14 DEM.

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

function decodePngRgba(buf) {
  let offset = 8;
  let width = 256;
  let height = 256;
  let colorType = 6;
  const idats = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src++];
      const a = i >= bpp ? recon[rowOff + i - bpp] : 0;
      const b = y > 0 ? recon[prevOff + i] : 0;
      const c = y > 0 && i >= bpp ? recon[prevOff + i - bpp] : 0;
      const val =
        filter === 0 ? x : filter === 1 ? x + a : filter === 2 ? x + b : filter === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c);
      recon[rowOff + i] = val & 0xff;
    }
  }
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = recon[i * bpp];
    out[i * 4 + 1] = recon[i * bpp + 1];
    out[i * 4 + 2] = recon[i * bpp + 2];
    out[i * 4 + 3] = bpp === 4 ? recon[i * 4 + 3] : 255;
  }
  return out;
}

const BOUNDS = {
  minLat: 52.0815,
  maxLat: 52.0992,
  minLon: 5.1098,
  maxLon: 5.1398,
};
BOUNDS.centerLat = Number(((BOUNDS.minLat + BOUNDS.maxLat) / 2).toFixed(6));
BOUNDS.centerLon = Number(((BOUNDS.minLon + BOUNDS.maxLon) / 2).toFixed(6));

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const COS_LAT = Math.cos(BOUNDS.centerLat * DEG_TO_RAD);

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const round2 = (n) => Math.round(n * 100) / 100;

function lonToTileX(lon, z) {
  return ((lon + 180) / 360) * 2 ** z;
}
function latToTileY(lat, z) {
  const rad = lat * DEG_TO_RAD;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z;
}
function tileXYToLatLon(fx, fy, z) {
  const n = 2 ** z;
  const lon = (fx / n) * 360 - 180;
  const mercN = Math.PI - (2 * Math.PI * fy) / n;
  const lat = RAD_TO_DEG * Math.atan(0.5 * (Math.exp(mercN) - Math.exp(-mercN)));
  return [round6(lat), round6(lon)];
}

async function fetchBuffer(url, accept = '*/*', retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'VisualRecon-UtrechtCompiler/1.0',
          Accept: accept,
        },
      });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      if (res.status !== 429 && res.status < 500) {
        console.warn(`HTTP ${res.status} on ${url}`);
        return null;
      }
    } catch (err) {
      if (attempt === retries) console.warn(`Fetch failed ${url}: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
  }
  return null;
}

function classifyMvtRings(rings) {
  const polys = [];
  for (const ring of rings) {
    if (ring.length < 4) continue;
    let area2 = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      area2 += ring[i].x * ring[i + 1].y - ring[i + 1].x * ring[i].y;
    }
    if (area2 > 0) polys.push({ outer: ring, holes: [] });
    else if (area2 < 0 && polys.length > 0) polys[polys.length - 1].holes.push(ring);
  }
  return polys;
}

function inBounds(lat, lon, pad = 0.003) {
  return (
    lat >= BOUNDS.minLat - pad &&
    lat <= BOUNDS.maxLat + pad &&
    lon >= BOUNDS.minLon - pad &&
    lon <= BOUNDS.maxLon + pad
  );
}

async function compileDem() {
  const padLat = 0.0045;
  const padLon = 0.007;
  const minLat = BOUNDS.minLat - padLat;
  const maxLat = BOUNDS.maxLat + padLat;
  const minLon = BOUNDS.minLon - padLon;
  const maxLon = BOUNDS.maxLon + padLon;
  const z = 14;
  const x0 = Math.floor(lonToTileX(minLon, z));
  const x1 = Math.floor(lonToTileX(maxLon, z));
  const y0 = Math.floor(latToTileY(maxLat, z));
  const y1 = Math.floor(latToTileY(minLat, z));

  const cols = x1 - x0 + 1;
  const rows = y1 - y0 + 1;
  const rawW = cols * 256;
  const rawH = rows * 256;
  const rgba = new Uint8Array(rawW * rawH * 4);

  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const buf = await fetchBuffer(
        `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${tx}/${ty}.png`,
        'image/png'
      );
      if (!buf) continue;
      const pngData = decodePngRgba(buf);
      for (let py = 0; py < 256; py++) {
        for (let px = 0; px < 256; px++) {
          const src = (py * 256 + px) * 4;
          const dst = (((ty - y0) * 256 + py) * rawW + ((tx - x0) * 256 + px)) * 4;
          rgba[dst] = pngData[src];
          rgba[dst + 1] = pngData[src + 1];
          rgba[dst + 2] = pngData[src + 2];
          rgba[dst + 3] = pngData[src + 3];
        }
      }
    }
  }

  const fxMin = lonToTileX(minLon, z);
  const fxMax = lonToTileX(maxLon, z);
  const fyMin = latToTileY(maxLat, z);
  const fyMax = latToTileY(minLat, z);

  const gridX = 128;
  const gridY = 128;
  const gw = gridX + 1;
  const gh = gridY + 1;
  const grid = new Float32Array(gw * gh);

  const decode = (x, y) => {
    const off = (y * rawW + x) * 4;
    if (rgba[off + 3] === 0) return 5.0;
    const h = rgba[off] * 256 + rgba[off + 1] + rgba[off + 2] / 256 - 32768;
    return h < -50 || h > 500 ? 5.0 : h;
  };

  for (let iy = 0; iy < gh; iy++) {
    const fy = fyMin + (iy / gridY) * (fyMax - fyMin);
    for (let ix = 0; ix < gw; ix++) {
      const fx = fxMin + (ix / gridX) * (fxMax - fxMin);
      const px = Math.max(0, Math.min(rawW - 1.001, (fx - x0) * 256));
      const py = Math.max(0, Math.min(rawH - 1.001, (fy - y0) * 256));
      const ix0 = Math.floor(px);
      const iy0 = Math.floor(py);
      const tx = px - ix0;
      const ty = py - iy0;
      const h00 = decode(ix0, iy0);
      const h10 = decode(ix0 + 1, iy0);
      const h01 = decode(ix0, iy0 + 1);
      const h11 = decode(ix0 + 1, iy0 + 1);
      grid[iy * gw + ix] = (h00 + (h10 - h00) * tx) * (1 - ty) + (h01 + (h11 - h01) * tx) * ty;
    }
  }

  // Smooth urban roof/tree canopy bumps out of Terrarium DEM
  const temp = new Float32Array(gw * gh);
  for (let pass = 0; pass < 7; pass++) {
    for (let iy = 0; iy < gh; iy++) {
      for (let ix = 0; ix < gw; ix++) {
        let sum = 0;
        let wSum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = Math.max(0, Math.min(gh - 1, iy + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const nx = Math.max(0, Math.min(gw - 1, ix + dx));
            const w = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
            sum += grid[ny * gw + nx] * w;
            wSum += w;
          }
        }
        temp[iy * gw + ix] = sum / wSum;
      }
    }
    grid.set(temp);
  }

  let minEle = Infinity;
  let maxEle = -Infinity;
  const heights = [];
  for (let i = 0; i < grid.length; i++) {
    const v = round2(grid[i]);
    if (v < minEle) minEle = v;
    if (v > maxEle) maxEle = v;
    heights.push(v);
  }

  return {
    demBounds: { minLat: round6(minLat), maxLat: round6(maxLat), minLon: round6(minLon), maxLon: round6(maxLon) },
    gridX,
    gridY,
    minEle,
    maxEle,
    heights,
  };
}

async function compileMvtBase() {
  const planetBuf = await fetchBuffer('https://tiles.openfreemap.org/planet', 'application/json');
  const planet = JSON.parse(planetBuf.toString('utf8'));
  const template = planet.tiles[0];

  const z = 14;
  const x0 = Math.floor(lonToTileX(BOUNDS.minLon - 0.006, z));
  const x1 = Math.floor(lonToTileX(BOUNDS.maxLon + 0.006, z));
  const y0 = Math.floor(latToTileY(BOUNDS.maxLat + 0.005, z));
  const y1 = Math.floor(latToTileY(BOUNDS.minLat - 0.005, z));

  const buildings = [];
  const waterPolys = [];
  const waterways = [];
  const woodPolys = [];
  const parkPolys = [];
  const urbanPolys = [];
  const rails = [];
  const mvtRoads = [];
  const pois = [];

  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
      const buf = await fetchBuffer(url, 'application/x-protobuf');
      if (!buf) continue;
      const vt = new VectorTile(new PbfReader(new Uint8Array(buf)));

      const ringToLatLon = (ring, extent) => {
        const out = [];
        for (let i = 0; i < ring.length; i++) {
          const pt = ring[i];
          if (i > 0 && pt.x === ring[i - 1].x && pt.y === ring[i - 1].y) continue;
          out.push(tileXYToLatLon(tx + pt.x / extent, ty + pt.y / extent, z));
        }
        if (out.length > 2) {
          const f = out[0];
          const l = out[out.length - 1];
          if (Math.abs(f[0] - l[0]) < 1e-7 && Math.abs(f[1] - l[1]) < 1e-7) out.pop();
        }
        return out;
      };

      const bLayer = vt.layers.building;
      if (bLayer) {
        for (let i = 0; i < bLayer.length; i++) {
          const feat = bLayer.feature(i);
          if (feat.properties.hide_3d) continue;
          const extent = feat.extent || 4096;
          const rawH = Number(feat.properties.render_height) || 0;
          const minH = Number(feat.properties.render_min_height) || 0;
          for (const poly of classifyMvtRings(feat.loadGeometry())) {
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
            const cLat = outer.reduce((s, c) => s + c[0], 0) / outer.length;
            const cLon = outer.reduce((s, c) => s + c[1], 0) / outer.length;
            if (!inBounds(cLat, cLon, 0.0025)) continue;

            let areaM2 = 0;
            for (let k = 0; k < outer.length; k++) {
              const [la1, lo1] = outer[k];
              const [la2, lo2] = outer[(k + 1) % outer.length];
              const ax = (lo1 - cLon) * COS_LAT * 111320;
              const ay = (la1 - cLat) * 111320;
              const bx = (lo2 - cLon) * COS_LAT * 111320;
              const by = (la2 - cLat) * 111320;
              areaM2 += ax * by - bx * ay;
            }
            areaM2 = Math.abs(areaM2) * 0.5;
            if (areaM2 < 4.5) continue;
            const heightKnown = rawH > 1.5 && rawH !== 5;
            const holes = poly.holes.map((h) => ringToLatLon(h, extent)).filter((h) => h.length >= 3);

            const bObj = {
              outer,
              areaM2: round2(areaM2),
              centerLat: round6(cLat),
              centerLon: round6(cLon),
            };
            if (holes.length) bObj.holes = holes;
            if (heightKnown) {
              bObj.heightM = round2(rawH);
              bObj.heightKnown = true;
            }
            if (feat.properties.colour) bObj.colour = feat.properties.colour;
            if (minH > 0) bObj.minHeightM = round2(minH);
            buildings.push(bObj);
          }
        }
      }

      const wLayer = vt.layers.water;
      if (wLayer) {
        for (let i = 0; i < wLayer.length; i++) {
          const feat = wLayer.feature(i);
          const extent = feat.extent || 4096;
          for (const poly of classifyMvtRings(feat.loadGeometry())) {
            const outer = ringToLatLon(poly.outer, extent);
            if (outer.length < 3 || !outer.some(([la, lo]) => inBounds(la, lo, 0.004))) continue;
            const holes = poly.holes.map((h) => ringToLatLon(h, extent)).filter((h) => h.length >= 3);
            const edge = (la, lo) => {
              const ex = lonToTileX(lo, z) - tx;
              const ey = latToTileY(la, z) - ty;
              return ex <= 1e-4 || ey <= 1e-4 || ex >= 1 - 1e-4 || ey >= 1 - 1e-4;
            };
            waterPolys.push({ outer, holes, clipped: outer.map(([la, lo]) => edge(la, lo)) });
          }
        }
      }

      const wwLayer = vt.layers.waterway;
      if (wwLayer) {
        for (let i = 0; i < wwLayer.length; i++) {
          const feat = wwLayer.feature(i);
          if (feat.type !== 2) continue;
          const extent = feat.extent || 4096;
          const cls = feat.properties.class || 'canal';
          const widthM = cls === 'river' ? 14 : cls === 'canal' ? 12 : 4;
          for (const line of feat.loadGeometry()) {
            const coords = line.map((pt) => tileXYToLatLon(tx + pt.x / extent, ty + pt.y / extent, z));
            if (coords.length >= 2 && coords.some(([la, lo]) => inBounds(la, lo, 0.004))) {
              waterways.push({ coords, cls, widthM });
            }
          }
        }
      }

      const tLayer = vt.layers.transportation;
      if (tLayer) {
        for (let i = 0; i < tLayer.length; i++) {
          const feat = tLayer.feature(i);
          if (feat.type !== 2) continue;
          const extent = feat.extent || 4096;
          const p = feat.properties;
          const cls = p.class || '';
          const subcls = p.subclass || '';
          const brunnel = p.brunnel || '';
          if (cls === 'ferry' || brunnel === 'tunnel') continue;
          for (const line of feat.loadGeometry()) {
            if (line.length < 2) continue;
            const coords = line.map((pt) => tileXYToLatLon(tx + pt.x / extent, ty + pt.y / extent, z));
            if (!coords.some(([la, lo]) => inBounds(la, lo, 0.004))) continue;
            if (cls === 'rail' || cls === 'transit') {
              rails.push({ coords, brunnel });
            } else {
              mvtRoads.push({
                coords,
                cls,
                subcls,
                brunnel,
                widthM: cls === 'primary' ? 8.5 : cls === 'secondary' || cls === 'tertiary' ? 6.8 : subcls === 'cycleway' ? 2.8 : 5.2,
                isPaved: !['track', 'path'].includes(cls) || subcls === 'cycleway' || subcls === 'pedestrian',
                surface: p.surface || '',
              });
            }
          }
        }
      }

      for (const layerName of ['landcover', 'landuse']) {
        const lyr = vt.layers[layerName];
        if (!lyr) continue;
        for (let i = 0; i < lyr.length; i++) {
          const feat = lyr.feature(i);
          const cls = feat.properties.class || '';
          const extent = feat.extent || 4096;
          for (const poly of classifyMvtRings(feat.loadGeometry())) {
            const outer = ringToLatLon(poly.outer, extent);
            if (outer.length < 3 || !outer.some(([la, lo]) => inBounds(la, lo, 0.004))) continue;
            if (cls === 'wood' || cls === 'forest') woodPolys.push({ outer, subcls: cls });
            else if (['park', 'cemetery', 'village_green', 'grass', 'garden'].includes(cls)) parkPolys.push({ outer, cls });
            else if (['residential', 'commercial', 'retail', 'industrial', 'suburb', 'neighbourhood'].includes(cls)) {
              urbanPolys.push({ outer, cls });
            }
          }
        }
      }

      const pLayer = vt.layers.poi;
      if (pLayer) {
        for (let i = 0; i < pLayer.length; i++) {
          const f = pLayer.feature(i);
          const name = f.properties['name:nl'] || f.properties.name;
          if (f.type !== 1 || !name) continue;
          const q = f.loadGeometry()[0][0];
          const [lat, lon] = tileXYToLatLon(tx + q.x / f.extent, ty + q.y / f.extent, z);
          if (inBounds(lat, lon, 0.002)) {
            pois.push({ lat, lon, name, cls: f.properties.class || '', sub: f.properties.subclass || '', rank: Number(f.properties.rank) || 99 });
          }
        }
      }
    }
  }

  return { buildings, waterPolys, waterways, woodPolys, parkPolys, urbanPolys, rails, mvtRoads, pois };
}

async function compileOsmDetail() {
  // Scan Utrecht Centrum in compact 0.0032 x 0.0046 deg micro-boxes so every box stays well under OSM 0.6's 50k node limit!
  const stepLat = 0.0030;
  const stepLon = 0.0043;
  const boxes = [];
  for (let lat = BOUNDS.minLat; lat < BOUNDS.maxLat; lat += stepLat) {
    for (let lon = BOUNDS.minLon; lon < BOUNDS.maxLon; lon += stepLon) {
      boxes.push([
        round6(lon - 0.0002),
        round6(lat - 0.0002),
        round6(Math.min(BOUNDS.maxLon + 0.0004, lon + stepLon + 0.0002)),
        round6(Math.min(BOUNDS.maxLat + 0.0004, lat + stepLat + 0.0002)),
      ]);
    }
  }

  console.log(`Fetching ${boxes.length} OSM 0.6 micro-boxes across Utrecht Centrum…`);
  const nodes = new Map();
  const ways = new Map();

  // Polite concurrency of 4
  for (let i = 0; i < boxes.length; i += 4) {
    const slice = boxes.slice(i, i + 4);
    await Promise.all(
      slice.map(async (b) => {
        const url = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${b.join(',')}`;
        const buf = await fetchBuffer(url, 'application/json');
        if (!buf) return;
        const json = JSON.parse(buf.toString('utf8'));
        for (const el of json.elements || []) {
          if (el.type === 'node') nodes.set(el.id, el);
          else if (el.type === 'way') ways.set(el.id, el);
        }
      })
    );
    process.stdout.write(`  scanned ${Math.min(boxes.length, i + 4)}/${boxes.length} boxes (${nodes.size} nodes, ${ways.size} ways)\r`);
  }
  console.log('');

  const osmBuildings = [];
  const osmRoads = [];
  const shops = [];
  const signals = [];
  const crossings = [];
  const treeNodes = [];
  const treeRows = [];
  const streetLamps = [];
  const bikeParkings = [];
  const landmarks = [];
  const windmills = [];

  const SHOP_AMENITIES = new Set([
    'cafe',
    'restaurant',
    'bar',
    'pub',
    'bakery',
    'fast_food',
    'ice_cream',
    'pharmacy',
    'theatre',
    'cinema',
    'library',
    'bicycle_rental',
    'arts_centre',
  ]);

  const addShopIfValid = (t, lat, lon) => {
    if (!t?.name || !inBounds(lat, lon, 0.0005)) return;
    const kind = t.shop || (SHOP_AMENITIES.has(t.amenity) ? t.amenity : '');
    if (!kind) return;
    shops.push({
      lat: round6(lat),
      lon: round6(lon),
      name: String(t.name).slice(0, 34),
      kind,
    });
  };

  for (const node of nodes.values()) {
    const t = node.tags;
    if (!t) continue;
    const { lat, lon } = node;
    if (!inBounds(lat, lon, 0.0015)) continue;

    addShopIfValid(t, lat, lon);

    if (t.highway === 'traffic_signals') {
      signals.push({ lat: round6(lat), lon: round6(lon) });
    } else if (t.highway === 'crossing' && t.crossing !== 'unmarked') {
      crossings.push({ lat: round6(lat), lon: round6(lon), zebra: t.crossing === 'zebra' || t.crossing_ref === 'zebra' });
    } else if (t.natural === 'tree' && treeNodes.length < 4800) {
      treeNodes.push({
        lat: round6(lat),
        lon: round6(lon),
        conifer: t.leaf_type === 'needleleaved',
        genus: (t.genus || (t.species || '').split(' ')[0] || '').toLowerCase(),
        heightM: round2(parseFloat(t.height || '0') || 0),
        pollard: /pollard/.test(t['tree:shape'] || ''),
      });
    } else if (t.highway === 'street_lamp' && streetLamps.length < 2400) {
      streetLamps.push({ lat: round6(lat), lon: round6(lon) });
    } else if (t.amenity === 'bicycle_parking' && bikeParkings.length < 500) {
      bikeParkings.push({ lat: round6(lat), lon: round6(lon), cap: Math.min(40, parseInt(t.capacity || '8', 10) || 8) });
    }

    if (t.man_made === 'windmill') {
      windmills.push({ lat: round6(lat), lon: round6(lon), name: t.name || 'Molen', heightM: parseFloat(t.height || '0') || 22 });
    }
    if (t.name && (t.historic || t.tourism === 'museum' || t.tourism === 'attraction' || t.amenity === 'place_of_worship' || t.man_made === 'tower')) {
      const kind =
        t.man_made === 'tower'
          ? 'tower'
          : t.amenity === 'place_of_worship'
            ? 'church'
            : t.tourism === 'museum'
              ? 'museum'
              : t.historic === 'castle'
                ? 'castle'
                : 'sight';
      landmarks.push({ lat: round6(lat), lon: round6(lon), name: t.name, kind, heightM: parseFloat(t.height || '0') || 0 });
    }
  }

  for (const way of ways.values()) {
    const t = way.tags;
    if (!t) continue;
    const pts = (way.nodes || []).map((id) => nodes.get(id)).filter(Boolean);
    if (pts.length < 2) continue;
    const cLat = pts.reduce((s, n) => s + n.lat, 0) / pts.length;
    const cLon = pts.reduce((s, n) => s + n.lon, 0) / pts.length;

    addShopIfValid(t, cLat, cLon);

    if (t.man_made === 'windmill' || t.building === 'windmill') {
      windmills.push({ lat: round6(cLat), lon: round6(cLon), name: t.name || 'Molen', heightM: parseFloat(t.height || '0') || 22 });
    }

    if (t.name && (t.building === 'cathedral' || t.building === 'church' || t.man_made === 'tower' || t.tourism === 'museum')) {
      landmarks.push({
        lat: round6(cLat),
        lon: round6(cLon),
        name: t.name,
        kind: t.man_made === 'tower' ? 'tower' : t.tourism === 'museum' ? 'museum' : 'church',
        heightM: parseFloat(t.height || '0') || 0,
      });
    }

    if (t.highway) {
      const hw = t.highway;
      if (['steps', 'corridor', 'platform', 'proposed', 'construction'].includes(hw)) continue;
      if (t.tunnel === 'yes' || (t.layer && parseInt(t.layer, 10) < 0)) continue;
      const coords = pts.map((n) => [round6(n.lat), round6(n.lon)]);
      if (!coords.some(([la, lo]) => inBounds(la, lo, 0.002))) continue;

      const isBridge = t.bridge === 'yes' || t.bridge === 'viaduct' || t.man_made === 'bridge';
      const surf = (t.surface || '').toLowerCase();
      const cls =
        ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(hw)
          ? hw
          : ['residential', 'living_street', 'unclassified', 'pedestrian'].includes(hw)
            ? 'minor'
            : hw === 'service'
              ? 'service'
              : hw === 'track'
                ? 'track'
                : 'path';
      const subcls = hw === 'cycleway' ? 'cycleway' : hw === 'pedestrian' ? 'pedestrian' : hw === 'living_street' ? 'living_street' : hw === 'footway' ? 'footway' : '';
      // Skip tiny pure sidewalk footway fragments where OSM separately maps parallel sidewalks, except pedestrian streets & park paths
      if (hw === 'footway' && (t.footway === 'sidewalk' || t.footway === 'crossing')) continue;

      const parsedW = parseFloat(t.width || '0');
      const lanes = parseInt(t.lanes || '0', 10);
      const widthM =
        parsedW >= 1.5 && parsedW <= 24
          ? round2(parsedW)
          : hw === 'primary'
            ? 9.2
            : hw === 'secondary'
              ? 7.8
              : hw === 'tertiary'
                ? 6.8
                : hw === 'residential' || hw === 'unclassified'
                  ? lanes >= 2 ? 6.4 : 5.4
                  : hw === 'living_street' || hw === 'pedestrian'
                    ? 5.2
                    : hw === 'cycleway'
                      ? 3.0
                      : hw === 'service'
                        ? 3.8
                        : 2.4;

      const hasBikeLane =
        hw === 'cycleway' ||
        /lane|track|shared_lane/.test(t.cycleway || t['cycleway:right'] || t['cycleway:left'] || t['cycleway:both'] || '') ||
        t.bicycle === 'designated';

      const isBrick =
        ['paving_stones', 'bricks', 'sett', 'cobblestone'].includes(surf) ||
        (!surf && ['living_street', 'pedestrian'].includes(hw));

      const isPaved = !['unpaved', 'gravel', 'fine_gravel', 'dirt', 'earth', 'sand', 'grass', 'ground'].includes(surf) && hw !== 'track';

      osmRoads.push({
        coords,
        name: t.name || '',
        hw,
        cls,
        subcls,
        brunnel: isBridge ? 'bridge' : '',
        widthM,
        isPaved,
        isBrick,
        hasBikeLane,
        oneway: t.oneway === 'yes' || t.oneway === '1',
        surface: surf,
      });
    } else if (t.natural === 'tree_row') {
      treeRows.push(pts.map((n) => [round6(n.lat), round6(n.lon)]));
    } else if ((t.building || t['building:part']) && pts.length >= 4) {
      const coords = pts.map((n) => [round6(n.lat), round6(n.lon)]);
      if (
        coords.length > 3 &&
        Math.abs(coords[0][0] - coords[coords.length - 1][0]) < 1e-7 &&
        Math.abs(coords[0][1] - coords[coords.length - 1][1]) < 1e-7
      ) {
        coords.pop();
      }
      const rawH = parseFloat(t.height || '0');
      const lvls = parseInt(t['building:levels'] || '0', 10);
      const heightM = rawH > 1.5 ? round2(rawH) : lvls > 0 ? round2(lvls * 3.15 + 0.6) : 0;
      osmBuildings.push({
        centerLat: round6(cLat),
        centerLon: round6(cLon),
        outer: coords,
        heightM,
        roofShape: t['roof:shape'] || '',
        material: t['building:material'] || '',
        colour: t['building:colour'] || '',
        roofColour: t['roof:colour'] || '',
        buildingType: t['tower:type'] || t.man_made === 'tower' ? 'tower' : t.building || '',
        year: parseInt(t.start_date || '0', 10) || 0,
      });
    }
  }

  return {
    osmBuildings,
    osmRoads,
    shops,
    signals,
    crossings,
    treeNodes,
    treeRows,
    streetLamps,
    bikeParkings,
    landmarks,
    windmills,
  };
}

function dedupePoints(list, minDistM, keyFn = null) {
  const out = [];
  for (const a of list) {
    const dup = out.some((b) => {
      if (keyFn && keyFn(a) !== keyFn(b)) return false;
      return Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * COS_LAT * 111320) < minDistM;
    });
    if (!dup) out.push(a);
  }
  return out;
}

async function main() {
  console.log('1/3 Compiling Utrecht Centrum DEM grid…');
  const elevation = await compileDem();

  console.log('2/3 Compiling OpenFreeMap z14 MVT footprints, canals & landuse…');
  const mvt = await compileMvtBase();

  console.log('3/3 Compiling OSM 0.6 streets, shopfronts, traffic signals & canal trees…');
  const osm = await compileOsmDetail();

  // Enrich MVT buildings with OSM tags (year, roofShape, exact height, colour, buildingType)
  const bCell = 0.0004;
  const osmByCell = new Map();
  for (const ob of osm.osmBuildings) {
    const k = `${Math.floor(ob.centerLat / bCell)}:${Math.floor(ob.centerLon / bCell)}`;
    if (!osmByCell.has(k)) osmByCell.set(k, []);
    osmByCell.get(k).push(ob);
  }

  for (const mb of mvt.buildings) {
    const gy = Math.floor(mb.centerLat / bCell);
    const gx = Math.floor(mb.centerLon / bCell);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const arr = osmByCell.get(`${gy + dy}:${gx + dx}`);
        if (!arr) continue;
        for (const ob of arr) {
          const d = Math.hypot((ob.centerLat - mb.centerLat) * 111320, (ob.centerLon - mb.centerLon) * COS_LAT * 111320);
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

  // Prefer rich OSM roads inside the scanned city core, plus MVT roads in the outer margin
  const roads = [...osm.osmRoads];
  for (const mr of mvt.mvtRoads) {
    const insideCore = mr.coords.every(([la, lo]) => inBounds(la, lo, -0.0003));
    if (!insideCore) roads.push(mr);
  }

  // Deduplicate shops, signals, crossings, landmarks
  const shops = dedupePoints(osm.shops, 4.5, (s) => s.name);
  const signals = dedupePoints(osm.signals, 9.0);
  const crossings = dedupePoints(osm.crossings, 8.0);
  const bikeParkings = dedupePoints(osm.bikeParkings, 10.0);
  const windmills = dedupePoints(osm.windmills, 25.0);

  const rawLandmarks = [
    { lat: 52.09065, lon: 5.12131, name: 'Domtoren (112m)', kind: 'tower', heightM: 112.3 },
    { lat: 52.09088, lon: 5.12238, name: 'Domkerk', kind: 'church', heightM: 34 },
    { lat: 52.09332, lon: 5.11874, name: 'Neude', kind: 'sight', heightM: 14 },
    { lat: 52.09386, lon: 5.12174, name: 'Janskerk', kind: 'church', heightM: 28 },
    { lat: 52.09095, lon: 5.11867, name: 'Buurkerk', kind: 'church', heightM: 38 },
    { lat: 52.09545, lon: 5.11395, name: 'Jacobikerk', kind: 'church', heightM: 42 },
    { lat: 52.09195, lon: 5.12775, name: 'Stadsschouwburg', kind: 'sight', heightM: 20 },
    ...osm.landmarks,
  ];
  const landmarks = dedupePoints(rawLandmarks, 65, (l) => l.name);

  const startPins = [
    {
      id: 'oudegracht',
      name: 'Oudegracht Canals',
      subtitle: 'Sunken wharves, arched bridges & canal cafés',
      lat: 52.09184,
      lon: 5.11855,
      headingDeg: 156,
    },
    {
      id: 'domplein',
      name: 'Domtoren & Domplein',
      subtitle: 'Under the 112m Gothic cathedral tower',
      lat: 52.09042,
      lon: 5.12055,
      headingDeg: 72,
    },
    {
      id: 'neude',
      name: 'Neude & Voorstraat',
      subtitle: 'Bustling café square & red fietspad street life',
      lat: 52.09334,
      lon: 5.11902,
      headingDeg: 82,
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

  const pack = {
    version: 1,
    city: 'Utrecht Centrum & Singels',
    bounds: BOUNDS,
    domtoren: { lat: 52.09065, lon: 5.12131, heightM: 112.3 },
    startPins,
    elevation,
    buildings: mvt.buildings,
    roads,
    shops,
    signals,
    crossings,
    bikeParkings,
    waterPolys: mvt.waterPolys,
    waterways: mvt.waterways,
    woodPolys: mvt.woodPolys,
    parkPolys: mvt.parkPolys,
    urbanPolys: mvt.urbanPolys,
    rails: mvt.rails,
    treeNodes: osm.treeNodes,
    treeRows: osm.treeRows,
    streetLamps: osm.streetLamps,
    landmarks,
    windmills,
  };

  const outDir = path.resolve('public/packs');
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, 'utrecht.json');
  const json = JSON.stringify(pack);
  await fs.writeFile(outPath, json);

  console.log(
    `Saved ${outPath} (${(json.length / 1024 / 1024).toFixed(2)} MB): ` +
      `${pack.buildings.length} buildings, ${pack.roads.length} streets, ${pack.shops.length} named shops/cafés, ` +
      `${pack.signals.length} traffic signals, ${pack.crossings.length} crosswalks, ${pack.treeNodes.length} trees.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
