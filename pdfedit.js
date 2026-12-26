// Adds, changes and removes annotations in a PDF. The file is not written anew: what changed is appended to it (an
// "incremental update"), so every byte that was there stays, and all other content with it. No page is drawn here.
//
//   const { data, changed } = await edit(bytes, wants)
//
// wants: what should be true afterwards, so that the same wish can be granted twice without harm:
//   { page, mark: {...} }                      this mark is in the PDF (it is added, or replaced when it is there already)
//   { page, target, gone: true }               the mark that target describes is not in the PDF
//   { page, target, patch: { color, contents } }   it is there (again), with these changes
// mark:   { id, type: Highlight | Underline | Ink | Text, color: [r, g, b] 0–1, opacity, width, quads: [[8 numbers]],
//           ink: [[x, y, …]], at: [x, y], contents, subject, made }   coordinates are those of the PDF
// target: { id, ref: '12R', type, rect }

import { Cipher } from './pdfcrypt.js';

export const AUTHOR = 'Literature app';                 // the same as the PC app (litlib/annotations.py: APP_AUTHOR)
const MARKUP = ['Highlight', 'Underline', 'StrikeOut', 'Squiggly'];

export class PdfError extends Error {}
const bad = text => { throw new PdfError(text); };

// ---------------------------------------------------------------- objects
// dictionary: Map with the names as keys ("/Type"); array: Array; the rest:
class Raw { constructor(text) { this.raw = text; } }                    // number, true, false, null: kept as it was written
class Name { constructor(name) { this.name = name; } }                  // with the slash
class Str { constructor(bytes) { this.bytes = bytes; } }
class Ref { constructor(num, gen) { this.num = num; this.gen = gen; } }
class Stream { constructor(dict, bytes) { this.dict = dict; this.bytes = bytes; } }

const raw = v => new Raw(typeof v === 'number' ? fmt(v) : String(v));
const name = s => new Name('/' + s);
const fmt = v => (Number.isInteger(v) ? String(v) : (Math.abs(v) < 5e-5 ? '0' : v.toFixed(3).replace(/\.?0+$/, '')));
const numberOf = v => (v instanceof Raw && /^[-+.\d]/.test(v.raw) ? parseFloat(v.raw) : NaN);
const latin = s => Uint8Array.from(s, c => c.charCodeAt(0));
const ascii = (bytes, a = 0, b = bytes.length) => { let s = ''; for (let i = a; i < b; i += 8192) s += String.fromCharCode(...bytes.subarray(i, Math.min(b, i + 8192))); return s; };

