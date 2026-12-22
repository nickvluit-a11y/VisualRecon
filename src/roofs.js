// Roof reasoning for building footprints. Works in "plan" metres [x, n] (n = north),
// with footprints ordered counter-clockwise. No rendering code, so it can be unit-tested.

export function signedArea(ring) {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Removes duplicate and nearly collinear points so footprints have real corners only. */
export function cleanRing(ring, tol = 0.12) {
  let r = ring.filter((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.05;
  });
  let changed = true;
  while (changed && r.length > 4) {
    changed = false;
    for (let i = 0; i < r.length; i++) {
      const a = r[(i + r.length - 1) % r.length];
      const b = r[i];
      const c = r[(i + 1) % r.length];
      const l = Math.hypot(c[0] - a[0], c[1] - a[1]);
      if (l < 1e-6) continue;
      const d = Math.abs((c[0] - a[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (c[1] - a[1])) / l;
      if (d < tol) {
        r.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return r;
}

export function isConvex(ring) {
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const c = ring[(i + 2) % ring.length];
    if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) < -0.25) return false;
  }
  return true;
}

/**
 * Finds houses that share a side wall and groups them into terraces.
 * Sets on each house: `rowAxis` (direction along the terrace) and `row` (shared group id).
 */
export function findTerraces(houses) {
  const CELL = 6;
  const edges = [];
  const grid = new Map();
  houses.forEach((h, hi) => {
    h.row = hi;
    h.rowAxis = null;
    h.partyEdges = new Set();
    if (h.area < 22 || h.area > 330 || h.ring.length > 14) return;
    h.ring.forEach((a, i) => {
      const b = h.ring[(i + 1) % h.ring.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 3.2) return;
      const e = { hi, i, a, b, len, dx: (b[0] - a[0]) / len, dy: (b[1] - a[1]) / len };
      const id = edges.push(e) - 1;
      const steps = Math.ceil(len / CELL);
      const seen = new Set();
      for (let s = 0; s <= steps; s++) {
        const k = `${Math.floor((a[0] + e.dx * len * (s / steps)) / CELL)}:${Math.floor((a[1] + e.dy * len * (s / steps)) / CELL)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(id);
      }
      e.cells = seen;
    });
  });

  const parent = houses.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const votes = houses.map(() => []);

  edges.forEach((e, id) => {
    const near = new Set();
    for (const k of e.cells) {
      const [gx, gy] = k.split(':').map(Number);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) for (const o of grid.get(`${gx + dx}:${gy + dy}`) || []) if (o > id) near.add(o);
    }
    for (const o of near) {
      const f = edges[o];
      if (f.hi === e.hi) continue;
      if (e.dx * f.dx + e.dy * f.dy > -0.985) continue; // shared walls run in opposite directions
      const off = Math.abs((f.a[0] - e.a[0]) * -e.dy + (f.a[1] - e.a[1]) * e.dx);
      if (off > 0.75) continue;
      const t0 = (f.b[0] - e.a[0]) * e.dx + (f.b[1] - e.a[1]) * e.dy;
      const t1 = (f.a[0] - e.a[0]) * e.dx + (f.a[1] - e.a[1]) * e.dy;
      const overlap = Math.min(e.len, t1) - Math.max(0, t0);
      if (overlap < 0.45 * Math.min(e.len, f.len) || overlap < 2.5) continue;
      const A = houses[e.hi];
      const B = houses[f.hi];
      votes[e.hi].push([e.dx, e.dy, overlap]);
      votes[f.hi].push([e.dx, e.dy, overlap]);
      A.partyEdges.add(e.i);
      B.partyEdges.add(f.i);
      const ratio = A.area / B.area;
      if (ratio > 0.62 && ratio < 1.6) parent[find(e.hi)] = find(f.hi);
    }
  });

  houses.forEach((h, i) => {
    h.row = find(i);
    if (!votes[i].length) return;
    const best = votes[i].reduce((m, v) => (v[2] > m[2] ? v : m));
    h.rowAxis = [-best[1], best[0]]; // perpendicular to the shared wall
  });
}

function clusterValues(values, tol) {
  const s = [...values].sort((a, b) => a - b);
  const out = [];
  let run = [s[0]];
  for (let i = 1; i < s.length; i++) {
    if (s[i] - run[run.length - 1] < tol) run.push(s[i]);
    else {
      out.push(run.reduce((a, b) => a + b, 0) / run.length);
      run = [s[i]];
    }
  }
  out.push(run.reduce((a, b) => a + b, 0) / run.length);
  return out;
}

/**
 * Splits a right-angled footprint (L, T, U shapes…) into wings.
 * Returns { ux, uy, rects: [{ u0, u1, v0, v1, joins }] } or null when the shape isn't right-angled.
 * `joins` names the side where a wing meets the main volume.
 */
export function splitIntoWings(ring, axis = null) {
  let ux;
  let uy;
  if (axis) [ux, uy] = axis;
  else {
    let best = 0;
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (l > best) {
        best = l;
        ux = (b[0] - a[0]) / l;
        uy = (b[1] - a[1]) / l;
      }
    });
  }
  const uv = ring.map(([x, y]) => [x * ux + y * uy, -x * uy + y * ux]);
  let skew = 0;
  let total = 0;
  uv.forEach((a, i) => {
    const b = uv[(i + 1) % uv.length];
    const du = Math.abs(b[0] - a[0]);
    const dv = Math.abs(b[1] - a[1]);
    const l = Math.hypot(du, dv);
    total += l;
    if (l > 1 && Math.min(du, dv) > 0.16 * l) skew += l;
  });
  if (skew > total * 0.08) return null;

  const us = clusterValues(uv.map((p) => p[0]), 0.9);
  const vs = clusterValues(uv.map((p) => p[1]), 0.9);
  const nu = us.length - 1;
  const nv = vs.length - 1;
  if (nu < 1 || nv < 1 || nu * nv > 144) return null;
  const open = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) open.push(pointInRing((us[i] + us[i + 1]) / 2, (vs[j] + vs[j + 1]) / 2, uv));

  const rects = [];
  while (rects.length < 5) {
    let best = null;
    for (let j0 = 0; j0 < nv; j0++) for (let i0 = 0; i0 < nu; i0++) {
      let maxI = nu;
      for (let j1 = j0; j1 < nv; j1++) {
        let i1 = i0;
        while (i1 < maxI && open[j1 * nu + i1]) i1++;
        maxI = i1;
        if (maxI === i0) break;
        const area = (us[maxI] - us[i0]) * (vs[j1 + 1] - vs[j0]);
        if (!best || area > best.area) best = { area, i0, i1: maxI, j0, j1: j1 + 1 };
      }
    }
    if (!best || best.area < 6) break;
    for (let j = best.j0; j < best.j1; j++) for (let i = best.i0; i < best.i1; i++) open[j * nu + i] = false;
    const r = { u0: us[best.i0], u1: us[best.i1], v0: vs[best.j0], v1: vs[best.j1], joins: null };
    if (Math.min(r.u1 - r.u0, r.v1 - r.v0) < 2) {
      if (!rects.length) return null;
      continue;
    }
    const near = (a, b) => Math.abs(a - b) < 0.05;
    for (const m of rects) {
      const overU = Math.min(r.u1, m.u1) - Math.max(r.u0, m.u0) > 1;
      const overV = Math.min(r.v1, m.v1) - Math.max(r.v0, m.v0) > 1;
      if (overV && near(r.u0, m.u1)) r.joins = { side: 'u0', main: m };
      else if (overV && near(r.u1, m.u0)) r.joins = { side: 'u1', main: m };
      else if (overU && near(r.v0, m.v1)) r.joins = { side: 'v0', main: m };
      else if (overU && near(r.v1, m.v0)) r.joins = { side: 'v1', main: m };
      if (r.joins) break;
    }
    rects.push(r);
  }
  return rects.length ? { ux, uy, rects } : null;
}

const DEG = Math.PI / 180;

/**
 * Plans the roof: returns { eaveM, quads: [{ corners: [A,B,C,D], ends: [end at D-A, end at B-C], riseM }], pyramid, flat }.
 * The ridge of every quad runs parallel to A-B.
 */
export function planRoof(h, heightM) {
  const { ring, area } = h;
  const type = h.type || '';
  const shape = h.roofShape || '';
  const flat = { eaveM: heightM, quads: [], pyramid: 0, flat: true };
  const boxy = /apartments|industrial|warehouse|retail|office|commercial|garage|shed|school|hospital|supermarket|parking|roof|carport|greenhouse/.test(type);
  if (shape === 'flat' || h.isPart) return flat;
  if (type === 'tower' || shape === 'pyramidal' || shape === 'dome') {
    if (!isConvex(ring)) return flat;
    const rise = Math.sqrt(area) * (type === 'tower' ? 1.5 : 0.5);
    return { eaveM: Math.max(2.4, heightM - (h.heightKnown ? rise * 0.75 : 0)), quads: [], pyramid: rise, flat: false };
  }
  const church = /church|cathedral|chapel/.test(type);
  if (!shape && !church && (boxy || area < 20 || area > 460 || heightM > 14.5 || heightM < 3.1)) return flat;

  const pitch = Math.tan((church ? 54 : shape === 'hipped' ? 38 : 41) * DEG);
  const riseFor = (width) => Math.min(church ? 14 : 4.6, (width / 2) * pitch);
  const wings = splitIntoWings(ring, h.rowAxis);
  const quads = [];

  if (wings) {
    const { ux, uy, rects } = wings;
    const P = (u, v) => [u * ux - v * uy, u * uy + v * ux];
    const main = rects[0];
    rects.forEach((r, i) => {
      let { u0, u1, v0, v1 } = r;
      const du = u1 - u0;
      const dv = v1 - v0;
      let alongU = du >= dv;
      let e0 = 'gable';
      let e1 = 'gable';
      if (i === 0) {
        if (h.rowAxis) {
          alongU = true; // terraces: one continuous ridge along the street
          e0 = e1 = 'party';
        } else if (!church && !h.roofShape && (h.seed < 0.4 || du / dv < 1.12) && dv / du < 1.12 && area > 60) e0 = e1 = 'hip';
        if (shape === 'hipped') e0 = e1 = 'hip';
        if (shape === 'gabled') e0 = e1 = 'gable';
      } else if (r.joins) {
        const { side, main: m } = r.joins;
        alongU = side[0] === 'u';
        const half = (alongU ? dv : du) / 2;
        const reach = Math.min(half, (alongU ? m.u1 - m.u0 : m.v1 - m.v0) / 2);
        if (side === 'u0') u0 -= reach;
        if (side === 'u1') u1 += reach;
        if (side === 'v0') v0 -= reach;
        if (side === 'v1') v1 += reach;
        if (side.endsWith('0')) e0 = 'inner';
        else e1 = 'inner';
      }
      const width = alongU ? v1 - v0 : u1 - u0;
      if (width > 17 && !church) return;
      const corners = alongU ? [P(u0, v0), P(u1, v0), P(u1, v1), P(u0, v1)] : [P(u1, v0), P(u1, v1), P(u0, v1), P(u0, v0)];
      const mainWidth = Math.min(main.u1 - main.u0, main.v1 - main.v0);
      quads.push({ corners, ends: [e0, e1], riseM: riseFor(i ? Math.min(width, mainWidth * 1.05) : width) });
    });
  } else if (ring.length === 4 && isConvex(ring)) {
    // Slightly irregular old houses: ridge between the midpoints of two opposite sides
    const len = (i) => Math.hypot(ring[(i + 1) % 4][0] - ring[i][0], ring[(i + 1) % 4][1] - ring[i][1]);
    let k = len(0) + len(2) >= len(1) + len(3) ? 0 : 1;
    if (h.rowAxis) {
      const e = [(ring[1][0] - ring[0][0]) / len(0), (ring[1][1] - ring[0][1]) / len(0)];
      k = Math.abs(e[0] * h.rowAxis[0] + e[1] * h.rowAxis[1]) > 0.7 ? 0 : 1;
    }
    const corners = [0, 1, 2, 3].map((i) => ring[(i + k) % 4]);
    quads.push({ corners, ends: h.rowAxis ? ['party', 'party'] : ['gable', 'gable'], riseM: riseFor(Math.min(len(k + 1), len((k + 3) % 4))) });
  } else if (ring.length >= 5 && ring.length <= 16 && isConvex(ring)) {
    const rise = Math.min(4.2, Math.sqrt(area) * 0.42);
    return { eaveM: Math.max(2.6, heightM - (h.heightKnown ? rise * 0.6 : 0)), quads: [], pyramid: rise, flat: false };
  }
  if (!quads.length) return flat;
  const rise = Math.max(...quads.map((q) => q.riseM));
  return { eaveM: Math.max(2.6, h.heightKnown ? heightM - rise * 0.6 : heightM), quads, pyramid: 0, flat: false };
}

/** Sensible eave height when nobody recorded one. */
export function guessEaveHeight(area, type, seed) {
  if (/shed|garage|carport/.test(type) || area < 26) return 2.5 + seed * 0.4;
  if (/farm|barn/.test(type)) return 3.2;
  if (/church|cathedral/.test(type)) return 11;
  if (/apartments/.test(type)) return 12.4;
  if (/industrial|warehouse|retail|supermarket/.test(type)) return 6.5 + seed * 2;
  if (area < 330) return 5.5 + seed * 0.7;
  return 7.5 + seed * 3;
}
