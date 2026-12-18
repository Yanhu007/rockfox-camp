import { randomUUID } from 'node:crypto';
import {
  assertM365Supported,
  isM365Supported,
  loginMicrosoft,
  microsoftTokenProvider,
} from './auth.mjs';
import {
  createProviderAccountManager,
  validateGithubAccount,
} from './githubAccounts.mjs';
import {
  GITHUB_PROVIDER_IDS,
  isProviderId,
  PROVIDER_DEFINITIONS,
  providerDefinition,
  publicProviderDefinition,
  validateProviderAccount,
} from './providerRegistry.mjs';
import {
  publicM365Accounts,
  readAccount,
  readM365Accounts,
  readModelCatalogCache,
  setM365DefaultAccount,
  writeModelCatalogCache,
  ProxyError,
} from './state.mjs';

const LEGACY_ORIGINS = {
  github: 'https://api.githubcopilot.com',
  m365: 'https://loki.delve.office.com/api/v1/llmapi',
};

function legacyGithubDefinition() {
  return {
    id: 'github',
    kind: 'github',
    host: 'github.com',
    name: 'GitHub Copilot',
    shortName: 'GitHub Copilot',
    copilotApiOrigin: LEGACY_ORIGINS.github,
  };
}

function definition(provider) {
  return provider === 'github'
    ? legacyGithubDefinition()
    : providerDefinition(provider);
}

