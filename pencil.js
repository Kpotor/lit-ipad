// Writing on the pages of a Viewer. The Pencil writes with the chosen tool, a finger scrolls, zooms and taps as before;
// with `finger` on, one finger writes, too. The mouse of a PC writes when a tool is chosen (to try the app there).
//
// On the iPad the strokes come from the touch events: only those can be told not to scroll the page while a finger
// still does. What pointer events add there is the positions between two events, where Safari gives them.
import { letters, lines, nearest, thin, words } from './textpick.js';
import { curve, underline } from './pdfedit.js';
import { css } from './marks.js';

const TAP = 6;                    // px: less movement than this is a tap
const RUB = 7;                    // radius of the eraser, in points of the page
const MARKER = 11;                // width of the marker where there is no text

export class Pencil {
  /** tool(): { kind: 'highlight' | 'underline' | 'pen' | 'note' | 'eraser' | null, color, width }; on: { tap(point, x, y), note(point) } */
  constructor(viewer, { tool, finger, on }) {
    this.v = viewer; this.tool = tool; this.finger = finger; this.on = on;
    this.live = viewer.box.parentElement.appendChild(Object.assign(document.createElement('canvas'), { className: 'live' }));
    const box = viewer.box, off = this.off = new AbortController(), o = { passive: false, signal: off.signal };
    box.addEventListener('touchstart', e => this.touchStart(e), o);
    box.addEventListener('touchmove', e => this.touchMove(e), o);
    box.addEventListener('touchend', e => this.touchEnd(e), o);
    box.addEventListener('touchcancel', e => this.touchEnd(e, true), o);
    box.addEventListener('pointermove', e => {
      if (e.pointerType === 'pen' && this.touch != null) this.between = (e.getCoalescedEvents?.() || []).map(c => [c.clientX, c.clientY]);
      else if (this.mouse === e.pointerId) { this.move([[e.clientX, e.clientY]]); e.preventDefault(); }
    }, o);
    box.addEventListener('pointerdown', e => {
      // a pen that sends no touch events (Windows) is taken like the mouse
      if (e.button || !(e.pointerType === 'mouse' || (e.pointerType === 'pen' && !('ontouchstart' in window))) || !this.tool().kind) return;
      if (!this.start(e.clientX, e.clientY)) return;
      this.mouse = e.pointerId;
      box.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    }, o);
    for (const kind of ['pointerup', 'pointercancel']) box.addEventListener(kind, e => { if (this.mouse === e.pointerId) { this.mouse = null; this.stroke = performance.now(); this.end(kind === 'pointercancel'); } }, o);
    box.addEventListener('click', e => { if (performance.now() - this.stroke < 100) { this.stroke = 0; e.stopImmediatePropagation(); } }, { capture: true, signal: off.signal });       // the end of a stroke is no tap
    box.addEventListener('mousedown', e => { if (this.tool().kind) e.preventDefault(); }, o);        // no selecting with the mouse while writing
  }
  close() { this.off.abort(); this.live.remove(); cancelAnimationFrame(this.frame); }

  // ---- fingers and the Pencil

  touchStart(e) {
    const t = [...e.changedTouches].find(t => t.touchType === 'stylus');
    if (this.touch != null) {
      // the hand that rests on the glass must not move the page; a second finger, though, means zooming
      if (this.stylus) e.preventDefault(); else if (e.touches.length > 1) { this.touch = null; this.end(true); }
      return;
    }
    const by = t || (this.finger() && e.touches.length === 1 ? e.changedTouches[0] : null);
    if (!by || !this.tool().kind) return;
    e.preventDefault();                              // no scrolling, no selecting, no Scribble
    if (this.start(by.clientX, by.clientY)) { this.touch = by.identifier; this.stylus = !!t; this.between = null; }
  }
  touchMove(e) {
    if (this.touch == null) return;
    e.preventDefault();
    const t = [...e.changedTouches].find(t => t.identifier === this.touch);
    if (!t) return;
    this.move(this.between?.length ? this.between : [[t.clientX, t.clientY]]);
    this.between = null;
  }
  touchEnd(e, cancelled = false) {
    if (this.touch == null) return;
    if (this.stylus) e.preventDefault();
    const t = [...e.changedTouches].find(t => t.identifier === this.touch);
    if (!t) return;
    this.touch = null;
    if (!cancelled) this.move([[t.clientX, t.clientY]]);
    if (!this.stylus) e.preventDefault();            // no click after a line drawn with the finger
    this.end(cancelled);
  }

