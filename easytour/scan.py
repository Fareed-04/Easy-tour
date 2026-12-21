"""LiDAR scan import (mode 4).

Reads a room or house export from the free "3D Model Anything" iPhone app
(github.com/wesbos/3d-model-anything, MIT): RoomPlan walls, doors, windows and
furniture boxes, the LiDAR mesh, and every photo with its exact camera pose.

From that, Easy Tour builds automatically:
  * a measured floor plan (SVG) with room sizes and area,
  * a dollhouse model for the browser (positions + colours + triangles),
  * 360 points: photos taken from roughly one spot are grouped, and each
    group is stitched with the scanner's own camera rotations as the start,
  * links between neighbouring 360 points, aimed at the real floor position.

Coordinates in the export: metres, +Y up, right-handed, cameras look down -Z.
Photos are stored in raw sensor orientation (landscape) and their intrinsics
match those pixels, so they are read without applying EXIF rotation.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import zipfile

import numpy as np

XR_TO_STITCH = np.diag([1.0, -1.0, -1.0])  # y up / -z forward  ->  y down / +z forward

CATEGORY_NAMES = {
    "sofa": "Sofa", "table": "Table", "chair": "Chair", "bed": "Bed", "storage": "Storage",
    "television": "TV", "fireplace": "Fireplace", "stairs": "Stairs", "toilet": "Toilet",
    "sink": "Sink", "bathtub": "Bath", "oven": "Oven", "dishwasher": "Dishwasher",
    "refrigerator": "Fridge", "stove": "Stove", "washerDryer": "Washer",
}


class ScanError(Exception):
    pass


def _mat(t):
    """Column-major 16 floats -> 4x4 row-major numpy."""
    return np.array(t, np.float64).reshape(4, 4).T


# ---------------------------------------------------------------- unpack --

def unpack(zip_path, dest):
    """Unzip safely and find session folders (folders with manifest.json)."""
    os.makedirs(dest, exist_ok=True)
    with zipfile.ZipFile(zip_path) as z:
        for m in z.infolist():
            name = m.filename.replace("\\", "/")
            if name.startswith("/") or ".." in name.split("/"):
                continue  # never write outside dest
            z.extract(m, dest)
    sessions = []
    for root, _, files in os.walk(dest):
        if "manifest.json" in files and os.path.isdir(os.path.join(root, "photos")):
            sessions.append(root)
    if not sessions:
        raise ScanError("This zip doesn't look like a 3D Model Anything export "
                        "(no manifest.json with photos). Share the room from the app as .zip.")
    return sorted(sessions)


# ------------------------------------------------------------- floor plan --

def room_layouts(session):
    """Every rooms/room-N.json in the session, simplified to 2D."""
    out = []
    rooms_dir = os.path.join(session, "rooms")
    if not os.path.isdir(rooms_dir):
        return out
    for fn in sorted(os.listdir(rooms_dir)):
        if not (fn.startswith("room-") and fn.endswith(".json")) or fn.endswith("-data.json"):
            continue
        idx = int(fn[5:-5]) if fn[5:-5].isdigit() else None
        with open(os.path.join(rooms_dir, fn), encoding="utf-8") as f:
            S = json.load(f)
        out.append(_layout(S, idx))
    return out


def _layout(S, idx):
    walls = []
    for w in S.get("walls", []):
        m = _mat(w["transform"])
        c = m[:3, 3]
        x = m[:3, 0]
        half = w["dimensions"][0] / 2
        a, b = c - x * half, c + x * half
        walls.append({"a": [a[0], a[2]], "b": [b[0], b[2]], "height": w["dimensions"][1], "id": w.get("identifier")})
    openings = []
    for kind in ("doors", "windows", "openings"):
        for e in S.get(kind, []):
            m = _mat(e["transform"])
            c, x = m[:3, 3], m[:3, 0]
            half = e["dimensions"][0] / 2
            a, b = c - x * half, c + x * half
            openings.append({"kind": kind[:-1], "a": [a[0], a[2]], "b": [b[0], b[2]]})
    objects = []
    for o in S.get("objects", []):
        m = _mat(o["transform"])
        c = m[:3, 3]
        cat = next(iter(o.get("category", {"object": {}})))
        objects.append({"category": cat, "label": CATEGORY_NAMES.get(cat, cat.title()),
                        "center": [c[0], c[2]], "size": [o["dimensions"][0], o["dimensions"][2]],
                        "rot": math.atan2(m[0, 2], m[2, 2])})
    floor_y = None
    if S.get("floors"):
        floor_y = _mat(S["floors"][0]["transform"])[1, 3]
    elif S.get("walls"):
        floor_y = min(_mat(w["transform"])[1, 3] - w["dimensions"][1] / 2 for w in S["walls"])
    # floor area from the floor polygon when RoomPlan gives one
    area = None
    if S.get("floors") and S["floors"][0].get("polygonCorners"):
        fm = _mat(S["floors"][0]["transform"])
        pts = [fm @ np.array([p[0], p[1], p[2] if len(p) > 2 else 0, 1.0]) for p in S["floors"][0]["polygonCorners"]]
        xs, zs = [p[0] for p in pts], [p[2] for p in pts]
        area = abs(sum(xs[i] * zs[i - 1] - xs[i - 1] * zs[i] for i in range(len(xs)))) / 2
    elif S.get("floors"):
        d = S["floors"][0]["dimensions"]
        area = d[0] * d[1]
    return {"index": idx, "walls": walls, "openings": openings, "objects": objects,
            "floorY": floor_y, "area": area}


def floorplan_svg(layouts, points=None, px_per_m=60):
    """A clean, measured plan: walls, door/window gaps, furniture outlines,
    wall lengths and room areas, plus numbered 360 points."""
    segs = [p for L in layouts for w in L["walls"] for p in (w["a"], w["b"])]
    if not segs:
        return None, None
    xs, zs = [p[0] for p in segs], [p[1] for p in segs]
    pad = 0.8
    minx, maxx, minz, maxz = min(xs) - pad, max(xs) + pad, min(zs) - pad, max(zs) + pad
    W, H = (maxx - minx) * px_per_m, (maxz - minz) * px_per_m
    X = lambda x: (x - minx) * px_per_m
    Z = lambda z: (z - minz) * px_per_m
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W:.0f} {H:.0f}" width="{W:.0f}" height="{H:.0f}" '
           'font-family="system-ui,Segoe UI,Roboto,sans-serif">',
           f'<rect width="100%" height="100%" fill="#fbfaf7"/>']
    for L in layouts:
        for o in L["objects"]:
            cx, cz = X(o["center"][0]), Z(o["center"][1])
            w, d = o["size"][0] * px_per_m, o["size"][1] * px_per_m
            out.append(f'<g transform="translate({cx:.1f} {cz:.1f}) rotate({-math.degrees(o["rot"]):.1f})">'
                       f'<rect x="{-w/2:.1f}" y="{-d/2:.1f}" width="{w:.1f}" height="{d:.1f}" rx="4" fill="#ece8df" stroke="#c9c2b3"/>'
                       f'<text y="4" text-anchor="middle" font-size="11" fill="#8a8273">{o["label"]}</text></g>')
        for w in L["walls"]:
            out.append(f'<line x1="{X(w["a"][0]):.1f}" y1="{Z(w["a"][1]):.1f}" x2="{X(w["b"][0]):.1f}" y2="{Z(w["b"][1]):.1f}" '
                       'stroke="#22252a" stroke-width="7" stroke-linecap="square"/>')
        for o in L["openings"]:
            col = "#fbfaf7" if o["kind"] != "window" else "#9fd8f0"
            out.append(f'<line x1="{X(o["a"][0]):.1f}" y1="{Z(o["a"][1]):.1f}" x2="{X(o["b"][0]):.1f}" y2="{Z(o["b"][1]):.1f}" '
                       f'stroke="{col}" stroke-width="{9 if o["kind"] != "window" else 4}"/>')
        for w in L["walls"]:
            length = math.dist(w["a"], w["b"])
            if length < 0.6:
                continue
            mx, mz = (w["a"][0] + w["b"][0]) / 2, (w["a"][1] + w["b"][1]) / 2
            out.append(f'<text x="{X(mx):.1f}" y="{Z(mz) - 8:.1f}" text-anchor="middle" font-size="12" fill="#5b6168">{length:.2f} m</text>')
        if L.get("area"):
            cx = sum(X(p) for w in L["walls"] for p in (w["a"][0], w["b"][0])) / (2 * len(L["walls"]))
            cz = sum(Z(p) for w in L["walls"] for p in (w["a"][1], w["b"][1])) / (2 * len(L["walls"]))
            out.append(f'<text x="{cx:.1f}" y="{cz:.1f}" text-anchor="middle" font-size="15" font-weight="600" fill="#22252a">'
                       f'{L["area"]:.1f} m² · {L["area"] * 10.7639:.0f} ft²</text>')
    for i, p in enumerate(points or []):
        out.append(f'<circle cx="{X(p[0]):.1f}" cy="{Z(p[1]):.1f}" r="11" fill="#1d6b5f" stroke="#fff" stroke-width="3"/>'
                   f'<text x="{X(p[0]):.1f}" y="{Z(p[1]) + 4:.1f}" text-anchor="middle" font-size="11" fill="#fff">{i + 1}</text>')
    out.append("</svg>")
    bounds = {"minx": minx, "maxx": maxx, "minz": minz, "maxz": maxz, "pxPerM": px_per_m, "width": W, "height": H}
    return "\n".join(out), bounds


# ------------------------------------------------------------------ mesh --

_PLY_TYPES = {"char": "i1", "uchar": "u1", "short": "i2", "ushort": "u2", "int": "i4", "uint": "u4",
              "float": "f4", "double": "f8", "int8": "i1", "uint8": "u1", "int16": "i2", "uint16": "u2",
              "int32": "i4", "uint32": "u4", "float32": "f4", "float64": "f8"}


def read_ply(path):
    """Binary little-endian PLY with a vertex element and a face list."""
    with open(path, "rb") as f:
        header = []
        while True:
            line = f.readline().decode("ascii", "replace").strip()
            header.append(line)
            if line == "end_header":
                break
        body = f.read()
    if "format binary_little_endian 1.0" not in header:
        raise ScanError("Unsupported mesh format")
    elements, cur = [], None
    for line in header:
        p = line.split()
        if p[:1] == ["element"]:
            cur = {"name": p[1], "count": int(p[2]), "props": []}
            elements.append(cur)
        elif p[:1] == ["property"] and cur is not None:
            cur["props"].append(p[1:])
    off = 0
    data = {}
    for el in elements:
        if el["name"] == "vertex":
            dt = np.dtype([(pr[1], "<" + _PLY_TYPES[pr[0]]) for pr in el["props"]])
            data["vertex"] = np.frombuffer(body, dt, el["count"], off)
            off += dt.itemsize * el["count"]
        elif el["name"] == "face":
            lst = next(pr for pr in el["props"] if pr[0] == "list")
            ct, it = "<" + _PLY_TYPES[lst[1]], "<" + _PLY_TYPES[lst[2]]
            extra = [pr for pr in el["props"] if pr[0] != "list"]
            cs, isz = np.dtype(ct).itemsize, np.dtype(it).itemsize
            esz = sum(np.dtype("<" + _PLY_TYPES[e[0]]).itemsize for e in extra)
            n = el["count"]
            # Fast path: all triangles.
            if n and int(np.frombuffer(body, ct, 1, off)[0]) == 3:
                rec = np.dtype([("n", ct), ("v", it, 3)] + [(e[1], "<" + _PLY_TYPES[e[0]]) for e in extra])
                arr = np.frombuffer(body, rec, n, off)
                data["face"] = arr["v"].astype(np.uint32)
                if "class" in arr.dtype.names:
                    data["face_class"] = arr["class"]
                off += rec.itemsize * n
            else:
                faces = []
                for _ in range(n):
                    k = int(np.frombuffer(body, ct, 1, off)[0]); off += cs
                    v = np.frombuffer(body, it, k, off); off += isz * k + esz
                    for j in range(1, k - 1):
                        faces.append((v[0], v[j], v[j + 1]))
                data["face"] = np.array(faces, np.uint32)
        else:
            raise ScanError("Unsupported mesh element " + el["name"])
    return data


def mesh_for_web(ply_path, out_path, colors_path=None):
    """Compact binary for the dollhouse: header JSON + float32 positions +
    uint8 colours + uint32 triangles, only the scanned room's surfaces."""
    d = read_ply(ply_path)
    v = d["vertex"]
    pos = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float32)
    names = v.dtype.names
    if colors_path and os.path.exists(colors_path) and os.path.getsize(colors_path) == len(v) * 3:
        col = np.fromfile(colors_path, np.uint8).reshape(-1, 3)
    else:
        # neutral clay when the app saved no photo colours. Shade from the
        # mesh's own face normals (exported normals are often missing or
        # smoothed), with a key light from above and a soft side light so
        # floors, walls and furniture read apart.
        tri = pos[d["face"]].astype(np.float64)
        fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        vn = np.zeros((len(v), 3))
        for k in range(3):
            np.add.at(vn, d["face"][:, k], fn)
        vn /= np.linalg.norm(vn, axis=1, keepdims=True) + 1e-12
        light = 0.62 + 0.30 * np.abs(vn[:, 1]) + 0.08 * np.abs(vn @ np.array([0.6, 0.0, 0.8]))
        col = np.clip(np.stack([light * 236, light * 229, light * 216], 1), 0, 255).astype(np.uint8)
        side = np.abs(vn[:, 1]) < 0.5
        col[side] = (col[side] * np.array([0.86, 0.86, 0.88])).astype(np.uint8)
    faces = d["face"]
    if "inroom" in names:
        keep = v["inroom"] > 0
        fk = keep[faces].all(axis=1)
        faces = faces[fk]
    used = np.unique(faces)
    remap = np.full(len(v), -1, np.int64)
    remap[used] = np.arange(len(used))
    pos, col, faces = pos[used], col[used], remap[faces].astype(np.uint32)
    head = json.dumps({"vertices": int(len(pos)), "triangles": int(len(faces))}).encode()
    head += b" " * ((4 - (len(head) + 4) % 4) % 4)
    with open(out_path, "wb") as f:
        f.write(np.uint32(len(head)).tobytes())
        f.write(head)
        f.write(pos.tobytes())
        f.write(col.tobytes())
        f.write(b"\0" * ((4 - (col.nbytes % 4)) % 4))
        f.write(faces.tobytes())
    lo, hi = pos.min(0), pos.max(0)
    return {"vertices": int(len(pos)), "triangles": int(len(faces)),
            "bounds": [lo.tolist(), hi.tolist()]}


