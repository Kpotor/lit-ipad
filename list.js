// The library: the list (a table with columns to choose, or cards), sorting, filters, and the panel of one work.
import { matches, snippet } from './match.js';
import * as store from './store.js';
import { bothWays, cite, genreLabel, marked, markdown, marksOf, pageName, parts, S, saveUi, STATUS, tagLabel, TYPES, UI, writers } from './state.js';
import { $, $$, closePop, copy, h, icon, mb, pop, pressed } from './ui.js';

const enc = encodeURIComponent;
let go, openPdf, passages;                   // from app.js
export const connect = to => { ({ go, openPdf, passages } = to); };

// ---------------------------------------------------------------- columns and sorting

const collator = new Intl.Collator(['ja', 'en'], { numeric: true, sensitivity: 'base', ignorePunctuation: true });
const ORDER = { unread: 0, reading: 1, read: 2 };
// w: width (none: takes what is left), get: the text, sort: the value to sort by when it is not the text, down: the first tap sorts from the top down (dates, numbers)
export const COLS = [
  { id: 'title', label: '題名', get: w => w.title_ja || w.title || w.key },
  { id: 'authors', label: '著者', w: 140, get: writers, sort: w => w.people || w.authors },
  { id: 'year', label: '出版年', w: 72, get: w => w.year, sort: w => (w.year === 'n.d.' ? '' : w.year), down: true },
  { id: 'container', label: '誌名・書名', w: 170, get: w => w.container_ja || w.container, sort: w => w.container },
  { id: 'added', label: '追加日', w: 100, get: w => w.added, down: true },
  { id: 'updated', label: '更新日', w: 100, get: w => w.updated?.slice(0, 10), sort: w => w.updated, down: true },
  { id: 'status', label: '読書状況', w: 88, get: w => STATUS[w.status], sort: w => ORDER[w.status], cell: w => statusChip(w) },
  { id: 'star', label: '★', name: 'お気に入り', w: 46, get: w => (w.starred ? '★' : ''), sort: w => (w.starred ? 0 : ''), cls: 'star mid' },
  { id: 'marks', label: 'ハイライト', w: 92, get: w => String(marksOf(w).length || ''), sort: w => marksOf(w).length || '', down: true, cls: 'mid' },
  { id: 'cited', label: '被引用', w: 74, get: w => String(w.cited || ''), sort: w => w.cited || '', down: true, cls: 'mid' },
  { id: 'type', label: '種類', w: 96, get: w => TYPES[w.type] || w.type },
  { id: 'genre', label: 'ジャンル', w: 140, get: w => genreLabel(w.genre) },
  { id: 'tags', label: 'タグ', w: 200, get: w => w.tags.map(tagLabel).join('、') },
  { id: 'volume', label: '巻(号)', w: 78, get: w => (w.volume ? w.volume + (w.issue ? `(${w.issue})` : '') : '') },
  { id: 'pages', label: 'ページ', w: 90, get: w => w.pages },
  { id: 'publisher', label: '出版社', w: 150, get: w => w.publisher_ja || w.publisher, sort: w => w.publisher },
  { id: 'language', label: '言語', w: 60, get: w => w.language },
  { id: 'doi', label: 'DOI', w: 190, get: w => w.doi },
  { id: 'key', label: '引用キー', w: 180, get: w => w.key },
  { id: 'size', label: 'PDF の大きさ', w: 110, get: w => (w.pdf_size ? mb(w.pdf_size) : ''), sort: w => w.pdf_size || '', down: true, cls: 'mid' },
  { id: 'kept', label: 'この端末に保存', w: 130, get: w => (S.kept.has(w.pdf) ? '保存済み' : ''), sort: w => (S.kept.has(w.pdf) ? 0 : ''), cls: 'mid' },
];
const col = id => COLS.find(c => c.id === id);
/** The columns to show: those the user chose, else as many of the usual ones as there is room for */
function chosen() {
  if (UI.cols) return UI.cols;
  const room = $('#main').clientWidth || innerWidth, out = [];
  let used = 48;
  for (const id of ['title', 'authors', 'year', 'container', 'added', 'updated', 'status']) {
    used += width(col(id)) || 220;
    if (used > room && out.length > 1) break;
    out.push(id);
  }
  return out;
}
/** The room for the list has changed (a panel opened, the iPad was turned). */
export const relayout = () => { if (S.cols && chosen().join() !== S.cols.map(c => c.id).join()) draw(false); };
const statusChip = w => (w.status === 'unread' ? h('span', { class: 'muted' }, STATUS.unread) : h('span', { class: `chip st-${w.status}` }, STATUS[w.status]));

