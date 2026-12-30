// Geodata proxy shared by the Vite dev/preview server and the standalone production server.
// Batches tile requests, caches responses in memory and keeps upstream details off the client.

const UPSTREAM_ROUTES = [
  ['/proxy/terrarium/', 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/'],
  ['/proxy/pdok-ortho/', 'https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/'],
  ['/proxy/imagery/', 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/'],
  ['/proxy/ofm/', 'https://tiles.openfreemap.org/'],
  ['/proxy/osm/', 'https://api.openstreetmap.org/api/0.6/'],
  ['/proxy/weather/', 'https://api.open-meteo.com/v1/'],
  ['/api/weather/', 'https://api.open-meteo.com/v1/'],
];

/** Keeps only what the 3D view needs from a CityJSON feature: LoD 2.2 walls and roofs in RD metres. */
export function slimBagFeature(feature, transform) {
  const { scale, translate } = transform;
  const surfaces = [];
  let attrs = {};
  for (const obj of Object.values(feature.CityObjects || {})) {
    if (obj.type === 'Building') attrs = obj.attributes || attrs;
    const geom = (obj.geometry || []).find((g) => g.type === 'Solid' && String(g.lod) === '2.2');
    if (!geom) continue;
    geom.boundaries.forEach((shell, si) => {
      shell.forEach((rings, fi) => {
        const sem = geom.semantics?.surfaces?.[geom.semantics.values?.[si]?.[fi]];
        if (sem?.type === 'RoofSurface') surfaces.push(['r', rings]);
        else if (sem?.type === 'WallSurface') surfaces.push([sem.on_footprint_edge === false ? 'i' : 'w', rings]);
      });
    });
  }
  if (!surfaces.length) return null;
  const v = feature.vertices.map((p) => p.map((c, k) => Math.round((c * scale[k] + translate[k]) * 100) / 100));
  let minZ = Infinity;
  for (let i = 0; i < v.length; i++) {
    if (v[i][2] < minZ) minZ = v[i][2];
  }
  return {
    id: feature.id,
    year: Number(attrs.oorspronkelijkbouwjaar) || 0,
    ground: attrs.b3_h_maaiveld ?? (Number.isFinite(minZ) ? minZ : 0),
    v,
    s: surfaces,
  };
}

/**
 * Strips raw OSM 0.6 map.json elements down to only the tags/ways/nodes used by 3D recon
 * (eliminating relations, Dutch BAG / European apartment address nodes, audit metadata, and unreferenced nodes).
 */
export function slimOsmElements(elements) {
  const keptWays = [];
  const neededNodeIds = new Set();

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.type !== 'way' || !el.tags || !Array.isArray(el.nodes) || el.nodes.length < 2) continue;
    const t = el.tags;
    const hasRichBuilding =
      (t.building || t['building:part']) &&
      Boolean(
        t['roof:shape'] ||
          t['building:colour'] ||
          t['building:material'] ||
          t['roof:colour'] ||
          /^(church|cathedral|chapel|castle|tower|windmill|train_station)$/.test(t.building || '')
      );
    const keepWay =
      Boolean(
        t.highway ||
          t.waterway ||
          t.natural ||
          t.landuse === 'forest' ||
          t.shop ||
          t.amenity ||
          t.man_made ||
          t.historic ||
          t.tourism ||
          t.leisure ||
          t.barrier ||
          hasRichBuilding
      );
    if (!keepWay) continue;
    keptWays.push({ type: 'way', id: el.id, nodes: el.nodes, tags: t });
    for (let k = 0; k < el.nodes.length; k++) neededNodeIds.add(el.nodes[k]);
  }

  const out = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.type !== 'node') continue;
    const t = el.tags;
    const hasPointTag =
      t &&
      Boolean(
        t.shop ||
          t.amenity ||
          t.highway ||
          t.barrier ||
          t.natural ||
          t.man_made ||
          t.historic ||
          t.tourism ||
          t.leisure
      );
    if (!hasPointTag && !neededNodeIds.has(el.id)) continue;
    if (hasPointTag) {
      out.push({ type: 'node', id: el.id, lat: el.lat, lon: el.lon, tags: t });
    } else {
      out.push({ type: 'node', id: el.id, lat: el.lat, lon: el.lon });
    }
  }

  for (let i = 0; i < keptWays.length; i++) out.push(keptWays[i]);
  return out;
}

