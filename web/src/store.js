// Everything is kept on the phone, in IndexedDB: tours as small JSON records,
// photos and panoramas as blobs under their own keys.
import { get, set, del, keys, createStore } from "idb-keyval";

const tours = createStore("easytour-tours", "tours");
const blobs = createStore("easytour-blobs", "blobs");

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export async function listTours() {
  const ks = await keys(tours);
  const all = await Promise.all(ks.map((k) => get(k, tours)));
  return all.filter(Boolean).sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

export const getTour = (id) => get(id, tours);

export async function saveTour(t) {
  t.updated = Date.now();
  await set(t.id, t, tours);
  return t;
}

export async function deleteTour(t) {
  for (const r of t.rooms || []) await deleteRoomBlobs(r);
  await del(t.id, tours);
}

export async function deleteRoomBlobs(r) {
  for (const k of [r.pano, r.thumb, ...(r.photos || []).map((p) => p.key)]) if (k) await del(k, blobs);
}

export const putBlob = async (blob) => { const k = uid(); await set(k, blob, blobs); return k; };
export const getBlob = (k) => get(k, blobs);
export const delBlob = (k) => del(k, blobs);

export function newTour(name) {
  return { id: uid(), name: name || "My tour", created: Date.now(), rooms: [], start: null };
}

// Ask the browser not to clear our storage when space runs low.
export async function persist() {
  try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch (e) { /* ignore */ }
  return false;
}

export async function usage() {
  try { const e = await navigator.storage.estimate(); return { used: e.usage || 0, quota: e.quota || 0 }; } catch (e) { return null; }
}