  // ---- one stroke

  start(x, y) {
    const at = this.v.pointAt(x, y), tool = this.tool();
    if (!at) return false;
    getSelection()?.removeAllRanges();
    this.s = { tool, p: at.p, from: [x, y], last: [x, y], moved: false, pts: [at.x, at.y], gone: new Set() };
    if (tool.kind === 'highlight' || tool.kind === 'underline') {
      const l = this.s.letters = at.p.letters ||= letters(at.p.text, at.p.el, this.v.scale), [i, far] = nearest(l, at.x, at.y);
      if (i >= 0 && far < Math.max(10, 1.3 * (l.list[i].y1 - l.list[i].y0))) this.s.first = this.s.end = i;       // else: a line drawn by hand, where there is no text
    }
    if (tool.kind === 'eraser') this.rub();
    this.paint();
    return true;
  }

  move(points) {
    const s = this.s;
    if (!s) return;
    for (const [x, y] of points) {
      if (Math.hypot(x - s.from[0], y - s.from[1]) > TAP) s.moved = true;
      if (Math.hypot(x - s.last[0], y - s.last[1]) < 0.8) continue;
      s.last = [x, y];
      const at = this.v.pointOn(s.p, x, y);
      s.pts.push(at.x, at.y);
    }
    if (s.first != null) s.end = nearest(s.letters, s.pts.at(-2), s.pts.at(-1))[0];
    if (s.tool.kind === 'eraser') this.rub();
    this.frame ||= requestAnimationFrame(() => { this.frame = 0; this.paint(); });
  }

  end(cancelled) {
    const s = this.s, { kind, color, width } = s?.tool || {};
    this.s = null;
    this.clear();
    if (!s) return;
    const marks = this.v.marks;
    if (kind === 'eraser') { for (const id of s.gone) marks.all.get(id).rubbed = false; if (cancelled) this.v.refresh([s.p.n]); else marks.remove([...s.gone]); return; }
    if (cancelled) return;
    if (kind === 'note' || (!s.moved && kind !== 'pen')) {
      const point = { p: s.p, x: s.pts[0], y: s.pts[1] };
      return kind === 'note' && !marks.at(s.p.n, this.v.toPdf(s.p, point.x, point.y), 4) ? this.on.note(point) : this.on.tap(point, ...s.from);
    }
    const page = s.p.n, pdf = p => { const out = []; for (let i = 0; i < p.length; i += 2) out.push(...this.v.toPdf(s.p, p[i], p[i + 1]).map(v => Math.round(v * 100) / 100)); return out; };
    if (kind === 'pen') { marks.add({ page, type: 'Ink', color, width, ink: [pdf(thin(s.pts))] }); return; }
    if (s.first != null) {
      const { rects, text } = this.picked(s);
      if (rects.length) marks.add({ page, type: kind === 'highlight' ? 'Highlight' : 'Underline', color, opacity: kind === 'highlight' ? 0.45 : 1, quads: this.v.quads(s.p, rects, s.letters.vertical), text });
      return;
    }
    marks.add({ page, type: 'Ink', color, ...(kind === 'highlight' ? { width: MARKER, opacity: 0.45 } : { width: 1.5 }), ink: [pdf(this.straight(s.pts))] });
  }

