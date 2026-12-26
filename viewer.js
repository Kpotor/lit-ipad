// Shows a PDF for reading: pages one below the other, two fingers to zoom, text that can be selected (copy, look up,
// translate with the iPad's own menu), the marks on top. Writing is in pencil.js, what the marks are in marks.js.
import { corners } from './pencil.js';
import { curve, underline } from './pdfedit.js';
import { css, MARKUP } from './marks.js';
import { places } from './match.js';
import { tidy } from './textpick.js';

const here = new URL('.', import.meta.url).href;
/** pdf.js is large: it is read when the first PDF is opened */
export const pdfjs = () => import('./vendor/pdfjs/pdf.min.mjs').then(lib => { lib.GlobalWorkerOptions.workerSrc = here + 'vendor/pdfjs/pdf.worker.min.mjs'; return lib; });
/** data is copied: pdf.js hands the buffer over to its worker */
export const openPdf = async data => (await pdfjs()).getDocument({ data: new Uint8Array(data.slice(0)), cMapUrl: here + 'vendor/pdfjs/cmaps/', cMapPacked: true,
  standardFontDataUrl: here + 'vendor/pdfjs/standard_fonts/', isEvalSupported: false }).promise;

const GAP = 10;
const MAX_PIXELS = 12e6;      // iPadOS does not draw a canvas much larger than this
const AHEAD = 1.2;            // pages are drawn this many screens before they come into view
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, props) => { const e = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(props)) e.setAttribute(k, v); return e; };

