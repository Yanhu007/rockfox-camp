import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { access, copyFile, cp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { githubEnvironment } from '../auth.mjs';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import { artifactName, desktopPaths, nativeTarget, recordApp, verifyCliArchive, verifyNativeModules } from '../scripts/release.mjs';
import { writeInventory } from '../scripts/inventory.mjs';
import { updateFile } from '../scripts/production/identity.mjs';
import { copyDesktopDriver, desktopEnvironment, desktopHome } from './desktop-environment.mjs';
import { assertClientCatalog, cliInstallation, upgradeBaseline } from './cli-install.mjs';
import source from '../package.json' with { type: 'json' };

const windows = process.platform === 'win32';
const { values: { unpacked, mixed, signed, 'upgrade-from': from } } = parseArgs({ options: {
  unpacked: { type: 'boolean' }, mixed: { type: 'boolean' }, signed: { type: 'boolean' }, 'upgrade-from': { type: 'string' },
} });
if (signed && unpacked) throw new Error('Signature checks require the final installer');
if (from !== undefined && (!from || !mixed)) throw new Error('Specify --mixed --upgrade-from ARCHIVE');
if (!unpacked && (process.env.GITHUB_ACTIONS !== 'true' || process.env.CAMP_TEST_HOST !== 'github-hosted')) {
  throw new Error('Installer tests require an ephemeral hosted runner. Use --unpacked for a local release build.');
}
const target = `${windows ? 'windows' : 'macos'}-${process.arch}`;
const file = resolve('dist', artifactName(source.version, target));
const archive = resolve('dist', artifactName(source.version, 'cli'));
const receipt = await verifyCliArchive(archive);
const baseline = from && await upgradeBaseline(resolve(from), receipt);
const release = resolve('apps', 'desktop', 'target', 'release', ...(windows ? [] : ['bundle', 'macos', 'Rockfox Camp.app']));

function run(home, command, args) {
  execFileSync(command, args, { cwd: home, env: githubEnvironment(), stdio: 'inherit',
    windowsVerbatimArguments: windows, timeout: 180_000 });
}

function verifyWindowsSignature(path) {
  execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', resolve('scripts', 'production', 'sign-windows.ps1'),
    '-Verify', path], { env: githubEnvironment(), stdio: 'inherit', timeout: 60_000 });
}

