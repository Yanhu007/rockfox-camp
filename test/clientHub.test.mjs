import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClientManager } from '../clientManager.mjs';
import {
  installAgy, installClaudeCode, installClient, resolveAgyRelease, resolveClientRelease, resolveLatestClientRelease,
  withVerifiedWindowsInstaller,
} from '../clientInstaller.mjs';
import { CLIENT_REGISTRY, codexCliSessionArgs, compareVersions, detectCopilotExtension } from '../clientRegistry.mjs';
import { checkGatewaySettings } from '../antigravity.mjs';
import { desktopCandidates } from '../desktopPlatform.mjs';
import { vscodeModelsPath } from '../clients.mjs';
import { provisionVSCodeKey, clientKey } from '../clientIdentity.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'rockfox-hub-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, directory: home, platform: 'darwin', arch: 'arm64', env: {} };
}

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
    ['antigravity-app', 'antigravity-cli', 'claude', 'claude-code', 'codex-cli', 'vscode'],
  );
  assert(windows.catalog({}).entries.some(entry => entry.id === 'antigravity-cli' && entry.supported));
  assert(windows.catalog({}).entries.some(entry => entry.id === 'codex-cli' && entry.supported));
  assert(windows.catalog({}).entries.some(entry => entry.id === 'claude-code' && entry.supported));
  const linux = createClientManager({ ...base, platform: 'linux', arch: 'x64', install: async () => {} });
  await linux.initialize(() => []);
  assert.deepEqual(
    linux.catalog({}).entries.filter(entry => entry.automatic).map(entry => entry.id).sort(),
    ['antigravity-cli', 'claude-code', 'codex-cli'],
  );
  assert.equal(vscodeModelsPath(base.home, 'linux', { XDG_CONFIG_HOME: base.directory }),
    join(base.directory, 'Code', 'User', 'chatLanguageModels.json'));
  await provisionVSCodeKey({ directory: base.directory, key: 'local' });
  const value = await readFile(join(base.directory, 'vscode.key'), 'utf8');
  assert.equal(value, clientKey('local', 'vscode'));
  assert.notEqual(value, clientKey('local', 'codex'));
});

test('Copilot detection checks the active editor bundle as well as user extensions', async t => {
  const options = await fixture(t);
  const { home } = options;
  const manifest = JSON.stringify({ publisher: 'GitHub', name: 'copilot-chat' });
  async function bundle(resources) {
    const folder = join(resources, 'app', 'extensions', 'copilot');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), manifest);
  }
  const mac = join(home, 'Visual Studio Code.app');
  await bundle(join(mac, 'Contents', 'Resources'));
  assert.equal(await detectCopilotExtension(mac, options), true);

  const windows = { home, platform: 'win32' };
  const exe = join(home, 'Code.exe');
  await bundle(join(home, 'resources'));
  assert.equal(await detectCopilotExtension(exe, windows), true);
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin', 'code.cmd'), '"%~dp0..\\Code.exe" "%~dp0..\\123456abcd\\resources\\app\\out\\cli.js" %*\r\n');
  await bundle(join(home, '0123456789', 'resources'));
  assert.equal(await detectCopilotExtension(exe, windows), false, 'ignore previous builds');
  const resources = join(home, '123456abcd', 'resources');
  await bundle(resources);
  assert.equal(await detectCopilotExtension(exe, windows), true);
  const file = join(resources, 'app', 'extensions', 'copilot', 'package.json');
  await writeFile(file, JSON.stringify({ publisher: 'other', name: 'copilot-chat' }));
  assert.equal(await detectCopilotExtension(exe, windows), false);
  await writeFile(file, '{');
  assert.equal(await detectCopilotExtension(exe, windows), null);
  await mkdir(join(home, '.vscode', 'extensions', 'github.copilot-chat-0.79.0'), { recursive: true });
  assert.equal(await detectCopilotExtension(exe, windows), true);
});

