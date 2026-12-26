// Dropbox from the browser: login with PKCE (no secret, no server of ours), reading files, and sending back a PDF that
// was written in. upload() is the only thing here that changes anything in Dropbox: it replaces a PDF that exists, and
// only when nobody else has changed it since. It cannot create, move or delete a file.
import { DROPBOX } from './config.js';
import { setting } from './store.js';

const READ = 'files.metadata.read files.content.read', WRITE = 'files.content.write';

export class NeedLogin extends Error { constructor() { super('Dropbox へのログインが必要です'); } }
export class NeedPermission extends Error { constructor() { super('Dropbox に書き込む許可がありません'); } }
export class Offline extends Error { constructor() { super('Dropbox につながりません。通信を確かめてください'); } }

const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
const redirectUri = () => location.origin + location.pathname;

export const configured = () => !!(setting.get('appKey') && setting.get('folder'));
export const loggedIn = () => {
  const t = setting.get('token');
  return !!(t && (t.refresh || t.until > Date.now()));
};

/** Was the app allowed to change files at the last login? */
export const mayWrite = () => (setting.get('token')?.scope || '').split(' ').includes(WRITE);

/** The address of Dropbox's login. byHand: Dropbox shows a code to copy instead of coming back to the app. */
export async function loginUrl({ byHand = false, stay = false, write = true } = {}) {
  const verifier = random(48), state = random(12);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  setting.set('login', { verifier, state, byHand });
  const q = new URLSearchParams({
    client_id: setting.get('appKey'), response_type: 'code', code_challenge: b64url(new Uint8Array(digest)), code_challenge_method: 'S256',
    token_access_type: stay ? 'offline' : 'online', scope: write ? `${READ} ${WRITE}` : READ,
    ...(byHand ? {} : { redirect_uri: redirectUri(), state }),
  });
  return `${DROPBOX.authorize}?${q}`;
}

async function tokenRequest(form) {
  let r;
  try {
    r = await fetch(`${DROPBOX.api}/oauth2/token`, { method: 'POST', body: new URLSearchParams({ client_id: setting.get('appKey'), ...form }) });
  } catch { throw new Offline(); }
  if (r.status >= 500) throw new Offline();
  if (!r.ok) throw new NeedLogin();
  const t = await r.json();
  const before = setting.get('token');
  setting.set('token', { access: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000,
    refresh: t.refresh_token || (form.grant_type === 'refresh_token' ? before?.refresh : undefined),
    scope: t.scope || (form.grant_type === 'refresh_token' ? before?.scope : undefined) });
}

/** Exchange the code for a token. The state shows that the answer belongs to the login this app started. */
export async function finishLogin(code, state = null) {
  const login = setting.get('login');
  if (!login || (!login.byHand && state !== login.state)) throw new Error('ログインの途中の情報が合いません。もう一度ログインしてください');
  try {
    await tokenRequest({ grant_type: 'authorization_code', code: code.trim(), code_verifier: login.verifier, ...(login.byHand ? {} : { redirect_uri: redirectUri() }) });
  } catch (e) {
    throw e instanceof NeedLogin ? new Error('Dropbox がコードを受け付けませんでした。もう一度ログインしてください') : e;
  }
  setting.set('login', null);
}

let refreshing = null;
async function accessToken(again = false) {
  const t = setting.get('token');
  if (!t) throw new NeedLogin();
  if (!again && t.until > Date.now()) return t.access;
  if (!t.refresh) throw new NeedLogin();
  refreshing ||= tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh }).finally(() => { refreshing = null; });
  await refreshing;
  return setting.get('token').access;
}

// a header holds ASCII only: 構文.pdf → \u69cb\u6587.pdf
const headerJson = v => JSON.stringify(v).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const fullPath = rel => `${setting.get('folder').replace(/\/+$/, '')}/${rel}`;

