// The iPad app: find a work, read its summary, open its PDF. The data comes from _library/ipad/ in Dropbox (made by
// `lit rebuild` on the PC, see _system/litlib/ipad.py), is kept on the iPad and searched there.
import * as dbx from './dropbox.js';
import * as store from './store.js';
import { matches, places, snippet, terms } from './match.js';

const { setting } = store;
const DATA = '_library/ipad/';
const FORMAT = 1;                       // litlib/ipad.py: FORMAT
const CHECK_EVERY = 10 * 60e3;          // look for new data when the app comes to the front and this much time has passed
const STATUS = { unread: '未読', reading: '読書中', read: '読了' };
const PDF_LIMITS = [0.5, 1, 2, 5];      // GB

const $ = s => document.querySelector(s);
const enc = encodeURIComponent;
const mb = n => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e7 ? `${Math.round(n / 1e6)} MB` : `${(n / 1e6).toFixed(1)} MB`);
const online = () => navigator.onLine !== false;

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter(k => k != null && k !== false));
  return el;
}
const pressed = on => ({ 'aria-pressed': on ? 'true' : 'false' });
const parts = list => list.map(([text, on]) => (on ? h('mark', {}, text) : text));
const marked = (ts, text) => {
  let at = 0;
  const out = [];
  for (const [a, b] of ts.length ? places(ts, text) : []) { out.push(text.slice(at, a), h('mark', {}, text.slice(a, b))); at = b; }
  return [...out, text.slice(at)];
};

// summaries and notes are Markdown; HTML in them is shown as text, not run
const escapeHtml = s => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
window.marked.use({ gfm: true, renderer: { html: t => { const s = t.text || t.raw || ''; return s.trim().startsWith('<!--') ? '' : escapeHtml(s); } } });
function markdown(text) {
  const el = h('div', { class: 'md' });
  el.innerHTML = window.marked.parse(text);
  for (const a of el.querySelectorAll('a')) {
    if (/^https?:/i.test(a.getAttribute('href') || '')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; } else a.removeAttribute('href');
  }
  return el;
}

let toastTimer;
function toast(text, ms = 4000) {
  $('#toast').textContent = text;
  $('#toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.add('hidden'), ms);
}

const S = {
  works: new Map(), genres: {}, tags: [], kept: new Map(), made: null,
  query: '', terms: [], genre: null, tag: new Set(), status: null, starred: false, offline: false, sort: 'best',
  full: new Map(), searching: false, loading: null, shown: 0, rows: [], key: null, searchId: 0,
};
const byAuthor = (a, b) => (a.people || a.title || '').localeCompare(b.people || b.title || '', 'en') || a.year.localeCompare(b.year);
const cite = w => `${w.authors} (${w.year})`;
const genreLabel = g => S.genres[g]?.label || g || '';

function screen(name) {
  for (const s of ['setup', 'library', 'reader']) $('#' + s).classList.toggle('hidden', s !== name);
}

// ---------------------------------------------------------------- the data: from Dropbox to the iPad

const sha256 = async data => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(b => b.toString(16).padStart(2, '0')).join('');
const unpack = async data => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).json();

async function readLibrary() {
  const file = await store.getFile('library.gz');
  if (!file) return false;
  const lib = await unpack(file.data);
  S.works = new Map(lib.works.map(w => [w.key, w]));
  for (const w of lib.works) {
    w.tags ||= []; w.marks ||= [];
    // what is searched while the user types; the full texts are in the worker
    w.card = [w.title, w.title_ja, w.people, w.people_ja, w.year, w.container, w.key, genreLabelOf(lib, w.genre), ...w.tags].filter(Boolean).join('\n').normalize('NFKC');
    w.about = [w.summary, w.notes, ...w.marks.map(m => `${m.text || ''} ${m.comment || ''}`)].filter(Boolean).join('\n').normalize('NFKC');
  }
  S.genres = lib.genres;
  S.tags = lib.tags;
  S.made = file.made;
  return true;
}
const genreLabelOf = (lib, g) => lib.genres[g]?.label;

const worker = new Worker(new URL('search-worker.js', import.meta.url), { type: 'module' });
worker.onmessage = ({ data }) => {
  if (data.type === 'loaded') { S.loading = data; if (S.query) countLine(); }
  else if (data.type === 'ready') { S.loading = null; if (S.query) searchFull(); else countLine(); }
  else if (data.type === 'found' && data.id === S.searchId) {
    S.searching = false;
    S.full = new Map(data.works.map(w => [w.key, w]));
    draw(false);
  } else if (data.type === 'passages') passagesAsked.get(data.id)?.(data);
  else if (data.type === 'error') { S.searching = false; countLine(); toast(`全文検索のエラー: ${data.text}`); }
};
const loadTexts = names => { if (names.length) { S.loading = { done: 0, of: names.length }; worker.postMessage({ type: 'load', names }); } };

