import presetCoords from './presetCoords.json';
import { buildRouteFromCoordArray, parseGpxXml } from './gpx.js';
import { compileTerrainForRoute } from './terrain.js';
import { climbMeters, runOsmAndWeatherRecon, SURFACE_CATEGORIES } from './recon.js';
import { GravelReconScene } from './scene3d.js';
import { ElevationProfile } from './profile.js';

const PRESET_META = {
  utrecht: {
    name: 'Utrecht City Streets & Amelisweerd',
    coords: presetCoords.utrecht,
  },
  limburg: {
    name: 'South Limburg Holloways (Valkenburg)',
    coords: presetCoords.limburg,
  },
  veluwe: {
    name: 'Posbank & Veluwezoom Sand Sectors',
    coords: presetCoords.veluwe,
  },
  ardennes: {
    name: 'Ardennes Forest Ridges (Houffalize)',
    coords: presetCoords.ardennes,
  },
};

let currentRoute = null;
let currentRecon = null;
let isPlaying = false;
const speedLevels = [1, 4, 12];
let speedIdx = 1;

// DOM refs
const elLoading = document.getElementById('loading-banner');
const elLoadingText = document.getElementById('loading-text');
const elDrawer = document.getElementById('triage-drawer');
const elBtnDrawerToggle = document.getElementById('btn-drawer-toggle');
const elBtnCloseDrawer = document.getElementById('btn-close-drawer');
const elBadgeTotal = document.getElementById('badge-hotspot-total');

const elRouteTitle = document.getElementById('route-title');
const elSumDist = document.getElementById('sum-dist');
const elSumGain = document.getElementById('sum-gain');
const elSumUnpaved = document.getElementById('sum-unpaved');
const elSumMaxGrade = document.getElementById('sum-maxgrade');

const elWeatherBadge = document.getElementById('weather-badge');
const elWRain = document.getElementById('w-rain');
const elWWind = document.getElementById('w-wind');
const elWTire = document.getElementById('w-tire');
const elSurfaceBar = document.getElementById('surface-bar');
const elSurfaceLegend = document.getElementById('surface-legend');
const elHotspotList = document.getElementById('hotspot-list');

const elTeleKm = document.getElementById('tele-km');
const elTeleEle = document.getElementById('tele-ele');
const elTeleGrade = document.getElementById('tele-grade');
const elTeleSurface = document.getElementById('tele-surface');
const elTeleBailout = document.getElementById('tele-bailout');
const elTeleTags = document.getElementById('tele-tags');

const elPresetSelect = document.getElementById('preset-select');
const elGpxInput = document.getElementById('gpx-file-input');
const elDropOverlay = document.getElementById('dropzone-overlay');
const elBtnPlay = document.getElementById('btn-play');
const elPlayIcon = document.getElementById('play-icon');
const elPlayLabel = document.getElementById('play-label');
const elBtnSpeed = document.getElementById('btn-speed');

// Default drawer closed on narrow phone screens so 3D world takes center stage immediately
let wasDesktopWidth = window.innerWidth > 720;
if (!wasDesktopWidth) {
  elDrawer.classList.add('closed');
}
window.addEventListener('resize', () => {
  const isDesktop = window.innerWidth > 720;
  if (wasDesktopWidth && !isDesktop) {
    elDrawer.classList.add('closed');
  }
  wasDesktopWidth = isDesktop;
});

const scene = new GravelReconScene(document.getElementById('recon-canvas'), {
  onSelectHotspot: (hs) => selectHotspot(hs),
  onScrubPoint: (idx) => handleScrub(idx, false),
});

const profile = new ElevationProfile(document.getElementById('profile-canvas'), (idx) => {
  handleScrub(idx, true);
});

function setLoading(visible, msg = '') {
  if (visible) {
    elLoadingText.textContent = msg;
    elLoading.classList.remove('hidden');
  } else {
    elLoading.classList.add('hidden');
  }
}

let latestLoadId = 0;

async function activateRoute(route) {
  const loadId = ++latestLoadId;
  try {
    isPlaying = false;
    syncPlayUI();
    setLoading(true, `Compiling 3D world for "${route.name}"…`);

    const progress = (msg) => setLoading(true, msg);
    const terrainPromise = compileTerrainForRoute(route, progress);
    const [terrain, recon] = await Promise.all([
      terrainPromise,
      runOsmAndWeatherRecon(route, progress, terrainPromise),
    ]);
    // Someone picked another route while this one was loading
    if (loadId !== latestLoadId) return;

    // Recompute route pitch now that terrain heights are populated
    const windowSteps = Math.max(1, Math.round(20 / route.stepM));
    let maxPitch = 0;
    for (let i = 0; i < route.points.length; i++) {
      const a = route.points[Math.max(0, i - windowSteps)];
      const b = route.points[Math.min(route.points.length - 1, i + windowSteps)];
      const run = b.distM - a.distM;
      route.points[i].gradePct = run >= 5 ? ((b.ele - a.ele) / run) * 100 : 0;
      if (Math.abs(route.points[i].gradePct) > Math.abs(maxPitch)) {
        maxPitch = route.points[i].gradePct;
      }
    }
    recon.maxPitchPct = maxPitch;
    recon.elevGainM = climbMeters(route.points);

    currentRoute = route;
    currentRecon = recon;

    scene.loadWorld(route, terrain, recon);
    profile.setData(route, recon.hotspots);

    renderReconDrawer(route, recon);
    setCameraUI('chase');
    updateTelemetry(0);
  } catch (err) {
    console.error(err);
    alert(`Could not load GPX route: ${err.message}`);
  } finally {
    if (loadId === latestLoadId) setLoading(false);
  }
}

