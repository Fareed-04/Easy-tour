// Project photos onto the 360 sphere and blend them.
// Two-band blending: the soft part of each photo (light, colour) is mixed
// smoothly across the whole overlap, while the fine detail comes from the
// photo that sees that spot most squarely. This hides seams and exposure
// steps without ghosting. Each photo's brightness is matched to its
// neighbours first (gain compensation).
// Parts no photo saw are continued from the real walls (soft, neutral
// colours only) and recorded as "not real" in the coverage mask.
import { T } from "../geom.js";

const LOW = 4; // the soft band is kept at 1/4 resolution

export function prepare(img) {
  const { data, width: w, height: h } = img;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < w * h; i++, j += 4) { rgb[i * 3] = data[j]; rgb[i * 3 + 1] = data[j + 1]; rgb[i * 3 + 2] = data[j + 2]; }
  const lw = Math.max(2, Math.ceil(w / LOW)), lh = Math.max(2, Math.ceil(h / LOW));
  let low = new Float32Array(lw * lh * 3);
  for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
    let r = 0, g = 0, b = 0, c = 0;
    for (let yy = y * LOW; yy < Math.min(h, y * LOW + LOW); yy++) for (let xx = x * LOW; xx < Math.min(w, x * LOW + LOW); xx++) {
      const k = (yy * w + xx) * 3; r += rgb[k]; g += rgb[k + 1]; b += rgb[k + 2]; c++;
    }
    const o = (y * lw + x) * 3; low[o] = r / c; low[o + 1] = g / c; low[o + 2] = b / c;
  }
  low = boxBlur(low, lw, lh, 3, 2);
  return { rgb, w, h, low, lw, lh };
}

function boxBlur(src, w, h, r, passes) {
  const a = src.slice(), b = new Float32Array(a.length);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) for (let c = 0; c < 3; c++) {          // horizontal
      let s = 0, n = 0;
      for (let x = -r; x <= r; x++) if (x >= 0 && x < w) { s += a[(y * w + x) * 3 + c]; n++; }
      for (let x = 0; x < w; x++) {
        b[(y * w + x) * 3 + c] = s / n;
        const xo = x - r, xi = x + r + 1;
        if (xo >= 0) { s -= a[(y * w + xo) * 3 + c]; n--; }
        if (xi < w) { s += a[(y * w + xi) * 3 + c]; n++; }
      }
    }
    for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {          // vertical
      let s = 0, n = 0;
      for (let y = -r; y <= r; y++) if (y >= 0 && y < h) { s += b[(y * w + x) * 3 + c]; n++; }
      for (let y = 0; y < h; y++) {
        a[(y * w + x) * 3 + c] = s / n;
        const yo = y - r, yi = y + r + 1;
        if (yo >= 0) { s -= b[(yo * w + x) * 3 + c]; n--; }
        if (yi < h) { s += b[(yi * w + x) * 3 + c]; n++; }
      }
    }
  }
  return a;
}

function sampleLow(P, x, y, out) {
  // x, y in full-res pixels
  let fx = x / LOW - 0.5, fy = y / LOW - 0.5;
  fx = Math.max(0, Math.min(P.lw - 1.001, fx)); fy = Math.max(0, Math.min(P.lh - 1.001, fy));
  const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0;
  const i00 = (y0 * P.lw + x0) * 3, i10 = i00 + 3, i01 = i00 + P.lw * 3, i11 = i01 + 3, L = P.low;
  for (let c = 0; c < 3; c++) {
    out[c] = (L[i00 + c] * (1 - ax) + L[i10 + c] * ax) * (1 - ay) + (L[i01 + c] * (1 - ax) + L[i11 + c] * ax) * ay;
  }
}