const passagesAsked = new Map();
let asked = 0;
const ask = message => new Promise(resolve => {
  const id = ++asked;
  passagesAsked.set(id, d => { passagesAsked.delete(id); resolve(d); });
  worker.postMessage({ ...message, id });
});
const passages = (key, query) => ask({ type: 'passages', key, query });

let syncing = false;
/** Fetch what changed since the last time. The old data stays in use until the new files are complete. */
async function sync({ quiet = false } = {}) {
  if (syncing) return;
  syncing = true;
  const bar = (text, value) => { $('#sync').classList.toggle('hidden', !text); $('#sync-text').textContent = text || ''; $('#sync-bar').value = value || 0; };
  try {
    const manifest = JSON.parse(new TextDecoder().decode((await dbx.download(DATA + 'manifest.json')).data));
    if (manifest.format !== FORMAT) throw new Error('データの形式が新しくなっています。アプリを開き直してください');
    const files = [manifest.library, ...manifest.texts], old = [];
    let changed = [];
    for (const f of files) if ((await store.getFile(f.file))?.sha256 !== f.sha256) changed.push(f);
    const all = changed.reduce((s, f) => s + f.size, 0), sofar = new Map();
    const show = () => { const n = [...sofar.values()].reduce((a, b) => a + b, 0); bar(`文献データを受け取っています（${mb(n)} / ${mb(all)}）`, n / all); };
    if (changed.length && (!quiet || all > 3e6)) show();
    const got = [];
    const next = async () => {
      for (let f; (f = changed.shift());) {
        const { data } = await dbx.download(DATA + f.file, n => { sofar.set(f.file, n); if (!$('#sync').classList.contains('hidden')) show(); });
        // the PC's Dropbox may still be sending: a file that is not the one of the manifest is left for the next time
        if (await sha256(data) !== f.sha256) { old.push(f.file); continue; }
        await store.putFile(f.file, { sha256: f.sha256, data, made: manifest.made });
        got.push(f.file);
        if (f.file === 'library.gz') { await readLibrary(); route(); }       // the list is there before the full texts are
      }
    };
    await Promise.all([next(), next(), next(), next()]);
    const wanted = new Set(files.map(f => f.file));
    for (const name of await store.fileNames()) if (!wanted.has(name)) await store.dropFile(name);
    loadTexts(got.filter(n => n.startsWith('text-')));
    setting.set('checked', Date.now());
    if (old.length) toast('PC の Dropbox がまだ同期の途中です。しばらくしてから「更新」してください', 6000);
    else if (!quiet) toast(got.length ? '文献データを更新しました' : '文献データは最新です');
  } catch (e) {
    if (e instanceof dbx.NeedLogin && !quiet) return showSetup(e.message);
    if (e.missing) return showSetup('指定したフォルダに文献データ（_library/ipad）がありません。フォルダの名前と、PC の Dropbox の同期を確かめてください');
    if (!quiet || !S.works.size) toast(e.message, 6000);
  } finally {
    syncing = false;
    bar('');
    countLine();
  }
}

const autoSync = () => { if (S.works.size && online() && dbx.loggedIn() && Date.now() - setting.get('checked', 0) > CHECK_EVERY) sync({ quiet: true }); };

// ---------------------------------------------------------------- the list

let typing;
function setQuery(q, wait = 350) {
  q = q.trim();
  if (q === S.query) return;
  S.query = q;
  S.terms = terms(q);
  S.full = new Map();
  clearTimeout(typing);
  S.searching = !!S.terms.length;
  if (S.terms.length) typing = setTimeout(searchFull, wait);
  draw();
}
function searchFull() {
  if (!S.terms.length) return;
  S.searching = true;
  worker.postMessage({ type: 'search', id: ++S.searchId, query: S.query });
  countLine();
}