function renderReconDrawer(route, recon) {
  elRouteTitle.textContent = route.name;
  elSumDist.textContent = `${route.totalKm.toFixed(1)}k`;
  elSumGain.textContent = `+${recon.elevGainM}m`;
  elSumUnpaved.textContent = `${recon.offroadPct}%`;
  const sign = recon.maxPitchPct > 0 ? '+' : '';
  elSumMaxGrade.textContent = `${sign}${recon.maxPitchPct.toFixed(0)}%`;

  const w = recon.weather;
  elWeatherBadge.textContent = w.verdict;
  elWeatherBadge.className = `condition-tag ${w.severity}`;
  elWRain.textContent = w.available ? `${w.rain72hMm}mm` : '—';
  elWWind.textContent = w.available ? `${w.windKmh}km/h ${w.windCompass}` : '—';
  elWTire.textContent = w.tireAdvice;

  elSurfaceBar.innerHTML = '';
  elSurfaceLegend.innerHTML = '';
  for (const seg of recon.surfaceDistribution) {
    if (seg.pct <= 0) continue;
    const div = document.createElement('div');
    div.className = 'surface-seg';
    div.style.width = `${seg.pct}%`;
    div.style.background = seg.color;
    elSurfaceBar.appendChild(div);

    const leg = document.createElement('span');
    leg.className = 'legend-item';
    leg.innerHTML = `<span class="legend-dot" style="background:${seg.color}"></span>${seg.shortLabel} <strong class="mono">${seg.pct}%</strong>`;
    elSurfaceLegend.appendChild(leg);
  }

  elBadgeTotal.textContent = String(recon.hotspots.length);
  elHotspotList.innerHTML = '';

  if (recon.hotspots.length === 0) {
    const empty = document.createElement('div');
    empty.style.color = 'var(--text-dim)';
    empty.style.fontSize = '11.5px';
    empty.textContent = 'Clean gravel & road sectors — no major hazards flagged.';
    elHotspotList.appendChild(empty);
    return;
  }

  for (const hs of recon.hotspots) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hotspot-item';
    btn.dataset.id = hs.id;
    btn.innerHTML = `
      <div class="hs-top">
        <span class="hs-badge ${hs.type}">#${hs.number} · ${hs.badge}</span>
        <span class="hs-km mono">km ${hs.km.toFixed(2)}</span>
      </div>
      <div class="hs-title">${escapeHtml(hs.title)}</div>
    `;
    btn.addEventListener('click', () => selectHotspot(hs));
    elHotspotList.appendChild(btn);
  }
}

function selectHotspot(hs) {
  document.querySelectorAll('.hotspot-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === hs.id);
  });
  scene.jumpToHotspot(hs);
  profile.setActiveIndex(hs.pointIdx);
  updateTelemetry(hs.pointIdx, hs);

  // On mobile phones, auto-dismiss drawer after tapping a hotspot so the user sees the 3D trail spot right away!
  if (window.innerWidth <= 720) {
    elDrawer.classList.add('closed');
  }
}

function handleScrub(idx, syncScene = true) {
  if (!currentRoute) return;
  document.querySelectorAll('.hotspot-item.active').forEach((el) => el.classList.remove('active'));
  if (syncScene) scene.setProgressIndex(idx);
  profile.setActiveIndex(idx);
  updateTelemetry(idx);
}

function updateTelemetry(idx, hs = null) {
  if (!currentRoute) return;
  const pt = currentRoute.points[Math.max(0, Math.min(currentRoute.points.length - 1, idx))];
  const cat = SURFACE_CATEGORIES[pt.surfaceCat] || SURFACE_CATEGORIES.fast_gravel;

  elTeleKm.textContent = `km ${pt.km.toFixed(2)}`;
  elTeleEle.textContent = `${Math.round(pt.ele)} m`;
  const gs = pt.gradePct > 0 ? '+' : '';
  elTeleGrade.textContent = `${gs}${pt.gradePct.toFixed(1)}%`;

  elTeleSurface.textContent = hs ? `#${hs.number} ${hs.badge}` : pt.surfaceLabel;
  elTeleSurface.style.background = cat.color;
  elTeleSurface.style.color = pt.surfaceCat === 'paved' ? '#fff' : '#0f1418';

  elTeleBailout.textContent =
    pt.bailoutDistM === null
      ? ''
      : pt.bailoutDistM === 0
        ? 'On paved'
        : `Bailout ${pt.bailoutDistM}m`;

  elTeleTags.innerHTML = '';
  const tags = hs?.tags || pt.osmTags || {};
  for (const k of ['name', 'highway', 'surface', 'tracktype', 'smoothness', 'barrier', 'bicycle']) {
    if (tags[k]) {
      const chip = document.createElement('span');
      chip.className = 'osm-chip';
      chip.textContent = k === 'name' ? tags[k] : `${k}=${tags[k]}`;
      elTeleTags.appendChild(chip);
    }
  }
}

