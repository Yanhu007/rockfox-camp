import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCampServer } from '../packages/server/runtime.mjs';
import { configureCodex } from '../clients.mjs';
import { readGatewayKey } from '../state.mjs';
import { clientKey } from '../clientIdentity.mjs';
import { callCamp, CONTROL_FILE } from '../packages/control-client/index.mjs';
import { runPowerShell } from '../windows.mjs';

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
  assert.equal(catalog.entries.length, 6);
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
