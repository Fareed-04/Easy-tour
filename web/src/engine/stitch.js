// Projects aligned photos onto a 360° equirectangular picture.
//
//  - Light is evened between photos (gain compensation, per colour channel).
//  - Two-band blending: the soft, low-frequency part of every photo is mixed
//    across the overlap, while fine detail comes from one photo only (the one
//    whose centre is nearest), so seams are invisible without ghosting.
//  - Parts that no photo saw are continued softly from the nearby walls and
//    reported in `coverage`.

import { T, D2R } from "./math.js";

const LOW = 8;   // the low band is the photo at 1/8 size

function lowCopy(img) {
  const lw = Math.max(2, Math.ceil(img.w / LOW)), lh = Math.max(2, Math.ceil(img.h / LOW));
  const out = new Float32Array(lw * lh * 3);
  const cnt = new Float32Array(lw * lh);
  const d = img.data;
  for (let y = 0; y < img.h; y++) {
    const ly = Math.min(lh - 1, (y / LOW) | 0);
    for (let x = 0; x < img.w; x++) {
      const lx = Math.min(lw - 1, (x / LOW) | 0), o = (ly * lw + lx), s = (y * img.w + x) * 4;
      out[o * 3] += d[s]; out[o * 3 + 1] += d[s + 1]; out[o * 3 + 2] += d[s + 2]; cnt[o]++;
    }
  }
  for (let i = 0; i < lw * lh; i++) { const c = cnt[i] || 1; out[i * 3] /= c; out[i * 3 + 1] /= c; out[i * 3 + 2] /= c; }
  // one blur pass so the low band is smooth
  const b = new Float32Array(out.length);
  for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
    let r = 0, g = 0, bb = 0, k = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= lw || yy >= lh) continue;
      const o = (yy * lw + xx) * 3; r += out[o]; g += out[o + 1]; bb += out[o + 2]; k++;
    }
    const o = (y * lw + x) * 3; b[o] = r / k; b[o + 1] = g / k; b[o + 2] = bb / k;
  }
  return { lw, lh, px: b };
}

// sample the low band at full-size pixel coordinates (x, y)
function sampleLow(L, x, y, out) {
  let fx = (x + 0.5) / LOW - 0.5, fy = (y + 0.5) / LOW - 0.5;
  if (fx < 0) fx = 0; if (fy < 0) fy = 0;
  if (fx > L.lw - 1) fx = L.lw - 1; if (fy > L.lh - 1) fy = L.lh - 1;
  const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(x0 + 1, L.lw - 1), y1 = Math.min(y0 + 1, L.lh - 1);
  const ax = fx - x0, ay = fy - y0, p = L.px, w = L.lw;
  for (let c = 0; c < 3; c++) {
    const a = p[(y0 * w + x0) * 3 + c] * (1 - ax) + p[(y0 * w + x1) * 3 + c] * ax;
    const b = p[(y1 * w + x0) * 3 + c] * (1 - ax) + p[(y1 * w + x1) * 3 + c] * ax;
    out[c] = a * (1 - ay) + b * ay;
  }
}

function sampleFull(img, x, y, out) {
  const w = img.w, d = img.data;
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, img.h - 1);
  const ax = x - x0, ay = y - y0;
  const i00 = (y0 * w + x0) * 4, i01 = (y0 * w + x1) * 4, i10 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  for (let c = 0; c < 3; c++) {
    const a = d[i00 + c] * (1 - ax) + d[i01 + c] * ax;
    const b = d[i10 + c] * (1 - ax) + d[i11 + c] * ax;
    out[c] = a * (1 - ay) + b * ay;
  }
}

