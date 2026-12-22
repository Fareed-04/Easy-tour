// A finished tour as a small website: index.html, the player, tour.js and
// one image per room. Upload the folder to any web host (for example drag it
// onto vercel.com/new or app.netlify.com/drop) and share the link.
import JSZip from "jszip";
import { getBlob } from "./store.js";

const safe = (s) => (s || "tour").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "tour";
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function publicTour(tour) {
  const ready = tour.rooms.filter((r) => r.status === "ready");
  const ids = new Set(ready.map((r) => r.id));
  return {
    name: tour.name,
    start: ids.has(tour.start) ? tour.start : ready[0] && ready[0].id,
    rooms: ready.map((r) => ({
      id: r.id, name: r.name, file: `rooms/${r.id}.jpg`, view: r.view || null,
      links: (r.links || []).filter((l) => ids.has(l.target)).map(({ id, yaw, pitch, target }) => ({ id, yaw, pitch, target })),
    })),
  };
}

export async function exportTour(tour, progress = () => {}) {
  const pub = publicTour(tour);
  if (!pub.rooms.length) throw new Error("Make at least one room first.");
  const zip = new JSZip();
  const dir = zip.folder(safe(tour.name));
  progress("Adding the player");
  const base = import.meta.env.BASE_URL || "/";
  const [js, css] = await Promise.all([
    fetch(base + "player/player.js").then((r) => { if (!r.ok) throw new Error("player"); return r.text(); }),
    fetch(base + "player/player.css").then((r) => (r.ok ? r.text() : "")),
  ]).catch(() => { throw new Error("Couldn't load the player. Open Easy Tour once while online, then try again."); });
  dir.file("player.js", js);
  dir.file("player.css", css);
  dir.file("tour.js", "window.ET_TOUR = " + JSON.stringify(pub) + ";\n");
  dir.file("index.html", `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(tour.name)}</title>
<meta property="og:title" content="${esc(tour.name)}">
<meta property="og:image" content="rooms/${esc(pub.start)}-thumb.jpg">
<link rel="stylesheet" href="player.css">
</head>
<body>
<div id="tour"></div>
<script src="tour.js"></script>
<script src="player.js"></script>
</body>
</html>
`);
  let i = 0;
  for (const r of tour.rooms.filter((x) => x.status === "ready")) {
    progress(`Adding room ${++i} of ${pub.rooms.length}`);
    dir.file(`rooms/${r.id}.jpg`, await getBlob(r.pano));
    const th = r.thumb && await getBlob(r.thumb);
    if (th) dir.file(`rooms/${r.id}-thumb.jpg`, th);
  }
  dir.file("README.txt", "This is a 360 virtual tour made with Easy Tour.\n\nTo put it online, upload this whole folder to a web host, for example:\n- vercel.com/new (drag the folder in)\n- app.netlify.com/drop\n\nOpening index.html straight from your computer won't show the rooms; browsers only allow it from a web address.\n");
  progress("Packing");
  const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
  return { blob, filename: safe(tour.name) + ".zip" };
}