function sampleRGB(P, x, y, out) {
  const x0 = Math.max(0, Math.min(P.w - 2, x | 0)), y0 = Math.max(0, Math.min(P.h - 2, y | 0));
  const ax = Math.max(0, Math.min(1, x - x0)), ay = Math.max(0, Math.min(1, y - y0));
  const i00 = (y0 * P.w + x0) * 3, i10 = i00 + 3, i01 = i00 + P.w * 3, i11 = i01 + 3, D = P.rgb;
  for (let c = 0; c < 3; c++) {
    out[c] = (D[i00 + c] * (1 - ax) + D[i10 + c] * ax) * (1 - ay) + (D[i01 + c] * (1 - ax) + D[i11 + c] * ax) * ay;
  }
}

// Where each photo lands in the panorama: row range and (wrapping) column range.
function footprint(P, R, f, W, H) {
  const pts = [];
  const N = 24;
  for (let k = 0; k <= N; k++) {
    const t = k / N;
    pts.push([t * P.w, 0], [t * P.w, P.h], [0, t * P.h], [P.w, t * P.h]);
  }
  pts.push([P.w / 2, P.h / 2]);
  const Rt = T(R);
  let vmin = Infinity, vmax = -Infinity;
  const lons = [];
  for (const [x, y] of pts) {
    const c = [(x - P.w / 2) / f, (y - P.h / 2) / f, 1];
    const d = [R[0] * c[0] + R[1] * c[1] + R[2] * c[2], R[3] * c[0] + R[4] * c[1] + R[5] * c[2], R[6] * c[0] + R[7] * c[1] + R[8] * c[2]];
    const n = Math.hypot(d[0], d[1], d[2]);
    const lat = Math.asin(-d[1] / n), lon = Math.atan2(d[0], d[2]);
    const v = (0.5 - lat / Math.PI) * H;
    vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); lons.push(lon);
  }
  // does the photo contain a pole?
  for (const pole of [[0, -1, 0], [0, 1, 0]]) {
    const c = [Rt[0] * pole[0] + Rt[1] * pole[1] + Rt[2] * pole[2], Rt[3] * pole[0] + Rt[4] * pole[1] + Rt[5] * pole[2], Rt[6] * pole[0] + Rt[7] * pole[1] + Rt[8] * pole[2]];
    if (c[2] > 0) {
      const x = c[0] / c[2] * f + P.w / 2, y = c[1] / c[2] * f + P.h / 2;
      if (x >= 0 && x < P.w && y >= 0 && y < P.h) {
        if (pole[1] < 0) vmin = 0; else vmax = H;
        return { v0: Math.max(0, Math.floor(vmin) - 2), v1: Math.min(H, Math.ceil(vmax) + 2), u0: 0, u1: W, wrap: false };
      }
    }
  }
  // smallest arc containing all lons
  lons.sort((a, b) => a - b);
  let gapAt = lons.length - 1, gap = lons[0] + 2 * Math.PI - lons[lons.length - 1];
  for (let i = 0; i < lons.length - 1; i++) if (lons[i + 1] - lons[i] > gap) { gap = lons[i + 1] - lons[i]; gapAt = i; }
  const start = lons[(gapAt + 1) % lons.length], end = lons[gapAt];
  const u0 = Math.floor((start / (2 * Math.PI) + 0.5) * W) - 2, u1 = Math.ceil((end / (2 * Math.PI) + 0.5) * W) + 2;
  return { v0: Math.max(0, Math.floor(vmin) - 2), v1: Math.min(H, Math.ceil(vmax) + 2), u0, u1, wrap: u1 < u0 };
}

