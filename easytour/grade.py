"""Grading: the part of the look that makes a tour feel professional.

Order (from the playbook): work in linear light, white balance from the
brightest neutral surfaces, local tone mapping of the finished panorama only
(never per photo), then three client sliders in OKLab, an optional studio LUT,
and a gain that matches each room to the tour's average.

Everything here changes brightness and colour only. No pixel is moved, added
or removed.
"""
from __future__ import annotations

import math
import os

import cv2
import numpy as np

DEFAULT = {"auto": True, "brightness": 0.0, "warmth": 0.0, "punch": 0.0, "lut": None, "match": 1.0}
CHUNK = 256  # rows processed at a time to keep memory low on 8K panoramas


# ----------------------------------------------------------- colour maths --

def srgb_to_linear(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


_M1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929],
                [0.2119034982, 0.6806995451, 0.1073969566],
                [0.0883024619, 0.2817188376, 0.6299787005]], np.float32)
_M2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468],
                [1.9779984951, -2.4285922050, 0.4505937099],
                [0.0259040371, 0.7827717662, -0.8086757660]], np.float32)
_M1i = np.linalg.inv(_M1).astype(np.float32)
_M2i = np.linalg.inv(_M2).astype(np.float32)


def lin_to_oklab(rgb):
    lms = np.cbrt(np.maximum(rgb @ _M1.T, 0))
    return lms @ _M2.T


def oklab_to_lin(lab):
    lms = (lab @ _M2i.T) ** 3
    return lms @ _M1i.T


# ------------------------------------------------------------ filters --------

def guided_filter(I, p, r, eps):
    """He et al. guided filter (grey guide), with box filters."""
    k = (2 * r + 1, 2 * r + 1)
    mI = cv2.boxFilter(I, -1, k, borderType=cv2.BORDER_REFLECT)
    mp = cv2.boxFilter(p, -1, k, borderType=cv2.BORDER_REFLECT)
    cIp = cv2.boxFilter(I * p, -1, k, borderType=cv2.BORDER_REFLECT) - mI * mp
    vI = cv2.boxFilter(I * I, -1, k, borderType=cv2.BORDER_REFLECT) - mI * mI
    a = cIp / (vI + eps)
    b = mp - a * mI
    ma = cv2.boxFilter(a, -1, k, borderType=cv2.BORDER_REFLECT)
    mb = cv2.boxFilter(b, -1, k, borderType=cv2.BORDER_REFLECT)
    return ma * I + mb


