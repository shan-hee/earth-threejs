import * as THREE from 'three';

export const GLB_SEAM_OFFSET_DEGREES = -172.8;

export function lonLatToUnitVector(longitude, latitude, radius = 1) {
  const lon = THREE.MathUtils.degToRad(longitude) + THREE.MathUtils.degToRad(GLB_SEAM_OFFSET_DEGREES);
  const lat = THREE.MathUtils.degToRad(latitude);
  const cosLat = Math.cos(lat);
  // Blender authored the globe in Z-up coordinates. GLTFLoader exposes the
  // exported mesh in glTF Y-up coordinates, where (x, y, z) becomes
  // (x, z, -y). Generated GeoJSON surfaces must use that same local basis.
  const blenderX = radius * cosLat * Math.cos(lon);
  const blenderY = radius * cosLat * Math.sin(lon);
  const blenderZ = radius * Math.sin(lat);
  return new THREE.Vector3(blenderX, blenderZ, -blenderY);
}

/**
 * Convert the local glTF Y-up vector back to the GeoJSON longitude/latitude
 * convention used by the country data. The inverse is kept here beside
 * lonLatToUnitVector so picking and rendering share the same seam and axes.
 */
export function unitVectorToLonLat(vector) {
  const normalized = vector.clone().normalize();
  const blenderX = normalized.x;
  const blenderY = -normalized.z;
  const blenderZ = normalized.y;
  const longitude = THREE.MathUtils.radToDeg(Math.atan2(blenderY, blenderX))
    - GLB_SEAM_OFFSET_DEGREES;
  const latitude = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(blenderZ, -1, 1)));
  return [longitude, latitude];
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

