// Replaces outgoing geodata requests with the synthetic town, so the app runs without internet:
//   npm run dev:offline      (add MOCK_NO_BAG=1 to test without 3DBAG)
import zlib from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { PbfWriter } from 'pbf';
import { wgs84ToRd } from '../../src/rd.js';
import * as T from './town.mjs';

const EXT = 4096;
const R2D = 180 / Math.PI;
const tx = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const ty = (lat, z) => { const r = lat / R2D; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z; };
const tLL = (x, y, z) => { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return [R2D * Math.atan(Math.sinh(n)), (x / 2 ** z) * 360 - 180]; };
const centroid = (r) => [r.reduce((a, p) => a + p[0], 0) / r.length, r.reduce((a, p) => a + p[1], 0) / r.length];

function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const chunk = (t, d) => {
    const b = Buffer.concat([Buffer.from(t), d]);
    const o = Buffer.alloc(d.length + 12);
    o.writeUInt32BE(d.length, 0); b.copy(o, 4); o.writeUInt32BE(zlib.crc32(b), d.length + 8);
    return o;
  };
  const hd = Buffer.alloc(13);
  hd.writeUInt32BE(w, 0); hd.writeUInt32BE(h, 4); hd[8] = 8; hd[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', hd), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

const groundM = (x, y) => 3 + 0.5 * Math.sin(x / 170) * Math.cos(y / 210) + (x > 550 ? Math.min(9, (x - 550) * 0.02) : 0);

function demTile(z, x, y) {
  const b = Buffer.alloc(256 * 256 * 3);
  for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
    const [la, lo] = tLL(x + i / 256, y + j / 256, z);
    const v = groundM(...T.toXY(la, lo)) + 32768;
    const o = (j * 256 + i) * 3;
    b[o] = v >> 8; b[o + 1] = v & 255; b[o + 2] = (v % 1) * 256;
  }
  return png(256, 256, b);
}

function orthoTile(z, x, y) {
  const b = Buffer.alloc(256 * 256 * 3);
  const px = ([mx, my]) => { const [la, lo] = T.toLL([mx, my]); return [(tx(lo, z) - x) * 256, (ty(la, z) - y) * 256]; };
  for (let i = 0; i < 65536; i++) {
    const n = Math.random() * 14;
    b[i * 3] = 98 + n; b[i * 3 + 1] = 118 + n; b[i * 3 + 2] = 70 + n;
  }
  const fill = (ring, c, noise = 8) => {
    const p = ring.map(px);
    const y0 = Math.max(0, Math.floor(Math.min(...p.map((q) => q[1])))), y1 = Math.min(255, Math.ceil(Math.max(...p.map((q) => q[1]))));
    for (let j = y0; j <= y1; j++) {
      const xs = [];
      for (let i = 0, k = p.length - 1; i < p.length; k = i++) if (p[i][1] <= j + 0.5 !== p[k][1] <= j + 0.5) xs.push(p[i][0] + ((j + 0.5 - p[i][1]) / (p[k][1] - p[i][1])) * (p[k][0] - p[i][0]));
      xs.sort((a, q) => a - q);
      for (let k = 0; k + 1 < xs.length; k += 2) for (let i = Math.max(0, Math.round(xs[k])); i < Math.min(256, Math.round(xs[k + 1])); i++) {
        const o = (j * 256 + i) * 3, n = (Math.random() - 0.5) * noise;
        b[o] = c[0] + n; b[o + 1] = c[1] + n; b[o + 2] = c[2] + n;
      }
    }
  };
  const line = (pts, w, c) => pts.slice(1).forEach((q, i) => {
    const a = pts[i], l = Math.hypot(q[0] - a[0], q[1] - a[1]), nx = (-(q[1] - a[1]) / l) * w * 0.5, ny = ((q[0] - a[0]) / l) * w * 0.5;
    fill([[a[0] + nx, a[1] + ny], [q[0] + nx, q[1] + ny], [q[0] - nx, q[1] - ny], [a[0] - nx, a[1] - ny]], c);
  });
  T.woods.forEach((w) => fill(w.ring, [44, 60, 36], 24));
  T.water.forEach((w) => fill(w.ring, [40, 52, 58], 4));
  T.waterways.forEach((w) => line(w.pts, 3, [44, 56, 58]));
  T.roads.forEach((r) => line(r.pts, r.cls === 'minor' ? 11 : 4, r.surface === 'unpaved' ? [172, 156, 128] : [132, 122, 118]));
  T.buildings.forEach((q) => fill(q.ring, q.year > 1960 ? [96, 96, 100] : [140, 78, 58]));
  T.trees.forEach(({ p, h }) => { const r = h * 0.28; fill([[p[0] - r, p[1]], [p[0], p[1] - r], [p[0] + r, p[1]], [p[0], p[1] + r]], [46, 66, 38], 18); });
  return png(256, 256, b);
}