// Which output columns and rows a photo can touch.
function footprint(cam, W, H) {
  const { w, h, R, f } = cam;
  const pts = [];
  const N = 24;
  for (let k = 0; k <= N; k++) {
    const t = k / N;
    pts.push([t * w, 0], [t * w, h], [0, t * h], [w, t * h]);
  }
  let latMin = 90, latMax = -90;
  const lons = [];
  for (const [x, y] of pts) {
    const c = [(x - w / 2) / f, (y - h / 2) / f, 1];
    const d = [R[0] * c[0] + R[1] * c[1] + R[2] * c[2], R[3] * c[0] + R[4] * c[1] + R[5] * c[2], R[6] * c[0] + R[7] * c[1] + R[8] * c[2]];
    const n = Math.hypot(d[0], d[1], d[2]);
    const lat = Math.asin(-d[1] / n) / D2R;
    latMin = Math.min(latMin, lat); latMax = Math.max(latMax, lat);
    lons.push(Math.atan2(d[0], d[2]));
  }
  // does the photo see a pole?
  let pole = 0;
  for (const s of [1, -1]) {
    const Rt = T(R);
    const v = [Rt[1] * -s, Rt[4] * -s, Rt[7] * -s];  // world (0,-s,0) in camera
    if (v[2] > 0) {
      const x = f * v[0] / v[2] + w / 2, y = f * v[1] / v[2] + h / 2;
      if (x >= 0 && x <= w && y >= 0 && y <= h) pole = s;
    }
  }
  if (pole > 0) latMax = 90;
  if (pole < 0) latMin = -90;
  const cols = new Uint8Array(W);
  if (pole) cols.fill(1);
  else {
    // lon range around the centre
    const c = lons.reduce((a, l) => [a[0] + Math.sin(l), a[1] + Math.cos(l)], [0, 0]);
    const mid = Math.atan2(c[0], c[1]);
    let lo = 0, hi = 0;
    for (const l of lons) {
      let dl = l - mid;
      while (dl > Math.PI) dl -= 2 * Math.PI;
      while (dl < -Math.PI) dl += 2 * Math.PI;
      lo = Math.min(lo, dl); hi = Math.max(hi, dl);
    }
    if (hi - lo > 1.8 * Math.PI) cols.fill(1);
    else {
      const pad = 2 * Math.PI / W * 2;
      for (let u = 0; u < W; u++) {
        const lon = (u + 0.5) / W * 2 * Math.PI - Math.PI;
        let dl = lon - mid;
        while (dl > Math.PI) dl -= 2 * Math.PI;
        while (dl < -Math.PI) dl += 2 * Math.PI;
        if (dl >= lo - pad && dl <= hi + pad) cols[u] = 1;
      }
    }
  }
  const pad = 2;
  const y0 = Math.max(0, Math.floor((90 - latMax) / 180 * H) - pad);
  const y1 = Math.min(H, Math.ceil((90 - latMin) / 180 * H) + pad);
  return { cols, y0, y1 };
}

function project(cam, d, out) {
  const Rt = cam.Rt;
  const cz = Rt[6] * d[0] + Rt[7] * d[1] + Rt[8] * d[2];
  if (cz <= 1e-6) return false;
  const cx = Rt[0] * d[0] + Rt[1] * d[1] + Rt[2] * d[2];
  const cy = Rt[3] * d[0] + Rt[4] * d[1] + Rt[5] * d[2];
  const x = cam.f * cx / cz + cam.w / 2 - 0.5, y = cam.f * cy / cz + cam.h / 2 - 0.5;
  if (x < 0 || y < 0 || x > cam.w - 1 || y > cam.h - 1) return false;
  out[0] = x; out[1] = y;
  return true;
}

function edgeWeight(cam, x, y) {
  const wx = Math.min(x, cam.w - 1 - x) / (cam.w / 2), wy = Math.min(y, cam.h - 1 - y) / (cam.h / 2);
  return wx * wy;
}

// Gain per photo and channel from a coarse look at the overlaps.
function gains(cams) {
  const n = cams.length, GW = 360, GH = 180;
  const N = new Float64Array(n * n), I = new Float64Array(n * n * 3);
  const p = [0, 0], col = [0, 0, 0];
  const hit = [];
  for (let v = 0; v < GH; v++) {
    const lat = Math.PI / 2 - (v + 0.5) / GH * Math.PI;
    for (let u = 0; u < GW; u++) {
      const lon = (u + 0.5) / GW * 2 * Math.PI - Math.PI;
      const d = [Math.cos(lat) * Math.sin(lon), -Math.sin(lat), Math.cos(lat) * Math.cos(lon)];
      hit.length = 0;
      for (let i = 0; i < n; i++) {
        if (!project(cams[i], d, p)) continue;
        sampleLow(cams[i].low, p[0], p[1], col);
        hit.push([i, col[0], col[1], col[2]]);
      }
      if (hit.length < 2) continue;
      for (const a of hit) for (const b of hit) {
        if (a[0] === b[0]) continue;
        const k = a[0] * n + b[0];
        N[k]++;
        I[k * 3] += a[1]; I[k * 3 + 1] += a[2]; I[k * 3 + 2] += a[3];
      }
    }
  }
  const alpha = 1 / 100, beta = 1 / 0.01;  // sigma_n = 10, sigma_g = 0.1 (as in OpenCV)
  const out = cams.map(() => [1, 1, 1]);
  for (let c = 0; c < 3; c++) {
    const A = new Float64Array(n * n), b = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      A[i * n + i] += beta;
      b[i] += beta;
      for (let j = 0; j < n; j++) {
        const k = i * n + j;
        if (i === j || !N[k]) continue;
        const Iij = I[k * 3 + c] / N[k], Iji = I[(j * n + i) * 3 + c] / N[k];
        A[i * n + i] += beta * N[k] + 2 * alpha * Iij * Iij * N[k];
        b[i] += beta * N[k];
        A[i * n + j] -= 2 * alpha * Iij * Iji * N[k];
      }
    }
    const g = gaussSolve(A, b, n);
    for (let i = 0; i < n; i++) out[i][c] = Math.max(0.5, Math.min(2, g[i]));
  }
  return out;
}

