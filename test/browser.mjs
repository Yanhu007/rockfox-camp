import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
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
const providers = {
  isSupported: id => id === 'github',
  githubAccount: async login => login || 'alice',
  githubAccountList: async () => ({ host: 'github.com', defaultAccount: 'alice', activeAccount: 'alice',
    accounts: ['alice', 'bob'].map(login => ({ login, state: 'success', isDefault: login === 'alice' })) }),
  models: async () => examples.map(([wire, endpoint]) => ({
    id: wire === 'responses' ? 'long-model-identifier-for-mobile-layout' : `fixture-${wire}`,
    supported_endpoints: [endpoint],
  })),
  send: async (_provider, endpoint) => {
    calls.push(endpoint);
    return Response.json(examples.find(item => item[1] === endpoint)[2]);
  },
};
const gateway = await startGateway({ port: 0, key: 'fixture', home: join(root, 'home'),
  directory, env: {}, platform: 'darwin', providers, audit: async () => {} });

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
  const contrast = await page.locator('.github-accounts-actions button').evaluateAll(buttons => {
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
  });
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
