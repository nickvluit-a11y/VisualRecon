// Synthetic Dutch town, in metres around an origin, used to develop and test offline.
export const ORIGIN = { lat: 52.085, lon: 5.13 };
const M_LAT = 111320;
const M_LON = 111320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
export const toLL = ([x, y]) => [ORIGIN.lat + y / M_LAT, ORIGIN.lon + x / M_LON];
export const toXY = (lat, lon) => [(lon - ORIGIN.lon) * M_LON, (lat - ORIGIN.lat) * M_LAT];

let s = 7;
const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;

const buildings = [];
const roads = [];
const trees = [];
const lamps = [];
const pois = [];

// Oriented rectangle: origin at the front-left corner, `ang` along the street, depth to the left.
function rect(ox, oy, ang, w, d) {
  const c = Math.cos(ang), n = Math.sin(ang);
  return [[0, 0], [w, 0], [w, d], [0, d]].map(([a, b]) => [ox + a * c - b * n, oy + a * n + b * c]);
}
function local(ox, oy, ang, pts) {
  const c = Math.cos(ang), n = Math.sin(ang);
  return pts.map(([a, b]) => [ox + a * c - b * n, oy + a * n + b * c]);
}

function terrace(x0, y0, x1, y1, setback, opt = {}) {
  const len = Math.hypot(x1 - x0, y1 - y0);
  const ang = Math.atan2(y1 - y0, x1 - x0);
  const c = Math.cos(ang), n = Math.sin(ang);
  let t = 8;
  while (t + 45 < len) {
    const units = 6 + Math.floor(rnd() * 4);
    const eave = 5.4 + rnd() * 0.8;
    for (let u = 0; u < units && t + 5.6 < len; u++) {
      const ox = x0 + c * t - n * setback, oy = y0 + n * t + c * setback;
      buildings.push({ ring: rect(ox, oy, ang, 5.6, 9), h: eave + 3, eave, ridge: 'along', ang, year: opt.year || 1934, osm: { building: 'terrace' } });
      const sx = x0 + c * t - n * (setback + 19), sy = y0 + n * t + c * (setback + 19);
      if (rnd() > 0.3) buildings.push({ ring: rect(sx, sy, ang, 2.6, 3.4), h: 2.5, eave: 2.5, year: 1970, osm: { building: 'shed' } });
      t += 5.6;
    }
    t += 7;
  }
}

function road(pts, cls, sub, extra = {}) {
  roads.push({ pts, cls, sub, ...extra });
}

// Main street, bridge and square
road([[-1000, 0], [-268, 0]], 'minor', 'residential', { surface: 'paved', osm: { highway: 'residential', surface: 'paving_stones' }, name: 'Lindestraat' });
road([[-268, 0], [-232, 0]], 'minor', 'residential', { surface: 'paved', brunnel: 'bridge', osm: { highway: 'residential', surface: 'paving_stones', bridge: 'yes' }, name: 'Molenbrug' });
road([[-232, 0], [100, 0]], 'minor', 'residential', { surface: 'paved', osm: { highway: 'residential', surface: 'paving_stones' }, name: 'Kerkstraat' });
road([[100, 0], [240, 130], [300, 480]], 'tertiary', '', { surface: 'paved', osm: { highway: 'tertiary', surface: 'asphalt' }, name: 'Parklaan' });
road([[300, 480], [380, 640], [560, 740]], 'path', 'cycleway', { surface: 'paved', osm: { highway: 'cycleway', surface: 'asphalt' } });
road([[560, 740], [700, 790], [820, 770], [960, 760]], 'track', '', { surface: 'unpaved', osm: { highway: 'track', surface: 'compacted' } });
road([[960, 760], [1120, 640], [1240, 470]], 'track', '', { surface: 'unpaved', osm: { highway: 'track', surface: 'dirt' } });
for (const y of [-75, 75]) road([[-1000, y], [-275, y]], 'minor', 'residential', { surface: 'paved', osm: { highway: 'residential' } });
for (const x of [-1000, -640, -275]) road([[x, -75], [x, 75]], 'minor', 'residential', { surface: 'paved', osm: { highway: 'residential' } });
road([[-225, -400], [-225, 400]], 'minor', 'living_street', { surface: 'paved', osm: { highway: 'living_street' } });
roads.push({ pts: [[-500, 300], [600, 260]], cls: 'rail', sub: 'rail', osm: { railway: 'rail' } });