function filtered() {
  return [...S.works.values()].filter(w => (!S.genre || w.genre === S.genre || w.tags.includes(S.genre)) && [...S.tag].every(t => w.tags.includes(t))
    && (!S.status || w.status === S.status) && (!S.starred || w.starred) && (!S.offline || S.kept.has(w.pdf)));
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
  const sort = S.sort === 'best' && !S.terms.length ? 'author' : S.sort;
  const order = { best: (a, b) => b.score - a.score || byAuthor(a.w, b.w), author: (a, b) => byAuthor(a.w, b.w),
    new: (a, b) => b.w.year.localeCompare(a.w.year) || byAuthor(a.w, b.w), added: (a, b) => (b.w.added || '').localeCompare(a.w.added || '') || byAuthor(a.w, b.w) }[sort];
  return rows.sort(order);
}

const hit = (w, p) => h('button', { class: 'hit', onclick: e => { e.stopPropagation(); openPdf(w.key, p.page, S.query); } },
  h('span', { class: 'p' }, p.label ? `p. ${p.label}` : `PDF ${p.page}`), parts(p.parts));

function row(r) {
  const { w, full } = r;
  const el = h('div', { class: 'work' + (w.key === S.key ? ' on' : ''), role: 'button', tabindex: 0, 'data-key': w.key,
    onclick: () => go(`#/w/${enc(w.key)}`), onkeydown: e => { if (e.key === 'Enter' && e.target === el) go(`#/w/${enc(w.key)}`); } },
    h('div', { class: 't' }, w.starred ? h('span', { class: 'star' }, '★ ') : null, marked(S.terms, w.title_ja || w.title || w.key)),
    h('div', { class: 'by' }, marked(S.terms, cite(w)), ` · ${genreLabel(w.genre)}`, w.status !== 'unread' ? h('span', { class: 'dot' }, STATUS[w.status]) : null,
      S.kept.has(w.pdf) ? h('span', { class: 'dot' }, '保存済み') : null));
  if (!S.terms.length) el.append(h('div', { class: 'over' }, w.overview || ''));
  else if (full) {
    el.append(...full.found.map(p => hit(w, p)));
    if (full.pages > full.found.length) el.append(h('div', { class: 'by' }, `ほか ${full.pages - full.found.length} ページ`));
  } else if (r.about) el.append(h('div', { class: 'over' }, parts(snippet(S.terms, w.about))));
  return el;
}

function draw(toTop = true) {
  S.rows = results();
  S.shown = toTop ? 0 : Math.max(0, S.shown - 50);
  const n = S.shown + 50;
  $('#rows').replaceChildren(...S.rows.slice(0, n).map(row));
  S.shown = Math.min(n, S.rows.length);
  if (toTop) $('#list').scrollTop = 0;
  chips();
  countLine();
}
function more() {
  if (S.shown >= S.rows.length) return;
  $('#rows').append(...S.rows.slice(S.shown, S.shown + 50).map(row));
  S.shown = Math.min(S.shown + 50, S.rows.length);
}

function countLine() {
  let text = `${S.rows.length} 件`;
  if (S.terms.length) {
    if (S.loading) text += ` · 全文を準備しています（${S.loading.done}/${S.loading.of}）`;
    else if (S.searching) text += ' · 全文を検索しています…';
  }
  $('#count').textContent = S.works.size ? text : '';
}

function chips() {
  const chip = (text, off) => h('button', { ...pressed(true), onclick: () => { off(); draw(); }, 'aria-label': `${text} の絞り込みを外す` }, `${text} ✕`);
  $('#chips').replaceChildren(...[
    S.genre && chip(genreLabel(S.genre), () => { S.genre = null; }), ...[...S.tag].map(t => chip(tagLabel(t), () => S.tag.delete(t))),
    S.status && chip(STATUS[S.status], () => { S.status = null; }), S.starred && chip('★', () => { S.starred = false; }),
    S.offline && chip('保存済み', () => { S.offline = false; })].filter(Boolean));
}
const tagLabel = t => S.genres[t]?.label || S.tags.find(x => x.name === t)?.label || t;

