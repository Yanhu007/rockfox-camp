import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClientManager } from '../clientManager.mjs';
import { installAgy, resolveAgyRelease } from '../clientInstaller.mjs';
import { CLIENT_REGISTRY } from '../clientRegistry.mjs';
import { checkGatewaySettings } from '../antigravity.mjs';
import { desktopCandidates } from '../desktopPlatform.mjs';
import { vscodeModelsPath } from '../clients.mjs';
import { provisionVSCodeKey, clientKey } from '../clientIdentity.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'rockfox-hub-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, directory: home, platform: 'darwin', arch: 'arm64', env: {} };
}

test('Windows scheduled launcher retries interrupted Node and preserves the state directory', {
  skip: process.platform !== 'win32',
}, async t => {
  const { home } = await fixture(t);
  const app = join(home, 'app', 'node_modules', 'rockfox-camp');
  await mkdir(app, { recursive: true });
  const script = join(home, 'start-gateway.ps1');
  await writeFile(script, await readFile(new URL('../start-gateway.ps1', import.meta.url)));
  const launcher = join(home, 'start-gateway-hidden.vbs');
  await writeFile(launcher, await readFile(new URL('../start-gateway-hidden.vbs', import.meta.url)));
  await writeFile(join(app, 'cli.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    assert.equal(process.cwd(), process.env.COPILOT_PROXY_HOME);
    assert.deepEqual(process.argv.slice(2), ['serve', '--port', '18189']);
    assert(!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN);
    if (!existsSync('attempt')) {
      writeFileSync('attempt', '');
      process.exit(-1073741510);
    }
    console.log('recovered');
  `);
  const run = node => execFileSync('wscript.exe', ['//B', '//NoLogo', launcher, node], {
    env: { ...process.env, GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture' }, timeout: 25000,
  });
  assert.throws(() => run(join(home, 'missing.exe')), error => error.status === 1);
  run(process.execPath);
  assert.equal((await readFile(join(home, 'service.stdout.log'), 'utf8')).trim(), 'recovered');
  assert.match(await readFile(join(home, 'service.stderr.log'), 'utf8'), /0xC000013A, failure 1/);
});

test('platform catalog respects managed settings, XDG and platform installation boundaries', async t => {
  const base = await fixture(t);
  const context = { ...base, platform: 'win32', arch: 'x64', home: 'C:\\Users\\demo' };
  assert.equal(desktopCandidates('vscode', context)[0], 'C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe');
  await assert.rejects(checkGatewaySettings(async file => {
    assert.equal(file, 'D:\\Managed\\Antigravity\\admin_settings.json');
    return '{"models":[]}';
  }, { ProgramData: 'D:\\Managed' }, 'win32'), { code: 'ANTIGRAVITY_GATEWAY_CONFLICT' });
  const windows = createClientManager({ ...context, install: async () => {} });
  await windows.initialize(() => []);
  assert.deepEqual(
    windows.catalog({}).entries.filter(entry => entry.automatic).map(entry => entry.id).sort(),
    ['antigravity-app', 'antigravity-cli', 'codex-cli', 'vscode'],
  );
  assert(windows.catalog({}).entries.some(entry => entry.id === 'antigravity-cli' && entry.supported));
  assert(windows.catalog({}).entries.some(entry => entry.id === 'codex-cli' && entry.supported));
  const linux = createClientManager({ ...base, platform: 'linux', arch: 'x64', install: async () => {} });
  await linux.initialize(() => []);
  assert.deepEqual(
    linux.catalog({}).entries.filter(entry => entry.automatic).map(entry => entry.id).sort(),
    ['antigravity-cli', 'codex-cli'],
  );
  assert.equal(vscodeModelsPath(base.home, 'linux', { XDG_CONFIG_HOME: base.directory }),
    join(base.directory, 'Code', 'User', 'chatLanguageModels.json'));
  await provisionVSCodeKey({ directory: base.directory, key: 'local' });
  const value = await readFile(join(base.directory, 'vscode.key'), 'utf8');
  assert.equal(value, clientKey('local', 'vscode'));
  assert.notEqual(value, clientKey('local', 'codex'));
});

test('Linux CLI releases require both the official Linux URL and the pinned archive digest', async () => {
  const entry = CLIENT_REGISTRY.find(item => item.id === 'antigravity-cli');
  const release = { version: '1.6.1',
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/linux-x64/cli_linux_x64.tar.gz',
    sha512: '30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0' };
  const resolve = () => resolveAgyRelease(entry, async url => {
    assert(url.endsWith('/linux_amd64.json'));
    return Response.json(release);
  }, 'linux');
  assert.equal((await resolve()).platform, 'linux-x64');
  release.sha512 = '0'.repeat(128);
  await assert.rejects(resolve(), { code: 'CLIENT_RELEASE_CHANGED' });
  release.url = release.url.replace('linux-x64', 'darwin-arm');
  await assert.rejects(resolve(), { code: 'CLIENT_RELEASE_INVALID' });
});

test('large catalog searches metadata only and never repopulates deliberately removed members', async t => {
  const options = await fixture(t);
  const extra = 500 - CLIENT_REGISTRY.length;
  const registry = [...CLIENT_REGISTRY, ...Array.from({ length: extra }, (_, i) => ({
    id: `example-${i}`, name: `Example ${i}`, publisher: 'Fixture', kind: 'desktop', platforms: ['darwin'],
  }))];
  let probes = 0;
  const hub = createClientManager({ ...options, registry, detect: async () => { probes++; return { status: 'installed' }; } });
  await hub.initialize(() => ['codex', `example-${extra - 1}`]);
  assert.equal(hub.members().length, 2);
  const first = hub.catalog({});
  assert.equal(first.total, 500);
  assert.equal(first.entries.length, 24);
  assert.notEqual(hub.catalog({ cursor: first.next }).entries[0].id, first.entries[0].id);
  assert(!first.entries.some(item => item.added));
  assert.deepEqual(hub.catalog({ q: 'AgY', kind: 'cli' }).entries.map(item => item.id), ['antigravity-cli']);
  assert.equal(probes, 0);
  await hub.inspect('claude');
  assert.equal(probes, 1);
  assert.equal(hub.members().length, 2);
  await Promise.all([hub.membership('codex', true), hub.membership(`example-${extra - 1}`, false)]);
  await hub.membership('codex', false);
  const reopened = createClientManager({ ...options, registry });
  await reopened.initialize(() => assert.fail('must not repeat migration'));
  assert.deepEqual(reopened.members(), []);
});

test('restart evidence survives a gateway restart but not a new app process', async t => {
  let pid = 42;
  const startedAt = Date.now() - 60000;
  const options = { ...await fixture(t), detect: async () => ({ status: 'installed', running: true, pid, startedAt }) };
  const id = 'codex';
  const first = createClientManager(options);
  await first.initialize(() => [id]);
  const { installation } = await first.inspect(id);
  assert.equal(await first.restartRequired(id, installation, ['previous']), false);
  assert.equal(await first.restartRequired(id, installation, ['current']), true);
  await first.close();

  const restored = createClientManager(options);
  await restored.initialize(() => []);
  const same = await restored.inspect(id);
  assert.equal(await restored.restartRequired(id, same.installation, ['current']), true);
  pid++;
  const next = await restored.inspect(id);
  assert.equal(await restored.restartRequired(id, next.installation, ['current']), false);
  assert.equal(await restored.restartRequired(id, next.installation, ['previous']), true);
  await restored.close();
});

test('quick open never starts an exited app or launches a removed member', async t => {
  const calls = [];
  let running = true;
  const hub = createClientManager({
    ...await fixture(t),
    detect: async () => ({ status: 'installed', running }),
    open: async (item, options) => calls.push([item.id, options.running]),
  });
  await hub.initialize(() => ['codex']);
  await hub.runClient('codex', 'open');
  running = false;
  await assert.rejects(hub.runClient('codex', 'open'), { code: 'CLIENT_STATE_CHANGED' });
  await hub.membership('codex', false);
  await assert.rejects(hub.runClient('codex', 'start'), { code: 'INVALID_CLIENT' });
  assert.deepEqual(calls, [['codex', true]]);
});

test('installation requires a confirmed current release, deduplicates, cancels and recovers without replay', async t => {
  const options = await fixture(t);
  const client = 'antigravity-cli';
  let attempts = 0;
  const inputs = {
    ...options,
    detect: async () => ({ status: 'missing' }),
    resolve: async () => ({ revision: 'current', version: '1.6.1' }),
    install: async ({ signal, phase }) => {
      attempts++;
      await phase('downloading');
      signal.throwIfAborted();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  };
  const hub = createClientManager(inputs);
  await hub.initialize(() => []);
  const request = { client, confirm: true, revision: (await hub.plan(client)).revision };
  await assert.rejects(hub.start({ ...request, confirm: false }), { code: 'CLIENT_INSTALL_CONFIRMATION_REQUIRED' });
  await assert.rejects(hub.start({ ...request, revision: 'changed' }), { code: 'CLIENT_RELEASE_CHANGED' });
  assert.equal(attempts, 0);
  const [a, b] = await Promise.all([hub.start(request), hub.start(request)]);
  assert.equal(a.id, b.id);
  assert.deepEqual(hub.members(), []);
  await assert.rejects(hub.membership(client, false), { code: 'CLIENT_INSTALL_BUSY' });
  const snapshot = await readFile(join(options.home, 'client-hub.json'));
  hub.job(a.id, true);
  await hub.close();
  assert.equal(hub.job(a.id).phase, 'cancelled');
  assert.deepEqual(hub.members(), []);
  await writeFile(join(options.home, 'client-hub.json'), snapshot);
  const recovered = createClientManager(inputs);
  await recovered.initialize(() => []);
  assert.equal(recovered.job(a.id).code, 'CLIENT_INSTALL_INTERRUPTED');
  assert.equal(attempts, 1);
});

test('the service completes onboarding without a polling browser and never adds a failed configuration', async t => {
  const options = await fixture(t);
  const client = 'antigravity-cli';
  let installed = false;
  const hub = createClientManager({
    ...options,
    detect: async () => ({ status: installed ? 'installed' : 'missing' }),
    resolve: async () => ({ revision: 'release', version: '1.6.1' }),
    install: async () => { installed = true; },
  });
  await hub.initialize(() => []);
  const revision = (await hub.plan(client)).revision;
  const job = await hub.start({ client, revision, confirm: true }, async () => {
    assert(installed);
    throw new Error('fixture write failure');
  });
  for (const deadline = Date.now() + 15_000; Date.now() < deadline && hub.job(job.id).phase !== 'failed';) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(hub.job(job.id).phase, 'failed');
  assert.equal((await hub.inspect(client)).installation.status, 'installed');
  assert.deepEqual(hub.members(), []);
  await hub.close();
});

test('background launch failure survives restart and clears only after successful retry', async t => {
  const client = 'antigravity-cli';
  let installed = false;
  const options = {
    ...await fixture(t),
    detect: async () => ({ status: installed ? 'installed' : 'missing' }),
    resolve: async () => ({ revision: 'release', version: '1.6.1' }),
    install: async () => { installed = true; },
  };
  const hub = createClientManager(options);
  await hub.initialize(() => []);
  const revision = (await hub.plan(client)).revision;
  await hub.start({ client, confirm: true, revision }, async () => ({
    outcome: 'launch_failed', code: 'ANTIGRAVITY_TERMINAL_TIMEOUT',
  }));
  for (const deadline = Date.now() + 15_000; Date.now() < deadline && !hub.members().length;) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await hub.close();
  const restored = createClientManager(options);
  await restored.initialize(() => []);
  assert.equal(restored.members()[0].launchError, 'ANTIGRAVITY_TERMINAL_TIMEOUT');
  await assert.rejects(restored.runClient(client, 'session', async () => { throw new Error('unavailable'); }));
  assert.equal(restored.members()[0].launchError, 'ANTIGRAVITY_TERMINAL_TIMEOUT');
  await restored.runClient(client, 'session', async () => ({ outcome: 'terminal' }));
  await restored.close();
  const reopened = createClientManager(options);
  await reopened.initialize(() => []);
  assert.equal(reopened.members()[0].launchError, null);
});

test('installation exposes live download progress in memory without polluting persisted state', async t => {
  const client = 'antigravity-cli';
  let installed = false;
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const options = {
    ...await fixture(t),
    detect: async () => ({ status: installed ? 'installed' : 'missing' }),
    resolve: async () => ({ revision: 'release', version: '1.6.1' }),
    install: async ({ phase, progress }) => {
      await phase('downloading');
      progress({ bytes: 50 * 1024 * 1024, totalBytes: 200 * 1024 * 1024 });
      await gate;
      installed = true;
    },
  };
  const hub = createClientManager(options);
  await hub.initialize(() => []);
  const revision = (await hub.plan(client)).revision;
  const started = await hub.start({ client, confirm: true, revision });
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && hub.job(started.id).progress?.percent !== 25;) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const live = hub.job(started.id);
  assert.equal(live.phase, 'downloading');
  assert.equal(live.progress.percent, 25);
  assert.equal(live.progress.bytes, 50 * 1024 * 1024);
  assert.equal(live.progress.totalBytes, 200 * 1024 * 1024);
  releaseGate();
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && hub.job(started.id).phase !== 'completed';) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(hub.job(started.id).progress, undefined);
  const persisted = JSON.parse(await readFile(join(options.directory, 'client-hub.json'), 'utf8'));
  assert.equal('progress' in persisted.job, false);
  await hub.close();
});

test('installation validates official release, digest and signer before exclusive publication', {
  skip: process.platform === 'win32',
}, async t => {
  const { home, env } = await fixture(t);
  const entry = CLIENT_REGISTRY.find(item => item.id === 'antigravity-cli');
  await writeFile(join(home, 'antigravity'), 'fixture');
  const archive = execFileSync('/usr/bin/tar', ['-czf', '-', 'antigravity'], { cwd: home });
  const release = {
    version: '1.6.1', sha512: createHash('sha512').update(archive).digest('hex'),
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-123/darwin-arm/cli_mac_arm64.tar.gz',
  };
  await assert.rejects(resolveAgyRelease(entry, async () => Response.json({ ...release, url: 'https://example.org' })),
    { code: 'CLIENT_RELEASE_INVALID' });
  const plan = await resolveAgyRelease(entry, async () => Response.json(release));
  const run = (verify, bytes = archive) => installAgy({
    home, env, plan, signal: AbortSignal.timeout(10000), phase: async () => {},
  }, async () => new Response(bytes), verify);
  const bin = join(home, '.local', 'bin');
  await mkdir(bin, { recursive: true });
  await assert.rejects(run(() => assert.fail('signature must not be checked'), 'wrong'), { code: 'CLIENT_CHECKSUM_FAILED' });
  await assert.rejects(run(() => { throw new Error('wrong signer'); }), { code: 'CLIENT_SIGNATURE_FAILED' });
  assert.deepEqual(await readdir(bin), []);
  await run(async path => assert.equal(await readFile(path, 'utf8'), 'fixture'));
  assert.deepEqual(await readdir(bin), ['agy']);
  await writeFile(join(bin, 'agy'), 'user managed');
  await assert.rejects(run(async () => {}), { code: 'CLIENT_ALREADY_INSTALLED' });
  assert.equal(await readFile(join(bin, 'agy'), 'utf8'), 'user managed');
});
