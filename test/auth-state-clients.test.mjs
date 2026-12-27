import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { initialize, readAccount, writePrivate, createAudit, stateDirectory } from '../state.mjs';
import { runPowerShell } from '../windows.mjs';
import {
  assertM365Supported, brokerRequest, githubEnvironment, githubToken, isM365Supported,
  loginMicrosoft, M365_CLIENT_ID, microsoftTokenProvider,
} from '../auth.mjs';
import {
  backup,
  configureCodex,
  configureClaude,
  configureClaudePath,
  claudeInferenceModels,
  exportClaude,
  fetchCompleteCatalog,
  syncClientModelCatalogs,
} from '../clients.mjs';
import { createProviders, limitedJson } from '../providers.mjs';
import { createGithubAccountManager, parseGithubAccounts } from '../githubAccounts.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'rockfox-camp-state-'));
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
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(path, 'proxy.key'))).mode & 0o777, 0o600);
    assert.equal((await stat(path)).mode & 0o777, 0o700);
  }
  await writeFile(join(path, 'proxy.key'), 'invalid');
  await assert.rejects(initialize(path), { code: 'INVALID_LOCAL_KEY' });
  await assert.rejects(readAccount(path), { code: 'M365_LOGIN_REQUIRED' });
  await writePrivate(join(path, 'm365-account.json'), '{}');
  await assert.rejects(readAccount(path), { code: 'INVALID_M365_ACCOUNT' });
});

test('Windows PowerShell worker reuses a private process and clears request variables after failure',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await directory(t);
    const stage = join(root, 'stage');
    const vars = { CAMP_TEST_STAGE: stage, CAMP_TEST_TEXT: 'fixture \u4e2d\u6587' };
    const workers = channel('child_process');
    const events = new Set();
    const observe = ({ process: child }) => child.once('spawn', () => {
      if (!child.spawnfile.toLowerCase().endsWith('powershell.exe')) return;
      events.add('spawned');
      child.stdout.once('data', chunk => {
        events.add('output');
        if (String(chunk).startsWith('\uFEFF')) events.add('bom');
        if (String(chunk).includes('__ROCKFOX_READY__')) events.add('ready');
        if (String(chunk).includes('__ROCKFOX_RES_')) events.add('response');
      });
    });
    workers.subscribe(observe);
    try {
      const reply = await runPowerShell(`
        [IO.File]::WriteAllText($env:CAMP_TEST_STAGE, 'entered')
        $acl = Get-Acl -LiteralPath $env:CAMP_TEST_STAGE
        [IO.File]::WriteAllText($env:CAMP_TEST_STAGE, 'checked')
        $campLocalOnly = 'first'
        @{ pid = $PID; owner = [bool]$acl.Owner; text = $env:CAMP_TEST_TEXT; inputs = @($input).Count
          thread = [Threading.Thread]::CurrentThread.ManagedThreadId
          apartment = [string][Threading.Thread]::CurrentThread.ApartmentState } | ConvertTo-Json -Compress
      `, { vars });
      const first = JSON.parse(reply);
      assert.equal(first.owner, true);
      assert.equal(first.text, vars.CAMP_TEST_TEXT);
      assert.equal(first.inputs, 0);
      assert.equal(first.apartment, 'STA');
      await assert.rejects(runPowerShell(`throw 'fixture-failure'`, { vars }), /fixture-failure/);
      const reused = await runPowerShell(`
        if ($env:CAMP_TEST_TEXT -or $campLocalOnly) { throw 'retained' }
        "$PID/$([Threading.Thread]::CurrentThread.ManagedThreadId)"
      `);
      assert.equal(reused, `${first.pid}/${first.thread}`);
      const messages = ['short', 'a:b\r\n"quoted" \u8def\u5f84', 'x'.repeat(8192), 'last'];
      assert.deepEqual(await Promise.all(messages.map(text => runPowerShell(
        '[Console]::Out.WriteLine("unrelated output"); $env:CAMP_TEST_TEXT', { vars: { CAMP_TEST_TEXT: text } },
      ))), messages);
      await assert.rejects(runPowerShell('Start-Sleep -Seconds 5', { timeout: 200 }), /command timed out/);
      await assert.rejects(runPowerShell(`[IO.File]::WriteAllText($env:CAMP_TEST_STAGE, 'unexpected')`,
        { vars, timeout: 1 }), /worker startup timed out/);
      assert.equal(await runPowerShell(`Test-Path -LiteralPath $env:CAMP_TEST_STAGE`, { vars }), 'True');
      assert.equal(await readFile(stage, 'utf8'), 'checked');
    } catch (error) {
      const phase = await readFile(stage, 'utf8').catch(cause => {
        if (cause.code !== 'ENOENT') throw cause;
        return 'not-entered';
      });
      t.diagnostic(`Worker probe: ${[...events].join(', ')}; ACL stage: ${phase}`);
      throw error;
    } finally { workers.unsubscribe(observe); }
  });

