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
import { createAgnesAccounts } from './agnesAccounts.mjs';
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

const AGNES_TEXT = ['/chat/completions', '/responses', '/v1/messages'];
const AGNES_IMAGE = '/v1/images/generations';
const AGNES_DECISION = '/v1/systemone';
const AGNES_ENDPOINTS = new Set([...AGNES_TEXT, AGNES_IMAGE, AGNES_DECISION]);
const AGNES_TEXT_LIMITS = new Map([
  ['agnes-3.0-flash', { max_context_window_tokens: 524_288, max_output_tokens: 65_536 }],
  ['agnes-3.0-pro', { max_context_window_tokens: 1_000_000, max_output_tokens: 262_144 }],
  ['agnes-2.5-pro', { max_context_window_tokens: 1_000_000, max_output_tokens: 65_536 }],
  ['agnes-2.5-pro-beta', { max_context_window_tokens: 1_000_000, max_output_tokens: 65_536 }],
  ['agnes-2.5-pro-theta', {}],
]);

// OpenAI-style listings may contain only IDs. Enrich only returned, documented models.
function agnesModels(catalog) {
  if (catalog.error || catalog.success === false || catalog.has_more || catalog.partial) {
    throw new ProxyError('INVALID_MODEL_CATALOG');
  }
  const seen = new Set();
  return catalog.data.map(model => {
    const id = model?.id;
    if (typeof id !== 'string' || !id || id !== id.trim() || seen.has(id)
      || (model.supported_endpoints != null && !Array.isArray(model.supported_endpoints))) {
      throw new ProxyError('INVALID_MODEL_CATALOG');
    }
    seen.add(id);
    const limits = AGNES_TEXT_LIMITS.get(id);
    const documented = limits ? AGNES_TEXT
      : /^agnes-image-2\.(?:0|1|5)-flash$/.test(id) ? [AGNES_IMAGE]
        : id === 'agnes-sys1-1.0' ? [AGNES_DECISION] : [];
    const endpoints = (model.supported_endpoints ?? documented)
      .map(ep => ep === '/v1/responses' ? '/responses' : ep === '/v1/chat/completions' ? '/chat/completions' : ep)
      .filter(ep => AGNES_ENDPOINTS.has(ep));
    const supports = {};
    for (const feature of ['streaming', 'tool_calls', 'vision']) {
      const advertised = model.capabilities?.supports?.[feature];
      if (typeof advertised === 'boolean') supports[feature] = advertised;
      else if (limits) supports[feature] = true;
    }
    const type = model.capabilities?.type;
    return {
      id, supported_endpoints: [...new Set(endpoints)],
      ...(Number.isFinite(model.created) && { created: model.created }),
      ...(model.model_picker_enabled === false && { model_picker_enabled: false }),
      ...(model.policy?.state != null && model.policy.state !== 'enabled' && { policy: { state: 'disabled' } }),
      ...((limits || type || Object.keys(supports).length) && { capabilities: {
        ...(limits && { type: 'chat', limits: { ...limits } }),
        ...(type && { type: ['chat', 'embeddings', 'image', 'decisions'].includes(type) ? type : 'other' }),
        supports,
      } }),
    };
  });
}

