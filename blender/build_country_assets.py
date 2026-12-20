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


def add_feature_mesh(feature, group_id, material):
    properties = feature.get('properties') or {}
    name = properties.get('name') or 'Unknown'
    iso = properties.get('ISO3166-1-Alpha-3') or ''
    vertices = []
    faces = []
    top_indices = {}
    bottom_indices = {}

    def add_vertex(point, radius):
        vector = unit_vector(*point) * radius
        index = len(vertices)
        vertices.append(tuple(vector))
        return index

    def top_index(point):
        key = point_key(point)
        if key not in top_indices:
            top_indices[key] = add_vertex(point, SURFACE_RADIUS)
        return top_indices[key]

    def bottom_index(point):
        key = point_key(point)
        if key not in bottom_indices:
            bottom_indices[key] = add_vertex(point, BOTTOM_RADIUS)
        return bottom_indices[key]

    polygons = feature.get('geometry', {}).get('coordinates') or []
    if feature.get('geometry', {}).get('type') == 'Polygon':
        polygons = [polygons]
    for polygon in polygons:
        contour = clean_ring(polygon[0]) if polygon else []
        holes = [clean_ring(ring) for ring in polygon[1:]] if len(polygon) > 1 else []
        holes = [ring for ring in holes if len(ring) >= 3]
        all_points = [contour, *holes]
        flat = [point for ring in all_points for point in ring]
        if len(contour) < 3:
            continue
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
        for triangle in tessellated:
            source = tuple(flat[index] for index in triangle)
            for refined in refine_conforming([source]):
                faces.append(tuple(top_index(point) for point in refined))
        for ring in all_points:
            if len(ring) < 2:
                continue
            for index, point in enumerate(ring):
                next_point = ring[(index + 1) % len(ring)]
                b0 = bottom_index(point)
                b1 = bottom_index(next_point)
                t0 = top_index(point)
                t1 = top_index(next_point)
                faces.append((b0, b1, t1))
                faces.append((b0, t1, t0))

    if not vertices or not faces:
        return None
    mesh = bpy.data.meshes.new(f'CountrySurfaceMesh_{iso or safe_name(name)}')
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    mesh.materials.append(material)
    object_name = f'CountrySurface_{iso or safe_name(name)}_{safe_name(name)}'
    object_data = bpy.data.objects.new(object_name, mesh)
    bpy.context.collection.objects.link(object_data)
    object_data['country_name'] = name
    object_data['country_iso_a3'] = iso
    object_data['country_group_id'] = group_id
    object_data['raise_height'] = 0.044
    object_data['source'] = 'countries.geojson prebuilt country surface'
    return object_data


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
        object_data = add_feature_mesh(feature, group_id, material)
        if object_data:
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
