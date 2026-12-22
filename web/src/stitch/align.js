// Find where each photo points. Two cases:
//  - guided capture: the phone's motion sensors give a rough rotation for
//    every shot. Features refine it; photos with no detail (a white ceiling)
//    keep the sensor rotation.
//  - photos from the gallery: no sensors. Features between overlapping photos
//    give relative rotations; photos that share nothing are placed in the
//    order they were taken and kept level.
// Matching: AKAZE features (OpenCV.js), ratio test, 2-point rotation RANSAC
// on bearing rays, and for gallery photos a photometric check that stops
// look-alike ceiling tiles from creating false pairs. Then one robust
// least-squares over all rotations and the shared focal length.
import { mul, T, apply, cross, dot, unit, rodrigues, logRot, horn, solveSPD, angleBetween, jacobiEigen, ypr } from "../geom.js";

const RATIO = 0.85;
const RANSAC_DEG = 2.0;
const MIN_INLIERS = 14;

export function rayOf(x, y, w, h, f) {
  return unit([(x - w / 2) / f, (y - h / 2) / f, 1]);
}

// Cylindrical warp around the photo's own axis. When you turn on the spot,
// overlapping parts of neighbouring photos then differ by a shift only, so
// features match even at the stretched edges of wide-angle photos.
function cylinder(gray, f) {
  const { width: w, height: h, data } = gray;
  const th = Math.atan(w / 2 / f), cw = Math.round(2 * th * f), ch = h;
  const out = new Uint8Array(cw * ch);
  for (let yc = 0; yc < ch; yc++) {
    const hh = (yc - ch / 2) / f;
    for (let xc = 0; xc < cw; xc++) {
      const t = (xc - cw / 2) / f;
      const x = f * Math.tan(t) + w / 2, y = f * hh / Math.cos(t) + h / 2;
      if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) continue;
      const x0 = x | 0, y0 = y | 0, ax = x - x0, ay = y - y0, i = y0 * w + x0;
      out[yc * cw + xc] = (data[i] * (1 - ax) + data[i + 1] * ax) * (1 - ay) + (data[i + w] * (1 - ax) + data[i + w + 1] * ax) * ay;
    }
  }
  return { data: out, width: cw, height: ch };
}

export function extractFeatures(cv, gray0, f) {
  const gray = cylinder(gray0, f);
  const mat = cv.matFromArray(gray.height, gray.width, cv.CV_8UC1, gray.data);
  const det = new cv.AKAZE();
  det.setThreshold(0.0002);
  const kp = new cv.KeyPointVector(), desc = new cv.Mat(), mask = new cv.Mat();
  det.detectAndCompute(mat, mask, kp, desc);
  // keep each feature as a bearing ray in the photo's camera frame
  // (and its pixel position in the original photo, for the focal-length fit)
  const rays = [], pts = new Float32Array(kp.size() * 2);
  for (let i = 0; i < kp.size(); i++) {
    const p = kp.get(i).pt, t = (p.x - gray.width / 2) / f, hh = (p.y - gray.height / 2) / f;
    rays.push(unit([Math.sin(t), hh, Math.cos(t)]));
    pts[2 * i] = f * Math.tan(t) + gray0.width / 2; pts[2 * i + 1] = f * hh / Math.cos(t) + gray0.height / 2;
  }
  mat.delete(); mask.delete(); kp.delete(); det.delete();
  return { rays, pts, desc, n: rays.length };
}