  picked(s) { return lines(s.letters, ...words(s.letters, s.first, s.end)); }
  /** A nearly level (or upright) line becomes exactly that. */
  straight(p) {
    const [x0, y0, x1, y1] = [p[0], p[1], p.at(-2), p.at(-1)], w = Math.abs(x1 - x0), t = Math.abs(y1 - y0);
    if (Math.min(w, t) > 0.12 * Math.max(w, t)) return thin(p, 0.3);
    return w > t ? [x0, (y0 + y1) / 2, x1, (y0 + y1) / 2] : [(x0 + x1) / 2, y0, (x0 + x1) / 2, y1];
  }

  rub() {
    const s = this.s, n = s.pts.length, [x, y] = [s.pts[n - 2], s.pts[n - 1]], [a, b] = n > 3 ? [s.pts[n - 4], s.pts[n - 3]] : [x, y], steps = Math.ceil(Math.hypot(x - a, y - b) / RUB) || 1;
    for (let i = 1; i <= steps; i++) {
      for (let m; (m = this.v.marks.at(s.p.n, this.v.toPdf(s.p, a + (x - a) * i / steps, b + (y - b) * i / steps), RUB)) && !s.gone.has(m.id);) {
        s.gone.add(m.id); m.rubbed = true;                      // not seen from now on; taken out when the Pencil is lifted
        this.v.refresh([s.p.n]);
      }
    }
  }

  // ---- the stroke while it is drawn, on a canvas over the visible part of the page

  clear() { this.live.width = this.live.width; this.live.style.display = 'none'; }
  paint() {
    const s = this.s, box = this.v.box.getBoundingClientRect(), host = this.v.box.parentElement.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1), c = this.live;
    if (!s) return;
    if (c.width !== Math.round(box.width * dpr) || c.height !== Math.round(box.height * dpr)) { c.width = Math.round(box.width * dpr); c.height = Math.round(box.height * dpr); }
    Object.assign(c.style, { display: '', left: `${box.left - host.left}px`, top: `${box.top - host.top}px`, width: `${box.width}px`, height: `${box.height}px`, mixBlendMode: s.tool.kind === 'highlight' ? 'multiply' : '' });
    const g = c.getContext('2d'), page = s.p.el.getBoundingClientRect(), k = this.v.scale * dpr, { kind, color, width } = s.tool;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    g.setTransform(k, 0, 0, k, (page.left - box.left) * dpr, (page.top - box.top) * dpr);
    g.lineCap = g.lineJoin = 'round';
    if (kind === 'eraser') {
      g.strokeStyle = '#888'; g.lineWidth = 1 / this.v.scale;
      g.beginPath(); g.arc(s.pts.at(-2), s.pts.at(-1), RUB, 0, 7); g.stroke();
      return;
    }
    if (kind === 'note' || (!s.moved && kind !== 'pen')) return;
    g.strokeStyle = g.fillStyle = css(color);
    if (s.first != null) {
      const { rects } = this.picked(s);
      if (kind === 'highlight') { g.globalAlpha = 0.45; for (const [x0, y0, x1, y1] of rects) g.fillRect(x0, y0, x1 - x0, y1 - y0); } else for (const r of rects) {
        const [a, b, w] = underline(corners(r, s.letters.vertical));
        g.lineWidth = w; g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke();
      }
      return;
    }
    if (kind !== 'pen') { g.lineWidth = kind === 'highlight' ? MARKER : 1.5; g.globalAlpha = kind === 'highlight' ? 0.45 : 1; g.stroke(new Path2D(curve(this.straight(s.pts), { m: 'M', l: 'L', c: 'C' }))); return; }
    g.lineWidth = width;
    g.stroke(new Path2D(curve(s.pts, { m: 'M', l: 'L', c: 'C' })));
  }
}

/** The four corners of a line of text: upper left, upper right, lower left, lower right as one reads it. For vertical text the
 *  line beside it is to be on the right. */
export const corners = ([x0, y0, x1, y1], vertical) => (vertical ? [x0, y0, x0, y1, x1, y0, x1, y1] : [x0, y0, x1, y0, x0, y1, x1, y1]);
