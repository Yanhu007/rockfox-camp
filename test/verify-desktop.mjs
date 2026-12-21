import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { githubEnvironment } from '../auth.mjs';

const windows = process.platform === 'win32';
const build = resolve('apps', 'desktop', 'target', 'debug');
const runtime = join(build, 'runtime');
const { startCampServer } = await import(pathToFileURL(join(runtime, 'packages', 'server', 'runtime.mjs')));
const { serviceStatus } = await import(pathToFileURL(join(runtime, 'packages', 'bootstrap', 'service.mjs')));
const env = githubEnvironment();
for (const key of Object.keys(env)) {
  if (/^(path|node_options|node_path|gateway_api_key|home|userprofile|localappdata|appdata|gh_config_dir|copilot_proxy_home|webview2_.*)$/i.test(key)) delete env[key];
}
env.PATH = windows ? `${process.env.SystemRoot};${join(process.env.SystemRoot, 'System32')}` : '/usr/bin:/bin';
const home = await mkdtemp(join(tmpdir(), 'camp-webview-'));
const directory = join(home, 'state');
const descriptor = join(directory, 'camp-control.json');
Object.assign(env, {
  HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
  CAMP_WEBVIEW_TEST_ID: String(process.pid),
  GH_CONFIG_DIR: join(home, 'gh'), COPILOT_PROXY_HOME: directory, WEBVIEW2_USER_DATA_FOLDER: join(home, 'webview'),
});

// Place the native test driver beside the normal binary so Tauri resolves the exact same resources.
const suffix = windows ? '.exe' : '';
const exe = join(build, `verify-webview-${process.pid}${suffix}`);
let app;
let server;
try {
  await copyFile(join(build, 'examples', `webview${suffix}`), exe);
  app = spawn(exe, [], { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 100_000 });
  const exit = once(app, 'exit');
  const stages = [];
  let info;
  for await (const line of createInterface({ input: app.stdout })) {
    if (!line.startsWith('camp:')) continue;
    const step = line.slice(5);
    stages.push(step);
    if (step === 'offline') {
      await assert.rejects(access(directory), { code: 'ENOENT' });
      await mkdir(directory, { mode: 0o700 });
      await writeFile(descriptor, JSON.stringify({ version: 999 }), { mode: 0o600 });
    } else if (step === 'incompatible') {
      await rm(descriptor);
    } else if (step === 'ready') {
      // A second entry starts the service while the recovery page is still visible.
      server = await startCampServer({
        directory, home, env: {}, port: 0, notify: async () => {},
        providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {}, providerDefinitions: () => [] },
      });
      info = await serviceStatus({ directory });
    } else if (step === 'hidden') {
      assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
      const second = spawn(exe, [], { cwd: home, env, stdio: 'ignore', timeout: 15_000 });
      assert.deepEqual(await once(second, 'exit'), [0, null]);
    } else {
      assert.equal(step, `${server.url}/admin#clients`);
    }
    app.stdin.write('continue\n');
  }
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(stages, ['offline', 'incompatible', 'ready', 'hidden', `${server.url}/admin#clients`]);
  assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
  console.log('Native shell: recovery, verified Portal, tray, single-instance restore and independent Server lifetime passed.');
} finally {
  if (app?.pid && app.exitCode === null && !app.signalCode) {
    const exit = once(app, 'exit');
    app.kill();
    await exit;
  }
  await server?.close();
  await rm(exe, { force: true });
  await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