function showFilters() {
  const box = $('#filters');
  const paint = () => {
    // the numbers are those of the works that meet the other conditions
    const now = filtered(), count = f => now.filter(f).length;
    const pick = (text, n, on, act) => h('button', { ...pressed(on), onclick: () => { act(); draw(); paint(); } }, text, n == null ? null : h('small', {}, String(n)));
    const all = [...S.works.values()], groups = new Map();
    for (const t of S.tags) if (t.kind === 'tag') {
      const n = count(w => w.tags.includes(t.name));
      if (n || S.tag.has(t.name)) groups.set(t.group || 'その他', [...groups.get(t.group || 'その他') || [], [t, n]]);
    }
    const top = box.scrollTop;
    box.replaceChildren(h('div', { class: 'head' }, h('h2', {}, `絞り込み（${now.length} 件）`), h('button', { onclick: () => box.close() }, '閉じる')),
      h('div', { class: 'in' },
        h('h3', {}, '状態'), h('div', { class: 'pick' },
          Object.entries(STATUS).map(([k, v]) => pick(v, count(w => w.status === k), S.status === k, () => { S.status = S.status === k ? null : k; })),
          pick('★', count(w => w.starred), S.starred, () => { S.starred = !S.starred; }),
          pick('この端末に保存済み', count(w => S.kept.has(w.pdf)), S.offline, () => { S.offline = !S.offline; })),
        h('h3', {}, 'ジャンル'), h('div', { class: 'pick' }, Object.keys(S.genres).filter(g => all.some(w => w.genre === g))
          .map(g => pick(genreLabel(g), S.genre && S.genre !== g ? null : count(w => w.genre === g || w.tags.includes(g)), S.genre === g, () => { S.genre = S.genre === g ? null : g; }))),
        [...groups].map(([g, list]) => [h('h3', {}, `タグ: ${g}`), h('div', { class: 'pick' }, list.map(([t, n]) =>
          pick(t.label || t.name, n, S.tag.has(t.name), () => { if (!S.tag.delete(t.name)) S.tag.add(t.name); })))])));
    box.scrollTop = top;
  };
  paint();
  box.showModal();
}

// ---------------------------------------------------------------- one work

const markRow = (w, m, open) => h('button', { class: 'hit', onclick: () => open(m.page) }, h('span', { class: 'p' }, m.label ? `p. ${m.label}` : `PDF ${m.page}`),
  h('span', { class: `swatch ${m.color_name || ''}` }), m.text || '', m.comment ? h('div', { class: 'muted' }, `メモ: ${m.comment}`) : null);

function detail(key) {
  const w = S.works.get(key), box = $('#detail');
  S.key = w ? key : null;
  $('#library').classList.toggle('has-detail', !!w);
  for (const el of document.querySelectorAll('.work')) el.classList.toggle('on', el.dataset.key === key);
  if (!w) return box.replaceChildren(h('p', { class: 'muted' }, S.works.size ? '文献を選ぶと、概要とハイライトがここに出ます。' : ''));
  const q = S.query, found = h('div', {});
  const kept = S.kept.has(w.pdf);
  box.replaceChildren(h('div', {},
    h('button', { class: 'plain only-narrow', onclick: () => go('#/') }, '‹ 一覧'),
    h('h2', {}, w.title_ja || w.title), w.title_ja ? h('div', { class: 'muted' }, w.title) : null,
    h('div', {}, w.people_ja || w.people || '', ` (${w.year})`), h('div', { class: 'muted' }, w.container || ''),
    h('div', { class: 'top' },
      w.pdf ? h('button', { onclick: () => openPdf(key) }, 'PDF を読む') : h('span', { class: 'muted' }, 'PDF はありません'),
      w.pdf ? h('span', { class: 'muted small' }, kept ? 'この端末に保存済み' : `${mb(w.pdf_size || 0)}`) : null,
      h('span', { class: 'dot' }, STATUS[w.status]), w.starred ? h('span', { class: 'star' }, '★') : null),
    h('div', { class: 'tags' }, [w.genre, ...w.tags].filter(Boolean).map(t => h('button', { onclick: () => {
      if (S.genres[t]) S.genre = t; else S.tag = new Set([t]);
      go('#/'); draw();
    } }, tagLabel(t)))),
    w.overview ? h('p', {}, w.overview) : null, found,
    w.marks.length ? [h('h3', {}, `ハイライト（${w.marks.length}）`), w.marks.map(m => markRow(w, m, page => openPdf(key, page)))] : null,
    w.notes ? [h('h3', {}, 'メモ'), markdown(w.notes)] : null,
    // the overview stands above already
    w.summary ? markdown(w.summary.replace(/^>\s*日本語概要[\s\S]*?(?=\n(?!>))/m, '')) : null,
    w.pdf ? [h('h3', {}, 'ハイライトを付けるとき'),
      h('p', { class: 'small' }, 'このアプリは PDF を読むだけです。「ファイル」アプリの Dropbox で次の PDF を開いて付けると、PC に戻ったときに一覧へ入ります。長押しでコピーできます。'),
      h('div', { class: 'where' }, w.pdf)] : null));
  box.scrollTop = 0;
  if (q) passages(key, q).then(d => {
    if (S.key !== key || S.query !== q || !d.total) return;
    found.replaceChildren(h('h3', {}, `「${q}」が出てくるページ（${d.total}）`), ...pageList(d, p => openPdf(key, p.page, q)));
  });
}
const pageList = (d, open, first = 12) => {
  const one = p => h('button', { class: 'hit', onclick: () => open(p) }, h('span', { class: 'p' }, p.label ? `p. ${p.label}` : `PDF ${p.page}`), parts(p.parts));
  const rest = d.found.slice(first), btn = rest.length ? h('button', { class: 'plain', onclick: () => btn.replaceWith(...rest.map(one)) }, `残り ${rest.length} ページを表示`) : null;
  return [...d.found.slice(0, first).map(one), ...(btn ? [btn] : [])];
};