function pointInRing(longitude, latitude, ring) {
  if (!ring || ring.length < 3) return false;
  // Unwrap the ring around the test longitude. This handles countries that
  // cross the ±180° seam without a special dateline branch.
  const points = ring.map(([rawLongitude, rawLatitude]) => {
    let unwrapped = Number(rawLongitude);
    while (unwrapped - longitude > 180) unwrapped -= 360;
    while (unwrapped - longitude < -180) unwrapped += 360;
    return [unwrapped, Number(rawLatitude)];
  });
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) {
    const [x1, y1] = points[index];
    const [x2, y2] = points[previous];
    const intersects = ((y1 > latitude) !== (y2 > latitude))
      && longitude < ((x2 - x1) * (latitude - y1)) / ((y2 - y1) || Number.EPSILON) + x1;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Return true when a GeoJSON feature contains the supplied geographic point. */
export function featureContainsLonLat(feature, longitude, latitude) {
  for (const polygon of featurePolygons(feature)) {
    const [outer, ...holes] = polygon;
    if (!pointInRing(longitude, latitude, outer)) continue;
    if (holes.some(ring => pointInRing(longitude, latitude, ring))) continue;
    return true;
  }
  return false;
}

export function buildFeatureGeometry(feature, surfaceRadius = 1.006, raisedRadius = 1.034, adaptive = true) {
  const positions = [];
  const raisedPositions = [];
  const indices = [];

  // A planar triangulation is useful for finding the inside of a GeoJSON
  // polygon, but its long diagonals become visibly wrong when their endpoints
  // are placed directly on a globe. Subdivide those triangles until every
  // spherical edge is short enough to follow the surface closely.
  const maxSphericalEdge = THREE.MathUtils.degToRad(6);

  const cleanRing = ring => {
    if (!ring?.length) return [];
    const points = [];
    let previousLongitude = null;
    for (const [rawLongitude, latitude] of ring) {
      let longitude = rawLongitude;

      // GeoJSON encodes the south pole as many points at latitude -90 with
      // different longitudes. They are the same point on a sphere. Keep the
      // current unwrapped longitude for the first pole point and collapse the
      // rest into it so earcut cannot create a fan of degenerate triangles.
      if (Math.abs(Math.abs(latitude) - 90) < 1e-7 && previousLongitude !== null) {
        longitude = previousLongitude;
      } else if (previousLongitude !== null) {
        while (longitude - previousLongitude > 180) longitude -= 360;
        while (longitude - previousLongitude < -180) longitude += 360;
      }

      const point = new THREE.Vector2(longitude, latitude);
      const previous = points[points.length - 1];
      if (!previous || !previous.equals(point)) points.push(point);
      previousLongitude = longitude;
    }
    if (points.length > 2 && points[0].equals(points[points.length - 1])) points.pop();
    return points;
  };

  const pointKey = point => {
    // Use the spherical position as the cache key. This merges equivalent
    // coordinates at the dateline and at either pole even when their GeoJSON
    // longitude values differ.
    const unit = lonLatToUnitVector(point.x, point.y).normalize();
    return `${unit.x.toFixed(9)},${unit.y.toFixed(9)},${unit.z.toFixed(9)}`;
  };
  const vertexCache = new Map();
  const addVertex = point => {
    const key = pointKey(point);
    const existing = vertexCache.get(key);
    if (existing !== undefined) return existing;
    const base = lonLatToUnitVector(point.x, point.y, surfaceRadius);
    const raised = lonLatToUnitVector(point.x, point.y, raisedRadius);
    const index = positions.length / 3;
    positions.push(base.x, base.y, base.z);
    raisedPositions.push(raised.x, raised.y, raised.z);
    vertexCache.set(key, index);
    return index;
  };

  const sphericalEdgeLength = (a, b) => {
    const va = lonLatToUnitVector(a.x, a.y);
    const vb = lonLatToUnitVector(b.x, b.y);
    return va.angleTo(vb);
  };

  const sphericalMidpoint = (a, b) => {
    const va = lonLatToUnitVector(a.x, a.y);
    const vb = lonLatToUnitVector(b.x, b.y);
    const midpoint = va.add(vb).normalize();
    let longitude = THREE.MathUtils.radToDeg(Math.atan2(-midpoint.z, midpoint.x))
      - GLB_SEAM_OFFSET_DEGREES;
    const latitude = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(midpoint.y, -1, 1)));
    const expectedLongitude = (a.x + b.x) / 2;
    while (longitude - expectedLongitude > 180) longitude -= 360;
    while (longitude - expectedLongitude < -180) longitude += 360;
    return new THREE.Vector2(longitude, latitude);
  };

  const projectRingToTangentPlane = (ring, center) => {
    // Triangulating raw longitude/latitude coordinates distorts polar and
    // dateline-spanning countries. Project each component onto a local
    // gnomonic tangent plane first, then map the resulting triangles back to
    // the sphere. The projection is valid because each country component is
    // smaller than a hemisphere.
    const reference = center.clone().normalize();
    const helper = Math.abs(reference.y) > 0.9
      ? new THREE.Vector3(1, 0, 0)
      : new THREE.Vector3(0, 1, 0);
    const east = helper.clone().cross(reference).normalize();
    const north = reference.clone().cross(east).normalize();
    return ring.map(point => {
      const direction = lonLatToUnitVector(point.x, point.y).normalize();
      const denominator = Math.max(0.05, direction.dot(reference));
      return new THREE.Vector2(
        direction.dot(east) / denominator,
        direction.dot(north) / denominator
      );
    });
  };

  const edgeKey = (a, b) => {
    const first = pointKey(a);
    const second = pointKey(b);
    return first < second ? `${first}|${second}` : `${second}|${first}`;
  };
  const midpointCache = new Map();
  const midpointForEdge = (a, b) => {
    const key = edgeKey(a, b);
    let midpoint = midpointCache.get(key);
    if (!midpoint) {
      midpoint = sphericalMidpoint(a, b);
      midpointCache.set(key, midpoint);
    }
    return midpoint;
  };

  const addTriangle = (a, b, c) => {
    // A polar GeoJSON ring can still contain two coordinates that collapse to
    // the same point on the sphere after longitude unwrapping. Do not send a
    // zero-area triangle to WebGL. It creates undefined rasterization at the
    // Antarctic cap and is also rejected by Blender's glTF exporter.
    const first = pointKey(a);
    const second = pointKey(b);
    const third = pointKey(c);
    if (first === second || second === third || third === first) return;
    const va = lonLatToUnitVector(a);
    const vb = lonLatToUnitVector(b);
    const vc = lonLatToUnitVector(c);
    const area = vb.clone().sub(va).cross(vc.clone().sub(va)).lengthSq();
    if (area < 1e-20) return;
    indices.push(addVertex(a), addVertex(b), addVertex(c));
  };

  // Refining each triangle independently creates T-junctions. On a curved
  // surface a coarse chord and two finer chords do not cover the same area,
  // which is the source of the long cracks seen over Russia. Refine the
  // planar triangulation in passes and split every triangle that owns a
  // requested edge in the same pass. This keeps shared edges conforming while
  // retaining adaptive refinement for the few long source triangles.
  const addConformingTriangles = baseTriangles => {
    let triangles = baseTriangles;
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const requestedEdges = new Set();
      for (const [a, b, c] of triangles) {
        const lengths = [
          sphericalEdgeLength(a, b),
          sphericalEdgeLength(b, c),
          sphericalEdgeLength(c, a)
        ];
        const longest = Math.max(...lengths);
        if (longest > maxSphericalEdge) {
          const edgeIndex = lengths.indexOf(longest);
          requestedEdges.add(edgeKey(
            [a, b, c][edgeIndex],
            [b, c, a][edgeIndex]
          ));
        }
      }
      if (!requestedEdges.size) break;

      const nextTriangles = [];
      for (const [a, b, c] of triangles) {
        const edges = [edgeKey(a, b), edgeKey(b, c), edgeKey(c, a)];
        const marked = edges.reduce((count, key) => count + (requestedEdges.has(key) ? 1 : 0), 0);
        if (!marked) {
          nextTriangles.push([a, b, c]);
          continue;
        }

        // A red split is used when more than one edge is requested. It avoids
        // introducing a new hanging edge while neighboring triangles catch up.
        if (marked > 1) {
          const ab = midpointForEdge(a, b);
          const bc = midpointForEdge(b, c);
          const ca = midpointForEdge(c, a);
          nextTriangles.push(
            [a, ab, ca],
            [ab, b, bc],
            [ca, bc, c],
            [ab, bc, ca]
          );
          continue;
        }

        if (requestedEdges.has(edges[0])) {
          const ab = midpointForEdge(a, b);
          nextTriangles.push([a, ab, c], [ab, b, c]);
        } else if (requestedEdges.has(edges[1])) {
          const bc = midpointForEdge(b, c);
          nextTriangles.push([a, b, bc], [a, bc, c]);
        } else {
          const ca = midpointForEdge(c, a);
          nextTriangles.push([a, b, ca], [ca, b, c]);
        }
      }
      triangles = nextTriangles;
    }
    for (const [a, b, c] of triangles) addTriangle(a, b, c);
  };

  for (const polygon of featurePolygons(feature)) {
    const contour = cleanRing(polygon[0]);
    const holes = (polygon.slice(1) || []).map(cleanRing).filter(ring => ring.length >= 3);
    const isAntarcticCap = feature?.properties?.name === 'Antarctica'
      && contour.some(point => Math.abs(point.y + 90) < 1e-7);
    const coastline = contour.filter(point => Math.abs(point.y + 90) >= 1e-7);
    const polygonRings = isAntarcticCap ? [coastline, ...holes] : [contour, ...holes];
    const flat = polygonRings.flat();
    if (flat.length < 3) continue;
    if (isAntarcticCap) {
      // The Natural Earth Antarctica polygon is a coastline followed by a
      // run of duplicate south-pole coordinates. Once those pole samples are
      // removed, the only stable triangulation is the geographic one. Every
      // shoreline segment gets one triangle to the same pole vertex. Using a
      // tangent-plane earcut here makes the first and last points at +/-180°
      // look different to the tessellator and creates a false diagonal across
      // the cap. Keep this cap unrefined so every triangle shares the exact
      // same pole and there can be no T-junction or crack inside it.
      const pole = new THREE.Vector2(0, -90);
      const sourceTriangles = [];
      for (let index = 0; index < coastline.length; index += 1) {
        const next = coastline[(index + 1) % coastline.length];
        sourceTriangles.push([pole, coastline[index], next]);
      }
      addConformingTriangles(sourceTriangles);
      continue;
    }
    const componentCenter = flat.reduce(
      (sum, point) => sum.add(lonLatToUnitVector(point.x, point.y)),
      new THREE.Vector3()
    ).normalize();
    const projected = [
      projectRingToTangentPlane(contour, componentCenter),
      ...holes.map(ring => projectRingToTangentPlane(ring, componentCenter))
    ];
    let triangles;
    try {
      triangles = THREE.ShapeUtils.triangulateShape(projected[0], projected.slice(1));
    } catch (error) {
      console.warn('Could not triangulate country polygon', feature?.properties?.name, error);
      continue;
    }
    const baseTriangles = triangles.map(triangle => [
      flat[triangle[0]],
      flat[triangle[1]],
      flat[triangle[2]]
    ]);
    if (adaptive) {
      addConformingTriangles(baseTriangles);
    } else {
      for (const [a, b, c] of baseTriangles) addTriangle(a, b, c);
    }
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
  if (mesh.material?.lights) geometry.computeVertexNormals();
}

