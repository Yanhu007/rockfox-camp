import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway } from '../server.mjs';
import { antigravityControl, checkGatewaySettings, prepareAntigravity, startDetachedApp, syncAntigravityUserConfig } from '../antigravity.mjs';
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
    {
      ...chat, id: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash',
      capabilities: {
        limits: { max_context_window_tokens: 1048576, max_output_tokens: 131072 },
        supports: { streaming: true, tool_calls: true, vision: true, reasoning_effort: ['low', 'high'] },
      },
    },
    { ...chat, id: 'gemini-hidden', model_picker_enabled: false },
    { ...chat, id: 'bad,model' }, { ...chat, id: 'provider/account/model' },
    { ...chat, id: 'gemini-blocked', policy: { state: 'disabled' } },
    { ...chat, id: 'gemini-no-tools', capabilities: { supports: { tool_calls: false } } },
    { ...chat, id: 'gemini-no-stream', capabilities: { supports: { streaming: false } } },
    { ...chat, id: 'gemini-alias', catalogModelId: 'another' },
    { ...chat, id: 'gemini-not-chat', supported_endpoints: ['/responses'] },
  ] };
  const start = (port, validating = false) => startGateway({
    key, home, directory: home, env: {}, port, validating, audit: async record => records.push(record),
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
  let gateway = await start(0);
  const port = Number(new URL(gateway.url).port);
  t.after(async () => { await gateway.close(); await rm(home, { recursive: true, force: true }); });
  return { options: { key, url: gateway.url, provider: 'msft-ghe', account: 'demo', client: 'app' },
    calls, records, state, home, stop: () => gateway.close(),
    restart: async validating => { gateway = await start(port, validating); return gateway; } };
}

async function client(options) {
  const gateway = await prepareAntigravity({ client: 'app', ...options });
  const env = gateway.environment;
  const ca = await readFile(env.AGY_LLM_GATEWAY_CA_CERT);
  assert.equal(env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, 'openai');
  assert.equal(env.AGY_LLM_GATEWAY_MODELS, undefined);
  assert.equal(gateway.listSource, `${env.AGY_LLM_GATEWAY_URL}/v1/models-catalog`);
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
  return { call, env, listSource: gateway.listSource, models: gateway.models };
}

test('Antigravity HTTPS uses live Chat capabilities, not a model family, and keeps tool, stream and audit semantics', async t => {
  const { options, calls, records, state } = await fixture(t);
  const { call, models } = await client(options);
  const list = await call('/v1/models');
  assert.equal(list.status, 200);
  assert.deepEqual(models, ['gemini-test', 'gemini-fast', 'agnes-3.0-flash']);
  assert.deepEqual(JSON.parse(list.text).data.map(item => item.id), models);
  const catalogRes = await call('/v1/models-catalog');
  assert.equal(catalogRes.status, 200);
  const catalogJson = JSON.parse(catalogRes.text);
  assert.deepEqual(catalogJson.list.map(item => item.modelId), models);
  assert.deepEqual(catalogJson.list[2], {
    modelId: 'agnes-3.0-flash',
    displayName: 'Agnes 3.0 Flash',
    maxTokens: 1048576,
    maxOutputTokens: 131072,
    supportsThinking: true,
    supportsImages: true,
  });
  assert.equal((await call('/v1/models-catalog', null, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await call('/v1/models-catalog', null, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await call('/v1/models', null, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await call('/v1/models', null, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await call('/admin')).status, 404);
  const path = '/v1/chat/completions';
  for (const model of ['bad,model', 'gemini-not-chat', 'gemini-blocked', 'gemini-no-tools', 'gemini-missing']) {
    assert.equal((await call(path, { model })).status, 400);
  }
  assert.equal(calls.length, 0);
  const body = { model: 'agnes-3.0-flash', messages: [{ role: 'user', content: 'synthetic prompt' }],
    tools: [{ type: 'function', function: { name: 'demo', parameters: { type: 'object' } } }] };
  const answer = await call(path, body, { 'x-rockfox-provider-account': 'another' });
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(answer.text).choices[0].message.content, 'OK');
  assert.deepEqual(calls[0], { provider: 'msft-ghe', account: 'demo', path: '/chat/completions', body });
  const record = records.find(r => r.id === answer.headers['x-request-id']);
  assert.equal(record.requestSource, 'client');
  assert.equal(record.clientId, 'antigravity-app');
  assert.equal(record.usage.totalTokens, 17);
  assert(!JSON.stringify(records).includes('synthetic prompt'));
  const stream = await call(path, { ...body, stream: true });
  assert.equal(stream.text, 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
  state.models = state.models.filter(item => item.id !== body.model);
  assert.equal((await call(path, body)).status, 404);
  state.stale = true;
  assert.equal((await call('/v1/models')).status, 503);
  assert.equal((await call('/v1/models-catalog')).status, 503);
  assert.equal(calls.length, 2);
  await fetch(`${options.url}/providers/msft-ghe/accounts/demo/v1/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${options.key}`, 'Content-Type': 'application/json',
      'X-Rockfox-Relay': 'antigravity-app' }, body: JSON.stringify(body),
  });
  assert.equal(records.findLast(item => item.action === 'chat').clientId, undefined);
});

test('Antigravity defaults to unified and routes exact, non-alias Chat instances across model families', async t => {
  const { options: { url, key }, calls, state } = await fixture(t, true);
  const { call, models } = await client({ url, key });
  const ids = ['msft-ghe/demo', 'msft-ghe/other', 'github-personal/demo', 'github-personal/other']
    .flatMap(prefix => [`${prefix}/gemini-test`, `${prefix}/gpt-demo`]);
  assert.deepEqual(models, ids);
  assert.deepEqual(JSON.parse((await call('/v1/models')).text).data.map(item => item.id), ids);
  const path = '/v1/chat/completions';
  for (const model of ['gemini-test', 'msft-ghe/gemini-test', 'github-personal/gpt-demo', 'github-personal/other/unknown']) {
    assert.equal((await call(path, { model })).status, 400);
  }
  for (const model of [ids[0], ids[7]]) assert.equal((await call(path, { model })).status, 200);
  assert.deepEqual(calls.map(c => [c.provider, c.account, c.body.model].join('/')), [ids[0], ids[7]]);
  const pinned = await client({ url, key, provider: 'unified', model: ids[2] });
  assert.deepEqual(pinned.models, [ids[2]]);
  assert.equal((await pinned.call(path, { model: ids[0] })).status, 400);
  await assert.rejects(prepareAntigravity({ url, key, account: 'other' }), { code: 'AMBIGUOUS_PROVIDER_ACCOUNT' });
  await assert.rejects(prepareAntigravity({ url, key, model: 'gemini-test' }), { code: 'ANTIGRAVITY_CHAT_MODEL_REQUIRED' });
  state.stale = true;
  assert.equal((await call(path, { model: ids[0] })).status, 503);
  assert.equal(calls.length, 2);
});

test('Antigravity rejects missing targets and enforces explicit model pins', async t => {
  const { options, state } = await fixture(t);
  await assert.rejects(prepareAntigravity({ ...options, account: undefined }), { code: 'INVALID_GITHUB_ACCOUNT' });
  await assert.rejects(prepareAntigravity({ ...options, model: 'gpt-test' }),
    { code: 'ANTIGRAVITY_CHAT_MODEL_REQUIRED' });
  const { call, models } = await client({ ...options, model: 'gemini-fast' });
  assert.deepEqual(models, ['gemini-fast']);
  assert.equal((await call('/v1/chat/completions', { model: 'gemini-test' })).status, 400);
  state.stale = true;
  await assert.rejects(prepareAntigravity(options), { code: 'INCOMPLETE_MODEL_CATALOG' });
});

test('a restored HTTPS grant stays offline until the candidate is activated', async t => {
  const { options, stop, restart, calls } = await fixture(t);
  const { call } = await client(options);
  await stop();
  const candidate = await restart(true);
  const response = await call('/v1/models');
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(response.text).error.code, 'SERVER_NOT_READY');
  assert.equal((await call('/v1/chat/completions', { model: 'gemini-test' })).status, 503);
  assert.equal(calls.length, 0);
  candidate.finishValidation(() => {});
  assert.equal((await call('/v1/models')).status, 200);
});

test('original clients reconnect after service restart without changing routes or credentials', async t => {
  const { options, home, stop, restart, calls, records } = await fixture(t);
  const [app, cli] = await Promise.all([
    client({ ...options, model: 'gemini-test' }),
    client({ ...options, client: 'cli', model: 'gemini-fast' }),
  ]);
  const url = app.env.AGY_LLM_GATEWAY_URL;
  assert.equal(url, cli.env.AGY_LLM_GATEWAY_URL);
  assert(app.env.AGY_LLM_GATEWAY_API_KEY !== cli.env.AGY_LLM_GATEWAY_API_KEY);
  const dir = join(home, `antigravity-https-${new URL(options.url).port}`);
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'identity.json'))).mode & 0o777, 0o600);
  assert.equal((await app.call('/v1/models')).status, 200);
  await assert.rejects(antigravityControl({ ...options, key: app.env.AGY_LLM_GATEWAY_API_KEY },
    'rotate', { confirm: true }), { code: 'INVALID_LOCAL_KEY' });
  await stop();
  // A pooled connection can reset before a fresh socket sees ECONNREFUSED.
  await assert.rejects(app.call('/v1/models'), error => ['ECONNRESET', 'ECONNREFUSED'].includes(error.code));
  await restart();
  const chat = '/v1/chat/completions';
  assert.equal((await app.call(chat, { model: 'gemini-test' })).status, 200);
  assert.equal((await cli.call(chat, { model: 'gemini-fast' })).status, 200);
  assert.equal((await app.call(chat, { model: 'gemini-fast' })).status, 400);
  assert.deepEqual(calls.map(c => [c.account, c.body.model]), [['demo', 'gemini-test'], ['demo', 'gemini-fast']]);
  await assert.rejects(antigravityControl(options, 'rotate', {}), { code: 'ROTATION_CONFIRMATION_REQUIRED' });
  await antigravityControl(options, 'rotate', { confirm: true });
  const rotated = await client(options);
  assert.equal(rotated.env.AGY_LLM_GATEWAY_URL, url);
  assert.equal((await rotated.call('/v1/models')).status, 200);
  assert.equal((await rotated.call('/v1/models', null, { Authorization: `Bearer ${app.env.AGY_LLM_GATEWAY_API_KEY}` })).status, 403);
  await stop();
  await restart();
  assert.equal((await rotated.call('/v1/models')).status, 200);
  assert.equal((await rotated.call('/v1/models', null, { Authorization: `Bearer ${cli.env.AGY_LLM_GATEWAY_API_KEY}` })).status, 403);
  assert(!JSON.stringify(records).includes(app.env.AGY_LLM_GATEWAY_API_KEY));
});