/** Text as a PDF string: ASCII as it is, everything else as UTF-16. */
function textString(s) {
  if (/^[\x09\x0a\x0d\x20-\x7e]*$/.test(s)) return new Str(latin(s));
  const out = new Uint8Array(2 + 2 * s.length);
  out.set([0xfe, 0xff]);
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out[2 + 2 * i] = c >> 8; out[3 + 2 * i] = c & 255; }
  return new Str(out);
}
const date = ms => {
  const d = new Date(ms), p = n => String(n).padStart(2, '0'), z = -d.getTimezoneOffset(), a = Math.abs(z);
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${z < 0 ? '-' : '+'}${p(Math.floor(a / 60))}'${p(a % 60)}'`;
};

const SPACE = new Uint8Array(256), DELIM = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) SPACE[c] = 1;
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
const digit = c => c >= 48 && c <= 57;

class Reader {
  constructor(bytes, pos = 0) { this.b = bytes; this.p = pos; }

  skip() {
    const b = this.b;
    for (;;) {
      while (SPACE[b[this.p]] && this.p < b.length) this.p++;
      if (b[this.p] !== 37) return;                                  // % comment
      while (this.p < b.length && b[this.p] !== 10 && b[this.p] !== 13) this.p++;
    }
  }

  word() {                                                           // up to the next space or delimiter
    const from = this.p, b = this.b;
    while (this.p < b.length && !SPACE[b[this.p]] && !DELIM[b[this.p]]) this.p++;
    return ascii(b, from, this.p);
  }

  int() { this.skip(); const w = this.word(); return /^\d+$/.test(w) ? Number(w) : bad(`number expected at ${this.p}`); }

  value(depth = 0) {
    if (depth > 200) bad('nested too deeply');
    this.skip();
    const b = this.b, c = b[this.p];
    if (c === undefined) bad('unexpected end');
    if (c === 47) { this.p++; return new Name('/' + this.word()); }
    if (c === 40) return this.literal();
    if (c === 91) {
      this.p++;
      const out = [];
      for (;;) { this.skip(); if (b[this.p] === 93) { this.p++; return out; } out.push(this.value(depth + 1)); }
    }
    if (c === 60) {
      if (b[this.p + 1] !== 60) return this.hex();
      this.p += 2;
      const out = new Map();
      for (;;) {
        this.skip();
        if (b[this.p] === 62) { this.p += b[this.p + 1] === 62 ? 2 : 1; return out; }
        const k = this.value(depth + 1);
        if (!(k instanceof Name)) bad(`name expected at ${this.p}`);
        this.skip();
        if (b[this.p] === 62) { out.set(plain(k.name), raw('null')); continue; }
        out.set(plain(k.name), this.value(depth + 1));
      }
    }
    const from = this.p, w = this.word();
    if (!w) bad(`unexpected character at ${from}`);
    if (/^\d+$/.test(w)) {                                           // 12 0 R ?
      const back = this.p;
      this.skip();
      if (digit(b[this.p])) {
        const gen = this.word();
        this.skip();
        if (/^\d+$/.test(gen) && b[this.p] === 82 && (this.p + 1 >= b.length || SPACE[b[this.p + 1]] || DELIM[b[this.p + 1]])) { this.p++; return new Ref(Number(w), Number(gen)); }
      }
      this.p = back;
    }
    return new Raw(w);
  }

  literal() {
    const b = this.b, out = [];
    let depth = 1;
    for (this.p++; ; this.p++) {
      let c = b[this.p];
      if (c === undefined) bad('string without end');
      if (c === 92) {
        c = b[++this.p];
        if (c >= 48 && c <= 55) {
          let v = 0, n = 0;
          for (; n < 3 && b[this.p] >= 48 && b[this.p] <= 55; n++) v = v * 8 + b[this.p++] - 48;
          this.p--;
          out.push(v & 255);
        } else if (c === 13) { if (b[this.p + 1] === 10) this.p++; } else if (c !== 10) out.push({ 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }[c] ?? c);
      } else if (c === 40) { depth++; out.push(c); } else if (c === 41) {
        if (!--depth) { this.p++; return new Str(Uint8Array.from(out)); }
        out.push(c);
      } else if (c === 13) { if (b[this.p + 1] === 10) this.p++; out.push(10); } else out.push(c);
    }
  }

  hex() {
    const from = ++this.p, end = this.b.indexOf(62, from);
    if (end < 0) bad('string without end');
    let s = ascii(this.b, from, end).replace(/[^0-9a-f]/gi, '');
    if (s.length % 2) s += '0';
    this.p = end + 1;
    return new Str(Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16)));
  }
}
const plain = n => (n.includes('#') ? n.replace(/#([0-9a-f]{2})/gi, (m, x) => { const c = parseInt(x, 16); return c > 32 && c < 127 && !DELIM[c] && c !== 35 ? String.fromCharCode(c) : m; }) : n);

function write(v) {
  if (v instanceof Raw) return v.raw;
  if (v instanceof Name) return v.name;
  if (v instanceof Ref) return `${v.num} ${v.gen} R`;
  if (v instanceof Str) return `<${[...v.bytes].map(b => b.toString(16).padStart(2, '0')).join('')}>`;
  if (Array.isArray(v)) return `[${v.map(write).join(' ')}]`;
  if (v instanceof Map) return `<<${[...v].map(([k, x]) => { const t = write(x); return k + (/^[/<[]/.test(t) ? '' : ' ') + t; }).join('')}>>`;
  return bad('unknown value');
}

/** The same value with every string passed through f. */
async function strings(v, f) {
  if (v instanceof Str) return new Str(await f(v.bytes));
  if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await strings(x, f)); return out; }
  if (v instanceof Map) { const out = new Map(); for (const [k, x] of v) out.set(k, await strings(x, f)); return out; }
  return v;
}

// ---------------------------------------------------------------- packed streams (only those that hold objects)

const LEN = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_X = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_X = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function codes(lengths) {
  const count = new Uint16Array(16), at = new Uint16Array(16), symbols = new Uint16Array(lengths.length);
  for (const n of lengths) count[n]++;
  count[0] = 0;
  for (let i = 1; i < 16; i++) at[i] = at[i - 1] + count[i - 1];
  lengths.forEach((n, i) => { if (n) symbols[at[n]++] = i; });
  return { count, symbols };
}
const FIXED = [codes(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))), codes(new Array(30).fill(5))];

/** zlib data. The browser's own DecompressionStream refuses data with a line end behind it, as PDFs have. */
export function inflate(src) {
  let out = new Uint8Array(Math.max(1024, src.length * 4)), n = 0, p = 2, bits = 0, have = 0;
  const take = k => {
    while (have < k) { if (p >= src.length) bad('packed data end too early'); bits |= src[p++] << have; have += 8; }
    const v = bits & ((1 << k) - 1);
    bits >>>= k; have -= k;
    return v;
  };
  const symbol = ({ count, symbols }) => {
    let code = 0, first = 0, at = 0;
    for (let i = 1; i < 16; i++) {
      code |= take(1);
      const c = count[i];
      if (code - c < first) return symbols[at + code - first];
      at += c; first = (first + c) << 1; code <<= 1;
    }
    return bad('packed data are damaged');
  };
  const room = k => { if (n + k > out.length) { const more = new Uint8Array(Math.max(out.length * 2, n + k)); more.set(out); out = more; } };
  for (let last = 0; !last;) {
    last = take(1);
    const kind = take(2);
    if (kind === 0) {
      bits = have = 0;
      const k = src[p] | (src[p + 1] << 8);
      p += 4;
      room(k); out.set(src.subarray(p, p + k), n); n += k; p += k;
      continue;
    }
    let [lit, dist] = FIXED;
    if (kind === 2) {
      const nl = take(5) + 257, nd = take(5) + 1, nc = take(4) + 4, cl = new Array(19).fill(0);
      for (let i = 0; i < nc; i++) cl[[16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15][i]] = take(3);
      const table = codes(cl), all = [];
      while (all.length < nl + nd) {
        const s = symbol(table);
        if (s < 16) all.push(s);
        else { const v = s === 16 ? all.at(-1) : 0, k = s === 16 ? 3 + take(2) : s === 17 ? 3 + take(3) : 11 + take(7); for (let i = 0; i < k; i++) all.push(v); }
      }
      lit = codes(all.slice(0, nl)); dist = codes(all.slice(nl, nl + nd));
    } else if (kind === 3) bad('packed data are damaged');
    for (;;) {
      const s = symbol(lit);
      if (s < 256) { room(1); out[n++] = s; } else if (s === 256) break;
      else {
        const k = LEN[s - 257] + take(LEN_X[s - 257]), d = symbol(dist), back = DIST[d] + take(DIST_X[d]);
        room(k);
        for (let i = 0; i < k; i++, n++) out[n] = out[n - back];
      }
    }
  }
  return out.subarray(0, n);
}

function unpredict(data, parms) {
  const get = (k, or) => { const v = parms instanceof Map ? numberOf(parms.get(k)) : NaN; return Number.isNaN(v) ? or : v; };
  const kind = get('/Predictor', 1);
  if (kind === 1) return data;
  if (kind < 10) bad('unknown predictor');
  const bpp = Math.max(1, (get('/Colors', 1) * get('/BitsPerComponent', 8)) >> 3), row = (get('/Columns', 1) * get('/Colors', 1) * get('/BitsPerComponent', 8) + 7) >> 3;
  const rows = Math.ceil(data.length / (row + 1)), out = new Uint8Array(rows * row);
  for (let r = 0; r < rows; r++) {
    const t = data[r * (row + 1)], from = r * (row + 1) + 1, to = r * row;
    for (let i = 0; i < row; i++) {
      const a = i >= bpp ? out[to + i - bpp] : 0, b = r ? out[to + i - row] : 0, c = r && i >= bpp ? out[to + i - row - bpp] : 0;
      let add = 0;
      if (t === 1) add = a; else if (t === 2) add = b; else if (t === 3) add = (a + b) >> 1;
      else if (t === 4) { const q = a + b - c, x = Math.abs(q - a), y = Math.abs(q - b), z = Math.abs(q - c); add = x <= y && x <= z ? a : y <= z ? b : c; }
      out[to + i] = (data[from + i] || 0) + add;
    }
  }
  return out;
}

// ---------------------------------------------------------------- the file

function find(b, word, from = 0, to = b.length) {
  const w = latin(word), end = to - w.length;
  for (let i = b.indexOf(w[0], from); i >= 0 && i <= end; i = b.indexOf(w[0], i + 1)) {
    let k = 1;
    while (k < w.length && b[i + k] === w[k]) k++;
    if (k === w.length) return i;
  }
  return -1;
}
function findLast(b, word) {
  const w = latin(word);
  for (let i = b.length - w.length; i >= 0; i--) {
    let k = 0;
    while (k < w.length && b[i + k] === w[k]) k++;
    if (k === w.length) return i;
  }
  return -1;
}

export class Pdf {
  static async open(bytes) {
    const pdf = new Pdf(bytes);
    try {
      pdf.readIndex();
      await pdf.ready();
    } catch (e) {
      if (e.password) throw e;
      pdf.scan();                                   // the index is damaged: look for the objects themselves
      await pdf.ready();
    }
    return pdf;
  }

  constructor(bytes) {
    this.b = bytes;
    this.shift = Math.max(0, find(bytes, '%PDF-', 0, Math.min(bytes.length, 4096)));      // some files have a few bytes before the PDF
    if (find(bytes, '%PDF-', 0, Math.min(bytes.length, 4096)) < 0) bad('not a PDF');
    this.reset();
  }

  reset() { this.index = new Map(); this.trailer = null; this.packed = new Map(); this.cipher = null; }

  async ready() {
    const enc = this.trailer?.get('/Encrypt');
    if (enc && !(enc instanceof Raw)) {
      const dict = this.get(enc), id = this.get(this.trailer.get('/ID'));
      if (enc instanceof Ref) this.cryptRef = enc.num;
      this.cipher = await Cipher.open(simple(dict, v => this.get(v)), id?.[0] instanceof Str ? id[0].bytes : new Uint8Array(0));
      this.packed.clear();
      await this.unlock();
    }
    const root = this.get(this.trailer?.get('/Root'));
    if (!(root instanceof Map) || !this.get(root.get('/Pages'))) bad('no page tree');
    this.pages = [];
    this.walk(root.get('/Pages'), new Set());
    if (!this.pages.length) bad('no pages');
  }

  // ---- where the objects are

  readIndex() {
    this.reset();
    const at = findLast(this.b, 'startxref');
    if (at < 0) bad('no startxref');
    const todo = [new Reader(this.b, at + 9).int()], seen = new Set();
    this.start = todo[0];
    while (todo.length) {
      const off = todo.shift();
      if (seen.has(off)) continue;
      seen.add(off);
      const r = new Reader(this.b, off + this.shift);
      r.skip();
      const table = ascii(this.b, r.p, r.p + 4) === 'xref';
      if (this.table == null) this.table = table;
      const dict = table ? this.readTable(r) : this.readXrefStream(r.p);
      this.trailer ||= dict;
      const also = numberOf(dict.get('/XRefStm')), prev = numberOf(dict.get('/Prev'));
      if (also) todo.push(also);
      if (prev) todo.push(prev);
    }
  }

  readTable(r) {
    r.p += 4;
    for (;;) {
      r.skip();
      if (!digit(this.b[r.p])) break;
      let first = r.int();
      const n = r.int();
      for (let i = 0; i < n; i++) {
        const off = r.int(), gen = r.int();
        r.skip();
        const kind = r.word();
        if (kind !== 'n' && kind !== 'f') bad('damaged table');
        if (i === 0 && first === 1 && kind === 'f' && gen === 65535) first = 0;        // counted from 1 by mistake
        if (!this.index.has(first + i)) this.index.set(first + i, kind === 'n' && off ? { at: off, gen } : { free: true, gen });
      }
    }
    if (r.word() !== 'trailer') bad('no trailer');
    const dict = r.value();
    return dict instanceof Map ? dict : bad('no trailer');
  }

  readXrefStream(pos) {
    const { value } = this.objectAt(pos, null);
    if (!(value instanceof Stream) || value.dict.get('/Type')?.name !== '/XRef') bad('no index at the given place');
    const d = value.dict, data = this.unpack(value), w = d.get('/W').map(numberOf);
    const ranges = (d.get('/Index') || [raw(0), d.get('/Size')]).map(numberOf);
    let p = 0;
    const field = k => { let v = 0; for (let i = 0; i < w[k]; i++) v = v * 256 + data[p++]; return v; };
    for (let i = 0; i < ranges.length; i += 2) for (let n = ranges[i]; n < ranges[i] + ranges[i + 1] && p < data.length; n++) {
      const kind = w[0] ? field(0) : 1, a = field(1), c = field(2);
      if (!this.index.has(n)) this.index.set(n, kind === 1 ? { at: a, gen: c } : kind === 2 ? { in: a, gen: 0, nth: c } : { free: true, gen: c });
    }
    return d;
  }

  /** Without an index: every "12 0 obj" of the file; the later one counts. */
  scan() {
    this.reset();
    this.broken = true;
    this.shift = 0;
    const b = this.b, trailers = [];
    for (let i = find(b, 'obj'); i >= 0; i = find(b, 'obj', i + 3)) {
      if (i > 2 && ascii(b, i - 3, i) === 'end') continue;
      const m = /(?:^|[^\d])(\d{1,8})\s+(\d{1,5})\s*$/.exec(ascii(b, Math.max(0, i - 24), i));
      if (m) this.index.set(Number(m[1]), { at: Math.max(0, i - 24) + m.index + m[0].indexOf(m[1]), gen: Number(m[2]) });
    }
    for (let i = find(b, 'trailer'); i >= 0; i = find(b, 'trailer', i + 7)) {
      try { const d = new Reader(b, i + 7).value(); if (d instanceof Map && d.get('/Root')) trailers.push(d); } catch { /* the next one */ }
    }
    let catalog = null;
    for (const [num, e] of [...this.index].sort((x, y) => x[1].at - y[1].at)) {
      let v;
      try { v = this.objectAt(e.at, null).value; } catch { this.index.delete(num); continue; }
      const d = v instanceof Stream ? v.dict : v;
      if (!(d instanceof Map)) continue;
      const type = d.get('/Type')?.name;
      if (type === '/Catalog') catalog = new Ref(num, e.gen);
      if (type === '/XRef' && d.get('/Root')) trailers.push(d);
      if (type === '/ObjStm' && v instanceof Stream && !d.get('/Encrypt')) {
        try { this.unpacked(num, v).numbers.forEach((n, nth) => { if (!this.index.has(n) || this.index.get(n).in != null) this.index.set(n, { in: num, gen: 0, nth }); }); } catch { /* damaged, too */ }
      }
    }
    const last = trailers.at(-1);
    this.trailer = new Map(last ? ['/Root', '/Info', '/ID', '/Encrypt'].filter(k => last.has(k)).map(k => [k, last.get(k)]) : []);
    if (!this.trailer.has('/Root')) this.trailer.set('/Root', catalog || bad('no catalog'));
    this.table = ![...this.index.values()].some(e => e.in != null);
  }

  // ---- objects

  objectAt(pos, num) {
    const r = new Reader(this.b, pos), n = r.int(), gen = r.int();
    r.skip();
    if (ascii(this.b, r.p, r.p + 3) !== 'obj' || (num != null && n !== num)) bad(`object ${num} is not where the index says`);
    r.p += 3;
    const value = r.value();
    if (!(value instanceof Map)) return { value, gen };
    r.skip();
    if (ascii(this.b, r.p, r.p + 6) !== 'stream') return { value, gen };
    let from = r.p + 6;
    if (this.b[from] === 13) from++;
    if (this.b[from] === 10) from++;
    let len = numberOf(value.get('/Length'));
    if (value.get('/Length') instanceof Ref) { try { len = numberOf(this.get(value.get('/Length'))); } catch { len = NaN; } }
    const ends = to => { const e = new Reader(this.b, to); e.skip(); return ascii(this.b, e.p, e.p + 9) === 'endstream'; };
    if (!(len >= 0) || from + len > this.b.length || !ends(from + len)) {
      const end = find(this.b, 'endstream', from);
      if (end < 0) bad('stream without end');
      len = end - from;
    }
    return { value: new Stream(value, this.b.subarray(from, from + len)), gen };
  }

  unpack(stream) {
    let filter = this.get(stream.dict.get('/Filter')), parms = this.get(stream.dict.get('/DecodeParms'));
    if (Array.isArray(filter)) { if (filter.length > 1) bad('packed twice'); filter = this.get(filter[0]); }
    if (Array.isArray(parms)) parms = this.get(parms[0]);
    if (!filter || filter instanceof Raw) return stream.bytes;
    if (!['/FlateDecode', '/Fl'].includes(filter.name)) bad(`unknown filter ${filter.name}`);
    return unpredict(inflate(stream.bytes), parms);
  }

  unpacked(num, stream) {
    let p = this.packed.get(num);
    if (!p) {
      const data = this.unpack(stream), r = new Reader(data), n = numberOf(this.get(stream.dict.get('/N'))), first = numberOf(this.get(stream.dict.get('/First')));
      p = { data, numbers: [], at: [] };
      for (let i = 0; i < n; i++) { p.numbers.push(r.int()); p.at.push(first + r.int()); }
      this.packed.set(num, p);
    }
    return p;
  }

  /** Streams with objects in an encrypted file: decrypted beforehand, because reading an object cannot wait. */
  async unlock() {
    for (const num of new Set([...this.index.values()].filter(e => e.in != null).map(e => e.in))) {
      const e = this.index.get(num);
      if (e?.at == null) continue;
      const { value, gen } = this.objectAt(e.at + this.shift, num);
      this.unpacked(num, new Stream(value.dict, await this.cipher.decrypt('stream', num, gen, value.bytes)));
    }
  }

  entry(num) {
    const e = this.index.get(num);
    if (!e || e.free) return null;
    if (e.in == null) { const { value, gen } = this.objectAt(e.at + this.shift, num); return { value, gen, locked: !!this.cipher && num !== this.cryptRef }; }
    const box = this.index.get(e.in);
    if (box?.at == null) bad('damaged object stream');
    const p = this.packed.get(e.in) || this.unpacked(e.in, this.objectAt(box.at + this.shift, e.in).value);
    const nth = p.numbers[e.nth] === num ? e.nth : p.numbers.indexOf(num);
    if (nth < 0) return null;
    return { value: new Reader(p.data, p.at[nth]).value(), gen: 0, locked: false };
  }

  /** What a reference leads to. */
  get(v, depth = 0) {
    if (!(v instanceof Ref)) return v;
    if (depth > 20) bad('references in a circle');
    return this.get(this.entry(v.num)?.value, depth + 1);
  }

  walk(ref, seen) {
    if (!(ref instanceof Ref)) bad('a page that is not an object of its own');
    if (seen.has(ref.num)) return;
    seen.add(ref.num);
    const d = this.get(ref);
    if (!(d instanceof Map)) return;
    const kids = this.get(d.get('/Kids'));
    if (Array.isArray(kids) && d.get('/Type')?.name !== '/Page') for (const k of kids) this.walk(k, seen);
    else this.pages.push(ref);
  }

  /** An object to be changed, with readable strings. */
  async editable(num) {
    const e = this.entry(num);
    if (!e) return null;
    const read = v => (e.locked ? strings(v, s => this.cipher.decrypt('string', num, e.gen, s)) : v);
    return { gen: e.gen, value: e.value instanceof Stream ? new Stream(await read(e.value.dict), e.value.bytes) : await read(e.value) };
  }
}

const simple = (d, get) => Object.fromEntries([...d].map(([k, v]) => {
  v = get(v);
  return [k.slice(1), v instanceof Map ? simple(v, get) : v instanceof Name ? v.name.slice(1) : v instanceof Str ? v.bytes : v instanceof Raw ? (Number.isNaN(numberOf(v)) ? v.raw === 'true' : numberOf(v)) : v];
}));

// ---------------------------------------------------------------- what a mark looks like

const pt = (x, y) => `${fmt(x)} ${fmt(y)}`;
const rgb = c => c.map(v => fmt(v)).join(' ');

/** A smooth curve through the points of a stroke, as the operators of a PDF: also used, with other letters, on the screen. */
export function curve(p, op = { m: 'm', l: 'l', c: 'c' }) {
  const n = p.length / 2, at = i => { const k = Math.min(n - 1, Math.max(0, i)); return [p[2 * k], p[2 * k + 1]]; };
  const say = op.m === 'm' ? (o, ...q) => `${q.map(([x, y]) => pt(x, y)).join(' ')} ${o}\n` : (o, ...q) => o + q.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(' ');
  let out = say(op.m, at(0));
  if (n < 3) return out + say(op.l, at(n - 1));
  for (let i = 0; i < n - 1; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    out += say(op.c, [b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6], [c[0] - (d[0] - b[0]) / 6, c[1] - (d[1] - b[1]) / 6], c);
  }
  return out;
}
/** The line below a piece of text: [from, to, width] for the four corners (top left, top right, bottom left, bottom right). */
export function underline(q) {
  const [x1, y1, x2, y2, x3, y3, x4, y4] = q, k = 0.06, high = Math.hypot(x1 - x3, y1 - y3);
  return [[x3 + (x1 - x3) * k, y3 + (y1 - y3) * k], [x4 + (x2 - x4) * k, y4 + (y2 - y4) * k], Math.min(2, Math.max(0.9, high * 0.08))];
}

function boxOf(m) {
  const p = m.type === 'Text' ? [m.at[0], m.at[1], m.at[0] + 20, m.at[1] - 20] : (m.quads || m.ink).flat();
  const pad = m.type === 'Ink' ? m.width / 2 + 1 : m.type === 'Text' ? 0 : 1;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

/** frame: the place the mark has in the file already; the drawing has to fill just that, or it would be stretched */
function look(m, frame = null) {
  const box = boxOf(m), state = new Map([['/Type', name('ExtGState')], ['/ca', raw(m.opacity)], ['/CA', raw(m.opacity)]]);
  let s = '/G gs\n';
  if (m.type === 'Highlight') {
    state.set('/BM', name('Multiply'));
    s += `${rgb(m.color)} rg\n${m.quads.map(q => `${pt(q[0], q[1])} m ${pt(q[2], q[3])} l ${pt(q[6], q[7])} l ${pt(q[4], q[5])} l h\n`).join('')}f\n`;
  } else if (m.type === 'Ink') {
    if (m.opacity < 1) state.set('/BM', name('Multiply'));
    s += `${rgb(m.color)} RG ${fmt(m.width)} w 1 J 1 j\n${m.ink.map(p => curve(p)).join('')}S\n`;
  } else if (m.type === 'Text') {
    const [x, y] = [box[0], box[1]];
    s += `${rgb(m.color)} rg 0.35 0.3 0.1 RG 1 w 1 j\n${pt(x + 1, y + 5)} m ${pt(x + 1, y + 19)} l ${pt(x + 19, y + 19)} l ${pt(x + 19, y + 5)} l ${pt(x + 10, y + 5)} l ${pt(x + 6, y + 1)} l ${pt(x + 6, y + 5)} l b\n`
      + [15, 12, 9].map(k => `${pt(x + 4.5, y + k)} m ${pt(x + 15.5, y + k)} l S\n`).join('');
  } else {
    s += `${rgb(m.color)} RG\n`;
    for (const q of m.quads) {
      if (m.type === 'StrikeOut') { const [x1, y1, x2, y2, x3, y3, x4, y4] = q; s += `1 w ${pt((x1 + x3) / 2, (y1 + y3) / 2)} m ${pt((x2 + x4) / 2, (y2 + y4) / 2)} l S\n`; continue; }
      const [a, b, w] = underline(q);
      s += `${fmt(w)} w ${pt(...a)} m ${pt(...b)} l S\n`;
    }
  }
  const dict = new Map([['/Type', name('XObject')], ['/Subtype', name('Form')], ['/BBox', (frame || box).map(raw)], ['/Resources', new Map([['/ExtGState', new Map([['/G', state]])]])]]);
  return { box, stream: new Stream(dict, latin(s)) };
}

const KIND = { Highlight: 'highlight', Underline: 'underline', Ink: 'ink', Text: 'note' };

function dictOf(m, page, box, ap) {
  const d = new Map([['/Type', name('Annot')], ['/Subtype', name(m.type)], ['/Rect', box.map(raw)], ['/P', page], ['/F', raw(4)], ['/C', m.color.map(raw)], ['/CA', raw(m.opacity)],
    ['/NM', textString(m.id)], ['/T', textString(AUTHOR)], ['/Subj', textString(m.subject || KIND[m.type])], ['/Contents', textString(m.contents || '')],
    ['/CreationDate', textString(date(m.made))], ['/M', textString(date(m.changed || m.made))], ['/AP', new Map([['/N', ap]])]]);
  if (m.quads) d.set('/QuadPoints', m.quads.flat().map(raw));
  if (m.type === 'Ink') { d.set('/InkList', m.ink.map(p => p.map(raw))); d.set('/BS', new Map([['/W', raw(m.width)], ['/S', name('S')]])); }
  if (m.type === 'Text') { d.set('/Name', name('Comment')); d.set('/Open', raw('false')); }
  return d;
}

// ---------------------------------------------------------------- the changes

const near = (a, b, by) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= by);
const upright = r => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];

class Editor {
  constructor(pdf) {
    this.pdf = pdf;
    this.out = new Map();                       // number → { gen, value }
    this.next = numberOf(pdf.trailer.get('/Size')) || 1;      // the first number that is free
    for (const n of pdf.index.keys()) if (n >= this.next) this.next = n + 1;
    this.lists = new Map();                     // page → its list of annotations
  }

  add(value) { const ref = new Ref(this.next++, 0); this.out.set(ref.num, { gen: 0, value }); return ref; }
  async object(num) { return this.out.get(num) || this.pdf.editable(num); }

  /** The annotations of a page: [Ref or dictionary], and how to put the list back. */
  async annots(n) {
    let l = this.lists.get(n);
    if (l) return l;
    const ref = this.pdf.pages[n - 1] || bad(`no page ${n}`), page = await this.pdf.editable(ref.num), there = page.value.get('/Annots');
    const own = there instanceof Ref ? await this.pdf.editable(there.num) : null;
    if (own && Array.isArray(own.value)) l = { items: [...own.value], ref, save: items => this.out.set(there.num, { gen: own.gen, value: items }) };
    else l = { items: Array.isArray(there) ? [...there] : [], ref, save: items => { page.value.set('/Annots', items); this.out.set(ref.num, page); } };
    this.lists.set(n, l);
    return l;
  }
  save(l) { l.save(l.items); this.changed = true; }

  async dict(item) { const v = item instanceof Ref ? (await this.object(item.num))?.value : item; return v instanceof Map ? v : null; }

  rect(d) { const r = this.pdf.get(d.get('/Rect')); return Array.isArray(r) ? upright(r.map(v => numberOf(this.pdf.get(v)))) : []; }

  /** Where a mark is in the list: by its name, else by its number and place, else by kind and place only. */
  async find(l, { id, ref, type, rect }) {
    const all = [];
    for (let i = 0; i < l.items.length; i++) { const d = await this.dict(l.items[i]); if (d) all.push([i, d]); }
    if (id) {
      const want = ascii(textString(id).bytes);
      for (const [i, d] of all) { const nm = this.pdf.get(d.get('/NM')); if (nm instanceof Str && ascii(nm.bytes) === want) return i; }
    }
    if (!rect) return -1;
    const same = all.filter(([, d]) => this.pdf.get(d.get('/Subtype'))?.name === '/' + type && near(this.rect(d), upright(rect), 0.6));
    const num = ref ? parseInt(ref, 10) : -1;
    return (same.find(([i]) => l.items[i] instanceof Ref && l.items[i].num === num) || same[0] || [-1])[0];
  }

  async apply(want) {
    const l = await this.annots(want.page);
    const at = await this.find(l, want.mark ? { id: want.mark.id } : want.target);
    if (want.gone) {
      if (at < 0) return;
      const popup = (await this.dict(l.items[at])).get('/Popup');
      l.items = l.items.filter((x, i) => i !== at && !(popup instanceof Ref && x instanceof Ref && x.num === popup.num));
      return this.save(l);
    }
    if (want.mark) {
      const m = want.mark, { box, stream } = look(m);
      const old = at >= 0 && l.items[at] instanceof Ref ? await this.object(l.items[at].num) : null;
      if (old && old.value.get('/M') && ascii(old.value.get('/M').bytes || []) === date(m.changed || m.made)) return;      // it is in already
      const d = dictOf(m, l.ref, box, this.add(stream));
      if (old) { this.out.set(l.items[at].num, { gen: old.gen, value: d }); this.changed = true; return; }
      if (at >= 0) l.items[at] = this.add(d); else l.items.push(this.add(d));
      return this.save(l);
    }
    let place = at;
    if (place < 0) {                              // taken out before, and wanted back: the object is still in the file
      const num = parseInt(want.target.ref, 10), d = num ? (await this.object(num))?.value : null;
      if (!(d instanceof Map) || this.pdf.get(d.get('/Subtype'))?.name !== '/' + want.target.type || !near(this.rect(d), upright(want.target.rect), 0.6)) return;
      l.items.push(new Ref(num, this.pdf.index.get(num)?.gen || 0));
      place = l.items.length - 1;
      this.save(l);
    }
    const { color, contents, changed } = want.patch || {};
    if (!color && contents == null) return;
    const item = l.items[place], obj = item instanceof Ref ? await this.object(item.num) : { gen: 0, value: item };
    const d = new Map(obj.value);
    if (d.get('/M') && changed && d.get('/M') instanceof Str && ascii(d.get('/M').bytes) === date(changed)) return;
    if (contents != null) { d.set('/Contents', textString(contents)); d.delete('/RC'); }
    if (color) {
      d.set('/C', color.map(raw));
      const m = this.markOf(d);
      if (m) {
        const r = this.rect(d), box = boxOf(m), frame = r.length === 4 && r[0] <= box[0] + 2 && r[1] <= box[1] + 2 && r[2] >= box[2] - 2 && r[3] >= box[3] - 2 ? r : null;
        if (!frame) d.set('/Rect', box.map(raw));
        d.set('/AP', new Map([['/N', this.add(look({ ...m, color }, frame).stream)]]));
      }
      if (m) { d.set('/CA', raw(m.opacity)); d.delete('/AS'); }
    }
    d.set('/M', textString(date(changed || Date.now())));
    if (item instanceof Ref) { this.out.set(item.num, { gen: obj.gen, value: d }); this.changed = true; } else { l.items[place] = this.add(d); this.save(l); }
  }

  /** The shape of a mark that some other program made, as far as it can be drawn here. */
  markOf(d) {
    const get = v => this.pdf.get(v), nums = v => (get(v) || []).map(x => numberOf(get(x)));
    const type = get(d.get('/Subtype'))?.name.slice(1), r = this.rect(d), ca = numberOf(get(d.get('/CA')));
    if (MARKUP.includes(type)) {
      const q = nums(d.get('/QuadPoints')), quads = [];
      for (let i = 0; i + 7 < q.length; i += 8) quads.push(q.slice(i, i + 8));
      return quads.length ? { type, quads, opacity: type === 'Highlight' ? 0.45 : 1 } : null;
    }
    if (type === 'Ink') {
      const bs = get(d.get('/BS')), border = nums(d.get('/Border')), ink = (get(d.get('/InkList')) || []).map(nums).filter(p => p.length >= 2);
      return ink.length ? { type, ink, width: (bs instanceof Map ? numberOf(get(bs.get('/W'))) : border[2]) || 1, opacity: ca || 1 } : null;
    }
    return type === 'Text' ? { type, at: [r[0], r[3]], opacity: 1 } : null;
  }

  /** The bytes to append. */
  async bytes() {
    const { pdf } = this, parts = [], places = new Map();
    let size = pdf.b.length;
    const put = x => { const b = typeof x === 'string' ? latin(x) : x; parts.push(b); size += b.length; };
    put('\n');
    for (const [num, { gen, value }] of [...this.out].sort((a, b) => a[0] - b[0])) {
      const lock = v => (pdf.cipher ? strings(v, s => pdf.cipher.encrypt('string', num, gen, s)) : v);
      places.set(num, { at: size - pdf.shift, gen });
      put(`${num} ${gen} obj\n`);
      if (value instanceof Stream) {
        const data = pdf.cipher ? await pdf.cipher.encrypt('stream', num, gen, value.bytes) : value.bytes;
        put(write(await lock(new Map([...value.dict, ['/Length', raw(data.length)]]))));
        put('\nstream\n'); put(data); put('\nendstream');
      } else put(write(await lock(value)));
      put('\nendobj\n');
    }
    if (pdf.broken) for (const [num, e] of pdf.index) if (!places.has(num) && !e.free) places.set(num, e);      // the old index is of no use
    const start = size - pdf.shift, trailer = new Map(['/Root', '/Info', '/ID', '/Encrypt'].filter(k => pdf.trailer.has(k)).map(k => [k, pdf.trailer.get(k)]));
    if (!pdf.broken) trailer.set('/Prev', raw(pdf.start));
    if (!pdf.table) places.set(this.next, { at: start, gen: 0 });
    trailer.set('/Size', raw(Math.max(this.next + (pdf.table ? 0 : 1), numberOf(pdf.trailer.get('/Size')) || 0)));
    const nums = [...places.keys()].sort((a, b) => a - b), runs = [];
    if (pdf.broken && !nums.includes(0)) { places.set(0, { free: true, gen: 65535 }); nums.unshift(0); }
    for (const n of nums) { const last = runs.at(-1); if (last && last[0] + last[1] === n) last[1]++; else runs.push([n, 1]); }
    if (pdf.table) {
      put('xref\n');
      for (const [first, n] of runs) {
        put(`${first} ${n}\n`);
        for (let i = first; i < first + n; i++) { const e = places.get(i); put(`${String(e.at || 0).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} ${e.free ? 'f' : 'n'} \n`); }
      }
      put(`trailer\n${write(trailer)}\n`);
    } else {
      const data = new Uint8Array(9 * nums.length);
      let p = 0;
      const field = (v, w) => { for (let i = w - 1; i >= 0; i--) data[p + i] = v % 256, v = Math.floor(v / 256); p += w; };
      for (const n of nums) { const e = places.get(n); field(e.free ? 0 : e.in != null ? 2 : 1, 1); field(e.free ? 0 : e.in ?? e.at, 5); field(e.in != null ? e.nth : e.gen, 3); }
      const d = new Map([['/Type', name('XRef')], ['/W', [1, 5, 3].map(raw)], ['/Index', runs.flat().map(raw)], ...trailer, ['/Length', raw(data.length)]]);
      put(`${this.next} 0 obj\n${write(d)}\nstream\n`); put(data); put('\nendstream\nendobj\n');
    }
    put(`startxref\n${start}\n%%EOF\n`);
    const all = new Uint8Array(size);
    all.set(pdf.b);
    let at = pdf.b.length;
    for (const b of parts) { all.set(b, at); at += b.length; }
    return all;
  }
}

/** The PDF as it is after the changes; changed: false when everything was so already (then data is what came in). */
export async function edit(bytes, wants) {
  const pdf = await Pdf.open(bytes), editor = new Editor(pdf);
  for (const w of wants) await editor.apply(w);
  if (!editor.changed) return { data: bytes, changed: false, pages: pdf.pages.length };
  return { data: await editor.bytes(), changed: true, pages: pdf.pages.length };
}