/** Return the geographic rings used by a country hologram outline. */
export function featureBoundaryRings(feature, radius = 1.018) {
  const rings = [];
  const isAntarctica = feature?.properties?.name === 'Antarctica';
  for (const polygon of featurePolygons(feature)) {
    for (const originalRing of polygon) {
      const ring = [];
      let previous = null;
      for (const [longitude, latitude] of originalRing || []) {
        // Natural Earth closes Antarctica with a long run of coincident south
        // pole samples. They are a data artifact, rather than a visible line.
        if (isAntarctica && Math.abs(latitude + 90) < 1e-7) continue;
        const point = lonLatToUnitVector(longitude, latitude, radius);
        if (!previous || point.distanceToSquared(previous) > 1e-12) ring.push(point);
        previous = point;
      }
      if (ring.length >= 2) rings.push(ring);
    }
  }
  return rings;
}

/** Sample a surface mesh into a lightweight point cloud for country content. */
export function sampleParticleGeometry(sourceGeometry, count = 1800, radius = 1.02) {
  const position = sourceGeometry?.getAttribute('position');
  const index = sourceGeometry?.index;
  if (!position || !index || index.count < 3) return new THREE.BufferGeometry();
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const phases = new Float32Array(count);
  const seeds = new Float32Array(count);
  const triangleCount = Math.floor(index.count / 3);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const point = new THREE.Vector3();
  for (let i = 0; i < count; i += 1) {
    const triangle = Math.floor(Math.random() * triangleCount) * 3;
    a.fromBufferAttribute(position, index.getX(triangle));
    b.fromBufferAttribute(position, index.getX(triangle + 1));
    c.fromBufferAttribute(position, index.getX(triangle + 2));
    const u = Math.random();
    const v = Math.random();
    const root = Math.sqrt(u);
    point.copy(a).multiplyScalar(1 - root)
      .addScaledVector(b, root * (1 - v))
      .addScaledVector(c, root * v)
      .normalize();
    // Break up triangulation-aligned rows while keeping the particle cloud on
    // the same country surface. The displacement is deliberately sub-pixel
    // at globe scale, so it softens the sampling pattern without leaking over
    // the hologram boundary.
    const tangent = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5);
    tangent.addScaledVector(point, -point.dot(tangent)).normalize();
    point.addScaledVector(tangent, (Math.random() - 0.5) * 0.012).normalize().multiplyScalar(radius);
    positions[i * 3] = point.x;
    positions[i * 3 + 1] = point.y;
    positions[i * 3 + 2] = point.z;
    // Match the reference effect's fine one-pixel particle scale. The shader
    // applies perspective sizing, so keeping this range narrow avoids blobs.
    sizes[i] = 0.55 + Math.random() * 0.7;
    phases[i] = Math.random();
    seeds[i] = Math.random();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('aSize', new THREE.Float32BufferAttribute(sizes, 1));
  geometry.setAttribute('aPhase', new THREE.Float32BufferAttribute(phases, 1));
  geometry.setAttribute('aSeed', new THREE.Float32BufferAttribute(seeds, 1));
  return geometry;
}
