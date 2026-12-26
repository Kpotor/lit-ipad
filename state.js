// What the screens share: the works, what is shown of them, and how the user wants to see them.
import { places } from './match.js';
import { setting } from './store.js';
import { h } from './ui.js';

export const STATUS = { unread: '未読', reading: '読書中', read: '読了' };
export const TYPES = {
  'article-journal': '雑誌論文', book: '書籍', chapter: '章', 'paper-conference': '会議論文', report: '報告書',
  thesis: '学位論文', webpage: 'Web ページ', article: 'プレプリント', dataset: 'データセット', software: 'ソフトウェア',
};

export const S = {
  works: new Map(), genres: {}, tags: [], kept: new Map(), ownMarks: new Map(), made: null,
  query: '', terms: [], genre: null, tag: new Set(), status: null, starred: false, offline: false, marked: false,
  full: new Map(), searching: false, loading: null, shown: 0, rows: [], key: null, searchId: 0, ranked: true,
};

/** Kept on the iPad: how the list is sorted and laid out, the tools of the Pencil, … */
export const UI = Object.assign({ view: 'table', sort: { col: 'authors', dir: 1 }, cols: null, widths: {}, filters: false, tab: 'about',
  theme: 'auto', size: 1, tool: 'highlight', colors: { highlight: 'yellow', underline: 'red', pen: 'red', note: 'yellow' }, width: 1.5, finger: false }, setting.get('ui', {}));
export const saveUi = () => setting.set('ui', UI);

/** Who wrote it, short: in Japanese when the work gives the names so */
export function writers(w) {
  const names = w.people_ja?.split('・') || [];
  return names.length > 2 ? `${names[0]} ほか` : names.join('・') || w.authors;
}
export const bothWays = (ja, other) => [ja, other].filter(Boolean).join(' / ');
export const cite = w => `${w.authors} (${w.year})`;
export const genreLabel = g => S.genres[g]?.label || g || '';
export const tagLabel = t => S.genres[t]?.label || S.tags.find(x => x.name === t)?.label || t;
export const pageName = p => (p.label ? `p. ${p.label}` : `PDF ${p.page}`);

export const parts = list => list.map(([text, on]) => (on ? h('mark', {}, text) : text));
export const marked = (ts, text) => {
  let at = 0;
  const out = [];
  for (const [a, b] of ts.length ? places(ts, text) : []) { out.push(text.slice(at, a), h('mark', {}, text.slice(a, b))); at = b; }
  return [...out, text.slice(at)];
};

// summaries and notes are Markdown; HTML in them is shown as text, not run
const escapeHtml = s => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
window.marked.use({ gfm: true, renderer: { html: t => { const s = t.text || t.raw || ''; return s.trim().startsWith('<!--') ? '' : escapeHtml(s); } } });
export function markdown(text) {
  const el = h('div', { class: 'md' });
  el.innerHTML = window.marked.parse(text);
  for (const a of el.querySelectorAll('a')) {
    if (/^https?:/i.test(a.getAttribute('href') || '')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; } else a.removeAttribute('href');
  }
  return el;
}

const madeAt = () => { const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)/.exec(S.made || ''); return m ? new Date(m[1], m[2] - 1, m[3], m[4], m[5]).getTime() : 0; };
/** The marks of a work: the list the PC made, or the one read here when the PDF was written in since. */
export function marksOf(w) {
  const own = S.ownMarks.get(w.key);
  return own && own.at + 120e3 > madeAt() ? own.marks : w.marks;
}