const value = (c, w) => (c.sort || c.get)(w);
const empty = v => v == null || v === '';
const byAuthor = (a, b) => collator.compare(a.people || a.title || '', b.people || b.title || '') || collator.compare(a.year, b.year) || collator.compare(a.key, b.key);
function compare(a, b) {
  const c = col(UI.sort.col) || col('authors'), [x, y] = [value(c, a), value(c, b)];
  if (empty(x) !== empty(y)) return empty(x) ? 1 : -1;                 // what is not known comes last, whichever way the list runs
  return (empty(x) ? 0 : (typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(x, y)) * UI.sort.dir) || byAuthor(a, b);
}
const byRank = () => S.ranked && S.terms.length > 0;

function sortBy(id) {
  if (id === 'rank') S.ranked = true;
  else {
    UI.sort = !byRank() && UI.sort.col === id ? { col: id, dir: -UI.sort.dir } : { col: id, dir: col(id).down ? -1 : 1 };
    S.ranked = false;
    saveUi();
  }
  draw();
}
const sortName = () => { const c = col(UI.sort.col) || col('authors'); return c.name || c.label; };
const arrow = () => icon(UI.sort.dir > 0 ? 'up' : 'down', 'arrow');

function showSort() {
  const now = id => (byRank() ? id === 'rank' : UI.sort.col === id);
  const line = (id, label) => h('button', { class: 'line', ...pressed(now(id)), onclick: () => { sortBy(id); showSort(); } }, h('span', {}, label), now(id) && id !== 'rank' ? arrow() : null);
  pop($('#sort-btn'), [h('p', { class: 'muted small' }, '選ぶと並べ替え、もう一度押すと逆の順になります'),
    h('div', { class: 'lines two' }, S.terms.length ? line('rank', '検索語との関連') : null, COLS.map(c => line(c.id, c.name || c.label)))], { cls: 'tall' });
}

function showColumns() {
  const now = new Set(chosen());
  const paint = () => {
    $('#view-kind')?.replaceChildren(...[['table', '表', 'columns'], ['cards', 'カード', 'cards']].map(([v, label, i]) => h('button', { ...pressed(UI.view === v), onclick: () => { UI.view = v; saveUi(); draw(false); paint(); } }, icon(i), label)));
    $('#view-cols')?.classList.toggle('hidden', UI.view !== 'table');
  };
  pop($('#view-btn'), [h('div', { class: 'segment', id: 'view-kind' }), h('div', { id: 'view-cols' }, h('p', { class: 'muted small' }, '表に出す項目。見出しの右端を横に引くと幅が変わります'),
    h('div', { class: 'lines two' }, COLS.map(c => h('label', { class: 'line' }, h('input', { type: 'checkbox', checked: now.has(c.id), disabled: c.id === 'title', onchange: e => {
      if (e.target.checked) now.add(c.id); else now.delete(c.id);
      UI.cols = COLS.map(x => x.id).filter(id => now.has(id));
      saveUi(); draw(false);
    } }), c.name || c.label))),
    h('button', { class: 'plain', onclick: () => { UI.cols = null; UI.widths = {}; saveUi(); draw(false); closePop(); } }, '初めの状態に戻す'))], { cls: 'tall' });
  paint();
}