function setCameraUI(mode) {
  scene.setCameraMode(mode);
  document.querySelectorAll('.cam-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.cam === mode);
  });
}

// Smooth 60fps cruise playback driving the 3D cyclist's pedaling legs & wheels
let lastTime = performance.now();
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, (now - lastTime) / 1000);
  lastTime = now;

  if (!isPlaying || !currentRoute) return;
  const speedMult = speedLevels[speedIdx];
  const metersMoved = 7.5 * speedMult * dt; // base 27 km/h realistic gravel cruise * speedMult
  const nextIdx = scene.getProgressIndex() + metersMoved / currentRoute.stepM;

  if (nextIdx >= currentRoute.points.length - 1.05) {
    scene.setProgressIndex(currentRoute.points.length - 1.01);
    isPlaying = false;
    syncPlayUI();
    return;
  }

  scene.setProgressIndex(nextIdx);
  const rounded = Math.round(nextIdx);
  profile.setActiveIndex(rounded);
  updateTelemetry(rounded);
}
requestAnimationFrame(tick);

function syncPlayUI() {
  elPlayIcon.textContent = isPlaying ? '⏸' : '▶';
  elPlayLabel.textContent = isPlaying ? 'Pause' : 'Ride';
}

// Controls binding
elPresetSelect.addEventListener('change', () => {
  const meta = PRESET_META[elPresetSelect.value];
  if (meta) {
    activateRoute(buildRouteFromCoordArray(meta.name, meta.coords));
  }
});

async function handleGpxFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const cleanName = file.name.replace(/\.gpx$/i, '');
    const route = parseGpxXml(text, cleanName);
    let customOpt = elPresetSelect.querySelector('option[value="__custom__"]');
    if (!customOpt) {
      customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      elPresetSelect.prepend(customOpt);
    }
    customOpt.textContent = `GPX · ${route.name}`;
    elPresetSelect.value = '__custom__';
    activateRoute(route);
  } catch (err) {
    alert(`GPX Parse Error: ${err.message}`);
  }
}

elGpxInput.addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) handleGpxFile(f);
  e.target.value = '';
});

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  elDropOverlay.classList.remove('hidden');
});
elDropOverlay.addEventListener('dragleave', (e) => {
  if (e.target === elDropOverlay) elDropOverlay.classList.add('hidden');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  elDropOverlay.classList.add('hidden');
  const f = e.dataTransfer?.files?.[0];
  if (f) handleGpxFile(f);
});

document.querySelectorAll('.style-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.style-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    scene.applyVisualStyle(btn.dataset.style);
  });
});

document.querySelectorAll('.cam-btn').forEach((btn) => {
  btn.addEventListener('click', () => setCameraUI(btn.dataset.cam));
});

const elBtnPlaces = document.getElementById('btn-places');
elBtnPlaces.addEventListener('click', () => {
  const on = elBtnPlaces.getAttribute('aria-pressed') !== 'true';
  elBtnPlaces.setAttribute('aria-pressed', String(on));
  scene.labels.setEnabled(on);
  scene.wakeRender(0.5);
});

elBtnDrawerToggle.addEventListener('click', () => {
  elDrawer.classList.toggle('closed');
});
elBtnCloseDrawer.addEventListener('click', () => {
  elDrawer.classList.add('closed');
});

elBtnPlay.addEventListener('click', () => {
  if (!currentRoute) return;
  if (!isPlaying && scene.getProgressIndex() >= currentRoute.points.length - 2) {
    scene.setProgressIndex(0);
  }
  isPlaying = !isPlaying;
  syncPlayUI();
});

elBtnSpeed.addEventListener('click', () => {
  speedIdx = (speedIdx + 1) % speedLevels.length;
  elBtnSpeed.textContent = `${speedLevels[speedIdx]}×`;
});

window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  if (e.code === 'Space') {
    e.preventDefault();
    elBtnPlay.click();
  } else if (e.key === '1') setCameraUI('chase');
  else if (e.key === '2') setCameraUI('pov');
  else if (e.key === '3') setCameraUI('overview');
});

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Launch requested ?preset= or default South Limburg route
const qsPreset = new URLSearchParams(window.location.search).get('preset');
const startKey = qsPreset && PRESET_META[qsPreset] ? qsPreset : 'limburg';
elPresetSelect.value = startKey;
activateRoute(buildRouteFromCoordArray(PRESET_META[startKey].name, PRESET_META[startKey].coords));

// Handy for inspecting the scene from the console: open the app with ?debug=1
if (new URLSearchParams(window.location.search).has('debug')) window.gravelScene = scene;
