import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createWorker } from '../apps/telemetry/worker.mjs';
import { campTargets, exampleReport, shiftDay } from '../packages/contracts/telemetry.mjs';

const schema = readFileSync(new URL('../apps/telemetry/migrations/0001_daily.sql', import.meta.url), 'utf8');
const tables = ['report_receipts', 'product_daily', 'platform_daily', 'entry_daily'];
const sqlite = process.getBuiltinModule('node:sqlite');

if (!sqlite) {
  // Node 22.12 needs the flag; keep it scoped to this suite, not Camp or the entire test runner.
  test('run the Worker tests with built-in SQLite enabled', () => {
    assert(!process.execArgv.includes('--experimental-sqlite'), 'SQLite is unavailable in this Node build');
    const result = spawnSync(process.execPath, ['--experimental-sqlite', import.meta.filename], {
      env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 30_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
} else {
  test('daily ingestion rejects invalid products, extra data, dates, builds and inconsistent first-use flags', validation);
  test('receipts and all three counters commit once across domains, concurrent retries and independent products', receipts);
  test('a replay delayed through UTC cleanup cannot recreate an expired receipt', cleanup);
  test('an unfinished UTC day cannot establish zero retention; a closed observation day can', observation);
  test('a small positive return rate remains positive in the dashboard and JSON export', smallRates);
  test('product-scoped reports separate calendar periods, cohorts, upgrades and empty data; exports cannot cross products', reports);
}

function fixture(t, dailyLimit = 100) {
  const sql = new sqlite.DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(schema);
  // Run the actual migration and statements with the same all-or-nothing boundary as D1.batch.
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      return {
        bind: (...args) => ({
          first: () => stmt.get(...args), run: () => stmt.run(...args),
          all: () => ({ results: stmt.all(...args) }),
        }),
      };
    },
    batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const clock = { day: exampleReport.day };
  const product = { protocol: 'v1', dailyLimit, targets: campTargets };
  const worker = createWorker(new Map([
    ['camp', { ...product, name: 'Rockfox Camp' }], ['fixture', { ...product, name: 'Fixture' }],
  ]), () => Date.parse(clock.day));
  const builds = { '1.2.3': campTargets };
  const env = {
    DB: db, ROLE: 'ingest', RELEASES: { camp: builds, fixture: builds },
    LIMITER: { limit: ({ key }) => ({ success: key !== clock.throttled }) },
  };
  const password = randomUUID();
  const reader = {
    DB: db, ROLE: 'reports',
    REPORT_READERS: JSON.stringify({ viewer: { password, products: ['camp'] } }),
  };
  const auth = `Basic ${Buffer.from(`viewer:${password}`).toString('base64')}`;
  const get = (path, authorization = auth) => worker.fetch(new Request(`https://analytics.example${path}`, {
    headers: { authorization },
  }), reader);
  const post = (report, host = 'telemetry.example') => worker.fetch(new Request(`https://${host}/v1/daily`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.17' },
    body: JSON.stringify(report),
  }), env);
  const send = changes => post({ ...exampleReport, report_id: randomUUID(), day: clock.day, ...changes });
  return { sql, env, clock, worker, post, send, get };
}

async function validation(t) {
  const { sql, env, clock, send } = fixture(t);
  for (const changes of [
    { product_id: undefined }, { product_id: 'missing' }, { product_id: 'constructor' }, { org: 'rockfox' },
    { installation_id: randomUUID() }, { provider: 'demo' }, { client: 'demo' }, { requests: 0 }, { tokens: 0 },
    { report_id: 'not-a-uuid' }, { day: '2026-02-30' }, { day: '2026-12-30' }, { day: '2026-12-22' },
    { entry: 'server' }, { platform: 'linux' }, { arch: 'x86' }, { version: '1.2.4' }, { version: ['1.2.3'] },
    { entry: 'cli', platform: 'linux' }, { entry: 'portal', platform: 'linux' },
    { retention_day: 1 }, { version_change: 'up' }, { first_in_week: 1 }, { first_in_month: false },
    { activation: 'none', retention_day: 3 }, { activation: 'none', day: '2026-12-28', first_in_week: false },
    { activation: 'none', version_change: 'down' },
  ]) assert.equal((await send(changes)).status, 400, JSON.stringify(changes));
  assert.equal((await send({ extra: 'x'.repeat(1024) })).status, 413);
  clock.throttled = 'camp';
  assert.equal((await send()).status, 429);
  delete env.RELEASES.camp;
  assert.equal((await send()).status, 403);
  for (const table of tables) assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  assert.equal((await send({ product_id: 'fixture' })).status, 204);
}

async function receipts(t) {
  const { sql, env, worker, clock, post, send, get } = fixture(t, 2);
  sql.exec("CREATE TRIGGER fail BEFORE INSERT ON entry_daily BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.equal((await post(exampleReport)).status, 503);
  for (const table of tables) assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  sql.exec('DROP TRIGGER fail');
  const batch = env.DB.batch;
  env.DB.batch = statements => { batch(statements); throw new Error('lost reply'); };
  assert.equal((await post(exampleReport)).status, 204);
  env.DB.batch = batch;
  const replies = await Promise.all([post(exampleReport), post(exampleReport, 'alternate.example'),
    post({ ...exampleReport, product_id: 'fixture' })]);
  assert.deepEqual(replies.map(r => r.status), [204, 204, 204]);
  for (const table of tables.slice(1)) {
    assert.deepEqual(sql.prepare(`SELECT active FROM ${table}`).all().map(row => row.active), [1, 1]);
  }
  assert.deepEqual(Object.keys(sql.prepare('SELECT * FROM report_receipts').get()), ['product_id', 'day', 'report_id']);
  assert.equal((await send()).status, 204);
  assert.equal((await send()).status, 429);
  assert.equal((await (await get('/camp.json')).json()).warning, true);
  assert.equal((await post(exampleReport)).status, 204);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM report_receipts').get().n, 3);
  clock.day = shiftDay(clock.day, 6);
  await worker.scheduled({}, env);
  assert.equal((await post(exampleReport)).status, 204);
  assert.equal((await send({ product_id: 'fixture' })).status, 204);
  clock.day = shiftDay(clock.day, 1);
  await worker.scheduled({}, env);
  assert.equal((await post(exampleReport)).status, 400);
  assert.deepEqual(sql.prepare('SELECT product_id FROM report_receipts').all().map(r => r.product_id), ['fixture']);
  assert.equal(sql.prepare("SELECT active FROM product_daily WHERE product_id = 'camp'").get().active, 2);
}

async function cleanup(t) {
  const { clock, env, worker, post, sql } = fixture(t);
  assert.equal((await post(exampleReport)).status, 204);
  clock.day = shiftDay(exampleReport.day, 6);
  env.LIMITER.limit = async () => {
    clock.day = shiftDay(exampleReport.day, 7);
    await worker.scheduled({}, env);
    return { success: true };
  };
  assert.equal((await post(exampleReport)).status, 400);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM report_receipts').get().n, 0);
  for (const table of tables.slice(1)) assert.equal(sql.prepare(`SELECT active FROM ${table}`).get().active, 1);
}

async function observation(t) {
  const { clock, send, get } = fixture(t);
  assert.equal((await send()).status, 204);
  const next = shiftDay(clock.day, 1);
  clock.day = next;
  assert.equal((await send()).status, 204);
  const read = async () => (await (await get(`/camp.json?day=${next}`)).json()).retention[0];
  assert.equal((await read()).percent, null);
  assert.doesNotMatch(await (await get('/camp')).text(), /<td>1 天<\/td><td>1<\/td><td>0<\/td><td>0%/);
  clock.day = shiftDay(next, 1);
  assert.equal((await read()).percent, 0);
}

async function smallRates(t) {
  const { clock, get, send, sql } = fixture(t, 10_000);
  assert.equal((await send()).status, 204);
  sql.exec('UPDATE product_daily SET active = 3000, activated = 3000');
  clock.day = shiftDay(clock.day, 1);
  assert.equal((await send({ activation: 'none', retention_day: 1 })).status, 204);
  const { retention } = await (await get('/camp.json')).json();
  assert.equal(retention[0].returned, 1);
  assert(retention[0].percent > 0 && retention[0].percent < 0.05);
  assert((await (await get('/camp')).text()).includes(`<td>1</td><td>${retention[0].percent}%</td>`));
}

async function reports(t) {
  const { get, send, env, worker, clock } = fixture(t);
  assert.equal((await get('/', '')).status, 401);
  assert.equal((await get('/camp.json', 'Basic invalid!')).status, 401);
  assert.equal((await get('/fixture')).status, 404);
  assert.equal((await get('/fixture.json')).status, 404);
  assert.equal((await get('/camp.json?product=fixture')).status, 400);
  assert.equal((await get('/camp?day=2026-02-30')).status, 400);
  assert.equal((await worker.fetch(new Request('https://telemetry.example/camp.json'), env)).status, 404);
  assert.equal((await worker.fetch(new Request('http://analytics.example/camp'), { ROLE: 'reports' })).status, 403);
  assert.doesNotMatch(await (await get('/')).text(), /Fixture/);
  const blank = await (await get('/camp.json')).json();
  assert.equal(blank.daily, null);
  assert.equal(blank.upgradePercent, null);
  assert.equal(blank.monthly, null);
  clock.day = '2026-12-27';
  assert.equal((await send()).status, 204);
  assert.equal((await send({ product_id: 'fixture' })).status, 204);
  for (const [offset, week, month, change] of [[1, true, false, 'up'], [7, false, true, 'same'], [30, true, false, 'same']]) {
    clock.day = shiftDay('2026-12-27', offset);
    assert.equal((await send({ activation: 'none', first_in_week: week, first_in_month: month,
      retention_day: offset, version_change: change })).status, 204);
    const data = await (await get('/camp.json')).json();
    assert.equal(data.retention.find(item => item.offset === offset).percent, 100);
    assert.equal(data.upgradePercent, change === 'up' ? 100 : 0);
    assert.equal(data.weekly, 1);
    assert.equal(data.monthly, 1);
    assert.equal(data.cumulative, 1);
  }
  assert.equal((await send({ platform: 'windows', arch: 'x64', entry: 'cli' })).status, 204);
  assert.equal((await send({ activation: 'existing', entry: 'portal' })).status, 204);
  assert.equal((await send({ activation: 'none', version_change: 'up' })).status, 204);
  const response = await get('/camp.json');
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.match(response.headers.get('Content-Disposition'), /attachment/);
  const data = await response.json();
  assert.doesNotMatch(JSON.stringify(data), /192\.0\.2\.17|report_id|fixture|downgrade/i);
  assert.equal(data.weekly, 4);
  assert.equal(data.monthly, 4);
  assert.equal(data.cumulative, 2);
  assert.equal(data.daily.active, 4);
  assert.equal(data.upgradePercent, 50);
  assert.equal(data.daily.existing, 1);
  assert.equal(data.versions.length, 3);
  assert.equal(data.versions.find(row => row.entry === 'desktop').upgrades, 1);
  assert.equal(data.platforms.find(row => row.platform === 'windows').percent, 25);
  assert.equal(data.retention[0].percent, null);
  assert.equal(data.provisional, true);
  const html = await (await get('/camp')).text();
  assert.match(html, /Rockfox Camp[\s\S]*导出汇总 JSON[\s\S]*观察到的升级率[\s\S]*50%/);
  assert.doesNotMatch(html, /回退|降级/);
}