// ---------------------------------------------------------------- which works

export function filtered() {
  return [...S.works.values()].filter(w => (!S.genre || w.genre === S.genre || w.tags.includes(S.genre)) && [...S.tag].every(t => w.tags.includes(t))
    && (!S.status || w.status === S.status) && (!S.starred || w.starred) && (!S.offline || S.kept.has(w.pdf)) && (!S.marked || marksOf(w).length));
}

function results() {
  let rows = filtered().map(w => ({ w, score: 0 }));
  if (S.terms.length) {
    rows = rows.flatMap(r => {
      const card = matches(S.terms, r.w.card), about = matches(S.terms, r.w.about), full = S.full.get(r.w.key);
      if (!card && !about && !full) return [];
      // the title says more than the summary, and the summary more than some page; many pages of a short text more than of a book
      r.score = (card ? 4 : 0) + (about ? 2 : 0) + (full ? Math.log2(1 + full.pages) * (0.4 + full.pages / full.of) : 0);
      r.full = full;
      r.about = about;
      return [r];
    });
  }
  return rows.sort(byRank() ? (a, b) => b.score - a.score || byAuthor(a.w, b.w) : (a, b) => compare(a.w, b.w));
}

// ---------------------------------------------------------------- the list

const CHUNK = 60;
const hit = (w, p) => h('button', { class: 'hit', onclick: e => { e.stopPropagation(); openPdf(w.key, p.page, S.query); } }, h('span', { class: 'p' }, pageName(p)), parts(p.parts));
const found = ({ w, full, about }) => (!S.terms.length ? [] : full ? [...full.found.map(p => hit(w, p)), full.pages > full.found.length ? h('div', { class: 'muted small' }, `ほか ${full.pages - full.found.length} ページ`) : null]
  : about ? [h('div', { class: 'over' }, parts(snippet(S.terms, w.about)))] : []).filter(Boolean);
const pdfButton = w => (w.pdf ? h('button', { class: `ib pdf${S.kept.has(w.pdf) ? ' kept' : ''}`, 'aria-label': `${cite(w)} の PDF を開く`, onclick: e => { e.stopPropagation(); openPdf(w.key); } }, icon('doc')) : null);
const acts = (w, cls) => ({ class: `work ${cls}${w.key === S.key ? ' on' : ''}`, tabindex: 0, 'data-key': w.key, onclick: () => go(`#/w/${enc(w.key)}`),
  onkeydown: e => { if (e.key === 'Enter' && e.target === e.currentTarget) go(`#/w/${enc(w.key)}`); } });

function card(r) {
  const { w } = r, where = [w.container_ja || w.container, w.volume && w.volume + (w.issue ? `(${w.issue})` : ''), w.pages && `pp. ${w.pages}`].filter(Boolean).join(', ');
  return h('div', acts(w, 'card-row'), pdfButton(w), h('div', { class: 'grow' },
    h('div', { class: 't' }, w.starred ? h('span', { class: 'star' }, '★ ') : null, marked(S.terms, w.title_ja || w.title || w.key)),
    h('div', { class: 'by' }, marked(S.terms, w.people_ja || w.people || w.authors || ''), ` (${w.year})`),
    where ? h('div', { class: 'in' }, marked(S.terms, where)) : null,
    h('div', { class: 'facts' }, w.status !== 'unread' ? statusChip(w) : null, h('span', {}, genreLabel(w.genre)), w.added ? h('span', {}, `追加 ${w.added}`) : null, marksOf(w).length ? h('span', {}, `ハイライト ${marksOf(w).length}`) : null),
    S.terms.length ? found(r) : h('div', { class: 'over' }, w.overview || '')));
}

