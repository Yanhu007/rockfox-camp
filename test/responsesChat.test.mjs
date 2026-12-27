import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientKey } from '../clientIdentity.mjs';
import { startGateway } from '../server.mjs';

const key = 'local-fixture';
const model = 'agnes-3.0-flash';
const scoped = '/providers/agnes/accounts/fixture/v1/responses';
const fn = name => ({ type: 'function', name, strict: false, parameters: {
  type: 'object', properties: { key: { type: 'string', description: 'PRIVATE_SCHEMA' } },
} });
const group = name => ({ type: 'namespace', name, tools: [fn('lookup')] });
const web = { type: 'web_search', external_web_access: false };
const tools = [fn('lookup'), group('alpha'), group('beta'), web];
const chunk = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const fragment = (index, id, name, args) => ({ index, id, type: 'function', function: { name, arguments: args } });
const sse = values => values.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join('');
const stream = source => new Response(source, { headers: { 'Content-Type': 'text/event-stream' } });
const events = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
const completion = (message, finish_reason = 'stop', usage) => Response.json({
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }], usage,
});

async function fixture(t, send, options) {
  const home = await mkdtemp(join(tmpdir(), 'camp-responses-'));
  const calls = [];
  const records = [];
  const providers = {
    providerIds: () => ['agnes', 'github', 'm365'],
    providerAccountList: async () => ({ accounts: [{ id: 'fixture' }] }),
    async send(provider, endpoint, body, signal, headers) {
      calls.push({ provider, endpoint, body, headers });
      return send(body, signal);
    },
  };
  const gateway = await startGateway({ key, providers, port: 0, home, directory: home, env: {},
    audit: async record => records.push(record), ...options });
  t.after(async () => { await gateway.close(); await rm(home, { recursive: true, force: true }); });
  const request = (body, path = scoped, client = 'codex') => fetch(gateway.url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'codex',
      'X-Rockfox-Relay': 'codex', 'X-Rockfox-Source': 'admin',
      Authorization: `Bearer ${client ? clientKey(key, client) : key}` },
    body: JSON.stringify({ model, input: 'PRIVATE_PROMPT', ...body }),
  });
  return { request, calls, records, gateway };
}

test('only authenticated Codex → Agnes Responses changes wire; route, usage and search notice survive diagnostics', async t => {
  const f = await fixture(t, () => completion({ content: 'PRIVATE_ANSWER' }, 'stop',
    { prompt_tokens: 4, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } }));
  const full = `agnes/fixture/${model}`;
  const request = { model: full, tools, tool_choice: 'auto', parallel_tool_calls: true,
    max_output_tokens: 40, instructions: 'PRIVATE_SYSTEM', store: false,
    prompt_cache_key: 'PRIVATE_CACHE', client_metadata: { id: 'PRIVATE_CLIENT' }, include: ['reasoning.encrypted_content'],
    input: [{ role: 'developer', content: [{ type: 'input_text', text: 'PRIVATE_RULE' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'PRIVATE_PROMPT' },
        { type: 'input_image', image_url: 'https://example.invalid/PRIVATE_IMAGE', detail: 'high' }] }] };
  const result = await f.request(request, '/v1/responses');
  assert.equal(result.status, 200);
  const first = f.calls[0];
  assert.equal(first.provider, 'agnes');
  assert.equal(first.endpoint, '/chat/completions');
  assert.equal(first.headers['x-rockfox-provider-account'], 'fixture');
  assert.equal(first.headers.authorization, undefined);
  assert.equal(first.body.model, model);
  assert.equal(first.body.max_tokens, 40);
  assert.equal(first.body.parallel_tool_calls, true);
  assert.deepEqual(first.body.messages, [
    { role: 'system', content: 'PRIVATE_SYSTEM' }, { role: 'system', content: 'PRIVATE_RULE' },
    { role: 'user', content: [{ type: 'text', text: 'PRIVATE_PROMPT' },
      { type: 'image_url', image_url: { url: 'https://example.invalid/PRIVATE_IMAGE', detail: 'high' } }] },
  ]);
  assert.equal(first.body.tools.length, 3);
  assert(first.body.tools.every(tool => tool.type === 'function'));
  assert.deepEqual(first.body.tools[1].function.parameters, fn('lookup').parameters);
  assert.doesNotMatch(JSON.stringify(first.body), /web_search|PRIVATE_CACHE|PRIVATE_CLIENT|encrypted_content/);
  assert.equal(result.headers.get('x-rockfox-disabled-tools'), 'web_search');
  const value = await result.json();
  assert.equal(value.object, 'response');
  assert.equal(value.model, full);
  assert.equal(value.status, 'completed');
  assert.equal(value.output[0].content[0].text, 'PRIVATE_ANSWER');
  assert.equal(value.usage.total_tokens, 6);
  const { matched } = await f.gateway.invoke('logs.list', { requestId: result.headers.get('x-request-id') });
  assert.equal(matched.requestSource, 'client');
  assert.equal(matched.clientId, 'codex');
  assert.equal(matched.providerAccount, 'fixture');
  assert.equal(matched.wire, 'responses');
  assert.equal(matched.upstreamWire, 'chat');
  assert.equal(matched.webSearchDisabled, true);
  assert.deepEqual(matched.omittedOptions.sort(), ['client_metadata', 'prompt_cache_key', 'reasoning.encrypted_content']);
  assert.equal(matched.usage.cachedTokens, 1);
  assert.doesNotMatch(JSON.stringify([matched, f.records]), /PRIVATE_|lookup|local-fixture/);

  for (const [path, client] of [[scoped, null], [scoped, 'vscode'], ['/github/v1/responses', 'codex'],
    ['/m365/v1/responses', 'codex'], [`${scoped}/compact`, 'codex']]) {
    const res = await f.request({ tools }, path, client);
    assert.equal(res.headers.get('x-rockfox-disabled-tools'), null);
    assert.deepEqual(f.calls.at(-1).body, { model, input: 'PRIVATE_PROMPT', tools });
    assert.equal(f.calls.at(-1).endpoint, path.endsWith('/compact') ? '/responses/compact' : '/responses');
    assert.equal(f.records.at(-1).upstreamWire, undefined);
    await res.body.cancel();
  }
});

