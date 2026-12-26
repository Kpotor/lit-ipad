// The marks of the open PDF: those that are in the file, those made now, and what was changed or taken out. What has
// to go into the file is told to `on.want` (saver.js keeps it on the iPad and sends it), so nothing is lost when the
// app is closed at once.

export const COLORS = {           // as on the PC (litlib/annotations.py: COLORS)
  yellow: [1, 0.91, 0.3], green: [0.56, 0.87, 0.47], blue: [0.47, 0.73, 1], pink: [1, 0.56, 0.71], purple: [0.76, 0.6, 1], orange: [1, 0.67, 0.33],
};
export const INKS = { black: [0.1, 0.1, 0.12], red: [0.84, 0.15, 0.15], blue: [0.1, 0.35, 0.8], green: [0.05, 0.5, 0.25], orange: [0.9, 0.45, 0], purple: [0.5, 0.2, 0.7] };
export const COLOR_NAMES = { yellow: '黄', green: '緑', blue: '青', pink: 'ピンク', purple: '紫', orange: 'オレンジ', black: '黒', red: '赤' };
export const css = c => `rgb(${c.map(v => Math.round(v * 255)).join(' ')})`;
export const colorName = c => Object.entries(COLORS).map(([n, k]) => [n, k.reduce((s, v, i) => s + (v - c[i]) ** 2, 0)]).sort((a, b) => a[1] - b[1])[0][0];

export const MARKUP = new Set(['Highlight', 'Underline', 'StrikeOut', 'Squiggly']);
const KNOWN = new Set([...MARKUP, 'Ink', 'Text', 'FreeText']);       // what can be tapped and rubbed out

const boxOf = p => {
  const r = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 2) { r[0] = Math.min(r[0], p[i]); r[1] = Math.min(r[1], p[i + 1]); r[2] = Math.max(r[2], p[i]); r[3] = Math.max(r[3], p[i + 1]); }
  return r;
};

export class Marks {
  /** on: { want(id, want | null), change(pages) }; waiting: { id: want } that are not in the file yet */
  constructor(on, waiting = {}) {
    this.on = on;
    this.all = new Map();
    this.waiting = waiting;
    this.read = new Set();
    this.past = [];
    this.future = [];
    for (const [id, w] of Object.entries(waiting)) if (w.mark) this.all.set(id, { ...w.mark, page: w.page, sent: true });
  }

  /** The annotations of a page as pdf.js gives them. */
  load(page, annots) {
    if (this.read.has(page)) return;
    this.read.add(page);
    for (const a of annots) {
      if (!KNOWN.has(a.subtype)) continue;
      const m = { page, base: a.id, type: a.subtype, rect: [...a.rect], color: a.color ? [...a.color].map(v => v / 255) : COLORS.yellow, opacity: a.opacity ?? 1,
        contents: a.contentsObj?.str || '', author: a.titleObj?.str || '', width: a.borderStyle?.width || 1 };
      if (a.quadPoints?.length) { m.quads = []; for (let i = 0; i + 7 < a.quadPoints.length; i += 8) m.quads.push([...a.quadPoints.slice(i, i + 8)]); }
      if (a.inkLists) m.ink = a.inkLists.map(p => [...p]);
      if (a.subtype === 'Text') m.at = [Math.min(a.rect[0], a.rect[2]), Math.max(a.rect[1], a.rect[3])];
      m.id = `${m.type}:${m.rect.map(v => Math.round(v * 10)).join(',')}:${page}`;        // the same after the file was written anew
      if (this.all.has(m.id)) m.id += `:${a.id}`;
      m.target = { ref: a.id, type: m.type, rect: m.rect };
      const w = this.waiting[m.id];
      if (w) { m.sent = true; if (w.gone) m.gone = true; if (w.patch?.color) { m.color = w.patch.color; m.recolored = true; } if (w.patch?.contents != null) { m.contents = w.patch.contents; m.rewritten = true; } }
      this.all.set(m.id, m);
    }
    // a mark made here that has reached the file by now would be drawn twice: the one in the file stays hidden
    for (const m of this.on_(page)) if (!m.base && !m.gone) {
      const twin = this.on_(page).find(b => b.base && !b.gone && b.type === m.type && b.author === 'Literature app' && this.sameShape(b, m));
      if (twin) twin.twin = true;
    }
  }
  sameShape(b, m) {
    const [x, y] = [b.quads || b.ink, m.quads || m.ink];
    if (m.type === 'Text') return b.at.every((v, i) => Math.abs(v - m.at[i]) < 0.5);
    return x?.length === y?.length && boxOf(x.flat()).every((v, i) => Math.abs(v - boxOf(y.flat())[i]) < 0.5);
  }

