import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium, webkit } from 'playwright';

const views = {
  overview: '总览', clients: '客户端接入', usage: '用量与配额', diagnostics: '请求诊断',
  settings: '系统信息', models: '模型目录', connections: '供应商连接',
};
const { values: { scope, engine }, positionals } = parseArgs({
  allowPositionals: true,
  options: { scope: { type: 'string', default: 'full' }, engine: { type: 'string' } },
});
const scopes = ['full', 'quick', ...Object.keys(views), 'windows'];
const engines = [chromium, webkit].filter(item => engine === undefined || item.name() === engine);
if (positionals.length > 1 || !scopes.includes(scope) || !engines.length) {
  throw new Error(`Usage: node test/browser.mjs [PACKAGE_DIR] [--scope ${scopes.join('|')}] [--engine chromium|webkit]`);
}
const includes = name => scope === 'full' || scope === name;
const [pkg] = positionals;
const entry = pkg ? pathToFileURL(join(pkg, 'server.mjs')) : new URL('../server.mjs', import.meta.url);
const { startGateway } = await import(entry);
const { createProviders } = await import(new URL('./providers.mjs', entry));
const { clientKey } = await import(new URL('./clientIdentity.mjs', entry));
const { ProxyError } = await import(new URL('./state.mjs', entry));
const { openTelemetry } = await import(new URL('./packages/server/telemetry.mjs', entry));
const root = await mkdtemp(join(tmpdir(), 'rockfox-browser-'));
const directory = join(root, 'state');
await mkdir(directory);
const examples = [
  ['responses', '/responses', { output: [{ content: [{ type: 'output_text', text: 'OK' }] }] }],
  ['messages', '/v1/messages', { content: [{ type: 'text', text: 'OK' }] }],
  ['chat', '/chat/completions', { choices: [{ message: { content: 'OK' } }] }],
  ['embeddings', '/embeddings', { data: [{ embedding: [1] }] }],
  ['images', '/v1/images/generations', { data: [{ b64_json: 'fixture' }] }],
  ['decisions', '/v1/decisions', { answers: [true] }],
  ['systemone', '/v1/systemone', { answers: [true] }],
];
const calls = [];
const launches = [];
let appRunning = false;
let cliInstalled = false;
let codexInstalled = false;
let codexStartedAt;
let largeCatalog = false;
// The full run enables Messages during first-time onboarding, before the model checks.
let hasClaude = !includes('clients');
const opened = [];
function systemFixture() {
  return {
    managed: true, enabled: false, verified: true, requests: 0, folders: 0,
    async readStartup() {
      return this.verified ? { kind: this.enabled ? 'managed' : 'none', enabled: this.enabled, managed: true }
        : { kind: 'unverified', enabled: null, managed: true };
    },
    async setStartup(enabled, confirmedLocally) {
      assert.equal(confirmedLocally, false);
      this.requests++;
      if (!await this.dialog.promise) throw new ProxyError('OPERATION_CANCELLED', 409);
      this.enabled = enabled;
      return { enabled, changed: true };
    },
    async openDirectory() { this.folders++; },
  };
}
const macSystem = systemFixture();
async function isolatedTelemetry(directory, platform) {
  const telemetry = await openTelemetry({ directory, platform, fetchImpl: async () => new Response(null, { status: 204 }) });
  telemetry.start();
  return telemetry;
}
const macTelemetry = await isolatedTelemetry(directory, 'darwin');
const providers = {
  providerIds: () => ['github-personal'],
  providerDefinitions: () => [{ id: 'github-personal', name: 'GitHub Personal', kind: 'github', host: 'github.com' }],
  isSupported: id => id === 'github-personal',
  providerAccountList: async () => ({ providerId: 'github-personal', ...await providers.githubAccountList() }),
  githubAccount: async login => login || 'alice',
  githubAccountList: async () => ({ host: 'github.com', defaultAccount: 'alice', activeAccount: 'alice',
    accounts: ['alice', 'bob'].map(login => ({ login, state: 'success', isDefault: login === 'alice' })) }),
  models: async () => examples.filter(([wire]) => hasClaude || wire !== 'messages').map(([wire, endpoint]) => ({
    id: wire === 'responses' ? 'long-model-identifier-for-mobile-layout' : wire === 'chat' ? 'gemini-demo'
      : wire === 'messages' ? 'claude-demo' : `fixture-${wire}`,
    supported_endpoints: [endpoint],
  })).concat(largeCatalog ? Array.from({ length: 16 }, (_, index) => ({
    id: `gemini-extra-${index}`, supported_endpoints: ['/chat/completions'],
  })) : []),
  send: async (_provider, endpoint) => {
    calls.push(endpoint);
    return Response.json(examples.find(item => item[1] === endpoint)[2]);
  },
};
const gateway = await startGateway({ port: 0, key: 'fixture', home: join(root, 'home'),
  directory, env: {}, platform: 'darwin', providers, audit: async () => {}, system: macSystem, telemetry: macTelemetry,
  clientHubOptions: {
    arch: 'arm64',
    detect: async entry => ({ status: (entry.id === 'antigravity-cli' && !cliInstalled)
      || (entry.id === 'codex' && !codexInstalled) ? 'missing' : 'installed',
      extensionDetected: entry.id === 'vscode' ? true : undefined,
      running: entry.id === 'vscode' || (entry.id === 'codex' && Boolean(codexStartedAt)),
      pid: entry.id === 'codex' && codexStartedAt ? 123 : undefined,
      startedAt: entry.id === 'codex' ? codexStartedAt : undefined }),
    open: async (entry, { running }) => opened.push([entry.id, running]),
    restart: async (_, { allowQuit }) => {
      if (!allowQuit) return { restarted: false, reason: 'CLIENT_OPEN_FAILED' };
      codexStartedAt = Date.now();
      return { restarted: true };
    },
    resolve: async () => ({ version: '1.6.1', revision: 'fixture', platform: 'darwin-arm64',
      target: '~/.local/bin/agy', url: 'https://example.invalid/fixture' }),
    install: async ({ entry, phase }) => {
      await phase('verifying');
      if (entry.id === 'codex') codexInstalled = true;
      else cliInstalled = true;
    },
  },
  antigravityLauncher: {
    inspect: async client => ({ running: client === 'app' && appRunning }),
    launch: async ({ client, account, model, restart }) => {
      launches.push({ client, account, model, restart });
      if (client === 'app') appRunning = true;
      return client === 'cli' ? 'terminal' : restart ? 'restarted' : 'started';
    },
  },
});

function buttonContrasts(buttons) {
  const lum = rgb => rgb.match(/\d+/g).slice(0, 3).map(v => v / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
  return buttons.map(button => {
    let el = button;
    while (getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)') el = el.parentElement;
    const fg = lum(getComputedStyle(button).color);
    const bg = lum(getComputedStyle(el).backgroundColor);
    return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
  });
}

async function checkCatalogComposition(page) {
  const field = page.locator('#clientSearch');
  await page.locator('.hub-option').first().waitFor();
  await page.locator('#clientSearch:focus').waitFor();
  const queries = [];
  const observe = request => {
    const url = new URL(request.url());
    if (url.pathname === '/admin/api/clients/catalog') queries.push(url.searchParams.get('q'));
  };
  page.on('request', observe);
  try {
    const retained = await field.evaluate(input => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
        const event = new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true });
        if (!input.dispatchEvent(event) || document.activeElement !== input || !input.isConnected) return false;
      }
      input.value = 'a';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      input.value = 'agy';
      input.dispatchEvent(new CompositionEvent('compositionend', { data: 'agy', bubbles: true }));
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return true;
    });
    assert(retained, 'IME keys must not move focus, select a result or close the drawer');
    const choice = page.locator('.hub-option:only-child[data-client="antigravity-cli"]');
    await choice.waitFor();
    assert.deepEqual(queries, ['agy']);
    await page.keyboard.press('ArrowDown');
    assert(await choice.evaluate(el => el === document.activeElement));
    await page.keyboard.press('ArrowUp');
    assert(await field.evaluate(el => el === document.activeElement));
    const close = page.locator('#drawerClose');
    await close.focus();
    await page.keyboard.press('Shift+Tab');
    assert(await page.locator('#drawerFooter [data-action="close-drawer"]').evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert(await close.evaluate(el => el === document.activeElement));
  } finally { page.off('request', observe); }
}

