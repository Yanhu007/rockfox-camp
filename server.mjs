import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { AUDIT_SOURCE, ProxyError } from './state.mjs';
import { requestJson, requestObject } from './inferenceRequest.mjs';
import { createAntigravityEndpoint } from './antigravity.mjs';
import { allowsClientPath, clientAuthenticator, isClaudeCredential, modelLookupPath } from './clientIdentity.mjs';
import { limitedJson } from './providers.mjs';
import { upstreamRejection } from './upstreamErrors.mjs';
import { claudeAliasName, claudeSlots, decodeClaudeAlias, mappedClaudeModel, parseClaudeMapping } from './packages/core/claude-mapping.mjs';
import { dispatchProtocol } from './packages/protocols/dispatcher.mjs';
import { createAdminConsole, isAdminRequest } from './admin.mjs';
import { createStreamUsageCapture, normalizeInferenceUsage } from './usage.mjs';
import { createRemoteAccessStore } from './packages/server/remote-access.mjs';
import { createRemoteLimiter } from './packages/server/remote-limits.mjs';
import { createRemoteListener } from './packages/server/remote-listener.mjs';
import { validateGithubAccount } from './githubAccounts.mjs';
import {
  isProviderId,
  providerDefinition,
  validateProviderAccount,
} from './providerRegistry.mjs';

const ROUTES = {
  '/v1/chat/completions': '/chat/completions',
  '/v1/responses': '/responses',
  '/v1/responses/compact': '/responses/compact',
  '/v1/messages': '/v1/messages',
  '/v1/messages/count_tokens': '/v1/messages/count_tokens',
  '/v1/embeddings': '/embeddings',
  '/v1/images/generations': '/v1/images/generations',
  '/v1/images/edits': '/v1/images/edits',
  '/v1/decisions': '/v1/decisions',
  '/v1/systemone': '/v1/systemone',
};

import { MODEL_CATEGORIES, classifyModelCategory, supportsClaudeDesktop, supportsClaudeMapping, supportsClaudeMessages } from './capabilities.mjs';
export { classifyModelCategory };

