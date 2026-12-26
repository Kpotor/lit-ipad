// Shows a PDF for reading: pages one below the other, two fingers to zoom, text that can be selected (copy, look
// up, translate with the iPad's own menu). It does not change the PDF.
import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';
import { places } from './match.js';

const here = new URL('.', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = here + 'vendor/pdfjs/pdf.worker.min.mjs';

const GAP = 10;
const MAX_PIXELS = 12e6;      // iPadOS does not draw a canvas much larger than this
const AHEAD = 1.2;            // pages are drawn this many screens before they come into view

export class Viewer {
  /** box: the element that scrolls. on: { page(n), error(e) } */
  constructor(box, on = {}) {
    this.box = box;
    this.on = on;
    this.pages = [];
    this.scale = 1;
    this.fit = true;
    this.terms = [];
    this.sheet = box.appendChild(Object.assign(document.createElement('div'), { className: 'sheet' }));
    this.onScroll = () => { this.due ||= requestAnimationFrame(() => { this.due = 0; this.look(); }); };
    box.addEventListener('scroll', this.onScroll, { passive: true });
    this.resize = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => { if (this.fit && this.doc && box.clientWidth && box.clientWidth !== this.width) this.fitWidth(); }, 120);
    });
    this.resize.observe(box);
    this.wirePinch();
  }

  async open(data, { page = 1, from = 1, to = null } = {}) {
    // a copy: pdf.js hands the buffer over to its worker
    this.doc = await pdfjs.getDocument({ data: new Uint8Array(data.slice(0)), cMapUrl: here + 'vendor/pdfjs/cmaps/', cMapPacked: true,
      standardFontDataUrl: here + 'vendor/pdfjs/standard_fonts/', isEvalSupported: false }).promise;
    if (this.closed) return this.doc.destroy();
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
    this.fitWidth(true);
    this.goTo(page);
  }

  close() {
    this.closed = true;
    this.resize.disconnect();
    this.box.removeEventListener('scroll', this.onScroll);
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

  /** Where the reader is: the page at the top edge and how far into it (0–1). */
  place() {
    const p = this.pages[this.indexAt(this.box.scrollTop)];
    return p && { n: p.n, y: (this.box.scrollTop - p.el.offsetTop) / Math.max(1, p.el.offsetHeight) };
  }

  back(place) {
    const p = place && this.pages[place.n - this.from];
    if (p) this.box.scrollTop = p.el.offsetTop + place.y * p.el.offsetHeight;
  }

  setScale(scale, fit = false) {
    const place = this.place();
    this.scale = Math.min(6, Math.max(0.3, scale));
    this.fit = fit;
    this.layout();
    this.back(place);
    for (const p of this.pages) if (p.drawn) p.stale = true;      // the old picture stays, stretched, until the new one is there
    this.look();
  }

  fitWidth(first = false) {
    this.width = this.box.clientWidth;
    const widest = this.pages.reduce((w, p) => Math.max(w, p.known || first ? p.w : 0), 0) || this.pages[0]?.w || 600;
    this.setScale((this.width - 2 * GAP) / widest, true);
  }

  zoom(factor) { this.setScale(this.scale * factor); }

  indexAt(y) {
    let lo = 0, hi = this.pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pages[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  get current() { return this.pages[this.indexAt(this.box.scrollTop + this.box.clientHeight / 3)]?.n || this.from; }

  goTo(n) {
    const p = this.pages[Math.min(Math.max(n, this.from), this.to) - this.from];
    if (p) { this.box.scrollTop = p.el.offsetTop - GAP; this.look(); }
  }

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
      if (!p.known) {
        p.known = true;
        if (Math.abs(size.width - p.w) > 1 || Math.abs(size.height - p.h) > 1) {     // not the size of the first page
          const place = this.place();
          p.w = size.width; p.h = size.height;
          this.size(p);
          this.back(place);
          if (this.fit && p.w * this.scale > this.width) { this.fitWidth(); return; }
        }
      }
      const vp = page.getViewport({ scale });
      const dpr = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (vp.width * vp.height)));
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp, transform: dpr === 1 ? null : [dpr, 0, 0, dpr, 0, 0] }).promise;
      if (this.closed || this.scale !== scale) { canvas.width = 0; return; }
      const text = document.createElement('div');
      text.className = 'textLayer';
      const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp });
      await layer.render();
      if (this.closed || this.scale !== scale) { canvas.width = 0; return; }
      this.wipe(p);
      p.el.append(canvas, text);
      p.drawn = scale;
      this.mark(p);
    } catch (e) {
      if (!this.closed) { p.drawn = scale; this.on.error?.(e, p.n); }
    }
  }

  wipe(p) {
    const c = p.el.querySelector('canvas');
    if (c) c.width = c.height = 0;          // gives the memory back at once
    p.el.replaceChildren();
    p.drawn = 0;
    p.ranges = null;
    this.paintMarks();
  }

  // ---- the words that were searched for

  setTerms(terms) {
    this.terms = terms;
    for (const p of this.pages) if (p.drawn) this.mark(p);
    this.paintMarks();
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
    this.paintMarks();
  }

  paintMarks() {
    if (!globalThis.Highlight) return;
    CSS.highlights.set('found', new Highlight(...this.pages.flatMap(p => p.ranges || [])));
  }

  /** Bring the first marked word of a page into view, once it is drawn. */
  async showMark(n) {
    const p = this.pages[n - this.from];
    for (let i = 0; i < 60 && p && !p.drawn && !this.closed; i++) await new Promise(r => setTimeout(r, 100));
    const rect = p?.ranges?.[0]?.getBoundingClientRect(), box = this.box.getBoundingClientRect();
    if (rect && (rect.top < box.top + 40 || rect.bottom > box.bottom - 60)) this.box.scrollTop += rect.top - box.top - box.height / 3;
  }

  /** The table of contents of the PDF: [{ title, page, depth }] */
  async outline() {
    const out = [];
    const walk = async (list, depth) => {
      for (const o of list || []) {
        let page = null;
        try {
          const dest = typeof o.dest === 'string' ? await this.doc.getDestination(o.dest) : o.dest;
          if (dest) page = typeof dest[0] === 'object' ? await this.doc.getPageIndex(dest[0]) + 1 : dest[0] + 1;
        } catch { /* a broken entry has no page */ }
        if (page == null || (page >= this.from && page <= this.to)) out.push({ title: o.title, page, depth });
        if (out.length < 400) await walk(o.items, depth + 1);
      }
    };
    await walk(await this.doc.getOutline(), 0);
    return out;
  }

  // ---- two fingers: the pages are stretched while the fingers move, and drawn sharp when they are lifted

  wirePinch() {
    const box = this.box, dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    let start = null;
    box.addEventListener('touchstart', e => {
      if (e.touches.length !== 2 || !this.pages.length) return;
      e.preventDefault();
      const r = box.getBoundingClientRect(), t = e.touches;
      const x = (t[0].clientX + t[1].clientX) / 2 - r.left, y = (t[0].clientY + t[1].clientY) / 2 - r.top;
      start = { d: dist(t), scale: this.scale, x, y, sx: box.scrollLeft, sy: box.scrollTop, k: 1 };
      this.sheet.style.transformOrigin = `${box.scrollLeft + x}px ${box.scrollTop + y}px`;
    }, { passive: false });
    box.addEventListener('touchmove', e => {
      if (!start || e.touches.length !== 2) return;
      e.preventDefault();
      start.k = Math.min(6 / start.scale, Math.max(0.3 / start.scale, dist(e.touches) / start.d));
      this.sheet.style.transform = `scale(${start.k})`;
    }, { passive: false });
    const end = () => {
      if (!start) return;
      const { k, x, y, sx, sy, scale } = start;
      start = null;
      this.sheet.style.transform = '';
      if (Math.abs(k - 1) < 0.02) return;
      const i = this.indexAt(sy + y), p = this.pages[i];
      const inPage = (sy + y - p.el.offsetTop) / p.el.offsetHeight, inWidth = (sx + x - p.el.offsetLeft) / p.el.offsetWidth;
      this.setScale(scale * k);
      box.scrollTop = p.el.offsetTop + inPage * p.el.offsetHeight - y;      // what was between the fingers stays there
      box.scrollLeft = p.el.offsetLeft + inWidth * p.el.offsetWidth - x;
      this.look();
    };
    box.addEventListener('touchend', end);
    box.addEventListener('touchcancel', end);
    box.addEventListener('gesturestart', e => e.preventDefault());          // Safari's own zoom of the whole page
  }
}
