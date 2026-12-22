import "./app.css";
import { el, icon, toast, sheet, prompt, confirmBox, fmtPct } from "./ui.js";
import * as store from "./store.js";
import { openCapture } from "./capture.js";
import { createPlayer } from "./player.js";
import { focal35, hfovLongFrom35 } from "./exif.js";
import { readScan, linkDirection } from "./scan.js";

const app = document.getElementById("app");
const urls = new Map(); // blob key -> object URL
async function urlFor(key) {
  if (!key) return "";
  if (!urls.has(key)) { const b = await store.getBlob(key); urls.set(key, b ? URL.createObjectURL(b) : ""); }
  return urls.get(key);
}
const MAX_W = 5632; // iPhone Safari can't make images over ~16.7 million pixels

// ------------------------------------------------------------ the worker ---

let worker = null, jobId = 0;
const jobs = new Map();
function stitchJob(photos, onProgress) {
  if (!worker) {
    worker = new Worker(new URL("./stitch/worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const j = jobs.get(e.data.id);
      if (!j) return;
      if (e.data.type === "progress") j.onProgress(e.data.p, e.data.message);
      else { jobs.delete(e.data.id); e.data.type === "done" ? j.resolve(e.data) : j.reject(new Error(e.data.message)); }
    };
  }
  const id = ++jobId;
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, photos, maxWidth: MAX_W });
  });
}

// One room at a time; rooms waiting are saved with their photos, so closing
// the page never loses them.
const queue = [];
let busy = false;
const progressOf = new Map(); // room id -> {p, message}
function enqueue(tourId, roomId) { if (!queue.some((q) => q.roomId === roomId)) queue.push({ tourId, roomId }); pump(); }
async function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const { tourId, roomId } = queue.shift();
  try { await processRoom(tourId, roomId); } catch (e) { console.error(e); }
  busy = false; pump();
}

async function processRoom(tourId, roomId) {
  let tour = await store.getTour(tourId);
  let room = tour && tour.rooms.find((r) => r.id === roomId);
  if (!room || room.status !== "working") return;
  const photos = [];
  for (const p of room.photos) photos.push({ src: await store.getBlob(p.key), prior: p.prior || null, hfovLong: p.hfovLong, focalKnown: !!p.focalKnown, lensSure: !!p.lensSure });
  const update = (p, m) => { progressOf.set(roomId, { p, message: m }); renderProgress(roomId); };
  try {
    let res;
    if (room.kind === "pano") {
      res = { pano: photos[0].src, thumb: await thumbOf(photos[0].src), info: { coverage: 1, matched: 1, total: 1, overlap: "full" } };
    } else {
      res = await stitchJob(photos, update);
    }
    const pano = await store.putBlob(res.pano), thumb = await store.putBlob(res.thumb);
    tour = await store.getTour(tourId);
    room = tour.rooms.find((r) => r.id === roomId);
    if (!room) return;
    for (const p of room.photos) await store.delBlob(p.key);
    Object.assign(room, { status: "ready", pano, thumb, info: res.info, photos: [] });
    if (!room.view && Number.isFinite(res.info.bestYaw)) room.view = { yaw: res.info.bestYaw, pitch: 0, zoom: 0 };
    // scan rooms: link the spots now that we know each panorama's frame
    if (room.scan && res.info.panoRot) room.scan.panoRot = res.info.panoRot;
    if (room.scan) linkScanRooms(tour);
    await store.saveTour(tour);
    progressOf.delete(roomId);
    if (current && current.id === tourId) { current = tour; renderTour(); }
    toast(res.info.overlap === "none" && res.info.total > 1
      ? `${room.name} is ready. The photos didn't overlap, so they were placed by order.`
      : `${room.name} is ready.`);
  } catch (e) {
    tour = await store.getTour(tourId);
    room = tour && tour.rooms.find((r) => r.id === roomId);
    if (room) { room.status = "error"; room.error = e.message; await store.saveTour(tour); }
    progressOf.delete(roomId);
    if (current && current.id === tourId) { current = tour; renderTour(); }
    toast("A room couldn't be made: " + e.message);
  }
}

async function thumbOf(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement("canvas"); c.width = 512; c.height = 256;
  c.getContext("2d").drawImage(bmp, 0, 0, 512, 256); bmp.close();
  return new Promise((r) => c.toBlob(r, "image/jpeg", 0.8));
}

