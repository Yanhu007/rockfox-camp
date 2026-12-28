export const MODEL_CATEGORIES = new Set(['chat', 'embedding', 'image', 'decision', 'others']);

export const GATEWAY_WIRES = [
  'responses',
  'messages',
  'chat',
  'embeddings',
  'images',
  'decisions',
  'systemone',
];

export const WIRE_LABELS = [
  ['responses', 'OpenAI Responses (/v1/responses)'],
  ['messages', 'Anthropic Messages (/v1/messages)'],
  ['chat', 'Chat Completions (/v1/chat/completions)'],
  ['embeddings', 'Embedding (/v1/embeddings)'],
  ['images', 'Image Gen (/v1/images/generations)'],
  ['decisions', 'Decision (/v1/decisions)'],
  ['systemone', 'Decision · SystemOne (/v1/systemone)'],
];

export function classifyModelCategory(model) {
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  const type = typeof model?.capabilities?.type === 'string'
    ? model.capabilities.type.toLowerCase()
    : '';
  if (endpoints.some(ep => ['/responses', '/v1/messages', '/chat/completions', '/v1/chat/completions'].includes(ep))) {
    return 'chat';
  }
  if (type === 'embeddings' || endpoints.some(ep => ep === '/embeddings' || ep === '/v1/embeddings')) {
    return 'embedding';
  }
  if (type === 'image' || endpoints.some(ep => ep.startsWith('/v1/images/'))) {
    return 'image';
  }
  if (type === 'decisions' || endpoints.some(ep => ep === '/v1/decisions' || ep === '/v1/systemone')) {
    return 'decision';
  }
  return 'others';
}

export function endpointLabel(endpoint) {
  if (endpoint === '/responses') return 'Responses';
  if (endpoint === '/v1/messages') return 'Messages';
  if (endpoint === '/chat/completions' || endpoint === '/v1/chat/completions') return 'Chat';
  if (endpoint === '/embeddings' || endpoint === '/v1/embeddings') return 'Embeddings';
  if (endpoint === 'ws:/responses') return 'WS Responses';
  if (endpoint.includes('count_tokens')) return '计数';
  if (endpoint.includes('compact')) return '压缩';
  if (endpoint.includes('/images/')) return 'Images';
  if (endpoint.includes('/decisions')) return 'Decisions';
  if (endpoint.includes('/systemone')) return 'SystemOne';
  return endpoint;
}

export function wireForEndpoint(endpoint) {
  if (endpoint === '/responses') return 'responses';
  if (endpoint === '/v1/messages') return 'messages';
  if (endpoint === '/chat/completions' || endpoint === '/v1/chat/completions') return 'chat';
  if (endpoint === '/embeddings' || endpoint === '/v1/embeddings') return 'embeddings';
  if (endpoint === '/v1/images/generations') return 'images';
  if (endpoint === '/v1/decisions') return 'decisions';
  if (endpoint === '/v1/systemone') return 'systemone';
  return '';
}

export function modelSupportedWires(model) {
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  const category = model?.category || classifyModelCategory(model);
  const wires = new Set(endpoints.map(wireForEndpoint));
  if (!endpoints.length && category === 'embedding') wires.add('embeddings');
  if (!endpoints.length && category === 'image') wires.add('images');
  return GATEWAY_WIRES.filter(wire => wires.has(wire));
}

export function supportsWire(model, wire) {
  return modelSupportedWires(model).includes(wire);
}

export function filterModels(models, { search, categories, wireFilter }) {
  const query = String(search || '').trim().toLowerCase();
  return models.filter(model => {
    const category = model?.category || classifyModelCategory(model);
    if (!categories.has(category)) return false;
    const text = [model.id, model.display_name, model.name, model.groupLabel, modelCategoryLabel(category)]
      .join(' ').toLowerCase();
    return text.includes(query) && (wireFilter === 'all' || supportsWire(model, wireFilter));
  });
}

export function compareModelCatalogs(leftModels, rightModels) {
  const byId = list => new Map((list || []).map(item => [item.catalogModelId || item.id, item]));
  const mapA = byId(leftModels);
  const mapB = byId(rightModels);
  const allIds = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
  return { mapA, mapB, allIds };
}

export function supportsCodexResponses(model) {
  return supportsWire(model, 'responses');
}

export function preferredModel(models) {
  for (const id of ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-61-sol', 'claude-haiku-5.5', 'claude-sonnet-4.5']) {
    const match = models.find(model => model.id === id);
    if (match) return match;
  }
  return models.find(supportsCodexResponses) || models[0];
}

function isAgentModelId(id) {
  // One raw ID per entry; slashes delimit the unified route.
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(id);
}
export { isAgentModelId as isAntigravityModelId };

function supportsAgentWire(model, wire) {
  return typeof model?.id === 'string' && model.id.length > 0 && model.id.length <= 200
    && model.isDefaultAlias !== true && model.model_picker_enabled !== false
    && (model.policy?.state == null || model.policy.state === 'enabled')
    && (!model.category || model.category === 'chat')
    && (!model.capabilities?.type || model.capabilities.type === 'chat')
    && model.capabilities?.supports?.streaming !== false
    && model.capabilities?.supports?.tool_calls !== false
    && supportsWire(model, wire);
}

function supportsScopedAgentModel(model, wire, unified) {
  const id = unified ? model?.catalogModelId : model?.id;
  return isAgentModelId(id) && supportsAgentWire(model, wire)
    && (unified
      ? model.id === `${model.provider}/${model.providerAccount}/${id}`
        && /^[a-z0-9-]+$/.test(model.provider) && /^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(model.providerAccount)
        && Boolean(model.provider && model.providerAccount)
      : model.catalogModelId == null || model.catalogModelId === id);
}

