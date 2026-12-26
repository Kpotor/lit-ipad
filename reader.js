// The reading screen: the PDF, the tools of the Pencil, the panel at the side.
import * as dbx from './dropbox.js';
import { markRow, pageList } from './list.js';
import { COLOR_NAMES, colorName, COLORS, css, INKS, MARKUP, Marks } from './marks.js';
import { terms } from './match.js';
import { Pencil } from './pencil.js';
import * as saver from './saver.js';
import { cite, markdown, S, saveUi, UI } from './state.js';
import * as store from './store.js';
import { letters, lines, selected } from './textpick.js';
import { $, $$, closePop, copy, h, icon, mb, online, pop, pressed, replace, toast } from './ui.js';
import { Viewer } from './viewer.js';

const { setting } = store, enc = encodeURIComponent;
let go, ask, passages, login, marksRead;                       // from app.js
export const connect = to => { ({ go, ask, passages, login, marksRead } = to); };

export const R = { viewer: null, key: null, labels: null, tab: 'marks', query: '', opening: 0, trail: [] };
export const openPdf = (key, page = null, query = '') => { R.query = query; go(`#/r/${enc(key)}${page ? `/${page}` : ''}`); };

// ---------------------------------------------------------------- opening and closing

/** From the iPad when the copy is current, else from Dropbox (and kept). */
export async function pdfData(w, onProgress) {
  const kept = S.kept.has(w.pdf) ? await store.getPdf(w.pdf) : null;
  if (kept) {
    store.touchPdf(w.pdf, kept.size);
    if (!online() || !dbx.loggedIn()) return kept.data;
    const now = await Promise.race([dbx.revision(w.pdf).catch(() => null), new Promise(r => setTimeout(r, 2500, null))]);
    if (!now || now === kept.rev) return kept.data;          // else: the PC wrote in it, or it was replaced
  }
  try {
    const { data, rev } = await dbx.download(w.pdf, onProgress);
    try {
      await store.putPdf(w.pdf, rev || await dbx.revision(w.pdf), data);
      await store.trimPdfs(setting.get('limit', 2) * 1e9, new Set([w.pdf, ...saver.waitingPaths()]));
      S.kept = await store.keptPdfs();
    } catch { toast('空き容量が足りないため、この PDF は端末に保存していません'); }
    return data;
  } catch (e) {
    if (kept) return kept.data;
    throw e.missing ? new Error('PDF が見つかりません。PC で整理したあとなら、設定の「更新」を押してからもう一度開いてください') : e;
  }
}

function message(...kids) {
  $('#rd-msg').classList.toggle('hidden', !kids.length);
  $('#rd-msg').replaceChildren(...kids);
}

export function close() {
  const { viewer, path, key } = R;
  if (viewer && path && R.wrote) { rememberMarks(key, viewer).finally(() => { viewer.close(); marksRead(key); }); saver.send(path); } else viewer?.close();
  R.pencil?.close();
  R.opening++;
  Object.assign(R, { viewer: null, pencil: null, key: null, path: null, trail: [], wrote: false });
  closePop();
  $('#rd-pick').classList.add('hidden'); $('#rd-return').classList.add('hidden');
  message();
}