  on_(page) { return [...this.all.values()].filter(m => m.page === page); }
  /** The marks to be seen on a page. */
  visible(page) { return this.on_(page).filter(m => !m.gone && !m.twin && !m.rubbed); }
  /** Annotations of the file that pdf.js must not draw, because they are gone or look different now. */
  hidden(page) { return this.on_(page).filter(m => m.base && (m.gone || m.recolored || m.twin || m.rubbed)).map(m => m.base); }
  /** Marks that have to be drawn here, on top of the page. */
  drawn(page) { return this.visible(page).filter(m => !m.base || (m.recolored && (m.quads || m.ink || m.type === 'Text'))); }

  // ---- changes; every one can be undone

  state(m) { return { gone: !!m.gone, color: m.color, contents: m.contents }; }

  set(steps, way) {
    const pages = new Set();
    for (const s of steps) {
      const m = this.all.get(s.id), to = s[way];
      if (m.base && String(to.color) !== String(m.color)) m.recolored = true;
      if (m.base && to.contents !== m.contents) m.rewritten = true;
      Object.assign(m, to);
      m.changed = Math.max(Date.now(), (m.changed || m.made || 0) + 1000);        // the file knows whole seconds only
      pages.add(m.page);
      this.tell(m);
    }
    this.on.change([...pages]);
  }
  tell(m) {
    let want;
    if (m.gone) want = { page: m.page, gone: true, target: m.base ? m.target : { id: m.id } };
    else if (m.base) want = { page: m.page, target: m.target, patch: { ...(m.recolored ? { color: m.color } : {}), ...(m.rewritten ? { contents: m.contents } : {}), changed: m.changed } };
    else {
      const { id, type, color, opacity, width, quads, ink, at, contents, made, changed, text } = m;
      want = { page: m.page, mark: { id, type, color, opacity, width, quads, ink, at, contents, made, changed, text } };
    }
    this.on.want(m.id, want);
  }

  commit(steps) {
    if (!steps.length) return;
    this.past.push(steps);
    if (this.past.length > 200) this.past.shift();
    this.future = [];
    this.set(steps, 'after');
  }
  add(marks) {
    this.commit([].concat(marks).map(m => {
      const now = Date.now(), one = { contents: '', opacity: 1, ...m, id: `lit-${now.toString(36)}-${crypto.randomUUID().slice(0, 8)}`, made: now, gone: true };
      this.all.set(one.id, one);
      return { id: one.id, before: this.state(one), after: { ...this.state(one), gone: false } };
    }));
    return this.past.at(-1).map(s => this.all.get(s.id));
  }
  remove(ids) { this.commit([].concat(ids).map(id => this.all.get(id)).filter(m => m && !m.gone).map(m => ({ id: m.id, before: this.state(m), after: { ...this.state(m), gone: true } }))); }
  change(id, patch) {
    const m = this.all.get(id), before = this.state(m), after = { ...before, ...patch };
    if (String(before.color) !== String(after.color) || before.contents !== after.contents) this.commit([{ id, before, after }]);
  }
  undo() { const s = this.past.pop(); if (s) { this.future.push(s); this.set(s, 'before'); } return s; }
  redo() { const s = this.future.pop(); if (s) { this.past.push(s); this.set(s, 'after'); } return s; }

  /** The mark at a point of a page (coordinates of the PDF), the smallest one first; within: how far beside it counts */
  at(page, [x, y], within = 3) {
    const far = m => {
      if (m.quads) return Math.min(...m.quads.map(q => { const r = boxOf(q); return Math.hypot(Math.max(r[0] - x, x - r[2], 0), Math.max(r[1] - y, y - r[3], 0)); }));
      if (m.ink) return Math.max(0, Math.min(...m.ink.map(p => along(p, x, y))) - m.width / 2);
      const r = m.at ? [m.at[0], m.at[1] - 20, m.at[0] + 20, m.at[1]] : boxOf(m.rect);
      return Math.hypot(Math.max(r[0] - x, x - r[2], 0), Math.max(r[1] - y, y - r[3], 0));
    };
    const size = m => (m.quads ? 2 : m.ink ? 1 : 0);
    return this.visible(page).map(m => [m, far(m)]).filter(([, d]) => d <= within).sort((a, b) => size(a[0]) - size(b[0]) || a[1] - b[1] || (b[0].made || 0) - (a[0].made || 0))[0]?.[0] || null;
  }
}

/** How far a point is from a stroke. */
function along(p, x, y) {
  let best = Math.hypot(p[0] - x, p[1] - y);
  for (let i = 0; i + 3 < p.length; i += 2) {
    const dx = p[i + 2] - p[i], dy = p[i + 3] - p[i + 1], len = dx * dx + dy * dy, t = len ? Math.min(1, Math.max(0, ((x - p[i]) * dx + (y - p[i + 1]) * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(p[i] + t * dx - x, p[i + 1] + t * dy - y));
  }
  return best;
}
