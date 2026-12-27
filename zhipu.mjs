import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { providerDefinition, validateProviderAccount } from './providerRegistry.mjs';
import { ProxyError, writePrivate } from './state.mjs';

const provider = providerDefinition('zhipu');
const validKey = key => typeof key === 'string' && /^[\x21-\x7e]{1,512}$/.test(key);

export function createZhipuAccounts(directory) {
  const path = join(directory, 'zhipu-accounts.json');
  let pending = Promise.resolve();

  async function read() {
    let state;
    try {
      state = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, nextId: 1, defaultAccount: null, accounts: [] };
      throw new ProxyError('ZHIPU_KEY_READ_FAILED', 500);
    }
    const rows = state?.accounts;
    if (state?.version !== 1 || !Number.isSafeInteger(state.nextId) || state.nextId < 1 || !Array.isArray(rows)
      || rows.some(row => typeof row?.id !== 'string' || !/^key-[1-9]\d*$/.test(row.id)
        || Number(row.id.slice(4)) >= state.nextId || !validKey(row.apiKey)
        || typeof row.configuredAt !== 'string' || !Number.isFinite(Date.parse(row.configuredAt)))
      || new Set(rows.map(row => row.id)).size !== rows.length
      || (state.defaultAccount !== null && !rows.some(row => row.id === state.defaultAccount))) {
      throw new ProxyError('ZHIPU_KEY_READ_FAILED', 500);
    }
    return state;
  }

  function find(state, requested) {
    const id = requested == null ? state.defaultAccount : validateProviderAccount('zhipu', requested).toLowerCase();
    if (!state.accounts.length) throw new ProxyError('ZHIPU_LOGIN_REQUIRED', 401);
    if (!id) throw new ProxyError('ZHIPU_DEFAULT_REQUIRED', 409);
    const row = state.accounts.find(item => item.id === id);
    if (!row) throw new ProxyError('PROVIDER_ACCOUNT_NOT_FOUND', 404);
    return row;
  }

  function change(signal, update) {
    const operation = pending.then(async () => {
      const state = await read();
      signal?.throwIfAborted();
      const id = update(state);
      try {
        await writePrivate(path, JSON.stringify(state));
      } catch (error) {
        if (error instanceof ProxyError) throw error;
        throw new ProxyError('ZHIPU_KEY_WRITE_FAILED', 500);
      }
      return id;
    });
    pending = operation.catch(() => {});
    return operation;
  }

  return {
    async list() {
      const { defaultAccount, accounts } = await read();
      return {
        defaultAccount,
        accounts: accounts.map(({ id, configuredAt }) => ({
          id, label: `密钥 ${id.slice(4)}`, configuredAt, isDefault: id === defaultAccount,
        })),
      };
    },
    async resolve(requested) {
      return find(await read(), requested);
    },
    save({ account, apiKey }, signal) {
      if (!validKey(apiKey)) throw new ProxyError('INVALID_ZHIPU_API_KEY', 400);
      return change(signal, state => {
        const current = account == null ? null : find(state, account);
        if (state.accounts.some(row => row !== current && row.apiKey === apiKey)) {
          throw new ProxyError('ZHIPU_ACCOUNT_EXISTS', 409);
        }
        const configuredAt = new Date().toISOString();
        if (current) {
          Object.assign(current, { apiKey, configuredAt });
          return current.id;
        }
        // Never reuse an ID still pinned by an old client configuration.
        const id = `key-${state.nextId++}`;
        if (!state.accounts.length) state.defaultAccount = id;
        state.accounts.push({ id, apiKey, configuredAt });
        return id;
      });
    },
    setDefault(account, signal) {
      return change(signal, state => {
        state.defaultAccount = find(state, account).id;
        return state.defaultAccount;
      });
    },
    remove(account, signal) {
      return change(signal, state => {
        const { id } = find(state, account);
        state.accounts = state.accounts.filter(row => row.id !== id);
        if (state.defaultAccount === id) state.defaultAccount = null;
        return id;
      });
    },
  };
}

export function zhipuUrl(endpoint) {
  const origin = `https://${provider.host}/api`;
  if (endpoint === '/chat/completions') return `${origin}/coding/paas/v4${endpoint}`;
  if (endpoint === '/responses' || endpoint === '/responses/compact') return `${origin}/v1${endpoint}`;
  if (/^\/v1\/messages(?:\/count_tokens)?(?:\?beta=true)?$/.test(endpoint)) return `${origin}/anthropic${endpoint}`;
  throw new ProxyError('ZHIPU_ENDPOINT_UNSUPPORTED', 400);
}

// These are documented combinations, not a live entitlement check.
export function zhipuModels() {
  const chat = '/chat/completions';
  const responses = '/responses';
  const messages = '/v1/messages';
  return [
    { id: 'glm-5.4', name: 'GLM-5.4', endpoints: [responses, messages, chat], vision: true, reasoning: true },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', endpoints: [messages, chat], vision: true },
    { id: 'glm-5.3', name: 'GLM-5.3', endpoints: [responses, messages, chat], reasoning: true },
    { id: 'glm-5-turbo', name: 'GLM-5-Turbo', endpoints: [responses, chat] },
    { id: 'glm-5.2', name: 'GLM-5.2', endpoints: [messages, chat] },
  ].map(({ id, name, endpoints, vision, reasoning }) => ({
    id, display_name: name, object: 'model', type: 'model', owned_by: provider.id, vendor: provider.name,
    created: 0, created_at: '1970-01-01T00:00:00Z',
    catalog_source: 'preset', model_picker_enabled: true, supported_endpoints: endpoints,
    capabilities: {
      type: 'chat',
      limits: {
        max_context_window_tokens: id === 'glm-5-turbo' ? 204800 : 1048576,
        max_output_tokens: 131072,
        ...(id === 'glm-5.4' ? { recommended_context_window_tokens: 512000 } : {}),
      },
      supports: {
        streaming: true, tool_calls: true, vision: Boolean(vision),
        ...(id === 'glm-5.4' || id === 'glm-5-turbo' ? { parallel_tool_calls: true } : {}),
        ...(reasoning ? { reasoning_effort: ['low', 'high', 'max'] } : {}),
      },
    },
  }));
}
