// Room editor: look around the room, place links to other rooms and info
// points by tapping, set the opening view. Uses the same Photo Sphere Viewer
// bundle as the published tour.

import { h, sheet, ask, toast } from "./ui.js";
import { uid } from "./db.js";

const D2R = Math.PI / 180;
let etP = null;
export function loadET() {
  if (window.ET) return Promise.resolve(window.ET);
  if (!etP) etP = new Promise((res, rej) => {
    const css = h("link", { rel: "stylesheet", href: "player/vendor/et-vendor.css" });
    document.head.appendChild(css);
    const s = h("script", { src: "player/vendor/et-vendor.js" });
    s.onload = () => res(window.ET);
    s.onerror = () => { etP = null; rej(new Error("Couldn't load the 360° viewer. Check the connection and try again.")); };
    document.head.appendChild(s);
  });
  return etP;
}

const fovToZoom = (fov) => Math.max(0, Math.min(100, (100 - fov) / (100 - 30) * 100));
const zoomToFov = (z) => 100 - z * 0.7;

/**
 * tour, scene: data objects (edited in place); panoUrl: object URL of the room
 * save(): persists the tour; go(sceneId): open another room
 */
export async function roomEditor(container, { tour, scene, panoUrl, save, go }) {
  const ET = await loadET();
  const stage = h("div", { class: "ed-stage" });
  const hint = h("div", { class: "ed-hint", hidden: true });
  container.append(stage, hint);
  const view = scene.initialView || { yaw: 0, pitch: 0, fov: 75 };
  const viewer = new ET.Viewer({
    container: stage,
    adapter: ET.EquirectangularAdapter,
    panorama: panoUrl,
    navbar: false,
    loadingTxt: "",
    defaultYaw: view.yaw * D2R,
    defaultPitch: view.pitch * D2R,
    defaultZoomLvl: fovToZoom(view.fov || 75),
    minFov: 30, maxFov: 100,
    touchmoveTwoFingers: false, mousewheelCtrlKey: false,
    plugins: [[ET.MarkersPlugin, {}]],
  });
  const markers = viewer.getPlugin(ET.MarkersPlugin);
  const byId = (id) => tour.scenes.find((s) => s.id === id);

  function draw() {
    markers.clearMarkers();
    for (const l of scene.links || []) {
      const t = byId(l.target);
      if (!t) continue;
      const el = h("div", { class: "ed-link" }, h("span", { class: "ed-link-ico" }), h("span", { class: "ed-link-tip" }, l.label || t.name));
      markers.addMarker({ id: "l_" + l.id, element: el, anchor: "center center", size: { width: 56, height: 56 },
        position: { yaw: l.yaw * D2R, pitch: l.pitch * D2R }, data: { kind: "link", id: l.id } });
    }
    for (const i of scene.info || []) {
      const el = h("div", { class: "ed-info" }, h("span", {}, "i"));
      markers.addMarker({ id: "i_" + i.id, element: el, anchor: "center center", size: { width: 34, height: 34 },
        position: { yaw: i.yaw * D2R, pitch: i.pitch * D2R }, data: { kind: "info", id: i.id } });
    }
  }
  viewer.addEventListener("ready", draw, { once: true });

  // tap-to-place mode
  let placing = null;
  function startPlacing(kind, msg, onPlace) {
    placing = { kind, onPlace };
    hint.textContent = msg; hint.hidden = false;
    hint.appendChild(h("button", { class: "btn ghost light small", type: "button", onclick: () => stopPlacing() }, "Cancel"));
  }
  function stopPlacing() { placing = null; hint.hidden = true; hint.replaceChildren(); }
  viewer.addEventListener("click", ({ data }) => {
    if (!placing || data.rightclick) return;
    const p = placing; stopPlacing();
    p.onPlace(data.yaw / D2R, data.pitch / D2R);
  });

  markers.addEventListener("select-marker", ({ marker }) => {
    if (placing) return;
    const d = marker.config.data || {};
    if (d.kind === "link") linkMenu(scene.links.find((l) => l.id === d.id));
    if (d.kind === "info") infoMenu(scene.info.find((i) => i.id === d.id));
  });

  // ---------------------------------------------------------------- links --
  async function addLink() {
    const others = tour.scenes.filter((s) => s.id !== scene.id);
    if (!others.length) { toast("Add another room first, then link them."); return; }
    startPlacing("link", "Tap the doorway that leads to the other room.", (yaw, pitch) => {
      const s = sheet("Where does it lead?", h("div", { class: "pick" }, others.map((o) =>
        h("button", { type: "button", class: "pick-item", onclick: async () => { s.close(); await makeLink(o, yaw, pitch); } },
          h("img", { src: o._thumb || "", alt: "" }), h("span", {}, o.name)))));
    });
  }
  async function makeLink(target, yaw, pitch) {
    scene.links = scene.links || [];
    scene.links.push({ id: uid(), target: target.id, yaw, pitch: Math.max(-60, Math.min(20, pitch)), label: "" });
    // the way back: placed opposite the target's opening view until moved
    target.links = target.links || [];
    if (!target.links.some((l) => l.target === scene.id)) {
      const v = target.initialView || { yaw: 0 };
      target.links.push({ id: uid(), target: scene.id, yaw: ((v.yaw + 180 + 540) % 360) - 180, pitch: -15, label: "" });
      toast(`Linked. The way back is in ${target.name}, behind its opening view: move it to the right door there.`, 4200);
    } else toast("Linked.");
    await save(); draw();
  }
  function linkMenu(l) {
    const t = byId(l.target);
    const s = sheet(`Link to ${t ? t.name : "a room"}`, h("div", { class: "menu" },
      h("button", { type: "button", onclick: () => { s.close(); go(l.target); } }, `Go to ${t ? t.name : "the room"}`),
      h("button", { type: "button", onclick: () => { s.close(); startPlacing("move", "Tap where the link should be.", async (yaw, pitch) => { l.yaw = yaw; l.pitch = pitch; await save(); draw(); }); } }, "Move"),
      h("button", { type: "button", onclick: async () => { s.close(); const v = await ask("Label", { value: l.label, label: "Shown when you point at the link (leave empty to use the room's name)" }); if (v !== null) { l.label = v; await save(); draw(); } } }, "Rename label"),
      h("button", { type: "button", class: "danger", onclick: async () => { s.close(); scene.links = scene.links.filter((x) => x !== l); await save(); draw(); } }, "Delete link")));
  }

  // ----------------------------------------------------------------- info --
  function addInfo() {
    startPlacing("info", "Tap where the info point goes.", async (yaw, pitch) => {
      const i = { id: uid(), yaw, pitch, title: "", text: "", url: "" };
      if (await editInfo(i)) { scene.info = scene.info || []; scene.info.push(i); await save(); draw(); }
    });
  }
  function editInfo(i) {
    return new Promise((res) => {
      const title = h("input", { maxLength: 80, placeholder: "e.g. Oak floor" }); title.value = i.title;
      const text = h("textarea", { rows: 4, placeholder: "A few words for visitors" }); text.value = i.text;
      const url = h("input", { type: "url", placeholder: "https://… (optional)" }); url.value = i.url || "";
      let ok = false;
      const s = sheet("Info point", h("form", { class: "form", onsubmit: (e) => {
        e.preventDefault();
        i.title = title.value.trim(); i.text = text.value.trim();
        const u = url.value.trim(); i.url = /^https?:\/\//.test(u) ? u : "";
        ok = true; s.close(); res(true);
      } }, h("label", { class: "field" }, "Title", title), h("label", { class: "field" }, "Text", text),
        h("label", { class: "field" }, "Link", url), h("button", { class: "btn primary", type: "submit" }, "Save")),
      { onClose: () => { if (!ok) res(false); } });
    });
  }
  function infoMenu(i) {
    const s = sheet(i.title || "Info point", h("div", { class: "menu" },
      h("button", { type: "button", onclick: async () => { s.close(); if (await editInfo(i)) { await save(); draw(); } } }, "Edit"),
      h("button", { type: "button", onclick: () => { s.close(); startPlacing("move", "Tap where the info point should be.", async (yaw, pitch) => { i.yaw = yaw; i.pitch = pitch; await save(); draw(); }); } }, "Move"),
      h("button", { type: "button", class: "danger", onclick: async () => { s.close(); scene.info = scene.info.filter((x) => x !== i); await save(); draw(); } }, "Delete")));
  }

  // --------------------------------------------------------- opening view --
  async function setOpening() {
    const p = viewer.getPosition();
    scene.initialView = { yaw: Math.round(p.yaw / D2R * 10) / 10, pitch: Math.round(p.pitch / D2R * 10) / 10, fov: Math.round(zoomToFov(viewer.getZoomLevel())) };
    if (scene.initialView.yaw > 180) scene.initialView.yaw -= 360;
    await save();
    toast("Visitors will first look this way.");
  }

  return {
    addLink, addInfo, setOpening,
    destroy() { try { viewer.destroy(); } catch { /* already gone */ } },
  };
}