export async function show(key, page) {
  const w = S.works.get(key);
  if (!w?.pdf) return go('#/', true);
  if (R.key === key && R.viewer) { if (page) jump(page); return; }
  close();
  const turn = R.opening;
  Object.assign(R, { key, path: w.pdf, labels: null, tab: R.query ? 'found' : R.tab === 'found' ? 'marks' : R.tab });
  $('#rd-title').textContent = `${cite(w)} ${w.title_ja || w.title}`;
  $('#rd-page').textContent = '';
  side(!!R.query && innerWidth >= 1000);
  paintTools(); paintSave();
  const bar = h('progress', { max: 1, value: 0 }), text = h('p', {}, 'PDF を開いています…');
  message(text, bar);
  try {
    const waiting = { ...saver.waiting(w.pdf) };           // before the file: a change that reaches it in between is then there twice, not missing
    const data = await pdfData(w, n => { text.textContent = `PDF を受け取っています（${mb(n)}${w.pdf_size ? ` / ${mb(w.pdf_size)}` : ''}）`; bar.value = Math.min(1, n / (w.pdf_size || 1e7)); });
    if (turn !== R.opening) return;
    saver.sizeIs(w.pdf, data.byteLength);
    const marks = new Marks({
      want: (id, wish) => { R.wrote = true; saver.want(w.pdf, key, id, wish).catch(() => toast('端末の空き容量が足りないため、書き込みを保存できませんでした', 8000)); },
      change: pages => { viewer.refresh(pages); paintTools(); marksChanged(); },
    }, waiting);
    const viewer = R.viewer = new Viewer($('#pdf'), marks, {
      page: n => { if (R.viewer === viewer) { pageLine(); setting.set(`at.${key}`, n); } },
      error: (e, n) => toast(`${n} ページを表示できません: ${e.message}`),
      tap,
    });
    R.pencil = new Pencil(viewer, { finger: () => UI.finger, tool: toolNow, on: { tap, note: newNote } });
    const [from, to] = w.pdf_pages || [1, null];
    await viewer.open(data, { page: page || setting.get(`at.${key}`) || from, from, to });
    if (turn !== R.opening) return;
    message();
    viewer.setTerms(terms(R.query));
    if (R.query && page) viewer.showFound(page);
    paintSide(); paintTools();
    // the printed pages: those of the full text, and for pages without text those counted from the first one
    const own = w.page_labels === 'pdf' ? await viewer.doc.getPageLabels() : null;
    const { labels } = await ask({ type: 'labels', key });
    if (turn !== R.opening) return;
    R.labels = own || [];
    for (const [n, label] of labels) R.labels[n - 1] = label;
    pageLine();
  } catch (e) {
    if (turn !== R.opening) return;
    message(h('p', {}, e.message), h('div', { class: 'row' }, h('button', { onclick: () => go(`#/w/${enc(key)}`) }, '一覧に戻る'),
      e instanceof dbx.NeedLogin ? h('button', { onclick: () => login('') }, 'ログインの画面へ') : h('button', { onclick: () => { close(); show(key, page); } }, 'もう一度')));
  }
}

/** After writing: the list of the marks for the library, until the one from the PC has them. */
async function rememberMarks(key, viewer) {
  if (!await viewer.readAll()) return;
  const all = sorted(viewer), labels = R.key === key ? R.labels : null, w = S.works.get(key), out = [];
  for (const m of all) if (m.type !== 'Ink') out.push({ page: m.page, label: labels?.[m.page - 1] || printedOf(w, m.page), color_name: colorName(m.color), text: MARKUP.has(m.type) ? await viewer.textUnder(m) : '', comment: m.contents });
  const value = { at: Date.now(), marks: out };
  S.ownMarks.set(key, value);
  await store.putMarks(key, value);
}

// ---------------------------------------------------------------- pages

const printedOf = (w, n) => (w?.page_offset != null && n + w.page_offset > 0 ? String(n + w.page_offset) : '');
const printed = n => R.labels?.[n - 1] || printedOf(S.works.get(R.key), n);
function pageLine() {
  const n = R.viewer.current, label = printed(n);
  $('#rd-page').replaceChildren(h('span', {}, label ? `p. ${label}` : `${n}`), h('small', {}, `${n} / ${R.viewer.doc?.numPages ?? ''}`));
}
const here = () => ({ ...R.viewer.place(), at: R.viewer.current });
/** Go somewhere else in the PDF, with a way back. */
function jump(n, y = 0) {
  const v = R.viewer, from = here();
  v.goTo(n, y);
  if (R.query) v.showFound(n);
  if (innerWidth < 1000) side(false);
  leave(from);
}
function leave(from) {
  if (!from || Math.abs(from.n + from.y - (R.viewer.place()?.n + R.viewer.place()?.y)) < 0.4) return;
  R.trail.push(from);
  const box = $('#rd-return');
  box.replaceChildren(icon('undo'), printed(from.at) ? `p. ${printed(from.at)} に戻る` : `${from.at} ページに戻る`);
  box.classList.remove('hidden');
  clearTimeout(R.leaving);
  R.leaving = setTimeout(() => { box.classList.add('hidden'); R.trail = []; }, 45e3);
}
function goBack() {
  const to = R.trail.pop();
  if (to) { R.viewer.back(to); R.viewer.look(); }
  const next = R.trail.at(-1);
  if (next) { R.trail.pop(); leave(next); } else $('#rd-return').classList.add('hidden');
}

