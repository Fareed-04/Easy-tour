"""Easy Tour stitcher: ordinary room photos -> 360 equirectangular panorama.

The rule of this module is "no hallucination": every pixel in the output either
comes from one of the user's photos (re-projected, exposure-matched and blended
at the seams) or is marked as *not photographed*. Parts of the sphere that no
photo covers are never invented. They are filled with a plain colour or with a
heavy blur of the nearest real edge (no detail is created), and the coverage
mask is saved next to the panorama so the app can show what is real.

Pipeline (OpenCV "detail" API, the same steps PTGui/Hugin perform):
  1. read photos (EXIF orientation applied), scale down for matching
  2. SIFT features, pairwise matching, keep the largest connected group
  3. estimate camera rotations + focal length, refine with ray bundle adjustment
  4. level the horizon (wave correction)
  5. project every photo straight into equirectangular space
  6. exposure compensation, graph-cut seams, multi-band blending
  7. mark/fill the parts of the sphere no photo saw
"""
from __future__ import annotations

import math
import os
from dataclasses import dataclass, field

import cv2
import numpy as np

from . import align

try:  # EXIF focal length, optional
    from PIL import Image, ExifTags
except Exception:  # pragma: no cover
    Image = None

WORK_MEGAPIX = 0.6      # resolution used for feature matching
SEAM_WIDTH = 2048       # equirect width used for seams and exposure
MAX_WIDTH = 8192        # many phones/GPUs cannot show wider textures
# Horizontal field of view (long side) of common phone lenses, used when the
# photos carry no focal length and the overlap cannot measure it.
LENS_HFOV = {"1x": 69.4, "0.5x": 106.0}


class StitchError(Exception):
    """An error whose message is safe to show to a non-technical user."""


@dataclass
class StitchResult:
    pano_path: str
    mask_path: str
    preview_path: str
    width: int
    height: int
    coverage: float                 # fraction of the sphere that is real photo
    used: list = field(default_factory=list)      # indices of photos used
    dropped: list = field(default_factory=list)   # indices that did not match
    hfov_deg: float = 0.0
    center_yaw_deg: float = 0.0     # where the photographed part is centred


def _report(progress, pct, msg):
    if progress:
        progress(pct, msg)


# ---------------------------------------------------------------- reading ----

def _exif_focal_px(path, width, height):
    """Focal length in pixels from EXIF 35 mm-equivalent focal length, or None."""
    if Image is None:
        return None
    try:
        with Image.open(path) as im:
            exif = im.getexif()
            sub = exif.get_ifd(0x8769) if hasattr(exif, "get_ifd") else {}
            f35 = sub.get(0xA405) or exif.get(0xA405)  # FocalLengthIn35mmFilm
            if not f35:
                return None
            f35 = float(f35)
            if f35 <= 5:
                return None
            # 35 mm equivalent is defined on the diagonal (43.27 mm).
            diag = math.hypot(width, height)
            return f35 * diag / 43.27
    except Exception:
        return None


try:  # iPhone HEIC photos
    import pillow_heif
    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover
    pillow_heif = None


def _read(path, raw=False):
    data = np.fromfile(path, dtype=np.uint8)  # works with non-ASCII Windows paths
    # Normally apply EXIF orientation; scanner photos must stay in sensor
    # orientation because their intrinsics describe those pixels.
    flags = cv2.IMREAD_COLOR | (cv2.IMREAD_IGNORE_ORIENTATION if raw else 0)
    img = cv2.imdecode(data, flags)
    if img is None and Image is not None:
        try:  # HEIC and other formats OpenCV cannot read
            from PIL import ImageOps
            with Image.open(path) as im:
                im = ImageOps.exif_transpose(im).convert("RGB")
                img = cv2.cvtColor(np.asarray(im), cv2.COLOR_RGB2BGR)
        except Exception:
            img = None
    if img is None:
        raise StitchError(f"Could not read the photo {os.path.basename(path)}. "
                          "Please use JPG, PNG or HEIC files.")
    return img


# ------------------------------------------------------------- geometry ----

def _sphere_rays(width, height, x0, y0, w, h, lon0):
    """Unit world rays for the equirect pixel block [x0:x0+w, y0:y0+h].

    Matches OpenCV's spherical convention: x right, y down, z forward,
    lon = atan2(x, z), v = 0 at the zenith. x may extend past [0, width) to
    handle photos that cross the left/right edge.
    """
    xs = (np.arange(x0, x0 + w, dtype=np.float32) + 0.5) / width * 2 * np.pi - np.pi + lon0
    ys = (np.arange(y0, y0 + h, dtype=np.float32) + 0.5) / height * np.pi
    lon, theta = np.meshgrid(xs, ys)
    st = np.sin(theta)
    return st * np.sin(lon), -np.cos(theta), st * np.cos(lon)