function matchPair(cv, A, B) {
  if (A.n < 8 || B.n < 8) return [];
  const bf = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const m = new cv.DMatchVectorVector();
  bf.knnMatch(A.desc, B.desc, m, 2);
  const out = [];
  for (let i = 0; i < m.size(); i++) {
    const v = m.get(i);
    if (v.size() < 2) continue;
    const a = v.get(0), b = v.get(1);
    if (a.distance < RATIO * b.distance) out.push([a.queryIdx, a.trainIdx]);
  }
  m.delete(); bf.delete();
  return out;
}

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// R with R * ra ~ rb from bearing pairs; returns {R, inliers}
function ransacRotation(ra, rb, expected, thrRad = RANSAC_DEG * Math.PI / 180, tolDeg = 15, minInl = MIN_INLIERS) {
  const n = ra.length, cosT = Math.cos(thrRad);
  if (n < 6) return null;
  const rand = rng(n * 7919 + 17);
  let best = null, bestCount = 0;
  for (let it = 0; it < 3000; it++) {
    const i = Math.floor(rand() * n), j = Math.floor(rand() * n);
    if (i === j) continue;
    if (Math.abs(dot(ra[i], ra[j])) > 0.9995) continue;
    const R = horn([ra[i], ra[j], cross(ra[i], ra[j])], [rb[i], rb[j], cross(rb[i], rb[j])]);
    if (expected && angleBetween(R, expected) > tolDeg * Math.PI / 180) continue;
    let c = 0;
    for (let k = 0; k < n; k++) if (dot(apply(R, ra[k]), rb[k]) > cosT) c++;
    if (c > bestCount) { bestCount = c; best = R; }
  }
  if (!best || bestCount < minInl) return null;
  const inl = [];
  for (let k = 0; k < n; k++) if (dot(apply(best, ra[k]), rb[k]) > cosT) inl.push(k);
  const R = horn(inl.map((k) => ra[k]), inl.map((k) => rb[k]));
  // spread check: inliers must not sit in one tiny clump
  let sx = 0, sy = 0, sxx = 0, syy = 0;
  for (const k of inl) { sx += ra[k][0]; sy += ra[k][1]; sxx += ra[k][0] ** 2; syy += ra[k][1] ** 2; }
  const m = inl.length, spread = Math.sqrt(Math.max(0, sxx / m - (sx / m) ** 2) + Math.max(0, syy / m - (sy / m) ** 2));
  if (spread < 0.03) return null;
  return { R, inliers: inl };
}

// gradient-magnitude NCC of b warped onto a with relative rotation Rab (a->b)
function photometricCheck(ga, gb, Rab, fa, fb) {
  const step = 6;
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  const gw = (g, x, y) => {
    const i = y * g.width + x;
    return Math.abs(g.data[i + 1] - g.data[i - 1]) + Math.abs(g.data[i + g.width] - g.data[i - g.width]);
  };
  for (let y = 2; y < ga.height - 2; y += step) for (let x = 2; x < ga.width - 2; x += step) {
    const r = apply(Rab, rayOf(x, y, ga.width, ga.height, fa));
    if (r[2] <= 0.05) continue;
    const xb = Math.round(r[0] / r[2] * fb + gb.width / 2), yb = Math.round(r[1] / r[2] * fb + gb.height / 2);
    if (xb < 2 || yb < 2 || xb >= gb.width - 2 || yb >= gb.height - 2) continue;
    const va = gw(ga, x, y), vb = gw(gb, xb, yb);
    n++; sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb;
  }
  if (n < 50) return { overlap: n, ncc: 0 };
  const cov = sab / n - (sa / n) * (sb / n), va = saa / n - (sa / n) ** 2, vb = sbb / n - (sb / n) ** 2;
  return { overlap: n, ncc: cov / Math.sqrt(Math.max(1e-9, va * vb)) };
}

