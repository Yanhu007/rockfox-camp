import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { loginMicrosoft, microsoftTokenProvider } from '../auth.mjs';
import { createProviderAccountManager } from '../githubAccounts.mjs';
import { createProviders } from '../providers.mjs';
import { modelSupportedWires, supportsAntigravity, supportsClaudeMessages } from '../capabilities.mjs';
import { clientKey } from '../clientIdentity.mjs';
import {
  PROVIDER_DEFINITIONS,
  PROVIDER_IDS,
  publicProviderDefinition,
} from '../providerRegistry.mjs';
import { startGateway } from '../server.mjs';
import {
  createAudit, readGatewayKey, readM365Accounts, setM365DefaultAccount, writeModelCatalogCache, writeProviderAccountState,
} from '../state.mjs';
import { startCampServer } from '../packages/server/runtime.mjs';
import { callCamp } from '../packages/control-client/index.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'copilot-provider-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function githubStatus(hosts) {
  return {
    stdout: JSON.stringify({
      hosts: Object.fromEntries(Object.entries(hosts).map(([hostname, accounts]) => [
        hostname,
        accounts.map((account, index) => ({
          active: index === 0,
          state: 'success',
          tokenSource: 'keyring',
          ...account,
        })),
      ])),
    }),
  };
}

async function missingGithubCli() {
  throw Object.assign(new Error('GitHub CLI not installed'), { code: 'ENOENT' });
}

function agnesOptions(platform, fetch) {
  const passwords = new Map();
  return {
    platform, fetch, run: async () => githubStatus({}),
    githubTokenProvider: async () => assert.fail('Agnes must not use GitHub credentials'),
    m365Run: async () => assert.fail('Agnes must not use the Broker'),
    agnesCredentials: {
      getPassword: async (service, id) => passwords.get(`${service}:${id}`) ?? null,
      setPassword: async (service, id, key) => { passwords.set(`${service}:${id}`, key); },
      deletePassword: async (service, id) => passwords.delete(`${service}:${id}`),
    },
  };
}

test('Agnes verifies before storing, pins each key across restarts and supersedes older catalog refreshes', async t => {
  const path = await directory(t);
  const calls = [];
  const refresh = Promise.withResolvers();
  const started = Promise.withResolvers();
  const options = agnesOptions('win32', async (url, init) => {
    calls.push([url, init.headers.Authorization]);
    if (init.headers.Authorization === 'Bearer invalid') return new Response('private detail', { status: 401 });
    if (init.headers.Authorization === 'Bearer broken') return Response.json({ error: 'private detail', data: [] });
    if (init.method === 'POST') return Response.json({});
    const id = init.headers.Authorization === 'Bearer secret-b' ? 'agnes-3.0-pro' : 'agnes-3.0-flash';
    if (init.headers.Authorization === 'Bearer secret-a' && calls.length > 1) {
      started.resolve();
      await refresh.promise;
    }
    return Response.json({ data: [{ id, token: init.headers.Authorization }] });
  });
  const signal = AbortSignal.timeout(30_000);
  const providers = createProviders(path, options);
  t.after(() => providers.close());
  const login = (apiKey, account) => providers.startProviderLogin('agnes', signal, { apiKey, account });
  await assert.rejects(providers.models('agnes', signal), { code: 'AGNES_LOGIN_REQUIRED' });
  await assert.rejects(login('a\nb'), { code: 'INVALID_AGNES_API_KEY' });
  await assert.rejects(login('secret-a', 'missing'), { code: 'PROVIDER_ACCOUNT_NOT_FOUND' });
  assert.equal(calls.length, 0);
  const first = (await login('secret-a')).addedAccounts[0];
  const second = (await login('secret-b')).addedAccounts[0];
  assert.notEqual(first, second);
  assert.deepEqual(calls, ['secret-a', 'secret-b'].map(k => ['https://apihub.agnes-ai.com/v1/models', `Bearer ${k}`]));
  assert.equal((await providers.providerAccountList('agnes')).defaultAccount, first);
  await assert.rejects(login('invalid', first), { code: 'CATALOG_HTTP_401' });
  await assert.rejects(login('broken', first), { code: 'INVALID_MODEL_CATALOG' });
  await providers.send('agnes', '/responses', { model: 'agnes-3.0-flash' }, signal);
  assert.equal(calls.at(-1)[1], 'Bearer secret-a');
  const old = providers.refreshCatalog(signal, { provider: 'agnes', account: first });
  await started.promise;
  assert.equal((await login('secret-b', first)).updatedAccount, first);
  refresh.resolve();
  await old;
  assert.equal((await providers.models('agnes', signal, first))[0].id, 'agnes-3.0-pro');
  await login('secret-c', second);
  await providers.setProviderDefaultAccount('agnes', second, signal);
  providers.close();

  const restarted = createProviders(path, options);
  t.after(() => restarted.close());
  const send = account => restarted.send('agnes', '/chat/completions', { model: 'agnes-3.0-flash' },
    signal, { 'x-rockfox-provider-account': account });
  await send();
  assert.equal(calls.at(-1)[1], 'Bearer secret-c');
  await send(first);
  assert.equal(calls.at(-1)[1], 'Bearer secret-b');
  await assert.rejects(restarted.githubToken(signal, first, 'agnes'), { code: 'GITHUB_PROVIDER_REQUIRED' });
  assert(!JSON.stringify(await restarted.providerAccountLists(signal)).includes('secret-'));
  for (const file of ['agnes-accounts.json', 'model-catalog-cache.json']) {
    assert(!(await readFile(join(path, file), 'utf8')).includes('secret-'));
  }
  await restarted.removeProviderAccount('agnes', second, signal);
  assert.equal(restarted.catalogSnapshot()[`agnes:${second}`], undefined);
  await assert.rejects(send(second), { code: 'PROVIDER_ACCOUNT_NOT_FOUND' });
  assert.equal((await restarted.providerAccountList('agnes')).defaultAccount, first);
  await restarted.removeProviderAccount('agnes', first, signal);
  assert.deepEqual((await restarted.providerAccountList('agnes')).accounts, []);
  await assert.rejects(send(), { code: 'AGNES_LOGIN_REQUIRED' });
});

