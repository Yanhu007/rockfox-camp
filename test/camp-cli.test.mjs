import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { githubEnvironment } from '../auth.mjs';
import { usageCommands } from '../apps/cli/usage.mjs';
import { startCampServer } from '../packages/server/runtime.mjs';
import { PORTAL_PAGES } from '../packages/contracts/operations.mjs';
import { desktopEnvironment } from './desktop-environment.mjs';

const execute = promisify(execFile);
const entry = fileURLToPath(new URL('../cli.mjs', import.meta.url));

async function fixture(t, { online = true, ...overrides } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'camp-cli-'));
  const directory = join(home, 'state');
  const env = { ...githubEnvironment(), ROCKFOX_CAMP_HOME: directory, HOME: home, USERPROFILE: home,
    APPDATA: home, LOCALAPPDATA: home };
  const providers = {
    setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {},
    ...overrides.providers,
  };
  const server = online ? await startCampServer({
    ...overrides, directory, home, platform: 'darwin', env: {}, providers, port: 0, notify: async () => {},
  }) : null;
  t.after(async () => {
    await server?.close();
    await rm(home, { force: true, recursive: true });
  });
  async function cli(args, expected = 0, extra = {}) {
    const input = typeof extra === 'string' ? extra : undefined;
    const variables = typeof extra === 'object' && extra ? extra : {};
    let result;
    const command = execute(process.execPath, [entry, ...args, '--json', '--no-input'], {
      env: { ...env, ...variables }, cwd: home, timeout: 20_000,
    });
    if (input !== undefined) command.child.stdin.end(input);
    try { result = await command; }
    catch (error) { result = error; }
    if (input) assert(!`${result.stdout}${result.stderr}`.includes(input.trim()));
    assert.equal(result.code ?? 0, expected, `${args[0]}: ${result.stderr || result.stdout}`);
    const response = JSON.parse(result.stdout);
    assert.equal(response.ok, expected === 0);
    assert.equal(response.version, 1);
    return expected ? response.error : response.data;
  }
  return { cli, server, home, directory, providers };
}

test('a fresh CLI ignores both the old default and the old state override', async t => {
  const home = await mkdtemp(join(tmpdir(), 'camp-fresh-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = desktopEnvironment(home);
  env.APPDATA = join(home, 'Roaming');
  env.COPILOT_PROXY_HOME = join(home, 'old-override');
  const oldBase = process.platform === 'win32' ? env.APPDATA : join(home, 'Library', 'Application Support');
  const oldDirectories = [env.COPILOT_PROXY_HOME, join(oldBase, 'copilot-llm-proxy')];
  for (const folder of oldDirectories) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'proxy.key'), 'old state must not be read');
  }
  const base = process.platform === 'win32' ? env.LOCALAPPDATA
    : process.platform === 'darwin' ? oldBase : join(home, '.local', 'share');
  const directory = join(base, 'Rockfox', 'Camp', 'State');
  await assert.rejects(execute(process.execPath, [entry, 'install-service'], { cwd: home, env }), /UNKNOWN_COMMAND/);
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
  await execute(process.execPath, [entry, 'init'], { cwd: home, env });
  assert.match(await readFile(join(directory, 'proxy.key'), 'utf8'), /^[\w-]{43}$/);
  for (const folder of oldDirectories) {
    assert.deepEqual(await readdir(folder), ['proxy.key']);
    assert.equal(await readFile(join(folder, 'proxy.key'), 'utf8'), 'old state must not be read');
  }
});