// ---------------------------------------------------------------- the PDF

/** From the iPad when the copy is current, else from Dropbox (and kept). */
async function pdfData(w, onProgress) {
  const kept = S.kept.has(w.pdf) ? await store.getPdf(w.pdf) : null;
  if (kept) {
    store.touchPdf(w.pdf, kept.size);
    if (!online() || !dbx.loggedIn()) return kept.data;
    const now = await Promise.race([dbx.revision(w.pdf).catch(() => null), new Promise(r => setTimeout(r, 2500, null))]);
    if (!now || now === kept.rev) return kept.data;          // else: a highlight was made in it, or it was replaced
  }
  try {
    const { data, rev } = await dbx.download(w.pdf, onProgress);
    try {
      await store.putPdf(w.pdf, rev || await dbx.revision(w.pdf), data);
      await store.trimPdfs(setting.get('limit', 2) * 1e9, w.pdf);
      S.kept = await store.keptPdfs();
    } catch { toast('空き容量が足りないため、この PDF は端末に保存していません'); }
    return data;
  } catch (e) {
    if (kept) return kept.data;
    throw e.missing ? new Error('PDF が見つかりません。PC で整理したあとなら、設定の「更新」を押してからもう一度開いてください') : e;
  }
}

const R = { viewer: null, key: null, labels: null, tab: 'marks', query: '', opening: 0 };
const openPdf = (key, page = null, query = '') => { R.query = query; go(`#/r/${enc(key)}${page ? `/${page}` : ''}`); };

function readerMessage(...kids) {
  $('#rd-msg').classList.toggle('hidden', !kids.length);
  $('#rd-msg').replaceChildren(...kids);
}

function closePdf() {
  R.opening++;
  R.viewer?.close();
  R.viewer = null;
  R.key = null;
  readerMessage();
}

async function reader(key, page) {
  const w = S.works.get(key);
  if (!w?.pdf) return go('#/', true);
  screen('reader');
  if (R.key === key && R.viewer) { if (page) jump(page); return; }
  closePdf();
  const turn = R.opening;
  R.key = key;
  R.labels = null;
  $('#rd-title').textContent = `${cite(w)} ${w.title_ja || w.title}`;
  $('#rd-page').textContent = '';
  R.tab = R.query ? 'found' : w.marks.length ? 'marks' : 'toc';
  side(!!R.query && innerWidth >= 900);
  const bar = h('progress', { max: 1, value: 0 }), text = h('p', {}, 'PDF を開いています…');
  readerMessage(text, bar);
  try {
    const data = await pdfData(w, n => { text.textContent = `PDF を受け取っています（${mb(n)}${w.pdf_size ? ` / ${mb(w.pdf_size)}` : ''}）`; bar.value = Math.min(1, n / (w.pdf_size || 1e7)); });
    const { Viewer } = await import('./viewer.js');
    if (turn !== R.opening) return;
    const viewer = R.viewer = new Viewer($('#pdf'), {
      page: n => { if (R.viewer === viewer) { pageLine(); setting.set(`at.${key}`, n); } },
      error: (e, n) => toast(`${n} ページを表示できません: ${e.message}`),
    });
    const [from, to] = w.pdf_pages || [1, null];
    await viewer.open(data, { page: page || setting.get(`at.${key}`) || from, from, to });
    if (turn !== R.opening) return;
    readerMessage();
    viewer.setTerms(terms(R.query));
    if (R.query && page) viewer.showMark(page);
    paintSide();
    // the printed pages: those of the full text, and for pages without text those counted from the first one
    const own = w.page_labels === 'pdf' ? await viewer.doc.getPageLabels() : null;
    const { labels } = await ask({ type: 'labels', key });
    if (turn !== R.opening) return;
    R.labels = own || [];
    for (const [n, label] of labels) R.labels[n - 1] = label;
    pageLine();
  } catch (e) {
    if (turn !== R.opening) return;
    readerMessage(h('p', {}, e.message), e instanceof dbx.NeedLogin ? h('button', { onclick: () => showSetup('') }, 'ログインの画面へ') : h('button', { onclick: () => { closePdf(); reader(key, page); } }, 'もう一度'));
  }
}