// images: [{gray:{data,width,height}, prior: R|null}], f: focal guess in
// work pixels, fKnown: true when it came from the camera (scan / EXIF).
export function solve(cv, images, fGuess, fKnownIn, progress = () => {}) {
  // fKnownIn: true = exact (camera data), "sure" = user picked the lens (refine only), false = unknown
  const lensSure = fKnownIn === "sure", fKnown = fKnownIn === true;
  let f = fGuess;
  const n = images.length, priors = images.every((im) => im.prior);
  const feats = images.map((im, i) => { progress(5 + 35 * i / n, "Finding details in each photo"); return extractFeatures(cv, im.gray, f); });
  const diag = (im) => Math.atan(Math.hypot(im.gray.width, im.gray.height) / 2 / f) * 2;
  const pairs = [];
  let done = 0;
  const cand = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (priors) {
      const ang = Math.acos(Math.max(-1, Math.min(1, dot([images[i].prior[2], images[i].prior[5], images[i].prior[8]], [images[j].prior[2], images[j].prior[5], images[j].prior[8]]))));
      if (ang > (diag(images[i]) + diag(images[j])) / 2 * 0.95) continue;
    }
    // Many photos without sensors: try only near neighbours in shooting
    // order (people turn one way), not every pair. Keeps 30 photos quick.
    if (!priors && n > 8) { const d = Math.min(j - i, n - (j - i)); if (d > 3) continue; }
    cand.push([i, j]);
  }
  const matched = [];
  for (const [i, j] of cand) {
    progress(40 + 25 * done++ / Math.max(1, cand.length), "Matching photos");
    const m = matchPair(cv, feats[i], feats[j]);
    if (m.length >= MIN_INLIERS) matched.push({ i, j, m });
  }
  // Lens unknown (gallery photos without camera data): try a range of fields
  // of view on the best-matched pairs and keep the one most matches agree on.
  if (!fKnown && !lensSure && !priors && matched.length) {
    const top = matched.slice().sort((x, y) => y.m.length - x.m.length).slice(0, 8);
    let best = { f, score: -1 }, guessScore = 0, guessDiff = 1e9;
    for (let hv = 45; hv <= 125; hv += 5) {
      const fc = Math.max(images[0].gray.width, images[0].gray.height) / 2 / Math.tan(hv * Math.PI / 360);
      let score = 0;
      for (const { i, j, m } of top) {
        const gi = images[i].gray, gj = images[j].gray, A = feats[i], B = feats[j];
        const ra = m.map(([a]) => rayOf(A.pts[2 * a], A.pts[2 * a + 1], gi.width, gi.height, fc));
        const rb = m.map(([, b]) => rayOf(B.pts[2 * b], B.pts[2 * b + 1], gj.width, gj.height, fc));
        const res = ransacRotation(ra, rb, null, 4 / fc); // ~4 px at this focal: no bias to long lenses
        score += res ? res.inliers.length : 0;
      }
      if (globalThis.ET_DEBUG) console.log("hfov", hv, score);
      if (score > best.score) best = { f: fc, score };
      const dg = Math.abs(fc - fGuess) / fGuess; if (dg < guessDiff) { guessDiff = dg; guessScore = score; }
    }
    // Only move off the guess when the matches clearly agree on another lens:
    // a handful of inliers (parallax, blank walls) can pick any focal.
    if (best.score >= 40 && best.score >= guessScore * 1.15) f = best.f;
  }
  for (const F of feats) F.rays = Array.from({ length: F.n }, (_, k) => {
    const im = images[feats.indexOf(F)].gray;
    return rayOf(F.pts[2 * k], F.pts[2 * k + 1], im.width, im.height, f);
  });
  done = 0;
  for (const { i, j, m } of matched) {
    progress(65 + 12 * done++ / Math.max(1, matched.length), "Checking matches");
    const A = feats[i], B = feats[j], gi = images[i].gray, gj = images[j].gray;
    const ra = m.map(([a]) => A.rays[a]);
    const rb = m.map(([, b]) => B.rays[b]);
    // camera-frame relative rotation a -> b:  r_b = Rb^T Ra r_a
    const expected = priors ? mul(T(images[j].prior), images[i].prior) : null;
    const res = ransacRotation(ra, rb, expected, Math.max(RANSAC_DEG * Math.PI / 180, 5 / f));
    if (globalThis.ET_DEBUG) console.log("try", i, j, "matches", m.length, "ransac", res ? res.inliers.length : 0);
    if (!res) continue;
    if (!priors) {
      const chk = photometricCheck(gi, gj, res.R, f, f);
      if (globalThis.ET_DEBUG) console.log("  ncc", chk.ncc.toFixed(3), chk.overlap);
      if (chk.ncc < (res.inliers.length < 25 ? 0.3 : 0.15)) continue;
    }
    if (globalThis.ET_DEBUG) console.log("pair", i, j, m.length, res.inliers.length);
    pairs.push({ i, j, Rab: res.R, a: res.inliers.map((k) => m[k][0]), b: res.inliers.map((k) => m[k][1]), w: res.inliers.length });
  }
  // Gallery photos are nearly always shot turning one way around the room.
  // A neighbour in shooting order that found no link gets a second, guided
  // try: its turn should be about 360/n degrees, either way, and with that
  // prior far fewer matches are needed (blank walls, near furniture).
  if (!priors && n >= 3) {
    const linked = new Set(pairs.map((p) => p.i + "," + p.j));
    const step = 360 / n;
    for (let i = 0; i < n; i++) {
      let a = i, b = (i + 1) % n; if (a > b) [a, b] = [b, a];
      if (linked.has(a + "," + b)) continue;
      const m = matchPair(cv, feats[a], feats[b]);
      if (m.length < 8) continue;
      const ra = m.map(([x]) => feats[a].rays[x]), rb = m.map(([, y]) => feats[b].rays[y]);
      let best = null;
      for (const sgn of [1, -1]) for (const st of [step, step * 0.75, step * 1.3]) {
        const turn = (b === a + 1 ? 1 : -1) * sgn * st; // b-a order: (n-1,0) wraps
        const res = ransacRotation(ra, rb, ypr(-turn, 0, 0), Math.max(RANSAC_DEG * Math.PI / 180, 5 / f), 22, 10);
        if (res && (!best || res.inliers.length > best.inliers.length)) best = res;
      }
      if (!best) continue;
      const chk = photometricCheck(images[a].gray, images[b].gray, best.R, f, f);
      if (globalThis.ET_DEBUG) console.log("guided", a, b, best.inliers.length, "ncc", chk.ncc.toFixed(3));
      if (chk.ncc < 0.12) continue;
      pairs.push({ i: a, j: b, Rab: best.R, a: best.inliers.map((k) => m[k][0]), b: best.inliers.map((k) => m[k][1]), w: best.inliers.length });
      linked.add(a + "," + b);
    }
  }

  // groups of connected photos
  const parent = [...Array(n).keys()];
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const p of pairs) parent[find(p.i)] = find(p.j);

  // initial rotations: sensors, or a max spanning tree per group
  let Rs = images.map((im) => (im.prior ? im.prior.slice() : null));
  if (!priors) {
    const seen = new Array(n).fill(false);
    for (let root = 0; root < n; root++) {
      if (seen[root]) continue;
      seen[root] = true; Rs[root] = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      // Prim: always add the strongest edge leaving the tree
      for (;;) {
        let best = null;
        for (const p of pairs) {
          if (seen[p.i] !== seen[p.j] && find(p.i) === find(root) && (!best || p.w > best.w)) best = p;
        }
        if (!best) break;
        if (seen[best.i]) { Rs[best.j] = mul(Rs[best.i], T(best.Rab)); seen[best.j] = true; }
        else { Rs[best.i] = mul(Rs[best.j], best.Rab); seen[best.i] = true; }
      }
    }
  }

  progress(80, "Lining the photos up");
  let result = refine(images, feats, pairs, Rs, f, fKnown, priors, find);
  // Loop closure: with a first layout in hand, photos the layout says should
  // overlap but that found no link get a guided try around that predicted
  // turn. Closing the circle fixes the drift and the lens size together.
  if (!priors && n >= 3) {
    const have = new Set(pairs.map((p) => p.i + "," + p.j));
    const fr = result.f, half = (im) => Math.atan(Math.max(im.gray.width, im.gray.height) / 2 / fr);
    let added = 0;
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      if (have.has(a + "," + b) || find(a) !== find(b)) continue;
      const exp = mul(T(result.Rs[b]), result.Rs[a]);
      const za = [result.Rs[a][2], result.Rs[a][5], result.Rs[a][8]], zb = [result.Rs[b][2], result.Rs[b][5], result.Rs[b][8]];
      if (Math.acos(Math.max(-1, Math.min(1, dot(za, zb)))) > (half(images[a]) + half(images[b])) * 1.4) continue;
      const m = matchPair(cv, feats[a], feats[b]);
      if (m.length < 8) continue;
      const ray = (F, k, im) => rayOf(F.pts[2 * k], F.pts[2 * k + 1], im.gray.width, im.gray.height, fr);
      const ra = m.map(([x]) => ray(feats[a], x, images[a])), rb = m.map(([, y]) => ray(feats[b], y, images[b]));
      const res = ransacRotation(ra, rb, exp, Math.max(RANSAC_DEG * Math.PI / 180, 5 / fr), 30, 10);
      if (!res) continue;
      const chk = photometricCheck(images[a].gray, images[b].gray, res.R, fr, fr);
      if (globalThis.ET_DEBUG) console.log("loop", a, b, res.inliers.length, "ncc", chk.ncc.toFixed(3));
      if (chk.ncc < 0.12) continue;
      pairs.push({ i: a, j: b, Rab: res.R, a: res.inliers.map((k) => m[k][0]), b: res.inliers.map((k) => m[k][1]), w: res.inliers.length });
      added++;
    }
    if (added) result = refine(images, feats, pairs, result.Rs, result.f, fKnown, priors, find);
  }
  for (const F of feats) F.desc.delete();
  if (globalThis.ET_DEBUG) console.log('f', fGuess.toFixed(0), '->', f.toFixed(0), '->', result.f.toFixed(0));
  const groups = {};
  for (let i = 0; i < n; i++) (groups[find(i)] ||= []).push(i);
  return { Rs: result.Rs, f: result.f, groups: Object.values(groups), pairs: pairs.length, rms: result.rms };
}