function authorized(req, key) {
  const value = req.headers.authorization === undefined
    ? req.headers['x-api-key'] : req.headers.authorization?.replace(/^Bearer /, '');
  const actual = Buffer.from(typeof value === 'string' ? value : '');
  const expected = Buffer.from(key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function assertZhipuResult(value) {
  if (value?.success !== false) return;
  if (['401', '1001'].includes(String(value.code))) throw new ProxyError('UPSTREAM_REJECTED', 401);
  throw new ProxyError('UPSTREAM_DOMAIN_FAILURE');
}

function reply(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function failure(res, status, code, id, rejection, detail) {
  const suffix = rejection?.reason === 'application-policy'
    ? `: Microsoft 365 blocked model access for this application by policy (HTTP ${status}, ${rejection.upstreamCode}). Contact your administrator or support to confirm access.`
    : rejection?.rejectedToolType
      ? ` (unsupported-parameter: tools.type = ${rejection.rejectedToolType})`
    : rejection?.parameters.length
      ? ` (${rejection.reason}: ${rejection.parameters.join(', ')})`
      : detail ? `: ${detail}` : '';
  reply(res, status, { type: 'error', error: { type: 'proxy_error', code, message: `${code}${suffix}`,
    ...rejection }, request_id: id });
}

export async function startGateway({
  key, providers, audit, port = 18189, maximum = 32 * 1024 * 1024,
  timeoutMs = 10 * 60_000, maximumConcurrent = 8, directory,
  home, platform, env, accountUsage, antigravityLauncher, clientHubOptions, system, validating = false, development = false,
}) {
  const knownProviders = typeof providers.providerIds === 'function'
    ? providers.providerIds()
    : ['github', 'm365'];
  const knownDefinitions = typeof providers.providerDefinitions === 'function'
    ? new Map(providers.providerDefinitions().map(item => [item.id, item]))
    : new Map([
      ['github', { id: 'github', kind: 'github', name: 'GitHub Copilot', shortName: 'GitHub Copilot' }],
      ['m365', { id: 'm365', kind: 'm365', name: 'Microsoft 365 Copilot', shortName: 'Microsoft 365' }],
    ]);
  const providerKind = provider => knownDefinitions.get(provider)?.kind
    || (isProviderId(provider) ? providerDefinition(provider).kind : provider === 'github' ? 'github' : null);
  const providerSupported = owner => providers.isSupported ? providers.isSupported(owner) : true;
  const canonicalOwner = async (owner, account, signal) => owner === 'github'
    && typeof providers.legacyGithubProvider === 'function'
    ? providers.legacyGithubProvider(account, signal)
    : owner;
  const catalogPartialError = error => error instanceof ProxyError && [
    'COPILOT_FEATURE_NOT_AUTHORIZED',
    'GITHUB_LOGIN_REQUIRED',
    'GITHUB_ACCOUNT_UNAVAILABLE',
    'GITHUB_ACCOUNT_NOT_FOUND',
    'M365_LOGIN_REQUIRED',
    'M365_ACCOUNT_NOT_FOUND',
    'M365_PROVIDER_DISABLED',
    'ZHIPU_LOGIN_REQUIRED',
    'ZHIPU_KEY_READ_FAILED',
    'AGNES_LOGIN_REQUIRED',
    'AGNES_KEYCHAIN_UNAVAILABLE',
    'INVALID_AGNES_ACCOUNTS',
    'PROVIDER_ACCOUNT_NOT_FOUND',
    'CATALOG_HTTP_401',
    'CATALOG_HTTP_403',
  ].includes(error.code);
  const assertProviderSupported = owner => {
    if (!providerSupported(owner)) {
      if (owner !== 'm365' || !knownProviders.includes(owner)) throw new ProxyError('INVALID_PROVIDER', 400);
      throw new ProxyError('M365_PROVIDER_DISABLED', 503,
        'Microsoft 365 Copilot is unavailable on this platform. Choose a GitHub Copilot model instead.');
    }
  };
  const controllers = new Set();
  const knownAccounts = new Map();
  const pending = new Set();
  let active = 0;
  let closing = false;
  let closePromise;
  let authority;
  let antigravity;
  let remoteListener;
  const relays = new Map();
  const integration = clientAuthenticator(key);
  const remoteAccess = createRemoteAccessStore({ directory });
  const remoteLimits = createRemoteLimiter();
  const remoteManager = {
    status() {
      return {
        ...remoteListener.status(),
        publishedModels: remoteAccess.config().publishedModels,
        keys: remoteAccess.listKeys(),
      };
    },
    async updateConfig(patch) {
      const config = await remoteAccess.updateConfig(patch);
      await remoteListener.sync();
      return {
        ...remoteListener.status(),
        publishedModels: config.publishedModels,
        keys: remoteAccess.listKeys(),
      };
    },
    listKeys() {
      return remoteAccess.listKeys();
    },
    async createKey(input) {
      return remoteAccess.createKey(input);
    },
    async rotateKey(keyId) {
      const result = await remoteAccess.rotateKey(keyId);
      remoteLimits.abortKey(keyId, 'REMOTE_KEY_ROTATED', 401);
      return result;
    },
    async revokeKey(keyId) {
      const key = await remoteAccess.revokeKey(keyId);
      remoteLimits.abortKey(keyId, 'REMOTE_KEY_REVOKED', 401);
      return key;
    },
  };
  const admin = createAdminConsole({
    key, providers, directory, home, platform, env, development,
    maximum, timeoutMs, maximumConcurrent, accountUsage, antigravityLauncher, clientHubOptions, system,
    remoteManager,
  });
  const recordAudit = async terminal => {
    try {
      admin.record({ source: AUDIT_SOURCE, ...terminal });
      await audit(terminal);
    } catch {
      closing = true;
      remoteLimits.abortAll('AUDIT_WRITE_FAILED', 503);
      process.stderr.write('AUDIT_WRITE_FAILED: gateway admission stopped.\n');
    }
  };
  const forwardInference = async ({
    res, id, path, action, beta, body, provider, requestedAccount, forwardedHeaders, stream,
    credential, claudeRoute, mappedDispatch, vision, clientModel, controller,
    onPhase = () => {}, onMeta = () => {},
  }) => {
    onPhase('body');
    const protocol = dispatchProtocol(body, {
      credential, provider, path, claudeRoute, mapped: mappedDispatch, vision, id, clientModel, maximum,
    });
    const { output, diagnostics: adaptation } = protocol;
    body = protocol.body;
    onMeta({ output, adaptation });
    const upstreamWire = adaptation?.upstreamWire ?? action;
    if (adaptation?.upstreamWire) res.setHeader('X-Rockfox-Upstream-Wire', upstreamWire);
    if (adaptation?.webSearchDisabled) res.setHeader('X-Rockfox-Disabled-Tools', 'web_search');
    onPhase('upstream');
    const metadata = {};
    const headers = requestedAccount
      ? {
        ...forwardedHeaders,
        'x-rockfox-provider-account': requestedAccount,
        ...(providerKind(provider) === 'github'
          ? { 'x-rockfox-github-account': requestedAccount }
          : {}),
      }
      : forwardedHeaders;
    const endpoint = protocol.endpoint ?? `${ROUTES[path]}${beta ? '?beta=true' : ''}`;
    const upstream = await providers.send(provider, endpoint, body, controller.signal, headers, metadata);
    if (metadata.providerAccount || metadata.githubAccount) {
      onMeta({ providerAccount: metadata.providerAccount, githubAccount: metadata.githubAccount });
    }
    const status = upstream.status;
    onMeta({ status });
    if (!upstream.ok) {
      const rejection = await upstreamRejection(upstream, output ? body.tools : undefined);
      onMeta({ rejection });
      throw new ProxyError('UPSTREAM_REJECTED', status);
    }
    const contentType = upstream.headers.get('content-type') || '';
    if (stream && (!upstream.body || !contentType.includes('text/event-stream'))) {
      if (provider === 'zhipu' && contentType.includes('application/json')) {
        assertZhipuResult(await limitedJson(upstream, maximum));
      } else await upstream.body?.cancel();
      throw new ProxyError('EXPECTED_EVENT_STREAM');
    }
    let incomplete = false;
    let bytes = 0;
    let usage;
    let firstTokenAt;
    if (!stream) {
      let value = await limitedJson(upstream, maximum);
      if (provider === 'zhipu') assertZhipuResult(value);
      if (value?.error || value?.type === 'error' || ['failed', 'incomplete', 'cancelled'].includes(value?.status)) {
        throw new ProxyError('UPSTREAM_DOMAIN_FAILURE');
      }
      usage = normalizeInferenceUsage(value, upstreamWire);
      if (output) {
        output.push(value);
        ({ response: value, incomplete } = output.finish(usage));
        if (Buffer.byteLength(JSON.stringify(value)) > maximum) throw new ProxyError('UPSTREAM_RESPONSE_TOO_LARGE');
      }
      reply(res, status, value);
    } else {
      onPhase('stream');
      if (output) adaptation.streamDone = false;
      res.writeHead(status, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no' });
      let buffer = '';
      let complete = false;
      let domainError = false;
      const usageCapture = createStreamUsageCapture(upstreamWire);
      const writeEvents = async events => {
        for (const event of events) {
          controller.signal.throwIfAborted();
          if (!res.write(event)) await once(res, 'drain', { signal: controller.signal });
        }
      };
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: Boolean(output) });
      const onAbort = () => { reader.cancel().catch(() => {}); };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      try {
        read: while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          controller.signal.throwIfAborted();
          bytes += chunk.value.byteLength;
          onMeta({ bytes });
          buffer += decoder.decode(chunk.value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop();
          if (Buffer.byteLength(buffer) > maximum) throw new ProxyError('STREAM_EVENT_TOO_LARGE');
          for (const frame of frames) {
            if (Buffer.byteLength(frame) > maximum) throw new ProxyError('STREAM_EVENT_TOO_LARGE');
            if (output) {
              const data = output.readFrame(frame);
              if (data === '[DONE]') {
                complete = true;
                adaptation.streamDone = true;
                break read;
              }
              if (data) {
                usageCapture.observe(data);
                await writeEvents(output.push(data));
              }
              continue;
            }
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith('event:')) {
                const event = line.slice(6).trim();
                if (['message_stop', 'response.completed'].includes(event)) complete = true;
                if (['error', 'response.failed', 'response.incomplete'].includes(event)) domainError = true;
              }
              if (line.startsWith('data:')) {
                const payload = line.slice(5).trim();
                if (payload === '[DONE]') complete = true;
                if (payload && payload !== '[DONE]') {
                  try {
                    const data = JSON.parse(payload);
                    if (!data || typeof data !== 'object' || Array.isArray(data)) {
                      domainError = true;
                    } else {
                      if (data.error || data.response?.error || (provider === 'zhipu' && data.success === false)
                        || ['failed', 'incomplete', 'cancelled'].includes(data.response?.status)
                        || ['error', 'response.failed', 'response.incomplete'].includes(data.type)) {
                        domainError = true;
                      }
                      usageCapture.observe(data, Date.now());
                      if (['message_stop', 'response.completed'].includes(data.type)) complete = true;
                    }
                  } catch { /* Forward unknown SSE data verbatim; it is not completion evidence. */ }
                }
              }
            }
          }
          if (!output && !res.write(chunk.value)) await once(res, 'drain', { signal: controller.signal });
        }
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (domainError) throw new ProxyError('UPSTREAM_DOMAIN_FAILURE');
      if (!complete) throw new ProxyError('INCOMPLETE_UPSTREAM_STREAM');
      const captured = usageCapture.snapshot();
      usage = captured.usage;
      firstTokenAt = captured.firstTokenAt;
      if (output) {
        const final = output.finish(usage);
        incomplete = final.incomplete;
        await writeEvents(final.events);
      }
      res.end();
    }
    return { status, bytes, usage, firstTokenAt, incomplete, output, adaptation };
  };
  const handle = async (req, res) => {
    const id = randomUUID();
    const started = Date.now();
    let phase = 'admission';
    let outcome = 'failure';
    let code;
    let status;
    let provider;
    let providerAccount;
    let model;
    let githubAccount;
    let action = 'unknown';
    let stream = false;
    const mapping = parseClaudeMapping(req.url.split('?', 1)[0]);
    const credential = integration(req, mapping);
    const requestSource = !credential && req.headers['x-rockfox-source'] === 'admin' ? 'admin' : 'client';
    const relay = req.headers['x-rockfox-relay'];
    const clientId = credential || relays.get(relay);
    delete req.headers['x-rockfox-relay'];
    let admitted = false;
    let bytes = 0;
    let modelCount;
    let rejection;
    let output;
    let clientSlot;
    let adaptation;
    let usage;
    let firstTokenAt;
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
      if (!credential && !authorized(req, key)) throw new ProxyError('INVALID_LOCAL_KEY', 401);
      if (mapping && credential !== 'claude') throw new ProxyError('CLIENT_ROUTE_DENIED', 403);
      delete req.headers.authorization;
      delete req.headers['x-api-key'];
      if (closing || active >= maximumConcurrent) throw new ProxyError('GATEWAY_BUSY', 429);
      active++;
      admitted = true;
      if (!req.url.startsWith('/')) throw new ProxyError('ROUTE_NOT_FOUND', 404);
      const requestUrl = new URL(req.url, `http://${authority}`);
      let path = requestUrl.pathname;
      let claudeRoute;
      let accountRoute = null;
      let providerPrefix = null;
      const decodeSegment = (segment, code) => {
        try { return decodeURIComponent(segment); }
        catch { throw new ProxyError(code, 400); }
      };
      const scopedAccountMatch =
        /^\/providers\/([^/]+)\/accounts\/([^/]+)(\/claude)?(?=\/)/.exec(path);
      if (mapping) {
        if (!path.startsWith(`${mapping.path}/`)) throw new ProxyError('CLIENT_ROUTE_DENIED', 403);
        if (mapping.targetProvider) {
          provider = mapping.targetProvider;
          if (!isProviderId(provider)) throw new ProxyError('INVALID_PROVIDER', 400);
          accountRoute = validateProviderAccount(provider, mapping.targetAccount);
        }
        claudeRoute = '/claude';
        providerPrefix = mapping.path;
      } else if (scopedAccountMatch) {
        provider = decodeSegment(scopedAccountMatch[1], 'INVALID_PROVIDER');
        if (!isProviderId(provider)) {
          throw new ProxyError('INVALID_PROVIDER', 400);
        }
        accountRoute = validateProviderAccount(
          provider,
          decodeSegment(scopedAccountMatch[2], 'INVALID_PROVIDER_ACCOUNT'),
        );
        claudeRoute = scopedAccountMatch[3];
        providerPrefix = scopedAccountMatch[0];
      } else {
        const scopedProviderMatch = /^\/providers\/([^/]+)(\/claude)?(?=\/)/.exec(path);
        if (scopedProviderMatch) {
          provider = decodeSegment(scopedProviderMatch[1], 'INVALID_PROVIDER');
          if (!isProviderId(provider)) {
            throw new ProxyError('INVALID_PROVIDER', 400);
          }
          claudeRoute = scopedProviderMatch[2];
          providerPrefix = scopedProviderMatch[0];
        } else {
          const legacyAccountMatch = /^\/github\/accounts\/([^/]+)(\/claude)?(?=\/)/.exec(path);
          if (legacyAccountMatch) {
            accountRoute = validateGithubAccount(
              decodeSegment(legacyAccountMatch[1], 'INVALID_GITHUB_ACCOUNT'),
            );
            provider = 'github';
            claudeRoute = legacyAccountMatch[2];
            providerPrefix = legacyAccountMatch[0];
          } else {
            const legacyProviderMatch = /^\/(github|m365)(\/claude)?(?=\/)/.exec(path);
            if (legacyProviderMatch) {
              provider = legacyProviderMatch[1];
              claudeRoute = legacyProviderMatch[2];
              providerPrefix = legacyProviderMatch[0];
            }
          }
        }
      }
      if (providerPrefix) path = path.slice(providerPrefix.length);
      if (credential && !allowsClientPath(credential, path, req.method)) throw new ProxyError('CLIENT_ROUTE_DENIED', 403);
      const query = requestUrl.searchParams;
      const genericAccountHeader = req.headers['x-rockfox-provider-account'];
      const githubAccountHeader = req.headers['x-rockfox-github-account'];
      if (Array.isArray(genericAccountHeader) || Array.isArray(githubAccountHeader)) {
        throw new ProxyError('INVALID_PROVIDER_ACCOUNT', 400);
      }
      if (genericAccountHeader !== undefined && githubAccountHeader !== undefined
        && genericAccountHeader !== githubAccountHeader) {
        throw new ProxyError(
          provider === 'github' ? 'AMBIGUOUS_GITHUB_ACCOUNT' : 'AMBIGUOUS_PROVIDER_ACCOUNT',
          400,
        );
      }
      const accountHeader = genericAccountHeader ?? githubAccountHeader;
      let requestedAccount = accountRoute || accountHeader;
      if (accountRoute && accountHeader && accountRoute.toLowerCase() !== accountHeader.toLowerCase()) {
        throw new ProxyError(
          provider === 'github' ? 'AMBIGUOUS_GITHUB_ACCOUNT' : 'AMBIGUOUS_PROVIDER_ACCOUNT',
          400,
        );
      }
      if (requestedAccount && provider) {
        if (provider === 'github' || providerKind(provider) === 'github') {
          validateGithubAccount(requestedAccount);
        } else {
          validateProviderAccount(provider, requestedAccount);
        }
      }
      if (provider && requestedAccount) {
        providerAccount = requestedAccount;
        if (providerKind(provider) === 'github' || provider === 'github') {
          githubAccount = requestedAccount;
        }
      }
      const forwardedHeaders = requestedAccount
        ? {
          ...req.headers,
          'x-rockfox-provider-account': requestedAccount,
          ...(providerKind(provider) === 'github' || provider === 'github'
            ? { 'x-rockfox-github-account': requestedAccount }
            : {}),
        }
        : req.headers;
      const beta = query.get('beta');
      if (query.getAll('beta').length > 1 || (beta !== null && beta !== 'true')) {
        throw new ProxyError('INVALID_BETA_QUERY', 400);
      }
      const modelLookup = modelLookupPath(path, credential);
      const messagesOnly = Boolean(claudeRoute) || isClaudeCredential(credential);
      const isCatalog = path === '/v1/models';
      if ([...query.keys()].some(name => name !== 'beta'
        && (!isCatalog || !['limit', 'after_id', 'before_id', 'category', 'include_others'].includes(name)))) {
        throw new ProxyError('ROUTE_NOT_FOUND', 404);
      }
      if (beta && !isCatalog && !modelLookup && !path.startsWith('/v1/messages')) {
        throw new ProxyError('INVALID_BETA_QUERY', 400);
      }
      if (req.method === 'POST' && ['/internal/antigravity/prepare', '/internal/antigravity/rotate'].includes(req.url)) {
        if (req.headers.origin !== undefined || !req.headers['content-type']?.startsWith('application/json')) {
          throw new ProxyError('ANTIGRAVITY_UNAUTHORIZED', 403);
        }
        action = 'antigravity-control';
        const input = await requestObject(req, 16 * 1024, controller.signal);
        reply(res, 200, await antigravity.control(req.url.split('/').at(-1), input));
      } else if (path === '/health' && req.method === 'GET') {
        action = 'health';
        reply(res, 200, { status: 'ok', providers: knownProviders.filter(providerSupported) });
      } else if ((isCatalog || modelLookup) && req.method === 'GET') {
        action = modelLookup ? 'model' : 'models';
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
        if (provider === 'github') {
          provider = await canonicalOwner(provider, requestedAccount, controller.signal);
        }
        if (provider) assertProviderSupported(provider);
        const owners = provider ? [provider] : knownProviders.filter(providerSupported);
        const discoveryErrors = [];
        const versionParts = [];
        let scopedCatalogMeta = null;
        const ownerLists = await Promise.all(owners.map(async owner => {
          if (!provider && (typeof providers.providerAccountList === 'function'
            || (owner === 'github' && typeof providers.githubAccountList === 'function'))) {
            let accountState;
            try {
              accountState = typeof providers.providerAccountList === 'function'
                ? await providers.providerAccountList(owner, controller.signal)
                : await providers.githubAccountList(controller.signal);
            } catch (error) {
              if (owner === 'm365' && error instanceof ProxyError && error.code === 'M365_LOGIN_REQUIRED') {
                // No binding is normal on Windows. A previously seen account is still checked below.
                accountState = { accounts: [] };
              } else if (catalogPartialError(error)) {
                discoveryErrors.push({
                  provider: owner,
                  providerAccount: null,
                  code: error.code,
                  status: error.status,
                });
                return [];
              } else throw error;
            }
            const expected = knownAccounts.get(owner) || new Map();
            knownAccounts.set(owner, expected);
            for (const item of Object.values(providers.catalogSnapshot?.() || {})) {
              if (item.provider === owner && item.account) expected.set(item.account.toLowerCase(), item.account);
            }
            const current = new Set();
            for (const account of accountState.accounts) {
              const name = account.login || account.id;
              current.add(name.toLowerCase());
              expected.set(name.toLowerCase(), name);
              if (account.state !== undefined && account.state !== 'success') {
                discoveryErrors.push({ provider: owner, providerAccount: name, code: 'ACCOUNT_UNAVAILABLE', status: 503 });
              }
            }
            for (const [key, name] of expected) {
              if (current.has(key)) continue;
              if (providers.wasAccountRemoved?.(owner, name)) expected.delete(key);
              else discoveryErrors.push({ provider: owner, providerAccount: name, code: 'ACCOUNT_DISCOVERY_INCOMPLETE', status: 503 });
            }
            // A missing optional CLI is not a lost account. Keep the installation hint in the account list.
            const unusedGithub = accountState.hostError === 'GITHUB_CLI_NOT_FOUND'
              && accountState.unconfigured && !expected.size;
            const discoveryError = (!unusedGithub && accountState.hostError) || accountState.error;
            if (discoveryError || accountState.unassignedAccounts?.length) {
              discoveryErrors.push({ provider: owner, providerAccount: null,
                code: discoveryError || 'ACCOUNT_CLASSIFICATION_REQUIRED', status: 503 });
            }
            const usableAccounts = accountState.accounts.filter(account =>
              account.state === undefined || account.state === 'success');
            versionParts.push(`${owner}:${accountState.defaultAccount || ''}:${usableAccounts.map(a => a.login || a.id).sort().join(',')}`);
            if (!usableAccounts.length) return [];
            const accountGroups = await Promise.all(usableAccounts.map(async account => {
              const metadata = {};
              const accountName = account.login || account.id;
              let models;
              try {
                models = await providers.models(
                  owner, controller.signal, accountName, metadata,
                );
              } catch (error) {
                if (!provider && catalogPartialError(error)) {
                  discoveryErrors.push({
                    provider: owner,
                    providerAccount: accountName,
                    code: error.code,
                    status: error.status,
                  });
                  return [];
                }
                throw error;
              }
              if (metadata.catalogStale) {
                discoveryErrors.push({
                  provider: owner,
                  providerAccount: accountName,
                  code: metadata.catalogError || 'CATALOG_STALE',
                  status: metadata.catalogErrorStatus || 503,
                  stale: true,
                  lastSuccessAt: metadata.lastSuccessAt || null,
                  lastAttemptAt: metadata.lastAttemptAt || null,
                });
              }
              const group = `${owner}/${accountName}`;
              const groupLabel = `${accountState.shortName
                || accountState.name
                || knownDefinitions.get(owner)?.shortName
                || owner} · ${account.label || accountName}`;
              const grouped = models.map(model => ({
                ...model,
                id: `${group}/${model.id}`,
                catalogModelId: model.id,
                provider: owner,
                providerAccount: accountName,
                ...(providerKind(owner) === 'github' ? { githubAccount: accountName } : {}),
                group,
                groupLabel,
                isDefaultAlias: false,
              }));
              const aliases = [];
              if (!messagesOnly && accountName === accountState.defaultAccount) {
                aliases.push(...grouped.map(model => ({
                  ...model, id: `${owner}/${model.catalogModelId}`, isDefaultAlias: true,
                })));
              }
              return [...grouped, ...aliases];
            }));
            return accountGroups.flat();
          }
          const metadata = {};
          let models;
          try {
            models = await providers.models(
              owner,
              controller.signal,
              requestedAccount,
              metadata,
            );
          } catch (error) {
            if (!provider && catalogPartialError(error)) {
              discoveryErrors.push({
                provider: owner,
                providerAccount: metadata.providerAccount || requestedAccount || null,
                code: error.code,
                status: error.status,
              });
              return [];
            }
            throw error;
          }
          versionParts.push(`${owner}:${metadata.providerAccount || requestedAccount || ''}`);
          if (metadata.catalogStale) {
            if (!provider) {
              discoveryErrors.push({
                provider: owner,
                providerAccount: metadata.providerAccount || requestedAccount || null,
                code: metadata.catalogError || 'CATALOG_STALE',
                status: metadata.catalogErrorStatus || 503,
                stale: true,
                lastSuccessAt: metadata.lastSuccessAt || null,
                lastAttemptAt: metadata.lastAttemptAt || null,
              });
            } else {
              scopedCatalogMeta = {
                stale: true,
                source: metadata.catalogSource || 'stale-cache',
                last_success_at: metadata.lastSuccessAt || null,
                last_attempt_at: metadata.lastAttemptAt || null,
                refresh_error: {
                  code: metadata.catalogError || 'CATALOG_STALE',
                  status: metadata.catalogErrorStatus || 503,
                },
              };
            }
          } else if (provider) {
            scopedCatalogMeta = {
              stale: false,
              source: metadata.catalogSource || 'live',
              last_success_at: metadata.lastSuccessAt || null,
              last_attempt_at: metadata.lastAttemptAt || null,
            };
          }
          if (metadata.providerAccount) {
            providerAccount = metadata.providerAccount;
            if (providerKind(owner) === 'github') githubAccount = metadata.providerAccount;
          } else if (metadata.githubAccount) {
            githubAccount = metadata.githubAccount;
          }
          return models.map(model => provider ? model : {
            ...model,
            id: `${owner}/${model.id}`,
            catalogModelId: model.id,
            provider: owner,
            group: owner,
            groupLabel: knownDefinitions.get(owner)?.name || owner,
            isDefaultAlias: true,
          });
        }));
        let all = ownerLists.flat().map(model => ({
          ...model,
          category: model.category || classifyModelCategory(model),
        }));
        if (mapping) {
          if (mapping.mode === 'catalog') {
            const scope = provider || 'unified';
            all = all
              .filter(item => (provider || !item.isDefaultAlias) && supportsClaudeDesktop(item, scope))
              .map(item => (supportsClaudeMapping(item, scope)
                ? {
                  id: claudeAliasName(item.id), type: 'model', object: 'model',
                  owned_by: item.owned_by || provider, category: 'chat',
                  display_name: scope === 'unified'
                    ? `${item.display_name || item.catalogModelId || item.id} (${item.provider}/${item.providerAccount})`
                    : (item.display_name || item.id),
                  created_at: item.created_at, supported_endpoints: ['/v1/messages'],
                }
                : item));
          } else {
            const target = mappedClaudeModel(all, mapping, providerAccount, scopedCatalogMeta?.stale);
            all = claudeSlots(mapping.raw).map(({ name, labelOverride }) => ({
              id: name, type: 'model', object: 'model', owned_by: provider, category: 'chat',
              display_name: labelOverride, created_at: target.created_at, supported_endpoints: ['/v1/messages'],
            }));
          }
        } else if (messagesOnly) all = all.filter(supportsClaudeMessages);
        if (isCatalog) {
          const allowOthers = includeOthers === 'true' || category === 'others';
          if (!allowOthers) {
            all = all.filter(model => model.category !== 'others'
              || (!Array.isArray(model.supported_endpoints) && !model.capabilities));
          }
          if (category) {
            all = all.filter(model => model.category === category);
          }
        }
        if (modelLookup) {
          const lookup = isClaudeCredential(credential) ? decodeSegment(modelLookup[1], 'INVALID_MODEL') : modelLookup[1];
          if (!provider && (!isClaudeCredential(credential) || lookup.split('/').length !== 3)) {
            throw new ProxyError('SCOPED_MODEL_LOOKUP_REQUIRED', 400);
          }
          const model = all.find(item => item.id === lookup);
          if (!model) throw new ProxyError('MODEL_NOT_FOUND', 404);
          modelCount = 1;
          reply(res, 200, model);
          outcome = 'success';
          phase = 'complete';
          return;
        }
        const snapshotVersion = createHash('sha256')
          .update(JSON.stringify([versionParts.sort(), all]))
          .digest('hex')
          .slice(0, 16);
        const cursor = query.get('after_id') ?? query.get('before_id');
        if (cursor !== null) {
          const index = all.findIndex(model => model.id === cursor);
          if (index < 0) throw new ProxyError('INVALID_MODEL_CURSOR', 400);
          all = query.has('after_id') ? all.slice(index + 1) : all.slice(0, index);
        }
        modelCount = all.length;
        const data = all.slice(0, limit);
        const hasStale = Boolean(scopedCatalogMeta?.stale || discoveryErrors.some(item => item.stale));
        reply(res, 200, {
          object: 'list',
          data,
          has_more: all.length > limit,
          first_id: data[0]?.id ?? null,
          last_id: data.at(-1)?.id ?? null,
          snapshot_version: snapshotVersion,
          stale: hasStale,
          ...(scopedCatalogMeta ? {
            source: scopedCatalogMeta.source,
            last_success_at: scopedCatalogMeta.last_success_at,
            last_attempt_at: scopedCatalogMeta.last_attempt_at,
            ...(scopedCatalogMeta.refresh_error ? { refresh_error: scopedCatalogMeta.refresh_error } : {}),
          } : {
            source: hasStale ? 'stale-cache' : 'cache',
          }),
          ...(discoveryErrors.length ? {
            partial: true,
            errors: discoveryErrors,
          } : { partial: false }),
        });
      } else if (ROUTES[path] && req.method === 'POST') {
        action = path.includes('count_tokens') ? 'tokens'
          : path.includes('messages') ? 'messages'
            : path.includes('embeddings') ? 'embeddings'
              : path.includes('/images/') ? 'images'
                : path.includes('/decisions') || path.includes('/systemone') ? 'decisions'
                  : path.includes('chat') ? 'chat' : 'responses';
        phase = 'body';
        if (!req.headers['content-type']?.startsWith('application/json')) {
          throw new ProxyError('JSON_CONTENT_TYPE_REQUIRED', 415);
        }
        let body = await requestJson(req, maximum, controller.signal);
        const clientModel = body.model;
        if (mapping) {
          if (mapping.mode === 'catalog') {
            if (path !== '/v1/messages' && path !== '/v1/messages/count_tokens') {
              throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
            }
            const decoded = decodeClaudeAlias(clientModel);
            if (decoded) {
              clientSlot = clientModel;
              body.model = decoded;
            }
          } else {
            const allowedPath = mapping.targetProvider === 'agnes'
              ? path === '/v1/messages'
              : path === '/v1/messages' || path === '/v1/messages/count_tokens';
            if (!allowedPath) throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
            if (!claudeSlots(mapping.raw).some(slot => slot.name === clientModel)) throw new ProxyError('MODEL_NOT_FOUND', 404);
            clientSlot = clientModel;
            body.model = mapping.raw;
          }
        }
        if (!provider) {
          const prefixes = [...new Set([...knownProviders, 'github', 'm365'])]
            .sort((left, right) => right.length - left.length);
          const prefix = prefixes.find(candidate => body.model.startsWith(`${candidate}/`));
          const qualified = prefix
            ? [body.model, prefix, body.model.slice(prefix.length + 1)]
            : null;
          if (!qualified) throw new ProxyError('PROVIDER_QUALIFIED_MODEL_REQUIRED', 400);
          provider = qualified[1];
          body.model = qualified[2];
          const slash = body.model.indexOf('/');
          let qualifiedAccount = null;
          if (slash > 0) {
            const candidateAccount = body.model.slice(0, slash);
            let accountState = null;
            if (typeof providers.providerAccountList === 'function' && isProviderId(provider)) {
              accountState = await providers.providerAccountList(provider, controller.signal);
            } else if (provider === 'github' && typeof providers.githubAccountList === 'function') {
              accountState = await providers.githubAccountList(controller.signal);
            }
            if (accountState) {
              const match = accountState.accounts.find(account =>
                (account.login || account.id)?.toLowerCase() === candidateAccount.toLowerCase());
              if (match) qualifiedAccount = candidateAccount;
            } else if (provider === 'github') {
              qualifiedAccount = validateGithubAccount(candidateAccount);
            }
            if (!qualifiedAccount && provider === 'github'
              && typeof providers.providerForGithubAccount === 'function') {
              try {
                provider = await providers.providerForGithubAccount(
                  candidateAccount,
                  controller.signal,
                );
                qualifiedAccount = candidateAccount;
              } catch (error) {
                if (!(error instanceof ProxyError) || error.code !== 'GITHUB_ACCOUNT_NOT_FOUND') throw error;
              }
            }
            if (!qualifiedAccount) {
              throw new ProxyError(
                providerKind(provider) === 'github'
                  ? 'GITHUB_ACCOUNT_NOT_FOUND'
                  : 'PROVIDER_ACCOUNT_NOT_FOUND',
                404,
              );
            }
          }
          if (qualifiedAccount) {
            if (!body.model.slice(slash + 1)) throw new ProxyError('MODEL_REQUIRED', 400);
            if (requestedAccount && requestedAccount.toLowerCase() !== qualifiedAccount.toLowerCase()) {
              throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
            }
            requestedAccount = qualifiedAccount;
            body.model = body.model.slice(slash + 1);
          }
          provider = await canonicalOwner(provider, requestedAccount, controller.signal);
          if (provider === 'github' && requestedAccount
            && typeof providers.providerForGithubAccount === 'function') {
            provider = await providers.providerForGithubAccount(requestedAccount, controller.signal);
          }
          if (requestedAccount) {
            providerAccount = requestedAccount;
            if (providerKind(provider) === 'github') githubAccount = requestedAccount;
          }
        } else {
          const scopedPrefixes = [...new Set([...knownProviders, 'github', 'm365'])];
          if (scopedPrefixes.some(candidate => body.model.startsWith(`${candidate}/`))) {
            throw new ProxyError('SCOPED_ROUTE_REQUIRES_RAW_MODEL', 400);
          }
        }
        model = body.model;
        stream = body.stream === true;
        assertProviderSupported(provider);
        if (requestedAccount) {
          providerAccount = requestedAccount;
          if (providerKind(provider) === 'github') githubAccount = requestedAccount;
        }
        let vision;
        let mappedDispatch = Boolean(mapping);
        if (messagesOnly) {
          if (!path.startsWith('/v1/messages')) throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
          phase = 'catalog';
          const meta = {};
          const models = await providers.models(provider, controller.signal, requestedAccount, meta);
          if (meta.catalogStale) throw new ProxyError('INCOMPLETE_MODEL_CATALOG', 503);
          if (mapping?.mode === 'single') {
            vision = mappedClaudeModel(models, mapping, meta.providerAccount)?.capabilities?.supports?.vision;
          } else if (mapping?.mode === 'catalog') {
            const target = models.find(item => item.id === model);
            if (!target) throw new ProxyError('MODEL_NOT_FOUND', 404);
            if (!supportsClaudeDesktop(target, provider)) throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
            if (provider === 'agnes' && path !== '/v1/messages') throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
            vision = target.capabilities?.supports?.vision;
            mappedDispatch = supportsClaudeMapping(target, provider);
          } else if (!models.some(item => item.id === model && supportsClaudeMessages(item))) {
            throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
          }
          requestedAccount ??= meta.providerAccount;
          providerAccount ??= requestedAccount;
        }
        const forwarded = await forwardInference({
          res, id, path, action, beta, body, provider, requestedAccount, forwardedHeaders, stream,
          credential, claudeRoute, mappedDispatch, vision, clientModel, controller,
          onPhase: next => { phase = next; },
          onMeta: meta => {
            if (meta.output !== undefined) output = meta.output;
            if (meta.adaptation !== undefined) adaptation = meta.adaptation;
            if (meta.providerAccount) providerAccount = meta.providerAccount;
            if (meta.githubAccount) githubAccount = meta.githubAccount;
            if (meta.status !== undefined) status = meta.status;
            if (meta.bytes !== undefined) bytes = meta.bytes;
            if (meta.rejection !== undefined) rejection = meta.rejection;
          },
        });
        status = forwarded.status;
        bytes = forwarded.bytes;
        usage = forwarded.usage;
        firstTokenAt = forwarded.firstTokenAt;
        if (forwarded.incomplete) {
          code = 'UPSTREAM_INCOMPLETE';
          outcome = 'partial';
          return;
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
      const failed = res.headersSent && !controller.signal.aborted && output?.failed(code);
      controller.abort();
      if (failed && !res.destroyed && !res.writableEnded) res.end(failed);
      else if (res.headersSent) res.destroy();
      else failure(res, status, code, id, rejection, detail);
    } finally {
      clearTimeout(deadline);
      res.removeListener('close', disconnect);
      controllers.delete(controller);
      if (admitted) active--;
      await recordAudit({ id, timestamp: new Date().toISOString(), requestSource, action, provider, outcome, phase, code,
        status: status ?? res.statusCode,
        ...(clientId && ['responses', 'messages', 'chat'].includes(action) ? { clientId } : {}),
        durationMs: Date.now() - started, bytes, ...rejection, ...adaptation,
        ...(output?.diagnostics),
        ...(clientSlot && { clientSlot }),
        ...(model ? { model, wire: action, stream } : {}),
        ...(providerAccount ? { providerAccount } : {}),
        ...(githubAccount ? { githubAccount } : {}),
        ...(usage ? { usage } : {}),
        ...(Number.isFinite(firstTokenAt)
          ? { firstTokenMs: Math.max(0, firstTokenAt - started) }
          : {}),
        ...(Number.isFinite(modelCount) ? { modelCount } : {}) });
    }
  };
  const probeId = validating ? randomUUID() : null;
  const server = createServer((req, res) => {
    if (validating && (req.method !== 'GET' || req.headers['x-rockfox-probe'] !== probeId
      || (isAdminRequest(req.url) && req.url !== '/admin'))) {
      failure(res, 503, 'SERVER_NOT_READY', randomUUID());
      return;
    }
    delete req.headers['x-rockfox-probe'];
    const operation = isAdminRequest(req.url)
      ? admin.handle(req, res, { authority, active, closing, url: `http://${authority}` })
      : handle(req, res);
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
  const url = `http://${authority}`;
  antigravity = createAntigravityEndpoint({
    directory, url, key, ready: () => !validating,
    async relayChat(endpoint, options, client) {
      // Only a validated local HTTPS grant can label an inference. Never trust a public client name.
      const relay = randomUUID();
      relays.set(relay, `antigravity-${client}`);
      try {
        return await fetch(endpoint, { ...options, headers: { ...options.headers, 'X-Rockfox-Relay': relay } });
      } finally {
        relays.delete(relay);
      }
    },
  });
  let restoreFailure;
  try {
    await antigravity.restore();
  } catch (error) {
    // A broken optional listener must not take the other clients offline.
    restoreFailure = error instanceof ProxyError ? error.code : 'ANTIGRAVITY_RESTORE_FAILED';
    process.stderr.write(`${restoreFailure}\n`);
  }
  await remoteAccess.init();
  remoteListener = createRemoteListener({
    remoteAccess,
    remoteLimits,
    providers,
    assertProviderSupported,
    forwardInference,
    recordAudit,
    isClosing: () => closing,
    isReady: () => !validating,
    maximum,
    timeoutMs,
    maximumConcurrent,
  });
  if (!validating) {
    await remoteListener.sync();
  }
  return {
    url,
    remoteStatus: () => remoteListener.status(),
    validateClients: () => admin.validateClients(url),
    fetchProbe(input, options = {}) {
      if (!validating || new URL(input).origin !== url) throw new ProxyError('RUNTIME_NOT_PENDING', 409);
      return fetch(input, { ...options, redirect: 'error', headers: { ...options.headers, 'X-Rockfox-Probe': probeId } });
    },
    finishValidation(startRefresh) {
      if (restoreFailure || closing) throw new ProxyError(restoreFailure || 'GATEWAY_ADMISSION_STOPPED', 503);
      startRefresh();
      validating = false;
      void remoteListener.sync();
    },
    activity() {
      return { active, remoteActive: remoteListener.status().active, pending: pending.size, closing, ...admin.activity() };
    },
    beginStop() {
      const { installing, authorizing, changingClients } = admin.activity();
      if (active || remoteListener.status().active || pending.size || installing || authorizing || changingClients) {
        throw new ProxyError('SERVER_BUSY', 409);
      }
      closing = true;
    },
    async invoke(id, input = {}) {
      if (closing) throw new ProxyError('GATEWAY_ADMISSION_STOPPED', 503);
      const operation = admin.invoke(id, input, { authority, active, closing, url });
      pending.add(operation);
      try { return await operation; } finally { pending.delete(operation); }
    },
    beforeCodexSync: () => admin.beforeCodexSync(url),
    withSyncLock: admin.withSyncLock,
    async close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        for (const controller of controllers) controller.abort(new ProxyError('GATEWAY_SHUTDOWN', 503));
        const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await closed;
        await Promise.allSettled([...pending]);
        await Promise.all([admin.close(), antigravity.close(), remoteListener.close()]);
      })();
      return closePromise;
    },
  };
}
