// Everything is kept on the phone, in IndexedDB: tours as JSON, pictures as blobs.

const DB = "easytour", VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("tours")) db.createObjectStore("tours", { keyPath: "id" });
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then((db) => new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error("Storage was refused. Free some space on the phone and try again."));
  }));
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const listTours = () => tx("tours", "readonly", (s) => req(s.getAll()))
  .then((all) => all.sort((a, b) => (b.updated || 0) - (a.updated || 0)));
export const getTour = (id) => tx("tours", "readonly", (s) => req(s.get(id)));
export const putTour = (t) => { t.updated = Date.now(); return tx("tours", "readwrite", (s) => req(s.put(t))); };
export async function deleteTour(t) {
  await tx("tours", "readwrite", (s) => req(s.delete(t.id)));
  await tx("files", "readwrite", (s) => { for (const sc of t.scenes) { s.delete(`${sc.id}/pano`); s.delete(`${sc.id}/preview`); } });
}

export const putFile = (key, blob) => tx("files", "readwrite", (s) => req(s.put(blob, key)));
export const getFile = (key) => tx("files", "readonly", (s) => req(s.get(key)));
export const deleteFiles = (keys) => tx("files", "readwrite", (s) => { for (const k of keys) s.delete(k); });

export const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

// Ask the browser not to clear our storage when space runs low.
export async function persist() {
  try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch { /* not offered */ }
  return false;
}
export async function usage() {
  try { return navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; } catch { return null; }
}
