import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientKey } from '../clientIdentity.mjs';
import { isClaudeNativeModel, supportsClaudeDesktop, supportsClaudeMapping } from '../capabilities.mjs';
import { claudeAliasName, claudeSlots, parseClaudeMapping } from '../packages/core/claude-mapping.mjs';
import { startGateway } from '../server.mjs';

const key = 'local-fixture';
const raw = 'agnes-3.0-flash';
const account = 'fixture';
const unifiedPath = `/claude/compat/agnes/${account}/${raw}`;
const scopedPath = `/providers/agnes/accounts/${account}/claude/compat/${raw}`;
const sonnet = 'camp-claude-sonnet-4-6';
const opus = 'camp-claude-opus-4-6';
const haiku = 'camp-claude-haiku-4-5';

const chunk = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const fragment = (index, id, name, args) => ({ index, id, type: 'function', function: { name, arguments: args } });
const sse = values => values.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join('');
const stream = source => new Response(source, { headers: { 'Content-Type': 'text/event-stream' } });
const events = text => text.trim().split(/\r?\n\r?\n/).filter(Boolean).map(block => {
  const lines = block.split(/\r?\n/);
  const event = lines.find(l => l.startsWith('event: '))?.slice(7);
  const data = JSON.parse(lines.find(l => l.startsWith('data: ')).slice(6));
  return { event, data };
});
const completion = (message, finish_reason = 'stop', usage) => Response.json({
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }], usage,
});