function refine(images, feats, pairs, Rs, f0, fKnown, priors, find) {
  const n = images.length;
  // fixed bearing pixel coordinates (centred) for every inlier
  const obs = [];
  for (const p of pairs) {
    const A = feats[p.i], B = feats[p.j], gi = images[p.i].gray, gj = images[p.j].gray;
    for (let k = 0; k < p.a.length; k++) {
      obs.push([p.i, p.j,
        A.pts[2 * p.a[k]] - gi.width / 2, A.pts[2 * p.a[k] + 1] - gi.height / 2,
        B.pts[2 * p.b[k]] - gj.width / 2, B.pts[2 * p.b[k] + 1] - gj.height / 2]);
    }
  }
  // anchors: without sensors one photo per group stays put
  const anchor = new Array(n).fill(false);
  if (!priors) { const done = {}; for (let i = 0; i < n; i++) { const r = find(i); if (!done[r]) { done[r] = 1; anchor[i] = true; } } }
  const idx = new Array(n).fill(-1);
  let np = 0;
  for (let i = 0; i < n; i++) if (!anchor[i]) idx[i] = np++ * 3;
  const fIdx = fKnown ? -1 : np * 3;
  const P = np * 3 + (fKnown ? 0 : 1);
  let logf = Math.log(f0);
  const priorW = 1 / (3 * Math.PI / 180);   // sensors good to ~3 degrees
  const huber = 2.0 / f0;                    // ~2 px
  const ray = (x, y, f) => unit([x / f, y / f, 1]);
  const cost = (Rs_, lf) => {
    const f = Math.exp(lf); let c = 0;
    for (const o of obs) {
      const a = apply(Rs_[o[0]], ray(o[2], o[3], f)), b = apply(Rs_[o[1]], ray(o[4], o[5], f));
      const e = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      c += e < huber ? e * e : 2 * huber * e - huber * huber;
    }
    if (priors) for (let i = 0; i < n; i++) { const w = logRot(mul(Rs_[i], T(images[i].prior))); c += (w[0] ** 2 + w[1] ** 2 + w[2] ** 2) * priorW * priorW * huber * huber; }
    if (!fKnown) c += ((lf - Math.log(f0)) / 0.25) ** 2 * huber * huber; // weak pull to the guess
    return c;
  };
  if (P === 0) return { Rs, f: f0, rms: 0 };
  let lambda = 1e-3, cur = cost(Rs, logf);
  for (let iter = 0; iter < 30; iter++) {
    const H = new Float64Array(P * P), g = new Float64Array(P);
    const f = Math.exp(logf), df = 1e-4;
    const add = (rows, J /* array of [col, [3 values]] */, r, w) => {
      for (const [ca, va] of J) {
        if (ca < 0) continue;
        for (let k = 0; k < 3; k++) g[ca] += w * va[k] * r[k];
        for (const [cb, vb] of J) {
          if (cb < 0) continue;
          H[ca * P + cb] += w * (va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]);
        }
      }
    };
    for (const o of obs) {
      const ra = ray(o[2], o[3], f), rb = ray(o[4], o[5], f);
      const a = apply(Rs[o[0]], ra), b = apply(Rs[o[1]], rb);
      const r = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
      const e = Math.hypot(...r), w = e < huber ? 1 : huber / e;
      const J = [];
      // d(R a)/d omega (left perturbation) = -[R a]x
      const sk = (v, s) => [[0, s * v[2], -s * v[1]], [-s * v[2], 0, s * v[0]], [s * v[1], -s * v[0], 0]];
      const Ja = sk(a, 1), Jb = sk(b, -1);
      for (let c = 0; c < 3; c++) {
        if (idx[o[0]] >= 0) J.push([idx[o[0]] + c, [Ja[0][c], Ja[1][c], Ja[2][c]]]);
        if (idx[o[1]] >= 0) J.push([idx[o[1]] + c, [Jb[0][c], Jb[1][c], Jb[2][c]]]);
      }
      if (fIdx >= 0) {
        const f2 = Math.exp(logf + df);
        const a2 = apply(Rs[o[0]], ray(o[2], o[3], f2)), b2 = apply(Rs[o[1]], ray(o[4], o[5], f2));
        J.push([fIdx, [(a2[0] - b2[0] - r[0]) / df, (a2[1] - b2[1] - r[1]) / df, (a2[2] - b2[2] - r[2]) / df]]);
      }
      add(null, J, r, w);
    }
    if (priors) {
      const s = priorW * huber;
      for (let i = 0; i < n; i++) {
        if (idx[i] < 0) continue;
        const wv = logRot(mul(Rs[i], T(images[i].prior)));
        const r = [wv[0] * s, wv[1] * s, wv[2] * s];
        add(null, [[idx[i], [s, 0, 0]], [idx[i] + 1, [0, s, 0]], [idx[i] + 2, [0, 0, s]]], r, 1);
      }
    }
    if (fIdx >= 0) { const s = huber / 0.25; H[fIdx * P + fIdx] += s * s; g[fIdx] += s * s * (logf - Math.log(f0)); }
    let improved = false;
    for (let tries = 0; tries < 8; tries++) {
      const A = H.slice();
      for (let k = 0; k < P; k++) A[k * P + k] += lambda * (H[k * P + k] + 1e-9);
      const neg = g.map((v) => -v);
      const d = solveSPD(A, neg, P);
      if (!d) { lambda *= 10; continue; }
      const Rn = Rs.map((R, i) => (idx[i] >= 0 ? mul(rodrigues([d[idx[i]], d[idx[i] + 1], d[idx[i] + 2]]), R) : R));
      const ln = fIdx >= 0 ? Math.max(Math.log(f0) - 0.25, Math.min(Math.log(f0) + 0.25, logf + d[fIdx])) : logf;
      const c = cost(Rn, ln);
      if (c < cur) { Rs = Rn; logf = ln; lambda = Math.max(1e-7, lambda / 4); improved = cur - c > 1e-10 * cur; cur = c; break; }
      lambda *= 8;
    }
    if (!improved) break;
  }
  return { Rs, f: Math.exp(logf), rms: Math.sqrt(cur / Math.max(1, obs.length)) * Math.exp(logf) };
}

