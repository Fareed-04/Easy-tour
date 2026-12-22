// The tour player: used for the in-app preview and for the exported website.
import { Viewer } from "@photo-sphere-viewer/core";
import { MarkersPlugin } from "@photo-sphere-viewer/markers-plugin";
import "@photo-sphere-viewer/core/index.css";
import "@photo-sphere-viewer/markers-plugin/index.css";

const rad = (d) => d * Math.PI / 180;

export function linkElement(label) {
  const b = document.createElement("div");
  b.className = "et-door";
  const ring = document.createElement("span"); ring.className = "et-door-ring";
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.setAttribute("viewBox", "0 0 24 24");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", "M12 5l7 8h-4v6H9v-6H5z"); arrow.append(p);
  ring.append(arrow);
  const t = document.createElement("span"); t.className = "et-door-label"; t.textContent = label || "";
  b.append(ring, t);
  return b;
}

/**
 * tour: {name, start, rooms:[{id, name, links:[{id, yaw, pitch, target}], view:{yaw,pitch,zoom}}]}
 * urlOf(room) -> panorama URL
 */
export function createPlayer(container, tour, urlOf, opts = {}) {
  const rooms = new Map(tour.rooms.map((r) => [r.id, r]));
  const first = rooms.get(tour.start) || tour.rooms[0];
  const viewer = new Viewer({
    container,
    panorama: urlOf(first),
    navbar: false,
    defaultYaw: rad(first.view?.yaw || 0),
    defaultPitch: rad(first.view?.pitch || 0),
    defaultZoomLvl: first.view?.zoom ?? 0,
    mousewheelCtrlKey: false,
    touchmoveTwoFingers: false,
    loadingTxt: "",
    plugins: [[MarkersPlugin, {}]],
  });
  const markers = viewer.getPlugin(MarkersPlugin);
  let current = first;
  const listeners = [];

  function showMarkers(room) {
    markers.clearMarkers();
    for (const l of room.links || []) {
      const target = rooms.get(l.target);
      if (!target) continue;
      markers.addMarker({
        id: l.id, position: { yaw: rad(l.yaw), pitch: rad(l.pitch) },
        element: linkElement(target.name), size: { width: 64, height: 64 }, anchor: "center center",
        data: { link: l },
      });
    }
  }

  async function go(id, viaLink) {
    const room = rooms.get(id);
    if (!room || room === current) return;
    if (viaLink) {
      await viewer.animate({ yaw: rad(viaLink.yaw), pitch: rad(Math.max(-30, viaLink.pitch)), zoom: 60, speed: "3rpm" }).catch(() => {});
    }
    current = room;
    markers.clearMarkers();
    await viewer.setPanorama(urlOf(room), {
      position: { yaw: rad(room.view?.yaw || 0), pitch: rad(room.view?.pitch || 0) },
      zoom: room.view?.zoom ?? 0, transition: 700, showLoader: false,
    });
    showMarkers(room);
    listeners.forEach((f) => f(room));
  }

  markers.addEventListener("select-marker", ({ marker }) => {
    const l = marker.data && marker.data.link;
    if (l && !opts.editing) go(l.target, l);
    if (opts.onMarker) opts.onMarker(l);
  });
  viewer.addEventListener("ready", () => showMarkers(current), { once: true });

  return {
    viewer, markers, go,
    get room() { return current; },
    onRoom: (f) => listeners.push(f),
    refresh: () => showMarkers(current),
    destroy: () => viewer.destroy(),
  };
}
