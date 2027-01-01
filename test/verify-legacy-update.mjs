import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { copyWindowsDependencies } from '../packages/bootstrap/dependencies.mjs';
import { sha256, verifyPayload } from '../packages/bootstrap/payload.mjs';
import { portInUse, serviceStatus, stopService } from '../packages/bootstrap/service.mjs';
import { extractCliArchive } from '../scripts/release.mjs';
import { stateDirectory } from '../state.mjs';
import { desktopEnvironment, desktopHome } from './desktop-environment.mjs';

if (process.argv.length !== 3) throw new Error('Expected a trusted pre-0.1.4 CLI archive with its build receipt');
const archive = resolve(process.argv[2]);
const receipt = JSON.parse(await readFile(`${archive}.camp.json`, 'utf8'));
assert.equal(receipt.target, 'cli');
assert.equal(await sha256(archive), receipt.sha256);
const current = resolve('apps', 'desktop', 'gen', 'runtime');
const home = await desktopHome('camp-update-');
const env = desktopEnvironment(home);
const directory = stateDirectory(process.platform, env, home);
const legacy = join(process.platform === 'win32' ? home : join(home, 'Library', 'Application Support'), 'copilot-llm-proxy');
const previous = join(home, 'previous');
const load = (root, path) => import(pathToFileURL(join(root, path)));
const actions = [];
let failActivation = false;

function registration(kind, enabled) {
  return {
    record: { kind, enabled, stamp: kind },
    async read() { return { ...this.record }; },
    async write(expected, mode) {
      assert.deepEqual(expected, this.record);
      assert.equal((await serviceStatus({ directory: legacy })).status, 'stopped');
      assert.equal((await serviceStatus({ directory })).status, 'running');
      actions.push(mode);
      this.record = { kind: 'managed', enabled: mode === 'enable', stamp: mode };
    },
  };
}

async function launchServer({ runtime, port, validate }) {
  const child = spawn(runtime.node, ['--input-type=module', '-e', `
    import { startCampServer } from './packages/server/runtime.mjs';
    await startCampServer({
      directory: process.argv[1], home: process.argv[2], env: {}, port: ${port}, validate: ${validate},
      providers: { setCatalogChangeListener() {}, close() {}, providerDefinitions: () => [],
        startCatalogRefresh() { if (${Boolean(validate && failActivation)}) throw new Error('fixture'); } },
      notify: async () => {},
      system: { managed: true, readStartup: async () => ({ kind: 'none', managed: true, enabled: false }) },
    });
  `, runtime.directory, home], { cwd: runtime.slot, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    timeout: 150_000 });
  await once(child, 'spawn');
  return child;
}

try {
  await mkdir(previous);
  await extractCliArchive(archive, previous);
  const metadata = await verifyPayload(previous, receipt.version, receipt.revision, { legacy: true });
  assert.equal(metadata.payloadSha256, receipt.payloadSha256);
  await assert.rejects(verifyPayload(previous, receipt.version, receipt.revision));
  if (process.platform === 'win32') await copyWindowsDependencies(current, previous);
  assert.equal((await load(previous, 'state.mjs')).stateDirectory(process.platform, env, home), legacy);
  assert.notEqual(directory, legacy);
  const { startService } = await load(previous, 'packages/bootstrap/service.mjs');
  const { desktopUpdate } = await load(current, 'packages/bootstrap/desktop-update.mjs');
  const listener = createServer(socket => socket.end()).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  const options = { directory, home, env, launchServer,
    legacyRegistration: registration('managed', true), registration: registration('none', false) };
  const plan = () => desktopUpdate('plan', null, options);
  const suspend = offer => desktopUpdate('suspend', offer.planId, options);
  const resume = offer => desktopUpdate('resume', offer.binding, options);
  try { await assert.rejects(desktopUpdate('plan', null, { ...options, port }), { code: 'SERVER_PORT_IN_USE' }); }
  finally { await new Promise(resolve => listener.close(resolve)); }

  const old = await startService({ ...options, directory: legacy, port });
  const original = await readFile(join(legacy, 'proxy.key'));
  await assert.rejects(desktopUpdate('plan', null, { ...options, processPath: () => process.execPath }),
    { code: 'RUNTIME_IDENTITY_INVALID' });
  const first = await plan();
  assert.equal(first.legacyVersion, receipt.version);
  assert.equal(first.transferStartup, true);
  options.legacyRegistration.record.enabled = false;
  assert.equal((await plan()).transferStartup, false);
  await assert.rejects(suspend(first), { code: 'RUNTIME_PLAN_CHANGED' });
  options.legacyRegistration.record.enabled = true;
  options.legacyRegistration.record.stamp = 'changed';
  await assert.rejects(suspend(first), { code: 'RUNTIME_PLAN_CHANGED' });
  options.registration.record.kind = 'unverified';
  await assert.rejects(plan(), { code: 'STARTUP_UNVERIFIED' });
  options.registration.record.kind = 'none';
  assert.equal((await serviceStatus({ directory: legacy })).instanceId, old.instanceId);

  failActivation = true;
  const attempt = await plan();
  await suspend(attempt);
  assert.equal(await portInUse(port), false);
  await assert.rejects(resume(attempt), { code: 'RUNTIME_RESTORED' });
  assert.equal((await serviceStatus({ directory: legacy })).version, receipt.version);
  assert.deepEqual(actions, []);
  failActivation = false;
  const retry = await plan();
  await suspend(retry);
  await resume(retry);
  assert.deepEqual(actions, ['disable', 'enable']);
  const live = await serviceStatus({ directory });
  assert.equal(live.url, old.url);
  assert.notEqual(live.pid, old.pid);
  assert.equal(live.version, JSON.parse(await readFile(join(current, 'package.json'), 'utf8')).version);
  assert((await readFile(join(legacy, 'proxy.key'))).equals(original));
  assert(!(await readFile(join(directory, 'proxy.key'))).equals(original));
  await assert.rejects(resume(retry), { code: 'RUNTIME_PLAN_CHANGED' });
  const node = join(current, process.platform === 'win32' ? 'node.exe' : 'node');
  const { stdout } = await promisify(execFile)(node, ['packages/bootstrap/desktop-update.mjs', 'plan'],
    { cwd: current, env, windowsHide: true, timeout: 30_000 });
  assert.equal(JSON.parse(stdout).data.unchanged, true);
  console.log(`Verified ${old.version} -> ${live.version}: process exit, failed activation recovery, login handoff and independent state.`);
} finally {
  for (const path of [legacy, directory]) {
    const info = await serviceStatus({ directory: path });
    if (info.status !== 'stopped') await stopService({ directory: path, instanceId: info.instanceId, confirm: true, waitForExit: true });
  }
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
