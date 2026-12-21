"""Smoke test on a synthetic room: python -m tests.test_stitch (from the project folder)."""
import os, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import cv2
from easytour.stitcher import stitch
from tests.make_synthetic import room_equirect, photo

tmp = tempfile.mkdtemp()
eq = room_equirect(2048)
paths = []
for i, yaw in enumerate(range(0, 360, 45)):
    p = os.path.join(tmp, f"p{i}.jpg"); cv2.imwrite(p, photo(eq, yaw, w=1200, h=900)); paths.append(p)
r = stitch(paths[:2], os.path.join(tmp, "two"))
print("2 overlapping photos:", f"{r.coverage:.0%} covered, lens {r.hfov_deg:.0f} deg")
r = stitch(paths, os.path.join(tmp, "ring"))
print("8 photos all round:  ", f"{r.coverage:.0%} covered, lens {r.hfov_deg:.0f} deg (true 69)")
assert abs(r.hfov_deg - 69.4) < 3
r = stitch([paths[0], paths[4]], os.path.join(tmp, "apart"), lens="1x")
print("2 opposite photos:   ", f"{r.coverage:.0%} covered, overlap found: {r.overlap}")
assert not r.overlap
print("OK")