test('Windows first writes are private and replacing a file preserves its existing ACL', { skip: process.platform !== 'win32' }, async t => {
  const root = await directory(t);
  const path = join(root, "profile with a ' quote.json");
  const vars = { ROCKFOX_TEST_FILE: path };
  const readAcl = '[IO.File]::GetAccessControl($env:ROCKFOX_TEST_FILE)';
  const sddl = () => runPowerShell(`(${readAcl}).GetSecurityDescriptorSddlForm('Access')`, { vars });
  await writePrivate(path, 'new');
  const permissions = JSON.parse(await runPowerShell(`
    $acl = ${readAcl}
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    @{ protected = $acl.AreAccessRulesProtected; unexpected = @(
      $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object { $_.IdentityReference.Value -notin @($sid, 'S-1-5-18') }
    ).Count } | ConvertTo-Json -Compress
  `, { vars }));
  assert.deepEqual(permissions, { protected: true, unexpected: 0 });
  await runPowerShell(`
    $acl = ${readAcl}
    $anonymous = [Security.Principal.SecurityIdentifier]::new('S-1-5-7')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($anonymous, 'Read', 'Deny'))
    [IO.File]::SetAccessControl($env:ROCKFOX_TEST_FILE, $acl)
  `, { vars });
  const before = await sddl();
  await writePrivate(path, Buffer.from('updated'));
  assert.equal(await sddl(), before);
  await assert.rejects(writePrivate(path, 'not a replacement', { exclusive: true }), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'updated');
  const saved = await backup(path);
  assert.equal(await readFile(saved, 'utf8'), 'updated');
  assert.equal(await runPowerShell(`(${readAcl}).AreAccessRulesProtected`, {
    vars: { ROCKFOX_TEST_FILE: saved },
  }), 'True');
});

test('injected GitHub credentials are removed without changing process environment', () => {
  for (const key of ['Path', 'PATH']) {
    const source = { [key]: 'fixture-bin', GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', Gh_Token: 'fixture',
      ZHIPU_API_KEY: 'fixture' };
    assert.deepEqual(githubEnvironment(source), { [key]: 'fixture-bin' });
    assert.equal(source.GH_TOKEN, 'fixture');
    assert.equal(source.GITHUB_TOKEN, 'fixture');
  }
  const inherited = githubEnvironment();
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
  assert.equal(inherited[pathKey], process.env[pathKey]);
  assert(!Object.keys(inherited).some(key => /^(GH_TOKEN|GITHUB_TOKEN)$/i.test(key)));
});

test('Windows credential lookup and Broker workers do not open consoles', { skip: process.platform !== 'win32' }, async t => {
  const launches = [];
  const intercepted = new Error('Intercepted before process creation');
  t.mock.method(ChildProcess.prototype, 'spawn', ({ file, windowsHide }) => {
    launches.push([file, windowsHide]);
    throw intercepted;
  });
  await assert.rejects(githubToken(undefined, 'fixture'), { code: 'GITHUB_LOGIN_REQUIRED' });
  await assert.rejects(brokerRequest('accounts'), intercepted);
  assert.deepEqual(launches, [['gh', true], [process.execPath, true]]);
});

