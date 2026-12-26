// pdfedit.js in a thread of its own: { id, bytes, wants } → { id, data, changed, pages } or { id, error, password }
import { edit } from './pdfedit.js';

onmessage = async ({ data: { id, bytes, wants } }) => {
  try {
    const { data, changed, pages } = await edit(new Uint8Array(bytes), wants);
    const buffer = data.byteLength === data.buffer.byteLength ? data.buffer : data.slice().buffer;
    postMessage({ id, data: buffer, changed, pages }, [buffer]);
  } catch (e) { postMessage({ id, error: e.message, password: !!e.password }); }
};
