import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { request as httpRequest } from 'node:http';
import { startGateway } from '../server.mjs';
import { createAudit, ProxyError } from '../state.mjs';

const key = 'local-test-key';
const messages = 'event: message_start\ndata: {"type":"message_start"}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const responses = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
const chat = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rockfox-camp-test-'));
  const records = [];
  const calls = [];
  const persist = await createAudit(directory);
  const providers = {
    models: async provider => [{ id: `${provider}-model` }, { id: 'claude-test', supported_endpoints: ['/v1/messages'] }],
    send: async (...args) => {
      calls.push(args);
      return new Response(JSON.stringify({ output: [], content: [{ type: 'text', text: 'OK' }] }),
        { headers: { 'content-type': 'application/json' } });
    },
    ...options.providers,
  };
  const gateway = await startGateway({
    key, providers, port: 0,
    audit: async record => { records.push(record); await persist(record); },
    ...options, providers,
  });
  t.after(async () => { await gateway.close(); await rm(directory, { recursive: true, force: true }); });
  const request = (path, body, headers = {}, extra = {}) => fetch(`${gateway.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), ...extra,
  });
  return { gateway, request, records, calls, directory };
}

test('health and model discovery preserve provider identities and Messages-only gateway inventory', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/health')).status, 200);
  const mixed = await (await f.request('/v1/models')).json();
  assert.deepEqual(mixed.data.map(m => m.id), ['github/github-model', 'github/claude-test', 'm365/m365-model', 'm365/claude-test']);
  const scoped = await (await f.request('/m365/v1/models')).json();
  assert.equal(scoped.data[0].id, 'm365-model');
  const claude = await (await f.request('/m365/claude/v1/models')).json();
  assert.deepEqual(claude.data.map(m => m.id), ['claude-test']);
  assert.equal(claude.has_more, false);
  const first = await (await f.request('/github/v1/models?limit=1')).json();
  assert.equal(first.data.length, 1);
  assert.equal(first.has_more, true);
  const second = await (await f.request(`/github/v1/models?after_id=${first.last_id}&limit=1000`)).json();
  assert.equal(second.data[0].id, 'claude-test');
  const before = await (await f.request('/github/v1/models?before_id=claude-test')).json();
  assert.equal(before.data[0].id, 'github-model');
  for (const query of ['limit=0', 'limit=1001', 'limit=x', 'limit=1&limit=2', 'unknown=1',
    'after_id=bad', 'after_id=a&before_id=b']) {
    assert.equal((await f.request(`/github/v1/models?${query}`)).status, query === 'unknown=1' ? 404 : 400);
  }
});

test('Anthropic SDK beta model retrieval validates the exact scoped live model before inference', async t => {
  const f = await fixture(t);
  const list = await f.request('/m365/claude/v1/models?beta=true&limit=1000');
  assert.equal(list.status, 200);
  const model = await f.request('/m365/claude/v1/models/claude-test?beta=true');
  assert.equal(model.status, 200);
  assert.equal((await model.json()).id, 'claude-test');
  assert.equal((await f.request('/m365/claude/v1/models/m365-model?beta=true')).status, 404);
  assert.equal((await f.request('/m365/claude/v1/models/not-present?beta=true')).status, 404);
  assert.equal((await f.request('/v1/models/claude-test?beta=true')).status, 400);
  assert.equal((await f.request('/m365/claude/v1/models?beta=false')).status, 400);
  assert.equal((await f.request('/m365/claude/v1/models?beta=true&beta=true')).status, 400);
  assert.equal((await f.request('/m365/v1/responses?beta=true', { model: 'gpt-test' })).status, 400);
  const result = await f.request('/m365/claude/v1/messages?beta=true', { model: 'claude-test' },
    { 'anthropic-beta': 'test-beta' });
  assert.equal(result.status, 200);
  assert.equal(f.calls.at(-1)[1], '/v1/messages?beta=true');
  assert.equal(f.calls.at(-1)[4]['anthropic-beta'], 'test-beta');
  assert(f.records.some(record => record.action === 'model' && record.outcome === 'success'));
});

test('native wires and request bodies pass through without lossy conversion', async t => {
  const f = await fixture(t);
  for (const [path, endpoint] of [
    ['chat/completions', '/chat/completions'], ['responses', '/responses'],
    ['responses/compact', '/responses/compact'], ['messages', '/v1/messages'],
    ['messages/count_tokens', '/v1/messages/count_tokens'],
  ]) {
    const body = { model: 'm365/claude-test', messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', data: 'PRIVATE_IMAGE' } },
    ] }], tools: [{ name: 'tool', input_schema: { type: 'object' } }], stream: false,
    system: [{ type: 'text', text: 'PRIVATE_PROMPT', cache_control: { type: 'ephemeral' } }] };
    const result = await f.request(`/v1/${path}`, body, { 'anthropic-beta': 'test-beta' });
    assert.equal(result.status, 200);
    const [owner, route, forwarded, , headers] = f.calls.at(-1);
    assert.equal(owner, 'm365');
    assert.equal(route, endpoint);
    assert.deepEqual(forwarded, { ...body, model: 'claude-test' });
    assert.equal(headers['anthropic-beta'], 'test-beta');
  }
});

test('account-scoped routes pin GitHub inference and record the exact selected account', async t => {
  const f = await fixture(t);
  const result = await f.request(
    '/github/accounts/work-account/v1/responses',
    { model: 'gpt-test', stream: false },
  );
  assert.equal(result.status, 200);
  assert.equal(f.records.at(-1).githubAccount, 'work-account');
  assert.equal(f.calls.at(-1)[4]['x-rockfox-github-account'], 'work-account');

  const header = await f.request('/github/v1/responses', { model: 'gpt-test' }, {
    'x-rockfox-github-account': 'personal',
  });
  assert.equal(header.status, 200);
  assert.equal(f.records.at(-1).githubAccount, 'personal');

  const ambiguous = await f.request('/github/accounts/work-account/v1/responses',
    { model: 'gpt-test' }, { 'x-rockfox-github-account': 'personal' });
  assert.equal(ambiguous.status, 400);
  assert.equal((await ambiguous.json()).error.code, 'AMBIGUOUS_GITHUB_ACCOUNT');
});

test('unified catalog groups every GitHub account and keeps default aliases', async t => {
  const seenAccounts = [];
  const f = await fixture(t, { providers: {
    isSupported: provider => provider === 'github',
    githubAccountList: async () => ({
      host: 'github.com',
      defaultAccount: 'personal',
      activeAccount: 'personal',
      accounts: [
        { login: 'personal', state: 'success' },
        { login: 'work_account', state: 'success' },
      ],
    }),
    models: async (_provider, _signal, account) => {
      seenAccounts.push(account);
      return [{ id: `model-${account}`, display_name: `Model ${account}`,
        supported_endpoints: ['/responses'] }];
    },
    send: async (...args) => {
      f.calls.push(args);
      return Response.json({ output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    },
  } });
  const response = await (await f.request('/v1/models')).json();
  assert.deepEqual(response.data.map(model => model.id), [
    'github/personal/model-personal',
    'github/model-personal',
    'github/work_account/model-work_account',
  ]);
  assert.equal(response.data[0].group, 'github/personal');
  assert.equal(response.data[1].isDefaultAlias, true);
  assert.deepEqual(seenAccounts, ['personal', 'work_account']);

  const inference = await f.request('/v1/responses', {
    model: 'github/work_account/model-work_account',
    stream: false,
  });
  assert.equal(inference.status, 200);
  assert.equal(f.records.at(-1).githubAccount, 'work_account');
  assert.equal(f.calls.at(-1)[4]['x-rockfox-github-account'], 'work_account');
  assert.equal(f.calls.at(-1)[2].model, 'model-work_account');
});

test('unified discovery keeps accessible providers when one account is policy-blocked', async t => {
  const f = await fixture(t, { providers: {
    providerIds: () => ['microsoft-ghe', 'msft-ghe'],
    providerDefinitions: () => [
      { id: 'microsoft-ghe', kind: 'github', name: 'Microsoft GHE', shortName: 'Microsoft GHE' },
      { id: 'msft-ghe', kind: 'github', name: 'MSFT GHE', shortName: 'MSFT GHE' },
    ],
    isSupported: provider => ['microsoft-ghe', 'msft-ghe'].includes(provider),
    providerAccountList: async provider => ({
      providerId: provider,
      name: provider,
      shortName: provider,
      defaultAccount: 'same-login',
      accounts: [{ login: 'same-login', state: 'success' }],
      unassignedAccounts: [],
    }),
    models: async provider => {
      if (provider === 'microsoft-ghe') {
        throw new ProxyError('COPILOT_FEATURE_NOT_AUTHORIZED', 403);
      }
      return [{ id: 'gpt-test', supported_endpoints: ['/responses'] }];
    },
  } });
  const response = await f.request('/v1/models');
  assert.equal(response.status, 200);
  const catalog = await response.json();
  assert.equal(catalog.partial, true);
  assert(catalog.data.some(model =>
    model.id === 'msft-ghe/same-login/gpt-test'));
  assert(!catalog.data.some(model => model.provider === 'microsoft-ghe'));
  assert.deepEqual(catalog.errors, [{
    provider: 'microsoft-ghe',
    providerAccount: 'same-login',
    code: 'COPILOT_FEATURE_NOT_AUTHORIZED',
    status: 403,
  }]);
});

test('admission rejects credentials, origins, routes, ambiguous models and oversized bodies', async t => {
  const f = await fixture(t, { maximum: 100 });
  const cases = [
    ['/health', undefined, { Authorization: 'Bearer wrong' }, 401],
    ['/health', undefined, { Origin: 'https://untrusted.example' }, 403],
    ['/health?key=private', undefined, {}, 404],
    ['/github/v1/responses', { model: 'gpt-test' }, { 'Content-Type': 'text/plain' }, 415],
    ['/github/v1/responses', {}, {}, 400],
    ['/v1/responses', { model: 'gpt-test' }, {}, 400],
    ['/github/v1/responses', { model: 'm365/gpt-test' }, {}, 400],
    ['/github/claude/v1/messages', { model: 'gpt-test' }, {}, 400],
    ['/github/v1/responses', { model: 'gpt-test', input: 'x'.repeat(200) }, {}, 413],
  ];
  for (const [path, body, headers, status] of cases) assert.equal((await f.request(path, body, headers)).status, status, path);
  const invalidHost = await new Promise((resolve, reject) => {
    const req = httpRequest(`${f.gateway.url}/health`, { headers: { Host: 'evil.example', Authorization: `Bearer ${key}` } },
      res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(invalidHost, 403);
  assert.equal(f.calls.length, 0);
  const apiKey = await fetch(`${f.gateway.url}/health`, { headers: { 'x-api-key': key } });
  assert.equal(apiKey.status, 200);
  const malformed = await f.request('/github/v1/responses', {}, {}, { body: '{' });
  assert.equal(malformed.status, 400);
});

test('inference rejects oversized model identifiers before upstream admission', async t => {
  const f = await fixture(t);
  const response = await f.request('/github/v1/responses', { model: 'x'.repeat(201) });
  assert.equal(response.status, 400);
  assert.equal(f.calls.length, 0);
});

test('native SSE bytes remain intact across split UTF-8/CRLF frames and completion is required', async t => {
  for (const [route, text] of [['messages', messages], ['responses', responses], ['chat/completions', chat]]) {
    await t.test(route, async t => {
      const source = `: keepalive\r\n\r\ndata: {"text":"你好"}\r\n\r\n${text}`;
      const encoded = Buffer.from(source);
      const f = await fixture(t, { providers: { send: async () => new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < encoded.length; i += 3) controller.enqueue(encoded.subarray(i, i + 3));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } }) } });
      const result = await f.request(`/github/v1/${route}`, { model: 'claude-test', stream: true });
      assert.equal(await result.text(), source);
      assert.equal(f.records.at(-1).outcome, 'success');
    });
  }
});

test('successful native responses record normalized usage without prompts or response text', async t => {
  for (const [route, source, expected] of [
    ['responses',
      'data: {"type":"response.output_text.delta","delta":"PRIVATE_OUTPUT"}\n\n'
      + 'data: {"type":"response.completed","response":{"usage":'
      + '{"input_tokens":100,"input_tokens_details":{"cached_tokens":40},'
      + '"output_tokens":20,"output_tokens_details":{"reasoning_tokens":5},"total_tokens":120}}}\n\n',
      { inputTokens: 100, outputTokens: 20, cachedTokens: 40, reasoningTokens: 5, totalTokens: 120 }],
    ['messages',
      'data: {"type":"message_start","message":{"usage":'
      + '{"input_tokens":80,"cache_read_input_tokens":30,"cache_creation_input_tokens":4}}}\n\n'
      + 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"PRIVATE_OUTPUT"}}\n\n'
      + 'data: {"type":"message_delta","usage":{"output_tokens":12}}\n\n'
      + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      { inputTokens: 80, outputTokens: 12, cachedTokens: 30, cacheWriteTokens: 4, totalTokens: 92 }],
    ['chat/completions',
      'data: {"choices":[{"delta":{"content":"PRIVATE_OUTPUT"}}]}\n\n'
      + 'data: {"choices":[],"usage":{"prompt_tokens":60,"completion_tokens":8,"total_tokens":68,'
      + '"prompt_tokens_details":{"cached_tokens":20}}}\n\n'
      + 'data: [DONE]\n\n',
      { inputTokens: 60, outputTokens: 8, cachedTokens: 20, totalTokens: 68 }],
  ]) {
    await t.test(route, async t => {
      const f = await fixture(t, { providers: {
        send: async () => new Response(source, { headers: { 'content-type': 'text/event-stream' } }),
      } });
      const response = await f.request(`/github/v1/${route}`, {
        model: 'usage-test', stream: true, input: 'PRIVATE_PROMPT',
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }],
      });
      assert.equal(response.status, 200);
      await response.text();
      const terminal = f.records.at(-1);
      assert.equal(terminal.outcome, 'success');
      assert.equal(terminal.model, 'usage-test');
      assert.equal(terminal.stream, true);
      assert.deepEqual(terminal.usage, expected);
      assert(Number.isFinite(terminal.firstTokenMs));
      assert(!JSON.stringify(terminal).includes('PRIVATE_PROMPT'));
      assert(!JSON.stringify(terminal).includes('PRIVATE_OUTPUT'));
    });
  }
});

test('nonstreaming Responses records usage metadata from the upstream document', async t => {
  const f = await fixture(t, { providers: {
    send: async () => Response.json({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
      usage: { input_tokens: 11, output_tokens: 5, total_tokens: 16 },
    }),
  } });
  const response = await f.request('/github/v1/responses', {
    model: 'gpt-usage', input: 'PRIVATE_PROMPT', stream: false,
  });
  assert.equal(response.status, 200);
  await response.json();
  assert.deepEqual(f.records.at(-1).usage, {
    inputTokens: 11, outputTokens: 5, totalTokens: 16,
  });
  assert.equal(f.records.at(-1).model, 'gpt-usage');
  assert(!JSON.stringify(f.records.at(-1)).includes('PRIVATE_PROMPT'));
});

test('upstream HTTP, JSON, domain and incomplete-stream failures are not success-shaped', async t => {
  const cases = [
    [() => new Response('PRIVATE_ERROR', { status: 429 }), false, 'UPSTREAM_REJECTED', 429],
    [() => new Response('bad json'), false, 'INVALID_UPSTREAM_JSON', 502],
    [() => new Response('{"error":{"message":"PRIVATE_ERROR"}}'), false, 'UPSTREAM_DOMAIN_FAILURE', 502],
    [() => new Response('{"status":"incomplete"}'), false, 'UPSTREAM_DOMAIN_FAILURE', 502],
    [() => new Response('{}'), true, 'EXPECTED_EVENT_STREAM', 502],
  ];
  for (const [send, stream, code, status] of cases) {
    await t.test(code, async t => {
      const f = await fixture(t, { providers: { send } });
      const response = await f.request('/github/v1/responses', { model: 'gpt-test', stream });
      assert.equal(response.status, status);
      assert.equal((await response.json()).error.code, code);
      assert.equal(f.records.at(-1).outcome, 'failure');
    });
  }
  for (const [source, code] of [
    ['data: {"type":"response.output_text.delta","delta":"PRIVATE_OUTPUT"}\n\n', 'INCOMPLETE_UPSTREAM_STREAM'],
    ['data: {"type":"response.failed","error":{"message":"PRIVATE_ERROR"}}\n\n', 'UPSTREAM_DOMAIN_FAILURE'],
    ['data: {"type":"response.completed","response":{"status":"incomplete"}}\n\n', 'UPSTREAM_DOMAIN_FAILURE'],
    ['data: null\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n', 'UPSTREAM_DOMAIN_FAILURE'],
    ['data: []\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n', 'UPSTREAM_DOMAIN_FAILURE'],
  ]) {
    await t.test(code, async t => {
      const f = await fixture(t, { providers: { send: async () => new Response(source, {
        headers: { 'content-type': 'text/event-stream' },
      }) } });
      try {
        const response = await f.request('/github/v1/responses', { model: 'gpt-test', stream: true });
        await response.text();
        assert.fail('Truncated stream must fail');
      } catch (error) { assert.notEqual(error.code, 'ERR_ASSERTION'); }
      assert.equal(f.records.at(-1).code, code);
      assert.equal(f.records.at(-1).outcome, 'partial');
    });
  }
});

test('complete and unfinished SSE events both enforce the byte bound', async t => {
  for (const suffix of ['', '\n\n']) {
    await t.test(suffix ? 'complete frame' : 'unfinished frame', async t => {
      const f = await fixture(t, { maximum: 100, providers: {
        send: async () => new Response(`data: ${'x'.repeat(200)}${suffix}`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      } });
      await assert.rejects(async () => {
        const response = await f.request('/github/v1/responses', { model: 'gpt-test', stream: true });
        await response.text();
      });
      assert.equal(f.records.at(-1).code, 'STREAM_EVENT_TOO_LARGE');
      assert.equal(f.records.at(-1).outcome, 'partial');
    });
  }
});

test('timeouts, concurrent admission and client cancellation retain isolated persisted outcomes', async t => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { timeoutMs: 200, maximumConcurrent: 1, providers: {
    send: async (_provider, _endpoint, _body, signal) => {
      entered();
      await delay(5000, undefined, { signal });
    },
  } });
  const pending = f.request('/github/v1/responses', { model: 'gpt-test' });
  await started;
  assert.equal((await f.request('/health')).status, 429);
  assert.equal((await pending).status, 504);
  const abort = new AbortController();
  const cancelled = f.request('/m365/v1/messages', { model: 'claude-test' }, {}, { signal: abort.signal });
  await delay(30);
  abort.abort();
  await assert.rejects(cancelled);
  await delay(30);
  await f.gateway.close();
  const records = (await readFile(join(f.directory, 'gateway.log'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert(records.some(record => record.outcome === 'timeout' && record.phase === 'upstream'));
  assert(records.some(record => record.outcome === 'cancelled'));
  assert.equal(new Set(records.map(record => record.id)).size, records.length);
  assert(!JSON.stringify(records).includes(key));
});

test('persisted diagnostics omit request/response secrets and catalog errors remain explicit', async t => {
  const f = await fixture(t, { providers: { models: async () => { throw new Error('PRIVATE_ERROR'); } } });
  assert.equal((await f.request('/v1/models')).status, 502);
  await f.request('/github/v1/messages', { model: 'claude-test', input: 'PRIVATE_PROMPT' });
  await f.gateway.close();
  const text = await readFile(join(f.directory, 'gateway.log'), 'utf8');
  for (const secret of ['PRIVATE_ERROR', 'PRIVATE_PROMPT', key]) assert(!text.includes(secret));
  assert(text.includes('PROXY_OPERATION_FAILED'));
});

test('upstream rejection exposes only allowlisted parameter names and fixed classifications', async t => {
  const f = await fixture(t, { providers: {
    send: async () => Response.json({ error: {
      type: 'invalid_request_error',
      message: 'PRIVATE_PROMPT: output_config.effort is not supported. PRIVATE_UPSTREAM_TOKEN',
    } }, { status: 400 }),
  } });
  const response = await f.request('/m365/claude/v1/messages?beta=true', { model: 'claude-test' });
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.upstreamCode, 'invalid_request_error');
  assert.deepEqual(body.error.parameters, ['output_config', 'effort']);
  assert(body.error.message.includes('unsupported-parameter'));
  await f.gateway.close();
  const log = await readFile(join(f.directory, 'gateway.log'), 'utf8');
  for (const secret of ['PRIVATE_PROMPT', 'PRIVATE_UPSTREAM_TOKEN']) {
    assert(!JSON.stringify(body).includes(secret));
    assert(!log.includes(secret));
  }
});

test('only the explicitly selected M365 Desktop route adapts 1h cache TTL and records its count', async t => {
  const f = await fixture(t);
  const body = { model: 'claude-test', cache_control: { type: 'ephemeral', ttl: '1h' },
    messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }] };
  for (const route of ['/m365/claude/v1/messages?beta=true', '/m365/v1/messages', '/github/claude/v1/messages']) {
    assert.equal((await f.request(route, body)).status, 200);
    const desktop = route.startsWith('/m365/claude/');
    assert.equal(f.calls.at(-1)[2].cache_control.ttl, desktop ? '5m' : '1h');
    assert.equal(f.records.at(-1).cacheTtlAdaptations, desktop ? 1 : undefined);
  }
});

test('application-policy rejections surface safe policy codes without exposing raw body text', async t => {
  for (const [code, payload] of [
    ['access_blocked', { error: { code: 'access_blocked', message: 'PRIVATE_POLICY_TEXT', type: 'invalid_request_error' } }],
    ['copilot_cli_entra_access_disabled', { code: 'copilot_cli_entra_access_disabled', message: 'PRIVATE_POLICY_TEXT' }],
  ]) {
    await t.test(code, async t => {
      const f = await fixture(t, { providers: {
        send: async () => Response.json(payload, { status: 403 }),
      } });
      const response = await f.request('/m365/claude/v1/messages?beta=true', { model: 'claude-test' });
      const body = await response.json();
      assert.equal(response.status, 403);
      assert.equal(body.error.upstreamCode, code);
      assert.equal(body.error.reason, 'application-policy');
      assert(body.error.message.includes('blocked model access for this application by policy'));
      assert(body.error.message.includes(code));
      await f.gateway.close();
      const log = await readFile(join(f.directory, 'gateway.log'), 'utf8');
      assert(!JSON.stringify(body).includes('PRIVATE_POLICY_TEXT'));
      assert(!log.includes('PRIVATE_POLICY_TEXT'));
      assert.equal(f.records.at(-1).upstreamCode, code);
      assert.equal(f.records.at(-1).reason, 'application-policy');
    });
  }
});

test('unsupported M365 platform omits M365 from health/mixed discovery and rejects M365 routes before upstream calls', async t => {
  let m365Touched = false;
  const f = await fixture(t, { providers: {
    isSupported: provider => provider === 'github',
    models: async provider => {
      if (provider === 'm365') m365Touched = true;
      return [{ id: `${provider}-model` }];
    },
    send: async provider => {
      if (provider === 'm365') m365Touched = true;
      return Response.json({ content: [{ type: 'text', text: 'OK' }] });
    },
  } });
  const health = await (await f.request('/health')).json();
  assert.deepEqual(health.providers, ['github']);
  const mixed = await (await f.request('/v1/models')).json();
  assert.deepEqual(mixed.data.map(m => m.id), ['github/github-model']);
  for (const [path, body] of [
    ['/m365/v1/models', undefined],
    ['/m365/claude/v1/models', undefined],
    ['/m365/claude/v1/models/claude-test?beta=true', undefined],
    ['/m365/claude/v1/messages', { model: 'claude-test', messages: [] }],
    ['/v1/messages', { model: 'm365/claude-test', messages: [] }],
  ]) {
    const response = await f.request(path, body);
    const payload = await response.json();
    assert.equal(response.status, 503, path);
    assert.equal(payload.error.code, 'M365_PROVIDER_DISABLED');
    assert(payload.error.message.includes('unavailable on this platform'));
  }
  assert.equal(m365Touched, false);
  assert(f.records.some(r => r.code === 'M365_PROVIDER_DISABLED' && r.status === 503));
});

test('models classify into Chat/Embedding/Image/Decision/Others and expose separate endpoints', async t => {
  const f = await fixture(t, { providers: {
    isSupported: provider => provider === 'github',
    models: async () => [
      { id: 'gpt-6.1-sol', capabilities: { type: 'chat' }, supported_endpoints: ['/responses'] },
      { id: 'text-embedding-3-small', capabilities: { type: 'embeddings' }, supported_endpoints: [] },
      { id: 'gpt-image-2.5-flare', capabilities: { type: 'image' }, supported_endpoints: ['/v1/images/generations', '/v1/images/edits'] },
      { id: 'gpt-6-luna-decisions', capabilities: { type: 'decisions' }, supported_endpoints: ['/v1/decisions'] },
      { id: 'microsoft-decision-1', capabilities: { type: 'decisions' }, supported_endpoints: ['/v1/systemone'] },
      { id: 'gpt-3.5-turbo', capabilities: { type: 'chat' }, supported_endpoints: [] },
    ],
  } });

  const external = await (await f.request('/github/v1/models')).json();
  assert.deepEqual(
    external.data.map(m => [m.id, m.category]),
    [
      ['gpt-6.1-sol', 'chat'],
      ['text-embedding-3-small', 'embedding'],
      ['gpt-image-2.5-flare', 'image'],
      ['gpt-6-luna-decisions', 'decision'],
      ['microsoft-decision-1', 'decision'],
    ],
  );

  const withOthers = await (await f.request('/github/v1/models?include_others=true')).json();
  assert(withOthers.data.some(m => m.id === 'gpt-3.5-turbo' && m.category === 'others'));

  const onlyDecision = await (await f.request('/github/v1/models?category=decision')).json();
  assert.deepEqual(onlyDecision.data.map(m => m.id), ['gpt-6-luna-decisions', 'microsoft-decision-1']);

  for (const [route, upstream, model] of [
    ['/v1/embeddings', '/embeddings', 'github/text-embedding-3-small'],
    ['/v1/images/generations', '/v1/images/generations', 'github/gpt-image-2.5-flare'],
    ['/v1/images/edits', '/v1/images/edits', 'github/gpt-image-2.5-flare'],
    ['/v1/decisions', '/v1/decisions', 'github/gpt-6-luna-decisions'],
    ['/v1/systemone', '/v1/systemone', 'github/microsoft-decision-1'],
  ]) {
    const res = await f.request(route, { model, input: ['hello'] });
    assert.equal(res.status, 200, route);
    assert.equal(f.calls.at(-1)[1], upstream);
  }
});