test('desktop App runs outside the launcher process group and is not stopped with the gateway',
  { skip: process.platform === 'win32' }, async t => {
    const { home, options, stop } = await fixture(t);
    const executable = join(home, 'fixture-app');
    await writeFile(executable, '#!/bin/sh\nexec /bin/sleep 30\n', { mode: 0o700 });
    const child = await startDetachedApp(executable, await prepareAntigravity(options), home);
    try {
      await stop();
      const group = execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(child.pid)], { encoding: 'utf8' });
      assert.equal(Number(group.trim()), child.pid);
      assert.equal(child.exitCode, null);
    } finally {
      child.ref();
      const exit = once(child, 'exit');
      if (child.kill('SIGTERM')) await exit;
    }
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

test('syncAntigravityUserConfig writes Tier 2 listSource while preserving existing user settings', async t => {
  const home = await mkdtemp(join(tmpdir(), 'rockfox-agy-usercfg-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const url = 'https://127.0.0.1:56471/v1/models-catalog';
  const file = await syncAntigravityUserConfig({ home, listSource: url });
  assert.equal(file, join(home, '.gemini', 'config', 'config.json'));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { models: { listSource: url } });

  await writeFile(file, JSON.stringify({
    plugins: { swarm: { enabled: true } },
    userSettings: { themeMode: 'THEME_MODE_INHERIT' },
    models: { defaultModelId: 'glm-5.3-flash', list: [{ modelId: 'stale' }] },
  }));
  await syncAntigravityUserConfig({ home, listSource: url });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    plugins: { swarm: { enabled: true } },
    userSettings: { themeMode: 'THEME_MODE_INHERIT' },
    models: { defaultModelId: 'glm-5.3-flash', listSource: url },
  });

  await writeFile(file, '{invalid');
  await assert.rejects(syncAntigravityUserConfig({ home, listSource: url }),
    { code: 'ANTIGRAVITY_USER_CONFIG_UNREADABLE' });
  assert.equal(await readFile(file, 'utf8'), '{invalid');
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
  assert.equal(JSON.parse((await previewClientRestore(legacy)).diffPreview).model, 'gpt-test');
  await writeFile(join(directory, legacy.backupId), JSON.stringify({ ...saved, model: 'unsafe,model' }));
  await assert.rejects(previewClientRestore(legacy), { code: 'UNSUPPORTED_RESTORE_FORMAT' });
});
