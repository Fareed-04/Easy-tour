// Guided capture: the camera fills the screen, dots show where to point next,
// and a photo is taken by itself when the phone is on a dot and steady.
// Each photo is saved with the phone's rotation, which places it in the 360.
import { deviceToCamera, mul, T, apply, ypr, yawPitchOf } from "./geom.js";
import { el, toast } from "./ui.js";

const LENSES = {
  wide: { label: "1×", hfovLong: 67 },
  ultra: { label: "0.5×", hfovLong: 104 },
};

// Shots for a lens: a ring at eye level, a ring up, a ring down, one straight up.
export function shotPlan(hfovLongDeg, aspect = 4 / 3) {
  const fl = 1 / Math.tan(hfovLongDeg * Math.PI / 360);           // focal / (long/2)
  const hShort = 2 * Math.atan(1 / aspect / fl) * 180 / Math.PI;   // across (portrait width)
  const overlap = 0.33, step = hShort * (1 - overlap);
  const plan = [];
  const ring = (pitch, offset) => {
    const n = Math.max(3, Math.ceil(360 * Math.cos(pitch * Math.PI / 180) / step));
    for (let k = 0; k < n; k++) plan.push({ yaw: (offset + k * 360 / n) % 360, pitch });
  };
  ring(0, 0);
  const up = Math.min(60, Math.max(40, hfovLongDeg * 0.72));
  ring(up, 360 / 14);
  ring(-up, 360 / 14);
  plan.push({ yaw: 0, pitch: 90 });
  return plan;
}

// mean absolute Laplacian of a small grey copy: higher = sharper
function frameSharpness(src) {
  const w = 320, h = Math.round(320 * src.height / src.width);
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, y = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) y[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
  let s = 0, n = 0;
  for (let r = 1; r < h - 1; r++) for (let q = 1; q < w - 1; q++) {
    const i = r * w + q; s += Math.abs(4 * y[i] - y[i - 1] - y[i + 1] - y[i - w] - y[i + w]); n++;
  }
  return s / n;
}

