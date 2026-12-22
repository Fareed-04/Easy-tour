// Photos -> 360 panorama, on the phone. Environment-agnostic: the caller
// supplies decode(source, maxSide) -> {data (RGBA), width, height}.
import { solve, placeGroups } from "./align.js";
import { autoTone, prepare, gains, render, fillUncovered } from "./render.js";
import { mul, T, ypr, yawPitchOf } from "../geom.js";

const WORK = 1400;           // long side used for matching
const DEFAULT_HFOV_LONG = 67; // phone main camera, long side of a 4:3 photo

function toGray(img) {
  const g = new Uint8Array(img.width * img.height);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (img.data[j] * 77 + img.data[j + 1] * 150 + img.data[j + 2] * 29) >> 8;
  return { data: g, width: img.width, height: img.height };
}

/**
 * photos: [{src, prior?: R (camera->world), hfovLong?: degrees}]
 * opts: {cv, decode, maxWidth, progress}
 */
export async function stitchRoom(photos, { cv, decode, maxWidth = 6144, progress = () => {} }) {
  const n = photos.length;
  if (!n) throw new Error("No photos");
  progress(2, "Reading photos");
  const work = [];
  for (let i = 0; i < n; i++) {
    const img = await decode(photos[i].src, photos.every((p) => p.prior) ? 720 : WORK);
    work.push({ gray: toGray(img), prior: photos[i].prior || null, w: img.width, h: img.height, natLong: img.naturalLong || Math.max(img.width, img.height) });
  }
  const long0 = Math.max(work[0].w, work[0].h);
  const hfovLong = photos[0].hfovLong || DEFAULT_HFOV_LONG;
  const fKnown = !!photos[0].focalKnown;
  const fWork = long0 / 2 / Math.tan(hfovLong * Math.PI / 360);
  const priors = work.every((w) => w.prior);

  let Rs, f, groups, matched = n;
  if (n === 1) {
    Rs = [work[0].prior || ypr(0, 0, 0)]; f = fWork; groups = [[0]];
  } else {
    const sol = solve(cv, work, fWork, fKnown || (photos[0].lensSure ? "sure" : false), (p, m) => progress(p * 0.5, m));
    Rs = sol.Rs; f = sol.f; groups = sol.groups;
    if (!priors) {
      const hfovDeg = 2 * Math.atan(work[0].w / 2 / f) * 180 / Math.PI;
      Rs = placeGroups(Rs, groups, hfovDeg);
    }
    matched = groups.filter((g) => g.length > 1).reduce((s, g) => s + g.length, 0);
  }
  // put the first photo's direction at the centre of the panorama
  const [yaw0] = yawPitchOf(Rs[0]);
  const Ry = ypr(-yaw0, 0, 0);
  Rs = Rs.map((R) => mul(Ry, R));

  // output size: keep the photos' own sharpness, within the phone's memory
  const fFull = f * work[0].natLong / long0; // focal length of the original photo
  let W = Math.min(maxWidth, Math.round(2 * Math.PI * fFull / 16) * 16);
  W = Math.max(2048, W);
  const H = W / 2;
  const fOut = W / (2 * Math.PI);
  // decode each photo so its focal length matches the panorama's pixels
  const preps = [], fs = [];
  for (let i = 0; i < n; i++) {
    progress(50 + 15 * i / n, "Preparing photos");
    const wl = Math.max(work[i].w, work[i].h);
    const longSide = Math.min(work[i].natLong, Math.round(fOut / f * wl));
    const img = await decode(photos[i].src, longSide);
    const P = prepare(img);
    preps.push(P);
    fs.push(f * Math.max(img.width, img.height) / wl);
  }
  progress(66, "Matching brightness");
  const g = gains(preps, Rs, fs);
  const { rgba, cover } = render(preps, Rs, fs, W, H, g, (t) => progress(68 + 25 * t, "Building the 360"));
  let real = 0; for (let i = 0; i < cover.length; i++) real += cover[i];
  // opening view: the direction with the most real photo around eye level
  const colReal = new Float32Array(W);
  for (let y = Math.round(H / 3); y < Math.round(2 * H / 3); y++) for (let x = 0; x < W; x++) colReal[x] += cover[y * W + x];
  const win = Math.round(W / 4); let run = 0, bestRun = -1, bestX = W / 2;
  for (let x = 0; x < win; x++) run += colReal[x];
  for (let x = 0; x < W; x++) { if (run > bestRun) { bestRun = run; bestX = x + win / 2; } run += colReal[(x + win) % W] - colReal[x]; }
  const bestYaw = (((bestX % W) / W - 0.5) * 360);
  progress(93, "Setting the brightness");
  const tone = autoTone(rgba, cover, W, H);
  if (globalThis.ET_DEBUG) console.log("tone", JSON.stringify(tone));
  progress(94, "Continuing the walls");
  fillUncovered(rgba, cover, W, H);
  progress(99, "Saving");
  const hfov = 2 * Math.atan(Math.max(work[0].w, work[0].h) / 2 / f) * 180 / Math.PI;
  return { rgba, cover, width: W, height: H, coverage: real / cover.length, matched, total: n, hfovLong: hfov,
           bestYaw, overlap: matched === n ? "full" : matched > 0 ? "partial" : "none", rotations: Rs };
}
