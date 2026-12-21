/* Easy Tour guided capture: runs on the phone.
 *
 * Two tracking sources:
 *  - Motion sensors (every phone): DeviceOrientation gives the phone's
 *    rotation, so the page can show where each planned shot is and fire
 *    when the camera points at it.
 *  - WebXR AR (Chrome on ARCore phones): also gives the lens position, so the
 *    page can hold the lens on one pivot point (the playbook's pivot lock),
 *    and reads room depth to warn about objects that are too close.
 *
 * Rotations are sent to the server as camera-to-world matrices in the
 * stitcher's frame: x right, y down, z forward.
 */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const token = location.pathname.split("/").filter(Boolean).pop();
  const D2R = Math.PI / 180;
  const AIM_TOL = 1.5;          // degrees
  const STILL_MS = 350;
  const STILL_SPEED = 3;        // degrees per second
  const PIVOT_TOL = 0.02;       // metres: what handheld AR tracking can hold
  const NEAR_LIMIT = 1.0;       // metres: closer objects show parallax

  const api = async (path, opts = {}) => {
    const r = await fetch(`/api/capture/${token}${path}`, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Upload failed");
    return j;
  };

  // ------------------------------------------------------------ maths --
  const mul = (A, B) => A.map((r, i) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
  const T = (A) => [0, 1, 2].map((i) => [A[0][i], A[1][i], A[2][i]]);
  const mv = (A, v) => [0, 1, 2].map((i) => A[i][0] * v[0] + A[i][1] * v[1] + A[i][2] * v[2]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const angle = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) / D2R;
  const rotY = (t) => [[Math.cos(t), 0, Math.sin(t)], [0, 1, 0], [-Math.sin(t), 0, Math.cos(t)]];
  // world direction for a planned shot (y down)
  const dirOf = (yaw, pitch) => [Math.cos(pitch * D2R) * Math.sin(yaw * D2R), -Math.sin(pitch * D2R), Math.cos(pitch * D2R) * Math.cos(yaw * D2R)];

  // W3C DeviceOrientation: device-to-earth R = Rz(alpha) Rx(beta) Ry(gamma),
  // earth = East, North, Up; device = right, top of screen, out of screen.
  function deviceToEarth(a, b, g) {
    a *= D2R; b *= D2R; g *= D2R;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
    const Rz = [[ca, -sa, 0], [sa, ca, 0], [0, 0, 1]];
    const Rx = [[1, 0, 0], [0, cb, -sb], [0, sb, cb]];
    const Ry = [[cg, 0, sg], [0, 1, 0], [-sg, 0, cg]];
    return mul(mul(Rz, Rx), Ry);
  }
  const CAM_IN_DEVICE = [[1, 0, 0], [0, -1, 0], [0, 0, -1]];  // rear camera, portrait
  const ENU_TO_STITCH = [[1, 0, 0], [0, 0, -1], [0, 1, 0]];   // x=E, y=-Up, z=N
  const XR_TO_STITCH = [[1, 0, 0], [0, -1, 0], [0, 0, -1]];

  // ------------------------------------------------------------- state --
  const S = {
    plan: null, lens: "ultrawide", hfov: 56.8, vfov: 71.6, R: null, yaw0: null,
    lastFwd: null, lastT: 0, stillSince: 0, speed: 99, shots: new Map(), busy: false,
    xr: null, pos: null, pivot: null, depth: null, queue: [], uploaded: 0, sharp: [],
    prevThumb: null, motion: 0, mode: "sensors", model: deviceModel(),
  };

  function deviceModel() {
    const ua = navigator.userAgent;
    const m = ua.match(/Android [\d.]+; ([^;)]+)/) || ua.match(/(iPhone|iPad)/);
    return m ? m[1].trim() : "unknown";
  }

  // ------------------------------------------------------------- start --
  init();
  async function init() {
    try {
      const info = await api("/info");
      $("tourName").textContent = info.tour;
      if (info.room) $("roomName").value = info.room;
    } catch (e) {
      $("startNote").textContent = "This capture link has expired. Open a new one from Easy Tour on the computer.";
      $("begin").disabled = true;
      return;
    }
    if (navigator.xr && navigator.xr.isSessionSupported) {
      navigator.xr.isSessionSupported("immersive-ar").then((ok) => { $("arRow").hidden = !ok; }).catch(() => {});
    }
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
      if (devs.length > 1 && devs.some((d) => d.label)) {
        $("camSelect").replaceChildren(...devs.map((d) => Object.assign(document.createElement("option"), { value: d.deviceId, textContent: d.label || "Camera" })));
        $("camRow").hidden = false;
      }
    } catch {}
  }

  $("begin").addEventListener("click", async () => {
    $("begin").disabled = true;
    S.lens = document.querySelector("input[name=lens]:checked").value;
    try {
      const p = await api(`/plan?lens=${S.lens}&model=${encodeURIComponent(S.model)}`);
      S.plan = p.plan; S.hfov = p.plan.h_fov; S.vfov = p.plan.v_fov;
      if (!$("arRow").hidden && $("useAR").checked && await startXR()) S.mode = "ar";
      else { await startSensors(); await startCamera(); S.mode = "sensors"; }
      $("start").hidden = true; $("shoot").hidden = false;
      resize(); loop();
    } catch (e) {
      $("startNote").textContent = e.message || String(e);
      $("begin").disabled = false;
    }
  });

  async function startSensors() {
    if (typeof DeviceOrientationEvent !== "undefined" && DeviceOrientationEvent.requestPermission) {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== "granted") throw new Error("Easy Tour needs motion access to guide the photos. Allow it and try again.");
    }
    let got = false;
    window.addEventListener("deviceorientation", (e) => {
      if (e.alpha === null) return;
      got = true;
      const R = mul(mul(ENU_TO_STITCH, deviceToEarth(e.alpha, e.beta, e.gamma)), CAM_IN_DEVICE);
      setRotation(R);
    });
    await new Promise((r) => setTimeout(r, 600));
    if (!got) throw new Error("This phone's browser isn't sharing motion sensors. Use Chrome or Safari, over the https link.");
  }

  async function startCamera() {
    const id = $("camSelect").value;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: id ? { deviceId: { exact: id }, width: { ideal: 4032 }, height: { ideal: 3024 } }
                : { facingMode: { ideal: "environment" }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
    const v = $("video");
    v.srcObject = stream;
    await v.play();
    const track = stream.getVideoTracks()[0];
    // Lock focus, exposure and white balance where the browser allows it, so
    // every frame of the room is shot the same way.
    try {
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      const adv = {};
      if (caps.focusMode && caps.focusMode.includes("manual")) adv.focusMode = "manual";
      if (caps.exposureMode && caps.exposureMode.includes("manual")) adv.exposureMode = "manual";
      if (caps.whiteBalanceMode && caps.whiteBalanceMode.includes("manual")) adv.whiteBalanceMode = "manual";
      setTimeout(() => track.applyConstraints({ advanced: [adv] }).catch(() => {}), 1500);
    } catch {}
  }

  // ---------------------------------------------------------------- AR --
  let gl, binding, refSpace, fb;
  async function startXR() {
    try {
      const session = await navigator.xr.requestSession("immersive-ar", {
        requiredFeatures: ["local", "camera-access"],
        optionalFeatures: ["dom-overlay", "depth-sensing"],
        domOverlay: { root: $("shoot") },
        depthSensing: { usagePreference: ["cpu-optimized"], dataFormatPreference: ["luminance-alpha", "float32"] },
      });
      const c = document.createElement("canvas");
      gl = c.getContext("webgl2", { xrCompatible: true }) || c.getContext("webgl", { xrCompatible: true });
      await session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
      refSpace = await session.requestReferenceSpace("local");
      binding = new XRWebGLBinding(session, gl);
      fb = gl.createFramebuffer();
      S.xr = session;
      $("pivot").hidden = false;
      $("video").hidden = true;
      session.addEventListener("end", () => { S.xr = null; });
      session.requestAnimationFrame(xrFrame);
      return true;
    } catch (e) {
      $("startNote").textContent = "AR isn't available here, so the motion sensors will guide you instead.";
      return false;
    }
  }

  function xrFrame(t, frame) {
    const session = frame.session;
    session.requestAnimationFrame(xrFrame);
    const pose = frame.getViewerPose(refSpace);
    gl.bindFramebuffer(gl.FRAMEBUFFER, session.renderState.baseLayer.framebuffer);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    if (!pose) { status("Move the phone slowly so AR can find the room"); return; }
    const view = pose.views[0];
    const m = view.transform.matrix;  // column-major camera-to-world (XR: y up, -z forward)
    const Rxr = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
    setRotation(mul(mul(XR_TO_STITCH, Rxr), XR_TO_STITCH));
    S.pos = [m[12], m[13], m[14]];
    S.xrView = view;
    if (frame.getDepthInformation) {
      try {
        const d = frame.getDepthInformation(view);
        S.depth = d ? d.getDepthInMeters(0.5, 0.5) : null;
      } catch { S.depth = null; }
    }
    if (S.pendingXRCapture && view.camera) {
      const resolve = S.pendingXRCapture; S.pendingXRCapture = null;
      resolve(readCameraImage(view));
    }
  }

  function readCameraImage(view) {
    const cam = view.camera;
    const tex = binding.getCameraImage(cam);
    const w = cam.width, h = cam.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);  // flip
    ctx.putImageData(img, 0, 0);
    return c;
  }

  // ------------------------------------------------------- orientation --
  function setRotation(R) {
    const now = performance.now();
    const fwd = [R[0][2], R[1][2], R[2][2]];
    if (S.lastFwd) {
      const dt = (now - S.lastT) / 1000;
      if (dt > 0) S.speed = S.speed * 0.6 + 0.4 * angle(fwd, S.lastFwd) / dt;
    }
    S.lastFwd = fwd; S.lastT = now;
    if (S.speed > STILL_SPEED) S.stillSince = now;
    if (S.yaw0 === null) S.yaw0 = Math.atan2(fwd[0], fwd[2]);  // first target straight ahead
    S.R = R;
  }

  const targetDir = (s) => mv(rotY(S.yaw0), dirOf(s.yaw, s.pitch));

  // ------------------------------------------------------------- loop --
  const overlay = $("overlay"), octx = overlay.getContext("2d");
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    overlay.width = innerWidth * dpr; overlay.height = innerHeight * dpr;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  addEventListener("resize", resize);

  function project(d) {
    // world dir -> screen, using the current rotation and lens FOV
    const c = mv(T(S.R), d);
    if (c[2] <= 0.05) return null;
    const w = innerWidth, h = innerHeight;
    const fy = (h / 2) / Math.tan(S.vfov * D2R / 2);
    return [w / 2 + fy * c[0] / c[2], h / 2 + fy * c[1] / c[2]];
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!S.R || !S.plan) return;
    const w = innerWidth, h = innerHeight;
    octx.clearRect(0, 0, w, h);
    const fwd = [S.R[0][2], S.R[1][2], S.R[2][2]];
    let best = null;
    for (const s of S.plan.shots) {
      const d = targetDir(s);
      const a = angle(fwd, d);
      const done = S.shots.has(s.index);
      if (!done && (!best || a < best.a)) best = { s, a, d };
      const p = project(d);
      if (!p) continue;
      octx.beginPath();
      octx.arc(p[0], p[1], done ? 7 : 13, 0, Math.PI * 2);
      octx.fillStyle = done ? "rgba(79,209,181,.55)" : "rgba(255,255,255,.9)";
      octx.fill();
    }
    // reticle
    const ok = best && best.a < AIM_TOL;
    octx.beginPath(); octx.arc(w / 2, h / 2, 26, 0, Math.PI * 2);
    octx.lineWidth = 4; octx.strokeStyle = ok ? "#4fd1b5" : "rgba(255,255,255,.85)"; octx.stroke();
    // arrow towards an off-screen target
    if (best && !project(best.d)) arrowTo(best.d);
    else if (best && best.a > 8) arrowTo(best.d);
    $("count").textContent = `${S.shots.size} / ${S.plan.shots.length}`;

    // pivot lock (AR)
    let pivotOk = true;
    if (S.mode === "ar" && S.pos) {
      if (!S.pivot && S.shots.size === 0) S.pivot = null;
      const dist = S.pivot ? Math.hypot(S.pos[0] - S.pivot[0], S.pos[1] - S.pivot[1], S.pos[2] - S.pivot[2]) : 0;
      pivotOk = dist < PIVOT_TOL;
      const b = $("bubble");
      b.style.transform = `scale(${Math.min(3, 1 + dist / PIVOT_TOL)})`;
      b.classList.toggle("far", !pivotOk);
      $("pivotText").textContent = S.pivot ? (pivotOk ? "On the pivot" : `Move the phone back ${Math.round(dist * 100)} cm`) : "Pivot set at first photo";
    }
    // close objects
    const near = S.depth && S.depth > 0 && S.depth < NEAR_LIMIT;
    $("warn").hidden = !near;
    if (near) $("warn").textContent = `Something is ${Math.round(S.depth * 100)} cm away. Step back for a clean seam.`;

    if (!best) { status("All done. Tap Finish."); return; }
    const still = performance.now() - S.stillSince > STILL_MS;
    if (!ok) status(best.a < 10 ? "Almost there" : "Point the circle at the next dot");
    else if (!pivotOk) status("Bring the phone back over the pivot");
    else if (!still) status("Hold still");
    else if (S.motion > 12) status("Something is moving in the shot");
    else if (!S.busy) shoot(best.s);
    sampleMotion();
  }

  function arrowTo(d) {
    const c = mv(T(S.R), d);
    const ang = Math.atan2(c[1], c[0]);
    const w = innerWidth, h = innerHeight, r = Math.min(w, h) * 0.32;
    const x = w / 2 + Math.cos(ang) * r, y = h / 2 + Math.sin(ang) * r;
    octx.save(); octx.translate(x, y); octx.rotate(ang);
    octx.beginPath(); octx.moveTo(18, 0); octx.lineTo(-10, -12); octx.lineTo(-10, 12); octx.closePath();
    octx.fillStyle = "rgba(255,255,255,.95)"; octx.fill(); octx.restore();
  }

  const status = (t) => { $("status").textContent = t; };

  // Frame-difference check on a tiny thumbnail: nobody walking through.
  const thumb = document.createElement("canvas"); thumb.width = 48; thumb.height = 64;
  const tctx = thumb.getContext("2d", { willReadFrequently: true });
  let lastSample = 0;
  function sampleMotion() {
    const now = performance.now();
    if (now - lastSample < 120 || S.mode === "ar") return;
    lastSample = now;
    const v = $("video");
    if (!v.videoWidth) return;
    tctx.drawImage(v, 0, 0, 48, 64);
    const d = tctx.getImageData(0, 0, 48, 64).data;
    if (S.prevThumb && S.speed < STILL_SPEED) {
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += Math.abs(d[i + 1] - S.prevThumb[i + 1]);
      S.motion = s / (48 * 64);
    } else S.motion = 0;
    S.prevThumb = d.slice();
  }

  // ------------------------------------------------------------ capture --
  async function grabFrame() {
    if (S.mode === "ar") return await new Promise((res) => { S.pendingXRCapture = res; });
    const v = $("video");
    const vw = v.videoWidth, vh = v.videoHeight;
    const portrait = innerHeight >= innerWidth;
    const c = document.createElement("canvas");
    if (portrait && vw > vh) {  // camera delivered landscape: turn upright
      c.width = vh; c.height = vw;
      const x = c.getContext("2d");
      x.translate(vh, 0); x.rotate(Math.PI / 2); x.drawImage(v, 0, 0);
    } else {
      c.width = vw; c.height = vh;
      c.getContext("2d").drawImage(v, 0, 0);
    }
    return c;
  }

  function sharpness(canvas) {
    // variance of the Laplacian on a small grey copy
    const w = 320, h = Math.round(320 * canvas.height / canvas.width);
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const x = c.getContext("2d"); x.drawImage(canvas, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    const g = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    let s = 0, s2 = 0, n = 0;
    for (let y = 1; y < h - 1; y++) for (let x2 = 1; x2 < w - 1; x2++) {
      const i = y * w + x2;
      const l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
      s += l; s2 += l * l; n++;
    }
    return s2 / n - (s / n) ** 2;
  }

  async function shoot(target) {
    S.busy = true;
    const R = S.R.map((r) => r.slice());
    const pos = S.pos ? S.pos.slice() : null;
    try {
      const canvas = await grabFrame();
      const sh = sharpness(canvas);
      const med = S.sharp.length ? S.sharp.slice().sort((a, b) => a - b)[S.sharp.length >> 1] : sh;
      if (S.sharp.length >= 2 && sh < med * 0.45) {
        status("That one was blurry. Hold still…");
        S.stillSince = performance.now();
        return;
      }
      S.sharp.push(sh);
      if (S.mode === "ar" && !S.pivot) S.pivot = pos;
      if (navigator.vibrate) navigator.vibrate(30);
      flash();
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.93));
      S.shots.set(target.index, { R, blob, pos });
      enqueue(target, R, blob, pos, canvas.width, canvas.height);
    } finally {
      setTimeout(() => { S.busy = false; }, 250);
    }
  }

  function flash() {
    const f = document.createElement("div");
    f.style.cssText = "position:absolute;inset:0;background:#fff;opacity:.6;transition:opacity .25s;pointer-events:none";
    $("shoot").appendChild(f);
    requestAnimationFrame(() => { f.style.opacity = 0; setTimeout(() => f.remove(), 300); });
  }

  // Uploads run in the background, one at a time, retrying on weak Wi-Fi.
  function enqueue(target, R, blob, pos, w, h) {
    S.queue.push({ target, R, blob, pos, w, h, tries: 0 });
    pump();
  }
  let pumping = false;
  async function pump() {
    if (pumping) return;
    pumping = true;
    while (S.queue.length) {
      const job = S.queue[0];
      const fd = new FormData();
      fd.append("photo", job.blob, `shot_${String(job.target.index).padStart(3, "0")}.jpg`);
      fd.append("index", job.target.index);
      fd.append("rotation", JSON.stringify(job.R));
      fd.append("target", JSON.stringify({ yaw: job.target.yaw, pitch: job.target.pitch }));
      fd.append("position", JSON.stringify(job.pos));
      fd.append("pivot", JSON.stringify(S.pivot));
      fd.append("mode", S.mode);
      try {
        await api("/shot", { method: "POST", body: fd });
        S.queue.shift(); S.uploaded++;
      } catch (e) {
        job.tries++;
        await new Promise((r) => setTimeout(r, Math.min(8000, 800 * 2 ** job.tries)));
      }
      updateUpload();
    }
    pumping = false;
  }
  function updateUpload() {
    const total = S.shots.size || 1;
    $("upBar").style.width = `${Math.round(100 * (total - S.queue.length) / total)}%`;
  }

  $("manual").addEventListener("click", () => {
    if (!S.R || S.busy) return;
    const fwd = [S.R[0][2], S.R[1][2], S.R[2][2]];
    let best = null;
    for (const s of S.plan.shots) if (!S.shots.has(s.index)) {
      const a = angle(fwd, targetDir(s));
      if (!best || a < best.a) best = { s, a };
    }
    if (best && best.a < 12) shoot(best.s);
    else status("Point closer to a dot first");
  });

  $("undo").addEventListener("click", async () => {
    const keys = [...S.shots.keys()];
    if (!keys.length) return;
    const last = keys[keys.length - 1];
    S.shots.delete(last);
    S.queue = S.queue.filter((j) => j.target.index !== last);
    await api(`/shot/${last}`, { method: "DELETE" }).catch(() => {});
    status("Retake that one");
  });

  // ------------------------------------------------------------- finish --
  $("finish").addEventListener("click", async () => {
    if (S.shots.size < 2) { status("Take at least 2 photos first"); return; }
    $("shoot").hidden = true; $("done").hidden = false; $("decide").hidden = true;
    $("previewImg").hidden = true; $("holes").textContent = "";
    $("doneTitle").textContent = "Uploading…";
    $("doneText").textContent = "";
    while (S.queue.length) await new Promise((r) => setTimeout(r, 300));
    $("doneTitle").textContent = "Checking for gaps…";
    $("doneText").textContent = "A quick low-resolution stitch shows anything you missed before you leave the room.";
    try {
      const p = await api("/preview", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lens: S.lens, hfov: S.hfov }) });
      $("previewImg").src = p.preview; $("previewImg").hidden = false;
      $("holes").textContent = p.coverage > 0.97 ? "No gaps. Nice work." :
        `${Math.round((1 - p.coverage) * 100)}% of the sphere has no photo yet (shown dark). Add more shots, or save it as it is.`;
      $("doneTitle").textContent = "Quick check";
      $("doneText").textContent = "";
    } catch (e) { $("holes").textContent = e.message; }
    $("decide").hidden = false;
  });
  $("backShoot").addEventListener("click", () => { $("done").hidden = true; $("shoot").hidden = false; });
  $("saveRoom").addEventListener("click", async () => {
    $("decide").hidden = true;
    if (S.xr) S.xr.end().catch(() => {});
    const v = $("video"); if (v.srcObject) v.srcObject.getTracks().forEach((t) => t.stop());
    const save = await api("/finish", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: $("roomName").value, lens: S.lens, hfov: S.hfov, model: S.model, mode: S.mode }) }).catch((e) => ({ error: e.message }));
    $("doneTitle").textContent = save.error ? "Couldn't save" : "Room saved";
    $("doneText").textContent = save.error || "Easy Tour on your computer is now making the full-quality panorama.";
    $("another").hidden = false;
  });
  $("another").addEventListener("click", () => location.reload());
})();
