"""Guided phone capture (playbook mode).

The phone opens a page served by Easy Tour over the local network. That page
reads the phone's motion sensors (and, where the browser offers WebXR, the AR
position of the lens), shows the planned shots as targets, and takes each
photo only when it will stitch: aimed within 1.5 degrees, held still, sharp,
nothing moving, and, in AR mode, with the lens back on the pivot point.
Each photo is uploaded with the rotation the phone measured, and the stitcher
uses those rotations as its starting point.
"""
from __future__ import annotations

import json
import math
import os
import secrets
import socket
import statistics
import threading

DEFAULT_OVERLAP = 0.30

# Field of view across the long and short side of a typical phone frame, used
# until the device table has a measured value for this phone.
LENSES = {
    "main": {"long": 71.6, "short": 56.8, "label": "1×"},
    "ultrawide": {"long": 106.2, "short": 89.9, "label": "0.5×"},
}


# --------------------------------------------------------------- planning --

def plan_shots(h_fov, v_fov, overlap=DEFAULT_OVERLAP):
    """Rows and shots for one room, following the playbook's formulas.

    h_fov, v_fov: the frame's horizontal and vertical field of view in the way
    the phone is held (degrees).

    Row step = v_fov * (1 - overlap). Shots in a row at pitch p:
        n = ceil(360 * cos(edge) / (h_fov * (1 - overlap)))
    where edge is the row's edge nearest the horizon. A zenith and nadir shot
    are added when the top row does not reach the pole.
    """
    step = v_fov * (1 - overlap)
    pole_reach = 90 - min(h_fov, v_fov) / 2   # lowest latitude a pole shot covers
    pitches = [0.0]
    k = 1
    # Add rows until the top row reaches the pole, or a single straight-up
    # (and straight-down) shot can close the remaining cap.
    while k * step - step + v_fov / 2 < 90 and (k - 1) * step + v_fov / 2 <= pole_reach:
        p = min(k * step, 90.0)
        pitches += [p, -p]
        k += 1
    rows = []
    for p in sorted(set(round(x, 2) for x in pitches), key=lambda x: (abs(x), -x)):
        edge = max(0.0, abs(p) - v_fov / 2)
        n = max(1, math.ceil(360 * math.cos(math.radians(edge)) / (h_fov * (1 - overlap)) - 1e-9))
        rows.append({"pitch": p, "count": n})
    top = max(abs(r["pitch"]) for r in rows) + v_fov / 2
    shots = []
    for r in rows:
        for i in range(r["count"]):
            # stagger rows so seams do not line up vertically
            offset = 0 if r["pitch"] == 0 else 180 / r["count"]
            shots.append({"yaw": round((360 * i / r["count"] + offset) % 360, 2), "pitch": r["pitch"]})
    if top < 90 - 1e-6:
        shots.append({"yaw": 0.0, "pitch": 90.0})
        shots.append({"yaw": 0.0, "pitch": -90.0})
    for i, s in enumerate(shots):
        s["index"] = i
    return {"h_fov": h_fov, "v_fov": v_fov, "overlap": overlap, "rows": rows, "shots": shots}


def pivot_tolerance(seam_px=8, pano_width=12000, near=1.0, far=10.0):
    """How far (metres) the lens may drift from the pivot for a seam error
    under seam_px on a pano_width panorama, for a near object at `near` metres
    in front of a wall at `far` metres:  b = eps * Z1 * Z2 / (Z2 - Z1),
    eps = 2 * pi * seam_px / pano_width."""
    eps = 2 * math.pi * seam_px / pano_width
    return eps * near * far / (far - near)


# ------------------------------------------------------------ device table --

class DeviceTable:
    """Self-improving lens table: every stitched capture records the field of
    view the stitcher solved for that phone model and lens; the middle value
    seeds the next capture with the same phone."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()

    def _load(self):
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as f:
                return json.load(f)
        return {}

    def lookup(self, model, lens):
        data = self._load().get(f"{model}|{lens}")
        if not data:
            return None
        return {"h_fov": statistics.median(d["h"] for d in data), "samples": len(data)}

    def record(self, model, lens, h_fov):
        if not model or not h_fov or not (20 < h_fov < 140):
            return
        with self.lock:
            data = self._load()
            key = f"{model}|{lens}"
            data.setdefault(key, []).append({"h": round(float(h_fov), 3)})
            data[key] = data[key][-50:]
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=1)
            os.replace(tmp, self.path)


# ----------------------------------------------------------------- network --

def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def new_token():
    return secrets.token_hex(12)