// Brightness gain per photo so overlaps agree (least squares on means).
export function gains(preps, Rs, fs) {
  const n = preps.length, W = 360, H = 180;
  const I = new Float64Array(n * n), N = new Float64Array(n * n);
  const tmp = [0, 0, 0];
  const Rts = Rs.map(T);
  for (let v = 0; v < H; v++) {
    const lat = (0.5 - (v + 0.5) / H) * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
    for (let u = 0; u < W; u++) {
      const lon = ((u + 0.5) / W - 0.5) * 2 * Math.PI;
      const d = [cl * Math.sin(lon), -sl, cl * Math.cos(lon)];
      const vals = [];
      for (let i = 0; i < n; i++) {
        const R = Rts[i], P = preps[i];
        const z = R[6] * d[0] + R[7] * d[1] + R[8] * d[2];
        if (z <= 0.05) continue;
        const x = (R[0] * d[0] + R[1] * d[1] + R[2] * d[2]) / z * fs[i] + P.w / 2, y = (R[3] * d[0] + R[4] * d[1] + R[5] * d[2]) / z * fs[i] + P.h / 2;
        if (x < 4 || y < 4 || x >= P.w - 4 || y >= P.h - 4) continue;
        sampleLow(P, x, y, tmp);
        vals.push([i, 0.299 * tmp[0] + 0.587 * tmp[1] + 0.114 * tmp[2]]);
      }
      for (let a = 0; a < vals.length; a++) for (let b = 0; b < vals.length; b++) {
        if (a === b) continue;
        const i = vals[a][0], j = vals[b][0];
        I[i * n + j] += vals[a][1]; N[i * n + j] += 1;
      }
    }
  }
  // minimise sum N_ij (g_i I_ij - g_j I_ji)^2 / s_n + (1 - g_i)^2 / s_g
  const sn = 10, sg = 0.1;
  const A = new Float64Array(n * n), b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    b[i] += 1 / (sg * sg); A[i * n + i] += 1 / (sg * sg);
    for (let j = 0; j < n; j++) {
      if (i === j || N[i * n + j] < 1) continue;
      const Nij = N[i * n + j], Iij = I[i * n + j] / Nij, Iji = I[j * n + i] / Math.max(1, N[j * n + i]);
      A[i * n + i] += Nij * Iij * Iij / (sn * sn);
      A[i * n + j] -= Nij * Iij * Iji / (sn * sn);
    }
  }
  const g = gaussSolve(A, b, n);
  if (!g) return new Array(n).fill(1);
  // The overlap term is smallest when every gain shrinks, so with many
  // overlapping photos the solve drifts darker. Only the ratios between
  // photos matter: rescale so the average gain is 1 and the room keeps the
  // brightness the camera exposed it at.
  let lg = 0; for (let i = 0; i < n; i++) lg += Math.log(Math.max(1e-3, g[i]));
  const k = Math.exp(-lg / n);
  if (globalThis.ET_DEBUG) console.log("gains raw", Array.from(g, (v) => v.toFixed(2)).join(" "), "rescale", k.toFixed(2));
  return Array.from(g, (v) => Math.max(0.5, Math.min(2, v * k)));
}

function gaussSolve(A, b, n) {
  const M = A.slice(), x = b.slice();
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r * n + c]) > Math.abs(M[p * n + c])) p = r;
    if (Math.abs(M[p * n + c]) < 1e-12) return null;
    if (p !== c) { for (let k = 0; k < n; k++) [M[c * n + k], M[p * n + k]] = [M[p * n + k], M[c * n + k]]; [x[c], x[p]] = [x[p], x[c]]; }
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const m = M[r * n + c] / M[c * n + c];
      if (!m) continue;
      for (let k = c; k < n; k++) M[r * n + k] -= m * M[c * n + k];
      x[r] -= m * x[c];
    }
  }
  for (let i = 0; i < n; i++) x[i] /= M[i * n + i];
  return x;
}

