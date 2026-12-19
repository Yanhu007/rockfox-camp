import { ProxyError } from './state.mjs';

export async function requestObject(req, maximum, signal) {
  const declared = Number(req.headers['content-length']);
  if (declared > maximum) throw new ProxyError('REQUEST_TOO_LARGE', 413);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > maximum) throw new ProxyError('REQUEST_TOO_LARGE', 413);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ProxyError('INVALID_JSON', 400); }
  return body;
}

export async function requestJson(req, maximum, signal) {
  const body = await requestObject(req, maximum, signal);
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.model !== 'string' || !body.model
    || body.model.length > 200) throw new ProxyError('MODEL_REQUIRED', 400);
  return body;
}
