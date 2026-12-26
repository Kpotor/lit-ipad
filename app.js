// The iPad app: find a work, read its summary, read its PDF and write in it. The data comes from _library/ipad/ in
// Dropbox (made by `lit rebuild` on the PC, see _system/litlib/ipad.py), is kept on the iPad and searched there.
//   list.js the library    reader.js the PDF    saver.js what is written goes to Dropbox    pdfedit.js into the PDF
import * as dbx from './dropbox.js';
import * as list from './list.js';
import { terms } from './match.js';
import * as reader from './reader.js';
import * as saver from './saver.js';
import { cite, S, saveUi, UI } from './state.js';
import * as store from './store.js';
import { $, $$, fillIcons, h, mb, online, popOpen, closePop, pressed, toast } from './ui.js';

const { setting } = store;
const DATA = '_library/ipad/';
const FORMAT = 1;                       // litlib/ipad.py: FORMAT
const CHECK_EVERY = 10 * 60e3;          // look for new data when the app comes to the front and this much time has passed
const PDF_LIMITS = [0.5, 1, 2, 5];      // GB

function screen(name) {
  for (const s of ['setup', 'library', 'reader']) $('#' + s).classList.toggle('hidden', s !== name);
}
function look() {
  const dark = UI.theme === 'dark' || (UI.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.fontSize = `${16 * UI.size}px`;
  $('meta[name="theme-color"]').content = dark ? '#242528' : '#ffffff';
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
    w.tags ||= []; w.marks ||= []; w.authors ||= '';
    // what is searched while the user types; the full texts are in the worker
    w.card = [w.title, w.title_ja, w.people, w.people_ja, w.year, w.container, w.container_ja, w.key, lib.genres[w.genre]?.label, ...w.tags].filter(Boolean).join('\n').normalize('NFKC');
    w.about = [w.summary, w.notes, ...w.marks.map(m => `${m.text || ''} ${m.comment || ''}`)].filter(Boolean).join('\n').normalize('NFKC');
  }
  S.genres = lib.genres;
  S.tags = lib.tags;
  S.made = file.made;
  return true;
}

const worker = new Worker(new URL('search-worker.js', import.meta.url), { type: 'module' });
worker.onmessage = ({ data }) => {
  if (data.type === 'loaded') { S.loading = data; if (S.query) list.countLine(); }
  else if (data.type === 'ready') { S.loading = null; if (S.query) searchFull(); else list.countLine(); }
  else if (data.type === 'found' && data.id === S.searchId) {
    S.searching = false;
    S.full = new Map(data.works.map(w => [w.key, w]));
    list.draw(false);
  } else if (data.type === 'passages') asked.get(data.id)?.(data);
  else if (data.type === 'error') { S.searching = false; list.countLine(); toast(`全文検索のエラー: ${data.text}`); }
};
const loadTexts = names => { if (names.length) { S.loading = { done: 0, of: names.length }; worker.postMessage({ type: 'load', names }); } };

const asked = new Map();
let number = 0;
const ask = message => new Promise(resolve => {
  const id = ++number;
  asked.set(id, d => { asked.delete(id); resolve(d); });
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
    const files = [manifest.library, ...manifest.texts], old = [], changed = [];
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
        if (f.file === 'library.gz') { await readLibrary(); S.stale = true; route(); }       // the list is there before the full texts are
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
    list.countLine();
  }
}

const autoSync = () => {
  if (!online() || !dbx.loggedIn()) return;
  saver.sendAll();
  if (S.works.size && Date.now() - setting.get('checked', 0) > CHECK_EVERY) sync({ quiet: true });
};

// ---------------------------------------------------------------- the search

let typing;
function setQuery(q, wait = 350) {
  q = q.trim();
  if (q === S.query) return;
  if (!S.query) S.ranked = true;               // a new search starts with the best match first
  S.query = q;
  S.terms = terms(q);
  S.full = new Map();
  clearTimeout(typing);
  S.searching = !!S.terms.length;
  if (S.terms.length) typing = setTimeout(searchFull, wait);
  list.draw();
}
function searchFull() {
  if (!S.terms.length) return;
  S.searching = true;
  worker.postMessage({ type: 'search', id: ++S.searchId, query: S.query });
  list.countLine();
}

// ---------------------------------------------------------------- setup and settings

function showSetup(message = '') {
  screen('setup');
  $('#set-key').value ||= setting.get('appKey', '');
  $('#set-folder').value ||= setting.get('folder', '');
  $('#set-stay').checked = setting.get('stay', false);
  $('#set-write').checked = setting.get('write', true);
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
  setting.set('write', $('#set-write').checked);
}
const how = more => ({ stay: setting.get('stay'), write: setting.get('write', true), ...more });
async function loggedInNow() {
  navigator.storage?.persist?.();          // iPadOS does not clear the data of an app on the Home Screen, as a rule; this asks for it
  screen('library');
  saver.sendAll();
  await sync();
  route();
}