function askPage() {
  const v = R.viewer;
  if (!v?.doc) return;
  const has = !!printed(v.to) || !!R.labels?.some(Boolean), start = here();
  const find = text => {
    text = text.normalize('NFKC').trim();
    if (has && !text.startsWith('#')) { for (let i = v.from; i <= v.to; i++) if (printed(i).toLowerCase() === text.toLowerCase()) return i; return null; }
    const n = parseInt(text.replace('#', ''), 10);
    return n >= v.from && n <= v.to ? n : null;
  };
  const line = h('span', { class: 'now' }), say = n => { line.textContent = printed(n) ? `p. ${printed(n)}（${n} / ${v.to}）` : `${n} / ${v.to}`; };
  const input = h('input', { type: 'text', inputmode: 'numeric', enterkeyhint: 'go', placeholder: has ? '印刷ページ' : 'ページ', 'aria-label': 'ページ', autocomplete: 'off' });
  pop($('#rd-page'), [line, h('input', { type: 'range', min: v.from, max: v.to, value: v.current, 'aria-label': 'ページを選ぶ', oninput: e => { v.goTo(Number(e.target.value)); say(Number(e.target.value)); } }),
    h('form', { class: 'row', onsubmit: e => { e.preventDefault(); const n = find(input.value); if (!n) return toast(`${input.value} ページはありません`); v.goTo(n); closePop(); } }, input, h('button', {}, '開く')),
    has ? h('p', { class: 'muted small' }, 'PDF のページで指定するときは #12 のように入れます') : null], { cls: 'pages', closed: () => leave(start) });
  say(v.current);
}

// ---------------------------------------------------------------- the tools

const TOOLS = [['hand', '手（書き込まない）'], ['highlight', 'ハイライト'], ['underline', '下線'], ['pen', 'ペン'], ['note', '付箋メモ'], ['eraser', '消しゴム']];
const PALETTE = { highlight: COLORS, underline: INKS, pen: INKS, note: COLORS };
const colorOf = kind => PALETTE[kind]?.[UI.colors[kind]] || Object.values(PALETTE[kind] || COLORS)[0];
const toolNow = () => ({ kind: UI.tool === 'hand' ? null : UI.tool, color: colorOf(UI.tool), width: UI.width });

export function paintTools() {
  for (const b of $$('#rd-tools button')) b.setAttribute('aria-pressed', b.dataset.tool === UI.tool);
  const c = PALETTE[UI.tool];
  $('#rd-color').disabled = !c;
  $('#rd-color .drop').style.background = c ? css(colorOf(UI.tool)) : 'transparent';
  $('#rd-undo').disabled = !R.viewer?.marks.past.length;
  $('#rd-redo').disabled = !R.viewer?.marks.future.length;
  $('#pdf').classList.toggle('writing', UI.tool !== 'hand');
}
function choose(kind) {
  if (UI.tool === kind && PALETTE[kind]) return colorPop();
  UI.tool = kind; saveUi(); paintTools();
  if (!setting.get('hinted') && kind !== 'hand') { setting.set('hinted', true); toast('Apple Pencil で書きます。指はこれまでどおりスクロールと拡大に使えます', 6000); }
}
const dots = (palette, now, pick) => h('div', { class: 'dots' }, Object.entries(palette).map(([n, c]) => h('button', { class: 'dot-btn', ...pressed(String(c) === String(now)), 'aria-label': COLOR_NAMES[n], onclick: () => pick(n, c) }, h('span', { style: `background:${css(c)}` }))));
function colorPop() {
  const kind = UI.tool;
  pop($('#rd-color'), [dots(PALETTE[kind], colorOf(kind), n => { UI.colors = { ...UI.colors, [kind]: n }; saveUi(); paintTools(); closePop(); }),
    kind === 'pen' ? h('div', { class: 'segment' }, [[0.8, '細い'], [1.5, '普通'], [3, '太い']].map(([w, label]) => h('button', { ...pressed(UI.width === w), onclick: () => { UI.width = w; saveUi(); closePop(); } }, h('span', { class: 'stroke', style: `height:${w * 1.6}px` }), label))) : null]);
}

function showMore() {
  const v = R.viewer;
  pop($('#rd-more'), [h('div', { class: 'segment' }, h('button', { onclick: () => v?.zoom(1 / 1.25), 'aria-label': '縮小' }, '－'), h('button', { onclick: () => v?.fitWidth() }, '幅に合わせる'), h('button', { onclick: () => v?.zoom(1.25), 'aria-label': '拡大' }, '＋')),
    h('label', { class: 'line' }, h('input', { type: 'checkbox', checked: UI.finger, onchange: e => { UI.finger = e.target.checked; saveUi(); } }), '指でも書く（Apple Pencil がないとき）'),
    h('p', { class: 'muted small' }, '2 本の指で拡大とスクロールができます。段落を 2 回続けて押すと、その段が画面の幅に広がります。')]);
}

