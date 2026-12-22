// Main-thread side of the engine: reads the photos, hands them to the worker,
// and turns the result into a JPEG panorama and a small preview.

import { D2R } from "./math.js";

const OUT_WIDTH = 4096;        // 2:1, the largest a phone's canvas and WebGL handle everywhere
const DENSITY = 1.15;          // photo pixels per output pixel kept for sharpness
const GRAY_LONG = 900;         // long side of the grey copies used for matching

let worker = null, seq = 0;
const jobs = new Map();
function getWorker() {
  if (!worker) {
    worker = new Worker(new URL("./worker.js", import.meta.url));
    worker.onmessage = (e) => {
      const { id } = e.data, j = jobs.get(id);
      if (!j) return;
      if (e.data.progress !== undefined) j.onProgress(e.data.progress, e.data.message);
      else { jobs.delete(id); e.data.error ? j.rej(new Error(e.data.error)) : j.res(e.data.result); }
    };
    worker.onerror = (e) => {
      for (const j of jobs.values()) j.rej(new Error(e.message || "The stitcher stopped. The phone may be short of memory: close other apps and try again."));
      jobs.clear(); worker = null;
    };
  }
  return worker;
}

export function loadImage(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { res(img); setTimeout(() => URL.revokeObjectURL(url), 1000); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error("One of the photos couldn't be read.")); };
    img.src = url;
  });
}

function draw(img, w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.imageSmoothingQuality = "high";
  x.drawImage(img, 0, 0, w, h);
  return x.getImageData(0, 0, w, h);
}

// 35 mm-equivalent focal length from a JPEG's EXIF (0 when absent).
export async function exifFocal35(blob) {
  try {
    const buf = new DataView(await blob.slice(0, 128 * 1024).arrayBuffer());
    if (buf.getUint16(0) !== 0xffd8) return 0;
    let o = 2;
    while (o + 4 < buf.byteLength) {
      const marker = buf.getUint16(o), len = buf.getUint16(o + 2);
      if (marker === 0xffe1 && buf.getUint32(o + 4) === 0x45786966) {
        const t = o + 10, le = buf.getUint16(t) === 0x4949;
        const u16 = (p) => buf.getUint16(t + p, le), u32 = (p) => buf.getUint32(t + p, le);
        const find = (ifd, tag) => {
          const n = u16(ifd);
          for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (u16(e) === tag) return e; }
          return -1;
        };
        const exifPtr = find(u32(4), 0x8769);
        if (exifPtr < 0) return 0;
        const e = find(u32(exifPtr + 8), 0xa405);   // FocalLengthIn35mmFilm
        return e < 0 ? 0 : u16(e + 8);
      }
      if ((marker & 0xff00) !== 0xff00) break;
      o += 2 + len;
    }
  } catch { /* not a JPEG we can read */ }
  return 0;
}

/**
 * Makes one 360° room from photos.
 * shots: [{ blob, R? }]  R: camera-to-world rotation from the motion sensors
 * lens:  { hfov } horizontal field of view of the photos as given (degrees), or
 *        { focal35 } from EXIF, or {} when unknown
 * Returns { pano: Blob, preview: Blob, coverage, hfov, notes, linked, total }
 */
export async function makeRoom(shots, lens, onProgress = () => {}) {
  onProgress(0, "Reading the photos");
  const first = await loadImage(shots[0].blob);
  const W0 = first.naturalWidth, H0 = first.naturalHeight;
  let f, focalRange = null;
  if (lens.hfov) f = (W0 / 2) / Math.tan(lens.hfov / 2 * D2R);
  else if (lens.focal35) { f = lens.focal35 * Math.hypot(W0, H0) / 43.27; focalRange = [0.9, 1.12]; }
  else { f = (Math.max(W0, H0) / 2) / Math.tan(71.6 / 2 * D2R); focalRange = [0.5, 1.4]; }
  const need = DENSITY * OUT_WIDTH / 360;              // pixels per degree wanted
  const scale = Math.min(1, need / (f * D2R));
  const w = Math.max(64, Math.round(W0 * scale)), h = Math.max(64, Math.round(H0 * scale));
  const gk = Math.min(1, GRAY_LONG / Math.max(w, h));
  const gw = Math.round(w * gk), gh = Math.round(h * gk);

  const images = [], transfer = [];
  for (let i = 0; i < shots.length; i++) {
    onProgress(0.02 + 0.08 * i / shots.length, "Reading the photos");
    const img = i === 0 ? first : await loadImage(shots[i].blob);
    if (img.naturalWidth !== W0 || img.naturalHeight !== H0) {
      throw new Error("All photos of a room need the same size and the same way up. Leave out the odd one.");
    }
    const full = draw(img, w, h), small = draw(img, gw, gh);
    const gray = new Uint8Array(gw * gh);
    for (let k = 0; k < gw * gh; k++) gray[k] = (small.data[k * 4] * 77 + small.data[k * 4 + 1] * 150 + small.data[k * 4 + 2] * 29) >> 8;
    images.push({ w, h, data: full.data.buffer, gw, gh, gray: gray.buffer });
    transfer.push(full.data.buffer, gray.buffer);
  }
  const priors = shots.every((s) => s.R) ? shots.map((s) => s.R) : null;
  const cvUrl = new URL("vendor/opencv.js", location.href.split("#")[0]).href;
  const id = ++seq;
  const result = await new Promise((res, rej) => {
    jobs.set(id, { res, rej, onProgress: (p, m) => onProgress(0.1 + 0.85 * p, m) });
    getWorker().postMessage({ id, task: { type: "room", images, f: f * scale, priors, focalRange, width: OUT_WIDTH, cvUrl } }, transfer);
  });
  onProgress(0.96, "Saving the room");
  const out = await encodePano(new Uint8ClampedArray(result.rgba), result.width, result.height);
  onProgress(1, "Done");
  return { ...out, coverage: result.coverage, hfov: result.hfov, notes: result.notes, linked: result.linked, total: shots.length };
}

async function encodePano(rgba, W, H) {
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  c.getContext("2d").putImageData(new ImageData(rgba, W, H), 0, 0);
  const pano = await toBlob(c, 0.88);
  const p = document.createElement("canvas");
  p.width = 640; p.height = 320;
  const x = p.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(c, 0, 0, 640, 320);
  const preview = await toBlob(p, 0.8);
  c.width = c.height = 1;   // free the big canvas at once (Safari keeps it otherwise)
  return { pano, preview };
}

export const toBlob = (canvas, q) => new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("The phone ran out of memory while saving the room."))), "image/jpeg", q));

// A finished 360° photo (from a 360 camera): checked, resized, previewed.
export async function import360(blob) {
  const img = await loadImage(blob);
  const r = img.naturalWidth / img.naturalHeight;
  if (Math.abs(r - 2) > 0.05) throw new Error("A 360° photo is twice as wide as it is tall. This one isn't, so make it with Guided capture or From photos instead.");
  const W = Math.min(OUT_WIDTH, img.naturalWidth), H = W / 2;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const x = c.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(img, 0, 0, W, H);
  const pano = await toBlob(c, 0.9);
  const p = document.createElement("canvas"); p.width = 640; p.height = 320;
  p.getContext("2d").drawImage(c, 0, 0, 640, 320);
  const preview = await toBlob(p, 0.8);
  c.width = c.height = 1;
  return { pano, preview, coverage: 1 };
}
