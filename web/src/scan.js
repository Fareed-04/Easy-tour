// Import a room scan exported by the 3D Model Anything iPhone app (LiDAR +
// ARKit). Every photo comes with where the phone stood and where it pointed,
// so we group photos taken from the same spot into 360 points, stitch each
// with those exact rotations, and link the points to each other.
import JSZip from "jszip";

const D = [1, 0, 0, 0, -1, 0, 0, 0, -1]; // ARKit (y up, -z forward) <-> ours (y down, z forward)
const mul3 = (A, B) => { const C = new Array(9); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c]; return C; };

function mat4(t) { // column-major 16 -> {R (row-major 3x3), p}
  return { R: [t[0], t[4], t[8], t[1], t[5], t[9], t[2], t[6], t[10]], p: [t[12], t[13], t[14]] };
}

export async function readScan(file, progress = () => {}) {
  const zip = await JSZip.loadAsync(file);
  const names = Object.keys(zip.files);
  const photoJsons = names.filter((n) => /(^|\/)photos\/photos\.json$/.test(n));
  if (!photoJsons.length) throw new Error("This zip isn't a 3D Model Anything export. In the app, share the room as .zip.");
  const photos = [];
  let floorY = null;
  for (const pj of photoJsons) {
    const base = pj.replace(/photos\/photos\.json$/, "");
    const list = JSON.parse(await zip.file(pj).async("string"));
    for (const p of list) {
      if (p.tracking && p.tracking !== "normal") continue; // ARKit wasn't sure
      const f = zip.file(base + "photos/" + p.file);
      if (!f) continue;
      const { R, p: pos } = mat4(p.transform);
      const K = p.intrinsics; // column-major 3x3: fx at [0]
      const long = Math.max(p.width, p.height);
      photos.push({ file: f, pos, Rst: mul3(mul3(D, R), D), hfovLong: 2 * Math.atan(long / 2 / K[0]) * 180 / Math.PI, blur: p.blurPixels || 0 });
    }
    // floor height from the room layout
    for (const rn of names.filter((n) => n.startsWith(base + "rooms/room-") && /room-\d+\.json$/.test(n))) {
      try {
        const S = JSON.parse(await zip.file(rn).async("string"));
        const fl = (S.floors || [])[0];
        if (fl) floorY = fl.transform[13];
      } catch (e) { /* ignore a broken room file */ }
    }
  }
  progress("Grouping photos by where you stood");
  const spots = panoPoints(photos);
  if (!spots.length) throw new Error("No spot in this scan has enough photos turning around. Take 6 or more photos from one spot while scanning.");
  for (const s of spots) {
    s.photos = [];
    for (const i of s.members) {
      const ph = photos[i];
      s.photos.push({ blob: await ph.file.async("blob"), prior: ph.Rst, hfovLong: ph.hfovLong, focalKnown: true });
    }
  }
  return { spots, floorY };
}

function panoPoints(photos, radius = 0.35, minPhotos = 4, minSpread = 150) {
  const order = [...photos.keys()].sort((a, b) => photos[a].blur - photos[b].blur);
  const used = new Set(), groups = [];
  for (const i of order) {
    if (used.has(i)) continue;
    const p = photos[i].pos;
    const members = order.filter((j) => !used.has(j) && Math.hypot(photos[j].pos[0] - p[0], photos[j].pos[2] - p[2]) < radius);
    if (members.length < minPhotos) continue;
    const yaws = members.map((j) => { const R = photos[j].Rst; return ((Math.atan2(R[2], R[8]) * 180 / Math.PI) + 360) % 360; }).sort((a, b) => a - b);
    let maxGap = yaws.length > 1 ? 0 : 360;
    for (let k = 0; k < yaws.length && yaws.length > 1; k++) {
      const next = k + 1 < yaws.length ? yaws[k + 1] : yaws[0] + 360;
      maxGap = Math.max(maxGap, next - yaws[k]);
    }
    if (360 - maxGap < minSpread) continue;
    const chosen = members.slice(0, 40);
    chosen.forEach((j) => used.add(j));
    const centre = [0, 1, 2].map((k) => chosen.reduce((s, j) => s + photos[j].pos[k], 0) / chosen.length);
    groups.push({ members: chosen, centre });
  }
  return groups;
}

// Viewer yaw/pitch (degrees) from one spot towards the floor under another,
// in the stitched panorama's frame. panoRot: R_final * R_sensor^T of photo 0.
export function linkDirection(from, to, floorY, panoRot) {
  const target = [to[0], floorY != null ? floorY : to[1] - 1.3, to[2]];
  const dx = [target[0] - from[0], target[1] - from[1], target[2] - from[2]];
  const ds = [dx[0], -dx[1], -dx[2]];                       // into our axes
  const d = [0, 1, 2].map((r) => panoRot[r * 3] * ds[0] + panoRot[r * 3 + 1] * ds[1] + panoRot[r * 3 + 2] * ds[2]);
  const yaw = Math.atan2(d[0], d[2]) * 180 / Math.PI;
  const pitch = -Math.atan2(d[1], Math.hypot(d[0], d[2])) * 180 / Math.PI;
  return { yaw: Math.round(yaw * 100) / 100, pitch: Math.round(pitch * 100) / 100 };
}