function gaussSolve(A, b, n) {
  const M = Array.from({ length: n }, (_, i) => [...A.slice(i * n, i * n + n), b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / d;
      if (k) for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((r, i) => r[n] / (r[i] || 1e-12));
}

/**
 * cams: [{ w, h, data: RGBA, R (camera-to-world), f }]
 * Returns { width, height, rgba: Uint8ClampedArray, coverage }
 */
export function stitch(cams, opts = {}) {
  const W = opts.width || 4096, H = W / 2;
  const progress = opts.progress || (() => {});
  progress(0.0, "Evening out the light");
  for (const c of cams) { c.Rt = T(c.R); c.low = lowCopy(c); }
  const gain = opts.evenLight === false ? cams.map(() => [1, 1, 1]) : gains(cams);
  const fps = cams.map((c) => footprint(c, W, H));

  const out = new Uint8ClampedArray(W * H * 4);
  const alpha = new Uint8Array(W * H);
  const sinLon = new Float64Array(W), cosLon = new Float64Array(W);
  for (let u = 0; u < W; u++) { const l = (u + 0.5) / W * 2 * Math.PI - Math.PI; sinLon[u] = Math.sin(l); cosLon[u] = Math.cos(l); }

  const p = [0, 0], lo = [0, 0, 0], full = [0, 0, 0], d = [0, 0, 0];
  const acc = [0, 0, 0];
  for (let v = 0; v < H; v++) {
    if ((v & 63) === 0) progress(0.05 + 0.8 * v / H, "Blending the photos");
    const lat = Math.PI / 2 - (v + 0.5) / H * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
    const active = [];
    for (let i = 0; i < cams.length; i++) if (v >= fps[i].y0 && v < fps[i].y1) active.push(i);
    for (let u = 0; u < W; u++) {
      d[0] = cl * sinLon[u]; d[1] = -sl; d[2] = cl * cosLon[u];
      let wsum = 0, best = -1, bestW = 0, bx = 0, by = 0;
      acc[0] = acc[1] = acc[2] = 0;
      for (const i of active) {
        if (!fps[i].cols[u]) continue;
        const cam = cams[i];
        if (!project(cam, d, p)) continue;
        const w = edgeWeight(cam, p[0], p[1]);
        if (w <= 0) continue;
        sampleLow(cam.low, p[0], p[1], lo);
        const g = gain[i];
        acc[0] += w * lo[0] * g[0]; acc[1] += w * lo[1] * g[1]; acc[2] += w * lo[2] * g[2];
        wsum += w;
        if (w > bestW) { bestW = w; best = i; bx = p[0]; by = p[1]; }
      }
      const o = (v * W + u) * 4;
      if (best < 0) continue;
      const cam = cams[best], g = gain[best];
      sampleFull(cam, bx, by, full);
      sampleLow(cam.low, bx, by, lo);
      out[o] = acc[0] / wsum + (full[0] - lo[0]) * g[0];
      out[o + 1] = acc[1] / wsum + (full[1] - lo[1]) * g[1];
      out[o + 2] = acc[2] / wsum + (full[2] - lo[2]) * g[2];
      out[o + 3] = 255;
      // fade into the filled part over the last few percent of the photo's edge
      const a = Math.min(1, bestW / 0.03);
      alpha[v * W + u] = Math.round(a * 255);
    }
  }

  progress(0.88, "Continuing the walls softly where no photo reached");
  const coverage = fillGaps(out, alpha, W, H);
  progress(1, "Done");
  return { width: W, height: H, rgba: out, coverage };
}

// Push-pull fill of the uncovered parts, at 1/8 size, then blended in.
function fillGaps(out, alpha, W, H) {
  let covered = 0, total = 0;
  for (let v = 0; v < H; v++) {
    const wgt = Math.cos(Math.PI / 2 - (v + 0.5) / H * Math.PI);
    for (let u = 0; u < W; u++) { total += wgt; if (alpha[v * W + u] > 127) covered += wgt; }
  }
  const coverage = covered / total;
  if (coverage > 0.9999) return 1;
  const S = 8, w0 = W / S, h0 = H / S;
  // level 0: premultiplied colour and weight
  let C = new Float32Array(w0 * h0 * 3), A = new Float32Array(w0 * h0);
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const a = alpha[v * W + u] / 255;
    if (!a) continue;
    const k = ((v / S) | 0) * w0 + ((u / S) | 0), o = (v * W + u) * 4;
    C[k * 3] += out[o] * a; C[k * 3 + 1] += out[o + 1] * a; C[k * 3 + 2] += out[o + 2] * a; A[k] += a;
  }
  for (let k = 0; k < w0 * h0; k++) A[k] /= S * S, C[k * 3] /= S * S, C[k * 3 + 1] /= S * S, C[k * 3 + 2] /= S * S;
  const levels = [{ w: w0, h: h0, C, A }];
  while (levels[levels.length - 1].h > 2) {
    const L = levels[levels.length - 1], w = L.w >> 1, h = L.h >> 1;
    const C2 = new Float32Array(w * h * 3), A2 = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let a = 0, r = 0, g = 0, b = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const k = (y * 2 + dy) * L.w + x * 2 + dx;
        a += L.A[k]; r += L.C[k * 3]; g += L.C[k * 3 + 1]; b += L.C[k * 3 + 2];
      }
      const k = y * w + x;
      if (a > 1) { r /= a; g /= a; b /= a; a = 1; }
      A2[k] = a; C2[k * 3] = r; C2[k * 3 + 1] = g; C2[k * 3 + 2] = b;
    }
    levels.push({ w, h, C: C2, A: A2 });
  }
  // coarsest: average colour for anything still empty
  const top = levels[levels.length - 1];
  let mr = 0, mg = 0, mb = 0, ma = 0;
  for (let k = 0; k < top.w * top.h; k++) { mr += top.C[k * 3]; mg += top.C[k * 3 + 1]; mb += top.C[k * 3 + 2]; ma += top.A[k]; }
  for (let k = 0; k < top.w * top.h; k++) {
    const a = top.A[k], m = 1 - a;
    top.C[k * 3] += m * mr / (ma || 1); top.C[k * 3 + 1] += m * mg / (ma || 1); top.C[k * 3 + 2] += m * mb / (ma || 1); top.A[k] = 1;
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const L = levels[l], U = levels[l + 1];
    for (let y = 0; y < L.h; y++) for (let x = 0; x < L.w; x++) {
      const k = y * L.w + x, a = Math.min(1, L.A[k]);
      // bilinear from the coarser level (wrapping left-right)
      const fx = (x + 0.5) / 2 - 0.5, fy = Math.max(0, Math.min(U.h - 1, (y + 0.5) / 2 - 0.5));
      const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
      const xa = (x0 + U.w) % U.w, xb = (x0 + 1) % U.w, y1 = Math.min(y0 + 1, U.h - 1);
      for (let c = 0; c < 3; c++) {
        const up = (U.C[(y0 * U.w + xa) * 3 + c] * (1 - ax) + U.C[(y0 * U.w + xb) * 3 + c] * ax) * (1 - ay) +
                   (U.C[(y1 * U.w + xa) * 3 + c] * (1 - ax) + U.C[(y1 * U.w + xb) * 3 + c] * ax) * ay;
        const own = L.A[k] > 1 ? L.C[k * 3 + c] / L.A[k] : L.C[k * 3 + c];
        L.C[k * 3 + c] = own + (1 - a) * up;
      }
      L.A[k] = 1;
    }
  }
  // blend the filled level 0 into the picture
  const L = levels[0];
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const i = v * W + u, a = alpha[i] / 255;
    if (a >= 1) continue;
    const fx = (u + 0.5) / S - 0.5, fy = Math.max(0, Math.min(L.h - 1, (v + 0.5) / S - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
    const xa = (x0 + L.w) % L.w, xb = (x0 + 1) % L.w, y1 = Math.min(y0 + 1, L.h - 1);
    const o = i * 4;
    for (let c = 0; c < 3; c++) {
      const f = (L.C[(y0 * L.w + xa) * 3 + c] * (1 - ax) + L.C[(y0 * L.w + xb) * 3 + c] * ax) * (1 - ay) +
                (L.C[(y1 * L.w + xa) * 3 + c] * (1 - ax) + L.C[(y1 * L.w + xb) * 3 + c] * ax) * ay;
      out[o + c] = a * out[o + c] + (1 - a) * f;
    }
    out[o + 3] = 255;
  }
  return coverage;
}
