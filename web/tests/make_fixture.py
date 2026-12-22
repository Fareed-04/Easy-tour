"""Writes synthetic room photos as raw RGBA for the engine tests.
Uses the PC version's synthetic room (tests/make_synthetic.py).
Usage: python web/tests/make_fixture.py <out_dir>"""
import json, os, sys
import numpy as np, cv2
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
from tests.make_synthetic import room_equirect, photo, rot

out = sys.argv[1]; os.makedirs(out, exist_ok=True)
rng = np.random.default_rng(3)
eq = room_equirect(2048)
cv2.imwrite(os.path.join(out, "truth.jpg"), eq)
sets = {}
# 1) ring of 8 upright photos, 69.4 deg lens, slight tilt
shots = [(yaw, rng.uniform(-3, 3), rng.uniform(-2, 2), rng.uniform(0.9, 1.1)) for yaw in range(0, 360, 45)]
# 2) guided-capture-like: 3 rows + poles, sensor rotations with small errors
guided = []
for pitch, n, off in [(0, 8, 0), (40, 6, 30), (-40, 6, 30)]:
    for i in range(n):
        guided.append(((360 * i / n + off) % 360, pitch, 0, rng.uniform(0.92, 1.08)))
guided += [(0, 90, 0, 1.0), (0, -90, 0, 1.0)]
for name, lst, w, h in [("ring", shots, 900, 675), ("guided", guided, 600, 800)]:
    meta = []
    for i, (yaw, pitch, roll, gain) in enumerate(lst):
        img = photo(eq, yaw, pitch, roll, hfov=69.4 if name == "ring" else 56.8, w=w, h=h, gain=gain)
        rgba = cv2.cvtColor(img, cv2.COLOR_BGR2RGBA)
        fn = f"{name}_{i}.rgba"
        rgba.tofile(os.path.join(out, fn))
        R = rot(yaw, pitch, roll)
        meta.append({"file": fn, "w": w, "h": h, "R": R.flatten().tolist(), "yaw": yaw, "pitch": pitch, "roll": roll})
    sets[name] = meta
json.dump(sets, open(os.path.join(out, "fixture.json"), "w"))
print("ok", {k: len(v) for k, v in sets.items()})
