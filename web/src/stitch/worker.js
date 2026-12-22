// Runs the stitching off the main thread so the screen stays smooth.
import { stitchRoom } from "./pipeline.js";
import { mul, T } from "../geom.js";

// OpenCV.js's module object has its own then(), so it must never pass
// through a promise (a dynamic import() resolves with it and waits on itself
// forever). It is imported statically; this worker only starts to stitch.
import cvModule from "@techstark/opencv-js";

let cvReady = null, cvWait = null;
function loadCV() {
  if (!cvWait) {
    cvWait = new Promise((resolve) => {
      const cv = cvModule;
      const done = () => { cvReady = cv; resolve(true); };
      if (cv.Mat) done(); else cv.onRuntimeInitialized = done;
    });
  }
  return cvWait;
}

async function decode(blob, maxSide) {
  const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
  const naturalLong = Math.max(bmp.width, bmp.height);
  const s = Math.min(1, maxSide / naturalLong);
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  const c = new OffscreenCanvas(w, h), ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const id = ctx.getImageData(0, 0, w, h);
  return { data: id.data, width: w, height: h, naturalLong };
}

async function encode(rgba, w, h, quality = 0.9) {
  const c = new OffscreenCanvas(w, h);
  c.getContext("2d").putImageData(new ImageData(rgba, w, h), 0, 0);
  const pano = await c.convertToBlob({ type: "image/jpeg", quality });
  const tw = 512, th = 256, t = new OffscreenCanvas(tw, th);
  const tctx = t.getContext("2d");
  tctx.imageSmoothingQuality = "high";
  tctx.drawImage(c, 0, 0, tw, th);
  const thumb = await t.convertToBlob({ type: "image/jpeg", quality: 0.8 });
  return { pano, thumb };
}

self.onmessage = async (e) => {
  const { id, photos, maxWidth } = e.data;
  const progress = (p, m) => self.postMessage({ id, type: "progress", p: Math.round(p), message: m });
  try {
    progress(1, "Getting ready");
    const needCV = photos.length > 1;
    if (needCV) await loadCV();
    const cv = needCV ? cvReady : null;
    const res = await stitchRoom(photos, { cv, decode, maxWidth, progress });
    const { pano, thumb } = await encode(res.rgba, res.width, res.height);
    self.postMessage({ id, type: "done", pano, thumb, info: {
      width: res.width, coverage: res.coverage, matched: res.matched, total: res.total, overlap: res.overlap, hfovLong: res.hfovLong, bestYaw: res.bestYaw,
      panoRot: photos[0].prior ? mul(res.rotations[0], T(photos[0].prior)) : null } });
  } catch (err) {
    self.postMessage({ id, type: "error", message: String(err && err.message || err) });
  }
};