test('Agnes login cancellation and unavailable system credentials never produce an account or a plaintext fallback', async t => {
  const path = await directory(t);
  const started = Promise.withResolvers();
  const options = agnesOptions('darwin', async (_url, { signal, headers }) => {
    if (headers.Authorization === 'Bearer cancel-me') {
      started.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return Response.json({ data: [{ id: 'agnes-3.0-pro' }] });
  });
  options.agnesCredentials.setPassword = async () => { throw new Error('secret-vault-error'); };
  const providers = createProviders(path, options);
  t.after(() => providers.close());
  const login = apiKey => providers.startProviderLogin('agnes', AbortSignal.timeout(15_000), { apiKey });
  const pending = login('cancel-me');
  await started.promise;
  await assert.rejects(login('busy'), { code: 'AGNES_ACCOUNT_BUSY' });
  assert.equal(providers.cancelProviderLogin('agnes').status, 'cancelled');
  await assert.rejects(pending, { code: 'OPERATION_CANCELLED' });
  await assert.rejects(login('secret-test'), { code: 'AGNES_KEYCHAIN_UNAVAILABLE' });
  assert(!JSON.stringify(providers.providerLoginStatus('agnes')).includes('secret-'));
  await assert.rejects(readFile(join(path, 'agnes-accounts.json')), { code: 'ENOENT' });
  assert.deepEqual(providers.catalogSnapshot(), {});
});

test('Agnes discovery, scoped and unified native inference use only the verified account and protocol headers', async t => {
  const path = await directory(t);
  const calls = [];
  const stream = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n';
  const options = agnesOptions('darwin', async (url, init) => {
    calls.push({ url, ...init });
    if (init.method === 'GET') return Response.json({ data: [
      { id: 'agnes-3.0-flash' }, { id: 'agnes-image-2.5-flash' }, { id: 'agnes-sys1-1.0' },
      { id: 'agnes-2.5-pro', supported_endpoints: ['/v1/chat/completions'] }, { id: 'agnes-video-example' },
    ] });
    if (url.endsWith('/systemone')) return Response.json({ answers: { is_true: { type: 'noul', noul: 0 } } });
    if (url.endsWith('/images/generations')) return Response.json({ data: [{ url: 'https://example.invalid/fixture' }] });
    if (JSON.parse(init.body).stream) return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json({ content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 2, output_tokens: 1 } });
  });
  const providers = createProviders(path, options);
  const key = 'local-gateway-key';
  const records = [];
  const gateway = await startGateway({ directory: path, home: join(path, 'home'), env: {}, platform: 'darwin',
    port: 0, key, providers, audit: async record => records.push(record) });
  t.after(async () => { await gateway.close(); providers.close(); });
  const request = (route, body, headers) => fetch(`${gateway.url}${route}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert((await (await request('/health')).json()).providers.includes('agnes'));
  assert.equal((await (await request('/v1/models')).json()).partial, false);
  const provider = 'agnes';
  const apiKey = 'agnes-fixture-secret';
  await assert.rejects(gateway.invoke('accounts.login', { provider, apiKey }), { status: 409 });
  await assert.rejects(gateway.invoke('accounts.login', { provider, apiKey: key, confirm: true }), { status: 400 });
  await assert.rejects(gateway.invoke('accounts.login', { provider, apiKey: clientKey(key, 'vscode'), confirm: true }),
    { code: 'INVALID_AGNES_API_KEY' });
  await assert.rejects(gateway.invoke('accounts.login', { provider: 'github-personal', apiKey, confirm: true }),
    { code: 'INVALID_OPERATION_INPUT' });
  assert.equal(calls.length, 0);
  const flow = await gateway.invoke('accounts.login', { provider, apiKey, confirm: true });
  const [account] = flow.addedAccounts;
  assert.equal(flow.status, 'complete');
  await assert.rejects(gateway.invoke('quota', { provider, account }), { code: 'GITHUB_PROVIDER_REQUIRED' });
  const catalog = await gateway.invoke('models.list', { provider: 'unified' });
  const id = `agnes/${account}/agnes-3.0-flash`;
  const wires = name => modelSupportedWires(catalog.data.find(m => m.id === `agnes/${account}/${name}`));
  assert.deepEqual(wires('agnes-3.0-flash'), ['responses', 'messages', 'chat']);
  assert.deepEqual(wires('agnes-2.5-pro'), ['chat']);
  assert.deepEqual(wires('agnes-video-example'), []);
  assert(catalog.data.some(m => m.id === 'agnes/agnes-3.0-flash' && m.isDefaultAlias));
  assert.equal(calls.length, 1);
  const chat = { model: id, messages: [{ role: 'user', content: 'OK' }], stream: true };
  assert.equal(await (await request('/v1/chat/completions', chat)).text(), stream);
  assert.equal(calls.at(-1).url, 'https://apihub.agnes-ai.com/v1/chat/completions');
  assert.equal(calls.at(-1).headers.Accept, 'text/event-stream');
  assert.deepEqual(JSON.parse(calls.at(-1).body), { ...chat, model: 'agnes-3.0-flash' });
  const base = `/providers/agnes/accounts/${account}/v1`;
  assert.equal((await request(`${base}/responses`, { model: 'agnes-3.0-flash', input: 'OK' })).status, 200);
  assert.equal(calls.at(-1).url, 'https://apihub.agnes-ai.com/v1/responses');
  await gateway.invoke('models.test', { provider, providerAccount: account, model: 'agnes-image-2.5-flash', wire: 'images', confirm: true });
  assert.equal(calls.at(-1).url, 'https://apihub.agnes-ai.com/v1/images/generations');
  assert.equal(JSON.parse(calls.at(-1).body).size, '1024x1024');
  assert(!('n' in JSON.parse(calls.at(-1).body)));
  await gateway.invoke('models.test', { provider: 'unified', model: `agnes/${account}/agnes-sys1-1.0`, wire: 'systemone', confirm: true });
  assert.equal(calls.at(-1).url, 'https://apihub.agnes-ai.com/v1/systemone');
  assert.equal(JSON.parse(calls.at(-1).body).questions.is_true.type, 'noul');
  assert(calls.every(call => call.headers.Authorization === `Bearer ${apiKey}` && call.redirect === 'error'));
  const messages = await request('/providers/agnes/v1/messages?beta=true', { model: 'agnes-3.0-flash', messages: [] },
    { 'anthropic-beta': 'fixture', 'x-api-key': key });
  assert.equal(messages.status, 200);
  const last = calls.at(-1);
  assert.equal(last.url, 'https://apihub.agnes-ai.com/v1/messages?beta=true');
  assert.equal(last.headers['x-api-key'], apiKey);
  assert.equal(last.headers.Authorization, undefined);
  assert.equal(last.headers['anthropic-version'], '2023-06-01');
  assert.equal(last.headers['anthropic-beta'], 'fixture');
  assert(calls.every(call => !('Copilot-Integration-Id' in call.headers) && !('X-ClientType' in call.headers)));
  const count = calls.length;
  assert.equal((await request(`${base}/embeddings`, { model: 'agnes-3.0-flash' })).status, 409);
  assert.equal((await request('/v1/chat/completions', chat, { 'X-Rockfox-Provider-Account': 'wrong' })).status, 400);
  assert.equal(calls.length, count);
  assert(records.some(record => record.action === 'messages' && record.providerAccount === account
    && !record.githubAccount && record.usage.totalTokens === 3));
  assert(!JSON.stringify({ records, flow, catalog, state: await gateway.invoke('overview') }).includes(apiKey));
});

test('Agnes keeps live capability denials and Claude Desktop uses exact Messages IDs on both routes', async t => {
  const directoryPath = await directory(t);
  const sent = [];
  const providers = createProviders(directoryPath, {
    ...agnesOptions('win32', async (url, init) => {
      if (init.method === 'GET') return Response.json({ data: [
        { id: 'agnes-3.0-flash' },
        { id: 'agnes-3.0-pro', capabilities: { supports: { tool_calls: false } } },
        { id: 'agnes-2.5-pro', policy: { state: 'disabled' } },
        { id: 'agnes-2.5-pro-beta', model_picker_enabled: false },
        { id: 'another', supported_endpoints: ['/v1/messages', '/v1/chat/completions'],
          capabilities: { supports: { streaming: false } } },
        { id: 'claude-chat-only', supported_endpoints: ['/v1/chat/completions'] },
      ] });
      sent.push({ url, model: JSON.parse(init.body).model, token: init.headers['x-api-key'] });
      return Response.json({ content: [{ type: 'text', text: 'OK' }] });
    }),
    enabledProviders: ['agnes'],
  });
  const key = 'local-key';
  const gateway = await startGateway({ directory: directoryPath, home: join(directoryPath, 'home'), env: {},
    platform: 'win32', providers, key, port: 0, audit: async () => {} });
  t.after(async () => { await gateway.close(); providers.close(); });
  const login = apiKey => gateway.invoke('accounts.login', { provider: 'agnes', apiKey, confirm: true });
  const [a] = (await login('first-key')).addedAccounts;
  const [b] = (await login('second-key')).addedAccounts;
  const raw = 'agnes-3.0-flash';
  const ids = [a, b].map(account => `agnes/${account}/${raw}`);
  const all = (await gateway.invoke('models.list', { provider: 'unified' })).data;
  assert.deepEqual(all.filter(supportsClaudeMessages).map(item => item.id), ids);
  assert.deepEqual(all.filter(item => supportsAntigravity(item, true)).map(item => item.id),
    [a, b].flatMap(account => [`agnes/${account}/${raw}`, `agnes/${account}/claude-chat-only`]));
  const request = (path, model) => fetch(gateway.url + path, {
    method: model ? 'POST' : 'GET',
    headers: { 'x-api-key': clientKey(key, 'claude'), 'Content-Type': 'application/json' },
    body: model && JSON.stringify({ model, messages: [{ role: 'user', content: 'OK' }] }),
  });
  assert.deepEqual((await (await request('/v1/models')).json()).data.map(item => item.id), ids);
  for (const id of [ids[1], encodeURIComponent(ids[1])]) {
    assert.equal((await (await request(`/v1/models/${id}?beta=true`)).json()).id, ids[1]);
  }
  const scoped = `/providers/agnes/accounts/${a}/claude/v1`;
  assert.deepEqual((await (await request(`${scoped}/models`)).json()).data.map(item => item.id), [raw]);
  for (const id of ['claude-chat-only', 'agnes-3.0-pro', 'absent']) {
    assert.equal((await request(`${scoped}/models/${id}`)).status, 404);
    assert.equal((await request(`${scoped}/messages`, id)).status, 400);
  }
  assert.equal((await request('/v1/chat/completions', ids[0])).status, 403);
  assert.equal((await request('/v1/messages', ids[1])).status, 200);
  assert.equal((await request(`${scoped}/messages`, raw)).status, 200);
  assert.deepEqual(sent, ['second-key', 'first-key'].map(token => ({
    url: 'https://apihub.agnes-ai.com/v1/messages', model: raw, token,
  })));
});

test('provider registry and account manager isolate all GitHub hosts and github.com account classes', async t => {
  const path = await directory(t);
  assert.deepEqual(PROVIDER_IDS, [
    'microsoft-ghe',
    'msft-ghe',
    'github-emu',
    'github-personal',
    'm365',
    'zhipu',
    'agnes',
  ]);
  assert.deepEqual(
    PROVIDER_DEFINITIONS.filter(provider => provider.kind === 'github').map(provider => provider.host),
    ['microsoft.ghe.com', 'msft.ghe.com', 'github.com', 'github.com'],
  );

  const hosts = {
    'microsoft.ghe.com': [{ login: 'shared' }, { login: 'microsoft-b' }],
    'msft.ghe.com': [{ login: 'shared' }, { login: 'msft-b' }],
    'github.com': [{ login: 'emu-user' }, { login: 'personal-user' }],
  };
  const tokenCalls = [];
  const manager = createProviderAccountManager(path, {
    run: async (_command, args) => {
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({ [hostname]: hosts[hostname] || [] });
    },
    classify: async ({ login }) => login === 'emu-user'
      ? 'github-emu'
      : 'github-personal',
    tokenProvider: async (_signal, account, hostname) => {
      tokenCalls.push([hostname, account]);
      return `secret-${hostname}-${account}`;
    },
  });

  const state = await manager.all();
  assert.equal(state.providers.length, 4);
  assert.deepEqual(
    state.providers.map(provider => [provider.providerId, provider.accounts.map(account => account.login)]),
    [
      ['microsoft-ghe', ['shared', 'microsoft-b']],
      ['msft-ghe', ['shared', 'msft-b']],
      ['github-emu', ['emu-user']],
      ['github-personal', ['personal-user']],
    ],
  );
  assert.deepEqual(state.unassignedAccounts, []);
  await assert.rejects(manager.locate('shared'), {
    code: 'GITHUB_ACCOUNT_NOT_FOUND',
  });
  assert.equal(await manager.locate('personal-user'), 'github-personal');
  assert.equal(await manager.resolve('msft-ghe', 'shared'), 'shared');
  assert.equal(
    await manager.token('github-emu', undefined, 'emu-user'),
    'secret-github.com-emu-user',
  );
  assert.equal(
    tokenCalls.at(-1)[0],
    'github.com',
  );
  await manager.setDefault('github-personal', 'personal-user');
  await manager.setDefault('msft-ghe', 'shared');

  const persisted = await readFile(join(path, 'provider-accounts.json'), 'utf8');
  assert(!persisted.includes('secret-'));
  assert.equal(JSON.parse(persisted).assignments['github.com']['emu-user'], 'github-emu');
  assert.equal(JSON.parse(persisted).defaults['github-personal'], 'personal-user');
  assert.equal(JSON.parse(persisted).defaults['msft-ghe'], 'shared');
  assert.equal(JSON.parse(persisted).legacyGithub.providerId, 'github-personal');
  manager.close();
});

test('Zhipu keys use stable local accounts, isolated defaults and explicit replacement', async t => {
  const state = await directory(t);
  const signal = new AbortController().signal;
  const calls = [];
  const open = () => createProviders(state, {
    platform: 'win32', run: () => assert.fail('Unexpected gh call'),
    fetch: async (_url, init) => { calls.push(init.headers.Authorization); return Response.json({}); },
  });
  const first = open();
  const save = (apiKey, account) => first.startProviderLogin('zhipu', signal, { apiKey, account });
  await assert.rejects(save('bad\nkey'), { code: 'INVALID_ZHIPU_API_KEY' });
  const [a, b] = await Promise.all([save('fixture-a'), save('fixture-b')]);
  const [alice] = a.addedAccounts;
  const [bob] = b.addedAccounts;
  assert.notEqual(alice, bob);
  await assert.rejects(save('fixture-b', alice), { code: 'ZHIPU_ACCOUNT_EXISTS' });
  await assert.rejects(save('fixture-other', 'missing'), { code: 'PROVIDER_ACCOUNT_NOT_FOUND' });
  assert.equal((await save('fixture-renewed', alice)).updatedAccount, alice);
  await first.setProviderDefaultAccount('zhipu', bob, signal);
  first.close();

  const restored = open();
  t.after(() => restored.close());
  const list = await restored.providerAccountList('zhipu', signal);
  assert.equal(list.defaultAccount, bob);
  assert(!JSON.stringify([a, b, list]).includes('fixture-'));
  const send = account => restored.send('zhipu', '/responses', { model: 'glm-5.4' }, signal,
    { 'x-rockfox-provider-account': account });
  await send();
  await send(alice);
  await restored.removeProviderAccount('zhipu', bob, signal);
  await assert.rejects(send(), { code: 'ZHIPU_DEFAULT_REQUIRED' });
  await assert.rejects(send(bob), { code: 'PROVIDER_ACCOUNT_NOT_FOUND' });
  assert.deepEqual(calls, ['Bearer fixture-b', 'Bearer fixture-renewed']);
  const next = await restored.startProviderLogin('zhipu', signal, { apiKey: 'fixture-c' });
  assert(!next.addedAccounts.includes(bob));
  const file = join(state, 'zhipu-accounts.json');
  assert(!(await readFile(file, 'utf8')).includes('fixture-b'));
  await writeFile(file, '{broken');
  await assert.rejects(restored.startProviderLogin('zhipu', signal, { apiKey: 'fixture-next' }),
    { code: 'ZHIPU_KEY_READ_FAILED' });
  assert.equal(await readFile(file, 'utf8'), '{broken');
});

test('missing gh still blocks unified writes for stored or previously discovered GitHub accounts', async t => {
  const state = await directory(t);
  const home = await directory(t);
  await writeProviderAccountState(state, {
    version: 1, defaults: { 'msft-ghe': 'saved' }, assignments: { 'github.com': { demo: 'github-personal' } },
  });
  await writeModelCatalogCache(state, { entries: { 'microsoft-ghe:prior': {
    provider: 'microsoft-ghe', account: 'prior', checkedAt: new Date().toISOString(), models: [{ id: 'old-model' }],
  } } });
  const providers = createProviders(state, {
    platform: 'darwin', run: missingGithubCli, fetch: async () => assert.fail('Unexpected upstream call'),
  });
  const gateway = await startGateway({ directory: state, home, port: 0, env: {}, key: 'fixture', platform: 'darwin',
    providers, audit: async () => {}, clientHubOptions: { detect: async () => ({ status: 'installed', running: false }) } });
  t.after(async () => { await gateway.close(); providers.close(); });
  await gateway.invoke('accounts.login', { provider: 'zhipu', apiKey: 'fixture.private', confirm: true });
  const catalog = await gateway.invoke('models.list', { provider: 'unified' });
  assert.equal(catalog.partial, true);
  assert(catalog.errors.some(row => row.provider === 'microsoft-ghe' && row.code === 'ACCOUNT_DISCOVERY_INCOMPLETE'));
  for (const provider of ['msft-ghe', 'github-personal']) {
    assert(catalog.errors.some(row => row.provider === provider && row.code === 'GITHUB_CLI_NOT_FOUND'));
  }
  await assert.rejects(gateway.invoke('clients.preview', { client: 'codex', provider: 'unified', launch: false }),
    { code: 'INCOMPLETE_MODEL_CATALOG' });
});

test('Zhipu works through the unified gateway without gh and preserves the three native protocols', async t => {
  const state = await directory(t);
  const home = await directory(t);
  const calls = [];
  const apiKey = 'fixture-zhipu.secret';
  const completed = 'event:response.completed\ndata:{"type":"response.completed","response":{"status":"completed"}}\n\n';
  const providers = createProviders(state, {
    platform: 'darwin', run: missingGithubCli,
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      const body = JSON.parse(init.body);
      if (body.input === 'reject') return Response.json({ success: false, code: 401, msg: `ignored ${apiKey}` });
      if (body.stream) return new Response(url.endsWith('/responses') ? completed : 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
      return Response.json({ type: 'message', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    },
  });
  const server = await startCampServer({ directory: state, home, env: {}, platform: 'darwin',
    port: 0, providers, notify: async () => {},
    clientHubOptions: { arch: 'arm64', detect: async () => ({ status: 'installed', running: false }) },
  });
  t.after(() => server.close());
  const key = await readGatewayKey(state);
  const call = (id, input = {}) => callCamp(id, input, { directory: state });
  const request = (path, body, extra = {}) => fetch(`${server.url}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': key, 'content-type': 'application/json', ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
  const provider = 'zhipu';
  assert.equal((await request('/providers/zhipu/v1/models')).status, 401);
  await assert.rejects(call('accounts.login', { provider, apiKey }), { code: 'PROVIDER_LOGIN_CONFIRMATION_REQUIRED' });
  await assert.rejects(call('accounts.login', { provider: 'github-personal', apiKey, confirm: true }),
    { code: 'INVALID_OPERATION_INPUT' });
  const login = await call('accounts.login', { provider, apiKey, confirm: true });
  const [account] = login.addedAccounts;
  const base = `/providers/zhipu/accounts/${account}/v1`;
  const full = `zhipu/${account}/glm-5.4`;
  const scoped = await (await request(`${base}/models`)).json();
  assert.equal(scoped.source, 'preset');
  assert.deepEqual(scoped.data.find(item => item.id === 'glm-5.4').supported_endpoints,
    ['/responses', '/v1/messages', '/chat/completions']);
  const catalog = await (await request('/v1/models')).json();
  assert.equal(catalog.partial, false, JSON.stringify(catalog.errors));
  assert(catalog.data.some(item => item.id === full && item.providerAccount === account));
  const desktop = await call('clients.preview', { client: 'codex', launch: false });
  assert.equal(desktop.provider, 'unified');
  assert.equal(desktop.model, full);
  const client = 'codex-cli';
  const plan = await call('clients.preview', { client, provider: 'unified', model: full, launch: false });
  await call('clients.connect', { client, planId: plan.planId, confirm: true });
  const config = await readFile(join(home, '.codex', 'config.toml'), 'utf8');
  assert(config.includes(`model = "${full}"`) && config.includes('wire_api = "responses"'));
  assert(!config.includes(apiKey));
  const modelFile = await readFile(join(home, '.codex', 'rockfox-copilot_local_unified-models.json'), 'utf8');
  const codex = JSON.parse(modelFile).models.find(item => item.slug === full);
  assert.equal(codex.context_window, 512000);
  assert.deepEqual(codex.supported_reasoning_levels.map(row => row.effort), ['low', 'high', 'max']);
  const overview = await call('overview');
  assert.equal(overview.providers.find(row => row.id === 'github-personal').hostError, 'GITHUB_CLI_NOT_FOUND');
  const summary = overview.providers.find(row => row.id === provider);
  assert.equal(summary.accounts[0].overallState, 'unverified');
  assert.equal(summary.healthState, 'unverified');
  await assert.rejects(call('quota', { provider, account }), { code: 'GITHUB_PROVIDER_REQUIRED' });
  assert.deepEqual(calls, []);

  const responses = { model: 'glm-5.4', input: 'say ok', store: false, stream: true, reasoning: { effort: 'max' } };
  const result = await request('/v1/responses', { ...responses, model: full }, { 'x-api-key': clientKey(key, 'codex') });
  assert.equal(await result.text(), completed);
  const messages = { model: 'glm-5.3-flash', max_tokens: 32, messages: [{ role: 'user', content: 'say ok' }] };
  assert.equal((await request(`${base}/messages?beta=true`, messages, {
    'anthropic-version': '2023-06-01', 'anthropic-beta': 'fixture-beta',
  })).status, 200);
  const chat = { model: 'glm-5.4', stream: true, messages: messages.messages, thinking: { type: 'enabled' } };
  assert.equal(await (await request('/providers/zhipu/v1/chat/completions', chat)).text(), 'data: [DONE]\n\n');
  assert.deepEqual(calls.map(call => call.url), [
    'https://open.bigmodel.cn/api/v1/responses',
    'https://open.bigmodel.cn/api/anthropic/v1/messages?beta=true',
    'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions',
  ]);
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [responses, messages, chat]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${apiKey}`);
    assert.equal(call.headers['x-api-key'], undefined);
    assert.equal(call.headers['Copilot-Integration-Id'], undefined);
    assert.equal(call.headers['X-ClientType'], undefined);
    assert.equal(call.redirect, 'error');
  }
  assert.equal(calls[1].headers['anthropic-beta'], 'fixture-beta');
  assert.equal((await request(`${base}/embeddings`, { model: 'glm-5.4', input: 'test' })).status, 400);
  assert.equal((await request('/v1/responses', { ...responses, model: 'zhipu/missing/glm-5.4' })).status, 404);
  assert.equal(calls.length, 3);
  for (const stream of [false, true]) {
    const rejected = await request(`${base}/responses`, { ...responses, input: 'reject', stream });
    assert.equal(rejected.status, 401);
    assert(!JSON.stringify(await rejected.json()).includes(apiKey));
  }
  const logs = await call('logs.list');
  assert(logs.data.some(row => row.clientId === 'codex' && row.providerAccount === account && !row.githubAccount
    && row.model === 'glm-5.4' && row.outcome === 'success'));
  assert(!JSON.stringify([login, overview, scoped, catalog, logs, modelFile, plan, await call('accounts.list')]).includes(apiKey));
  const latest = async () => (await call('overview')).providers.find(row => row.id === provider).accounts[0];
  assert.equal((await latest()).overallState, 'auth_error');
  await call('accounts.login', { provider, account, apiKey: 'fixture-new', confirm: true });
  assert.equal((await latest()).overallState, 'unverified');
  await call('accounts.remove', { provider, account, confirm: true });
  assert.equal((await request(`${base}/responses`, responses)).status, 401);
  const afterRemoval = await (await request('/v1/models')).json();
  assert(!afterRemoval.data.some(model => model.id.startsWith('zhipu/')));
  await server.close();
});

test('GitHub account login is scoped to the selected provider host and classifies new accounts', async t => {
  const path = await directory(t);
  let loggedIn = false;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: value => child.written = String(value) };
  child.kill = () => {};
  const commands = [];
  const openedUrls = [];
  const manager = createProviderAccountManager(path, {
    run: async (_command, args) => {
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({
        [hostname]: loggedIn ? [{ login: `${hostname.split('.')[0]}-account` }] : [],
      });
    },
    classify: async () => 'github-emu',
    spawn: (command, args) => {
      commands.push([command, args]);
      return child;
    },
    launchBrowser: async url => {
      openedUrls.push(url);
      return true;
    },
  });
  const flow = await manager.startLogin('microsoft-ghe');
  assert.equal(flow.providerId, 'microsoft-ghe');
  assert.equal(flow.host, 'microsoft.ghe.com');
  assert(commands[0][1].includes('microsoft.ghe.com'));
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(child.written, '\n');
  child.stderr.emit('data', '! One-time code (WXYZ-1234) copied to clipboard\n');
  assert.equal(manager.loginStatus('microsoft-ghe').code, 'WXYZ-1234');
  child.stderr.emit(
    'data',
    'Open this URL to continue in your web browser: https://microsoft.ghe.com/login/device\n',
  );
  assert.equal(
    manager.loginStatus('microsoft-ghe').verificationUrl,
    'https://microsoft.ghe.com/login/device',
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(openedUrls, ['https://microsoft.ghe.com/login/device']);
  assert.equal(manager.loginStatus('microsoft-ghe').browserOpened, true);
  loggedIn = true;
  child.emit('close', 0);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(manager.loginStatus('microsoft-ghe').status, 'complete');
  assert.deepEqual(manager.loginStatus('microsoft-ghe').addedAccounts, ['microsoft-account']);
  manager.close();
});

test('github.com login uses the explicitly selected Provider when automatic metadata is ambiguous', async t => {
  const path = await directory(t);
  let loggedIn = false;
  const openedUrls = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {} };
  child.kill = () => {};
  const manager = createProviderAccountManager(path, {
    run: async () => githubStatus({
      'github.com': loggedIn ? [{ login: 'work_emu' }] : [],
    }),
    classify: async () => 'github-personal',
    launchBrowser: async url => {
      openedUrls.push(url);
      return true;
    },
    spawn: () => child,
  });
  const expectedEmuUrl = 'https://github.com/enterprises/microsoft/sso?return_to=https://github.com/login/device';
  const started = await manager.startLogin('github-emu');
  assert.equal(started.verificationUrl, expectedEmuUrl);
  child.stderr.emit('data', '! One-time code (ABCD-1234) copied to clipboard\n');
  child.stderr.emit(
    'data',
    'Open this URL to continue in your web browser: https://github.com/login/device\n',
  );
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(manager.loginStatus('github-emu').verificationUrl, expectedEmuUrl);
  assert.deepEqual(openedUrls, [expectedEmuUrl]);
  loggedIn = true;
  child.emit('close', 0);
  for (const deadline = Date.now() + 15_000; Date.now() < deadline && manager.loginStatus('github-emu').status !== 'complete';) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(manager.loginStatus('github-emu').status, 'complete');
  const state = await manager.accounts('github-emu');
  assert.equal(state.defaultAccount, 'work_emu');
  assert.deepEqual(state.accounts.map(account => account.login), ['work_emu']);
  const personal = await manager.accounts('github-personal');
  assert.equal(personal.accounts.length, 0);
  manager.close();
});

function credential(homeAccountId, nativeAccountId) {
  return {
    kind: 'credential',
    credential: {
      accessToken: `token-${nativeAccountId}`,
      account: { homeAccountId, nativeAccountId },
      expiresAt: Date.now() + 3_600_000,
    },
  };
}

test('M365 keeps multiple broker bindings with account-isolated token acquisition', async t => {
  const path = await directory(t);
  const first = await loginMicrosoft(
    path,
    undefined,
    async () => credential('home-a', 'native-a'),
    'win32',
  );
  const second = await loginMicrosoft(
    path,
    undefined,
    async () => credential('home-b', 'native-b'),
    'win32',
  );
  assert.equal(first.id === second.id, false);
  const state = await readM365Accounts(path);
  assert.equal(state.accounts.length, 2);
  assert.equal(state.defaultAccount, first.id);
  assert.equal(state.accounts[0].nativeAccountId, 'native-a');
  await assert.rejects(loginMicrosoft(path, undefined, async () => credential('other', 'other'), 'win32', first.id),
    { code: 'M365_CREDENTIAL_REJECTED' });
  const renewed = await loginMicrosoft(path, undefined, async () => credential('home-a', 'native-a'), 'win32', first.id);
  assert.equal(renewed.id, first.id);
  assert.deepEqual(await readM365Accounts(path), state);
  await setM365DefaultAccount(path, second.id);
  assert.equal((await readM365Accounts(path)).defaultAccount, second.id);

  const acquired = [];
  const acquire = microsoftTokenProvider(path, async (operation, id) => {
    acquired.push([operation, id]);
    return id === 'native-a'
      ? credential('home-a', 'native-a')
      : credential('home-b', 'native-b');
  }, undefined, 'win32');
  assert.equal(await acquire(undefined, first.id), 'token-native-a');
  assert.equal(await acquire(undefined, second.id), 'token-native-b');
  assert.deepEqual(acquired, [
    ['silent', 'native-a'],
    ['silent', 'native-b'],
  ]);
  const providers = createProviders(path, { platform: 'win32' });
  const publicAccounts = await providers.providerAccountList(
    'm365',
    new AbortController().signal,
  );
  assert(!JSON.stringify(publicAccounts).includes('native-a'));
  assert(!JSON.stringify(publicAccounts).includes('home-a'));
  providers.close();
  const multiState = await readFile(join(path, 'm365-accounts.json'), 'utf8');
  assert(!multiState.includes('token-native'));
  assert(!multiState.includes('undefined'));
});

test('canonical providers use host-specific origins and expose no credential material', async t => {
  const path = await directory(t);
  const hosts = {
    'microsoft.ghe.com': [{ login: 'microsoft-user' }],
    'msft.ghe.com': [{ login: 'msft-user' }],
    'github.com': [{ login: 'emu-user' }, { login: 'personal-user' }],
  };
  const calls = [];
  const providers = createProviders(path, {
    platform: 'win32',
    run: async (_command, args) => {
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({ [hostname]: hosts[hostname] || [] });
    },
    classifyGithubAccount: async ({ login }) =>
      login === 'emu-user' ? 'github-emu' : 'github-personal',
    githubTokenProvider: async (_signal, account, hostname) =>
      `secret-${hostname}-${account}`,
    m365Run: async () => credential('home-m365', 'native-m365'),
    loginMicrosoft: async directory => {
      await loginMicrosoft(
        directory,
        undefined,
        async () => credential('home-m365', 'native-m365'),
        'win32',
      );
      return (await readM365Accounts(directory)).accounts[0];
    },
    fetch: async (url, init) => {
      calls.push([url, init]);
      return Response.json({ data: [{ id: 'model-test' }] });
    },
  });
  await loginMicrosoft(
    path,
    undefined,
    async () => credential('home-m365', 'native-m365'),
    'win32',
  );
  assert.deepEqual(providers.providerIds(), PROVIDER_IDS);
  const catalogs = [];
  for (const [provider, account] of [
    ['microsoft-ghe', 'microsoft-user'],
    ['msft-ghe', 'msft-user'],
    ['github-emu', 'emu-user'],
    ['github-personal', 'personal-user'],
  ]) {
    catalogs.push(await providers.models(provider, new AbortController().signal, account));
  }
  const m365 = (await readM365Accounts(path)).defaultAccount;
  catalogs.push(await providers.models('m365', new AbortController().signal, m365));
  assert(catalogs.every(models => models[0].id === 'model-test'));
  assert.equal(
    calls[0][0],
    'https://copilot-api.microsoft.ghe.com/models',
  );
  assert.equal(
    calls[2][0],
    'https://api.githubcopilot.com/models',
  );
  assert.equal(
    calls[4][0],
    'https://loki.delve.office.com/api/v1/llmapi/models',
  );
  assert(calls.every(([, init]) => !String(init.headers.Authorization).includes('undefined')));
  assert(!JSON.stringify(providers.providerDefinitions()).includes('secret-'));
  providers.close();
});

test('Windows candidate accepts a GitHub-only account but not a lost M365 binding or a failed catalog', async t => {
  const home = await directory(t);
  const state = join(home, 'state');
  const requests = [];
  let failed = false;
  const start = () => startCampServer({
    directory: state, home, platform: 'win32', env: {}, port: 0, validate: true, notify: async () => {},
    providers: createProviders(state, {
      platform: 'win32',
      run: async (_command, args) => {
        const host = args[args.indexOf('--hostname') + 1];
        return githubStatus({ [host]: host === 'github.com' ? [{ login: 'demo' }] : [] });
      },
      classifyGithubAccount: async () => 'github-personal',
      githubTokenProvider: async () => 'fixture',
      m365Run: async () => assert.fail('No M365 binding'),
      fetch: async (url, init) => {
        requests.push([init.method, new URL(url).pathname]);
        return failed ? new Response(null, { status: 503 })
          : Response.json({ data: Array.from({ length: 501 }, (_, i) => ({
            id: `gpt-fixture-${i}`, supported_endpoints: ['/responses'],
          })) });
      },
    }),
  });
  const accounts = join(state, 'provider-accounts.json');
  const cache = join(state, 'model-catalog-cache.json');
  failed = true;
  await assert.rejects(start(), { code: 'RUNTIME_CATALOG_FAILED' });
  await assert.rejects(readFile(accounts), { code: 'ENOENT' });
  await assert.rejects(readFile(cache), { code: 'ENOENT' });
  failed = false;
  const candidate = await start();
  t.after(candidate.close);
  assert.deepEqual(requests, [['GET', '/models'], ['GET', '/models']]);
  await assert.rejects(readFile(accounts), { code: 'ENOENT' });
  await assert.rejects(readFile(cache), { code: 'ENOENT' });
  const call = (op, input) => callCamp(op, input, { directory: state });
  const { instanceId } = await call('server.info', {});
  await call('server.activate', { instanceId, confirm: true });
  const catalog = await call('models.list', { provider: 'unified' });
  assert.equal(catalog.partial, false);
  assert(catalog.data.some(item => item.id === 'github-personal/demo/gpt-fixture-500'));
  assert.equal(JSON.parse(await readFile(accounts, 'utf8')).assignments['github.com'].demo, 'github-personal');
  await candidate.close();
  await writeModelCatalogCache(state, { entries: { 'm365:prior': {
    provider: 'm365', account: 'prior', checkedAt: new Date().toISOString(), models: [{ id: 'gpt-prior' }],
  } } });
  const before = await readFile(cache);
  await assert.rejects(start(), { code: 'RUNTIME_CATALOG_FAILED' });
  assert.deepEqual(await readFile(cache), before);
});

test('unified catalog and inference route canonical provider/account/model IDs without collisions', async t => {
  const path = await directory(t);
  const definitions = PROVIDER_DEFINITIONS.map(provider =>
    publicProviderDefinition(provider.id));
  const accountMap = {
    'microsoft-ghe': 'shared',
    'msft-ghe': 'shared',
    'github-emu': 'emu-user',
    'github-personal': 'personal-user',
    m365: 'm365-a',
    zhipu: 'key-1',
    agnes: 'shared',
  };
  const calls = [];
  const audit = await createAudit(path);
  const providers = {
    providerIds: () => PROVIDER_IDS,
    providerDefinitions: () => definitions,
    isSupported: () => true,
    legacyGithubProvider: async account => account === 'emu-user' ? 'github-emu' : 'github-personal',
    providerForGithubAccount: async account =>
      account === 'emu-user' ? 'github-emu' : 'github-personal',
    providerAccountList: async provider => ({
      providerId: provider,
      ...publicProviderDefinition(provider),
      defaultAccount: accountMap[provider],
      accounts: [{
        [publicProviderDefinition(provider).kind === 'github' ? 'login' : 'id']: accountMap[provider],
        state: 'success',
      }],
      unassignedAccounts: [],
    }),
    models: async (provider, _signal, account) => [{
      id: `${provider}-model`,
      display_name: `${provider} model`,
      supported_endpoints: ['/responses'],
      selectedAccount: account,
    }],
    send: async (provider, endpoint, body, _signal, headers, metadata) => {
      metadata.providerId = provider;
      metadata.providerAccount = headers['x-rockfox-provider-account'] || accountMap[provider];
      if (publicProviderDefinition(provider).kind === 'github') metadata.githubAccount = metadata.providerAccount;
      calls.push({ provider, endpoint, body, headers });
      return Response.json({ output: [{ content: [{ type: 'output_text', text: 'OK' }] }] });
    },
  };
  const gateway = await startGateway({
    key: 'provider-test-key',
    providers,
    audit,
    port: 0,
    directory: path,
    home: join(path, 'home'),
    env: {},
  });
  t.after(() => gateway.close());
  const request = (route, body) => fetch(`${gateway.url}${route}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer provider-test-key', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const catalog = await (await request('/v1/models')).json();
  assert(catalog.data.some(model => model.id === 'microsoft-ghe/shared/microsoft-ghe-model'));
  assert(catalog.data.some(model => model.id === 'msft-ghe/shared/msft-ghe-model'));
  assert(catalog.data.some(model => model.id === 'github-emu/emu-user/github-emu-model'));
  assert(catalog.data.some(model => model.id === 'm365/m365-a/m365-model'));
  assert(catalog.data.some(model => model.id === 'agnes/shared/agnes-model' && !model.githubAccount));
  assert(catalog.data.some(model => model.id === 'github-personal/github-personal-model'
    && model.isDefaultAlias));
  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0];
  assert(cookie);
  const state = await (await fetch(`${gateway.url}/admin/api/state`, {
    headers: { Cookie: cookie },
  })).json();
  assert.deepEqual(state.providers.map(provider => provider.id), PROVIDER_IDS);
  assert(state.providers.every(provider => provider.accountCount === 1));
  const accountState = await (await fetch(`${gateway.url}/admin/api/providers/accounts?provider=msft-ghe`, {
    headers: { Cookie: cookie },
  })).json();
  assert.equal(accountState.defaultAccount, 'shared');

  const inference = await request('/v1/responses', {
    model: 'github-emu/emu-user/github-emu-model',
    stream: false,
  });
  assert.equal(inference.status, 200);
  assert.equal(calls.at(-1).provider, 'github-emu');
  assert.equal(calls.at(-1).body.model, 'github-emu-model');
  assert.equal(calls.at(-1).headers['x-rockfox-provider-account'], 'emu-user');

  const scoped = await request(
    '/providers/msft-ghe/accounts/shared/v1/responses',
    { model: 'msft-ghe-model', stream: false },
  );
  assert.equal(scoped.status, 200);
  await scoped.json();
  assert.equal(calls.at(-1).provider, 'msft-ghe');
  assert.equal(calls.at(-1).headers['x-rockfox-provider-account'], 'shared');
  const callCount = calls.length;
  const unknownAccount = await request('/v1/responses', {
    model: 'github-emu/not-this-account/github-emu-model',
    stream: false,
  });
  assert.equal(unknownAccount.status, 404);
  assert.equal(calls.length, callCount);
  assert.equal((await request('/health')).status, 200);
  await gateway.close();
  const records = (await readFile(join(path, 'gateway.log'), 'utf8')).trim().split('\n').map(JSON.parse);
  const terminal = records.find(record => record.id === scoped.headers.get('x-request-id'));
  assert.equal(terminal.provider, 'msft-ghe');
  assert.equal(terminal.providerAccount, 'shared');
});