# ---------------------------------------------------------------- photos --

def load_photos(session):
    with open(os.path.join(session, "photos", "photos.json"), encoding="utf-8") as f:
        photos = json.load(f)
    out = []
    for p in photos:
        if p.get("tracking") not in (None, "normal"):
            continue  # ARKit was unsure where the phone was
        m = _mat(p["transform"])
        K = np.array(p["intrinsics"], np.float64).reshape(3, 3).T
        out.append({"file": os.path.join(session, "photos", p["file"]), "room": p.get("room"),
                    "pos": m[:3, 3], "R_xr": m[:3, :3], "K": K, "w": p["width"], "h": p["height"],
                    "blur": p.get("blurPixels") or 0.0, "camera": p.get("camera") or {}})
    return out


def stitch_rotation(R_xr):
    """ARKit camera-to-world -> stitcher camera-to-world (y down, z forward)."""
    return XR_TO_STITCH @ R_xr @ XR_TO_STITCH


def pano_points(photos, radius=0.35, min_photos=4, min_spread=150):
    """Group photos taken from about the same spot. A group becomes a 360
    point when it has enough photos turning far enough around."""
    left = sorted(range(len(photos)), key=lambda i: photos[i]["blur"])
    used, groups = set(), []
    for i in left:
        if i in used:
            continue
        p = photos[i]["pos"]
        members = [j for j in left if j not in used and np.linalg.norm(photos[j]["pos"][[0, 2]] - p[[0, 2]]) < radius]
        if len(members) < min_photos:
            continue
        yaws = sorted(math.degrees(math.atan2(*(stitch_rotation(photos[j]["R_xr"])[:, 2][[0, 2]]))) % 360 for j in members)
        gaps = [(yaws[(k + 1) % len(yaws)] - yaws[k]) % 360 for k in range(len(yaws))]
        spread = 360 - max(gaps) if len(yaws) > 1 else 0
        if spread < min_spread:
            continue
        # cap to the sharpest 40 photos so a pano never takes forever
        members = sorted(members, key=lambda j: photos[j]["blur"])[:40]
        used.update(members)
        centre = np.mean([photos[j]["pos"] for j in members], axis=0)
        groups.append({"members": members, "centre": centre, "spread": spread})
    return groups


def link_yaw_pitch(from_centre, to_centre, lon0_deg, floor_y):
    """Viewer yaw/pitch (degrees) from one 360 point towards the floor below
    another, in the panorama's own frame (lon0 is where the stitcher put the
    panorama's left edge)."""
    target = np.array([to_centre[0], floor_y if floor_y is not None else to_centre[1] - 1.3, to_centre[2]])
    d_xr = target - from_centre
    d = XR_TO_STITCH @ d_xr  # y down, z forward
    lon = math.degrees(math.atan2(d[0], d[2])) - lon0_deg
    lon = (lon + 180) % 360 - 180
    pitch = -math.degrees(math.atan2(d[1], math.hypot(d[0], d[2])))
    return round(lon, 2), round(pitch, 2)
