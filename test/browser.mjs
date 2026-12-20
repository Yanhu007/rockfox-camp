import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, webkit } from 'playwright';

const entry = process.argv[2] ? pathToFileURL(join(process.argv[2], 'server.mjs')) : new URL('../server.mjs', import.meta.url);
const { startGateway } = await import(entry);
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
let hasClaude = false;
const opened = [];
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
  directory, env: {}, platform: 'darwin', providers, audit: async () => {},
  clientHubOptions: {
    arch: 'arm64',
    detect: async entry => ({ status: (entry.id === 'antigravity-cli' && !cliInstalled)
      || (entry.id === 'codex' && !codexInstalled) ? 'missing' : 'installed',
      running: entry.id === 'vscode' || (entry.id === 'codex' && Boolean(codexStartedAt)),
      startedAt: entry.id === 'codex' ? codexStartedAt : undefined }),
    open: async (entry, { running }) => opened.push([entry.id, running]),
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

async function check(browser, viewport) {
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', r => {
    if (r.status() >= 400 && ['script', 'stylesheet'].includes(r.request().resourceType())) errors.push(r.url());
  });
  for (const [view, heading] of Object.entries({
    overview: '总览', clients: '客户端接入', usage: '用量与配额', diagnostics: '请求诊断',
    settings: '系统信息', models: '模型目录', connections: '供应商连接',
  })) {
    await page.goto(`${gateway.url}/admin#${view}`);
    await page.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), view);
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
    if (view === 'clients') {
      appRunning = false;
      launches.length = 0;
      const add = page.locator('.page-header [data-action="hub-catalog"]');
      const options = page.locator('.hub-option');
      const firstSetup = !cliInstalled;
      if (!cliInstalled) {
        assert.equal(await page.locator('.client-quick-row').count(), 0);
        assert.equal(await page.locator('.client-api').evaluate(el => el.open), false);
        largeCatalog = true;
        await add.click();
        await page.locator('.hub-option[data-client="antigravity-cli"]').click();
        await page.getByRole('heading', { name: '选择 Gemini 模型' }).waitFor();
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
            await page.getByRole('heading', { name: '当前没有可用的 Claude 模型' }).waitFor();
            await page.locator('[data-action="hub-accounts"]').waitFor();
            hasClaude = true;
            await page.locator('[data-action="hub-refresh-models"]').click();
          }
          if (id === 'vscode') {
            const dir = join(root, 'home', 'Library', 'Application Support', 'Code', 'User');
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, 'chatLanguageModels.json'), JSON.stringify([
              { vendor: 'customendpoint', models: [{ url: `${gateway.url}/v1/responses` }] },
            ]));
            await page.locator('[data-action="hub-verify"]').click();
            await page.getByRole('heading', { name: 'VS Code 配置尚未就绪' }).waitFor();
            assert.equal(await page.locator('.client-quick-row[data-client="vscode"]').count(), 0);
            await writeFile(join(dir, 'chatLanguageModels.json'), JSON.stringify([
              { vendor: 'customendpoint', models: [{ id: 'github-personal/bob/long-model-identifier-for-mobile-layout',
                url: `${gateway.url}/v1/responses` }] },
            ]));
            await page.locator('[data-action="hub-verify"]').click();
          } else {
            await connect.waitFor();
            assert.equal(await page.locator('#hubRoute').inputValue(), '0');
            if (id === 'claude') {
              await page.locator('.hub-advanced summary').click();
              await page.locator('#hubLaunch').uncheck();
              await page.getByText('仅保存配置', { exact: true }).waitFor();
            }
            await connect.click();
            if (id === 'codex') {
              // Stop following the job before its isolated launcher reports failure.
              await page.locator('#drawerFooter [data-action="close-drawer"]').click();
              await page.reload();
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
      await refresh.click();
      await editor.getByText(/当前可用 1 个模型/).waitFor();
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
      await page.locator('#drawerBody').getByText(/vscode\.key/).waitFor();
      await page.locator('#drawerBody').getByText(/0 次 · 成功 0 次/).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('[data-action="client-run"][data-client="vscode"]').click();
      await page.getByText('已打开应用', { exact: true }).waitFor();
      assert.deepEqual(opened.at(-1), ['vscode', true]);
      const codex = page.locator('[data-action="configure-client"][data-client="codex"]');
      await codex.click();
      const searchModel = page.locator('[data-model-filter="configModel"]');
      await searchModel.waitFor();
      const before = await page.locator('#configModel').inputValue();
      await searchModel.fill('bob');
      assert.equal(await page.locator('#configModel').inputValue(), before);
      await page.keyboard.press('Escape');
      const configFile = join(root, 'home', '.codex', 'config.toml');
      const originalConfig = await readFile(configFile, 'utf8');
      const codexRow = page.locator('.client-quick-row[data-client="codex"]');
      const restarts = [];
      await page.route('**/admin/api/clients/restart', route => {
        restarts.push(route.request().postDataJSON());
        codexStartedAt = Date.now();
        return route.fulfill({ json: { restarted: true } });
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
      assert.deepEqual(restarts, [{ client: 'codex', confirm: true }]);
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
        await page.reload();
        await codex.click();
        await page.locator('#configModel').waitFor();
        assert.equal(await page.locator('#configProvider').inputValue(), 'github-personal');
        assert.equal(await page.locator('#configProviderAccount').inputValue(), 'bob');
        assert.equal(await page.locator('#configModel').inputValue(), 'long-model-identifier-for-mobile-layout');
        await page.keyboard.press('Escape');
        await writeFile(configFile, scopedConfig.replace('long-model-identifier-for-mobile-layout', 'retired-model'));
        await page.reload();
        const retired = page.locator('.client-quick-row').filter({ hasText: 'retired-model' });
        await retired.getByText('模型不可用', { exact: true }).waitFor();
        assert(await retired.locator('[data-action="client-run"]').isDisabled());
        await retired.locator('.connection-more summary').click();
        await retired.locator('[data-action="hub-repair"]').click();
        await page.locator('[data-action="hub-refresh-models"]').waitFor();
        await page.keyboard.press('Escape');
        await codex.click();
        await page.locator('#configModel').waitFor();
        await page.locator('[data-action="refresh-client-target"]').click();
        await page.locator('[data-action="refresh-client-target"]:enabled').waitFor();
        assert.equal(await page.locator('#configProviderAccount').inputValue(), 'bob');
        assert.equal(await page.locator('#configModel').inputValue(), '');
        assert(await page.locator('[data-action="preview-client-config"]').isDisabled());
        const replacement = 'long-model-identifier-for-mobile-layout';
        await page.locator('#configModel').selectOption(replacement);
        assert.equal(await page.locator('#retiredModel').count(), 0);
        await page.locator('[data-action="refresh-client-target"]').click();
        await page.locator('[data-action="refresh-client-target"]').waitFor({ state: 'detached' });
        await page.locator('#configModel').waitFor();
        assert.equal(await page.locator('#configProviderAccount').inputValue(), 'bob');
        assert.equal(await page.locator('#configModel').inputValue(), replacement);
        assert(await page.locator('[data-action="preview-client-config"]').isEnabled());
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
        const routing = page.locator('#antigravityTarget');
        assert.equal(await routing.inputValue(), client === 'cli' || firstSetup ? 'unified' : `github-personal:${account}`);
        await routing.selectOption('unified');
        const model = page.locator('#antigravityModel');
        await model.selectOption(`github-personal/${account}/gemini-demo`);
        assert.equal(await model.locator('option').count(), 3);
        const command = await page.locator('#drawerBody pre').textContent();
        assert(command.includes(`--provider unified --model github-personal/${account}/gemini-demo`));
        assert(!command.includes('--account'));
        if (client === 'app') {
          await routing.selectOption(`github-personal:${account}`);
          await model.selectOption('gemini-demo');
          assert.equal(await model.locator('option').count(), 2);
          assert((await page.locator('#drawerBody pre').textContent()).includes(
            `--client ${client} --port ${new URL(gateway.url).port} --provider github-personal --account ${account} --model gemini-demo`));
        }
        if (client === 'cli' && !await page.locator('#antigravitySave').count()) await page.keyboard.press('Escape');
        else await page.locator(client === 'cli' ? '#antigravitySave' : '#antigravityLaunch').click();
        await page.locator('#antigravityModel').waitFor({ state: 'detached' });
        await row.getByText('已配置', { exact: true }).waitFor();
        await checkActions();
      }
      assert.deepEqual(launches, [{ client: 'app', account: 'bob', model: 'gemini-demo', restart: false }]);
      await page.locator('[data-action="client-run"][data-client="antigravity-cli"]').click();
      await page.getByText('已请求新建终端会话', { exact: true }).waitFor();
      assert.deepEqual(launches.at(-1), { client: 'cli', account: null, model: 'github-personal/alice/gemini-demo', restart: false });
      const app = page.locator('[data-action="configure-client"][data-client="antigravity-app"]');
      await app.click();
      await page.getByRole('button', { name: '重启 App', exact: true }).waitFor();
      const appModel = page.locator('#antigravityModel');
      assert.equal(await appModel.inputValue(), 'gemini-demo');
      await appModel.selectOption('');
      await page.getByRole('button', { name: '保存并重启 App', exact: true }).waitFor();
      await page.getByRole('button', { name: '仅保存', exact: true }).waitFor();
      await appModel.selectOption('gemini-demo');
      await page.getByRole('button', { name: '重启 App', exact: true }).waitFor();
      assert.equal(await page.locator('#antigravitySave').count(), 0);
      await page.keyboard.press('Escape');
      assert.equal(launches.length, 2);
      await checkActions();
      await app.click();
      await page.getByRole('button', { name: '重启 App', exact: true }).click();
      await page.locator('#antigravityModel').waitFor({ state: 'detached' });
      assert.deepEqual(launches.at(-1), { client: 'app', account: 'bob', model: 'gemini-demo', restart: true });
      appRunning = false;
      await app.click();
      await page.getByRole('button', { name: '启动 App', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(launches.length, 3);
      await checkActions();
      const cliRow = page.locator('.client-quick-row').filter({ hasText: 'Google Antigravity CLI' });
      await cliRow.locator('.connection-more summary').click();
      await cliRow.locator('[data-action="client-remove"]').click();
      await page.locator('[data-action="hub-confirm-remove"]').click();
      await page.locator('[data-action="client-details"][data-client="antigravity-cli"]').waitFor({ state: 'detached' });
      await page.reload();
      await add.waitFor();
      assert.equal(await page.locator('.client-quick-row').count(), 4);
      await add.click();
      await page.locator('.hub-option[data-client="antigravity-cli"]').click();
      await page.locator('#hubModel').waitFor({ state: 'attached' });
      assert.equal(await page.locator('#hubModel').inputValue(), 'github-personal/alice/gemini-demo');
      await page.locator('[data-action="hub-connect"]').click();
      await page.getByRole('button', { name: '完成', exact: true }).click();
      await cliRow.waitFor();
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
    await page.locator('[data-action="configure-from-model"]').click();
    await page.locator('#configModel').waitFor();
    assert.equal(await page.locator('#configProviderAccount').inputValue(), 'bob');
    await page.locator('[data-action="preview-client-config"]').click();
    await page.locator('#configConfirmed').waitFor();
    assert.equal(await page.locator('#configRestart').isChecked(), false);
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
  const contrast = await page.locator('.github-accounts-actions button').evaluateAll(buttonContrasts);
  assert.equal(contrast.length, 2);
  assert(contrast.every(ratio => ratio >= 4.5), JSON.stringify(contrast));
  const menu = page.locator('.connection-more').first();
  await menu.locator('summary').click();
  await menu.getByText('删除账户', { exact: true }).click();
  await page.getByRole('button', { name: '确认删除账户' }).waitFor();
  await page.keyboard.press('Escape');
  assert(await menu.locator('summary').evaluate(el => el === document.activeElement));
  assert.deepEqual(errors, []);
  console.log(browser.browserType().name(), viewport.width, 'contrast', contrast.map(n => n.toFixed(2)));
  await page.close();
}

try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
        await check(browser, viewport);
      }
    } finally { await browser.close(); }
  }
} finally {
  await gateway.close();
  await rm(root, { recursive: true, force: true });
}
