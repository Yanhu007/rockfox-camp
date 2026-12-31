import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { startGateway } from '../server.mjs';
import { createAudit, ProxyError } from '../state.mjs';
import { clientKey } from '../clientIdentity.mjs';

const key = 'admin-test-local-key';

async function fixture(t, clientHubOptions, platform = 'darwin', system) {
  const root = await mkdtemp(join(tmpdir(), 'copilot-admin-test-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  const persist = await createAudit(directory);
  const records = [];
  const calls = [];
  const providers = {
    isSupported: provider => provider === 'github',
    githubAccount: async account => account || 'octocat',
    githubToken: async (_signal, account) => `token-for-${account || 'octocat'}`,
    githubAccountList: async (_signal, force = false) => ({
      host: 'github.com',
      activeAccount: 'octocat',
      defaultAccount: 'octocat',
      accounts: [
        { login: 'octocat', active: true, state: 'success', tokenSource: 'keyring',
          scopes: ['repo'], isDefault: true },
        { login: 'work_account', active: false, state: 'success', tokenSource: 'keyring',
          scopes: ['repo', 'read:org'], isDefault: false },
      ],
      refreshed: force,
    }),
    setGithubDefaultAccount: async account => account,
    startGithubLogin: async () => ({
      id: 'login-test', status: 'waiting', code: 'ABCD-EFGH',
      verificationUrl: 'https://github.com/login/device', startedAt: '2026-12-18T07:00:00Z',
      completedAt: null, addedAccounts: [], error: null,
    }),
    githubLoginStatus: () => null,
    cancelGithubLogin: () => ({ id: 'login-test', status: 'cancelled' }),
    models: async provider => [
      {
        id: 'gpt-admin-test',
        display_name: 'GPT Admin Test',
        supported_endpoints: ['/responses', '/chat/completions'],
      },
      { id: 'claude-admin-test', display_name: 'Claude Admin Test', supported_endpoints: ['/v1/messages'] },
    ].map(model => ({ ...model, owned_by: provider })),
    send: async (provider, endpoint, body) => {
      calls.push({ provider, endpoint, body });
      return Response.json({
        output: [{ content: [{ type: 'output_text', text: 'OK' }] }],
        content: [{ type: 'text', text: 'OK' }],
        choices: [{ message: { content: 'OK' } }],
        usage: { input_tokens: 11, output_tokens: 5, total_tokens: 16 },
      });
    },
  };
  const gateway = await startGateway({
    key,
    providers,
    clientHubOptions,
    system,
    directory,
    home,
    platform,
    env: {},
    port: 0,
    audit: async record => {
      records.push(record);
      await persist(record);
    },
    accountUsage: {
      quota: async () => ({
        source: 'copilot-quota-snapshot',
        plan: 'enterprise',
        unlimited: false,
        entitlement: 100,
        remaining: 70,
        usedPercent: 30,
        percentRemaining: 70,
        resetsAt: '2027-01-01T00:00:00Z',
        fetchedAt: '2026-12-18T07:00:00Z',
      }),
      billingScopes: async () => ({
        source: 'github-billing',
        user: { login: 'octocat' },
        organizations: ['sample-org'],
        organizationsStatus: 'available',
        fetchedAt: '2026-12-18T07:00:00Z',
      }),
      billing: async ({ scope, account, year, month }) => ({
        source: 'github-billing',
        scope,
        account,
        period: { year, month },
        aiCredits: { status: 'available', httpStatus: 200, itemCount: 0,
          totals: { netQuantity: 4, netAmount: 0.04 }, byModel: [] },
        premiumRequests: { status: 'available', httpStatus: 200, itemCount: 0,
          totals: { netQuantity: 12, netAmount: 0 }, byModel: [] },
        fetchedAt: '2026-12-18T07:00:00Z',
      }),
    },
  });
  t.after(async () => {
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  });
  const landing = await fetch(`${gateway.url}/admin`);
  const cookieHeader = landing.headers.get('set-cookie');
  assert(cookieHeader);
  const cookie = cookieHeader.split(';', 1)[0];
  const admin = (path, options = {}) => fetch(`${gateway.url}${path}`, {
    ...options,
    headers: { Cookie: cookie, ...options.headers },
  });
  return { gateway, admin, landing, cookie, records, calls, directory, home, providers };
}

test('unified sync keeps both accounts when one goes offline or disappears', async t => {
  const f = await fixture(t);
  const { configureCodex, fetchCompleteCatalog, syncClientModelCatalogs } = await import('../clients.mjs');
  const url = f.gateway.url;
  const getCatalog = provider => fetchCompleteCatalog({ url, provider, key });
  const first = await getCatalog('unified');
  const { catalogPath } = await configureCodex({ home: f.home, url, key, provider: 'unified',
    model: 'github/octocat/gpt-admin-test', catalog: first.models });
  const before = await readFile(catalogPath, 'utf8');
  const original = await f.providers.githubAccountList();
  for (const missing of [false, true]) {
    f.providers.githubAccountList = async () => ({
      ...original, accounts: missing ? original.accounts.slice(0, 1)
        : [original.accounts[0], { ...original.accounts[1], state: 'error' }],
    });
    const result = await syncClientModelCatalogs({ url, home: f.home, env: {}, platform: 'darwin', getCatalog });
    assert.deepEqual(result.updatedClients, []);
    assert.equal(result.restartRequired, false);
    assert.equal(await readFile(catalogPath, 'utf8'), before);
    const page = await (await f.admin('/admin/api/models?provider=unified')).json();
    assert.equal(page.partial, true);
  }
});

test('admin console is same-origin, cookie-gated and never exposes the gateway key', async t => {
  const f = await fixture(t);
  assert.equal(f.landing.status, 200);
  assert.match(f.landing.headers.get('set-cookie'), /HttpOnly/);
  assert.match(f.landing.headers.get('set-cookie'), /SameSite=Strict/);
  assert.match(f.landing.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(f.landing.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await f.landing.text();
  assert.match(html, /管理控制台/);
  assert(!html.includes(key));

  const stateWithoutSession = await fetch(`${f.gateway.url}/admin/api/state`);
  assert.equal(stateWithoutSession.status, 401);
  assert.equal((await stateWithoutSession.json()).error.code, 'ADMIN_SESSION_REQUIRED');
  const state = await (await f.admin('/admin/api/state')).json();
  assert.equal(state.gateway.status, 'running');
  assert.equal(state.providers.find(provider => provider.id === 'm365').status, 'unsupported');
  assert(!JSON.stringify(state).includes(key));
  await fetch(`${f.gateway.url}/internal-noise`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const stateAfterNoise = await (await f.admin('/admin/api/state')).json();
  assert(stateAfterNoise.recent.every(record => record.action !== 'unknown'));
  assert.equal(f.records.at(-1).source, undefined);
  assert.equal(f.records.at(-1).requestSource, 'client');

  for (const path of ['/admin/app.js', '/admin/styles.css', '/admin/rockfox.svg', '/admin/camp.svg']) {
    const asset = await fetch(`${f.gateway.url}${path}`);
    assert.equal(asset.status, 200);
    if (path.endsWith('.svg')) assert.match(asset.headers.get('content-type'), /^image\/svg\+xml\b/);
    assert(!((await asset.text()).includes(key)));
  }
  const hostileOrigin = await f.admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'github', model: 'gpt-admin-test', wire: 'responses', confirm: true }),
  });
  assert.equal(hostileOrigin.status, 403);

  await writeFile(join(f.directory, 'm365-account.json'), 'PRIVATE_UNSUPPORTED_ACCOUNT', { mode: 0o600 });
  const platformState = await (await f.admin('/admin/api/state')).json();
  const m365 = platformState.providers.find(provider => provider.id === 'm365');
  assert.equal(m365.status, 'unsupported');
  assert.equal(m365.error, null);
  assert(!JSON.stringify(platformState).includes('PRIVATE_UNSUPPORTED_ACCOUNT'));

  const hostileHost = await new Promise((resolve, reject) => {
    const request = httpRequest(`${f.gateway.url}/admin`, { headers: { Host: 'evil.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(hostileHost, 403);
});

test('an old Portal document cannot submit a write with a current session on a new server', async t => {
  const old = await fixture(t);
  let opened = 0;
  const { admin, gateway, landing } = await fixture(t, undefined, 'darwin', {
    async openDirectory() { opened++; },
  });
  const marker = async response => (await response.text()).match(/data-camp-server="([^"]+)"/)?.[1];
  const previous = await marker(old.landing);
  const current = await marker(landing);
  assert(previous && current && previous !== current);
  assert.equal(await marker(await admin('/admin/')), current);
  const open = instance => admin('/admin/api/system/open-directory', {
    method: 'POST', headers: { Origin: gateway.url, 'Content-Type': 'application/json', 'X-Rockfox-Portal': instance },
    body: JSON.stringify({ confirm: true }),
  });
  const rejected = await open(previous);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, 'SERVER_INSTANCE_CHANGED');
  assert.equal(opened, 0);
  assert.equal((await open(current)).status, 200);
  assert.equal(opened, 1);
});

test('named management operations share Portal rules, request provenance and target checks', async t => {
  const { gateway, admin, records, calls } = await fixture(t);
  const { operations, portalOperation } = await import('../packages/contracts/operations.mjs');
  for (const op of operations) {
    const path = op.path.replace(':client', 'codex-cli').replace(':jobId', 'd1f2a3b4-5678-90ab-cdef-1234567890ab');
    assert.equal(portalOperation(op.method, path).operation.id, op.id);
  }
  await assert.rejects(gateway.invoke('legacy.configure'), { code: 'UNKNOWN_OPERATION' });
  await assert.rejects(gateway.invoke('/admin/api/state'), { code: 'UNKNOWN_OPERATION' });
  await assert.rejects(gateway.invoke('clients.install', { url: 'https://example.invalid' }), { code: 'INVALID_OPERATION_INPUT' });
  await assert.rejects(gateway.invoke('jobs.cancel'), { code: 'INVALID_OPERATION_INPUT' });
  const catalog = await gateway.invoke('models.list', { provider: 'github', account: 'octocat' });
  const fromPortal = await (await admin('/admin/api/models?provider=github&account=octocat')).json();
  assert.deepEqual(catalog.data.map(m => m.id), fromPortal.data.map(m => m.id));
  const input = { provider: 'github', providerAccount: 'octocat', model: 'gpt-admin-test', wire: 'responses' };
  await assert.rejects(gateway.invoke('models.test', input), { code: 'SMOKE_CONFIRMATION_REQUIRED' });
  await assert.rejects(gateway.invoke('models.test', { ...input, confirm: 'true' }), { code: 'INVALID_OPERATION_INPUT' });
  await assert.rejects(gateway.invoke('models.list', { provider: 'm365' }), { code: 'M365_PROVIDER_DISABLED' });
  assert.equal(calls.length, 0);
  const result = await gateway.invoke('models.test', { ...input, confirm: true });
  assert.equal(calls.length, 1);
  assert(records.some(record => record.id === result.requestId && record.requestSource === 'admin'));
  const log = await (await admin(`/admin/api/logs?requestId=${result.requestId}`)).json();
  assert.equal(log.matched.id, result.requestId);
});

test('browser login requests cannot assert local consent, target another program or open an arbitrary path', async t => {
  const dialog = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const approvals = [];
  let enabled = false;
  let opened = 0;
  const system = {
    managed: true,
    readStartup: async () => ({ kind: 'managed', enabled, managed: true }),
    async setStartup(value, confirmedLocally) {
      approvals.push(confirmedLocally);
      waiting.resolve();
      if (!confirmedLocally && !await dialog.promise) throw new ProxyError('OPERATION_CANCELLED', 409);
      enabled = value;
      return { enabled, changed: true };
    },
    async openDirectory(...args) { assert.deepEqual(args, []); opened++; },
  };
  const { admin, gateway } = await fixture(t, undefined, 'win32', system);
  const startup = '/admin/api/service/startup';
  const directory = '/admin/api/system/open-directory';
  const post = (path, body, origin = gateway.url) => admin(path, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const input = { enabled: true, confirm: true };
  assert.equal((await post(startup, input, 'https://example.invalid')).status, 403);
  for (const extra of [{ enabled: 'true' }, { command: 'other' }, { confirmedLocally: true }, { task: 'other' }]) {
    assert.equal((await post(startup, { ...input, ...extra })).status, 400);
  }
  assert.equal((await post(directory, { confirm: true, path: 'other' })).status, 400);
  assert.equal(opened, 0);
  assert.equal((await post(directory, { confirm: true })).status, 200);
  assert.equal(opened, 1);
  assert.deepEqual(approvals, []);
  const change = post(startup, input);
  await waiting.promise;
  try {
    assert.equal((await (await post(startup, input)).json()).error.code, 'STARTUP_BUSY');
    assert.equal((await (await admin(startup)).json()).status, 'disabled');
  } finally { dialog.resolve(false); }
  assert.equal((await (await change).json()).error.code, 'OPERATION_CANCELLED');
  assert.equal(enabled, false);
  await gateway.invoke('service.startup.set', input);
  assert.deepEqual(approvals, [false, true]);
  assert.deepEqual(await gateway.invoke('service.startup'), { status: 'enabled', canChange: true });
  system.readStartup = async () => ({ kind: 'unverified', enabled: null, managed: true });
  assert.deepEqual(await gateway.invoke('service.startup'), { status: 'unknown', canChange: false, issue: 'STARTUP_UNVERIFIED' });
  system.readStartup = async () => { throw new ProxyError('STARTUP_INSPECTION_FAILED', 503); };
  assert.equal((await gateway.invoke('service.startup')).issue, 'STARTUP_INSPECTION_FAILED');
  assert.equal((await gateway.invoke('overview')).gateway.status, 'running');
});

test('each current control operation has a real Portal equivalent and a CLI binding', async t => {
  const { commands } = await import('../apps/cli/index.mjs');
  const { operations, PORTAL_PAGES } = await import('../packages/contracts/operations.mjs');
  const html = await readFile(new URL('../admin/index.html', import.meta.url), 'utf8');
  const pages = [...new Set([...html.matchAll(/data-view="([^"]+)"/g)].map(match => match[1]))];
  assert.deepEqual(pages.sort(), [...PORTAL_PAGES].sort());
  const mapped = new Set(Object.values(commands).flatMap(spec => spec.ops || []));
  const current = operations.filter(op => !op.legacy);
  assert.deepEqual([...mapped].sort(), current.map(op => op.id).sort());
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running: false }) });
  f.providers.providerLoginStatus = () => null;
  f.providers.cancelProviderLogin = () => null;
  const providerOnly = { provider: 'github' };
  const account = { ...providerOnly, account: 'octocat' };
  await assert.rejects(f.gateway.invoke('accounts.list', account), { code: 'INVALID_OPERATION_INPUT' });
  await assert.rejects(f.gateway.invoke('clients.vscode.configure', { ...account, confirm: true }),
    { code: 'INVALID_OPERATION_INPUT' });
  const jobId = 'ac33ed73-9829-4a94-9f11-9a2178d02564';
  // Exercise reads and the admission boundary of every mutating route without touching a real provider.
  const cases = {
    overview: [{}, v => v.gateway.url], health: [{}, v => v.status],
    'service.startup': [{}, v => v.status], 'service.startup.set': [{ enabled: true }], 'system.openDirectory': [{}],
    'telemetry.status': [{}, v => v.available], 'telemetry.activity': [{}],
    'accounts.list': [providerOnly, v => v.accounts], 'accounts.status': [providerOnly, v => v.status],
    'accounts.cancel': [providerOnly, v => v.status],
    'accounts.default': [account], 'accounts.assign': [account], 'accounts.login': [account], 'accounts.remove': [account],
    'models.list': [account, v => v.data.map(m => m.id)],
    'models.test': [{ provider: 'github', model: 'gpt-admin-test', wire: 'responses' }],
    'logs.list': [{ limit: 1 }, v => v.data.map(r => r.id)],
    'usage.summary': [{ range: '1h' }, v => v.totalRequests], 'usage.history': [{ days: 7 }, v => v.totals],
    'usage.settings': [{}], 'usage.clear': [{}],
    quota: [account, v => v.remaining], 'billing.scopes': [account, v => v.organizations],
    'billing.show': [{ ...account, githubAccount: account.account }, v => v.aiCredits],
    'clients.catalog': [{}, v => v.entries.map(m => m.id)], 'clients.insights': [{}, v => v.results],
    'clients.shortcuts': [{}, v => v.members],
    'clients.inspect': [{ client: 'codex' }, v => v.installation.status],
    'clients.preview': [{ ...account, client: 'codex' }, v => [v.provider, v.account, v.action, v.choices]],
    'clients.connect': [{ client: 'codex', planId: 'expired' }], 'clients.run': [{ client: 'codex' }],
    'clients.restart': [{ client: 'codex' }], 'clients.remove': [{ client: 'codex' }],
    'clients.verify': [{ client: 'vscode' }], 'clients.vscode.models': [account, v => v.models],
    'clients.vscode.configure': [{ planId: 'expired' }],
    'clients.install.preview': [{ client: 'codex' }], 'clients.install': [{ client: 'codex' }],
    'clients.updates.check': [{}, v => v.results],
    'clients.upgrade.preview': [{ client: 'codex' }], 'clients.upgrade': [{ client: 'codex' }],
    'clients.backups': [{ client: 'codex' }, v => v.backups],
    'clients.restore.preview': [{ client: 'codex', backupId: 'invalid' }], 'clients.restore': [{ client: 'codex' }],
    'jobs.list': [{}, v => v.data], 'jobs.show': [{ jobId }], 'jobs.cancel': [{ jobId }],
  };
  assert.deepEqual(Object.keys(cases).sort(), [...mapped].sort());
  for (const { id, method, path, risk, availability } of current) {
    assert(['read', 'preview', 'write', 'remove', 'authorize', 'inference', 'launch', 'restart', 'install', 'cancel'].includes(risk), id);
    assert(['client', 'provider', 'all'].includes(availability), id);
    if (method === 'GET') assert.equal(risk, 'read', id);
    const [input, project] = cases[id];
    const target = path.replace(':client', input.client).replace(':jobId', input.jobId);
    const query = method === 'GET' || method === 'DELETE' ? `?${new URLSearchParams(input)}` : '';
    const response = await f.admin(target + query, { method, headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(input) : undefined });
    const fromPortal = await response.json();
    if (project) {
      assert(response.ok, `${id}: ${fromPortal.error?.code}`);
      assert.notEqual(project(fromPortal), undefined, id);
      assert.deepEqual(project(await f.gateway.invoke(id, input)), project(fromPortal), id);
    } else {
      assert(response.status >= 400 && response.status < 500, `${id}: ${response.status}`);
      await assert.rejects(f.gateway.invoke(id, input), { code: fromPortal.error.code, status: response.status }, id);
    }
  }
  assert.equal(f.calls.length, 0);
});

test('admin model discovery, smoke test, metrics and logs use the existing gateway path', async t => {
  const f = await fixture(t);
  const catalog = await (await f.admin('/admin/api/models?provider=github')).json();
  assert.equal(catalog.provider, 'github');
  assert.deepEqual(catalog.data.map(model => model.id), ['gpt-admin-test', 'claude-admin-test']);
  const unified = await (await f.admin('/admin/api/models?provider=unified')).json();
  assert(unified.data.some(model => model.id === 'github/octocat/gpt-admin-test'));
  assert(unified.data.some(model => model.id === 'github/work_account/gpt-admin-test'));
  assert(unified.data.some(model => model.id === 'github/gpt-admin-test' && model.isDefaultAlias));
  assert.equal((await (await f.admin('/admin/api/models?provider=m365')).json()).error.code,
    'M365_PROVIDER_DISABLED');

  const missingOrigin = await f.admin('/admin/api/smoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'github', model: 'gpt-admin-test', wire: 'responses', confirm: true }),
  });
  assert.equal(missingOrigin.status, 403);
  assert.equal((await missingOrigin.json()).error.code, 'ADMIN_CSRF_ORIGIN_REQUIRED');

  const mismatchedWire = await f.admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', model: 'claude-admin-test', wire: 'responses', confirm: true,
    }),
  });
  assert.equal(mismatchedWire.status, 409);
  assert.equal((await mismatchedWire.json()).error.code, 'MODEL_WIRE_NOT_SUPPORTED');

  const response = await f.admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', model: 'gpt-admin-test', wire: 'responses', confirm: true,
      githubAccount: 'work_account',
    }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).outcome, 'success');
  assert.equal(f.calls.at(-1).endpoint, '/responses');
  assert(!f.calls.at(-1).body.input.includes('PRIVATE'));
  assert.equal(f.calls.at(-1).body.max_output_tokens, 256);
  assert(f.records.some(record => record.action === 'responses' && record.requestSource === 'admin'));
  assert(f.records.some(record => record.githubAccount === 'work_account'));

  const state = await (await f.admin('/admin/api/state')).json();
  assert.equal(state.providers.find(provider => provider.id === 'github').status, 'connected');
  assert.equal(state.metrics.totalRequests, 0);
  assert.equal(state.metrics.checkCount, 1);
  assert.equal(state.metrics.successfulChecks, 1);
  const accounts = state.providers.find(provider => provider.id === 'github').accounts;
  const work = accounts.find(account => account.login === 'work_account');
  assert.equal(work.catalog.modelCount, 2);
  assert.equal(work.inference.outcome, 'success');
  assert.equal(accounts.find(account => account.login === 'octocat').inference, undefined);
  assert.equal(state.metrics.successRate, null);

  const logs = await (await f.admin('/admin/api/logs?limit=20')).json();
  assert(logs.data.some(record => record.action === 'models' && record.outcome === 'success'));
  assert(logs.data.some(record =>
    record.action === 'responses'
    && record.outcome === 'success'
    && record.source === 'rockfox-camp'
    && record.requestSource === 'admin'));
  assert(!JSON.stringify(logs).includes(key));
  assert(f.records.every(record => !JSON.stringify(record).includes('Reply with exactly OK.')));

  const usage = await (await f.admin('/admin/api/usage?range=24h')).json();
  assert.equal(usage.totalRequests, 1);
  assert.equal(usage.measuredRequests, 1);
  assert.equal(usage.byModel[0].model, 'gpt-admin-test');
  assert.equal(usage.byModel[0].totalTokens, 16);
  assert.equal(usage.coveragePercent, 100);
  const accountUsage = await (await f.admin(
    '/admin/api/usage?range=24h&account=work_account',
  )).json();
  assert.equal(accountUsage.totalRequests, 1);
  assert.equal(accountUsage.byModel[0].model, 'gpt-admin-test');
  assert.equal(accountUsage.byModel[0].githubAccount, 'work_account');
  const unifiedSmoke = await f.admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'unified',
      model: 'github/work_account/gpt-admin-test',
      wire: 'responses',
      confirm: true,
    }),
  });
  assert.equal(unifiedSmoke.status, 200);
  assert.equal((await unifiedSmoke.json()).outcome, 'success');
  assert.equal(f.records.at(-1).githubAccount, 'work_account');
  const invalidRange = await f.admin('/admin/api/usage?range=year');
  assert.equal(invalidRange.status, 400);
  assert.equal((await invalidRange.json()).error.code, 'INVALID_USAGE_RANGE');
});

