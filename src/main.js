import presetCoords from './presetCoords.json';
import { buildRouteFromCoordArray, parseGpxXml } from './gpx.js';
import { applyHybridVectorUrbanOverlay, compileTerrainForRoute } from './terrain.js';
import { climbMeters, runOsmAndWeatherRecon, SURFACE_CATEGORIES } from './recon.js';
import { GravelReconScene } from './scene3d.js';
import { ElevationProfile } from './profile.js';
import { RadarMiniMap } from './radar.js';
import {
  buildReconFromCityPack,
  buildTerrainFromCityPack,
  isRouteInsidePack,
  loadUtrechtPack,
  UTRECHT_CENTRUM_LOOP_COORDS,
} from './citypack.js';

const AMSTERDAM_CANALS_VONDELPARK_COORDS = [
  [52.37308, 4.88378], // Westerkerk / Prinsengracht
  [52.37025, 4.88318], // Prinsengracht (Negen Straatjes)
  [52.36655, 4.88342], // Prinsengracht / Leidsegracht bridge
  [52.36415, 4.88255], // Leidseplein fietspad
  [52.36005, 4.88518], // Rijksmuseum Bicycle Passage!
  [52.35835, 4.88285], // Museumplein cycleway
  [52.35888, 4.87685], // Vondelpark East Gate
  [52.35682, 4.86825], // Vondelpark Main Cycling Avenue
  [52.36125, 4.87365], // Overtoom / Eerste Constantijn Huygensstraat
  [52.36685, 4.87895], // Singelgracht / Elandsgracht (Jordaan)
  [52.37125, 4.88095], // Rozengracht / Bloemgracht
  [52.37308, 4.88378], // Back to Westerkerk / Prinsengracht
];