export function createGeoProxy() {
  const memCache = new Map();
  const slimOsmCache = new Map();
  const MAX_CACHE = 900;
  let cachedOfmTemplate = null;

  async function cleanFetchBuffer(upstreamUrl, accept = '*/*', timeoutMs = 8000) {
    if (memCache.has(upstreamUrl)) {
      return memCache.get(upstreamUrl);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const upstreamRes = await fetch(upstreamUrl, {
        method: 'GET',
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'GravelPeaks-DigitalTwin/4.0',
          Accept: accept,
        },
      });
      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      const body = Buffer.from(await upstreamRes.arrayBuffer());
      const entry = { status: upstreamRes.status, ok: upstreamRes.ok, contentType, body };
      if (upstreamRes.ok && body.length < 2_500_000) {
        if (memCache.size >= MAX_CACHE) {
          memCache.delete(memCache.keys().next().value);
        }
        memCache.set(upstreamUrl, entry);
      }
      return entry;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchBestOrthoBuffer(z, tx, ty, preferPdok) {
    const n = 2 ** z;
    const wx = ((tx % n) + n) % n;
    if (preferPdok && z <= 19) {
      try {
        const pdokUrl = `https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/${z}/${wx}/${ty}.jpeg`;
        const r = await cleanFetchBuffer(pdokUrl, 'image/jpeg', 4200);
        // Blank outside-NL PDOK JPEGs are ~1651 bytes; real aerial tiles are >3800 bytes
        if (r.ok && r.body.length > 3500) {
          return { mime: 'image/jpeg', body: r.body };
        }
      } catch {
        /* fallback to Esri */
      }
    }
    if (z <= 18) {
      try {
        const esriUrl = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${wx}`;
        const r = await cleanFetchBuffer(esriUrl, 'image/jpeg', 4200);
        if (r.ok && r.body.length > 2500) {
          return { mime: r.contentType || 'image/jpeg', body: r.body };
        }
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  const bagCells = new Map();

  async function fetchBagCell(bbox) {
    const key = bbox.join(',');
    if (bagCells.has(key)) return bagCells.get(key);
    const base = 'https://api.3dbag.nl/collections/pand/items';
    let url = `${base}?bbox=${key}&limit=100`;
    const buildings = [];
    // Cap to 14 pages per cell so dense urban cells stay fast and lightweight
    for (let page = 0; url && page < 14; page++) {
      const r = await cleanFetchBuffer(url, 'application/json', 12000);
      if (!r.ok) throw new Error(`3DBAG answered ${r.status}`);
      const json = JSON.parse(r.body.toString('utf8'));
      const tr = json.metadata?.transform;
      if (tr) for (const f of json.features || []) {
        const slim = slimBagFeature(f, tr);
        if (slim) buildings.push(slim);
      }
      const next = (json.links || []).find((l) => l.rel === 'next')?.href;
      url = next && next.startsWith(base) ? next : null;
    }
    const payload = JSON.stringify({ buildings });
    if (bagCells.size >= 200) bagCells.delete(bagCells.keys().next().value);
    bagCells.set(key, payload);
    return payload;
  }

  const handler = async (req, res, next) => {
    const rawUrl = req.url || '';

    // 1. Batched Raster Tile Endpoint (DEM & PDOK/Esri Orthophotos in 1 single /api/ call — zero 403s!)
    if (rawUrl.startsWith('/api/tile-batch?')) {
      try {
        const qs = new URL(rawUrl, 'http://localhost').searchParams;
        const kind = qs.get('kind') || 'ortho'; // 'dem' | 'ortho'
        const z = Number(qs.get('z') || 15);
        const pdok = qs.get('pdok') === '1';
        const coords = (qs.get('tiles') || '')
          .split(';')
          .map((s) => s.split(',').map(Number))
          .filter((a) => a.length === 2 && Number.isFinite(a[0]) && Number.isFinite(a[1]))
          .slice(0, 64);

        const n = 2 ** z;
        const outTiles = [];
        const chunkSize = 18;

        for (let i = 0; i < coords.length; i += chunkSize) {
          const slice = coords.slice(i, i + chunkSize);
          const part = await Promise.all(
            slice.map(async ([tx, ty]) => {
              const wx = ((tx % n) + n) % n;
              if (kind === 'dem') {
                try {
                  const u = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${wx}/${ty}.png`;
                  const r = await cleanFetchBuffer(u, 'image/png', 4500);
                  if (!r.ok) return null;
                  return { tx, ty, mime: 'image/png', b64: r.body.toString('base64') };
                } catch {
                  return null;
                }
              } else {
                const best = await fetchBestOrthoBuffer(z, tx, ty, pdok);
                if (!best) return null;
                return { tx, ty, mime: best.mime, b64: best.body.toString('base64') };
              }
            })
          );
          for (const item of part) {
            if (item) outTiles.push(item);
          }
        }

        const payload = Buffer.from(JSON.stringify({ tiles: outTiles }));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.end(payload);
      } catch (err) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ tiles: [], error: err?.message }));
      }
      return;
    }

    // 2. Batched MVT Vector Tile endpoint
    if (rawUrl.startsWith('/api/mvt-batch?')) {
      try {
        const qs = new URL(rawUrl, 'http://localhost').searchParams;
        const z = qs.get('z') || '14';
        const coords = (qs.get('tiles') || '')
          .split(';')
          .map((s) => s.split(',').map(Number))
          .filter((a) => a.length === 2 && Number.isFinite(a[0]) && Number.isFinite(a[1]))
          .slice(0, 22);

        if (!cachedOfmTemplate) {
          const tj = await cleanFetchBuffer('https://tiles.openfreemap.org/planet', 'application/json', 6000);
          if (tj.ok) {
            const parsed = JSON.parse(tj.body.toString('utf8'));
            cachedOfmTemplate = parsed?.tiles?.[0] || null;
          }
        }
        if (!cachedOfmTemplate) {
          res.statusCode = 200;
          res.end(JSON.stringify({ tiles: [] }));
          return;
        }

        const tiles = await Promise.all(
          coords.map(async ([tx, ty]) => {
            const tUrl = cachedOfmTemplate
              .replace('{z}', String(z))
              .replace('{x}', String(tx))
              .replace('{y}', String(ty));
            try {
              const r = await cleanFetchBuffer(tUrl, 'application/x-protobuf', 7000);
              if (!r.ok) return null;
              return { tx, ty, b64: r.body.toString('base64') };
            } catch {
              return null;
            }
          })
        );

        const payload = Buffer.from(JSON.stringify({ tiles: tiles.filter(Boolean) }));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'public, max-age=1800');
        res.end(payload);
      } catch (err) {
        res.statusCode = 200;
        res.end(JSON.stringify({ tiles: [], error: err?.message }));
      }
      return;
    }

    // 3. Batched OSM 0.6 Micro-Corridor endpoint (server-slimmed to strip BAG address/building bloat by ~50x!)
    if (rawUrl.startsWith('/api/osm-batch?')) {
      try {
        const qs = new URL(rawUrl, 'http://localhost').searchParams;
        const boxes = (qs.get('boxes') || '')
          .split(';')
          .filter(Boolean)
          .slice(0, 14);

        const payloads = [];
        const batchSize = 2;
        for (let i = 0; i < boxes.length; i += batchSize) {
          const slice = boxes.slice(i, i + batchSize);
          const chunk = await Promise.all(
            slice.map(async (bboxStr) => {
              if (slimOsmCache.has(bboxStr)) return slimOsmCache.get(bboxStr);
              const ctrl = new AbortController();
              const timer = setTimeout(() => ctrl.abort(), 5000);
              try {
                const upstreamRes = await fetch(`https://api.openstreetmap.org/api/0.6/map.json?bbox=${bboxStr}`, {
                  method: 'GET',
                  signal: ctrl.signal,
                  headers: {
                    'User-Agent': 'GravelPeaks-DigitalTwin/4.0',
                    Accept: 'application/json',
                  },
                });
                if (!upstreamRes.ok) return null;
                const parsed = await upstreamRes.json();
                if (!Array.isArray(parsed?.elements)) return null;
                const slim = {
                  bbox: bboxStr.split(',').map(Number),
                  elements: slimOsmElements(parsed.elements),
                };
                if (slimOsmCache.size >= 400) {
                  slimOsmCache.delete(slimOsmCache.keys().next().value);
                }
                slimOsmCache.set(bboxStr, slim);
                return slim;
              } catch {
                return null;
              } finally {
                clearTimeout(timer);
              }
            })
          );
          for (const item of chunk) {
            if (item) payloads.push(item);
          }
        }

        const out = Buffer.from(JSON.stringify({ payloads }));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'public, max-age=1800');
        res.end(out);
      } catch (err) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ payloads: [], error: err?.message }));
      }
      return;
    }

    // 4. 3DBAG: measured LoD 2.2 building shapes (walls + real roof planes) for one map cell
    if (rawUrl.startsWith('/api/3dbag?')) {
      res.setHeader('Content-Type', 'application/json');
      const bbox = (new URL(rawUrl, 'http://localhost').searchParams.get('bbox') || '').split(',').map(Number);
      const valid =
        bbox.length === 4 &&
        bbox.every(Number.isFinite) &&
        bbox[2] > bbox[0] &&
        bbox[3] > bbox[1] &&
        bbox[2] - bbox[0] <= 400 &&
        bbox[3] - bbox[1] <= 400;
      if (!valid) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'bbox must be minx,miny,maxx,maxy in RD metres, at most 400 m wide' }));
        return;
      }
      try {
        const payload = await fetchBagCell(bbox);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(payload);
      } catch {
        res.statusCode = 200;
        res.end(JSON.stringify({ buildings: [] }));
      }
      return;
    }

    // 5. Individual fallback proxy
    const match = UPSTREAM_ROUTES.find(([prefix]) => rawUrl.startsWith(prefix));
    if (!match) return next();

    const [prefix, targetBase] = match;
    const upstreamUrl = targetBase + rawUrl.slice(prefix.length);

    try {
      const r = await cleanFetchBuffer(upstreamUrl, req.headers['accept'] || '*/*', 6000);
      res.statusCode = r.status;
      res.setHeader('Content-Type', r.contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (r.ok) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
      res.end(r.body);
    } catch (err) {
      if (prefix.includes('weather')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ unavailable: true }));
        return;
      }
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain');
      res.end(`Upstream fetch error: ${err?.message || 'timeout'}`);
    }
  };

  return handler;
}