for (const [a, b] of [[-1000, -640], [-640, -275]]) {
  terrace(a, 0, b, 0, 9);
  terrace(b, 0, a, 0, 9, { year: 1928 });
  terrace(a, 75, b, 75, 9, { year: 1978 });
  terrace(b, -75, a, -75, 9, { year: 1978 });
}
// Narrow canal houses, slightly irregular
for (let i = 0, y = -300; y < 330; i++) {
  const w = 5 + rnd() * 2.5;
  if (Math.abs(y) > 14 && Math.abs(y + w) > 14) {
    const h = 10 + rnd() * 3;
    buildings.push({ ring: [[-216, y + w], [-216.3, y], [-204, y - 0.2], [-203.8, y + w]], h: h + 3, eave: h, ridge: 'deep', ang: Math.PI / 2, year: 1690, osm: { building: 'house' } });
  }
  y += w;
}
// L- and T-shaped villas along the park avenue
for (let i = 0; i < 9; i++) {
  const t = 60 + i * 38;
  const ang = Math.atan2(350, 60);
  const px = 240 + Math.cos(ang) * t, py = 130 + Math.sin(ang) * t;
  for (const side of [1, -1]) {
    const a = side > 0 ? ang : ang + Math.PI;
    const ox = px - Math.sin(a) * 14, oy = py + Math.cos(a) * 14;
    const shape = i % 3 === 0 ? [[0, 0], [14, 0], [14, 8], [8, 8], [8, 15], [0, 15]] : i % 3 === 1 ? [[0, 0], [12, 0], [12, 10], [0, 10]] : [[0, 3], [4, 3], [4, 0], [10, 0], [10, 3], [16, 3], [16, 12], [0, 12]];
    buildings.push({ ring: local(ox, oy, a, shape), h: 8.6, eave: 5.6, year: 1912, osm: { building: 'detached' } });
  }
}
// Apartment slabs, church, warehouse
buildings.push({ ring: rect(-60, 60, 0, 58, 12), h: 18, eave: 18, year: 1968, osm: { building: 'apartments', 'building:levels': '6' } });
buildings.push({ ring: rect(-150, -70, 0, 50, 24), h: 9, eave: 9, year: 1995, osm: { building: 'retail' } });
buildings.push({ ring: rect(40, 26, 0.05, 44, 17), h: 20, eave: 12, year: 1480, ridge: 'along', osm: { building: 'church', name: 'Sint-Janskerk', amenity: 'place_of_worship' } });
buildings.push({ ring: rect(31, 30.5, 0.05, 8.5, 8.5), h: 46, eave: 46, year: 1480, osm: { building: 'church', 'tower:type': 'bell_tower', man_made: 'tower', name: 'Janstoren' } });
buildings.push({ ring: local(1090, 540, 0.3, [[0, 0], [22, 0], [22, 11], [0, 11]]), h: 9, eave: 3.6, year: 1890, osm: { building: 'farm' } });
const mill = [];
for (let i = 0; i < 8; i++) mill.push([1235 + Math.cos((i * Math.PI) / 4) * 5, 400 + Math.sin((i * Math.PI) / 4) * 5]);
buildings.push({ ring: mill, h: 17, eave: 17, year: 1780, osm: { building: 'windmill', man_made: 'windmill', name: 'De Hoop' } });

export const water = [
  { ring: [[-258, -700], [-242, -700], [-242, 700], [-258, 700]], cls: 'river' },
  { ring: [[400, 560], [450, 540], [500, 560], [520, 610], [490, 660], [440, 650], [405, 610]], cls: 'lake' },
];
export const waterways = [{ pts: [[980, 770], [1130, 655], [1255, 480], [1290, 300]], cls: 'ditch' }];
export const woods = [{ ring: [[600, 640], [980, 620], [1000, 940], [600, 940]] }];
export const parks = [{ ring: [[330, 470], [580, 470], [580, 760], [330, 760]] }];
export const residential = [{ ring: [[-1010, -160], [330, -160], [330, 560], [-1010, 160]] }];

for (let x = -980; x < -290; x += 16) trees.push({ p: [x, 6.2], species: 'Tilia', h: 9 });
for (let y = -390; y < 390; y += 14) if (Math.abs(y) > 14) trees.push({ p: [-236, y], species: 'Ulmus', h: 13 });
for (let i = 0; i < 130; i++) trees.push({ p: [335 + rnd() * 240, 475 + rnd() * 280], species: ['Quercus', 'Betula', 'Fagus'][i % 3], h: 8 + rnd() * 10 });
for (let i = 0; i < 22; i++) { const t = i / 21; trees.push({ p: [985 + t * 140, 778 - t * 115], species: 'Salix', h: 4, pollard: true }); }
for (let x = -980; x < 90; x += 34) lamps.push([x, -4.5]);

pois.push({ p: [62, 36], name: 'Sint-Janskerk', cls: 'place_of_worship', sub: 'christian', rank: 1 });
pois.push({ p: [1235, 400], name: 'De Hoop', cls: 'attraction', sub: 'attraction', rank: 2 });
pois.push({ p: [-120, -58], name: 'Marktplein', cls: 'shop', sub: 'mall', rank: 9 });

export { buildings, roads, trees, lamps, pois };
export const ROUTE = [[-960, 0], [-268, 0], [-232, 0], [100, 0], [240, 130], [300, 480], [380, 640], [560, 740], [700, 790], [820, 770], [960, 760], [1120, 640], [1240, 470]];
export const inWater = (x, y) => water.some((w) => inside(w.ring, x, y));
export const inWood = (x, y) => woods.some((w) => inside(w.ring, x, y));
export function inside(r, x, y) {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    if (r[i][1] > y !== r[j][1] > y && x < ((r[j][0] - r[i][0]) * (y - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c;
  }
  return c;
}
