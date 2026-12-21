"""Make a synthetic room: ground-truth equirect + perspective 'phone photos'."""
import math, os, sys
import cv2, numpy as np

rng = np.random.default_rng(1)

def wall_texture(seed, size=1024):
    r = np.random.default_rng(seed)
    img = np.full((size, size, 3), r.integers(120, 220, 3), np.uint8)
    noise = cv2.resize(r.integers(0, 60, (32, 32, 3)).astype(np.uint8), (size, size), interpolation=cv2.INTER_CUBIC)
    img = cv2.subtract(img, noise)
    for _ in range(40):
        c = tuple(int(x) for x in r.integers(0, 255, 3))
        kind = r.integers(0, 3)
        p = r.integers(0, size, 2)
        if kind == 0:
            cv2.rectangle(img, tuple(int(v) for v in p), tuple(int(v) for v in p + r.integers(20, 200, 2)), c, -1)
        elif kind == 1:
            cv2.circle(img, tuple(int(v) for v in p), int(r.integers(10, 80)), c, -1)
        else:
            cv2.putText(img, "ROOM%d" % r.integers(0, 999), tuple(int(v) for v in p), cv2.FONT_HERSHEY_SIMPLEX, 1.5, c, 3)
    return img

def room_equirect(W=4096):
    H = W // 2
    tex = [wall_texture(s) for s in range(6)]
    xs = (np.arange(W) + 0.5) / W * 2 * np.pi - np.pi
    ys = (np.arange(H) + 0.5) / H * np.pi
    lon, th = np.meshgrid(xs, ys)
    x = np.sin(th) * np.sin(lon); y = -np.cos(th); z = np.sin(th) * np.cos(lon)
    # room box: x in [-2,3], y (down) in [-1.2,1.5], z in [-2.5,2]
    bounds = [(-2, 3), (-1.2, 1.5), (-2.5, 2)]
    t = np.full(x.shape, np.inf)
    face = np.zeros(x.shape, np.int32)
    d = [x, y, z]
    for a in range(3):
        for s, b in enumerate(bounds[a]):
            with np.errstate(divide='ignore', invalid='ignore'):
                tt = b / d[a]
            ok = (tt > 0) & (tt < t)
            t[ok] = tt[ok]; face[ok] = a * 2 + s
    px, py, pz = x * t, y * t, z * t
    out = np.zeros((H, W, 3), np.uint8)
    P = [px, py, pz]
    for f in range(6):
        a = f // 2; others = [k for k in range(3) if k != a]
        m = face == f
        u = (P[others[0]][m] - bounds[others[0]][0]) / (bounds[others[0]][1] - bounds[others[0]][0])
        v = (P[others[1]][m] - bounds[others[1]][0]) / (bounds[others[1]][1] - bounds[others[1]][0])
        mx = np.clip(u * 1023, 0, 1023).astype(np.float32)
        my = np.clip(v * 1023, 0, 1023).astype(np.float32)
        out[m] = tex[f][np.round(my).astype(int), np.round(mx).astype(int)]
    return out

def rot(yaw, pitch, roll):
    y, p, r = map(math.radians, (yaw, pitch, roll))
    Ry = np.array([[math.cos(y), 0, math.sin(y)], [0, 1, 0], [-math.sin(y), 0, math.cos(y)]])
    Rx = np.array([[1, 0, 0], [0, math.cos(p), -math.sin(p)], [0, math.sin(p), math.cos(p)]])
    Rz = np.array([[math.cos(r), -math.sin(r), 0], [math.sin(r), math.cos(r), 0], [0, 0, 1]])
    return Ry @ Rx @ Rz

def photo(eq, yaw, pitch=0, roll=0, hfov=69.4, w=1600, h=1200, gain=1.0):
    H, W = eq.shape[:2]
    f = w / 2 / math.tan(math.radians(hfov / 2))
    u, v = np.meshgrid(np.arange(w) - w / 2 + 0.5, np.arange(h) - h / 2 + 0.5)
    rays = np.stack([u / f, v / f, np.ones_like(u)], -1) @ rot(yaw, pitch, roll).T
    rays /= np.linalg.norm(rays, axis=-1, keepdims=True)
    lon = np.arctan2(rays[..., 0], rays[..., 2]); th = np.arccos(np.clip(-rays[..., 1], -1, 1))
    mx = ((lon + np.pi) / (2 * np.pi) * W - 0.5).astype(np.float32)
    my = (th / np.pi * H - 0.5).astype(np.float32)
    img = cv2.remap(eq, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
    return np.clip(img.astype(np.float32) * gain, 0, 255).astype(np.uint8)

if __name__ == "__main__":
    out = sys.argv[1]; os.makedirs(out, exist_ok=True)
    eq = room_equirect()
    cv2.imwrite(os.path.join(out, "truth.jpg"), eq)
    two = [photo(eq, -25, 3, 1), photo(eq, 25, -2, -1, gain=1.15)]
    for i, p in enumerate(two):
        cv2.imwrite(os.path.join(out, f"two_{i}.jpg"), p)
    for i, yaw in enumerate(range(0, 360, 45)):
        cv2.imwrite(os.path.join(out, f"ring_{i}.jpg"), photo(eq, yaw, rng.uniform(-3, 3), rng.uniform(-2, 2), gain=rng.uniform(0.9, 1.1)))
