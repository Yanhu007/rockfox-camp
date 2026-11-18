import { randomUUID } from 'node:crypto';
import { assertM365Supported, githubToken, isM365Supported, microsoftTokenProvider } from './auth.mjs';
import { ProxyError } from './state.mjs';

const ORIGINS = {
  github: 'https://api.githubcopilot.com',
  m365: 'https://loki.delve.office.com/api/v1/llmapi',
};

export function createProviders(directory, options = {}) {
  const platform = options.platform || process.platform;
  const lifetime = new AbortController();
  const tokens = options.tokens || {
    github: githubToken,
    m365: microsoftTokenProvider(directory, undefined, lifetime.signal, platform),
  };
  const request = options.fetch || globalThis.fetch;
  return {
    isSupported(provider) {
      return provider === 'github' || (provider === 'm365' && isM365Supported(platform));
    },
    close() { lifetime.abort(); },
    async send(provider, endpoint, body, signal, clientHeaders = {}) {
      if (provider === 'm365') assertM365Supported(platform);
      const token = await tokens[provider](signal);
      signal.throwIfAborted();
      const id = randomUUID();
      const headers = {
        Authorization: `Bearer ${token}`, Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(provider === 'github' ? {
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
      return request(`${ORIGINS[provider]}${endpoint}`, {
        method: body ? 'POST' : 'GET', headers, redirect: 'error',
        body: body ? JSON.stringify(body) : undefined, signal,
      });
    },
    async models(provider, signal) {
      const response = await this.send(provider, '/models', undefined, signal);
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProxyError(`CATALOG_HTTP_${response.status}`, response.status);
      }
      const catalog = await limitedJson(response, 8 * 1024 * 1024);
      if (!Array.isArray(catalog?.data)) throw new ProxyError('INVALID_MODEL_CATALOG');
      return catalog.data.filter(model => typeof model?.id === 'string').map(model => ({
        ...model, object: 'model', type: 'model',
        display_name: model.display_name || model.name || model.id,
        created_at: model.created_at || '1970-01-01T00:00:00Z',
        created: model.created || 0, owned_by: provider,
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
