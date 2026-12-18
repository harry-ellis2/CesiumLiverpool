// Pictures of saved views: grabbing them from the canvas, and keeping the large
// ones (used by Compare) in IndexedDB, which has room for them; the small
// thumbnails live with the views in localStorage. Losing the large ones only
// makes Compare fall back to the thumbnail, so every failure here is quiet.

const THUMB_W = 320;
const LARGE_W = 1600;

/** Draw the next frame into { thumb: data URL, large: Blob }, or null if nothing was rendered within 4 s. */
export function capture(ctx) {
  const { scene, render } = ctx;
  return new Promise((resolve) => {
    // The WebGL canvas keeps no copy of the frame, so it has to be read right after a render.
    const off = scene.postRender.addEventListener(() => {
      off();
      clearTimeout(timer);
      try {
        const src = scene.canvas;
        const shrink = (width) => {
          const c = document.createElement('canvas');
          c.width = Math.min(width, src.width);
          c.height = Math.round((c.width * src.height) / src.width);
          const g = c.getContext('2d');
          g.imageSmoothingQuality = 'high';
          g.drawImage(src, 0, 0, c.width, c.height);
          return c;
        };
        const big = shrink(LARGE_W);
        const thumb = shrink(THUMB_W).toDataURL('image/jpeg', 0.72);
        big.toBlob((large) => resolve({ thumb, large }), 'image/jpeg', 0.85);
      } catch (err) {
        console.warn('[snapshots] picture failed', err);
        resolve(null);
      }
    });
    const timer = setTimeout(() => {
      off();
      resolve(null);
    }, 4000);
    render.request();
  });
}

let db = null;
function openDb() {
  db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('cesiumLiverpool.snapshots', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('pictures');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((err) => {
    db = null;
    throw err;
  });
  return db;
}
async function run(mode, fn) {
  try {
    const d = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = d.transaction('pictures', mode);
      const req = fn(tx.objectStore('pictures'));
      tx.oncomplete = () => resolve(req.result ?? null);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[snapshots] large pictures are not available:', err?.message || err);
    return null;
  }
}
export const pictures = {
  get: (id) => run('readonly', (s) => s.get(id)),
  put: (id, blob) => run('readwrite', (s) => s.put(blob, id)),
  remove: (id) => run('readwrite', (s) => s.delete(id)),
};