test('provider manager caches per-account model catalogs locally and refreshes on demand', async t => {
  const path = await directory(t);
  const hosts = { 'github.com': [{ login: 'alice' }] };
  let fetchCount = 0;
  const makeProviders = () => createProviders(path, {
    platform: 'darwin',
    run: async (_cmd, args) => {
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({ [hostname]: hosts[hostname] || [] });
    },
    classifyGithubAccount: async () => 'github-personal',
    githubTokenProvider: async () => 'secret-token',
    fetch: async () => {
      fetchCount++;
      return Response.json({ data: [{ id: `gpt-v${fetchCount}`, supported_endpoints: ['/responses'] }] });
    },
  });
  const first = makeProviders();
  t.after(() => first.close());
  const models1 = await first.models('github-personal', new AbortController().signal, 'alice');
  assert.equal(models1[0].id, 'gpt-v1');
  assert.equal(fetchCount, 1);

  // Second read hits in-memory cache without another upstream fetch.
  const models2 = await first.models('github-personal', new AbortController().signal, 'alice');
  assert.equal(models2[0].id, 'gpt-v1');
  assert.equal(fetchCount, 1);

  // Persisted cache survives restart without hitting upstream or storing tokens.
  await new Promise(resolve => setTimeout(resolve, 20));
  const rawCache = await readFile(join(path, 'model-catalog-cache.json'), 'utf8');
  assert(!rawCache.includes('secret-token'));
  const second = makeProviders();
  t.after(() => second.close());
  const models3 = await second.models('github-personal', new AbortController().signal, 'alice');
  assert.equal(models3[0].id, 'gpt-v1');
  assert.equal(fetchCount, 1);

  // Explicit refresh bypasses cache and updates the snapshot.
  await second.refreshCatalog(new AbortController().signal, {
    provider: 'github-personal',
    account: 'alice',
  });
  assert.equal(fetchCount, 2);
  const models4 = await second.models('github-personal', new AbortController().signal, 'alice');
  assert.equal(models4[0].id, 'gpt-v2');
  assert.equal(second.catalogSnapshot()['github-personal:alice'].modelCount, 1);
});

