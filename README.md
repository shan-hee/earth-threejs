# Earth Infrastructure Globe

Three.js prototype based on the Sketchfab Earth GLB. The project keeps the globe rendering, country grouping, country raising, camera focus, server markers, and real-time sunlight behind a small public API.

## Start

```powershell
npm install
npm run dev
```

Open the local Vite URL shown in the terminal.

## Public API

The application instance is available as `window.earthGlobe` during prototyping.

```js
earthGlobe.selectCountry('CHN')
earthGlobe.focusServer('cn-beijing-01')
earthGlobe.resetView()
earthGlobe.setRotationEnabled(false)
earthGlobe.setTime(new Date())
earthGlobe.on('country:selected', event => {})
earthGlobe.on('server:focused', event => {})
```

The public API is intentionally organized around country groups. A group can contain several geographic feature parts, so islands and separated territories can raise together.

## Data

- `public/assets/earth_rotation_interaction_demo.glb` contains the original earth, clouds, animations, calibrated boundary objects, raised China group demo, and server icon meshes.
- `public/assets/countries.geojson` supplies geographic picking surfaces for every feature.
- `public/assets/country_groups.json` maps multiple feature names into one interaction group. China currently contains `China` and `Taiwan` as requested for the interaction behavior.
- `public/assets/servers_demo.json` contains server marker records.

## Interaction model

The visible country lines remain display geometry. Invisible country surface meshes generated from GeoJSON handle picking. This separates visual boundaries from interaction geometry and avoids requiring every country to be baked into the large GLB.

The camera uses a cubic ease-in-out trajectory and updates `OrbitControls.target` together with the camera position. The country surface animation interpolates each vertex from the globe surface to its raised position.

## Next extension points

- Replace demo server records with the project API.
- Add more multi-part country groups to `country_groups.json`.
- Replace the demo server boxes with a dedicated icon GLB or SVG sprite.
- Add country detail panels through the event bus.
- Move the Draco decoder to a local static directory for offline deployments.
