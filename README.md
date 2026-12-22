# GravelPeaks — 3D GPX Route & Gravel Line Recon Digital Twin

Browser-based 3D route reconnaissance & ride-along digital twin built with **Vite + Three.js (WebGL2)**. Upload any `.gpx` cycling/running route (or pick a Dutch/Belgian preset) to inspect surface transitions, urban/rural surroundings, 72h soil moisture & wind conditions, barriers/bollards, and steep pitches at rider level.

## Quick Start

```bash
npm install
npm run dev
# Opens on http://localhost:5173
```

## Architecture & File Map

- **`vite.config.js`** — Dev/preview server with header-sanitizing geospatial batch endpoints:
  - `/api/tile-batch` — Batches AWS Terrarium DEM elevation PNG tiles and **PDOK `Actueel_orthoHR` (8–25 cm/px Dutch orthophotos)** with automatic border-aware fallback to **Esri World Imagery**.
  - `/api/mvt-batch` — Batches **OpenFreeMap / OpenMapTiles Zoom-14 `.pbf` vector tiles** (complete neighborhood building polygons + heights, road/cycleway network, canals/lakes, woods, parks, and urban zones).
  - `/api/osm-batch` — Batches micro-corridor **OSM API 0.6 `map.json`** boxes along the GPX centerline for fine tags (`surface=*`, `tracktype=*`, `smoothness=*`, `barrier=*`, `natural=tree`, `natural=tree_row`, `highway=street_lamp`).
  - `/api/weather/*` — Proxies **Open-Meteo** 72-hour past precipitation + live wind/temperature for mud/sand tire triage.
- **`src/gpx.js`** — GPX XML parser (`<trkpt>` / `<rtept>`), Haversine distance/bearing math, and uniform ~15 m route resampling.
- **`src/terrain.js`** — Compiles Terrarium DEM into a 4-pass Gaussian-smoothed 256×256 3D heightfield (1:1 architectural scale), builds a 2048×2048 true-color orthophoto atlas, samples real aerial roof colors & dark-green tree crowns, and exposes helpers for near-rider Zoom-18/19 HD ground tile streaming.
- **`src/mvt.js`** — Decodes Mapbox Vector Tiles (`@mapbox/vector-tile` + `pbf`) around the GPX corridor (up to 8,500 closest real building polygons with courtyard holes & heights, paved/unpaved road network, water polygons, waterways, and forest/park/urban polygons).
- **`src/recon.js`** — Merges OSM micro-corridor tags with MVT vector roads/buildings, classifies route segments (`paved`, Dutch `cycleway`, `brick` klinkers, `fast_gravel`, `rough_gravel`, `hazard` sand/tech, `mystery` untagged), computes paved bailout distances, summarizes 72h soil/wind, and flags up to 8 tactical hotspots.
- **`src/foliage.js`** — Procedural 512×512 RGBA botanical leaf, Scots-pine needle, fissured bark, and wild grass/heather textures + multi-limb `alphaTest` tree & verge-tuft prototypes with spherized canopy normals and inner ambient occlusion.
- **`src/cyclist.js`** — Articulated 1.75 m sculpted gravel cyclist & carbon gravel bike (deep-section rims, stainless disc rotors, 12-speed cassette, water bottle, saddlebag, rear LED, vented helmet, 2-bone IK pedaling legs, cornering lean, and soft ground contact shadow).
- **`src/scene3d.js`** — Main Three.js WebGL2 Digital Twin engine:
  - Physical Rayleigh/Mie sky dome + **PMREM Image-Based Lighting (IBL)** environment cubemap + hardware **GTAO** (Ground-Truth Ambient Occlusion).
  - Dynamic **Zoom-19 (~12 cm/px PDOK)** / Zoom-18 near-rider HD orthophoto tile streamer.
  - **6-vertex 3D street cross-section** (brick *straatklinkers* on residential/living streets, weathered asphalt with tire polish & dashes on main roads, red-oxide Dutch *fietspaden* with white edge lines, +11 cm concrete curbs, and 30×30 cm grey Dutch sidewalk tiles reaching under rowhouse fronts).
  - **Batched 3D buildings** with +24 cm roof eave overhangs, brick chimneys, sampled real roof colors, ceramic S-pan roof-tile bump normals, and per-pixel derivative bump-mapped brickwork, stone window sills, zinc rainwater downpipes, sheer curtains/blinds, and low-roughness sky-reflecting window glass.
  - **1024×1024 occupancy bitmask** preventing vegetation on buildings, roads, or water; places mapped OSM street trees, real forest canopy, trailside grass/heather tufts, Dutch red/white cycling bollards (*fietspaaltjes*), street lamps, and parallel-parked cars.
  - `O(1)` 12 m 2D wall-segment spatial hash for chase-camera wall collision + zero-CPU idle sleep when paused.
- **`src/profile.js` & `src/main.js` & `src/style.css`** — Interactive surface-colored elevation profile scrubber, frosted dark HUD, camera modes (`Rider 3D`, `Handlebar`, `Map`), visual styles (`Daylight`, `Golden`, `Slope X-Ray`), and drag-and-drop GPX loader.

## Next Ideas for Even Higher Realism

1. **Google Photorealistic 3D Tiles (`3d-tiles-renderer`) / Cesium Hybrid** — Stream actual oblique aerial photogrammetry meshes for a 20–45 m low-drone follow cam when a Google Maps Platform `Map Tiles API` key is supplied.
2. **NL 3D BAG LoD 2.2 Tile Streaming + AHN4 0.5 m LiDAR DTM** — Replace extruded OBB roofs in the Netherlands with exact LiDAR roof dormers (*dakkapellen*), step-gables, and sub-meter canal bank / dyke micro-relief.
3. **PBR Texture Atlases & glTF Assets** — Swap procedural canvas/GLSL textures for scanned 2K KTX2 PBR brick, cobblestone, bark, gravel, and glTF cyclist/vehicle assets with cascaded shadow maps (CSM).
