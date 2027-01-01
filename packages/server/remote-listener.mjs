import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { ProxyError } from '../../state.mjs';
import { requestJson } from '../../inferenceRequest.mjs';
import { MODEL_CATEGORIES, classifyModelCategory } from '../../capabilities.mjs';

const REMOTE_POST_ROUTES = new Set([
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/responses/compact',
  '/v1/messages',
  '/v1/messages/count_tokens',
]);

const REMOTE_MODEL_LOOKUP_RE = /^\/v1\/models\/([A-Za-z0-9][A-Za-z0-9._:-]{0,119})$/;

function reply(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function failure(res, status, code, id, rejection, detail) {
  const suffix = rejection?.reason === 'application-policy'
    ? `: Microsoft 365 blocked model access for this application by policy (HTTP ${status}, ${rejection.upstreamCode}).`
    : rejection?.rejectedToolType
      ? ` (unsupported-parameter: tools.type = ${rejection.rejectedToolType})`
      : rejection?.parameters?.length
        ? ` (${rejection.reason}: ${rejection.parameters.join(', ')})`
        : detail ? `: ${detail}` : '';
  reply(res, status, {
    type: 'error',
    error: { type: 'proxy_error', code, message: `${code}${suffix}`, ...rejection },
    request_id: id,
  });
}

function extractToken(req) {
  if (req.headers.authorization !== undefined) {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return auth.slice(7);
    }
    return '';
  }
  return typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '';
}

function stripUntrustedHeaders(headers) {
  const clean = { ...headers };
  delete clean.authorization;
  delete clean['x-api-key'];
  delete clean.cookie;
  delete clean['x-rockfox-source'];
  delete clean['x-rockfox-relay'];
  delete clean['x-rockfox-provider-account'];
  delete clean['x-rockfox-github-account'];
  delete clean['x-rockfox-probe'];
  return clean;
}

function sanitizePublicModel(upstreamModel, publicId) {
  const sanitized = {
    id: publicId,
    object: upstreamModel.object || 'model',
    type: upstreamModel.type || 'model',
    owned_by: 'rockfox-camp',
    created: upstreamModel.created ?? 0,
    ...(upstreamModel.created_at !== undefined ? { created_at: upstreamModel.created_at } : {}),
    ...(upstreamModel.display_name !== undefined ? { display_name: upstreamModel.display_name } : { display_name: publicId }),
    ...(Array.isArray(upstreamModel.supported_endpoints) ? { supported_endpoints: upstreamModel.supported_endpoints } : {}),
    ...(upstreamModel.capabilities ? { capabilities: upstreamModel.capabilities } : {}),
    category: upstreamModel.category || classifyModelCategory(upstreamModel),
  };
  return sanitized;
}

function hostMatches(reqHost, publicUrl, listenAuthority) {
  if (typeof reqHost !== 'string' || !reqHost) return false;
  const normalized = reqHost.toLowerCase();
  if (listenAuthority && normalized === listenAuthority.toLowerCase()) return true;
  if (publicUrl) {
    try {
      const parsed = new URL(publicUrl);
      if (normalized === parsed.host.toLowerCase()) return true;
      if (!parsed.port && normalized === `${parsed.hostname.toLowerCase()}:443`) return true;
    } catch {}
  }
  return false;
}

