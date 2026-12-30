import assert from 'node:assert/strict';
import test from 'node:test';
import { rdToWgs84, wgs84ToRd } from '../src/rd.js';
import { climbMeters, extractOsmDetailFromPayloads } from '../src/recon.js';
import { findTerraces, planRoof, signedArea, splitIntoWings } from '../src/roofs.js';
import { Occupancy } from '../src/occupancy.js';
import { slimBagFeature, slimOsmElements } from '../server/geo-proxy.js';
import { computeGpxGuidance, isRouteInsidePack, resolveRiderStep, StreetIndex } from '../src/citypack.js';

const rect = (x, y, w, d) => [[x, y], [x + w, y], [x + w, y + d], [x, y + d]];
const house = (ring, extra = {}) => ({ ring, area: signedArea(ring), seed: 0.5, ...extra });

test('RD conversion matches the Westertoren reference point and round-trips', () => {
  const [x, y] = wgs84ToRd(52.37453253, 4.88352559);
  assert.ok(Math.hypot(x - 120700.723, y - 487525.502) < 0.3);
  const [lat, lon] = rdToWgs84(136000, 456000);
  const [bx, by] = wgs84ToRd(lat, lon);
  assert.ok(Math.hypot(bx - 136000, by - 456000) < 0.3);
});

test('terraced houses get one ridge along the street, not a sawtooth', () => {
  const row = [0, 1, 2, 3].map((i) => house(rect(i * 5.6, 0, 5.6, 9)));
  findTerraces(row);
  assert.equal(new Set(row.map((h) => h.row)).size, 1);
  for (const h of row) {
    const roof = planRoof(h, 5.8);
    const [A, B] = roof.quads[0].corners;
    assert.ok(Math.abs(B[1] - A[1]) < 0.01, 'ridge runs along x, the street direction');
    assert.deepEqual(roof.quads[0].ends, ['party', 'party']);
  }
});

test('a detached house is not treated as a terrace', () => {
  const list = [house(rect(0, 0, 8, 10)), house(rect(14, 0, 8, 10))];
  findTerraces(list);
  assert.equal(list[0].rowAxis, null);
});

test('L-shaped houses get two pitched wings instead of a flat roof', () => {
  const ring = [[0, 0], [14, 0], [14, 8], [8, 8], [8, 15], [0, 15]];
  assert.equal(splitIntoWings(ring).rects.length, 2);
  const roof = planRoof(house(ring, { rowAxis: null }), 6);
  assert.equal(roof.flat, false);
  assert.equal(roof.quads.length, 2);
});

test('large blocks stay flat', () => {
  assert.equal(planRoof(house(rect(0, 0, 60, 14), { type: 'apartments' }), 18).flat, true);
});

test('climb counts long gentle climbs and ignores noise', () => {
  const gentle = Array.from({ length: 1001 }, (_, i) => ({ ele: i * 0.1 }));
  assert.ok(Math.abs(climbMeters(gentle) - 100) <= 1);
  const noise = Array.from({ length: 500 }, (_, i) => ({ ele: 5 + (i % 2) }));
  assert.equal(climbMeters(noise), 0);
});

test('occupancy finds long roads anywhere along their length', () => {
  const occ = new Occupancy();
  occ.addSegment('road', 0, 0, 1000, 0, 3);
  assert.ok(occ.nearSegment('road', 500, 4, 2));
  assert.ok(!occ.nearSegment('road', 500, 20, 2));
});

test('3DBAG features keep LoD 2.2 walls and roofs only', () => {
  const surf = (type) => ({ type });
  const f = {
    id: 'x',
    vertices: [[0, 0, 0], [1000, 0, 0], [1000, 1000, 0]],
    CityObjects: {
      a: { type: 'Building', attributes: { b3_h_maaiveld: 1.5, oorspronkelijkbouwjaar: 1930 }, geometry: [] },
      b: {
        type: 'BuildingPart',
        geometry: [
          { type: 'Solid', lod: '1.2', boundaries: [[[[0, 1, 2]]]], semantics: { surfaces: [surf('RoofSurface')], values: [[0]] } },
          { type: 'Solid', lod: '2.2', boundaries: [[[[0, 1, 2]], [[0, 1, 2]], [[0, 1, 2]]]], semantics: { surfaces: [surf('GroundSurface'), surf('WallSurface'), surf('RoofSurface')], values: [[0, 1, 2]] } },
        ],
      },
    },
  };
  const s = slimBagFeature(f, { scale: [0.001, 0.001, 0.001], translate: [100, 200, 0] });
  assert.deepEqual(s.s.map((q) => q[0]), ['w', 'r']);
  assert.deepEqual(s.v[1], [101, 200, 0]);
  assert.equal(s.year, 1930);
});

test('free-roam rider slides smoothly along building walls and stays out of canal water', () => {
  const wallGrid = new Map();
  wallGrid.set('0:0', [{ ax: -10, az: 2, bx: 10, bz: 2, owner: { dead: false } }]);
  const step = resolveRiderStep({ x: 0, z: 1.0, nx: 1.5, nz: 1.8, radius: 0.6, wallGrid });
  assert.ok(Math.abs(step.x - 1.5) < 0.01, 'slides freely along x parallel to wall');
  assert.ok(step.z <= 1.41, 'kept radius distance away from wall at z=2');

  const occ = new Occupancy();
  occ.addPolygon('water', [[-20, 5], [20, 5], [20, 25], [-20, 25]]);
  const canalStep = resolveRiderStep({ x: 0, z: 4.0, nx: 2.0, nz: 6.0, occ });
  assert.ok(!occ.inPolygon('water', canalStep.x, canalStep.z, 0.5));
});