test('GitHub account manager enumerates keyring accounts and persists only the default login', async t => {
  const path = await directory(t);
  const status = { stdout: JSON.stringify({
    hosts: { 'github.com': [
      { login: 'personal', active: true, state: 'success', tokenSource: 'keyring',
        scopes: 'repo, read:org', gitProtocol: 'https' },
      { login: 'work_account', active: false, state: 'success', tokenSource: 'keyring',
        scopes: 'repo, gist', gitProtocol: 'https' },
    ] },
  }) };
  const manager = createGithubAccountManager(path, {
    tokenProvider: async (_signal, account) => `token-for-${account}`,
    run: async () => status,
  });
  const initial = await manager.accounts();
  assert.equal(initial.activeAccount, 'personal');
  assert.equal(initial.defaultAccount, 'personal');
  assert.equal(initial.accounts.length, 2);
  assert.equal(await manager.token(undefined, 'work_account'), 'token-for-work_account');
  assert.equal(await manager.setDefault('work_account'), 'work_account');

  const restored = createGithubAccountManager(path, {
    tokenProvider: async (_signal, account) => account,
    run: async () => status,
  });
  assert.equal(await restored.resolve(), 'work_account');
  assert.equal(await restored.token(), 'work_account');
  const settings = await readFile(join(path, 'github-account.json'), 'utf8');
  assert.deepEqual(JSON.parse(settings), { defaultAccount: 'work_account' });
  assert(!settings.includes('token-for'));
});

test('GitHub account parsing rejects malformed login and account status documents', () => {
  assert.throws(() => parseGithubAccounts({ hosts: {} }), { code: 'GITHUB_LOGIN_REQUIRED' });
  assert.throws(() => parseGithubAccounts({
    hosts: { 'github.com': [{ login: 'bad/login', state: 'success' }] },
  }), { code: 'INVALID_GITHUB_ACCOUNT' });
});