test('client hub imports known routes only once and removal never changes client configuration', async t => {
  const { home, directory, admin, gateway } = await fixture(t);
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(join(home, '.codex', 'config.toml'),
    'model_provider = "copilot_local_other"\n[model_providers.copilot_local_other]\nbase_url = "http://127.0.0.1:1/v1"\n');
  const vscode = join(home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(vscode, { recursive: true });
  await writeFile(join(vscode, 'chatLanguageModels.json'), JSON.stringify([
    { vendor: 'customendpoint', models: [{ id: 'github/octocat/gpt-admin-test', url: `${gateway.url}/v1/chat/completions` }] },
  ]));
  const profile = join(directory, 'antigravity-app.json');
  const content = JSON.stringify({ provider: 'unified', account: null, model: null });
  await writeFile(profile, content);
  const members = async () => (await (await admin('/admin/api/state')).json()).clientHub.members.map(x => x.id);
  assert.deepEqual(await members(), ['vscode', 'antigravity-app']);
  const path = '/admin/api/clients/members/antigravity-app?confirm=true';
  assert.equal((await admin(path, { method: 'DELETE' })).status, 403);
  assert.equal((await admin(path, { method: 'DELETE', headers: { Origin: gateway.url } })).status, 200);
  assert.deepEqual(await members(), ['vscode']);
  assert.equal(await readFile(profile, 'utf8'), content);
  const body = JSON.stringify({ client: 'antigravity-app' });
  const headers = { Origin: gateway.url, 'Content-Type': 'application/json' };
  assert.equal((await admin('/admin/api/clients/inspect', { method: 'POST', headers, body })).status, 200);
  assert.deepEqual(await members(), ['vscode']);
  assert.equal((await admin('/admin/api/clients/members', { method: 'POST', headers, body })).status, 409);
});

test('one-click onboarding binds the preview to changes and requires explicit conflict and restart consent', async t => {
  let running = true;
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running,
    pid: running ? 100 : null, startedAt: running ? 30 : null }) });
  const folder = join(f.home, '.codex');
  await mkdir(folder, { recursive: true });
  const file = join(folder, 'config.toml');
  const original = 'model_provider = "other"\n';
  await writeFile(file, original);
  const post = (suffix, body) => f.admin(`/admin/api/clients/connect${suffix}`, {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'codex', ...body }),
  });
  const plan = await (await post('/preview', {})).json();
  assert(plan.conflict && plan.running);
  assert.equal(plan.provider, 'unified');
  assert(!JSON.stringify(plan).includes(key));
  const input = { confirm: true, launch: true, revision: plan.revision };
  const rejected = async (changes, code) => {
    const result = await post('', { ...input, ...changes });
    assert.equal(result.status, 409);
    assert.equal((await result.json()).error.code, code);
  };
  await rejected({}, 'CLIENT_REPLACE_CONFIRMATION_REQUIRED');
  await rejected({ replace: true }, 'CLIENT_RESTART_CONFIRMATION_REQUIRED');
  await rejected({ launch: false, replace: true }, 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW');
  running = false;
  await rejected({ replace: true, restart: true }, 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW');
  assert.equal(await readFile(file, 'utf8'), original);
  const members = async () => (await (await f.admin('/admin/api/state')).json()).clientHub.members;
  assert.deepEqual(await members(), []);
  const saveOnly = await (await post('/preview', { launch: false })).json();
  const saved = await post('', { confirm: true, launch: false, replace: true, revision: saveOnly.revision });
  assert.equal((await saved.json()).outcome, 'saved');
  assert.deepEqual((await members()).map(item => item.id), ['codex']);
  assert.match(await readFile(file, 'utf8'), /copilot_local_unified/);
});