function printed(n) {
  const off = S.works.get(R.key)?.page_offset;
  return R.labels?.[n - 1] || (off != null && n + off > 0 ? String(n + off) : '');
}
function pageLine() {
  const n = R.viewer.current, label = printed(n);
  $('#rd-page').textContent = `${label ? `p. ${label}　` : ''}${n} / ${R.viewer.doc?.numPages ?? ''}`;
}
function jump(n) {
  R.viewer.goTo(n);
  if (R.query) R.viewer.showMark(n);
  if (innerWidth < 900) side(false);
}
function askPage() {
  const v = R.viewer;
  if (!v?.doc) return;
  const has = !!printed(v.to) || !!R.labels?.some(Boolean);
  const answer = prompt(has ? '印刷ページ（PDF のページで指定するときは #12）' : 'ページ', '');
  if (!answer) return;
  const text = answer.normalize('NFKC').trim();
  let n = null;
  if (has && !text.startsWith('#')) for (let i = v.from; i <= v.to && n == null; i++) if (printed(i).toLowerCase() === text.toLowerCase()) n = i;
  n ??= has && !text.startsWith('#') ? null : parseInt(text.replace('#', ''), 10);
  if (n >= v.from && n <= v.to) v.goTo(n); else toast(`${text} ページはありません`);
}

function side(on) {
  $('#rd-side').classList.toggle('hidden', !on);
  $('#rd-side-btn').setAttribute('aria-pressed', on);
  if (on) paintSide();
}
async function paintSide() {
  if ($('#rd-side').classList.contains('hidden')) return;
  const w = S.works.get(R.key), body = $('#rd-body'), tab = R.tab, key = R.key;
  for (const b of document.querySelectorAll('#rd-tabs button')) b.setAttribute('aria-pressed', b.dataset.tab === tab);
  body.scrollTop = 0;
  if (tab === 'found') {
    const input = h('input', { type: 'search', value: R.query, placeholder: 'この文献の中を検索', enterkeyhint: 'search', autocapitalize: 'off', 'aria-label': 'この文献の中を検索' }), list = h('div', {});
    const run = async () => {
      R.query = input.value.trim();
      R.viewer?.setTerms(terms(R.query));
      const d = R.query ? await passages(key, R.query) : null;
      if (R.key !== key || !list.isConnected) return;
      list.replaceChildren(...(d ? [h('p', { class: 'muted small' }, S.loading ? '全文を準備しています。少し待ってから検索してください' : `${d.total} ページ`), ...pageList(d, p => jump(p.page), 40)] : []));
    };
    body.replaceChildren(h('form', { onsubmit: e => { e.preventDefault(); input.blur(); run(); } }, input, h('button', {}, '検索')), list);
    run();
  } else if (tab === 'marks') {
    body.replaceChildren(...(w.marks.length ? w.marks.map(m => markRow(w, m, jump)) : [h('p', { class: 'muted' }, 'ハイライトはまだありません')]));
  } else if (tab === 'about') {
    body.replaceChildren(h('p', {}, w.overview || ''), markdown(w.summary || ''));
  } else {
    const list = R.viewer?.doc ? await R.viewer.outline() : [];
    if (R.key !== key || R.tab !== 'toc') return;
    body.replaceChildren(...(list.length ? list.map(o => h('button', { class: 'toc', style: `padding-left:${8 + 14 * o.depth}px`, disabled: o.page == null, onclick: () => jump(o.page) }, o.title))
      : [h('p', { class: 'muted' }, R.viewer?.doc ? 'この PDF には目次がありません' : '')]));
  }
}

// ---------------------------------------------------------------- setup and settings

