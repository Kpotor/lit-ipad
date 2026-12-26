// Brings what was written on the iPad into the PDFs in Dropbox. Every change is kept on the iPad at once; some seconds
// after the last one, and when the PDF is closed, the PDF gets the changes (pdfedit.js) and is sent. Nothing is
// overwritten: Dropbox takes the file only if it is still the one the changes were made in. When it is not (the PC
// wrote in it), the new file is fetched and the same changes are made in that one.
import * as dbx from './dropbox.js';
import * as store from './store.js';
import { online } from './ui.js';
import { openPdf } from './viewer.js';

const edits = new Map();           // path → { key, wants: { id: want } }
const timers = new Map(), busy = new Map(), problems = new Map(), listeners = new Set();
let pathOf = () => null;

export const start = async find => { pathOf = find; for (const [path, e] of await store.allEdits()) edits.set(path, e); };
export const waiting = path => edits.get(path)?.wants || {};
export const waitingPaths = () => [...edits.keys()];
export const onState = f => listeners.add(f);
const tell = path => { for (const f of listeners) f(path); };

/** 'saved' | 'waiting' | 'sending' | 'offline' | 'login' | 'permission' | 'failed', and a text for the last one */
export function state(path) {
  if (busy.has(path)) return ['sending'];
  if (!edits.has(path)) return ['saved'];
  if (!dbx.loggedIn()) return ['login'];
  if (!dbx.mayWrite()) return ['permission'];
  if (!online()) return ['offline'];
  return problems.get(path) || ['waiting'];
}

const writing = new Map();
/** Keep the record of a PDF on the iPad: one write at a time, the last state wins. */
function keep(path) {
  const now = writing.get(path);
  if (now) { now.again = true; return now.done; }
  const job = { again: false };
  writing.set(path, job);
  return (job.done = (async () => {
    try { do { job.again = false; await store.putEdits(path, edits.get(path) || null); } while (job.again); } finally { writing.delete(path); }
  })());
}

export function want(path, key, id, wish) {
  let e = edits.get(path);
  if (!e) edits.set(path, e = { key, wants: {} });
  e.wants[id] = wish;
  const kept = keep(path);
  clearTimeout(timers.get(path));
  timers.set(path, setTimeout(() => send(path), 4000 + Math.min(40e3, (sizes.get(path) || 0) / 500)));      // a large file less often
  tell(path);
  return kept;
}
const sizes = new Map();
export const sizeIs = (path, n) => sizes.set(path, n);

const worker = new Worker(new URL('pdfedit-worker.js', import.meta.url), { type: 'module' }), asked = new Map();
let count = 0;
worker.onmessage = ({ data }) => { const [ok, no] = asked.get(data.id); asked.delete(data.id); if (data.error) no(new Error(data.error)); else ok(data); };
worker.onerror = e => { for (const [, no] of asked.values()) no(new Error(e.message || '書き込みの準備ができませんでした')); asked.clear(); };
const edit = (bytes, wants) => new Promise((ok, no) => { asked.set(++count, [ok, no]); worker.postMessage({ id: count, bytes, wants }); });

/** Before the file leaves the iPad: can the program that shows PDFs read it, and are the marks in it? */
async function check(data, pages, wants) {
  if (data.byteLength > 40e6) return;                 // too much memory for a second copy; the file was only appended to
  const doc = await openPdf(data);
  try {
    if (doc.numPages !== pages) throw new Error('ページ数が合いません');
    const added = wants.find(w => w.mark);
    if (added) {
      const m = added.mark, there = await (await doc.getPage(added.page)).getAnnotations();
      if (!there.some(a => a.subtype === m.type && (a.contentsObj?.str || '') === (m.contents || ''))) throw new Error('書き込みが入っていません');
    }
  } finally { doc.destroy(); }
}

async function fetchNew(path) {
  const { data, rev } = await dbx.download(path);
  const file = { data, rev: rev || await dbx.revision(path) };
  await store.putPdf(path, file.rev, data);
  return file;
}

async function sendNow(path) {
  const e = edits.get(path), wants = { ...e.wants };
  let file = await store.getPdf(path) || await fetchNew(path), merged = false;
  for (let i = 0; ; i++) {
    const { data, changed, pages } = await edit(file.data, Object.values(wants));
    if (!changed) break;
    await check(data, pages, Object.values(wants));
    try {
      const rev = await dbx.upload(path, data, file.rev);
      await store.putPdf(path, rev, data);
      break;
    } catch (err) {
      if (!err.conflict || i > 3) throw err;
      file = await fetchNew(path);
      merged = true;
    }
  }
  for (const [id, w] of Object.entries(wants)) if (e.wants[id] === w) delete e.wants[id];     // what was changed meanwhile stays for the next time
  if (!Object.keys(e.wants).length) edits.delete(path);
  await keep(path);
  return merged;
}

/** Send what waits for a PDF. Resolves to { merged } or { error }. */
export function send(path) {
  clearTimeout(timers.get(path));
  if (busy.has(path)) return busy.get(path).then(() => (edits.has(path) ? send(path) : {}));
  if (!edits.has(path)) return Promise.resolve({});
  if (!online() || !dbx.loggedIn() || !dbx.mayWrite()) { tell(path); return Promise.resolve({ error: true }); }
  const { key } = edits.get(path);
  const job = (async () => {
    // the PC has renamed or moved the PDF
    const to = pathOf(key);
    if (to && to !== path) { edits.set(to, { key, wants: { ...waiting(to), ...waiting(path) } }); edits.delete(path); await keep(to); await keep(path); return 'moved'; }
    return { merged: await sendNow(path) };
  })().then(r => { problems.delete(path); return r; }, error => {
    problems.set(path, error instanceof dbx.Offline ? ['offline'] : error instanceof dbx.NeedLogin ? ['login'] : error instanceof dbx.NeedPermission ? ['permission'] : ['failed', error.message]);
    if (error instanceof dbx.Offline) { clearTimeout(timers.get(path)); timers.set(path, setTimeout(() => send(path), 60e3)); }
    return { error };
  }).then(r => { busy.delete(path); tell(path); return r === 'moved' ? send(pathOf(key)) : r; });
  busy.set(path, job);
  tell(path);
  return job;
}
export const sendAll = async () => { for (const path of waitingPaths()) await send(path); };
