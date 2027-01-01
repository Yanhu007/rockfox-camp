import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyNativeModules } from '../scripts/release.mjs';
import { cliInstallation } from './cli-install.mjs';
import { copyDesktopDriver, desktopEnvironment, desktopHome } from './desktop-environment.mjs';

const windows = process.platform === 'win32';
const build = resolve('apps', 'desktop', 'target', 'debug');
const { values: { timings: measure, settings, ...values } } = parseArgs({ options: {
  'cli-prefix': { type: 'string' }, 'app-runtime': { type: 'string' }, first: { type: 'string' }, timings: { type: 'boolean' },
  settings: { type: 'boolean' },
} });
const mixed = Boolean(values.first);
if (Object.keys(values).length && (!['cli', 'app'].includes(values.first) || !values['cli-prefix'] || !values['app-runtime'])) {
  throw new Error('Specify both installed candidates and their installation order');
}
const home = await desktopHome('camp-webview-');
const directory = join(home, 'state');
const env = { ...desktopEnvironment(home), ROCKFOX_CAMP_HOME: directory, CAMP_WEBVIEW_TEST_ID: String(process.pid) };
const descriptor = join(directory, 'camp-control.json');

const cli = mixed && cliInstallation(values['cli-prefix'], directory, home);
const runtime = values['app-runtime'] ?? join(build, 'runtime');
const owner = values.first === 'cli' ? cli.root : runtime;
const suffix = windows ? '.exe' : '';
const gate = Promise.withResolvers();
let installed = false;
let downloads = 0;
let sessions = 0;
const reports = [];
const fixture = {
  directory, home, env: {}, port: 0, notify: async () => {},
  telemetryFetch: async (_, options) => {
    reports.push(JSON.parse(options.body));
    return new Response(null, { status: 204 });
  },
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

async function checkPreferences(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    let nextControl = 'Tab';
    if (process.platform === 'darwin' && browser.browserType().name() === 'webkit') {
      // Probe the system keyboard preference independently of the controls under test.
      await page.setContent('<input><button>Next</button><input>');
      await page.locator('input').first().focus();
      await page.keyboard.press('Tab');
      if (await page.locator('input:last-child:focus').count()) nextControl = 'Alt+Tab';
    }
    await page.addInitScript(() => {
      const state = { menu: false, service: true };
      window.writes = [];
      window.updates = [];
      const update = { phase: 'current', current: '0.1.2', automatic: true, percent: 0,
        lastInstall: true, serviceProblem: 'service-restored' };
      window.__TAURI__ = { core: { invoke: async (name, { action, proof }) => {
        if (name === 'desktop_update') {
          if (action !== 'status') window.updates.push([action, proof]);
          if (action === 'auto-off') update.automatic = false;
          if (action === 'check') Object.assign(update, { phase: 'available', version: '0.2.0', proof: 'offer', deferred: false });
          if (action === 'download') {
            update.phase = 'downloading';
            update.percent = 50;
            await new Promise(resolve => { window.finishDownload = resolve; });
            update.phase = 'ready';
          }
          if (action === 'later') update.deferred = true;
          if (action === 'install') Object.assign(update, { phase: 'paused', proof: null });
          if (window.updateFailure && ['check', 'install'].includes(action)) {
            Object.assign(update, { phase: 'failed', problem: window.updateFailure, proof: null });
          }
          return { ...update };
        }
        if (name !== 'settings_action') throw new Error(name);
        if (action === 'doctor') return { status: 'running', serverVersion: '0.1.0', active: 0,
          instance: 'original', dependencies: { githubCli: false } };
        if (action === 'service' || action === 'menu') return { enabled: state[action], managed: true };
        if (action === 'update' && !proof) return { planId: 'upgrade',
          from: { version: '0.1.0', revision: 'original' }, to: { version: '0.1.2', revision: 'candidate' } };
        window.writes.push([action, proof]);
        if (action === 'update') throw 'RUNTIME_RESTORED';
        if (action === 'stop') throw 'SERVER_INSTANCE_CHANGED';
        const [item, value] = action.split('-');
        state[item] = value === 'on';
        return { enabled: state[item] };
      } } };
    });
    await page.goto(pathToFileURL(resolve('apps', 'desktop', 'gen', 'ui', 'settings.html')).href);
    await page.locator('#menu:enabled').waitFor();
    assert.equal(await page.locator('#getCli').getAttribute('href'), 'https://cli.github.com/');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByText('当前桌面应用 0.1.2').waitFor();
    await page.getByText('暂无可用更新。').waitFor();
    assert.match(await page.locator('#installResult').textContent(), /桌面应用已更新.*已恢复原服务/);
    assert.match(await page.locator('#state').textContent(), /0\.1\.0/);
    assert(await page.getByRole('button', { name: '升级本机服务' }).isVisible());
    assert.equal(await page.locator('#rollback').count(), 0);
    await page.getByRole('checkbox', { name: '自动下载更新' }).uncheck();
    await page.getByRole('button', { name: '检查更新' }).focus();
    await page.keyboard.press('Enter');
    await page.locator('#checkApp:focus:enabled').waitFor();
    await page.keyboard.press(nextControl);
    await page.locator('#downloadApp:focus').waitFor();
    await page.keyboard.press('Enter');
    await page.getByText('正在下载 0.2.0 · 50%').waitFor();
    assert.equal(await page.locator('#downloadProgress').evaluate(progress => progress.value), 50);
    assert(await page.locator('#checkApp').isDisabled());
    assert(await page.locator('#installApp').isHidden());
    await page.evaluate(() => window.finishDownload());
    await page.locator('#checkApp:focus:enabled').waitFor();
    const install = page.getByRole('button', { name: '重启并更新' });
    assert(await install.isVisible());
    assert.match(await page.locator('#updateMessage').textContent(), /原端口重启/);
    assert(await install.evaluate(button => button.ariaDescribedByElements?.includes(document.querySelector('#updateMessage'))));
    await page.getByRole('button', { name: '稍后提醒' }).click();
    await page.getByText(/已推迟提醒/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.updates), [
      ['auto-off', null], ['check', null], ['download', 'offer'], ['later', 'offer'],
    ]);
    await install.click();
    await page.getByText(/发布方已暂停更新/).waitFor();
    assert(await page.locator('#installApp').isHidden());
    assert.deepEqual(await page.evaluate(() => window.updates.at(-1)), ['install', 'offer']);
    await page.locator('#checkApp').click();
    await page.locator('#downloadApp').focus();
    await page.keyboard.press('Enter');
    await page.getByRole('progressbar', { name: '下载应用更新' }).waitFor();
    await page.locator('#menu').focus();
    await page.evaluate(() => window.finishDownload());
    await install.waitFor();
    assert(await page.locator('#menu:focus').isVisible(), 'a late download must not steal focus');
    await page.evaluate(() => { window.updateFailure = 'install'; });
    await install.click();
    const recover = page.getByRole('button', { name: '重新下载当前版本' });
    await recover.waitFor();
    assert(await install.isHidden());
    assert.equal(await page.evaluate(() => window.updates.at(-1)[0]), 'install');
    await recover.click();
    assert.deepEqual(await page.evaluate(() => window.updates.at(-1)), ['recover', null]);
    await page.evaluate(() => { window.updateFailure = 'offline'; });
    await page.locator('#checkApp').focus();
    await page.keyboard.press('Enter');
    await page.getByRole('status').filter({ hasText: '暂时无法连接更新服务' }).waitFor();
    assert(await page.locator('#checkApp:focus:enabled').isVisible());
    assert(await install.isHidden() && await recover.isHidden());
    await page.evaluate(() => { window.updateFailure = 'service-busy'; });
    await page.locator('#checkApp').click();
    await page.getByText(/请等任务完成后再试/).waitFor();
    assert(await install.isHidden() && await recover.isHidden());
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    await page.locator('#menu').check();
    await page.locator('#service:enabled').waitFor();
    assert(await page.locator('#service').isChecked());
    await page.locator('#service').uncheck();
    await page.locator('#menu:enabled').waitFor();
    assert(await page.locator('#menu').isChecked());
    await page.locator('#stop').focus();
    await page.keyboard.press('Enter');
    await page.locator('#cancel:focus').waitFor();
    assert(await page.locator('#service').isDisabled());
    assert(await page.locator('#refresh').isDisabled());
    await page.keyboard.press(nextControl);
    assert(await page.locator('#apply').evaluate(button => button === document.activeElement
      && button.ariaDescribedByElements?.some(el => el.textContent.includes('外部客户端'))));
    await page.keyboard.press('Escape');
    await page.locator('#stop:focus').waitFor();
    assert(await page.locator('#plan').isHidden());
    assert.deepEqual(await page.evaluate(() => window.writes), [['menu-on', null], ['service-off', null]]);
    await page.locator('#stop').click();
    await page.locator('#apply').click();
    await page.getByText('服务实例已变化，请重新检测。').waitFor();
    await page.locator('#stop:focus').waitFor();
    assert.deepEqual(await page.evaluate(() => window.writes.at(-1)), ['stop', 'original']);
    await page.locator('#update').click();
    await page.getByText(/从 0\.1\.0 .*升级至 0\.1\.2/).waitFor();
    await page.locator('#apply').click();
    await page.getByText('升级未完成，已恢复原服务。').waitFor();
    assert.deepEqual(await page.evaluate(() => window.writes.at(-1)), ['update', 'upgrade']);
    assert.match(await page.locator('#state').textContent(), /0\.1\.0/);
    console.log(`${browser.browserType().name()}: desktop updates, keyboard focus, deferred installation and service confirmation passed.`);
  } finally { await page.close(); }
}