export function createRemoteListener({
  remoteAccess,
  remoteLimits,
  providers,
  assertProviderSupported,
  forwardInference,
  recordAudit,
  isClosing,
  isReady,
  maximum,
  timeoutMs,
  maximumConcurrent,
}) {
  let server = null;
  let activeConfigKey = null;
  let listenUrl = null;
  let listenAuthority = null;
  let protocol = null;
  let lastError = null;
  const pending = new Set();
  let syncQueue = Promise.resolve();

  function configKey(cfg) {
    return JSON.stringify([cfg.listenHost, cfg.listenPort, cfg.tlsCertPath || '', cfg.tlsKeyPath || '']);
  }

  async function resolveAuthorizedCatalog(authorized, signal) {
    const byTarget = new Map();
    for (const entry of authorized) {
      const key = `${entry.provider}\0${entry.account}`;
      if (!byTarget.has(key)) {
        byTarget.set(key, { provider: entry.provider, account: entry.account, entries: [] });
      }
      byTarget.get(key).entries.push(entry);
    }
    const models = [];
    const errors = [];
    let stale = false;
    const versionParts = [];

    await Promise.all([...byTarget.values()].map(async group => {
      const meta = {};
      let list;
      try {
        assertProviderSupported(group.provider);
        list = await providers.models(group.provider, signal, group.account, meta);
      } catch {
        for (const entry of group.entries) {
          errors.push({ model: entry.publicId, code: 'MODEL_UNAVAILABLE', status: 503 });
        }
        return;
      }
      if (meta.catalogStale) stale = true;
      for (const entry of group.entries) {
        const match = list.find(item => item.id === entry.modelId);
        if (!match) {
          errors.push({ model: entry.publicId, code: 'MODEL_NOT_FOUND', status: 404 });
          continue;
        }
        versionParts.push(`${entry.publicId}:${entry.modelId}`);
        models.push(sanitizePublicModel(match, entry.publicId));
      }
    }));

    models.sort((a, b) => a.id.localeCompare(b.id));
    return { models, errors, stale, versionParts: versionParts.sort() };
  }

  async function handle(req, res) {
    const id = randomUUID();
    const started = Date.now();
    let phase = 'admission';
    let outcome = 'failure';
    let code;
    let status;
    let action = 'unknown';
    let provider;
    let providerAccount;
    let model;
    let publicModel;
    let remoteKeyId;
    let stream = false;
    let bytes = 0;
    let modelCount;
    let rejection;
    let usage;
    let firstTokenAt;
    let releaseLimit = null;

    const controller = new AbortController();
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
      if (isClosing() || !isReady()) throw new ProxyError('SERVER_NOT_READY', 503);
      const cfg = remoteAccess.config();
      if (!cfg.enabled) throw new ProxyError('REMOTE_ACCESS_DISABLED', 503);
      if (req.headers.origin) throw new ProxyError('INVALID_ORIGIN', 403);
      if (!hostMatches(req.headers.host, cfg.publicUrl, listenAuthority)) {
        throw new ProxyError('INVALID_ORIGIN', 403);
      }
      if (!req.url || !req.url.startsWith('/')) throw new ProxyError('ROUTE_NOT_FOUND', 404);
      const requestUrl = new URL(req.url, `http://${listenAuthority || '127.0.0.1'}`);
      const path = requestUrl.pathname;

      // Strict allowlist: never expose /admin, /internal, /keys, /health, or scoped provider paths.
      const isCatalog = req.method === 'GET' && path === '/v1/models';
      const lookupMatch = req.method === 'GET' ? REMOTE_MODEL_LOOKUP_RE.exec(path) : null;
      const isInference = req.method === 'POST' && REMOTE_POST_ROUTES.has(path);
      if (!isCatalog && !lookupMatch && !isInference) {
        throw new ProxyError('ROUTE_NOT_FOUND', 404);
      }

      const token = extractToken(req);
      const remoteKey = remoteAccess.authenticate(token);
      remoteKeyId = remoteKey.id;
      const cleanHeaders = stripUntrustedHeaders(req.headers);

      releaseLimit = remoteLimits.admit({
        key: remoteKey,
        maximumConcurrent,
        remoteMaxConcurrent: cfg.maxConcurrent,
        controller,
      });

      const query = requestUrl.searchParams;
      const beta = query.get('beta');
      if (query.getAll('beta').length > 1 || (beta !== null && beta !== 'true')) {
        throw new ProxyError('INVALID_BETA_QUERY', 400);
      }
      if ([...query.keys()].some(name => name !== 'beta'
        && (!isCatalog || !['limit', 'after_id', 'before_id', 'category', 'include_others'].includes(name)))) {
        throw new ProxyError('ROUTE_NOT_FOUND', 404);
      }
      if (beta && !isCatalog && !lookupMatch && !path.startsWith('/v1/messages')) {
        throw new ProxyError('INVALID_BETA_QUERY', 400);
      }

      const authorized = remoteAccess.authorizedModels(remoteKey);

      if (isCatalog || lookupMatch) {
        action = lookupMatch ? 'model' : 'models';
        phase = 'catalog';
        const limit = Number(query.get('limit') ?? 1000);
        const category = query.get('category');
        const includeOthers = query.get('include_others');
        if ([...query.keys()].some(name =>
          !['limit', 'after_id', 'before_id', 'beta', 'category', 'include_others'].includes(name)
          || query.getAll(name).length !== 1)
          || !Number.isInteger(limit) || limit < 1 || limit > 1000
          || (query.has('after_id') && query.has('before_id'))
          || (category !== null && !MODEL_CATEGORIES.has(category))
          || (includeOthers !== null && !['true', 'false'].includes(includeOthers))) {
          throw new ProxyError('INVALID_MODEL_PAGINATION', 400);
        }

        if (lookupMatch) {
          const requestedId = lookupMatch[1];
          const entry = authorized.find(item => item.publicId === requestedId);
          if (!entry) throw new ProxyError('MODEL_NOT_FOUND', 404);
          const resolved = await resolveAuthorizedCatalog([entry], controller.signal);
          const found = resolved.models.find(item => item.id === requestedId);
          if (!found) throw new ProxyError('MODEL_NOT_FOUND', 404);
          modelCount = 1;
          reply(res, 200, found);
          outcome = 'success';
          phase = 'complete';
          return;
        }

        const resolved = await resolveAuthorizedCatalog(authorized, controller.signal);
        let all = resolved.models;
        const allowOthers = includeOthers === 'true' || category === 'others';
        if (!allowOthers) {
          all = all.filter(item => item.category !== 'others'
            || (!Array.isArray(item.supported_endpoints) && !item.capabilities));
        }
        if (category) {
          all = all.filter(item => item.category === category);
        }
        const snapshotVersion = createHash('sha256')
          .update(JSON.stringify([resolved.versionParts, all]))
          .digest('hex')
          .slice(0, 16);
        const cursor = query.get('after_id') ?? query.get('before_id');
        if (cursor !== null) {
          const index = all.findIndex(item => item.id === cursor);
          if (index < 0) throw new ProxyError('INVALID_MODEL_CURSOR', 400);
          all = query.has('after_id') ? all.slice(index + 1) : all.slice(0, index);
        }
        modelCount = all.length;
        const data = all.slice(0, limit);
        reply(res, 200, {
          object: 'list',
          data,
          has_more: all.length > limit,
          first_id: data[0]?.id ?? null,
          last_id: data.at(-1)?.id ?? null,
          snapshot_version: snapshotVersion,
          stale: resolved.stale,
          source: resolved.stale ? 'stale-cache' : 'cache',
          ...(resolved.errors.length ? { partial: true, errors: resolved.errors } : { partial: false }),
        });
      } else {
        action = path.includes('count_tokens') ? 'tokens'
          : path.includes('messages') ? 'messages'
            : path.includes('chat') ? 'chat' : 'responses';
        phase = 'body';
        if (!req.headers['content-type']?.startsWith('application/json')) {
          throw new ProxyError('JSON_CONTENT_TYPE_REQUIRED', 415);
        }
        const body = await requestJson(req, maximum, controller.signal);
        publicModel = body.model;
        const entry = authorized.find(item => item.publicId === publicModel);
        if (!entry) throw new ProxyError('MODEL_NOT_FOUND', 404);

        provider = entry.provider;
        providerAccount = entry.account;
        model = entry.modelId;
        stream = body.stream === true;
        assertProviderSupported(provider);

        // Consume persistent periodic quota atomically before calling upstream.
        await remoteAccess.consumeQuota(remoteKey.id);

        body.model = model;
        const result = await forwardInference({
          res,
          id,
          path,
          action,
          beta,
          body,
          provider,
          requestedAccount: providerAccount,
          forwardedHeaders: cleanHeaders,
          stream,
          credential: undefined,
          claudeRoute: undefined,
          mappedDispatch: false,
          vision: undefined,
          clientModel: publicModel,
          controller,
          onPhase: next => { phase = next; },
          onMeta: meta => {
            if (meta.status !== undefined) status = meta.status;
            if (meta.bytes !== undefined) bytes = meta.bytes;
            if (meta.rejection !== undefined) rejection = meta.rejection;
          },
        });
        status = result.status;
        bytes = result.bytes;
        usage = result.usage;
        firstTokenAt = result.firstTokenAt;
        if (result.incomplete) {
          code = 'UPSTREAM_INCOMPLETE';
          outcome = 'partial';
          return;
        }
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
      if (releaseLimit) releaseLimit();
      await recordAudit({
        id,
        timestamp: new Date().toISOString(),
        requestSource: 'remote',
        ...(remoteKeyId ? { remoteKeyId } : {}),
        action,
        provider,
        outcome,
        phase,
        code,
        status: status ?? res.statusCode,
        durationMs: Date.now() - started,
        bytes,
        ...rejection,
        ...(model ? { model, wire: action, stream } : {}),
        ...(publicModel ? { publicModel } : {}),
        ...(providerAccount ? { providerAccount } : {}),
        ...(usage ? { usage } : {}),
        ...(Number.isFinite(firstTokenAt) ? { firstTokenMs: Math.max(0, firstTokenAt - started) } : {}),
        ...(Number.isFinite(modelCount) ? { modelCount } : {}),
      });
    }
  }

  async function stopListener(abortCode = 'REMOTE_ACCESS_DISABLED') {
    remoteLimits.abortAll(abortCode, 503);
    if (!server) {
      activeConfigKey = null;
      listenUrl = null;
      listenAuthority = null;
      protocol = null;
      return;
    }
    const closingServer = server;
    server = null;
    activeConfigKey = null;
    listenUrl = null;
    listenAuthority = null;
    protocol = null;
    const closed = new Promise(resolve => closingServer.close(() => resolve()));
    closingServer.closeAllConnections();
    await closed;
    await Promise.allSettled([...pending]);
  }

  async function startListener(cfg) {
    let next;
    let nextProtocol = 'http';
    try {
      if (cfg.tlsCertPath && cfg.tlsKeyPath) {
        const [cert, key] = await Promise.all([
          readFile(cfg.tlsCertPath, 'utf8'),
          readFile(cfg.tlsKeyPath, 'utf8'),
        ]);
        if (isClosing()) return;
        next = createHttpsServer({ cert, key }, (req, res) => {
          const op = handle(req, res);
          pending.add(op);
          op.finally(() => pending.delete(op));
        });
        nextProtocol = 'https';
      } else {
        if (isClosing()) return;
        next = createHttpServer((req, res) => {
          const op = handle(req, res);
          pending.add(op);
          op.finally(() => pending.delete(op));
        });
      }
    } catch {
      lastError = 'REMOTE_TLS_ERROR';
      return;
    }
    next.requestTimeout = timeoutMs;
    next.headersTimeout = Math.min(timeoutMs, 60_000);
    try {
      await new Promise((resolve, reject) => {
        next.once('error', reject);
        next.listen(cfg.listenPort, cfg.listenHost, resolve);
      });
    } catch (error) {
      try { next.close(); } catch {}
      lastError = error.code === 'EADDRINUSE' ? 'REMOTE_PORT_BUSY' : 'REMOTE_LISTEN_FAILED';
      return;
    }
    if (isClosing()) {
      const closed = new Promise(resolve => next.close(() => resolve()));
      next.closeAllConnections();
      await closed;
      return;
    }
    const addr = next.address();
    const hostDisplay = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
    listenAuthority = `${hostDisplay}:${addr.port}`;
    protocol = nextProtocol;
    listenUrl = `${protocol}://${listenAuthority}`;
    server = next;
    activeConfigKey = configKey(cfg);
    lastError = null;
  }

  function sync() {
    const task = syncQueue.then(async () => {
      if (remoteAccess.error()) {
        await stopListener('REMOTE_ACCESS_STATE_ERROR');
        lastError = remoteAccess.error();
        return;
      }
      const cfg = remoteAccess.config();
      if (!cfg.enabled || !isReady() || isClosing()) {
        await stopListener('REMOTE_ACCESS_DISABLED');
        if (!cfg.enabled) lastError = null;
        return;
      }
      const nextKey = configKey(cfg);
      if (server && activeConfigKey === nextKey) return;
      if (server) await stopListener('REMOTE_CONFIG_UPDATED');
      await startListener(cfg);
    });
    syncQueue = task.catch(() => {});
    return task;
  }

  return {
    sync,
    status() {
      const cfg = remoteAccess.config();
      const limits = remoteLimits.snapshot(maximumConcurrent, cfg.maxConcurrent);
      return {
        enabled: cfg.enabled,
        mode: cfg.mode,
        listening: Boolean(server),
        protocol,
        listenUrl,
        publicUrl: cfg.publicUrl,
        listenHost: cfg.listenHost,
        listenPort: server ? server.address().port : cfg.listenPort,
        tlsEnabled: Boolean(cfg.tlsCertPath && cfg.tlsKeyPath),
        error: remoteAccess.error() || lastError,
        active: limits.active,
        maxConcurrent: limits.maxConcurrent,
      };
    },
    close() {
      const task = syncQueue.then(() => stopListener('GATEWAY_SHUTDOWN'));
      syncQueue = task.catch(() => {});
      return task;
    },
  };
}