const width = c => UI.widths[c.id] || c.w;
function table(cols) {
  const t = h('table', { class: 'table', style: `min-width:${cols.reduce((n, c) => n + (width(c) || 220), 48)}px` },
    h('colgroup', {}, h('col', { style: 'width:48px' }), cols.map(c => h('col', { 'data-col': c.id, style: width(c) ? `width:${width(c)}px` : null }))),
    h('thead', {}, h('tr', {}, h('th', { 'aria-label': 'PDF' }), cols.map(c => {
      const on = !byRank() && UI.sort.col === c.id;
      return h('th', { class: c.cls || '', 'aria-sort': on ? (UI.sort.dir > 0 ? 'ascending' : 'descending') : null },
        h('button', { onclick: () => sortBy(c.id) }, h('span', {}, c.label), on ? arrow() : null), h('span', { class: 'grip', onpointerdown: e => resize(e, c, t) }));
    }))), h('tbody', { id: 'rows' }));
  return t;
}
function rowsOf(r, cols) {
  const { w } = r, out = [h('tr', acts(w, ''), h('td', { class: 'mid' }, pdfButton(w)), cols.map(c => {
    if (c.id === 'title') return h('td', { class: 'title' }, h('div', { class: 't' }, w.starred ? h('span', { class: 'star' }, '★ ') : null, marked(S.terms, c.get(w))));
    return h('td', { class: c.cls || '' }, h('div', { class: 'cell' }, c.cell ? c.cell(w) : ['authors', 'container'].includes(c.id) ? marked(S.terms, c.get(w) || '') : c.get(w) || ''));
  }))], more = found(r);
  if (more.length) out.push(h('tr', { class: 'found' }, h('td', {}), h('td', { colspan: cols.length }, more)));
  return out;
}
function resize(e, c, t) {
  e.preventDefault(); e.stopPropagation();
  const th = e.target.parentElement, from = e.clientX, was = th.offsetWidth, grip = e.target, line = t.querySelector(`col[data-col="${c.id}"]`);
  grip.setPointerCapture(e.pointerId);
  grip.onpointermove = m => { UI.widths[c.id] = Math.max(44, Math.round(was + m.clientX - from)); line.style.width = `${UI.widths[c.id]}px`; };
  grip.onpointerup = grip.onpointercancel = () => { grip.onpointermove = null; saveUi(); draw(false); };
}

export function draw(toTop = true) {
  const list = $('#list'), top = toTop ? 0 : list.scrollTop || S.top || 0, side = toTop ? 0 : list.scrollLeft;
  S.rows = results();
  const n = Math.max(CHUNK, toTop ? 0 : S.shown), cols = UI.view === 'table' ? chosen().map(col).filter(Boolean) : null;
  S.cols = cols;
  $('#list-box').replaceChildren(cols ? table(cols) : h('div', { id: 'rows' }));
  S.shown = 0;
  more(n);
  if (!S.rows.length && S.works.size && !S.searching) $('#list-box').append(h('p', { class: 'none muted' }, S.query ? `「${S.query}」は見つかりませんでした。` : '条件に合う文献はありません。'));
  list.scrollTop = top; list.scrollLeft = side;
  S.top = top;
  chips();
  countLine();
  $('#sort-btn').replaceChildren(icon('sort'), h('span', { class: 'label' }, byRank() ? '関連順' : sortName()), byRank() ? '' : arrow());
  if (!$('#filters').classList.contains('hidden')) paintFilters();
}
export function more(n = CHUNK) {
  if (S.shown >= S.rows.length) return;
  $('#rows').append(...S.rows.slice(S.shown, S.shown + n).flatMap(r => (S.cols ? rowsOf(r, S.cols) : [card(r)])));
  S.shown = Math.min(S.shown + n, S.rows.length);
}

export function countLine() {
  let text = S.rows.length === S.works.size ? `${S.rows.length} 件` : `${S.rows.length} 件（全 ${S.works.size} 件）`;
  if (S.terms.length) {
    if (S.loading) text += ` · 全文を準備しています（${S.loading.done}/${S.loading.of}）`;
    else if (S.searching) text += ' · 全文を検索しています…';
  }
  $('#count').textContent = S.works.size ? text : '';
}