const PRESET_META = {
  utrecht_centrum: {
    name: 'Utrecht Centrum & Canals (3D City)',
    coords: UTRECHT_CENTRUM_LOOP_COORDS,
    useCityPack: true,
  },
  amsterdam: {
    name: 'Amsterdam Grachten & Vondelpark',
    coords: AMSTERDAM_CANALS_VONDELPARK_COORDS,
  },
  utrecht: {
    name: 'Utrecht City Streets → Amelisweerd Forest',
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
let activeStartPins = [];
let activePinId = 'oudegracht';
let isPlaying = false;
const speedLevels = [1, 3, 8];
let speedIdx = 0;

// DOM refs
const elLoading = document.getElementById('loading-banner');
const elLoadingText = document.getElementById('loading-text');
const elDrawer = document.getElementById('triage-drawer');
const elBtnDrawerToggle = document.getElementById('btn-drawer-toggle');
const elBtnCloseDrawer = document.getElementById('btn-close-drawer');
const elBadgeTotal = document.getElementById('badge-hotspot-total');

const elHoodBar = document.getElementById('hood-bar');
const elHoodPills = document.getElementById('hood-pills');
const elOverlookLayer = document.getElementById('overlook-pins-layer');
const elOverlookBanner = document.getElementById('overlook-banner');
const elOvKicker = document.getElementById('ov-kicker');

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

const elHudStreet = document.getElementById('hud-street-name');
const elHudNavCue = document.getElementById('hud-nav-cue');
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
const elBtnBell = document.getElementById('btn-bell');
const elRadarBtn = document.getElementById('radar-btn');

const elTodSlider = document.getElementById('tod-slider');
const elTodLabel = document.getElementById('tod-label');
const elTodIcon = document.getElementById('tod-icon');

const radar = new RadarMiniMap(document.getElementById('radar-canvas'));

function setLoading(visible, msg = '') {
  if (visible) {
    elLoadingText.textContent = msg;
    elLoading.classList.remove('hidden');
  } else {
    elLoading.classList.add('hidden');
  }
}

let scene;
try {
  scene = new GravelReconScene(document.getElementById('recon-canvas'), {
    onSelectHotspot: (hs) => selectHotspot(hs),
    onScrubPoint: (idx) => handleScrub(idx, false),
    onRiderUpdate: (rider, traffic) => {
      radar.render(rider.x, rider.z, rider.yaw, traffic);
      if (rider.streetName) elHudStreet.textContent = rider.streetName;
      if (rider.navCue) elHudNavCue.textContent = rider.navCue;
      if (currentRecon?.isCityPack || !rider.onRoute || rider.isBrick || rider.isCycleway) {
        if (currentRecon?.isCityPack || !rider.onRoute) {
          elTeleSurface.textContent = rider.isBrick ? 'Klinkers' : rider.isCycleway ? 'Fietspad' : 'Asphalt';
          elTeleSurface.style.background = rider.isBrick ? '#b86246' : rider.isCycleway ? '#c24d42' : '#64748b';
          elTeleSurface.style.color = '#fff';
        }
      }
    },
    onManualTakeover: () => {
      if (isPlaying) {
        isPlaying = false;
        syncPlayUI();
      }
    },
    onUpdateOverlookPins: () => updateOverlookPinPositions(),
  });
  // Default floating tourist HTML labels OFF so first-person street views stay clean (toggleable via Places button)
  scene.labels.setEnabled(false);
} catch (err) {
  console.error('WebGL initialization failed:', err);
  setLoading(true, `3D WebGL unavailable: ${err.message}`);
  throw err;
}

const profile = new ElevationProfile(document.getElementById('profile-canvas'), (idx) => {
  handleScrub(idx, true);
});

function formatTod(hoursFloat) {
  const h = Math.floor(hoursFloat);
  const m = Math.round((hoursFloat - h) * 60);
  return `${String(h).padStart(2, '0')}:${String(m === 60 ? 59 : m).padStart(2, '0')}`;
}

function syncTodUI(hours) {
  elTodSlider.value = String(hours);
  elTodLabel.textContent = formatTod(hours);
  elTodIcon.textContent = hours >= 19.3 ? '☾' : hours >= 17.6 || hours < 7.2 ? '◐' : '☀';
}

let overlookPinEls = [];

function renderStartPins(pins) {
  activeStartPins = pins || [];
  elHoodPills.innerHTML = '';
  elOverlookLayer.innerHTML = '';
  overlookPinEls = [];

  if (!activeStartPins.length) {
    elHoodBar.classList.add('hidden');
    elOverlookLayer.classList.add('hidden');
    elOverlookBanner.classList.add('hidden');
    return;
  }

  elHoodBar.classList.remove('hidden');

  for (const pin of activeStartPins) {
    // 1. Top compact neighborhood drop-in pill
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = `hood-pill${pin.id === activePinId ? ' active' : ''}`;
    pill.dataset.pinId = pin.id;
    pill.textContent = pin.name;
    pill.title = pin.subtitle;
    pill.addEventListener('click', () => dropIntoPin(pin));
    elHoodPills.appendChild(pill);

    // 2. 3D Overlook Map projected floating card
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'overlook-pin';
    card.innerHTML = `
      <span class="ov-pin-title">📍 ${escapeHtml(pin.name)}</span>
      <span class="ov-pin-sub">${escapeHtml(pin.subtitle)}</span>
    `;
    card.addEventListener('click', () => dropIntoPin(pin));
    elOverlookLayer.appendChild(card);
    overlookPinEls.push({ pin, el: card });
  }
}

function dropIntoPin(pin) {
  activePinId = pin.id;
  isPlaying = false;
  syncPlayUI();
  document.querySelectorAll('.hood-pill').forEach((el) => {
    el.classList.toggle('active', el.dataset.pinId === pin.id);
  });
  if (pin.pointIdx != null && currentRoute) {
    profile.setActiveIndex(pin.pointIdx);
    updateTelemetry(pin.pointIdx);
  }
  syncCameraButtons('pov');
  scene.spawnAtLatLon(pin.lat, pin.lon, pin.headingDeg, true);
}

function updateOverlookPinPositions() {
  if (!overlookPinEls.length) return;
  for (const item of overlookPinEls) {
    const pt = scene.projectLatLonToScreen(item.pin.lat, item.pin.lon, 18);
    if (!pt.visible) {
      item.el.style.display = 'none';
      continue;
    }
    item.el.style.display = 'flex';
    item.el.style.transform = `translate(-50%, -100%) translate(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px)`;
  }
}

let latestLoadId = 0;

async function activateRoute(route, { forceCityPack = false, initialCamera = 'pov' } = {}) {
  const loadId = ++latestLoadId;
  try {
    isPlaying = false;
    syncPlayUI();
    setLoading(true, `Compiling 3D world for "${route.name}"…`);

    let pack = null;
    if (forceCityPack) {
      pack = await loadUtrechtPack();
    } else {
      try {
        const candidate = await loadUtrechtPack();
        if (isRouteInsidePack(route, candidate)) pack = candidate;
      } catch {
        pack = null;
      }
    }

    let terrain;
    let recon;

    if (pack) {
      setLoading(true, 'Assembling 3D Utrecht canals, shopfronts, traffic & Domtoren…');
      terrain = buildTerrainFromCityPack(pack, route);
      recon = buildReconFromCityPack(pack, route);
    } else {
      const progress = (msg) => setLoading(true, msg);
      const terrainPromise = compileTerrainForRoute(route, progress);
      [terrain, recon] = await Promise.all([
        terrainPromise,
        runOsmAndWeatherRecon(route, progress, terrainPromise),
      ]);
      applyHybridVectorUrbanOverlay(terrain, recon);
    }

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
    if (elOvKicker) elOvKicker.textContent = route.name.toUpperCase();

    const pins = recon.startPins || [];
    const matchedPin = pins.find((p) => p.id === activePinId);
    const startPin = matchedPin || pins[0] || null;
    if (startPin) activePinId = startPin.id;

    setLoading(false);

    scene.loadWorld(route, terrain, recon, {
      initialCameraMode: initialCamera,
      spawnPin: pack && forceCityPack ? startPin : null,
    });

    radar.setWorld({
      recon,
      project: scene.project,
      routeWorld: scene.routeWorld,
    });
    radar.render(scene.rider.x, scene.rider.z, scene.rider.yaw, scene.traffic);

    renderStartPins(pins);
    profile.setData(route, recon.hotspots);
    renderReconDrawer(route, recon);
    syncCameraButtons(initialCamera);
    updateTelemetry(0);
  } catch (err) {
    console.error(err);
    if (loadId === latestLoadId) {
      setLoading(true, `Could not load 3D world: ${err.message}`);
      setTimeout(() => {
        if (loadId === latestLoadId) setLoading(false);
      }, 3200);
      return;
    }
  }
  if (loadId === latestLoadId) setLoading(false);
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
    empty.textContent = 'Clean road & gravel sectors — no major hazards flagged.';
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
  isPlaying = false;
  syncPlayUI();
  document.querySelectorAll('.hotspot-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === hs.id);
  });
  if (scene.cameraMode === 'overlook') {
    setCameraUI('pov');
  }
  scene.jumpToHotspot(hs);
  profile.setActiveIndex(hs.pointIdx);
  updateTelemetry(hs.pointIdx, hs);

  if (window.innerWidth <= 780) {
    elDrawer.classList.add('closed');
  }
}

function handleScrub(idx, syncScene = true) {
  if (!currentRoute) return;
  document.querySelectorAll('.hotspot-item.active').forEach((el) => el.classList.remove('active'));
  if (syncScene) {
    isPlaying = false;
    syncPlayUI();
    scene.setProgressIndex(idx);
  }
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

  if (!currentRecon?.isCityPack || hs) {
    elTeleSurface.textContent = hs ? `#${hs.number} ${hs.badge}` : pt.surfaceLabel;
    elTeleSurface.style.background = cat.color;
    elTeleSurface.style.color = pt.surfaceCat === 'paved' ? '#fff' : '#0f1418';
  }

  if (pt.osmTags?.name && !scene.rider.streetName) {
    elHudStreet.textContent = pt.osmTags.name;
  }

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

function syncCameraButtons(mode) {
  document.querySelectorAll('.cam-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.cam === mode);
  });
  const isOverlook = (mode === 'overlook' || mode === 'overview') && activeStartPins.length > 0;
  elOverlookLayer.classList.toggle('hidden', !isOverlook);
  elOverlookBanner.classList.toggle('hidden', !isOverlook);
  if (isOverlook) updateOverlookPinPositions();
}

function setCameraUI(mode) {
  scene.setCameraMode(mode);
  syncCameraButtons(mode);
}

// Smooth 60fps GPX auto-cruise playback
let lastTime = performance.now();
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, (now - lastTime) / 1000);
  lastTime = now;

  if (!isPlaying || !currentRoute) return;
  const speedMult = speedLevels[speedIdx];
  const metersMoved = 6.8 * speedMult * dt; // 24.5 km/h realistic city/gravel cycling pace * speedMult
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
  elPlayLabel.textContent = isPlaying ? 'Pause' : 'Cruise GPX';
  elBtnPlay.classList.toggle('playing', isPlaying);
}

