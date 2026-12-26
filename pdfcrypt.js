// Encrypted PDFs that open without a password (many publishers forbid printing or copying this way): what is added to such
// a file has to be encrypted with the same key. The standard security handler of ISO 32000, revisions 2 to 6.

const PAD = Uint8Array.from([0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08, 0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80,
  0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A]);

const join = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const same = (a, b, n) => { for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false; return true; };

// ---- MD5 and RC4: the browser does not have them, because they are no longer safe; old PDFs use them all the same

const SHIFT = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINE = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));

export function md5(data) {
  const n = data.length, all = new Uint8Array(((n + 8) >> 6 << 6) + 64), view = new DataView(all.buffer);
  all.set(data);
  all[n] = 0x80;
  view.setUint32(all.length - 8, n << 3, true);
  view.setUint32(all.length - 4, n >>> 29, true);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let at = 0; at < all.length; at += 64) {
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      const r = i >> 4;
      const f = r === 0 ? (b & c) | (~b & d) : r === 1 ? (d & b) | (~d & c) : r === 2 ? b ^ c ^ d : c ^ (b | ~d);
      const g = r === 0 ? i : r === 1 ? (5 * i + 1) & 15 : r === 2 ? (3 * i + 5) & 15 : (7 * i) & 15;
      const x = (a + f + SINE[i] + view.getInt32(at + 4 * g, true)) | 0, s = SHIFT[4 * r + (i & 3)];
      [a, d, c, b] = [d, c, b, (b + ((x << s) | (x >>> (32 - s)))) | 0];
    }
    a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((v, i) => out.setInt32(4 * i, v, true));
  return new Uint8Array(out.buffer);
}

export function rc4(key, data) {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i), out = new Uint8Array(data.length);
  for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255; j = (j + s[i]) & 255; [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

// ---- AES from the browser. It always pads; where a PDF does without, the last block is taken off or made up

const aesKey = key => crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['encrypt', 'decrypt']);
const aes = async (key, iv, data) => new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, await aesKey(key), data));
const unaes = async (key, iv, data) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, await aesKey(key), data));
const aesBare = async (key, iv, data) => (await aes(key, iv, data)).slice(0, data.length);
async function unaesBare(key, iv, data) {
  const last = data.slice(-16), padding = (await aes(key, last, new Uint8Array(0)));       // a block that decrypts to padding only
  return unaes(key, iv, join(data, padding));
}

/** The hash of revision 5 and 6 */
async function hash(r, password, salt) {
  const sha = async (n, d) => new Uint8Array(await crypto.subtle.digest(`SHA-${n}`, d));
  let k = await sha(256, join(password, salt));
  if (r < 6) return k;
  for (let i = 0, e = [0]; i < 64 || e.at(-1) > i - 32; i++) {
    const one = join(password, k), many = join(...new Array(64).fill(one));
    e = await aesBare(k.slice(0, 16), k.slice(16, 32), many);
    k = await sha([256, 384, 512][e.slice(0, 16).reduce((a, b) => a + b, 0) % 3], e);
  }
  return k.slice(0, 32);
}

const refuse = text => { throw Object.assign(new Error(text), { password: true }); };

export class Cipher {
  /** d: the /Encrypt dictionary as an object, id: the first part of the file's /ID */
  static async open(d, id) {
    if (d.Filter !== 'Standard') refuse('この PDF の暗号化の方式には対応していません');
    const c = new Cipher(), none = new Uint8Array(0);
    c.methods = { stream: 'rc4', string: 'rc4' };
    let bytes = d.V === 1 ? 5 : (d.Length || 40) >> 3;
    if (d.V >= 4) {
      const how = f => ({ V2: 'rc4', AESV2: 'aes', AESV3: 'aes256', None: 'none' })[d.CF?.[f]?.CFM] || (f && f !== 'Identity' ? refuse('この PDF の暗号化の方式には対応していません') : 'none');
      c.methods = { stream: how(d.StmF), string: how(d.StrF) };
      bytes = 16;
      const n = d.V === 4 && d.CF?.[d.StmF]?.Length;
      if (n && c.methods.stream === 'rc4') bytes = n > 32 ? n >> 3 : n;
    }
    if (d.R >= 5) {
      const [u, check, salt] = [d.U.slice(0, 32), d.U.slice(32, 40), d.U.slice(40, 48)];
      if (!same(await hash(d.R, none, check), u, 32)) refuse('パスワードのかかった PDF には書き込めません');
      c.key = await unaesBare(await hash(d.R, none, salt), new Uint8Array(16), d.UE.slice(0, 32));
      return c;
    }
    const p = new Uint8Array(4);
    new DataView(p.buffer).setInt32(0, d.P | 0, true);
    c.key = md5(join(PAD, d.O.slice(0, 32), p, id, d.R >= 4 && d.EncryptMetadata === false ? new Uint8Array(4).fill(255) : none));
    if (d.R >= 3) for (let i = 0; i < 50; i++) c.key = md5(c.key.slice(0, bytes));
    c.key = c.key.slice(0, bytes);
    let u = d.R === 2 ? rc4(c.key, PAD) : md5(join(PAD, id));
    if (d.R > 2) for (let i = 0; i < 20; i++) u = rc4(c.key.map(b => b ^ i), u);
    if (!same(u, d.U, d.R === 2 ? 32 : 16)) refuse('パスワードのかかった PDF には書き込めません');
    return c;
  }

  objectKey(how, num, gen) {
    if (how === 'aes256') return this.key;
    const tail = [num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255, ...(how === 'aes' ? [0x73, 0x41, 0x6c, 0x54] : [])];
    return md5(join(this.key, Uint8Array.from(tail))).slice(0, Math.min(16, this.key.length + 5));
  }

  async encrypt(what, num, gen, data) {
    const how = this.methods[what];
    if (how === 'none') return data;
    const key = this.objectKey(how, num, gen);
    if (how === 'rc4') return rc4(key, data);
    const iv = crypto.getRandomValues(new Uint8Array(16));
    return join(iv, await aes(key, iv, data));
  }

  async decrypt(what, num, gen, data) {
    const how = this.methods[what];
    if (how === 'none') return data;
    const key = this.objectKey(how, num, gen);
    if (how === 'rc4') return rc4(key, data);
    if (data.length < 32) return new Uint8Array(0);
    try { return await unaes(key, data.slice(0, 16), data.slice(16, data.length - (data.length % 16))); } catch { return new Uint8Array(0); }      // damaged padding
  }
}