test('GitHub device login exposes only the one-time code and refreshes keyring accounts', { timeout: 5000 }, async t => {
  const path = await directory(t);
  let loggedIn = false;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: value => child.written = String(value) };
  child.kill = () => {};
  let spawnOptions;
  const manager = createGithubAccountManager(path, {
    tokenProvider: async () => 'PRIVATE_TOKEN',
    run: async () => ({ stdout: JSON.stringify({
      hosts: { 'github.com': [
        { login: 'personal', active: true, state: 'success' },
        ...(loggedIn ? [{ login: 'second-account', active: false, state: 'success' }] : []),
      ] },
    }) }),
    spawn: (_command, _args, options) => {
      spawnOptions = options;
      return child;
    },
  });
  t.after(() => manager.close());
  const flow = await manager.startLogin();
  assert.equal(flow.status, 'starting');
  assert.equal(flow.verificationUrl, 'https://github.com/login/device');
  assert.equal(spawnOptions.windowsHide, true);
  assert.equal(spawnOptions.env.GH_BROWSER, 'true');
  assert.equal(spawnOptions.env.GH_PROMPT_DISABLED, '1');
  child.stderr.emit('data', '! One-time code (ABCD-EFGH) copied to clipboard\n');
  assert.equal(manager.loginStatus().code, 'ABCD-EFGH');
  child.stderr.emit(
    'data',
    'Open this URL to continue in your web browser: https://github.com/login/device\n',
  );
  assert.equal(manager.loginStatus().verificationUrl, 'https://github.com/login/device');
  loggedIn = true;
  child.emit('close', 0);
  while (!manager.loginStatus().completedAt) await delay(10, undefined, { signal: t.signal });
  const completed = manager.loginStatus();
  assert.equal(completed.status, 'complete');
  assert.deepEqual(completed.addedAccounts, ['second-account']);
  assert(!JSON.stringify(completed).includes('PRIVATE_TOKEN'));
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
  const multiAccount = JSON.parse(await readFile(join(path, 'm365-accounts.json'), 'utf8'));
  multiAccount.accounts[0].homeAccountId = 'replacement';
  await writePrivate(join(path, 'm365-accounts.json'), JSON.stringify(multiAccount));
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
  assert.equal(configureClaudePath('C:\\Users\\test', 'win32', { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' }),
    join('C:\\Users\\test\\AppData\\Local', 'Claude-3p', 'configLibrary'));
});

test('Camp state uses the platform-local product directory and only the new override', () => {
  const windowsHome = 'C:\\Users\\test';
  assert.equal(stateDirectory('win32', { APPDATA: 'D:\\Roaming', COPILOT_PROXY_HOME: 'D:\\Old' }, windowsHome),
    'C:\\Users\\test\\AppData\\Local\\Rockfox\\Camp\\State');
  assert.equal(stateDirectory('win32', { LOCALAPPDATA: 'D:\\Local' }, windowsHome),
    'D:\\Local\\Rockfox\\Camp\\State');
  assert.equal(stateDirectory('darwin', {}, '/Users/test'), '/Users/test/Library/Application Support/Rockfox/Camp/State');
  assert.equal(stateDirectory('darwin', { ROCKFOX_CAMP_HOME: '/private/isolated' }, '/Users/test'), '/private/isolated');
  assert.equal(stateDirectory('linux', {}, '/home/test'), '/home/test/.local/share/Rockfox/Camp/State');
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

test('provider requests resolve and isolate an explicit GitHub account', async () => {
  const calls = [];
  const accounts = {
    resolve: async requested => requested || 'default-account',
    token: async (_signal, account) => `token-for-${account}`,
    accounts: async () => ({ host: 'github.com', activeAccount: 'default-account', defaultAccount: 'default-account', accounts: [] }),
    setDefault: async account => account,
    close: () => {},
  };
  const providers = createProviders('/unused', {
    githubAccounts: accounts,
    fetch: async (url, init) => {
      calls.push([url, init]);
      return Response.json({ data: [] });
    },
  });
  const signal = new AbortController().signal;
  const metadata = {};
  await providers.models('github', signal, 'team-account', metadata);
  assert.equal(metadata.githubAccount, 'team-account');
  assert.equal(calls[0][1].headers.Authorization, 'Bearer token-for-team-account');
  await assert.rejects(providers.send('github', '/responses', {}, signal, {
    'x-rockfox-github-account': 'bad/login',
  }), { code: 'INVALID_GITHUB_ACCOUNT' });
  providers.close();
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
  const policyProviders = createProviders('/unused', {
    tokens: { github: async () => 'private-token' },
    fetch: async () => new Response(
      'unauthorized: not authorized to use this Copilot feature\\n',
      { status: 403 },
    ),
  });
  await assert.rejects(
    policyProviders.models('github', new AbortController().signal),
    { code: 'COPILOT_FEATURE_NOT_AUTHORIZED', status: 403 },
  );
  policyProviders.close();
});

test('Codex configuration preserves existing provider, tools, preferences and a private restorable backup', async t => {
  const home = await directory(t);
  const first = await configureCodex({ home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'github', model: 'gpt-test', githubAccount: 'work-account' });
  assert.equal(first.backup, undefined);
  assert((await readFile(first.path, 'utf8')).includes(
    'base_url = "http://127.0.0.1:1234/github/accounts/work-account/v1"',
  ));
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
  if (process.platform !== 'win32') assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  const refreshed = await configureCodex({
    home, key: 'new-key', url: 'http://127.0.0.1:4321',
    provider: 'm365', model: 'gpt-next',
  });
  const refreshedText = await readFile(refreshed.path, 'utf8');
  assert.equal(refreshedText.match(/\[model_providers\.copilot_local_m365\]/g).length, 1);
  assert(refreshedText.includes('base_url = "http://127.0.0.1:4321/m365/v1"'));
  assert(refreshedText.includes('model = "gpt-next"'));
  assert(refreshedText.includes('[model_providers.floway]'));
  assert(refreshedText.includes('command = "existing-tool"'));
});

test('Claude export uses the local gateway endpoint and provider', async t => {
  const home = await directory(t);
  const result = await exportClaude({ directory: home, key: 'local-key', url: 'http://127.0.0.1:1234', provider: 'm365' });
  const config = JSON.parse(await readFile(result.path, 'utf8'));
  assert.equal(config.inferenceGatewayBaseUrl, 'http://127.0.0.1:1234/m365/claude');
  assert.equal(config.inferenceProvider, 'gateway');
  assert.equal(config.modelDiscoveryEnabled, true);
  assert(!('inferenceModels' in config));
});

test('Claude sign-in starts with Flash when available on the first Agnes account, without switching accounts', () => {
  const theta = 'agnes-2.5-pro-theta';
  const flash = 'agnes-3.0-flash';
  const model = (id, account) => ({ id: account ? `agnes/${account}/${id}` : id, owned_by: 'agnes',
    providerAccount: account, supported_endpoints: ['/v1/messages'] });
  assert.deepEqual(claudeInferenceModels([model(theta), model(flash)]), [flash, theta]);
  const a = model(theta, 'a');
  const b = model(flash, 'b');
  const preferred = model(flash, 'a');
  assert.deepEqual(claudeInferenceModels([a, b, preferred]), [preferred.id, a.id, b.id]);
  assert.deepEqual(claudeInferenceModels([a, b, { ...preferred, model_picker_enabled: false }]), [a.id, b.id]);
  const other = { id: 'claude-sonnet', supported_endpoints: ['/v1/messages'] };
  assert.deepEqual(claudeInferenceModels([other, a, preferred]), [other.id, a.id, preferred.id]);
});

test('Claude explicit lists retain all eligible IDs and never truncate a mixed catalog or overwrite it on error', async t => {
  const home = await directory(t);
  const target = { directory: home, key: 'fixture', url: 'http://127.0.0.1:1234', provider: 'unified' };
  const message = id => ({ id, supported_endpoints: ['/v1/messages'] });
  const ids = ['github-personal/team/claude-sonnet', 'agnes/first/agnes-3.0-flash', 'agnes/second/agnes-3.0-flash'];
  const { path } = await exportClaude({ ...target, catalog: [
    ...ids.map(message), { ...message('agnes/agnes-3.0-flash'), isDefaultAlias: true },
    { id: 'not-messages', supported_endpoints: ['/responses'] },
  ] });
  const before = await readFile(path, 'utf8');
  const config = JSON.parse(before);
  assert.equal(config.inferenceGatewayBaseUrl, target.url);
  assert.equal(config.modelDiscoveryEnabled, false);
  assert.deepEqual(config.inferenceModels, ids);
  await assert.rejects(exportClaude({ ...target, catalog: Array.from({ length: 201 }, (_, i) => message(`agnes/a/model-${i}`)) }),
    { code: 'CLAUDE_TOO_MANY_MODELS' });
  assert.equal(await readFile(path, 'utf8'), before);
});

test('account-scoped client exports keep distinct proxy endpoints and provider names', async t => {
  const home = await directory(t);
  const codex = await configureCodex({
    home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'github', model: 'gpt-test', githubAccount: 'team-account',
  });
  const codexConfig = await readFile(codex.path, 'utf8');
  assert(codexConfig.includes('[model_providers.copilot_local_github_team_account]'));
  assert(codexConfig.includes('/github/accounts/team-account/v1'));
  const second = await configureCodex({
    home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'github', model: 'gpt-test', githubAccount: 'personal-account',
  });
  const combined = await readFile(second.path, 'utf8');
  assert(combined.includes('[model_providers.copilot_local_github_team_account]'));
  assert(combined.includes('[model_providers.copilot_local_github_personal_account]'));

  const claude = await exportClaude({
    directory: home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'github', githubAccount: 'team-account',
  });
  assert(claude.path.endsWith('claude-github-team_account-gateway.json'));
  assert.equal(
    JSON.parse(await readFile(claude.path, 'utf8')).inferenceGatewayBaseUrl,
    'http://127.0.0.1:1234/github/accounts/team-account/claude',
  );

  const enterprise = await configureCodex({
    home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'microsoft-ghe', providerAccount: 'same-login', model: 'gpt-test',
  });
  const enterpriseConfig = await readFile(enterprise.path, 'utf8');
  assert(enterpriseConfig.includes('[model_providers.copilot_local_microsoft_ghe_same_login]'));
  assert(enterpriseConfig.includes(
    'base_url = "http://127.0.0.1:1234/providers/microsoft-ghe/accounts/same-login/v1"',
  ));
  const m365 = await exportClaude({
    directory: home, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'm365', providerAccount: 'm365-binding',
  });
  assert.equal(
    JSON.parse(await readFile(m365.path, 'utf8')).inferenceGatewayBaseUrl,
    'http://127.0.0.1:1234/providers/m365/accounts/m365-binding/claude',
  );

  const unifiedDirectory = await directory(t);
  const unified = await configureCodex({
    home: unifiedDirectory, key: 'local-key', url: 'http://127.0.0.1:1234',
    provider: 'unified', model: 'github-personal/team-account/gpt-test',
    catalog: [
      {
        id: 'github-personal/team-account/gpt-test',
        catalogModelId: 'gpt-test',
        display_name: 'GPT Test',
        groupLabel: 'GitHub Personal · team-account',
        isDefaultAlias: false,
        supported_endpoints: ['/responses'],
        capabilities: {
          limits: { max_context_window_tokens: 200000 },
          supports: { parallel_tool_calls: true, reasoning_effort: ['low', 'high'], vision: true },
        },
      },
      {
        id: 'github-personal/gpt-test',
        catalogModelId: 'gpt-test',
        display_name: 'GPT Test',
        isDefaultAlias: true,
        supported_endpoints: ['/responses'],
      },
    ],
  });
  const unifiedConfig = await readFile(unified.path, 'utf8');
  assert(unifiedConfig.includes('[model_providers.copilot_local_unified]'));
  assert(unifiedConfig.includes('base_url = "http://127.0.0.1:1234/v1"'));
  assert(unifiedConfig.includes('model = "github-personal/team-account/gpt-test"'));
  assert(unified.catalogPath?.endsWith('rockfox-copilot_local_unified-models.json'));
  assert(unifiedConfig.includes(`model_catalog_json = ${JSON.stringify(unified.catalogPath)}`));
  const catalogJson = JSON.parse(await readFile(unified.catalogPath, 'utf8'));
  assert.equal(catalogJson.models.length, 1);
  assert.equal(catalogJson.models[0].slug, 'github-personal/team-account/gpt-test');
  assert.equal(catalogJson.models[0].display_name, 'GPT Test (GitHub Personal · team-account)');
  assert.equal(catalogJson.models[0].context_window, 200000);
  assert.deepEqual(catalogJson.models[0].input_modalities, ['text', 'image']);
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
  const options = { home, env: {}, directory: home, key: 'local-key', url: 'http://127.0.0.1:1234', provider: 'm365' };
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

test('syncClientModelCatalogs updates only affected Codex/VS Code configs and preserves secrets', async t => {
  const home = await directory(t);
  const url = 'http://127.0.0.1:18190';
  const codex = await configureCodex({
    home, key: 'local-key', url,
    provider: 'github-personal', providerAccount: 'octocat', model: 'gpt-v1',
    catalog: [{ id: 'gpt-v1', display_name: 'GPT V1', supported_endpoints: ['/responses'] }],
  });
  await configureClaude({ home, platform: 'darwin', env: {}, directory: home, key: 'local-key', url,
    provider: 'github-personal', providerAccount: 'octocat' });
  const vscodeDir = join(home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(vscodeDir, { recursive: true });
  const vscodePath = join(vscodeDir, 'chatLanguageModels.json');
  await writePrivate(vscodePath, JSON.stringify([
    {
      name: 'Rockfox Personal',
      vendor: 'customendpoint',
      apiType: 'responses',
      apiKey: '${input:chat.lm.secret.preserved}',
      models: [{
        id: 'gpt-v1',
        name: 'GPT V1',
        url: `${url}/providers/github-personal/accounts/octocat/v1/responses`,
        toolCalling: true,
        vision: false,
        contextWindow: 128000,
        maxOutputTokens: 8192,
      }],
    },
    {
      name: 'Other Provider',
      vendor: 'customendpoint',
      models: [{ id: 'external', name: 'External', url: 'https://other.example/v1/responses' }],
    },
  ], null, 2));

  // Unrelated provider change must not touch Codex or VS Code.
  let fetchCalled = false;
  const skipped = await syncClientModelCatalogs({
    url, home, platform: 'darwin', env: {},
    changedKeys: new Set(['msft-ghe:enterprise_user']),
    getCatalog: async () => { fetchCalled = true; return []; },
  });
  assert.equal(fetchCalled, false);
  assert.deepEqual(skipped.updatedClients, []);
  assert.equal(skipped.results.find(item => item.client === 'claude').dynamic, true);

  // Matching provider/account change updates both Codex catalog and VS Code group while preserving secrets.
  const synced = await syncClientModelCatalogs({
    url, home, platform: 'darwin', env: {},
    changedKeys: new Set(['github-personal:octocat']),
    getCatalog: async () => [
      { id: 'gpt-v1', display_name: 'GPT V1', supported_endpoints: ['/responses'] },
      { id: 'gpt-v2', display_name: 'GPT V2', supported_endpoints: ['/responses'] },
    ],
  });
  assert.deepEqual(synced.updatedClients.sort(), ['codex', 'vscode']);
  assert.equal(synced.restartRequired, true);
  const codexModels = JSON.parse(await readFile(codex.catalogPath, 'utf8')).models;
  assert.deepEqual(codexModels.map(item => item.slug), ['gpt-v1', 'gpt-v2']);
  const vscodeGroups = JSON.parse(await readFile(vscodePath, 'utf8'));
  assert.equal(vscodeGroups[0].apiKey, '${input:chat.lm.secret.preserved}');
  assert.deepEqual(vscodeGroups[0].models.map(item => item.id), ['gpt-v1', 'gpt-v2']);
  assert.equal(vscodeGroups[1].name, 'Other Provider');
});

test('syncClientModelCatalogs skips incomplete/stale catalogs and preserves multi-group VS Code files atomically', async t => {
  const home = await directory(t);
  const url = 'http://127.0.0.1:18190';
  const codex = await configureCodex({
    home, key: 'local-key', url,
    provider: 'github-personal', providerAccount: 'octocat', model: 'gpt-good',
    catalog: [{ id: 'gpt-good', display_name: 'GPT Good', supported_endpoints: ['/responses'] }],
  });
  const beforeCodex = await readFile(codex.catalogPath, 'utf8');
  const vscodeDir = join(home, 'Library', 'Application Support', 'Code', 'User');
  await mkdir(vscodeDir, { recursive: true });
  const vscodePath = join(vscodeDir, 'chatLanguageModels.json');
  const initialVscode = JSON.stringify([
    {
      name: 'Rockfox Personal',
      vendor: 'customendpoint',
      apiType: 'responses',
      apiKey: '${input:chat.lm.secret.one}',
      models: [{
        id: 'gpt-good',
        name: 'GPT Good',
        url: `${url}/providers/github-personal/accounts/octocat/v1/responses`,
      }],
    },
    {
      name: 'Rockfox Work',
      vendor: 'customendpoint',
      apiType: 'responses',
      apiKey: '${input:chat.lm.secret.two}',
      models: [{
        id: 'gpt-work',
        name: 'GPT Work',
        url: `${url}/providers/msft-ghe/accounts/enterprise_user/v1/responses`,
      }],
    },
  ], null, 2);
  await writePrivate(vscodePath, initialVscode);

  // One target healthy, one target stale -> neither Codex nor VS Code may be partially overwritten.
  const partialSync = await syncClientModelCatalogs({
    url, home, platform: 'darwin', env: {},
    changedKeys: null,
    getCatalog: async (provider, account) => {
      if (provider === 'github-personal' && account === 'octocat') {
        return {
          ok: true,
          complete: false,
          partial: true,
          stale: true,
          reason: 'stale_catalog',
          models: [{ id: 'gpt-partial', supported_endpoints: ['/responses'] }],
        };
      }
      return {
        ok: true,
        complete: true,
        partial: false,
        stale: false,
        models: [{ id: 'gpt-work-v2', supported_endpoints: ['/responses'] }],
      };
    },
  });
  assert.deepEqual(partialSync.updatedClients, []);
  assert.equal(partialSync.restartRequired, false);
  assert.equal(partialSync.results.find(item => item.client === 'codex').skipped, true);
  assert.equal(partialSync.results.find(item => item.client === 'vscode').skipped, true);
  assert.equal(await readFile(codex.catalogPath, 'utf8'), beforeCodex);
  assert.equal(await readFile(vscodePath, 'utf8'), initialVscode);
});

test('Codex sync decodes the generated catalog path and refuses paths outside its config directory', async t => {
  const root = await directory(t);
  const home = join(root, 'space # in path');
  const url = 'http://127.0.0.1:18190';
  const originalModel = { id: 'gpt-v1', supported_endpoints: ['/responses'] };
  const { path, catalogPath } = await configureCodex({
    home, key: 'fixture', url, provider: 'm365', model: originalModel.id, catalog: [originalModel],
  });
  const original = await readFile(path, 'utf8');
  const sync = getCatalog => syncClientModelCatalogs({ home, env: {}, url, getCatalog });
  await writeFile(path, original.replace(/^model_catalog_json = (.+)$/m, 'model_catalog_json = $1 # managed'));
  const synced = await sync(async () => [{ ...originalModel, id: 'gpt-v2' }]);
  assert.deepEqual(synced.updatedClients, ['codex']);
  assert.equal(JSON.parse(await readFile(catalogPath, 'utf8')).models[0].slug, 'gpt-v2');

  for (const [literal, reason] of [
    [JSON.stringify(join(root, 'rockfox-copilot_local_m365-models.json')), 'custom_catalog_path'],
    [JSON.stringify(join(home, '.codex', 'rockfox-copilot_local_unified-models.json')), 'custom_catalog_path'],
    ['"bad\\q.json"', 'invalid_catalog_path'],
  ]) {
    await writeFile(path, original.replace(/^model_catalog_json = .+$/m, `model_catalog_json = ${literal}`));
    let called = false;
    const result = await sync(async () => { called = true; return []; });
    assert.equal(called, false);
    assert.equal(result.results.find(item => item.client === 'codex').reason, reason);
  }
});

test('missing page versions and non-progressing cursors never reach sync', async () => {
  for (const fault of ['first', 'last', 'cursor']) {
    let first = true;
    const result = await fetchCompleteCatalog({
      url: 'http://127.0.0.1', key: 'fixture', provider: 'unified',
      fetchImpl: async () => {
        const id = first ? 'first' : 'last';
        const page = { data: [{ id }], last_id: fault === 'cursor' ? 'wrong' : id,
          has_more: first, partial: false, stale: false, snapshot_version: fault === id ? undefined : 'v1' };
        first = false;
        return Response.json(page);
      },
    });
    assert.equal(result.complete, false, fault);
  }
});

test('fetchCompleteCatalog reads all pages, checks snapshot_version, and rejects partial or broken pagination', async () => {
  const all = Array.from({ length: 1001 }, (_, idx) => ({
    id: `model-${String(idx + 1).padStart(4, '0')}`,
    supported_endpoints: ['/responses'],
  }));
  const seenUrls = [];
  const complete = await fetchCompleteCatalog({
    url: 'http://127.0.0.1:18190',
    key: 'local-key',
    provider: 'github-personal',
    account: 'octocat',
    fetchImpl: async requestUrl => {
      seenUrls.push(String(requestUrl));
      const parsed = new URL(requestUrl);
      const after = parsed.searchParams.get('after_id');
      if (!after) {
        return Response.json({
          object: 'list',
          data: all.slice(0, 1000),
          has_more: true,
          last_id: all[999].id,
          snapshot_version: 'snap-v1',
          partial: false,
          stale: false,
        });
      }
      assert.equal(after, all[999].id);
      return Response.json({
        object: 'list',
        data: all.slice(1000),
        has_more: false,
        last_id: all[1000].id,
        snapshot_version: 'snap-v1',
        partial: false,
        stale: false,
      });
    },
  });
  assert.equal(complete.ok, true);
  assert.equal(complete.complete, true);
  assert.equal(complete.pages, 2);
  assert.equal(complete.models.length, 1001);
  assert.equal(seenUrls.length, 2);

  // Snapshot version change between pages must abort instead of merging inconsistent pages.
  let call = 0;
  const drifted = await fetchCompleteCatalog({
    url: 'http://127.0.0.1:18190',
    key: 'local-key',
    provider: 'unified',
    fetchImpl: async () => {
      call++;
      return Response.json({
        object: 'list',
        data: [{ id: `m-${call}` }],
        has_more: call === 1,
        last_id: `m-${call}`,
        snapshot_version: call === 1 ? 'snap-v1' : 'snap-v2',
        partial: false,
        stale: false,
      });
    },
  });
  assert.equal(drifted.complete, false);
  assert.equal(drifted.reason, 'snapshot_changed');

  // HTTP 500 on page 2 fails safely.
  let page = 0;
  const failedPage2 = await fetchCompleteCatalog({
    url: 'http://127.0.0.1:18190',
    key: 'local-key',
    provider: 'unified',
    fetchImpl: async () => {
      page++;
      if (page === 1) {
        return Response.json({
          object: 'list',
          data: [{ id: 'm-1' }],
          has_more: true,
          last_id: 'm-1',
          snapshot_version: 'snap-v1',
          partial: false,
          stale: false,
        });
      }
      return Response.json({ error: { code: 'UPSTREAM_HTTP_500' } }, { status: 500 });
    },
  });
  assert.equal(failedPage2.complete, false);
  assert.equal(failedPage2.reason, 'catalog_http_error');
});