function supportsAgentChat(model, unified) {
  return supportsScopedAgentModel(model, 'chat', unified);
}

export function supportsAntigravity(model, unified = false) {
  return supportsAgentChat(model, unified);
}

const CLAUDE_NATIVE_PROVIDERS = new Set([
  'anthropic',
  'github',
  'github-personal',
  'github-emu',
  'microsoft-ghe',
  'msft-ghe',
  'm365',
]);

export function isAnthropicClaudeModel(model) {
  const raw = typeof model === 'string' ? model : (model?.catalogModelId || model?.id);
  return typeof raw === 'string' && /^claude-/i.test(raw);
}

export function isClaudeNativeModel(model, provider) {
  const owner = provider === 'unified' ? model?.provider : provider;
  if (!owner || owner === 'agnes') return false;
  return supportsClaudeMessages(model) && (CLAUDE_NATIVE_PROVIDERS.has(owner) || isAnthropicClaudeModel(model));
}

export function supportsClaudeMapping(model, provider) {
  const owner = provider === 'unified' ? model?.provider : provider;
  if (!owner || CLAUDE_NATIVE_PROVIDERS.has(owner)) return false;
  const unified = provider === 'unified' || (Boolean(model?.catalogModelId) && model.id !== model.catalogModelId);
  if (owner === 'agnes') return supportsScopedAgentModel(model, 'chat', unified);
  return !isAnthropicClaudeModel(model) && supportsScopedAgentModel(model, 'messages', unified);
}

export function supportsClaudeDesktop(model, provider) {
  return isClaudeNativeModel(model, provider) || supportsClaudeMapping(model, provider);
}

export function supportsClaudeMessages(model) {
  return supportsAgentWire(model, 'messages');
}

export function modelCategoryLabel(category) {
  return {
    chat: 'Chat',
    embedding: 'Embedding',
    image: 'Image Gen',
    decision: 'Decision',
    others: 'Others',
  }[category] || 'Others';
}

export function modelProtocolSummary(model, category = model?.category || classifyModelCategory(model)) {
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  if (!modelSupportedWires(model).length) return '暂不对外提供';
  const protocols = endpoints.filter(wireForEndpoint).map(endpointLabel);
  if (category === 'chat') return protocols.join(' · ');
  if (category === 'embedding') return '/v1/embeddings';
  if (category === 'image') {
    const imageEndpoints = endpoints.filter(ep => ep.startsWith('/v1/images/'));
    return imageEndpoints.length ? imageEndpoints.join(' · ') : '/v1/images/generations';
  }
  if (category === 'decision') {
    const decisionEndpoints = endpoints.filter(ep => ep === '/v1/decisions' || ep === '/v1/systemone');
    return decisionEndpoints.length ? decisionEndpoints.join(' · ') : '/v1/decisions';
  }
  return '暂不对外提供';
}

export function smokeRequestSpec(wire, model, provider) {
  const maxTokens = 256;
  if (provider === 'agnes' && wire === 'systemone') {
    return {
      route: 'systemone',
      body: { model, state: '2 + 2 equals 4.', questions: { is_true: { type: 'noul', instructions: 'Is the statement true?' } } },
    };
  }
  return {
    responses: {
      route: 'responses',
      body: { model, input: 'Reply with exactly OK.', max_output_tokens: maxTokens, stream: false },
    },
    messages: {
      route: 'messages',
      body: { model, messages: [{ role: 'user', content: 'Reply with exactly OK.' }], max_tokens: maxTokens, stream: false },
    },
    chat: {
      route: 'chat/completions',
      body: { model, messages: [{ role: 'user', content: 'Reply with exactly OK.' }], max_tokens: maxTokens, stream: false },
    },
    embeddings: {
      route: 'embeddings',
      body: { model, input: ['OK'] },
    },
    images: {
      route: 'images/generations',
      body: { model, prompt: 'A minimal solid white square.', size: '1024x1024', ...(provider !== 'agnes' && { n: 1 }) },
    },
    decisions: {
      route: 'decisions',
      body: {
        model,
        input: '2 + 2 equals 4.',
        questions: [{ type: 'predicate', name: 'is_true', instructions: 'Is the statement true?' }],
      },
    },
    systemone: {
      route: 'systemone',
      body: {
        model,
        input: '2 + 2 equals 4.',
        questions: [{ type: 'predicate', name: 'is_true', instructions: 'Is the statement true?' }],
      },
    },
  }[wire] || null;
}

export function validateSmokePayload(wire, result, provider) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.error || result.type === 'error') return false;
  const text = value => typeof value === 'string' && Boolean(value.trim());
  if (wire === 'responses') {
    return (result.status === undefined || result.status === 'completed') && Array.isArray(result.output)
      && result.output.some(item => Array.isArray(item?.content)
        && item.content.some(content => content?.type === 'output_text' && text(content.text)));
  }
  if (wire === 'messages') {
    return Array.isArray(result.content) && result.content.some(item => item?.type === 'text' && text(item.text));
  }
  if (wire === 'chat') {
    return text(result.choices?.[0]?.message?.content);
  }
  if (wire === 'embeddings') {
    return Array.isArray(result.data) && Array.isArray(result.data[0]?.embedding)
      && result.data[0].embedding.length > 0;
  }
  if (wire === 'images') {
    return Array.isArray(result.data) && result.data.length > 0
      && Boolean(result.data[0]?.b64_json || result.data[0]?.url);
  }
  if (wire === 'systemone' && provider === 'agnes') return Number.isFinite(result.answers?.is_true?.noul);
  if (wire === 'decisions' || wire === 'systemone') {
    return Array.isArray(result.answers) && result.answers.some(answer => answer != null);
  }
  return false;
}
