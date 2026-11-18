import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initialize, readAccount, writePrivate, createAudit, stateDirectory } from '../state.mjs';
import {
  assertM365Supported, brokerRequest, githubEnvironment, isM365Supported,
  loginMicrosoft, M365_CLIENT_ID, microsoftTokenProvider,
} from '../auth.mjs';
import { configureCodex, configureClaude, configureClaudePath, exportClaude, installService } from '../clients.mjs';
import { createProviders, limitedJson } from '../providers.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'copilot-proxy-state-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const account = { homeAccountId: 'private-home', nativeAccountId: 'private-native' };
const credential = () => ({ kind: 'credential', credential: {
  accessToken: 'private-upstream-token', account, expiresAt: Date.now() + 3600_000,
} });

test('private initialization is stable and corruption is never silently reset', async t => {
  const path = await directory(t);
  const first = await initialize(path);
  const second = await initialize(path);
  assert.equal(first.key, second.key);
  assert.equal((await stat(join(path, 'proxy.key'))).mode & 0o777, 0o600);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  await writeFile(join(path, 'proxy.key'), 'invalid');
  await assert.rejects(initialize(path), { code: 'INVALID_LOCAL_KEY' });
  await assert.rejects(readAccount(path), { code: 'M365_LOGIN_REQUIRED' });
  await writePrivate(join(path, 'm365-account.json'), '{}');
  await assert.rejects(readAccount(path), { code: 'INVALID_M365_ACCOUNT' });
});

test('injected GitHub credentials are removed without changing process environment', () => {
  const before = githubEnvironment();
  assert(!Object.hasOwn(before, 'GH_TOKEN'));
  assert(!Object.hasOwn(before, 'GITHUB_TOKEN'));
  assert.equal(before.PATH, process.env.PATH);
});