test('one click continues a desktop install through configuration without a second approval', async t => {
  let installed = false;
  let downloads = 0;
  const f = await fixture(t, {
    arch: 'arm64',
    detect: async () => ({ status: installed ? 'installed' : 'missing', running: false }),
    install: async ({ entry, plan, phase }) => {
      assert.equal(entry.id, 'claude');
      assert.equal(new URL(plan.url).hostname, 'downloads.claude.ai');
      downloads++;
      await phase('verifying');
      installed = true;
    },
  });
  const post = (suffix, body) => f.admin(`/admin/api/clients/connect${suffix}`, {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude', launch: false, ...body }),
  });
  const plan = await (await post('/preview', {})).json();
  assert.equal(plan.provider, 'unified');
  assert.equal(downloads, 0);
  const { job } = await (await post('', { revision: plan.revision, confirm: true })).json();
  assert(job.id);
  const state = async () => (await (await f.admin('/admin/api/state')).json()).clientHub;
  let completed;
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    completed = await state();
    if (['completed', 'failed', 'cancelled'].includes(completed.job.phase)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(completed.job.outcome, 'saved');
  assert.deepEqual(completed.members.map(item => item.id), ['claude']);
  const second = await (await post('/preview', {})).json();
  assert.equal(second.unchanged, true);
  assert.equal((await post('', { revision: second.revision, confirm: true })).status, 200);
  const meta = join(f.home, 'Library', 'Application Support', 'Claude-3p', 'configLibrary', '_meta.json');
  assert.equal(JSON.parse(await readFile(meta, 'utf8')).entries.length, 1);
  assert.equal(downloads, 1);
});

test('Windows Claude setup can open the app itself: save the confirmed profile without quitting it', async t => {
  let installed = false;
  const f = await fixture(t, {
    arch: 'x64',
    detect: async () => installed
      ? { status: 'installed', version: installed.version, running: true, pid: 12, startedAt: 123 }
      : { status: 'missing' },
    install: async ({ plan, phase }) => {
      await phase('installing');
      installed = plan;
    },
    restart: async () => assert.fail('Setup did not authorize restarting an app'),
  }, 'win32');
  const plan = await f.gateway.invoke('clients.preview', { client: 'claude' });
  assert.equal(plan.action, 'start');
  assert.equal(plan.release.interactive, true);
  assert.equal(installed, false);
  const { job } = await f.gateway.invoke('clients.connect', {
    client: 'claude', planId: plan.planId, confirm: true,
  });
  let result;
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    result = await f.gateway.invoke('jobs.show', { jobId: job.id });
    if (['completed', 'failed', 'cancelled'].includes(result.phase)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.outcome, 'saved', result.code);
  assert.equal(result.code, 'CLIENT_RESTART_CONFIRMATION_REQUIRED');
  const next = await f.gateway.invoke('clients.preview', { client: 'claude' });
  assert.equal(next.unchanged, true);
  assert.equal(next.action, 'restart');
  assert(!next.release);
});

test('admin client inspection distinguishes missing, inactive and different gateway configurations', async t => {
  const f = await fixture(t);
  const clients = async () => (await (await f.admin('/admin/api/state')).json()).clients;
  assert((await clients()).every(client => client.status === 'not_configured' && client.endpoint === null));
  const library = join(f.home, 'Library', 'Application Support', 'Claude-3p', 'configLibrary');
  const codex = join(f.home, '.codex');
  await mkdir(library, { recursive: true });
  await mkdir(codex, { recursive: true });
  const writeProfiles = async active => {
    await writeFile(join(library, '_meta.json'), JSON.stringify({
      appliedId: active ? 'local' : 'other',
      entries: [{ id: 'local', name: 'Local Copilot (unified)' }, { id: 'other', name: 'Other' }],
    }));
    await writeFile(join(codex, 'config.toml'), [
      `model_provider = "${active ? 'copilot_local_unified' : 'other'}"`,
      '[model_providers.copilot_local_unified]',
      `base_url = "http://127.0.0.1:1/v1?token=${key}"`,
    ].join('\n'));
  };
  await writeProfiles(false);
  for (const client of (await clients()).filter(item => !['vscode', 'claude-code'].includes(item.id))) {
    assert.equal(client.status, 'inactive');
    assert.equal(client.endpoint, null);
  }
  await writeProfiles(true);
  await writeFile(join(library, 'local.json'), JSON.stringify({
    inferenceGatewayBaseUrl: f.gateway.url, inferenceGatewayApiKey: key,
  }));
  const inspected = await clients();
  assert(!JSON.stringify(inspected).includes(key));
  const selected = inspected.find(client => client.id === 'codex');
  assert.equal(selected.status, 'different_url');
  assert.equal(selected.endpoint, 'http://127.0.0.1:1/v1');
  const claude = inspected.find(client => client.id === 'claude');
  assert.equal(claude.status, 'configured');
  assert.equal(claude.provider, 'unified');
  assert.equal(claude.endpoint, f.gateway.url);
});

test('admin client inspection matches VS Code custom model URLs rather than unrelated text', async t => {
  const f = await fixture(t);
  const dir = join(f.home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(dir, { recursive: true });
  const inspect = async urls => {
    await writeFile(join(dir, 'chatLanguageModels.json'), JSON.stringify([
      { vendor: 'customendpoint', apiKey: key, name: f.gateway.url, models: urls.map(url => ({ id: 'claude-admin-test', url })) },
    ]));
    const state = await (await f.admin('/admin/api/state')).json();
    assert(!JSON.stringify(state.clients).includes(key));
    return state.clients.find(client => client.id === 'vscode');
  };
  const other = 'http://127.0.0.1:1/v1/responses';
  assert.equal((await inspect([`${f.gateway.url}/other`])).status, 'not_configured');
  assert.equal((await inspect([other])).status, 'different_url');
  const endpoint = `${f.gateway.url}/m365/claude/v1/messages`;
  const current = await inspect([other, endpoint]);
  assert.equal(current.status, 'configured');
  assert.equal(current.endpoint, endpoint);
});

async function previewConfig(f, target) {
  const response = await f.admin('/admin/api/configure/preview', {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify(target),
  });
  assert.equal(response.status, 200);
  return response.json();
}

function clientPost(f, path, body) {
  return f.admin(`/admin/api/clients/${path}`, {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('Claude Desktop sealing a managed key preserves launch and restart without claiming authenticated traffic', async t => {
  let pid = null;
  const launches = [];
  const f = await fixture(t, {
    detect: async () => ({ status: 'installed', running: !!pid, pid, startedAt: pid }),
    open: async (_, { running }) => launches.push(running ? 'open' : 'start'),
    restart: async (_, { allowQuit }) => {
      assert(allowQuit);
      launches.push('restart');
      pid++;
      return { restarted: true };
    },
  }, 'win32');
  f.providers.models = async () => [{ id: 'agnes-3.0-flash', supported_endpoints: ['/v1/messages'] }];
  const client = 'claude';
  const invoke = (op, args = {}) => f.gateway.invoke(`clients.${op}`, args);
  const preview = () => invoke('preview', { client, launch: false });
  const run = action => invoke('run', { client, action, confirm: true });
  const insight = async () => (await invoke('insights')).results.find(row => row.id === client);
  const plan = await preview();
  await invoke('connect', { client, planId: plan.planId, confirm: true });
  const library = join(f.home, 'AppData', 'Local', 'Claude-3p', 'configLibrary');
  const meta = JSON.parse(await readFile(join(library, '_meta.json'), 'utf8'));
  const file = join(library, `${meta.appliedId}.json`);
  const value = JSON.parse(await readFile(file, 'utf8'));
  const opaque = `__sealed__:v1:${Buffer.alloc(360, 42).toString('base64')}`;
  const seal = (inferenceGatewayApiKey, changes) => writeFile(file, JSON.stringify({
    ...value, inferenceGatewayApiKey, ...changes,
  }));
  await run('start');
  pid = 10;
  await invoke('inspect', { client });
  await insight();
  await seal(opaque);
  const row = await insight();
  assert.equal(row.issue, null);
  assert.equal(row.restartRequired, false);
  assert.equal(row.health.requests, 0);
  const current = (await f.gateway.invoke('overview')).clients.find(c => c.id === client);
  assert.equal(current.attributed, null);
  assert.equal(current.credentialProtected, true);
  const same = await preview();
  assert.equal(same.unchanged, true);
  assert(!JSON.stringify([current, same, row]).includes(opaque));
  await run('open');
  const restart = () => invoke('restart', { client, revision: row.lifecycle.revision, confirm: true });
  assert.equal((await restart()).outcome, 'restarted');
  await assert.rejects(restart(), { code: 'CLIENT_STATE_CHANGED' });
  assert.deepEqual(launches, ['start', 'open', 'restart']);
  pid = null;
  await run('start');
  for (const invalid of ['unknown', '__sealed__:v1:', '__sealed__:v1:!bad!', '__sealed__:v2:abcd']) {
    await seal(invalid);
    await assert.rejects(run('start'), { code: 'CLIENT_CONFIGURATION_INVALID' });
  }
  await seal(opaque, { inferenceGatewayAuthScheme: 'x-api-key' });
  await assert.rejects(run('start'), { code: 'CLIENT_CONFIGURATION_INVALID' });
  await seal(opaque);
  const exported = join(f.directory, 'claude-unified-gateway.json');
  await writeFile(exported, JSON.stringify({ ...value, inferenceGatewayApiKey: 'another-gateway' }));
  await assert.rejects(run('start'), { code: 'CLIENT_CONFIGURATION_INVALID' });
  await rm(exported);
  await assert.rejects(run('start'), { code: 'CLIENT_CONFIGURATION_INVALID' });
  assert.equal(launches.length, 4);
});

test('Claude Desktop rechecks the exact explicit model list before a new launch or a confirmed repair', async t => {
  const launches = [];
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running: false }),
    open: async entry => launches.push(entry.id) });
  let id = 'agnes-3.0-flash';
  f.providers.models = async () => [{ id, supported_endpoints: ['/v1/messages'] }];
  const target = { client: 'claude', provider: 'github', account: 'octocat', launch: false };
  const preview = () => f.gateway.invoke('clients.preview', target);
  const save = plan => f.gateway.invoke('clients.connect', { client: 'claude', planId: plan.planId, confirm: true });
  const launch = () => f.gateway.invoke('clients.run', { client: 'claude', action: 'start', confirm: true });
  const first = await preview();
  assert.deepEqual(first.choices, [id]);
  assert(first.files.some(f => f.diff.includes('"inferenceModels"') && f.diff.includes(id)));
  assert(!JSON.stringify(first).includes(clientKey(key, 'claude')));
  await save(first);
  assert((await preview()).unchanged);
  id = 'agnes-3.0-pro';
  await assert.rejects(launch(), { code: 'CLAUDE_MODEL_LIST_CHANGED' });
  assert.deepEqual(launches, []);
  const changed = await preview();
  assert.equal(changed.unchanged, false);
  await save(changed);
  assert.equal((await launch()).outcome, 'started');
  assert.deepEqual(launches, ['claude']);
});

test('Codex repair replaces the incompatible wire and quick launch rejects a retired model', async t => {
  const opens = [];
  let running = false;
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running }),
    open: async (_, options) => opens.push(options.running) });
  const { configureCodex } = await import('../clients.mjs');
  const { path } = await configureCodex({ home: f.home, url: f.gateway.url, key: clientKey(key, 'codex'),
    provider: 'github', providerAccount: 'work_account', model: 'gpt-admin-test' });
  const before = await readFile(path, 'utf8');
  await writeFile(path, before.replace('wire_api = "responses"', 'wire_api = "chat"'));
  const target = { client: 'codex', launch: false };
  const preview = async () => (await clientPost(f, 'connect/preview', target)).json();
  const run = action => clientPost(f, 'run', { client: 'codex', action, confirm: true });
  const plan = await preview();
  assert.equal(plan.unchanged, false);
  assert.equal(plan.account, 'work_account');
  assert(plan.files.some(file => file.diff.includes('wire_api = "responses"')));
  assert.equal((await (await run('start')).json()).error.code, 'CLIENT_CONFIGURATION_INVALID');
  assert.equal((await clientPost(f, 'connect', { ...target, confirm: true, revision: plan.revision })).status, 200);
  assert.equal((await preview()).unchanged, true);
  assert.match(await readFile(path, 'utf8'), /wire_api = "responses"/);
  assert.equal((await run('start')).status, 200);
  f.providers.models = async () => [{ id: 'another', supported_endpoints: ['/responses'] }];
  assert.equal((await (await run('start')).json()).error.code, 'MODEL_NOT_FOUND');
  assert.equal((await (await clientPost(f, 'restart', { client: 'codex', confirm: true })).json()).error.code, 'MODEL_NOT_FOUND');
  assert.deepEqual(opens, [false]);
  running = true;
  assert.equal((await run('open')).status, 200);
  assert.deepEqual(opens, [false, true]);
});

