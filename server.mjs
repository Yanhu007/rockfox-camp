import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ProxyError } from './state.mjs';
import { limitedJson } from './providers.mjs';
import { upstreamRejection } from './upstreamErrors.mjs';
import { adaptDesktopCache } from './claudeCompatibility.mjs';

const ROUTES = {
  '/v1/chat/completions': '/chat/completions',
  '/v1/responses': '/responses',
  '/v1/responses/compact': '/responses/compact',
  '/v1/messages': '/v1/messages',
  '/v1/messages/count_tokens': '/v1/messages/count_tokens',
};

function authorized(req, key) {
  const value = req.headers.authorization === undefined
    ? req.headers['x-api-key'] : req.headers.authorization?.replace(/^Bearer /, '');
  const actual = Buffer.from(typeof value === 'string' ? value : '');
  const expected = Buffer.from(key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function reply(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function failure(res, status, code, id, rejection, detail) {
  const suffix = rejection?.reason === 'application-policy'
    ? `: Microsoft 365 blocked model access for this application by policy (HTTP ${status}, ${rejection.upstreamCode}). Contact your administrator or support to confirm access.`
    : rejection?.parameters.length
      ? ` (${rejection.reason}: ${rejection.parameters.join(', ')})`
      : detail ? `: ${detail}` : '';
  reply(res, status, { type: 'error', error: { type: 'proxy_error', code, message: `${code}${suffix}`,
    ...rejection }, request_id: id });
}

async function requestJson(req, maximum, signal) {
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
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.model !== 'string' || !body.model) throw new ProxyError('MODEL_REQUIRED', 400);
  return body;
}

export async function startGateway({
  key, providers, audit, port = 18189, maximum = 32 * 1024 * 1024,
  timeoutMs = 10 * 60_000, maximumConcurrent = 8,
}) {
  const providerSupported = owner => providers.isSupported ? providers.isSupported(owner) : true;
  const assertProviderSupported = owner => {
    if (!providerSupported(owner)) {
      throw new ProxyError('M365_PROVIDER_DISABLED', 503,
        'Microsoft 365 Copilot is unavailable on this platform. Choose a GitHub Copilot model instead.');
    }
  };
  const controllers = new Set();
  const pending = new Set();
  let active = 0;
  let closing = false;
  let closePromise;
  let authority;
  const handle = async (req, res) => {
    const id = randomUUID();
    const started = Date.now();
    let phase = 'admission';
    let outcome = 'failure';
    let code;
    let status;
    let provider;
    let action = 'unknown';
    let admitted = false;
    let bytes = 0;
    let rejection;
    let cacheTtlAdaptations = 0;
    const controller = new AbortController();
    controllers.add(controller);
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort(new ProxyError('REQUEST_TIMEOUT', 504));
      if (!req.complete) req.destroy();
    }, timeoutMs);
    const disconnect = () => {
      if (!res.writableFinished) controller.abort(new ProxyError('CLIENT_DISCONNECTED', 499));
    };
    res.once('close', disconnect);
    res.setHeader('x-request-id', id);
    try {
      if (req.headers.host !== authority || req.headers.origin) throw new ProxyError('INVALID_ORIGIN', 403);
      if (!authorized(req, key)) throw new ProxyError('INVALID_LOCAL_KEY', 401);
      if (closing || active >= maximumConcurrent) throw new ProxyError('GATEWAY_BUSY', 429);
      active++;
      admitted = true;
      if (!req.url.startsWith('/')) throw new ProxyError('ROUTE_NOT_FOUND', 404);
      const requestUrl = new URL(req.url, `http://${authority}`);
      let path = requestUrl.pathname;
      const match = /^\/(github|m365)(\/claude)?(?=\/)/.exec(path);
      if (match) { provider = match[1]; path = path.slice(match[0].length); }
      const query = requestUrl.searchParams;
      const beta = query.get('beta');
      if (query.getAll('beta').length > 1 || (beta !== null && beta !== 'true')) {
        throw new ProxyError('INVALID_BETA_QUERY', 400);
      }
      const modelLookup = /^\/v1\/models\/([A-Za-z0-9._-]{1,200})$/.exec(path);
      const isCatalog = path === '/v1/models';
      if ([...query.keys()].some(name => name !== 'beta'
        && (!isCatalog || !['limit', 'after_id', 'before_id'].includes(name)))) {
        throw new ProxyError('ROUTE_NOT_FOUND', 404);
      }
      if (beta && !isCatalog && !modelLookup && !path.startsWith('/v1/messages')) {
        throw new ProxyError('INVALID_BETA_QUERY', 400);
      }
      if (path === '/health' && req.method === 'GET') {
        action = 'health';
        reply(res, 200, { status: 'ok', providers: ['github', 'm365'].filter(providerSupported) });
      } else if ((isCatalog || modelLookup) && req.method === 'GET') {
        action = modelLookup ? 'model' : 'models';
        phase = 'catalog';
        const limit = Number(query.get('limit') ?? 1000);
        if ([...query.keys()].some(name => !['limit', 'after_id', 'before_id', 'beta'].includes(name)
          || query.getAll(name).length !== 1)
          || !Number.isInteger(limit) || limit < 1 || limit > 1000
          || (query.has('after_id') && query.has('before_id'))) {
          throw new ProxyError('INVALID_MODEL_PAGINATION', 400);
        }
        if (provider) assertProviderSupported(provider);
        // Mixed discovery queries supported providers and remains all-or-error among them.
        const owners = provider ? [provider] : ['github', 'm365'].filter(providerSupported);
        const groups = await Promise.all(owners.map(async owner => {
          const models = await providers.models(owner, controller.signal);
          return models.filter(model => !match?.[2] || /^claude-/i.test(model.id))
            .map(model => provider ? model : { ...model, id: `${owner}/${model.id}` });
        }));
        let all = groups.flat();
        if (modelLookup) {
          if (!provider) throw new ProxyError('SCOPED_MODEL_LOOKUP_REQUIRED', 400);
          const model = all.find(item => item.id === modelLookup[1]);
          if (!model) throw new ProxyError('MODEL_NOT_FOUND', 404);
          reply(res, 200, model);
          outcome = 'success';
          phase = 'complete';
          return;
        }
        const cursor = query.get('after_id') ?? query.get('before_id');
        if (cursor !== null) {
          const index = all.findIndex(model => model.id === cursor);
          if (index < 0) throw new ProxyError('INVALID_MODEL_CURSOR', 400);
          all = query.has('after_id') ? all.slice(index + 1) : all.slice(0, index);
        }
        const data = all.slice(0, limit);
        reply(res, 200, { object: 'list', data, has_more: all.length > limit,
          first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
      } else if (ROUTES[path] && req.method === 'POST') {
        action = path.includes('messages') ? 'messages' : path.includes('chat') ? 'chat' : 'responses';
        phase = 'body';
        if (!req.headers['content-type']?.startsWith('application/json')) {
          throw new ProxyError('JSON_CONTENT_TYPE_REQUIRED', 415);
        }
        let body = await requestJson(req, maximum, controller.signal);
        if (!provider) {
          const qualified = /^(github|m365)\/(.+)$/.exec(body.model);
          if (!qualified) throw new ProxyError('PROVIDER_QUALIFIED_MODEL_REQUIRED', 400);
          provider = qualified[1];
          body.model = qualified[2];
        } else if (/^(github|m365)\//.test(body.model)) {
          throw new ProxyError('SCOPED_ROUTE_REQUIRES_RAW_MODEL', 400);
        }
        assertProviderSupported(provider);
        if (match?.[2] && !/^claude-/i.test(body.model)) throw new ProxyError('CLAUDE_MODEL_REQUIRED', 400);
        if (provider === 'm365' && match?.[2] && path.startsWith('/v1/messages')) {
          const adapted = adaptDesktopCache(body);
          body = adapted.body;
          cacheTtlAdaptations = adapted.count;
        }
        phase = 'upstream';
        const upstream = await providers.send(provider, `${ROUTES[path]}${beta ? '?beta=true' : ''}`,
          body, controller.signal, req.headers);
        status = upstream.status;
        if (!upstream.ok) {
          rejection = await upstreamRejection(upstream);
          throw new ProxyError('UPSTREAM_REJECTED', status);
        }
        const isStream = body.stream === true;
        const contentType = upstream.headers.get('content-type') || '';
        if (isStream && (!upstream.body || !contentType.includes('text/event-stream'))) {
          await upstream.body?.cancel();
          throw new ProxyError('EXPECTED_EVENT_STREAM');
        }
        if (!isStream) {
          const value = await limitedJson(upstream, maximum);
          if (value?.error || value?.type === 'error' || ['failed', 'incomplete', 'cancelled'].includes(value?.status)) {
            throw new ProxyError('UPSTREAM_DOMAIN_FAILURE');
          }
          reply(res, status, value);
        } else {
          phase = 'stream';
          res.writeHead(status, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
            'X-Accel-Buffering': 'no' });
          let buffer = '';
          let complete = false;
          let domainError = false;
          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          try {
            while (true) {
              const chunk = await reader.read();
              if (chunk.done) break;
              controller.signal.throwIfAborted();
              bytes += chunk.value.byteLength;
              buffer += decoder.decode(chunk.value, { stream: true });
              const frames = buffer.split(/\r?\n\r?\n/);
              buffer = frames.pop();
              if (Buffer.byteLength(buffer) > maximum) throw new ProxyError('STREAM_EVENT_TOO_LARGE');
              for (const frame of frames) {
                if (Buffer.byteLength(frame) > maximum) throw new ProxyError('STREAM_EVENT_TOO_LARGE');
                for (const line of frame.split(/\r?\n/)) {
                  if (line === 'data: [DONE]') complete = true;
                  if (line.startsWith('event: ')) {
                    if (['message_stop', 'response.completed'].includes(line.slice(7))) complete = true;
                    if (['error', 'response.failed', 'response.incomplete'].includes(line.slice(7))) domainError = true;
                  }
                  if (line.startsWith('data: ')) {
                    const payload = line.slice(6).trim();
                    if (payload && payload !== '[DONE]') {
                      try {
                        const data = JSON.parse(payload);
                        if (!data || typeof data !== 'object' || Array.isArray(data)) {
                          domainError = true;
                        } else {
                          if (data.error || data.response?.error
                            || ['failed', 'incomplete', 'cancelled'].includes(data.response?.status)
                            || ['error', 'response.failed', 'response.incomplete'].includes(data.type)) {
                            domainError = true;
                          }
                          if (['message_stop', 'response.completed'].includes(data.type)) complete = true;
                        }
                      } catch { /* Forward unknown SSE data verbatim; it is not completion evidence. */ }
                    }
                  }
                }
              }
              if (!res.write(chunk.value)) await once(res, 'drain', { signal: controller.signal });
            }
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
          if (domainError) throw new ProxyError('UPSTREAM_DOMAIN_FAILURE');
          if (!complete) throw new ProxyError('INCOMPLETE_UPSTREAM_STREAM');
          res.end();
        }
      } else {
        throw new ProxyError('ROUTE_NOT_FOUND', 404);
      }
      outcome = 'success';
      phase = 'complete';
    } catch (error) {
      code = timedOut ? 'REQUEST_TIMEOUT'
        : controller.signal.aborted ? (controller.signal.reason?.code || 'CLIENT_DISCONNECTED')
          : error instanceof ProxyError ? error.code : 'PROXY_OPERATION_FAILED';
      status = timedOut ? 504 : controller.signal.aborted ? (controller.signal.reason?.status || 499)
        : error instanceof ProxyError ? error.status : 502;
      outcome = timedOut ? 'timeout' : controller.signal.aborted ? 'cancelled' : bytes ? 'partial' : 'failure';
      const detail = !timedOut && !controller.signal.aborted && error instanceof ProxyError ? error.detail : undefined;
      controller.abort();
      if (res.headersSent) res.destroy();
      else failure(res, status, code, id, rejection, detail);
    } finally {
      clearTimeout(deadline);
      res.removeListener('close', disconnect);
      controllers.delete(controller);
      if (admitted) active--;
      try {
        await audit({ id, action, provider, outcome, phase, code, status: status ?? res.statusCode,
          durationMs: Date.now() - started, bytes, ...rejection,
          ...(cacheTtlAdaptations ? { cacheTtlAdaptations } : {}) });
      } catch {
        closing = true;
        process.stderr.write('AUDIT_WRITE_FAILED: gateway admission stopped.\n');
      }
    }
  };
  const server = createServer((req, res) => {
    const operation = handle(req, res);
    pending.add(operation);
    operation.finally(() => pending.delete(operation));
  });
  server.requestTimeout = timeoutMs;
  server.headersTimeout = Math.min(timeoutMs, 60_000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  authority = `127.0.0.1:${server.address().port}`;
  return {
    url: `http://${authority}`,
    async close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        for (const controller of controllers) controller.abort(new ProxyError('GATEWAY_SHUTDOWN', 503));
        const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await closed;
        await Promise.allSettled([...pending]);
      })();
      return closePromise;
    },
  };
}
