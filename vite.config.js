import { defineConfig } from 'vite';

const UPSTREAM_ROUTES = [
  ['/proxy/terrarium/', 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/'],
  ['/proxy/pdok-ortho/', 'https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/'],
  ['/proxy/imagery/', 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/'],
  ['/proxy/ofm/', 'https://tiles.openfreemap.org/'],
  ['/proxy/osm/', 'https://api.openstreetmap.org/api/0.6/'],
  ['/proxy/weather/', 'https://api.open-meteo.com/v1/'],
  ['/api/weather/', 'https://api.open-meteo.com/v1/'],
];

function cleanGeoProxyPlugin() {
  const memCache = new Map();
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
        const r = await cleanFetchBuffer(pdokUrl, 'image/jpeg', 6000);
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
        const r = await cleanFetchBuffer(esriUrl, 'image/jpeg', 6500);
        if (r.ok && r.body.length > 2500) {
          return { mime: r.contentType || 'image/jpeg', body: r.body };
        }
      } catch {
        /* ignore */
      }
    }
    return null;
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
        const chunkSize = 12;

        for (let i = 0; i < coords.length; i += chunkSize) {
          const slice = coords.slice(i, i + chunkSize);
          const part = await Promise.all(
            slice.map(async ([tx, ty]) => {
              const wx = ((tx % n) + n) % n;
              if (kind === 'dem') {
                try {
                  const u = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${wx}/${ty}.png`;
                  const r = await cleanFetchBuffer(u, 'image/png', 6500);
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

    // 3. Batched OSM 0.6 Micro-Corridor endpoint
    if (rawUrl.startsWith('/api/osm-batch?')) {
      try {
        const qs = new URL(rawUrl, 'http://localhost').searchParams;
        const boxes = (qs.get('boxes') || '')
          .split(';')
          .filter(Boolean)
          .slice(0, 14);

        const payloads = [];
        const batchSize = 5;
        for (let i = 0; i < boxes.length; i += batchSize) {
          const slice = boxes.slice(i, i + batchSize);
          const chunk = await Promise.all(
            slice.map(async (bboxStr) => {
              try {
                const r = await cleanFetchBuffer(
                  `https://api.openstreetmap.org/api/0.6/map.json?bbox=${bboxStr}`,
                  'application/json',
                  5500
                );
                if (!r.ok) return null;
                const parsed = JSON.parse(r.body.toString('utf8'));
                return parsed?.elements ? { bbox: bboxStr.split(',').map(Number), elements: parsed.elements } : null;
              } catch {
                return null;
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
        res.end(out);
      } catch (err) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ payloads: [], error: err?.message }));
      }
      return;
    }

    // 4. Individual fallback proxy
    const match = UPSTREAM_ROUTES.find(([prefix]) => rawUrl.startsWith(prefix));
    if (!match) return next();

    const [prefix, targetBase] = match;
    const upstreamUrl = targetBase + rawUrl.slice(prefix.length);

    try {
      const r = await cleanFetchBuffer(upstreamUrl, req.headers['accept'] || '*/*', 8000);
      res.statusCode = r.status;
      res.setHeader('Content-Type', r.contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (r.ok) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
      res.end(r.body);
    } catch (err) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain');
      res.end(`Upstream fetch error: ${err?.message || 'timeout'}`);
    }
  };

  return {
    name: 'clean-geo-proxy',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

export default defineConfig({
  plugins: [cleanGeoProxyPlugin()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    allowedHosts: true,
  },
});
