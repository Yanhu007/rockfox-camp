import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import source from '../package.json' with { type: 'json' };
import { copyWindowsDependencies } from '../packages/bootstrap/dependencies.mjs';
import { describePayload, verifyPayload } from '../packages/bootstrap/payload.mjs';
import { cargoComponents, npmComponents } from '../scripts/inventory.mjs';
import { reconcileRelease } from '../scripts/reconcile-release.mjs';
import { publishCDN, r2, verifyDownload } from '../scripts/production/cdn.mjs';
import { latestKey, versionKey } from '../scripts/production/identity.mjs';
import { appManifest, describe, releaseFiles } from '../scripts/production/package.mjs';
import { recordSignedInstaller } from '../scripts/production/sign-windows.mjs';
import { prepareBundle, signingRequest } from '../scripts/production/windows.mjs';
import { artifactName, assembleRelease, extractCliArchive, recordApp, recordArtifact, releaseManifest } from '../scripts/release.mjs';
import { windowsNativeModules } from '../packages/bootstrap/dependencies.mjs';
import { sha256 } from '../packages/bootstrap/payload.mjs';

const revision = process.env.GITHUB_SHA ?? 'a'.repeat(40);
const { version } = source;
const tag = `v${version}`;

test('inventory retains declared licenses and only the target normal Cargo graph, not machine metadata', () => {
  const module = { name: '@scope/addon', version: '1.2.3', licenses: [{ expression: '(MIT OR Apache-2.0)' }],
    properties: [{ name: 'location', value: 'private-path' }], externalReferences: [{ url: 'https://private.invalid' }] };
  const npm = npmComponents({ bomFormat: 'CycloneDX', components: [module] });
  assert.deepEqual(npm, [{ name: '@scope/addon', version: '1.2.3', licenses: ['(MIT OR Apache-2.0)'] }]);
  assert.throws(() => npmComponents({ bomFormat: 'CycloneDX', components: [{ ...module, licenses: [] }] }), /license/);
  assert.throws(() => npmComponents({ bomFormat: 'CycloneDX', components: [
    { ...module, licenses: [{ expression: '/private/directory/LICENSE' }] },
  ] }), /license/);
  const edge = (pkg, kind = null) => ({ pkg, dep_kinds: [{ kind }] });
  const metadata = {
    packages: ['rockfox-camp', 'shell', 'shared', 'compiler', 'test-tool'].map(name => ({
      id: `private-path/${name}`, name, version: '1.0.0', license: 'MIT', authors: ['private-author'],
    })),
    resolve: { root: 'private-path/rockfox-camp', nodes: [
      { id: 'private-path/rockfox-camp', deps: [edge('private-path/shell'), edge('private-path/compiler', 'build')] },
      { id: 'private-path/shell', deps: [edge('private-path/shared'), edge('private-path/test-tool', 'dev')] },
      { id: 'private-path/shared', deps: [] },
    ] },
  };
  const cargo = cargoComponents(metadata);
  assert.deepEqual(cargo.map(pkg => pkg.name), ['shared', 'shell']);
  assert(!JSON.stringify(cargo).includes('private-'));
  metadata.resolve.nodes.pop();
  assert.throws(() => cargoComponents(metadata), /Incomplete/);
});

test('release names retain the prerelease, product, platform and architecture', () => {
  assert.equal(artifactName('1.2.3-rc.2', 'windows-arm64'), 'Rockfox-Camp-1.2.3-rc.2-windows-arm64.exe');
  assert.equal(artifactName('1.2.3', 'macos-x64'), 'Rockfox-Camp-1.2.3-macos-x64.dmg');
  assert.equal(artifactName('1.2.3', 'cli'), 'rockfox-camp-cli-1.2.3.tgz');
  for (const value of ['v1.2.3', '1.2', '1.2.3-01', '1.2.3/rc', '01.2.3']) {
    assert.throws(() => artifactName(value, 'cli'), /version/);
  }
  for (const target of ['x64', 'win32-x64', 'macos', 'windows-x86']) {
    assert.throws(() => artifactName(version, target), /target/);
  }
});