async function readCatalog(response, provider) {
  if (!response.ok) {
    if (response.status === 403 && provider.id !== 'agnes') {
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
  const models = provider.id === 'agnes' ? agnesModels(catalog)
    : catalog.data.filter(model => typeof model?.id === 'string');
  return models.map(model => ({
    ...model, object: 'model', type: 'model',
    display_name: model.display_name || model.name || model.id,
    created_at: model.created_at || '1970-01-01T00:00:00Z',
    created: model.created || 0, owned_by: provider.id,
  }));
}

export function createProviders(directory, options = {}) {
  const platform = options.platform || process.platform;
  const allowed = options.enabledProviders && new Set(options.enabledProviders);
  const requireEnabled = provider => {
    if (allowed && !allowed.has(provider)) throw new ProxyError('INVALID_PROVIDER', 400);
  };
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

  const sendUpstream = (provider, token, endpoint, body, signal, clientHeaders = {}) => {
    signal.throwIfAborted();
    const messages = endpoint.startsWith('/v1/messages');
    const agnes = provider.id === 'agnes';
    const zhipuProvider = provider.id === 'zhipu';
    if (agnes && endpoint !== '/models' && !AGNES_ENDPOINTS.has(endpoint.split('?')[0])) {
      throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 409);
    }
    const id = randomUUID();
    const headers = {
      ...(agnes && messages ? { 'x-api-key': token } : { Authorization: `Bearer ${token}` }),
      Accept: (agnes || zhipuProvider) && body?.stream === true ? 'text/event-stream' : 'application/json',
      'Content-Type': 'application/json',
      ...(provider.kind === 'github' && {
        'User-Agent': 'GitHubCopilotChat/0.26.7', 'Editor-Version': 'vscode/1.99.3',
        'Editor-Plugin-Version': 'copilot-chat/0.26.7',
        'Copilot-Integration-Id': 'copilot-developer-app', 'X-Request-Id': id,
      }),
      ...(provider.kind === 'm365' && {
        'X-ClientType': 'GitHub', 'X-ClientVersion': '1.0.98',
        'X-Llm-Api-Version': '2026-09-28', 'X-ClientScenario': 'Code',
        'X-ClientFeature': 'LlmApiProxy', 'X-ConversationId': randomUUID(),
        'X-ClientCorrelationId': id, 'X-ClientCallId': id,
      }),
      ...(zhipuProvider && clientHeaders['user-agent'] && { 'User-Agent': clientHeaders['user-agent'] }),
    };
    if (messages) {
      headers['anthropic-version'] = clientHeaders['anthropic-version'] || '2023-06-01';
      if (clientHeaders['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
    }
    const url = zhipuProvider ? zhipuUrl(endpoint)
      : `${provider.copilotApiOrigin}${agnes ? endpoint.replace(/^\/v1\//, '/') : endpoint}`;
    return request(url, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error',
      body: body ? JSON.stringify(body) : undefined, signal,
    });
  };

  const agnesAccounts = createAgnesAccounts(directory, {
    platform, credentials: options.agnesCredentials,
    async verify(key, signal) {
      const provider = definition('agnes');
      return readCatalog(await sendUpstream(provider, key, '/models', undefined, signal), provider);
    },
    async onVerified(account, models) {
      if (!cacheEnabled) return;
      // A refresh started with the old key must not replace the newly verified catalog.
      await catalogService.getOrFetch({
        provider: 'agnes', account, force: true, replacePending: true, fetcher: () => models,
      });
    },
  });

  const canonicalProvider = async (provider, account, signal) => {
    requireEnabled(provider);
    if (provider !== 'github') return provider;
    if (legacyGithub || injectedTokens) return 'github';
    return githubAccounts.legacyProvider(account, signal);
  };

  const providerIds = () => allowed ? [...allowed] : legacyGithub || injectedTokens
    ? ['github', 'm365', ...(injectedTokens?.agnes ? ['agnes'] : [])]
    : [...PROVIDER_DEFINITIONS.map(provider => provider.id)];

  const accountState = async (provider, signal, force = false) => {
    requireEnabled(provider);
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
    if (provider === 'agnes') return agnesAccounts.accounts();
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
          && ['GITHUB_LOGIN_REQUIRED', 'M365_LOGIN_REQUIRED', 'INVALID_AGNES_ACCOUNTS'].includes(error.code)) {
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
    } else if (actual === 'agnes') {
      account = injectedTokens?.agnes ? (requested ? validateProviderAccount(actual, requested) : null)
        : await agnesAccounts.resolve(requested);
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
    if (provider === 'agnes' && !injectedTokens?.agnes) return agnesAccounts.token(account);
    if (injectedTokens) {
      const token = await injectedTokens[provider]?.(signal, account, provider)
        ?? (GITHUB_PROVIDER_IDS.includes(provider) ? await injectedTokens.github?.(signal, account, provider) : null);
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
      if (allowed && !allowed.has(provider)) return false;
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
      requireEnabled(provider);
      if (provider === 'zhipu') return zhipu.setDefault(validateProviderAccount(provider, account), signal);
      if (provider === 'agnes') return agnesAccounts.setDefault(validateProviderAccount(provider, account));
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
      requireEnabled(provider);
      if (!GITHUB_PROVIDER_IDS.includes(provider)) throw new ProxyError('GITHUB_PROVIDER_REQUIRED', 400);
      if (injectedTokens || legacyGithub) {
        throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      }
      return githubAccounts.assign(provider, account, signal);
    },
    async providerForGithubAccount(account, signal) {
      requireEnabled('github');
      if (legacyGithub || injectedTokens) return 'github';
      return githubAccounts.locate(account, signal);
    },
    async legacyGithubProvider(account, signal) {
      return canonicalProvider('github', account, signal);
    },
    async githubAccount(requested, signal) {
      if (injectedTokens) return requested ? validateGithubAccount(requested) : null;
      return (await resolveAccount('github', requested, signal)).account;
    },
    async githubAccountList(signal, force = false) {
      return accountState(await canonicalProvider('github', undefined, signal), signal, force);
    },
    async setGithubDefaultAccount(account, signal) {
      requireEnabled('github');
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
      requireEnabled(provider);
      if (provider === 'zhipu') {
        const account = await zhipu.save(options, signal);
        removedAccounts.delete(`${provider}:${account}`);
        return {
          id: randomUUID(), providerId: provider, status: 'complete', mode: 'api-key',
          addedAccounts: options.account ? [] : [account], updatedAccount: options.account ? account : null,
        };
      }
      if (provider === 'agnes') {
        return agnesAccounts.login(options, signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal);
      }
      if (options.apiKey !== undefined) throw new ProxyError('INVALID_OPERATION_INPUT', 400);
      if (provider === 'm365') return startM365Login(options?.account);
      if (injectedTokens || legacyGithub) throw new ProxyError('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      return githubAccounts.startLogin(provider, signal, options);
    },
    wasAccountRemoved(provider, account) {
      return removedAccounts.has(`${provider}:${account.toLowerCase()}`);
    },
    async removeProviderAccount(provider, account, signal) {
      requireEnabled(provider);
      let removed;
      if (provider === 'zhipu') {
        removed = await zhipu.remove(validateProviderAccount(provider, account), signal);
      } else if (provider === 'agnes') {
        removed = await agnesAccounts.remove(validateProviderAccount(provider, account));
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
      if (provider === 'agnes') return agnesAccounts.status();
      if (provider === 'm365') return publicM365Flow();
      return githubAccounts.loginStatus(provider);
    },
    cancelProviderLogin(provider) {
      if (provider === 'zhipu') return null;
      if (provider === 'agnes') return agnesAccounts.cancel();
      if (provider === 'm365') return cancelM365Login();
      return githubAccounts.cancelLogin(provider);
    },
    async startGithubLogin(signal) {
      const provider = await canonicalProvider('github', undefined, signal);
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
      agnesAccounts.cancel();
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
      const token = credential ? credential.apiKey : await tokenFor(resolved.provider, signal, resolved.account);
      metadata.providerId = resolved.provider;
      metadata.providerAccount = resolved.account || null;
      if (providerInfo.kind === 'github' || resolved.provider === 'github') {
        metadata.githubAccount = resolved.account || null;
      }
      return sendUpstream(providerInfo, token, endpoint, body, signal, clientHeaders);
    },
    async models(provider, signal, account, metadata = {}, { force = false } = {}) {
      const candidate = await canonicalProvider(provider, account, signal);
      const providerInfo = definition(candidate);
      const fetchModels = async (selected, requestSignal) => {
        if (candidate === 'zhipu') return zhipuModels();
        const headers = selected ? {
          'x-rockfox-provider-account': selected,
          ...(providerInfo.kind === 'github' && { 'x-rockfox-github-account': selected }),
        } : {};
        return readCatalog(await this.send(candidate, '/models', undefined, requestSignal, headers, metadata), providerInfo);
      };
      if (!cacheEnabled && candidate !== 'zhipu') return fetchModels(account, signal);
      const resolved = await resolveAccount(candidate, account, signal);
      if (resolved.account) removedAccounts.delete(`${resolved.provider}:${resolved.account.toLowerCase()}`);
      metadata.providerId = resolved.provider;
      metadata.providerAccount = resolved.account || null;
      if (providerInfo.kind === 'github') metadata.githubAccount = resolved.account || null;
      if (!cacheEnabled) {
        metadata.catalogSource = 'preset';
        return zhipuModels();
      }
      const models = await catalogService.getOrFetch({
        ...resolved, preview: validating, force, signal, metadata,
        fetcher: sharedSignal => fetchModels(resolved.account, sharedSignal),
      });
      if (candidate === 'zhipu' && !metadata.catalogStale) metadata.catalogSource = 'preset';
      return models;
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
