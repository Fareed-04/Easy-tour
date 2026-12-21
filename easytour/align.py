"""Robust rotation-only alignment for handheld room photos, and auto-levelling.

Why not OpenCV's stitching estimator: phone photos of a room taken while
turning often overlap by only 10-20 degrees, and the photographer's body moves
a little between shots (parallax). OpenCV's homography estimator then drops
most photos. Here every pair is matched with a pure-rotation model fitted by
RANSAC on viewing rays (two matches are enough for a hypothesis, so small
overlaps work), the strongest pairs form a spanning tree, and one global
least-squares solve refines all rotations and the shared focal length with a
robust (Huber) loss, so a few parallax matches can't twist the result.

Levelling: rooms are full of vertical lines (door frames, wall corners,
shelves). Their common vanishing direction in each photo is the true "up".
All photos vote, and the whole panorama is rotated so up is up. This is what
stops a room from feeling tilted or "seasick" in a 360 viewer.

Camera convention (OpenCV): x right, y down, z forward. R is camera-to-world.
"""
from __future__ import annotations

import math

import cv2
import numpy as np

try:
    from scipy.optimize import least_squares
except Exception:  # pragma: no cover
    least_squares = None

WORK_SIDE = 1400          # long side of the images used for matching
RANSAC_DEG = 1.0          # inlier threshold on the sphere (allows a little parallax)
MIN_INLIERS = 8
MIN_NCC = 0.15           # gradient correlation of the overlap after alignment
UP = np.array([0.0, -1.0, 0.0])


# ------------------------------------------------------------------ helpers --

def _rodrigues(v):
    return cv2.Rodrigues(np.asarray(v, np.float64).reshape(3, 1))[0]


def _kabsch(a, b):
    """R with b ~ R a (rows are unit vectors)."""
    H = a.T @ b
    U, _, Vt = np.linalg.svd(H)
    d = np.sign(np.linalg.det(Vt.T @ U.T))
    return Vt.T @ np.diag([1, 1, d]) @ U.T


def rotate_onto(a, b):
    """Smallest rotation taking unit vector a onto unit vector b."""
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    v = np.cross(a, b)
    s = np.linalg.norm(v)
    c = float(np.dot(a, b))
    if s < 1e-9:
        return np.eye(3) if c > 0 else _rodrigues(np.array([1.0, 0, 0]) * math.pi)
    return _rodrigues(v / s * math.atan2(s, c))


def _rays(pts, w, h, f):
    r = np.stack([(pts[:, 0] - w / 2) / f, (pts[:, 1] - h / 2) / f, np.ones(len(pts))], 1)
    return r / np.linalg.norm(r, axis=1, keepdims=True)


# --------------------------------------------------------------- features --

def features(images, progress=None):
    sift = cv2.SIFT_create(nfeatures=8000, contrastThreshold=0.02)
    out = []
    for i, img in enumerate(images):
        h, w = img.shape[:2]
        s = min(1.0, WORK_SIDE / max(h, w))
        g = cv2.cvtColor(cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        g = cv2.createCLAHE(2.0, (8, 8)).apply(g)  # dim corners of rooms still give features
        kp, des = sift.detectAndCompute(g, None)
        if des is None:
            kp, des = [], np.zeros((0, 128), np.float32)
        # RootSIFT: more reliable matching on repetitive textures
        des = np.sqrt(des / (des.sum(1, keepdims=True) + 1e-7)).astype(np.float32)
        pts = np.float32([k.pt for k in kp]).reshape(-1, 2) / s
        out.append((pts, des))
        if progress:
            progress(5 + int(20 * (i + 1) / len(images)), f"Finding details in photo {i + 1} of {len(images)}")
    return out


def _grad(g):
    return np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))


