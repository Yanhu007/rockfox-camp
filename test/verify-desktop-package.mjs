import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { githubEnvironment } from '../auth.mjs';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import { artifactName, desktopPaths, nativeTarget, recordApp, verifyCliArchive } from '../scripts/release.mjs';
import { desktopEnvironment } from './desktop-environment.mjs';
import source from '../package.json' with { type: 'json' };

const windows = process.platform === 'win32';
const unpacked = process.argv[2] === '--unpacked';
if (!unpacked && (process.env.GITHUB_ACTIONS !== 'true' || process.env.CAMP_TEST_HOST !== 'github-hosted')) {
  throw new Error('Installer tests require an ephemeral hosted runner. Use --unpacked for a local release build.');
}
if (process.argv.length !== (unpacked ? 3 : 2)) throw new Error('Unexpected arguments');
const target = `${windows ? 'windows' : 'macos'}-${process.arch}`;
const file = resolve('dist', artifactName(source.version, target));
const receipt = await verifyCliArchive(resolve('dist', artifactName(source.version, 'cli')));
const home = await mkdtemp(join(tmpdir(), 'camp-installer-'));
const env = desktopEnvironment(home);
const directory = env.COPILOT_PROXY_HOME;
const install = unpacked
  ? resolve('apps', 'desktop', 'target', 'release', ...(windows ? [] : ['bundle', 'macos', 'Rockfox Camp.app']))
  : join(home, windows ? 'app' : 'Rockfox Camp.app');
const { binary, runtime, node } = desktopPaths(install);

function run(command, args) {
  execFileSync(command, args, { cwd: home, env: githubEnvironment(), stdio: 'inherit',
    windowsVerbatimArguments: windows, timeout: 180_000 });
}

async function installCandidate() {
  if (windows) {
    run(file, ['/S', '/NS', `/D=${install}`]);
  } else {
    const mount = join(home, 'mount');
    await mkdir(mount);
    run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, file]);
    try { run('/usr/bin/ditto', [join(mount, 'Rockfox Camp.app'), install]); }
    finally { run('/usr/bin/hdiutil', ['detach', mount]); }
  }
  const record = await recordApp(file, install);
  assert.equal(record.target, target);
  assert.equal(record.payloadSha256, receipt.payloadSha256);
}

async function verifyWindow() {
  assert.equal(await nativeTarget(binary), target);
  assert.equal(await nativeTarget(node), target);
  const metadata = await verifyPayload(runtime, source.version, receipt.revision);
  assert.equal(metadata.payloadSha256, receipt.payloadSha256);
  const version = execFileSync(node, ['cli.mjs', '--version'], { cwd: runtime, env, encoding: 'utf8' });
  assert.equal(version.trim(), source.version);
  if (windows) {
    execFileSync(node, ['-e', "require('node:assert').equal(typeof require('@azure/msal-node-extensions').NativeBrokerPlugin, 'function')"],
      { cwd: runtime, env, stdio: 'inherit' });
  }
  await assert.rejects(access(directory), { code: 'ENOENT' });
  const { startCampServer } = await import(pathToFileURL(join(runtime, 'packages', 'server', 'runtime.mjs')));
  const { serviceStatus } = await import(pathToFileURL(join(runtime, 'packages', 'bootstrap', 'service.mjs')));
  const server = await startCampServer({
    directory, home, env: {}, port: 0, notify: async () => {},
    providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {}, providerDefinitions: () => [] },
  });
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
    child = spawn(binary, [], { cwd: home, env, stdio: 'inherit' });
    const exit = once(child, 'exit');
    const timer = setTimeout(() => loaded.reject(new Error('Installed Portal did not load')), 40_000);
    try {
      assert.equal(await Promise.race([loaded.promise, exit]), 200);
    } finally { clearTimeout(timer); }
    assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
  } finally {
    responses.unsubscribe(observe);
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
    await server.close();
  }
}

try {
  if (!unpacked) await installCandidate();
  await verifyWindow();
  if (!unpacked && windows) {
    await delay(1000);
    run(join(install, 'uninstall.exe'), ['/S', `_?=${install}`]);
    await assert.rejects(access(binary), { code: 'ENOENT' });
    await access(join(directory, 'proxy.key'));
  }
  console.log(`${target}: ${unpacked ? 'unpacked release' : 'installed candidate'} verified against the common payload.`);
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
