import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliInstallation } from './cli-install.mjs';
import { desktopEnvironment } from './desktop-environment.mjs';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import { verifyCliArchive } from '../scripts/release.mjs';
import source from '../package.json' with { type: 'json' };

const name = 'rockfox-camp-cli';
const archive = resolve(process.argv[2] ?? `dist/${name}-${source.version}.tgz`);
await access(archive);
const receipt = process.argv[2] ? null : await verifyCliArchive(archive);
const prefix = await mkdtemp(join(tmpdir(), 'camp-cli-install-'));
const directory = join(prefix, 'state');
const { root, run, install, uninstall, command } = cliInstallation(prefix, directory);

let instance;
try {
  install(archive);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, source.version);
  assert(!pkg.private && !pkg.devDependencies && !pkg.scripts);
  assert.deepEqual(pkg.bin, source.bin);
  const payload = await verifyPayload(root, source.version, process.env.GITHUB_SHA);
  if (receipt) assert.equal(payload.payloadSha256, receipt.payloadSha256);
  for (const bin of Object.keys(source.bin)) assert.equal(await run(bin, '--version'), source.version);
  assert.equal(JSON.parse(await run('rockfox-camp', 'status', '--json')).data.status, 'stopped');
  await assert.rejects(access(directory), { code: 'ENOENT' });
  const { startCampServer } = await import(pathToFileURL(join(root, 'packages', 'server', 'runtime.mjs')).href);
  instance = await startCampServer({ home: join(prefix, 'home'), directory, env: {}, port: 0,
    providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {} }, notify: async () => {} });
  const info = JSON.parse(await run('rockfox-camp', 'status', '--json')).data;
  for (const field of ['revision', 'protocol', 'stateFormat', 'payloadSha256']) assert.equal(info[field], payload[field]);
  const url = await run('rockfox-camp', 'portal', '--page', 'clients', '--print-url');
  assert.equal(url, `${instance.url}/admin#clients`);
  assert.match(await (await fetch(url)).text(), /Rockfox Camp/);
  const clients = JSON.parse(await run('rockfox-camp', 'clients', 'catalog', '--all', '--json')).data.entries;
  assert.equal(clients.length, 6);
  const port = Number(new URL(instance.url).port);
  await instance.close();
  const { startService, restartService } = await import(pathToFileURL(join(root, 'packages', 'bootstrap', 'service.mjs')));
  const { activeRuntime, launcherPaths, runtimeRoot } = await import(pathToFileURL(join(root, 'packages', 'bootstrap', 'managed.mjs')));
  const home = join(prefix, 'home');
  const env = desktopEnvironment(home);
  const store = await runtimeRoot(directory, { home, env });
  const key = await readFile(join(directory, 'proxy.key'), 'utf8');
  let starts = 0;
  let failActivation = false;
  let authorizing = false;
  const options = {
    home, env, directory, port,
    async launchServer({ runtime, port, validate }) {
      starts++;
      const managed = await import(pathToFileURL(join(runtime.slot, 'packages', 'server', 'runtime.mjs')));
      instance = await managed.startCampServer({ home, directory, env: {}, port, validate,
        providers: {
          setCatalogChangeListener() {}, close() {},
          providerLoginStatus: () => authorizing ? { status: 'waiting' } : null,
          startCatalogRefresh() { if (validate && failActivation) throw new Error('fixture activation failed'); },
        }, notify: async () => {} });
      return { pid: process.pid };
    },
  };
  await assert.rejects(startService({ ...options, launchServer: async () => { throw new Error('fixture launch failed'); } }),
    /fixture launch failed/);
  assert.equal(await activeRuntime(store, directory), null);
  const { migrateStartup, planMigration, setServiceStartup, startupStatus } = await import(
    pathToFileURL(join(root, 'packages', 'bootstrap', 'migration.mjs')));
  const legacy = { kind: 'legacy', enabled: false, port, stamp: 'original', backup: 'private-startup' };
  let registration = { ...legacy, busy: true };
  const migration = { ...options, registration: {
    read: async () => registration,
    async write(expected, mode, original) {
      assert.equal(registration, expected);
      registration = original ?? { kind: 'managed', enabled: mode === 'enable', stamp: `managed:${mode}` };
    },
  } };
  await assert.rejects(planMigration(migration), { code: 'LEGACY_STARTUP_BUSY' });
  registration = legacy;
  const migrationPlan = await planMigration(migration);
  assert(!JSON.stringify(migrationPlan).includes(legacy.backup));
  await assert.rejects(migrateStartup(migration, 'changed'), { code: 'RUNTIME_PLAN_CHANGED' });
  await assert.rejects(setServiceStartup(migration, true, true), { code: 'LEGACY_MIGRATION_REQUIRED' });
  failActivation = true;
  await assert.rejects(migrateStartup(migration, migrationPlan.planId), { code: 'MIGRATION_NOT_APPLIED' });
  assert.equal(registration, legacy);
  assert.equal(await activeRuntime(store, directory), null);
  failActivation = false;
  const migrated = await migrateStartup(migration, migrationPlan.planId);
  assert.equal(migrated.port, port);
  assert.equal((await startupStatus(migration)).enabled, false);
  assert.equal(await readFile(join(directory, 'service-backups', migrated.backupId, 'login-startup'), 'utf8'), legacy.backup);
  await assert.rejects(setServiceStartup(migration, true, false), { code: 'RUNTIME_CONFIRMATION_REQUIRED' });
  assert.equal((await setServiceStartup(migration, true, true)).enabled, true);
  assert.equal((await setServiceStartup(migration, false, true)).enabled, false);
  await instance.close();
  const afterMigration = starts;
  const [first, second] = await Promise.all([startService(options), startService(options)]);
  assert.equal(starts, afterMigration + 1);
  assert.equal(first.instanceId, second.instanceId);
  assert.equal(first.payloadSha256, payload.payloadSha256);
  const current = await activeRuntime(store, directory);
  assert.equal(current.port, port);
  assert.equal((await command('service', 'update', '--plan')).unchanged, true);
  assert.equal(await readFile(join(directory, 'proxy.key'), 'utf8'), key);
  const candidate = join(prefix, 'candidate');
  await cp(root, candidate, { recursive: true });
  const nextVersion = '0.0.0-fixture';
  await writeFile(join(candidate, 'package.json'), JSON.stringify({ ...pkg, version: nextVersion }));
  const { planRuntimeChange, applyRuntimeChange, planRuntimeRepair, repairRuntime } = await import(
    pathToFileURL(join(candidate, 'packages', 'bootstrap', 'transition.mjs')));
  const plan = await planRuntimeChange(options);
  await assert.rejects(applyRuntimeChange(options, 'stale'), { code: 'RUNTIME_PLAN_CHANGED' });
  authorizing = true;
  await assert.rejects(applyRuntimeChange(options, plan.planId), { code: 'SERVER_BUSY' });
  authorizing = false;
  assert.equal(starts, afterMigration + 1);
  failActivation = true;
  await assert.rejects(applyRuntimeChange(options, plan.planId), { code: 'RUNTIME_ROLLED_BACK' });
  assert.equal((await activeRuntime(store, directory)).version, source.version);
  await assert.rejects(applyRuntimeChange(options, plan.planId), { code: 'RUNTIME_PLAN_CHANGED' });
  failActivation = false;
  const change = await applyRuntimeChange(options, (await planRuntimeChange(options)).planId);
  assert.equal(change.version, nextVersion);
  assert.equal((await command('service', 'rollback', '--plan')).to.version, source.version);
  assert.equal((await activeRuntime(store, directory)).version, nextVersion);
  assert.equal(await readFile(join(directory, 'service-backups', change.backupId, 'proxy.key'), 'utf8'), key);
  const back = await applyRuntimeChange(options, (await planRuntimeChange(options, true)).planId, true);
  assert.equal(back.version, source.version);
  assert.equal((await activeRuntime(store, directory)).slot, current.slot);
  const beforeRestart = starts;
  uninstall();
  await assert.rejects(access(root), { code: 'ENOENT' });
  assert.match(await (await fetch(`${instance.url}/admin`)).text(), /Rockfox Camp/);
  const { node, launcher } = launcherPaths(join(store, 'current'));
  const check = JSON.parse(execFileSync(node, [launcher, '--check'], { cwd: home, env, encoding: 'utf8', timeout: 20_000 }));
  assert.equal(check.payloadSha256, payload.payloadSha256);
  await instance.close();
  const restarted = await startService({ ...options, port: undefined });
  assert.equal(restarted.url, first.url);
  assert.equal(starts, beforeRestart + 1);
  await writeFile(join(current.slot, 'admin', 'app.js'), 'changed');
  await assert.rejects(planRuntimeRepair(options), { code: 'RUNTIME_REPAIR_REQUIRES_STOP' });
  await assert.rejects(restartService({ ...options, instanceId: restarted.instanceId, confirm: true }), { code: 'RUNTIME_DAMAGED' });
  assert.equal((await startService(options)).instanceId, restarted.instanceId);
  await instance.close();
  await assert.rejects(startService(options), { code: 'RUNTIME_DAMAGED' });
  assert.equal(starts, beforeRestart + 1);
  const repair = await planRuntimeRepair(options);
  await assert.rejects(repairRuntime(options, 'old'), { code: 'RUNTIME_PLAN_CHANGED' });
  const repaired = await repairRuntime(options, repair.planId);
  assert.equal(repaired.port, port);
  assert.equal((await activeRuntime(store, directory)).version, nextVersion);
  assert.equal(await readFile(join(current.slot, 'admin', 'app.js'), 'utf8'), 'changed');
  await assert.rejects(repairRuntime(options, repair.planId), { code: 'RUNTIME_PLAN_CHANGED' });
  assert.equal(starts, beforeRestart + 1);
  assert.equal(await readFile(join(directory, 'proxy.key'), 'utf8'), key);
  console.log('CLI candidate: global install, shared server, versioned runtime, launcher, uninstall and integrity checks passed.');
} finally {
  await instance?.close();
  await rm(prefix, { recursive: true, force: true, maxRetries: 3 });
}
