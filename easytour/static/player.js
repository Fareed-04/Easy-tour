/* Easy Tour player: shows a published tour.
 *
 * Built on Photo Sphere Viewer (MIT). Rooms load as cube tiles at several
 * sizes, so a room appears at once and sharpens as you look around; when the
 * tour is opened straight from the disk (file://) each room is one embedded
 * picture instead. The look comes from the tour's theme. */
(async function () {
  "use strict";
  const ET = window.ET;
  const BASE = window.ET_BASE || "";
  const D2R = Math.PI / 180;
  const app = document.getElementById("et-app");
  const boot = document.getElementById("et-boot");

  // ------------------------------------------------------------ data --
  let tour = window.EASYTOUR_TOUR;
  if (!tour) {
    try {
      const r = await fetch(BASE + "tour.json", { cache: "no-cache" });
      tour = await r.json();
    } catch (e) {
      boot.textContent = "This tour could not be loaded.";
      return;
    }
  }
  if (!tour.scenes || !tour.scenes.length) { boot.textContent = "This tour has no rooms yet."; return; }
  const embedded = !!tour.scenes[0].equirect;
  const url = (p) => (!p ? null : /^(data:|https?:|blob:)/.test(p) ? p : BASE + p);
  const byId = new Map(tour.scenes.map((s) => [s.id, s]));
  const T = tour.theme || {};
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  // ----------------------------------------------------------- theme --
  const col = T.colors || {};
  const hexA = (h, a) => { const n = parseInt((h || "#000000").slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; };
  const root = document.documentElement.style;
  root.setProperty("--et-accent", col.accent || "#1d6b5f");
  root.setProperty("--et-accent-text", col.accentText || "#ffffff");
  root.setProperty("--et-panel", hexA(col.panel || "#ffffff", col.panelOpacity ?? 0.9));
  root.setProperty("--et-panel-solid", col.panel || "#ffffff");
  root.setProperty("--et-text", col.text || "#1f2328");
  root.setProperty("--et-font", T.fontStack || 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif');
  root.setProperty("--et-radius", T.buttonShape === "square" ? "6px" : T.buttonShape === "pill" ? "999px" : "50%");
  root.setProperty("--et-logo", (T.logo && T.logo.size || 44) + "px");
  document.body.classList.add("et-bar-" + (T.bar || "glass"), "et-hs-" + (T.hotspot || "arrow"));
  document.title = tour.name;

  // ------------------------------------------------------------ chrome --
  const corner = (c) => { const d = el("div", "et-corner et-" + c); app.appendChild(d); return d; };
  const corners = {};
  for (const c of ["top-left", "top-right", "bottom-left", "bottom-right"]) corners[c] = corner(c);
  const stage = el("div", "et-stage"); app.prepend(stage);

  const loader = el("div", "et-loader");
  loader.append(el("div", "et-spin"), el("p", null, T.loading || "Loading virtual tour…"));
  app.appendChild(loader);
  boot.remove();

  const titleBox = el("div", "et-card et-title");
  const titleTour = el("p", "et-eyebrow", tour.name);
  const titleRoom = el("h1", null, "");
  titleBox.append(titleTour, titleRoom);
  if (!T.title || T.title.show !== false) corners[(T.title && T.title.corner) || "top-left"].appendChild(titleBox);

  const captionBox = el("div", "et-card et-caption");
  if (!T.caption || T.caption.show !== false) corners[(T.caption && T.caption.corner) || "bottom-left"].appendChild(captionBox);

  if (tour.logo && (!T.logo || T.logo.show !== false)) {
    const lg = el("img", "et-logo"); lg.src = url(tour.logo); lg.alt = "";
    corners[(T.logo && T.logo.corner) || "top-right"].appendChild(lg);
  }

  const badge = el("div", "et-badge"); badge.hidden = true;
  corners["top-left"].appendChild(badge);

  const toast = el("div", "et-toast"); app.appendChild(toast);
  let toastTimer = 0;
  const say = (msg) => { toast.textContent = msg; toast.classList.add("on"); clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove("on"), 2200); };

  // ----------------------------------------------------------- viewer --
  function panoFor(s) {
    if (embedded) return s.equirect;
    const t = s.tiles;
    const baseUrl = {};
    for (const f of ["left", "front", "right", "back", "top", "bottom"]) baseUrl[f] = url(t.path + t.base[f]);
    return {
      levels: t.levels.map((l) => ({ faceSize: l.faceSize, nbTiles: l.nbTiles })),
      baseUrl,
      tileUrl: (face, c, r, level) => url(`${t.path}${level}_${face}_${c}_${r}.jpg`),
    };
  }

  const hash = new URLSearchParams(location.hash.slice(1));
  let current = byId.get(hash.get("room")) ||
    tour.scenes.find((s) => s.name === hash.get("media-name")) || byId.get(tour.startScene) || tour.scenes[0];
  const v0 = current.initialView || { yaw: 0, pitch: 0, fov: 75 };
  const startYaw = hash.has("yaw") ? +hash.get("yaw") : v0.yaw;
  const startPitch = hash.has("pitch") ? +hash.get("pitch") : v0.pitch;

  const viewer = new ET.Viewer({
    container: stage,
    adapter: embedded ? ET.EquirectangularAdapter : ET.CubemapTilesAdapter,
    panorama: panoFor(current),
    navbar: false,
    loadingTxt: "",
    loadingImg: null,
    defaultYaw: startYaw * D2R,
    defaultPitch: startPitch * D2R,
    minFov: 30,
    maxFov: 100,
    defaultZoomLvl: fovToZoom(hash.has("fov") ? +hash.get("fov") : v0.fov || 75),
    mousewheelCtrlKey: false,
    touchmoveTwoFingers: false,
    plugins: [
      [ET.MarkersPlugin, {}],
      [ET.AutorotatePlugin, { autostartDelay: null, autostartOnIdle: false, autorotateSpeed: "1.2rpm", autorotatePitch: "0deg" }],
    ],
  });
  function fovToZoom(fov) { return Math.max(0, Math.min(100, (100 - fov) / (100 - 30) * 100)); }
  const markers = viewer.getPlugin(ET.MarkersPlugin);
  const rotate = viewer.getPlugin(ET.AutorotatePlugin);

  viewer.addEventListener("ready", () => { loader.classList.add("done"); show(current, false); }, { once: true });
  viewer.addEventListener("panorama-loaded", () => loader.classList.add("done"));

  // ---------------------------------------------------------- markers --
  function linkHtml(target, label) {
    const d = el("div", "et-link");
    d.appendChild(el("span", "et-link-ico"));
    const tip = el("span", "et-link-tip", label || target.name);
    d.appendChild(tip);
    return d;
  }
  function infoHtml(info) {
    const d = el("div", "et-info");
    d.appendChild(el("span", null, "i"));
    d.title = info.title || "";
    return d;
  }
  function setMarkers(s) {
    markers.clearMarkers();
    for (const h of s.links || []) {
      const target = byId.get(h.target);
      if (!target) continue;
      markers.addMarker({
        id: "l_" + h.id, element: linkHtml(target, h.label), anchor: "center center", size: { width: 58, height: 58 },
        position: { yaw: h.yaw * D2R, pitch: h.pitch * D2R }, data: { kind: "link", target: h.target },
      });
    }
    for (const i of s.info || []) {
      markers.addMarker({
        id: "i_" + i.id, element: infoHtml(i), anchor: "center center", size: { width: 32, height: 32 },
        position: { yaw: i.yaw * D2R, pitch: i.pitch * D2R }, data: { kind: "info", info: i },
      });
    }
  }
  markers.addEventListener("select-marker", ({ marker }) => {
    const d = marker.config.data || {};
    if (d.kind === "link") go(d.target, marker.config.position);
    else if (d.kind === "info") openInfo(d.info);
  });

  // ------------------------------------------------------------- info --
  const infoCard = el("div", "et-card et-infocard"); infoCard.hidden = true;
  app.appendChild(infoCard);
  function openInfo(i) {
    infoCard.replaceChildren();
    const x = el("button", "et-x", "×"); x.setAttribute("aria-label", "Close");
    x.addEventListener("click", () => { infoCard.hidden = true; });
    infoCard.append(x, el("h2", null, i.title || ""), el("p", null, i.text || ""));
    if (i.url && /^https?:\/\//.test(i.url)) {
      const a = el("a", "et-more", "Learn more"); a.href = i.url; a.target = "_blank"; a.rel = "noopener noreferrer";
      infoCard.appendChild(a);
    }
    infoCard.hidden = false;
  }

  // -------------------------------------------------------- navigation --
  let busy = false;
  async function go(id, towards) {
    const s = byId.get(id);
    if (!s || busy || s === current) return;
    busy = true;
    infoCard.hidden = true;
    const view = s.initialView || { yaw: 0, pitch: 0, fov: 75 };
    // Walk towards the door you clicked: a quick zoom in that direction, then the new room
    try {
      if (towards) await viewer.animate({ yaw: towards.yaw, pitch: Math.max(-0.35, Math.min(0.2, towards.pitch)), zoom: 85, speed: 900 });
    } catch (e) { /* interrupted */ }
    try {
      await viewer.setPanorama(panoFor(s), {
        position: { yaw: view.yaw * D2R, pitch: view.pitch * D2R },
        zoom: fovToZoom(view.fov || 75), transition: 700, showLoader: false,
      });
    } catch (e) { busy = false; return; }
    current = s;
    show(s, true);
    busy = false;
  }

  function show(s, push) {
    titleRoom.textContent = s.name;
    captionBox.textContent = s.caption || "";
    captionBox.hidden = !s.caption;
    setMarkers(s);
    if (s.ai) {
      badge.textContent = s.ai.kind === "full" ? "Room drawn by AI from photos" : "Unphotographed areas filled by AI";
      badge.hidden = false;
    } else badge.hidden = true;
    for (const b of strip.querySelectorAll("button")) b.classList.toggle("on", b.dataset.id === s.id);
    const on = strip.querySelector("button.on");
    if (on) on.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
    updateMap();
    if (push) history.replaceState(null, "", "#room=" + encodeURIComponent(s.id));
  }

  // --------------------------------------------------------- room list --
  const strip = el("nav", "et-rooms et-rooms-" + ((T.roomList && T.roomList.side) || "bottom"));
  strip.setAttribute("aria-label", "Rooms");
  for (const s of tour.scenes) {
    const b = el("button"); b.type = "button"; b.dataset.id = s.id;
    const img = el("img"); img.src = url(s.preview); img.alt = ""; img.loading = "lazy";
    b.append(img, el("span", null, s.name));
    b.addEventListener("click", () => go(s.id));
    strip.appendChild(b);
  }
  const showRooms = (!T.roomList || T.roomList.show !== false) && tour.scenes.length > 1;
  if (showRooms) app.appendChild(strip);
  strip.hidden = !showRooms;

  // ------------------------------------------------------------- map --
  const mapBox = el("div", "et-card et-map"); mapBox.hidden = true;
  const mapInner = el("div", "et-map-inner");
  const plan = tour.plan;
  const dots = new Map();
  let cone = null;
  if (plan) {
    const img = el("img"); img.src = url(plan.image); img.alt = "Floor plan";
    mapInner.appendChild(img);
    cone = el("div", "et-cone");
    for (const s of tour.scenes) {
      if (!s.map) continue;
      const d = el("button", "et-dot"); d.type = "button"; d.title = s.name;
      d.style.left = s.map.x * 100 + "%"; d.style.top = s.map.y * 100 + "%";
      d.addEventListener("click", () => go(s.id));
      mapInner.appendChild(d);
      dots.set(s.id, d);
    }
    mapInner.appendChild(cone);
    mapBox.appendChild(mapInner);
    app.appendChild(mapBox);
  }
  function updateMap() {
    if (!plan) return;
    for (const [id, d] of dots) d.classList.toggle("on", id === current.id);
    const m = current.map;
    cone.hidden = !m;
    if (!m) return;
    cone.style.left = m.x * 100 + "%"; cone.style.top = m.y * 100 + "%";
    const yaw = viewer.getPosition().yaw / D2R + (current.pos ? current.lon0 || 0 : 0);
    cone.style.transform = `translate(-50%,-100%) rotate(${yaw}deg)`;
  }
  viewer.addEventListener("position-updated", () => { if (!mapBox.hidden) updateMap(); });

  // --------------------------------------------------------- dollhouse --
  let doll = null;
  async function openDollhouse() {
    if (!tour.dollhouse) return;
    if (!doll) doll = await buildDollhouse();
    doll.open();
  }
  async function buildDollhouse() {
    const THREE = ET.THREE;
    const wrap = el("div", "et-doll"); wrap.hidden = true;
    const close = el("button", "et-x", "×"); close.setAttribute("aria-label", "Close");
    const hint = el("p", "et-doll-hint", "Drag to turn · scroll to zoom · tap a dot to step inside");
    wrap.append(close, hint);
    app.appendChild(wrap);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(2, devicePixelRatio));
    renderer.localClippingEnabled = true;
    wrap.prepend(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf3f1ec);
    const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 200);
    const [lo, hi] = tour.dollhouse.bounds;
    const floorY = tour.dollhouse.floorY ?? lo[1];
    const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), floorY + 2.1); // lift the ceiling off
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, clippingPlanes: [clip] });
    for (const p of tour.dollhouse.parts) {
      const buf = await (await fetch(url(p.file))).arrayBuffer();
      const dv = new DataView(buf);
      const hl = dv.getUint32(0, true);
      const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
      let o = 4 + hl;
      const pos = new Float32Array(buf, o, head.vertices * 3); o += head.vertices * 12;
      const colRaw = new Uint8Array(buf, o, head.vertices * 3); o += head.vertices * 3; o += (4 - (head.vertices * 3) % 4) % 4;
      const idx = new Uint32Array(buf, o, head.triangles * 3);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      g.setAttribute("color", new THREE.BufferAttribute(colRaw, 3, true));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      scene.add(new THREE.Mesh(g, mat));
    }
    const centre = new THREE.Vector3((lo[0] + hi[0]) / 2, floorY, (lo[2] + hi[2]) / 2);
    const size = Math.max(hi[0] - lo[0], hi[2] - lo[2], 3);
    camera.position.set(centre.x + size * 0.75, floorY + size * 1.05, centre.z + size * 1.0);
    const controls = new ET.OrbitControls(camera, renderer.domElement);
    controls.target.copy(centre);
    controls.maxPolarAngle = Math.PI * 0.48;
    controls.enableDamping = true;
    const spots = [];
    const sphere = new THREE.SphereGeometry(Math.max(0.12, size * 0.015), 24, 16);
    for (const s of tour.scenes) {
      if (!s.pos) continue;
      const m = new THREE.Mesh(sphere, new THREE.MeshBasicMaterial({ color: new THREE.Color(col.accent || "#1d6b5f") }));
      m.position.set(s.pos[0], floorY + 0.15, s.pos[2]);
      m.userData.id = s.id;
      scene.add(m);
      spots.push(m);
    }
    const ray = new THREE.Raycaster();
    renderer.domElement.addEventListener("click", (e) => {
      const r = renderer.domElement.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1), camera);
      const hit = ray.intersectObjects(spots)[0];
      if (hit) { api.close(); go(hit.object.userData.id); }
    });
    let raf = 0;
    const loop = () => { controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop); };
    const fit = () => { const w = wrap.clientWidth, h = wrap.clientHeight; renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); };
    addEventListener("resize", () => { if (!wrap.hidden) fit(); });
    const api = {
      open() { wrap.hidden = false; fit(); loop(); },
      close() { wrap.hidden = true; cancelAnimationFrame(raf); },
    };
    close.addEventListener("click", api.close);
    return api;
  }

  // ---------------------------------------------------------- controls --
  const ICONS = {
    rooms: '<path d="M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z"/>',
    map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2zm0 2 6 2v10l-6-2V6z"/>',
    autorotate: '<path d="M12 5a7 7 0 1 0 7 7h-2a5 5 0 1 1-5-5v3l4-4-4-4v3z"/>',
    fullscreen: '<path d="M4 9V4h5v2H6v3H4zm11-5h5v5h-2V6h-3V4zM4 15h2v3h3v2H4v-5zm14 3v-3h2v5h-5v-2h3z"/>',
    share: '<path d="M18 16a3 3 0 0 0-2.4 1.2l-6.7-3.4a3 3 0 0 0 0-1.6l6.7-3.4A3 3 0 1 0 15 7l-6.7 3.4a3 3 0 1 0 0 3.2L15 17a3 3 0 1 0 3-1z"/>',
    dollhouse: '<path d="M12 3 3 9v12h18V9l-9-6zm0 2.4L19 10v9h-5v-5h-4v5H5v-9l7-4.6z"/>',
  };
  const ctl = el("div", "et-controls");
  const items = (T.controls && T.controls.items) || ["rooms", "map", "autorotate", "fullscreen", "share"];
  const want = items.slice();
  if (tour.dollhouse && !want.includes("dollhouse")) want.push("dollhouse");
  const LABEL = { rooms: "Rooms", map: "Floor plan", autorotate: "Turn slowly", fullscreen: "Full screen", share: "Copy link to this view", dollhouse: "Dollhouse view" };
  for (const k of want) {
    if (!ICONS[k]) continue;
    if (k === "map" && !plan) continue;
    if (k === "rooms" && !showRooms) continue;
    if (k === "dollhouse" && !tour.dollhouse) continue;
    const b = el("button", "et-btn"); b.type = "button"; b.title = LABEL[k]; b.setAttribute("aria-label", LABEL[k]);
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;
    b.addEventListener("click", () => action(k, b));
    ctl.appendChild(b);
  }
  corners[(T.controls && T.controls.corner) || "bottom-right"].appendChild(ctl);
  function action(k, b) {
    if (k === "rooms") { strip.hidden = !strip.hidden; b.classList.toggle("on", !strip.hidden); }
    else if (k === "map") { mapBox.hidden = !mapBox.hidden; b.classList.toggle("on", !mapBox.hidden); updateMap(); }
    else if (k === "autorotate") { rotate.toggle(); b.classList.toggle("on", rotate.isEnabled()); }
    else if (k === "fullscreen") viewer.toggleFullscreen();
    else if (k === "dollhouse") openDollhouse();
    else if (k === "share") {
      const p = viewer.getPosition();
      const link = location.href.split("#")[0] + `#room=${encodeURIComponent(current.id)}&yaw=${(p.yaw / D2R).toFixed(1)}&pitch=${(p.pitch / D2R).toFixed(1)}&fov=${Math.round(100 - viewer.getZoomLevel() * 0.7)}`;
      (navigator.clipboard ? navigator.clipboard.writeText(link) : Promise.reject()).then(() => say("Link copied"), () => say(link));
    }
  }
  if (showRooms) { const b = ctl.querySelector('[title="Rooms"]'); if (b) b.classList.add("on"); }

  // keyboard: arrows turn the view (built in); number keys jump to rooms
  addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input,textarea")) return;
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= tour.scenes.length) go(tour.scenes[n - 1].id);
    if (e.key === "Escape") { infoCard.hidden = true; if (doll) doll.close(); }
  });
  addEventListener("hashchange", () => {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("room") && h.get("room") !== current.id) go(h.get("room"));
  });
  // Let the editor drive the preview
  window.EasyTourPlayer = { go, viewer, get current() { return current; } };
})();