test('interleaved tool arguments, namespaces and IDs survive split SSE and the next Chat turn', async t => {
  const f = await fixture(t, body => {
    if (body.messages?.some(m => m.role === 'tool')) return completion({ content: 'OK' });
    const [a, b] = body.tools.slice(1).map(tool => tool.function.name);
    const data = Buffer.from(': ping\r\n\r\n' + sse([
      chunk({ role: 'assistant', reasoning_content: 'PRIVATE_REASON' }),
      chunk({ content: '先查询' }),
      chunk({ tool_calls: [fragment(0, 'call_A', a, '{"key":"'), fragment(1, 'call_B', b, '{"key":"')] }),
      chunk({ tool_calls: [{ index: 1, function: { arguments: '乙"}' } }, { index: 0, function: { arguments: '甲"}' } }] }),
      chunk({}, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 11, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } },
    ]) + 'data: [DONE]\r\n\r\n');
    return stream(new ReadableStream({ start(controller) {
      for (let i = 0; i < data.length; i += 2) controller.enqueue(data.subarray(i, i + 2));
      controller.close();
    } }));
  });
  const first = await f.request({ tools, stream: true, tool_choice: 'auto', parallel_tool_calls: true });
  assert.equal(first.status, 200);
  const trace = events(await first.text());
  assert.equal(trace[0].type, 'response.created');
  assert.deepEqual(trace.map(e => e.sequence_number), trace.map((_, i) => i));
  assert.equal(trace.at(-1).type, 'response.completed');
  const response = trace.at(-1).response;
  assert.equal(response.id, trace[0].response.id);
  assert.equal(response.usage.total_tokens, 15);
  assert.equal(response.usage.output_tokens_details.reasoning_tokens, 2);
  assert.deepEqual(response.output.map(i => i.type), ['reasoning', 'message', 'function_call', 'function_call']);
  assert.equal(response.output[1].content[0].text, '先查询');
  assert.equal(new Set(response.output.map(i => i.id)).size, 4);
  for (const [index, namespace, id, text] of [[2, 'alpha', 'call_A', '甲'], [3, 'beta', 'call_B', '乙']]) {
    const call = response.output[index];
    assert.deepEqual([call.namespace, call.name, call.call_id], [namespace, 'lookup', id]);
    assert.equal(JSON.parse(call.arguments).key, text);
    const deltas = trace.filter(e => e.type === 'response.function_call_arguments.delta' && e.output_index === index);
    assert(deltas.every(e => e.item_id === call.id));
    assert.equal(deltas.map(d => d.delta).join(''), call.arguments);
    assert.deepEqual(trace.find(e => e.type === 'response.output_item.done' && e.output_index === index).item, call);
  }
  assert.equal(f.records[0].outcome, 'success');
  assert.equal(f.records[0].usage.reasoningTokens, 2);
  assert(Number.isFinite(f.records[0].firstTokenMs));
  const input = [{ role: 'user', content: 'PRIVATE_PROMPT' }, ...response.output,
    { type: 'function_call_output', call_id: 'call_B', output: [{ type: 'input_text', text: 'PRIVATE_B' }] },
    { type: 'function_call_output', call_id: 'call_A', output: 'PRIVATE_A' }];
  const next = await f.request({ tools, input });
  assert.equal((await next.json()).output[0].content[0].text, 'OK');
  const { messages } = f.calls[1].body;
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool']);
  assert.equal(messages[1].reasoning_content, 'PRIVATE_REASON');
  assert.equal(messages[1].content, '先查询');
  assert.deepEqual(messages[1].tool_calls.map(c => c.function.name), f.calls[0].body.tools.slice(1).map(t => t.function.name));
  assert.deepEqual(Object.fromEntries(messages.slice(2).map(m => [m.tool_call_id, m.content])),
    { call_A: 'PRIVATE_A', call_B: 'PRIVATE_B' });
  assert.doesNotMatch(JSON.stringify(f.records), /PRIVATE_|甲|乙|lookup/);
});