// ---------------------------------------------------------------- filters

const active = () => [
  S.genre && [genreLabel(S.genre), () => { S.genre = null; }], ...[...S.tag].map(t => [tagLabel(t), () => S.tag.delete(t)]), S.status && [STATUS[S.status], () => { S.status = null; }],
  S.starred && ['★', () => { S.starred = false; }], S.offline && ['保存済み', () => { S.offline = false; }], S.marked && ['ハイライトあり', () => { S.marked = false; }]].filter(Boolean);
export const clearFilters = () => { for (const [, off] of active()) off(); };

function chips() {
  const list = active();
  $('#chips').replaceChildren(...list.map(([text, off]) => h('button', { ...pressed(true), onclick: () => { off(); draw(); }, 'aria-label': `${text} の絞り込みを外す` }, text, icon('close'))),
    ...(list.length > 1 ? [h('button', { class: 'plain', onclick: () => { clearFilters(); draw(); } }, 'すべて外す')] : []));
  $('#filter-n').textContent = list.length || '';
}

export function toggleFilters(on = $('#filters').classList.contains('hidden')) {
  $('#filters').classList.toggle('hidden', !on);
  $('#filter-btn').setAttribute('aria-pressed', on);
  UI.filters = on; saveUi();
  relayout();
  if (on) paintFilters();
}
let tagQuery = '';
function paintFilters() {
  // the numbers are those of the works that meet the other conditions
  const now = filtered(), count = f => now.filter(f).length, box = $('#filters .in'), top = box.scrollTop;
  const pick = (text, n, on, act) => h('button', { class: 'line', ...pressed(on), onclick: () => { act(); draw(); if (innerWidth < 900 && !on) toggleFilters(false); } }, h('span', {}, text), n == null ? null : h('small', {}, String(n)));
  const all = [...S.works.values()], groups = new Map(), q = tagQuery.normalize('NFKC').toLowerCase();
  for (const t of S.tags) if (t.kind === 'tag') {
    const n = count(w => w.tags.includes(t.name));
    if ((n || S.tag.has(t.name)) && (!q || [t.name, t.label, ...(t.aliases || [])].some(x => x?.normalize('NFKC').toLowerCase().includes(q)))) groups.set(t.group || 'その他', [...groups.get(t.group || 'その他') || [], [t, n]]);
  }
  const part = (id, title, ...kids) => h('details', { open: UI.folded?.[id] !== true, ontoggle: e => { UI.folded = { ...UI.folded, [id]: !e.target.open }; saveUi(); } }, h('summary', {}, title), kids);
  const typing = document.activeElement?.id === 'tag-q';
  box.replaceChildren(
    part('state', '状態', h('div', { class: 'lines' }, Object.entries(STATUS).map(([k, v]) => pick(v, count(w => w.status === k), S.status === k, () => { S.status = S.status === k ? null : k; })),
      pick('★ お気に入り', count(w => w.starred), S.starred, () => { S.starred = !S.starred; }), pick('ハイライトあり', count(w => marksOf(w).length), S.marked, () => { S.marked = !S.marked; }),
      pick('この端末に保存済み', count(w => S.kept.has(w.pdf)), S.offline, () => { S.offline = !S.offline; }))),
    part('genre', 'ジャンル', h('div', { class: 'lines' }, Object.keys(S.genres).filter(g => all.some(w => w.genre === g))
      .map(g => pick(genreLabel(g), S.genre && S.genre !== g ? null : count(w => w.genre === g || w.tags.includes(g)), S.genre === g, () => { S.genre = S.genre === g ? null : g; })))),
    part('tag', 'タグ', h('input', { id: 'tag-q', type: 'search', placeholder: 'タグを探す', value: tagQuery, autocapitalize: 'off', oninput: e => { tagQuery = e.target.value; if (!e.isComposing) paintFilters(); }, oncompositionend: e => { tagQuery = e.target.value; paintFilters(); } }),
      [...groups].map(([g, list]) => [h('h4', {}, g), h('div', { class: 'lines' }, list.map(([t, n]) => pick(t.label || t.name, n, S.tag.has(t.name), () => { if (!S.tag.delete(t.name)) S.tag.add(t.name); })))])));
  box.scrollTop = top;
  if (typing) { const i = $('#tag-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}

// ---------------------------------------------------------------- one work

export const markRow = (m, open) => h('button', { class: 'hit', onclick: () => open(m) }, h('span', { class: 'p' }, pageName(m)), h('span', { class: `swatch ${m.color_name || ''}` }), m.text || (m.comment ? '' : 'ハイライト'),
  m.comment ? h('div', { class: 'note' }, m.comment) : null);
export const pageList = (d, open, first = 12) => {
  const one = p => h('button', { class: 'hit', onclick: () => open(p) }, h('span', { class: 'p' }, pageName(p)), parts(p.parts));
  const rest = d.found.slice(first), btn = rest.length ? h('button', { class: 'plain', onclick: () => btn.replaceWith(...rest.map(one)) }, `残り ${rest.length} ページを表示`) : null;
  return [...d.found.slice(0, first).map(one), ...(btn ? [btn] : [])];
};

/** APA with its italics; only those tags are taken over */
function styled(html) {
  const walk = n => (n.nodeType === 3 ? n.data : n.nodeType !== 1 ? null : /^(EM|I|SUP|SUB)$/.test(n.tagName) ? h(n.tagName.toLowerCase(), {}, [...n.childNodes].map(walk)) : [...n.childNodes].map(walk));
  return [...new DOMParser().parseFromString(html, 'text/html').body.childNodes].map(walk);
}

function about(w) {
  const link = w.doi ? `https://doi.org/${w.doi}` : w.url, fact = (label, v) => (v ? [h('dt', {}, label), h('dd', {}, v)] : null), apa = w.apa ? h('p', { class: 'apa' }, styled(w.apa)) : null;
  return [w.overview ? h('p', { class: 'overview' }, w.overview) : null,
    apa ? h('div', { class: 'cite' }, apa, h('div', { class: 'row' }, h('button', { class: 'soft', onclick: () => copy(apa.textContent, apa.innerHTML) }, icon('copy'), '文献（APA）'),
      w.cite ? h('button', { class: 'soft', onclick: () => copy(w.cite) }, icon('copy'), w.cite) : null, h('button', { class: 'soft', onclick: () => copy(`[@${w.key}]`) }, icon('copy'), '引用キー'))) : null,
    h('dl', { class: 'bib' }, fact('著者', bothWays(w.people_ja, w.people)), fact('出版年', w.year), fact('誌名・書名', w.publisher !== w.container ? bothWays(w.container_ja, w.container) : null),
      fact('巻(号)', col('volume').get(w)), fact('ページ', w.pages), fact('出版社', bothWays(w.publisher_ja, w.publisher)), fact('種類', TYPES[w.type] || w.type), fact('言語', w.language),
      fact(w.doi ? 'DOI' : 'URL', link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, w.doi || w.url) : null), fact('ジャンル', genreLabel(w.genre)),
      fact('被引用', w.cited ? `このコレクションの ${w.cited} 件` : null), fact('追加日', w.added), fact('更新日', w.updated), fact('引用キー', w.key),
      fact('PDF', w.pdf ? `${w.pdf.split('/').pop()}（${mb(w.pdf_size || 0)}${S.kept.has(w.pdf) ? '、この端末に保存済み' : ''}）` : 'なし')),
    h('div', { class: 'tags' }, [w.genre, ...w.tags].filter(Boolean).map(t => h('button', { class: 'soft', onclick: () => {
      clearFilters();
      if (S.genres[t]) S.genre = t; else S.tag = new Set([t]);
      draw(); if (innerWidth < 900) go('#/');
    } }, tagLabel(t))))];
}

export function detail(key) {
  const w = S.works.get(key), box = $('#detail'), list = $('#list'), row = k => $$('.work').find(el => el.dataset.key === k), was = !!S.key, near = key || S.key, y = row(near)?.offsetTop - list.scrollTop;
  S.key = w ? key : null;
  $('#library').classList.toggle('has-detail', !!w);
  if (was !== !!w) relayout();                      // beside the panel there is room for fewer columns
  for (const el of $$('.work')) el.classList.toggle('on', el.dataset.key === key);
  // the list is narrower or wider now: the row that was touched stays under the finger
  if (y >= 0 && y < list.clientHeight && row(near)) list.scrollTop = row(near).offsetTop - y;
  if (!w) return box.replaceChildren();
  const q = S.query, pages = h('div', {}), marks = marksOf(w), body = h('div', { class: 'body' });
  const tabs = [['about', '書誌・概要'], ['summary', 'サマリー', w.summary], ['marks', `ハイライト ${marks.length || ''}`, marks.length], ['notes', 'メモ', w.notes]].filter(t => t.length < 3 || t[2]);
  const show = id => {
    UI.tab = id; saveUi();
    for (const b of box.querySelectorAll('.segment button')) b.setAttribute('aria-pressed', b.dataset.tab === id);
    body.replaceChildren(...[id === 'summary' ? markdown(w.summary.replace(/^>\s*日本語概要[\s\S]*?(?=\n(?!>))/m, '')) : id === 'marks' ? marks.map(m => markRow(m, m => openPdf(key, m.page))) : id === 'notes' ? markdown(w.notes) : [pages, ...about(w)]].flat(3).filter(Boolean));
    box.scrollTop = 0;
  };
  box.replaceChildren(h('header', {}, h('div', { class: 'grow' }, h('h2', {}, w.starred ? h('span', { class: 'star' }, '★ ') : null, w.title_ja || w.title), w.title_ja ? h('div', { class: 'muted small' }, w.title) : null,
    h('div', { class: 'who' }, `${writers(w)} (${w.year})`, w.status !== 'unread' ? [' ', statusChip(w)] : null)), h('button', { class: 'ib', 'aria-label': '閉じる', onclick: () => go('#/') }, icon('close'))),
    w.pdf ? h('button', { class: 'read', onclick: () => openPdf(key) }, icon('doc'), 'PDF を読む') : h('p', { class: 'muted' }, 'PDF はありません'),
    h('div', { class: 'segment' }, tabs.map(([id, label]) => h('button', { 'data-tab': id, onclick: () => show(id) }, label))), body);
  show(q || !tabs.some(t => t[0] === UI.tab) ? 'about' : UI.tab);
  if (q) passages(key, q).then(d => {
    if (S.key !== key || S.query !== q || !d.total) return;
    pages.replaceChildren(h('h3', {}, `「${q}」が出てくるページ（${d.total}）`), ...pageList(d, p => openPdf(key, p.page, q)));
  });
}

export function wire() {
  $('#filter-btn').addEventListener('click', () => toggleFilters());
  $('#filters-close').addEventListener('click', () => toggleFilters(false));
  $('#sort-btn').addEventListener('click', showSort);
  $('#view-btn').addEventListener('click', showColumns);
  $('#list').addEventListener('scroll', () => { S.top = $('#list').scrollTop; }, { passive: true });
  new IntersectionObserver(es => { if (es[0].isIntersecting) more(); }, { root: $('#list'), rootMargin: '900px' }).observe($('#more'));
  if (UI.filters && innerWidth >= 1000) toggleFilters(true);
}
export const keptChanged = async () => { S.kept = await store.keptPdfs(); };