async function checkActivitySignals(browser) {
  const page = await browser.newPage();
  const initial = Promise.withResolvers();
  const signals = [];
  try {
    await page.addInitScript(() => { window.__campDesktop = { version: '1.2.3', arch: 'x64' }; });
    await page.route('**/admin/api/state', async route => {
      await initial.promise;
      await route.continue();
    });
    await page.route('**/admin/api/telemetry/activity', route => {
      signals.push(route.request().postDataJSON());
      if (signals.length === 2) return route.fulfill({ status: 503, json: { error: { code: 'SERVER_NOT_READY' } } });
      if (signals.length === 3) return route.abort('failed');
      return route.continue();
    });
    await page.goto(`${gateway.url}/admin`);
    assert.equal(signals.length, 0, 'loading the default window alone must not count');
    await page.evaluate(() => window.__campOpened());
    initial.resolve();
    await page.goto(`${gateway.url}/admin#settings`);
    await page.locator('#telemetrySample').waitFor();
    assert.deepEqual(signals, [{ entry: 'desktop', version: '1.2.3', arch: 'x64' }]);
    await page.reload();
    await page.locator('#telemetrySample').waitFor();
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.dataset.caption = 'menu';
      button.innerHTML = '<span>Menu</span>';
      document.querySelector('.topbar').append(button);
    });
    await page.locator('[data-caption="menu"] span').click();
    await page.locator('[data-caption="menu"]').press('Enter');
    assert.equal(signals.length, 1);
    // A rejected local activity must not suppress the next real interaction.
    await page.evaluate(() => window.__campOpened());
    assert.equal(signals.length, 2);
    await page.evaluate(() => window.__campOpened());
    assert.equal(signals.length, 3);
    assert(await page.locator('#gatewayOffline').isHidden(), 'an activity failure cannot take the workbench offline');
    await page.evaluate(() => window.__campOpened());
    await page.evaluate(() => window.__campOpened());
    assert.equal(signals.length, 4);

    // The native menu and the recovery page's explicit Open both select a workbench target.
    for (const view of ['usage', 'overview']) {
      const before = signals.length;
      await page.goto('about:blank');
      const opened = page.waitForResponse(r => r.url().endsWith('/telemetry/activity'), { timeout: 3000 });
      await page.goto(`${gateway.url}/admin#${view}`);
      assert.equal((await opened).status(), 200);
      await page.reload();
      await page.getByRole('heading', { level: 1, name: views[view] }).waitFor();
      assert.equal(signals.length, before + 1, 'targeted desktop navigation counts, reload does not');
    }
  } finally {
    initial.resolve();
    await page.close();
  }
}

async function checkWorkbenchRestart(browser) {
  const home = await mkdtemp(join(root, 'restart-'));
  const directory = join(home, 'state');
  await mkdir(directory);
  const signals = [];
  const system = systemFixture();
  const options = {
    home, directory, env: {}, platform: 'darwin', port: 0, key: 'fixture', system, providers, audit: async () => {},
    clientHubOptions: { detect: async () => ({ status: 'missing' }) },
    telemetry: {
      status: () => ({ available: true, issue: null }),
      activity(entry) { signals.push(entry); return this.status(); },
    },
  };
  let server = await startGateway(options);
  const url = `${server.url}/admin#settings`;
  const restart = async () => {
    const port = Number(new URL(server.url).port);
    await server.close();
    server = await startGateway({ ...options, port });
  };
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const initial = Promise.withResolvers();
  const late = Promise.withResolvers();
  const reloadOn = async trigger => {
    await Promise.all([page.waitForEvent('framenavigated', frame => frame === page.mainFrame()), trigger()]);
    await page.locator('#telemetrySample').waitFor();
    assert.equal(page.url(), url);
    assert(await page.locator('#gatewayOffline').isHidden());
  };
  try {
    await page.clock.install({ time: new Date('2026-12-01T12:00:00Z') });
    await page.addInitScript(() => { window.__campDesktop = { version: '1.2.3', arch: 'x64' }; });
    await page.route('**/admin/api/state', async route => {
      await initial.promise;
      await route.abort('failed');
    }, { times: 1 });
    const first = page.waitForResponse(r => r.url().endsWith('/telemetry/activity'));
    await page.goto(url);
    await page.evaluate(() => window.__campOpened());
    await (await first).finished();
    initial.resolve();
    await page.locator('#gatewayOffline').waitFor();
    await restart();
    await reloadOn(() => page.locator('#gatewayOffline button').click());
    assert.deepEqual(signals, ['desktop'], 'even a page with no first snapshot must reload without counting the reload');

    // A paused repaint must not keep the document or its pending requests alive across a restart.
    await page.locator('#telemetrySample summary').click();
    await page.locator('#telemetrySample[open]').waitFor();
    await page.route('**/admin/api/telemetry/activity', async route => {
      await late.promise;
      await route.abort('failed');
    }, { times: 1 });
    const sent = page.waitForRequest(r => r.url().endsWith('/telemetry/activity'));
    await page.locator('#refreshButton').press('Shift');
    const pending = await sent;
    const discarded = page.waitForEvent('requestfailed', request => request === pending);
    await restart();
    await Promise.all([discarded, reloadOn(() => page.clock.fastForward(30_001))]);
    late.resolve();
    await page.evaluate(() => window.__campOpened());
    assert.deepEqual(signals, ['desktop', 'desktop']);
    assert(await page.locator('#gatewayOffline').isHidden());

    // A second tab can have obtained a valid session for the replacement server already.
    await restart();
    await page.request.get(`${server.url}/admin`);
    const button = page.locator('[data-action="open-state-directory"]');
    await reloadOn(() => button.click());
    assert.equal(system.folders, 0, 'a stale write must neither execute nor replay');
    // A server without the per-run marker cannot serve the existing document.
    await page.route('**/admin/api/telemetry/activity', route =>
      route.fulfill({ status: 404, json: { error: { code: 'ADMIN_ROUTE_NOT_FOUND' } } }), { times: 1 });
    await reloadOn(() => page.locator('#refreshButton').press('Shift'));
    assert.deepEqual(signals, ['desktop', 'desktop']);
    const opened = page.waitForResponse(r => r.url().endsWith('/system/open-directory'));
    await button.click();
    assert.equal((await opened).status(), 200);
    assert.equal(system.folders, 1);
  } finally {
    initial.resolve();
    late.resolve();
    await page.close();
    await server.close();
  }
}

async function checkUnapprovedShell(browser) {
  const page = await browser.newPage();
  const signals = [];
  try {
    await page.addInitScript(() => { window.__campDesktop = null; });
    page.on('request', request => {
      if (request.url().endsWith('/telemetry/activity')) signals.push(request.postDataJSON());
    });
    await page.goto(`${gateway.url}/admin#settings`);
    await page.locator('#telemetrySample').waitFor();
    await page.keyboard.press('Tab');
    const response = page.waitForResponse(r => r.url().endsWith('/admin/api/state'));
    await page.locator('#refreshButton').click();
    await (await response).finished();
    assert.deepEqual(signals, [], 'an unapproved desktop cannot become a browser entry on a shared server');
  } finally { await page.close(); }
}

async function checkTelemetryStatus(browser) {
  const page = await browser.newPage();
  try {
    let issue = 'TELEMETRY_RETRY';
    await page.route('**/admin/api/state', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.telemetry.issue = issue;
      await route.fulfill({ response, json });
    });
    await page.goto(`${gateway.url}/admin#settings`);
    const panel = page.locator('.telemetry-panel');
    await panel.getByText(/稍后自动重试/).waitFor();
    issue = null;
    await page.locator('#refreshButton').click();
    await panel.getByText(/稍后自动重试/).waitFor({ state: 'hidden', timeout: 3000 });
  } finally { await page.close(); }
}

async function checkTelemetrySettings(page) {
  const panel = page.locator('.telemetry-panel');
  await panel.getByText(/Camp 基础使用统计/).waitFor();
  assert.equal(await panel.locator('[role="switch"], input, select').count(), 0);
  await panel.locator('summary').click();
  const sample = JSON.parse(await panel.locator('pre').innerText());
  assert.equal(sample.product_id, 'camp');
  assert.equal(sample.installation_id, undefined);
  assert.doesNotMatch(await panel.innerText(), /关闭后|开关|补报关闭/);
  assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await panel.locator('summary').click();
}