test('custom tools, selected functions and client-side tool search use bounded reversible names', async t => {
  const patch = '*** Begin Patch\n*** End Patch';
  const f = await fixture(t, body => {
    const name = body.tool_choice.function.name;
    assert(body.tools.some(tool => tool.function.name === name));
    const args = body.tools.find(t => t.function.name === name).function.parameters.properties;
    const value = args.input ? { input: patch } : args.query ? { query: 'docs' } : { key: 'docs' };
    return completion({ tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(value) } }] }, 'tool_calls');
  });
  const custom = { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'PRIVATE_FORMAT' } };
  const search = { type: 'tool_search', execution: 'client', parameters: { type: 'object', properties: { query: { type: 'string' } } } };
  const long = 'mcp__example.'.repeat(7);
  const set = [custom, search, group(long), group('alpha'), fn('alpha__lookup'), fn('lookup')];
  const select = async (tool_choice, input = 'use tool') => {
    const result = await f.request({ tools: set, tool_choice, input });
    assert.equal(result.status, 200);
    return (await result.json()).output[0];
  };
  const customCall = await select({ type: 'custom', name: 'apply_patch' });
  assert.equal(customCall.type, 'custom_tool_call');
  assert.equal(customCall.input, patch);
  const aliases = f.calls[0].body.tools.map(t => t.function.name);
  assert.equal(new Set(aliases).size, set.length);
  assert(aliases.every(name => /^[a-zA-Z0-9_-]{1,64}$/.test(name)));
  const selected = await select({ type: 'function', namespace: long, name: 'lookup' },
    [customCall, { type: 'custom_tool_call_output', call_id: 'call_1', output: 'OK' }]);
  assert.equal(selected.namespace, long);
  assert.equal(selected.name, 'lookup');
  assert.deepEqual(JSON.parse(f.calls[1].body.messages[0].tool_calls[0].function.arguments), { input: patch });
  const searchCall = await select({ type: 'tool_search' });
  assert.equal(searchCall.type, 'tool_search_call');
  assert.equal(searchCall.execution, 'client');
  assert.deepEqual(searchCall.arguments, { query: 'docs' });
  const found = await select({ type: 'function', namespace: 'found', name: 'lookup' }, [
    searchCall, { type: 'tool_search_output', execution: 'client', call_id: 'call_1', tools: [group('found')] },
  ]);
  assert.equal(found.namespace, 'found');
});