test('supplier-only Codex configuration keeps a compatible model and previews a retired model replacement', async t => {
  const f = await fixture(t);
  const { configureCodex } = await import('../clients.mjs');
  const target = { client: 'codex', provider: 'github', providerAccount: 'work_account' };
  const candidate = { id: 'gpt-6.1-sol', supported_endpoints: ['/responses'] };
  const existing = { id: 'existing-model', supported_endpoints: ['/responses'] };
  const { path } = await configureCodex({ ...target, home: f.home, url: f.gateway.url,
    key: clientKey(key, 'codex'), model: existing.id });
  const before = await readFile(path, 'utf8');
  f.providers.models = async () => [candidate, existing];
  assert.equal((await previewConfig(f, target)).model, existing.id);
  f.providers.models = async () => [candidate];
  const preview = await previewConfig(f, target);
  assert.equal(preview.providerAccount, 'work_account');
  assert.deepEqual(preview.modelChange, { previous: existing.id, next: candidate.id });
  assert.equal(await readFile(path, 'utf8'), before);
  const post = (path, body) => f.admin(`/admin/api/configure${path}`, {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await post('/preview', { ...target, model: existing.id })).status, 409);
  f.providers.models = async () => [{ id: 'chat-only', supported_endpoints: ['/chat/completions'] }];
  assert.equal((await post('/preview', target)).status, 409);
  assert.equal(await readFile(path, 'utf8'), before);
  f.providers.models = async () => [candidate];
  const fresh = await previewConfig(f, target);
  assert.equal((await post('', { ...target, confirm: true, expectedHashes: fresh.expectedHashes })).status, 200);
  assert.match(await readFile(path, 'utf8'), /model = "gpt-6\.1-sol"/);
});

test('VS Code setup generates model-only entries and verifies the selected account, not an unrelated group', async t => {
  const f = await fixture(t);
  const response = await f.admin('/admin/api/clients/vscode/models?provider=github&account=octocat');
  assert.equal(response.status, 200);
  const { models } = await response.json();
  assert.deepEqual(models.map(m => [m.id, m.url, m.apiType]).sort(), [
    ['claude-admin-test', `${f.gateway.url}/github/accounts/octocat/v1/messages`, 'messages'],
    ['gpt-admin-test', `${f.gateway.url}/github/accounts/octocat/v1/responses`, 'responses'],
  ]);
  assert(models.every(m => m.name && typeof m.toolCalling === 'boolean' && typeof m.vision === 'boolean'
    && m.contextWindow > m.maxOutputTokens && !('apiKey' in m)));
  const dir = join(f.home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'chatLanguageModels.json');
  const verify = account => clientPost(f, 'members', {
    client: 'vscode', confirm: true, supplier: { provider: 'github', account },
  });
  const content = JSON.stringify([{ vendor: 'customendpoint', apiType: 'messages', models }]);
  await writeFile(file, content);
  assert.equal((await verify('work_account')).status, 409);
  assert.equal((await verify('octocat')).status, 200);
  assert.equal(await readFile(file, 'utf8'), content);
});

test('VS Code auto-configure backs up and writes models into Rockfox Camp group while preserving apiKey and other groups', async t => {
  const f = await fixture(t);
  const dir = join(f.home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'chatLanguageModels.json');
  const thirdParty = { name: 'Other Provider', vendor: 'customendpoint', apiKey: 'secret://other', models: [{ id: 'other', url: 'https://example.com/v1/responses' }] };
  await writeFile(file, JSON.stringify([thirdParty]));
  const missing = await clientPost(f, 'vscode/configure', { provider: 'github', account: 'octocat', confirm: true });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error.code, 'VSCODE_GROUP_NOT_FOUND');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [thirdParty]);

  const unconfirmed = await clientPost(f, 'vscode/configure', { provider: 'github', account: 'octocat', confirm: false });
  assert.equal(unconfirmed.status, 409);

  await writeFile(file, JSON.stringify([
    thirdParty,
    { name: 'Rockfox Camp', vendor: 'customendpoint', apiKey: 'secret://rockfox-native', models: [] },
  ]));
  const configured = await clientPost(f, 'vscode/configure', { provider: 'github', account: 'octocat', confirm: true });
  assert.equal(configured.status, 200);
  const payload = await configured.json();
  assert.equal(payload.groupName, 'Rockfox Camp');
  assert.equal(payload.modelCount, 2);
  assert.equal(payload.backupCreated, true);
  assert.deepEqual(payload.members.map(row => row.id), ['vscode']);
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(written.length, 2);
  assert.deepEqual(written[0], thirdParty);
  assert.equal(written[1].apiKey, 'secret://rockfox-native');
  assert.equal(written[1].models.length, 2);
  assert(written[1].models.every(m => !('apiKey' in m)));
});