/** Keep the PDFs of the works in the list on the iPad, one after the other. */
let saving = null;
async function keepShown(line) {
  const works = [...new Map(S.rows.map(r => r.w).filter(w => w.pdf && !S.kept.has(w.pdf)).map(w => [w.pdf, w])).values()];
  const size = works.reduce((s, w) => s + (w.pdf_size || 0), 0), used = [...S.kept.values()].reduce((s, f) => s + f.size, 0), limit = setting.get('limit', 2) * 1e9;
  if (!works.length) return toast('一覧の PDF はすべて保存済みです');
  if (used + size > limit) return toast(`${mb(size)} あり、上限（${mb(limit)}）を超えます。上限を上げるか、一覧を絞り込んでください`, 7000);
  if (!confirm(`一覧にある ${works.length} 件の PDF（${mb(size)}）を、この端末に保存しますか？`)) return;
  const job = saving = {};
  let n = 0;
  try {
    for (const w of works) {
      if (saving !== job) break;
      line.textContent = `保存しています（${++n} / ${works.length}）: ${cite(w)}`;
      try { await reader.pdfData(w); } catch (e) { if (e instanceof dbx.NeedLogin || e instanceof dbx.Offline) throw e; toast(`${cite(w)}: ${e.message}`); }
    }
    line.textContent = saving === job ? `${n} 件を保存しました` : '途中で止めました';
  } catch (e) { line.textContent = `${n - 1} 件まで保存しました。${e.message}`; }
  if (saving === job) saving = null;
  list.draw(false);
}