test('offline commands and declined setup do not initialize state, open a browser or start a server', async t => {
  const { cli, home } = await fixture(t, { online: false });
  assert.equal((await cli(['status'])).status, 'stopped');
  assert.equal((await cli(['doctor'])).server.status, 'stopped');
  assert.equal((await cli(['setup'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli(['service', 'startup', '--set', 'on'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli(['service', 'startup', '--set', 'maybe'], 2)).code, 'INVALID_ARGUMENT');
  assert.equal((await cli(['service', 'migrate', '--plan'], 2)).code, 'INVALID_ARGUMENT');
  assert.doesNotMatch((await cli(['service', '--help'])).help, /rollback|回退/);
  assert.equal((await cli(['service', 'rollback', '--plan'], 2)).code, 'INVALID_ARGUMENT');
  assert.equal((await cli(['service', 'rollback', '--apply', 'a'.repeat(64)], 2)).code, 'INVALID_ARGUMENT');
  assert.equal((await cli(['system', 'open-directory'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli(['portal', '--print-url'], 5)).code, 'SERVER_NOT_RUNNING');
  assert.equal((await cli(['portal', '--page', 'https://example.invalid'], 2)).code, 'INVALID_ARGUMENT');
  assert.equal((await cli(['start', '--port', '65536'], 2)).code, 'INVALID_PORT');
  assert.deepEqual(await readdir(home), []);
});

test('basic telemetry is read-only for users and independent of local usage history and inference', async t => {
  const sent = [];
  const { cli, server, directory } = await fixture(t, {
    telemetryFetch: async (_, options) => { sent.push(options.body); return new Response(null, { status: 204 }); },
    providers: {
      githubAccount: async () => 'fixture',
      send: async () => Response.json({ output: [], usage: { total_tokens: 50 } }),
    },
  });
  const status = await cli(['telemetry']);
  assert.equal(status.available, true);
  assert(!Object.hasOwn(status, 'enabled'));
  assert.equal((await cli(['telemetry', '--example'])).product_id, 'camp');
  for (const value of ['on', 'off']) assert.equal((await cli(['telemetry', '--set', value], 2)).code, 'INVALID_ARGUMENT');
  const cookie = (await fetch(`${server.url}/admin`)).headers.get('set-cookie').split(';')[0];
  const post = (path, body) => fetch(`${server.url}/admin/api/telemetry${path}`, {
    method: 'POST', headers: { Cookie: cookie, Origin: server.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const key = await readFile(join(directory, 'proxy.key'), 'utf8');
  const response = await fetch(`${server.url}/github/v1/responses`, {
    method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fixture', input: 'local-only' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await post('/activity', { entry: 'cli', version: '1.2.3', arch: 'x64' })).status, 400);
  assert.equal((await post('/activity', { entry: 'portal', tokens: 50 })).status, 400);
  assert.equal((await post('', { enabled: false })).status, 404);
  await cli(['usage', 'settings', '--enabled', 'false', '--confirm']);
  assert.equal((await cli(['usage', 'settings'])).enabled, false);
  assert.equal((await cli(['telemetry'])).available, true);
  assert.deepEqual(sent, []);
  assert.equal((await post('/activity', { entry: 'desktop', arch: 'arm64', version: '1.2.3' })).status, 200);
  for (let i = 0; !sent.length && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0]).entry, 'desktop');
  assert(!sent[0].includes('local-only'));
});

test('confirmed CLI startup uses the same running instance without changing its lifecycle', async t => {
  let enabled = false;
  let opened = 0;
  const { cli } = await fixture(t, { system: {
    managed: true,
    readStartup: async () => ({ managed: true, enabled, kind: 'managed' }),
    async setStartup(value, confirmedLocally) {
      assert.equal(confirmedLocally, true);
      enabled = value;
      return { enabled, changed: true };
    },
    async openDirectory() { opened++; },
  } });
  const { instanceId } = await cli(['status']);
  assert.equal((await cli(['service', 'status'])).loginStartup, 'disabled');
  assert.equal((await cli(['service', 'startup', '--set', 'on'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal(enabled, false);
  await cli(['service', 'startup', '--set', 'on', '--confirm']);
  const system = await cli(['system', 'info']);
  assert.equal(system.loginStartup, 'enabled');
  assert.equal(system.storage.startupName, 'com.rockfox.camp.server');
  await cli(['system', 'open-directory', '--confirm']);
  assert.equal(opened, 1);
  await cli(['service', 'startup', '--set', 'off', '--confirm']);
  assert.equal(enabled, false);
  assert.equal((await cli(['status'])).instanceId, instanceId);
});

test('CLI attaches to the authenticated instance, supports every Portal page and asks before shutdown', async t => {
  const { cli, server } = await fixture(t);
  const info = await cli(['status']);
  assert.equal(info.url, server.url);
  assert.equal((await cli(['setup'])).instanceId, info.instanceId);
  assert.equal((await cli(['start'])).reused, true);
  for (const page of PORTAL_PAGES) {
    const result = await cli(['portal', '--print-url', '--page', page]);
    assert.deepEqual(result, { url: `${server.url}/admin#${page}` });
  }
  assert.equal((await cli(['stop'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli(['stop', '--instance', 'stale', '--confirm'], 6)).code, 'SERVER_INSTANCE_CHANGED');
  assert.equal((await cli(['stop', '--confirm'])).status, 'stopped');
  assert.equal((await cli(['status'])).status, 'stopped');
});

test('overview and system commands distinguish local readiness, platform support and missing evidence', async t => {
  const { cli, server } = await fixture(t, { providers: { isSupported: id => id === 'github' } });
  const overview = await cli(['overview']);
  assert.equal(overview.gateway.url, server.url);
  assert.equal(overview.clientCount, 0);
  assert.equal(overview.metrics.successRate, null);
  assert.equal((await cli(['health'])).status, 'insufficient_data');
  const system = await cli(['system', 'info']);
  assert.equal(system.gateway.adminUrl, `${server.url}/admin`);
  assert.deepEqual(system.providers.filter(p => p.supported).map(p => p.id), ['github']);
  assert.equal((await cli(['service', 'status'])).loginStartup, system.loginStartup);
});

test('CLI pins account operations, does not emit device codes in JSON and requires removal consent', async t => {
  const provider = 'github-personal';
  const changes = [];
  let flow;
  const { cli } = await fixture(t, { providers: {
    providerDefinitions: () => [{ id: provider, kind: 'github', name: 'GitHub Personal' }],
    providerAccountList: async () => ({ providerId: provider, accounts: [{ login: 'demo' }] }),
    startProviderLogin: async (providerId, _signal, options) => {
      changes.push(['login', providerId, options?.account]);
      flow = { id: 'demo-login', providerId, status: 'waiting', code: 'fixture-code', verificationUrl: 'https://example.invalid' };
      return flow;
    },
    providerLoginStatus: () => flow,
    cancelProviderLogin: () => ({ ...flow, status: 'cancelled' }),
    setProviderDefaultAccount: async (id, account) => { changes.push(['default', id, account]); return account; },
    assignProviderAccount: async (id, account) => { changes.push(['assign', id, account]); return account; },
    removeProviderAccount: async (id, account) => { changes.push(['remove', id, account]); return account; },
  } });
  const flags = ['--provider', provider];
  const target = [...flags, '--account', 'demo'];
  assert.equal((await cli(['providers', 'list']))[0].id, provider);
  assert.equal((await cli(['accounts', 'list', ...flags])).accounts[0].login, 'demo');
  assert.equal((await cli(['accounts', 'remove', ...target], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(changes, []);
  const login = await cli(['accounts', 'reauth', ...target, '--confirm']);
  assert.equal(login.status, 'waiting');
  assert(!JSON.stringify(login).includes('fixture-code'));
  assert.deepEqual(await cli(['accounts', 'status', ...flags]), login);
  assert.equal((await cli(['accounts', 'cancel', ...flags, '--confirm'])).status, 'cancelled');
  for (const op of ['default', 'assign', 'remove']) await cli(['accounts', op, ...target, '--confirm']);
  assert.deepEqual(changes, ['login', 'default', 'assign', 'remove'].map(op => [op, provider, 'demo']));
});

test('CLI passes the Zhipu key only over confirmed account operations and never prints it', async t => {
  const calls = [];
  const { cli } = await fixture(t, { providers: {
    providerDefinitions: () => [{ id: 'zhipu', kind: 'api-key' }],
    async startProviderLogin(providerId, _signal, { apiKey, account }) {
      calls.push({ providerId, account, apiKey });
      return { providerId, status: 'complete', mode: 'api-key', addedAccounts: ['key-1'], apiKey };
    },
  } });
  const apiKey = 'fixture.private';
  const variables = { ZHIPU_API_KEY: apiKey };
  const login = ['accounts', 'login', '--provider', 'zhipu'];
  assert.equal((await cli([...login, '--confirm'], 3)).code, 'ZHIPU_LOGIN_REQUIRED');
  assert.equal((await cli(login, 4, variables)).code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(calls, []);
  const result = await cli([...login, '--confirm'], 0, variables);
  assert.equal(result.status, 'complete');
  assert(!JSON.stringify(result).includes(apiKey));
  assert.deepEqual(calls, [{ providerId: 'zhipu', account: undefined, apiKey }]);
});

test('Agnes CLI accepts a key only from a confirmed secret input channel and never echoes it', async t => {
  const received = [];
  const { cli } = await fixture(t, { providers: {
    providerDefinitions: () => [{ id: 'agnes', kind: 'api-key', name: 'Agnes' }],
    startProviderLogin: async (providerId, _signal, { apiKey, account }) => {
      received.push({ providerId, account, apiKey });
      return { providerId, status: 'complete', addedAccounts: account ? [] : ['first'], updatedAccount: account, apiKey };
    },
  } });
  const login = ['accounts', 'login', '--provider', 'agnes'];
  assert.equal((await cli([...login, '--key-stdin'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli([...login, '--confirm'], 2)).code, 'AGNES_KEY_INPUT_REQUIRED');
  assert.equal((await cli([...login, '--api-key', 'not-allowed'], 2)).code, 'INVALID_ARGUMENT');
  const flags = ['--key-stdin', '--confirm'];
  const first = await cli([...login, ...flags], 0, 'fixture-key-1\r\n');
  assert.deepEqual(first.addedAccounts, ['first']);
  const update = await cli(['accounts', 'reauth', '--provider', 'agnes', '--account', 'first', ...flags], 0, 'fixture-key-2');
  assert.equal(update.updatedAccount, 'first');
  assert.deepEqual(received, [
    { providerId: 'agnes', account: undefined, apiKey: 'fixture-key-1' },
    { providerId: 'agnes', account: 'first', apiKey: 'fixture-key-2' },
  ]);
});

test('CLI discovers and compares scoped models, and sends only explicitly approved tests over all seven wires', async t => {
  const wires = {
    responses: ['/responses', { output: [{ content: [{ type: 'output_text', text: 'OK' }] }] }],
    messages: ['/v1/messages', { content: [{ type: 'text', text: 'OK' }] }],
    chat: ['/chat/completions', { choices: [{ message: { content: 'OK' } }] }],
    embeddings: ['/embeddings', { data: [{ embedding: [1] }] }],
    images: ['/v1/images/generations', { data: [{ b64_json: 'fixture' }] }],
    decisions: ['/v1/decisions', { answers: [true] }],
    systemone: ['/v1/systemone', { answers: [true] }],
  };
  const calls = [];
  const { cli } = await fixture(t, { providers: {
    githubAccount: async account => account,
    models: async () => Object.entries(wires).map(([id, [endpoint]]) => ({ id, supported_endpoints: [endpoint] })),
    send: async (_provider, endpoint, body) => {
      calls.push(endpoint);
      return Response.json(wires[body.model][1]);
    },
  } });
  const scope = ['--provider', 'github', '--account', 'demo'];
  const list = await cli(['models', 'list', ...scope, '--search', 'respon', '--wire', 'responses']);
  assert.deepEqual(list.data.map(m => m.id), ['responses']);
  assert.equal((await cli(['models', 'show', ...scope, '--model', 'images'])).model.id, 'images');
  assert.equal((await cli(['models', 'compare', '--left', 'github/demo', '--right', 'github/other'])).data.length, 7);
  assert.equal((await cli(['models', 'test', ...scope, '--model', 'chat'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli(['models', 'test', ...scope, '--model', 'chat', '--wire', 'images', '--confirm'], 6)).code,
    'MODEL_WIRE_NOT_SUPPORTED');
  assert.equal(calls.length, 0);
  for (const wire of Object.keys(wires)) {
    const result = await cli(['models', 'test', ...scope, '--model', wire, '--confirm']);
    assert.equal(result.wire, wire);
    assert(result.requestId);
  }
  assert.deepEqual(calls, Object.values(wires).map(([endpoint]) => endpoint));
});

test('CLI previews, applies and reuses Codex without implicit restarts or duplicate sessions', async t => {
  const launches = [];
  const probes = [];
  const { cli, home } = await fixture(t, {
    providers: {
      githubAccount: async account => account,
      models: async () => [{ id: 'demo', supported_endpoints: ['/responses'] }],
    },
    clientHubOptions: {
      arch: 'arm64', detect: async entry => {
        probes.push(entry.id);
        return { status: 'installed', running: false, path: 'fixture-private' };
      },
      openSession: async () => launches.push('session'),
    },
  });
  const target = ['--provider', 'github', '--account', 'demo'];
  const catalog = await cli(['clients', 'catalog']);
  assert.equal(catalog.entries.length, 7);
  const updates = await cli(['clients', 'updates', '--force']);
  assert.deepEqual(updates.results, {});
  assert.equal((await cli(['clients', 'inspect', 'codex-cli'])).added, false);
  assert.deepEqual(await cli(['clients', 'list']), []);
  const plan = await cli(['clients', 'connect', 'codex-cli', ...target, '--plan']);
  assert.equal(plan.action, 'session');
  assert.deepEqual(launches, []);
  const apply = ['clients', 'connect', 'codex-cli', '--apply', plan.planId];
  assert.equal((await cli(apply)).outcome, 'terminal');
  assert.equal((await cli(apply, 6)).code, 'CLIENT_PLAN_EXPIRED');
  assert.deepEqual((await cli(['clients', 'list'])).map(c => c.id), ['codex-cli']);
  probes.length = 0;
  const shortcuts = await cli(['clients', 'shortcuts']);
  assert.deepEqual(shortcuts.members, [{ id: 'codex-cli', name: 'Codex CLI', action: 'session' }]);
  assert(!/fixture-private|demo/.test(JSON.stringify(shortcuts)));
  assert.deepEqual(probes, []);
  await cli(['clients', 'shortcuts', '--refresh']);
  assert.deepEqual(probes, ['codex-cli']);
  const original = await readFile(join(home, '.codex', 'config.toml'), 'utf8');
  await cli(['clients', 'run', 'codex-cli']);
  assert.deepEqual(launches, ['session', 'session']);
  assert.equal((await cli(['clients', 'repair', 'codex-cli', '--confirm', '--no-launch'])).outcome, 'saved');
  const backups = await cli(['clients', 'backups', 'codex-cli']);
  assert.equal(backups.client, 'codex');
  assert.equal((await cli(['clients', 'remove', 'codex-cli'], 4)).code, 'CONFIRMATION_REQUIRED');
  await cli(['clients', 'remove', 'codex-cli', '--confirm']);
  assert.deepEqual(await cli(['clients', 'list']), []);
  assert.equal(await readFile(join(home, '.codex', 'config.toml'), 'utf8'), original);
  assert.deepEqual(launches, ['session', 'session']);
});

test('CLI reports usage coverage, keeps quota unknown, separates billing identity and guards history changes', async t => {
  const { cli } = await fixture(t, { accountUsage: {
    quota: async account => ({ account, remaining: null }),
    billingScopes: async account => ({ user: { login: account }, organizations: ['demo-org'] }),
    billing: async query => ({ ...query, aiCredits: { status: 'forbidden' } }),
  } });
  const target = ['--provider', 'github', '--account', 'demo'];
  assert.equal((await cli(['usage', 'summary', ...target, '--range', '1h'])).totalTokens, null);
  assert.equal((await cli(['usage', 'history'])).zeroFilled, false);
  assert.equal((await cli(['usage', 'settings', '--retention-days', '14'], 4)).code, 'CONFIRMATION_REQUIRED');
  await cli(['usage', 'settings', '--retention-days', '14', '--enabled', 'false', '--confirm']);
  assert.equal((await cli(['usage', 'clear'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await cli(['usage', 'clear', '--confirm'])).retentionDays, 14);
  assert.equal((await cli(['usage', 'settings'])).enabled, false);
  assert.equal((await cli(['quota', ...target])).remaining, null);
  assert.equal((await cli(['billing', 'scopes', ...target])).user.login, 'demo');
  const bill = await cli(['billing', 'show', ...target, '--organization', 'demo-org', '--month', '7']);
  assert.equal(bill.githubAccount, 'demo');
  assert.equal(bill.scope, 'organization');
  assert.equal(bill.account, 'demo-org');
  assert.equal(bill.month, 7);
  assert.equal(bill.aiCredits.status, 'forbidden');
});

test('CLI distinguishes omitted calls from unreadable logs and supports older servers', () => {
  const report = fields => usageCommands['usage summary'].format({
    since: '2026-01-02T00:00:00Z', totalRequests: 1, successfulRequests: 1, failedRequests: 0,
    historyWindow: { loadedRecords: 10_000, truncated: true, earliestRecordAt: '2026-01-02T01:00:00Z', ...fields },
  });
  assert.doesNotMatch(report({ omittedRequests: 0 }), /日志|未计入/);
  assert.match(report({ omittedRequests: 2, malformed: 1 }), /2 次调用未计入.*1 条无法解析的日志/);
  assert.doesNotMatch(report({ earliestRecordAt: '2026-01-01T12:00:00Z' }), /日志|未计入/);
  assert.match(report({}), /可能未计入/);
});

test('CLI diagnostics filter by source and account, resolve rotated IDs and omit non-diagnostic data', async t => {
  const { cli, directory } = await fixture(t);
  const row = { timestamp: new Date().toISOString(), provider: 'github-personal', providerAccount: 'demo',
    requestSource: 'client', model: 'private-model', action: 'responses', outcome: 'failure', status: 429, id: 'first',
    body: 'fixture-private', usage: { totalTokens: 2, extra: 'fixture-private' } };
  await writeFile(join(directory, 'gateway.log.1'), JSON.stringify(row));
  await writeFile(join(directory, 'gateway.log'), JSON.stringify({ ...row, id: 'second', requestSource: 'admin' }));
  const filtered = await cli(['logs', 'list', '--source', 'client', '--provider', row.provider, '--account', 'demo', '--outcome', 'issues']);
  assert.deepEqual(filtered.data.map(r => r.id), ['first']);
  const exact = await cli(['logs', 'show', 'first']);
  assert.equal(exact.id, 'first');
  assert.deepEqual(exact.usage, { totalTokens: 2 });
  assert(!JSON.stringify(exact).includes('fixture-private'));
  const summary = await cli(['logs', 'summary', '--search', 'private-model']);
  assert.equal(summary.data.length, 2);
  assert(!/private|demo/.test(JSON.stringify(summary)));
  assert.equal((await cli(['logs', 'show', 'missing'], 1)).code, 'ROTATED_OR_MISSING');
});

test('CLI refuses a stale VS Code plan and preserves the native key reference', async t => {
  const { cli, home } = await fixture(t, {
    providers: { githubAccount: async account => account, models: async () => [{ id: 'demo', supported_endpoints: ['/responses'] }] },
    clientHubOptions: { detect: async () => ({ status: 'installed', running: false }) },
  });
  const cmd = ['clients', 'connect', 'vscode', '--provider', 'github', '--account', 'demo'];
  assert.equal((await cli([...cmd, '--confirm'], 6)).code, 'VSCODE_GROUP_NOT_FOUND');
  const folder = join(home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(folder, { recursive: true });
  const file = join(folder, 'chatLanguageModels.json');
  const config = JSON.stringify([{ name: 'Rockfox Camp', vendor: 'customendpoint', apiKey: 'secret://fixture', models: [] }]);
  await writeFile(file, config);
  const plan = await cli([...cmd, '--plan']);
  assert(!JSON.stringify(plan).includes('secret://fixture'));
  await writeFile(file, `${config}\n`);
  assert.equal((await cli(['clients', 'connect', 'vscode', '--apply', plan.planId], 6)).code, 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW');
  assert.equal(await readFile(file, 'utf8'), `${config}\n`);
  const result = await cli([...cmd, '--confirm']);
  assert.equal(result.modelCount, 1);
  assert.equal(JSON.parse(await readFile(file, 'utf8'))[0].apiKey, 'secret://fixture');
  const [group] = JSON.parse(await readFile(file, 'utf8'));
  group.models[0].url = 'http://127.0.0.1:1/v1/responses';
  const previous = JSON.stringify([group]);
  await writeFile(file, previous);
  assert.equal((await cli([...cmd, '--confirm'], 4)).code, 'CONFIRMATION_REQUIRED');
  assert.equal(await readFile(file, 'utf8'), previous);
  const switched = await cli([...cmd, '--confirm', '--allow-replace']);
  assert.equal(switched.backupCreated, true);
  assert.notEqual(JSON.parse(await readFile(file, 'utf8'))[0].models[0].url, group.models[0].url);
});