function showSetup(message = '') {
  screen('setup');
  $('#set-key').value ||= setting.get('appKey', '');
  $('#set-folder').value ||= setting.get('folder', '');
  $('#set-stay').checked = setting.get('stay', false);
  $('#setup-msg').textContent = message;
  $('#setup-back').classList.toggle('hidden', !S.works.size);
}
/** A link with the app key and the folder, so that they need not be typed: …/#setup?key=…&folder=… */
function setupLink() {
  if (!location.hash.startsWith('#setup')) return;
  const p = new URLSearchParams(location.hash.split('?')[1]);
  if (!dbx.configured()) { $('#set-key').value = p.get('key') || ''; $('#set-folder').value = p.get('folder') || ''; }
  if (dbx.loggedIn()) history.replaceState(null, '', location.pathname + '#/');
}
function takeSetup() {
  const folder = '/' + $('#set-folder').value.trim().replace(/^\/+|\/+$/g, '');
  setting.set('appKey', $('#set-key').value.trim());
  setting.set('folder', folder);
  setting.set('stay', $('#set-stay').checked);
}
async function loggedInNow() {
  navigator.storage?.persist?.();          // iPadOS does not clear the data of an app on the Home Screen, as a rule; this asks for it
  screen('library');
  await sync();
  route();
}

/** Keep the PDFs of the works in the list on the iPad, one after the other. */
let saving = null;
async function keepShown(line) {
  const list = [...new Map(S.rows.map(r => r.w).filter(w => w.pdf && !S.kept.has(w.pdf)).map(w => [w.pdf, w])).values()];
  const size = list.reduce((s, w) => s + (w.pdf_size || 0), 0), used = [...S.kept.values()].reduce((s, f) => s + f.size, 0), limit = setting.get('limit', 2) * 1e9;
  if (!list.length) return toast('一覧の PDF はすべて保存済みです');
  if (used + size > limit) return toast(`${mb(size)} あり、上限（${mb(limit)}）を超えます。上限を上げるか、一覧を絞り込んでください`, 7000);
  if (!confirm(`一覧にある ${list.length} 件の PDF（${mb(size)}）を、この端末に保存しますか？`)) return;
  const job = saving = {};
  let n = 0;
  try {
    for (const w of list) {
      if (saving !== job) break;
      line.textContent = `保存しています（${++n} / ${list.length}）: ${cite(w)}`;
      try { await pdfData(w); } catch (e) { if (e instanceof dbx.NeedLogin || e instanceof dbx.Offline) throw e; toast(`${cite(w)}: ${e.message}`); }
    }
    line.textContent = saving === job ? `${n} 件を保存しました` : '途中で止めました';
  } catch (e) { line.textContent = `${n - 1} 件まで保存しました。${e.message}`; }
  if (saving === job) saving = null;
  draw(false);
}

async function showSettings() {
  const box = $('#settings');
  S.kept = await store.keptPdfs();
  const used = [...S.kept.values()].reduce((s, f) => s + f.size, 0), line = h('p', { class: 'muted small', role: 'status' });
  const made = S.made?.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d).*/, '$1-$2-$3 $4:$5');
  box.replaceChildren(h('div', { class: 'head' }, h('h2', {}, '設定'), h('button', { onclick: () => box.close() }, '閉じる')), h('div', { class: 'in' },
    h('h3', {}, '文献データ'), h('p', {}, `${S.works.size} 件。PC が ${made || '—'} に作ったデータです。`),
    h('div', { class: 'row' }, h('button', { onclick: () => { box.close(); sync(); } }, '更新'),
      h('button', { class: 'plain', onclick: () => { box.close(); showSetup(); } }, dbx.loggedIn() ? 'ログインの設定' : 'Dropbox にログイン')),
    h('h3', {}, 'この端末に保存した PDF'), h('p', {}, `${S.kept.size} 件、${mb(used)}。開いた PDF は自動で保存され、通信がなくても読めます。上限を超えると、長く開いていないものから消えます。`),
    h('div', { class: 'row' }, h('label', {}, '上限 ', h('select', { onchange: e => setting.set('limit', Number(e.target.value)) },
      PDF_LIMITS.map(g => h('option', { value: g, selected: g === setting.get('limit', 2) }, `${g} GB`)))),
      h('button', { class: 'plain', onclick: () => keepShown(line) }, `一覧の ${S.rows.length} 件を保存`),
      h('button', { class: 'plain', onclick: async () => {
        if (!S.kept.size || !confirm('この端末に保存した PDF を消しますか？ Dropbox の PDF は消えません。')) return;
        saving = null;
        for (const p of S.kept.keys()) await store.dropPdf(p);
        S.kept = new Map(); draw(false); showSettings();
      } }, '保存した PDF を消す')), line,
    h('h3', {}, 'この端末から消す'), h('p', {}, 'ログアウトして、文献データと PDF をこの端末からすべて消します。Dropbox のファイルは変わりません。'),
    h('button', { class: 'danger', onclick: async () => {
      if (!confirm('ログアウトして、この端末のデータをすべて消しますか？')) return;
      saving = null;
      await dbx.logout();
      await store.clearAll();
      location.replace(location.pathname);
    } }, 'ログアウトして消す')));
  if (!box.open) box.showModal();
}

