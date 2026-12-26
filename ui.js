// Small things every screen uses: making elements, icons, messages, pop-up boxes.
export const $ = s => document.querySelector(s);
export const $$ = s => [...document.querySelectorAll(s)];

export function h(tag, props = {}, ...kids) {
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
export const pressed = on => ({ 'aria-pressed': on ? 'true' : 'false' });
export const mb = n => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e7 ? `${Math.round(n / 1e6)} MB` : `${(n / 1e6).toFixed(1)} MB`);
export const online = () => navigator.onLine !== false;

// 24 × 24, drawn with a line
const ICONS = {
  back: 'M15 5l-7 7 7 7', close: 'M6 6l12 12M18 6L6 18', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5',
  filter: 'M4 6h16M7 12h10M10 18h4', sort: 'M8 5v14M8 19l-3-3M8 19l3-3M16 19V5M16 5l-3 3M16 5l3 3', columns: 'M4 5h16v14H4zM10 5v14M15 5v14', cards: 'M4 5h16v6H4zM4 14h16v5H4z',
  gear: 'M19.0 10.3L21.5 10.5L21.5 13.5L19.0 13.7L18.2 15.7L19.8 17.6L17.6 19.8L15.7 18.2L13.7 19.0L13.5 21.5L10.5 21.5L10.3 19.0L8.3 18.2L6.4 19.8L4.2 17.6L5.8 15.7L5.0 13.7L2.5 13.5L2.5 10.5L5.0 10.3L5.8 8.3L4.2 6.4L6.4 4.2L8.3 5.8L10.3 5.0L10.5 2.5L13.5 2.5L13.7 5.0L15.7 5.8L17.6 4.2L19.8 6.4L18.2 8.3zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  hand: 'M8 12V5.5a1.5 1.5 0 0 1 3 0V11M11 10.5v-6a1.5 1.5 0 0 1 3 0V11M14 11V6a1.5 1.5 0 0 1 3 0v8c0 4-2.5 7-6 7-3 0-4.5-1.5-6-4l-2-3.7a1.4 1.4 0 0 1 2.4-1.4L8 15',
  highlight: 'M9 14l-3 3v3h4l2-2M9 14l8.5-8.5a2 2 0 0 1 3 3L12 18z', underline: 'M7 4v7a5 5 0 0 0 10 0V4M5 20h14', pen: 'M4 20l1-4.5L16.5 4a2 2 0 0 1 3 0l.5.5a2 2 0 0 1 0 3L8.5 19z M14 6.5l3.5 3.5',
  note: 'M4 5h16v11h-9l-4 4v-4H4zM8 9h8M8 12h5', eraser: 'M8 20l-4.5-4.5a1.5 1.5 0 0 1 0-2L13 4a1.5 1.5 0 0 1 2 0l5 5a1.5 1.5 0 0 1 0 2l-9 9zM9 8.5l7 7M8 20h12',
  undo: 'M9 6L4 11l5 5M4 11h10a6 6 0 0 1 0 12h-1', redo: 'M15 6l5 5-5 5M20 11H10a6 6 0 0 0 0 12h1', panel: 'M4 5h16v14H4zM14 5v14', more: 'M5 12h.01M12 12h.01M19 12h.01',
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4', copy: 'M9 9h11v11H9zM5 15H4V4h11v1', trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13', cloud: 'M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 9.5 4.3 4.3 0 0 1 17.5 18z',
  ok: 'M5 12.5l4.5 4.5L19 7.5', alert: 'M12 4l9 16H3zM12 10v4M12 17h.01', up: 'M12 19V5M6 11l6-6 6 6', down: 'M12 5v14M6 13l6 6 6-6', comment: 'M4 5h16v11h-9l-4 4v-4H4z',
};
export function icon(name, extra = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', `icon ${extra}`); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  s.append(p);
  return s;
}
/** Put the icons into the buttons of index.html: <button data-icon="search"> */
export const fillIcons = () => { for (const b of $$('[data-icon]')) b.prepend(icon(b.dataset.icon)); };

let toastTimer;
/** act: [label, function] for a button in the message */
export function toast(text, ms = 4000, act = null) {
  const box = $('#toast');
  box.replaceChildren(h('span', {}, text), ...(act ? [h('button', { onclick: () => { box.classList.add('hidden'); act[1](); } }, act[0])] : []));
  box.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add('hidden'), ms);
}

// ---- a box at a button or at a place on the page; a tap elsewhere closes it

let open = null;
export function closePop() {
  if (!open) return;
  const { box, veil, closed } = open;
  open = null;
  box.remove(); veil.remove();
  closed?.();
}
export function pop(at, kids, { closed = null, cls = '' } = {}) {
  closePop();
  const veil = h('div', { class: 'veil', onclick: closePop }), box = h('div', { class: `pop ${cls}`, role: 'dialog' }, kids);
  document.body.append(veil, box);
  const place = () => {
    const r = at instanceof Element ? at.getBoundingClientRect() : at, w = box.offsetWidth, t = box.offsetHeight;
    // the keyboard of the iPad covers the page without making it smaller
    const low = (window.visualViewport?.height ?? innerHeight) - 10;
    box.style.left = `${Math.max(10, Math.min(innerWidth - w - 10, (r.left + r.right) / 2 - w / 2))}px`;
    box.style.top = `${Math.max(10, r.bottom + 8 + t > low && r.top - 8 - t > 10 ? r.top - 8 - t : Math.min(r.bottom + 8, low - t))}px`;
  };
  place();
  open = { box, veil, closed, place };
  return box;
}
export const replace = () => open?.place();
window.visualViewport?.addEventListener('resize', () => open?.place());
export const popOpen = () => !!open;

export async function copy(text, html = null) {
  try {
    if (html && globalThis.ClipboardItem) await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]);
    else await navigator.clipboard.writeText(text);
    toast('コピーしました', 1800);
  } catch { toast('コピーできませんでした'); }
}
