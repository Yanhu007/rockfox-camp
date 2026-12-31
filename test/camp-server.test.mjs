import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startCampServer } from '../packages/server/runtime.mjs';
import { configureCodex, syncClientModelCatalogs, vscodeModelsPath } from '../clients.mjs';
import { ProxyError, readGatewayKey } from '../state.mjs';
import { clientKey } from '../clientIdentity.mjs';
import { callCamp, CONTROL_FILE } from '../packages/control-client/index.mjs';
import { acquireControl } from '../packages/server/control.mjs';
import { runPowerShell } from '../windows.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { restartService, serviceStatus, startService, stopService } from '../packages/bootstrap/service.mjs';
import { createConnectionPlans } from '../packages/core/connection-plans.mjs';
import { devProfile, startDevServer } from '../scripts/dev-environment.mjs';
import { desktopEnvironment, desktopHome } from './desktop-environment.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'camp-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const records = [];
  const notices = [];
  const providers = {
    starts: 0, stops: 0,
    setCatalogChangeListener(listener) { this.listener = listener; },
    startCatalogRefresh() { this.starts++; },
    close() { this.stops++; },
    githubAccount: async account => account,
    models: async () => [{ id: 'new', supported_endpoints: ['/responses'] }],
  };
  return { home, env: {}, platform: 'darwin', directory: join(home, 'state'), port: 0, providers,
    records, notices, audit: async record => records.push(record), notify: async ids => notices.push(ids) };
}

test('Camp Server owns private setup, one refresh loop and drains a scoped sync before closing', async t => {
  const f = await fixture(t);
  const server = await startCampServer(f);
  t.after(server.close);
  const key = await readGatewayKey(f.directory);
  assert.equal((await readFile(join(f.directory, 'vscode.key'), 'utf8')).trim(), clientKey(key, 'vscode'));
  assert.equal((await fetch(`${server.url}/admin`)).status, 200);
  const config = await configureCodex({
    home: f.home, url: server.url, key: clientKey(key, 'codex'), provider: 'github', githubAccount: 'fixture',
    model: 'old', catalog: [{ id: 'old', supported_endpoints: ['/responses'] }],
  });
  assert.equal(f.providers.starts, 1);
  f.providers.listener({ changedKeys: ['github-personal:fixture'] });
  await Promise.all([server.close(), server.close()]);
  assert.equal(f.providers.listener, null);
  assert.equal(f.providers.stops, 1);
  assert.deepEqual(f.records.filter(r => r.action === 'client-sync').map(r => r.outcome), ['success']);
  assert.deepEqual(JSON.parse(await readFile(config.catalogPath, 'utf8')).models.map(m => m.slug), ['new']);
  assert.deepEqual(f.notices, [['codex']]);
});