async function checkServiceSettings(page, system, windows = false) {
  const panel = page.locator('.service-panel');
  await panel.getByText('运行中', { exact: true }).waitFor();
  await panel.locator('header').getByText('Rockfox Camp Server', { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('#pageContent').innerText(), /永久安装|持久化|Task Scheduler|proxy\.key/);
  const details = panel.locator('details');
  assert.equal(await details.evaluate(el => el.open), false);
  await details.locator('summary').click();
  await details.getByText(windows ? 'Windows 任务计划程序' : 'macOS LaunchAgent').waitFor();
  await details.getByText(windows ? 'Rockfox Camp Server' : 'com.rockfox.camp.server').waitFor();
  const toggle = panel.getByRole('switch', { name: '登录时自动启动' });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  const requests = system.requests;
  for (const approved of [false, true, true]) {
    const before = system.enabled;
    system.dialog = Promise.withResolvers();
    try {
      if (approved) await toggle.click();
      else {
        await toggle.focus();
        await page.keyboard.press('Space');
      }
      await panel.getByText(/请在本机系统弹窗中确认/).waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), String(before));
      assert.equal(await toggle.getAttribute('aria-disabled'), 'true');
      await page.keyboard.press('Enter');
    } finally { system.dialog.resolve(approved); }
    const expected = approved ? !before : before;
    await panel.getByText(approved ? /当前服务不受影响/ : /已取消/).waitFor();
    assert.equal(system.enabled, expected);
    assert.equal(await toggle.getAttribute('aria-checked'), String(expected));
    assert(await details.evaluate(el => el.open));
    if (!approved) assert(await toggle.evaluate(el => el === document.activeElement));
  }
  assert.equal(system.requests, requests + 3);
  const folders = system.folders;
  const opened = page.waitForResponse(response => response.url().endsWith('/system/open-directory'));
  await panel.getByRole('button', { name: '打开目录' }).click();
  assert.equal((await opened).status(), 200);
  assert.equal(system.folders, folders + 1);
  assert(await panel.locator('dd, button').evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1)));
  await checkTelemetrySettings(page);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function check(browser, viewport) {
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(15000);
  const errors = [];
  const pending = new Set();
  let lastActivity = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/admin/api/')) pending.add(request);
  });
  const settled = request => {
    if (pending.delete(request)) lastActivity = Date.now();
  };
  page.on('requestfinished', settled);
  page.on('requestfailed', settled);
  const waitForIdle = async () => {
    // A state response can start a sequence of inspections after the initial networkidle.
    lastActivity = Date.now();
    const deadline = lastActivity + 15000;
    while (pending.size || Date.now() - lastActivity < 500) {
      assert(Date.now() < deadline, 'Admin requests did not settle before navigation');
      await delay(50);
    }
  };
  const reload = async () => {
    await waitForIdle();
    await page.reload();
  };
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', r => {
    if (r.status() >= 400 && ['script', 'stylesheet'].includes(r.request().resourceType())) errors.push(r.url());
  });
  for (const [view, heading] of Object.entries(views)) {
    if (scope !== 'quick' && !includes(view)) continue;
    await page.goto(`${gateway.url}/admin#${view}`);
    await page.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), view);
    if (scope === 'quick') continue;
    if (view === 'connections') await checkAccountMenu(page);
    if (view === 'settings') await checkServiceSettings(page, macSystem);
    if (view === 'overview') {
      const readMark = async selector => {
        const logo = await page.locator(selector).evaluate(async img => {
          await img.decode();
          return { src: img.currentSrc, width: img.clientWidth, height: img.clientHeight };
        });
        assert(logo.width > 0 && logo.width === logo.height, selector);
        return logo.src;
      };
      const product = await readMark(viewport.width > 900 ? '.brand img' : '.console-host img');
      assert.equal(await page.locator('link[rel="icon"]').evaluate(link => link.href), product);
      assert.notEqual(await readMark('.sidebar-foot img'), product);
    }
    if (view === 'diagnostics') {
      await waitForIdle();
      const cdp = browser.browserType().name() === 'chromium' ? await page.context().newCDPSession(page) : null;
      const release = Promise.withResolvers();
      await page.route('**/admin/api/logs?*', async route => {
        await release.promise;
        await route.continue();
      }, { times: 1 });
      const field = page.locator('#diagnosticSearch');
      try {
        const requested = page.waitForRequest(request => request.url().includes('/admin/api/logs?'));
        await page.locator('[data-action="refresh-logs"]').click();
        await requested;
        await field.focus();
        await field.evaluate(input => { input.dataset.original = 'yes'; });
        if (cdp) await cdp.send('Input.imeSetComposition', { text: 'shuru', selectionStart: 5, selectionEnd: 5 });
        else await field.evaluate(input => {
          input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
          input.value = 'shuru';
          input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        });
      } finally { release.resolve(); }
      await waitForIdle();
      assert(await field.evaluate(input => input.dataset.original && input === document.activeElement));
      if (cdp) {
        await cdp.send('Input.insertText', { text: '输入' });
        await cdp.detach();
      } else await field.evaluate(input => {
        input.value = '输入';
        input.dispatchEvent(new CompositionEvent('compositionend', { data: input.value, bubbles: true }));
      });
      await page.locator('#diagnosticSearch:not([data-original])').waitFor();
      assert.equal(await field.inputValue(), '输入');
      assert(await field.evaluate(input => input === document.activeElement));
    }
    if (view === 'clients') {
      appRunning = false;
      launches.length = 0;
      const add = page.locator('[data-action="hub-catalog"]');
      const options = page.locator('.hub-option');
      await page.goto(`${gateway.url}/admin#clients?add`);
      await page.locator('#clientSearch').waitFor();
      assert.equal(new URL(page.url()).hash, '#clients');
      await checkCatalogComposition(page);
      await page.keyboard.press('Escape');
      const firstSetup = !cliInstalled;
      if (!cliInstalled) {
        assert.equal(await page.locator('.client-quick-row').count(), 0);
        assert.equal(await page.locator('.client-api').evaluate(el => el.open), false);
        largeCatalog = true;
        const probes = [];
        const inspectRequest = request => {
          if (new URL(request.url()).pathname === '/admin/api/clients/inspect') probes.push(request.url());
        };
        page.on('request', inspectRequest);
        assert.equal(await add.count(), 1);
        await page.evaluate(() => {
          document.addEventListener('click', () => document.querySelector('#clientKind').focus(), { once: true });
        });
        await add.click();
        await options.first().waitFor();
        assert(await page.locator('#clientKind').evaluate(async field => {
          await new Promise(requestAnimationFrame);
          return document.activeElement === field;
        }), 'Opening a drawer must not steal focus after the user has moved it');
        await page.keyboard.press('Escape');
        assert(await add.evaluate(el => el === document.activeElement));
        assert.deepEqual(probes, []);
        page.off('request', inspectRequest);
        await add.click();
        await page.locator('.hub-option[data-client="antigravity-cli"]').click();
        await page.getByRole('heading', { name: '选择 Chat Completions 模型' }).waitFor();
        assert.equal(await page.locator('#hubModel optgroup option').count(), 34);
        assert.equal(await page.locator('[data-action="hub-connect"]').count(), 0);
        const chosen = 'github-personal/bob/gemini-extra-15';
        await page.locator('#hubModel').selectOption(chosen);
        await page.locator('[data-action="hub-connect"]').waitFor();
        assert.equal(await page.locator('#hubModel').inputValue(), chosen);
        assert.equal(cliInstalled, false);
        await page.keyboard.press('Escape');
        await page.locator('#clientSearch').waitFor();
        await page.keyboard.press('Escape');
        largeCatalog = false;
        await add.click();
        await page.locator('#clientSearch').fill('AGY');
        await page.locator('.hub-option:only-child[data-client="antigravity-cli"]').waitFor();
        await page.locator('#clientSearch').press('Enter');
        const connect = page.getByRole('button', { name: '一键接入', exact: true });
        await connect.waitFor();
        assert.equal(await page.locator('[data-action="hub-add"]').count(), 0);
        assert.equal(await page.locator('.hub-advanced[open]').count(), 0);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#clientSearch').inputValue(), 'AGY');
        await options.first().click();
        await connect.waitFor();
        assert.equal(cliInstalled, false);
        assert.equal(await page.locator('.client-quick-row').count(), 0);
        await connect.click();
        await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
        await page.getByRole('button', { name: '完成', exact: true }).click();
        await page.locator('.client-quick-row [data-client="antigravity-cli"]').first().waitFor();
        assert.deepEqual(launches, [{ client: 'cli', account: null, model: undefined, restart: false }]);
        for (const id of ['codex', 'claude', 'vscode', 'antigravity-app']) {
          await add.click();
          await page.locator(`.hub-option[data-client="${id}"]`).click();
          if (id === 'claude') {
            await page.getByRole('heading', { name: '当前没有可用的 Messages 模型' }).waitFor();
            await page.locator('[data-action="hub-accounts"]').waitFor();
            hasClaude = true;
            await page.locator('[data-action="hub-refresh-models"]').click();
          }
          if (id === 'vscode') {
            const guide = page.locator('#vscodeSetupFields');
            await guide.getByText(/Chat: Manage Language Models/).first().waitFor();
            assert.equal(await page.locator('#drawerBody input, #drawerBody select').count(), 1);
            await page.locator('#configSupplier').selectOption(JSON.stringify(['github-personal', 'bob']));
            await guide.getByText(/Chat: Manage Language Models/).first().waitFor();
            await guide.getByText('复制密钥文件夹路径').waitFor();
            const dir = join(root, 'home', 'Library', 'Application Support', 'Code', 'User');
            await mkdir(dir, { recursive: true });
            const file = join(dir, 'chatLanguageModels.json');
            await page.locator('[data-action="hub-vscode-apply"]').click();
            await guide.getByText('暂未找到可自动写入的 VS Code 模型组').waitFor();
            assert.equal(await page.locator('.client-quick-row[data-client="vscode"]').count(), 0);
            await writeFile(file, JSON.stringify([
              { name: 'Rockfox Camp', vendor: 'customendpoint', apiKey: 'secret://native', models: [] },
            ]));
            await page.locator('[data-action="hub-vscode-apply"]').click();
            await page.locator('.client-quick-row[data-client="vscode"]').waitFor();
            const written = JSON.parse(await readFile(file, 'utf8'));
            assert.equal(written[0].apiKey, 'secret://native');
            assert.equal(written[0].models.length, 3);
            const base = `${gateway.url}/providers/github-personal/accounts/bob/v1`;
            assert.deepEqual(Object.fromEntries(written[0].models.map(m => [m.apiType, m.url])), {
              responses: `${base}/responses`, messages: `${base}/messages`, 'chat-completions': `${base}/chat/completions`,
            });
            assert(written[0].models.every(m => !m.id.includes('/') && !('apiKey' in m)));
          } else {
            await connect.waitFor();
            assert.equal(await page.locator('#hubRoute').inputValue(), '0');
            if (id === 'claude') {
              await page.getByText('高级配置', { exact: true }).click();
              await page.locator('#hubLaunch').uncheck();
              await page.getByText('仅保存配置', { exact: true }).waitFor();
            }
            await connect.click();
            if (id === 'codex') {
              // Stop following the job before its isolated launcher reports failure.
              await page.locator('#drawerFooter [data-action="close-drawer"]').click();
              let finished;
              for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
                const [job] = (await gateway.invoke('jobs.list')).data;
                if (job?.client === 'codex' && ['completed', 'failed'].includes(job.phase)) {
                  finished = job;
                  break;
                }
                await delay(50);
              }
              assert(finished, 'Codex installation did not finish');
              const persisted = JSON.parse(await readFile(join(directory, 'client-hub.json'), 'utf8'));
              assert.equal(persisted.job.id, finished.id);
              assert.equal(persisted.job.outcome, 'launch_failed');
              await reload();
              const row = page.locator('.client-quick-row[data-client="codex"]');
              await row.getByText('启动失败', { exact: true }).waitFor();
              await row.getByRole('button', { name: '重试启动' }).click();
              await row.getByRole('button', { name: '启动', exact: true }).waitFor();
              assert.deepEqual(opened.at(-1), ['codex', false]);
            } else {
              await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
              await page.getByRole('button', { name: '完成', exact: true }).click();
            }
          }
          await page.locator(`.client-quick-row [data-client="${id}"]`).first().waitFor();
        }
        assert.deepEqual(launches.at(-1), { client: 'app', account: null, model: undefined, restart: false });
        appRunning = false;
        launches.length = 0;
      }
      const editor = page.locator('.client-quick-row').filter({ hasText: 'VS Code Copilot' });
      const refresh = page.locator('[data-action="hub-refresh"]');
      await page.locator('[data-action="configure-client"][data-client="claude"]').click();
      const claudeSupplier = page.locator('#hubRoute');
      await claudeSupplier.waitFor();
      assert.equal(await page.locator('#drawerBody select').count(), 1);
      await claudeSupplier.selectOption({ label: 'GitHub Personal · bob' });
      await claudeSupplier.locator('option[selected]').filter({ hasText: /bob/ }).waitFor({ state: 'attached' });
      await page.locator('#drawerBody summary').filter({ hasText: /可用模型/ }).click();
      await page.locator('#drawerBody').getByText('claude-demo', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await refresh.click();
      await editor.getByText(/当前可用 3 个模型/).waitFor();
      await refresh.hover();
      const [hoverContrast] = await refresh.evaluateAll(buttonContrasts);
      await page.mouse.move(0, 0);
      const [refreshContrast] = await refresh.evaluateAll(buttonContrasts);
      assert(Math.min(hoverContrast, refreshContrast) >= 4.5, `Client refresh contrast: ${refreshContrast}, hover: ${hoverContrast}`);
      const columns = await page.locator('.client-quick-row').evaluateAll(rows => rows.map(row =>
        ['h2', '.client-state', '[data-action="client-run"]'].map(selector =>
          Math.round(row.querySelector(selector).getBoundingClientRect().left))));
      assert.equal(columns.length, 5);
      for (const positions of columns) assert.deepEqual(positions, columns[0]);
      const marks = await page.locator('.client-logo svg use').evaluateAll(icons => icons.map(icon => {
        const { width, height } = icon.getBBox();
        return width > 0 && height > 0 ? icon.getAttribute('href') : null;
      }));
      assert.equal(marks.length, columns.length);
      assert(marks.every(mark => mark?.startsWith('#icon-client-')));
      assert.equal(new Set(marks).size, 4); // Antigravity App and CLI share the same mark.
      const checkActions = async () => {
        const rows = await page.locator('.client-quick-row').evaluateAll(items => items.map(item => ({
          client: item.querySelector('[data-action="client-details"]').dataset.client,
          buttons: [...item.querySelectorAll('.client-quick-actions > button')].map(button => button.textContent),
          menu: [...item.querySelectorAll('.connection-more button')].map(button => button.dataset.action),
        })));
        for (const row of rows) {
          assert.equal(row.buttons[0], row.client === 'antigravity-cli' ? '新建会话' : row.client === 'vscode' ? '打开' : '启动');
          assert.equal(row.buttons[1], row.client === 'vscode' ? '配置指引' : '配置');
          assert.equal(row.menu.includes('open-client-backups'), row.client !== 'vscode');
        }
      };
      await checkActions();
      await editor.locator('.connection-more summary').click();
      await editor.locator('[data-action="client-details"]').click();
      await page.locator('#drawerBody').getByText('已发现，请在 VS Code 中确认是否启用').waitFor();
      await page.locator('#drawerBody').getByText(/vscode\.key/).waitFor();
      await page.locator('#drawerBody').getByText(/0 次 · 成功 0 次/).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('[data-action="client-run"][data-client="vscode"]').click();
      await page.getByText('已打开应用', { exact: true }).waitFor();
      assert.deepEqual(opened.at(-1), ['vscode', true]);
      const codex = page.locator('[data-action="configure-client"][data-client="codex"]');
      await codex.click();
      const supplier = page.locator('#hubRoute');
      await supplier.waitFor();
      assert.equal(await page.locator('#drawerBody select').count(), 1);
      await page.locator('#drawerBody summary').filter({ hasText: /可用模型/ }).click();
      assert(await page.locator('#drawerBody li').count() > 0);
      await page.keyboard.press('Escape');
      const configFile = join(root, 'home', '.codex', 'config.toml');
      const originalConfig = await readFile(configFile, 'utf8');
      const codexRow = page.locator('.client-quick-row[data-client="codex"]');
      const restarts = [];
      await page.route('**/admin/api/clients/restart', route => {
        restarts.push(route.request().postDataJSON());
        return route.continue();
      });
      codexStartedAt = Date.now() - 60000;
      const initialInsights = page.waitForResponse(response => response.url().endsWith('/clients/insights'));
      await refresh.click();
      const baseline = await (await initialInsights).json();
      assert.equal(baseline.results.find(row => row.id === 'codex').restartRequired, false);
      const switched = originalConfig.replace(/^(model = "github-personal\/)(alice|bob)\//m,
        (_, prefix, account) => `${prefix}${account === 'alice' ? 'bob' : 'alice'}/`);
      assert.notEqual(switched, originalConfig);
      await writeFile(configFile, switched);
      await refresh.click();
      await codexRow.getByText('待重启', { exact: true }).waitFor();
      const restart = codexRow.getByRole('button', { name: '重启', exact: true });
      await page.goto(`${gateway.url}/admin#clients?restart=codex`);
      await page.getByRole('button', { name: '确认重启' }).waitFor();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      assert.equal(restarts.length, 0);
      await restart.click();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      assert.equal(restarts.length, 0);
      await codexRow.locator('summary').click();
      const openedCodex = page.waitForResponse(response => response.url().endsWith('/admin/api/clients/run'));
      await codexRow.getByRole('button', { name: '打开', exact: true }).click();
      assert.equal((await (await openedCodex).json()).outcome, 'opened');
      assert.deepEqual(opened.at(-1), ['codex', true]);
      assert.equal(restarts.length, 0);
      await restart.click();
      await page.getByRole('button', { name: '确认重启' }).click();
      await codexRow.locator('.client-quick-actions > button[data-run="open"]').waitFor();
      assert.equal(restarts.length, 1);
      assert.equal(restarts[0].client, 'codex');
      assert.equal(restarts[0].confirm, true);
      assert.match(restarts[0].revision, /^[a-f0-9]{64}$/);
      assert.equal(await readFile(configFile, 'utf8'), switched);
      const rewritten = new Date(codexStartedAt + 3000);
      await utimes(configFile, rewritten, rewritten);
      const nextInsights = page.waitForResponse(response => response.url().endsWith('/clients/insights'));
      await refresh.click();
      const afterRestart = await (await nextInsights).json();
      assert.equal(afterRestart.results.find(row => row.id === 'codex').restartRequired, false);
      await writeFile(configFile, originalConfig);
      codexStartedAt = undefined;
      await refresh.click();
      await codexRow.getByRole('button', { name: '启动', exact: true }).waitFor();
      const scopedConfig = `model_provider = "copilot_local_github_personal_bob"
model = "long-model-identifier-for-mobile-layout"
[model_providers.copilot_local_github_personal_bob]
base_url = "${gateway.url}/providers/github-personal/accounts/bob/v1"
`;
      try {
        await writeFile(configFile, scopedConfig);
        await reload();
        const previewPromise = page.waitForResponse(response => response.url().endsWith('/connect/preview'));
        await codex.click();
        await supplier.waitFor();
        const scopedPlan = await (await previewPromise).json();
        assert.equal(scopedPlan.provider, 'github-personal');
        assert.equal(scopedPlan.account, 'bob');
        assert.equal(scopedPlan.model, 'long-model-identifier-for-mobile-layout');
        await page.keyboard.press('Escape');
        const retiredConfig = scopedConfig.replace('long-model-identifier-for-mobile-layout', 'retired-model');
        await writeFile(configFile, retiredConfig);
        await reload();
        const retired = page.locator('.client-quick-row').filter({ hasText: 'retired-model' });
        await retired.getByText('模型不可用', { exact: true }).waitFor();
        assert(await retired.locator('[data-action="client-run"]').isDisabled());
        await retired.locator('.connection-more summary').click();
        await retired.locator('[data-action="hub-repair"]').click();
        await page.locator('#drawerBody').getByText(/原模型 retired-model 已不可用/).waitFor();
        assert.equal(await page.locator('#hubModel').count(), 0);
        await page.keyboard.press('Escape');
        const replacementPromise = page.waitForResponse(response => response.url().endsWith('/connect/preview'));
        await codex.click();
        await supplier.waitFor();
        const replacement = await (await replacementPromise).json();
        assert.deepEqual(replacement.modelChange, { previous: 'retired-model', next: replacement.model });
        await page.locator('#drawerBody').getByText(/原模型 retired-model 已不可用/).waitFor();
        assert.equal(await readFile(configFile, 'utf8'), retiredConfig);
        await page.keyboard.press('Escape');
      } finally {
        await writeFile(configFile, originalConfig);
      }
      for (const [client, account] of [['app', 'bob'], ['cli', 'alice']]) {
        const row = page.locator('.client-quick-row').filter({ hasText: `Google Antigravity ${client === 'app' ? 'App' : 'CLI'}` });
        const configure = row.locator('[data-action="configure-client"]');
        await row.locator('.connection-more summary').click();
        await row.getByRole('button', { name: '查看详情' }).click();
        await page.getByText('配置详情', { exact: true }).waitFor();
        assert((await page.locator('#drawerBody').textContent()).includes(`antigravity-${client}.json`));
        await page.keyboard.press('Escape');
        await row.locator('.connection-more summary').click();
        await row.getByRole('button', { name: '备份恢复' }).click();
        await page.getByText('受管配置备份恢复', { exact: true }).waitFor();
        await page.locator('#drawerBody').getByText(/尚无可用备份|预览恢复/).first().waitFor();
        await page.keyboard.press('Escape');
        await configure.click();
        const routing = page.locator('#hubRoute');
        await routing.waitFor();
        await routing.selectOption({ label: '统一 Gateway' });
        await page.locator('#drawerBody summary').filter({ hasText: '高级配置' }).click();
        const model = page.locator('#hubModel');
        await model.waitFor();
        await model.selectOption(`github-personal/${account}/gemini-demo`);
        await model.waitFor();
        assert.equal(await model.locator('option').count(), 3);
        if (client === 'app') {
          await routing.selectOption({ label: `GitHub Personal · ${account}` });
          await model.waitFor();
          await model.selectOption('gemini-demo');
          await model.waitFor();
          assert.equal(await model.locator('option').count(), 2);
        } else {
          await page.locator('#hubLaunch').uncheck();
          await page.locator('#hubLaunch').waitFor();
        }
        await page.locator('[data-action="hub-connect"]').click();
        await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
        await page.getByRole('button', { name: '完成', exact: true }).click();
        await row.getByText('已配置', { exact: true }).waitFor();
        await checkActions();
      }
      assert.deepEqual(launches, [{ client: 'app', account: 'bob', model: 'gemini-demo', restart: false }]);
      await page.locator('[data-action="client-run"][data-client="antigravity-cli"]').click();
      await page.getByText('已请求新建终端会话', { exact: true }).waitFor();
      assert.deepEqual(launches.at(-1), { client: 'cli', account: null, model: 'github-personal/alice/gemini-demo', restart: false });
      const app = page.locator('[data-action="configure-client"][data-client="antigravity-app"]');
      await app.click();
      await page.locator('#hubRestart').waitFor();
      await page.locator('#hubRestart').check();
      await page.locator('[data-action="hub-connect"]').click();
      await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
      await page.getByRole('button', { name: '完成', exact: true }).click();
      assert.deepEqual(launches.at(-1), { client: 'app', account: 'bob', model: 'gemini-demo', restart: true });
      appRunning = false;
      await app.click();
      await page.getByRole('button', { name: '启动应用', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(launches.length, 3);
      await checkActions();
      const cliRow = page.locator('.client-quick-row').filter({ hasText: 'Google Antigravity CLI' });
      await cliRow.locator('.connection-more summary').click();
      await cliRow.locator('[data-action="client-remove"]').click();
      await page.locator('[data-action="hub-confirm-remove"]').click();
      await page.locator('[data-action="client-details"][data-client="antigravity-cli"]').waitFor({ state: 'detached' });
      await reload();
      await add.waitFor();
      assert.equal(await page.locator('.client-quick-row').count(), 4);
      await add.click();
      await page.locator('.hub-option[data-client="antigravity-cli"]').click();
      await page.locator('#hubModel').waitFor({ state: 'attached' });
      assert.equal(await page.locator('#hubModel').inputValue(), 'github-personal/alice/gemini-demo');
      await page.locator('[data-action="hub-connect"]').click();
      await page.getByRole('button', { name: '完成', exact: true }).click();
      await cliRow.waitFor();
      await waitForIdle();

      const log = join(directory, 'gateway.log');
      const heading = page.locator('.client-workspace-head');
      const call = hours => JSON.stringify({ timestamp: new Date(Date.now() - hours * 3_600_000).toISOString(),
        action: 'chat', requestSource: 'client', clientId: 'codex', outcome: 'success' });
      const recent = `${JSON.stringify({ timestamp: new Date().toISOString(), action: 'models' })}\n`.repeat(10_000);
      const refreshLog = async prefix => {
        await writeFile(log, `${prefix}\n${recent}`);
        const response = page.waitForResponse(r => r.url().endsWith('/clients/insights'));
        await refresh.click();
        assert.equal((await (await response).json()).historyWindow.truncated, true);
        await waitForIdle();
        return heading.innerText();
      };
      try {
        assert.doesNotMatch(await refreshLog(call(48)), /日志|未计入/);
        const limited = await refreshLog(call(2));
        assert.match(limited, /1 次调用未计入/);
        assert.doesNotMatch(limited, /损坏|无法解析/);
        const malformed = await refreshLog(`${call(48)}\n{`);
        assert.match(malformed, /1 条无法解析的日志/);
        assert.doesNotMatch(malformed, /未计入|损坏/);
      } finally {
        await rm(log, { force: true });
      }
    }
    if (view !== 'models') continue;
    const groups = page.locator('.catalog-group');
    await groups.first().locator('summary').click();
    const search = page.locator('#modelSearch');
    await search.fill('long-model');
    assert.equal(await groups.first().evaluate(el => el.open), false);
    await page.locator('[data-action="refresh-provider"]').click();
    await groups.first().waitFor();
    assert.equal(await groups.first().evaluate(el => el.open), false);
    assert.equal(await search.inputValue(), 'long-model');
    const target = page.locator('[data-action="test-model"][data-account="bob"]');
    await target.click();
    await page.locator('#smokeModel').waitFor();
    assert.equal(await page.locator('#smokeAccount').inputValue(), 'bob');
    await page.locator('[data-action="submit-smoke"]').click();
    const modelPreview = page.waitForResponse(response => response.url().endsWith('/connect/preview'));
    await page.locator('[data-action="configure-from-model"]').click();
    const supplier = page.locator('#hubRoute');
    await supplier.waitFor();
    const modelPlan = await (await modelPreview).json();
    assert.equal(modelPlan.provider, 'github-personal');
    assert.equal(modelPlan.account, 'bob');
    assert.equal(modelPlan.model, 'long-model-identifier-for-mobile-layout');
    await page.locator('[data-action="hub-connect"]').waitFor();
    await page.keyboard.press('Escape');
    if (viewport.width === 1280) {
      await search.fill('');
      for (const [wire, endpoint] of examples) {
        await page.locator('#wireFilter').selectOption(wire);
        await page.locator('[data-action="open-model"][data-account="bob"]').click();
        await page.locator('.catalog-technical summary').click();
        assert((await page.locator('.model-endpoint-list').textContent()).includes(endpoint));
        await page.locator('#drawerFooter [data-action="test-model"]').click();
        await page.locator('#smokeWire').waitFor();
        assert.equal(await page.locator('#smokeWire').inputValue(), wire);
        await page.locator('[data-action="submit-smoke"]').click();
        await page.getByText('实际推理验证成功', { exact: true }).waitFor();
        assert.equal(calls.at(-1), endpoint);
        await page.keyboard.press('Escape');
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log(browser.browserType().name(), viewport.width, scope, 'portal checks passed');
  await page.close();
}

async function checkAccountMenu(page) {
  const contrast = await page.locator('.github-accounts-actions button').evaluateAll(buttonContrasts);
  assert.equal(contrast.length, 2);
  assert(contrast.every(ratio => ratio >= 4.5), JSON.stringify(contrast));
  const menu = page.locator('.connection-more').first();
  await menu.locator('summary').click();
  await menu.getByText('删除账户', { exact: true }).click();
  await page.getByRole('button', { name: '确认删除账户' }).waitFor();
  await page.keyboard.press('Escape');
  assert(await menu.locator('summary').evaluate(el => el === document.activeElement));
  console.log('Account button contrast', contrast.map(n => n.toFixed(2)));
}

async function checkGitHubRepair(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const list = providers.providerAccountList;
  let missing = true;
  providers.providerAccountList = async (provider, signal, force) => {
    if (force) missing = false;
    return missing ? { providerId: provider, accounts: [], hostError: 'GITHUB_CLI_NOT_FOUND' }
      : list(provider, signal, force);
  };
  try {
    await page.goto(`${gateway.url}/admin#connections`);
    const link = page.getByRole('link', { name: /前往官方安装页/ });
    await link.waitFor();
    const github = page.locator('#addAccountProvider option[value="github-personal"]');
    assert(await github.evaluate(option => option.matches(':disabled')));
    assert.equal(await link.getAttribute('href'), 'https://cli.github.com/');
    await page.locator('[data-action="check-github-cli"]').click();
    await link.waitFor({ state: 'detached' });
    assert.equal(missing, false);
    assert(await github.evaluate(option => option.matches(':enabled')));
    await page.locator('.github-accounts-actions').first().waitFor();
  } finally {
    providers.providerAccountList = list;
    await page.close();
  }
}

async function checkZhipuAccount(browser) {
  const state = await mkdtemp(join(root, 'zhipu-'));
  const { createProviders } = await import(new URL('./providers.mjs', entry));
  const platform = browser.browserType().name() === 'chromium' ? 'win32' : 'darwin';
  const zhipu = createProviders(state, {
    platform,
    run: async () => { throw Object.assign(new Error('GitHub CLI not installed'), { code: 'ENOENT' }); },
    fetch: async () => assert.fail('Saving a key must not contact the upstream'),
  });
  const server = await startGateway({ port: 0, key: 'fixture', directory: state, home: state,
    env: {}, platform, providers: zhipu, audit: async () => {},
    clientHubOptions: { arch: platform === 'win32' ? 'x64' : 'arm64',
      detect: async () => ({ status: 'installed', running: false }) },
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(`${server.url}/admin#connections`);
    await page.locator('#addAccountProvider').selectOption('zhipu');
    const input = page.getByLabel('智谱 API Key', { exact: true });
    assert.equal(await input.getAttribute('type'), 'password');
    assert.equal(await page.locator('#provider-key-form input, #provider-key-form select').count(), 1);
    await input.fill('invalid key');
    await page.getByRole('button', { name: '保存密钥' }).click();
    await page.getByText(/智谱密钥格式不正确/).waitFor();
    await input.fill('fixture-zhipu.secret');
    await page.getByRole('button', { name: '保存密钥' }).click();
    await input.waitFor({ state: 'detached' });
    const row = page.locator('.connection-row').filter({ hasText: '智谱 GLM' });
    await row.getByText('推理未验证', { exact: true }).waitFor();
    await row.getByText('内置模型目录', { exact: true }).waitFor();
    assert(!await page.locator('body').evaluate(body => body.innerHTML.includes('fixture-zhipu.secret')));
    await row.locator('summary').click();
    await row.getByRole('button', { name: '接入说明' }).click();
    await page.getByText(`${server.url}/providers/zhipu/accounts/key-1`, { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.goto(`${server.url}/admin#clients`);
    await page.getByRole('button', { name: '添加客户端' }).click();
    await page.locator('.hub-option[data-client="codex"]').click();
    await page.getByRole('heading', { name: '确认接入', exact: true }).waitFor();
    assert.match(await page.locator('.hub-steps').innerText(), /统一 Gateway.*Responses/);
    assert.match(await page.locator('#drawerBody').textContent(), /zhipu\/key-1\/glm-5\.4/);
    await page.locator('#drawerClose').click();
    await page.goto(`${server.url}/admin#connections`);
    await page.setViewportSize({ width: 1280, height: 800 });
    await row.locator('summary').click();
    await row.getByRole('button', { name: '更新认证' }).click();
    assert.equal(await input.inputValue(), '');
    await input.fill('fixture-zhipu.replacement');
    await input.press('Enter');
    await input.waitFor({ state: 'detached' });
    assert.equal(await row.count(), 1);
    await row.locator('summary').click();
    await row.getByRole('button', { name: '删除账户', exact: true }).click();
    await page.getByRole('button', { name: '确认删除账户' }).click();
    await row.waitFor({ state: 'detached' });
  } finally {
    await page.close();
    await server.close();
    zhipu.close();
  }
}

async function checkDevClients(page, home, url, claude) {
  const config = join(home, '.codex', 'config.toml');
  const editor = join(home, 'AppData', 'Roaming', 'Code', 'User');
  const file = join(editor, 'chatLanguageModels.json');
  const previous = `model_provider = "copilot_local_github_personal"
[model_providers.copilot_local_github_personal]
base_url = "http://127.0.0.1:1/providers/github-personal/accounts/fixture/v1"
`;
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(editor, { recursive: true });
  await writeFile(config, previous);
  await writeFile(file, JSON.stringify([{ name: 'Rockfox Camp', vendor: 'customendpoint', apiKey: 'secret://original',
    models: [{ id: 'original', url: 'http://127.0.0.1:1/v1/responses' }] }]));
  await page.goto(`${url}/admin#models`);
  await page.locator('[data-action="open-model"][data-provider="agnes"]').first().click();
  await page.locator('[data-action="configure-from-model"][data-client="claude"]').waitFor();
  await page.locator('[data-action="configure-from-model"][data-client="codex"]').click();
  await page.locator('#hubReplace').waitFor();
  assert.equal(await readFile(config, 'utf8'), previous);
  await page.keyboard.press('Escape');

  await page.goto(`${url}/admin#clients`);
  await page.getByText(/Dev 与正式版共用本机客户端配置/).waitFor();
  const add = page.getByRole('button', { name: '添加客户端' });
  const connect = page.locator('[data-action="hub-connect"]');
  await add.click();
  for (const id of ['antigravity-app', 'antigravity-cli', 'claude']) {
    await page.locator(`.hub-option[data-client="${id}"]`).click();
    await connect.waitFor();
    assert.equal(await page.locator('#hubRoute').inputValue(), '0');
    const steps = await page.locator('.hub-steps').innerText();
    if (id !== 'claude') {
      assert.match(steps, /1 个兼容的 Chat Completions 模型/);
      assert.match(await page.locator('#hubModel option').last().getAttribute('value'), /^agnes\/[^/]+\/agnes-3\.0-pro$/);
      await page.keyboard.press('Escape');
      continue;
    }
    assert.match(steps, /自动下载并打开官方安装程序/);
    assert.match(steps, /统一 Gateway · 全部 1 个兼容的 Messages 模型/);
    await page.getByText(/将全部\s*1\s*个兼容模型映射为 Anthropic 兼容路由/).waitFor();
    await page.getByText('高级配置', { exact: true }).click();
    await page.locator('#hubLaunch').uncheck();
    await page.getByText('仅保存配置', { exact: true }).waitFor();
    await connect.click();
    await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
    await page.getByText('已安装并复检', { exact: true }).waitFor();
    await page.getByRole('button', { name: '完成', exact: true }).click();
  }
  const library = join(home, 'AppData', 'Local', 'Claude-3p', 'configLibrary');
  const { appliedId } = JSON.parse(await readFile(join(library, '_meta.json'), 'utf8'));
  const profilePath = join(library, `${appliedId}.json`);
  const profile = JSON.parse(await readFile(profilePath, 'utf8'));
  assert.equal(new URL(profile.inferenceGatewayBaseUrl).pathname, '/claude/compat');
  assert.equal(profile.inferenceModels.length, 1);
  assert.match(profile.inferenceModels[0].name, /^camp-claude-sonnet-4-6--agnes\/[^/]+\/agnes-3\.0-pro$/);
  profile.inferenceGatewayApiKey = `__sealed__:v1:${Buffer.alloc(360, 42).toString('base64')}`;
  await writeFile(profilePath, JSON.stringify(profile));
  claude.pid = 42;
  await page.locator('[data-action="hub-refresh"]').click();
  const desktop = page.locator('.client-quick-row[data-client="claude"]');
  await desktop.getByRole('button', { name: '打开', exact: true }).click();
  await page.getByText('已打开应用', { exact: true }).waitFor();
  assert.doesNotMatch(await desktop.innerText(), /未使用专用密钥|需检查/);
  assert.deepEqual(claude.actions, ['open']);
  await desktop.locator('summary').click();
  await desktop.getByRole('button', { name: '重启', exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.deepEqual(claude.actions, ['open']);
  await desktop.locator('summary').click();
  await desktop.getByRole('button', { name: '重启', exact: true }).click();
  await page.getByRole('button', { name: '确认重启', exact: true }).click();
  await page.getByText('客户端已重启', { exact: true }).waitFor();
  assert.deepEqual(claude.actions, ['open', 'restart']);
  assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).inferenceGatewayApiKey, profile.inferenceGatewayApiKey);
  await add.click();
  await page.locator('.hub-option[data-client="codex-cli"]').click();
  await connect.waitFor();
  assert.equal(await page.locator('#hubRoute').inputValue(), '0');
  assert(await connect.isDisabled());
  await page.getByText('高级配置', { exact: true }).click();
  await page.locator('#hubLaunch').uncheck();
  await page.getByText('仅保存配置', { exact: true }).waitFor();
  await page.getByLabel(/确认切换到 Rockfox Camp Dev/).check();
  await connect.click();
  await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  assert((await readFile(config, 'utf8')).includes(`base_url = "${url}/v1"`));
  await add.click();
  await page.locator('.hub-option[data-client="vscode"]').click();
  const apply = page.locator('[data-action="hub-vscode-apply"]');
  await page.getByText('1. 在 VS Code 更新模型组密钥').waitFor();
  assert(await apply.isDisabled());
  await page.getByLabel(/我已更新 VS Code 密钥/).check();
  await apply.click();
  await page.locator('.client-quick-row[data-client="vscode"]').waitFor();
  const [group] = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(group.apiKey, 'secret://original');
  assert.equal(group.models[0].url, `${url}/v1/responses`);
}

async function checkAgnes(browser, viewport) {
  const platform = viewport.width === 390 ? 'win32' : 'darwin';
  const development = platform === 'win32';
  const home = await mkdtemp(join(root, 'agnes-'));
  const directory = join(home, 'state');
  await mkdir(directory);
  let saved;
  const models = createProviders(directory, {
    platform, enabledProviders: development ? ['agnes'] : undefined,
    run: async () => { throw Object.assign(new Error('no gh'), { code: 'ENOENT' }); },
    agnesCredentials: {
      getPassword: async () => saved,
      setPassword: async (_service, _id, key) => { saved = key; },
      deletePassword: async () => { saved = undefined; },
    },
    fetch: async (url, { method, headers, body }) => {
      if (method === 'POST') {
        assert.equal(url, 'https://apihub.agnes-ai.com/v1/chat/completions');
        assert.equal(headers.Authorization, 'Bearer fixture-rotated');
        const chat = JSON.parse(body);
        assert.equal(chat.tools, undefined);
        assert.equal(chat.stream, true);
        return new Response('data: {"choices":[{"delta":{"content":"PRIVATE_TEXT"},"finish_reason":"stop"}]}\n\n'
          + 'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n'
          + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      }
      assert.equal(url, 'https://apihub.agnes-ai.com/v1/models');
      assert.equal(method, 'GET');
      if (headers.Authorization === 'Bearer rejected') return new Response('private upstream detail', { status: 401 });
      const id = headers.Authorization === 'Bearer fixture-rotated' ? 'agnes-3.0-pro' : 'agnes-3.0-flash';
      return Response.json({ data: [{ id }] });
    },
  });
  let claudeVersion;
  const claude = { pid: null, actions: [] };
  const local = await startGateway({ port: 0, key: 'fixture', directory, home, platform, env: {},
    providers: models, development, audit: async () => {},
    antigravityLauncher: {
      inspect: async () => ({ running: false }),
      launch: async () => assert.fail('Preview must not launch Antigravity'),
    },
    clientHubOptions: {
      arch: 'x64',
      detect: async ({ id }) => id === 'claude' && development
        ? { status: claudeVersion ? 'installed' : 'missing', version: claudeVersion,
          running: !!claude.pid, pid: claude.pid, startedAt: claude.pid }
        : { status: 'installed', running: false },
      open: async (entry, { running }) => {
        assert.equal(entry.id, 'claude');
        assert(running);
        claude.actions.push('open');
      },
      restart: async (id, { allowQuit, expected }) => {
        assert.equal(id, 'claude');
        assert.equal(expected.pid, claude.pid);
        assert(allowQuit);
        claude.actions.push('restart');
        claude.pid++;
        return { restarted: true };
      },
      install: async ({ entry, plan, phase }) => {
        assert.equal(entry.id, 'claude');
        assert(!claudeVersion);
        await phase('verifying');
        await phase('installing');
        claudeVersion = plan.version;
      },
      openSession: async () => assert.fail('Save only must not launch a session'),
    },
  });
  const page = await browser.newPage({ viewport });
  try {
    await page.goto(`${local.url}/admin#connections`);
    if (development) {
      await page.getByText(/Dev 测试环境/).waitFor();
      assert.match(await page.title(), /Rockfox Camp Dev/);
      assert.deepEqual(await page.locator('#addAccountProvider option:enabled').evaluateAll(options => options.map(o => o.value)), ['agnes']);
    }
    await page.locator('#addAccountProvider').selectOption('agnes');
    const field = page.getByLabel('Agnes API Key', { exact: true });
    await field.waitFor();
    assert.equal(await field.getAttribute('type'), 'password');
    assert.equal(await page.locator('#apiKeyLogin a').getAttribute('href'), 'https://platform.agnes-ai.com/');
    await field.fill('rejected');
    await page.getByRole('button', { name: '验证并保存' }).click();
    await page.locator('#apiKeyLogin [role="alert"]').filter({ hasText: /拒绝了认证/ }).waitFor();
    assert.equal(await field.inputValue(), '');
    assert.equal(saved, undefined);
    assert(!(await page.content()).includes('private upstream detail'));
    await field.fill('fixture-agnes-key');
    await field.press('Enter');
    const row = page.locator('.connection-row').filter({ hasText: 'Agnes' });
    const checkModels = async id => {
      await row.getByText('目录 1 个模型').waitFor();
      await row.getByRole('button', { name: '测试推理' }).click();
      assert.equal(await page.locator('#smokeModel').inputValue(), id);
      assert.equal(await page.locator('#smokeProvider').inputValue(), 'agnes');
      await page.keyboard.press('Escape');
    };
    await checkModels('agnes-3.0-flash');
    assert.equal(saved, 'fixture-agnes-key');
    assert(!(await page.content()).includes(saved));
    await row.locator('summary').click();
    await row.getByText('更新认证').click();
    await field.waitFor();
    assert.equal(await field.inputValue(), '');
    await field.fill('fixture-rotated');
    await page.getByRole('button', { name: '验证并保存' }).click();
    await field.waitFor({ state: 'detached' });
    await checkModels('agnes-3.0-pro');
    assert.equal(saved, 'fixture-rotated');
    const reply = await fetch(`${local.url}/providers/agnes/v1/responses`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': clientKey('fixture', 'codex') },
      body: JSON.stringify({ model: 'agnes-3.0-pro', input: 'PRIVATE_PROMPT', stream: true, tools: [{ type: 'web_search' }] }),
    });
    assert.match(await reply.text(), /event: response\.completed/);
    await page.goto(`${local.url}/admin#diagnostics`);
    await page.locator('#diagnosticOutcome').selectOption('all');
    await page.locator(`[data-record-id="${reply.headers.get('x-request-id')}"]`).click();
    const detail = await page.locator('#drawerBody').textContent();
    assert.match(detail, /Chat Completions（由 Camp 转换）/);
    assert.match(detail, /内置网页搜索.*已停用/s);
    assert.match(detail, /上游结束原因stop/);
    assert.match(detail, /结束标记 \[DONE\]已收到/);
    assert.match(detail, /流末尾数据类型empty-delta/);
    assert.doesNotMatch(detail, /PRIVATE_|fixture-rotated/);
    await page.keyboard.press('Escape');
    if (development) {
      await checkDevClients(page, home, local.url, claude);
    }
    await page.goto(`${local.url}/admin#connections`);
    await row.locator('summary').click();
    await row.getByText('删除账户').click();
    assert.match(await page.locator('#drawerBody').textContent(), /不会在 Agnes 平台撤销/);
    await page.getByRole('button', { name: '确认删除账户' }).click();
    await row.waitFor({ state: 'detached' });
    assert.equal(saved, undefined);
    if (development) {
      await page.goto(`${local.url}/admin#settings`);
      await page.locator('#serviceHeading').waitFor();
      assert.equal(await page.locator('#systemCommands, #loginStartup').count(), 0);
    }
  } finally {
    await page.close();
    await local.close();
    models.close();
  }
}

async function checkWindows(browser) {
  const engine = browser.browserType().name();
  const state = join(root, `windows '${engine} state`);
  await mkdir(state);
  const probes = [];
  const home = join(root, `windows-${engine}-home`);
  let running = false;
  let startRestricted = false;
  const system = systemFixture();
  system.verified = false;
  const telemetry = await isolatedTelemetry(state, 'win32');
  const windows = await startGateway({ port: 0, key: 'fixture', directory: state, home, telemetry,
    platform: 'win32', env: {}, providers, audit: async () => {}, system,
    clientHubOptions: { arch: 'x64', detect: async ({ id }) => {
      probes.push(id);
      return { status: 'installed', version: '26.1215.2850.0', running,
        capabilities: { start: startRestricted ? 'CLIENT_ACTIVATION_UNAVAILABLE' : null } };
    },
    restart: async () => ({ restarted: false, reason: 'CLIENT_ACTIVATION_FAILED' }),
    open: async () => { running = true; },
    },
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    const config = join(home, '.codex', 'config.toml');
    await mkdir(join(home, '.codex'), { recursive: true });
    const legacy = `model_provider = "copilot_local_github"
model = "old-model"
[model_providers.copilot_local_github]
base_url = "${windows.url}/github/v1"
`;
    await writeFile(config, legacy);
    await page.goto(`${windows.url}/admin#settings`);
    const commands = page.locator('details.system-commands');
    await commands.locator('summary').click();
    const command = await commands.locator('pre').first().textContent();
    assert(command.includes("$env:ROCKFOX_CAMP_HOME = '"));
    assert(command.includes(state.replaceAll("'", "''")));
    assert.match(command, /cli\.mjs' serve --port \d+/);
    await page.locator('.service-panel').getByText('未核验', { exact: true }).waitFor();
    assert.equal(await page.getByRole('switch').count(), 0);
    system.verified = true;
    await page.locator('.service-panel').getByRole('button', { name: '重新检测' }).click();
    await checkServiceSettings(page, system, true);
    await page.goto(`${windows.url}/admin#diagnostics`);
    await page.locator('#diagnosticAction').waitFor();
    const filters = await page.locator('#diagnosticAction option').evaluateAll(options => options.map(option => option.value));
    for (const wire of ['embeddings', 'images', 'decisions', 'systemone']) assert(filters.includes(wire));

    await page.goto(`${windows.url}/admin#clients`);
    await page.locator('.client-api > summary').click();
    await page.locator('.client-api details > summary').click();
    assert.match(await page.locator('.client-api pre').textContent(), /curl\.exe .*\$env:GATEWAY_API_KEY/);
    await page.getByRole('button', { name: '添加客户端' }).click();
    const search = page.locator('#clientSearch');
    assert.match(await search.getAttribute('placeholder'), /Codex/);
    await page.locator('.hub-option[data-client="codex"]').waitFor();
    await page.context().setOffline(true);
    await search.fill('codex');
    await page.locator('#gatewayOffline').waitFor();
    await page.locator('[data-action="hub-retry-catalog"]').waitFor();
    assert.doesNotMatch(await page.locator('#clientResults').innerText(), /Failed to fetch|Load failed/);
    await page.context().clearCookies();
    await page.context().setOffline(false);
    await page.locator('#gatewayOffline').waitFor({ state: 'hidden', timeout: 15000 });
    await page.locator('.hub-option[data-client="codex"]').waitFor();
    assert.equal(await search.inputValue(), 'codex');
    const catalogIds = () => page.locator('.hub-option').evaluateAll(rows => rows.map(row => row.dataset.client).sort());
    assert.deepEqual(await catalogIds(), ['codex', 'codex-cli']);
    await search.fill('');
    const agy = page.locator('.hub-option[data-client="antigravity-cli"]');
    await agy.waitFor();
    const supported = ['antigravity-app', 'antigravity-cli', 'claude', 'claude-code', 'codex', 'codex-cli', 'vscode'];
    assert.deepEqual(await catalogIds(), supported);
    assert(await agy.isEnabled());
    assert.equal(await page.locator('.hub-option:disabled').count(), 0);
    const allPlatforms = page.waitForResponse(response => response.url().includes('/clients/catalog?')
      && new URL(response.url()).searchParams.get('all') === 'true');
    await page.locator('#clientAllPlatforms').check();
    await allPlatforms;
    await agy.waitFor();
    assert.deepEqual(await catalogIds(), supported);
    assert.doesNotMatch(await agy.textContent(), /手动安装/);
    assert.deepEqual(probes, []);
    await page.locator('.hub-option[data-client="codex"]').click();
    await page.getByRole('heading', { name: '确认接入', exact: true }).waitFor();
    assert.equal(await readFile(config, 'utf8'), legacy);
    assert.match(await page.locator('.hub-steps').innerText(), /统一 Gateway/);
    assert.doesNotMatch(await page.locator('.hub-steps').innerText(), /old-model/);
    assert(await page.getByRole('button', { name: '一键接入' }).isDisabled());
    await page.locator('#hubReplace').check();
    assert.match(await page.locator('.hub-steps').textContent(), /启动应用/);
    assert(await page.locator('#hubLaunch').isChecked());
    await page.getByRole('button', { name: '一键接入' }).click();
    await page.getByRole('heading', { name: '已配置，启动失败' }).waitFor();
    await page.getByRole('button', { name: '重新检测运行状态' }).click();
    const row = page.locator('.client-quick-row[data-client="codex"]');
    await row.getByRole('button', { name: '重试启动' }).click();
    await row.getByRole('button', { name: '打开', exact: true }).waitFor();
    running = false;
    startRestricted = true;
    await row.getByRole('button', { name: '配置', exact: true }).click();
    await page.locator('#hubRoute').waitFor();
    assert.match(await page.locator('.hub-steps').innerText(), /未找到应用的系统启动入口/);
    assert.equal(await page.locator('#hubLaunch').count(), 0);
    await page.locator('[data-action="hub-connect"]').click();
    await page.getByRole('heading', { name: '客户端配置完成' }).waitFor();
    assert.match(await page.locator('#drawerBody').innerText(), /未找到应用的系统启动入口/);
    assert(probes.length > 0 && probes.every(id => id === 'codex'));
    await page.keyboard.press('Escape');
    const codeDir = join(home, 'AppData', 'Roaming', 'Code', 'User');
    await mkdir(codeDir, { recursive: true });
    await writeFile(join(codeDir, 'chatLanguageModels.json'), JSON.stringify([{
      name: 'Rockfox Camp', vendor: 'customendpoint', apiKey: 'secret://win-native',
      models: [{ id: 'gemini-demo', url: `${windows.url}/providers/github-personal/v1/chat/completions` }],
    }]));
    await page.reload();
    await page.getByRole('button', { name: '添加客户端' }).click();
    await page.locator('.hub-option[data-client="vscode"]').click();
    const guide = page.locator('#vscodeSetupFields');
    await guide.getByText(/已检测到 VS Code 中的/).waitFor();
    assert.deepEqual(JSON.parse(await page.locator('#configSupplier').inputValue()), ['github-personal', null]);
    await guide.getByText(/1\. 在 VS Code 添加模型组并填密钥/).click();
    await guide.getByText('Ctrl+Shift+P', { exact: true }).waitFor();
    const folder = guide.getByRole('button', { name: '复制密钥文件夹路径' });
    assert.equal(await folder.getAttribute('data-text'), state);
    await guide.getByText(/记事本/).waitFor();
    assert(await guide.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  } finally {
    await page.close();
    await windows.close();
    await telemetry.close();
  }
  console.log(browser.browserType().name(), 'Windows console checks passed');
}

try {
  for (const type of engines) {
    const started = Date.now();
    const browser = await type.launch();
    try {
      if (scope !== 'windows') {
        for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
          await check(browser, viewport);
          if (includes('connections')) await checkAgnes(browser, viewport);
        }
      }
      if (includes('settings')) {
        await checkActivitySignals(browser);
        await checkWorkbenchRestart(browser);
        await checkUnapprovedShell(browser);
        await checkTelemetryStatus(browser);
      }
      if (includes('windows')) await checkWindows(browser);
      if (includes('connections')) {
        await checkGitHubRepair(browser);
        await checkZhipuAccount(browser);
      }
    } finally { await browser.close(); }
    console.log(`${type.name()} scope=${scope} completed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
} finally {
  await gateway.close();
  await macTelemetry.close();
  await rm(root, { recursive: true, force: true });
}