// Controls binding
elPresetSelect.addEventListener('change', () => {
  const key = elPresetSelect.value;
  const meta = PRESET_META[key];
  if (meta) {
    activateRoute(buildRouteFromCoordArray(meta.name, meta.coords), {
      forceCityPack: Boolean(meta.useCityPack),
      initialCamera: 'pov',
    });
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
    activateRoute(route, { forceCityPack: false, initialCamera: 'pov' });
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

elTodSlider.addEventListener('input', () => {
  const h = parseFloat(elTodSlider.value);
  syncTodUI(h);
  scene.setTimeOfDay(h, false);
});
elTodSlider.addEventListener('change', () => {
  scene.setTimeOfDay(parseFloat(elTodSlider.value), true);
});

document.querySelectorAll('.style-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.style-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const st = btn.dataset.style;
    scene.applyVisualStyle(st);
    if (st === 'golden') syncTodUI(18.6);
    else if (st === 'dusk') syncTodUI(20.6);
    else if (st === 'daylight') syncTodUI(14.5);
  });
});

document.querySelectorAll('.cam-btn').forEach((btn) => {
  btn.addEventListener('click', () => setCameraUI(btn.dataset.cam));
});

elRadarBtn.addEventListener('click', () => {
  const next = scene.cameraMode === 'overlook' ? 'pov' : 'overlook';
  setCameraUI(next);
});

