import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openTelemetry, telemetryRelease } from '../packages/server/telemetry.mjs';
import { exampleReport, shiftDay } from '../packages/contracts/telemetry.mjs';

const first = '2026-12-27';
const accepted = () => new Response(null, { status: 204 });
async function fixture(t, fetchImpl = accepted) {
  const directory = await mkdtemp(join(tmpdir(), 'camp-telemetry-'));
  const file = join(directory, 'telemetry.json');
  const sent = [];
  let telemetry;
  let time = Date.parse(first);
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  const start = async (platform = 'darwin') => {
    await telemetry?.close();
    telemetry = await openTelemetry({
      directory, platform, now: () => time, random: () => 0,
      fetchImpl(url, options) {
        sent.push({ url, options, body: JSON.parse(options.body) });
        return fetchImpl(url, options);
      },
    });
    telemetry.start();
    return telemetry;
  };
  t.after(async () => {
    await telemetry?.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function waitFor(predicate) {
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      const data = await read();
      if (predicate(data)) return data;
      await delay(10);
    }
    assert.fail('Timed out waiting for local telemetry state');
  }
  return {
    directory, file, sent, read, start, waitFor,
    nextDay: days => { time = Date.parse(shiftDay(first, days)); },
  };
}

test('one immutable daily report per state directory across entries, restart, weeks, months, upgrades and returns', async t => {
  const f = await fixture(t);
  let collector = await f.start();
  assert.equal(collector.status().enabled, true);
  await Promise.all([
    collector.activity('desktop', '1.2.9', 'arm64'),
    collector.activity('cli', '1.0.0', 'arm64'),
    collector.activity('portal', '1.2.9', 'arm64'),
  ]);
  await f.waitFor(data => data.confirmed);
  assert.equal(f.sent.length, 1);
  const { url, options, body } = f.sent[0];
  assert.equal(url, 'https://telemetry.rockfoxai.com/v1/daily');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(body, { ...exampleReport, version: '1.2.9', report_id: body.report_id, day: first });
  if (process.platform !== 'win32') assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  collector = await f.start();
  await collector.activity('cli', '2.0.0', 'x64');
  for (const [offset, entry, version] of [[1, 'desktop', '1.2.10'], [7, 'cli', '2.0.0'], [30, 'desktop', '1.2.8']]) {
    f.nextDay(offset);
    await collector.activity(entry, version, 'arm64');
    await f.waitFor(data => !data.queue.length);
  }
  assert.equal(new Set(f.sent.map(item => item.body.report_id)).size, 4);
  assert.deepEqual(f.sent.map(({ body: r }) =>
    [r.entry, r.activation, r.first_in_week, r.first_in_month, r.retention_day, r.version_change]), [
    ['desktop', 'new', true, true, null, null],
    ['desktop', 'none', true, false, 1, 'up'],
    ['cli', 'none', false, true, 7, null],
    ['desktop', 'none', true, false, 30, 'down'],
  ]);
});

test('lost replies retry the same bytes after restart; permanent errors drop and a stale queue expires', async t => {
  const results = [429, 204, 400, 503];
  const f = await fixture(t, () => new Response(null, { status: results.shift() }));
  let collector = await f.start('win32');
  await collector.activity('cli', '1.0.0', 'x64');
  await f.waitFor(data => data.queue[0]?.attempts === 1);
  f.nextDay(1);
  collector = await f.start('win32');
  await collector.activity('desktop', '1.0.1', 'x64');
  await f.waitFor(data => !data.queue.length);
  assert.equal(f.sent[0].options.body, f.sent[1].options.body);
  assert.equal(f.sent[0].body.platform, 'windows');
  assert.equal(f.sent[2].body.retention_day, 1);
  assert.equal(collector.status().issue, 'TELEMETRY_DROPPED');
  f.nextDay(2);
  await collector.activity('desktop', '1.0.1', 'x64');
  await f.waitFor(data => data.queue[0]?.attempts === 1);
  f.nextDay(9);
  collector = await f.start('win32');
  await f.waitFor(data => !data.queue.length);
  assert.equal(f.sent.length, 4);
});

test('disabling cancels an in-flight send, clears the queue and never replays the disabled window', async t => {
  const entered = Promise.withResolvers();
  let attempts = 0;
  const f = await fixture(t, async (_, { signal }) => {
    if (attempts++) return accepted();
    entered.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  let collector = await f.start();
  await collector.activity('desktop', '1.0.0', 'arm64');
  await f.waitFor(() => f.sent.length === 1);
  const signal = await entered.promise;
  await collector.setEnabled(false);
  assert(signal.aborted);
  assert.deepEqual((await f.read()).queue, []);
  collector = await f.start();
  assert.equal(collector.status().enabled, false);
  f.nextDay(1);
  await collector.activity('desktop', '2.0.0', 'arm64');
  assert.equal((await f.read()).lastDay, first);
  await collector.setEnabled(true);
  f.nextDay(7);
  await collector.activity('desktop', '3.0.0', 'arm64');
  await f.waitFor(data => !data.queue.length);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].body.activation, 'none');
  assert.equal(f.sent[1].body.retention_day, null);
  assert.equal(f.sent[1].body.version_change, null);
});

test('an offline installation keeps only seven days, does not invent retention and can stop during a stalled delivery', async t => {
  const f = await fixture(t, async () => { throw new TypeError('offline'); });
  const collector = await f.start();
  await collector.activity('desktop', '1.0.0', 'arm64');
  await f.waitFor(data => data.queue[0]?.attempts > 0);
  for (let day = 1; day <= 8; day++) {
    f.nextDay(day);
    await collector.activity('desktop', '1.0.0', 'arm64');
  }
  const { queue } = await f.read();
  assert.deepEqual(queue.map(item => item.report.day), Array.from({ length: 7 }, (_, i) => shiftDay(first, i + 2)));
  assert(f.sent.every(item => item.body.retention_day === null));
  await collector.close();
  const stalled = Promise.withResolvers();
  let signal;
  const next = await openTelemetry({ directory: f.directory, platform: 'darwin', now: () => Date.parse(shiftDay(first, 9)),
    fetchImpl(_, options) { signal = options.signal; return stalled.promise; } });
  next.start();
  await f.waitFor(() => signal);
  await next.close();
  assert(signal.aborted);
  stalled.resolve(accepted());
});

test('unknown and existing state are not new activations; invalid local data is never reset or forwarded', async t => {
  for (const [name, activation] of [['proxy.key', 'existing'], ['unclassified', 'unknown']]) {
    const f = await fixture(t);
    await writeFile(join(f.directory, name), 'local-only');
    const collector = await f.start();
    await collector.activity('portal', '1.2.3', 'arm64');
    const data = await f.waitFor(state => !state.queue.length);
    assert.equal(f.sent[0].body.activation, activation);
    assert(!f.sent[0].options.body.includes('local-only'));
    await collector.close();
    const corrupt = JSON.stringify({ ...data, queue: [{
      report: { ...f.sent[0].body, account: 'local-only' }, attempts: 0, due: 0,
    }] });
    await writeFile(f.file, corrupt);
    const reopened = await f.start();
    assert.equal(reopened.status().issue, 'TELEMETRY_STATE_UNREADABLE');
    await assert.rejects(reopened.activity('cli', '1.2.3', 'x64'), { code: 'TELEMETRY_STATE_UNREADABLE' });
    assert.equal(await readFile(f.file, 'utf8'), corrupt);
    assert.equal(f.sent.length, 1);
  }
});

test('only a release-stamped package can select production transport, never validation or CI', () => {
  const pkg = { name: 'rockfox-camp-cli', version: '1.2.3', camp: { revision: 'a'.repeat(40), telemetry: true } };
  assert.equal(telemetryRelease(pkg, {}), true);
  for (const key of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'CAMP_TEST_NO_UPDATES']) {
    assert.equal(telemetryRelease(pkg, { [key]: '1' }), false);
  }
  for (const changes of [{ private: true }, { name: 'rockfox-camp' }, { version: '1.2.3-dev' },
    { camp: { revision: pkg.camp.revision } }, { camp: { telemetry: true } }]) {
    assert.equal(telemetryRelease({ ...pkg, ...changes }, {}), false);
  }
});