// ---------------------------------------------------------------- where we are (#/ list, #/w/<key> work, #/r/<key>/<page> PDF)

const go = (hash, replace = false) => { if (replace) history.replaceState(null, '', hash), route(); else if (location.hash === hash) route(); else location.hash = hash; };

function route() {
  setupLink();
  const [, kind, key, page] = location.hash.split('/').map(decodeURIComponent);
  if (!S.works.size) { if (!dbx.configured() || !dbx.loggedIn()) showSetup(); else screen('library'); return; }
  if (kind === 'r' && S.works.has(key)) return reader(key, Number(page) || null);
  if (R.key) closePdf();
  screen('library');
  if (!$('#rows').childElementCount || S.kept !== S.keptDrawn) { S.keptDrawn = S.kept; draw(false); }
  detail(kind === 'w' ? key : null);
}

function wire() {
  $('#q').addEventListener('input', e => setQuery(e.target.value));
  $('#q').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { setQuery(e.target.value, 0); e.target.blur(); } });
  $('#sort').addEventListener('change', e => { S.sort = e.target.value; draw(); });
  $('#filter-btn').addEventListener('click', showFilters);
  $('#settings-btn').addEventListener('click', showSettings);
  for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); });
  new IntersectionObserver(es => { if (es[0].isIntersecting) more(); }, { root: $('#list'), rootMargin: '600px' }).observe($('#more'));

  $('#rd-back').addEventListener('click', () => { const key = R.key; go(key ? `#/w/${enc(key)}` : '#/'); });
  $('#rd-page').addEventListener('click', askPage);
  $('#rd-minus').addEventListener('click', () => R.viewer?.zoom(1 / 1.2));
  $('#rd-plus').addEventListener('click', () => R.viewer?.zoom(1.2));
  $('#rd-fit').addEventListener('click', () => R.viewer?.fitWidth());
  $('#rd-side-btn').addEventListener('click', () => side($('#rd-side').classList.contains('hidden')));
  $('#rd-tabs').addEventListener('click', e => { if (e.target.dataset.tab) { R.tab = e.target.dataset.tab; paintSide(); } });

  const failed = e => { $('#setup-msg').textContent = e.message; };
  $('#setup-form').addEventListener('submit', e => { e.preventDefault(); takeSetup(); dbx.loginUrl({ stay: setting.get('stay') }).then(u => location.assign(u), failed); });
  $('#by-hand').addEventListener('click', () => {
    if (!$('#setup-form').reportValidity()) return;
    takeSetup();
    const tab = window.open('', '_blank');      // now, during the tap: later the iPad would block it
    dbx.loginUrl({ byHand: true, stay: setting.get('stay') }).then(u => { if (tab) { tab.opener = null; tab.location = u; } else location.assign(u); $('#code-box').classList.remove('hidden'); }, failed);
  });
  $('#code-ok').addEventListener('click', () => dbx.finishLogin($('#code').value).then(() => { $('#code').value = ''; $('#code-box').classList.add('hidden'); return loggedInNow(); }).catch(failed));
  $('#setup-back').addEventListener('click', () => { screen('library'); route(); });

  addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoSync(); });
  addEventListener('keydown', e => {
    if (e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey) return;
    if (e.key === '/' && !$('#library').classList.contains('hidden')) { e.preventDefault(); $('#q').focus(); }
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { if (R.key) $('#rd-back').click(); else go('#/'); }
  });
}

async function start() {
  wire();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const q = new URLSearchParams(location.search);
  S.kept = await store.keptPdfs().catch(() => new Map());
  if (await readLibrary().catch(() => false)) loadTexts((await store.fileNames()).filter(n => n.startsWith('text-')));
  if (q.has('code') || q.has('error')) {                 // back from Dropbox
    history.replaceState(null, '', location.pathname + '#/');
    if (q.has('error')) return showSetup('Dropbox で許可されませんでした');
    try { await dbx.finishLogin(q.get('code'), q.get('state')); } catch (e) { return showSetup(e.message); }
    return loggedInNow();
  }
  route();
  if (!S.works.size && dbx.configured() && dbx.loggedIn()) await sync();
  else autoSync();
}
start();