def verify(ia, ib, R, fa, fb):
    """Photometric check of a rotation (ray_b ~ R ray_a): warp b onto a at
    1/8 size and correlate edge strength in the overlap. Repeating ceiling
    tiles or wall panels can fool feature matching; they can't fool this,
    because a wrong rotation lines up the wrong edges everywhere else.
    Returns (overlap fraction of a, correlation)."""
    s = 0.125
    ga = cv2.cvtColor(cv2.resize(ia, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
    gb = cv2.cvtColor(cv2.resize(ib, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
    Ka = np.array([[fa * s, 0, ga.shape[1] / 2], [0, fa * s, ga.shape[0] / 2], [0, 0, 1]])
    Kb = np.array([[fb * s, 0, gb.shape[1] / 2], [0, fb * s, gb.shape[0] / 2], [0, 0, 1]])
    if (R @ np.array([0, 0, 1.0]))[2] < 0.05:
        return 0.0, 0.0
    H = Ka @ R.T @ np.linalg.inv(Kb)
    size = (ga.shape[1], ga.shape[0])
    wb = cv2.warpPerspective(_grad(gb), H, size)
    m = cv2.warpPerspective(np.ones_like(gb), H, size) > 0.99
    m = cv2.erode(m.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    if m.sum() < 200:
        return float(m.mean()), 0.0
    x = _grad(ga)[m]
    y = wb[m]
    x = x - x.mean()
    y = y - y.mean()
    return float(m.mean()), float((x * y).sum() / math.sqrt((x * x).sum() * (y * y).sum() + 1e-6))


def _pair(fa, fb, sa, sb, f0a, f0b, rng):
    """Rotation between two photos, or None. Returns (R_ab, pts_a, pts_b)
    with ray_b ~ R_ab ray_a."""
    (pa, da), (pb, db) = fa, fb
    if len(da) < 8 or len(db) < 8:
        return None
    m = cv2.BFMatcher(cv2.NORM_L2).knnMatch(da, db, k=2)
    good = [x[0] for x in m if len(x) == 2 and x[0].distance < 0.8 * x[1].distance]
    if len(good) < MIN_INLIERS:
        return None
    A = pa[[g.queryIdx for g in good]]
    B = pb[[g.trainIdx for g in good]]
    a = _rays(A, sa[1], sa[0], f0a)
    b = _rays(B, sb[1], sb[0], f0b)
    th = math.cos(math.radians(RANSAC_DEG * 2.5))  # loose first; focal not known exactly
    best, best_n = None, 0
    n = len(a)
    for _ in range(min(2000, 40 * n)):
        i, j = rng.choice(n, 2, replace=False)
        if abs(np.dot(a[i], a[j])) > 0.9995:
            continue
        R = _kabsch(a[[i, j]], b[[i, j]])
        inl = ((a @ R.T) * b).sum(1) > th
        k = int(inl.sum())
        if k > best_n:
            best, best_n = inl, k
    if best is None or best_n < MIN_INLIERS:
        return None
    R = _kabsch(a[best], b[best])
    inl = ((a @ R.T) * b).sum(1) > math.cos(math.radians(RANSAC_DEG * 2.5))
    R = _kabsch(a[inl], b[inl])
    if inl.sum() < MIN_INLIERS or inl.sum() < 0.08 * n:
        return None
    # the inliers must be spread out, not one small patch
    spread = np.ptp(A[inl], axis=0)
    if spread.max() < 0.08 * max(sa):
        return None
    return R, A[inl], B[inl]


# ------------------------------------------------------------------ solve --

def solve(images, focal_guess, focal_known=None, progress=None, seed=0):
    """Rotations for the largest group of photos that join up.

    focal_guess: per photo focal length (pixels) to start from.
    focal_known: per photo True when the focal came from EXIF/the device.
    Returns dict(keep, Rs, focals, pairs) or None when no two photos join.
    """
    n = len(images)
    sizes = [im.shape[:2] for im in images]
    feats = features(images, progress)
    rng = np.random.default_rng(seed)
    if progress:
        progress(28, "Matching the photos to each other")
    pairs = {}
    cand = [(i, j) for i in range(n) for j in range(i + 1, n)]
    if n > 24:  # only neighbours in shooting order (and wrap-around)
        cand = [(i, j) for i, j in cand if min(j - i, n - (j - i)) <= 3]
    for k, (i, j) in enumerate(cand):
        r = _pair(feats[i], feats[j], sizes[i], sizes[j], focal_guess[i], focal_guess[j], rng)
        if r:
            _, ncc = verify(images[i], images[j], r[0], focal_guess[i], focal_guess[j])
            need = MIN_NCC if len(r[1]) >= 14 else 2 * MIN_NCC
            if ncc >= need:
                pairs[(i, j)] = r
        if progress and k % 5 == 0:
            progress(28 + int(12 * (k + 1) / len(cand)), "Matching the photos to each other")
    if not pairs:
        return None

    weight = {p: len(v[1]) for p, v in pairs.items()}
    # connected groups of photos, biggest first
    parent = list(range(n))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for i, j in pairs:
        parent[find(i)] = find(j)
    comps = {}
    for i in range(n):
        comps.setdefault(find(i), []).append(i)
    comps = sorted(comps.values(), key=lambda c: (-len(c), c[0]))
    if len(comps[0]) < 2:
        return None
    groups = []
    for ci, comp in enumerate(comps):
        if len(comp) == 1:
            groups.append({"keep": comp, "Rs": [np.eye(3)], "focal": None, "rms": 0.0})
            continue
        if progress and ci == 0:
            progress(42, "Fine-tuning the alignment")
        groups.append(_solve_group(comp, pairs, weight, sizes, focal_guess, focal_known, rng))
    f = groups[0]["focal"]
    for g in groups:
        if g["focal"] is None:
            g["focal"] = f
    return {"groups": groups, "focal": f}


def _solve_group(comp, pairs, weight, sizes, focal_guess, focal_known, rng):
    """Spanning tree on the strongest links, then one robust least-squares
    solve of all rotations and the shared focal length."""
    deg = {i: 0 for i in comp}
    for (i, j), w in weight.items():
        if i in deg and j in deg:
            deg[i] += w
            deg[j] += w
    root = max(comp, key=lambda i: deg[i])
    Rs = {root: np.eye(3)}
    while True:
        best = None
        for (i, j), w in weight.items():
            if i in deg and j in deg and (i in Rs) != (j in Rs) and (best is None or w > best[0]):
                best = (w, i, j)
        if best is None:
            break
        _, i, j = best
        R_ij = pairs[(i, j)][0]  # ray_j ~ R_ij ray_i ;  world = R_i ray_i = R_j ray_j
        if i in Rs:
            Rs[j] = Rs[i] @ R_ij.T
        else:
            Rs[i] = Rs[j] @ R_ij
    keep = sorted(Rs)
    idx = {c: k for k, c in enumerate(keep)}
    used = [(i, j) for (i, j) in pairs if i in idx and j in idx]
    f0 = float(np.median([focal_guess[i] for i in keep]))
    known = focal_known is not None and all(focal_known[i] for i in keep)
    obs = []
    for (i, j) in used:
        _, A, B = pairs[(i, j)]
        if len(A) > 250:
            sel = rng.choice(len(A), 250, replace=False)
            A, B = A[sel], B[sel]
        obs.append((idx[i], idx[j], A, B, sizes[i], sizes[j]))
    x0 = np.concatenate([cv2.Rodrigues(Rs[c])[0].ravel() for c in keep] + [[0.0]])
    r0 = idx[root]

    def unpack(x):
        return [_rodrigues(x[3 * k:3 * k + 3]) for k in range(len(keep))], f0 * math.exp(x[-1])

    def residuals(x):
        R, f = unpack(x)
        res = []
        for a, b, A, B, sa, sb in obs:
            ra = _rays(A, sa[1], sa[0], f) @ R[a].T
            rb = _rays(B, sb[1], sb[0], f) @ R[b].T
            res.append(((ra - rb) * f).ravel())
        prior = (50.0 if known else 4.0) * x[-1] * 100
        anchor = x[3 * r0:3 * r0 + 3] - x0[3 * r0:3 * r0 + 3]  # gauge: the root stays put
        return np.concatenate(res + [[prior], anchor * 1e3])

    if least_squares is not None and obs:
        x = least_squares(residuals, x0, loss="huber", f_scale=2.0, max_nfev=200, x_scale="jac").x
    else:  # pragma: no cover
        x = x0
    R, f = unpack(x)
    if not (0.6 * f0 < f < 1.6 * f0):
        f = f0
    rms = []
    for a, b, A, B, sa, sb in obs:
        ra = _rays(A, sa[1], sa[0], f) @ R[a].T
        rb = _rays(B, sb[1], sb[0], f) @ R[b].T
        rms.append(float(np.sqrt((((ra - rb) * f) ** 2).sum(1).mean())))
    return {"keep": keep, "Rs": R, "focal": f, "rms": float(np.median(rms)) if rms else 0.0}


def _yaw(R):
    z = R[:, 2]
    return math.atan2(z[0], z[2])


def _Ry(t):
    c, s = math.cos(t), math.sin(t)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def _search_yaw(images, group, others, focal):
    """Best extra yaw (radians) for a group against fixed groups, or None."""
    if not others:
        return None
    small = {}

    def score(d):
        Q = _Ry(d)
        tot, n = 0.0, 0
        for i, R in zip(group["keep"], group["Rs"]):
            Rb = Q @ R
            for o in others:
                for j, Ra in zip(o["keep"], o["Rs"]):
                    R_ab = Rb.T @ Ra  # ray_b = Rb^T Ra ray_a
                    if (R_ab @ np.array([0, 0, 1.0]))[2] < 0.2:
                        continue
                    ov, c = verify(small.setdefault(j, images[j]), small.setdefault(i, images[i]), R_ab, focal, focal)
                    if ov > 0.04:
                        tot += c * min(1.0, ov / 0.15)
                        n += 1
        return tot, n
    best = (-1.0, 0, None)
    for deg in range(-50, 51, 2):
        sc, n = score(math.radians(deg))
        if n and sc > best[0]:
            best = (sc, n, math.radians(deg))
    if best[2] is None:
        return None
    d0 = best[2]
    for k in np.linspace(-2, 2, 9):
        sc, n = score(d0 + math.radians(k))
        if n and sc > best[0]:
            best = (sc, n, d0 + math.radians(k))
    return best[2] if best[0] / max(1, best[1]) > 0.25 else None


def place_groups(images, groups, n_total):
    """Level every group, then put groups that didn't join each other around
    the circle in shooting order, sharing out the angle nobody photographed.
    Returns (order, Ks, Rs, guessed) for all photos."""
    focal = groups[0]["focal"]
    placed = []
    for g in groups:
        ims = [images[i] for i in g["keep"]]
        Ks = [np.array([[focal, 0, im.shape[1] / 2], [0, focal, im.shape[0] / 2], [0, 0, 1]], np.float64) for im in ims]
        if len(ims) > 1:
            Rs, _ = level(ims, Ks, g["Rs"])
        else:
            Rs = level_each(ims, Ks, [np.eye(3)])
        placed.append({"keep": g["keep"], "Ks": Ks, "Rs": Rs})
    guessed = len(placed) > 1
    if guessed:
        main = placed[0]
        # which way did the photographer turn? (yaw grows with photo order?)
        ordered = sorted(zip(main["keep"], main["Rs"]), key=lambda t: t[0])
        turn = 0.0
        for (_, A), (_, B) in zip(ordered, ordered[1:]):
            turn += ((_yaw(B) - _yaw(A) + math.pi) % (2 * math.pi)) - math.pi
        sign = 1.0 if turn >= 0 else -1.0
        hf = [2 * math.atan(im.shape[1] / 2 / focal) for im in images]

        def extent(p):
            ys = [_yaw(R) for R in p["Rs"]]
            ref = ys[int(np.argmin(p["keep"]))]
            rel = [sign * (((y - ref + math.pi) % (2 * math.pi)) - math.pi) for y in ys]
            lo = min(r - hf[k] / 2 for r, k in zip(rel, p["keep"]))
            hi = max(r + hf[k] / 2 for r, k in zip(rel, p["keep"]))
            return ref, lo, hi
        seq = sorted(placed, key=lambda p: min(p["keep"]))
        spans = [extent(p) for p in seq]
        free = 2 * math.pi - sum(hi - lo for _, lo, hi in spans)
        gap = max(0.0, free / len(seq))
        cursor = None
        seq[0]["fixed"] = True
        for p, (ref, lo, hi) in zip(seq, spans):
            if cursor is None:
                cursor = ref + sign * hi  # the first group stays where it is
                continue
            # this group's left edge goes one gap after the previous right edge
            new_ref = cursor + sign * (gap - lo)
            p["Rs"] = [_Ry(new_ref - ref) @ R for R in p["Rs"]]
            # The guess is then checked against the photos already placed: turn
            # this group in small steps and keep the angle where edges line up.
            d = _search_yaw(images, p, [q for q in seq if q is not p and "fixed" in q], focal)
            if d is not None:
                p["Rs"] = [_Ry(d) @ R for R in p["Rs"]]
                new_ref += d
            p["fixed"] = True
            cursor = new_ref + sign * hi
        seq[0]["fixed"] = True
    order, Ks, Rs = [], [], []
    for p in placed:
        order += p["keep"]
        Ks += p["Ks"]
        Rs += p["Rs"]
    return order, Ks, Rs, guessed


# ------------------------------------------------------------- levelling --

def vertical_direction(img, f):
    """Up direction in camera coordinates from the photo's vertical lines,
    with a confidence (total length of supporting lines, in image widths).
    Returns (None, 0) when the photo has too few vertical lines."""
    h, w = img.shape[:2]
    s = min(1.0, 1200 / max(h, w))
    g = cv2.cvtColor(cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    try:
        lsd = cv2.createLineSegmentDetector(cv2.LSD_REFINE_STD)
        segs = lsd.detect(g)[0]
    except Exception:
        segs = None
    if segs is None:
        e = cv2.Canny(g, 60, 160)
        segs = cv2.HoughLinesP(e, 1, np.pi / 360, 60, minLineLength=int(0.06 * max(g.shape)), maxLineGap=4)
    if segs is None:
        return None, 0.0
    segs = segs.reshape(-1, 4).astype(np.float64) / s
    d = segs[:, 2:] - segs[:, :2]
    length = np.hypot(d[:, 0], d[:, 1])
    ang = np.degrees(np.arctan2(np.abs(d[:, 0]), np.abs(d[:, 1])))  # 0 = vertical in the image
    keep = (length > 0.04 * max(h, w)) & (ang < 30)
    segs, length = segs[keep], length[keep]
    if len(segs) < 4:
        return None, 0.0
    p1 = np.stack([(segs[:, 0] - w / 2) / f, (segs[:, 1] - h / 2) / f, np.ones(len(segs))], 1)
    p2 = np.stack([(segs[:, 2] - w / 2) / f, (segs[:, 3] - h / 2) / f, np.ones(len(segs))], 1)
    nrm = np.cross(p1, p2)
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True)
    rng = np.random.default_rng(1)
    th = math.sin(math.radians(1.0))
    best, best_score = None, 0.0
    for _ in range(400):
        i, j = rng.choice(len(nrm), 2, replace=False, p=length / length.sum())
        v = np.cross(nrm[i], nrm[j])
        if np.linalg.norm(v) < 1e-6:
            continue
        v /= np.linalg.norm(v)
        inl = np.abs(nrm @ v) < th
        sc = length[inl].sum()
        if sc > best_score:
            best, best_score = inl, sc
    if best is None or best.sum() < 4:
        return None, 0.0
    M = (nrm[best] * length[best, None]).T @ nrm[best]
    v = np.linalg.eigh(M)[1][:, 0]
    if v[1] > 0:
        v = -v
    tilt = math.degrees(math.acos(min(1.0, -v[1])))
    if tilt > 35:
        return None, 0.0
    conf = float(length[best].sum() / max(h, w))
    if conf < 1.0:
        return None, 0.0
    return v, conf


def level(images, Ks, Rs):
    """Rotate all cameras together so the room's vertical lines are vertical.
    Returns (Rs, degrees_corrected)."""
    votes, weights = [], []
    for img, K, R in zip(images, Ks, Rs):
        v, conf = vertical_direction(img, K[0, 0])
        if v is not None:
            votes.append(R @ v)
            weights.append(conf)
    if votes:
        V = np.array(votes)
        Wt = np.array(weights)
        up = (V * Wt[:, None]).sum(0)
        up /= np.linalg.norm(up)
        ok = V @ up > math.cos(math.radians(4))  # ignore photos that disagree
        if ok.sum():
            up = (V[ok] * Wt[ok, None]).sum(0)
            up /= np.linalg.norm(up)
    elif len(Rs) >= 3:
        # no vertical lines: people hold phones level, so the cameras' x axes
        # lie in the horizontal plane; up is that plane's normal
        X = np.array([R[:, 0] for R in Rs])
        up = np.linalg.eigh(X.T @ X)[1][:, 0]
        mean_y = np.mean([R[:, 1] for R in Rs], axis=0)
        if np.dot(up, -mean_y) < 0:
            up = -up
    else:
        return Rs, 0.0
    G = rotate_onto(up, UP)
    deg = math.degrees(math.acos(np.clip(np.dot(up, UP), -1, 1)))
    if deg > 30:
        return Rs, 0.0
    return [G @ R for R in Rs], deg


def level_each(images, Ks, Rs):
    """For photos placed apart (no overlap): level each one by its own lines."""
    out = []
    for img, K, R in zip(images, Ks, Rs):
        v, _ = vertical_direction(img, K[0, 0])
        if v is None:
            out.append(R)
            continue
        C = rotate_onto(v, UP)  # in camera space: C v = up
        out.append(R @ C)
    return out