// ---- a tap on a mark, a link, or nothing

async function tap(at, x, y) {
  const v = R.viewer, p = v.toPdf(at.p, at.x, at.y), m = v.marks.at(at.p.n, p, 5);
  if (m) return editMark(m);
  const link = await v.linkAt(at).catch(() => null);
  if (link?.url) { if (/^(https?|mailto):/i.test(link.url)) pop({ left: x, right: x, top: y - 10, bottom: y + 10 }, [h('p', { class: 'small url' }, link.url), h('a', { class: 'button', href: link.url, target: '_blank', rel: 'noopener noreferrer', onclick: closePop }, 'リンクを開く')]); } else if (link?.page) jump(link.page, link.y);
}

function editMark(m) {
  const v = R.viewer, ink = m.type === 'Ink', canColor = ['Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Ink', 'Text'].includes(m.type);
  v.choose(m);
  const box = v.screenBox(m), palette = (ink && m.opacity === 1) || m.type === 'Underline' ? INKS : COLORS;
  const note = ink ? null : h('textarea', { rows: 3, placeholder: 'メモ', 'aria-label': 'メモ' });
  if (note) note.value = m.contents || '';
  const quote = MARKUP.has(m.type) ? h('p', { class: 'quote small' }) : null;
  pop(box, [quote, canColor ? dots(palette, m.color, (n, c) => { v.marks.change(m.id, { color: c }); closePop(); }) : null, note,
    h('div', { class: 'row' }, quote ? h('button', { class: 'soft', onclick: () => { copy(quote.textContent); closePop(); } }, icon('copy'), 'コピー') : null,
      h('button', { class: 'soft danger', onclick: () => { v.choose(null); if (note) note.value = m.contents || ''; closePop(); v.marks.remove(m.id); } }, icon('trash'), '消す'),
      note ? h('button', { onclick: closePop }, '完了') : null)],
  { cls: 'mark-pop', closed: () => { if (R.viewer !== v) return; v.choose(null); if (note && !m.gone && note.value.trim() !== (m.contents || '')) v.marks.change(m.id, { contents: note.value.trim() }); } });
  if (quote) v.textUnder(m).then(t => { quote.textContent = t; quote.classList.toggle('hidden', !t); replace(); }).catch(() => {});
}
function newNote({ p, x, y }) {
  const v = R.viewer, o = p.el.getBoundingClientRect(), cx = o.left + x * v.scale, cy = o.top + y * v.scale, note = h('textarea', { rows: 4, placeholder: 'メモを書く（Apple Pencil でそのまま書けます）', 'aria-label': 'メモ' });
  pop({ left: cx, right: cx, top: cy, bottom: cy + 16 }, [note, h('div', { class: 'row' }, h('button', { class: 'soft', onclick: () => { note.value = ''; closePop(); } }, 'やめる'), h('button', { onclick: closePop }, '完了'))],
    { cls: 'mark-pop', closed: () => { if (note.value.trim() && R.viewer === v) v.marks.add({ page: p.n, type: 'Text', color: colorOf('note'), at: v.toPdf(p, x - 10, y - 10), contents: note.value.trim() }); } });
  note.focus();
}

// ---- words selected with a finger

let range = null;
function selection() {
  const s = getSelection(), on = R.viewer && s.rangeCount && !s.isCollapsed && $('#pdf').contains(s.anchorNode) && s.toString().trim();
  range = on ? s.getRangeAt(0).cloneRange() : null;
  $('#rd-pick').classList.toggle('hidden', !on);
}
function picked() {
  const v = R.viewer, out = [];
  if (range) for (const p of v.pages) if (p.text && range.intersectsNode(p.text)) {
    const l = p.letters ||= letters(p.text, p.el, v.scale), ends = selected(l, range);
    if (!ends) continue;
    const { rects, text } = lines(l, ...ends);
    if (rects.length) out.push({ page: p.n, quads: v.quads(p, rects, l.vertical), text });
  }
  return out;
}
function markPicked(type, color, then) {
  const parts = picked();
  getSelection().removeAllRanges();
  $('#rd-pick').classList.add('hidden');
  if (!parts.length) return;
  const made = R.viewer.marks.add(parts.map(p => ({ ...p, type, color, opacity: type === 'Highlight' ? 0.45 : 1 })));
  if (then) editMark(made[0]);
}