test('Windows x64/arm64 install plans bind each installer to its architecture, vendor and digest', async t => {
  const { resolveAgyRelease, resolveClientRelease } = await import('../clientInstaller.mjs');
  const { CLIENT_REGISTRY, supportsClient } = await import('../clientRegistry.mjs');
  const vscode = CLIENT_REGISTRY.find(item => item.id === 'vscode');
  const agyApp = CLIENT_REGISTRY.find(item => item.id === 'antigravity-app');
  const agyCli = CLIENT_REGISTRY.find(item => item.id === 'antigravity-cli');
  const codexCli = CLIENT_REGISTRY.find(item => item.id === 'codex-cli');
  const claude = CLIENT_REGISTRY.find(item => item.id === 'claude');
  for (const arch of ['x64', 'arm64']) {
    assert.equal(supportsClient(agyCli, 'win32', arch), true);
    assert.equal(supportsClient(codexCli, 'win32', arch), true);
    const codexCliPlan = resolveClientRelease(codexCli, 'win32', arch);
    assert.equal(codexCliPlan.platform, `win32-${arch}`);
    assert.match(codexCliPlan.url, /^https:\/\/github\.com\/openai\/codex\/releases\/download\//);
    assert.match(codexCliPlan.sha256, /^[a-f0-9]{64}$/);
    assert.equal(codexCliPlan.target, '%LOCALAPPDATA%\\codex\\bin\\codex.exe');
    const claudePlan = resolveClientRelease(claude, 'win32', arch);
    assert.equal(claudePlan.platform, `win32-${arch}`);
    const url = new URL(claudePlan.url);
    assert.equal(url.origin, 'https://downloads.claude.ai');
    const prefix = `/releases/win32/${arch}/${claudePlan.version}/`;
    assert(url.pathname.startsWith(prefix));
    assert.match(url.pathname.slice(prefix.length), /^ClaudeSetup-[a-f0-9]{40}\.exe$/,
      'The interactive setup pin must never be paired with the legacy Claude-*.exe package');
    assert.match(claudePlan.sha256, /^[a-f0-9]{64}$/);
    assert.equal(claudePlan.interactive, true);
    const vsPlan = resolveClientRelease(vscode, 'win32', arch);
    assert.equal(vsPlan.platform, `win32-${arch}`);
    assert.match(vsPlan.url, /^https:\/\/vscode\.download\.prss\.microsoft\.com\//);
    assert.match(vsPlan.sha256, /^[a-f0-9]{64}$/);
    assert.match(vsPlan.target, /%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code\.exe/);

    const appPlan = resolveClientRelease(agyApp, 'win32', arch);
    assert.equal(appPlan.platform, `win32-${arch}`);
    assert.match(appPlan.url, /^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-hub\//);
    assert.match(appPlan.sha256, /^[a-f0-9]{64}$/);
    assert.match(appPlan.target, /%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity\.exe/);

    const suffix = arch === 'arm64' ? 'windows-arm/cli_windows_arm64.exe' : 'windows-x64/cli_windows_x64.exe';
    const cliPlan = await resolveAgyRelease(agyCli, async () => new Response(JSON.stringify({
      version: '1.6.1',
      url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/${suffix}`,
      sha512: 'a'.repeat(128),
    }), { status: 200 }), 'win32', arch);
    assert.equal(cliPlan.platform, `win32-${arch}`);
    assert.equal(cliPlan.target, '%LOCALAPPDATA%\\agy\\bin\\agy.exe');
  }
});

test('buildCodexModelCatalog includes supports_reasoning_summaries and filters unsupported reasoning_effort variants', async () => {
  const { buildCodexModelCatalog } = await import('../clients.mjs');
  const catalog = buildCodexModelCatalog([{
    id: 'gpt-demo',
    display_name: 'GPT Demo',
    supported_endpoints: ['/responses'],
    capabilities: { supports: { reasoning_effort: ['none', 'low', 'high', 'xhigh', 'max'] } },
  }], 'unified');
  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].supports_reasoning_summaries, true);
  assert.deepEqual(catalog.models[0].supported_reasoning_levels.map(r => r.effort), ['none', 'low', 'high', 'xhigh']);
});

test('VS Code verification requires a live model compatible with its own account and endpoint', async t => {
  const f = await fixture(t);
  const dir = join(f.home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(dir, { recursive: true });
  const verify = async model => {
    await writeFile(join(dir, 'chatLanguageModels.json'), JSON.stringify([{ vendor: 'customendpoint', models: [model] }]));
    return clientPost(f, 'members', { client: 'vscode', confirm: true });
  };
  const url = `${f.gateway.url}/github/accounts/octocat/v1/responses`;
  for (const model of [{ url }, { url, id: 'retired' }, { url, id: 'claude-admin-test' },
    { url, id: 'gpt-admin-test', apiType: 'messages' }]) {
    assert.equal((await verify(model)).status, 409);
    assert.deepEqual((await (await f.admin('/admin/api/state')).json()).clientHub.members, []);
  }
  const result = await verify({ url, id: 'gpt-admin-test', apiType: 'responses' });
  assert.deepEqual((await result.json()).members.map(row => row.id), ['vscode']);
  await writeFile(join(dir, 'chatLanguageModels.json'), JSON.stringify([{ vendor: 'customendpoint', models: [
    { url, id: 'gpt-admin-test' }, { url, id: 'retired' }, { url, id: 'claude-admin-test' },
  ] }]));
  const { results: [insight] } = await (await f.admin('/admin/api/clients/insights')).json();
  assert.equal(insight.modelCount, 1);
  assert.equal(insight.issue, null);
  assert.deepEqual(insight.unavailableModels.map(({ id, wire, code }) => ({ id, wire, code })), [
    { id: 'retired', wire: 'responses', code: 'MODEL_NOT_FOUND' },
    { id: 'claude-admin-test', wire: 'responses', code: 'MODEL_WIRE_NOT_SUPPORTED' },
  ]);
  assert.equal(f.calls.length, 0);
});

test('Store Codex can be configured when activation is unavailable, without implying a user skip', async t => {
  let running = false;
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running,
    capabilities: { start: 'CLIENT_ACTIVATION_UNAVAILABLE' } }),
  restart: async () => assert.fail('Restricted app must not be started') }, 'win32');
  const target = { client: 'codex', provider: 'github', account: 'octocat', model: 'gpt-admin-test' };
  const rejected = await clientPost(f, 'connect/preview', { ...target, launch: true });
  assert.equal((await rejected.json()).error.code, 'CLIENT_ACTIVATION_UNAVAILABLE');
  const plan = await (await clientPost(f, 'connect/preview', target)).json();
  assert.equal(plan.launch, false);
  assert.equal(plan.action, null);
  const connected = await clientPost(f, 'connect', { ...target, launch: false, confirm: true, revision: plan.revision });
  assert.deepEqual(await connected.json(), { outcome: 'saved', code: 'CLIENT_ACTIVATION_UNAVAILABLE' });
  const run = () => clientPost(f, 'run', { client: 'codex', action: 'start', confirm: true });
  assert.equal((await (await run()).json()).error.code, 'CLIENT_ACTIVATION_UNAVAILABLE');
  running = null;
  assert.equal((await (await run()).json()).error.code, 'CLIENT_RUNNING_UNKNOWN');
});

test('Store Codex starts, focuses, and restarts only a confirmed process while preserving saved changes on failure', async t => {
  let pid = null;
  let nextPid = 100;
  let quitFailure = false;
  const operations = [];
  const f = await fixture(t, {
    detect: async () => ({ status: 'installed', version: '26.1215.2850.0', appId: 'StoreCodex!App',
      running: pid !== null, pid, startedAt: pid }),
    open: async (_, { expected }) => operations.push(['open', expected.pid]),
    restart: async (_, { allowQuit, expected }) => {
      operations.push([allowQuit ? 'restart' : 'start', expected.pid]);
      assert.equal(expected.pid, pid);
      if (quitFailure) return { restarted: false, reason: 'CLIENT_QUIT_TIMEOUT' };
      pid = nextPid++;
      return { restarted: true };
    },
  }, 'win32');
  const plan = async changes => (await (await clientPost(f, 'connect/preview', { client: 'codex', ...changes })).json());
  const submit = (summary, extra) => clientPost(f, 'connect', {
    client: summary.client, provider: summary.provider, account: summary.account, model: summary.model,
    launch: summary.launch, revision: summary.revision, confirm: true, ...extra,
  });
  const first = await plan();
  assert.equal(first.action, 'start');
  assert.equal(first.launch, true);
  assert.deepEqual(await (await submit(first)).json(), { outcome: 'started' });
  assert.equal((await plan()).action, null);
  assert.equal((await clientPost(f, 'run', { client: 'codex', action: 'open', confirm: true })).status, 200);
  const target = { provider: 'github', account: 'octocat', model: 'gpt-admin-test' };
  const edit = await plan(target);
  assert.equal(edit.action, 'restart');
  pid = nextPid++;
  assert.equal((await (await submit(edit, { restart: true, replace: true })).json()).error.code,
    'CONFIG_TARGET_CHANGED_SINCE_PREVIEW');
  const confirmed = await plan(target);
  quitFailure = true;
  assert.deepEqual(await (await submit(confirmed, { restart: true, replace: true })).json(),
    { outcome: 'launch_failed', code: 'CLIENT_QUIT_TIMEOUT' });
  const insight = async () => (await (await f.admin('/admin/api/clients/insights')).json()).results[0];
  const pending = await insight();
  assert.equal(pending.restartRequired, true);
  const shortcut = async () => (await f.gateway.invoke('clients.shortcuts', { refresh: true })).members[0];
  assert.equal((await shortcut()).action, 'restart');
  await f.gateway.invoke('clients.inspect', { client: 'codex' });
  assert.equal((await f.gateway.invoke('clients.shortcuts')).members[0].action, 'restart');
  quitFailure = false;
  const restart = () => clientPost(f, 'restart', { client: 'codex', revision: pending.lifecycle.revision, confirm: true });
  assert.deepEqual(await (await restart()).json(), { outcome: 'restarted' });
  assert.equal((await insight()).restartRequired, false);
  assert.equal((await shortcut()).action, 'open');
  assert.equal((await (await restart()).json()).error.code, 'CLIENT_STATE_CHANGED');
  pid = null;
  const configTarget = { client: 'codex', provider: target.provider, githubAccount: target.account, model: target.model };
  assert.equal((await shortcut()).action, 'start');
  const normal = await previewConfig(f, configTarget);
  assert.equal(normal.lifecycle.action, 'start');
  const apply = () => f.admin('/admin/api/configure', {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...configTarget, expectedHashes: normal.expectedHashes, confirm: true,
      launch: true, lifecycleRevision: normal.lifecycle.revision }),
  });
  pid = nextPid++;
  assert.equal((await (await apply()).json()).error.code, 'CLIENT_STATE_CHANGED');
  pid = null;
  assert.deepEqual((await (await apply()).json()).lifecycle, { outcome: 'started' });
  assert.deepEqual(operations, [['start', null], ['open', 100], ['restart', 101], ['restart', 101], ['start', null]]);
});

test('shortcut snapshots expose an authorization alert without account names or additional provider queries', async t => {
  const f = await fixture(t);
  let checks = 0;
  let state = 'error';
  f.providers.githubAccountList = async () => {
    checks++;
    return { host: 'github.com', accounts: [{ login: 'hidden-account', state }] };
  };
  for (const expected of [true, false]) {
    await f.gateway.invoke('overview');
    const before = checks;
    const shortcuts = await f.gateway.invoke('clients.shortcuts');
    assert.equal(shortcuts.authorizationRequired, expected);
    assert(!JSON.stringify(shortcuts).includes('hidden-account'));
    assert.equal(checks, before);
    state = 'success';
  }
});

test('smoke requires completed Responses and nonempty SystemOne answers', async t => {
  const f = await fixture(t);
  f.providers.models = async () => [{ id: 'test-model', supported_endpoints: ['/responses', '/v1/systemone'] }];
  let payload;
  f.providers.send = async (_provider, _endpoint, body) => {
    f.calls.push(body);
    return Response.json(payload);
  };
  const smoke = async (wire, value) => {
    payload = value;
    const r = await f.admin('/admin/api/smoke', {
      method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'github', providerAccount: 'octocat', model: 'test-model', wire, confirm: true }),
    });
    return [r.status, await r.json()];
  };
  const output = [{ content: [{ type: 'output_text', text: 'OK' }] }];
  for (const [wire, value] of [['responses', { status: 'in_progress', output }], ['systemone', {}]]) {
    const [status, body] = await smoke(wire, value);
    assert.equal(status, 502);
    assert.equal(body.error.code, 'SMOKE_INVALID_RESPONSE');
    assert.equal(body.error.phase, 'response_validation');
  }
  assert.equal((await smoke('responses', { status: 'completed', output }))[0], 200);
  assert.equal((await smoke('systemone', { answers: [false] }))[0], 200);
});

test('rotated and current logs count the newest terminal once without collapsing unkeyed events', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'antigravity-cli.json'), JSON.stringify({ provider: 'unified', account: null, model: null }));
  const row = { requestSource: 'client', action: 'chat', clientId: 'antigravity-cli',
    timestamp: new Date(Date.now() - 1000).toISOString(), outcome: 'success' };
  const first = { ...row, id: 'same-request', outcome: 'failure' };
  const last = { ...row, id: first.id, timestamp: new Date().toISOString() };
  await writeFile(join(f.directory, 'gateway.log.1'), [row, first].map(r => JSON.stringify(r)).join('\n'));
  await writeFile(join(f.directory, 'gateway.log'), [row, last, last].map(r => JSON.stringify(r)).join('\n') + '\n');
  const insights = await (await f.admin('/admin/api/clients/insights')).json();
  const { health } = insights.results[0];
  assert.equal(health.requests, 3);
  assert.equal(health.successRate, 100);
  const logs = await (await f.admin('/admin/api/logs')).json();
  assert.equal(logs.data.filter(record => record.id === first.id).length, 1);
});

test('audit limits report only omitted calls in the selected time, client and account scope', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'antigravity-cli.json'), JSON.stringify({ provider: 'unified', account: null, model: null }));
  const now = Date.now();
  const line = (hours, fields = {}) => JSON.stringify({
    timestamp: new Date(now - hours * 3_600_000).toISOString(), action: 'chat', outcome: 'success',
    requestSource: 'client', clientId: 'antigravity-cli', provider: 'github', providerAccount: 'octocat', ...fields,
  });
  const rotated = join(f.directory, 'gateway.log.1');
  await writeFile(rotated, [
    line(48), line(2, { id: 'duplicate' }), line(2, { action: 'models' }),
    line(2, { requestSource: 'admin', providerAccount: 'work_account' }),
  ].join('\n'));
  await writeFile(join(f.directory, 'gateway.log'),
    `${line(0.5, { action: 'models' })}\n`.repeat(9_999) + `${line(0.5, { id: 'duplicate' })}\n`);
  const insights = () => f.gateway.invoke('clients.insights');
  const usage = async (range, account) => (await f.gateway.invoke('usage.summary', { range, account })).historyWindow;
  const covered = await insights();
  assert.equal(covered.historyWindow.truncated, true);
  assert.equal(covered.historyWindow.omittedRequests, 0);
  assert.equal(covered.historyWindow.malformed, 0);
  assert.equal(covered.results[0].health.requests, 1);
  assert.equal((await usage('1h')).omittedRequests, 0);
  assert.equal((await usage('24h')).omittedRequests, 1);
  assert.equal((await usage('24h', 'octocat')).omittedRequests, 0);
  assert.equal((await usage('7d', 'octocat')).omittedRequests, 1);

  await writeFile(rotated, [line(2), line(2, { clientId: undefined }), line(2, { clientId: 'claude' }), '{'].join('\n'));
  const partial = await insights();
  assert.equal(partial.historyWindow.omittedRequests, 2);
  assert.equal(partial.historyWindow.malformed, 1);
  assert.equal(partial.results[0].health.requests, 1);
  assert.equal(partial.unattributed, 0);
});

test('a short log window preserves append order for same-millisecond requests after hydration', async t => {
  const f = await fixture(t);
  const timestamp = new Date().toISOString();
  const entry = id => JSON.stringify({ id, timestamp, action: 'models', outcome: 'success' });
  await writeFile(join(f.directory, 'gateway.log.1'), entry('first'));
  await writeFile(join(f.directory, 'gateway.log'), `${entry('second')}\n${entry('last')}\n`);
  const latest = async () => (await (await f.admin('/admin/api/logs?limit=1')).json()).data.map(row => row.id);
  assert.deepEqual(await latest(), ['last']);
  await f.gateway.invoke('overview');
  assert.deepEqual(await latest(), ['last']);
  const log = await f.gateway.invoke('logs.list', { limit: 2 });
  assert.deepEqual(log.data.map(row => row.id), ['second', 'last']);
});

test('the same diagnostic has identical provenance and timestamp before and after the audit flush', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'camp-pending-audit-'));
  const persist = await createAudit(directory);
  const gate = Promise.withResolvers();
  let written;
  const gateway = await startGateway({
    key, directory, home: directory, env: {}, providers: {}, port: 0,
    audit(record) {
      written = gate.promise.then(() => persist(record));
      return written;
    },
  });
  t.after(async () => {
    gate.resolve();
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  });
  const response = await fetch(`${gateway.url}/health`, { headers: { 'x-api-key': key, 'X-Rockfox-Source': 'admin' } });
  assert.equal(response.status, 200);
  const requestId = response.headers.get('x-request-id');
  const read = async () => (await gateway.invoke('logs.list', { requestId })).matched;
  const pending = await read();
  assert.equal(pending.source, 'rockfox-camp');
  assert.equal(pending.requestSource, 'admin');
  gate.resolve();
  await written;
  assert.deepEqual(await read(), pending);
});

test('Codex restart status follows managed content, not startup rewrites or unrelated preferences', async t => {
  let startedAt = Date.now() - 60000;
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running: true, startedAt }) });
  const { configureCodex, syncClientModelCatalogs } = await import('../clients.mjs');
  const options = { home: f.home, key: clientKey(key, 'codex'), url: f.gateway.url, provider: 'github',
    providerAccount: 'octocat', model: 'gpt-admin-test', catalog: await f.providers.models('github') };
  const { path, catalogPath } = await configureCodex(options);
  const original = await readFile(path, 'utf8');
  const inspect = () => clientPost(f, 'inspect', { client: 'codex' });
  const pending = async () => {
    const { results } = await (await f.admin('/admin/api/clients/insights')).json();
    const item = results.find(row => row.id === 'codex');
    assert(!item.issue, item.issue);
    return item.restartRequired;
  };
  await inspect();
  assert.equal(await pending(), false);
  await writeFile(path, original);
  await writeFile(path, `${original}\n[unrelated]\npreference = true\n`);
  assert.equal(await pending(), false);
  const edited = original.replace('model = "gpt-admin-test"', 'model = "gpt-next"');
  const next = { id: 'gpt-next', supported_endpoints: ['/responses'] };
  f.providers.models = async () => [...options.catalog, next];
  await writeFile(path, edited);
  await utimes(path, new Date(0), new Date(0));
  assert.equal(await pending(), true);
  assert.equal(await pending(), true);
  await writeFile(path, original);
  assert.equal(await pending(), false);
  // A catalog update can arrive before the first UI refresh of a new process.
  startedAt = Date.now() - 30000;
  const sync = await syncClientModelCatalogs({ ...options, platform: 'darwin', env: {},
    beforeCodexSync: f.gateway.beforeCodexSync, getCatalog: async () => ({ complete: true, models: await f.providers.models() }) });
  assert(sync.updatedClients.includes('codex'));
  assert.equal(await pending(), true);
  startedAt = Date.now() - 10000;
  await inspect();
  assert.equal(await pending(), false);
  const rewritten = new Date(startedAt + 3000);
  await utimes(path, rewritten, rewritten);
  await utimes(catalogPath, rewritten, rewritten);
  assert.equal(await pending(), false);
  const persisted = await readFile(join(f.directory, 'client-hub.json'), 'utf8');
  assert(!persisted.includes(options.key) && !persisted.includes(options.model));
});

test('client insights count only authenticated integration traffic and current compatible models', async t => {
  let startedAt = Date.now() - 60000;
  const f = await fixture(t, { detect: async () => ({ status: 'installed', running: true, startedAt }) });
  const url = f.gateway.url;
  const { configureCodex, configureClaude } = await import('../clients.mjs');
  const target = { home: f.home, directory: f.directory, url, provider: 'github', providerAccount: 'octocat', platform: 'darwin' };
  await configureCodex({ ...target, model: 'gpt-admin-test', key: clientKey(key, 'codex') });
  await configureClaude({ ...target, key: clientKey(key, 'claude') });
  const dir = join(f.home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'chatLanguageModels.json'), JSON.stringify([{ vendor: 'customendpoint',
    models: ['gpt-admin-test', 'claude-admin-test'].map(id => ({ id, url: `${url}/github/accounts/octocat/v1/responses` })) }]));
  const post = (path, token, payload, headers = {}) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': token, ...headers },
    body: JSON.stringify(payload),
  });
  const inspect = () => f.admin('/admin/api/clients/inspect', { method: 'POST',
    headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{"client":"codex"}' });
  assert.equal((await inspect()).status, 200);
  const gpt = { model: 'gpt-admin-test', input: 'hello' };
  const claude = { model: 'claude-admin-test', messages: [{ role: 'user', content: 'hello' }], max_tokens: 10 };
  const codexKey = clientKey(key, 'codex');
  const responses = '/github/accounts/octocat/v1/responses';
  const messages = '/github/accounts/octocat/claude/v1/messages';
  const send = f.providers.send;
  f.providers.send = (...args) => {
    assert.equal(args[4].authorization, undefined);
    assert.equal(args[4]['x-api-key'], undefined);
    return send(...args);
  };
  assert.equal((await post('/internal/antigravity/rotate', codexKey, {})).status, 403);
  assert.equal((await post(messages, codexKey, claude)).status, 403);
  assert.equal((await post(messages, clientKey(key, 'claude'), claude)).status, 200);
  assert.equal((await post(responses, clientKey(key, 'vscode'), gpt)).status, 200);
  assert.equal((await post(responses, key, gpt, { 'X-Rockfox-Relay': 'codex', 'User-Agent': 'codex' })).status, 200);
  assert.equal((await post(responses, key, gpt, { 'X-Rockfox-Source': 'admin' })).status, 200);
  assert.equal((await post(responses, codexKey, gpt, { 'X-Rockfox-Source': 'admin' })).status, 200);
  f.providers.send = async () => Response.json({}, { status: 429 });
  const failed = await post(responses, codexKey, gpt);
  assert.equal(failed.status, 429);
  const read = async () => {
    const r = await f.admin('/admin/api/clients/insights');
    assert.equal(r.status, 200);
    return r.json();
  };
  const result = await read();
  assert.equal(result.unattributed, 1);
  assert.equal(result.results.length, 3);
  assert(!JSON.stringify([result, f.records]).includes(codexKey));
  for (const item of result.results) {
    assert.equal(item.modelCount, 1);
    if (item.id !== 'codex') {
      assert.equal(item.health.requests, 1);
      assert.equal(item.health.successRate, 100);
      continue;
    }
    assert.equal(item.restartRequired, false);
    assert.equal(item.health.requests, 2);
    assert.equal(item.health.successRate, 50);
    assert.deepEqual(item.health.failures, { quota: 1 });
    assert.equal(item.health.lastFailure.id, failed.headers.get('x-request-id'));
  }
  startedAt = Date.now();
  await inspect();
  f.providers.models = async () => [{ id: 'new-model', supported_endpoints: ['/responses'] }];
  const changed = (await read()).results.find(item => item.id === 'codex');
  assert.equal(changed.restartRequired, false);
  assert.equal(changed.issue, 'MODEL_NOT_FOUND');
  assert.equal(changed.modelCount, 1);
  f.providers.models = async () => { throw new Error('offline'); };
  const unavailable = (await read()).results.find(item => item.id === 'codex');
  assert.equal(unavailable.modelCount, null);
  assert(unavailable.issue);
});

test('admin requires a full preview bound to model, account, and catalog', async t => {
  const f = await fixture(t);
  const target = { client: 'codex', provider: 'github', providerAccount: 'work_account', model: 'gpt-admin-test' };
  const apply = (expectedHashes, changes = {}) => f.admin('/admin/api/configure', {
    method: 'POST', headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...target, ...changes, confirm: true, expectedHashes }),
  });
  assert.equal((await apply()).status, 409);
  const plan = await previewConfig(f, target);
  assert.equal(plan.providerAccount, 'work_account');
  assert.equal((await apply({ config: plan.expectedHashes.config })).status, 409);
  assert.equal((await apply(plan.expectedHashes, { providerAccount: 'octocat' })).status, 409);
  const models = await f.providers.models('github');
  f.providers.models = async () => [...models, { id: 'extra', supported_endpoints: ['/responses'] }];
  assert.equal((await apply(plan.expectedHashes)).status, 409);
  await assert.rejects(readFile(join(f.home, '.codex', 'config.toml')), { code: 'ENOENT' });
});

test('admin client configuration validates live models and never echoes credentials', async t => {
  const f = await fixture(t);
  const preview = await previewConfig(f, { client: 'codex', provider: 'github',
    model: 'gpt-admin-test', githubAccount: 'work_account' });
  const response = await f.admin('/admin/api/configure', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex',
      provider: 'github',
      model: 'gpt-admin-test',
      expectedHashes: preview.expectedHashes,
      confirm: true,
      githubAccount: 'work_account',
    }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.outcome, 'success');
  assert.equal(result.lifecycle.outcome, 'saved');
  assert(!JSON.stringify(result).includes(key));
  const config = await readFile(join(f.home, '.codex', 'config.toml'), 'utf8');
  assert(config.includes('[model_providers.copilot_local_github_work_account]'));
  assert(config.includes('model = "gpt-admin-test"'));
  assert(!config.includes(key));
  assert(config.includes(clientKey(key, 'codex')));
  const state = await (await f.admin('/admin/api/state')).json();
  const codex = state.clients.find(client => client.id === 'codex');
  assert.equal(codex.status, 'configured');
  assert.equal(codex.attributed, true);
  assert(!JSON.stringify(state).includes(clientKey(key, 'codex')));
  assert.equal(codex.provider, 'github');
  assert.equal(codex.githubAccount, 'work_account');
  assert.equal(codex.endpoint, `${f.gateway.url}/github/accounts/work_account/v1`);
  assert(!JSON.stringify(state).includes(key));

  const vscode = await f.admin('/admin/api/configure', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'vscode', provider: 'github', confirm: true }),
  });
  assert.equal(vscode.status, 409);
  assert.equal((await vscode.json()).error.code, 'VSCODE_MANUAL_SECRET_REQUIRED');

  const claude = await previewConfig(f, { client: 'claude', provider: 'github' });
  assert.deepEqual(claude.targetFiles.map(file => file.role).sort(), ['export', 'meta', 'profile']);
  const claudeAllowed = await f.admin('/admin/api/configure', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude', provider: 'github', confirm: true, expectedHashes: claude.expectedHashes }),
  });
  assert.equal(claudeAllowed.status, 200);
});

test('admin rejects Claude configuration when no live Claude Messages model is available', async t => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-admin-nocloud-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  const gateway = await startGateway({
    key, directory, home, platform: 'darwin', port: 0,
    audit: await createAudit(directory),
    providers: {
      isSupported: provider => provider === 'github',
      models: async provider => [{
        id: 'gpt-only-model', display_name: 'GPT Only',
        supported_endpoints: ['/responses'], owned_by: provider,
      }],
      send: async () => Response.json({ output: [] }),
    },
  });
  t.after(async () => { await gateway.close(); await rm(root, { recursive: true, force: true }); });
  const cookie = (await fetch(`${gateway.url}/admin`)).headers.get('set-cookie')?.split(';', 1)[0];
  const rejected = await fetch(`${gateway.url}/admin/api/configure`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude', provider: 'github', confirm: true }),
  });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, 'LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED');
});

test('admin account usage endpoints isolate quota, billing scopes and official billing', async t => {
  const f = await fixture(t);
  const quota = await (await f.admin('/admin/api/quota')).json();
  assert.equal(quota.plan, 'enterprise');
  assert.equal(quota.usedPercent, 30);
  const scopes = await (await f.admin('/admin/api/billing/scopes')).json();
  assert.equal(scopes.user.login, 'octocat');
  assert.deepEqual(scopes.organizations, ['sample-org']);
  const billing = await (await f.admin(
    '/admin/api/billing?scope=user&account=octocat&year=2026&month=12',
  )).json();
  assert.equal(billing.aiCredits.totals.netQuantity, 4);
  assert.equal(billing.premiumRequests.totals.netQuantity, 12);
  const invalid = await f.admin('/admin/api/billing?scope=user&account=bad/name&year=2026&month=12');
  assert.equal(invalid.status, 400);
});

test('admin GitHub account endpoints list, select, and launch a device login without tokens', async t => {
  const f = await fixture(t);
  const list = await (await f.admin('/admin/api/github/accounts?refresh=true')).json();
  assert.equal(list.defaultAccount, 'octocat');
  assert.equal(list.accounts.length, 2);
  assert(!JSON.stringify(list).includes('token-for'));
  const selected = await f.admin('/admin/api/github/accounts/default', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'work_account', confirm: true }),
  });
  assert.equal(selected.status, 200);
  assert.equal((await selected.json()).defaultAccount, 'work_account');

  const login = await f.admin('/admin/api/github/accounts/login', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(login.status, 202);
  const flow = await login.json();
  assert.equal(flow.status, 'waiting');
  assert.equal(flow.code, 'ABCD-EFGH');
  assert(!JSON.stringify(flow).includes('PRIVATE_TOKEN'));

  const cancelled = await f.admin('/admin/api/github/accounts/login', {
    method: 'DELETE',
    headers: { Origin: f.gateway.url },
  });
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).status, 'cancelled');
});

test('first catalog failure has no success time and overview P95 excludes failures', async t => {
  const f = await fixture(t);
  const timestamp = new Date().toISOString();
  f.providers.catalogSnapshot = () => ({ 'github:octocat': { checkedAt: timestamp,
    lastAttemptAt: timestamp, lastSuccessAt: null, error: 'CATALOG_HTTP_503', status: 503 } });
  await writeFile(join(f.directory, 'gateway.log'), [10, 20, 9000].map((durationMs, i) =>
    JSON.stringify({ id: String(i), timestamp, requestSource: 'client', action: 'responses',
      provider: 'github', providerAccount: 'octocat', durationMs, outcome: i === 2 ? 'failure' : 'success' })).join('\n'));
  const state = await (await f.admin('/admin/api/state')).json();
  const account = state.providers[0].accounts[0];
  assert.equal(account.catalog.lastSuccessAt, null);
  assert.equal(account.inference.requestSource, 'client');
  assert.equal(account.inference.requestId, '2');
  assert.equal(state.metrics.p95LatencyMs, 20);
  assert.equal(state.metrics.latencySamples, 2);
});

test('admin restores recent persisted terminal outcomes after a process restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-admin-history-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  const audit = await createAudit(directory);
  await audit({
    id: 'persisted-models-id',
    requestSource: 'admin',
    action: 'models',
    provider: 'github',
    outcome: 'success',
    phase: 'complete',
    status: 200,
    durationMs: 180,
    bytes: 0,
    modelCount: 2,
  });
  await audit({
    id: 'persisted-response-id',
    requestSource: 'client',
    action: 'responses',
    provider: 'github',
    outcome: 'success',
    phase: 'complete',
    status: 200,
    durationMs: 250,
    bytes: 0,
  });
  const gateway = await startGateway({
    key,
    directory,
    home,
    port: 0,
    audit,
    providers: {
      isSupported: provider => provider === 'github',
      models: async () => [],
      send: async () => Response.json({ output: [] }),
    },
  });
  t.after(async () => {
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  });
  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0];
  assert(cookie);
  const state = await (await fetch(`${gateway.url}/admin/api/state`, {
    headers: { Cookie: cookie },
  })).json();
  assert.equal(state.metrics.totalRequests, 1);
  assert.equal(state.metrics.successfulRequests, 1);
  assert(state.recent.some(record => record.id === 'persisted-response-id'));
  const github = state.providers.find(provider => provider.id === 'github');
  assert.equal(github.status, 'connected');
  assert.equal(github.modelCount, 2);
});

test('admin surfaces stale refresh failures, blocks incomplete configure, enforces wire parity, and classifies 429 separately', async t => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-admin-m1-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  const audit = await createAudit(directory);
  const oldSuccessAt = '2026-12-18T05:00:00.000Z';
  let staleMode = false;
  let sendStatus = 200;

  const catalogModels = [
    ...Array.from({ length: 1001 }, (_, idx) => ({
      id: `gpt-page-${String(idx + 1).padStart(4, '0')}`,
      display_name: `GPT Page ${idx + 1}`,
      supported_endpoints: ['/responses'],
      owned_by: 'github',
    })),
    {
      id: 'text-embed-test',
      display_name: 'Text Embed Test',
      capabilities: { type: 'embeddings' },
      supported_endpoints: [],
      owned_by: 'github',
    },
    {
      id: 'ws-only-test',
      display_name: 'WS Only Test',
      supported_endpoints: ['ws:/responses'],
      owned_by: 'github',
    },
  ];

  const providers = {
    isSupported: provider => provider === 'github',
    catalogVersion: () => (staleMode ? 2 : 1),
    catalogSnapshot: () => ({
      'github:octocat': {
        provider: 'github',
        account: 'octocat',
        checkedAt: oldSuccessAt,
        lastSuccessAt: oldSuccessAt,
        lastAttemptAt: staleMode ? '2026-12-18T06:00:00.000Z' : oldSuccessAt,
        modelCount: catalogModels.length,
        error: staleMode ? 'CATALOG_HTTP_503' : null,
        status: staleMode ? 503 : 200,
        stale: staleMode,
      },
    }),
    refreshCatalog: async () => ({
      ok: !staleMode,
      attemptedAt: '2026-12-18T06:00:00.000Z',
      succeeded: staleMode ? 0 : 1,
      failed: staleMode ? 1 : 0,
      results: [{
        provider: 'github',
        account: 'octocat',
        ok: !staleMode,
        stale: staleMode,
        error: staleMode ? 'CATALOG_HTTP_503' : null,
        status: staleMode ? 503 : 200,
        lastSuccessAt: oldSuccessAt,
      }],
    }),
    githubAccount: async account => account || 'octocat',
    githubAccountList: async () => ({
      host: 'github.com',
      activeAccount: 'octocat',
      defaultAccount: 'octocat',
      accounts: [{ login: 'octocat', active: true, state: 'success', isDefault: true }],
    }),
    models: async (_provider, _signal, _account, metadata = {}) => {
      metadata.providerAccount = 'octocat';
      metadata.catalogSource = staleMode ? 'stale-cache' : 'live';
      metadata.catalogStale = staleMode;
      metadata.lastSuccessAt = oldSuccessAt;
      metadata.lastAttemptAt = staleMode ? '2026-12-18T06:00:00.000Z' : oldSuccessAt;
      if (staleMode) {
        metadata.catalogError = 'CATALOG_HTTP_503';
        metadata.catalogErrorStatus = 503;
      }
      return catalogModels;
    },
    send: async (_provider, endpoint) => {
      if (sendStatus === 429) {
        return Response.json({ error: { message: 'rate limited' } }, { status: 429 });
      }
      if (endpoint === '/embeddings') {
        return Response.json({ data: [{ embedding: [0.1, 0.2] }] });
      }
      return Response.json({
        output: [{ content: [{ type: 'output_text', text: 'OK' }] }],
      });
    },
  };

  const gateway = await startGateway({
    key, directory, home, platform: 'darwin', port: 0, audit, providers,
  });
  t.after(async () => {
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  });
  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0];
  assert(cookie);
  const admin = (path, options = {}) => fetch(`${gateway.url}${path}`, {
    ...options,
    headers: { Cookie: cookie, ...options.headers },
  });

  // R3: Admin model discovery reads all >1000 models across pages.
  const fullCatalog = await (await admin('/admin/api/models?provider=github&account=octocat')).json();
  assert.equal(fullCatalog.data.length, 1003);
  assert.equal(fullCatalog.pages, 2);
  assert.equal(fullCatalog.stale, false);

  // R5: Embedding model succeeds via embeddings wire; ws:/responses-only model rejects HTTP responses wire.
  const embedSmoke = await admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', providerAccount: 'octocat',
      model: 'text-embed-test', wire: 'embeddings', confirm: true,
    }),
  });
  assert.equal(embedSmoke.status, 200);
  const embedBody = await embedSmoke.json();
  assert.equal(embedBody.outcome, 'success');
  assert(embedBody.requestId);

  const wsSmoke = await admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', providerAccount: 'octocat',
      model: 'ws-only-test', wire: 'responses', confirm: true,
    }),
  });
  assert.equal(wsSmoke.status, 409);
  assert.equal((await wsSmoke.json()).error.code, 'MODEL_WIRE_NOT_SUPPORTED');

  // R2 + R1: Stale refresh reports refresh.ok=false, preserves old lastSuccessAt, and blocks configure.
  staleMode = true;
  const staleRes = await (await admin('/admin/api/models?provider=github&account=octocat&refresh=true')).json();
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.refresh.ok, false);
  assert.equal(staleRes.refresh.error, 'CATALOG_HTTP_503');
  assert.equal(staleRes.lastSuccessAt, oldSuccessAt);

  const blockedConfigure = await admin('/admin/api/configure', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', provider: 'github', providerAccount: 'octocat',
      model: 'gpt-page-0001', confirm: true,
    }),
  });
  assert.equal(blockedConfigure.status, 503);
  assert.equal((await blockedConfigure.json()).error.code, 'INCOMPLETE_MODEL_CATALOG');

  // R6: Upstream 429 classifies account inference as rate_limited, not connection/auth error.
  staleMode = false;
  sendStatus = 429;
  const rateLimitedSmoke = await admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', providerAccount: 'octocat',
      model: 'gpt-page-0001', wire: 'responses', confirm: true,
    }),
  });
  assert.equal(rateLimitedSmoke.status, 429);
  const limitedState = await (await admin('/admin/api/state')).json();
  const octocat = limitedState.providers.find(p => p.id === 'github').accounts[0];
  assert.equal(octocat.auth.state, 'ready');
  assert.equal(octocat.inference.category, 'rate_limited');
  assert.equal(octocat.overallState, 'rate_limited');

  // R4: Usage API exposes historyWindow metadata.
  const usageRes = await (await admin('/admin/api/usage?range=24h')).json();
  assert.equal(typeof usageRes.historyWindow.limit, 'number');
  assert.equal(usageRes.historyWindow.truncated, false);
});

test('admin F2/F3: exact requestId diagnostic lookup, sanitized config preview, hash conflict guard, and write/restart separation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-admin-m3-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  await mkdir(home, { recursive: true });
  const audit = await createAudit(directory);
  let nextSendStatus = 429;

  const gateway = await startGateway({
    key,
    directory,
    home,
    platform: 'darwin',
    port: 0,
    audit,
    providers: {
      isSupported: p => p === 'github',
      githubAccount: async a => a || 'octocat',
      githubAccountList: async () => ({
        host: 'github.com',
        activeAccount: 'octocat',
        defaultAccount: 'octocat',
        accounts: [
          { login: 'octocat', active: true, state: 'success', isDefault: true },
          { login: 'secondary_acc', active: false, state: 'success', isDefault: false },
        ],
      }),
      models: async () => [
        { id: 'gpt-m3-test', display_name: 'GPT M3', supported_endpoints: ['/responses'], owned_by: 'github' },
        { id: 'claude-m3-test', display_name: 'Claude M3', supported_endpoints: ['/v1/messages'], owned_by: 'github' },
      ],
      send: async () => {
        if (nextSendStatus === 429) {
          return Response.json({ error: { message: 'too many' } }, { status: 429 });
        }
        return Response.json({
          output: [{ content: [{ type: 'output_text', text: 'OK' }] }],
        });
      },
    },
  });
  t.after(async () => {
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  });
  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0];
  assert(cookie);
  const admin = (path, options = {}) => fetch(`${gateway.url}${path}`, {
    ...options,
    headers: { Cookie: cookie, ...options.headers },
  });

  // F2: catalog precheck failure vs inference failure with exact requestId
  const precheckFail = await admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', providerAccount: 'secondary_acc',
      model: 'claude-m3-test', wire: 'responses', confirm: true,
    }),
  });
  assert.equal(precheckFail.status, 409);
  const precheckBody = await precheckFail.json();
  assert.equal(precheckBody.error.phase, 'catalog_precheck');

  nextSendStatus = 429;
  const failedSmoke = await admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', providerAccount: 'secondary_acc',
      model: 'gpt-m3-test', wire: 'responses', confirm: true,
    }),
  });
  assert.equal(failedSmoke.status, 429);
  const failedBody = await failedSmoke.json();
  assert.equal(failedBody.error.phase, 'inference');
  assert(failedBody.error.requestId);

  nextSendStatus = 200;
  const okSmoke = await admin('/admin/api/smoke', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'github', providerAccount: 'secondary_acc',
      model: 'gpt-m3-test', wire: 'responses', confirm: true,
    }),
  });
  assert.equal(okSmoke.status, 200);
  const okBody = await okSmoke.json();
  assert(okBody.requestId);
  assert.notEqual(okBody.requestId, failedBody.error.requestId);

  // Lookup by failed requestId returns ONLY the failed 429 record, never the newer success record.
  const exactFailed = await (await admin(`/admin/api/logs?requestId=${encodeURIComponent(failedBody.error.requestId)}`)).json();
  assert.equal(exactFailed.matched.id, failedBody.error.requestId);
  assert.equal(exactFailed.matched.status, 429);
  const missingLookup = await (await admin('/admin/api/logs?requestId=does-not-exist')).json();
  assert.equal(missingLookup.matched, null);
  assert.equal(missingLookup.notFoundReason, 'ROTATED_OR_MISSING');

  // F3: preview is read-only & sanitized; external edit triggers 409 conflict; restart: false skips restart.
  const previewRes = await admin('/admin/api/configure/preview', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', provider: 'github', githubAccount: 'secondary_acc', model: 'gpt-m3-test',
    }),
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.outcome, 'preview');
  assert(!JSON.stringify(preview).includes(key));
  assert(preview.targetFiles.some(f => f.diffPreview.includes('<REDACTED>')));

  // Verify preview wrote nothing.
  const codexConfigPath = join(home, '.codex', 'config.toml');
  await assert.rejects(readFile(codexConfigPath, 'utf8'), { code: 'ENOENT' });

  // Simulate external file creation between preview and apply -> must reject with 409.
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(codexConfigPath, 'model = "external-edit"\n', 'utf8');
  const conflictRes = await admin('/admin/api/configure', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', provider: 'github', githubAccount: 'secondary_acc', model: 'gpt-m3-test',
      confirm: true, restart: false, expectedHashes: preview.expectedHashes,
    }),
  });
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).error.code, 'CONFIG_FILE_CHANGED_SINCE_PREVIEW');

  // Re-preview after external edit, then apply with restart: false.
  const preview2 = await (await admin('/admin/api/configure/preview', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', provider: 'github', githubAccount: 'secondary_acc', model: 'gpt-m3-test',
    }),
  })).json();
  const applyRes = await admin('/admin/api/configure', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', provider: 'github', githubAccount: 'secondary_acc', model: 'gpt-m3-test',
      confirm: true, restart: false, expectedHashes: preview2.expectedHashes,
    }),
  });
  assert.equal(applyRes.status, 200);
  const applied = await applyRes.json();
  assert.equal(applied.backupCreated, true);
  assert.equal(applied.restarted, false);
  assert.equal(applied.lifecycle.outcome, 'saved');
  const written = await readFile(codexConfigPath, 'utf8');
  assert(written.includes('/github/accounts/secondary_acc/v1'));

  // Separate restart endpoint requires confirmation.
  const unconfirmedRestart = await admin('/admin/api/clients/restart', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'codex' }),
  });
  assert.equal(unconfirmedRestart.status, 409);
});

test('admin account update-authorization and remove-account endpoints enforce confirmation and pass target account', async t => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-admin-accounts-ops-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  const audit = await createAudit(directory);
  const loginCalls = [];
  const removeCalls = [];
  let remaining = [
    { login: 'alice', active: true, state: 'success', isDefault: true },
    { login: 'bob', active: false, state: 'success', isDefault: false },
  ];

  const gateway = await startGateway({
    key,
    directory,
    home,
    platform: 'darwin',
    port: 0,
    audit,
    providers: {
      isSupported: p => p === 'github',
      githubAccount: async a => a || remaining[0]?.login,
      githubAccountList: async () => ({
        host: 'github.com',
        activeAccount: remaining[0]?.login || null,
        defaultAccount: remaining[0]?.login || null,
        accounts: remaining,
      }),
      startProviderLogin: async (provider, _signal, options = {}) => {
        loginCalls.push({ provider, options });
        return {
          id: 'flow-1',
          providerId: provider,
          mode: options.account ? 'update' : 'add',
          targetAccount: options.account || null,
          status: 'waiting',
          code: 'ABCD-1234',
          verificationUrl: 'https://github.com/login/device',
        };
      },
      removeProviderAccount: async (provider, account) => {
        removeCalls.push({ provider, account });
        remaining = remaining.filter(a => a.login !== account);
        return account;
      },
      models: async () => [],
      send: async () => Response.json({ output: [] }),
    },
  });
  t.after(async () => {
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  });

  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0];
  const admin = (path, options = {}) => fetch(`${gateway.url}${path}`, {
    ...options,
    headers: { Cookie: cookie, ...options.headers },
  });

  // Update authorization forwards target account.
  const updateRes = await admin('/admin/api/providers/accounts/login', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'github', account: 'bob', confirm: true }),
  });
  assert.equal(updateRes.status, 202);
  const updateBody = await updateRes.json();
  assert.equal(updateBody.mode, 'update');
  assert.equal(updateBody.targetAccount, 'bob');
  assert.equal(loginCalls[0].options.account, 'bob');

  // Remove account requires confirm: true.
  const unconfirmed = await admin('/admin/api/providers/accounts/remove', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'github', account: 'bob' }),
  });
  assert.equal(unconfirmed.status, 409);
  assert.equal((await unconfirmed.json()).error.code, 'PROVIDER_ACCOUNT_REMOVE_CONFIRMATION_REQUIRED');

  // Confirmed removal invokes removeProviderAccount and updates state.
  const removed = await admin('/admin/api/providers/accounts/remove', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'github', account: 'bob', confirm: true }),
  });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).account, 'bob');
  assert.equal(removeCalls.length, 1);
  const state = await (await admin('/admin/api/state')).json();
  assert.deepEqual(state.providers.find(p => p.id === 'github').accounts.map(a => a.login), ['alice']);
});

test('Claude Code onboarding writes settings.json with dedicated key, supports backup restore, and exposes update & upgrade endpoints', async t => {
  let installedVersion = '2.1.266';
  let launched = 0;
  const f = await fixture(t, {
    detect: async entry => entry.id === 'claude-code'
      ? { status: 'installed', path: '~/.local/bin/claude', version: installedVersion }
      : { status: 'missing' },
    resolveLatest: async entry => entry.id === 'claude-code'
      ? {
        client: 'claude-code',
        platform: 'darwin-arm64',
        version: '2.1.358',
        url: 'https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/2.1.358/darwin-arm64/claude',
        sha256: 'a'.repeat(64),
        target: '~/.local/bin/claude',
        revision: 'rev-cc-358',
      }
      : null,
    install: async ({ plan, upgrade }) => {
      assert.equal(upgrade, true);
      installedVersion = plan.version;
    },
    openClaudeSession: async () => { launched++; },
  });
  await mkdir(join(f.home, '.claude'), { recursive: true });
  await writeFile(join(f.home, '.claude', 'settings.json'), JSON.stringify({
    permissions: { allow: ['Read'] },
    env: { CUSTOM_FLAG: 'keep', ANTHROPIC_API_KEY: 'sk-old' },
  }));

  const previewResp = await f.admin('/admin/api/clients/connect/preview', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude-code', provider: 'unified' }),
  });
  assert.equal(previewResp.status, 200);
  const preview = await previewResp.json();
  assert.equal(preview.client, 'claude-code');
  assert.equal(preview.conflict, true);
  assert.equal(preview.action, 'session');

  const connectResp = await f.admin('/admin/api/clients/connect', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude-code', planId: preview.planId, replace: true, confirm: true }),
  });
  assert.equal(connectResp.status, 200);
  assert.equal((await connectResp.json()).outcome, 'terminal');
  assert.equal(launched, 1);

  const written = JSON.parse(await readFile(join(f.home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(written.permissions, { allow: ['Read'] });
  assert.equal(written.env.CUSTOM_FLAG, 'keep');
  assert.equal(written.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(written.env.ANTHROPIC_BASE_URL, f.gateway.url);
  assert.equal(written.env.ANTHROPIC_AUTH_TOKEN, clientKey(key, 'claude-code'));

  const state = await (await f.admin('/admin/api/state')).json();
  const cc = state.clients.find(item => item.id === 'claude-code');
  assert.equal(cc.status, 'configured');
  assert.equal(cc.attributed, true);
  assert(!JSON.stringify(state).includes(clientKey(key, 'claude-code')));

  const ccKey = clientKey(key, 'claude-code');
  const ccModelsResp = await fetch(`${f.gateway.url}/v1/models`, {
    headers: { 'x-api-key': ccKey },
  });
  assert.equal(ccModelsResp.status, 200);
  const ccModels = await ccModelsResp.json();
  assert(ccModels.data.length > 0);
  assert(ccModels.data.every(item => item.id.includes('claude')));
  const ccLookupResp = await fetch(`${f.gateway.url}/v1/models/${encodeURIComponent(ccModels.data[0].id)}`, {
    headers: { 'x-api-key': ccKey },
  });
  assert.equal(ccLookupResp.status, 200);
  assert.equal((await ccLookupResp.json()).id, ccModels.data[0].id);

  const updatesResp = await f.admin('/admin/api/clients/updates/check', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(updatesResp.status, 200);
  const updates = await updatesResp.json();
  assert.equal(updates.results['claude-code'].updateAvailable, true);
  assert.equal(updates.results['claude-code'].latestVersion, '2.1.358');

  const upPreview = await (await f.admin('/admin/api/clients/upgrade/preview', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude-code' }),
  })).json();
  assert.equal(upPreview.currentVersion, '2.1.266');
  assert.equal(upPreview.version, '2.1.358');

  const upResp = await f.admin('/admin/api/clients/upgrade', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'claude-code', revision: upPreview.revision, confirm: true }),
  });
  assert.equal(upResp.status, 202);
  const upJob = await upResp.json();
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const cur = await (await f.admin(`/admin/api/clients/jobs/${upJob.id}`)).json();
    if (cur.phase === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(installedVersion, '2.1.358');
});

test('upgrading a running VS Code desktop client quits gracefully and relaunches via openDesktop', async t => {
  let version = '1.151.0';
  let running = true;
  let quitCalls = 0;
  let opened = 0;
  const f = await fixture(t, {
    detect: async entry => entry.id === 'vscode'
      ? { status: 'installed', path: '/Applications/Visual Studio Code.app', version, running, pid: running ? 900 : null, startedAt: running ? 1000 : null }
      : { status: 'missing' },
    resolveLatest: async entry => entry.id === 'vscode'
      ? {
        client: 'vscode', platform: 'darwin-arm64', version: '1.152.0',
        url: 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/abc/VSCode-darwin-arm64.zip',
        sha256: 'b'.repeat(64), target: '/Applications/Visual Studio Code.app', revision: 'rev-vs-152',
      }
      : null,
    quit: async () => { quitCalls++; running = false; },
    install: async ({ plan, upgrade, beforeInstall }) => {
      assert.equal(upgrade, true);
      await beforeInstall?.();
      assert.equal(running, false);
      version = plan.version;
    },
    open: async entry => {
      assert.equal(entry.id, 'vscode');
      opened++;
      running = true;
    },
  });
  const preview = await (await f.admin('/admin/api/clients/upgrade/preview', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'vscode' }),
  })).json();
  assert.equal(preview.requiresQuit, true);
  const upResp = await f.admin('/admin/api/clients/upgrade', {
    method: 'POST',
    headers: { Origin: f.gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'vscode', revision: preview.revision, restart: true, confirm: true }),
  });
  assert.equal(upResp.status, 202);
  const job = await upResp.json();
  let done;
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    done = await (await f.admin(`/admin/api/clients/jobs/${job.id}`)).json();
    if (done.phase === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(done.phase, 'completed');
  assert.equal(done.outcome, 'restarted');
  assert.equal(quitCalls, 1);
  assert.equal(opened, 1);
  assert.equal(version, '1.152.0');
});