def _wrap_pad(img, pad):
    """Pad an equirect image so filters wrap at +-180 and mirror over the poles."""
    x = np.concatenate([img[:, -pad:], img, img[:, :pad]], axis=1)
    top = np.roll(x[:pad][::-1], x.shape[1] // 2, axis=1)
    bot = np.roll(x[-pad:][::-1], x.shape[1] // 2, axis=1)
    return np.concatenate([top, x, bot], axis=0)


# ----------------------------------------------------------- analysis ------

def analyse(img_bgr, cover=None):
    """Statistics used for automatic white balance, tone mapping and
    room-to-room matching, measured on a small copy (and only on real photo
    pixels when a coverage mask is given)."""
    small = cv2.resize(img_bgr, (1024, 512), interpolation=cv2.INTER_AREA)
    lin = srgb_to_linear(small[..., ::-1].astype(np.float32) / 255)
    m = np.ones(lin.shape[:2], bool)
    if cover is not None:
        m = cv2.resize(cover, (1024, 512), interpolation=cv2.INTER_NEAREST) > 0
    # weight rows by solid angle
    rows = np.cos((np.arange(512) + 0.5) / 512 * np.pi - np.pi / 2)
    m &= rows[:, None] > 0.2
    L = lin @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    lab = lin_to_oklab(lin)
    chroma = np.hypot(lab[..., 1], lab[..., 2])
    Lm = L[m]
    if Lm.size < 100:
        return {"wb": [1, 1, 1], "median": 0.18, "range": 1.0}
    lo, hi = np.percentile(Lm, [60, 97])
    neutral = m & (chroma < 0.03) & (L >= lo) & (L <= hi)
    if neutral.sum() < 200:  # nothing grey enough: fall back to grey world
        neutral = m
    mean = lin[neutral].mean(axis=0)
    g = mean.mean() / np.maximum(mean, 1e-4)
    g = np.clip(g / g[1], 0.7, 1.4)
    p1, p99 = np.percentile(Lm, [1, 99.5])
    return {"wb": [float(v) for v in g], "median": float(np.median(Lm)),
            "range": float(math.log2(max(p99, 1e-4) / max(p1, 1e-4)))}


def match_gains(stats_list):
    """Room-to-room matching: a gain per room so its median wall brightness
    lands near the tour's average (geometric mean)."""
    meds = [max(s["median"], 1e-4) for s in stats_list]
    target = math.exp(sum(math.log(m) for m in meds) / len(meds))
    return [float(np.clip(target / m, 0.6, 1.6)) for m in meds]


# ---------------------------------------------------------------- LUT -------

def load_cube(path):
    size, rows = None, []
    with open(path, encoding="utf-8", errors="ignore") as f:
        for line in f:
            t = line.strip()
            if not t or t.startswith("#"):
                continue
            if t.upper().startswith("LUT_3D_SIZE"):
                size = int(t.split()[1])
            elif t[0].isdigit() or t[0] in "-.":
                rows.append([float(v) for v in t.split()[:3]])
    if not size or len(rows) != size ** 3:
        raise ValueError("Not a valid .cube 3D LUT")
    # .cube order: red fastest, then green, then blue
    return np.array(rows, np.float32).reshape(size, size, size, 3)  # [b][g][r]


def apply_lut(rgb, lut):
    n = lut.shape[0]
    x = np.clip(rgb, 0, 1) * (n - 1)
    i0 = np.floor(x).astype(np.int32)
    i1 = np.minimum(i0 + 1, n - 1)
    f = x - i0
    r0, g0, b0 = i0[..., 0], i0[..., 1], i0[..., 2]
    r1, g1, b1 = i1[..., 0], i1[..., 1], i1[..., 2]
    fr, fg, fb = f[..., 0:1], f[..., 1:2], f[..., 2:3]
    c = lambda b, g, r: lut[b, g, r]
    c00 = c(b0, g0, r0) * (1 - fr) + c(b0, g0, r1) * fr
    c01 = c(b0, g1, r0) * (1 - fr) + c(b0, g1, r1) * fr
    c10 = c(b1, g0, r0) * (1 - fr) + c(b1, g0, r1) * fr
    c11 = c(b1, g1, r0) * (1 - fr) + c(b1, g1, r1) * fr
    return (c00 * (1 - fg) + c01 * fg) * (1 - fb) + (c10 * (1 - fg) + c11 * fg) * fb


# --------------------------------------------------------------- grade ------

def grade(img_bgr, settings=None, stats=None, lut_dir=None):
    """Return a graded copy of an 8-bit BGR equirect panorama."""
    s = dict(DEFAULT)
    s.update(settings or {})
    if stats is None:
        stats = analyse(img_bgr)
    h, w = img_bgr.shape[:2]
    wb = np.array(stats["wb"] if s["auto"] else [1, 1, 1], np.float32)
    exposure = 2.0 ** float(s["brightness"]) * float(s.get("match", 1.0))

    # ---- local tone mapping (Durand-style base/detail split on log luminance)
    base_small = None
    compress = 1.0
    if s["auto"] and stats["range"] > 7.0:
        # Squeeze the base layer only as much as needed to bring the scene's
        # range down to about 7 stops; detail is kept untouched.
        compress = max(0.45, 7.0 / stats["range"])
        sw = 1024
        small = cv2.resize(img_bgr, (sw, sw // 2), interpolation=cv2.INTER_AREA)
        lin = srgb_to_linear(small[..., ::-1].astype(np.float32) / 255) * wb
        logL = np.log2(np.maximum(lin @ np.array([0.2126, 0.7152, 0.0722], np.float32), 1e-5)).astype(np.float32)
        pad = 32
        padded = _wrap_pad(logL, pad)
        base = guided_filter(padded, padded, 12, 0.6)[pad:-pad, pad:-pad]
        base_small = base
        anchor = float(np.percentile(base, 50))

    punch = float(s["punch"])
    warmth = float(s["warmth"])
    lut = None
    if s.get("lut") and lut_dir:
        p = os.path.join(lut_dir, os.path.basename(s["lut"]))
        if os.path.exists(p):
            lut = load_cube(p)

    out = np.empty_like(img_bgr)
    if base_small is not None:
        base_full_cache = cv2.resize(base_small, (w, h), interpolation=cv2.INTER_CUBIC)
    for y0 in range(0, h, CHUNK):
        y1 = min(h, y0 + CHUNK)
        rgb = srgb_to_linear(img_bgr[y0:y1, :, ::-1].astype(np.float32) / 255) * wb * exposure
        if base_small is not None:
            L = np.maximum(rgb @ np.array([0.2126, 0.7152, 0.0722], np.float32), 1e-5)
            logL = np.log2(L)
            base = base_full_cache[y0:y1] + math.log2(exposure)
            new_log = (base - anchor) * compress + anchor + (logL - base)
            rgb *= (2.0 ** (new_log - logL))[..., None]
        if punch or warmth:
            lab = lin_to_oklab(rgb)
            if warmth:
                lab[..., 2] += 0.02 * warmth     # yellow-blue axis
                lab[..., 1] += 0.004 * warmth    # a touch of red
            if punch:
                c = np.hypot(lab[..., 1], lab[..., 2])
                vib = 1 + 0.35 * punch * np.clip(1 - c / 0.15, 0, 1)  # vibrance: lift dull colours most
                lab[..., 1] *= vib
                lab[..., 2] *= vib
                Lk = lab[..., 0]
                lab[..., 0] = np.clip(0.5 + (Lk - 0.5) * (1 + 0.18 * punch), 0, 1)  # gentle S
            rgb = oklab_to_lin(lab)
        srgb = linear_to_srgb(rgb)
        if lut is not None:
            srgb = apply_lut(srgb, lut)
        out[y0:y1] = (np.clip(srgb, 0, 1)[..., ::-1] * 255 + 0.5).astype(np.uint8)
    return out


def fuse_brackets(images):
    """Exposure fusion (Mertens) of an aligned bracket from one direction."""
    m = cv2.createMergeMertens()
    fused = m.process([im.astype(np.float32) / 255 for im in images])
    return np.clip(fused * 255, 0, 255).astype(np.uint8)
