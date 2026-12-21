import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCampServer } from '../packages/server/runtime.mjs';
import { configureCodex } from '../clients.mjs';
import { readGatewayKey } from '../state.mjs';
import { clientKey } from '../clientIdentity.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'camp-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const records = [];
  const notices = [];
  const providers = {
    starts: 0, stops: 0,
    setCatalogChangeListener(listener) { this.listener = listener; },
    startCatalogRefresh() { this.starts++; },
    close() { this.stops++; },
    githubAccount: async account => account,
    models: async () => [{ id: 'new', supported_endpoints: ['/responses'] }],
  };
  return { home, env: {}, platform: 'darwin', directory: join(home, 'state'), port: 0, providers,
    records, notices, audit: async record => records.push(record), notify: async ids => notices.push(ids) };
}

test('Camp Server owns private setup, one refresh loop and drains a scoped sync before closing', async t => {
  const f = await fixture(t);
  const server = await startCampServer(f);
  t.after(server.close);
  const key = await readGatewayKey(f.directory);
  assert.equal((await readFile(join(f.directory, 'vscode.key'), 'utf8')).trim(), clientKey(key, 'vscode'));
  assert.equal((await fetch(`${server.url}/admin`)).status, 200);
  const config = await configureCodex({
    home: f.home, url: server.url, key: clientKey(key, 'codex'), provider: 'github', githubAccount: 'fixture',
    model: 'old', catalog: [{ id: 'old', supported_endpoints: ['/responses'] }],
  });
  assert.equal(f.providers.starts, 1);
  f.providers.listener({ changedKeys: ['github-personal:fixture'] });
  await Promise.all([server.close(), server.close()]);
  assert.equal(f.providers.listener, null);
  assert.equal(f.providers.stops, 1);
  assert.deepEqual(f.records.filter(r => r.action === 'client-sync').map(r => r.outcome), ['success']);
  assert.deepEqual(JSON.parse(await readFile(config.catalogPath, 'utf8')).models.map(m => m.slug), ['new']);
  assert.deepEqual(f.notices, [['codex']]);
});

test('a refresh startup failure releases providers and the listener', async t => {
  const f = await fixture(t);
  const previous = await startCampServer(f);
  const port = Number(new URL(previous.url).port);
  await previous.close();
  const broken = { ...f.providers, startCatalogRefresh() { throw new Error('fixture startup'); } };
  await assert.rejects(startCampServer({ ...f, providers: broken, port }), /fixture startup/);
  assert.equal(broken.stops, 2);
  assert.equal(broken.listener, null);
  const recovered = await startCampServer({ ...f, port });
  t.after(recovered.close);
  assert.equal(recovered.url, previous.url);
});
