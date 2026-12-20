import json
import math
import os
import re
import sys
from pathlib import Path

import bpy
from mathutils import Vector
from mathutils.geometry import tessellate_polygon


ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / 'public' / 'assets'
GEOJSON_PATH = ASSETS / 'countries.geojson'
GROUPS_PATH = ASSETS / 'country_groups.json'
ORIGINAL_GLB = ASSETS / 'earth_rotation_interaction_demo.glb'
CLEAN_GLB = ASSETS / 'earth_rotation_clean.glb'
OVERLAY_GLB = ASSETS / 'country_overlays.glb'
BLEND_PATH = ROOT / 'blender' / 'country_overlays.blend'

SEAM_OFFSET = -172.8
SURFACE_RADIUS = 1.006
BOTTOM_RADIUS = 1.0
MAX_EDGE = math.radians(6.0)


def unit_vector(longitude, latitude):
    lon = math.radians(longitude + SEAM_OFFSET)
    lat = math.radians(latitude)
    cos_lat = math.cos(lat)
    return Vector((cos_lat * math.cos(lon), cos_lat * math.sin(lon), math.sin(lat)))


def vector_to_lon_lat(vector, expected_longitude=0.0):
    vector = vector.normalized()
    longitude = math.degrees(math.atan2(vector.y, vector.x)) - SEAM_OFFSET
    latitude = math.degrees(math.asin(max(-1.0, min(1.0, vector.z))))
    while longitude - expected_longitude > 180.0:
        longitude -= 360.0
    while longitude - expected_longitude < -180.0:
        longitude += 360.0
    return (longitude, latitude)


def clean_ring(ring):
    points = []
    previous_longitude = None
    for raw_longitude, latitude in ring:
        longitude = float(raw_longitude)
        latitude = float(latitude)
        if abs(abs(latitude) - 90.0) < 1e-7 and previous_longitude is not None:
            longitude = previous_longitude
        elif previous_longitude is not None:
            while longitude - previous_longitude > 180.0:
                longitude -= 360.0
            while longitude - previous_longitude < -180.0:
                longitude += 360.0
        point = (longitude, latitude)
        if not points or point != points[-1]:
            points.append(point)
        previous_longitude = longitude
    if len(points) > 2 and points[0] == points[-1]:
        points.pop()
    return points


def point_key(point):
    vector = unit_vector(*point)
    return ','.join(f'{value:.9f}' for value in vector)


def edge_key(a, b):
    first = point_key(a)
    second = point_key(b)
    return f'{first}|{second}' if first < second else f'{second}|{first}'


def spherical_midpoint(a, b):
    midpoint = (unit_vector(*a) + unit_vector(*b)).normalized()
    return vector_to_lon_lat(midpoint, (a[0] + b[0]) / 2.0)


def edge_length(a, b):
    return unit_vector(*a).angle(unit_vector(*b))


def refine_conforming(triangles):
    midpoint_cache = {}

    def midpoint_for_edge(a, b):
        key = edge_key(a, b)
        if key not in midpoint_cache:
            midpoint_cache[key] = spherical_midpoint(a, b)
        return midpoint_cache[key]

    triangles = list(triangles)
    for _ in range(10):
        requested = set()
        for a, b, c in triangles:
            lengths = [edge_length(a, b), edge_length(b, c), edge_length(c, a)]
            longest = max(lengths)
            if longest > MAX_EDGE:
                index = lengths.index(longest)
                requested.add(edge_key((a, b, c)[index], (b, c, a)[index]))
        if not requested:
            break

        refined = []
        for a, b, c in triangles:
            edges = [edge_key(a, b), edge_key(b, c), edge_key(c, a)]
            marked = sum(key in requested for key in edges)
            if not marked:
                refined.append((a, b, c))
                continue
            if marked > 1:
                ab = midpoint_for_edge(a, b)
                bc = midpoint_for_edge(b, c)
                ca = midpoint_for_edge(c, a)
                refined.extend(((a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca)))
            elif edges[0] in requested:
                ab = midpoint_for_edge(a, b)
                refined.extend(((a, ab, c), (ab, b, c)))
            elif edges[1] in requested:
                bc = midpoint_for_edge(b, c)
                refined.extend(((a, b, bc), (a, bc, c)))
            else:
                ca = midpoint_for_edge(c, a)
                refined.extend(((a, b, ca), (ca, b, c)))
        triangles = refined
    return triangles


def project_ring(ring, center):
    reference = center.normalized()
    helper = Vector((1.0, 0.0, 0.0)) if abs(reference.z) > 0.9 else Vector((0.0, 0.0, 1.0))
    east = helper.cross(reference).normalized()
    north = reference.cross(east).normalized()
    projected = []
    for point in ring:
        direction = unit_vector(*point)
        denominator = max(0.05, direction.dot(reference))
        projected.append(Vector((direction.dot(east) / denominator, direction.dot(north) / denominator, 0.0)))
    return projected