// Main projection. Returns RGBA pixels and a coverage mask (1 = real photo).
export function render(preps, Rs, fs, W, H, gainsArr, progress = () => {}) {
  const n = preps.length;
  const out = new Uint8ClampedArray(W * H * 4);
  const cover = new Uint8Array(W * H);
  const Rts = Rs.map(T);
  const fps = preps.map((P, i) => footprint(P, Rs[i], fs[i], W, H));
  const sinLon = new Float64Array(W), cosLon = new Float64Array(W);
  for (let u = 0; u < W; u++) { const lon = ((u + 0.5) / W - 0.5) * 2 * Math.PI; sinLon[u] = Math.sin(lon); cosLon[u] = Math.cos(lon); }
  const lowv = [0, 0, 0], full = [0, 0, 0], lowAtFull = [0, 0, 0];
  const inU = (fp, u) => {
    if (fp.u0 <= 0 && fp.u1 >= W) return true;
    const a = ((fp.u0 % W) + W) % W, b = ((fp.u1 % W) + W) % W;
    return a <= b ? u >= a && u <= b : u >= a || u <= b;
  };
  for (let v = 0; v < H; v++) {
    if ((v & 63) === 0) progress(v / H);
    const lat = (0.5 - (v + 0.5) / H) * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
    const rows = [];
    for (let i = 0; i < n; i++) if (v >= fps[i].v0 && v < fps[i].v1) rows.push(i);
    if (!rows.length) continue;
    for (let u = 0; u < W; u++) {
      const dx = cl * sinLon[u], dy = -sl, dz = cl * cosLon[u];
      let ws = 0, lr = 0, lg = 0, lb = 0, hs = 0, hr = 0, hg = 0, hb = 0;
      for (const i of rows) {
        if (!inU(fps[i], u)) continue;
        const R = Rts[i], P = preps[i];
        const z = R[6] * dx + R[7] * dy + R[8] * dz;
        if (z <= 0.02) continue;
        const f = fs[i];
        const x = (R[0] * dx + R[1] * dy + R[2] * dz) / z * f + P.w / 2;
        const y = (R[3] * dx + R[4] * dy + R[5] * dz) / z * f + P.h / 2;
        if (x < 0.5 || y < 0.5 || x > P.w - 1.5 || y > P.h - 1.5) continue;
        const wx = 1 - Math.abs(2 * x / P.w - 1), wy = 1 - Math.abs(2 * y / P.h - 1);
        const w = wx * wy + 1e-6, g = gainsArr[i];
        sampleLow(P, x, y, lowv);
        sampleRGB(P, x, y, full);
        lowAtFull[0] = lowv[0]; lowAtFull[1] = lowv[1]; lowAtFull[2] = lowv[2];
        ws += w; lr += w * lowv[0] * g; lg += w * lowv[1] * g; lb += w * lowv[2] * g;
        const wh = w * w * w * w * w * w; // sharp: detail comes from the best photo
        hs += wh; hr += wh * (full[0] - lowAtFull[0]) * g; hg += wh * (full[1] - lowAtFull[1]) * g; hb += wh * (full[2] - lowAtFull[2]) * g;
      }
      if (ws <= 0) continue;
      const o = (v * W + u) * 4;
      out[o] = lr / ws + hr / hs; out[o + 1] = lg / ws + hg / hs; out[o + 2] = lb / ws + hb / hs; out[o + 3] = 255;
      cover[v * W + u] = 1;
    }
  }
  return { rgba: out, cover };
}

// ------------------------------------------------------------------ fill ---