// ---------------------------------------------------------------- level ---

// Up direction from how the photos were held: when you turn on the spot the
// cameras' x axes all lie flat, so "up" is the direction they share least.
export function levelRotations(Rs, members) {
  if (members.length < 3) return Rs;
  const S = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const ymean = [0, 0, 0];
  for (const i of members) {
    const x = [Rs[i][0], Rs[i][3], Rs[i][6]];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r * 3 + c] += x[r] * x[c];
    ymean[0] += Rs[i][1]; ymean[1] += Rs[i][4]; ymean[2] += Rs[i][7];
  }
  const { vals, vecs } = jacobiEigen(S, 3);
  let k = 0; for (let i = 1; i < 3; i++) if (vals[i] < vals[k]) k = i;
  let up = [vecs[k], vecs[3 + k], vecs[6 + k]];
  // spread check: x axes must actually turn (not all photos facing one way)
  if (vals[k] > 0.35 * Math.max(...vals)) return Rs;
  if (dot(up, ymean) > 0) up = up.map((v) => -v);   // up is opposite camera "down"
  // rotate so that up -> (0,-1,0)
  const target = [0, -1, 0];
  const ax = cross(up, target), s = Math.hypot(...ax), c = dot(up, target);
  const L = s < 1e-9 ? [1, 0, 0, 0, 1, 0, 0, 0, 1] : rodrigues(ax.map((v) => v / s * Math.atan2(s, c)));
  return Rs.map((R, i) => (members.includes(i) ? mul(L, R) : R));
}