export class Viewer {
  /** box: the element that scrolls. marks: Marks of this PDF. on: { page(n), error(e), tap(point, x, y), moved() } */
  constructor(box, marks, on = {}) {
    this.box = box;
    this.marks = marks;
    this.on = on;
    this.pages = [];
    this.scale = 1;
    this.fit = true;
    this.terms = [];
    this.sheet = box.appendChild(Object.assign(document.createElement('div'), { className: 'sheet' }));
    const o = this.off = new AbortController();
    box.addEventListener('scroll', () => { this.due ||= requestAnimationFrame(() => { this.due = 0; this.look(); this.on.moved?.(); }); }, { passive: true, signal: o.signal });
    box.addEventListener('click', e => this.click(e), { signal: o.signal });
    this.resize = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => { if (this.fit && this.doc && box.clientWidth && box.clientWidth !== this.width) this.fitWidth(); }, 120);
    });
    this.resize.observe(box);
    this.wirePinch();
  }

  async open(data, { page = 1, from = 1, to = null, y = 0 } = {}) {
    this.lib = await pdfjs();
    const doc = await openPdf(data);
    if (this.closed) return doc.destroy();
    this.doc = doc;
    this.from = from;
    this.to = Math.min(to || this.doc.numPages, this.doc.numPages);
    const first = (await this.doc.getPage(Math.min(Math.max(page, from), this.to))).getViewport({ scale: 1 });
    for (let n = from; n <= this.to; n++) {
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.page = n;
      this.sheet.append(el);
      this.pages.push({ n, el, w: first.width, h: first.height, known: false, drawn: 0 });
    }
    this.fitWidth();
    this.back({ n: Math.min(Math.max(page, from), this.to), y });
    this.look();
  }

  close() {
    this.closed = true;
    this.off.abort();
    this.resize.disconnect();
    for (const p of this.pages) this.wipe(p);
    this.doc?.destroy();
    this.sheet.remove();
  }

  // ---- layout

  layout() {
    for (const p of this.pages) this.size(p);
  }

  size(p) {
    p.el.style.width = Math.floor(p.w * this.scale) + 'px';
    p.el.style.height = Math.floor(p.h * this.scale) + 'px';
    p.el.style.setProperty('--scale-factor', this.scale);
  }

  /** Where the reader is: the page at the top edge, how far down in it (0–1) and how far to the side. */
  place() {
    const p = this.pages[this.indexAt(this.box.scrollTop + 2)];
    return p && { n: p.n, y: (this.box.scrollTop - p.el.offsetTop) / Math.max(1, p.el.offsetHeight), x: (this.box.scrollLeft - p.el.offsetLeft) / Math.max(1, p.el.offsetWidth) };
  }

  back(place) {
    const p = place && this.pages[place.n - this.from];
    if (!p) return;
    this.box.scrollTop = p.el.offsetTop + place.y * p.el.offsetHeight - (place.y ? 0 : GAP);
    // the pages stand in the middle: beside a wider one, a page does not begin at the left edge
    if (this.fit) this.box.scrollLeft = this.pages[this.current - this.from].el.offsetLeft - GAP; else if (place.x != null) this.box.scrollLeft = p.el.offsetLeft + place.x * p.el.offsetWidth;
  }

  setScale(scale, fit = false) {
    const place = this.place();
    this.scale = Math.min(6, Math.max(0.3, scale));
    this.fit = fit;
    this.layout();
    this.back(place);
    this.look();                                   // the old picture stays, stretched, until the new one is there
  }

  /** The page that is read fills the width; the others of a PDF may be wider or narrower. */
  fitWidth() {
    this.width = this.box.clientWidth;
    this.setScale((this.width - 2 * GAP) / (this.pages[this.current - this.from]?.w || 600), true);
  }

  zoom(factor) { this.zoomAt(this.scale * factor, this.box.clientWidth / 2, this.box.clientHeight / 2); }

  /** What is at x, y of the box stays there (or goes to tx, ty). */
  zoomAt(scale, x, y, tx = x, ty = y) {
    const { box } = this, top = box.scrollTop + y, p = this.pages[this.indexAt(top)];
    if (!p) return;
    const inPage = (top - p.el.offsetTop) / p.el.offsetHeight, inWidth = (box.scrollLeft + x - p.el.offsetLeft) / p.el.offsetWidth;
    this.setScale(scale);
    box.scrollTop = p.el.offsetTop + inPage * p.el.offsetHeight - ty;
    box.scrollLeft = p.el.offsetLeft + inWidth * p.el.offsetWidth - tx;
    this.look();
  }

  indexAt(y) {
    let lo = 0, hi = this.pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pages[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  get current() { return this.pages[this.indexAt(this.box.scrollTop + this.box.clientHeight / 3)]?.n || this.from; }

  goTo(n, y = 0) { this.back({ n: Math.min(Math.max(n, this.from), this.to), y }); this.look(); }

  // ---- drawing

  look() {
    if (!this.pages.length || this.closed || !this.box.clientHeight) return;
    const top = this.box.scrollTop, h = this.box.clientHeight;
    const a = this.indexAt(top - h * AHEAD), b = this.indexAt(top + h * (1 + AHEAD));
    for (let i = 0; i < this.pages.length; i++) if ((i < a - 1 || i > b + 1) && this.pages[i].drawn) this.wipe(this.pages[i]);
    this.wanted = this.pages.slice(a, b + 1).filter(p => p.drawn !== this.scale);
    const middle = top + h / 2;
    this.wanted.sort((p, q) => Math.abs(p.el.offsetTop + p.el.offsetHeight / 2 - middle) - Math.abs(q.el.offsetTop + q.el.offsetHeight / 2 - middle));
    this.work();
    const n = this.current;
    if (n !== this.told) { this.told = n; this.on.page?.(n); }
  }

  async work() {
    if (this.working) return;
    this.working = true;
    try {
      while (this.wanted?.length && !this.closed) await this.draw(this.wanted.shift());
    } finally { this.working = false; }
  }

  async draw(p) {
    const scale = this.scale;
    try {
      const page = await this.doc.getPage(p.n);
      const size = page.getViewport({ scale: 1 });
      p.view = size;
      if (!p.known) {
        p.known = true;
        if (Math.abs(size.width - p.w) > 1 || Math.abs(size.height - p.h) > 1) {     // not the size of the first page
          const place = this.place();
          p.w = size.width; p.h = size.height;
          this.size(p);
          this.back(place);
          if (this.fit && p.n === this.current) { this.fitWidth(); return; }
        }
      }
      if (!p.annots) {
        p.annots = await page.getAnnotations();
        this.marks.load(p.n, p.annots);
        this.hide(p);
      }
      const vp = page.getViewport({ scale });
      const dpr = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (vp.width * vp.height)));
      const canvas = document.createElement('canvas'), without = p.hidden.join();
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp, transform: dpr === 1 ? null : [dpr, 0, 0, dpr, 0, 0],
        annotationMode: this.lib.AnnotationMode.ENABLE_STORAGE }).promise;
      if (this.closed || this.scale !== scale) { canvas.width = 0; return; }
      let text = p.drawn === -1 && p.textScale === scale ? p.text : null;          // only the picture is new: a selection stays
      if (!text) {
        text = document.createElement('div');
        text.className = 'textLayer';
        const layer = new this.lib.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp });
        await layer.render();
        if (this.closed || this.scale !== scale) { canvas.width = 0; return; }
        this.wipe(p);
        p.text = text;
        p.textScale = scale;
        p.marks = svg('svg', { class: 'marks', viewBox: `0 0 ${p.w} ${p.h}`, preserveAspectRatio: 'none' });
        p.el.append(canvas, p.marks, text);
        this.mark(p);
      } else {
        const old = p.el.querySelector('canvas');
        old.replaceWith(canvas);
        old.width = 0;
      }
      p.drawn = scale;
      p.without = without;                          // the annotations this picture leaves out
      this.paintPage(p);
      this.refresh([p.n]);                          // they may have changed while it was drawn
    } catch (e) {
      if (!this.closed) { p.drawn = scale; this.on.error?.(e, p.n); }
    }
  }

  wipe(p) {
    const c = p.el.querySelector('canvas');
    if (c) c.width = c.height = 0;          // gives the memory back at once
    p.el.replaceChildren();
    p.drawn = 0;
    p.text = p.marks = p.letters = null;
    p.ranges = null;
    this.paintFound();
  }

  // ---- the marks

  /** pdf.js leaves out the annotations that are marked so in its storage. */
  hide(p) {
    const now = this.marks.hidden(p.n), before = p.hidden || [], store = this.doc.annotationStorage;
    for (const id of before) if (!now.includes(id)) store.remove(id);
    for (const id of now) if (!before.includes(id)) store.setValue(id, { noView: true });
    p.hidden = now;
  }

  /** Marks of these pages changed: draw them again, and the page below when something in the file is to disappear. */
  refresh(ns) {
    let again = false;
    for (const n of ns) {
      const p = this.pages[n - this.from];
      if (!p?.annots) continue;
      this.hide(p);
      if (p.drawn > 0 && p.without !== p.hidden.join()) { p.drawn = -1; again = true; }
      this.paintPage(p);
    }
    if (again) this.look();
  }

  paintPage(p) {
    if (!p.marks || !p.view) return;
    const out = [], at = q => { const r = []; for (let i = 0; i < q.length; i += 2) r.push(...p.view.convertToViewportPoint(q[i], q[i + 1])); return r; };
    for (const m of this.marks.drawn(p.n)) {
      const c = css(m.color);
      if (m.type === 'Highlight') out.push(svg('path', { d: m.quads.map(at).map(q => `M${q[0]} ${q[1]}L${q[2]} ${q[3]}L${q[6]} ${q[7]}L${q[4]} ${q[5]}Z`).join(''), fill: c, 'fill-opacity': m.base ? 0.45 : m.opacity, class: 'ink' }));
      else if (m.quads) for (const q of m.quads.map(at)) {
        const [a, b, w] = m.type === 'StrikeOut' ? [[(q[0] + q[4]) / 2, (q[1] + q[5]) / 2], [(q[2] + q[6]) / 2, (q[3] + q[7]) / 2], 1] : underline(q);
        out.push(svg('path', { d: `M${a[0]} ${a[1]}L${b[0]} ${b[1]}`, stroke: c, 'stroke-width': w }));
      } else if (m.ink) out.push(svg('path', { d: m.ink.map(s => curve(at(s), { m: 'M', l: 'L', c: 'C' })).join(''), stroke: c, 'stroke-width': m.width, 'stroke-opacity': m.opacity, class: m.opacity < 1 ? 'ink' : '' }));
      else if (m.at) { const [x, y] = at(m.at); out.push(svg('path', { d: `M${x + 1} ${y + 1}h18v14h-9l-4 4v-4h-5z M${x + 4.5} ${y + 5}h11 M${x + 4.5} ${y + 8}h11 M${x + 4.5} ${y + 11}h11`, fill: c, stroke: '#594d1a', 'stroke-width': 1 })); }
    }
    for (const m of this.marks.visible(p.n)) if (m.contents && MARKUP.has(m.type) && m.quads) {          // a comment: a small sign behind the last line
      const q = at(m.quads.at(-1)), x = Math.min(Math.max(q[2], q[6]) + 1, p.w - 11), y = Math.min(q[1], q[7]) - 3;
      out.push(svg('path', { d: `M${x} ${y}h9v7h-4.5l-2.5 2.5v-2.5h-2z`, fill: css(m.color), stroke: '#594d1a', 'stroke-width': 0.7 }));
    }
    if (this.chosen?.page === p.n) for (const r of this.boxes(this.chosen, at)) out.push(svg('rect', { x: r[0] - 2, y: r[1] - 2, width: r[2] - r[0] + 4, height: r[3] - r[1] + 4, class: 'chosen' }));
    p.marks.replaceChildren(...out);
  }
  boxes(m, at) {
    return (m.quads || (m.ink ? [m.ink.flat()] : m.at ? [[m.at[0], m.at[1], m.at[0] + 20, m.at[1] - 20]] : [m.rect])).map(at).map(q => {
      const xs = q.filter((_, i) => i % 2 === 0), ys = q.filter((_, i) => i % 2);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    });
  }
  choose(m) {
    const old = this.chosen;
    this.chosen = m;
    for (const n of new Set([old?.page, m?.page])) if (n) this.paintPage(this.pages[n - this.from]);
  }
  /** Where a mark is on the screen, for a box beside it. */
  screenBox(m) {
    const p = this.pages[m.page - this.from], o = p.el.getBoundingClientRect(), all = this.boxes(m, q => { const r = []; for (let i = 0; i < q.length; i += 2) r.push(...p.view.convertToViewportPoint(q[i], q[i + 1])); return r; });
    const [x0, y0, x1, y1] = [Math.min(...all.map(r => r[0])), Math.min(...all.map(r => r[1])), Math.max(...all.map(r => r[2])), Math.max(...all.map(r => r[3]))].map(v => v * this.scale);
    return { left: o.left + x0, right: o.left + x1, top: o.top + y0, bottom: o.top + y1 };
  }

  // ---- places on a page: x, y in the units of the page at scale 1, from its upper left corner

  pointAt(cx, cy) {
    const box = this.box.getBoundingClientRect(), p = this.pages[this.indexAt(this.box.scrollTop + cy - box.top)];
    if (!p?.text || !p.view) return null;
    const at = this.pointOn(p, cx, cy, false);
    return at.x < -4 || at.y < -4 || at.x > p.w + 4 || at.y > p.h + 4 ? null : { p, ...at };
  }
  pointOn(p, cx, cy, inside = true) {
    const o = p.el.getBoundingClientRect(), x = (cx - o.left) / this.scale, y = (cy - o.top) / this.scale;
    return inside ? { x: Math.min(p.w, Math.max(0, x)), y: Math.min(p.h, Math.max(0, y)) } : { x, y };
  }
  toPdf(p, x, y) { return p.view.convertToPdfPoint(x, y); }
  quads(p, rects, vertical) {
    return rects.map(r => { const c = corners(r, vertical), out = []; for (let i = 0; i < 8; i += 2) out.push(...this.toPdf(p, c[i], c[i + 1]).map(v => Math.round(v * 100) / 100)); return out; });
  }

  click(e) {
    if (e.target.closest('button') || !getSelection().isCollapsed) return;
    const at = this.pointAt(e.clientX, e.clientY), now = performance.now(), last = this.tapped;
    this.tapped = { t: now, x: e.clientX, y: e.clientY };
    if (last && now - last.t < 320 && Math.hypot(last.x - e.clientX, last.y - e.clientY) < 30) { this.tapped = null; return this.doubleTap(at, e.clientX, e.clientY); }
    if (at) this.on.tap?.(at, e.clientX, e.clientY);
  }

  /** Two taps: the column that was tapped fills the width; two more: the whole page. */
  doubleTap(at, cx, cy) {
    getSelection().removeAllRanges();
    if (!this.fit || !at) return this.fitWidth();
    const o = at.p.el.getBoundingClientRect(), box = this.box.getBoundingClientRect(), spans = [...at.p.text.querySelectorAll('span')].map(s => s.getBoundingClientRect()).filter(r => r.width > 4)
      .map(r => ({ x0: (r.left - o.left) / this.scale, x1: (r.right - o.left) / this.scale, y: ((r.top + r.bottom) / 2 - o.top) / this.scale }));
    const near = spans.filter(s => Math.abs(s.y - at.y) < 120 && s.x0 - 30 < at.x && s.x1 + 30 > at.x && s.x1 - s.x0 < at.p.w * 0.62);
    let [x0, x1] = near.length ? [Math.min(...near.map(s => s.x0)), Math.max(...near.map(s => s.x1))] : [at.x - at.p.w / 4, at.x + at.p.w / 4];
    if (x1 - x0 > at.p.w * 0.85 || x1 - x0 < 60) [x0, x1] = [at.x - at.p.w / 4, at.x + at.p.w / 4];
    const scale = Math.min(4, (this.box.clientWidth - 24) / (x1 - x0));
    this.zoomAt(Math.max(scale, this.scale * 1.15), cx - box.left, cy - box.top, cx - box.left, cy - box.top);
    this.box.scrollLeft = at.p.el.offsetLeft + x0 * this.scale - 12;
    this.look();
  }

  /** The link of the PDF at a point: { page, y } or { url } */
  async linkAt({ p, x, y }) {
    const [a, b] = this.toPdf(p, x, y), hit = (p.annots || []).filter(l => l.subtype === 'Link' && a >= l.rect[0] - 2 && a <= l.rect[2] + 2 && b >= l.rect[1] - 2 && b <= l.rect[3] + 2)[0];
    if (!hit) return null;
    if (hit.url) return { url: hit.url };
    if (hit.action) return { page: { NextPage: p.n + 1, PrevPage: p.n - 1, FirstPage: this.from, LastPage: this.to }[hit.action] || null, y: 0 };
    return hit.dest ? this.place_(hit.dest) : null;
  }
  async place_(dest) {
    if (typeof dest === 'string') dest = await this.doc.getDestination(dest);
    if (!dest) return null;
    const n = typeof dest[0] === 'object' ? await this.doc.getPageIndex(dest[0]) + 1 : dest[0] + 1, top = { XYZ: dest[3], FitH: dest[2], FitBH: dest[2], FitR: dest[5] }[dest[1]?.name];
    if (typeof top !== 'number') return { page: n, y: 0 };
    const v = (await this.doc.getPage(n)).getViewport({ scale: 1 });
    return { page: n, y: Math.max(0, Math.min(0.95, (v.convertToViewportPoint(0, top)[1] - 12) / v.height)) };
  }

  /** Reads the marks of all pages, for the list of them. */
  async readAll(go = () => true) {
    for (const p of this.pages) {
      if (this.closed || !go()) return false;
      if (p.annots) continue;
      const page = await this.doc.getPage(p.n), annots = await page.getAnnotations();
      if (p.annots || this.closed) continue;
      p.view = page.getViewport({ scale: 1 });
      p.annots = annots;
      this.marks.load(p.n, annots);
      this.hide(p);
    }
    return true;
  }

  /** The words under a mark, from the text of the PDF (the places of the letters in a line are estimated). */
  async textUnder(m) {
    if (m.text != null) return m.text;
    const p = this.pages[m.page - this.from], page = await this.doc.getPage(m.page), { Util } = this.lib;
    p.items ||= page.getTextContent().then(({ items, styles }) => items.filter(i => i.str?.trim()).map(i => {
      const t = Util.transform(p.view.transform, i.transform), size = Math.hypot(t[2], t[3]) || i.height, across = Math.abs(t[0]) >= Math.abs(t[1]);
      const down = styles[i.fontName]?.vertical;
      return { str: i.str, x: down ? t[4] - size / 2 : t[4], y: down || !across ? t[5] : t[5] - size * 0.8, w: down ? size : i.width, h: down ? i.height : size, down };
    }));
    const out = [], boxes = this.boxes(m, q => { const r = []; for (let i = 0; i < q.length; i += 2) r.push(...p.view.convertToViewportPoint(q[i], q[i + 1])); return r; });
    for (const i of await p.items) {
      for (const [x0, y0, x1, y1] of boxes) {
        if (i.down ? i.x + i.w / 2 < x0 || i.x + i.w / 2 > x1 : i.y + i.h * 0.45 < y0 || i.y + i.h * 0.45 > y1) continue;
        const [from, to, len, start] = i.down ? [y0, y1, i.h, i.y] : [x0, x1, i.w, i.x];
        for (const w of i.str.matchAll(/[^\s\u3000-\u30ff\u3400-\u9fff]+|[\u3000-\u30ff\u3400-\u9fff]/gu)) {
          const c = start + len * (w.index + w[0].length / 2) / i.str.length;
          if (c > from && c < to) out.push(w[0]);
        }
        break;
      }
    }
    return (m.text = tidy(out.join(' ')));
  }

  // ---- the words that were searched for

  setTerms(terms) {
    this.terms = terms;
    for (const p of this.pages) if (p.drawn) this.mark(p);
    this.paintFound();
  }

  mark(p) {
    p.ranges = [];
    if (this.terms.length && globalThis.Highlight) {
      const nodes = [], walk = document.createTreeWalker(p.el.querySelector('.textLayer') || p.el, NodeFilter.SHOW_TEXT);
      let text = '';
      while (walk.nextNode()) {
        nodes.push([text.length, walk.currentNode]);
        text += walk.currentNode.data;
        // a word goes on in the next line ("gram-" + "mar"): the hyphen counts as nothing; else the pieces are words apart
        if (!/[\u3040-\u30ff\u3400-\u9fff]$/.test(text)) text += ' ';
      }
      const at = (pos, end) => {
        let i = nodes.findLastIndex(([start]) => (end ? start < pos : start <= pos));
        if (i < 0) i = 0;
        const [start, node] = nodes[i];
        return [node, Math.min(pos - start, node.data.length)];
      };
      if (nodes.length) for (const [a, b] of places(this.terms, text)) {
        const r = new Range();
        r.setStart(...at(a)); r.setEnd(...at(b, true));
        p.ranges.push(r);
      }
    }
    this.paintFound();
  }

  paintFound() {
    if (!globalThis.Highlight) return;
    CSS.highlights.set('found', new Highlight(...this.pages.flatMap(p => p.ranges || [])));
  }

  /** Bring something of a page into view, once the page is drawn. box(p): its place on the screen */
  async show(n, box) {
    const p = this.pages[n - this.from];
    for (let i = 0; i < 60 && p && !p.drawn && !this.closed; i++) await new Promise(r => setTimeout(r, 100));
    const rect = p?.drawn && box(p), view = this.box.getBoundingClientRect();
    if (rect && (rect.top < view.top + 40 || rect.bottom > view.bottom - 60)) this.box.scrollTop += rect.top - view.top - view.height / 3;
    if (rect && (rect.left < view.left || rect.right > view.right)) this.box.scrollLeft += rect.left - view.left - Math.max(20, (view.width - rect.right + rect.left) / 2);
  }
  showFound(n) { return this.show(n, p => p.ranges?.[0]?.getBoundingClientRect()); }
  async showMark(m) { await this.show(m.page, () => this.screenBox(m)); this.choose(m); setTimeout(() => { if (this.chosen === m && !this.closed) this.choose(null); }, 1600); }

  /** The table of contents of the PDF: [{ title, page, y, depth }] */
  async outline() {
    const out = [];
    const walk = async (list, depth) => {
      for (const o of list || []) {
        const to = await this.place_(o.dest).catch(() => null);         // a broken entry has no page
        if (!to || (to.page >= this.from && to.page <= this.to)) out.push({ title: o.title, page: to?.page ?? null, y: to?.y || 0, depth });
        if (out.length < 400) await walk(o.items, depth + 1);
      }
    };
    await walk(await this.doc.getOutline(), 0);
    return out;
  }

  // ---- two fingers: the pages are stretched while the fingers move, and drawn sharp when they are lifted

  wirePinch() {
    const box = this.box, o = { passive: false, signal: this.off.signal }, dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const pen = e => [...e.touches].some(t => t.touchType === 'stylus');
    let start = null;
    box.addEventListener('touchstart', e => {
      if (e.touches.length !== 2 || !this.pages.length || pen(e)) return;
      e.preventDefault();
      const r = box.getBoundingClientRect(), t = e.touches;
      const x = (t[0].clientX + t[1].clientX) / 2 - r.left, y = (t[0].clientY + t[1].clientY) / 2 - r.top;
      start = { d: dist(t), scale: this.scale, x, y, tx: x, ty: y, k: 1 };
      this.sheet.style.transformOrigin = `${box.scrollLeft + x}px ${box.scrollTop + y}px`;
    }, o);
    box.addEventListener('touchmove', e => {
      if (!start || e.touches.length !== 2) return;
      e.preventDefault();
      const r = box.getBoundingClientRect(), t = e.touches;
      start.k = Math.min(6 / start.scale, Math.max(0.3 / start.scale, dist(t) / start.d));
      start.tx = (t[0].clientX + t[1].clientX) / 2 - r.left; start.ty = (t[0].clientY + t[1].clientY) / 2 - r.top;      // the page goes along with the fingers
      this.sheet.style.transform = `translate(${start.tx - start.x}px, ${start.ty - start.y}px) scale(${start.k})`;
    }, o);
    const end = () => {
      if (!start) return;
      const { k, x, y, tx, ty, scale } = start;
      start = null;
      this.sheet.style.transform = '';
      if (Math.abs(k - 1) < 0.02) { box.scrollTop -= ty - y; box.scrollLeft -= tx - x; return; }
      this.zoomAt(scale * k, x, y, tx, ty);
    };
    box.addEventListener('touchend', end, o);
    box.addEventListener('touchcancel', end, o);
    box.addEventListener('gesturestart', e => e.preventDefault(), o);          // Safari's own zoom of the whole page
  }
}
