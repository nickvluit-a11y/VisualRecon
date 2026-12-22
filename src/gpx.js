// Client-side GPX parser & uniform route resampler

const DEG_TO_RAD = Math.PI / 180;
const EARTH_R = 6371000;

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearingDegrees(lat1, lon1, lat2, lon2) {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const lam = (lon2 - lon1) * DEG_TO_RAD;
  const y = Math.sin(lam) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(lam);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function parseGpxXml(xmlString, fallbackName = 'Uploaded Gravel Route') {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, 'application/xml');
  const parseErr = doc.querySelector('parsererror');
  if (parseErr) {
    throw new Error('Invalid GPX XML file.');
  }

  const nameNode = doc.querySelector('trk > name') || doc.querySelector('rte > name') || doc.querySelector('metadata > name');
  const name = nameNode?.textContent?.trim() || fallbackName;

  let ptNodes = Array.from(doc.querySelectorAll('trkpt'));
  if (ptNodes.length < 2) {
    ptNodes = Array.from(doc.querySelectorAll('rtept'));
  }
  if (ptNodes.length < 2) {
    ptNodes = Array.from(doc.querySelectorAll('wpt'));
  }
  if (ptNodes.length < 2) {
    throw new Error('GPX file contains fewer than 2 track/route points.');
  }

  const rawPoints = [];
  for (const node of ptNodes) {
    const lat = parseFloat(node.getAttribute('lat'));
    const lon = parseFloat(node.getAttribute('lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const eleNode = node.querySelector('ele');
    const ele = eleNode ? parseFloat(eleNode.textContent) : null;
    rawPoints.push({
      lat,
      lon,
      gpxEle: Number.isFinite(ele) ? ele : null,
    });
  }

  if (rawPoints.length < 2) {
    throw new Error('Could not read valid lat/lon coordinates from GPX.');
  }

  return buildResampledRoute(name, rawPoints);
}

export function buildRouteFromCoordArray(name, coordsArray) {
  const rawPoints = coordsArray.map(([lat, lon]) => ({ lat, lon, gpxEle: null }));
  return buildResampledRoute(name, rawPoints);
}

export function buildResampledRoute(name, rawPoints) {
  // Compute raw cumulative distance
  const cumRaw = [0];
  let totalDist = 0;
  for (let i = 1; i < rawPoints.length; i++) {
    const d = haversineMeters(rawPoints[i - 1].lat, rawPoints[i - 1].lon, rawPoints[i].lat, rawPoints[i].lon);
    totalDist += d;
    cumRaw.push(totalDist);
  }

  if (totalDist < 30) {
    throw new Error('Route is too short (< 30m) for terrain recon.');
  }

  // Uniform step size: ~15m for short/medium routes, capped at ~2200 points for 100km+ epics
  const stepM = Math.max(15, totalDist / 2200);
  const points = [];
  let rawIdx = 0;

  for (let dist = 0; dist <= totalDist; dist += stepM) {
    while (rawIdx < cumRaw.length - 2 && cumRaw[rawIdx + 1] < dist) {
      rawIdx++;
    }
    const d0 = cumRaw[rawIdx];
    const d1 = cumRaw[rawIdx + 1];
    const t = d1 > d0 ? (dist - d0) / (d1 - d0) : 0;
    const p0 = rawPoints[rawIdx];
    const p1 = rawPoints[rawIdx + 1];

    const lat = p0.lat + (p1.lat - p0.lat) * t;
    const lon = p0.lon + (p1.lon - p0.lon) * t;
    const gpxEle =
      p0.gpxEle !== null && p1.gpxEle !== null ? p0.gpxEle + (p1.gpxEle - p0.gpxEle) * t : p0.gpxEle ?? p1.gpxEle;

    points.push({
      idx: points.length,
      lat,
      lon,
      distM: dist,
      km: dist / 1000,
      gpxEle,
      ele: gpxEle ?? 0,
      gradePct: 0,
      bearing: 0,
      surfaceCat: 'mystery',
      surfaceLabel: 'Scanning…',
      osmTags: {},
      bailoutDistM: null,
    });
  }

  // Ensure exact end point
  const lastRaw = rawPoints[rawPoints.length - 1];
  const lastPt = points[points.length - 1];
  if (totalDist - lastPt.distM > 2) {
    points.push({
      idx: points.length,
      lat: lastRaw.lat,
      lon: lastRaw.lon,
      distM: totalDist,
      km: totalDist / 1000,
      gpxEle: lastRaw.gpxEle,
      ele: lastRaw.gpxEle ?? 0,
      gradePct: 0,
      bearing: 0,
      surfaceCat: 'mystery',
      surfaceLabel: 'Scanning…',
      osmTags: {},
      bailoutDistM: null,
    });
  }

  // Compute segment bearings & bounding box
  let minLat = Infinity,
    maxLat = -Infinity,
    minLon = Infinity,
    maxLon = -Infinity;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;

    const next = points[Math.min(points.length - 1, i + 1)];
    const prev = points[Math.max(0, i - 1)];
    p.bearing = bearingDegrees(prev.lat, prev.lon, next.lat, next.lon);
  }

  return {
    name,
    points,
    stepM,
    totalDistM: totalDist,
    totalKm: totalDist / 1000,
    bounds: {
      minLat,
      maxLat,
      minLon,
      maxLon,
      centerLat: (minLat + maxLat) / 2,
      centerLon: (minLon + maxLon) / 2,
    },
  };
}
