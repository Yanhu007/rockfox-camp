import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adaptDesktopCache } from '../claudeCompatibility.mjs';
import { upstreamRejection } from '../upstreamErrors.mjs';

test('Desktop cache adaptation changes only explicit 1h cache markers, never payloads or schemas', () => {
  const cache_control = { type: 'ephemeral', ttl: '1h' };
  const body = { model: 'claude-opus-5', cache_control,
    system: [{ type: 'text', text: 'PRIVATE_SYSTEM', cache_control }],
    tools: [{ name: 'test', cache_control, input_schema: { properties: {
      cache_control: { const: { ttl: '1h' } },
    } } }],
    messages: [
      { role: 'user', content: [
        { type: 'text', text: 'PRIVATE_PROMPT', cache_control },
        { type: 'tool_result', content: [{ type: 'text', text: 'PRIVATE_RESULT', cache_control }] },
      ] },
      { role: 'assistant', content: [{ type: 'tool_use', name: 'test',
        input: { cache_control: { ttl: '1h' } } }] },
    ],
  };
  const original = structuredClone(body);
  const result = adaptDesktopCache(body);
  assert.equal(result.count, 5);
  assert.deepEqual(body, original);
  assert.equal(result.body.cache_control.ttl, '5m');
  assert.equal(result.body.system[0].cache_control.ttl, '5m');
  assert.equal(result.body.tools[0].cache_control.ttl, '5m');
  assert.equal(result.body.messages[0].content[0].cache_control.ttl, '5m');
  assert.equal(result.body.messages[0].content[1].content[0].cache_control.ttl, '5m');
  assert.deepEqual(result.body.tools[0].input_schema, body.tools[0].input_schema);
  assert.deepEqual(result.body.messages[1].content[0].input, body.messages[1].content[0].input);
  assert.equal(result.body.messages[0].content[0].text, 'PRIVATE_PROMPT');
});

test('cache defaults, supported 5m, invalid values and non-array content remain unchanged', () => {
  for (const body of [
    { system: 'text', messages: [{ role: 'user', content: 'hello' }] },
    { cache_control: { type: 'ephemeral' } },
    { cache_control: { type: 'ephemeral', ttl: '5m' }, tools: [] },
    { cache_control: { type: 'ephemeral', ttl: 'invalid' }, messages: [null, { content: [null, 'text'] }] },
  ]) {
    const result = adaptDesktopCache(body);
    assert.equal(result.count, 0);
    assert.deepEqual(result.body, body);
  }
});

test('unreadable and unknown upstream errors never expose arbitrary messages or codes', async () => {
  const invalid = await upstreamRejection(new Response('PRIVATE_ERROR', { status: 400 }));
  assert.equal(invalid.reason, 'unreadable-error');
  const unknown = await upstreamRejection(Response.json({
    error: { code: 'PRIVATE_CODE', message: 'PRIVATE_ACCOUNT' },
  }, { status: 400 }));
  assert.equal(unknown.upstreamCode, 'unclassified');
  assert.equal(unknown.reason, 'unclassified');
  assert.deepEqual(unknown.parameters, []);
  const required = await upstreamRejection(Response.json({
    error: { code: 'invalid_body', message: 'max_tokens must be greater than zero' },
  }, { status: 400 }));
  assert.equal(required.reason, 'invalid-parameter');
  assert.deepEqual(required.parameters, ['max_tokens']);
  const outputLimit = await upstreamRejection(Response.json({
    error: { code: 'invalid_request', message: 'max_output_tokens must be at least 16' },
  }, { status: 400 }));
  assert.equal(outputLimit.reason, 'invalid-parameter');
  assert.deepEqual(outputLimit.parameters, ['max_output_tokens']);
  for (const [code, payload] of [
    ['access_blocked', { error: { code: 'access_blocked', message: 'PRIVATE_POLICY_TEXT', type: 'invalid_request_error' } }],
    ['copilot_cli_entra_access_disabled', { code: 'copilot_cli_entra_access_disabled', message: 'PRIVATE_POLICY_TEXT' }],
  ]) {
    const policy = await upstreamRejection(Response.json(payload, { status: 403 }));
    assert.deepEqual(policy, { upstreamCode: code, parameters: [], reason: 'application-policy' });
  }
  const entitlement = await upstreamRejection(Response.json({
    error: { code: 'model_not_allowed', message: 'model is not allowed for this user' },
  }, { status: 403 }));
  assert.equal(entitlement.upstreamCode, 'model_not_allowed');
  assert.notEqual(entitlement.reason, 'application-policy');
});
