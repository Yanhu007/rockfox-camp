import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import source from '../package.json' with { type: 'json' };
import { openTelemetry, telemetryRelease } from '../packages/server/telemetry.mjs';
import { startCampServer } from '../packages/server/runtime.mjs';
import { callCamp } from '../packages/control-client/index.mjs';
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
    nextDay: (days, offset = 0) => { time = Date.parse(shiftDay(first, days)) + offset; },
  };
}

test('one immutable daily report per state directory across entries, restart, weeks, months, upgrades and returns', async t => {
  const f = await fixture(t);
  let collector = await f.start();
  assert.equal(collector.status().available, true);
  await Promise.all([
    collector.activity('desktop', '1.2.9', 'arm64'),
    collector.activity('cli', '1.0.0', 'arm64'),
    collector.activity('portal', '1.2.9', 'arm64'),
  ]);
  const state = await f.waitFor(data => data.confirmed);
  assert(!Object.hasOwn(state, 'enabled'));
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
    ['cli', 'none', false, true, 7, 'same'],
    ['desktop', 'none', true, false, 30, null],
  ]);
});

test('a lower version contributes to distribution without lowering the same-entry upgrade baseline', async t => {
  const f = await fixture(t);
  const collector = await f.start();
  await collector.activity('cli', '1.0.0', 'arm64');
  await f.waitFor(data => data.confirmed);
  f.nextDay(1);
  await collector.activity('desktop', '1.0.0', 'arm64');
  await collector.activity('cli', '3.0.0', 'arm64');
  await f.waitFor(data => !data.queue.length);
  f.nextDay(2);
  await collector.activity('cli', '2.0.0', 'arm64');
  await f.waitFor(data => !data.queue.length);
  f.nextDay(3);
  await collector.activity('cli', '3.0.0', 'arm64');
  await f.waitFor(data => !data.queue.length);
  assert.deepEqual(f.sent.map(({ body }) => [body.entry, body.version, body.version_change]), [
    ['cli', '1.0.0', null], ['desktop', '1.0.0', null], ['cli', '2.0.0', null], ['cli', '3.0.0', 'same'],
  ]);
});

test('an activity queued before midnight keeps its UTC day without persisting the precise activation time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const received = Date.parse('2026-12-31T23:59:59.999Z');
  let time = received;
  const collector = await openTelemetry({ directory: f.directory, platform: 'darwin', now: () => time, fetchImpl: accepted });
  t.after(() => collector.close());
  collector.start();
  const cli = collector.activity('cli', '1.0.0', 'arm64');
  time += 2;
  await Promise.all([cli, collector.activity('desktop', '1.0.0', 'arm64')]);
  const data = await f.read();
  assert.deepEqual(data.queue.map(({ report: r }) => [r.day, r.entry, r.first_in_month]),
    [['2026-12-31', 'cli', true], ['2027-01-01', 'desktop', true]]);
  assert(!JSON.stringify(data).includes(String(received)));
});

test('a concurrent private write cannot reschedule an acknowledged report before removal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reply = Promise.withResolvers();
  const f = await fixture(t, () => reply.promise);
  const collector = await f.start();
  await collector.activity('cli', '1.0.0', 'arm64');
  t.mock.timers.tick(1);
  await f.waitFor(() => f.sent.length === 1);
  f.nextDay(1);
  const activity = collector.activity('desktop', '1.0.0', 'arm64');
  reply.resolve(accepted());
  await activity;
  t.mock.timers.tick(1);
  assert.equal(f.sent.length, 1);
  await collector.activity('desktop', '1.0.0', 'arm64');
  t.mock.timers.tick(1);
  await f.waitFor(() => f.sent.length === 2);
  assert.deepEqual(f.sent.map(s => s.body.day), [first, shiftDay(first, 1)]);
});