async function checkUpdateRecovery(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.addInitScript(() => {
      window.calls = [];
      window.__TAURI__ = { core: { invoke: async (name, { start, proof, action }) => {
        if (name !== 'connect') throw new Error(name);
        window.calls.push([start, proof, action]);
        if (window.managed) {
          if (action === 'open') return null;
          if (start && proof) throw 'RUNTIME_PLAN_CHANGED';
          return { kind: 'update', planId: 'managed', from: '0.1.3', to: '0.1.10', port: 18189 };
        }
        if (!start) throw 'SERVER_NOT_RUNNING';
        if (proof) throw 'RUNTIME_PLAN_CHANGED';
        if (window.unknown) throw 'SERVER_PORT_IN_USE';
        return { planId: 'verified', version: '0.1.0', transferStartup: true };
      } } };
    });
    await page.goto(pathToFileURL(resolve('apps', 'desktop', 'gen', 'ui', 'index.html')).href);
    const start = page.getByRole('button', { name: '启动本机服务' });
    const replace = page.getByRole('button', { name: '停止旧版并启动新版' });
    await start.click();
    await page.getByText('旧版 Camp 0.1.0 仍在运行').waitFor();
    assert.match(await page.locator('#detail').textContent(), /登录自启将转到新版.*旧数据会保留/);
    assert(await page.locator('#retry:focus').isVisible());
    assert.deepEqual(await page.evaluate(() => window.calls), [[false, null, null], [true, null, null]]);
    await page.locator('#retry').click();
    await start.click();
    await replace.click();
    await page.getByText('服务或启动项已变化').waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.slice(-3)), [[false, null, null], [true, null, null], [true, 'verified', 'legacy']]);
    await page.evaluate(() => { window.unknown = true; });
    await page.locator('#retry').click();
    await start.click();
    await page.getByText('服务端口已被占用').waitFor();
    assert(await replace.isHidden());
    await page.evaluate(() => { window.managed = true; });
    await page.locator('#retry').click();
    const upgrade = page.getByRole('button', { name: '升级至 0.1.10 并打开' });
    const open = page.getByRole('button', { name: '暂不升级，打开工作台' });
    await page.getByText('本机服务仍为旧版 0.1.3').waitFor();
    assert(await open.evaluate(button => button === document.activeElement));
    await upgrade.click();
    await page.getByText('服务或启动项已变化').waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), [true, 'managed', 'update']);
    await page.locator('#retry').click();
    await open.click();
    assert.deepEqual(await page.evaluate(() => window.calls.slice(-2)), [[false, null, null], [false, null, 'open']]);
    assert(await upgrade.isHidden());
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally { await page.close(); }
}