def triangulate_polygon(polygon):
    contour = clean_ring(polygon[0])
    holes = [clean_ring(ring) for ring in polygon[1:]]
    holes = [ring for ring in holes if len(ring) >= 3]
    if len(contour) < 3:
        return [], []
    flat = [contour, *holes]
    all_points = [point for ring in flat for point in ring]
    center = Vector()
    for point in all_points:
        center += unit_vector(*point)
    center.normalize()
    projected = [project_ring(ring, center) for ring in flat]
    projected_flat = [point for ring in projected for point in ring]
    try:
        tessellated = tessellate_polygon(projected)
    except Exception as error:
        print(f'Could not triangulate polygon: {error}', file=sys.stderr)
        return [], []
    source_triangles = []
    for triangle in tessellated:
        source_triangles.append(tuple(all_points[index] for index in triangle))
    return all_points, refine_conforming(source_triangles)


def create_material():
    material = bpy.data.materials.new('Country overlay orange')
    material.diffuse_color = (1.0, 0.32, 0.055, 1.0)
    material.use_nodes = True
    bsdf = material.node_tree.nodes.get('Principled BSDF')
    if bsdf:
        bsdf.inputs['Base Color'].default_value = (1.0, 0.32, 0.055, 1.0)
        bsdf.inputs['Roughness'].default_value = 0.65
        bsdf.inputs['Metallic'].default_value = 0.0
    return material


def safe_name(value):
    return re.sub(r'[^\w.-]+', '_', value, flags=re.UNICODE).strip('_') or 'Unknown'


def make_mesh(object_name, vertices, faces, material, metadata):
    if not vertices or not faces:
        return None
    mesh = bpy.data.meshes.new(f'{object_name}Mesh')
    mesh.from_pydata(vertices, [], faces)
    # Clean zero-length edges and other invalid index data before glTF export.
    # This is especially important for the Antarctic cap, whose source ring
    # contains many samples that converge on one spherical pole.
    mesh.validate(verbose=False, clean_customdata=True)
    mesh.update()
    mesh.materials.append(material)
    object_data = bpy.data.objects.new(object_name, mesh)
    bpy.context.collection.objects.link(object_data)
    for key, value in metadata.items():
        object_data[key] = value
    return object_data


def add_feature_mesh(feature, group_id, material):
    properties = feature.get('properties') or {}
    name = properties.get('name') or 'Unknown'
    iso = properties.get('ISO3166-1-Alpha-3') or ''
    top_vertices = []
    bottom_vertices = []
    top_faces = []
    bottom_faces = []
    wall_vertices = []
    wall_faces = []
    top_indices = {}
    bottom_indices = {}
    wall_indices = {}

    def add_vertex(vertices, point, radius):
        vector = unit_vector(*point) * radius
        index = len(vertices)
        vertices.append(tuple(vector))
        return index

    def top_index(point):
        key = point_key(point)
        if key not in top_indices:
            top_indices[key] = add_vertex(top_vertices, point, SURFACE_RADIUS)
        return top_indices[key]

    def bottom_index(point):
        key = point_key(point)
        if key not in bottom_indices:
            bottom_indices[key] = add_vertex(bottom_vertices, point, BOTTOM_RADIUS)
        return bottom_indices[key]

    def wall_index(point, top):
        key = f'{point_key(point)}::{"top" if top else "bottom"}'
        if key not in wall_indices:
            wall_indices[key] = add_vertex(wall_vertices, point, SURFACE_RADIUS if top else BOTTOM_RADIUS)
        return wall_indices[key]

    def is_degenerate_triangle(points):
        keys = [point_key(point) for point in points]
        if len(set(keys)) < 3:
            return True
        a, b, c = (unit_vector(*point) for point in points)
        return (b - a).cross(c - a).length_squared < 1e-20

    polygons = feature.get('geometry', {}).get('coordinates') or []
    if feature.get('geometry', {}).get('type') == 'Polygon':
        polygons = [polygons]
    for polygon in polygons:
        contour = clean_ring(polygon[0]) if polygon else []
        holes = [clean_ring(ring) for ring in polygon[1:]] if len(polygon) > 1 else []
        holes = [ring for ring in holes if len(ring) >= 3]
        is_antarctic_cap = name == 'Antarctica' and any(abs(point[1] + 90.0) < 1e-7 for point in contour)
        # The Natural Earth Antarctica ring contains a full run of duplicate
        # longitude samples at latitude -90. A planar tessellator sees that
        # run as a degenerate edge and can emit a huge diagonal triangle. The
        # actual boundary is the coastline, with one shared south-pole vertex
        # as the center of a geographic triangle fan.
        coastline = [point for point in contour if abs(point[1] + 90.0) >= 1e-7]
        polygon_rings = [coastline, *holes] if is_antarctic_cap else [contour, *holes]
        all_points = polygon_rings
        flat = [point for ring in all_points for point in ring]
        if len(contour) < 3:
            continue
        if is_antarctic_cap:
            # The main Natural Earth Antarctica polygon is a coastline
            # followed by duplicate south-pole samples. The reliable cap is a
            # direct geographic fan from every shoreline segment to one shared
            # pole. A planar tessellator sees the +/-180° seam as a long edge
            # and can create a false diagonal across the whole continent.
            pole = (0.0, -90.0)
            source_triangles = [
                (pole, coastline[index], coastline[(index + 1) % len(coastline)])
                for index in range(len(coastline))
            ]
        else:
            center = Vector()
            for point in flat:
                center += unit_vector(*point)
            center.normalize()
            projected = [project_ring(ring, center) for ring in all_points]
            try:
                tessellated = tessellate_polygon(projected)
            except Exception as error:
                print(f'Could not triangulate {name}: {error}', file=sys.stderr)
                continue
            # Refine the complete triangulation in one pass. Refining each
            # source triangle independently creates T-junctions along shared
            # edges. Those mismatched edges become thin diagonal leaks.
            source_triangles = [tuple(flat[index] for index in triangle) for triangle in tessellated]
        refined_triangles = source_triangles if is_antarctic_cap else refine_conforming(source_triangles)
        for refined in refined_triangles:
            if is_degenerate_triangle(refined):
                continue
            top_triangle = tuple(top_index(point) for point in refined)
            top_faces.append(top_triangle)
            bottom_triangle = tuple(bottom_index(point) for point in refined)
            bottom_faces.append((bottom_triangle[2], bottom_triangle[1], bottom_triangle[0]))
        for ring in ([coastline] if is_antarctic_cap else all_points):
            if len(ring) < 2:
                continue
            for index, point in enumerate(ring):
                next_point = ring[(index + 1) % len(ring)]
                b0 = wall_index(point, False)
                b1 = wall_index(next_point, False)
                t0 = wall_index(point, True)
                t1 = wall_index(next_point, True)
                wall_faces.append((b0, b1, t1))
                wall_faces.append((b0, t1, t0))

    if not top_vertices or not top_faces:
        return []
    base_name = f'CountrySurface_{iso or safe_name(name)}_{safe_name(name)}'
    metadata = {
        'country_name': name,
        'country_iso_a3': iso,
        'country_group_id': group_id,
        'raise_height': 0.044,
        'source': 'countries.geojson prebuilt country surface'
    }
    top = make_mesh(f'{base_name}_Top', top_vertices, top_faces, material, {**metadata, 'surface_role': 'top'})
    bottom = make_mesh(f'{base_name}_Bottom', bottom_vertices, bottom_faces, material, {**metadata, 'surface_role': 'bottom'})
    wall = make_mesh(f'{base_name}_Walls', wall_vertices, wall_faces, material, {**metadata, 'surface_role': 'walls'})
    return [object_data for object_data in (top, bottom, wall) if object_data]


