# GravelPeaks — 3D GPX Route & Gravel Line Recon Digital Twin

Browser-based 3D route reconnaissance & ride-along digital twin built with **Vite + Three.js (WebGL2)**. Upload any `.gpx` cycling/running route (or pick a Dutch/Belgian preset) to inspect surface transitions, urban/rural surroundings, 72h soil moisture & wind conditions, barriers/bollards, and steep pitches at rider level.

## Quick Start

```bash
npm install
npm run dev
# Opens on http://localhost:5173

npm run dev:offline      # same app with a synthetic Dutch town, no internet needed
                         # (load test/fixtures/town.gpx via the GPX button)
npm test                 # geometry and data unit tests
npm run build && npm start   # production server on http://localhost:8080
```

The app needs its small server (`server/`) to reach the map services. Uploading only `dist/` to a static
host gives an empty world.

## Architecture & File Map

**Data**

- `server/geo-proxy.js` — batches and caches all map requests: elevation, aerial photos (PDOK, Esri fallback), OpenFreeMap vector tiles, OpenStreetMap details, 3DBAG buildings and Open-Meteo weather. Used by Vite and by `server/index.js` (production).
- `src/gpx.js` — GPX parsing and even resampling.
- `src/terrain.js` — elevation grid (about 12 m cells, up to 512×512), aerial photo atlas, colour lookups.
- `src/mvt.js` — buildings, roads, rail, water, woods and named places from vector tiles.
- `src/recon.js` — surface classification, weather, hotspots, landmarks, climb.
- `src/rd.js` — Dutch RD grid ↔ WGS84.

**3D world**

- `src/scene3d.js` — renderer, camera, light, terrain, streets, route surface.
- `src/roofs.js` — roof planning: finds terraces, splits L/T-shaped houses into wings, picks gable, hip or flat.
- `src/buildings.js` — builds houses per map cell; in the Netherlands it streams measured **3DBAG LoD 2.2** shapes around the rider and swaps them in for the approximations.
- `src/materials.js` — brick and plaster facades, roof tiles, foliage, water.
- `src/waterways.js` — water, quays and banks, arched bridges, railway tracks.
- `src/foliage.js`, `src/vegetation.js` — eight tree and shrub types with near/far detail, grass around the rider.
- `src/landmarks.js` — windmill model and place-name labels.
- `src/cars.js`, `src/cyclist.js` — parked cars and the rider.
- `src/occupancy.js` — exact "what is at this spot" lookups, so nothing grows through a house or road.

**Interface:** `src/main.js`, `src/profile.js`, `src/style.css`. Add `?debug=1` to get `window.gravelScene` in the console.

## Next Ideas for Even Higher Realism

1. **Google Photorealistic 3D Tiles (`3d-tiles-renderer`) / Cesium Hybrid** — Stream actual oblique aerial photogrammetry meshes for a 20–45 m low-drone follow cam when a Google Maps Platform `Map Tiles API` key is supplied.
2. **AHN 0.5 m elevation** — exact dykes, canal banks and embankments in the Netherlands.
3. **PBR Texture Atlases & glTF Assets** — Swap procedural canvas/GLSL textures for scanned 2K KTX2 PBR brick, cobblestone, bark, gravel, and glTF cyclist/vehicle assets with cascaded shadow maps (CSM).