export async function openCapture(root, { onDone, onCancel, onShot = () => {} }) {
  root.replaceChildren();
  const video = el("video", { class: "cap-video", playsinline: "", muted: "", autoplay: "" });
  video.muted = true; video.playsInline = true;
  const overlay = el("canvas", { class: "cap-overlay" });
  const top = el("div", { class: "cap-top" });
  const count = el("div", { class: "cap-count" }, "");
  const hint = el("div", { class: "cap-hint" }, "Getting the camera ready…");
  const closeBtn = el("button", { class: "cap-close", "aria-label": "Close" }, "×");
  const lensBtn = el("button", { class: "cap-lens", hidden: "" }, "");
  const shutter = el("button", { class: "cap-shutter", "aria-label": "Take photo" });
  const doneBtn = el("button", { class: "cap-done", disabled: "" }, "Done");
  top.append(closeBtn, count, lensBtn);
  const bottom = el("div", { class: "cap-bottom" }, el("span"), shutter, doneBtn);
  const flash = el("div", { class: "cap-flash" });
  const wrap = el("div", { class: "capture" }, video, overlay, flash, top, hint, bottom);
  root.append(wrap);

  let stream = null, raf = 0, stopped = false;
  let lens = "wide", lensIds = {};
  let R = null, lastR = null, steadySince = 0, lastTs = 0, sensors = false;
  let yaw0 = null, plan = [], taken = [], shots = [];
  const ctx = overlay.getContext("2d");

  // keep the screen on while capturing; the browser drops the lock when the
  // page is hidden, so take it again on return
  let wake = null;
  const lockScreen = async () => { try { if (!stopped && navigator.wakeLock && document.visibilityState === "visible") wake = await navigator.wakeLock.request("screen"); } catch { /* not allowed: fine */ } };
  const onVis = () => { if (document.visibilityState === "visible") lockScreen(); };
  document.addEventListener("visibilitychange", onVis);
  lockScreen();
  const stop = () => {
    stopped = true;
    document.removeEventListener("visibilitychange", onVis);
    if (wake) wake.release().catch(() => {});
    cancelAnimationFrame(raf);
    window.removeEventListener("deviceorientation", onOrient);
    if (stream) stream.getTracks().forEach((t) => t.stop());
  };
  closeBtn.addEventListener("click", () => { stop(); onCancel(); });
  doneBtn.addEventListener("click", () => { stop(); onDone(shots, { sensors, lens, hfovLong: LENSES[lens].hfovLong }); });

  function onOrient(e) {
    if (e.alpha == null) return;
    sensors = true;
    // only portrait is supported for capture
    const ang = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
    if (ang % 180 !== 0) { R = null; return; }
    R = deviceToCamera(e.alpha, e.beta, e.gamma);
  }

  // iPhone only shows the motion prompt from a direct tap, so capture starts
  // with one. Without motion access there are no dots and no level, so it
  // matters more than anything else on this screen.
  const needsAsk = typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function";
  let motion = "granted";
  if (needsAsk) {
    motion = await new Promise((resolve) => {
      const go = el("button", { class: "btn big" }, "Start");
      const card = el("div", { class: "cap-start" },
        el("h2", {}, "Stand in the middle of the room"),
        el("p", {}, "Hold the phone upright at chest height. Turn on the spot, keeping the phone over the same point, and follow the dots."),
        go,
        el("small", {}, "Easy Tour will ask to use motion and the camera. Allow both: motion is what keeps the room level."));
      wrap.append(card);
      go.addEventListener("click", () => {
        // must be the first thing in the tap handler, before any await
        DeviceOrientationEvent.requestPermission().then((r) => { card.remove(); resolve(r); }, () => { card.remove(); resolve("error"); });
      });
    });
    if (motion !== "granted") {
      toast("Motion access was turned off, so there won't be dots. To fix it: close this tab, open the site again and tap Allow.");
    }
  }
  window.addEventListener("deviceorientation", onOrient);

  async function startCamera() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    const constraints = { audio: false, video: { width: { ideal: 4032 }, height: { ideal: 3024 }, aspectRatio: { ideal: 4 / 3 } } };
    if (lensIds[lens]) constraints.video.deviceId = { exact: lensIds[lens] };
    else constraints.video.facingMode = { ideal: "environment" };
    stream = await navigator.mediaDevices.getUserMedia(constraints);
    video.srcObject = stream;
    await video.play().catch(() => {});
    await new Promise((r) => (video.videoWidth ? r() : video.addEventListener("loadedmetadata", r, { once: true })));
  }
  try {
    await startCamera();
    // find the ultra-wide (0.5x) camera when the phone has one: fewer photos
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    const ultra = devs.find((d) => /ultra ?wide|0[.,]5|ultrawide/i.test(d.label));
    const wide = devs.find((d) => /back|rear|environment/i.test(d.label) && !/ultra|tele|dual|triple/i.test(d.label));
    if (ultra) {
      lensIds = { ultra: ultra.deviceId, wide: wide && wide.deviceId };
      lens = "ultra";
      await startCamera();
      lensBtn.hidden = false;
    }
  } catch (err) {
    hint.textContent = "The camera didn't open. Allow camera access for this site in your browser settings, then try again.";
    return;
  }
  const updateLensBtn = () => { lensBtn.textContent = LENSES[lens].label; };
  updateLensBtn();
  lensBtn.addEventListener("click", async () => {
    if (shots.length) { toast("Finish this room with the same lens."); return; }
    lens = lens === "ultra" ? "wide" : "ultra"; updateLensBtn();
    await startCamera(); buildPlan();
  });

  function buildPlan() {
    const vw = video.videoWidth, vh = video.videoHeight;
    plan = shotPlan(LENSES[lens].hfovLong, Math.max(vw, vh) / Math.min(vw, vh));
    taken = plan.map(() => false);
    wrap.dataset.plan = JSON.stringify(plan.map((p) => [Math.round(p.yaw * 10) / 10, p.pitch]));
    updateCount();
  }
  buildPlan();

  function updateCount() {
    const n = taken.filter(Boolean).length;
    count.textContent = sensors || n ? `${n} of ${plan.length}` : `${shots.length} photos`;
    doneBtn.disabled = shots.length < 2;
    doneBtn.textContent = n >= plan.length ? "Make the room" : "Done";
  }

  setTimeout(() => {
    if (!sensors && !stopped) {
      hint.textContent = motion === "granted"
        ? "No motion sensors here. Turn on the spot and tap the button for each photo, overlapping each by a third."
        : "No motion access, so no dots. Turn on the spot and tap the button for each photo, overlapping each by a third.";
      count.textContent = `${shots.length} photos`;
    }
  }, 1500);

  function focalOnScreen(W, H) {
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.max(W / vw, H / vh); // the video is shown with object-fit: cover
    const f = Math.max(vw, vh) / 2 / Math.tan(LENSES[lens].hfovLong * Math.PI / 360);
    return f * s;
  }

  async function take(targetIdx) {
    if (targetIdx >= 0) taken[targetIdx] = true;
    const prior = R ? R.slice() : null;
    const vw = video.videoWidth, vh = video.videoHeight;
    // Burst of three frames ~80 ms apart; keep the sharpest. Comparing frames
    // of the same view works for blank walls too, so it never nags.
    let c = null, best = -1;
    for (let k = 0; k < 3; k++) {
      if (k) await new Promise((r) => setTimeout(r, 80));
      const f = document.createElement("canvas"); f.width = vw; f.height = vh;
      f.getContext("2d").drawImage(video, 0, 0, vw, vh);
      const sh = frameSharpness(f);
      if (sh > best) { best = sh; c = f; }
    }
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92));
    const shot = { blob, prior };
    shots.push(shot);
    onShot(shot, { sensors, lens, hfovLong: LENSES[lens].hfovLong });
    flash.classList.remove("on"); void flash.offsetWidth; flash.classList.add("on");
    if (navigator.vibrate) navigator.vibrate(30);
    updateCount();
    if (taken.length && taken.every(Boolean)) hint.textContent = "All done. Tap “Make the room”.";
  }

  shutter.addEventListener("click", () => {
    if (!sensors) { take(-1); return; }
    const t = nearest();
    take(t && t.ang < 12 ? t.i : -1);
  });

  function targetDir(p) {
    const Rt = ypr(yaw0 + p.yaw, p.pitch, 0);
    return [Rt[2], Rt[5], Rt[8]];
  }
  function nearest() {
    if (!R || yaw0 === null) return null;
    const z = [R[2], R[5], R[8]];
    let best = null;
    plan.forEach((p, i) => {
      if (taken[i]) return;
      const d = targetDir(p), ang = Math.acos(Math.max(-1, Math.min(1, z[0] * d[0] + z[1] * d[1] + z[2] * d[2]))) * 180 / Math.PI;
      if (!best || ang < best.ang) best = { i, ang };
    });
    return best;
  }

  function frame(ts) {
    if (stopped) return;
    raf = requestAnimationFrame(frame);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = wrap.clientWidth, H = wrap.clientHeight;
    if (overlay.width !== W * dpr) { overlay.width = W * dpr; overlay.height = H * dpr; }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.scale(dpr, dpr);
    const cx = W / 2, cy = H / 2;
    if (!sensors) return;
    if (!R) { hint.textContent = "Hold the phone upright."; return; }
    if (yaw0 === null) { yaw0 = yawPitchOf(R)[0]; hint.textContent = "Stand on one spot. Turn the phone around itself, not around you."; }
    const fs = focalOnScreen(W, H);
    const Rt = T(R);
    // dots for shots still to take
    let near = null;
    plan.forEach((p, i) => {
      if (taken[i]) return;
      const c = apply(Rt, targetDir(p));
      if (c[2] <= 0.1) return;
      const x = cx + c[0] / c[2] * fs, y = cy + c[1] / c[2] * fs;
      if (x < -60 || y < -60 || x > W + 60 || y > H + 60) return;
      ctx.beginPath(); ctx.arc(x, y, 16, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255,255,255,.92)"; ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(29,107,95,.95)"; ctx.stroke();
    });
    // centre ring, fills as you hold steady on a dot
    const t = nearest();
    const ang = t ? t.ang : 99;
    const dt = lastTs ? ts - lastTs : 16; lastTs = ts;
    const moved = lastR ? Math.acos(Math.max(-1, Math.min(1, (R[2] * lastR[2] + R[5] * lastR[5] + R[8] * lastR[8])))) * 180 / Math.PI : 0;
    lastR = R.slice();
    const speed = moved / Math.max(1, dt) * 1000;
    const roll = Math.asin(Math.max(-1, Math.min(1, R[3]))) * 180 / Math.PI; // camera x axis dipping
    const onDot = ang < 3 && speed < 6 && Math.abs(roll) < 6;
    if (onDot) { if (!steadySince) steadySince = ts; } else steadySince = 0;
    const hold = steadySince ? Math.min(1, (ts - steadySince) / 450) : 0;
    ctx.beginPath(); ctx.arc(cx, cy, 26, 0, Math.PI * 2);
    ctx.lineWidth = 3; ctx.strokeStyle = ang < 3 ? "#ffffff" : "rgba(255,255,255,.6)"; ctx.stroke();
    if (hold > 0) {
      ctx.beginPath(); ctx.arc(cx, cy, 26, -Math.PI / 2, -Math.PI / 2 + hold * Math.PI * 2);
      ctx.lineWidth = 5; ctx.strokeStyle = "#2fb39b"; ctx.stroke();
    }
    if (Math.abs(roll) >= 6) hint.textContent = "Keep the phone straight, not tilted sideways.";
    else if (t && ang >= 3) hint.textContent = "Move the circle onto the next dot.";
    else if (t) hint.textContent = "Hold still…";
    if (hold >= 1 && t) { steadySince = 0; take(t.i); }
  }
  raf = requestAnimationFrame(frame);
  return stop;
}