def _project_maps(K, R, img_w, img_h, width, height, x0, y0, w, h, lon0):
    """remap() maps taking equirect block -> source photo coordinates."""
    rx, ry, rz = _sphere_rays(width, height, x0, y0, w, h, lon0)
    # camera ray = R^T * world ray ; pixel = K * camera ray
    Rt = R.T
    cx = Rt[0, 0] * rx + Rt[0, 1] * ry + Rt[0, 2] * rz
    cy = Rt[1, 0] * rx + Rt[1, 1] * ry + Rt[1, 2] * rz
    cz = Rt[2, 0] * rx + Rt[2, 1] * ry + Rt[2, 2] * rz
    valid = cz > 1e-6
    cz = np.where(valid, cz, 1.0)
    mx = (K[0, 0] * cx / cz + K[0, 2]).astype(np.float32)
    my = (K[1, 1] * cy / cz + K[1, 2]).astype(np.float32)
    inside = valid & (mx >= 0) & (mx <= img_w - 1) & (my >= 0) & (my <= img_h - 1)
    mx[~inside] = -1
    my[~inside] = -1
    return mx, my, inside


def _footprint(K, R, img_w, img_h, lon0):
    """Unwrapped longitude range and latitude range (radians) of a photo."""
    n = 40
    t = np.linspace(0, 1, n)
    xs = np.concatenate([t * (img_w - 1), np.full(n, img_w - 1), t[::-1] * (img_w - 1), np.zeros(n)])
    ys = np.concatenate([np.zeros(n), t * (img_h - 1), np.full(n, img_h - 1), t[::-1] * (img_h - 1)])
    # include interior grid for photos that contain a pole
    gx, gy = np.meshgrid(np.linspace(0, img_w - 1, 9), np.linspace(0, img_h - 1, 9))
    xs = np.concatenate([xs, gx.ravel()])
    ys = np.concatenate([ys, gy.ravel()])
    pts = np.stack([xs, ys, np.ones_like(xs)])
    rays = R @ np.linalg.inv(K) @ pts
    rays /= np.linalg.norm(rays, axis=0)
    lon = np.arctan2(rays[0], rays[2]) - lon0
    lon = (lon + np.pi) % (2 * np.pi) - np.pi
    theta = np.arccos(np.clip(-rays[1], -1, 1))  # 0 at zenith
    # centre ray
    c = R @ np.linalg.inv(K) @ np.array([img_w / 2, img_h / 2, 1.0])
    clon = math.atan2(c[0], c[2]) - lon0
    clon = (clon + math.pi) % (2 * math.pi) - math.pi
    # unwrap around the centre
    rel = (lon - clon + np.pi) % (2 * np.pi) - np.pi
    lo, hi = clon + rel.min(), clon + rel.max()
    # Does the photo contain a pole? Then it spans all longitudes.
    up = R.T @ np.array([0, -1.0, 0])
    down = -up
    def sees(d):
        if d[2] <= 0:
            return False
        p = K @ d
        u, v = p[0] / p[2], p[1] / p[2]
        return 0 <= u < img_w and 0 <= v < img_h
    full = sees(up) or sees(down)
    if full:
        lo, hi = -math.pi, math.pi
    tmin, tmax = theta.min(), theta.max()
    if sees(up):
        tmin = 0.0
    if sees(down):
        tmax = math.pi
    return lo, hi, tmin, tmax, clon, full


# --------------------------------------------------------------- stitching ---

class NoOverlap(StitchError):
    pass


def _estimate(images, work_scale, exif_focals, default_hfov, progress):
    """Features, matching and camera estimation at work resolution."""
    finder = cv2.SIFT_create(nfeatures=4000)
    feats = []
    for i, img in enumerate(images):
        small = cv2.resize(img, None, fx=work_scale, fy=work_scale, interpolation=cv2.INTER_AREA)
        f = cv2.detail.computeImageFeatures2(finder, small)
        f.img_idx = i
        feats.append(f)
        _report(progress, 5 + int(20 * (i + 1) / len(images)), f"Finding details in photo {i + 1} of {len(images)}")

    _report(progress, 28, "Matching the photos to each other")
    matcher = cv2.detail_BestOf2NearestMatcher(False, 0.65)
    pairwise = matcher.apply2(feats)
    matcher.collectGarbage()

    keep = cv2.detail.leaveBiggestComponent(feats, pairwise, 0.6)
    keep = [int(k) for k in np.array(keep).ravel()]
    if len(keep) < 2:
        raise NoOverlap(
            "These photos don't overlap enough to join. Stand in one spot, turn "
            "a little between shots, and make each photo share about a third of "
            "the previous one.")
    feats = [feats[i] for i in keep]
    for j, f in enumerate(feats):
        f.img_idx = j
    pairwise = matcher.apply2(feats)

    _report(progress, 38, "Working out where the camera pointed")
    estimator = cv2.detail_HomographyBasedEstimator()
    ok, cameras = estimator.apply(feats, pairwise, None)
    if not ok:
        raise StitchError("Could not work out how these photos fit together. "
                          "Try photos with more overlap.")
    for c in cameras:
        c.R = c.R.astype(np.float32)

    # Sanity check the focal length; fall back to EXIF or a typical phone lens.
    w_work = feats[0].img_size[0]
    def hfov(fpx):
        return 2 * math.degrees(math.atan(w_work / 2 / fpx)) if fpx > 0 else 999
    for j, c in enumerate(cameras):
        ex = exif_focals[keep[j]]
        if ex:
            c.focal = ex * work_scale
        elif not (25 < hfov(c.focal) < 130):
            long_side = max(feats[j].img_size)
            c.focal = (long_side / 2) / math.tan(math.radians(default_hfov / 2))

    adjuster = cv2.detail_BundleAdjusterRay()
    adjuster.setConfThresh(0.6)
    refine = np.zeros((3, 3), np.uint8)
    refine[0, 0] = refine[0, 1] = refine[0, 2] = refine[1, 1] = refine[1, 2] = 1
    adjuster.setRefinementMask(refine)
    _report(progress, 45, "Fine-tuning the alignment")
    ok, cameras = adjuster.apply(feats, pairwise, cameras)
    if not ok:
        raise StitchError("The photos could not be aligned precisely. Try again "
                          "with more overlap between the photos.")

    # Level the horizon.
    rmats = [np.copy(c.R) for c in cameras]
    if len(rmats) >= 2:
        try:
            rmats = cv2.detail.waveCorrect(rmats, cv2.detail.WAVE_CORRECT_HORIZ)
        except cv2.error:
            pass
    for c, r in zip(cameras, rmats):
        c.R = r
    return keep, cameras, feats