test('Windows installer verification never hands off a changed plan or unverified bytes', {
  skip: process.platform !== 'win32',
}, async t => {
  const download = t.mock.method(globalThis, 'fetch', async () => new Response('incomplete installer'));
  for (const id of ['vscode', 'claude']) {
    const entry = CLIENT_REGISTRY.find(item => item.id === id);
    const plan = resolveClientRelease(entry);
    const phases = [];
    const verify = plan => withVerifiedWindowsInstaller({
      entry, plan, phase: async name => phases.push(name), signal: AbortSignal.timeout(5000),
    }, () => assert.fail('unexpected installer handoff'));
    const before = download.mock.callCount();
    await assert.rejects(verify({ ...plan, revision: 'expired' }), { code: 'CLIENT_RELEASE_CHANGED' });
    assert.equal(download.mock.callCount(), before);
    await assert.rejects(verify(plan), { code: 'CLIENT_CHECKSUM_FAILED' });
    assert.deepEqual(phases, ['downloading', 'verifying']);
  }
});

test('Codex CLI installs only the complete pinned package and never publishes unverified downloads', async t => {
  const { home, env } = await fixture(t);
  const entry = CLIENT_REGISTRY.find(item => item.id === 'codex-cli');
  for (const [platform, vendor] of [['win32', 'pc-windows-msvc'], ['darwin', 'apple-darwin'], ['linux', 'unknown-linux-musl']]) {
    for (const [arch, cpu] of [['x64', 'x86_64'], ['arm64', 'aarch64']]) {
      const release = resolveClientRelease(entry, platform, arch);
      assert.equal(release.url, `https://github.com/openai/codex/releases/download/rust-v${release.version}/codex-package-${cpu}-${vendor}.tar.gz`);
    }
  }
  const plan = resolveClientRelease(entry);
  const phases = [];
  const run = plan => installClient({ entry, plan, home, env, signal: AbortSignal.timeout(5000),
    phase: async name => phases.push(name) });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('bare executable'));
  await assert.rejects(run({ ...plan, revision: 'old' }), { code: 'CLIENT_RELEASE_CHANGED' });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(run(plan), { code: 'CLIENT_CHECKSUM_FAILED' });
  assert.deepEqual(phases, ['downloading', 'verifying']);
  const parent = process.platform === 'win32' ? join(home, 'AppData', 'Local') : join(home, '.local', 'lib');
  assert.deepEqual(await readdir(parent), []);
});