// ---------------------------------------------------------------- is it saved?

const SAVE = { saved: ['ok', '保存済み'], waiting: ['up', '送信待ち'], sending: ['cloud', '送信中'], offline: ['cloud', 'オフライン'], login: ['alert', '要ログイン'], permission: ['alert', '要許可'], failed: ['alert', '送れません'] };
export function paintSave() {
  if (!R.path) return;
  const [kind] = saver.state(R.path), [i, label] = SAVE[kind], b = $('#rd-save');
  b.replaceChildren(icon(i));
  b.className = `ib save-${kind}`;
  b.setAttribute('aria-label', `書き込み: ${label}`);
}
export const saveText = path => {
  const [kind, text] = saver.state(path);
  return { saved: '書き込みはすべて Dropbox の PDF に入っています。', waiting: '書き込みはこの端末に保存してあります。数秒後に Dropbox へ送ります。', sending: '書き込みを Dropbox の PDF に入れています。',
    offline: '通信がないため、書き込みはこの端末に保存してあります。つながったら Dropbox へ送ります。', login: '書き込みはこの端末に保存してあります。Dropbox にログインすると送ります。',
    permission: '書き込みはこの端末に保存してあります。Dropbox へ送るには、書き込む許可を加えてログインし直します。', failed: `書き込みはこの端末に保存してありますが、送れませんでした: ${text}` }[kind];
};
function showSave() {
  const path = R.path, [kind] = saver.state(path);
  pop($('#rd-save'), [h('p', {}, saveText(path)), ['waiting', 'offline', 'failed'].includes(kind) ? h('button', { onclick: () => { closePop(); saver.send(path); } }, '今すぐ送る') : null,
    ['login', 'permission'].includes(kind) ? h('button', { onclick: () => { closePop(); login('書き込みを送るために、「PDF に書き込む」をオンにしてログインしてください'); } }, 'ログインの画面へ') : null]);
}
let told = false;
function stateChanged(path) {
  if (path !== R.path) return;
  paintSave();
  const [kind] = saver.state(path);
  if ((kind === 'permission' || kind === 'login') && !told) { told = true; toast('書き込みはこの端末に保存しました。Dropbox へ送るにはログインが必要です', 9000, ['ログイン', () => login('書き込みを送るために、「PDF に書き込む」をオンにしてログインしてください')]); }
  if (kind === 'failed') toast(saveText(path), 8000);
}

// ---------------------------------------------------------------- the panel

function side(on) {
  $('#rd-side').classList.toggle('hidden', !on);
  $('#rd-side-btn').setAttribute('aria-pressed', on);
  if (on) paintSide();
}
const sorted = v => [...v.marks.all.values()].filter(m => !m.gone && !m.twin).map(m => { const p = v.pages[m.page - v.from], b = m.quads?.[0] || (m.ink ? m.ink[0] : [m.rect?.[0] ?? m.at[0], m.rect?.[3] ?? m.at[1]]); return [m, p?.view ? p.view.convertToViewportPoint(b[0], b[1]) : [0, 0]]; })
  .sort(([a, p], [b, q]) => a.page - b.page || (p[0] > 300) - (q[0] > 300) || p[1] - q[1]).map(([m]) => m);
let changing;
function marksChanged() { clearTimeout(changing); changing = setTimeout(() => { if (R.tab === 'marks') paintSide(false); }, 300); }

async function paintMarks(body, key) {
  const v = R.viewer;
  if (!v?.doc) return;
  const paint = async () => {
    const rows = [], ink = new Map(), all = sorted(v);
    for (const m of all) if (m.type === 'Ink') ink.set(m.page, (ink.get(m.page) || 0) + 1);
    for (const m of all) {
      const label = printed(m.page);
      if (m.type === 'Ink') { if (ink.has(m.page)) { rows.push(h('button', { class: 'hit', onclick: () => jump(m.page) }, h('span', { class: 'p' }, label ? `p. ${label}` : `PDF ${m.page}`), h('span', { class: 'muted' }, `手書き（${ink.get(m.page)} 画）`))); ink.delete(m.page); } continue; }
      rows.push(markRow({ page: m.page, label, color_name: colorName(m.color), text: MARKUP.has(m.type) ? await v.textUnder(m).catch(() => '') : '', comment: m.contents }, () => { if (innerWidth < 1000) side(false); const from = here(); v.goTo(m.page); v.showMark(m).then(() => leave(from)); }));
    }
    if (R.key !== key || R.tab !== 'marks') return false;
    const top = body.scrollTop;
    body.replaceChildren(...(rows.length ? rows : [h('p', { class: 'muted' }, 'まだありません。上の道具を選び、Apple Pencil で文字をなぞると付きます。')]));
    body.scrollTop = top;
    return true;
  };
  const known = v.pages.every(p => p.annots);
  await paint();
  if (!known && await v.readAll(() => R.viewer === v && !$('#rd-side').classList.contains('hidden'))) await paint();
}