async function fixture(t, send, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'camp-messages-'));
  const calls = [];
  const records = [];
  let modelList = options.models ?? [
    { id: raw, supported_endpoints: ['/chat/completions', '/v1/messages'],
      capabilities: { supports: { streaming: true, tool_calls: true, vision: true } } },
    { id: 'agnes-3.0-pro', supported_endpoints: ['/chat/completions'],
      capabilities: { supports: { streaming: true, tool_calls: true, vision: false } } },
  ];
  let catalogStale = false;
  const providers = {
    providerIds: () => ['agnes', 'github', 'm365'],
    providerDefinitions: () => [
      { id: 'agnes', name: 'Agnes AI', shortName: 'Agnes', kind: 'api-key' },
      { id: 'github', name: 'GitHub Copilot', shortName: 'GitHub', kind: 'github' },
    ],
    isSupported: id => ['agnes', 'github'].includes(id),
    providerAccountList: async provider => ({
      providerId: provider, defaultAccount: account,
      accounts: provider === 'agnes' ? [{ id: account, state: 'success' }, { id: 'second', state: 'success' }]
        : [{ login: 'octocat', state: 'success' }],
    }),
    models: async (provider, _signal, reqAccount, meta = {}) => {
      meta.providerAccount = reqAccount || (provider === 'agnes' ? account : 'octocat');
      if (catalogStale) meta.catalogStale = true;
      return provider === 'agnes' ? modelList
        : [{ id: 'claude-sonnet-4.5', supported_endpoints: ['/v1/messages'] }];
    },
    async send(provider, endpoint, body, signal, headers) {
      calls.push({ provider, endpoint, body, headers });
      return send(body, signal);
    },
  };
  const gateway = await startGateway({ key, providers, port: 0, home, directory: home, env: {},
    platform: 'win32', audit: async record => records.push(record), ...options.gateway });
  t.after(async () => { await gateway.close(); await rm(home, { recursive: true, force: true }); });
  const mappedRequest = (body, { path = unifiedPath, suffix = '/v1/messages', token = clientKey(key, 'claude', path), method = 'POST' } = {}) =>
    fetch(`${gateway.url}${path}${suffix}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': token,
      },
      body: method === 'POST' ? JSON.stringify({ model: sonnet, max_tokens: 128,
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }], ...body }) : undefined,
    });
  return {
    gateway, home, calls, records, mappedRequest,
    setModels: next => { modelList = next; },
    setStale: value => { catalogStale = value; },
  };
}

test('mapped Claude routes isolate credentials, expose 3 labeled slots, and keep native endpoints untouched', async t => {
  const f = await fixture(t, () => completion({ content: 'PRIVATE_REPLY' }, 'stop',
    { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } }));

  // Public /v1/models must never leak camp-claude-* slots.
  const pub = await (await fetch(`${f.gateway.url}/v1/models`, { headers: { 'x-api-key': key } })).json();
  assert(!pub.data.some(m => m.id.includes('camp-claude-')));

  // Mapped key only works on its exact path; main key is denied (403) and other client keys fail auth (401).
  assert.equal((await f.mappedRequest({}, { path: unifiedPath, token: key })).status, 403);
  for (const badToken of [clientKey(key, 'claude'), clientKey(key, 'claude', scopedPath), clientKey(key, 'codex')]) {
    const res = await f.mappedRequest({}, { path: unifiedPath, token: badToken });
    assert.equal(res.status, 401);
  }
  const wrongRoute = await fetch(`${f.gateway.url}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': clientKey(key, 'claude', unifiedPath) },
    body: JSON.stringify({ model: `agnes/${account}/${raw}`, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(wrongRoute.status, 401);

  // Model list & lookup on both unified and account-scoped mapped routes.
  for (const path of [unifiedPath, scopedPath]) {
    const listed = await f.mappedRequest(null, { path, suffix: '/v1/models', method: 'GET' });
    assert.equal(listed.status, 200);
    const listBody = await listed.json();
    assert.deepEqual(listBody.data.map(m => [m.id, m.display_name]), [
      [sonnet, `${raw} · Sonnet`],
      [opus, `${raw} · Opus`],
      [haiku, `${raw} · Haiku`],
    ]);
    const one = await f.mappedRequest(null, { path, suffix: `/v1/models/${opus}`, method: 'GET' });
    assert.equal(one.status, 200);
    assert.equal((await one.json()).id, opus);
    const unknown = await f.mappedRequest(null, { path, suffix: '/v1/models/unknown-slot', method: 'GET' });
    assert.equal(unknown.status, 404);
  }

  // Non-streaming Messages → Chat → Messages on unified mapped path.
  const res = await f.mappedRequest({
    model: opus,
    system: [{ type: 'text', text: 'PRIVATE_SYS', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'PRIVATE_TEXT' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'image', source: { type: 'url', url: 'https://example.invalid/pic.png' } },
    ] }],
    stop_sequences: ['END'],
    temperature: 0.2,
    top_p: 0.9,
    thinking: { type: 'enabled', budget_tokens: 64 },
    output_config: { effort: 'high' },
    metadata: { user_id: 'PRIVATE_USER' },
    service_tier: 'auto',
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-rockfox-upstream-wire'), 'chat');
  const upstream = f.calls[0];
  assert.equal(upstream.provider, 'agnes');
  assert.equal(upstream.endpoint, '/chat/completions');
  assert.equal(upstream.headers['x-rockfox-provider-account'], account);
  assert.equal(upstream.body.model, raw);
  assert.equal(upstream.body.max_tokens, 128);
  assert.deepEqual(upstream.body.stop, ['END']);
  assert.deepEqual(upstream.body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(upstream.body.reasoning_effort, undefined);
  assert.equal(upstream.body.messages[0].role, 'system');
  assert.equal(upstream.body.messages[0].content, 'PRIVATE_SYS');
  assert.equal(upstream.body.messages[1].content[1].image_url.url, 'data:image/png;base64,AAAA');
  assert.equal(upstream.body.messages[1].content[2].image_url.url, 'https://example.invalid/pic.png');

  const body = await res.json();
  assert.equal(body.type, 'message');
  assert.equal(body.model, opus);
  assert.equal(body.stop_reason, 'end_turn');
  assert.deepEqual(body.content, [{ type: 'text', text: 'PRIVATE_REPLY' }]);
  assert.deepEqual(body.usage, { input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 3 });

  const { matched } = await f.gateway.invoke('logs.list', { requestId: res.headers.get('x-request-id') });
  assert.equal(matched.clientId, 'claude');
  assert.equal(matched.clientSlot, opus);
  assert.equal(matched.model, raw);
  assert.equal(matched.providerAccount, account);
  assert.equal(matched.wire, 'messages');
  assert.equal(matched.upstreamWire, 'chat');
  assert(matched.omittedOptions.includes('cache_control'));
  assert(matched.omittedOptions.includes('metadata'));
  assert(matched.omittedOptions.includes('thinking.budget_tokens'));
  assert.doesNotMatch(JSON.stringify([matched, f.records]), /PRIVATE_/);

  // Non-streaming 1-token health probes (thinking-only or whitespace) succeed instead of throwing missing-output.
  for (const probeMsg of [{ reasoning_content: 'Ok', content: '' }, { content: ' ' }]) {
    const pf = await fixture(t, () => completion(probeMsg, 'stop', { prompt_tokens: 10, completion_tokens: 1 }));
    const pr = await pf.mappedRequest({ model: haiku, max_tokens: 1, stream: false });
    assert.equal(pr.status, 200);
    const pb = await pr.json();
    assert.equal(pb.stop_reason, 'end_turn');
    assert.equal(pb.usage.output_tokens, 1);
  }

  // Native /v1/messages stays untouched.
  const nativeRes = await fetch(`${f.gateway.url}/providers/agnes/accounts/${account}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ model: raw, max_tokens: 16, messages: [{ role: 'user', content: 'native' }] }),
  });
  assert.equal(nativeRes.status, 200);
  assert.equal(nativeRes.headers.get('x-rockfox-upstream-wire'), null);
  assert.equal(f.calls.at(-1).endpoint, '/v1/messages');
});

test('streaming Messages ↔ Chat handles thinking, parallel tools, multi-turn tool_result and usage', async t => {
  const f = await fixture(t, body => {
    if (body.messages.some(m => m.role === 'tool')) {
      return stream(sse([
        chunk({ content: 'Done' }),
        chunk({}, 'stop'),
        { choices: [], usage: { prompt_tokens: 20, completion_tokens: 3 } },
      ]) + 'data: [DONE]\n\n');
    }
    return stream(sse([
      chunk({ role: 'assistant', reasoning_content: 'PRIVATE_THOUGHT' }),
      chunk({ content: 'Checking' }),
      chunk({ tool_calls: [
        fragment(0, 'call_1', 'read_file', '{"path":'),
        fragment(1, 'call_2', 'read_file', '{"path":"b.txt"}'),
      ] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }),
      chunk({}, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 15, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 5 } } },
    ]) + 'data: [DONE]\n\n');
  });

  const tools = [{
    name: 'read_file',
    description: 'Read a file',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }];
  const first = await f.mappedRequest({
    stream: true,
    tools,
    tool_choice: { type: 'auto', disable_parallel_tool_use: false },
    thinking: { type: 'adaptive' },
  });
  assert.equal(first.status, 200);
  const trace = events(await first.text());
  assert.equal(trace[0].event, 'message_start');
  assert.equal(trace.at(-1).event, 'message_stop');
  const delta = trace.at(-2);
  assert.equal(delta.event, 'message_delta');
  assert.equal(delta.data.delta.stop_reason, 'tool_use');
  assert.deepEqual(delta.data.usage, { input_tokens: 10, output_tokens: 6, cache_read_input_tokens: 5 });

  // Verify thinking, text, and both tool_use blocks were emitted cleanly in order.
  const starts = trace.filter(e => e.event === 'content_block_start');
  assert.deepEqual(starts.map(e => e.data.content_block.type), ['thinking', 'text', 'tool_use', 'tool_use']);
  const toolBlocks = starts.slice(2).map(e => e.data.content_block);
  assert.deepEqual(toolBlocks.map(b => [b.id, b.name]), [['call_1', 'read_file'], ['call_2', 'read_file']]);

  // Multi-turn follow-up with tool_result (including is_error: true) and new user text.
  const second = await f.mappedRequest({
    stream: true,
    tools,
    thinking: { type: 'disabled' },
    messages: [
      { role: 'user', content: 'read both' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'PRIVATE_THOUGHT' },
        { type: 'text', text: 'Checking' },
        { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
        { type: 'tool_use', id: 'call_2', name: 'read_file', input: { path: 'b.txt' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_2', content: 'file B' },
        { type: 'tool_result', tool_use_id: 'call_1', content: 'missing', is_error: true },
        { type: 'text', text: 'summarize' },
      ] },
    ],
  });
  assert.equal(second.status, 200);
  const secondTrace = events(await second.text());
  assert.equal(secondTrace.at(-2).data.delta.stop_reason, 'end_turn');
  const sentMessages = f.calls[1].body.messages;
  assert.deepEqual(sentMessages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(sentMessages[1].reasoning_content, 'PRIVATE_THOUGHT');
  assert.equal(sentMessages[3].content, 'Tool error:\nmissing');
  assert.deepEqual(f.calls[1].body.chat_template_kwargs, { enable_thinking: false });
});

test('cut, truncated, or malformed Chat streams never commit tool_use or report success', async t => {
  const broken = sse([chunk({ tool_calls: [fragment(0, 'call_1', 'read_file', '{"path":')] })]);
  const cases = [
    [broken + sse([chunk({}, 'tool_calls')]) + 'data: [DONE]\n\n', 'error', 'failure'],
    [sse([chunk({ tool_calls: [fragment(0, 'call_1', 'read_file', '{"path":"a"}')] }, 'tool_calls')]), 'error', 'partial'],
    [sse([chunk({ content: 'cut' }, 'length')]) + 'data: [DONE]\n\n', 'message_stop', 'partial'],
    [sse([chunk({ content: 'filtered' }, 'content_filter')]) + 'data: [DONE]\n\n', 'message_stop', 'partial'],
    ['data: {BROKEN}\n\ndata: [DONE]\n\n', 'error', 'partial'],
  ];
  let source;
  const f = await fixture(t, () => stream(source));
  const tools = [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }];
  for (const [sample, lastEvent, expectedOutcome] of cases) {
    source = sample;
    const res = await f.mappedRequest({ stream: true, tools });
    const trace = events(await res.text());
    assert.equal(trace.at(-1).event, lastEvent);
    assert(!trace.some(e => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use'));
    if (expectedOutcome === 'partial') assert.equal(f.records.at(-1).outcome, 'partial');
    else assert.notEqual(f.records.at(-1).outcome, 'success');
  }
});

test('unsupported Messages inputs, vision denial, unknown slots, and stale catalog fail locally', async t => {
  const f = await fixture(t, () => assert.fail('must not contact upstream'));
  const tools = [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }];

  for (const body of [
    { model: 'claude-unknown-slot' },
    { max_tokens: 0 },
    { stop_sequences: ['1', '2', '3', '4', '5'] },
    { tools: [{ name: 'read_file', defer_loading: true, input_schema: { type: 'object' } }] },
    { tools, tool_choice: { type: 'tool', name: 'missing' } },
    { messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'sig' }] }] },
    { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan', content: 'x' }] }] },
    { unknown_field: true },
  ]) {
    const res = await f.mappedRequest(body);
    assert([400, 404].includes(res.status), `unexpected ${res.status} for ${JSON.stringify(body)}`);
  }

  // Vision=false model rejects image blocks locally.
  const noVisionPath = `/claude/compat/agnes/${account}/agnes-3.0-pro`;
  const imgRes = await f.mappedRequest({
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.invalid/x.png' } }] }],
  }, { path: noVisionPath });
  assert.equal(imgRes.status, 400);

  // Stale catalog rejects mapped request with 503.
  f.setStale(true);
  assert.equal((await f.mappedRequest({})).status, 503);
  f.setStale(false);

  // Disabled or missing target model rejects mapped request.
  f.setModels([]);
  assert.equal((await f.mappedRequest({})).status, 404);
  assert.equal(f.calls.length, 0);
});

test('Claude Desktop mapped configuration preview, sealed key continuity, and invalidation work end-to-end', async t => {
  let pid = null;
  const f = await fixture(t, () => completion({ content: 'OK' }), {
    gateway: {
      clientHubOptions: {
        detect: async () => ({ status: 'installed', running: !!pid, pid, startedAt: pid }),
        open: async () => {},
        restart: async () => { pid++; return { restarted: true }; },
      },
    },
  });
  const invoke = (op, args = {}) => f.gateway.invoke(`clients.${op}`, args);

  // Account-scoped Agnes defaults to multi-model mapped catalog with Flash ordered first.
  const catalogPlan = await invoke('preview', { client: 'claude', provider: 'agnes', account, launch: false });
  assert.equal(catalogPlan.mappedCatalog, true);
  assert.equal(catalogPlan.model, null);
  assert.equal(catalogPlan.modelCount, 2);
  assert.deepEqual(catalogPlan.choices, [raw, 'agnes-3.0-pro']);
  assert.deepEqual(catalogPlan.mappedSlots, [
    { name: claudeAliasName(raw), labelOverride: raw, anthropicFamilyTier: 'sonnet' },
    { name: claudeAliasName('agnes-3.0-pro'), labelOverride: 'agnes-3.0-pro', anthropicFamilyTier: 'sonnet' },
  ]);

  // Explicit single-model binding still uses 3 slots with modelCount === 1.
  const plan = await invoke('preview', { client: 'claude', provider: 'agnes', account, model: raw, launch: false });
  assert.equal(plan.model, raw);
  assert.equal(plan.mappedModel, raw);
  assert.equal(plan.modelCount, 1);
  assert.deepEqual(plan.mappedSlots, claudeSlots(raw));
  assert.deepEqual(plan.choices, [raw, 'agnes-3.0-pro']);

  await invoke('connect', { client: 'claude', planId: plan.planId, confirm: true });
  const same = await invoke('preview', { client: 'claude', model: raw, launch: false });
  assert.equal(same.unchanged, true);
  assert.equal(same.provider, 'agnes');
  assert.equal(same.account, account);
  assert.equal(same.model, raw);

  // Sealed key continuity works for mapped profile and rejects tampered toolSearchEnabled.
  const library = join(f.home, 'AppData', 'Local', 'Claude-3p', 'configLibrary');
  const meta = JSON.parse(await readFile(join(library, '_meta.json'), 'utf8'));
  const file = join(library, `${meta.appliedId}.json`);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const sealed = `__sealed__:v1:${Buffer.alloc(360, 7).toString('base64')}`;
  await writeFile(file, JSON.stringify({ ...saved, inferenceGatewayApiKey: sealed }));
  const insights = await invoke('insights');
  const row = insights.results.find(r => r.id === 'claude');
  assert.equal(row.issue, null);
  assert.equal(row.modelCount, 1);

  await writeFile(file, JSON.stringify({ ...saved, inferenceGatewayApiKey: sealed, toolSearchEnabled: true }));
  await assert.rejects(invoke('run', { client: 'claude', action: 'start', confirm: true }),
    { code: 'CLIENT_CONFIGURATION_INVALID' });

  // Restore valid sealed profile, then remove target model -> desktopAvailability reports MODEL_NOT_FOUND.
  await writeFile(file, JSON.stringify({ ...saved, inferenceGatewayApiKey: sealed }));
  f.setModels([{ id: 'agnes-3.0-pro', supported_endpoints: ['/chat/completions'] }]);
  await assert.rejects(invoke('run', { client: 'claude', action: 'start', confirm: true }),
    { code: 'MODEL_NOT_FOUND' });
  const repair = await invoke('preview', { client: 'claude', launch: false });
  assert.equal(repair.mappedCatalog, true);
  assert.deepEqual(repair.choices, ['agnes-3.0-pro']);
});

test('Zhipu mapped Claude routes forward native Messages and configure Claude Desktop with all compatible models', async t => {
  const home = await mkdtemp(join(tmpdir(), 'camp-zhipu-claude-'));
  const calls = [];
  const records = [];
  const zhipuAccount = 'key-1';
  const zhipuCatalog = [
    { id: 'glm-5.4', display_name: 'GLM-5.4', supported_endpoints: ['/responses', '/v1/messages', '/chat/completions'],
      capabilities: { supports: { streaming: true, tool_calls: true, vision: true } } },
    { id: 'glm-5.3-flash', display_name: 'GLM-5.3-Flash', supported_endpoints: ['/v1/messages', '/chat/completions'],
      capabilities: { supports: { streaming: true, tool_calls: true, vision: true } } },
    { id: 'glm-5-turbo', display_name: 'GLM-5-Turbo', supported_endpoints: ['/responses', '/chat/completions'],
      capabilities: { supports: { streaming: true, tool_calls: true, vision: false } } },
  ];
  const providers = {
    providerIds: () => ['zhipu', 'github'],
    providerDefinitions: () => [
      { id: 'zhipu', name: '智谱 GLM', shortName: '智谱 GLM', kind: 'api-key' },
      { id: 'github', name: 'GitHub Copilot', shortName: 'GitHub', kind: 'github' },
    ],
    isSupported: id => ['zhipu', 'github'].includes(id),
    providerAccountList: async provider => ({
      providerId: provider, defaultAccount: provider === 'zhipu' ? zhipuAccount : 'octocat',
      accounts: provider === 'zhipu' ? [{ id: zhipuAccount, state: 'success' }]
        : [{ login: 'octocat', state: 'success' }],
    }),
    models: async (provider, _signal, reqAccount, meta = {}) => {
      meta.providerAccount = reqAccount || (provider === 'zhipu' ? zhipuAccount : 'octocat');
      return provider === 'zhipu' ? zhipuCatalog
        : [{ id: 'claude-sonnet-4.5', supported_endpoints: ['/v1/messages'] }];
    },
    async send(provider, endpoint, body, _signal, headers) {
      calls.push({ provider, endpoint, body, headers });
      if (endpoint.startsWith('/v1/messages/count_tokens')) return Response.json({ input_tokens: 12 });
      return Response.json({
        id: 'msg_zhipu_1', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    },
  };
  const gateway = await startGateway({
    key, providers, port: 0, home, directory: home, env: {}, platform: 'win32',
    audit: async record => records.push(record),
    clientHubOptions: {
      detect: async () => ({ status: 'installed', running: false }),
      open: async () => {},
      restart: async () => ({ restarted: true }),
    },
  });
  t.after(async () => { await gateway.close(); await rm(home, { recursive: true, force: true }); });
  const invoke = (op, args = {}) => gateway.invoke(`clients.${op}`, args);

  // Scoped Zhipu preview exposes ALL Messages-capable GLM models (excluding glm-5-turbo).
  const plan = await invoke('preview', { client: 'claude', provider: 'zhipu', account: zhipuAccount, launch: false });
  assert.equal(plan.mappedCatalog, true);
  assert.equal(plan.model, null);
  assert.equal(plan.modelCount, 2);
  assert.deepEqual(plan.choices, ['glm-5.4', 'glm-5.3-flash']);
  assert.deepEqual(plan.mappedSlots, [
    { name: claudeAliasName('glm-5.4'), labelOverride: 'GLM-5.4', anthropicFamilyTier: 'sonnet' },
    { name: claudeAliasName('glm-5.3-flash'), labelOverride: 'GLM-5.3-Flash', anthropicFamilyTier: 'sonnet' },
  ]);

  await invoke('connect', { client: 'claude', planId: plan.planId, confirm: true });
  const same = await invoke('preview', { client: 'claude', launch: false });
  assert.equal(same.unchanged, true);
  assert.equal(same.provider, 'zhipu');
  assert.equal(same.account, zhipuAccount);

  // Unified route exposes both native claude-* models and aliased Zhipu models together.
  const unifiedPlan = await invoke('preview', { client: 'claude', provider: 'unified', launch: false });
  assert.equal(unifiedPlan.mappedCatalog, true);
  assert.deepEqual(unifiedPlan.choices, [
    `zhipu/${zhipuAccount}/glm-5.4`,
    `zhipu/${zhipuAccount}/glm-5.3-flash`,
    'github/octocat/claude-sonnet-4.5',
  ]);
  assert.deepEqual(unifiedPlan.mappedSlots, [
    { name: claudeAliasName(`zhipu/${zhipuAccount}/glm-5.4`), labelOverride: `GLM-5.4 (zhipu/${zhipuAccount})`, anthropicFamilyTier: 'sonnet' },
    { name: claudeAliasName(`zhipu/${zhipuAccount}/glm-5.3-flash`), labelOverride: `GLM-5.3-Flash (zhipu/${zhipuAccount})`, anthropicFamilyTier: 'sonnet' },
    { name: 'github/octocat/claude-sonnet-4.5' },
  ]);

  // Scoped catalog compat route exposes all aliased GLM models and forwards /v1/messages & count_tokens natively.
  const zhipuCatalogPath = `/providers/zhipu/accounts/${zhipuAccount}/claude/compat`;
  const catalogToken = clientKey(key, 'claude', zhipuCatalogPath);
  const modelsRes = await fetch(`${gateway.url}${zhipuCatalogPath}/v1/models`, {
    headers: { 'x-api-key': catalogToken },
  });
  assert.equal(modelsRes.status, 200);
  const listed = await modelsRes.json();
  assert.deepEqual(listed.data.map(m => [m.id, m.display_name]), [
    [claudeAliasName('glm-5.4'), 'GLM-5.4'],
    [claudeAliasName('glm-5.3-flash'), 'GLM-5.3-Flash'],
  ]);

  for (const targetId of ['glm-5.4', 'glm-5.3-flash']) {
    const msgRes = await fetch(`${gateway.url}${zhipuCatalogPath}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': catalogToken },
      body: JSON.stringify({ model: claudeAliasName(targetId), max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(msgRes.status, 200);
    assert.equal(msgRes.headers.get('x-rockfox-upstream-wire'), null);
    assert.equal(calls.at(-1).provider, 'zhipu');
    assert.equal(calls.at(-1).endpoint, '/v1/messages');
    assert.equal(calls.at(-1).body.model, targetId);
  }

  const countRes = await fetch(`${gateway.url}${zhipuCatalogPath}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': catalogToken },
    body: JSON.stringify({ model: claudeAliasName('glm-5.3-flash'), messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(countRes.status, 200);
  assert.equal((await countRes.json()).input_tokens, 12);
  assert.equal(calls.at(-1).endpoint, '/v1/messages/count_tokens');
  assert.equal(calls.at(-1).body.model, 'glm-5.3-flash');

  // Unified catalog compat route routes both aliased Zhipu and native GitHub Claude models.
  const unifiedToken = clientKey(key, 'claude', '/claude/compat');
  const unifiedZhipuRes = await fetch(`${gateway.url}/claude/compat/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': unifiedToken },
    body: JSON.stringify({ model: claudeAliasName(`zhipu/${zhipuAccount}/glm-5.3-flash`), max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(unifiedZhipuRes.status, 200);
  assert.equal(calls.at(-1).provider, 'zhipu');
  assert.equal(calls.at(-1).body.model, 'glm-5.3-flash');

  const unifiedGithubRes = await fetch(`${gateway.url}/claude/compat/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': unifiedToken },
    body: JSON.stringify({ model: 'github/octocat/claude-sonnet-4.5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(unifiedGithubRes.status, 200);
  assert.equal(calls.at(-1).provider, 'github');
  assert.equal(calls.at(-1).body.model, 'claude-sonnet-4.5');

  // Non-Messages Zhipu model (glm-5-turbo) is rejected on catalog compat route.
  const turboRes = await fetch(`${gateway.url}${zhipuCatalogPath}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': catalogToken },
    body: JSON.stringify({ model: claudeAliasName('glm-5-turbo'), max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(turboRes.status, 400);
  assert.equal(records.at(-1).code, 'MODEL_WIRE_NOT_SUPPORTED');
});

test('Claude Desktop mapping generalizes to any future non-Anthropic provider while keeping Anthropic native', () => {
  const futureModel = { id: 'deepseek-v4', supported_endpoints: ['/v1/messages'] };
  const futureUnified = {
    id: 'deepseek/key-1/deepseek-v4', catalogModelId: 'deepseek-v4',
    provider: 'deepseek', providerAccount: 'key-1', supported_endpoints: ['/v1/messages'],
  };
  assert.equal(isClaudeNativeModel(futureModel, 'deepseek'), false);
  assert.equal(supportsClaudeMapping(futureModel, 'deepseek'), true);
  assert.equal(supportsClaudeDesktop(futureModel, 'deepseek'), true);
  assert.equal(isClaudeNativeModel(futureUnified, 'unified'), false);
  assert.equal(supportsClaudeMapping(futureUnified, 'unified'), true);
  assert.equal(supportsClaudeDesktop(futureUnified, 'unified'), true);

  assert.deepEqual(parseClaudeMapping('/claude/compat/v1/messages'), {
    mode: 'catalog', path: '/claude/compat',
    targetProvider: null, targetAccount: null, raw: null,
    provider: 'unified', account: null, model: null,
  });
  assert.deepEqual(parseClaudeMapping('/providers/deepseek/accounts/key-1/claude/compat/v1/messages'), {
    mode: 'catalog', path: '/providers/deepseek/accounts/key-1/claude/compat',
    targetProvider: 'deepseek', targetAccount: 'key-1', raw: null,
    provider: 'deepseek', account: 'key-1', model: null,
  });
  assert.deepEqual(parseClaudeMapping('/claude/compat/deepseek/key-1/deepseek-v4/v1/messages'), {
    mode: 'single', path: '/claude/compat/deepseek/key-1/deepseek-v4',
    targetProvider: 'deepseek', targetAccount: 'key-1', raw: 'deepseek-v4',
    provider: 'unified', account: null, model: 'deepseek/key-1/deepseek-v4',
  });
  assert.deepEqual(parseClaudeMapping('/providers/deepseek/accounts/key-1/claude/compat/deepseek-v4/v1/messages'), {
    mode: 'single', path: '/providers/deepseek/accounts/key-1/claude/compat/deepseek-v4',
    targetProvider: 'deepseek', targetAccount: 'key-1', raw: 'deepseek-v4',
    provider: 'deepseek', account: 'key-1', model: 'deepseek-v4',
  });

  // Anthropic itself and native claude-* models remain direct/native, never mapped.
  const anthropicModel = { id: 'claude-sonnet-4-6', supported_endpoints: ['/v1/messages'] };
  const anthropicCustom = { id: 'custom-anthropic-alias', supported_endpoints: ['/v1/messages'] };
  assert.equal(isClaudeNativeModel(anthropicModel, 'anthropic'), true);
  assert.equal(supportsClaudeMapping(anthropicModel, 'anthropic'), false);
  assert.equal(isClaudeNativeModel(anthropicCustom, 'anthropic'), true);
  assert.equal(supportsClaudeMapping(anthropicCustom, 'anthropic'), false);
  assert.equal(parseClaudeMapping('/claude/compat/anthropic/key-1/claude-sonnet-4-6/v1/messages'), null);
  assert.equal(parseClaudeMapping('/providers/anthropic/accounts/key-1/claude/compat/claude-sonnet-4-6/v1/messages'), null);
  assert.equal(parseClaudeMapping('/providers/anthropic/accounts/key-1/claude/compat/v1/messages'), null);

  assert.equal(isClaudeNativeModel(anthropicModel, 'github-personal'), true);
  assert.equal(supportsClaudeMapping(anthropicModel, 'github-personal'), false);
});