function mvtTile(z, X, Y) {
  const pt = ([mx, my]) => { const [la, lo] = T.toLL([mx, my]); return [Math.round((tx(lo, z) - X) * EXT), Math.round((ty(la, z) - Y) * EXT)]; };
  const mine = (c) => { const q = pt(c); return q[0] >= 0 && q[0] < EXT && q[1] >= 0 && q[1] < EXT; };
  const layers = {};
  const add = (l, type, pts, props) => (layers[l] ||= []).push({ type, pts: pts.map(pt), props });
  for (const b of T.buildings) if (mine(centroid(b.ring))) add('building', 3, b.ring, { render_height: b.osm.building === 'terrace' || b.osm.building === 'detached' ? 5 : Math.round(b.h), render_min_height: 0 });
  for (const r of T.roads) if (mine(centroid(r.pts))) add('transportation', 2, r.pts, { class: r.cls, subclass: r.sub || '', ...(r.brunnel ? { brunnel: r.brunnel } : {}), ...(r.surface ? { surface: r.surface } : {}) });
  for (const w of T.water) if (mine(centroid(w.ring))) add('water', 3, w.ring, { class: w.cls });
  for (const w of T.waterways) if (mine(centroid(w.pts))) add('waterway', 2, w.pts, { class: w.cls });
  for (const w of T.woods) if (mine(centroid(w.ring))) add('landcover', 3, w.ring, { class: 'wood', subclass: 'wood' });
  for (const w of T.parks) if (mine(centroid(w.ring))) add('landuse', 3, w.ring, { class: 'park' });
  for (const w of T.residential) if (mine(centroid(w.ring))) add('landuse', 3, w.ring, { class: 'residential' });
  for (const p of T.pois) if (mine(p.p)) add('poi', 1, [p.p], { name: p.name, class: p.cls, subclass: p.sub, rank: p.rank });
  const pbf = new PbfWriter();
  for (const [name, feats] of Object.entries(layers)) {
    const keys = [], vals = [];
    pbf.writeMessage(3, (_, w) => {
      w.writeVarintField(15, 2);
      w.writeStringField(1, name);
      for (const f of feats) {
        const tags = [];
        for (const [k, v] of Object.entries(f.props)) {
          let ki = keys.indexOf(k); if (ki < 0) ki = keys.push(k) - 1;
          let vi = vals.indexOf(v); if (vi < 0) vi = vals.push(v) - 1;
          tags.push(ki, vi);
        }
        let ring = f.pts;
        if (f.type === 3) {
          let a = 0;
          ring.forEach((p, i) => { const q = ring[(i + 1) % ring.length]; a += p[0] * q[1] - q[0] * p[1]; });
          if (a < 0) ring = [...ring].reverse();
        }
        const zz = (v) => (v << 1) ^ (v >> 31), g = [];
        let cx = 0, cy = 0;
        ring.forEach((p, i) => { if (i === 0) g.push(9); if (i === 1) g.push(((ring.length - 1) << 3) | 2); g.push(zz(p[0] - cx), zz(p[1] - cy)); [cx, cy] = p; });
        if (f.type === 3) g.push(15);
        w.writeMessage(2, (__, q) => { q.writePackedVarint(2, tags); q.writeVarintField(3, f.type); q.writePackedVarint(4, g); }, null);
      }
      keys.forEach((k) => w.writeStringField(3, k));
      vals.forEach((v) => w.writeMessage(4, (__, q) => (typeof v === 'string' ? q.writeStringField(1, v) : q.writeVarintField(5, v)), null));
      w.writeVarintField(5, EXT);
    }, null);
  }
  return Buffer.from(pbf.finish());
}