export async function paintSide(toTop = true) {
  if ($('#rd-side').classList.contains('hidden')) return;
  const w = S.works.get(R.key), body = $('#rd-body'), tab = R.tab, key = R.key;
  for (const b of $$('#rd-tabs button')) b.setAttribute('aria-pressed', b.dataset.tab === tab);
  if (toTop) body.scrollTop = 0;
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
    if (!R.query && toTop) input.focus();
  } else if (tab === 'marks') paintMarks(body, key);
  else if (tab === 'about') body.replaceChildren(...[w.overview ? h('p', {}, w.overview) : null, w.notes ? [h('h3', {}, 'メモ'), markdown(w.notes)] : null, markdown(w.summary || '')].flat().filter(Boolean));
  else {
    const list = R.viewer?.doc ? await R.viewer.outline() : [];
    if (R.key !== key || R.tab !== 'toc') return;
    body.replaceChildren(...(list.length ? list.map(o => h('button', { class: 'toc', style: `padding-left:${8 + 14 * o.depth}px`, disabled: o.page == null, onclick: () => jump(o.page, o.y) }, h('span', {}, o.title), o.page ? h('small', {}, printed(o.page) || o.page) : null))
      : [h('p', { class: 'muted' }, R.viewer?.doc ? 'この PDF には目次がありません' : '')]));
  }
}
const tabTo = tab => { R.tab = tab; if ($('#rd-side').classList.contains('hidden')) side(true); else paintSide(); };

export function wire() {
  $('#rd-tools').replaceChildren(...TOOLS.map(([id, label]) => h('button', { class: 'ib', 'data-tool': id, 'aria-label': label, title: label, onclick: () => choose(id) }, icon(id))));
  $('#rd-back').addEventListener('click', () => { const key = R.key; go(key ? `#/w/${enc(key)}` : '#/'); });
  $('#rd-page').addEventListener('click', askPage);
  $('#rd-color').addEventListener('click', colorPop);
  $('#rd-undo').addEventListener('click', () => R.viewer?.marks.undo());
  $('#rd-redo').addEventListener('click', () => R.viewer?.marks.redo());
  $('#rd-save').addEventListener('click', showSave);
  $('#rd-more').addEventListener('click', showMore);
  $('#rd-find').addEventListener('click', () => { if (R.tab === 'found' && !$('#rd-side').classList.contains('hidden')) side(false); else tabTo('found'); });
  $('#rd-side-btn').addEventListener('click', () => side($('#rd-side').classList.contains('hidden')));
  $('#rd-side-close').addEventListener('click', () => side(false));
  $('#rd-tabs').addEventListener('click', e => { if (e.target.dataset.tab) tabTo(e.target.dataset.tab); });
  $('#rd-return').addEventListener('click', goBack);
  // pressing a button must not take the selection away before it is used
  const pick = $('#rd-pick');
  pick.append(...Object.entries(COLORS).map(([n, c]) => h('button', { class: 'dot-btn', 'aria-label': `${COLOR_NAMES[n]}でハイライト`, onclick: () => markPicked('Highlight', c) }, h('span', { style: `background:${css(c)}` }))),
    h('button', { class: 'ib', 'aria-label': '下線を引く', onclick: () => markPicked('Underline', colorOf('underline')) }, icon('underline')),
    h('button', { class: 'soft', onclick: () => markPicked('Highlight', colorOf('highlight'), true) }, icon('comment'), 'メモ'),
    h('button', { class: 'soft', onclick: () => { const text = picked().map(p => p.text).join(' '); getSelection().removeAllRanges(); copy(text); } }, icon('copy'), 'コピー'));
  for (const kind of ['pointerdown', 'mousedown']) pick.addEventListener(kind, e => e.preventDefault());
  document.addEventListener('selectionchange', selection);
  saver.onState(stateChanged);
}