// Level a single photo (or a group that doesn't turn): remove roll and pitch.
export function levelSingle(R) {
  const z = [R[2], R[5], R[8]];
  const yaw = Math.atan2(z[0], z[2]) * 180 / Math.PI;
  return ypr(yaw, 0, 0);
}

// Put the groups around the circle in shooting order. Each group keeps its
// internal arrangement; the free angle is shared out between them.
export function placeGroups(Rs, groups, hfovDeg) {
  const out = Rs.slice();
  const info = groups.map((g) => {
    const lvl = g.length >= 3 ? levelRotations(out, g) : out;
    for (const i of g) out[i] = g.length >= 3 ? lvl[i] : (g.length === 1 ? levelSingle(out[i]) : out[i]);
    if (g.length === 2) {
      // two photos: level by their mean roll
      const base = levelSingle(out[g[0]]), fix = mul(base, T(out[g[0]]));
      for (const i of g) out[i] = mul(fix, out[i]);
    }
    const yaws = g.map((i) => Math.atan2(out[i][2], out[i][8]) * 180 / Math.PI);
    // unwrap around the first
    const y0 = yaws[0], rel = yaws.map((y) => ((y - y0 + 540) % 360) - 180);
    const lo = Math.min(...rel) - hfovDeg / 2, hi = Math.max(...rel) + hfovDeg / 2;
    return { g, y0, lo, hi, span: Math.min(360, hi - lo) };
  });
  info.sort((a, b) => Math.min(...a.g) - Math.min(...b.g));
  const total = info.reduce((s, x) => s + x.span, 0);
  const gap = Math.max(0, (360 - total) / info.length);
  let cursor = -info[0].span / 2;  // first group centred at yaw 0
  for (const it of info) {
    const shift = cursor - (it.y0 + it.lo);
    const Ry = ypr(shift, 0, 0);
    for (const i of it.g) out[i] = mul(Ry, out[i]);
    cursor += it.span + gap;
  }
  return out;
}