let app;
let server;
let browser;
let standaloneExe;
try {
  await verifyNativeModules(runtime, `${windows ? 'windows' : 'macos'}-${process.arch}`);
  if (settings) {
    const { chromium, webkit } = await import('playwright');
    for (const engine of [chromium, webkit]) {
      const instance = await engine.launch();
      try {
        await checkPreferences(instance);
        await checkUpdateRecovery(instance);
      } finally { await instance.close(); }
    }
  }
  const { startCampServer } = await import(pathToFileURL(join(owner, 'packages', 'server', 'runtime.mjs')));
  const { serviceStatus } = await import(pathToFileURL(join(runtime, 'packages', 'bootstrap', 'service.mjs')));
  const { callCamp } = await import(pathToFileURL(join(runtime, 'packages', 'control-client', 'index.mjs')));
  const call = (op, input) => callCamp(op, input, { directory });
  let exe;
  if (mixed) {
    // The test-only driver must not modify the installed application or use the checkout's runtime.
    exe = await copyDesktopDriver(home, runtime);
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
    if (!settings) await checkPreferences(browser);
  } else {
    exe = join(build, `verify-webview-${process.pid}${suffix}`);
    await copyFile(join(build, 'examples', `webview${suffix}`), exe);
    standaloneExe = exe;
  }
  const page = await browser?.newPage();
  const args = mixed ? [] : ['--menu-only'];
  if (measure) args.push('--timings');
  app = spawn(exe, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: measure ? 200_000 : 150_000 });
  const exit = once(app, 'exit');
  const stages = [];
  const notices = [];
  const timings = [];
  let info;
  let jobId;
  let originalUrl;
  for await (const line of createInterface({ input: app.stdout })) {
    if (line.startsWith('notice:')) notices.push(line);
    if (line.startsWith('timing:')) timings.push(JSON.parse(line.slice(7)));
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
      if (values.first === 'cli') {
        await call('telemetry.activity', { entry: 'cli', version: info.version, arch: process.arch });
      }
    } else if (step === 'hidden') {
      assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
      const second = spawn(exe, [], { cwd: home, env, stdio: 'ignore', timeout: 15_000 });
      assert.deepEqual(await once(second, 'exit'), [0, null]);
    } else if (step === 'disconnect') {
      if (values.first === 'cli') {
        for (const end = Date.now() + 5000; !reports.length && Date.now() < end;) await delay(50);
        assert.equal(reports.length, 1);
        assert.equal(reports[0].entry, 'cli');
        assert.equal(reports[0].version, info.version);
        assert.equal(reports[0].arch, process.arch);
      } else {
        assert.deepEqual(reports, [], 'the unstamped test shell must not emit via an enabled server');
      }
      await server.close();
    } else if (step === 'stopped') {
      assert.equal((await serviceStatus({ directory })).status, 'stopped');
      server = await startCampServer(fixture);
      info = await serviceStatus({ directory });
    } else if (step === 'install' && mixed) {
      assert.equal((await cli.command('status')).instanceId, info.instanceId);
      const args = ['clients', 'connect', 'codex-cli'];
      const plan = await cli.command(...args, '--provider', 'github', '--account', 'fixture', '--no-launch', '--plan');
      const { job } = await cli.command(...args, '--apply', plan.planId);
      jobId = job.id;
    } else if (step === 'install') {
      const client = 'codex-cli';
      const plan = await call('clients.preview', { client, provider: 'github', account: 'fixture', launch: false });
      const { job } = await call('clients.connect', { client, planId: plan.planId, confirm: true });
      jobId = job.id;
    } else if (step.startsWith('job:')) {
      assert.equal(step, `job:${jobId}`);
      assert.equal((await call('jobs.show', { jobId })).progress.percent, 50);
      if (mixed) {
        const { url } = await cli.command('portal', '--page', 'clients', '--print-url');
        await page.goto(`${url}?job=${jobId}`);
        await page.locator('#drawerBody [role="progressbar"][aria-valuenow="50"]').waitFor();
        const activity = page.waitForResponse(response => response.url().endsWith('/telemetry/activity'));
        await page.keyboard.press('Tab');
        assert.equal((await activity).status(), 200);
      }
      gate.resolve();
    } else if (step === 'session') {
      if (mixed) {
        await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
        const result = await page.evaluate(async id => (await fetch(`/admin/api/clients/jobs/${id}`)).json(), jobId);
        assert.equal(result.id, jobId);
        assert.equal(result.outcome, 'saved');
      }
      for (const deadline = Date.now() + 10_000; sessions === 0 && Date.now() < deadline;) await delay(50);
      assert.equal(sessions, 1);
      assert.equal(downloads, 1);
      assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
      assert.equal((await call('jobs.show', { jobId })).outcome, 'saved');
    } else {
      assert.equal(step, `${server.url}/admin#clients`);
    }
    app.stdin.write('continue\n');
  }
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(stages, ['offline', 'incompatible', 'ready', 'hidden', `${originalUrl}/admin#clients`,
    'disconnect', 'stopped', 'install', `job:${jobId}`, 'session']);
  assert.deepEqual(notices, ['notice:客户端任务已完成，请查看配置和启动结果。']);
  if (measure) {
    assert.equal(timings.length, 20);
    assert(timings.every(row => row.dispatch >= 0 && row.dispatch <= row.menu));
    const rank = Math.ceil(timings.length * 0.95) - 1;
    const dispatch = timings.map(row => row.dispatch).sort((a, b) => a - b)[rank];
    console.log(`${process.platform}-${process.arch} menu dispatch only P95=${dispatch.toFixed(1)}ms`);
    for (const [name, target] of [['menu', 100], ['restore', 500]]) {
      const samples = timings.map(row => row[name]).sort((a, b) => a - b);
      assert(samples.every(ms => Number.isFinite(ms) && ms > 0));
      const p95 = samples[rank];
      console.log(`${process.platform}-${process.arch} warm ${name} n=${samples.length} P95=${p95.toFixed(1)}ms ` +
        `(${p95 <= target ? 'within' : 'above'} ${target}ms target)`);
    }
  }
  assert.equal((await serviceStatus({ directory })).instanceId, info.instanceId);
  assert.equal((await call('jobs.show', { jobId })).outcome, 'saved');
  assert.equal(reports.length, mixed ? 1 : 0, 'the test shell must not consume the shared daily report');
  if (mixed) {
    assert.equal(reports[0].entry, values.first === 'cli' ? 'cli' : 'portal');
    assert.deepEqual(await cli.command('telemetry'), await call('telemetry.status'));
    const final = await cli.command('jobs', 'watch', jobId);
    assert.equal(final.id, jobId);
    assert.equal(final.outcome, 'saved');
    assert.equal((await cli.command('status')).instanceId, info.instanceId);
    console.log(`${values.first} first: installed CLI, native App and browser followed one job, including after App exit.`);
  }
  console.log('Native shell: offline recovery, Portal, tray, single instance, job tracking, session launch and independent exit passed.');
} finally {
  gate.resolve();
  if (app?.pid && app.exitCode === null && !app.signalCode) {
    const exit = once(app, 'exit');
    app.kill();
    await exit;
  }
  await browser?.close();
  await server?.close();
  if (standaloneExe) await rm(standaloneExe, { force: true });
  await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