function osmBox(bbox) {
  const [w, s, e, n] = bbox.split(',').map(Number);
  const els = [];
  const has = ([la, lo]) => la >= s && la <= n && lo >= w && lo <= e;
  let id = 1;
  const way = (pts, tags, closed, wid) => {
    const ll = pts.map(T.toLL);
    if (!ll.some(has)) {
      // Long straight roads may cross the box without a vertex inside it
      const crosses = pts.slice(1).some((q, i) => Array.from({ length: 40 }, (_, k) => k / 39).some((t) => has(T.toLL([pts[i][0] + (q[0] - pts[i][0]) * t, pts[i][1] + (q[1] - pts[i][1]) * t]))));
      if (!crosses) return;
    }
    const ids = ll.map(([lat, lon], i) => { const nid = wid * 100 + i; els.push({ type: 'node', id: nid, lat, lon }); return nid; });
    if (closed) ids.push(ids[0]);
    els.push({ type: 'way', id: wid, nodes: ids, tags });
  };
  T.roads.forEach((r, i) => way(r.pts, { ...r.osm, ...(r.name ? { name: r.name } : {}) }, false, 1000 + i));
  T.buildings.forEach((b, i) => way(b.ring, b.osm, true, 5000 + i));
  for (const t of T.trees) { const [lat, lon] = T.toLL(t.p); id++; if (has([lat, lon])) els.push({ type: 'node', id: 9e6 + Math.round(t.p[0] * 10) * 1e4 + Math.round(t.p[1] * 10), lat, lon, tags: { natural: 'tree', genus: t.species, height: t.h.toFixed(1), ...(t.pollard ? { 'tree:shape': 'pollarded' } : {}) } }); }
  for (const l of T.lamps) { const [lat, lon] = T.toLL(l); if (has([lat, lon])) els.push({ type: 'node', id: 8e8 + Math.round(l[0]), lat, lon, tags: { highway: 'street_lamp' } }); }
  return { elements: els };
}