test('refreshCatalog exposes transient 503 failure with stale cache, triggers change on recovery, and refuses stale bypass on 403', async t => {
  const path = await directory(t);
  let mode = 'ok';
  const changedEvents = [];
  const providers = createProviders(path, {
    platform: 'darwin',
    catalogTtlMs: 60_000,
    onCatalogChange: ({ changedKeys }) => changedEvents.push([...changedKeys]),
    run: async (_cmd, args) => {
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({
        [hostname]: hostname === 'github.com' ? [{ login: 'alice' }] : [],
      });
    },
    classifyGithubAccount: async () => 'github-personal',
    githubTokenProvider: async () => 'secret-token',
    fetch: async () => {
      if (mode === '503') return new Response('unavailable', { status: 503 });
      if (mode === '403') return new Response('not authorized to use this Copilot feature', { status: 403 });
      return Response.json({ data: [{ id: 'gpt-stable', supported_endpoints: ['/responses'] }] });
    },
  });
  t.after(() => providers.close());

  const initial = await providers.models('github-personal', new AbortController().signal, 'alice');
  assert.equal(initial[0].id, 'gpt-stable');
  const firstSnap = providers.catalogSnapshot()['github-personal:alice'];
  assert.equal(firstSnap.stale, false);
  assert(firstSnap.lastSuccessAt);

  // Transient 503 preserves stale models and original lastSuccessAt, while reporting ok: false.
  mode = '503';
  const failedRefresh = await providers.refreshCatalog(new AbortController().signal, {
    provider: 'github-personal',
    account: 'alice',
  });
  assert.equal(failedRefresh.ok, false);
  assert.equal(failedRefresh.failed, 1);
  assert.equal(failedRefresh.results[0].error, 'CATALOG_HTTP_503');
  assert.equal(failedRefresh.results[0].stale, true);
  const staleSnap = providers.catalogSnapshot()['github-personal:alice'];
  assert.equal(staleSnap.stale, true);
  assert.equal(staleSnap.error, 'CATALOG_HTTP_503');
  assert.equal(staleSnap.lastSuccessAt, firstSnap.lastSuccessAt);
  const staleMeta = {};
  const staleModels = await providers.models('github-personal', new AbortController().signal, 'alice', staleMeta);
  assert.equal(staleModels[0].id, 'gpt-stable');
  assert.equal(staleMeta.catalogStale, true);

  // Recovery with the SAME model list clears stale and notifies change listeners so skipped sync retries.
  const eventsBeforeRecovery = changedEvents.length;
  mode = 'ok';
  const recovered = await providers.refreshCatalog(new AbortController().signal, {
    provider: 'github-personal',
    account: 'alice',
  });
  assert.equal(recovered.ok, true);
  assert.equal(providers.catalogSnapshot()['github-personal:alice'].stale, false);
  assert.equal(changedEvents.length, eventsBeforeRecovery + 1);

  // 403 policy rejection must NOT serve stale models.
  mode = '403';
  const denied = await providers.refreshCatalog(new AbortController().signal, {
    provider: 'github-personal',
    account: 'alice',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.results[0].stale, false);
  await assert.rejects(
    providers.models('github-personal', new AbortController().signal, 'alice'),
    { code: 'COPILOT_FEATURE_NOT_AUTHORIZED' },
  );
});

test('provider account manager falls back cleanly when older gh CLI rejects --no-refresh', async t => {
  const path = await directory(t);
  const invocations = [];
  const providers = createProviders(path, {
    platform: 'darwin',
    run: async (_cmd, args) => {
      invocations.push([...args]);
      if (args.includes('--no-refresh')) {
        const err = new Error('Command failed: unknown flag: --no-refresh');
        err.stderr = 'unknown flag: --no-refresh';
        throw err;
      }
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({
        [hostname]: hostname === 'github.com' ? [{ login: 'alice' }] : [],
      });
    },
    classifyGithubAccount: async () => 'github-personal',
    githubTokenProvider: async () => 'secret-token',
  });
  t.after(() => providers.close());

  const personal = await providers.providerAccountList('github-personal', new AbortController().signal, true);
  assert.deepEqual(personal.accounts.map(a => a.login), ['alice']);
  assert.equal(invocations.filter(args => args.includes('--no-refresh')).length, 1);

  // Subsequent host queries remember supportsNoRefresh = false and skip the failing flag.
  await providers.providerAccountList('msft-ghe', new AbortController().signal, true);
  assert.equal(invocations.filter(args => args.includes('--no-refresh')).length, 1);
});

test('provider account manager supports removing an account, clearing its catalog cache, and updating authorization', async t => {
  const path = await directory(t);
  let accounts = [{ login: 'alice' }, { login: 'bob' }];
  const logoutCalls = [];
  const visibleCommands = [];
  const providers = createProviders(path, {
    platform: 'darwin',
    run: async (_cmd, args, options) => {
      if (!options.windowsHide) visibleCommands.push(args[1]);
      if (args[0] === 'auth' && args[1] === 'logout') {
        logoutCalls.push([...args]);
        const user = args[args.indexOf('--user') + 1];
        accounts = accounts.filter(item => item.login !== user);
        return { stdout: '', stderr: '' };
      }
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({
        [hostname]: hostname === 'github.com' ? accounts : [],
      });
    },
    classifyGithubAccount: async () => 'github-personal',
    githubTokenProvider: async () => 'secret-token',
    fetch: async () => Response.json({
      data: [{ id: 'gpt-test', supported_endpoints: ['/responses'] }],
    }),
  });
  t.after(() => providers.close());

  await providers.setProviderDefaultAccount('github-personal', 'bob', new AbortController().signal);
  await providers.models('github-personal', new AbortController().signal, 'bob');
  assert(providers.catalogSnapshot()['github-personal:bob']);

  const removed = await providers.removeProviderAccount('github-personal', 'bob', new AbortController().signal);
  assert.equal(removed, 'bob');
  assert.equal(logoutCalls.length, 1);
  assert.deepEqual(logoutCalls[0], ['auth', 'logout', '--hostname', 'github.com', '--user', 'bob']);
  assert.equal(providers.catalogSnapshot()['github-personal:bob'], undefined);

  const after = await providers.providerAccountList('github-personal', new AbortController().signal, true);
  assert.deepEqual(after.accounts.map(a => a.login), ['alice']);
  assert.equal(after.defaultAccount, 'alice');
  assert.deepEqual(visibleCommands, []);
});

test('device login copies one-time code to clipboard BEFORE launching browser, isolates target accounts, and records updatedAccount', async t => {
  const path = await directory(t);
  const events = [];
  const children = [];
  const hosts = { 'msft.ghe.com': [{ login: 'enterprise_user' }] };
  const manager = createProviderAccountManager(path, {
    run: async (_cmd, args) => {
      const hostname = args[args.indexOf('--hostname') + 1];
      return githubStatus({ [hostname]: hosts[hostname] || [] });
    },
    spawn: () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: Object.assign(new EventEmitter(), { write() {} }),
        kill() {},
      });
      children.push(child);
      return child;
    },
    copyCode: async code => {
      events.push(`copy:${code}`);
      await new Promise(resolve => setTimeout(resolve, 15));
      events.push('copy:done');
      return true;
    },
    launchBrowser: async url => {
      events.push(`open:${url}`);
      return true;
    },
  });
  t.after(() => manager.close());

  const flow = await manager.startLogin('msft-ghe', undefined, { account: 'enterprise_user' });
  assert.equal(flow.mode, 'update');
  assert.equal(flow.targetAccount, 'enterprise_user');

  // Different target account on same provider must be rejected with 409 rather than reusing enterprise_user's flow.
  await assert.rejects(
    manager.startLogin('msft-ghe', undefined, { account: 'other_user' }),
    { code: 'GITHUB_LOGIN_IN_PROGRESS' },
  );
  // Same target account reuses the active flow.
  assert.equal((await manager.startLogin('msft-ghe', undefined, { account: 'enterprise_user' })).id, flow.id);

  children[0].stderr.emit(
    'data',
    '! First copy your one-time code: 7788-AABB\nOpen this URL to continue in your web browser: https://msft.ghe.com/login/device\n',
  );
  await new Promise(resolve => setTimeout(resolve, 40));

  const waiting = manager.loginStatus('msft-ghe');
  assert.equal(waiting.code, '7788-AABB');
  assert.equal(waiting.codeCopied, true);
  assert.equal(waiting.browserOpened, true);
  assert.deepEqual(events, [
    'copy:7788-AABB',
    'copy:done',
    'open:https://msft.ghe.com/login/device',
  ]);

  children[0].stderr.emit('data', '✓ Logged in as enterprise_user\n');
  children[0].emit('close', 0);
  await new Promise(resolve => setTimeout(resolve, 25));
  const done = manager.loginStatus('msft-ghe');
  assert.equal(done.status, 'complete');
  assert.equal(done.updatedAccount, 'enterprise_user');
  await manager.startLogin('msft-ghe', undefined, { account: 'enterprise_user' });
  children[1].stderr.emit('data', '✓ Logged in as different-user\n');
  children[1].emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.loginStatus('msft-ghe').error, 'GITHUB_LOGIN_ACCOUNT_MISMATCH');
  assert.equal(manager.loginStatus('msft-ghe').updatedAccount, null);
});