async function call(url, init, tries = 3) {
  for (let i = 0; ; i++) {
    let r;
    try {
      r = await fetch(url, { method: 'POST', ...init, headers: { ...init.headers, Authorization: `Bearer ${await accessToken(i > 0 && init.renew)}` } });
    } catch (e) { throw e instanceof NeedLogin ? e : new Offline(); }
    if (r.ok) return r;
    if (r.status === 401) {
      if ((await r.clone().text()).includes('missing_scope')) { setting.set('token', { ...setting.get('token'), scope: READ }); throw new NeedPermission(); }
      if (i > 0 || !setting.get('token')?.refresh) { setting.set('token', null); throw new NeedLogin(); }
      init = { ...init, renew: true };
    } else if ((r.status === 429 || r.status >= 500) && i + 1 < tries) {
      await new Promise(f => setTimeout(f, 1000 * Math.min(20, Number(r.headers.get('Retry-After')) || 2 ** i)));
    } else {
      const text = await r.text();
      if (r.status === 409 && text.includes('not_found')) throw Object.assign(new Error('Dropbox にファイルが見つかりません'), { missing: true });
      if (r.status === 409 && text.includes('conflict')) throw Object.assign(new Error('Dropbox のファイルが先に変わっていました'), { conflict: true });
      if (r.status === 409 && text.includes('insufficient_space')) throw new Error('Dropbox の空き容量が足りません');
      throw new Error(`Dropbox のエラー（${r.status}）: ${text.slice(0, 160)}`);
    }
  }
}

/** A file of the collection: { data: ArrayBuffer, rev }. onProgress(bytes so far) */
export async function download(rel, onProgress) {
  const r = await call(`${DROPBOX.content}/2/files/download`, { headers: { 'Dropbox-API-Arg': headerJson({ path: fullPath(rel) }) } });
  let rev = null;
  try { rev = JSON.parse(r.headers.get('Dropbox-API-Result')).rev; } catch { /* the header is not readable: asked for separately */ }
  try {
    if (!onProgress || !r.body) return { data: await r.arrayBuffer(), rev };
    const parts = [], reader = r.body.getReader();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); size += value.length; onProgress(size);
    }
    return { data: await new Blob(parts).arrayBuffer(), rev };
  } catch { throw new Offline(); }
}

/** The revision of a file, to see whether the copy on the iPad is still the current one. */
export async function revision(rel) {
  const r = await call(`${DROPBOX.api}/2/files/get_metadata`, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: fullPath(rel) }) });
  return (await r.json()).rev;
}

const sha256 = async data => new Uint8Array(await crypto.subtle.digest('SHA-256', data));
/** Dropbox's own check sum: the hash of the hashes of every 4 MB. Dropbox refuses a file that arrives damaged. */
async function contentHash(data) {
  const parts = [];
  for (let i = 0; i < data.byteLength; i += 4 << 20) parts.push(...await sha256(data.slice(i, i + (4 << 20))));
  return [...await sha256(Uint8Array.from(parts))].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Replace a PDF of the collection. rev: the revision the new one was made from. Returns the new revision. */
export async function upload(rel, data, rev) {
  if (!/^[^_./][^/]*(\/[^./][^/]*)*\/[^./][^/]*\.pdf$/i.test(rel) || !rev) throw new Error('この場所には書き込めません');
  const arg = { path: fullPath(rel), mode: { '.tag': 'update', update: rev }, autorename: false, mute: true, content_hash: await contentHash(data) };
  const r = await call(`${DROPBOX.content}/2/files/upload`, { headers: { 'Dropbox-API-Arg': headerJson(arg), 'Content-Type': 'application/octet-stream' }, body: data });
  return (await r.json()).rev;
}

export async function logout() {
  try { await call(`${DROPBOX.api}/2/auth/token/revoke`, {}, 1); } catch { /* offline or expired: the token is dropped here anyway */ }
  setting.set('token', null);
}
