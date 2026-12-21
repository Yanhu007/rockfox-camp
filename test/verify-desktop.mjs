import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { githubEnvironment } from '../auth.mjs';

const windows = process.platform === 'win32';
const build = resolve('apps', 'desktop', 'target', 'debug');
const runtime = join(build, 'runtime');
const { startCampServer } = await import(pathToFileURL(join(runtime, 'packages', 'server', 'runtime.mjs')));
const { serviceStatus } = await import(pathToFileURL(join(runtime, 'packages', 'bootstrap', 'service.mjs')));
const { callCamp } = await import(pathToFileURL(join(runtime, 'packages', 'control-client', 'index.mjs')));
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
const gate = Promise.withResolvers();
let installed = false;
let downloads = 0;
let sessions = 0;
const fixture = {
  directory, home, env: {}, port: 0, notify: async () => {},
  providers: {
    setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {},
    isSupported: id => id === 'github', githubAccount: async account => account,
    models: async () => [{ id: 'demo', supported_endpoints: ['/responses'] }],
  },
  clientHubOptions: {
    detect: async () => ({ status: installed ? 'installed' : 'missing', running: false }),
    resolve: async () => ({ version: '1.2.3', revision: 'fixture' }),
    install: async ({ phase, progress }) => {
      downloads++;
      await phase('downloading');
      progress({ bytes: 8, totalBytes: 16 });
      await gate.promise;
      installed = true;
    },
    openSession: async () => { sessions++; },
  },
};
const call = (op, input) => callCamp(op, input, { directory });
let app;
let server;
try {
  await copyFile(join(build, 'examples', `webview${suffix}`), exe);
  app = spawn(exe, [], { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 150_000 });
  const exit = once(app, 'exit');
  const stages = [];
  const notices = [];
  let info;
  let jobId;
  let originalUrl;
  for await (const line of createInterface({ input: app.stdout })) {
    if (line.startsWith('notice:')) notices.push(line);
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
      server = await startCampServer(fixture);
      info = await serviceStatus({ directory });
      originalUrl = server.url;
    } else if (step === 'hidden') {
      assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
      const second = spawn(exe, [], { cwd: home, env, stdio: 'ignore', timeout: 15_000 });
      assert.deepEqual(await once(second, 'exit'), [0, null]);
    } else if (step === 'install') {
      const client = 'codex-cli';
      const plan = await call('clients.preview', { client, provider: 'github', account: 'fixture', launch: false });
      const { job } = await call('clients.connect', { client, planId: plan.planId, confirm: true });
      jobId = job.id;
    } else if (step.startsWith('job:')) {
      assert.equal(step, `job:${jobId}`);
      assert.equal((await call('jobs.show', { jobId })).progress.percent, 50);
      gate.resolve();
    } else if (step === 'session') {
      for (const deadline = Date.now() + 10_000; sessions === 0 && Date.now() < deadline;) await delay(50);
      assert.equal(sessions, 1);
      assert.equal(downloads, 1);
      assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
      assert.equal((await call('jobs.show', { jobId })).outcome, 'saved');
      await server.close();
    } else if (step === 'stopped') {
      assert.equal((await serviceStatus({ directory })).status, 'stopped');
      server = await startCampServer(fixture);
      info = await serviceStatus({ directory });
    } else if (step === 'reconnected') {
      assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
    } else {
      assert.equal(step, `${server.url}/admin#clients`);
    }
    app.stdin.write('continue\n');
  }
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(stages, ['offline', 'incompatible', 'ready', 'hidden', `${originalUrl}/admin#clients`,
    'install', `job:${jobId}`, 'session', 'stopped', 'reconnected']);
  assert.deepEqual(notices, ['notice:客户端任务已完成，请查看配置和启动结果。']);
  assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
  assert.equal((await call('jobs.show', { jobId })).outcome, 'saved');
  console.log('Native shell: offline recovery, Portal, tray, single instance, job tracking, session launch and independent exit passed.');
} finally {
  gate.resolve();
  if (app?.pid && app.exitCode === null && !app.signalCode) {
    const exit = once(app, 'exit');
    app.kill();
    await exit;
  }
  await server?.close();
  await rm(exe, { force: true });
  await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