// 3DBAG-shaped features: LoD 2.2 solids with semantic surfaces, quantised RD coordinates.
const bag = T.buildings.map((b, i) => {
  const [cx, cy] = centroid(b.ring);
  const base = groundM(cx, cy);
  const v = [], idx = (x, y, z) => { const [la, lo] = T.toLL([x, y]); const [rx, ry] = wgs84ToRd(la, lo); return v.push([rx, ry, z]) - 1; };
  const surf = [], sem = [];
  let r = [...b.ring];
  let a = 0; r.forEach((p, k) => { const q = r[(k + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; });
  if (a < 0) r.reverse();
  surf.push([[...r].reverse().map((p) => idx(p[0], p[1], base))]); sem.push(0);
  if (b.ridge && r.length === 4) {
    const e = base + b.eave, t = base + b.h;
    let k = b.ridge === 'along' ? (b.ring[0][0] === r[0][0] && b.ring[0][1] === r[0][1] ? 0 : 1) : 1;
    // Ridge parallel to edge k -> k+1
    const P = (j) => r[(k + j) % 4], mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    const [A, B, C, D] = [P(0), P(1), P(2), P(3)], m1 = mid(B, C), m0 = mid(D, A);
    const f = (...ps) => [ps.map(([p, z]) => idx(p[0], p[1], z))];
    surf.push(f([A, base], [B, base], [B, e], [A, e]), f([B, base], [C, base], [C, e], [m1, t], [B, e]), f([C, base], [D, base], [D, e], [C, e]), f([D, base], [A, base], [A, e], [m0, t], [D, e]));
    sem.push(1, 1, 1, 1);
    surf.push(f([A, e], [B, e], [m1, t], [m0, t]), f([C, e], [D, e], [m0, t], [m1, t]));
    sem.push(2, 2);
  } else {
    const t = base + b.h;
    r.forEach((p, k) => { const q = r[(k + 1) % r.length]; surf.push([[idx(...p, base), idx(...q, base), idx(...q, t), idx(...p, t)]]); sem.push(1); });
    surf.push([r.map((p) => idx(p[0], p[1], t))]); sem.push(2);
  }
  const id = `NL.IMBAG.Pand.${String(344100000000000 + i).padStart(16, '0')}`;
  return { id, base, v, surf, sem, year: b.year, h: b.h, cx: v[0][0], cy: v[0][1] };
});

function bagItems(url) {
  const q = new URL(url).searchParams;
  const [x0, y0, x1, y1] = q.get('bbox').split(',').map(Number);
  const limit = Number(q.get('limit') || 10), offset = Number(q.get('offset') || 1);
  const all = bag.filter((b) => b.cx >= x0 && b.cx <= x1 && b.cy >= y0 && b.cy <= y1);
  const page = all.slice(offset - 1, offset - 1 + limit);
  const tr = [x0, y0, 0];
  const links = [{ href: url, rel: 'self' }];
  if (offset - 1 + limit < all.length) { q.set('offset', offset + limit); q.set('limit', limit); links.push({ href: `https://api.3dbag.nl/collections/pand/items?${q}`, rel: 'next' }); }
  return {
    type: 'FeatureCollection', numberMatched: all.length, numberReturned: page.length, links,
    metadata: { type: 'CityJSON', version: '2.0', transform: { scale: [0.001, 0.001, 0.001], translate: tr }, CityObjects: {}, vertices: [] },
    features: page.map((b) => ({
      type: 'CityJSONFeature', id: b.id,
      vertices: b.v.map((p) => p.map((c, k) => Math.round((c - tr[k]) * 1000))),
      CityObjects: {
        [b.id]: { type: 'Building', children: [`${b.id}-0`], attributes: { identificatie: b.id, b3_h_maaiveld: b.base, b3_h_dak_max: b.base + b.h, oorspronkelijkbouwjaar: b.year }, geometry: [] },
        [`${b.id}-0`]: { type: 'BuildingPart', parents: [b.id], geometry: [{ type: 'Solid', lod: '2.2', boundaries: [b.surf], semantics: { surfaces: [{ type: 'GroundSurface' }, { type: 'WallSurface', on_footprint_edge: true }, { type: 'RoofSurface' }], values: [b.sem] } }] },
      },
    })),
  };
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url || input);
  let m;
  const res = (body, type = 'application/json') => new Response(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), { headers: { 'content-type': type } });
  if ((m = url.match(/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/))) return res(demTile(+m[1], +m[2], +m[3]), 'image/png');
  if ((m = url.match(/luchtfotorgb.*3857\/(\d+)\/(\d+)\/(\d+)\.jpeg/))) return res(orthoTile(+m[1], +m[2], +m[3]), 'image/png');
  if (url === 'https://tiles.openfreemap.org/planet') return res({ tiles: ['https://tiles.openfreemap.org/planet/mock/{z}/{x}/{y}.pbf'] });
  if ((m = url.match(/planet\/mock\/(\d+)\/(\d+)\/(\d+)\.pbf/))) return res(mvtTile(+m[1], +m[2], +m[3]), 'application/x-protobuf');
  if ((m = url.match(/api\/0\.6\/map\.json\?bbox=(.+)$/))) return res(osmBox(decodeURIComponent(m[1])));
  if (url.startsWith('https://api.3dbag.nl/')) return process.env.MOCK_NO_BAG ? new Response('', { status: 503 }) : res(bagItems(url));
  if (url.includes('open-meteo.com')) {
    const now = Date.now(), t0 = Math.floor(now / 864e5) * 864e5 - 3 * 864e5;
    return res({ hourly: { time: Array.from({ length: 96 }, (_, i) => new Date(t0 + i * 36e5).toISOString().slice(0, 16)), precipitation: Array.from({ length: 96 }, (_, i) => (i % 24 === 3 ? 1.2 : 0)) }, current: { time: new Date(now).toISOString().slice(0, 16), temperature_2m: 14, wind_speed_10m: 18, wind_direction_10m: 240 } });
  }
  return realFetch(input, init);
};

if (process.argv[2] === '--write-gpx') {
  const pts = T.ROUTE.map(T.toLL).map(([a, o]) => `<trkpt lat="${a.toFixed(6)}" lon="${o.toFixed(6)}"/>`).join('');
  writeFileSync(new URL('./town.gpx', import.meta.url), `<?xml version="1.0"?><gpx version="1.1"><trk><name>Test town</name><trkseg>${pts}</trkseg></trk></gpx>\n`);
}
