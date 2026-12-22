// Turns a tour into a static website (the same player as the PC version) and
// publishes it to Vercel straight from the phone, or saves it as a zip.

import { getFile } from "./db.js";

export const DEFAULT_THEME = {
  name: "Clean", font: "system",
  colors: { accent: "#1d6b5f", panel: "#ffffff", text: "#1f2328", panelOpacity: 0.92, accentText: "#ffffff" },
  bar: "solid", buttonShape: "round", hotspot: "arrow",
  title: { show: true, corner: "top-left" }, caption: { show: true, corner: "bottom-left" },
  roomList: { show: true, side: "bottom" }, logo: { show: true, corner: "top-right", size: 44 },
  controls: { items: ["rooms", "autorotate", "fullscreen", "share"], corner: "bottom-right" },
  loading: "Loading virtual tour…", preset: "clean",
  fontStack: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
};

const PLAYER_FILES = ["player.js", "player.css", "vendor/et-vendor.js", "vendor/et-vendor.css", "vendor/LICENSES.txt"];

export function publicTour(tour, urlFor) {
  const ids = new Set(tour.scenes.map((s) => s.id));
  const scenes = tour.scenes.map((s) => ({
    id: s.id, name: s.name, caption: s.caption || "",
    initialView: s.initialView || { yaw: 0, pitch: 0, fov: 75 },
    links: (s.links || []).filter((l) => ids.has(l.target)).map(({ id, target, yaw, pitch, label }) => ({ id, target, yaw, pitch, label: label || "" })),
    info: s.info || [],
    equirect: urlFor(s, "pano"), preview: urlFor(s, "preview"),
    coverage: s.coverage ?? 1,
  }));
  const start = ids.has(tour.startScene) ? tour.startScene : (scenes[0] && scenes[0].id);
  return { name: tour.name, description: "", theme: tour.theme || DEFAULT_THEME, logo: null, startScene: start, scenes, plan: null, dollhouse: null, generator: "Easy Tour" };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function playerFile(p) {
  const r = await fetch("player/" + p);
  if (!r.ok) throw new Error("Couldn't read the tour player. Connect to the internet once and try again.");
  return r;
}

// All files of the site: [{ path, blob }]
export async function siteFiles(tour, { embed = false } = {}) {
  if (!tour.scenes.length) throw new Error("Make at least one room first.");
  const files = [];
  for (const p of PLAYER_FILES) files.push({ path: p, blob: await (await playerFile(p)).blob() });
  const html = (await (await playerFile("player.html")).text()).replaceAll("{{TITLE}}", esc(tour.name));
  files.push({ path: "index.html", blob: new Blob([html], { type: "text/html" }) });
  for (const s of tour.scenes) {
    for (const k of ["pano", "preview"]) {
      const b = await getFile(`${s.id}/${k}`);
      if (!b) throw new Error(`The picture of ${s.name} is missing. Make that room again.`);
      files.push({ path: `rooms/${s.id}/${k}.jpg`, blob: b });
    }
  }
  const pub = publicTour(tour, (s, k) => `rooms/${s.id}/${k}.jpg`);
  files.push({ path: "tour.json", blob: new Blob([JSON.stringify(pub)], { type: "application/json" }) });
  if (embed) {
    // tour-data.js lets index.html work when opened straight from the disk
    const emb = JSON.parse(JSON.stringify(pub));
    for (const s of emb.scenes) {
      s.equirect = await dataUri(files.find((f) => f.path === s.equirect).blob);
      s.preview = await dataUri(files.find((f) => f.path === s.preview).blob);
    }
    files.push({ path: "tour-data.js", blob: new Blob(["window.EASYTOUR_TOUR = " + JSON.stringify(emb) + ";\n"], { type: "text/javascript" }) });
  }
  return files;
}

const dataUri = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result); r.onerror = () => rej(r.error);
  r.readAsDataURL(blob.type ? blob : new Blob([blob], { type: "image/jpeg" }));
});

export async function zipTour(tour, onProgress = () => {}) {
  const { default: JSZip } = await import("jszip");
  const files = await siteFiles(tour, { embed: true });
  const zip = new JSZip();
  const folder = zip.folder(safeName(tour.name) || "tour");
  for (const f of files) folder.file(f.path, f.blob);
  return zip.generateAsync({ type: "blob", compression: "STORE" }, (m) => onProgress(m.percent / 100));
}

export const safeName = (s) => s.replace(/[^A-Za-z0-9 _-]/g, "").trim();

// ----------------------------------------------------------------- Vercel --

export class VercelError extends Error {}

export function projectName(tour) {
  const slug = (tour.name || "tour").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "tour";
  return `tour-${slug}-${tour.id.slice(0, 4)}`.replace(/[^a-z0-9._-]/g, "-").slice(0, 100);
}

async function sha1(blob) {
  const d = await crypto.subtle.digest("SHA-1", await blob.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function publishVercel(tour, { token, team = "" }, onProgress = () => {}) {
  token = (token || "").trim();
  if (!token) throw new VercelError("Paste a Vercel token in Settings first.");
  const q = (p) => "https://api.vercel.com" + p + (team ? (p.includes("?") ? "&" : "?") + "teamId=" + encodeURIComponent(team.trim()) : "");
  const call = async (method, path, body, headers = {}) => {
    let r;
    try {
      r = await fetch(q(path), { method, body, headers: { Authorization: `Bearer ${token}`, ...headers } });
    } catch {
      throw new VercelError("Couldn't reach Vercel. Check the internet connection.");
    }
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 || r.status === 403) throw new VercelError("Vercel didn't accept the token. Make a new one at vercel.com/account/tokens and paste it in Settings.");
    if (!r.ok) throw new VercelError((j.error && j.error.message) || `Vercel answered ${r.status}`);
    return j;
  };

  onProgress(0.02, "Getting the tour ready");
  const files = await siteFiles(tour);
  const listing = [];
  let done = 0;
  const queue = files.slice();
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const f = queue.shift();
      const sha = await sha1(f.blob);
      await call("POST", "/v2/files", f.blob, { "Content-Type": "application/octet-stream", "x-vercel-digest": sha });
      listing.push({ file: f.path, sha, size: f.blob.size });
      done++;
      onProgress(0.05 + 0.8 * done / files.length, `Uploading ${done} of ${files.length} files`);
    }
  });
  await Promise.all(workers);
  const project = tour.published && tour.published.project || projectName(tour);
  onProgress(0.88, "Vercel is putting the tour online");
  let d = await call("POST", "/v13/deployments?skipAutoDetectionConfirmation=1&forceNew=1", JSON.stringify({
    name: project, project, target: "production", files: listing,
    projectSettings: { framework: null, buildCommand: null, installCommand: null, outputDirectory: null },
  }), { "Content-Type": "application/json" });
  for (let i = 0; i < 90; i++) {
    const state = d.readyState || d.status;
    if (state === "READY") break;
    if (state === "ERROR" || state === "CANCELED") throw new VercelError(d.errorMessage || "Vercel couldn't finish the deployment.");
    await new Promise((r) => setTimeout(r, 2000));
    d = await call("GET", `/v13/deployments/${d.id}`);
  }
  const alias = (d.alias || []).filter((a) => a.endsWith(".vercel.app")).sort((a, b) => a.length - b.length);
  const host = alias[0] || d.url;
  return { url: `https://${host}/`, project, at: Date.now() };
}
