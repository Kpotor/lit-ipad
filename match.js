// The words of a query as regular expressions, used for the list, the full texts and the marks in the PDF.
// A word matches at the beginning of a word (learn → learning), whatever the case and the accents; "…" is a
// phrase; Japanese matches anywhere. All words have to be there.
const ACCENTS = { a: 'aàáâãäåāăą', c: 'cçćč', d: 'dďđ', e: 'eèéêëēĕėęě', g: 'gğģ', i: 'iìíîïĩīĭįı', l: 'lĺļľł', n: 'nñńņň',
  o: 'oòóôõöøōŏő', r: 'rŕŗř', s: 'sśşš', t: 'tţť', u: 'uùúûüũūŭůűų', y: 'yýÿ', z: 'zźżž' };
const BASE = new Map(Object.entries(ACCENTS).flatMap(([b, all]) => [...all].map(c => [c, b])));
const CJK = /[\u3005-\u3007\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

function pattern(word, gap) {
  let out = '';
  for (const c of word) {
    const b = BASE.get(c);
    if (b) out += `[${ACCENTS[b]}]`;
    else if (/\s/.test(c)) out += gap;
    else if (c === "'" || c === '’' || c === '‘') out += "['’‘]";
    else if (c === '-' || c === '–' || c === '‐') out += '[-‐‑–]';
    else out += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return out;
}

/** [{ re, text }] for a query. loose: the text layer of a PDF, where words are broken at the line end. */
export function terms(query) {
  const out = [];
  for (const m of query.normalize('NFKC').toLowerCase().matchAll(/["“”]([^"“”]+)["“”]|([^\s"“”]+)/g)) {
    const phrase = m[1] != null;
    let word = (m[1] ?? m[2]).trim().replace(/\s+/g, ' ');
    if (!phrase) {
      word = word.replace(/^[,.;:()]+|[,.;:()]+$/g, '');
      if (/^[a-z]{5,}$/.test(word)) word = word.replace(/ies$/, 'i').replace(/([^su])s$/, '$1').replace(/([a-z]{6})ment$/, '$1');   // constructions → construction, entrenchment → entrench
    }
    if (!word) continue;
    const start = /^[a-z0-9à-ž]/.test(word) ? '(?<![a-z0-9à-öø-ÿ])' : '';
    const rest = phrase || CJK.test(word) ? '' : '[a-z0-9à-öø-ÿ]*';       // the whole word is marked, not only its beginning
    out.push({ text: word, re: new RegExp(start + pattern(word, '\\s+') + rest, 'gi') });
  }
  return out;
}

/** Do all words stand in the text? */
export const matches = (ts, text) => ts.every(t => { t.re.lastIndex = 0; return t.re.test(text); });

/** All places of the words in a text, in order and without overlaps: [[from, to]] */
export function places(ts, text, limit = 500) {
  const all = [];
  for (const t of ts) {
    t.re.lastIndex = 0;
    for (let m; all.length < limit && (m = t.re.exec(text));) {
      if (!m[0]) { t.re.lastIndex++; continue; }
      all.push([m.index, m.index + m[0].length]);
    }
  }
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out = [];
  for (const p of all) {
    const last = out.at(-1);
    if (last && p[0] < last[1]) last[1] = Math.max(last[1], p[1]); else out.push(p);
  }
  return out;
}

/** A piece of a page around the words: [[text, marked?]] */
export function snippet(ts, text, around = 90) {
  const hits = places(ts, text, 60);
  if (!hits.length) return [[text.slice(0, 2 * around).trim(), false]];
  // the part of the page in which most different words stand together
  const kinds = hits.map(([a, b]) => ts.findIndex(t => { t.re.lastIndex = 0; return t.re.test(text.slice(a, b)); }));
  const width = CJK.test(text.slice(hits[0][0], hits[0][0] + 20)) ? around * 0.6 : around;
  let best = 0, most = 0;
  for (let i = 0; i < hits.length; i++) {
    const seen = new Set();
    for (let j = i; j < hits.length && hits[j][1] - hits[i][0] < 1.6 * width; j++) seen.add(kinds[j]);
    // the running title at the top of a page says little: a place further down is as good
    if (seen.size > most || (seen.size === most && hits[best][0] < 120 && hits[i][0] >= 120)) { most = seen.size; best = i; }
  }
  let from = Math.max(0, hits[best][0] - Math.round(width * 0.6)), to = Math.min(text.length, from + Math.round(2.2 * width));
  while (from > 0 && /[a-z0-9]/i.test(text[from - 1]) && hits[best][0] - from < 2 * width) from--;
  while (to < text.length && /[a-z0-9]/i.test(text[to]) && to - from < 4 * width) to++;
  const out = [];
  if (from > 0) out.push(['… ', false]);
  let at = from;
  for (const [a, b] of hits) {
    if (b <= from || a >= to) continue;
    out.push([text.slice(at, a), false], [text.slice(a, b), true]);
    at = b;
  }
  out.push([text.slice(at, Math.max(at, to)), false]);
  if (to < text.length) out.push([' …', false]);
  return out.filter(p => p[0]).map(([t, on]) => [t.replace(/<!--.*?-->|<[^>]{1,40}>|[*_#|]{1,}/gs, ' ').replace(/\s+/g, ' '), on]);
}
