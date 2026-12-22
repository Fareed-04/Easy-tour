// Runs the heavy work off the main thread: alignment (OpenCV.js) and stitching.
import { align, faceFirst } from "./align.js";
import { stitch } from "./stitch.js";
import { I3 } from "./math.js";

let cvP = null;
function getCV(url) {
  if (!cvP) cvP = new Promise((res, rej) => {
    try { importScripts(url); } catch (e) { rej(new Error("Couldn't load the stitching engine. Connect to the internet once and try again.")); return; }
    const cv = self.cv;
    if (cv && cv.Mat) res(cv);
    else if (cv) cv.onRuntimeInitialized = () => res(cv);
    else rej(new Error("The stitching engine didn't start."));
  });
  return cvP;
}

self.onmessage = async (e) => {
  const { id, task } = e.data;
  const progress = (p, msg) => self.postMessage({ id, progress: p, message: msg });
  try {
    if (task.type !== "room") throw new Error("Unknown task");
    const imgs = task.images.map((m) => ({
      w: m.w, h: m.h, data: new Uint8ClampedArray(m.data),
      gw: m.gw, gh: m.gh, gray: new Uint8Array(m.gray),
    }));
    const n = imgs.length;
    let R, f = task.f, notes = [], linked = n;
    if (n === 1) {
      R = [task.priors && task.priors[0] ? task.priors[0] : I3()];
    } else {
      const cv = await getCV(task.cvUrl);
      const k = imgs[0].gw / imgs[0].w;   // grey copies are smaller
      const res = align(cv, imgs.map((m) => ({ w: m.gw, h: m.gh, gray: m.gray })), {
        f0: task.f * k, priors: task.priors, focalRange: task.focalRange,
        progress: (p, msg) => progress(p * 0.55, msg),
      });
      R = res.R; f = res.f / k; notes = res.notes;
      linked = res.connected.filter(Boolean).length;
    }
    R = faceFirst(R);
    const out = stitch(imgs.map((m, i) => ({ w: m.w, h: m.h, data: m.data, R: R[i], f })), {
      width: task.width, progress: (p, msg) => progress(0.55 + p * 0.45, msg),
    });
    const hfov = 2 * Math.atan(imgs[0].w / 2 / f) * 180 / Math.PI;
    self.postMessage({ id, done: true, result: { width: out.width, height: out.height, rgba: out.rgba.buffer, coverage: out.coverage, hfov, notes, linked } }, [out.rgba.buffer]);
  } catch (err) {
    self.postMessage({ id, error: err && err.message ? err.message : String(err) });
  }
};
