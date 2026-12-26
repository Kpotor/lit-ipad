// What is kept on the iPad: the data files, the PDFs that were opened (IndexedDB), and the settings (localStorage).
const DB = 'lit-ipad';
let opening;

function db() {
  opening ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('files');      // name → { sha256, data: ArrayBuffer }
      r.result.createObjectStore('pdfs');       // path → { rev, size, data: ArrayBuffer }
      r.result.createObjectStore('used');       // path → { size, at }: which PDFs are here, without reading them
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { opening = null; reject(r.error); };
  });
  return opening;
}

async function run(stores, mode, work) {
  const tx = (await db()).transaction(stores, mode);
  const request = work(...[].concat(stores).map(s => tx.objectStore(s)));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('保存できませんでした'));
  });
}

export const getFile = name => run('files', 'readonly', s => s.get(name));
export const putFile = (name, value) => run('files', 'readwrite', s => s.put(value, name));
export const fileNames = () => run('files', 'readonly', s => s.getAllKeys());
export const dropFile = name => run('files', 'readwrite', s => s.delete(name));

export const getPdf = path => run('pdfs', 'readonly', s => s.get(path));
export const putPdf = (path, rev, data) => run(['pdfs', 'used'], 'readwrite', (p, u) => {
  p.put({ rev, size: data.byteLength, data }, path);
  u.put({ size: data.byteLength, at: Date.now() }, path);
});
export const touchPdf = (path, size) => run('used', 'readwrite', u => u.put({ size, at: Date.now() }, path));
export const dropPdf = path => run(['pdfs', 'used'], 'readwrite', (p, u) => { p.delete(path); u.delete(path); });

/** The PDFs on the iPad: Map path → { size, at } */
export async function keptPdfs() {
  const out = new Map();
  await run('used', 'readonly', s => {
    s.openCursor().onsuccess = e => { const c = e.target.result; if (c) { out.set(c.key, c.value); c.continue(); } };
  });
  return out;
}

/** Keep the PDFs below a limit: the ones not opened for the longest time go first. */
export async function trimPdfs(limit, keep) {
  const kept = [...await keptPdfs()].sort((a, b) => b[1].at - a[1].at);
  let sum = 0;
  for (const [path, { size }] of kept) {
    sum += size;
    if (sum > limit && path !== keep) await dropPdf(path);
  }
}

export async function clearAll() {
  (await db()).close();
  opening = null;
  await new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(DB);
    r.onsuccess = resolve;
    r.onerror = () => reject(r.error);
    r.onblocked = resolve;                      // it goes when the last page that uses it is closed
  });
  for (const k of Object.keys(localStorage)) if (k.startsWith('lit.')) localStorage.removeItem(k);
}

export const setting = {
  get(name, or = null) { try { return JSON.parse(localStorage.getItem('lit.' + name)) ?? or; } catch { return or; } },
  set(name, value) { if (value == null) localStorage.removeItem('lit.' + name); else localStorage.setItem('lit.' + name, JSON.stringify(value)); },
};
