import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway } from '../server.mjs';
import { checkGatewaySettings, startAntigravityGateway } from '../antigravity.mjs';
import { createAntigravityClients } from '../antigravityClients.mjs';
import { listClientBackups, previewClientRestore, restoreClientBackup } from '../clients.mjs';
import { ProxyError } from '../state.mjs';

async function fixture(t, unified = false) {
  const home = await mkdtemp(join(tmpdir(), 'rockfox-agy-test-'));
  const calls = [];
  const records = [];
  const key = 'test-only-rockfox-key';
  const chat = { id: 'gemini-test', supported_endpoints: ['/chat/completions'] };
  const state = { stale: false, models: [
    chat, { ...chat, id: 'gemini-fast', supported_endpoints: ['/v1/chat/completions'] },
    { ...chat, id: 'not-gemini-test' }, { ...chat, id: 'gemini-hidden', model_picker_enabled: false },
    { ...chat, id: 'gemini-blocked', policy: { state: 'disabled' } },
    { ...chat, id: 'gemini-no-tools', capabilities: { supports: { tool_calls: false } } },
    { ...chat, id: 'gemini-no-stream', capabilities: { supports: { streaming: false } } },
    { ...chat, id: 'gemini-alias', catalogModelId: 'another' },
    { ...chat, id: 'gemini-not-chat', supported_endpoints: ['/responses'] },
  ] };
  const gateway = await startGateway({
    key, home, directory: home, env: {}, port: 0, audit: async record => records.push(record),
    providers: {
      ...(unified ? {
        providerIds: () => ['msft-ghe', 'github-personal'],
        providerAccountList: async () => ({ defaultAccount: 'demo', accounts: [{ login: 'demo' }, { login: 'other' }] }),
      } : {}),
      isSupported: provider => provider === 'msft-ghe' || (unified && provider === 'github-personal'),
      models: async (provider, signal, account, metadata) => {
        if (!unified) {
          assert.equal(provider, 'msft-ghe');
          assert.equal(account, 'demo');
        }
        metadata.catalogStale = state.stale;
        if (unified) return [chat, { ...chat, id: 'gpt-demo' }];
        return state.models;
      },
      send: async (provider, path, body, signal, headers) => {
        calls.push({ provider, path, body, account: headers['x-rockfox-provider-account'] });
        if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } });
        return Response.json({ choices: [{ message: { content: 'OK' } }], usage: { total_tokens: 17 } });
      },
    },
  });
  t.after(async () => { await gateway.close(); await rm(home, { recursive: true, force: true }); });
  return { options: { key, url: gateway.url, provider: 'msft-ghe', account: 'demo' }, calls, records, state };
}