function linkScanRooms(tour) {
  const spots = tour.rooms.filter((r) => r.scan && r.scan.panoRot && r.status === "ready");
  for (const a of spots) for (const b of spots) {
    if (a === b || a.scan.session !== b.scan.session) continue;
    const dist = Math.hypot(a.scan.centre[0] - b.scan.centre[0], a.scan.centre[2] - b.scan.centre[2]);
    if (dist > 8) continue;
    if ((a.links || []).some((l) => l.target === b.id)) continue;
    const d = linkDirection(a.scan.centre, b.scan.centre, a.scan.floorY, a.scan.panoRot);
    (a.links ||= []).push({ id: store.uid(), yaw: d.yaw, pitch: d.pitch, target: b.id, auto: true });
  }
}

// --------------------------------------------------------------- routing ---

let current = null;     // tour open in the editor
let player = null;      // its viewer
let mode = null;        // "link" | "move" while placing a door
let moving = null;

window.addEventListener("hashchange", route);
async function route() {
  if (player) { player.destroy(); player = null; }
  const m = location.hash.match(/^#\/t\/([^/]+)/);
  if (m) {
    current = await store.getTour(m[1]);
    if (!current) { location.hash = "#/"; return; }
    renderTour();
  } else { current = null; renderHome(); }
}

// ------------------------------------------------------------------ home ---

async function renderHome() {
  const tours = await store.listTours();
  const list = el("div", { class: "tour-list" });
  for (const t of tours) {
    const ready = t.rooms.filter((r) => r.status === "ready");
    const img = el("div", { class: "tour-img" });
    if (ready[0]) urlFor(ready[0].thumb).then((u) => { img.style.backgroundImage = `url("${u}")`; });
    list.append(el("a", { class: "tour-card", href: `#/t/${t.id}` }, img,
      el("div", { class: "tour-meta" }, el("b", {}, t.name), el("small", {}, t.rooms.length === 1 ? "1 room" : `${t.rooms.length} rooms`))));
  }
  const add = el("button", { class: "btn big", onclick: async () => {
    const name = await prompt("Name your tour", "", "For example: 12 Park Lane");
    if (!name) return;
    const t = await store.saveTour(store.newTour(name));
    store.persist();
    location.hash = `#/t/${t.id}`;
  } }, icon("plus"), "New tour");
  app.replaceChildren(
    el("header", { class: "top home" }, el("div", { class: "brand" }, el("span", { class: "logo" }), "Easy Tour")),
    el("main", { class: "home-main" },
      tours.length ? null : el("section", { class: "hero" },
        el("h1", {}, "360° tours from your phone"),
        el("p", {}, "Stand in each room, follow the dots on screen, and your phone builds the 360 view. Link the rooms, then share the tour as a website. Everything stays on this phone until you share it.")),
      tours.length ? el("h2", { class: "section" }, "Your tours") : null,
      list, add));
}

// ------------------------------------------------------------------ tour ---

async function renderTour() {
  const t = current;
  // object URLs for the panoramas first, so the viewer opens straight away
  for (const r of t.rooms) if (r.status === "ready") await urlFor(r.pano);
  if (t !== current) return;
  if (player) { player.destroy(); player = null; }
  mode = null;
  const ready = t.rooms.filter((r) => r.status === "ready");
  const stage = el("div", { class: "stage" });
  const hint = el("div", { class: "stage-hint", hidden: true });
  const header = el("header", { class: "top" },
    el("a", { class: "icon-btn", href: "#/", "aria-label": "All tours" }, icon("back")),
    el("button", { class: "title-btn", onclick: async () => {
      const v = await sheet(t.name, [
        { label: "Rename tour", value: "rename", icon: "edit" },
        { label: "Delete tour", note: "Removes it and its rooms from this phone.", value: "delete", icon: "trash", danger: true },
      ]);
      if (v === "rename") { const n = await prompt("Tour name", t.name); if (n) { t.name = n; await store.saveTour(t); renderTour(); } }
      if (v === "delete" && await confirmBox("Delete " + t.name + "?", "This can't be undone. Shared copies you already sent keep working.")) {
        for (const x of t.draft?.shots || []) await store.delBlob(x.key);
        await store.deleteTour(t); location.hash = "#/";
      }
    } }, t.name),
    el("button", { class: "icon-btn", "aria-label": "Preview", onclick: preview, disabled: !ready.length }, icon("play")),
    el("button", { class: "icon-btn", "aria-label": "Share", onclick: share, disabled: !ready.length }, icon("share")));

  const tools = el("div", { class: "tools" },
    el("button", { class: "tool", onclick: startLink, disabled: ready.length < 2 }, icon("link"), "Link a door"),
    el("button", { class: "tool", onclick: setView, disabled: !ready.length }, icon("eye"), "Opening view"),
    el("button", { class: "tool", onclick: roomMenu, disabled: !ready.length }, icon("more"), "Room"));

  const strip = el("div", { class: "strip" });
  for (const r of t.rooms) {
    const card = el("button", { class: "room-card " + r.status, "data-room": r.id, onclick: () => {
      if (r.status === "ready" && player) player.go(r.id);
      else if (r.status === "error") retryMenu(r);
    } });
    const img = el("div", { class: "room-img" });
    if (r.thumb) urlFor(r.thumb).then((u) => { img.style.backgroundImage = `url("${u}")`; });
    const status = r.status === "working" ? el("div", { class: "room-progress" }, el("i"), el("span", {}, "Waiting…"))
      : r.status === "error" ? el("div", { class: "room-err" }, "Couldn't make it. Tap.") : null;
    card.append(img, ...(status ? [status] : []), el("span", { class: "room-name" }, (t.start === r.id ? "★ " : "") + r.name));
    strip.append(card);
  }
  strip.append(el("button", { class: "room-card add", onclick: addRoom }, el("div", { class: "room-img" }, icon("plus")), el("span", { class: "room-name" }, "Add a room")));

  const empty = el("div", { class: "empty" },
    el("h2", {}, t.rooms.length ? "Your first room is on its way" : "Add your first room"),
    el("p", {}, t.rooms.length ? "It's being put together on this phone. Keep this page open." : "Stand in the middle of the room and use Guided capture. It takes about two minutes."),
    t.rooms.length ? null : el("button", { class: "btn big", onclick: addRoom }, icon("camera"), "Add a room"));

  const draftBar = t.draft ? el("div", { class: "draft-bar" },
    el("span", {}, `“${t.draft.name}” was interrupted after ${t.draft.shots.length} photos.`),
    el("button", { class: "btn small", onclick: () => finishDraft(t) }, t.draft.shots.length >= 2 ? "Make the room" : "OK"),
    el("button", { class: "btn ghost small", onclick: async () => {
      for (const x of t.draft.shots) await store.delBlob(x.key);
      delete t.draft; await store.saveTour(t); renderTour();
    } }, "Discard")) : null;
  app.replaceChildren(header, el("main", { class: "tour-main" }, draftBar, el("div", { class: "stage-wrap" }, ready.length ? stage : empty, hint), tools, strip));
  t.rooms.filter((r) => r.status === "working").forEach((r) => { renderProgress(r.id); enqueue(t.id, r.id); });

  if (!ready.length) return;
  const pub = editorTour(t);
  const open = pub.rooms.find((r) => r.id === (sessionStorage.getItem("room-" + t.id))) || pub.rooms.find((r) => r.id === t.start) || pub.rooms[0];
  pub.start = open.id;
  player = createPlayer(stage, pub, (r) => r._url, { editing: true, onMarker: (l) => l && linkMenu(l) });
  const markActive = (room) => {
    sessionStorage.setItem("room-" + t.id, room.id);
    strip.querySelectorAll(".room-card").forEach((c) => c.classList.toggle("on", c.dataset.room === room.id));
  };
  player.onRoom(markActive); markActive(player.room);
  player.viewer.addEventListener("click", async ({ data }) => {
    if (!mode || data.rightclick) return;
    const yaw = (((data.yaw * 180 / Math.PI) + 540) % 360) - 180, pitch = data.pitch * 180 / Math.PI;
    const was = mode; mode = null; hint.hidden = true;
    const room = t.rooms.find((r) => r.id === player.room.id);
    if (was === "move" && moving) {
      const l = room.links.find((x) => x.id === moving.id);
      if (l) { l.yaw = yaw; l.pitch = pitch; l.auto = false; }
      moving = null;
    } else {
      const others = t.rooms.filter((r) => r.status === "ready" && r.id !== room.id);
      const target = await sheet("This door leads to", others.map((r) => ({ label: r.name, value: r.id, icon: "pin" })));
      if (!target) return;
      (room.links ||= []).push({ id: store.uid(), yaw, pitch, target });
      // a way back, pointing the opposite way, unless there already is one
      const back = t.rooms.find((r) => r.id === target);
      if (!(back.links || []).some((l) => l.target === room.id)) {
        (back.links ||= []).push({ id: store.uid(), yaw: ((yaw + 360) % 360) - 180, pitch, target: room.id, auto: true });
        toast(`Added a way back from ${back.name}. Check where it sits when you open that room.`);
      }
    }
    await store.saveTour(t);
    refreshEditor();
  });
  function startLink() { mode = "link"; hint.textContent = "Tap the doorway in the picture."; hint.hidden = false; }
  async function setView() {
    const pos = player.viewer.getPosition(), zoom = player.viewer.getZoomLevel();
    const room = t.rooms.find((r) => r.id === player.room.id);
    room.view = { yaw: pos.yaw * 180 / Math.PI, pitch: pos.pitch * 180 / Math.PI, zoom };
    await store.saveTour(t); toast(`${room.name} will open looking this way.`);
  }
  async function roomMenu() {
    const room = t.rooms.find((r) => r.id === player.room.id);
    const v = await sheet(room.name, [
      { label: "Rename", value: "rename", icon: "more" },
      { label: "Start the tour here", value: "start", icon: "star", note: t.start === room.id ? "It already starts here." : null },
      { label: "Delete room", value: "delete", icon: "trash", danger: true },
    ]);
    if (v === "rename") { const n = await prompt("Room name", room.name); if (n) room.name = n; }
    else if (v === "start") t.start = room.id;
    else if (v === "delete") {
      if (!(await confirmBox("Delete " + room.name + "?", "The 360 and its links go too."))) return;
      await store.deleteRoomBlobs(room);
      t.rooms = t.rooms.filter((r) => r !== room);
      t.rooms.forEach((r) => { r.links = (r.links || []).filter((l) => l.target !== room.id); });
      sessionStorage.removeItem("room-" + t.id);
    } else return;
    await store.saveTour(t); renderTour();
  }
  async function linkMenu(l) {
    const room = t.rooms.find((r) => r.id === player.room.id), target = t.rooms.find((r) => r.id === l.target);
    const v = await sheet("Door to " + (target ? target.name : "?"), [
      { label: "Go there", value: "go", icon: "play" },
      { label: "Move it", value: "move", icon: "pin", note: "Then tap where it should be." },
      { label: "Remove it", value: "remove", icon: "trash", danger: true },
    ]);
    if (v === "go") player.go(l.target);
    else if (v === "move") { mode = "move"; moving = l; hint.textContent = "Tap where the door should be."; hint.hidden = false; }
    else if (v === "remove") { room.links = room.links.filter((x) => x.id !== l.id); await store.saveTour(t); refreshEditor(); }
  }
  async function refreshEditor() {
    // markers only: the player keeps its own copy of the links
    const pubNow = editorTour(t);
    for (const r of pubNow.rooms) { const live = pub.rooms.find((x) => x.id === r.id); if (live) live.links = r.links; }
    player.refresh();
  }
}

function editorTour(t) {
  return {
    name: t.name, start: t.start,
    rooms: t.rooms.filter((r) => r.status === "ready").map((r) => ({ id: r.id, name: r.name, view: r.view, links: (r.links || []).slice(), _url: urls.get(r.pano) || "" })),
  };
}

function renderProgress(roomId) {
  const card = document.querySelector(`.room-card[data-room="${roomId}"] .room-progress`);
  const p = progressOf.get(roomId);
  if (!card || !p) return;
  card.querySelector("i").style.width = p.p + "%";
  card.querySelector("span").textContent = p.message;
}

async function retryMenu(r) {
  const v = await sheet(r.name, [
    { label: "Try again", value: "retry", icon: "play", note: r.error || null },
    { label: "Delete room", value: "delete", icon: "trash", danger: true },
  ]);
  if (v === "retry") { r.status = "working"; await store.saveTour(current); renderTour(); }
  if (v === "delete") { await store.deleteRoomBlobs(r); current.rooms = current.rooms.filter((x) => x !== r); await store.saveTour(current); renderTour(); }
}

// -------------------------------------------------------------- add room ---

async function addRoom() {
  const how = await sheet("Add a room", [
    { label: "Guided capture", note: "Recommended. Follow the dots; about 2 minutes.", value: "guided", icon: "camera" },
    { label: "Photos from your gallery", note: "2 or more photos taken turning on one spot.", value: "photos", icon: "photos" },
    { label: "A 360° photo", note: "From a 360 camera.", value: "pano", icon: "sphere" },
    { label: "Import a 3D scan", note: "Scan first in the 3D Model Anything app (iPhone Pro with LiDAR), then pick its .zip here.", value: "scan", icon: "cube" },
  ]);
  if (!how) return;
  if (how === "guided") return guided();
  const file = await pickFiles(how === "photos", how === "scan" ? ".zip,application/zip" : "image/*");
  if (!file || !file.length) return;
  if (how === "photos") return fromPhotos(file);
  if (how === "pano") return fromPano(file[0]);
  if (how === "scan") return fromScan(file[0]);
}

function pickFiles(multiple, accept) {
  return new Promise((resolve) => {
    const i = el("input", { type: "file", accept, multiple: multiple || null, style: "display:none" });
    i.addEventListener("change", () => { resolve([...i.files]); i.remove(); });
    document.body.append(i); i.click();
  });
}

async function newRoom(name, kind, photos) {
  const room = { id: store.uid(), name, kind, status: "working", photos: [], links: [] };
  for (const p of photos) room.photos.push({ key: await store.putBlob(p.blob), prior: p.prior || null, hfovLong: p.hfovLong, focalKnown: !!p.focalKnown, lensSure: !!p.lensSure });
  return room;
}

async function guided() {
  const name = await prompt("Which room is this?", "", "For example: Living room");
  if (!name) return;
  const layer = el("div", { class: "capture-layer" });
  document.body.append(layer);
  // Each photo is saved the moment it is taken, so a closed tab or a phone
  // call doesn't lose the room: the tour offers to finish it next time.
  const tour = current;
  tour.draft = { name, shots: [], sensors: false, hfovLong: 67 };
  await store.saveTour(tour);
  await new Promise((resolve) => {
    openCapture(layer, {
      onShot: async (shot, info) => {
        tour.draft.shots.push({ key: await store.putBlob(shot.blob), prior: shot.prior });
        tour.draft.sensors = info.sensors; tour.draft.hfovLong = info.hfovLong;
        await store.saveTour(tour);
      },
      onCancel: async () => {
        layer.remove();
        for (const s of tour.draft.shots) await store.delBlob(s.key);
        delete tour.draft; await store.saveTour(tour); renderTour(); resolve();
      },
      onDone: async () => {
        layer.remove();
        await finishDraft(tour); resolve();
      },
    });
  });
}

async function finishDraft(tour) {
  const d = tour.draft; if (!d) return;
  // wait for the last photo's save to land
  for (let k = 0; k < 20 && d.shots.some((x) => !x.key); k++) await new Promise((r) => setTimeout(r, 100));
  const room = { id: store.uid(), name: d.name, kind: "guided", status: "working", links: [],
    photos: d.shots.map((x) => ({ key: x.key, prior: d.sensors ? x.prior : null, hfovLong: d.hfovLong, focalKnown: false })) };
  delete tour.draft;
  if (room.photos.length >= 2) { tour.rooms.push(room); if (!tour.start) tour.start = room.id; }
  else for (const x of d.shots) await store.delBlob(x.key);
  await store.saveTour(tour); renderTour();
}

async function fromPhotos(files) {
  if (files.length < 2) toast("One photo makes part of a room. Add more photos turning on the spot for a full 360.");
  const name = await prompt("Which room is this?", "", "For example: Kitchen");
  if (!name) return;
  files.sort((a, b) => (a.lastModified - b.lastModified) || a.name.localeCompare(b.name));
  const f35 = await focal35(files[0]);
  let hfovLong = f35 ? hfovLongFrom35(f35) : 0, sure = !!f35;
  if (!f35) {
    // Photos sent through chat apps lose their camera data: ask once.
    const lens = await sheet("Which camera took these?", [
      { label: "Normal (1x)", note: "The phone's usual camera.", value: "1x", icon: "camera" },
      { label: "Wide (0.5x)", note: "Fits more of the room in each photo.", value: "0.5x", icon: "camera" },
      { label: "Not sure", note: "Easy Tour will work it out.", value: "auto", icon: "camera" },
    ]);
    if (!lens) return;
    hfovLong = lens === "0.5x" ? 104 : 67;
    sure = lens !== "auto";
  }
  const room = await newRoom(name, "photos", files.map((f) => ({ blob: f, hfovLong, focalKnown: false, lensSure: sure })));
  current.rooms.push(room); if (!current.start) current.start = room.id;
  await store.saveTour(current); renderTour();
}

async function fromPano(file) {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) { toast("That image couldn't be opened."); return; }
  const ratio = bmp.width / bmp.height; bmp.close();
  if (Math.abs(ratio - 2) > 0.05) { toast("A 360° photo is twice as wide as it is tall. This one isn't."); return; }
  const name = await prompt("Which room is this?", "", "For example: Hallway");
  if (!name) return;
  const room = await newRoom(name, "pano", [{ blob: file }]);
  current.rooms.push(room); if (!current.start) current.start = room.id;
  await store.saveTour(current); renderTour();
}