// Continue the room's own surfaces into the parts no photo saw: along each
// row, interpolate between the nearest real neutral surfaces (walls, ceiling,
// floor), then smooth. Bright colourful objects are never smeared.
export function fillUncovered(rgba, cover, W, H) {
  let any = false; for (let i = 0; i < cover.length; i++) if (!cover[i]) { any = true; break; }
  if (!any) return;
  const S = 8, w = Math.ceil(W / S), h = Math.ceil(H / S);
  const col = new Float32Array(w * h * 3), have = new Uint8Array(w * h), neutral = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, c = 0, tot = 0;
    for (let yy = y * S; yy < Math.min(H, y * S + S); yy++) for (let xx = x * S; xx < Math.min(W, x * S + S); xx++) {
      tot++;
      if (!cover[yy * W + xx]) continue;
      const o = (yy * W + xx) * 4; r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; c++;
    }
    if (c > tot * 0.6) {
      const k = (y * w + x) * 3; col[k] = r / c; col[k + 1] = g / c; col[k + 2] = b / c; have[y * w + x] = 1;
      const mx = Math.max(col[k], col[k + 1], col[k + 2]), mn = Math.min(col[k], col[k + 1], col[k + 2]);
      neutral[y * w + x] = mx > 60 && mx < 245 && (mx - mn) / (mx + 1) < 0.22 ? 1 : 0;
    }
  }
  // row-wise interpolation between nearest real (neutral) cells, wrapping
  const fill = new Float32Array(w * h * 3), ok = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const src = [];
    for (let x = 0; x < w; x++) if (have[y * w + x] && neutral[y * w + x]) src.push(x);
    if (src.length < 2) for (let x = 0; x < w; x++) if (have[y * w + x] && !src.includes(x)) src.push(x);
    src.sort((a, b) => a - b);
    if (!src.length) continue;
    const band = (x) => { // average a few real cells near x for stability
      const r = [0, 0, 0]; let c = 0;
      for (let d = -2; d <= 2; d++) { const xx = (x + d + w) % w; if (have[y * w + xx]) { const k = (y * w + xx) * 3; r[0] += col[k]; r[1] += col[k + 1]; r[2] += col[k + 2]; c++; } }
      return r.map((v) => v / Math.max(1, c));
    };
    for (let x = 0; x < w; x++) {
      if (have[y * w + x]) continue;
      // nearest source on the left and right (wrapping)
      let L = -1, Rr = -1;
      for (let d = 1; d < w; d++) { const xx = (x - d + w) % w; if (src.includes(xx)) { L = d; break; } }
      for (let d = 1; d < w; d++) { const xx = (x + d) % w; if (src.includes(xx)) { Rr = d; break; } }
      const cl = band((x - L + w) % w), cr = band((x + Rr) % w), t = L / (L + Rr);
      const k = (y * w + x) * 3;
      for (let c = 0; c < 3; c++) fill[k + c] = cl[c] * (1 - t) + cr[c] * t;
      ok[y * w + x] = 1;
    }
  }
  // cells still empty (around the poles): push-pull, which spreads the
  // surrounding colours smoothly inwards
  {
    const known = new Float32Array(w * h * 3), kw = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      if (have[i] || ok[i]) { const src = have[i] ? col : fill; for (let c = 0; c < 3; c++) known[i * 3 + c] = src[i * 3 + c]; kw[i] = 1; }
    }
    const res = pushPull(known, kw, w, h);
    for (let i = 0; i < w * h; i++) if (!have[i] && !ok[i]) { for (let c = 0; c < 3; c++) fill[i * 3 + c] = res[i * 3 + c]; ok[i] = 1; }
  }
  // merge and smooth (only the filled cells change)
  const merged = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) merged[i * 3 + c] = have[i] ? col[i * 3 + c] : fill[i * 3 + c];
  const smooth = boxBlur(merged, w, h, 2, 3);
  // write back: uncovered full-res pixels take the smoothed fill, with a fine grain
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) - 0.5;
  for (let y = 0; y < H; y++) {
    let fy = (y + 0.5) / S - 0.5; fy = Math.max(0, Math.min(h - 1.001, fy));
    const y0 = fy | 0, ay = fy - y0;
    for (let x = 0; x < W; x++) {
      if (cover[y * W + x]) continue;
      let fx = (x + 0.5) / S - 0.5; fx = Math.max(0, Math.min(w - 1.001, fx));
      const x0 = fx | 0, ax = fx - x0, o = (y * W + x) * 4;
      const grain = rnd() * 5;
      for (let c = 0; c < 3; c++) {
        const i00 = (y0 * w + x0) * 3 + c, i10 = i00 + 3, i01 = i00 + w * 3, i11 = i01 + 3;
        const v = (smooth[i00] * (1 - ax) + smooth[i10] * ax) * (1 - ay) + (smooth[i01] * (1 - ax) + smooth[i11] * ax) * ay;
        rgba[o + c] = v + grain;
      }
      rgba[o + 3] = 255;
    }
  }
}