async function client(t, options) {
  const gateway = await startAntigravityGateway(options);
  const env = gateway.environment;
  const ca = await readFile(env.AGY_LLM_GATEWAY_CA_CERT);
  t.after(async () => {
    await gateway.close();
    await assert.rejects(readFile(env.AGY_LLM_GATEWAY_CA_CERT), { code: 'ENOENT' });
  });
  assert.equal(env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, 'openai');
  assert(!JSON.stringify(env).includes(options.key));
  const call = (path, body, headers) => new Promise((resolve, reject) => {
    const req = request(env.AGY_LLM_GATEWAY_URL + path, { ca, method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${env.AGY_LLM_GATEWAY_API_KEY}`, 'Content-Type': 'application/json', ...headers } },
    res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', data => { text += data; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  return { call, models: env.AGY_LLM_GATEWAY_MODELS.split(',') };
}

test('Antigravity HTTPS exposes only live Gemini chat models and keeps tool, stream and audit semantics', async t => {
  const { options, calls, records, state } = await fixture(t);
  const { call, models } = await client(t, options);
  const list = await call('/v1/models');
  assert.equal(list.status, 200);
  assert.deepEqual(models, ['gemini-test', 'gemini-fast']);
  assert.deepEqual(JSON.parse(list.text).data.map(item => item.id), models);
  assert.equal((await call('/v1/models', null, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await call('/v1/models', null, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await call('/admin')).status, 404);
  const path = '/v1/chat/completions';
  for (const model of ['not-gemini-test', 'gemini-blocked', 'gemini-no-tools', 'gemini-missing']) {
    assert.equal((await call(path, { model })).status, 400);
  }
  assert.equal(calls.length, 0);
  const body = { model: 'gemini-test', messages: [{ role: 'user', content: 'synthetic prompt' }],
    tools: [{ type: 'function', function: { name: 'demo', parameters: { type: 'object' } } }] };
  const answer = await call(path, body, { 'x-rockfox-provider-account': 'another' });
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(answer.text).choices[0].message.content, 'OK');
  assert.deepEqual(calls[0], { provider: 'msft-ghe', account: 'demo', path: '/chat/completions', body });
  const record = records.find(r => r.id === answer.headers['x-request-id']);
  assert.equal(record.requestSource, 'client');
  assert.equal(record.usage.totalTokens, 17);
  assert(!JSON.stringify(records).includes('synthetic prompt'));
  const stream = await call(path, { ...body, stream: true });
  assert.equal(stream.text, 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
  state.models = state.models.slice(1);
  assert.equal((await call(path, body)).status, 404);
  state.stale = true;
  assert.equal((await call('/v1/models')).status, 503);
  assert.equal(calls.length, 2);
});

test('Antigravity defaults to unified and routes only exact, non-alias Gemini instances', async t => {
  const { options: { url, key }, calls, state } = await fixture(t, true);
  const { call, models } = await client(t, { url, key });
  const ids = ['msft-ghe/demo/gemini-test', 'msft-ghe/other/gemini-test',
    'github-personal/demo/gemini-test', 'github-personal/other/gemini-test'];
  assert.deepEqual(models, ids);
  assert.deepEqual(JSON.parse((await call('/v1/models')).text).data.map(item => item.id), ids);
  const path = '/v1/chat/completions';
  for (const model of ['gemini-test', 'msft-ghe/gemini-test', 'github-personal/other/gpt-demo']) {
    assert.equal((await call(path, { model })).status, 400);
  }
  for (const model of [ids[0], ids[3]]) assert.equal((await call(path, { model })).status, 200);
  assert.deepEqual(calls.map(c => [c.provider, c.account, c.body.model].join('/')), [ids[0], ids[3]]);
  const pinned = await client(t, { url, key, provider: 'unified', model: ids[2] });
  assert.deepEqual(pinned.models, [ids[2]]);
  assert.equal((await pinned.call(path, { model: ids[0] })).status, 400);
  await assert.rejects(startAntigravityGateway({ url, key, account: 'other' }), { code: 'AMBIGUOUS_PROVIDER_ACCOUNT' });
  await assert.rejects(startAntigravityGateway({ url, key, model: 'gemini-test' }), { code: 'ANTIGRAVITY_GEMINI_MODEL_REQUIRED' });
  state.stale = true;
  assert.equal((await call(path, { model: ids[0] })).status, 503);
  assert.equal(calls.length, 2);
});

test('Antigravity rejects missing targets and enforces explicit model pins', async t => {
  const { options, state } = await fixture(t);
  await assert.rejects(startAntigravityGateway({ ...options, account: undefined }), { code: 'INVALID_GITHUB_ACCOUNT' });
  await assert.rejects(startAntigravityGateway({ ...options, model: 'gpt-test' }),
    { code: 'ANTIGRAVITY_GEMINI_MODEL_REQUIRED' });
  const { call, models } = await client(t, { ...options, model: 'gemini-fast' });
  assert.deepEqual(models, ['gemini-fast']);
  assert.equal((await call('/v1/chat/completions', { model: 'gemini-test' })).status, 400);
  state.stale = true;
  await assert.rejects(startAntigravityGateway(options), { code: 'INCOMPLETE_MODEL_CATALOG' });
});

test('Antigravity does not merge session access with managed settings or another gateway', async () => {
  for (const partial of [{ gateway: { url: 'https://example.org' } }, { gateway: { enabled: false } },
    { caCertPath: '/managed' }, { models: { list: [] } }]) {
    await assert.rejects(checkGatewaySettings(async () => JSON.stringify(partial), {}),
      { code: 'ANTIGRAVITY_GATEWAY_CONFLICT' });
  }
  await assert.rejects(checkGatewaySettings(async () => 'not-json', {}),
    { code: 'ANTIGRAVITY_MANAGED_SETTINGS_UNREADABLE' });
  await assert.rejects(checkGatewaySettings(async () => '{}', { AGY_LLM_GATEWAY_URL: 'https://example.org' }),
    { code: 'ANTIGRAVITY_GATEWAY_CONFLICT' });
  await checkGatewaySettings(async () => '{}', {});
});

test('Antigravity quick configuration binds the preview and requires explicit restart before writing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rockfox-agy-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let version = 'v1';
  const runtime = { url: 'http://127.0.0.1:18189' };
  const manager = createAntigravityClients({
    directory, key: 'not-for-storage',
    catalog: async () => ({ data: [{ id: 'gemini-demo', supported_endpoints: ['/chat/completions'] }], snapshot_version: version }),
    launcher: {
      async inspect(client) {
        if (client === 'cli') throw new ProxyError('ANTIGRAVITY_CLI_NOT_FOUND', 409);
        return { running: true };
      },
      async launch() { throw new ProxyError('ANTIGRAVITY_QUIT_FAILED', 409); },
    },
  });
  const target = { client: 'app', provider: 'github-personal', account: 'alice' };
  const plan = await manager.preview(runtime, target);
  const request = { ...target, ...plan.choices[1], launch: true, confirm: true };
  const apply = changes => manager.configure(runtime, { ...request, ...changes });
  await assert.rejects(apply({ confirm: false }), { code: 'CONFIGURATION_CONFIRMATION_REQUIRED' });
  await assert.rejects(apply({}), { code: 'CLIENT_RESTART_CONFIRMATION_REQUIRED' });
  for (const changes of [{ account: 'bob' }, { model: null }, { client: 'cli' }]) {
    await assert.rejects(apply(changes), { code: 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW' });
  }
  version = 'v2';
  await assert.rejects(apply({ restart: true }), { code: 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW' });
  assert((await manager.state()).every(item => !item.saved));
  const current = await manager.preview(runtime, target);
  assert.deepEqual(await apply({ ...current.choices[1], restart: true }),
    { outcome: 'launch_failed', saved: true, code: 'ANTIGRAVITY_QUIT_FAILED' });
  const cli = await manager.preview(runtime, { ...target, client: 'cli' });
  assert.equal(cli.issue, 'ANTIGRAVITY_CLI_NOT_FOUND');
  const cliRequest = { ...cli.choices[0], client: 'cli' };
  await assert.rejects(apply(cliRequest), { code: cli.issue });
  assert.equal((await apply({ ...cliRequest, launch: false })).outcome, 'saved');
  const saved = JSON.parse(await readFile(join(directory, 'antigravity-app.json'), 'utf8'));
  assert.deepEqual(saved, { provider: 'github-personal', account: 'alice', model: 'gemini-demo' });
  await assert.rejects(apply({ ...current.choices[1], restart: true }), { code: 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW' });
  const next = await manager.preview(runtime, target);
  await apply({ ...next.choices[0], launch: false });
  const options = { client: 'antigravity-app', directory };
  const { backups } = await listClientBackups(options);
  assert.equal(backups.length, 1);
  const restore = { ...options, backupId: backups[0].id };
  await assert.rejects(previewClientRestore({ ...restore, client: 'antigravity-cli' }), { code: 'INVALID_BACKUP_ID' });
  const preview = await previewClientRestore(restore);
  assert.deepEqual(JSON.parse(preview.diffPreview), saved);
  const confirmed = { ...restore, expectedCurrentHash: preview.currentHash, expectedBackupHash: preview.backupHash };
  assert.equal((await restoreClientBackup(confirmed)).safetyBackupCreated, true);
  assert.deepEqual((await manager.state())[0].saved, saved);
  await assert.rejects(restoreClientBackup(confirmed), { code: 'CONFIG_FILE_CHANGED_SINCE_PREVIEW' });
  const legacy = { ...options, backupId: 'antigravity-app.json.bak' };
  await writeFile(join(directory, legacy.backupId), JSON.stringify({ ...saved, ignored: 'private-field' }));
  assert.deepEqual(JSON.parse((await previewClientRestore(legacy)).diffPreview), saved);
  await writeFile(join(directory, legacy.backupId), JSON.stringify({ ...saved, model: 'gpt-test' }));
  await assert.rejects(previewClientRestore(legacy), { code: 'UNSUPPORTED_RESTORE_FORMAT' });
});