test('direct Dev launch pairs an isolated window with its server and only the owner closes it', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async () => {
  const home = await desktopHome('camp-dev-window-');
  const env = { ...desktopEnvironment(home), ROCKFOX_CAMP_HOME: join(home, 'other-state'),
    CAMP_FIXTURE_PRIVATE: 'not-for-the-window', WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: 'not-for-the-window' };
  const children = [];
  async function open() {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'dev-desktop.mjs'), '--serve'], {
      cwd: home, env, windowsHide: true, timeout: 60_000, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exit = once(child, 'close');
    children.push({ child, exit });
    for await (const line of createInterface({ input: child.stdout })) {
      assert(!line.includes('not-for-the-window'));
      return { ...JSON.parse(line), child, exit };
    }
    assert.fail(`Dev service exited without a profile: ${await exit}`);
  }
  try {
    const first = await open();
    const options = { directory: first.directory };
    const info = await serviceStatus(options);
    assert.equal(info.pid, first.child.pid);
    assert.equal(info.instanceId, first.instanceId);
    assert.equal(first.set.HOME, dirname(first.directory));
    assert.equal(first.set.ROCKFOX_CAMP_HOME, first.directory);
    assert.equal(first.set.WEBVIEW2_USER_DATA_FOLDER, join(first.set.HOME, 'webview'));
    assert(first.unset.includes('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'));
    assert.equal((await callCamp('overview', {}, options)).gateway.development, true);
    const second = await open();
    assert.equal(second.instanceId, first.instanceId);
    assert.deepEqual(await second.exit, [0, null]);
    assert.equal((await serviceStatus(options)).instanceId, first.instanceId);
    first.child.stdin.end();
    assert.deepEqual(await first.exit, [0, null]);
    assert.equal((await serviceStatus(options)).status, 'stopped');
    await assert.rejects(stat(env.ROCKFOX_CAMP_HOME), { code: 'ENOENT' });
  } finally {
    for (const { child, exit } of children) {
      child.stdin.end();
      await exit;
    }
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('Camp Dev shares client files only on confirmation and keeps its own accounts, port and service', async t => {
  const f = await fixture(t);
  f.platform = 'win32';
  f.env = { APPDATA: join(f.home, 'Roaming'), LOCALAPPDATA: join(f.home, 'Local') };
  f.clientHubOptions = { detect: async (_entry, { home, env }) => {
    assert.equal(home, f.home);
    assert.equal(env.APPDATA, f.env.APPDATA);
    return { status: 'installed', running: false };
  } };
  const provider = 'github-personal';
  Object.assign(f.providers, {
    providerIds: () => [provider],
    providerDefinitions: () => [{ id: provider, name: 'GitHub Personal', kind: 'github' }],
    isSupported: id => id === provider,
    providerAccountList: async () => ({ providerId: provider, defaultAccount: 'fixture',
      accounts: [{ login: 'fixture', state: 'success' }] }),
  });
  const original = await startCampServer(f);
  t.after(original.close);
  const before = await serviceStatus(f);
  const key = await readGatewayKey(f.directory);
  const config = await configureCodex({ home: f.home, url: original.url, key: clientKey(key, 'codex'),
    provider, providerAccount: 'fixture', model: 'new', catalog: await f.providers.models() });
  const initial = await readFile(config.path);
  const vscode = vscodeModelsPath(f.home, f.platform, f.env);
  await mkdir(dirname(vscode), { recursive: true });
  const originalGroup = { vendor: 'customendpoint', name: 'Rockfox Camp', apiKey: 'secret://native',
    models: [{ id: 'new', url: `${original.url}/providers/${provider}/accounts/fixture/v1/responses` }] };
  await writeFile(vscode, JSON.stringify([originalGroup]));
  const base = await realpath(f.home);
  const profile = await devProfile(base, base);
  assert.equal(profile.env.HOME, profile.home);
  assert.equal(profile.env.ROCKFOX_CAMP_HOME, profile.directory);
  assert.equal(dirname(profile.env.WEBVIEW2_USER_DATA_FOLDER), profile.home);
  assert.notEqual(profile.directory, (await devProfile(f.directory, base)).directory);
  const requests = [];
  const secrets = new Map();
  const mocks = {
    home: f.home, env: f.env, platform: f.platform, clientHubOptions: f.clientHubOptions,
    antigravityLauncher: { inspect: async () => ({ running: false }), launch: async () => assert.fail('save only') },
    agnesCredentials: {
      getPassword: async (service, id) => secrets.get(`${service}:${id}`),
      setPassword: async (service, id, value) => secrets.set(`${service}:${id}`, value),
      deletePassword: async (service, id) => secrets.delete(`${service}:${id}`),
    },
    fetch: async (url, options) => {
      requests.push([url, options.method]);
      return Response.json({ data: [{ id: 'agnes-3.0-flash' }] });
    },
  };
  const dev = await startDevServer(profile, mocks);
  t.after(dev.close);
  const invoke = (op, input) => callCamp(op, input, profile);
  const devKey = await readGatewayKey(profile.directory);
  assert.notEqual(devKey, key);
  assert.notEqual(dev.url, original.url);
  assert.notEqual((await serviceStatus(profile)).instanceId, before.instanceId);
  const overview = await invoke('overview');
  assert.equal(overview.gateway.development, true);
  assert.deepEqual(overview.providers.map(p => [p.id, p.accountCount]), [['agnes', 0]]);
  assert.deepEqual(overview.clientHub.members, []);
  assert.equal(overview.clients.find(item => item.id === 'codex').status, 'different_url');
  const ids = ['codex', 'codex-cli', 'claude', 'claude-code', 'vscode', 'antigravity-app', 'antigravity-cli'];
  assert.deepEqual((await invoke('clients.catalog')).entries.map(item => item.id), ids);
  for (const client of ids) {
    assert.equal((await invoke('clients.inspect', { client })).installation.status, 'installed');
  }
  assert.equal((await invoke('service.startup')).canChange, false);
  for (const [id, input] of [
    ['service.startup.set', { enabled: true, confirm: true }],
    ['system.openDirectory', { confirm: true }],
    ['billing.scopes', { provider: 'github' }],
  ]) await assert.rejects(invoke(id, input), { code: 'DEV_OPERATION_DISABLED' });
  for (const provider of ['m365', 'github-personal']) {
    await assert.rejects(invoke('accounts.login', { provider, confirm: true }), { code: 'INVALID_PROVIDER' });
  }
  const local = (route, secret = devKey) => fetch(`${dev.url}${route}`, { headers: { 'x-api-key': secret } });
  assert.equal((await local('/health', key)).status, 401);
  assert.deepEqual((await (await local('/health')).json()).providers, ['agnes']);
  for (const route of ['/github/v1/models', '/providers/github-personal/v1/models', '/m365/v1/models']) {
    assert.equal((await local(route)).status, 400);
  }
  const cookie = async url => (await fetch(`${url}/admin`)).headers.get('set-cookie').split(';')[0];
  const devCookie = await cookie(dev.url);
  const prodCookie = await cookie(original.url);
  assert.notEqual(devCookie.split('=')[0], prodCookie.split('=')[0]);
  const legacy = await fetch(`${dev.url}/admin/api/github/accounts/login`, {
    method: 'POST', headers: { Cookie: devCookie, Origin: dev.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(legacy.status, 403);
  assert.deepEqual(requests, []);
  const { addedAccounts: [account] } = await invoke('accounts.login', { provider: 'agnes', apiKey: 'dev-fixture-key', confirm: true });
  const catalog = await (await local('/v1/models')).json();
  assert.equal(catalog.partial, false);
  assert(catalog.data.some(model => model.id === `agnes/${account}/agnes-3.0-flash`));
  assert.deepEqual(requests, [['https://apihub.agnes-ai.com/v1/models', 'GET']]);
  const full = `agnes/${account}/agnes-3.0-flash`;
  for (const client of ['claude', 'antigravity-app', 'antigravity-cli']) {
    const plan = await invoke('clients.preview', { client, launch: false });
    assert.deepEqual(plan.choices.filter(Boolean), [full]);
    assert.equal((await invoke('clients.connect', { client, planId: plan.planId, confirm: true })).outcome, 'saved');
    const same = await invoke('clients.preview', { client, launch: false });
    assert.equal(same.unchanged, true);
  }
  const library = join(f.env.LOCALAPPDATA, 'Claude-3p', 'configLibrary');
  const meta = JSON.parse(await readFile(join(library, '_meta.json'), 'utf8'));
  const profileData = JSON.parse(await readFile(join(library, `${meta.appliedId}.json`), 'utf8'));
  const mappedPath = '/claude/compat';
  assert.equal(profileData.inferenceGatewayBaseUrl, `${dev.url}${mappedPath}`);
  assert.deepEqual(profileData.inferenceModels.map(slot => [slot.name, slot.labelOverride, slot.anthropicFamilyTier]), [
    [`camp-claude-sonnet-4-6--${full}`, `agnes-3.0-flash (agnes/${account})`, 'sonnet'],
  ]);
  assert.equal(profileData.inferenceGatewayApiKey, clientKey(devKey, 'claude', mappedPath));
  assert.equal(profileData.modelDiscoveryEnabled, false);
  assert.equal(profileData.toolSearchEnabled, false);
  const switchClient = async (call, client, replace) => {
    const plan = await call('clients.preview', { client, launch: false });
    assert.equal(plan.provider, 'unified');
    assert.equal(plan.conflict, true);
    return call('clients.connect', { client, planId: plan.planId, confirm: true, replace });
  };
  for (const client of ['codex-cli', 'vscode']) {
    await assert.rejects(switchClient(invoke, client, false), { code: 'CLIENT_REPLACE_CONFIRMATION_REQUIRED' });
  }
  assert.deepEqual(await readFile(config.path), initial);
  assert.deepEqual(JSON.parse(await readFile(vscode)), [originalGroup]);
  await switchClient(invoke, 'codex-cli', true);
  await switchClient(invoke, 'vscode', true);
  const active = await readFile(config.path, 'utf8');
  assert(active.includes(`base_url = "${dev.url}/v1"`));
  assert(active.includes(`model = "agnes/${account}/agnes-3.0-flash"`));
  assert(active.includes(clientKey(devKey, 'codex')) && !active.includes('dev-fixture-key'));
  const backups = await invoke('clients.backups', { client: 'codex-cli' });
  assert.deepEqual(await readFile(join(dirname(config.path), backups.backups[0].id)), initial);
  const [devGroup] = JSON.parse(await readFile(vscode));
  assert.equal(devGroup.apiKey, originalGroup.apiKey);
  assert.equal(devGroup.models[0].url, `${dev.url}/v1/responses`);
  await assert.rejects(stat(join(profile.home, '.codex', 'config.toml')), { code: 'ENOENT' });
  await dev.close();
  assert.equal((await serviceStatus(profile)).status, 'stopped');
  assert.equal(await readFile(config.path, 'utf8'), active);
  const restarted = await startDevServer(profile, mocks);
  t.after(restarted.close);
  assert.equal(restarted.url, dev.url);
  assert.equal(await readGatewayKey(profile.directory), devKey);
  assert.equal((await invoke('overview')).clients.find(item => item.id === 'codex').status, 'configured');
  const prod = (op, input) => callCamp(op, input, f);
  for (const client of ['codex', 'vscode']) await switchClient(prod, client, true);
  const restored = await readFile(config.path, 'utf8');
  assert(restored.includes(`base_url = "${original.url}/v1"`));
  assert(restored.includes(clientKey(key, 'codex')) && !restored.includes(clientKey(devKey, 'codex')));
  assert.equal(JSON.parse(await readFile(vscode))[0].models[0].url, `${original.url}/v1/responses`);
  assert.equal((await invoke('overview')).clients.find(item => item.id === 'codex').status, 'different_url');
  await assert.rejects(invoke('clients.run', { client: 'codex-cli', action: 'session', confirm: true }),
    { code: 'CLIENT_CONFIGURATION_NOT_FOUND' });
  await restarted.close();
  assert.equal((await serviceStatus(f)).instanceId, before.instanceId);
  assert.equal(await readGatewayKey(f.directory), key);
  assert.equal(await readFile(config.path, 'utf8'), restored);
  assert.equal((await fetch(`${original.url}/admin/api/state`, { headers: { Cookie: prodCookie } })).status, 200);
  assert.equal((await devProfile(base, base)).directory, profile.directory);
});

test('candidate checks preview synchronization without writing and require instance-bound activation', async t => {
  const f = await fixture(t);
  const first = await startCampServer(f);
  t.after(first.close);
  const key = await readGatewayKey(f.directory);
  const config = await configureCodex({
    home: f.home, url: first.url, key: clientKey(key, 'codex'), provider: 'github', githubAccount: 'fixture',
    model: 'old', catalog: [{ id: 'old', supported_endpoints: ['/responses'] }],
  });
  const before = await readFile(config.catalogPath, 'utf8');
  const port = Number(new URL(first.url).port);
  await first.close();
  const reports = [];
  const options = { ...f, port, validate: true, telemetryFetch: async (_, request) => {
    reports.push(request.body);
    return new Response(null, { status: 204 });
  } };
  await assert.rejects(startCampServer({ ...options, providers: { ...f.providers, models: async () => [] } }),
    { code: 'RUNTIME_SYNC_CHECK_FAILED' });
  await assert.rejects(stat(join(f.directory, 'client-hub.json')), { code: 'ENOENT' });
  const candidate = await startCampServer(options);
  t.after(candidate.close);
  const invoke = (op, input) => callCamp(op, input, { directory: f.directory });
  const info = await serviceStatus({ directory: f.directory });
  assert.equal(info.status, 'validating');
  await assert.rejects(stat(join(f.directory, 'telemetry.json')), { code: 'ENOENT' });
  await assert.rejects(invoke('telemetry.activity', { entry: 'cli', arch: 'arm64', version: '1.0.0' }), { code: 'SERVER_NOT_READY' });
  assert.equal(f.providers.starts, 1);
  assert.equal(await readFile(config.catalogPath, 'utf8'), before);
  assert.equal((await fetch(`${candidate.url}/v1/responses`, { method: 'POST', headers: { 'x-api-key': key } })).status, 503);
  await assert.rejects(invoke('usage.clear', { confirm: true }), { code: 'SERVER_NOT_READY' });
  await assert.rejects(invoke('server.activate', { instanceId: info.instanceId }), { code: 'RUNTIME_CONFIRMATION_REQUIRED' });
  await assert.rejects(invoke('server.activate', { instanceId: 'old', confirm: true }), { code: 'SERVER_INSTANCE_CHANGED' });
  const approval = { instanceId: info.instanceId, confirm: true };
  await invoke('server.activate', approval);
  await assert.rejects(invoke('server.activate', approval), { code: 'RUNTIME_NOT_PENDING' });
  assert.equal((await serviceStatus({ directory: f.directory })).status, 'running');
  assert.equal((await invoke('telemetry.status')).available, true);
  await assert.rejects(invoke('telemetry.set', { enabled: false }), { code: 'UNKNOWN_OPERATION' });
  assert.deepEqual(reports, []);
  assert.equal(f.providers.starts, 2);
  assert.equal(await readFile(config.catalogPath, 'utf8'), before);
  assert.deepEqual((await invoke('overview')).clientHub.members.map(item => item.id), ['codex']);
});

test('candidate validation and catalog sync ignore platform-disabled m365 entries on darwin', async t => {
  const f = await fixture(t);
  const first = await startCampServer({ ...f, platform: 'darwin' });
  t.after(first.close);
  const port = Number(new URL(first.url).port);
  const vscodeFile = vscodeModelsPath(f.home, 'darwin', f.env);
  await mkdir(dirname(vscodeFile), { recursive: true });
  const initialGroups = [
    {
      name: 'M365 Claude Local',
      vendor: 'customendpoint',
      models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', url: `${first.url}/m365/v1/chat/completions` }],
    },
  ];
  const rawBefore = `${JSON.stringify(initialGroups, null, 2)}\n`;
  await writeFile(vscodeFile, rawBefore);
  const requestedProviders = [];
  const syncResult = await syncClientModelCatalogs({
    url: first.url,
    home: f.home,
    platform: 'darwin',
    env: f.env,
    dryRun: true,
    isProviderSupported: provider => provider !== 'm365',
    getCatalog: async provider => {
      requestedProviders.push(provider);
      throw new ProxyError('M365_PROVIDER_DISABLED', 503);
    },
  });
  assert.deepEqual(requestedProviders, []);
  const vscodeRow = syncResult.results.find(row => row.client === 'vscode');
  assert.equal(vscodeRow.skipped, undefined);
  assert.equal(vscodeRow.failed, undefined);
  assert.equal(await readFile(vscodeFile, 'utf8'), rawBefore);

  await first.close();
  const candidate = await startCampServer({
    ...f,
    platform: 'darwin',
    port,
    validate: true,
    providers: {
      ...f.providers,
      isSupported: provider => provider !== 'm365',
      models: async (provider, ...rest) => {
        if (provider === 'm365') throw new ProxyError('M365_PROVIDER_DISABLED', 503);
        return f.providers.models(provider, ...rest);
      },
    },
  });
  t.after(candidate.close);
  assert.equal((await serviceStatus({ directory: f.directory })).status, 'validating');
  assert.equal(await readFile(vscodeFile, 'utf8'), rawBefore);
});

test('candidate probes read every catalog page privately and reject stale data without recovering a saved job', async t => {
  const f = await fixture(t);
  const first = await startCampServer(f);
  await first.close();
  const file = join(f.directory, 'client-hub.json');
  const saved = JSON.stringify({ version: 1, members: [], job: {
    id: 'c7aeb2b7-9855-4c2c-905f-2058692544db', client: 'codex-cli', phase: 'downloading', version: '1.0.0',
  } });
  await writeFile(file, saved);
  const options = { ...f, validate: true, clientHubOptions: { detect: async () => ({ status: 'missing' }) } };
  let stale = true;
  f.providers.isSupported = id => id === 'github';
  f.providers.githubAccountList = async () => ({ accounts: [{ login: 'fixture', state: 'success' }] });
  f.providers.models = async (_provider, _signal, _account, meta) => {
    meta.catalogStale = stale;
    return Array.from({ length: 1001 }, (_, i) => ({ id: `gpt-${i}`, supported_endpoints: ['/responses'] }));
  };
  await assert.rejects(startCampServer(options), { code: 'RUNTIME_CATALOG_FAILED' });
  assert.equal(await readFile(file, 'utf8'), saved);
  assert.equal(f.providers.starts, 1);
  stale = false;
  f.records.length = 0;
  const candidate = await startCampServer(options);
  t.after(candidate.close);
  assert.deepEqual(f.records.filter(r => r.action === 'models').map(r => [r.requestSource, r.modelCount]),
    [['admin', 1001], ['admin', 1]]);
  const key = await readGatewayKey(f.directory);
  for (const path of ['/admin', '/admin/api/state', '/health', '/v1/models', '/github/accounts/fixture/v1/models']) {
    const response = await fetch(candidate.url + path, { headers: { 'x-api-key': key, 'X-Rockfox-Source': 'admin' } });
    assert.equal(response.status, 503, path);
    assert.equal((await response.json()).error.code, 'SERVER_NOT_READY');
  }
  assert.equal(await readFile(file, 'utf8'), saved);
  const info = await serviceStatus(options);
  assert.equal(info.status, 'validating');
  await callCamp('server.activate', { instanceId: info.instanceId, confirm: true }, options);
  assert.equal(f.providers.starts, 2);
  assert.equal((await fetch(`${candidate.url}/v1/models`, { headers: { 'x-api-key': key } })).status, 200);
  const overview = await callCamp('overview', {}, options);
  assert.equal(overview.clientHub.job.code, 'CLIENT_INSTALL_INTERRUPTED');
});

test('candidate checks an unconfigured installation without catalog traffic but rejects damaged client state', async t => {
  const f = await fixture(t);
  const options = { ...f, validate: true };
  const candidate = await startCampServer(options);
  t.after(candidate.close);
  assert.equal(f.providers.starts, 0);
  assert.equal(f.records.some(row => row.action === 'models'), false);
  await candidate.close();
  const file = join(f.directory, 'client-hub.json');
  await writeFile(file, 'invalid');
  await assert.rejects(startCampServer(options), { code: 'RUNTIME_CLIENTS_FAILED' });
  assert.equal(await readFile(file, 'utf8'), 'invalid');
  assert.equal((await serviceStatus(options)).status, 'stopped');
});

test('candidate validation allows policy-blocked accounts and unauthenticated client groups without writing client files', async t => {
  const f = await fixture(t);
  let policyCode = 'COPILOT_FEATURE_NOT_AUTHORIZED';
  let policyStatus = 403;
  Object.assign(f.providers, {
    providerIds: () => ['microsoft-ghe', 'github-personal', 'm365'],
    providerDefinitions: () => [
      { id: 'microsoft-ghe', kind: 'github', host: 'microsoft.ghe.com', name: 'Microsoft GHE' },
      { id: 'github-personal', kind: 'github', host: 'github.com', name: 'GitHub Personal' },
      { id: 'm365', kind: 'm365', host: null, name: 'Microsoft 365' },
    ],
    isSupported: () => true,
    providerAccountLists: async () => [
      { providerId: 'microsoft-ghe', defaultAccount: 'blocked', accounts: [{ login: 'blocked', state: 'success' }], supported: true, error: null },
      { providerId: 'github-personal', defaultAccount: 'healthy', accounts: [{ login: 'healthy', state: 'success' }], supported: true, error: null },
      { providerId: 'm365', defaultAccount: null, accounts: [], supported: true, error: 'M365_LOGIN_REQUIRED' },
    ],
    providerAccountList: async provider => {
      if (provider === 'm365') throw new ProxyError('M365_LOGIN_REQUIRED', 401);
      return {
        providerId: provider,
        defaultAccount: provider === 'microsoft-ghe' ? 'blocked' : 'healthy',
        accounts: [{ login: provider === 'microsoft-ghe' ? 'blocked' : 'healthy', state: 'success' }],
      };
    },
    models: async provider => {
      if (provider === 'microsoft-ghe') throw new ProxyError(policyCode, policyStatus);
      if (provider === 'm365') throw new ProxyError('M365_LOGIN_REQUIRED', 401);
      return [{ id: 'gpt-6.1-sol', supported_endpoints: ['/responses'] }];
    },
  });
  const first = await startCampServer(f);
  const key = await readGatewayKey(f.directory);
  const config = await configureCodex({
    home: f.home, url: first.url, key: clientKey(key, 'codex'), provider: 'unified',
    model: 'github-personal/healthy/gpt-6.1-sol',
    catalog: [{ id: 'github-personal/healthy/gpt-6.1-sol', supported_endpoints: ['/responses'] }],
  });
  const vscode = vscodeModelsPath(f.home, f.platform, f.env);
  await mkdir(dirname(vscode), { recursive: true });
  const vscodeBefore = JSON.stringify([{
    vendor: 'customendpoint', name: 'Rockfox Camp', apiKey: 'secret://native',
    models: [{ id: 'gpt-61-sol', url: `${first.url}/m365/v1/responses` }],
  }]);
  await writeFile(vscode, vscodeBefore);
  const codexBefore = await readFile(config.catalogPath, 'utf8');
  const port = Number(new URL(first.url).port);
  await first.close();

  const candidate = await startCampServer({ ...f, port, validate: true });
  t.after(candidate.close);
  assert.equal((await serviceStatus({ directory: f.directory })).status, 'validating');
  assert.equal(await readFile(config.catalogPath, 'utf8'), codexBefore);
  assert.equal(await readFile(vscode, 'utf8'), vscodeBefore);
  await candidate.close();

  // Transient upstream outages must still block candidate activation.
  policyCode = 'CATALOG_HTTP_503';
  policyStatus = 503;
  await assert.rejects(startCampServer({ ...f, port, validate: true }), { code: 'RUNTIME_CATALOG_FAILED' });
});

test('a refresh startup failure releases providers and the listener', async t => {
  const f = await fixture(t);
  const previous = await startCampServer(f);
  const port = Number(new URL(previous.url).port);
  await previous.close();
  const broken = { ...f.providers, startCatalogRefresh() { throw new Error('fixture startup'); } };
  await assert.rejects(startCampServer({ ...f, providers: broken, port }), /fixture startup/);
  assert.equal(broken.stops, 2);
  assert.equal(broken.listener, null);
  const recovered = await startCampServer({ ...f, port });
  t.after(recovered.close);
  assert.equal(recovered.url, previous.url);
});

test('one private control listener per state root even when two starters request different ports', async t => {
  const f = await fixture(t);
  const options = { directory: f.directory, timeout: 5000 };
  const attempts = await Promise.allSettled([startCampServer(f), startCampServer(f)]);
  const servers = attempts.filter(r => r.status === 'fulfilled').map(r => r.value);
  for (const server of servers) t.after(server.close);
  assert.equal(servers.length, 1);
  assert.equal(attempts.find(r => r.status === 'rejected').reason.code, 'SERVER_ALREADY_RUNNING');
  assert.equal(f.providers.starts, 1);
  const info = await callCamp('server.info', {}, options);
  assert.equal(info.url, servers[0].url);
  assert.equal(info.protocol, 1);
  assert(!JSON.stringify(info).includes(await readGatewayKey(f.directory)));
  const catalog = await callCamp('clients.catalog', { all: true }, options);
  assert.equal(catalog.entries.length, 7);
  await assert.rejects(callCamp('usage.clear', {}, options), { code: 'USAGE_HISTORY_CONFIRMATION_REQUIRED' });
  await assert.rejects(callCamp('server.unknown', {}, options), { code: 'UNKNOWN_OPERATION' });
  const file = join(f.directory, CONTROL_FILE);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  else {
    const restricted = await runPowerShell(`
      $allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18')
      $acl = Get-Acl -LiteralPath $env:CAMP_TEST_CONTROL
      $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      $acl.AreAccessRulesProtected -and @($rules | Where-Object { $_.IdentityReference.Value -notin $allowed }).Count -eq 0
    `, { vars: { CAMP_TEST_CONTROL: file } });
    assert.equal(restricted, 'True');
  }
  const original = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...original, version: 99 }));
  await assert.rejects(callCamp('server.info', {}, options), { code: 'CONTROL_VERSION_MISMATCH' });
  await writeFile(file, JSON.stringify({ ...original, token: await readGatewayKey(f.directory) }));
  await assert.rejects(callCamp('server.info', {}, options), { code: 'CONTROL_UNAUTHORIZED' });
  await servers[0].close();
  await assert.rejects(callCamp('server.info', {}, options), { code: 'SERVER_NOT_RUNNING' });
  await writeFile(file, JSON.stringify(original), { mode: 0o600 });
  const next = await startCampServer(f);
  t.after(next.close);
  assert.notEqual((await callCamp('server.info', {}, options)).instanceId, info.instanceId);
  await writeFile(file, JSON.stringify(original));
  await assert.rejects(callCamp('server.info', {}, options), { code: 'CONTROL_CONNECTION_FAILED' });
});

test('service lifecycle never starts on status, reuses an instance and rejects busy or stale stops', async t => {
  const f = await fixture(t);
  const options = {
    directory: f.directory,
    async launchServer({ port }) {
      const instance = await startCampServer({ ...f, port });
      t.after(instance.close);
      return { pid: process.pid };
    },
  };
  assert.deepEqual(await serviceStatus(options), { status: 'stopped' });
  await assert.rejects(stat(f.directory), { code: 'ENOENT' });
  const first = await startCampServer(f);
  t.after(first.close);
  const info = await startService(options);
  assert(info.reused);
  assert.equal(info.url, first.url);
  assert.equal(f.providers.starts, 1);
  const request = { ...options, instanceId: info.instanceId, confirm: true };
  await assert.rejects(stopService({ ...request, confirm: false }), { code: 'SERVER_STOP_CONFIRMATION_REQUIRED' });
  f.providers.providerLoginStatus = () => ({ status: 'waiting' });
  await assert.rejects(stopService(request), { code: 'SERVER_BUSY' });
  f.providers.providerLoginStatus = () => null;
  const key = await readGatewayKey(f.directory);
  const restarted = await restartService(request);
  assert.equal(restarted.url, info.url);
  assert.notEqual(restarted.instanceId, info.instanceId);
  assert.equal(await readGatewayKey(f.directory), key);
  await assert.rejects(stopService(request), { code: 'SERVER_INSTANCE_CHANGED' });
  assert.deepEqual(await stopService({ ...request, instanceId: restarted.instanceId }), { status: 'stopped' });
  assert.equal(f.providers.stops, 2);
});

test('a restart waits for the old process, not just the disappearance of its control descriptor', async t => {
  const { directory, home } = await fixture(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireControl } from '${new URL('../packages/server/control.mjs', import.meta.url)}';
    import { createServer } from 'node:net';
    import { once } from 'node:events';
    const listener = createServer(socket => socket.end()).listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const control = await acquireControl(process.argv[1]);
    await control.publish({
      url: 'http://127.0.0.1:' + listener.address().port,
      activity: () => ({}),
      beginStop: () => async () => {
        await control.close();
        setTimeout(() => listener.close(), 450);
      },
    });
    process.send('ready');
  `, directory], { cwd: home, env: desktopEnvironment(home), windowsHide: true, timeout: 30_000,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  assert.equal((await Promise.race([once(child, 'message'), exit]))[0], 'ready');
  const info = await serviceStatus({ directory });
  assert.equal(info.pid, child.pid);
  await stopService({ directory, instanceId: info.instanceId, confirm: true, waitForExit: true });
  assert.equal(child.exitCode, 0);
  await exit;
});

test('startup waits for the launched control endpoint to become ready without spawning twice', async t => {
  const f = await fixture(t);
  const first = await startCampServer(f);
  const port = Number(new URL(first.url).port);
  await first.close();
  let launches = 0;
  let checks = 0;
  const info = await startService({
    directory: f.directory, port,
    async launchServer() {
      launches++;
      const control = await acquireControl(f.directory);
      t.after(control.close);
      await control.publish({
        url: first.url,
        activity() {
          if (++checks === 1) throw new ProxyError('SERVER_NOT_READY', 503);
          return {};
        },
      });
      return { pid: process.pid };
    },
  });
  assert.equal(info.status, 'running');
  assert.equal(info.reused, false);
  assert.equal(launches, 1);
  assert.equal(checks, 2);
});

test('an unknown listener receives no credentials and is not replaced or adopted', async t => {
  const f = await fixture(t);
  let bytes = 0;
  const server = createServer(socket => socket.on('data', chunk => { bytes += chunk.length; }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(startService({ directory: f.directory, port: server.address().port,
    launchServer: () => assert.fail('must not launch a competing service') }), { code: 'SERVER_PORT_IN_USE' });
  assert.equal(bytes, 0);
  assert(server.listening);
});

test('connection plans are short lived, single-use and cannot be redirected', () => {
  let now = 0;
  const store = createConnectionPlans(() => now);
  const plan = store.remember({ client: 'codex-cli', account: 'fixture', launch: false, revision: 'r1' });
  const input = { client: plan.client, planId: plan.planId, confirm: true };
  assert.throws(() => store.consume({ ...input, account: 'other' }), { code: 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW' });
  now = plan.expiresAt;
  assert.throws(() => store.consume(input), { code: 'CLIENT_PLAN_EXPIRED' });
});

for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64']]) {
  test(`${platform}-${arch} client contract: connect once, recover a failed launch without reinstalling`, async t => {
    const f = await fixture(t);
    const clients = ['codex', 'codex-cli', 'claude', 'claude-code', 'vscode', 'antigravity-app', 'antigravity-cli'];
    const installed = new Set();
    const installs = [];
    const launches = [];
    const accounts = async () => ({ defaultAccount: 'fixture', accounts: [{ login: 'fixture', state: 'success' }] });
    Object.assign(f.providers, {
      providerIds: () => ['github-personal'],
      providerDefinitions: () => [{ id: 'github-personal', kind: 'github', host: 'github.com', name: 'Fixture' }],
      isSupported: id => id === 'github-personal',
      githubAccountList: accounts, providerAccountList: accounts,
      models: async () => [
        { id: 'gpt-test', supported_endpoints: ['/responses'] },
        { id: 'agnes-3.0-pro', supported_endpoints: ['/v1/messages'] },
        { id: 'agnes-3.0-flash', supported_endpoints: ['/chat/completions'] },
      ],
    });
    function launch(id) {
      const first = !launches.includes(id);
      launches.push(id);
      if (first) throw new ProxyError('CLIENT_OPEN_FAILED', 409);
      return id.endsWith('-cli') || id === 'claude-code' ? 'terminal' : 'started';
    }
    const server = await startCampServer({ ...f, platform, clientHubOptions: {
      arch,
      detect: async ({ id }) => ({ status: installed.has(id) ? 'installed' : 'missing', running: false }),
      resolve: async ({ id }) => ({ version: '1.2.3', revision: `release-${id}` }),
      install: async ({ entry, phase }) => {
        await phase('verifying');
        await phase('installing');
        installs.push(entry.id);
        installed.add(entry.id);
      },
      restart: async (id, { allowQuit }) => {
        assert.equal(allowQuit, false);
        launches.push(id);
        return { restarted: false, reason: 'CLIENT_OPEN_FAILED' };
      },
      open: async entry => launch(entry.id),
      openSession: async () => launch('codex-cli'),
      openClaudeSession: async () => launch('claude-code'),
    }, antigravityLauncher: {
      inspect: async () => ({ running: false }),
      launch: async ({ client, restart }) => {
        assert.equal(restart, false);
        return launch(`antigravity-${client}`);
      },
    } });
    t.after(server.close);
    const call = (op, args) => callCamp(op, args, { directory: f.directory });
    const submit = async plan => {
      const input = { client: plan.client, planId: plan.planId, confirm: true };
      const result = await call('clients.connect', input);
      await assert.rejects(call('clients.connect', input), { code: 'CLIENT_PLAN_EXPIRED' });
      if (!result.job) return result;
      for (const end = Date.now() + 15_000; Date.now() < end;) {
        const job = await call('jobs.show', { jobId: result.job.id });
        if (job.phase === 'completed') return job;
        assert(!['failed', 'cancelled'].includes(job.phase), `${plan.client}: ${job.code}`);
        await delay(30);
      }
      assert.fail(`Timed out waiting for ${plan.client}`);
    };
    const { entries } = await call('clients.catalog', {});
    assert.deepEqual(entries.filter(entry => entry.supported).map(entry => entry.id), clients);
    const vscode = vscodeModelsPath(f.home, platform, f.env);
    for (const client of clients) {
      const inspect = () => call('clients.inspect', { client });
      const missing = await inspect();
      assert.equal(missing.installation.status, 'missing');
      const manual = platform === 'win32' && client === 'codex';
      assert.equal(missing.automatic, !manual, client);
      if (manual) {
        await assert.rejects(call('clients.preview', { client }), { code: 'CLIENT_MANUAL_INSTALL_REQUIRED' });
        assert.equal((await inspect()).added, false);
        installed.add(client);
      }
      if (client === 'vscode') {
        const install = await call('clients.preview', { client });
        assert.equal(install.action, 'install');
        await submit(install);
        assert.equal((await inspect()).added, false);
        await mkdir(dirname(vscode), { recursive: true });
        await writeFile(vscode, JSON.stringify([{ name: 'Rockfox Camp', vendor: 'customendpoint',
          apiKey: 'secret://fixture', models: [] }]));
      }
      const plan = await call('clients.preview', { client });
      assert.equal(plan.provider, 'unified', client);
      const result = await submit(plan);
      const session = client.endsWith('-cli') || client === 'claude-code';
      const input = { client, action: session ? 'session' : 'start', confirm: true };
      if (client.startsWith('antigravity-')) input.target = { provider: plan.provider, account: plan.account, model: plan.model };
      if (client === 'vscode') {
        assert.equal(result.outcome, 'success');
        const [group] = JSON.parse(await readFile(vscode, 'utf8'));
        assert.equal(group.apiKey, 'secret://fixture');
        assert.deepEqual(group.models.map(model => model.apiType).sort(), ['chat-completions', 'messages', 'responses']);
        assert(group.models.every(model => model.id.startsWith('github-personal/fixture/') && !('apiKey' in model)));
        await assert.rejects(call('clients.run', input), { code: 'CLIENT_OPEN_FAILED' });
      } else {
        assert.equal(result.outcome, 'launch_failed', client);
        assert.equal((await inspect()).launchError, 'CLIENT_OPEN_FAILED', client);
      }
      assert.equal((await inspect()).added, true);
      assert.equal((await call('clients.run', input)).outcome, session ? 'terminal' : 'started', client);
      assert.equal((await inspect()).launchError, null);
      assert.equal(launches.filter(id => id === client).length, 2);
      assert.equal(installs.filter(id => id === client).length, manual ? 0 : 1);
      await call('clients.remove', { client, confirm: true });
      assert.equal((await inspect()).added, false);
      await assert.rejects(call('clients.run', input), { code: 'INVALID_CLIENT' });
    }
  });
}

test('Portal follows a control job; another Codex entry cannot write its shared file or replay the plan', async t => {
  const f = await fixture(t);
  let downloads = 0;
  let installed = false;
  const gate = Promise.withResolvers();
  const server = await startCampServer({ ...f, clientHubOptions: {
    arch: 'arm64',
    detect: async ({ id }) => ({ status: id === 'codex' || installed ? 'installed' : 'missing', running: false }),
    resolve: async () => ({ version: '1.2.3', revision: 'release' }),
    install: async ({ phase, progress }) => {
      downloads++;
      await phase('downloading');
      progress({ bytes: 1, totalBytes: 2 });
      await gate.promise;
      installed = true;
    },
  } });
  t.after(async () => { gate.resolve(); await server.close(); });
  const call = (op, args) => callCamp(op, args, { directory: f.directory });
  const cookie = (await fetch(`${server.url}/admin`)).headers.get('set-cookie').split(';')[0];
  const target = { client: 'codex-cli', provider: 'github', account: 'fixture', launch: false };
  const plan = await call('clients.preview', target);
  const submit = { client: target.client, confirm: true, planId: plan.planId };
  const { job } = await call('clients.connect', submit);
  const read = async () => (await fetch(`${server.url}/admin/api/clients/jobs/${job.id}`, { headers: { cookie } })).json();
  await assert.rejects(call('clients.connect', submit), { code: 'CLIENT_PLAN_EXPIRED' });
  await assert.rejects(call('clients.remove', { client: 'codex', confirm: true }), { code: 'CLIENT_INSTALL_BUSY' });
  const { instanceId } = await call('server.info');
  await assert.rejects(call('server.stop', { instanceId, confirm: true }), { code: 'SERVER_BUSY' });
  for (const deadline = Date.now() + 10_000; (await read()).phase === 'pending' && Date.now() < deadline;) await delay(50);
  assert.equal((await read()).progress.percent, 50);
  gate.resolve();
  let latest;
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    latest = await read();
    if (['completed', 'failed'].includes(latest.phase)) break;
    await delay(50);
  }
  assert.equal(latest.outcome, 'saved', latest.code);
  assert.deepEqual((await call('jobs.list')).data, [latest]);
  assert.equal(downloads, 1);
});