def _rot_fit(A_list, B_list):
    """Rotation Q minimising sum ||Q A_i - B_i|| (orthogonal Procrustes)."""
    M = sum(b @ a.T for a, b in zip(A_list, B_list))
    U, _, Vt = np.linalg.svd(M)
    Q = U @ Vt
    if np.linalg.det(Q) < 0:
        U[:, -1] *= -1
        Q = U @ Vt
    return Q


def _estimate_priors(images, work_scale, priors, focal_priors, progress):
    """Alignment seeded by the phone's own sensor angles (playbook mode).

    priors[i] is the camera-to-world rotation the phone measured for photo i
    (x right, y down, z forward, world y = down). Only photos whose sensor
    directions say they overlap are matched, which avoids false matches on
    repeating tiles and windows. The matched photos are refined by bundle
    adjustment and then rotated as one block onto the sensor frame, so gravity
    stays exact; a photo that matched nothing keeps its sensor position
    instead of being thrown away.
    """
    n = len(images)
    finder = cv2.SIFT_create(nfeatures=4000)
    feats = []
    for i, img in enumerate(images):
        small = cv2.resize(img, None, fx=work_scale, fy=work_scale, interpolation=cv2.INTER_AREA)
        f = cv2.detail.computeImageFeatures2(finder, small)
        f.img_idx = i
        feats.append(f)
        _report(progress, 5 + int(20 * (i + 1) / n), f"Finding details in photo {i + 1} of {n}")

    # Overlap test from sensor directions and the lens's field of view.
    axes = [R[:, 2] for R in priors]
    mask = np.zeros((n, n), np.uint8)
    for i in range(n):
        h, w = images[i].shape[:2]
        half_diag = math.atan(math.hypot(w, h) / 2 / focal_priors[i])
        for j in range(n):
            if i != j and math.acos(np.clip(axes[i] @ axes[j], -1, 1)) < 2 * half_diag * 0.95:
                mask[i, j] = 1
    _report(progress, 28, "Matching neighbouring photos")
    matcher = cv2.detail_BestOf2NearestMatcher(False, 0.65)
    pairwise = matcher.apply2(feats, mask)

    cams = []
    for i in range(n):
        c = cv2.detail.CameraParams()
        c.focal = float(focal_priors[i] * work_scale)
        c.aspect = 1.0
        c.ppx = feats[i].img_size[0] / 2.0
        c.ppy = feats[i].img_size[1] / 2.0
        c.R = priors[i].astype(np.float32)
        c.t = np.zeros((3, 1), np.float64)
        cams.append(c)

    # Connected groups of photos that matched each other.
    conf = np.zeros((n, n))
    for m in pairwise:
        if m.src_img_idx >= 0 and m.dst_img_idx >= 0:
            conf[m.src_img_idx, m.dst_img_idx] = m.confidence
    adj = (conf > 0.6) | (conf.T > 0.6)
    seen, comps = set(), []
    for s0 in range(n):
        if s0 in seen:
            continue
        stack, comp = [s0], []
        seen.add(s0)
        while stack:
            u = stack.pop()
            comp.append(u)
            for v in np.nonzero(adj[u])[0]:
                if int(v) not in seen:
                    seen.add(int(v))
                    stack.append(int(v))
        comps.append(sorted(comp))
    Rs = [p.copy() for p in priors]
    focals = [float(f) for f in focal_priors]
    solved_hfov = None
    _report(progress, 40, "Fine-tuning the alignment")
    for comp in comps:
        if len(comp) < 2:
            continue
        sub_feats = [feats[i] for i in comp]
        for j, f in enumerate(sub_feats):
            f.img_idx = j
        sub_mask = mask[np.ix_(comp, comp)]
        sub_pw = matcher.apply2(sub_feats, sub_mask)
        sub_cams = [cams[i] for i in comp]
        adjuster = cv2.detail_BundleAdjusterRay()
        adjuster.setConfThresh(0.6)
        refine = np.zeros((3, 3), np.uint8)
        refine[0, 0] = refine[0, 1] = refine[0, 2] = refine[1, 1] = refine[1, 2] = 1
        adjuster.setRefinementMask(refine)
        ok, sub_cams = adjuster.apply(sub_feats, sub_pw, sub_cams)
        for j, f in enumerate(sub_feats):
            f.img_idx = comp[j]
        if not ok:
            continue
        ba = [c.R.astype(np.float64) for c in sub_cams]
        Q = _rot_fit(ba, [priors[i] for i in comp])
        for j, i in enumerate(comp):
            Rs[i] = Q @ ba[j]
            focals[i] = sub_cams[j].focal / work_scale
        if len(comp) >= 3 or solved_hfov is None:
            w0 = images[comp[0]].shape[1]
            solved_hfov = 2 * math.degrees(math.atan(w0 / 2 / float(np.median([focals[i] for i in comp]))))
    Ks = []
    for i, im in enumerate(images):
        h, w = im.shape[:2]
        Ks.append(np.array([[focals[i], 0, w / 2], [0, focals[i], h / 2], [0, 0, 1]], np.float64))
    linked = sum(len(c) for c in comps if len(c) >= 2)
    return Ks, Rs, solved_hfov, linked