function pushPull(img, wt, w, h) {
  if (w <= 2 || h <= 2) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < w * h; i++) if (wt[i] > 0) { r += img[i * 3] * wt[i]; g += img[i * 3 + 1] * wt[i]; b += img[i * 3 + 2] * wt[i]; n += wt[i]; }
    const out = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) { out[i * 3] = r / (n || 1); out[i * 3 + 1] = g / (n || 1); out[i * 3 + 2] = b / (n || 1); }
    return out;
  }
  const w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2);
  const di = new Float32Array(w2 * h2 * 3), dw = new Float32Array(w2 * h2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, j = (y >> 1) * w2 + (x >> 1);
    if (wt[i] <= 0) continue;
    dw[j] += wt[i]; for (let c = 0; c < 3; c++) di[j * 3 + c] += img[i * 3 + c] * wt[i];
  }
  for (let j = 0; j < w2 * h2; j++) if (dw[j] > 0) { for (let c = 0; c < 3; c++) di[j * 3 + c] /= dw[j]; dw[j] = Math.min(1, dw[j]); }
  const up = pushPull(di, dw, w2, h2);
  const out = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    // bilinear from the coarser level (wrapping horizontally)
    const fx = (x + 0.5) / 2 - 0.5, fy = Math.max(0, Math.min(h2 - 1.001, (y + 0.5) / 2 - 0.5));
    const x0 = Math.floor(fx), ax = fx - x0, y0 = fy | 0, ay = fy - y0;
    const xa = (x0 + w2) % w2, xb = (x0 + 1) % w2;
    for (let c = 0; c < 3; c++) {
      const v = (up[(y0 * w2 + xa) * 3 + c] * (1 - ax) + up[(y0 * w2 + xb) * 3 + c] * ax) * (1 - ay) +
                (up[((y0 + 1) * w2 + xa) * 3 + c] * (1 - ax) + up[((y0 + 1) * w2 + xb) * 3 + c] * ax) * ay;
      out[i * 3 + c] = wt[i] > 0 ? img[i * 3 + c] * wt[i] + v * (1 - wt[i]) : v;
    }
  }
  return out;
}

// Auto exposure for the finished room. Live camera frames are flatter and
// darker than the phone's own photos (no Smart HDR), so lift the room the
// way the Camera app would: bring the brightest real highlights near white,
// then raise the mid-tones toward a normal room brightness. One curve for
// all three channels keeps the colours as shot. Only brightness changes.
export function autoTone(rgba, cover, W, H) {
  const hist = new Uint32Array(256);
  let n = 0;
  for (let i = 0, k = 0; i < cover.length; i += 7, k++) {
    if (!cover[i]) continue;
    const p = 4 * i;
    hist[Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2])]++; n++;
  }
  if (n < 1000) return { gain: 1, gamma: 1 };
  const pct = (q) => { let c = 0; for (let v = 0; v < 256; v++) { c += hist[v]; if (c >= q * n) return Math.max(1, v); } return 255; };
  const p50 = pct(0.5), p995 = pct(0.995);
  const gain = Math.max(1, Math.min(2.2, 240 / p995));
  const mid = Math.min(0.95, (p50 * gain) / 255);
  const gamma = Math.max(0.62, Math.min(1, Math.log(0.46) / Math.log(mid)));
  if (gain === 1 && gamma === 1) return { gain, gamma };
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(255 * Math.pow(Math.min(1, (v * gain) / 255), gamma));
  for (let p = 0; p < rgba.length; p += 4) { rgba[p] = lut[rgba[p]]; rgba[p + 1] = lut[rgba[p + 1]]; rgba[p + 2] = lut[rgba[p + 2]]; }
  return { gain, gamma, p50, p995 };
}