async function showSettings() {
  const box = $('#settings');
  S.kept = await store.keptPdfs();
  const used = [...S.kept.values()].reduce((s, f) => s + f.size, 0), line = h('p', { class: 'muted small', role: 'status' }), unsent = saver.waitingPaths();
  const made = S.made?.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d).*/, '$1-$2-$3 $4:$5');
  const choice = (name, options) => h('div', { class: 'segment' }, options.map(([v, label]) => h('button', { ...pressed(UI[name] === v), onclick: () => { UI[name] = v; saveUi(); look(); showSettings(); } }, label)));
  box.replaceChildren(h('div', { class: 'head' }, h('h2', {}, '設定'), h('button', { class: 'plain', onclick: () => box.close() }, '閉じる')), h('div', { class: 'in' },
    unsent.length ? [h('h3', {}, 'まだ送っていない書き込み'), unsent.map(p => h('p', { class: 'small' }, h('strong', {}, p.split('/').pop()), h('br'), reader.saveText(p))),
      h('button', { onclick: async () => { await saver.sendAll(); showSettings(); } }, '今すぐ送る')] : null,
    h('h3', {}, '表示'), h('div', { class: 'pair' }, h('span', {}, '文字の大きさ'), choice('size', [[0.9, '小'], [1, '標準'], [1.15, '大'], [1.3, '特大']])),
    h('div', { class: 'pair' }, h('span', {}, '色'), choice('theme', [['auto', '自動'], ['light', '明るい'], ['dark', '暗い']])),
    h('h3', {}, '文献データ'), h('p', {}, `${S.works.size} 件。PC が ${made || '—'} に作ったデータです。`),
    h('div', { class: 'row' }, h('button', { onclick: () => { box.close(); sync(); } }, '更新'),
      h('button', { class: 'soft', onclick: () => { box.close(); showSetup(); } }, dbx.loggedIn() ? 'ログインの設定' : 'Dropbox にログイン')),
    dbx.loggedIn() ? h('p', { class: 'muted small' }, dbx.mayWrite() ? 'PDF への書き込みを Dropbox に送れます。' : 'PDF への書き込みは、この端末に保存するだけです。送るには「ログインの設定」で「PDF に書き込む」をオンにしてログインし直します。') : null,
    h('h3', {}, 'この端末に保存した PDF'), h('p', {}, `${S.kept.size} 件、${mb(used)}。開いた PDF は自動で保存され、通信がなくても読めます。上限を超えると、長く開いていないものから消えます。`),
    h('div', { class: 'row' }, h('label', {}, '上限 ', h('select', { onchange: e => setting.set('limit', Number(e.target.value)) },
      PDF_LIMITS.map(g => h('option', { value: g, selected: g === setting.get('limit', 2) }, `${g} GB`)))),
      h('button', { class: 'soft', onclick: () => keepShown(line) }, `一覧の ${S.rows.length} 件を保存`),
      h('button', { class: 'soft', onclick: async () => {
        if (!S.kept.size || !confirm('この端末に保存した PDF を消しますか？ Dropbox の PDF は消えません。まだ送っていない書き込みも残ります。')) return;
        saving = null;
        for (const p of S.kept.keys()) await store.dropPdf(p);
        S.kept = new Map(); list.draw(false); showSettings();
      } }, '保存した PDF を消す')), line,
    h('h3', {}, 'この端末から消す'), h('p', {}, 'ログアウトして、文献データと PDF をこの端末からすべて消します。Dropbox のファイルは変わりません。'),
    h('button', { class: 'soft danger', onclick: async () => {
      if (!confirm(`${unsent.length ? `まだ Dropbox に送っていない書き込みが、${unsent.length} 件の PDF にあります。それも消えます。\n\n` : ''}ログアウトして、この端末のデータをすべて消しますか？`)) return;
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
  closePop();
  const [, kind, key, page] = location.hash.split('/').map(decodeURIComponent);
  if (!S.works.size) { if (!dbx.configured() || !dbx.loggedIn()) showSetup(); else screen('library'); return; }
  if (kind === 'r' && S.works.has(key)) { screen('reader'); return reader.show(key, Number(page) || null); }
  if (reader.R.key) reader.close();
  const top = S.top;
  screen('library');
  if (S.stale || !$('#rows')?.childElementCount || S.kept !== S.keptDrawn) { S.stale = false; S.keptDrawn = S.kept; S.top = top; list.draw(false); } else $('#list').scrollTop = top || 0;
  list.detail(kind === 'w' ? key : null);
}

function wire() {
  const tools = { go, ask, passages, openPdf: reader.openPdf, login: showSetup, marksRead: key => { if (S.key === key) list.detail(key); else S.stale = true; } };
  list.connect(tools); reader.connect(tools);
  fillIcons(); list.wire(); reader.wire();
  $('#q').addEventListener('input', e => setQuery(e.target.value));
  $('#q').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { setQuery(e.target.value, 0); e.target.blur(); } });
  $('#settings-btn').addEventListener('click', showSettings);
  for (const d of $$('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', look);

  const failed = e => { $('#setup-msg').textContent = e.message; };
  $('#setup-form').addEventListener('submit', e => { e.preventDefault(); takeSetup(); dbx.loginUrl(how()).then(u => location.assign(u), failed); });
  $('#by-hand').addEventListener('click', () => {
    if (!$('#setup-form').reportValidity()) return;
    takeSetup();
    const tab = window.open('', '_blank');      // now, during the tap: later the iPad would block it
    dbx.loginUrl(how({ byHand: true })).then(u => { if (tab) { tab.opener = null; tab.location = u; } else location.assign(u); $('#code-box').classList.remove('hidden'); }, failed);
  });
  $('#code-ok').addEventListener('click', () => dbx.finishLogin($('#code').value).then(() => { $('#code').value = ''; $('#code-box').classList.add('hidden'); return loggedInNow(); }).catch(failed));
  $('#setup-back').addEventListener('click', () => { screen('library'); route(); });

  addEventListener('hashchange', route);
  addEventListener('online', autoSync);
  let turned;
  addEventListener('resize', () => { clearTimeout(turned); turned = setTimeout(() => { if ($('#library').classList.contains('hidden')) S.stale = true; else list.relayout(); }, 150); });
  // the iPad may stop an app that is not in front at any time: what waits is sent at once
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoSync(); else saver.sendAll(); });
  addEventListener('keydown', e => {
    if (e.target.matches('input, select, textarea')) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && reader.R.viewer) { e.preventDefault(); reader.R.viewer.marks[e.shiftKey ? 'redo' : 'undo'](); return; }
    if (e.metaKey || e.ctrlKey) return;
    if (e.key === '/' && !$('#library').classList.contains('hidden')) { e.preventDefault(); $('#q').focus(); }
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { if (popOpen()) closePop(); else if (reader.R.key) $('#rd-back').click(); else go('#/'); }
  });
}

/** A new version of the app is on the iPad: it is used from the next start on, or at once when nothing is open. */
function watchVersion() {
  if (!('serviceWorker' in navigator)) return;
  const first = !navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!first) toast('アプリの新しい版があります', 20e3, ['読み直す', () => location.reload()]); });
}

async function start() {
  look();
  wire();
  watchVersion();
  const q = new URLSearchParams(location.search);
  S.kept = await store.keptPdfs().catch(() => new Map());
  S.ownMarks = await store.allMarks().catch(() => new Map());
  await saver.start(key => S.works.get(key)?.pdf).catch(() => {});
  if (await readLibrary().catch(() => false)) loadTexts((await store.fileNames()).filter(n => n.startsWith('text-')));
  if (q.has('code') || q.has('error')) {                 // back from Dropbox
    history.replaceState(null, '', location.pathname + '#/');
    if (q.has('error')) return showSetup(`Dropbox で許可されませんでした（${q.get('error_description') || q.get('error')}）`);
    try { await dbx.finishLogin(q.get('code'), q.get('state')); } catch (e) { return showSetup(e.message); }
    return loggedInNow();
  }
  route();
  if (!S.works.size && dbx.configured() && dbx.loggedIn()) await sync();
  else autoSync();
}
start();
