import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertClientCatalog, cliInstallation, upgradeBaseline } from './cli-install.mjs';
import { desktopEnvironment } from './desktop-environment.mjs';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import { verifyCliArchive, verifyNativeModules } from '../scripts/release.mjs';
import { writeInventory } from '../scripts/inventory.mjs';
import source from '../package.json' with { type: 'json' };

const name = 'rockfox-camp-cli';
const archive = resolve(process.argv[2] ?? `dist/${name}-${source.version}.tgz`);
if (process.argv.length > 4) throw new Error('Expected [ARCHIVE [UPGRADE_ARCHIVE]]');
const upgrade = process.argv[3] && resolve(process.argv[3]);
await access(archive);
let receipt;
let target;
if (upgrade) {
  target = await verifyCliArchive(upgrade);
  receipt = await upgradeBaseline(archive, target);
} else if (!process.argv[2]) receipt = await verifyCliArchive(archive);
const initialVersion = receipt?.version ?? source.version;
const prefix = await mkdtemp(join(tmpdir(), 'camp-cli-install-'));
const directory = join(prefix, 'state');
const home = join(prefix, 'home');
const { root, run, install, uninstall, command } = cliInstallation(prefix, directory, home);

let instance;
try {
  install(archive);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, initialVersion);
  if (!upgrade) assert.equal(pkg.private, true);
  assert(!pkg.devDependencies && !pkg.scripts);
  assert.deepEqual(pkg.bin, { 'rockfox-camp': 'cli.mjs' });
  const payload = await verifyPayload(root, initialVersion, receipt?.revision ?? process.env.GITHUB_SHA);
  if (receipt) assert.equal(payload.payloadSha256, receipt.payloadSha256);
  for (const bin of Object.keys(source.bin)) assert.equal(await run(bin, '--version'), initialVersion);
  assert.equal(JSON.parse(await run('rockfox-camp', 'status', '--json')).data.status, 'stopped');
  if (process.platform === 'win32' && !upgrade) {
    const binary = join(root, 'node_modules', '@azure', 'msal-node-runtime', 'dist', 'windows',
      process.arch === 'ia32' ? 'x86' : process.arch, 'msal-node-runtime.node');
    await rename(binary, `${binary}.fixture`);
    try { assert.equal((await command('doctor')).dependencies.m365Broker, false); }
    finally { await rename(`${binary}.fixture`, binary); }
    assert.equal((await command('doctor')).dependencies.m365Broker, true);
  }
  await assert.rejects(access(directory), { code: 'ENOENT' });
  const { startCampServer } = await import(pathToFileURL(join(root, 'packages', 'server', 'runtime.mjs')).href);
  instance = await startCampServer({ home, directory, env: {}, port: 0,
    providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {} }, notify: async () => {} });
  const info = JSON.parse(await run('rockfox-camp', 'status', '--json')).data;
  for (const field of ['revision', 'protocol', 'stateFormat', 'payloadSha256']) assert.equal(info[field], payload[field]);
  const url = await run('rockfox-camp', 'portal', '--page', 'clients', '--print-url');
  assert.equal(url, `${instance.url}/admin#clients`);
  assert.match(await (await fetch(url)).text(), /Rockfox Camp/);
  const clients = JSON.parse(await run('rockfox-camp', 'clients', 'catalog', '--all', '--json')).data.entries;
  assertClientCatalog(clients, { allowBeforeClaudeCode: Boolean(upgrade) });
  const port = Number(new URL(instance.url).port);
  const key = await readFile(join(directory, 'proxy.key'), 'utf8');
  const { writeProviderAccountState, writeGithubDefaultAccount, addM365Account, writePrivate } =
    await import(pathToFileURL(join(root, 'state.mjs')));
  const { updateUsageHistorySettings, syncAndReadUsageHistory } = await import(pathToFileURL(join(root, 'usageHistory.mjs')));
  const { antigravityControl } = await import(pathToFileURL(join(root, 'antigravity.mjs')));
  const { configureCodex, vscodeModelsPath } = await import(pathToFileURL(join(root, 'clients.mjs')));
  const { clientKey } = await import(pathToFileURL(join(root, 'clientIdentity.mjs')));
  await writeGithubDefaultAccount(directory, 'fixture');
  await writeProviderAccountState(directory, {
    version: 1, defaults: { 'github-personal': 'fixture' }, assignments: { 'github.com': { fixture: 'github-personal' } },
  });
  await addM365Account(directory, { homeAccountId: 'fixture-home', nativeAccountId: 'fixture-broker' });
  await updateUsageHistorySettings(directory, { retentionDays: 21 });
  const usage = await syncAndReadUsageHistory(directory, [{ id: 'fixture', timestamp: new Date().toISOString(),
    action: 'responses', outcome: 'success', usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 } }]);
  assert.equal(usage.totals.totalTokens, 11);
  await antigravityControl({ url: instance.url, key }, 'prepare',
    { client: 'cli', provider: 'unified', ids: ['github-personal/fixture/gemini-demo'] });
  for (const client of ['app', 'cli']) {
    await writePrivate(join(directory, `antigravity-${client}.json`), JSON.stringify({
      provider: 'unified', account: null, model: client === 'app' ? null : 'github-personal/fixture/gemini-demo',
    }));
  }
  const codex = await configureCodex({ home, url: instance.url, key: clientKey(key, 'codex'), provider: 'github-personal',
    providerAccount: 'fixture', model: 'gpt-old', catalog: [{ id: 'gpt-old', supported_endpoints: ['/responses'] }] });
  const vscode = vscodeModelsPath(home, process.platform, {});
  await mkdir(dirname(vscode), { recursive: true });
  await writePrivate(vscode, JSON.stringify([{ name: 'Rockfox Camp', vendor: 'customendpoint', apiType: 'responses',
    apiKey: 'secret://fixture', models: [{ id: 'gpt-old', url: `${instance.url}/providers/github-personal/accounts/fixture/v1/responses` }] }]));
  const protectedFiles = ['proxy.key', 'vscode.key', 'provider-accounts.json', 'github-account.json', 'm365-account.json',
    'm365-accounts.json', 'usage-daily.json', 'client-hub.json', 'antigravity-app.json', 'antigravity-cli.json',
    `antigravity-https-${port}/identity.json`];
  const expected = new Map();
  for (const file of protectedFiles) expected.set(file, await readFile(join(directory, file)));
  const configurations = new Map();
  for (const file of [codex.path, codex.catalogPath, vscode]) configurations.set(file, await readFile(file));
  async function assertPreserved(base = directory) {
    for (const [file, bytes] of expected) assert((await readFile(join(base, file))).equals(bytes), `Changed ${file}`);
    for (const [file, bytes] of configurations) assert((await readFile(file)).equals(bytes), 'Changed client configuration');
  }
  await instance.close();
  const { startService } = await import(pathToFileURL(join(root, 'packages', 'bootstrap', 'service.mjs')));
  const { activeRuntime, launcherPaths, runtimeRoot } = await import(pathToFileURL(join(root, 'packages', 'bootstrap', 'managed.mjs')));
  const env = desktopEnvironment(home);
  const store = await runtimeRoot(directory, { home, env });
  const productRoot = process.platform === 'win32' ? home
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.local', 'share');
  assert.equal(dirname(store), join(productRoot, 'Rockfox', 'Camp', 'Server'));
  let starts = 0;
  let failActivation = false;
  let authorizing = false;
  let managedServer = true;
  const options = {
    home, env, directory, port,
    async launchServer({ runtime, port, validate }) {
      starts++;
      const managed = await import(pathToFileURL(join(runtime.slot, 'packages', 'server', 'runtime.mjs')));
      instance = await managed.startCampServer({ home, directory, env: {}, port, validate,
        system: {
          get managed() { return managedServer; },
          readStartup: async () => ({ managed: true, kind: 'none', enabled: false }),
        },
        providers: {
          setCatalogChangeListener() {}, close() {},
          providerIds: () => ['github-personal'],
          providerDefinitions: () => [{ id: 'github-personal', name: 'GitHub Personal', kind: 'github' }],
          providerAccountList: async providerId => ({ providerId, defaultAccount: 'fixture', accounts: [{ login: 'fixture' }] }),
          models: async () => [{ id: 'gpt-new', supported_endpoints: ['/responses'] },
            { id: 'gemini-demo', supported_endpoints: ['/chat/completions'] }],
          providerLoginStatus: () => authorizing ? { status: 'waiting' } : null,
          startCatalogRefresh() { if (validate && failActivation) throw new Error('fixture activation failed'); },
        }, notify: async () => {} });
      return { pid: process.pid };
    },
  };
  await assert.rejects(startService({ ...options, launchServer: async () => { throw new Error('fixture launch failed'); } }),
    /fixture launch failed/);
  assert.equal(await activeRuntime(store, directory), null);
  const { setServiceStartup, startupStatus } = await import(
    pathToFileURL(join(root, 'packages', 'bootstrap', 'startup.mjs')));
  let registration = { kind: 'none', enabled: false };
  const startup = { ...options, registration: {
    read: async () => registration,
    async write(expected, mode) {
      assert.equal(registration, expected);
      registration = { kind: 'managed', enabled: mode === 'enable', stamp: `managed:${mode}` };
    },
  } };
  await assert.rejects(setServiceStartup(startup, true, true), { code: 'RUNTIME_NOT_CONFIGURED' });
  const [first, second] = await Promise.all([startService(options), startService(options)]);
  assert.equal(starts, 1);
  assert.equal(first.instanceId, second.instanceId);
  assert.equal(first.payloadSha256, payload.payloadSha256);
  const current = await activeRuntime(store, directory);
  assert.equal(current.port, port);
  assert.equal((await startupStatus(startup)).kind, 'none');
  await assert.rejects(setServiceStartup(startup, true, false), { code: 'RUNTIME_CONFIRMATION_REQUIRED' });
  await assert.rejects(setServiceStartup(startup, true, async () => false), { code: 'OPERATION_CANCELLED' });
  assert.equal(registration.kind, 'none');
  await assert.rejects(setServiceStartup({ ...startup, runtimeSlot: 'other' }, true, true), { code: 'RUNTIME_IDENTITY_INVALID' });
  assert.deepEqual(await setServiceStartup({ ...startup, runtimeSlot: current.slot }, true, async enabled => enabled),
    { enabled: true, changed: true });
  assert.equal((await startupStatus(startup)).enabled, true);
  assert.deepEqual(await setServiceStartup(startup, true, true), { enabled: true, changed: false });
  assert.equal((await setServiceStartup(startup, false, true)).enabled, false);
  registration = { kind: 'unverified', enabled: null };
  await assert.rejects(setServiceStartup(startup, true, true), { code: 'STARTUP_UNVERIFIED' });
  assert.equal(registration.kind, 'unverified');
  assert.equal((await command('status')).instanceId, first.instanceId);
  assert.equal((await command('service', 'update', '--plan')).unchanged, true);
  await assertPreserved();
  const candidatePrefix = join(prefix, 'candidate');
  const next = cliInstallation(candidatePrefix, directory, home);
  const bootstrap = (base, name) => import(pathToFileURL(join(base, 'packages', 'bootstrap', `${name}.mjs`)));
  async function newerFixture(previous) {
    const version = previous.replace(/\d+$/, patch => String(BigInt(patch) + 1n));
    const path = join(candidatePrefix, version);
    await cp(root, path, { recursive: true });
    await writeFile(join(path, 'package.json'), JSON.stringify({ ...pkg, version }));
    return { root: path, version };
  }
  let candidate;
  if (upgrade) {
    await mkdir(candidatePrefix);
    next.install(upgrade);
    const installed = await verifyPayload(next.root, target.version, target.revision);
    assert.equal(installed.payloadSha256, target.payloadSha256);
    assert.equal((await next.command('status')).instanceId, first.instanceId);
    candidate = { root: next.root, version: target.version };
  } else {
    candidate = await newerFixture(initialVersion);
  }
  const { planRuntimeChange, applyRuntimeChange } = await bootstrap(candidate.root, 'transition');
  const plan = await planRuntimeChange(options);
  if (upgrade) {
    assert.deepEqual(await next.command('service', 'update', '--plan'), plan);
    assert.equal(plan.from.revision, receipt.revision);
    assert.equal(plan.to.revision, target.revision);
  }
  await assert.rejects(applyRuntimeChange(options, 'stale'), { code: 'RUNTIME_PLAN_CHANGED' });
  authorizing = true;
  await assert.rejects(applyRuntimeChange(options, plan.planId), { code: 'SERVER_BUSY' });
  authorizing = false;
  assert.equal(starts, 1);
  failActivation = true;
  await assert.rejects(applyRuntimeChange(options, plan.planId), { code: 'RUNTIME_RESTORED' });
  assert.equal((await activeRuntime(store, directory)).slot, current.slot);
  assert.equal((await command('status')).payloadSha256, payload.payloadSha256);
  await assertPreserved();
  await assert.rejects(applyRuntimeChange(options, plan.planId), { code: 'RUNTIME_PLAN_CHANGED' });
  failActivation = false;
  const change = await applyRuntimeChange(options, (await planRuntimeChange(options)).planId);
  assert.equal(change.version, candidate.version);
  assert.equal((await planRuntimeChange(options)).unchanged, true);
  const liveStatus = await command('status');
  assert.equal(liveStatus.instanceId, change.instanceId);
  assert.equal(liveStatus.payloadSha256, plan.to.payloadSha256);
  if (!upgrade) {
    const older = await bootstrap(root, 'transition');
    await assert.rejects(older.planRuntimeChange(options), { code: 'RUNTIME_DOWNGRADE' });
    await assert.rejects(older.applyRuntimeChange(options, plan.planId), { code: 'RUNTIME_DOWNGRADE' });
    assert.equal((await command('status')).instanceId, change.instanceId);
  } else {
    assert.equal((await next.command('status')).payloadSha256, target.payloadSha256);
  }
  await assertPreserved(join(directory, 'service-backups', change.backupId));
  await assertPreserved();
  if (!upgrade && ['win32', 'darwin'].includes(process.platform)) {
    const { desktopUpdate: before } = await bootstrap(candidate.root, 'desktop-update');
    managedServer = false;
    await assert.rejects(before('plan', null, options), { code: 'RUNTIME_NOT_CONFIGURED' });
    managedServer = true;
    const offer = await before('plan', null, options);
    authorizing = true;
    await assert.rejects(before('suspend', offer.planId, options), { code: 'SERVER_BUSY' });
    assert.equal((await command('status')).instanceId, change.instanceId);
    authorizing = false;
    await before('suspend', offer.planId, options);
    assert.equal((await command('status')).status, 'stopped');
    await before('restore', offer.binding, options);
    assert.equal((await command('status')).version, candidate.version);
    await assert.rejects(before('suspend', offer.planId, options), { code: 'RUNTIME_PLAN_CHANGED' });
    candidate = await newerFixture(candidate.version);
    const { desktopUpdate: after } = await bootstrap(candidate.root, 'desktop-update');
    const retry = await before('plan', null, options);
    await before('suspend', retry.planId, options);
    await assert.rejects(after('resume', 'unrelated', options), { code: 'RUNTIME_PLAN_CHANGED' });
    await after('resume', retry.binding, options);
    const live = await command('status');
    assert.equal(live.version, candidate.version);
    assert.equal(live.url, first.url);
    assert.notEqual(live.instanceId, change.instanceId);
    await assert.rejects(after('resume', retry.binding, options), { code: 'RUNTIME_PLAN_CHANGED' });
    await assert.rejects(before('plan', null, options), { code: 'RUNTIME_DOWNGRADE' });
    await instance.close();
    await assert.rejects(after('restore', retry.binding, options), { code: 'RUNTIME_PLAN_CHANGED' });
    const stopped = await after('plan', null, options);
    await after('suspend', stopped.planId, options);
    candidate = await newerFixture(candidate.version);
    const { desktopUpdate: latest } = await bootstrap(candidate.root, 'desktop-update');
    await latest('resume', stopped.binding, options);
    assert.equal((await command('status')).status, 'stopped');
    const older = await bootstrap(root, 'transition');
    await assert.rejects(older.planRuntimeRepair(options), { code: 'RUNTIME_DOWNGRADE' });
    await assert.rejects(older.repairRuntime(options, plan.planId), { code: 'RUNTIME_DOWNGRADE' });
    assert.equal((await startService(options)).version, candidate.version);
    await assertPreserved();
  }
  const nextService = await bootstrap(candidate.root, 'service');
  const nextRuntime = await bootstrap(candidate.root, 'managed');
  const { planRuntimeRepair, repairRuntime } = await bootstrap(candidate.root, 'transition');
  const upgraded = await nextRuntime.activeRuntime(store, directory);
  assert.equal(upgraded.version, candidate.version);
  assert(!(await readdir(store)).some(name => name === 'switch-back' || name.startsWith('previous-')));
  const beforeRestart = starts;
  if (receipt && !upgrade) await writeInventory(receipt, root, process.version);
  uninstall();
  await assert.rejects(access(root), { code: 'ENOENT' });
  assert.match(await (await fetch(`${instance.url}/admin`)).text(), /Rockfox Camp/);
  const { node, launcher } = launcherPaths(join(store, 'current'));
  const check = JSON.parse(execFileSync(node, [launcher, '--check'], { cwd: home, env, encoding: 'utf8', timeout: 20_000 }));
  assert.equal(check.version, candidate.version);
  assert.equal(check.payloadSha256, upgraded.payloadSha256);
  await instance.close();
  const restarted = await nextService.startService({ ...options, port: undefined });
  assert.equal(restarted.url, first.url);
  assert.equal(starts, beforeRestart + 1);
  await writeFile(join(upgraded.slot, 'admin', 'app.js'), 'changed');
  await assert.rejects(planRuntimeRepair(options), { code: 'RUNTIME_REPAIR_REQUIRES_STOP' });
  await assert.rejects(nextService.restartService({ ...options, instanceId: restarted.instanceId, confirm: true }), { code: 'RUNTIME_DAMAGED' });
  assert.equal((await nextService.startService(options)).instanceId, restarted.instanceId);
  await instance.close();
  await assert.rejects(nextService.startService(options), { code: 'RUNTIME_DAMAGED' });
  assert.equal(starts, beforeRestart + 1);
  const repair = await planRuntimeRepair(options);
  await assert.rejects(repairRuntime(options, 'old'), { code: 'RUNTIME_PLAN_CHANGED' });
  if (upgrade) assert.deepEqual(await next.command('service', 'repair', '--plan'), repair);
  const repaired = upgrade ? await next.command('service', 'repair', '--apply', repair.planId)
    : await repairRuntime(options, repair.planId);
  assert.equal(repaired.port, port);
  const selected = await nextRuntime.activeRuntime(store, directory);
  assert.equal(selected.version, candidate.version);
  assert.notEqual(selected.slot, upgraded.slot);
  assert.equal(selected.payloadSha256, repair.to.payloadSha256);
  if (process.platform === 'win32') await verifyNativeModules(selected.slot, `windows-${process.arch}`);
  assert.equal(await readFile(join(upgraded.slot, 'admin', 'app.js'), 'utf8'), 'changed');
  await assert.rejects(repairRuntime(options, repair.planId), { code: 'RUNTIME_PLAN_CHANGED' });
  assert.equal(starts, beforeRestart + 1);
  if (upgrade) {
    assert.equal((await next.command('status')).status, 'stopped');
    const started = await nextService.startService({ ...options, port: undefined });
    assert.equal(started.url, first.url);
    assert.equal((await next.command('status')).payloadSha256, target.payloadSha256);
    await instance.close();
    next.uninstall();
    await assert.rejects(access(candidate.root), { code: 'ENOENT' });
    const repairedInfo = JSON.parse(execFileSync(node, [launcher, '--check'], { cwd: home, env, encoding: 'utf8', timeout: 20_000 }));
    assert.equal(repairedInfo.payloadSha256, target.payloadSha256);
    console.log(`Forward upgrade and failure recovery: ${receipt.revision.slice(0, 12)} -> ${target.revision.slice(0, 12)} verified.`);
  }
  await assertPreserved();
  console.log('Embedded CLI: isolated install, shared server, versioned runtime, launcher, uninstall and integrity checks passed.');
} finally {
  await instance?.close();
  await rm(prefix, { recursive: true, force: true, maxRetries: 3 });
}