test('single-file Codex uses its embedded server only when supported; full packages and wrappers are untouched', async t => {
  const { home } = await fixture(t);
  const bin = join(home, 'bin');
  await mkdir(bin);
  const file = join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex');
  await writeFile(file, 'fixture');
  const help = async (path, args) => {
    assert.equal(path, file);
    assert.deepEqual(args, ['--help']);
    return { stdout: 'Options:\n      --no-daemon\r\n          Run without the shared background server' };
  };
  assert.deepEqual(await codexCliSessionArgs(file, help), ['--no-daemon']);
  assert.deepEqual(await codexCliSessionArgs(file, async () => ({ stdout: 'Options:\n --no-daemon-update' })), []);
  const wrapper = join(bin, 'codex.cmd');
  await writeFile(wrapper, 'fixture');
  const unexpected = async () => assert.fail('should not query standalone options');
  assert.deepEqual(await codexCliSessionArgs(wrapper, unexpected), []);
  await writeFile(join(home, 'codex-package.json'), '{}');
  assert.deepEqual(await codexCliSessionArgs(file, unexpected), []);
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

test('dynamic latest release resolvers validate vendor feeds for Claude Code, Codex CLI, VS Code, Codex and Claude Desktop', async () => {
  assert.equal(compareVersions('2.1.358', '2.1.266'), 1);
  assert.equal(compareVersions('26.1218.51550', '26.1215.41732'), 1);
  assert.equal(compareVersions('1.151.1', '1.151.1'), 0);

  const byId = id => CLIENT_REGISTRY.find(item => item.id === id);
  const sha = 'a'.repeat(64);
  const cc = await resolveLatestClientRelease(byId('claude-code'), 'darwin', 'arm64', {
    fetchRelease: async url => url.endsWith('/latest')
      ? new Response('2.1.358\n')
      : Response.json({ version: '2.1.358', platforms: { 'darwin-arm64': { binary: 'claude', checksum: sha } } }),
  });
  assert.equal(cc.version, '2.1.358');
  assert.equal(cc.sha256, sha);
  assert(cc.url.endsWith('/2.1.358/darwin-arm64/claude'));

  const codexCli = await resolveLatestClientRelease(byId('codex-cli'), 'darwin', 'arm64', {
    fetchRelease: async () => Response.json({
      tag_name: 'rust-v0.180.0',
      assets: [{
        name: 'codex-package-aarch64-apple-darwin.tar.gz',
        browser_download_url: 'https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-package-aarch64-apple-darwin.tar.gz',
        digest: `sha256:${sha}`,
      }],
    }),
  });
  assert.equal(codexCli.version, '0.180.0');
  assert.equal(codexCli.sha256, sha);

  const vs = await resolveLatestClientRelease(byId('vscode'), 'win32', 'x64', {
    fetchRelease: async () => Response.json({
      productVersion: '1.152.0',
      url: 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/abc/VSCodeUserSetup-x64-1.152.0.exe',
      sha256hash: sha,
    }),
  });
  assert.equal(vs.version, '1.152.0');
  assert.equal(vs.sha256, sha);

  const codexApp = await resolveLatestClientRelease(byId('codex'), 'darwin', 'arm64', {
    fetchRelease: async () => new Response(
      '<rss><channel><item><sparkle:shortVersionString>26.1218.51550</sparkle:shortVersionString>'
      + '<enclosure url="https://persistent.oaistatic.com/codex-app-prod/ChatGPT-darwin-arm64-26.1218.51550.zip"/></item></channel></rss>',
    ),
  });
  assert.equal(codexApp.version, '26.1218.51550');

  const claudeApp = await resolveLatestClientRelease(byId('claude'), 'darwin', 'arm64', {
    fetchRelease: async () => Response.json({
      currentRelease: '19.39161.8',
      releases: [{
        version: '19.39161.8',
        updateTo: { url: 'https://downloads.claude.ai/releases/darwin/universal/19.39161.8/Claude-abc.zip' },
      }],
    }),
  });
  assert.equal(claudeApp.version, '19.39161.8');

  await assert.rejects(resolveLatestClientRelease(byId('vscode'), 'darwin', 'arm64', {
    fetchRelease: async () => Response.json({ productVersion: '1.152.0', url: 'https://evil.example/code.zip', sha256hash: sha }),
  }), { code: 'CLIENT_RELEASE_INVALID' });

  const fallbackPlan = await resolveLatestClientRelease(byId('codex-cli'), 'darwin', 'arm64', {
    fetchRelease: async () => { throw new Error('network down'); },
    allowFallback: true,
  });
  assert.equal('fallback' in fallbackPlan, false);
  const { revision: fbRev, ...fbBody } = fallbackPlan;
  assert.equal(fbRev, createHash('sha256').update(JSON.stringify(fbBody)).digest('hex'));

  const winClaudeCheck = await resolveLatestClientRelease(byId('claude'), 'win32', 'x64', {
    fetchRelease: async () => new Response('AAA AnthropicClaude-21.0.0-full.nupkg 123\n'),
    allowFallback: false,
  });
  assert.equal(winClaudeCheck.version, '21.0.0');
  assert.equal(winClaudeCheck.manualUpgrade, true);
  const winClaudeInstall = await resolveLatestClientRelease(byId('claude'), 'win32', 'x64', {
    fetchRelease: async () => new Response('AAA AnthropicClaude-21.0.0-full.nupkg 123\n'),
    allowFallback: true,
  });
  assert.equal(winClaudeInstall.manualUpgrade, undefined);
  const { revision: wcRev, ...wcBody } = winClaudeInstall;
  assert.equal(wcRev, createHash('sha256').update(JSON.stringify(wcBody)).digest('hex'));
});

test('Claude Code installs with checksum and signature verification and upgrades atomically in place', {
  skip: process.platform === 'win32',
}, async t => {
  const { home, env } = await fixture(t);
  const entry = CLIENT_REGISTRY.find(item => item.id === 'claude-code');
  const v1Bytes = Buffer.from('#!/bin/sh\necho "2.1.266 (Claude Code)"\n');
  const v2Bytes = Buffer.from('#!/bin/sh\necho "2.1.358 (Claude Code)"\n');
  const key = `${process.platform}-${process.arch}`;
  const makePlan = async (version, bytes) => resolveLatestClientRelease(entry, process.platform, process.arch, {
    fetchRelease: async url => url.endsWith('/latest')
      ? new Response(`${version}\n`)
      : Response.json({
        version,
        platforms: { [key]: { binary: 'claude', checksum: createHash('sha256').update(bytes).digest('hex') } },
      }),
  });
  const plan1 = await makePlan('2.1.266', v1Bytes);
  await installClaudeCode({
    plan: plan1, home, env, signal: AbortSignal.timeout(10000), phase: async () => {},
  }, async () => new Response(v1Bytes), async () => {});
  const binPath = join(home, '.local', 'bin', 'claude');
  assert.equal(await readFile(binPath, 'utf8'), v1Bytes.toString('utf8'));
  await assert.rejects(installClaudeCode({
    plan: plan1, home, env, signal: AbortSignal.timeout(10000), phase: async () => {},
  }, async () => new Response(v1Bytes), async () => {}), { code: 'CLIENT_ALREADY_INSTALLED' });

  const plan2 = await makePlan('2.1.358', v2Bytes);
  await installClaudeCode({
    plan: plan2, home, env, signal: AbortSignal.timeout(10000), phase: async () => {}, upgrade: true,
  }, async () => new Response(v2Bytes), async () => {});
  assert.equal(await readFile(binPath, 'utf8'), v2Bytes.toString('utf8'));
});

test('client update monitor detects new versions and one-click upgrade enforces restart consent and clears update badge', async t => {
  const options = await fixture(t);
  let installedVersion = '19.39161.4';
  let running = true;
  let quitCalls = 0;
  let startCalls = 0;
  const latestRelease = {
    client: 'claude',
    platform: 'darwin-arm64',
    version: '19.39161.8',
    url: 'https://downloads.claude.ai/releases/darwin/universal/19.39161.8/Claude-abc.zip',
    target: '/Applications/Claude.app',
    revision: 'rev-19-39161-8',
  };
  const hub = createClientManager({
    ...options,
    detect: async () => ({ status: 'installed', version: installedVersion, running, pid: 100, startedAt: 1000 }),
    resolveLatest: async () => latestRelease,
    install: async ({ upgrade, plan, beforeInstall }) => {
      assert.equal(upgrade, true);
      assert.equal(running, true);
      await beforeInstall?.();
      assert.equal(running, false);
      installedVersion = plan.version;
    },
  });
  await hub.initialize(() => ['claude']);
  const checked = await hub.checkUpdates({ force: true });
  assert.equal(checked.results.claude.updateAvailable, true);
  assert.equal(checked.results.claude.canUpgrade, true);
  assert.equal(checked.results.claude.latestVersion, '19.39161.8');

  const preview = await hub.upgradePlan('claude');
  assert.equal(preview.currentVersion, '19.39161.4');
  assert.equal(preview.version, '19.39161.8');
  assert.equal(preview.requiresQuit, true);

  await assert.rejects(
    hub.startUpgrade({ client: 'claude', revision: preview.revision, confirm: true, restart: false }),
    { code: 'CLIENT_RESTART_CONFIRMATION_REQUIRED' },
  );

  const job = await hub.startUpgrade(
    { client: 'claude', revision: preview.revision, confirm: true, restart: true },
    {
      quitApp: async () => { quitCalls++; running = false; },
      startApp: async () => { startCalls++; running = true; return { outcome: 'started' }; },
    },
  );
  for (const deadline = Date.now() + 5000; Date.now() < deadline && hub.job(job.id).phase !== 'completed';) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const done = hub.job(job.id);
  assert.equal(done.phase, 'completed');
  assert.equal(done.outcome, 'restarted');
  assert.equal(quitCalls, 1);
  assert.equal(startCalls, 1);
  assert.equal(hub.members()[0].update.updateAvailable, false);
  await assert.rejects(hub.upgradePlan('claude'), { code: 'CLIENT_ALREADY_UP_TO_DATE' });
  await hub.close();
});

