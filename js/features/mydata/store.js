// IndexedDB storage for imported layers and notes, in this browser only.
//   layers  { id, name, format, on, style, count, size, bounds, kinds }   small: read to list them
//   data    { id, columns, rows, geoms }                                  big: read when a layer is shown
//   misc    { id: 'notes', notes }

const NAME = 'metaliverpool.mydata';
let opening = null;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      for (const s of ['layers', 'data', 'misc']) req.result.createObjectStore(s, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the storage is in use by another tab'));
  }).catch((err) => {
    opening = null;
    throw err;
  });
  return opening;
}

/** Run fn(store...) in one transaction; resolves once it is safely written. */
async function run(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const req = fn(...stores.map((s) => tx.objectStore(s)));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('storage failed'));
  });
}

export const store = {
  layers: () => run(['layers'], 'readonly', (s) => s.getAll()),
  data: (id) => run(['data'], 'readonly', (s) => s.get(id)),
  add: (meta, data) =>
    run(['layers', 'data'], 'readwrite', (l, d) => {
      l.put(meta);
      d.put({ id: meta.id, columns: data.columns, rows: data.rows, geoms: data.geoms });
    }),
  save: (meta) => run(['layers'], 'readwrite', (l) => void l.put(meta)),
  remove: (id) =>
    run(['layers', 'data'], 'readwrite', (l, d) => {
      l.delete(id);
      d.delete(id);
    }),
  notes: async () => (await run(['misc'], 'readonly', (s) => s.get('notes')))?.notes || [],
  saveNotes: (notes) => run(['misc'], 'readwrite', (s) => void s.put({ id: 'notes', notes })),
};