elBtnBell.addEventListener('click', () => {
  scene.ringBell();
});

const elBtnPlaces = document.getElementById('btn-places');
elBtnPlaces.addEventListener('click', () => {
  const on = elBtnPlaces.getAttribute('aria-pressed') !== 'true';
  elBtnPlaces.setAttribute('aria-pressed', String(on));
  scene.labels.setEnabled(on);
  scene.wakeRender(0.5);
});

elBtnDrawerToggle.addEventListener('click', () => {
  const closed = elDrawer.classList.toggle('closed');
  elBtnDrawerToggle.setAttribute('aria-expanded', String(!closed));
  if (!closed && currentRoute) {
    requestAnimationFrame(() => profile.setData(currentRoute, currentRecon?.hotspots || []));
  }
});
elBtnCloseDrawer.addEventListener('click', () => {
  elDrawer.classList.add('closed');
  elBtnDrawerToggle.setAttribute('aria-expanded', 'false');
});

elBtnPlay.addEventListener('click', () => {
  if (!currentRoute) return;
  if (scene.cameraMode === 'overlook') {
    setCameraUI('pov');
  }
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

// Mobile Touch Riding Buttons
const touchState = { left: false, right: false, pedal: false, brake: false };
function syncTouchState() {
  scene.setTouchControls({
    pedal: touchState.pedal ? 1 : 0,
    brake: touchState.brake,
    steer: (touchState.left ? 1 : 0) - (touchState.right ? 1 : 0),
  });
}
for (const [id, key] of [
  ['touch-left', 'left'],
  ['touch-right', 'right'],
  ['touch-pedal', 'pedal'],
  ['touch-brake', 'brake'],
]) {
  const btn = document.getElementById(id);
  if (!btn) continue;
  const setOn = (v) => (e) => {
    e.preventDefault();
    touchState[key] = v;
    syncTouchState();
  };
  btn.addEventListener('pointerdown', setOn(true));
  btn.addEventListener('pointerup', setOn(false));
  btn.addEventListener('pointercancel', setOn(false));
  btn.addEventListener('pointerleave', setOn(false));
}

window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  if (e.code === 'Space') {
    e.preventDefault();
    elBtnPlay.click();
  } else if (e.key === '1') setCameraUI('pov');
  else if (e.key === '2') setCameraUI('chase');
  else if (e.key === '3' || e.code === 'KeyM') setCameraUI(scene.cameraMode === 'overlook' ? 'pov' : 'overlook');
});

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Launch requested ?preset= or flagship Utrecht Centrum & Canals 3D City!
const qs = new URLSearchParams(window.location.search);
const qsPreset = qs.get('preset');
const startKey = qsPreset && PRESET_META[qsPreset] ? qsPreset : 'utrecht_centrum';
const startCam = qs.has('overlook') ? 'overlook' : 'pov';
if (qs.get('pin')) activePinId = qs.get('pin');
if (qs.get('tod')) {
  const tod = parseFloat(qs.get('tod'));
  if (Number.isFinite(tod)) {
    syncTodUI(tod);
    scene.timeOfDayHours = tod;
  }
}

elPresetSelect.value = startKey;
activateRoute(buildRouteFromCoordArray(PRESET_META[startKey].name, PRESET_META[startKey].coords), {
  forceCityPack: Boolean(PRESET_META[startKey].useCityPack),
  initialCamera: startCam,
});

if (qs.has('debug')) window.gravelScene = scene;