async function fromScan(file) {
  toast("Reading the scan…");
  try {
    const { spots, floorY } = await readScan(file, (m) => toast(m));
    const session = store.uid();
    let k = 0;
    for (const s of spots) {
      const room = await newRoom(`Spot ${++k}`, "scan", s.photos);
      room.scan = { session, centre: s.centre, floorY };
      current.rooms.push(room); if (!current.start) current.start = room.id;
    }
    await store.saveTour(current); renderTour();
    toast(`Found ${spots.length} spot${spots.length > 1 ? "s" : ""}. They'll be linked when they're ready.`);
  } catch (e) { toast(e.message); }
}

// --------------------------------------------------------- preview/share ---

async function preview() {
  const t = current;
  const pub = editorTour(t);
  for (const r of pub.rooms) r._url = await urlFor(t.rooms.find((x) => x.id === r.id).pano);
  const layer = el("div", { class: "preview-layer" });
  const stage = el("div", { class: "et-stage" });
  const close = el("button", { class: "preview-close", "aria-label": "Close preview" }, "×");
  const strip = el("nav", { class: "et-strip" });
  layer.append(stage, strip, close);
  document.body.append(layer);
  const p = createPlayer(stage, pub, (r) => r._url);
  for (const r of pub.rooms) {
    const b = el("button", { class: "et-chip", onclick: () => p.go(r.id) }, el("img", { alt: "", src: urls.get(t.rooms.find((x) => x.id === r.id).thumb) || "" }), el("span", {}, r.name));
    b.dataset.room = r.id; strip.append(b);
  }
  const mark = (room) => strip.querySelectorAll(".et-chip").forEach((c) => c.classList.toggle("on", c.dataset.room === room.id));
  p.onRoom(mark); mark(p.room);
  close.addEventListener("click", () => { p.destroy(); layer.remove(); });
}

async function share() {
  const { exportTour } = await import("./exporter.js");
  const v = await sheet("Share " + current.name, [
    { label: "Download the tour", note: "A zip with a ready-made website. Upload the folder to Vercel or Netlify Drop.", value: "zip", icon: "share" },
  ]);
  if (v !== "zip") return;
  try {
    const { blob, filename } = await exportTour(current, (m) => toast(m));
    const file = new File([blob], filename, { type: "application/zip" });
    if (navigator.canShare && navigator.canShare({ files: [file] }) && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
      await navigator.share({ files: [file], title: current.name }).catch(() => {});
    } else {
      const a = el("a", { href: URL.createObjectURL(blob), download: filename });
      document.body.append(a); a.click(); a.remove();
    }
  } catch (e) { toast(e.message); }
}

// ------------------------------------------------------------------ boot ---

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register(import.meta.env.BASE_URL + "sw.js").catch(() => {});
}
route();
