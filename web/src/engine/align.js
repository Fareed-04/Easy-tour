// Rotation-only alignment for photos taken from one spot.
//
// Same idea as the PC version (align.py), adapted to run on a phone:
//  - ORB features (OpenCV.js) on small grey copies of the photos;
//  - each overlapping pair is fitted with a pure rotation by RANSAC on
//    viewing rays (two matches make a hypothesis, so small overlaps work);
//  - the lens's focal length is solved from all pairs together;
//  - one robust least-squares pass refines every rotation at once.
// When the phone's motion sensors gave a rotation for each photo (guided
// capture), those rotations seed everything and keep the room level.

import {
  mul, T, mv, dot, cross, unit, angleBetween, fitRotation, rotAngle, expRot,
  solveSPD, column, rotateOnto, Ry, yawOf, D2R,
} from "./math.js";

const MAX_FEATURES = 1800;
const MAX_PER_PAIR = 160;

export function detect(cv, img) {
  const mat = new cv.Mat(img.h, img.w, cv.CV_8UC1);
  mat.data.set(img.gray);
  const orb = new cv.ORB(MAX_FEATURES);
  const kp = new cv.KeyPointVector();
  const des = new cv.Mat();
  const none = new cv.Mat();
  orb.detectAndCompute(mat, none, kp, des);
  const n = kp.size();
  const pts = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { const p = kp.get(i).pt; pts[i * 2] = p.x; pts[i * 2 + 1] = p.y; }
  mat.delete(); kp.delete(); none.delete(); orb.delete();
  return { pts, des, n, w: img.w, h: img.h };
}

function match(cv, A, B) {
  if (A.n < 8 || B.n < 8) return [];
  const bf = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const out = [];
  const knn = new cv.DMatchVectorVector();
  bf.knnMatch(A.des, B.des, knn, 2);
  const best = new Map();   // keep one match per point in B (the closest)
  for (let i = 0; i < knn.size(); i++) {
    const m = knn.get(i);
    if (m.size() < 2) continue;
    const a = m.get(0), b = m.get(1);
    if (a.distance < 0.8 * b.distance && a.distance < 64) {
      const prev = best.get(a.trainIdx);
      if (!prev || prev.d > a.distance) best.set(a.trainIdx, { i: a.queryIdx, j: a.trainIdx, d: a.distance });
    }
  }
  knn.delete(); bf.delete();
  for (const m of best.values()) out.push([m.i, m.j]);
  return out;
}

// pixel offset from the image centre (pixel centres at integer coordinates)
const pix = (F, i) => [F.pts[i * 2] - F.w / 2 + 0.5, F.pts[i * 2 + 1] - F.h / 2 + 0.5];

function rays(F, f) {
  const r = new Array(F.n);
  for (let i = 0; i < F.n; i++) { const p = pix(F, i); r[i] = unit([p[0] / f, p[1] / f, 1]); }
  return r;
}

// unit ray for a pixel offset, and its derivative with respect to log(f)
function rayAndD(p, f) {
  const q = [p[0] / f, p[1] / f, 1], n = Math.hypot(q[0], q[1], 1);
  const x = [q[0] / n, q[1] / n, 1 / n];
  const dq = [-q[0], -q[1], 0], s = x[0] * dq[0] + x[1] * dq[1];
  return [x, [(dq[0] - x[0] * s) / n, (dq[1] - x[1] * s) / n, (dq[2] - x[2] * s) / n]];
}

// RANSAC for R_ab with  ray_b ≈ R_ab ray_a  (R_ab = R_b^T R_a).
function ransac(ra, rb, matches, thrRad, prior, priorTol, rng) {
  const n = matches.length;
  if (n < 6) return null;
  const cosT = Math.cos(thrRad);
  let best = null, bestCount = 0;
  const iters = Math.min(600, 40 + n * 4);
  for (let it = 0; it < iters; it++) {
    const i1 = Math.floor(rng() * n);
    let i2 = Math.floor(rng() * n);
    if (i2 === i1) i2 = (i1 + 1) % n;
    const [a1, b1] = matches[i1], [a2, b2] = matches[i2];
    if (angleBetween(ra[a1], ra[a2]) < 2 * D2R) continue;  // too close to fix a rotation
    const R = fitRotation([ra[a1], ra[a2]], [rb[b1], rb[b2]]);
    if (prior && rotAngle(mul(R, T(prior))) > priorTol) continue;
    let c = 0;
    for (let k = 0; k < n; k++) {
      const [a, b] = matches[k];
      if (dot(mv(R, ra[a]), rb[b]) > cosT) c++;
    }
    if (c > bestCount) { bestCount = c; best = R; }
  }
  if (!best) return null;
  let inl = [];
  for (let pass = 0; pass < 2; pass++) {
    inl = matches.filter(([a, b]) => dot(mv(best, ra[a]), rb[b]) > cosT);
    if (inl.length < 3) return null;
    best = fitRotation(inl.map(([a]) => ra[a]), inl.map(([, b]) => rb[b]));
  }
  inl = matches.filter(([a, b]) => dot(mv(best, ra[a]), rb[b]) > cosT);
  return { R: best, inliers: inl };
}