export function createProviders(directory, options = {}) {
  const platform = options.platform || process.platform;
  const lifetime = new AbortController();
  const legacyGithub = options.githubAccounts || null;
  const githubAccounts = legacyGithub || createProviderAccountManager(directory, {
    run: options.run,
    spawn: options.spawn,
    tokenProvider: options.githubTokenProvider,
    classify: options.classifyGithubAccount,
    fetch: options.classificationFetch,
  });
  const m365Token = microsoftTokenProvider(
    directory,
    options.m365Run,
    lifetime.signal,
    platform,
  );
  const injectedTokens = options.tokens || null;
  const request = options.fetch || globalThis.fetch;
  const cacheEnabled = options.catalogCache ?? (!injectedTokens && !legacyGithub);
  const catalogTtlMs = options.catalogTtlMs ?? 10 * 60_000;
  const catalogRefreshMs = options.catalogRefreshMs ?? 10 * 60_000;
  const catalogEntries = new Map();
  const inFlightCatalogs = new Map();
  let catalogLoaded = false;
  let catalogLoadPromise = null;
  let catalogWrite = Promise.resolve();
  let catalogTimer = null;
  let catalogChangeListener = options.onCatalogChange || null;
  let m365LoginFlow;

  const catalogDigest = models => JSON.stringify(
    (Array.isArray(models) ? models : []).map(model => [
      model.id,
      model.display_name || model.name || model.id,
      model.supported_endpoints || [],
      model.capabilities?.limits?.max_context_window_tokens ?? null,
      model.capabilities?.supports?.reasoning_effort || [],
    ]),
  );

  const notifyCatalogChange = changedKeys => {
    if (!catalogChangeListener || !changedKeys.size) return;
    void Promise.resolve(catalogChangeListener({ changedKeys: new Set(changedKeys) })).catch(() => {});
  };

  const catalogKey = (providerId, accountName) =>
    `${providerId}:${String(accountName || 'default').toLowerCase()}`;

  const ensureCatalogLoaded = async () => {
    if (!cacheEnabled || catalogLoaded) return;
    if (!catalogLoadPromise) {
      catalogLoadPromise = readModelCatalogCache(directory).then(saved => {
        for (const [key, entry] of Object.entries(saved.entries || {})) {
          if (entry && typeof entry === 'object' && typeof entry.checkedAt === 'string'
            && Array.isArray(entry.models) && !catalogEntries.has(key)) {
            catalogEntries.set(key, entry);
          }
        }
        catalogLoaded = true;
      }).catch(() => { catalogLoaded = true; }).finally(() => { catalogLoadPromise = null; });
    }
    await catalogLoadPromise;
  };

  const persistCatalog = () => {
    if (!cacheEnabled || !directory) return Promise.resolve();
    const entries = Object.fromEntries(catalogEntries.entries());
    const op = catalogWrite.then(() =>
      writeModelCatalogCache(directory, { version: 1, entries }));
    catalogWrite = op.catch(() => {});
    return op.catch(() => {});
  };

  const catalogFresh = entry => entry
    && Number.isFinite(Date.parse(entry.checkedAt))
    && (Date.now() - Date.parse(entry.checkedAt)) < catalogTtlMs;

  const throwCachedCatalogError = entry => {
    throw new ProxyError(
      entry.error || 'CATALOG_UNAVAILABLE',
      Number.isInteger(entry.status) ? entry.status : 502,
      entry.detail,
    );
  };

  const canonicalProvider = async (provider, account, signal) => {
    if (provider !== 'github') return provider;
    if (legacyGithub || injectedTokens) return 'github';
    return githubAccounts.legacyProvider(account, signal);
  };

  const providerIds = () => legacyGithub || injectedTokens
    ? ['github', 'm365']
    : [...PROVIDER_DEFINITIONS.map(provider => provider.id)];

  const accountState = async (provider, signal, force = false) => {
    if (provider === 'm365') {
      assertM365Supported(platform);
      const current = await readM365Accounts(directory);
      return {
        providerId: 'm365',
        ...publicProviderDefinition('m365'),
        host: null,
        activeAccount: null,
        defaultAccount: current.defaultAccount,
        accounts: publicM365Accounts(current),
        unassignedAccounts: [],
      };
    }
    if (provider === 'github' && (legacyGithub || injectedTokens)) {
      if (injectedTokens) {
        return {
          host: 'github.com',
          providerId: 'github',
          activeAccount: null,
          defaultAccount: null,
          accounts: [],
          unassignedAccounts: [],
        };
      }
      return legacyGithub.accounts(signal, force);
    }
    if (!GITHUB_PROVIDER_IDS.includes(provider)) throw new ProxyError('INVALID_PROVIDER', 400);
    return githubAccounts.accounts(provider, signal, force);
  };

  const allAccountStates = async (signal, force = false) => {
    const values = [];
    for (const provider of providerIds()) {
      if (provider === 'm365' && !isM365Supported(platform)) {
        values.push({
          providerId: provider,
          ...publicProviderDefinition(provider),
          activeAccount: null,
          defaultAccount: null,
          accounts: [],
          unassignedAccounts: [],
          supported: false,
          error: 'M365_PROVIDER_DISABLED',
        });
        continue;
      }
      try {
        values.push({ ...await accountState(provider, signal, force), supported: true, error: null });
      } catch (error) {
        if (error instanceof ProxyError
          && ['GITHUB_LOGIN_REQUIRED', 'M365_LOGIN_REQUIRED'].includes(error.code)) {
          values.push({
            providerId: provider,
            ...publicProviderDefinition(provider === 'github' ? 'github-personal' : provider),
            activeAccount: null,
            defaultAccount: null,
            accounts: [],
            unassignedAccounts: [],
            supported: true,
            error: error.code,
          });
        } else {
          throw error;
        }
      }
    }
    return values;
  };

  const resolveAccount = async (provider, requested, signal) => {
    const actual = await canonicalProvider(provider, requested, signal);
    let account;
    if (actual === 'github' && legacyGithub) {
      account = await legacyGithub.resolve(requested, signal);
    } else if (actual === 'github' && injectedTokens) {
      account = requested ? validateGithubAccount(requested) : null;
    } else if (GITHUB_PROVIDER_IDS.includes(actual)) {
      account = await githubAccounts.resolve(actual, requested, signal);
    } else if (actual === 'm365') {
      if (injectedTokens) {
        account = requested || null;
      } else {
        const selected = await readAccount(directory, requested);
        account = selected.id;
      }
    } else {
      throw new ProxyError('INVALID_PROVIDER', 400);
    }
    return { provider: actual, account };
  };

  const tokenFor = async (provider, signal, account) => {
    if (injectedTokens) {
      const owner = provider === 'm365' ? 'm365' : 'github';
      const token = await injectedTokens[provider]?.(signal, account, provider)
        ?? await injectedTokens[owner]?.(signal, account, provider);
      if (typeof token !== 'string' || !token) throw new ProxyError('INVALID_PROVIDER_TOKEN', 503);
      return token;
    }
    if (provider === 'github' && legacyGithub) {
      return legacyGithub.token(signal, account);
    }
    if (GITHUB_PROVIDER_IDS.includes(provider)) {
      return githubAccounts.token(provider, signal, account);
    }
    if (provider === 'm365') return m365Token(signal, account);
    throw new ProxyError('INVALID_PROVIDER', 400);
  };

  const publicM365Flow = () => m365LoginFlow ? {
    id: m365LoginFlow.id,
    providerId: 'm365',
    host: null,
    status: m365LoginFlow.status,
    code: null,
    verificationUrl: null,
    startedAt: m365LoginFlow.startedAt,
    completedAt: m365LoginFlow.completedAt || null,
    addedAccounts: m365LoginFlow.addedAccounts || [],
    error: m365LoginFlow.error || null,
  } : null;

  const startM365Login = () => {
    assertM365Supported(platform);
    if (m365LoginFlow && ['starting', 'waiting'].includes(m365LoginFlow.status)) {
      return publicM365Flow();
    }
    const controller = new AbortController();
    const flow = m365LoginFlow = {
      id: randomUUID(),
      status: 'waiting',
      startedAt: new Date().toISOString(),
      completedAt: null,
      addedAccounts: [],
      error: null,
      controller,
    };
    const runLogin = options.loginMicrosoft || loginMicrosoft;
    Promise.resolve(runLogin(directory, controller.signal, options.m365Run, platform))
      .then(account => {
        if (m365LoginFlow !== flow || flow.status === 'cancelled') return;
        flow.addedAccounts = [account.id];
        flow.status = 'complete';
        flow.completedAt = new Date().toISOString();
      }, error => {
        if (m365LoginFlow !== flow || flow.status === 'cancelled') return;
        flow.status = 'failed';
        flow.error = error instanceof ProxyError ? error.code : 'M365_AUTH_FAILED';
        flow.completedAt = new Date().toISOString();
      });
    return publicM365Flow();
  };

  const cancelM365Login = () => {
    if (!m365LoginFlow || !['starting', 'waiting'].includes(m365LoginFlow.status)) {
      return publicM365Flow();
    }
    m365LoginFlow.status = 'cancelled';
    m365LoginFlow.completedAt = new Date().toISOString();
    m365LoginFlow.controller.abort(new ProxyError('M365_CANCELLED', 499));
    return publicM365Flow();
  };

  return {
    providerIds,
    providerDefinitions() {
      return providerIds().map(provider => provider === 'github'
        ? legacyGithubDefinition()
        : publicProviderDefinition(provider));
    },
    isSupported(provider) {
      if (provider === 'github') return true;
      if (!isProviderId(provider)) return false;
      return provider !== 'm365' || isM365Supported(platform);
    },
    async providerAccountList(provider, signal, force = false) {
      return accountState(provider, signal, force);
    },
    async providerAccountLists(signal, force = false) {
      return allAccountStates(signal, force);
    },
    async resolveProviderAccount(provider, requested, signal) {
      return resolveAccount(provider, requested, signal);
    },
    async setProviderDefaultAccount(provider, account, signal) {
      if (provider === 'm365') {
        assertM365Supported(platform);
        if (injectedTokens) throw new ProxyError('M365_ACCOUNT_MANAGER_UNAVAILABLE', 503);
        return setM365DefaultAccount(directory, validateProviderAccount(provider, account));
      }
      const actual = await canonicalProvider(provider, account, signal);
      if (actual === 'github' && legacyGithub) {
        return legacyGithub.setDefault(account, signal);
      }
      if (injectedTokens) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      return githubAccounts.setDefault(actual, account, signal);
    },
    async assignProviderAccount(provider, account, signal) {
      if (injectedTokens || legacyGithub) {
        throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      }
      return githubAccounts.assign(provider, account, signal);
    },
    async providerForGithubAccount(account, signal) {
      if (legacyGithub || injectedTokens) return 'github';
      return githubAccounts.locate(account, signal);
    },
    async legacyGithubProvider(account, signal) {
      if (legacyGithub || injectedTokens) return 'github';
      return githubAccounts.legacyProvider(account, signal);
    },
    async githubAccount(requested, signal) {
      if (injectedTokens) return requested ? validateGithubAccount(requested) : null;
      return (await resolveAccount('github', requested, signal)).account;
    },
    async githubAccountList(signal, force = false) {
      return accountState(
        legacyGithub || injectedTokens ? 'github' : await githubAccounts.legacyProvider(),
        signal,
        force,
      );
    },
    async setGithubDefaultAccount(account, signal) {
      if (injectedTokens) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      const provider = legacyGithub
        ? 'github'
        : await githubAccounts.legacyProvider(account, signal);
      return this.setProviderDefaultAccount(provider, account, signal);
    },
    async githubToken(signal, account, provider = 'github') {
      const resolved = await resolveAccount(provider, account, signal);
      return tokenFor(resolved.provider, signal, resolved.account);
    },
    async startProviderLogin(provider, signal) {
      if (provider === 'm365') return startM365Login();
      if (injectedTokens || legacyGithub) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      return githubAccounts.startLogin(provider, signal);
    },
    providerLoginStatus(provider) {
      if (provider === 'm365') return publicM365Flow();
      return githubAccounts.loginStatus(provider);
    },
    cancelProviderLogin(provider) {
      if (provider === 'm365') return cancelM365Login();
      return githubAccounts.cancelLogin(provider);
    },
    async startGithubLogin(signal) {
      const provider = legacyGithub || injectedTokens
        ? 'github'
        : await githubAccounts.legacyProvider(undefined, signal);
      return this.startProviderLogin(provider, signal);
    },
    githubLoginStatus() {
      return injectedTokens || legacyGithub ? null : this.providerLoginStatus('github-personal');
    },
    cancelGithubLogin() {
      if (injectedTokens || legacyGithub) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      return this.cancelProviderLogin('github-personal');
    },
    close() {
      if (catalogTimer) {
        clearInterval(catalogTimer);
        catalogTimer = null;
      }
      lifetime.abort();
      cancelM365Login();
      githubAccounts.close?.();
    },
    setCatalogChangeListener(listener) {
      catalogChangeListener = typeof listener === 'function' ? listener : null;
    },
    catalogSnapshot() {
      const snapshot = {};
      for (const [key, entry] of catalogEntries.entries()) {
        snapshot[key] = {
          provider: entry.provider,
          account: entry.account,
          checkedAt: entry.checkedAt,
          modelCount: entry.error ? null : entry.models.length,
          error: entry.error || null,
          status: entry.status ?? null,
        };
      }
      return snapshot;
    },
    async refreshCatalog(signal, target = {}) {
      await ensureCatalogLoaded();
      const refreshSignal = signal || lifetime.signal;
      if (target.provider && target.account) {
        try {
          await this.models(target.provider, refreshSignal, target.account, {}, { force: true });
        } catch (error) {
          if (refreshSignal?.aborted) throw refreshSignal.reason;
        }
        return this.catalogSnapshot();
      }
      const states = target.provider
        ? [await accountState(target.provider, refreshSignal, false).catch(() => null)].filter(Boolean)
        : (await allAccountStates(refreshSignal, false)).filter(item => item.supported);
      const jobs = [];
      for (const state of states) {
        const providerId = state.providerId || state.id;
        for (const account of state.accounts || []) {
          if (account.state && account.state !== 'success') continue;
          const accountName = account.login || account.id;
          if (!accountName) continue;
          jobs.push(this.models(providerId, refreshSignal, accountName, {}, { force: true })
            .catch(() => {}));
        }
      }
      await Promise.all(jobs);
      return this.catalogSnapshot();
    },
    startCatalogRefresh() {
      if (!cacheEnabled || catalogTimer) return;
      void ensureCatalogLoaded().then(() => {
        if (!lifetime.signal.aborted) return this.refreshCatalog(lifetime.signal);
      }).catch(() => {});
      catalogTimer = setInterval(() => {
        if (!lifetime.signal.aborted) void this.refreshCatalog(lifetime.signal).catch(() => {});
      }, catalogRefreshMs);
      catalogTimer.unref?.();
    },
    async send(provider, endpoint, body, signal, clientHeaders = {}, metadata = {}) {
      const accountHeader = typeof clientHeaders['x-rockfox-provider-account'] === 'string'
        ? clientHeaders['x-rockfox-provider-account']
        : typeof clientHeaders['x-rockfox-github-account'] === 'string'
          ? clientHeaders['x-rockfox-github-account']
          : undefined;
      if (Array.isArray(clientHeaders['x-rockfox-provider-account'])
        || Array.isArray(clientHeaders['x-rockfox-github-account'])) {
        throw new ProxyError('INVALID_PROVIDER_ACCOUNT', 400);
      }
      const candidate = await canonicalProvider(provider, accountHeader, signal);
      const providerInfo = definition(candidate);
      if (providerInfo.id === 'm365') assertM365Supported(platform);
      const resolved = await resolveAccount(candidate, accountHeader, signal);
      if (accountHeader && resolved.provider !== 'github'
        && !isProviderId(resolved.provider)) {
        throw new ProxyError('INVALID_PROVIDER', 400);
      }
      if (accountHeader) {
        if (resolved.provider === 'github') validateGithubAccount(accountHeader);
        else validateProviderAccount(resolved.provider, accountHeader);
      }
      const token = await tokenFor(resolved.provider, signal, resolved.account);
      signal.throwIfAborted();
      metadata.providerId = resolved.provider;
      metadata.providerAccount = resolved.account || null;
      if (providerInfo.kind === 'github' || resolved.provider === 'github') {
        metadata.githubAccount = resolved.account || null;
      }
      const id = randomUUID();
      const headers = {
        Authorization: `Bearer ${token}`, Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(providerInfo.kind === 'github' ? {
          'User-Agent': 'GitHubCopilotChat/0.26.7', 'Editor-Version': 'vscode/1.99.3',
          'Editor-Plugin-Version': 'copilot-chat/0.26.7',
          'Copilot-Integration-Id': 'copilot-developer-app', 'X-Request-Id': id,
        } : {
          'X-ClientType': 'GitHub', 'X-ClientVersion': '1.0.98',
          'X-Llm-Api-Version': '2026-09-28', 'X-ClientScenario': 'Code',
          'X-ClientFeature': 'LlmApiProxy', 'X-ConversationId': randomUUID(),
          'X-ClientCorrelationId': id, 'X-ClientCallId': id,
        }),
      };
      if (endpoint.startsWith('/v1/messages')) {
        headers['anthropic-version'] = clientHeaders['anthropic-version'] || '2023-06-01';
        if (clientHeaders['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
      }
      return request(`${providerInfo.copilotApiOrigin}${endpoint}`, {
        method: body ? 'POST' : 'GET', headers, redirect: 'error',
        body: body ? JSON.stringify(body) : undefined, signal,
      });
    },
    async models(provider, signal, account, metadata = {}, { force = false } = {}) {
      const candidate = await canonicalProvider(provider, account, signal);
      const providerInfo = definition(candidate);
      if (cacheEnabled) {
        await ensureCatalogLoaded();
        const resolved = await resolveAccount(candidate, account, signal);
        metadata.providerId = resolved.provider;
        metadata.providerAccount = resolved.account || null;
        if (providerInfo.kind === 'github' || resolved.provider === 'github') {
          metadata.githubAccount = resolved.account || null;
        }
        const key = catalogKey(resolved.provider, resolved.account);
        if (!force) {
          const cached = catalogEntries.get(key);
          if (catalogFresh(cached)) {
            if (cached.error) throwCachedCatalogError(cached);
            return cached.models;
          }
        }
        if (inFlightCatalogs.has(key)) return inFlightCatalogs.get(key);
        const fetchCatalog = (async () => {
          const headers = resolved.account
            ? {
              'x-rockfox-provider-account': resolved.account,
              ...(providerInfo.kind === 'github' ? { 'x-rockfox-github-account': resolved.account } : {}),
            }
            : {};
          try {
            const response = await this.send(
              resolved.provider, '/models', undefined, signal, headers, metadata,
            );
            if (!response.ok) {
              if (response.status === 403) {
                const text = await limitedText(response, 2 * 1024);
                if (/not authorized to use this Copilot feature/i.test(text)) {
                  throw new ProxyError(
                    'COPILOT_FEATURE_NOT_AUTHORIZED',
                    403,
                    'The selected account is authenticated, but organization policy disabled this Copilot feature.',
                  );
                }
              }
              await response.body?.cancel();
              throw new ProxyError(`CATALOG_HTTP_${response.status}`, response.status);
            }
            const catalog = await limitedJson(response, 8 * 1024 * 1024);
            if (!Array.isArray(catalog?.data)) throw new ProxyError('INVALID_MODEL_CATALOG');
            const models = catalog.data.filter(model => typeof model?.id === 'string').map(model => ({
              ...model, object: 'model', type: 'model',
              display_name: model.display_name || model.name || model.id,
              created_at: model.created_at || '1970-01-01T00:00:00Z',
              created: model.created || 0, owned_by: providerInfo.id,
            }));
            const previous = catalogEntries.get(key);
            const changed = !previous || previous.error !== null
              || catalogDigest(previous.models) !== catalogDigest(models);
            catalogEntries.set(key, {
              provider: resolved.provider,
              account: resolved.account || null,
              models,
              checkedAt: new Date().toISOString(),
              error: null,
              status: 200,
            });
            await persistCatalog();
            if (changed) notifyCatalogChange(new Set([key]));
            return models;
          } catch (error) {
            if (error instanceof ProxyError && [401, 403].includes(error.status)) {
              catalogEntries.set(key, {
                provider: resolved.provider,
                account: resolved.account || null,
                models: [],
                checkedAt: new Date().toISOString(),
                error: error.code,
                status: error.status,
                detail: error.detail,
              });
              await persistCatalog();
            }
            throw error;
          }
        })().finally(() => { inFlightCatalogs.delete(key); });
        inFlightCatalogs.set(key, fetchCatalog);
        return fetchCatalog;
      }
      const headers = account
        ? {
          'x-rockfox-provider-account': account,
          ...(providerInfo.kind === 'github' ? { 'x-rockfox-github-account': account } : {}),
        }
        : {};
      const response = await this.send(provider, '/models', undefined, signal, headers, metadata);
      if (!response.ok) {
        if (response.status === 403) {
          const text = await limitedText(response, 2 * 1024);
          if (/not authorized to use this Copilot feature/i.test(text)) {
            throw new ProxyError(
              'COPILOT_FEATURE_NOT_AUTHORIZED',
              403,
              'The selected account is authenticated, but organization policy disabled this Copilot feature.',
            );
          }
        }
        await response.body?.cancel();
        throw new ProxyError(`CATALOG_HTTP_${response.status}`, response.status);
      }
      const catalog = await limitedJson(response, 8 * 1024 * 1024);
      if (!Array.isArray(catalog?.data)) throw new ProxyError('INVALID_MODEL_CATALOG');
      return catalog.data.filter(model => typeof model?.id === 'string').map(model => ({
        ...model, object: 'model', type: 'model',
        display_name: model.display_name || model.name || model.id,
        created_at: model.created_at || '1970-01-01T00:00:00Z',
        created: model.created || 0, owned_by: providerInfo.id,
      }));
    },
  };
}

export async function limitedJson(response, maximum) {
  if (!response.body) throw new ProxyError('EMPTY_UPSTREAM_RESPONSE');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximum) {
        await reader.cancel();
        throw new ProxyError('UPSTREAM_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ProxyError('INVALID_UPSTREAM_JSON'); }
}

export async function limitedText(response, maximum) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximum) {
        await reader.cancel();
        throw new ProxyError('UPSTREAM_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}
