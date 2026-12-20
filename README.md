# Earth Infrastructure Globe

A Three.js globe prototype based on the Sketchfab Earth GLB. The application combines a day and night globe, geographic country picking, holographic country boundaries, animated country particles, server markers, camera focus, and a small browser API.

## Requirements

- Node.js 18 or newer
- npm
- Blender 5.2 is optional and only required when rebuilding the generated country assets

## Start the application

```bash
npm install
npm run dev
```

Open the local Vite URL shown in the terminal.

Create a production build with:

```bash
npm run build
```

## Browser API

The application instance is exposed as `window.earthGlobe` during development.

```js
earthGlobe.selectCountry('CHN')
earthGlobe.focusServer('cn-beijing-01')
earthGlobe.resetView()
earthGlobe.setRotationEnabled(false)
earthGlobe.setTime(new Date())
earthGlobe.on('country:selected', event => {})
earthGlobe.on('server:focused', event => {})
```

Country selection uses group IDs from `country_groups.json`. A group can contain multiple GeoJSON features, including islands and separated territory parts.

For visual checks and deep links, a country group can also be selected from the URL:

```text
http://localhost:5173/?select=CHN
http://localhost:5173/?select=MNG
http://localhost:5173/?select=ATA
```

## Project layout

```text
src/
  core/                 Globe runtime, geographic geometry, events, easing
  main.js               Application bootstrap and browser API wiring
  styles.css            Application layout
public/assets/
  earth_rotation_clean.glb
  earth_rotation_interaction_demo.glb
  country_overlays.glb
  countries.geojson
  country_groups.json
  servers_demo.json
blender/
  build_country_assets.py
  country_overlays.blend
```

## Rendering model

The Earth GLB supplies the globe surface, texture, cloud layer, animations, and server objects. GeoJSON supplies country picking geometry and geographic boundaries.

When a country is selected, the visible highlight uses three layers.

- A two-pass holographic boundary line
- A fine animated particle cloud sampled from the country surface
- A low-opacity dark projection mask for ordinary countries

Antarctica intentionally skips the filled mask because a polar fill can expose radial depth artifacts at grazing angles. It uses the boundary and particle layers directly.

The country surface mesh remains available for picking, while the visible highlight avoids raising a solid country shell. This keeps dateline and polar triangulation issues out of the main visual path.

## Rebuild Blender assets

Run this command from the repository root with Blender 5.2 available on `PATH`:

```bash
blender --background --python blender/build_country_assets.py
```

The script reads the GeoJSON and source Earth asset, then writes the generated GLB and Blender file into the repository asset directories. The generated files are part of the repository because the browser loads them directly.

## Data files

- `countries.geojson` contains the geographic features used for picking, boundaries, and particle sampling.
- `country_groups.json` maps geographic feature names to application country groups.
- `servers_demo.json` contains demo server marker records.

## Notes for deployment

The current loader uses the public Draco decoder URL from Google. A production deployment that must work offline should serve a local Draco decoder directory and update the loader path in `src/core/GlobeApp.js`.