def build_overlays():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    with GEOJSON_PATH.open('r', encoding='utf-8') as handle:
        geojson = json.load(handle)
    with GROUPS_PATH.open('r', encoding='utf-8') as handle:
        groups = json.load(handle).get('groups', {})
    feature_groups = {}
    for group_id, group in groups.items():
        for member in group.get('members', []):
            feature_groups[member] = group_id
    material = create_material()
    collection = bpy.data.collections.new('CountryOverlays')
    bpy.context.scene.collection.children.link(collection)
    created = 0
    for feature in geojson.get('features', []):
        properties = feature.get('properties') or {}
        name = properties.get('name') or 'Unknown'
        iso = properties.get('ISO3166-1-Alpha-3') or ''
        group_id = feature_groups.get(name) or (iso if iso and iso != '-99' else name)
        objects = add_feature_mesh(feature, group_id, material)
        for object_data in objects:
            for old_collection in list(object_data.users_collection):
                old_collection.objects.unlink(object_data)
            collection.objects.link(object_data)
            created += 1
    print(f'Created {created} country overlay objects')
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_PATH))
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.export_scene.gltf(
        filepath=str(OVERLAY_GLB),
        export_format='GLB',
        use_selection=True,
        export_apply=True,
        export_extras=True,
        export_materials='EXPORT',
        export_animations=False,
        export_lights=False,
        export_cameras=False,
        export_draco_mesh_compression_enable=True,
        export_draco_mesh_compression_level=6,
    )


def clean_base():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(ORIGINAL_GLB))
    remove = []
    for object_data in list(bpy.data.objects):
        if object_data.name.startswith('Server_') or object_data.name.startswith('RaisedCountry_'):
            remove.append(object_data)
    for object_data in remove:
        bpy.data.objects.remove(object_data, do_unlink=True)
    print(f'Removed {len(remove)} server/raised objects from clean base')
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.export_scene.gltf(
        filepath=str(CLEAN_GLB),
        export_format='GLB',
        use_selection=True,
        export_apply=True,
        export_extras=True,
        export_materials='EXPORT',
        export_animations=True,
        export_lights=True,
        export_cameras=True,
        export_draco_mesh_compression_enable=True,
        export_draco_mesh_compression_level=6,
    )


if __name__ == '__main__':
    build_overlays()
    clean_base()