test('Microsoft sign-in persists only exact account metadata on Windows, then silently renews with single-flight acquisition', async t => {
  const path = await directory(t);
  assert.equal(M365_CLIENT_ID, '0ec893e0-5785-4de6-99da-4ed124e5296c');
  assert.equal(isM365Supported('win32'), true);
  assert.equal(isM365Supported('darwin'), false);
  await loginMicrosoft(path, undefined, async operation => {
    assert.equal(operation, 'interactive');
    return credential();
  }, 'win32');
  const saved = await readFile(join(path, 'm365-account.json'), 'utf8');
  assert(!saved.includes('private-upstream-token'));
  let calls = 0;
  const acquire = microsoftTokenProvider(path, async (operation, id) => {
    assert.equal(operation, 'silent');
    assert.equal(id, account.nativeAccountId);
    calls++;
    return credential();
  }, undefined, 'win32');
  const signal = new AbortController().signal;
  assert.deepEqual(await Promise.all([acquire(signal), acquire(signal)]), ['private-upstream-token', 'private-upstream-token']);
  await acquire(signal);
  assert.equal(calls, 1);
  await writePrivate(join(path, 'm365-account.json'), JSON.stringify({ ...account, homeAccountId: 'replacement' }));
  await assert.rejects(acquire(signal), { code: 'M365_CREDENTIAL_REJECTED' });
  await assert.rejects(loginMicrosoft(path, undefined, async () => ({ kind: 'credential', credential: null }), 'win32'),
    { code: 'M365_CREDENTIAL_REJECTED' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(acquire(controller.signal));
});

test('macOS and other unsupported M365 hosts fail closed before reading or mutating credentials', async t => {
  const path = await directory(t);
  await writePrivate(join(path, 'm365-account.json'), JSON.stringify(account));
  const before = await readFile(join(path, 'm365-account.json'), 'utf8');
  let invoked = false;
  const run = async () => { invoked = true; return credential(); };
  assert.throws(() => assertM365Supported('darwin'), { code: 'M365_PROVIDER_DISABLED', status: 503 });
  await assert.rejects(brokerRequest('accounts', undefined, undefined, 'darwin'), { code: 'M365_PROVIDER_DISABLED' });
  await assert.rejects(loginMicrosoft(path, undefined, run, 'darwin'), { code: 'M365_PROVIDER_DISABLED' });
  const acquire = microsoftTokenProvider(path, run, undefined, 'darwin');
  await assert.rejects(acquire(new AbortController().signal), { code: 'M365_PROVIDER_DISABLED' });
  assert.equal(invoked, false);
  assert.equal(await readFile(join(path, 'm365-account.json'), 'utf8'), before);
  assert.equal(stateDirectory('win32', { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'C:\\Users\\test'),
    join('C:\\Users\\test\\AppData\\Roaming', 'copilot-llm-proxy'));
  assert.equal(configureClaudePath('C:\\Users\\test', 'win32', { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' }),
    join('C:\\Users\\test\\AppData\\Local', 'Claude-3p', 'configLibrary'));
});

test('Microsoft caller cancellation does not poison another concurrent silent renewal', async t => {
  const path = await directory(t);
  await loginMicrosoft(path, undefined, async () => credential(), 'win32');
  let resolve;
  let entered;
  const started = new Promise(done => { entered = done; });
  const acquire = microsoftTokenProvider(path, async () => {
    entered();
    return new Promise(done => { resolve = done; });
  }, undefined, 'win32');
  const controller = new AbortController();
  const cancelled = acquire(controller.signal);
  await started;
  const other = acquire(new AbortController().signal);
  controller.abort();
  await assert.rejects(cancelled);
  resolve(credential());
  assert.equal(await other, 'private-upstream-token');
});

test('provider contracts preserve private fixed origins and replace all downstream authentication', async () => {
  const calls = [];
  const providers = createProviders('/unused', {
    platform: 'win32',
    tokens: { github: async () => 'github-secret', m365: async () => 'm365-secret' },
    fetch: async (url, options) => {
      calls.push([url, options]);
      return new Response('{"data":[{"id":"claude-test","supported_endpoints":["/v1/messages"]},{}]}');
    },
  });
  assert.equal(providers.isSupported('github'), true);
  assert.equal(providers.isSupported('m365'), true);
  const signal = new AbortController().signal;
  await providers.send('github', '/responses', { model: 'gpt-test' }, signal, { authorization: 'BAD' });
  await providers.send('m365', '/v1/messages', { model: 'claude-test' }, signal,
    { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'test-beta', 'x-api-key': 'BAD' });
  assert.equal(calls[0][0], 'https://api.githubcopilot.com/responses');
  assert.equal(calls[0][1].headers.Authorization, 'Bearer github-secret');
  assert.equal(calls[1][0], 'https://loki.delve.office.com/api/v1/llmapi/v1/messages');
  assert.equal(calls[1][1].headers.Authorization, 'Bearer m365-secret');
  assert.equal(calls[1][1].headers['anthropic-beta'], 'test-beta');
  assert.equal(calls[1][1].headers['x-api-key'], undefined);
  assert.equal(calls[1][1].redirect, 'error');
  const catalog = await providers.models('m365', signal);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].type, 'model');
  assert.equal(catalog[0].display_name, 'claude-test');
  providers.close();

  const darwinProviders = createProviders('/unused', {
    platform: 'darwin',
    tokens: { github: async () => 'github-secret', m365: async () => { throw Error('Must not acquire'); } },
  });
  assert.equal(darwinProviders.isSupported('github'), true);
  assert.equal(darwinProviders.isSupported('m365'), false);
  await assert.rejects(darwinProviders.send('m365', '/models', undefined, signal), { code: 'M365_PROVIDER_DISABLED' });
  darwinProviders.close();
});

test('bounded catalog parsing rejects invalid, empty, oversized and rejected upstreams', async () => {
  await assert.rejects(limitedJson(new Response('x'.repeat(100)), 10), { code: 'UPSTREAM_RESPONSE_TOO_LARGE' });
  await assert.rejects(limitedJson(new Response('invalid'), 100), { code: 'INVALID_UPSTREAM_JSON' });
  await assert.rejects(limitedJson(new Response(null), 100), { code: 'EMPTY_UPSTREAM_RESPONSE' });
  for (const [response, code] of [[new Response('{}'), 'INVALID_MODEL_CATALOG'],
    [new Response('private-error', { status: 403 }), 'CATALOG_HTTP_403']]) {
    const providers = createProviders('/unused', {
      tokens: { github: async () => 'private-token' }, fetch: async () => response,
    });
    await assert.rejects(providers.models('github', new AbortController().signal), { code });
  }
});

test('Codex configuration preserves existing provider, tools, preferences and a private restorable backup', async t => {
  const home = await directory(t);
  const first = await configureCodex({ home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'github', model: 'gpt-test' });
  assert.equal(first.backup, undefined);
  const existing = 'model_provider = "floway"\nmodel = "old-model"\nmodel_reasoning_effort = "medium"\n'
    + '[model_providers.floway]\nbase_url = "http://127.0.0.1:18088"\n'
    + '[mcp_servers.example]\ncommand = "existing-tool"\n';
  await writeFile(first.path, existing);
  const result = await configureCodex({ home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'm365', model: 'gpt-test' });
  const updated = await readFile(result.path, 'utf8');
  assert(updated.includes('model_provider = "copilot_local_m365"'));
  assert(updated.includes('model_reasoning_effort = "medium"'));
  assert(updated.includes('[model_providers.floway]'));
  assert(updated.includes('command = "existing-tool"'));
  assert(updated.includes('supports_websockets = false'));
  assert.equal(await readFile(result.backup, 'utf8'), existing);
  assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  await assert.rejects(configureCodex({ home, provider: 'm365' }), { code: 'CODEX_PROVIDER_ALREADY_CONFIGURED' });
});

test('Claude export and LaunchAgent are private, independent and do not modify an existing app configuration', async t => {
  const home = await directory(t);
  const result = await exportClaude({ directory: home, key: 'local-key', url: 'http://127.0.0.1:1234', provider: 'm365' });
  const config = JSON.parse(await readFile(result.path, 'utf8'));
  assert.equal(config.inferenceGatewayBaseUrl, 'http://127.0.0.1:1234/m365/claude');
  assert.equal(config.inferenceProvider, 'gateway');
  if (process.platform === 'darwin') {
    const service = await installService({ directory: home, port: 18189, home });
    const text = await readFile(service.path, 'utf8');
    assert(text.includes('<key>RunAtLoad</key><true/>'));
    assert(text.includes('COPILOT_PROXY_HOME'));
    assert(!text.includes('local-key'));
  }
});

test('persisted audit serializes concurrent outcomes and rotates bounded logs', async t => {
  const path = await directory(t);
  const audit = await createAudit(path);
  await Promise.all([audit({ action: 'a', outcome: 'success' }), audit({ action: 'b', outcome: 'failure' })]);
  const log = join(path, 'gateway.log');
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 2);
  await writeFile(log, 'x'.repeat(5 * 1024 * 1024 + 1));
  await audit({ action: 'rotated', outcome: 'success' });
  assert((await readFile(log, 'utf8')).includes('rotated'));
  assert((await stat(`${log}.1`)).size > 5 * 1024 * 1024);
});

test('Claude local configuration activation preserves previous entries and refuses bootstrap takeover', async t => {
  const home = await directory(t);
  const options = { home, directory: home, key: 'local-key', url: 'http://127.0.0.1:1234', provider: 'm365' };
  const first = await configureClaude(options);
  const initial = JSON.parse(await readFile(first.metaPath, 'utf8'));
  assert.equal(first.previousAppliedId, '');
  const second = await configureClaude(options);
  const updated = JSON.parse(await readFile(second.metaPath, 'utf8'));
  assert.equal(updated.entries.length, 2);
  assert.equal(updated.entries[0].id, initial.appliedId);
  assert.equal(second.previousAppliedId, initial.appliedId);
  assert.equal(JSON.parse(await readFile(second.backup, 'utf8')).appliedId, initial.appliedId);
  await writePrivate(second.metaPath, JSON.stringify({ ...updated, hybridPointer: { bootstrapUrl: 'https://company.example' } }));
  await assert.rejects(configureClaude(options), { code: 'CLAUDE_BOOTSTRAP_CONFIGURATION_PRESENT' });
  await writePrivate(second.metaPath, '{}');
  await assert.rejects(configureClaude(options), { code: 'INVALID_CLAUDE_CONFIG_LIBRARY' });
});