test('forced search, stateful inputs, unknown tools and broken history fail locally without dropping intent', async t => {
  const f = await fixture(t, () => assert.fail('must not contact upstream'));
  for (const body of [
    { tools, tool_choice: { type: 'web_search' } }, { tools: [web], tool_choice: 'required' },
    { tools, tool_choice: { type: 'allowed_tools', mode: 'required', tools: [web] } },
    { previous_response_id: 'PRIVATE_ID' }, { tools: [{ type: 'PRIVATE_UNSUPPORTED' }] },
    { input: [{ type: 'item_reference', id: 'PRIVATE_ITEM' }] }, { max_tool_calls: 1 },
    { input: [{ type: 'function_call_output', call_id: 'unpaired', output: 'PRIVATE_DATA' }] },
  ]) {
    const res = await f.request(body);
    assert.equal(res.status, 400);
    const { error } = await res.json();
    if (body.tool_choice) assert.equal(error.code, 'WEB_SEARCH_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE_/);
  }
  assert.equal(f.calls.length, 0);
  assert(f.records.every(r => r.phase === 'body' && r.outcome === 'failure'));
});

test('a limited tool set cannot invoke a different tool, and truncated JSON is not a successful turn', async t => {
  const f = await fixture(t, body => body.max_tokens
    ? completion({ content: 'partial' }, 'length')
    : completion({ tool_calls: [fragment(0, 'call', 'lookup', '{}')] }, 'tool_calls'));
  const invalid = await f.request({ tools, reasoning: { effort: 'none' },
    tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', namespace: 'alpha', name: 'lookup' }] } });
  assert.equal(invalid.status, 502);
  assert.equal((await invalid.json()).error.code, 'INVALID_UPSTREAM_TOOL_CALL');
  assert.equal(f.calls[0].body.tools.length, 1);
  assert.equal(f.calls[0].body.chat_template_kwargs.enable_thinking, false);
  const cut = await f.request({ max_output_tokens: 1 });
  const value = await cut.json();
  assert.equal(value.status, 'incomplete');
  assert.equal(value.incomplete_details.reason, 'max_output_tokens');
  assert.equal(value.output[0].status, 'incomplete');
  assert.equal(value.usage, null);
  assert.equal(f.records.at(-1).outcome, 'partial');
  assert.equal(f.calls.length, 2);
});

test('Chat HTTP failures retain status and classify only the sent tool type, without replay or upstream text', async t => {
  const f = await fixture(t, () => Response.json({ error: { type: 'invalid_request_error',
    message: 'PRIVATE_TEXT tools[1].type: unknown variant `function`' } }, { status: 400 }));
  const res = await f.request({ tools, stream: true });
  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.equal(error.code, 'UPSTREAM_REJECTED');
  assert.equal(error.rejectedToolType, 'function');
  assert.equal(f.records[0].rejectedToolType, 'function');
  assert.doesNotMatch(JSON.stringify([error, f.records]), /PRIVATE_|lookup/);
  assert.equal(f.calls.length, 1);
});

test('a leading Codex browser completion directive is a separate commentary item, not part of the reply', async t => {
  const marker = '::browser-complete{title="Compared Codex Agent Repos"}';
  const answer = 'GitHub 上的项目：\n\n1. Example';
  let text = `${marker}\r\n\r\n${answer}`;
  const f = await fixture(t, body => body.stream
    ? stream(sse([...Array.from(text, char => chunk({ content: char })), chunk({}, 'stop')]) + 'data: [DONE]\n\n')
    : completion({ content: text }));
  for (const streaming of [false, true]) {
    const res = await f.request({ stream: streaming });
    const trace = streaming ? events(await res.text()) : [];
    const value = streaming ? trace.at(-1).response : await res.json();
    assert.equal(value.status, 'completed');
    assert.deepEqual(value.output.map(i => [i.type, i.phase, i.content[0].text]), [
      ['message', 'commentary', marker], ['message', 'final_answer', answer],
    ]);
    assert.notEqual(value.output[0].id, value.output[1].id);
    if (streaming) {
      assert.deepEqual(trace.map(e => e.sequence_number), trace.map((_, i) => i));
      const lifecycle = trace.filter(e => e.type.startsWith('response.output_item.'));
      assert.deepEqual(lifecycle.map(e => [e.type, e.output_index]), [
        ['response.output_item.added', 0], ['response.output_item.done', 0],
        ['response.output_item.added', 1], ['response.output_item.done', 1],
      ]);
      assert.equal(lifecycle[0].item.phase, 'commentary');
      assert.deepEqual(lifecycle[1].item, value.output[0]);
      assert.deepEqual(lifecycle[3].item, value.output[1]);
      const deltas = trace.filter(e => e.type === 'response.output_text.delta');
      assert(deltas.every(e => e.output_index === 1 && e.item_id === value.output[1].id));
      assert.equal(deltas.map(e => e.delta).join(''), answer);
    }
  }
  assert.doesNotMatch(JSON.stringify(f.records), /Compared Codex|GitHub/);
  text = marker;
  const only = events(await (await f.request({ stream: true })).text());
  assert(!only.some(e => e.type === 'response.completed' || e.type === 'response.failed'));
  assert.equal(only.at(-1).type, 'response.incomplete');
  assert.equal(f.records.at(-1).streamIssue, 'missing-output');
});

test('Codex browser examples, non-leading markers and incomplete prefixes remain verbatim', async t => {
  const marker = '::browser-complete{title="Example"}';
  const f = await fixture(t, body => {
    const text = body.messages[0].content;
    return stream(sse([chunk({ content: text.slice(0, 5) }), chunk({ content: text.slice(5) }), chunk({}, 'stop')])
      + 'data: [DONE]\n\n');
  });
  for (const input of ['::browser-co', `${marker} is an example`, `\`\`\`\n${marker}\n\`\`\``, `    ${marker}\ncode`,
    `Example:\n${marker}`, `\`${marker}\``, '::browser-complete{other="not a title"}\ntext',
    '::other-directive{title="Example"}\ntext']) {
    const trace = events(await (await f.request({ stream: true, input })).text());
    assert.equal(trace.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join(''), input);
    assert.equal(trace.at(-1).response.output[0].content[0].text, input);
  }
});

test('Chat usage trailers may omit choices or repeat a finished, empty choice without replaying the answer', async t => {
  const usage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 };
  let tail;
  const f = await fixture(t, () => stream(sse([
    chunk({ content: 'one reply' }), chunk({}, 'stop'), tail,
  ]) + 'data: [DONE]\n\n'));
  for (const [format, data] of [
    ['empty-choices', { choices: [], usage }],
    ['no-choices', { usage }],
    ['no-choices', { choices: null, usage }],
    ['empty-delta', { ...chunk({ content: '', tool_calls: [] }), usage }],
    ['repeated-finish', { ...chunk({}, 'stop'), usage }],
  ]) {
    tail = data;
    const res = await f.request({ stream: true });
    const trace = events(await res.text());
    assert.equal(trace.at(-1).type, 'response.completed', format);
    assert.equal(trace.at(-1).response.usage.total_tokens, 16);
    assert.equal(trace.filter(event => event.type === 'response.output_item.done').length, 1);
    assert.deepEqual(trace.filter(event => event.type === 'response.output_text.delta').map(e => e.delta), ['one reply']);
    const { matched } = await f.gateway.invoke('logs.list', { requestId: res.headers.get('x-request-id') });
    assert.equal(matched.outcome, 'success');
    assert.equal(matched.finishReason, 'stop');
    assert.equal(matched.streamTail, format);
    assert.equal(matched.streamDone, true);
    assert.equal(matched.usage.totalTokens, 16);
    assert.doesNotMatch(JSON.stringify(matched), /one reply/);
  }
});

test('after text, protocol failures end as incomplete instead of inviting Codex to regenerate', async t => {
  let source;
  const f = await fixture(t, () => stream(source));
  const start = chunk({ content: 'already shown' });
  const stop = chunk({}, 'stop');
  const usage = { prompt_tokens: 4, completion_tokens: 2 };
  for (const [tail, issue] of [
    [[{ error: { message: 'PRIVATE_ERROR' } }], 'upstream-error'],
    [[stop, { ...chunk({ content: 'PRIVATE_LATE_TEXT' }), usage }], 'data-after-finish'],
    [[stop, { ...chunk({ tool_calls: [fragment(0, 'id', 'lookup', '{}')] }), usage }], 'data-after-finish'],
    [[stop, { ...chunk({}, 'length'), usage }], 'conflicting-finish'],
    [[chunk({}, 'PRIVATE_INVALID_REASON')], 'unknown-finish'],
    [[{ choices: [], usage }], 'missing-finish'],
  ]) {
    source = sse([start, ...tail]) + 'data: [DONE]\n\n';
    const res = await f.request({ stream: true, tools });
    const trace = events(await res.text());
    assert.equal(trace.at(-1).type, 'response.incomplete', issue);
    assert.equal(trace.at(-1).response.status, 'incomplete');
    assert.equal(trace.at(-1).response.incomplete_details.reason, 'upstream_error');
    assert(!trace.some(e => ['response.failed', 'response.completed', 'response.output_item.done'].includes(e.type)));
    assert.deepEqual(trace.map(e => e.sequence_number), trace.map((_, index) => index));
    const { matched } = await f.gateway.invoke('logs.list', { requestId: res.headers.get('x-request-id') });
    assert.equal(matched.streamIssue, issue);
    assert.equal(matched.streamDone, issue === 'missing-finish');
    assert.equal(matched.outcome, 'partial');
    assert.doesNotMatch(JSON.stringify([matched, trace]), /PRIVATE_/);
    assert.doesNotMatch(JSON.stringify(f.records), /already shown|PRIVATE_/);
  }
});

test('text streams before completion and the accumulated response stays bounded across small events', async t => {
  let upstream;
  const f = await fixture(t, () => stream(new ReadableStream({
    start(controller) {
      upstream = controller;
      controller.enqueue(Buffer.from(sse([chunk({ content: 'first' })])));
    },
  })), { maximum: 2048, timeoutMs: 5000 });
  const res = await f.request({ stream: true });
  let text = '';
  const reader = res.body.getReader();
  while (!text.includes('"delta":"first"')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    text += Buffer.from(value);
  }
  upstream.enqueue(Buffer.from(sse([chunk({ content: 'a'.repeat(1200) }), chunk({ content: 'b'.repeat(1200) })])));
  upstream.close();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value);
  }
  const trace = events(text);
  assert.equal(trace.at(-1).type, 'response.incomplete');
  assert.equal(trace.at(-1).response.error.code, 'UPSTREAM_RESPONSE_TOO_LARGE');
  assert.equal(f.records[0].outcome, 'partial');
});