function verifyMacSignature(home, app) {
  const team = process.env.APPLE_TEAM_ID;
  if (!/^[A-Z0-9]{10}$/.test(team ?? '')) throw new Error('Missing Apple signing team');
  for (const path of [file, app, desktopPaths(app).node]) {
    run(home, '/usr/bin/codesign', ['--verify', '--strict', '-R', `=anchor apple generic and certificate leaf[subject.OU] = "${team}"`, path]);
  }
  run(home, '/usr/bin/xcrun', ['stapler', 'validate', app]);
  run(home, '/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
}

async function archiveMacUpdate(home) {
  const directory = resolve('dist', 'updates');
  const archive = join(directory, updateFile(target));
  const unpack = join(home, 'update');
  await mkdir(directory, { recursive: true });
  await mkdir(unpack);
  execFileSync('/usr/bin/tar', ['-czf', archive, 'Rockfox Camp.app'], {
    cwd: home, env: { ...githubEnvironment(), COPYFILE_DISABLE: '1' }, timeout: 120_000,
  });
  run(home, '/usr/bin/tar', ['-xzf', archive, '-C', unpack]);
  const app = join(unpack, 'Rockfox Camp.app');
  verifyMacSignature(home, app);
  const payload = await verifyPayload(desktopPaths(app).runtime, source.version, receipt.revision);
  assert.equal(payload.payloadSha256, receipt.payloadSha256);
}

async function installCandidate(home, install) {
  if (unpacked) {
    await verifyNativeModules(desktopPaths(release).runtime, target);
    if (windows) {
      await mkdir(install);
      await copyFile(desktopPaths(release).binary, desktopPaths(install).binary);
      await cp(desktopPaths(release).runtime, desktopPaths(install).runtime, { recursive: true });
    } else await cp(release, install, { recursive: true });
    return;
  }
  if (windows) {
    if (signed) verifyWindowsSignature(file);
    run(home, file, ['/S', '/NS', `/D=${install}`]);
    if (signed) {
      verifyWindowsSignature(desktopPaths(install).binary);
      verifyWindowsSignature(join(install, 'uninstall.exe'));
    }
  } else {
    const mount = join(home, 'mount');
    await mkdir(mount);
    run(home, '/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, file]);
    try {
      run(home, resolve('node_modules/.cache/camp-dmg/bin/python3'), [resolve('scripts/macos-dmg.py'), 'verify', mount]);
      run(home, '/usr/bin/ditto', [join(mount, 'Rockfox Camp.app'), install]);
    }
    finally { run(home, '/usr/bin/hdiutil', ['detach', mount]); }
    if (signed) verifyMacSignature(home, install);
  }
  const record = await recordApp(file, install);
  assert.equal(record.target, target);
  assert.equal(record.payloadSha256, receipt.payloadSha256);
  return record;
}

async function appCommand(home, install, ...args) {
  const { node, runtime } = desktopPaths(install);
  const { stdout } = await promisify(execFile)(node, ['cli.mjs', ...args, '--json', '--no-input'],
    { cwd: runtime, env: desktopEnvironment(home), encoding: 'utf8', timeout: 30_000 });
  const reply = JSON.parse(stdout);
  assert.equal(reply.ok, true);
  return reply.data;
}

// Do not set a state override here: the installed CLI, App and Server must agree on the platform default.
function defaultState(home) {
  return join(windows ? home : join(home, 'Library', 'Application Support'), 'Rockfox', 'Camp', 'State');
}

async function isolatedServer(runtime, home, port = 0, validate = false) {
  const { startCampServer } = await import(pathToFileURL(join(runtime, 'packages', 'server', 'runtime.mjs')));
  return startCampServer({
    home, env: desktopEnvironment(home), port, validate, notify: async () => {},
    providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {}, providerDefinitions: () => [] },
  });
}

async function verifyWindow(home, install, { reuse = false, existing } = {}) {
  const env = desktopEnvironment(home);
  const directory = defaultState(home);
  const { binary, runtime, node } = desktopPaths(install);
  assert.equal(await nativeTarget(binary), target);
  assert.equal(await nativeTarget(node), target);
  const metadata = await verifyPayload(runtime, source.version, receipt.revision);
  assert.equal(metadata.payloadSha256, receipt.payloadSha256);
  const version = execFileSync(node, ['cli.mjs', '--version'], { cwd: runtime, env, encoding: 'utf8' });
  assert.equal(version.trim(), source.version);
  const diagnosis = await appCommand(home, install, 'doctor');
  assert.equal(diagnosis.arch, process.arch);
  assert.equal(diagnosis.dependencies.m365Broker, windows ? true : null);
  if (!reuse && !existing) await assert.rejects(access(directory), { code: 'ENOENT' });
  const { serviceStatus } = await import(pathToFileURL(join(runtime, 'packages', 'bootstrap', 'service.mjs')));
  const server = existing ?? await isolatedServer(runtime, home);
  const loaded = Promise.withResolvers();
  const responses = channel('http.server.response.finish');
  const observe = ({ request, response }) => {
    if (request.url === '/admin/api/state' && `http://${request.headers.host}` === server.url) {
      loaded.resolve(response.statusCode);
    }
  };
  responses.subscribe(observe);
  let child;
  try {
    const info = await serviceStatus({ directory });
    assert.equal((await appCommand(home, install, 'status')).instanceId, info.instanceId);
    assert.equal(await realpath(binary), binary, 'Launch the installed application via its canonical path');
    child = spawn(binary, [], { cwd: home, env, stdio: 'inherit' });
    const exit = once(child, 'exit');
    const timer = setTimeout(() => loaded.reject(new Error('Installed Portal did not load')), 40_000);
    try {
      assert.equal(await Promise.race([loaded.promise, exit]), 200);
    } finally { clearTimeout(timer); }
    assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
    return { port: Number(new URL(server.url).port), nodeVersion: diagnosis.node };
  } finally {
    responses.unsubscribe(observe);
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
    if (!existing) await server.close();
  }
}

async function verifyAppUpgrade(home, install, port) {
  const env = desktopEnvironment(home);
  const directory = defaultState(home);
  const prefix = join(home, 'previous-cli');
  await mkdir(prefix);
  const previous = cliInstallation(prefix, undefined, home);
  previous.install(resolve(from));
  const old = await verifyPayload(previous.root, baseline.version, baseline.revision);
  assert.equal(old.payloadSha256, baseline.payloadSha256);
  const { runtime } = desktopPaths(install);
  const bootstrap = (root, name) => import(pathToFileURL(join(root, 'packages', 'bootstrap', `${name}.mjs`)));
  const { startService } = await bootstrap(previous.root, 'service');
  const app = await bootstrap(runtime, 'transition');
  const cli = await bootstrap(previous.root, 'transition');
  let server;
  const options = {
    directory, home, env, port,
    async launchServer({ runtime, port, validate }) {
      assert.equal(runtime.directory, await realpath(directory));
      server = await isolatedServer(runtime.slot, home, port, validate);
      return { pid: process.pid };
    },
  };
  try {
    const first = await startService(options);
    assert.equal(first.payloadSha256, baseline.payloadSha256);
    const driver = await copyDesktopDriver(home, runtime);
    const window = spawn(driver, ['--service-upgrade-offer'], { cwd: home, stdio: 'inherit', timeout: 60_000,
      env: { ...env, ROCKFOX_CAMP_HOME: directory, CAMP_WEBVIEW_TEST_ID: String(process.pid) } });
    assert.deepEqual(await once(window, 'exit'), [0, null], 'The compatible service must open without an upgrade');
    assert.equal((await appCommand(home, install, 'status')).instanceId, first.instanceId);
    const plan = await appCommand(home, install, 'service', 'update', '--plan');
    assert.equal(plan.instanceId, first.instanceId);
    assert.equal(plan.to.payloadSha256, receipt.payloadSha256);
    const updated = await app.applyRuntimeChange(options, plan.planId);
    assert.notEqual(updated.instanceId, first.instanceId);
    assert.equal(server.url, first.url);
    const current = await previous.command('status');
    assert.equal(current.instanceId, updated.instanceId);
    assert.equal(current.payloadSha256, receipt.payloadSha256);
    await verifyWindow(home, install, { existing: server });
    const rollback = await previous.command('service', 'rollback', '--plan');
    assert.deepEqual(await appCommand(home, install, 'service', 'rollback', '--plan'), rollback);
    const restored = await cli.applyRuntimeChange(options, rollback.planId, true);
    assert.notEqual(restored.instanceId, updated.instanceId);
    assert.equal(server.url, first.url);
    assert.equal((await appCommand(home, install, 'status')).payloadSha256, baseline.payloadSha256);
    previous.uninstall();
    await assert.rejects(access(previous.root), { code: 'ENOENT' });
    return { server, instanceId: restored.instanceId };
  } catch (error) {
    await server?.close();
    throw error;
  }
}

for (const first of mixed ? ['cli', 'app'] : ['app']) {
  const home = await desktopHome('camp-installer-');
  const install = join(home, windows ? 'app' : 'Rockfox Camp.app');
  const directory = defaultState(home);
  const prefix = join(home, 'cli');
  const cli = cliInstallation(prefix, undefined, home);
  let retained;
  try {
    if (mixed) await mkdir(prefix);
    if (mixed && first === 'cli') cli.install(archive);
    const record = await installCandidate(home, install);
    if (signed && !windows && first === 'app') await archiveMacUpdate(home);
    const { port, nodeVersion } = await verifyWindow(home, install);
    if (record && (!mixed || first === 'cli')) await writeInventory(record, install, nodeVersion);
    const key = await readFile(join(directory, 'proxy.key'));
    if (mixed) {
      if (first === 'app') cli.install(archive);
      execFileSync(process.execPath, [resolve('test', 'verify-desktop.mjs'),
        '--app-runtime', desktopPaths(install).runtime, '--cli-prefix', prefix, '--first', first],
      { env: githubEnvironment(), stdio: 'inherit', timeout: 210_000 });
      if (first === 'app') {
        cli.uninstall();
        await verifyWindow(home, install, { reuse: true });
      } else if (baseline) retained = await verifyAppUpgrade(home, install, port);
    }
    if (!unpacked && windows) {
      await delay(1000);
      run(home, join(install, 'uninstall.exe'), ['/S', `_?=${install}`]);
    } else {
      await rm(install, { recursive: true, force: true, maxRetries: 5 });
    }
    await assert.rejects(access(desktopPaths(install).binary), { code: 'ENOENT' });
    if (mixed && first === 'cli') {
      if (retained) {
        const info = await cli.command('status');
        assert.equal(info.instanceId, retained.instanceId);
        assert.equal(info.payloadSha256, baseline.payloadSha256);
        assertClientCatalog((await cli.command('clients', 'catalog', '--all')).entries, { allowBeforeClaudeCode: true });
        await retained.server.close();
        console.log(`${target}: App upgrade, CLI rollback and service survival after removing both source installations verified.`);
      }
      assert.equal((await cli.command('status')).status, 'stopped');
      const server = await isolatedServer(cli.root, home);
      try { assertClientCatalog((await cli.command('clients', 'catalog', '--all')).entries); }
      finally { await server.close(); }
      cli.uninstall();
    }
    assert((await readFile(join(directory, 'proxy.key'))).equals(key), 'Uninstall must preserve the original gateway identity');
    console.log(`${target}: ${unpacked ? 'unpacked release' : 'installed candidate'} verified against the common payload.`);
  } finally {
    await retained?.server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
