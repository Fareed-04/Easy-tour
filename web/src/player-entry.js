// Entry for the exported tour website (built as one plain script).
import { createPlayer } from "./player.js";
import "./player.css";

function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }

function boot() {
  const tour = window.ET_TOUR;
  const root = document.getElementById("tour");
  if (!tour || !tour.rooms || !tour.rooms.length) { root.textContent = "This tour has no rooms yet."; return; }
  root.className = "et-root";
  const stage = el("div", "et-stage");
  const title = el("div", "et-title");
  const tname = el("small", null, tour.name), rname = el("b");
  title.append(tname, rname);
  const strip = el("nav", "et-strip");
  strip.setAttribute("aria-label", "Rooms");
  const fs = el("button", "et-btn et-fs"); fs.setAttribute("aria-label", "Full screen");
  fs.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  root.append(stage, title, strip, fs);
  const player = createPlayer(stage, tour, (r) => r.file);
  const buttons = new Map();
  for (const r of tour.rooms) {
    const b = el("button", "et-chip");
    const img = el("img"); img.alt = ""; img.loading = "lazy"; img.src = r.file.replace(/\.jpg$/, "-thumb.jpg");
    img.onerror = () => img.remove();
    b.append(img, el("span", null, r.name));
    b.addEventListener("click", () => player.go(r.id));
    strip.append(b); buttons.set(r.id, b);
  }
  const mark = (room) => {
    rname.textContent = room.name;
    buttons.forEach((b, id) => b.classList.toggle("on", id === room.id));
    history.replaceState(null, "", "#" + encodeURIComponent(room.id));
  };
  player.onRoom(mark); mark(player.room);
  const fromHash = decodeURIComponent(location.hash.slice(1));
  if (fromHash && fromHash !== player.room.id) player.viewer.addEventListener("ready", () => player.go(fromHash), { once: true });
  fs.addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else (root.requestFullscreen || root.webkitRequestFullscreen || (() => {})).call(root);
  });
  if (!(root.requestFullscreen || root.webkitRequestFullscreen)) fs.hidden = true;
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
else boot();