def _even_cameras(images, exif_focals, default_hfov):
    """For photos that share nothing: place them evenly around the circle in the
    order given (2 photos = front and back), level, at the lens's known angle.
    Real pixels are only moved, never changed; the gaps stay marked as empty."""
    Ks, Rs = [], []
    n = len(images)
    for i, (im, ex) in enumerate(zip(images, exif_focals)):
        h, w = im.shape[:2]
        f = ex or (max(w, h) / 2) / math.tan(math.radians(default_hfov / 2))
        Ks.append(np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], np.float64))
        t = 2 * math.pi * i / n
        Rs.append(np.array([[math.cos(t), 0, math.sin(t)], [0, 1, 0], [-math.sin(t), 0, math.cos(t)]]))
    return Ks, Rs


def stitch(photo_paths, out_dir, fill="blur", lens="auto", max_width=MAX_WIDTH, progress=None,
           priors=None, hfov_prior=None, grade=None, focals=None, raw_orientation=False):
    """Stitch photos into an equirectangular panorama.

    lens: "auto", "1x" or "0.5x"; which phone lens took the photos. Only used
          when the photos have no focal length in EXIF.

    fill: "blur" (soft smear of the nearest real edge, no detail invented) or
          "plain" (flat neutral colour) for areas no photo covers.
    priors: optional camera-to-world rotations measured by the phone for each
          photo (guided capture); hfov_prior is then the horizontal field of view
          across each image's width, in degrees.
    grade: optional callable(img) -> img applied once to the finished panorama
          (tone mapping is done on the whole panorama, never per photo).
    """
    if len(photo_paths) < 2:
        raise StitchError("Please add at least 2 photos of the room.")
    os.makedirs(out_dir, exist_ok=True)
    _report(progress, 2, "Reading photos")
    images = [_read(p, raw_orientation) for p in photo_paths]
    # Same size makes the maths simpler and matches a phone's photos anyway.
    base_h, base_w = images[0].shape[:2]
    for i, im in enumerate(images):
        if im.shape[:2] != (base_h, base_w):
            if im.shape[:2] == (base_w, base_h):
                pass  # mixed portrait/landscape is fine
    exif_focals = []
    for p, im in zip(photo_paths, images):
        exif_focals.append(_exif_focal_px(p, im.shape[1], im.shape[0]))

    default_hfov = LENS_HFOV.get(lens, LENS_HFOV["1x"])
    if lens == "auto":
        # Phones save ultra-wide shots at the same size as normal ones, so
        # without EXIF we cannot tell; 16:9 crops are mostly the wide lens.
        a = images[0].shape[1] / images[0].shape[0]
        default_hfov = LENS_HFOV["0.5x"] if max(a, 1 / a) > 1.6 else LENS_HFOV["1x"]

    megapix = max(im.shape[0] * im.shape[1] for im in images) / 1e6
    work_scale = min(1.0, math.sqrt(WORK_MEGAPIX / megapix))
    overlap = True
    solved_hfov, linked = None, None
    if priors is not None:
        if len(priors) != len(images):
            raise StitchError("Some photos are missing their direction from the phone.")
        fp = []
        for k, (im, ex) in enumerate(zip(images, exif_focals)):
            w = im.shape[1]
            if focals is not None and focals[k]:
                fp.append(float(focals[k]))
            else:
                fp.append(ex or (w / 2) / math.tan(math.radians((hfov_prior or 60.0) / 2)))
        Ks, Rs, solved_hfov, linked = _estimate_priors(images, work_scale, [np.asarray(r, np.float64) for r in priors], fp, progress)
        keep, dropped = list(range(len(images))), []
    else:
        fg, fk = [], []
        for im, ex in zip(images, exif_focals):
            fg.append(ex or (max(im.shape[:2]) / 2) / math.tan(math.radians(default_hfov / 2)))
            fk.append(bool(ex))
        sol = align.solve(images, fg, fk, progress)
        if sol is None:
            overlap = False
    if priors is not None:
        pass
    elif overlap:
        _report(progress, 46, "Levelling the room")
        order, Ks, Rs, guessed = align.place_groups(images, sol["groups"], len(images))
        keep, dropped = order, []
        images = [images[i] for i in order]
        if guessed:
            overlap = "partial"
        solved_hfov = 2 * math.degrees(math.atan(images[0].shape[1] / 2 / sol["focal"]))
    else:
        _report(progress, 40, "The photos don't overlap, so placing them around the room")
        keep, dropped = list(range(len(images))), []
        Ks, Rs = _even_cameras(images, exif_focals, default_hfov)
        Rs = align.level_each(images, Ks, Rs)

    # Output size: keep the photos' native detail, capped for viewers.
    focal = float(np.median([K[0, 0] for K in Ks]))
    width = int(min(max_width, 2 * math.pi * focal))
    width -= width % 16
    width = max(width, 1024)
    height = width // 2

    # Put the seam (left/right edge) in the biggest gap between photos.
    prints = [_footprint(K, R, im.shape[1], im.shape[0], 0.0) for K, R, im in zip(Ks, Rs, images)]
    seam = _best_seam([(p[0], p[1]) for p in prints])
    # lon0 shifts the world so the seam sits at the left/right edge.
    lon0 = seam + math.pi  # the seam ends up at lon = -pi (left/right edge)
    prints = [_footprint(K, R, im.shape[1], im.shape[0], lon0) for K, R, im in zip(Ks, Rs, images)]
    # Open the room looking at the first photo the user chose.
    center_yaw = math.degrees(prints[0][4]) if prints else 0.0

    def rois(scale_w):
        """Per photo, one or two pixel boxes (x0, y0, w, h) on a canvas scale_w wide."""
        H = scale_w // 2
        out = []
        for lo, hi, t0, t1, clon, full in prints:
            y0 = max(0, int(t0 / math.pi * H) - 2)
            y1 = min(H, int(math.ceil(t1 / math.pi * H)) + 2)
            if full:
                out.append([(0, y0, scale_w, y1 - y0)])
                continue
            x0 = int(math.floor((lo + math.pi) / (2 * math.pi) * scale_w)) - 2
            x1 = int(math.ceil((hi + math.pi) / (2 * math.pi) * scale_w)) + 2
            boxes = [(x0, y0, x1 - x0, y1 - y0)]
            if x0 < 0:   # also crosses at the right edge
                boxes.append((x0 + scale_w, y0, x1 - x0, y1 - y0))
            elif x1 > scale_w:
                boxes.append((x0 - scale_w, y0, x1 - x0, y1 - y0))
            out.append(boxes)
        return out

    def warp_all(scale_w, imgs, scale_img):
        """Project every photo onto an equirect canvas scale_w wide."""
        H = scale_w // 2
        warped, masks, corners, owner = [], [], [], []
        for idx, (img, K, R, boxes) in enumerate(zip(imgs, Ks, Rs, rois(scale_w))):
            Ks_ = K.copy()
            Ks_[:2] *= scale_img
            for (x0, y0, w, h) in boxes:
                mx, my, inside = _project_maps(Ks_, R, img.shape[1], img.shape[0],
                                               scale_w, H, x0, y0, w, h, lon0)
                if not inside.any():
                    continue
                wimg = cv2.remap(img, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
                m = (inside.astype(np.uint8) * 255)
                m = cv2.erode(m, np.ones((3, 3), np.uint8))  # avoid edge bleed
                warped.append(wimg)
                masks.append(m)
                corners.append((x0, y0))
                owner.append(idx)
        return warped, masks, corners, owner

    # ---- seams and exposure at low resolution
    _report(progress, 55, "Matching brightness between photos")
    seam_w = min(SEAM_WIDTH, width)
    seam_img_scale = seam_w / width
    small_imgs = [cv2.resize(im, None, fx=seam_img_scale, fy=seam_img_scale, interpolation=cv2.INTER_AREA)
                  for im in images]
    s_warped, s_masks, s_corners, s_owner = warp_all(seam_w, small_imgs, seam_img_scale)

    compensator = cv2.detail.ExposureCompensator_createDefault(cv2.detail.ExposureCompensator_GAIN_BLOCKS)
    s_umasks = [cv2.UMat(m) for m in s_masks]
    compensator.feed(corners=s_corners, images=[cv2.UMat(w) for w in s_warped], masks=s_umasks)

    _report(progress, 62, "Finding the best seams")
    seam_finder = cv2.detail_GraphCutSeamFinder("COST_COLOR")
    s_f32 = [cv2.UMat(w.astype(np.float32)) for w in s_warped]
    s_umasks = seam_finder.find(s_f32, s_corners, s_umasks)
    seam_masks = [m.get() if isinstance(m, cv2.UMat) else m for m in s_umasks]
    # Seams only matter where photos overlap. Where no other photo covers a
    # spot, give it fully to this photo, so the outer edge of the panorama
    # follows the exact full-resolution photo edge instead of a blocky
    # low-resolution seam mask.
    s_pad = max([max(0, -c[0]) for c in s_corners] +
                [max(0, c[0] + m.shape[1] - seam_w) for c, m in zip(s_corners, s_masks)] + [0])
    count = np.zeros((seam_w // 2, seam_w + 2 * s_pad), np.uint8)
    for (x, y), m in zip(s_corners, s_masks):
        count[y:y + m.shape[0], x + s_pad:x + s_pad + m.shape[1]] += (m > 0)
    for k, ((x, y), m) in enumerate(zip(s_corners, s_masks)):
        others = count[y:y + m.shape[0], x + s_pad:x + s_pad + m.shape[1]] - (m > 0)
        others = cv2.erode((others > 0).astype(np.uint8), np.ones((3, 3), np.uint8), iterations=2)
        seam_masks[k] = np.where(others == 0, 255, seam_masks[k]).astype(np.uint8)

    # ---- full resolution compose
    _report(progress, 70, "Building the full-size panorama")
    warped, masks, corners, owner = warp_all(width, images, 1.0)
    pad = max([max(0, -c[0]) for c in corners] + [max(0, c[0] + w.shape[1] - width) for c, w in zip(corners, warped)] + [0])
    blender = cv2.detail_MultiBandBlender()
    blender.setNumBands(int(max(1, min(7, math.log2(width / 64)))))
    blender.prepare((-pad, 0, width + 2 * pad, height))
    for k, (wimg, m, corner) in enumerate(zip(warped, masks, corners)):
        compensator.apply(k, (int(corner[0] * seam_img_scale), int(corner[1] * seam_img_scale)), wimg, m)
        # Dilate at low resolution first (as OpenCV's own stitcher does) so the
        # enlarged seam masks overlap and leave no unfilled line between photos.
        sm = cv2.dilate(seam_masks[k], np.ones((3, 3), np.uint8), iterations=2)
        sm = cv2.resize(sm, (m.shape[1], m.shape[0]), interpolation=cv2.INTER_LINEAR)
        final_mask = cv2.bitwise_and(sm, m)
        blender.feed(wimg.astype(np.int16), final_mask, corner)
        _report(progress, 70 + int(20 * (k + 1) / len(warped)), "Blending the seams")
    result, result_mask = blender.blend(None, None)
    result = np.clip(result, 0, 255).astype(np.uint8)
    result = result[:, pad:pad + width]
    result_mask = result_mask[:, pad:pad + width]

    # ---- areas no photo covered
    _report(progress, 92, "Marking the parts no photo covered")
    cover = (result_mask > 0).astype(np.uint8) * 255
    coverage = _sphere_coverage(cover)
    if grade is not None:
        result = grade(result, cover)
    result = _fill_uncovered(result, cover, fill)

    pano_path = os.path.join(out_dir, "panorama.jpg")
    mask_path = os.path.join(out_dir, "coverage.png")
    preview_path = os.path.join(out_dir, "preview.jpg")
    _imwrite(pano_path, result, [cv2.IMWRITE_JPEG_QUALITY, 92])
    _imwrite(mask_path, cv2.resize(cover, (width // 4, height // 4), interpolation=cv2.INTER_AREA))
    _imwrite(preview_path, cv2.resize(result, (1024, 512), interpolation=cv2.INTER_AREA),
             [cv2.IMWRITE_JPEG_QUALITY, 85])
    _report(progress, 100, "Done")
    hfov = 2 * math.degrees(math.atan(images[0].shape[1] / 2 / focal))
    res = StitchResult(pano_path, mask_path, preview_path, width, height, coverage,
                       keep, dropped, hfov, center_yaw)
    res.overlap = overlap
    res.solved_hfov = solved_hfov
    res.linked = linked
    res.lon0 = lon0
    return res


def _best_seam(spans, bins=720):
    """Longitude for the panorama's left/right edge: middle of the widest gap
    between photos, or where the fewest photos overlap if they go all round."""
    count = np.zeros(bins, np.int32)
    for lo, hi in spans:
        a = int(math.floor((lo + math.pi) / (2 * math.pi) * bins))
        b = int(math.ceil((hi + math.pi) / (2 * math.pi) * bins))
        idx = np.arange(a, b) % bins
        count[idx] += 1
    free = count == 0
    if free.any() and not free.all():
        # widest circular run of free bins
        start = int(np.argmax(~free))  # a covered bin to start scanning from
        best_len, best_mid, run = 0, 0, 0
        for k in range(1, bins + 1):
            i = (start + k) % bins
            if free[i]:
                run += 1
                if run > best_len:
                    best_len, best_mid = run, i - run / 2 + 0.5
            else:
                run = 0
        b = best_mid
    else:
        b = int(np.argmin(count)) + 0.5
    return (b / bins) * 2 * math.pi - math.pi


def _sphere_coverage(mask):
    """Fraction of the sphere's area that mask covers (rows weighted by cos lat)."""
    h = mask.shape[0]
    w = np.cos((np.arange(h) + 0.5) / h * np.pi - np.pi / 2)
    rows = (mask > 0).mean(axis=1)
    return float((rows * w).sum() / w.sum())


def _fill_uncovered(img, cover, fill):  # fill: room | blur | plain
    """Fill parts no photo saw, without inventing any detail."""
    holes = cover == 0
    if not holes.any():
        return img
    h, w = cover.shape
    if fill == "plain":
        out = img.copy()
        out[holes] = (58, 58, 58)
        return out
    if fill == "room":
        return _continue_room(img, cover)
    # Soft smear of the nearest real colours: inpaint a tiny copy and enlarge
    # it. At 128 px wide no shapes or textures can survive, only colour.
    sw, sh = 128, 64
    small = cv2.resize(img, (sw, sh), interpolation=cv2.INTER_AREA)
    smask = cv2.resize(cover, (sw, sh), interpolation=cv2.INTER_AREA)
    hole_small = (smask < 250).astype(np.uint8) * 255
    # wrap horizontally so the smear continues across the left/right edge
    wrap = 16
    small_w = np.concatenate([small[:, -wrap:], small, small[:, :wrap]], axis=1)
    hole_w = np.concatenate([hole_small[:, -wrap:], hole_small, hole_small[:, :wrap]], axis=1)
    filled = cv2.inpaint(small_w, hole_w, 6, cv2.INPAINT_TELEA)
    filled = cv2.GaussianBlur(filled, (0, 0), 4, borderType=cv2.BORDER_REFLECT)[:, wrap:-wrap]
    # Slightly darken so it reads as "not photographed".
    filled = (filled.astype(np.float32) * 0.85).astype(np.uint8)
    # Enlarge in two steps with a blur in between so no banding shows.
    q = cv2.resize(filled, (w // 4, h // 4), interpolation=cv2.INTER_LINEAR)
    q = cv2.GaussianBlur(q, (0, 0), w / 4 / 128)
    big = cv2.resize(q, (w, h), interpolation=cv2.INTER_LINEAR)
    # The blender leaves a slightly dark rim on the outermost few pixels of
    # the photos; let the fill cover that rim, then feather into the hole.
    rim = max(2, w // 1400)
    core = cv2.erode(cover, np.ones((3, 3), np.uint8), iterations=rim)
    alpha = cv2.GaussianBlur((core > 0).astype(np.float32), (0, 0), rim)
    alpha = np.maximum(alpha, (core > 0).astype(np.float32))[..., None]
    out = img.astype(np.float32) * alpha + big.astype(np.float32) * (1 - alpha)
    return out.astype(np.uint8)


def _nearest_real(real):
    """Per row, the nearest real column to the left and right (cyclic),
    as index arrays; -1 where a row has no real pixel."""
    h, w = real.shape
    t = np.concatenate([real, real, real], 1)
    idx = np.where(t, np.arange(3 * w)[None, :], -1)
    left = np.maximum.accumulate(idx, axis=1)[:, w:2 * w]
    idx2 = np.where(t, np.arange(3 * w)[None, :], 10 ** 9)
    right = np.minimum.accumulate(idx2[:, ::-1], axis=1)[:, ::-1][:, w:2 * w]
    has = real.any(1)
    left[~has] = -1
    right[~has] = -1
    return left - w, right - w  # may be outside [0, w): cyclic


def _blur_wrap(a, sx, sy=None):
    """Gaussian blur that wraps around the left/right edge of a panorama."""
    p = int(3 * sx) + 2
    t = np.concatenate([a[:, -p:], a, a[:, :p]], 1)
    return cv2.GaussianBlur(t, (0, 0), sigmaX=sx, sigmaY=sy if sy is not None else sx)[:, p:-p]


def _continue_room(img, cover):
    """Continue the room into the parts no photo saw, the way a wall goes on:
    each row of the panorama (a level horizon makes ceiling, wall and floor
    run along rows) is carried across the gap from the real pixels on both
    sides, with the light changing smoothly from one side to the other. Fine
    texture (wall panels, carpet grain) is mirrored in from the nearest plain
    real area and fades out with distance. No objects are drawn: edges of
    furniture and pictures are kept out of the texture. coverage.png still
    marks these areas as not photographed."""
    h, w = cover.shape
    # ---- light: row-wise interpolation at low resolution, from surfaces only
    sw, sh = 512, 256
    small = cv2.resize(img, (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32)
    real = cv2.resize(cover, (sw, sh), interpolation=cv2.INTER_AREA) > 250
    real = cv2.erode(real.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0  # skip the blended rim
    hsv = cv2.cvtColor(small.astype(np.uint8), cv2.COLOR_BGR2HSV)
    # walls, ceiling and floor are pale and unsaturated; furniture mostly isn't
    lab = cv2.cvtColor(small.astype(np.uint8), cv2.COLOR_BGR2LAB).astype(np.float32)
    chroma = np.hypot(lab[..., 1] - 128, lab[..., 2] - 128)
    surf = real & (hsv[..., 2] > 70) & (hsv[..., 2] < 240) & (chroma < 14) & (hsv[..., 1] < 50)
    m = surf.astype(np.float32)
    band = 25  # about 18 degrees: colour taken from a band, not one column
    pad = band
    def hbox(a):
        t = np.concatenate([a[:, -pad:], a, a[:, :pad]], 1)
        return cv2.blur(t, (band, 3))[:, pad:-pad]
    num = hbox(small * m[..., None])
    den = hbox(m)
    left, right = _nearest_real(real)
    row_has = real.any(1)
    xs = np.arange(sw)[None, :].repeat(sh, 0)
    rows = np.arange(sh)[:, None].repeat(sw, 1)
    sl = np.mod(left - band // 2, sw)
    sr = np.mod(right + band // 2, sw)
    dl = (xs - left).astype(np.float32)
    dr = (right - xs).astype(np.float32)
    t = np.clip(dl / np.maximum(dl + dr, 1e-6), 0, 1)
    t = t * t * (3 - 2 * t)
    wl = den[rows, sl] * (1 - t)
    wr = den[rows, sr] * t
    val = num[rows, sl] * (1 - t)[..., None] + num[rows, sr] * t[..., None]
    wsum = wl + wr
    fill = val / np.maximum(wsum, 1e-6)[..., None] * np.minimum(1.0, wsum * 8)[..., None]
    known = (~real) & row_has[:, None] & (wsum > 0.05)
    # everything else (rows past the photos, rows with only furniture):
    # pyramid push-pull from what is known, so it grows smoothly
    w8 = np.where(real, m, known.astype(np.float32))
    base = np.where(real[..., None], small, fill)
    acc = base * w8[..., None]
    levels = [(acc, w8)]
    while levels[-1][1].shape[1] > 8:
        a_, w_ = levels[-1]
        levels.append((cv2.resize(a_, (a_.shape[1] // 2, a_.shape[0] // 2), interpolation=cv2.INTER_AREA),
                       cv2.resize(w_, (w_.shape[1] // 2, w_.shape[0] // 2), interpolation=cv2.INTER_AREA)))
    a_, w_ = levels[-1]
    est = a_ / np.maximum(w_, 1e-6)[..., None]
    if (w_ <= 1e-6).any():
        est[w_ <= 1e-6] = (a_.reshape(-1, 3).sum(0) / max(w_.sum(), 1e-6))
    for a_, w_ in reversed(levels[:-1]):
        up = cv2.resize(est, (a_.shape[1], a_.shape[0]), interpolation=cv2.INTER_LINEAR)
        cur = a_ / np.maximum(w_, 1e-6)[..., None]
        k = np.clip(w_ * 2, 0, 1)[..., None]
        est = cur * k + up * (1 - k)
    out_small = np.where(real[..., None], small, est)
    sm = _blur_wrap(out_small, 4.0, 6.0)
    out_small = np.where(real[..., None], small, sm)
    big = cv2.resize(out_small, (w, h), interpolation=cv2.INTER_CUBIC)

    # ---- texture: mirrored fine detail from plain real areas, fading out
    hw, hh = w // 2, h // 2
    half = cv2.resize(img, (hw, hh), interpolation=cv2.INTER_AREA).astype(np.float32)
    rh = cv2.resize(cover, (hw, hh), interpolation=cv2.INTER_NEAREST) > 250
    rh = cv2.erode(rh.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    sig = max(2.0, hw / 900)
    # grain only: brightness detail, the same on all channels, never colour
    lum = cv2.cvtColor(half.astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32)
    d1 = lum - cv2.GaussianBlur(lum, (0, 0), sig)
    col = np.abs(half - cv2.GaussianBlur(half, (0, 0), sig * 3)).max(2)
    busy = cv2.GaussianBlur(np.maximum(np.abs(d1), col * 0.5), (0, 0), sig * 3)
    plain = np.clip((9.0 - busy) / 5.0, 0, 1)  # furniture edges and pictures: no
    detail = np.repeat(np.clip(d1 * plain, -14, 14)[..., None], 3, axis=2)
    lh, rgt = _nearest_real(rh)
    xs = np.arange(hw)[None, :].repeat(hh, 0)
    dl = xs - lh
    dr = rgt - xs
    use_left = dl <= dr
    d = np.where(use_left, dl, dr)
    src = np.where(use_left, lh - d, rgt + d)
    src = np.mod(src, hw)
    rows = np.arange(hh)[:, None].repeat(hw, 1)
    ok = rh[rows, src] & rh.any(1)[:, None]
    fade = 0.8 * np.exp(-d.astype(np.float32) / (hw * 0.03)) * ok
    tex = detail[rows, src] * fade[..., None]
    tex = cv2.resize(tex, (w, h), interpolation=cv2.INTER_LINEAR)
    filled = np.clip(big + tex, 0, 255)

    rim = max(2, w // 1400)
    core = cv2.erode(cover, np.ones((3, 3), np.uint8), iterations=rim)
    alpha = cv2.GaussianBlur((core > 0).astype(np.float32), (0, 0), rim)
    alpha = np.maximum(alpha, (core > 0).astype(np.float32))[..., None]
    return (img.astype(np.float32) * alpha + filled * (1 - alpha)).astype(np.uint8)


def _imwrite(path, img, params=None):
    ext = os.path.splitext(path)[1]
    ok, buf = cv2.imencode(ext, img, params or [])
    if not ok:
        raise StitchError("Could not save the panorama.")
    buf.tofile(path)  # works with non-ASCII Windows paths


def import_equirect(path, out_dir, max_width=MAX_WIDTH):
    """Use a finished 360 photo (2:1) as a room, unchanged apart from size."""
    os.makedirs(out_dir, exist_ok=True)
    img = _read(path)
    h, w = img.shape[:2]
    if abs(w / h - 2.0) > 0.05:
        raise StitchError("This is not a 360 photo (it should be twice as wide as it is tall). "
                          "Add it as a normal photo instead.")
    if w > max_width:
        img = cv2.resize(img, (max_width, max_width // 2), interpolation=cv2.INTER_AREA)
    h, w = img.shape[:2]
    pano_path = os.path.join(out_dir, "panorama.jpg")
    _imwrite(pano_path, img, [cv2.IMWRITE_JPEG_QUALITY, 92])
    cover = np.full((h // 4, w // 4), 255, np.uint8)
    mask_path = os.path.join(out_dir, "coverage.png")
    _imwrite(mask_path, cover)
    preview_path = os.path.join(out_dir, "preview.jpg")
    _imwrite(preview_path, cv2.resize(img, (1024, 512), interpolation=cv2.INTER_AREA),
             [cv2.IMWRITE_JPEG_QUALITY, 85])
    return StitchResult(pano_path, mask_path, preview_path, w, h, 1.0, [0], [], 360.0, 0.0)