test('restarting during a send preserves the backoff and cannot exceed the last attempt', async t => {
  const f = await fixture(t, (_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const collector = await f.start();
  await collector.activity('portal', '1.0.0', 'arm64');
  await f.waitFor(() => f.sent.length === 1);
  await collector.close();
  const state = await f.read();
  assert.equal(state.queue[0].attempts, 1);
  assert(state.queue[0].due > Date.parse(first));
  const restart = await f.start();
  await restart.activity('portal', '1.0.0', 'arm64');
  await delay(25);
  assert.equal(f.sent.length, 1);
  await restart.close();
  state.queue[0].attempts = 35;
  state.queue[0].due = 0;
  await writeFile(f.file, JSON.stringify(state));
  const last = await f.start();
  await f.waitFor(() => f.sent.length === 2);
  await last.close();
  assert.equal(f.sent[0].options.body, f.sent[1].options.body);
  assert.deepEqual((await f.read()).queue, []);
  const final = await f.start();
  await final.activity('portal', '1.0.0', 'arm64');
  assert.deepEqual((await f.read()).queue, []);
  assert.equal(f.sent.length, 2);
});

test('lost replies retry the same bytes after restart; permanent errors drop and a stale queue expires', async t => {
  const results = [429, 204, 400, 503];
  const f = await fixture(t, () => new Response(null, { status: results.shift() }));
  let collector = await f.start('win32');
  await collector.activity('cli', '1.0.0', 'x64');
  await f.waitFor(data => data.queue[0]?.attempts === 1 && collector.status().issue === 'TELEMETRY_RETRY');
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
  await f.waitFor(data => data.queue[0]?.attempts === 1 && collector.status().issue === 'TELEMETRY_RETRY');
  f.nextDay(9);
  collector = await f.start('win32');
  await f.waitFor(data => !data.queue.length);
  assert.equal(f.sent.length, 4);
});

test('an activation reply crossing the seven-day cutoff preserves the successor and only credits accepted cohorts', async t => {
  for (const status of [204, 400]) {
    const reply = Promise.withResolvers();
    const f = await fixture(t, () => {
      if (f.sent.length === 1) return new Response(null, { status: 503 });
      if (f.sent.length === 2) return reply.promise;
      return accepted();
    });
    let collector = await f.start();
    await collector.activity('cli', '1.0.0', 'arm64');
    await f.waitFor(() => collector.status().issue === 'TELEMETRY_RETRY');
    f.nextDay(7, -200);
    collector = await f.start();
    await f.waitFor(() => f.sent.length === 2);
    assert.equal(f.sent[0].options.body, f.sent[1].options.body);
    f.nextDay(7, 100);
    await collector.activity('desktop', '1.0.0', 'arm64');
    const successor = (await f.read()).queue[0].report;
    assert.equal(successor.day, shiftDay(first, 7));
    reply.resolve(new Response(null, { status }));
    const after = await f.waitFor(data => !data.queue.length);
    assert.equal(after.confirmed, status === 204);
    assert.equal(f.sent[2].body.report_id, successor.report_id);
    f.nextDay(30);
    collector = await f.start();
    await collector.activity('portal', '1.0.0', 'arm64');
    await f.waitFor(data => !data.queue.length);
    assert.deepEqual(f.sent.slice(2).map(item => item.body.retention_day), status === 204 ? [7, 30] : [null, null]);
  }
});

test('a pre-release v1 state keeps its last active day without carrying over a preference', async t => {
  const f = await fixture(t);
  await writeFile(f.file, JSON.stringify({
    format: 1, enabled: false, activation: 'none', firstDay: null, confirmed: false, lastDay: first, versions: {}, queue: [],
  }));
  const collector = await f.start();
  await collector.activity('portal', '1.0.0', 'arm64');
  f.nextDay(7);
  await collector.activity('portal', '1.0.0', 'arm64');
  const state = await f.waitFor(data => !data.queue.length);
  assert(!Object.hasOwn(state, 'enabled'));
  assert.deepEqual(f.sent.map(({ body }) => [body.day, body.activation, body.retention_day]),
    [[shiftDay(first, 7), 'none', null]]);
});

test('an offline installation keeps only seven days, does not invent retention and can stop during a stalled delivery', async t => {
  const f = await fixture(t, async () => { throw new TypeError('offline'); });
  const collector = await f.start();
  await collector.activity('desktop', '1.0.0', 'arm64');
  await f.waitFor(data => data.queue[0]?.attempts > 0 && collector.status().issue === 'TELEMETRY_RETRY');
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

test('only an approved staged payload can select production transport; metadata alone cannot enable it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'camp-stamp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Substitute npm's inventory and archive steps; exercise the real staging code without packaging or publishing.
  const npm = join(root, 'fixture.cjs');
  await writeFile(npm, `
    const fs = require('node:fs');
    const path = require('node:path');
    const files = ['LICENSE','start-camp-server.vbs','admin/index.html','admin/app.js',
      ...fs.readdirSync('admin/modules').filter(name => name.endsWith('.js')).map(name => 'admin/modules/' + name),
      ...fs.readdirSync('.').filter(name => name.endsWith('.mjs')),
      ...['packages','apps/cli'].flatMap(dir => fs.readdirSync(dir, { recursive: true })
        .filter(name => name.endsWith('.mjs')).map(name => path.posix.join(dir, ...name.split(path.sep))))];
    if (process.argv.includes('--dry-run')) console.log(JSON.stringify([{ files: files.map(path => ({ path })) }]));
    else {
      const out = process.argv.at(-1);
      const { name, version } = require(path.resolve('package.json'));
      const filename = name + '-' + version + '.tgz';
      fs.cpSync(process.cwd(), path.join(out, 'stage'), { recursive: true });
      fs.writeFileSync(path.join(out, filename), 'fixture');
      console.log(JSON.stringify([{ name, version, filename, files: [...files, 'package.json'].map(path => ({ path })) }]));
    }
  `);
  const revision = 'a'.repeat(40);
  async function staged(enabled) {
    const out = join(root, String(enabled));
    execFileSync(process.execPath, ['scripts/pack-cli.mjs', '--out', out], { env: {
      HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
      npm_execpath: npm, GITHUB_SHA: revision, GITHUB_RUN_ID: '123', GITHUB_REF: `refs/tags/v${source.version}`,
      GITHUB_REPOSITORY: 'Yanhu007/rockfox-camp', GITHUB_EVENT_NAME: 'push', GITHUB_REF_PROTECTED: 'true',
      GITHUB_ACTOR: 'Yanhu007', CAMP_TELEMETRY_ENABLED: String(enabled),
    } });
    const directory = join(out, 'stage');
    const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    assert.equal(pkg.private, true);
    const mod = await import(pathToFileURL(join(directory, 'packages/server/telemetry.mjs')));
    const payload = await verifyPayload(directory, source.version, revision);
    assert.equal(mod.telemetryRelease(pkg, {}), enabled);
    return { ...payload, pkg, mod, directory };
  }
  const off = await staged(false);
  const { pkg, mod, payloadSha256, directory } = await staged(true);
  assert.notEqual(off.payloadSha256, payloadSha256);
  assert.equal(telemetryRelease({ ...pkg, camp: { ...pkg.camp, telemetry: true } }, {}), false);
  await t.test('inherited terminal streams alone do not count; answering a management prompt does', async () => {
    const state = join(root, 'state');
    const reports = [];
    const server = await startCampServer({
      home: root, directory: state, env: {}, port: 0, platform: 'darwin', notify: async () => {},
      providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {} },
      telemetryFetch: async (_, options) => { reports.push(JSON.parse(options.body)); return accepted(); },
    });
    const run = (args, input = '') => {
      const result = promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        for (const stream of [process.stdin, process.stdout, process.stderr]) {
          Object.defineProperty(stream, 'isTTY', { value: true });
        }
        const { runManagement } = await import('./apps/cli/index.mjs');
        process.exitCode = await runManagement(process.argv.slice(1));
      `, ...args], {
        cwd: directory, timeout: 10_000,
        env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, ROCKFOX_CAMP_HOME: state },
      });
      result.child.stdin.end(input);
      return result;
    };
    const lastDay = async () => {
      await callCamp('telemetry.status', {}, { directory: state });
      return JSON.parse(await readFile(join(state, 'telemetry.json'), 'utf8')).lastDay;
    };
    try {
      await run(['portal', '--print-url']);
      await run(['usage', 'clear', '--confirm']);
      assert.equal(await lastDay(), null);
      const { stderr } = await run(['usage', 'clear'], 'y\n');
      assert.match(stderr, /\[y\/N\]/);
      assert(await lastDay());
      for (let i = 0; !reports.length && i < 100; i++) await delay(10);
      assert.deepEqual(reports.map(r => r.entry), ['cli']);
    } finally { await server.close(); }
  });
  await writeFile(join(directory, 'package.json'), JSON.stringify(off.pkg));
  await assert.rejects(verifyPayload(directory, source.version, revision), /digest mismatch/);
  for (const key of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'CAMP_TEST_NO_UPDATES']) {
    assert.equal(mod.telemetryRelease(pkg, { [key]: '1' }), false);
  }
  for (const changes of [{ private: false }, { name: 'rockfox-camp' }, { version: '1.2.3-dev' }, { camp: {} }]) {
    assert.equal(mod.telemetryRelease({ ...pkg, ...changes }, {}), false);
  }
});