test('StreetIndex and computeGpxGuidance identify street names, brick surfaces, and upcoming turns', () => {
  const idx = new StreetIndex(
    [{ coords: [[0, 0], [0, 60]], name: 'Oudegracht', isBrick: true, hasBikeLane: false }],
    ([x, z]) => [x, z]
  );
  const hit = idx.lookup(2.5, 30);
  assert.equal(hit.name, 'Oudegracht');
  assert.equal(hit.isBrick, true);

  // Incremental streaming road update via addRoads
  idx.addRoads([{ coords: [[50, 0], [50, 60]], name: 'Prinsengracht', isBrick: true, hasBikeLane: true }], ([x, z]) => [x, z]);
  assert.equal(idx.lookup(51, 25).name, 'Prinsengracht');
  assert.equal(idx.lookup(51, 25).isCycleway, true);

  // Straight south (+z) for 40m, then sharp turn east (+x = Left turn when facing +z!)
  const routeWorld = [
    [0, 0], [0, 10], [0, 20], [0, 30], [0, 40],
    [10, 40], [20, 40], [30, 40],
  ];
  const g = computeGpxGuidance(0, 5, 0, routeWorld, 10);
  assert.equal(g.onRoute, true);
  assert.equal(g.turnType, 'left');
  assert.match(g.cue, /Left/);

  const off = computeGpxGuidance(85, 5, 0, routeWorld, 10);
  assert.equal(off.onRoute, false);
  assert.equal(off.turnType, 'rejoin');

  assert.equal(
    isRouteInsidePack(
      { points: [{ lat: 52.091, lon: 5.12 }, { lat: 52.092, lon: 5.121 }] },
      { bounds: { minLat: 52.081, maxLat: 52.099, minLon: 5.109, maxLon: 5.14 } }
    ),
    true
  );
});

test('extractOsmDetailFromPayloads extracts streets, shops, traffic signals, crosswalks & bike parkings for any GPX area', () => {
  const detail = extractOsmDetailFromPayloads([
    {
      elements: [
        { type: 'node', id: 1, lat: 52.3701, lon: 4.8831, tags: { amenity: 'cafe', name: 'Café Winkel 43' } },
        { type: 'node', id: 2, lat: 52.3705, lon: 4.8832, tags: { highway: 'traffic_signals' } },
        { type: 'node', id: 3, lat: 52.3708, lon: 4.8833, tags: { highway: 'crossing', crossing: 'zebra' } },
        { type: 'node', id: 4, lat: 52.3709, lon: 4.8834, tags: { amenity: 'bicycle_parking' } },
        {
          type: 'way',
          id: 10,
          nodes: [1, 2, 3],
          tags: { highway: 'tertiary', name: 'Prinsengracht', surface: 'bricks', cycleway: 'lane' },
        },
      ],
    },
  ]);

  assert.equal(detail.shops.length, 1);
  assert.equal(detail.shops[0].name, 'Café Winkel 43');
  assert.equal(detail.signals.length, 1);
  assert.equal(detail.crossings.length, 1);
  assert.equal(detail.bikeParkings.length, 1);
  assert.equal(detail.osmRoads.length, 1);
  assert.equal(detail.osmRoads[0].name, 'Prinsengracht');
  assert.equal(detail.osmRoads[0].isBrick, true);
  assert.equal(detail.osmRoads[0].hasBikeLane, true);
});

test('slimOsmElements strips BAG apartment nodes, relations, generic buildings & orphan vertices', () => {
  const raw = [
    { type: 'node', id: 1, lat: 52.09, lon: 5.12 }, // referenced road vertex -> keep (slim)
    { type: 'node', id: 2, lat: 52.091, lon: 5.121 }, // referenced road vertex -> keep (slim)
    { type: 'node', id: 3, lat: 52.092, lon: 5.122, tags: { 'addr:housenumber': '14A', 'ref:bag': '999' } }, // drop!
    { type: 'node', id: 4, lat: 52.093, lon: 5.123 }, // unreferenced building corner -> drop!
    { type: 'node', id: 5, lat: 52.094, lon: 5.124, tags: { shop: 'bakery', name: 'Broodnodig' }, version: 9 }, // keep!
    { type: 'way', id: 20, nodes: [1, 2], tags: { highway: 'cycleway', name: 'Oudegracht' }, changeset: 123 }, // keep!
    { type: 'way', id: 21, nodes: [3, 4], tags: { building: 'yes' } }, // generic building already in MVT -> drop!
    { type: 'relation', id: 99, members: [], tags: { type: 'route' } }, // drop!
  ];
  const slim = slimOsmElements(raw);
  assert.equal(slim.length, 4);
  assert.equal(slim.some((e) => e.id === 3 || e.id === 4 || e.id === 21 || e.id === 99), false);
  assert.equal(slim.find((e) => e.id === 5).tags.name, 'Broodnodig');
  assert.equal('version' in slim.find((e) => e.id === 5), false);
});
