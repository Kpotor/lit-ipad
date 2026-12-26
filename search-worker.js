// The full texts, in a thread of their own: the page stays responsive while 75 MB of text are read and searched.
import { places, snippet, terms } from './match.js';
import { getFile } from './store.js';

const SHOWN = 3;                 // passages per work in the list
const works = new Map();         // key → { text, starts: [where each page begins], pages: [[PDF page, printed page]], file }
let latest = 0;

async function load(names) {
  let done = 0;
  for (const name of names) {
    const f = await getFile(name);
    if (f) {
      for (const [key, w] of works) if (w.file === name) works.delete(key);
      const stream = new Blob([f.data]).stream().pipeThrough(new DecompressionStream('gzip'));
      for (const [key, pages] of Object.entries(await new Response(stream).json())) {
        const starts = [];
        let at = 0;
        for (const [, , body] of pages) { starts.push(at); at += body.length + 2; }
        works.set(key, { file: name, starts, pages: pages.map(p => [p[0], p[1]]), text: pages.map(p => p[2]).join('\n\f') });
      }
    }
    postMessage({ type: 'loaded', done: ++done, of: names.length });
  }
  postMessage({ type: 'ready', works: works.size });
}

const pageText = (w, i) => w.text.slice(w.starts[i], i + 1 < w.starts.length ? w.starts[i + 1] - 2 : undefined);

/** The pages on which all words stand (indexes). */
function pagesWith(w, ts) {
  let found = null;
  for (const { re } of ts) {
    const here = [];
    let i = 0;
    re.lastIndex = 0;
    for (let m; (m = re.exec(w.text));) {
      while (i + 1 < w.starts.length && w.starts[i + 1] <= m.index) i++;
      if (!found || found.has(i)) here.push(i);
      if (i + 1 >= w.starts.length) break;
      re.lastIndex = w.starts[i + 1];            // one hit per page is enough
    }
    if (!here.length) return [];
    found = new Set(here);
  }
  return [...found];
}

const passage = (w, i, ts) => ({ page: w.pages[i][0], label: w.pages[i][1], parts: snippet(ts, pageText(w, i)) });

async function search({ id, query }) {
  const ts = terms(query).sort((a, b) => b.text.length - a.text.length);   // the rarer word first, as a rule
  const out = [];
  if (ts.length) {
    let n = 0;
    for (const [key, w] of works) {
      const pages = pagesWith(w, ts);
      if (pages.length) {
        // the pages with the most of the words, in the order of the text
        const best = pages.slice(0, 40).map(i => [i, places(ts, pageText(w, i), 40).length]).sort((a, b) => b[1] - a[1]).slice(0, SHOWN)
          .map(p => p[0]).sort((a, b) => a - b);
        out.push({ key, pages: pages.length, of: w.pages.length, found: best.map(i => passage(w, i, ts)) });
      }
      if (++n % 60 === 0) {
        await new Promise(r => setTimeout(r));   // a newer query may be waiting
        if (id !== latest) return;
      }
    }
  }
  postMessage({ type: 'found', id, query, works: out });
}

function passages({ id, key, query }) {
  const w = works.get(key), ts = terms(query);
  const pages = w && ts.length ? pagesWith(w, ts) : [];
  postMessage({ type: 'passages', id, key, total: pages.length, found: pages.slice(0, 300).map(i => passage(w, i, ts)) });
}

const labels = ({ id, key }) => postMessage({ type: 'passages', id, key, labels: works.get(key)?.pages.filter(p => p[1]) || [] });

let queue = Promise.resolve();
onmessage = ({ data }) => {
  if (data.type === 'search') latest = data.id;
  const job = { load: () => load(data.names), search: () => (data.id === latest ? search(data) : null), passages: () => passages(data), labels: () => labels(data) }[data.type];
  queue = queue.then(job).catch(e => postMessage({ type: 'error', text: String(e?.message || e) }));
};