test('only a stable version can become a production manifest, even if its tag matches', () => {
  for (const version of ['1.2.3-rc.1', '1.2.3-dev', '1.2.3+build', '1.02.3']) {
    assert.throws(() => assembleRelease([], { version, tag: `v${version}`, revision }), /production tag/);
  }
});

// Minimal inert headers only. Signing and actual installer behavior are separate release gates.
function header(target) {
  const data = Buffer.alloc(128);
  if (target.startsWith('windows-')) {
    data.write('MZ');
    data.writeUInt32LE(64, 60);
    data.write('PE', 64);
    data.writeUInt16LE(target.endsWith('arm64') ? 0xaa64 : target.endsWith('x86') ? 0x14c : 0x8664, 68);
  } else {
    data.writeUInt32LE(0xfeedfacf);
    data.writeUInt32LE(target.endsWith('x64') ? 0x01000007 : 0x0100000c, 4);
  }
  return data;
}

async function checkWindowsModules(root, runtime, target, record) {
  const arch = target.slice('windows-'.length);
  const input = join(root, `dependencies-${arch}`);
  const modules = join(input, 'node_modules');
  const msal = '@azure/msal-node-runtime/dist';
  const dpapi = '@azure/msal-node-extensions/bin';
  async function add(path, bytes) {
    const file = join(modules, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  for (const cpu of ['x64', 'arm64']) {
    await add(`${dpapi}/${cpu}/dpapi.node`, header(`windows-${cpu}`));
    await add(`${msal}/windows/${cpu}/msal-node-runtime.node`, header(`windows-${cpu}`));
    await add(`${msal}/windows/${cpu}/${cpu === 'arm64' ? 'msalruntime_arm64' : 'msalruntime'}.dll`, header(`windows-${cpu}`));
  }
  await add(`${msal}/macos/arm64/msal-node-runtime.node`, header('macos-arm64'));
  await add(`${msal}/linux/ubuntu/x64/libmsalruntime.so`, 'fixture');
  await add(`${msal}/linux/NOTICE`, 'keep');
  await assert.rejects(record(), /Missing native dependencies/);
  await assert.rejects(copyWindowsDependencies(input, join(root, `missing-${arch}`), arch), { code: 'M365_BROKER_NOT_INSTALLED' });
  await add('keytar/build/Release/keytar.node', header(target));
  await copyWindowsDependencies(input, runtime, arch);
  assert.equal(await readFile(join(runtime, 'node_modules', msal, 'linux', 'NOTICE'), 'utf8'), 'keep');
  const addon = join(runtime, 'node_modules', dpapi, arch, 'dpapi.node');
  await writeFile(addon, header('windows-x86'));
  await assert.rejects(record(), /target mismatch/);
  await writeFile(addon, header(target));
  const extra = join(runtime, 'node_modules', 'extra.dll');
  await writeFile(extra, header(target));
  await assert.rejects(record(), /Unexpected native dependency/);
  await rm(extra);
}

async function checkCdnResume(root, dir, app) {
  const files = [];
  for (const file of releaseFiles(version).cdnFiles) {
    const name = basename(file);
    const installer = app.artifacts.some(item => item.name === name);
    const path = join(installer ? dir : root, name);
    if (!installer) await writeFile(path, name === 'release.json' ? JSON.stringify(app) : `fixture ${name}`);
    files.push({ path, ...await describe(path) });
  }
  const path = join(root, 'latest.json');
  await writeFile(path, 'fixture pointer');
  const next = { path, version, generation: 1, ...await describe(path) };
  const objects = new Map();
  const store = r2({ endpoint: 'https://example.invalid', env: {} }, (_, args) => {
    const key = args[args.indexOf('--key') + 1];
    if (args[1] === 'get-object') {
      const output = args.at(-1);
      assert.equal(basename(output), 'object');
      writeFileSync(output, objects.get(key), { flag: 'wx' });
    } else {
      assert.equal(args[1], 'put-object');
      assert.equal(args[args.indexOf('--if-none-match') + 1], '*');
      if (objects.has(key)) throw Object.assign(new Error('exists'), { stderr: '(PreconditionFailed)' });
      objects.set(key, readFileSync(args[args.indexOf('--body') + 1]));
    }
    return JSON.stringify({ ETag: '"fixture"' });
  });
  const verify = (url, file) => verifyDownload(url, file, async () => new Response(objects.get(new URL(url).pathname.slice(1))));
  const batch = { store, files, next, previous: null, verify };
  await assert.rejects(publishCDN({ ...batch, verify: (url, file) => file === files[2]
    ? verifyDownload(url, file, async () => new Response(null, { status: 503 })) : verify(url, file) }), /HTTP 503/);
  assert.equal(objects.size, 3);
  assert(!objects.has(latestKey));
  const key = versionKey(version, files[0].name);
  const original = objects.get(key);
  objects.set(key, Buffer.from('unrelated'));
  await assert.rejects(publishCDN(batch), /Immutable R2 object conflict/);
  assert.equal(objects.get(key).toString(), 'unrelated');
  objects.set(key, original);
  await publishCDN(batch);
  assert.equal(objects.get(key), original);
  assert.equal(objects.size, 13);
  assert.equal([...objects.keys()].at(-1), latestKey);
}

test('five records bind the actual files, shared payload, native architectures and one revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'camp-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'out');
  await mkdir(dir);
  const pkg = join(root, 'package');
  const files = ['server.mjs', 'cli.mjs', 'admin/index.html', 'admin/app.js', 'packages/server/runtime.mjs',
    'packages/contracts/operations.mjs', 'packages/bootstrap/launcher.mjs', 'start-camp-server.vbs', 'broker-worker.mjs', 'LICENSE'];
  for (const file of files) {
    await mkdir(dirname(join(pkg, file)), { recursive: true });
    await writeFile(join(pkg, file), `fixture ${file}`);
  }
  const camp = await describePayload(pkg, files, revision);
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'rockfox-camp-cli', version, bin: source.bin, camp }));
  const cli = join(dir, artifactName(version, 'cli'));
  await writeFile(cli, execFileSync('tar', ['-czf', '-', 'package'], { cwd: root }));
  const records = [await recordArtifact(cli, 'cli', camp)];
  await assert.rejects(releaseManifest(dir, tag, revision), /Missing release targets/);
  for (const target of ['windows-x64', 'windows-arm64', 'macos-x64', 'macos-arm64']) {
    const installed = join(root, target);
    const windows = target.startsWith('windows-');
    const runtime = windows ? join(installed, 'runtime') : join(installed, 'Contents', 'Resources', 'runtime');
    const app = windows ? join(installed, 'rockfox-camp.exe') : join(installed, 'Contents', 'MacOS', 'rockfox-camp');
    const file = join(dir, artifactName(version, target));
    await mkdir(runtime, { recursive: true });
    await extractCliArchive(cli, runtime);
    await mkdir(dirname(app), { recursive: true });
    await writeFile(app, header(target));
    await writeFile(file, windows ? header('windows-x86') : Buffer.concat([Buffer.from('koly'), Buffer.alloc(508)]));
    const node = join(runtime, windows ? 'node.exe' : 'node');
    const record = () => recordApp(file, installed, windows ? 'win32' : 'darwin');
    await writeFile(node, header(windows ? 'macos-x64' : 'windows-arm64'));
    await assert.rejects(record(), /targets differ/);
    await writeFile(node, header(target));
    if (windows) await checkWindowsModules(root, runtime, target, record);
    records.push(await record());
    if (target === 'windows-x64') await t.test('Windows packaging binds verified inventory and records signed release outputs', async () => {
      const folder = join(root, 'handoff');
      const input = join(folder, 'input');
      const inventoryFile = join(folder, 'inventory.json');
      await cp(installed, input, { recursive: true });
      const arch = target.slice('windows-'.length);
      const binaries = [];
      for (const name of windowsNativeModules(arch)) {
        binaries.push({ name, sha256: await sha256(join(input, 'runtime', 'node_modules', name)) });
      }
      const inventory = {
        format: 1, name: artifactName(version, target), version, target, revision,
        payloadSha256: camp.payloadSha256, artifactSha256: await sha256(file), host: target,
        node: { version: process.version, bundled: true, sha256: await sha256(join(input, 'runtime', 'node.exe')) },
        npm: [{ name: 'keytar', version: '7.9.0', licenses: ['MIT'] }],
        cargo: [{ name: 'tauri', version: '2.13.0', licenses: ['MIT'] }],
        binaries,
      };
      await writeFile(inventoryFile, `${JSON.stringify(inventory, null, 2)}\n`);
      const run = { revision, runId: '123' };
      const request = await signingRequest(input, target, run, inventoryFile);
      await writeFile(join(folder, 'request.json'), JSON.stringify(request));
      await assert.rejects(prepareBundle(folder, target, { ...run, runId: '124' }), /Signing input changed/);
      await writeFile(join(input, 'rockfox-camp.exe'), Buffer.concat([header(target), Buffer.from('changed')]));
      await assert.rejects(prepareBundle(folder, target, run), /Signing input changed/);
      await writeFile(join(input, 'rockfox-camp.exe'), header(target));
      await writeFile(inventoryFile, `${JSON.stringify({ ...inventory, npm: [] })}\n`);
      await assert.rejects(prepareBundle(folder, target, run), /inventory mismatch/);
      await writeFile(inventoryFile, `${JSON.stringify(inventory, null, 2)}\n`);
      const { cwd, app: stagedApp, runtime: stagedRuntime, inventoryPath } = await prepareBundle(folder, target, run);
      const config = JSON.parse(await readFile(join(cwd, 'tauri.conf.json'), 'utf8'));
      const { installerHooks, installerIcon } = config.bundle.windows.nsis;
      for (const path of [installerHooks, installerIcon]) {
        assert.deepEqual(await readFile(join(cwd, path)), await readFile(join('apps', 'desktop', path)));
      }
      const signedDir = join(root, 'signed-out');
      await mkdir(signedDir);
      const signedFile = join(signedDir, artifactName(version, target));
      await writeFile(signedFile, Buffer.concat([header('windows-x86'), Buffer.from('signed-bytes')]));
      const badInventory = join(root, 'bad-inventory.json');
      await writeFile(badInventory, `${JSON.stringify({ ...inventory, binaries: [] })}\n`);
      await assert.rejects(recordSignedInstaller(signedFile, {
        target, app: stagedApp, runtime: stagedRuntime, inventoryPath: badInventory, revision,
      }), /inventory mismatch/);
      await assert.rejects(readFile(`${signedFile}.camp.json`), { code: 'ENOENT' });
      const signedRecord = await recordSignedInstaller(signedFile, {
        target, app: stagedApp, runtime: stagedRuntime, inventoryPath, revision,
      });
      assert.equal(signedRecord.sha256, await sha256(signedFile));
      assert.notEqual(signedRecord.sha256, inventory.artifactSha256);
      const signedInventory = JSON.parse(await readFile(
        join(signedDir, 'inventories', `${signedRecord.name}.dependencies.json`), 'utf8',
      ));
      assert.equal(signedInventory.artifactSha256, signedRecord.sha256);
      assert.equal(signedInventory.host, target);
      assert.deepEqual(signedInventory.binaries, binaries);
    });
  }
  const release = await releaseManifest(dir, tag, revision);
  assert.deepEqual(release.artifacts.map(a => a.name), records.map(a => a.name));
  assert.equal(release.payloadSha256, camp.payloadSha256);
  await t.test('the App manifest and recovery snapshot bind four installers without claiming an npm release', async t => {
    const app = appManifest(release);
    assert.equal(app.payloadArchiveSha256, records[0].sha256);
    assert.deepEqual(app.artifacts.map(a => a.name), records.slice(1).map(a => a.name));
    assert(!JSON.stringify(app).includes('.tgz'));
    const assets = app.artifacts.map(({ name, size, sha256 }) => ({ name, size, state: 'uploaded', digest: `sha256:${sha256}` }));
    const github = { tag_name: tag, tagCommit: revision, draft: false, prerelease: false, immutable: true, assets };
    const snapshot = { format: 2, channel: 'app', tag, revision, github };
    const check = changes => reconcileRelease(dir, tag, revision, { ...snapshot, github: { ...github, ...changes } });
    assert.deepEqual(await check({}), { tag, revision, github: 'published', missing: [], status: 'app-published' });
    await t.test('an interrupted CDN promotion resumes from the same immutable GitHub release', async () => {
      await checkCdnResume(root, dir, app);
      assert.equal((await check({})).status, 'app-published');
    });
    for (const change of [{ draft: true }, { prerelease: true }, { immutable: false }]) {
      assert.equal((await check(change)).status, 'hold');
    }
    assert.deepEqual((await check({ assets: assets.slice(1) })).missing, ['windows-x64']);
    await assert.rejects(check({ assets: [{ ...assets[0], digest: 'sha256:wrong' }] }), /asset conflict/);
    await assert.rejects(reconcileRelease(dir, tag, revision, { ...snapshot, npm: null }), /observations/);
  });
  await t.test('offline channel reconciliation pauses partial promotion and rejects immutable conflicts', async () => {
    const integrity = `sha512-${createHash('sha512').update(await readFile(cli)).digest('base64')}`;
    const npm = { name: 'rockfox-camp-cli', version, dist: { integrity }, 'dist-tags': { candidate: version } };
    const assets = records.slice(1).map(({ name, size, sha256 }) => ({ name, size, digest: `sha256:${sha256}`, state: 'uploaded' }));
    const github = { tag_name: tag, tagCommit: revision, draft: true, prerelease: false, assets };
    const snapshot = { format: 1, tag, revision, candidateTag: 'candidate', npm, github };
    const check = changes => reconcileRelease(dir, tag, revision, { ...snapshot, ...changes });
    assert.equal((await check({ npm: null, github: null })).status, 'not-staged');
    assert.deepEqual((await check({ npm: null })).missing, ['cli']);
    const partial = await check({ github: { ...github, assets: assets.slice(1) } });
    assert.equal(partial.status, 'incomplete');
    assert.deepEqual(partial.missing, ['windows-x64']);
    assert.equal((await check({})).status, 'awaiting-approval');
    const visible = { ...github, draft: false };
    assert.equal((await check({ github: visible })).status, 'hold');
    const promoted = { ...npm, 'dist-tags': { latest: version } };
    assert.equal((await check({ npm: promoted })).status, 'hold');
    assert.equal((await check({ npm: promoted, github: visible })).status, 'visible-on-both');
    const production = { format: 1, tag, revision, npm: promoted, github: visible };
    assert.equal((await reconcileRelease(dir, tag, revision, production)).status, 'visible-on-both');
    assert.equal((await reconcileRelease(dir, tag, revision, { ...production, npm })).status, 'hold');
    await assert.rejects(check({ npm: undefined }), /observation/);
    await assert.rejects(check({ github: { ...github, tagCommit: 'unexpected' } }), /observation/);
    await assert.rejects(check({ npm: { ...npm, dist: { integrity: 'different' } } }), /integrity conflict/);
    for (const altered of [[...assets, assets[0]], [{ ...assets[0], digest: 'wrong' }], [{ ...assets[0], state: 'starter' }]]) {
      await assert.rejects(check({ github: { ...github, assets: altered } }), /asset conflict/);
    }
    const file = join(root, 'observed.json');
    await writeFile(file, JSON.stringify({ ...snapshot, github: null }));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/reconcile-release.mjs', import.meta.url)),
      '--dir', dir, '--tag', tag, '--revision', revision, '--snapshot', file], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).missing, records.slice(1).map(row => row.target));
  });
  const assemble = rows => assembleRelease(rows, { tag, version, revision });
  assert.throws(() => assemble([...records, records[1]]), /Duplicate/);
  for (const change of [{ name: 'Rockfox-Camp-0.1.0-windows-x64-setup.exe' }, { name: 'Rockfox-Camp-0.1.0-x64.exe' },
    { revision: null }, { stateFormat: 0 }, { protocol: 99 }, { payloadSha256: '0'.repeat(64) }]) {
    assert.throws(() => assemble([records[0], { ...records[1], ...change }, ...records.slice(2)]), /Inconsistent/);
  }
  await assert.rejects(releaseManifest(dir, 'vwrong', revision), /tag/);
  await writeFile(join(pkg, 'admin', 'app.js'), 'changed');
  await assert.rejects(verifyPayload(pkg, version), /digest mismatch/);
  await writeFile(join(dir, records[1].name), header('windows-arm64'));
  await assert.rejects(releaseManifest(dir, tag, revision), /digest mismatch/);
});
