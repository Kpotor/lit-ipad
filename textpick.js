// Which words a stroke of the Pencil means: the letters of a page with their places (from the text layer), the letter
// nearest to a point, and the lines between two letters as rectangles. Horizontal and vertical text.

const slimmer = (a, b) => a < b - 0.1 && a > 0.4 * b;
const LATIN = /[\p{Script=Latin}\p{Nd}'’\u00ad-]/u;

/** The letters of a page in the order of the text: { list: [{ c, x0, y0, x1, y1 }], vertical, start(node) }. Units: page at scale 1. */
export function letters(layer, page, scale) {
  const o = page.getBoundingClientRect(), list = [], starts = new Map(), walk = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT), r = document.createRange();
  while (walk.nextNode()) {
    const node = walk.currentNode, text = node.data;
    starts.set(node, list.length);
    // the box of a letter is as high as the font of the browser needs, its line is as high as the letters in the PDF
    const line = node.parentElement.getBoundingClientRect();
    for (let i = 0; i < text.length; i++) {
      r.setStart(node, i); r.setEnd(node, i + 1);
      let { left, top, right, bottom } = r.getBoundingClientRect();
      if (slimmer(line.height, bottom - top)) ({ top, bottom } = line); else if (slimmer(line.width, right - left)) ({ left, right } = line);
      list.push({ c: text[i], x0: (left - o.left) / scale, y0: (top - o.top) / scale, x1: (right - o.left) / scale, y1: (bottom - o.top) / scale });
    }
  }
  let down = 0, across = 0;
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1], b = list[i], size = Math.max(a.y1 - a.y0, a.x1 - a.x0, 4), dx = Math.abs(b.x0 - a.x0), dy = Math.abs(b.y0 - a.y0);
    if (dx + dy > 2.5 * size || !a.c.trim() || !b.c.trim()) continue;
    if (dy > dx) down++; else across++;
  }
  return { list, vertical: down > across, starts };
}

/** The letter nearest to a point: [index, distance]. A letter of the same line is preferred to one above or below. */
export function nearest({ list, vertical }, x, y) {
  let best = -1, least = Infinity;
  for (let i = 0; i < list.length; i++) {
    const l = list[i];
    if (l.x1 <= l.x0 || !l.c.trim()) continue;
    const dx = Math.max(l.x0 - x, x - l.x1, 0), dy = Math.max(l.y0 - y, y - l.y1, 0), d = vertical ? 3 * dx + dy : dx + 3 * dy;
    if (d < least) { least = d; best = i; }
  }
  if (best < 0) return [-1, Infinity];
  const l = list[best];
  return [best, Math.hypot(Math.max(l.x0 - x, x - l.x1, 0), Math.max(l.y0 - y, y - l.y1, 0))];
}

/** Whole words: both ends are moved to the edges of a word in Latin letters. */
export function words({ list, vertical }, a, b) {
  if (a > b) [a, b] = [b, a];
  const latin = i => LATIN.test(list[i]?.c || ''), inWord = i => latin(i) || (list[i]?.c === '.' && latin(i - 1) && latin(i + 1));        // e.g., 3.5
  const joined = (i, k) => {                    // are the letters i and k = i + 1 of one word?
    if (!inWord(i) || !inWord(k)) return false;
    const p = list[i], q = list[k], size = Math.max(p.y1 - p.y0, 4);
    return vertical || (Math.abs(p.y0 - q.y0) < size / 2 && q.x0 - p.x1 < size * 0.25 && q.x0 > p.x0 - 1);
  };
  while (joined(a - 1, a)) a--;
  while (joined(b, b + 1)) b++;
  return [a, b];
}

/** The lines from letter a to letter b: { rects: [[x0, y0, x1, y1]], text } */
export function lines({ list, vertical }, a, b) {
  const rects = [];
  let text = '', line = null;
  for (let i = a; i <= b; i++) {
    const l = list[i];
    if (!l.c.trim() || l.x1 - l.x0 <= 0) { if (l.c.trim() === '' && text && !text.endsWith(' ')) text += ' '; continue; }
    const wide = vertical ? l.x1 - l.x0 : l.y1 - l.y0, shared = line && (vertical ? Math.min(line[2], l.x1) - Math.max(line[0], l.x0) : Math.min(line[3], l.y1) - Math.max(line[1], l.y0));
    const gap = line && (vertical ? l.y0 - line[3] : l.x0 - line[2]), back = line && (vertical ? l.y0 < line[1] - wide : l.x0 < line[0] - wide);
    if (line && !back && gap < 4 * wide && shared > 0.5 * Math.min(wide, vertical ? line[2] - line[0] : line[3] - line[1])) {
      line[0] = Math.min(line[0], l.x0); line[1] = Math.min(line[1], l.y0); line[2] = Math.max(line[2], l.x1); line[3] = Math.max(line[3], l.y1);
      if (gap > 0.2 * wide && !text.endsWith(' ') && LATIN.test(l.c)) text += ' ';
    } else {
      line = [l.x0, l.y0, l.x1, l.y1];
      rects.push(line);
      if (text && !text.endsWith(' ') && LATIN.test(text.at(-1)) && LATIN.test(l.c)) text += ' ';
    }
    text += l.c;
  }
  return { rects, text: tidy(text) };
}
/** gram- mar → grammar; no gaps between Japanese letters */
export const tidy = text => text.normalize('NFKC').replace(/\s+/g, ' ').replace(/(\p{L})[-\u00ad] (\p{Ll})/gu, '$1$2').replace(/ ([)\].,;:!?])/g, '$1').replace(/([([]) /g, '$1').replace(/([\u3000-\u30ff\u3400-\u9fff]) (?=[\u3000-\u30ff\u3400-\u9fff])/g, '$1').trim();

/** The letters of a selection made with a finger, on one page: [first, last] or null */
export function selected({ list, starts }, range) {
  let a = Infinity, b = -1;
  for (const [node, from] of starts) {
    if (!range.intersectsNode(node)) continue;
    const s = node === range.startContainer ? range.startOffset : 0, e = node === range.endContainer ? range.endOffset : node.data.length;
    if (e > s) { a = Math.min(a, from + s); b = Math.max(b, from + e - 1); }
  }
  while (a <= b && !list[a].c.trim()) a++;
  while (b >= a && !list[b].c.trim()) b--;
  return a <= b ? [a, b] : null;
}

/** A stroke with fewer points that looks the same (Ramer–Douglas–Peucker). p: [x, y, x, y, …] */
export function thin(p, by = 0.2) {
  const n = p.length / 2, keep = new Uint8Array(n), todo = [[0, n - 1]];
  keep[0] = keep[n - 1] = 1;
  while (todo.length) {
    const [a, b] = todo.pop(), dx = p[2 * b] - p[2 * a], dy = p[2 * b + 1] - p[2 * a + 1], len = Math.hypot(dx, dy);
    let far = 0, at = -1;
    for (let i = a + 1; i < b; i++) {
      const ex = p[2 * i] - p[2 * a], ey = p[2 * i + 1] - p[2 * a + 1], d = len < 1e-6 ? Math.hypot(ex, ey) : Math.abs(ex * dy - ey * dx) / len;
      if (d > far) { far = d; at = i; }
    }
    if (far > by || (at > 0 && b - a > 24)) { keep[at] = 1; todo.push([a, at], [at, b]); }
  }
  return p.filter((_, i) => keep[i >> 1]);
}
