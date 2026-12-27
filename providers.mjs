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
  removeM365Account,
  setM365DefaultAccount,
  ProxyError,
} from './state.mjs';
import { createCatalogService } from './catalogService.mjs';
import { createZhipuAccounts, zhipuModels, zhipuUrl } from './zhipu.mjs';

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
  let validating = false;
  const legacyGithub = options.githubAccounts || null;
  const githubAccounts = legacyGithub || createProviderAccountManager(directory, {
    run: options.run,
    spawn: options.spawn,
    launchBrowser: options.launchBrowser,
    copyCode: options.copyCode,
    tokenProvider: options.githubTokenProvider,
    classify: options.classifyGithubAccount,
    fetch: options.classificationFetch,
    isValidating: () => validating,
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
  const catalogService = createCatalogService({
    directory,
    enabled: cacheEnabled,
    ttlMs: catalogTtlMs,
    refreshMs: catalogRefreshMs,
    lifetimeSignal: lifetime.signal,
    onCatalogChange: options.onCatalogChange || null,
  });
  let m365LoginFlow;
  const removedAccounts = new Set();
  const zhipu = createZhipuAccounts(directory);
  let lastLegacyGithubLoginProvider = 'github-personal';

  const canonicalProvider = async (provider, account, signal) => {
    if (provider !== 'github') return provider;
    if (legacyGithub || injectedTokens) return 'github';
    return githubAccounts.legacyProvider(account, signal);
  };

  const providerIds = () => legacyGithub || injectedTokens
    ? ['github', 'm365']
    : [...PROVIDER_DEFINITIONS.map(provider => provider.id)];

  const accountState = async (provider, signal, force = false) => {
    if (provider === 'zhipu') {
      const base = {
        providerId: provider, ...publicProviderDefinition(provider),
        activeAccount: null, unassignedAccounts: [],
      };
      try {
        return { ...base, ...await zhipu.list() };
      } catch (error) {
        if (!(error instanceof ProxyError) || error.code !== 'ZHIPU_KEY_READ_FAILED') throw error;
        return { ...base, defaultAccount: null, accounts: [], hostError: error.code };
      }
    }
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
    } else if (actual === 'zhipu') {
      account = (await zhipu.resolve(requested)).id;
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
    updatedAccount: m365LoginFlow.updatedAccount || null,
    error: m365LoginFlow.error || null,
  } : null;

  const startM365Login = requestedAccount => {
    assertM365Supported(platform);
    if (m365LoginFlow && ['starting', 'waiting'].includes(m365LoginFlow.status)) {
      if (requestedAccount !== m365LoginFlow.target) throw new ProxyError('M365_LOGIN_IN_PROGRESS', 409);
      return publicM365Flow();
    }
    const controller = new AbortController();
    const flow = m365LoginFlow = {
      id: randomUUID(),
      target: requestedAccount,
      status: 'waiting',
      startedAt: new Date().toISOString(),
      completedAt: null,
      addedAccounts: [],
      error: null,
      controller,
    };
    const runLogin = options.loginMicrosoft || loginMicrosoft;
    Promise.resolve(runLogin(directory, controller.signal, options.m365Run, platform, requestedAccount))
      .then(account => {
        if (m365LoginFlow !== flow || flow.status === 'cancelled') return;
        if (requestedAccount) flow.updatedAccount = account.id;
        else flow.addedAccounts = [account.id];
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
      await catalogService.ensureLoaded();
      return accountState(provider, signal, force);
    },
    async providerAccountLists(signal, force = false) {
      return allAccountStates(signal, force);
    },
    async resolveProviderAccount(provider, requested, signal) {
      return resolveAccount(provider, requested, signal);
    },
    async setProviderDefaultAccount(provider, account, signal) {
      if (provider === 'zhipu') return zhipu.setDefault(validateProviderAccount(provider, account), signal);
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
      if (provider !== 'github' && !GITHUB_PROVIDER_IDS.includes(provider)) {
        throw new ProxyError('GITHUB_PROVIDER_REQUIRED', 400);
      }
      const resolved = await resolveAccount(provider, account, signal);
      return tokenFor(resolved.provider, signal, resolved.account);
    },
    async startProviderLogin(provider, signal, options = {}) {
      if (provider === 'zhipu') {
        const account = await zhipu.save(options, signal);
        removedAccounts.delete(`${provider}:${account}`);
        return {
          id: randomUUID(), providerId: provider, status: 'complete', mode: 'api-key',
          addedAccounts: options.account ? [] : [account], updatedAccount: options.account ? account : null,
        };
      }
      if (provider === 'm365') return startM365Login(options?.account);
      if (injectedTokens || legacyGithub) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      return githubAccounts.startLogin(provider, signal, options);
    },
    wasAccountRemoved(provider, account) {
      return removedAccounts.has(`${provider}:${account.toLowerCase()}`);
    },
    async removeProviderAccount(provider, account, signal) {
      let removed;
      if (provider === 'zhipu') {
        removed = await zhipu.remove(validateProviderAccount(provider, account), signal);
      } else if (provider === 'm365') {
        assertM365Supported(platform);
        removed = await removeM365Account(directory, validateProviderAccount('m365', account));
      } else {
        if (injectedTokens || legacyGithub) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
        removed = await githubAccounts.removeAccount(provider, account, signal);
      }
      removedAccounts.add(`${provider}:${removed.toLowerCase()}`);
      await catalogService.deleteEntry(provider, removed);
      return removed;
    },
    providerLoginStatus(provider) {
      if (provider === 'zhipu') return null;
      if (provider === 'm365') return publicM365Flow();
      return githubAccounts.loginStatus(provider);
    },
    cancelProviderLogin(provider) {
      if (provider === 'zhipu') return null;
      if (provider === 'm365') return cancelM365Login();
      return githubAccounts.cancelLogin(provider);
    },
    async startGithubLogin(signal) {
      const provider = legacyGithub || injectedTokens
        ? 'github'
        : await githubAccounts.legacyProvider(undefined, signal);
      if (provider !== 'github') lastLegacyGithubLoginProvider = provider;
      return this.startProviderLogin(provider, signal);
    },
    githubLoginStatus() {
      return injectedTokens || legacyGithub ? null : this.providerLoginStatus(lastLegacyGithubLoginProvider);
    },
    cancelGithubLogin() {
      if (injectedTokens || legacyGithub) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      return this.cancelProviderLogin(lastLegacyGithubLoginProvider);
    },
    close() {
      catalogService.stop();
      lifetime.abort();
      cancelM365Login();
      githubAccounts.close?.();
    },
    setCatalogChangeListener(listener) {
      catalogService.setChangeListener(listener);
    },
    catalogVersion() {
      return catalogService.version();
    },
    catalogSnapshot() {
      return catalogService.snapshot();
    },
    async refreshCatalog(signal, target = {}) {
      await catalogService.ensureLoaded();
      const refreshSignal = signal || lifetime.signal;
      const attemptedAt = new Date().toISOString();
      const runTarget = async (providerId, accountName) => {
        const metadata = {};
        try {
          const models = await this.models(providerId, refreshSignal, accountName, metadata, { force: true });
          return {
            provider: metadata.providerId || providerId,
            account: metadata.providerAccount || accountName || null,
            ok: true,
            changed: Boolean(metadata.catalogChanged),
            source: metadata.catalogSource || 'live',
            stale: false,
            modelCount: models.length,
            lastSuccessAt: metadata.lastSuccessAt || attemptedAt,
            lastAttemptAt: metadata.lastAttemptAt || attemptedAt,
            error: null,
            status: 200,
          };
        } catch (error) {
          if (refreshSignal?.aborted) throw refreshSignal.reason;
          const resolvedProvider = metadata.providerId || providerId;
          const resolvedAccount = metadata.providerAccount || accountName || null;
          const entry = catalogService.getEntry(resolvedProvider, resolvedAccount);
          const code = error instanceof ProxyError ? error.code : 'CATALOG_REFRESH_FAILED';
          const status = error instanceof ProxyError ? error.status : 502;
          return {
            provider: resolvedProvider,
            account: resolvedAccount,
            ok: false,
            changed: false,
            source: entry?.stale && entry?.models?.length ? 'stale-cache' : 'none',
            stale: Boolean(entry?.stale && entry?.models?.length),
            modelCount: entry?.models?.length ? entry.models.length : null,
            lastSuccessAt: entry?.lastSuccessAt || null,
            lastAttemptAt: entry?.lastAttemptAt || attemptedAt,
            error: code,
            status,
          };
        }
      };

      const results = [];
      if (target.provider && target.account) {
        results.push(await runTarget(target.provider, target.account));
      } else {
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
            jobs.push(runTarget(providerId, accountName));
          }
        }
        results.push(...await Promise.all(jobs));
      }
      const succeeded = results.filter(item => item.ok).length;
      const failed = results.length - succeeded;
      return {
        ok: failed === 0,
        attemptedAt,
        succeeded,
        failed,
        results,
        snapshot: this.catalogSnapshot(),
      };
    },
    async beginValidation() {
      validating = true;
      await catalogService.ensureLoaded();
    },
    startCatalogRefresh() {
      validating = false;
      catalogService.startRefreshLoop(sig => this.refreshCatalog(sig));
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
      const credential = candidate === 'zhipu' ? await zhipu.resolve(accountHeader) : null;
      const resolved = credential ? { provider: candidate, account: credential.id }
        : await resolveAccount(candidate, accountHeader, signal);
      if (accountHeader && resolved.provider !== 'github'
        && !isProviderId(resolved.provider)) {
        throw new ProxyError('INVALID_PROVIDER', 400);
      }
      if (accountHeader) {
        if (resolved.provider === 'github') validateGithubAccount(accountHeader);
        else validateProviderAccount(resolved.provider, accountHeader);
      }
      const url = credential ? zhipuUrl(endpoint) : `${providerInfo.copilotApiOrigin}${endpoint}`;
      const token = credential ? credential.apiKey : await tokenFor(resolved.provider, signal, resolved.account);
      signal.throwIfAborted();
      metadata.providerId = resolved.provider;
      metadata.providerAccount = resolved.account || null;
      if (providerInfo.kind === 'github' || resolved.provider === 'github') {
        metadata.githubAccount = resolved.account || null;
      }
      const id = randomUUID();
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: credential && body?.stream === true ? 'text/event-stream' : 'application/json',
        'Content-Type': 'application/json',
        ...(providerInfo.kind === 'github' ? {
          'User-Agent': 'GitHubCopilotChat/0.26.7', 'Editor-Version': 'vscode/1.99.3',
          'Editor-Plugin-Version': 'copilot-chat/0.26.7',
          'Copilot-Integration-Id': 'copilot-developer-app', 'X-Request-Id': id,
        } : providerInfo.kind === 'm365' ? {
          'X-ClientType': 'GitHub', 'X-ClientVersion': '1.0.98',
          'X-Llm-Api-Version': '2026-09-28', 'X-ClientScenario': 'Code',
          'X-ClientFeature': 'LlmApiProxy', 'X-ConversationId': randomUUID(),
          'X-ClientCorrelationId': id, 'X-ClientCallId': id,
        } : clientHeaders['user-agent'] ? { 'User-Agent': clientHeaders['user-agent'] } : {}),
      };
      if (endpoint.startsWith('/v1/messages')) {
        headers['anthropic-version'] = clientHeaders['anthropic-version'] || '2023-06-01';
        if (clientHeaders['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
      }
      return request(url, {
        method: body ? 'POST' : 'GET', headers, redirect: 'error',
        body: body ? JSON.stringify(body) : undefined, signal,
      });
    },
    async models(provider, signal, account, metadata = {}, { force = false } = {}) {
      const candidate = await canonicalProvider(provider, account, signal);
      const providerInfo = definition(candidate);
      if (cacheEnabled || candidate === 'zhipu') {
        const resolved = await resolveAccount(candidate, account, signal);
        if (resolved.account) removedAccounts.delete(`${resolved.provider}:${resolved.account.toLowerCase()}`);
        metadata.providerId = resolved.provider;
        metadata.providerAccount = resolved.account || null;
        if (providerInfo.kind === 'github' || resolved.provider === 'github') {
          metadata.githubAccount = resolved.account || null;
        }
        if (!cacheEnabled) {
          metadata.catalogSource = 'preset';
          return zhipuModels();
        }
        const models = await catalogService.getOrFetch({
          provider: resolved.provider,
          account: resolved.account,
          preview: validating,
          force,
          signal,
          metadata,
          fetcher: async sharedSignal => {
            if (candidate === 'zhipu') return zhipuModels();
            const headers = resolved.account
              ? {
                'x-rockfox-provider-account': resolved.account,
                ...(providerInfo.kind === 'github' ? { 'x-rockfox-github-account': resolved.account } : {}),
              }
              : {};
            const response = await this.send(
              resolved.provider, '/models', undefined, sharedSignal, headers, metadata,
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
            return catalog.data.filter(model => typeof model?.id === 'string').map(model => ({
              ...model, object: 'model', type: 'model',
              display_name: model.display_name || model.name || model.id,
              created_at: model.created_at || '1970-01-01T00:00:00Z',
              created: model.created || 0, owned_by: providerInfo.id,
            }));
          },
        });
        if (candidate === 'zhipu' && !metadata.catalogStale) metadata.catalogSource = 'preset';
        return models;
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
