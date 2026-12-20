import * as THREE from 'three';

export const GLB_SEAM_OFFSET_DEGREES = -172.8;

export function lonLatToUnitVector(longitude, latitude, radius = 1) {
  const lon = THREE.MathUtils.degToRad(longitude) + THREE.MathUtils.degToRad(GLB_SEAM_OFFSET_DEGREES);
  const lat = THREE.MathUtils.degToRad(latitude);
  const cosLat = Math.cos(lat);
  // Blender authored the source globe in Z-up coordinates. The GLB exporter
  // converted its vertex data to glTF / Three.js Y-up coordinates, where
  // (x, y, z)_blender becomes (x, z, -y)_gltf. Generated GeoJSON surfaces
  // must use the same conversion as the exported country boundaries.
  const blenderX = radius * cosLat * Math.cos(lon);
  const blenderY = radius * cosLat * Math.sin(lon);
  const blenderZ = radius * Math.sin(lat);
  return new THREE.Vector3(blenderX, blenderZ, -blenderY);
}

export function featurePolygons(feature) {
  const geometry = feature?.geometry;
  if (!geometry) return [];
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

export function featureCenter(feature) {
  const points = [];
  for (const polygon of featurePolygons(feature)) {
    for (const ring of polygon) {
      for (const [lon, lat] of ring) points.push([lon, lat]);
    }
  }
  if (!points.length) return new THREE.Vector3(1, 0, 0);
  const sum = points.reduce((acc, [lon, lat]) => acc.add(lonLatToUnitVector(lon, lat)), new THREE.Vector3());
  return sum.normalize();
}

export function buildFeatureGeometry(feature, surfaceRadius = 1.006, raisedRadius = 1.034) {
  const positions = [];
  const raisedPositions = [];
  const indices = [];
  let vertexOffset = 0;

  for (const polygon of featurePolygons(feature)) {
    const contour = (polygon[0] || []).map(([lon, lat]) => new THREE.Vector2(lon, lat));
    const holes = (polygon.slice(1) || []).map(ring => ring.map(([lon, lat]) => new THREE.Vector2(lon, lat)));
    const flat = [contour, ...holes].flat();
    if (flat.length < 3) continue;
    let triangles;
    try {
      triangles = THREE.ShapeUtils.triangulateShape(contour, holes);
    } catch (error) {
      console.warn('Could not triangulate country polygon', feature?.properties?.name, error);
      continue;
    }
    for (const point of flat) {
      const base = lonLatToUnitVector(point.x, point.y, surfaceRadius);
      const raised = lonLatToUnitVector(point.x, point.y, raisedRadius);
      positions.push(base.x, base.y, base.z);
      raisedPositions.push(raised.x, raised.y, raised.z);
    }
    for (const triangle of triangles) {
      indices.push(vertexOffset + triangle[0], vertexOffset + triangle[1], vertexOffset + triangle[2]);
    }
    vertexOffset += flat.length;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.userData.basePositions = Float32Array.from(positions);
  geometry.userData.raisedPositions = Float32Array.from(raisedPositions);
  return geometry;
}

export function setRaisedProgress(mesh, progress) {
  const geometry = mesh.geometry;
  const position = geometry.getAttribute('position');
  const base = geometry.userData.basePositions;
  const raised = geometry.userData.raisedPositions;
  if (!base || !raised) return;
  const t = THREE.MathUtils.clamp(progress, 0, 1);
  for (let i = 0; i < position.array.length; i++) {
    position.array[i] = THREE.MathUtils.lerp(base[i], raised[i], t);
  }
  position.needsUpdate = true;
  geometry.computeVertexNormals();
}