test('a cut, rejected or malformed Chat stream never commits a tool call or reports success', async t => {
  const broken = sse([chunk({ tool_calls: [fragment(0, 'id', 'lookup', '{"key":')] })]);
  const inputs = [
    [broken + sse([chunk({}, 'length')]) + 'data: [DONE]\n\n', 'response.incomplete'],
    [sse([chunk({ content: 'short' }, 'content_filter')]) + 'data: [DONE]\n\n', 'response.incomplete'],
    [broken + sse([chunk({}, 'tool_calls')]) + 'data: [DONE]\n\n', 'response.failed'],
    [broken + 'data: [DONE]\n\n', 'response.failed'],
    [sse([chunk({ tool_calls: [fragment(0, 'one', 'lookup', '{}'), fragment(1, 'two', 'lookup', '{')] },
      'tool_calls')]) + 'data: [DONE]\n\n', 'response.failed'],
    [sse([chunk({ tool_calls: [fragment(0, 'one', 'lookup', '{}')] }, 'tool_calls')]), 'response.failed'],
    [sse([chunk({ content: 'partial' })]), 'response.incomplete'],
    [sse([chunk({ content: 'partial' }), { error: { message: 'PRIVATE_ERROR' } }]), 'response.incomplete'],
    ['data: {BROKEN}\n\ndata: [DONE]\n\n', 'response.failed'],
  ];
  let source;
  const f = await fixture(t, () => stream(source));
  for (const [sample, expected] of inputs) {
    source = sample;
    const res = await f.request({ tools, stream: true });
    const trace = events(await res.text());
    assert.equal(trace.at(-1).type, expected);
    assert(!trace.some(e => e.type === 'response.completed'
      || (e.type === 'response.output_item.done' && e.item.type === 'function_call')));
    assert.doesNotMatch(JSON.stringify(trace), /PRIVATE_ERROR/);
    assert.notEqual(f.records.at(-1).outcome, 'success');
  }
  assert.equal(f.calls.length, inputs.length);
});
