// Shot plan for guided capture: same formulas as the PC version (capture.py).

export const DEFAULT_OVERLAP = 0.3;

// Field of view across the long and short side of a phone frame (degrees),
// used until this phone has a measured value.
export const LENSES = {
  main: { long: 71.6, short: 56.8, label: "1×" },
  ultrawide: { long: 106.2, short: 89.9, label: "0.5×" },
};

export function planShots(hFov, vFov, overlap = DEFAULT_OVERLAP) {
  const step = vFov * (1 - overlap);
  const poleReach = 90 - Math.min(hFov, vFov) / 2;
  const pitches = [0];
  let k = 1;
  while (k * step - step + vFov / 2 < 90 && (k - 1) * step + vFov / 2 <= poleReach) {
    const p = Math.min(k * step, 90);
    pitches.push(p, -p);
    k++;
  }
  const uniq = [...new Set(pitches.map((x) => Math.round(x * 100) / 100))]
    .sort((a, b) => Math.abs(a) - Math.abs(b) || b - a);
  const rows = uniq.map((p) => {
    const edge = Math.max(0, Math.abs(p) - vFov / 2);
    const n = Math.max(1, Math.ceil(360 * Math.cos(edge * Math.PI / 180) / (hFov * (1 - overlap)) - 1e-9));
    return { pitch: p, count: n };
  });
  const top = Math.max(...rows.map((r) => Math.abs(r.pitch))) + vFov / 2;
  const shots = [];
  for (const r of rows) {
    for (let i = 0; i < r.count; i++) {
      const offset = r.pitch === 0 ? 0 : 180 / r.count;   // stagger rows so seams don't line up
      shots.push({ yaw: Math.round(((360 * i / r.count + offset) % 360) * 100) / 100, pitch: r.pitch });
    }
  }
  if (top < 90 - 1e-6) {
    shots.push({ yaw: 0, pitch: 90 });
    shots.push({ yaw: 0, pitch: -90 });
  }
  shots.forEach((s, i) => { s.index = i; });
  return { hFov, vFov, overlap, rows, shots };
}

// Self-improving lens table kept on this phone: each stitched capture
// records the field of view the stitcher solved for.
const KEY = "easytour.lenses";
export function lensLookup(model, lens) {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || "{}");
    const list = all[`${model}|${lens}`];
    if (!list || !list.length) return null;
    const s = list.slice().sort((a, b) => a - b);
    return s[s.length >> 1];
  } catch { return null; }
}
export function lensRecord(model, lens, hFov) {
  if (!model || !(hFov > 20 && hFov < 140)) return;
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || "{}");
    const k = `${model}|${lens}`;
    all[k] = [...(all[k] || []), Math.round(hFov * 1000) / 1000].slice(-30);
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch { /* storage full or blocked */ }
}
