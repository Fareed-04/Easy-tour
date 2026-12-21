"""After stitching: grade, privacy blur, nadir logo, multi-resolution tiles.

The stitcher writes pano/raw.jpg once. Everything here is re-run from that
raw file whenever the user changes a slider, so edits are fast and never
stack up compression.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import urllib.request

import cv2
import numpy as np

from . import grade as grading

TILE = 512
FACES = ["left", "front", "right", "back", "top", "bottom"]
YUNET_URL = ("https://github.com/opencv/opencv_zoo/raw/main/models/"
             "face_detection_yunet/face_detection_yunet_2023mar.onnx")


def _imwrite(path, img, q=90):
    ext = os.path.splitext(path)[1].lower()
    params = [cv2.IMWRITE_JPEG_QUALITY, q] if ext in (".jpg", ".jpeg") else []
    ok, buf = cv2.imencode(ext, img, params)
    if not ok:
        raise IOError("could not encode " + path)
    buf.tofile(path)


def _imread(path, flags=cv2.IMREAD_COLOR):
    return cv2.imdecode(np.fromfile(path, np.uint8), flags)


# ------------------------------------------------------------ cube faces --

def _face_dirs(face, size):
    """World directions (x right, y up, z forward) for each pixel of a face,
    as seen from inside the cube. Top: image bottom towards the front.
    Bottom: image top towards the front."""
    t = (np.arange(size, dtype=np.float32) + 0.5) / size * 2 - 1
    u, v = np.meshgrid(t, t)
    one = np.ones_like(u)
    return {
        "front": (u, -v, one), "right": (one, -v, -u), "back": (-u, -v, -one),
        "left": (-one, -v, u), "top": (u, one, v), "bottom": (u, -one, -v),
    }[face]


def equirect_face(img, face, size):
    h, w = img.shape[:2]
    x, y, z = _face_dirs(face, size)
    lon = np.arctan2(x, z)
    lat = np.arctan2(y, np.hypot(x, z))
    mx = ((lon / (2 * np.pi) + 0.5) * w - 0.5).astype(np.float32)
    my = ((0.5 - lat / np.pi) * h - 0.5).astype(np.float32)
    return cv2.remap(img, mx, my, cv2.INTER_AREA if size < w / 4 else cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)


def make_tiles(img, out_dir):
    """Cube tiles at several levels (each face S = W / pi at the top level,
    rounded so tiles are whole pixels) plus a small base cube that shows at
    once. Returns the manifest the viewer needs."""
    if os.path.isdir(out_dir):
        shutil.rmtree(out_dir)
    os.makedirs(out_dir)
    w = img.shape[1]
    top = w / math.pi
    levels = []
    size = 512
    while size < top * 0.9:
        levels.append(size)
        size *= 2
    n_top = max(1, math.ceil(top / TILE))
    levels.append(int(round(top / n_top)) * n_top)
    manifest = {"levels": [], "base": {}}
    faces_cache = {}
    for li, fs in enumerate(levels):
        n = max(1, math.ceil(fs / TILE))
        fs = (fs // n) * n
        ts = fs // n
        manifest["levels"].append({"faceSize": fs, "nbTiles": n})
        for face in FACES:
            f = equirect_face(img, face, fs)
            faces_cache[face] = f
            for r in range(n):
                for c in range(n):
                    _imwrite(os.path.join(out_dir, f"{li}_{face}_{c}_{r}.jpg"), f[r * ts:(r + 1) * ts, c * ts:(c + 1) * ts], 82)
    for face in FACES:
        small = equirect_face(img, face, 256)
        name = f"base_{face}.jpg"
        _imwrite(os.path.join(out_dir, name), small, 80)
        manifest["base"][face] = name
    with open(os.path.join(out_dir, "tiles.json"), "w") as f:
        json.dump(manifest, f)
    return manifest


# --------------------------------------------------------------- privacy --

def _yunet(models_dir):
    path = os.path.join(models_dir, "face_detection_yunet_2023mar.onnx")
    if not os.path.exists(path):
        os.makedirs(models_dir, exist_ok=True)
        tmp = path + ".part"
        urllib.request.urlretrieve(YUNET_URL, tmp)
        os.replace(tmp, path)
    return path


def detect_faces(img, models_dir):
    """Faces as (yaw, pitch, radius) in degrees. Detection runs on six
    perspective views, where faces are not stretched as on the equirect."""
    try:
        model = _yunet(models_dir)
    except Exception:
        return None  # offline: the manual blur brush still works
    size = 1024
    det = cv2.FaceDetectorYN.create(model, "", (size, size), 0.75, 0.3, 5000)
    found = []
    for face in FACES:
        f = equirect_face(img, face, size)
        _, faces = det.detect(f)
        if faces is None:
            continue
        x, y, z = _face_dirs(face, size)
        for row in faces:
            bx, by, bw, bh = row[:4]
            cx, cy = int(np.clip(bx + bw / 2, 0, size - 1)), int(np.clip(by + bh / 2, 0, size - 1))
            d = np.array([x[cy, cx], y[cy, cx], z[cy, cx]], np.float64)
            d /= np.linalg.norm(d)
            yaw = math.degrees(math.atan2(d[0], d[2]))
            pitch = math.degrees(math.asin(d[1]))
            # face size: 90 degrees spans `size` px at the face centre
            rad = math.degrees(math.atan(max(bw, bh) / size)) * 1.2
            found.append({"yaw": round(yaw, 2), "pitch": round(pitch, 2), "radius": round(max(rad, 1.5), 2), "auto": True})
    return found


def blur_spots(img, spots):
    """Strong blur inside each spot (yaw, pitch, radius in degrees)."""
    if not spots:
        return img
    h, w = img.shape[:2]
    out = img.copy()
    for s in spots:
        r = math.radians(s["radius"])
        lat = math.radians(s["pitch"])
        y0 = int(max(0, (0.5 - (lat + r) / math.pi) * h))
        y1 = int(min(h, (0.5 - (lat - r) / math.pi) * h + 1))
        half_w = r / max(math.cos(min(abs(lat) + r, math.radians(89))), 0.02)
        cxp = (math.radians(s["yaw"]) / (2 * math.pi) + 0.5) * w
        x0, x1 = int(cxp - half_w / (2 * math.pi) * w) - 2, int(cxp + half_w / (2 * math.pi) * w) + 2
        if x1 - x0 >= w:
            x0, x1 = 0, w
        cols = np.arange(x0, x1) % w
        patch = out[y0:y1][:, cols]
        k = max(15, int(r / math.pi * h / 2) | 1)
        blurred = cv2.GaussianBlur(cv2.resize(patch, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA), (0, 0), k / 8)
        blurred = cv2.resize(blurred, (patch.shape[1], patch.shape[0]), interpolation=cv2.INTER_LINEAR)
        # circular mask on the sphere
        ys = (np.arange(y0, y1) + 0.5) / h
        xs = (cols + 0.5) / w
        lon = (xs - 0.5) * 2 * np.pi
        la = (0.5 - ys) * np.pi
        LON, LA = np.meshgrid(lon, la)
        c0 = (math.cos(lat) * math.sin(math.radians(s["yaw"])), math.sin(lat), math.cos(lat) * math.cos(math.radians(s["yaw"])))
        dotp = np.cos(LA) * np.sin(LON) * c0[0] + np.sin(LA) * c0[1] + np.cos(LA) * np.cos(LON) * c0[2]
        m = np.clip((dotp - math.cos(r)) / max(1e-6, (1 - math.cos(r)) * 0.25), 0, 1)[..., None]
        out[y0:y1, cols] = (patch * (1 - m) + blurred * m).astype(np.uint8)
    return out


# ------------------------------------------------------------- nadir logo --

def nadir_logo(img, logo, size_deg=22.0, background=(255, 255, 255)):
    """Cover the floor straight down (tripod, feet) with a round logo disc."""
    h, w = img.shape[:2]
    r = math.radians(size_deg)
    y0 = int((0.5 + (math.pi / 2 - r) / math.pi) * h) - 1
    ys = (np.arange(y0, h) + 0.5) / h
    xs = (np.arange(w) + 0.5) / w
    lon, lat = np.meshgrid((xs - 0.5) * 2 * np.pi, (0.5 - ys) * np.pi)
    # gnomonic projection onto the floor plane below the camera
    colat = np.pi / 2 + lat  # angle from straight down
    rr = np.tan(colat) / math.tan(r)  # 1 at the disc edge
    px = rr * np.sin(lon)
    py = rr * np.cos(lon)
    if logo.shape[2] == 4:
        alpha = logo[..., 3:4].astype(np.float32) / 255
        logo_rgb = logo[..., :3].astype(np.float32) * alpha + np.array(background, np.float32) * (1 - alpha)
    else:
        logo_rgb = logo.astype(np.float32)
    L = logo_rgb.shape[0]
    side = max(logo_rgb.shape[:2])
    canvas = np.full((side, side, 3), background, np.float32)
    oy, ox = (side - logo_rgb.shape[0]) // 2, (side - logo_rgb.shape[1]) // 2
    canvas[oy:oy + logo_rgb.shape[0], ox:ox + logo_rgb.shape[1]] = logo_rgb
    inner = 0.78  # logo fills the middle of the disc
    mx = ((px / inner + 1) / 2 * side).astype(np.float32)
    my = ((1 - (py / inner + 1) / 2) * side).astype(np.float32)
    sampled = cv2.remap(canvas, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=background)
    edge = np.clip((1 - rr) * 40, 0, 1)[..., None]
    out = img.copy()
    region = out[y0:].astype(np.float32)
    out[y0:] = (region * (1 - edge) + sampled * edge).astype(np.uint8)
    return out


# -------------------------------------------------------------- pipeline --

def postprocess(pano_dir, settings, models_dir, brand_dir=None, lut_dir=None, progress=None):
    """raw.jpg -> panorama.jpg, preview.jpg, fallback.jpg, tiles/."""
    raw = _imread(os.path.join(pano_dir, "raw.jpg"))
    cover_path = os.path.join(pano_dir, "coverage.png")
    cover = _imread(cover_path, cv2.IMREAD_GRAYSCALE) if os.path.exists(cover_path) else None
    img = raw
    g = settings.get("grade") or {}
    if g.get("enabled", True):
        if progress: progress("Grading")
        stats = grading.analyse(raw, cv2.resize(cover, (raw.shape[1], raw.shape[0])) if cover is not None else None)
        img = grading.grade(raw, g, stats, lut_dir)
    spots = list(settings.get("blur") or [])
    if settings.get("autoBlurFaces"):
        if progress: progress("Looking for faces to blur")
        faces = detect_faces(img, models_dir)
        if faces is not None:
            settings["_faces"] = faces
            spots += faces
    img = blur_spots(img, spots)
    nadir = settings.get("nadir")
    if nadir and nadir.get("enabled") and brand_dir:
        lp = os.path.join(brand_dir, nadir.get("logo") or "")
        if os.path.isfile(lp):
            logo = _imread(lp, cv2.IMREAD_UNCHANGED)
            if logo is not None:
                if logo.ndim == 2:
                    logo = cv2.cvtColor(logo, cv2.COLOR_GRAY2BGR)
                img = nadir_logo(img, logo, float(nadir.get("size", 22)),
                                 tuple(int(nadir.get("bg", "#ffffff")[i:i + 2], 16) for i in (5, 3, 1)))
    _imwrite(os.path.join(pano_dir, "panorama.jpg"), img, 92)
    _imwrite(os.path.join(pano_dir, "preview.jpg"), cv2.resize(img, (1024, 512), interpolation=cv2.INTER_AREA), 85)
    fb = img if img.shape[1] <= 4096 else cv2.resize(img, (4096, 2048), interpolation=cv2.INTER_AREA)
    _imwrite(os.path.join(pano_dir, "fallback.jpg"), fb, 88)
    if progress: progress("Cutting tiles for fast loading")
    tiles = make_tiles(img, os.path.join(pano_dir, "tiles"))
    return {"tiles": tiles, "faces": settings.get("_faces")}