// spread of matched points: pairs whose matches all sit on one spot are weak
function spread(r, idx) {
  if (idx.length < 3) return 0;
  let m = [0, 0, 0];
  for (const i of idx) m = [m[0] + r[i][0], m[1] + r[i][1], m[2] + r[i][2]];
  m = unit(m);
  let s = 0;
  for (const i of idx) s += angleBetween(r[i], m);
  return s / idx.length;
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/**
 * images: [{gray: Uint8Array, w, h}] (all the same size)
 * opts: { f0, priors?: [R|null], focalRange?: [lo, hi], progress? }
 * Returns { R: [R], f, connected: [bool], groups, pairs, notes: [] }
 */
export function align(cv, images, opts) {
  const n = images.length;
  const progress = opts.progress || (() => {});
  const priors = opts.priors && opts.priors.every(Boolean) ? opts.priors : null;
  const rng = lcg(7);
  const notes = [];
  let f = opts.f0;

  progress(0.02, "Finding details in each photo");
  const F = images.map((im, i) => { const r = detect(cv, im); progress(0.02 + 0.3 * (i + 1) / n, "Finding details in each photo"); return r; });

  // candidate pairs
  const fovDiag = 2 * Math.atan(Math.hypot(images[0].w, images[0].h) / 2 / f);
  const cand = [];
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    if (priors) {
      const ang = angleBetween(column(priors[a], 2), column(priors[b], 2));
      if (ang > fovDiag * 1.05) continue;
    }
    cand.push([a, b]);
  }

  progress(0.35, "Matching overlapping photos");
  const matched = [];
  cand.forEach(([a, b], k) => {
    const m = match(cv, F[a], F[b]);
    if (m.length >= 8) matched.push({ a, b, m });
    if (k % 4 === 0) progress(0.35 + 0.3 * (k + 1) / cand.length, "Matching overlapping photos");
  });
  for (const x of F) x.des.delete();

  const priorRel = (a, b) => (priors ? mul(T(priors[b]), priors[a]) : null);
  const focalFree = !!opts.focalRange;

  // pass 1: loose threshold (the lens is not known exactly yet)
  let ra = F.map((x) => rays(x, f));
  let pairs = [];
  for (const p of matched) {
    const res = ransac(ra[p.a], ra[p.b], p.m, (focalFree ? 2.2 : 1.2) * D2R, priorRel(p.a, p.b), 12 * D2R, rng);
    if (res && res.inliers.length >= 12) pairs.push({ ...p, R: res.R, inl: res.inliers });
  }

  // focal length: the value that lets every pair fit a pure rotation best
  if (pairs.length && opts.focalRange) {
    const [lo, hi] = opts.focalRange;
    const cost = (s) => {
      const r = F.map((x) => rays(x, f * s));
      let tot = 0, cnt = 0;
      for (const p of pairs) {
        const inl = p.inl.length > MAX_PER_PAIR ? p.inl.filter((_, i) => i % Math.ceil(p.inl.length / MAX_PER_PAIR) === 0) : p.inl;
        const A = inl.map(([a]) => r[p.a][a]), B = inl.map(([, b]) => r[p.b][b]);
        const R = fitRotation(A, B);
        for (let i = 0; i < A.length; i++) {
          // in pixels (x s^2): in plain angles a longer lens always looks better
          const e = Math.min((1 - dot(mv(R, A[i]), B[i])) * s * s, 1e-3);  // capped: robust to stray matches
          tot += e; cnt++;
        }
      }
      return tot / Math.max(1, cnt);
    };
    const spreadOk = pairs.some((p) => spread(ra[p.a], p.inl.map(([a]) => a)) > 4 * D2R);
    if (spreadOk) {
      let bestS = 1, bestC = cost(1);
      const steps = 24;
      for (let k = 0; k <= steps; k++) {
        const s = lo + (hi - lo) * k / steps;
        const c = cost(s);
        if (c < bestC) { bestC = c; bestS = s; }
      }
      // refine around the best
      let step = (hi - lo) / steps;
      for (let it = 0; it < 6; it++) {
        step /= 2;
        for (const s of [bestS - step, bestS + step]) { const c = cost(s); if (c < bestC) { bestC = c; bestS = s; } }
      }
      f *= bestS;
    }
  }

  // pass 2: tight threshold with the solved lens
  ra = F.map((x) => rays(x, f));
  pairs = [];
  for (const p of matched) {
    const res = ransac(ra[p.a], ra[p.b], p.m, 0.7 * D2R, priorRel(p.a, p.b), 10 * D2R, rng);
    if (opts.debug) opts.debug(p.a, p.b, p.m.length, res ? res.inliers.length : 0, res ? spread(ra[p.a], res.inliers.map(([a]) => a)) / D2R : 0);
    if (res && res.inliers.length >= 12 && spread(ra[p.a], res.inliers.map(([a]) => a)) > 1.2 * D2R) {
      pairs.push({ a: p.a, b: p.b, R: res.R, inl: res.inliers });
    }
  }
  progress(0.7, "Joining the photos");

  // connected groups (strongest pairs first)
  const parent = [...Array(n).keys()];
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const sorted = pairs.slice().sort((p, q) => q.inl.length - p.inl.length);
  const tree = [];
  for (const p of sorted) {
    const ra_ = find(p.a), rb_ = find(p.b);
    if (ra_ !== rb_) { parent[ra_] = rb_; tree.push(p); }
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) { const g = find(i); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(i); }

  // initial rotations
  let R = priors ? priors.map((r) => r.slice()) : new Array(n).fill(null);
  if (!priors) {
    for (const members of groups.values()) {
      const root = members[0];
      R[root] = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      const adj = new Map(members.map((i) => [i, []]));
      for (const p of tree) if (adj.has(p.a)) { adj.get(p.a).push(p); adj.get(p.b).push(p); }
      const queue = [root];
      const seen = new Set([root]);
      while (queue.length) {
        const i = queue.shift();
        for (const p of adj.get(i)) {
          const j = p.a === i ? p.b : p.a;
          if (seen.has(j)) continue;
          // R_ab = R_b^T R_a  ->  R_b = R_a R_ab^T,  R_a = R_b R_ab
          R[j] = p.a === i ? mul(R[i], T(p.R)) : mul(R[i], p.R);
          seen.add(j); queue.push(j);
        }
      }
    }
  }

  // Robust global refinement (Gauss-Newton with Huber weights) of every
  // rotation and the shared focal length together. Closing the loop around
  // the room is what pins the focal length down.
  const obs = [];
  for (const p of pairs) {
    const step = Math.max(1, Math.ceil(p.inl.length / MAX_PER_PAIR));
    for (let k = 0; k < p.inl.length; k += step) {
      const [ia, ib] = p.inl[k];
      obs.push([p.a, p.b, pix(F[p.a], ia), pix(F[p.b], ib)]);
    }
  }
  const huber = 0.6 * D2R;
  // the sensors only steer where the photos agree on little: matches win
  const priorW = priors ? (opts.priorWeight ?? 0.1) : 0;
  const NP = 3 * n + 1, FI = 3 * n;          // last parameter: log focal length
  const f0 = f;
  const fWeight = opts.focalRange ? 0.5 : 5;
  for (let iter = 0; iter < 15 && obs.length; iter++) {
    const H = new Float64Array(NP * NP), g = new Float64Array(NP);
    // cols: list of [paramIndex, de/dparam (3-vector)]
    const add = (cols, e, w) => {
      for (const [ci, vi] of cols) {
        g[ci] -= w * (vi[0] * e[0] + vi[1] * e[1] + vi[2] * e[2]);
        for (const [cj, vj] of cols) H[ci * NP + cj] += w * (vi[0] * vj[0] + vi[1] * vj[1] + vi[2] * vj[2]);
      }
    };
    const rotCols = (i, wv, sign) => [0, 1, 2].map((k) => {
      // d(exp([d]) w)/dd_k = e_k x w ; residual sign applies
      const ek = [0, 0, 0]; ek[k] = 1;
      const c = cross(ek, wv);
      return [i * 3 + k, [sign * c[0], sign * c[1], sign * c[2]]];
    });
    for (const [a, b, pa, pb] of obs) {
      if (!R[a] || !R[b]) continue;
      const [xa, dxa] = rayAndD(pa, f), [xb, dxb] = rayAndD(pb, f);
      // residuals are measured in pixels (angle x focal length): in plain
      // angles a longer focal length would always look better
      const sc = f / f0;
      const wa = mv(R[a], xa), wb = mv(R[b], xb);
      const e0 = [wa[0] - wb[0], wa[1] - wb[1], wa[2] - wb[2]];
      const e = e0.map((x) => x * sc);
      const en = Math.hypot(...e);
      const w = en < huber ? 1 : huber / en;
      const da = mv(R[a], dxa), db = mv(R[b], dxb);
      const scale = (cols) => cols.map(([c, v]) => [c, v.map((x) => x * sc)]);
      add([...scale(rotCols(a, wa, 1)), ...scale(rotCols(b, wb, -1)),
        [FI, [sc * (e0[0] + da[0] - db[0]), sc * (e0[1] + da[1] - db[1]), sc * (e0[2] + da[2] - db[2])]]], e, w);
    }
    if (priors) {
      for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
        const wa = column(R[i], k), wb = column(priors[i], k);
        add(rotCols(i, wa, 1), [wa[0] - wb[0], wa[1] - wb[1], wa[2] - wb[2]], priorW);
      }
    }
    // weak pull of the focal length towards its first estimate
    H[FI * NP + FI] += fWeight;
    g[FI] -= fWeight * Math.log(f / f0);
    for (let i = 0; i < NP; i++) H[i * NP + i] += 1e-9 + H[i * NP + i] * 1e-4;
    if (!priors) for (const members of groups.values()) {   // fix one camera per group (gauge)
      const r = members[0];
      for (let k = 0; k < 3; k++) H[(r * 3 + k) * NP + r * 3 + k] += 1e9;
    }
    for (let i = 0; i < n; i++) if (!R[i]) for (let k = 0; k < 3; k++) H[(i * 3 + k) * NP + i * 3 + k] += 1e9;
    const d = solveSPD(H, g, NP);
    let maxStep = Math.abs(d[FI]);
    f *= Math.exp(Math.max(-0.2, Math.min(0.2, d[FI])));
    for (let i = 0; i < n; i++) {
      if (!R[i]) continue;
      const w = [d[i * 3], d[i * 3 + 1], d[i * 3 + 2]];
      maxStep = Math.max(maxStep, Math.hypot(...w));
      R[i] = mul(expRot(w), R[i]);
    }
    if (maxStep < 1e-7) break;
  }

  // level and orient
  const connected = new Array(n).fill(false);
  for (const members of groups.values()) if (members.length > 1) for (const i of members) connected[i] = true;
  if (priors) {
    // keep the sensors' idea of "up" and heading on average
    const A = [], B = [];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { A.push(column(R[i], k)); B.push(column(priors[i], k)); }
    const G = fitRotation(A, B);
    R = R.map((r) => mul(G, r));
  } else {
    const groupList = [...groups.values()].sort((p, q) => q.length - p.length);
    groupList.forEach((members, gi) => {
      // up: photos are taken roughly upright, so their average "up" is the room's up
      let up = [0, 0, 0];
      for (const i of members) { const u = mv(R[i], [0, -1, 0]); up = [up[0] + u[0], up[1] + u[1], up[2] + u[2]]; }
      const L = rotateOnto(unit(up), [0, -1, 0]);
      for (const i of members) R[i] = mul(L, R[i]);
      // heading: the main group starts at the first photo; others are placed by shooting order
      const first = Math.min(...members);
      const targetYaw = gi === 0 ? 0 : (2 * Math.PI * first) / n;
      const Y = Ry(targetYaw - yawOf(R[first]));
      for (const i of members) R[i] = mul(Y, R[i]);
    });
    const main = groupList[0];
    if (main.length < n) notes.push(`${n - main.length} photo${n - main.length > 1 ? "s" : ""} shared no detail with the others and ${n - main.length > 1 ? "were" : "was"} placed by shooting order.`);
  }

  progress(0.8, "Joined");
  return { R, f, connected, pairs: pairs.length, groups: groups.size, notes };
}


// Turn the whole room so the first photo looks at yaw 0 (and keep it level).
export function faceFirst(R) {
  const Y = Ry(-yawOf(R[0]));
  return R.map((r) => mul(Y, r));
}

export { cross };
