import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';
import { publishCDN, r2, verifyDownload } from '../scripts/production/cdn.mjs';
import { checkMainHead, latestKey, marker, tag, updatePublicKey, version, versionKey } from '../scripts/production/identity.mjs';
import { releaseFiles } from '../scripts/production/package.mjs';
import { checkReleaseIdentities, loadMacOSCredentials, loadR2Credentials, loadTauriCredentials,
  windowsApproval, windowsSigningAccount } from '../scripts/production/infisical.mjs';
import { verifyAsset, verifyDraft } from '../scripts/production/github.mjs';
import { checkNpm, npmRun } from '../scripts/production/registry.mjs';
import { preflight } from '../scripts/production/preflight.mjs';
import { approvalName, reserveSigningOutput, signBundle, stageInstaller, toolEnvironment, verifyProvenance } from '../scripts/production/sign-windows.mjs';

test('Windows bootstrap installs missing tools, authenticates and recovers without touching a dirty checkout',
  { skip: process.platform !== 'win32' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'camp-release-station-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { SystemRoot, ComSpec } = process.env;
    const powershell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-File', resolve('test', 'restore-windows.ps1'), home], {
      cwd: home,
      env: { SystemRoot, windir: SystemRoot, ComSpec, OS: 'Windows_NT', HOME: home, USERPROFILE: home,
        APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, ProgramFiles: home, 'ProgramFiles(x86)': home,
        PSModulePath: home, PATH: join(SystemRoot, 'System32') },
      timeout: 30_000,
    });
  });

test('App preflight reports missing protections without requiring npm provisioning or secret access', async () => {
  const revision = 'a'.repeat(40);
  const resources = { 'branches/main': { commit: { sha: revision }, protected: false }, rulesets: [],
    'immutable-releases': { enabled: false }, 'actions/workflows': { workflows: [] }, environments: { environments: [] } };
  const { issues } = await preflight({
    revision, api: path => resources[path],
    git: command => command === 'remote' ? 'https://github.com/Yanhu007/rockfox-camp.git' : '',
    gh(command, ...args) {
      if (command === 'api') return 'Yanhu007';
      assert.equal(command, 'variable');
      assert.equal(args[0], 'list');
      assert.deepEqual(args.slice(-2), ['--json', 'name']);
      return '[]';
    },
  });
  const report = issues.join('\n');
  assert(!report.includes('CSC_LINK') && !report.includes('TAURI_SIGNING_PRIVATE_KEY'));
  assert.doesNotMatch(report, /CAMP_FIRST_|npm/i);
  assert.doesNotMatch(report, /CERTUM_EMAIL|SimplySign Desktop/);
  for (const field of ['production-windows', 'CAMP_WINDOWS_CERT_SHA256', 'production-cdn', 'production-macos', 'release.yml',
    'INFISICAL_PRODUCTION_IDENTITY_ID', 'INFISICAL_MACOS_PROJECT_ID', 'INFISICAL_CDN_PROJECT_ID',
    'production-tauri', 'INFISICAL_TAURI_PROJECT_ID', 'INFISICAL_WINDOWS_PROJECT_ID',
    'INFISICAL_WINDOWS_APPROVAL_PROJECT_ID', 'CAMP_RELEASE_ENABLED']) {
    assert(report.includes(field), field);
  }
});

test('App release and recovery require neither local signing tools nor an npm account', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('App preflight must not query a registry'));
  const revision = '1'.repeat(40);
  const env = { ...infisical().env, CAMP_WINDOWS_CERT_SHA256: 'b'.repeat(64), TAURI_SIGNING_PUBLIC_KEY: updatePublicKey };
  const policy = { type: 'tag', name: 'v*.*.*' };
  const resources = { 'branches/main': { commit: { sha: revision }, protected: true },
    rulesets: [{ target: 'tag', enforcement: 'active' }], 'immutable-releases': { enabled: true },
    'actions/workflows': { workflows: [{ path: '.github/workflows/release.yml', state: 'active' }] },
    environments: { environments: ['production', 'production-macos', 'production-cdn', 'production-tauri', 'production-windows']
      .map(name => ({ name, deployment_branch_policy: { custom_branch_policies: true } })) } };
  const options = {
    revision,
    api: path => resources[path] ?? { total_count: 1, branch_policies: [policy] },
    git: command => command === 'remote' ? 'https://github.com/Yanhu007/rockfox-camp.git' : '',
    gh(command, action, key) {
      if (command === 'api') return 'Yanhu007';
      assert.equal(command, 'variable');
      return action === 'list' ? JSON.stringify(Object.keys(env).map(name => ({ name }))) : env[key];
    },
  };
  const restored = await preflight({ ...options, restoring: true });
  assert.deepEqual(restored.issues, []);
  assert.match(restored.publishIssues.join(' '), /CAMP_RELEASE_ENABLED/);
  assert.match((await preflight(options)).issues.join(' '), /CAMP_RELEASE_ENABLED/);
  env.CAMP_RELEASE_ENABLED = 'true';
  assert.deepEqual((await preflight(options)).issues, []);
  env.TAURI_SIGNING_PUBLIC_KEY = 'other-key';
  assert.match((await preflight(options)).issues.join(' '), /TAURI_SIGNING_PUBLIC_KEY/);
  env.TAURI_SIGNING_PUBLIC_KEY = updatePublicKey;
  policy.type = 'branch';
  assert.match((await preflight({ ...options, restoring: true })).issues.join(' '), /production-windows/);
});

test('npm only accepts its own enabled manual release for this exact version on protected main', () => {
  const env = { GITHUB_REPOSITORY: 'Yanhu007/rockfox-camp', GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: '1'.repeat(40),
    GITHUB_WORKFLOW_REF: 'Yanhu007/rockfox-camp/.github/workflows/release-npm.yml@refs/heads/main',
    GITHUB_ACTOR: 'Yanhu007', GITHUB_TRIGGERING_ACTOR: 'Yanhu007', CAMP_NPM_VERSION: version,
    CAMP_NPM_RELEASE_ENABLED: 'true' };
  assert.equal(npmRun(env), env.GITHUB_SHA);
  for (const change of [
    { CAMP_NPM_RELEASE_ENABLED: undefined, CAMP_RELEASE_ENABLED: 'true' },
    { GITHUB_REF: `refs/tags/${tag}`, GITHUB_EVENT_NAME: 'push' },
    { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace('release-npm', 'release') },
    { GITHUB_REF_PROTECTED: 'false' }, { GITHUB_TRIGGERING_ACTOR: 'someone-else' }, { CAMP_NPM_VERSION: `${version}-rc.1` },
  ]) assert.throws(() => npmRun({ ...env, ...change }));
});

test('release preparation requires the exact tip of protected main, not an older merged commit', () => {
  const revision = 'a'.repeat(40);
  const main = { name: 'main', protected: true, commit: { sha: revision } };
  checkMainHead(main, revision);
  for (const change of [{ name: 'other' }, { protected: false }, { commit: { sha: 'b'.repeat(40) } }]) {
    assert.throws(() => checkMainHead({ ...main, ...change }, revision), /protected main/);
  }
});

test('the signing draft must belong to this exact run; an existing asset cannot be silently replaced', () => {
  const run = { runId: '103', revision: '1'.repeat(40) };
  const release = { id: 123, tag_name: tag, prerelease: false, author: { login: 'github-actions[bot]' },
    body: marker(run.revision, run.runId) };
  verifyDraft(release, run);
  assert.throws(() => verifyDraft(release, { ...run, runId: '104' }), /identity/);
  assert.throws(() => verifyDraft({ ...release, prerelease: true }, run), /identity/);
  const file = { name: 'app.exe', size: 23, sha256: '1'.repeat(64) };
  const asset = { name: file.name, size: file.size, digest: `sha256:${file.sha256}`, state: 'uploaded' };
  verifyAsset(asset, file);
  assert.throws(() => verifyAsset({ ...asset, digest: 'sha256:changed' }, file), /conflict/);
});

test('resuming npm distinguishes a missing version from a verified or conflicting publication', () => {
  const registry = { 'dist-tags': { latest: version }, versions: {
    [version]: { name: 'rockfox-camp-cli', version, dist: { integrity: 'sha512-archive' } },
  } };
  assert.equal(checkNpm(null, 'sha512-archive'), false);
  assert.equal(checkNpm(registry, 'sha512-archive'), true);
  assert.throws(() => checkNpm(registry, 'sha512-other'), /conflict/);
  assert.throws(() => checkNpm({ ...registry, 'dist-tags': { latest: 'different' } }, 'sha512-archive'), /conflict/);
});

function productionRun(version, id) {
  return { id, head_branch: `v${version}`, head_sha: id.toString(16).padStart(40, '0'), status: 'completed',
    conclusion: 'success', event: 'push', path: '.github/workflows/release.yml',
    head_repository: { full_name: 'Yanhu007/rockfox-camp' }, actor: { login: 'Yanhu007' } };
}

function fixture() {
  const events = [];
  const file = (name, content) => ({ path: name, name, content, size: content.length,
    sha256: createHash('sha256').update(content).digest('hex') });
  const files = [file('setup.exe', 'signed exe'), file('app.tar.gz', 'signed app'), file('updater.json', 'update')];
  const prior = productionRun('0.9.0', 9);
  const previous = { version: '0.9.0', generation: 9, revision: prior.head_sha, etag: '"old"', sha256: 'previous' };
  const next = { ...file('latest.json', 'current'), version: '0.10.0', generation: 10 };
  const store = { async put(key, path, condition) { events.push(['write', key, condition]); } };
  const verify = async (url, expected) => {
    const dir = expected.name === 'latest.json' ? '' : '0.10.0/';
    assert.equal(url, `https://cdn.rockfoxai.com/apps/camp/production/${dir}${expected.name}`);
    events.push(['read', expected.name]);
    await verifyDownload(url, expected, async () => new Response(expected.content));
  };
  const github = { rest: { actions: {} }, paginate: async () => [prior] };
  return { events, files, next, previous, store, verify, github };
}

test('CDN reads back immutable bytes before conditionally changing the one production pointer', async () => {
  const first = fixture();
  assert.deepEqual(await publishCDN({ ...first, previous: null, github: null }), { kept: ['0.10.0'], removed: [] });
  const state = fixture();
  assert.deepEqual(await publishCDN(state), { kept: ['0.10.0', '0.9.0'], removed: [] });
  assert.deepEqual(state.events.slice(-3), [
    ['read', 'updater.json'], ['write', 'apps/camp/production/latest.json', '"old"'], ['read', 'latest.json'],
  ]);
  assert(state.events.slice(0, -2).filter(([action]) => action === 'write')
    .every(([, key, condition]) => key.startsWith('apps/camp/production/0.10.0/') && condition === null));
  const retry = fixture();
  await publishCDN({ ...retry, previous: retry.next });
  assert(!retry.events.some(([op, key]) => op === 'write' && key.endsWith('latest.json')));
});

test('a corrupt download, stale run or concurrent pointer change stops CDN publication', async () => {
  const corrupt = fixture();
  corrupt.files[1].content = 'wrong data';
  await assert.rejects(publishCDN(corrupt), /digest mismatch/);
  assert(!corrupt.events.some(([, key]) => key.endsWith('latest.json')));
  for (const changes of [{ version: '1.0.0' }, { generation: 11 }]) {
    const stale = fixture();
    Object.assign(stale.previous, changes);
    await assert.rejects(publishCDN(stale), /newer or conflicting/);
    assert.deepEqual(stale.events, []);
  }
  const conflict = fixture();
  conflict.store.put = async (key, path, condition) => {
    if (condition) throw new Error('precondition failed');
  };
  await assert.rejects(publishCDN(conflict), /precondition failed/);
  assert(!conflict.events.some(([, key]) => key === 'latest.json'));
});

test('a withdrawn recommendation blocks ordinary CDN jobs before any writes, even on retry', async () => {
  for (const paused of ['previous', 'next']) {
    const state = fixture();
    state[paused].paused = true;
    await assert.rejects(publishCDN(state), /Paused/);
    assert.deepEqual(state.events, []);
  }
  const retry = fixture();
  retry.previous = { ...retry.next, paused: true, generation: retry.next.generation + 1, sha256: 'withdrawn' };
  await assert.rejects(publishCDN(retry), /Paused/);
  assert.deepEqual(retry.events, []);
});

function retentionFixture() {
  const state = fixture();
  const { next, store, github, events } = state;
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const objects = new Map();
  const releases = new Map();
  const inventories = new Map();
  const runs = [productionRun('0.7.0', 7), { ...productionRun('0.8.0', 8), conclusion: 'failure' },
    productionRun('0.9.0', 9)];
  for (const run of runs) {
    const tag = run.head_branch;
    const v = tag.slice(1);
    const layout = releaseFiles(v);
    const files = new Map();
    for (const path of layout.cdnFiles) {
      const name = basename(path);
      const bytes = Buffer.from(name === 'release.json'
        ? JSON.stringify({ version: v, tag, revision: run.head_sha }) : `${v}:${name}`);
      files.set(name, bytes);
      objects.set(versionKey(v, name), { bytes, etag: `"${hash(bytes)}"` });
    }
    files.set('dependencies.json', Buffer.from('not a CDN file'));
    const sums = Buffer.from([...files].map(([name, bytes]) => `${hash(bytes)}  ${name}\n`).join(''));
    inventories.set(run.id, sums);
    files.set('SHA256SUMS', sums);
    files.set('provenance.jsonl', Buffer.from('proof'));
    releases.set(tag, { id: run.id, tag_name: tag, target_commitish: run.head_sha, author: { login: 'github-actions[bot]' },
      body: marker(run.head_sha, run.id, tag), immutable: true, draft: false, prerelease: false,
      assets: layout.githubFiles.map(path => {
        const name = basename(path);
        const bytes = files.get(name);
        return { id: run.id, name, size: bytes.length, state: 'uploaded', digest: `sha256:${hash(bytes)}` };
      }) });
  }
  const active = { bytes: Buffer.from(next.content), etag: '"current"' };
  objects.set(latestKey, active);
  objects.set(versionKey('0.7.0', 'unknown.txt'), { bytes: Buffer.from('unrelated') });
  github.paginate = async (_method, options) => {
    assert.equal(options.workflow_id, 'release.yml');
    assert.equal(options.status, 'success');
    events.push(['history']);
    return runs;
  };
  github.rest.actions.listJobsForWorkflowRun = async () => ({ data: { jobs: [{ name: 'cdn', conclusion: 'success' }] } });
  github.rest.repos = {
    getReleaseByTag: async ({ tag }) => ({ data: releases.get(tag) }),
    getReleaseAsset: async ({ asset_id, headers }) => {
      assert.equal(headers.accept, 'application/octet-stream');
      return { data: inventories.get(asset_id) };
    },
  };
  store.read = async key => objects.get(key) ?? null;
  store.remove = async (key, etag, previous) => {
    assert.equal(previous, '0.9.0');
    assert.equal(objects.get(key).etag, etag);
    events.push(['delete', key]);
    objects.delete(key);
  };
  return { ...state, objects, releases, inventories, runs };
}

test('retention runs after public pointer verification and deletes only older verified Camp objects', async () => {
  const state = retentionFixture();
  const { events, objects } = state;
  const original = [...objects.keys()];
  const result = await publishCDN(state);
  assert.deepEqual(result.kept, ['0.10.0', '0.9.0']);
  const history = events.findIndex(([action]) => action === 'history');
  assert.deepEqual(events[history - 1], ['read', 'latest.json']);
  const removed = events.filter(([action]) => action === 'delete').map(([, key]) => key);
  assert.equal(removed.length, 12);
  assert.deepEqual(result.removed, removed);
  assert.equal(removed.at(-1), versionKey('0.7.0', 'release.json'));
  assert(removed.every(key => key.startsWith('apps/camp/production/0.7.0/')));
  assert(objects.has(versionKey('0.7.0', 'unknown.txt')));
  assert(original.filter(key => !key.includes('/0.7.0/')).every(key => objects.has(key)));
  const retry = await publishCDN({ ...state, previous: state.next });
  assert.deepEqual(retry.removed, []);
});

test('failed pointer verification, missing fallback or ambiguous ownership prevents all cleanup', async () => {
  for (const [invalidate, expected] of [
    [s => { s.verify = async (_, file) => { if (file === s.next) throw new Error('unconfirmed pointer'); }; }, /unconfirmed/],
    [s => { s.previous.revision = '1'.repeat(40); }, /Previous CDN pointer/],
    [s => { s.previous.releaseSha256 = 'a'.repeat(64); }, /previous signed pointer/],
    [s => { s.runs.push(productionRun('0.9.1', 10)); }, /Ambiguous/],
    [s => { s.github.rest.actions.listJobsForWorkflowRun = async () => ({ data: { jobs: [] } }); }, /successful CDN/],
    [s => { s.releases.get('v0.7.0').immutable = false; }, /Unverified historical/],
    [s => { s.inventories.set(7, Buffer.from('untrusted')); }, /asset conflict/],
    [s => { s.objects.delete(versionKey('0.9.0', 'updater.json')); }, /Missing or conflicting/],
    [s => { s.objects.get(versionKey('0.7.0', 'updater.json')).bytes = Buffer.from('tampered'); }, /Missing or conflicting/],
    [s => { s.objects.get(latestKey).bytes = Buffer.from('different pointer'); }, /pointer changed/],
    [s => { s.previous.paused = true; }, /Paused/],
  ]) {
    const state = retentionFixture();
    invalidate(state);
    await assert.rejects(publishCDN(state), expected);
    assert(!state.events.some(([action]) => action === 'delete'));
  }
});

test('a pointer race stops further deletes; same-run retry finishes only outstanding objects', async () => {
  const state = retentionFixture();
  const active = state.objects.get(latestKey);
  const remove = state.store.remove;
  state.store.remove = async (...args) => {
    await remove(...args);
    state.objects.set(latestKey, { ...active, etag: '"changed"' });
  };
  await assert.rejects(publishCDN(state), /pointer changed/);
  assert.equal(state.events.filter(([op]) => op === 'delete').length, 1);
  assert(state.objects.has(versionKey('0.7.0', 'release.json')));
  state.objects.set(latestKey, active);
  state.store.remove = remove;
  const result = await publishCDN({ ...state, previous: state.next });
  assert.equal(result.removed.length, 11);
  assert.equal(state.events.filter(([op, key]) => op === 'write' && key === latestKey).length, 1);
});

test('an acknowledged but still visible origin object stops removal before the next item', async () => {
  const state = retentionFixture();
  const attempts = [];
  state.store.remove = async key => { attempts.push(key); };
  await assert.rejects(publishCDN(state), /removal not confirmed/);
  assert.equal(attempts.length, 1);
});

test('R2 deletes exact older file keys only, with ETag protection and no unconditional fallback', async () => {
  const calls = [];
  const etag = '"verified"';
  const run = (_tool, args) => {
    calls.push(args);
    if (args[1] === 'delete-object') return '';
    return JSON.stringify({ ETag: etag });
  };
  const store = r2({ endpoint: 'https://example.invalid', env: {} }, run);
  const historical = versionKey('0.0.9', 'release.json');
  for (const key of [latestKey, versionKey(version, 'release.json'), versionKey('0.1.0', 'release.json'),
    versionKey('0.0.9', 'other.exe'), 'apps/other/production/0.0.9/release.json', 'apps/camp/production/0.0.9/']) {
    await assert.rejects(store.remove(key, etag, '0.1.0'), /Unexpected/);
  }
  await assert.rejects(store.remove(historical, '*', '0.1.0'), /Unexpected/);
  await assert.rejects(store.put(historical, 'unused', null), /Unexpected/);
  assert.equal(calls.length, 0);
  await store.remove(historical, etag, '0.1.0');
  assert.deepEqual(calls.map(args => args[1]), ['head-object', 'delete-object']);
  assert(calls.every(args => args[args.indexOf('--key') + 1] === historical && args[args.indexOf('--if-match') + 1] === etag));
  await assert.rejects(store.remove(historical, '"stale"', '0.1.0'), /changed/);
  assert.equal(calls.at(-1)[1], 'head-object');
  const failed = r2({ endpoint: 'https://example.invalid', env: {} }, (tool, args) => {
    const result = run(tool, args);
    if (args[1] === 'delete-object') throw new Error('unsupported condition');
    return result;
  });
  await assert.rejects(failed.remove(historical, etag, '0.1.0'), /delete-object failed/);
  assert.equal(calls.filter(args => args[1] === 'delete-object').length, 2);
});

test('CDN dry-run lists only Camp objects, without signing credentials, a runner or a local login', () => {
  const plan = JSON.parse(execFileSync(process.execPath, [join('scripts', 'production', 'cdn.mjs'), '--dry-run'],
    { env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8' }));
  const base = 'https://cdn.rockfoxai.com/apps/camp/production/';
  assert.equal(plan.bucket, 'rockfoxai-cdn');
  assert.equal(plan.urls.length, 13);
  assert.equal(plan.urls.at(-1), `${base}latest.json`);
  assert(plan.urls.slice(0, -1).every(url => url.startsWith(`${base}${version}/`)));
  assert(plan.urls.includes(`${base}${version}/Rockfox-Camp-${version}-macos-arm64.app.tar.gz`));
});

function infisical(target = 'cdn') {
  const account = 'a'.repeat(32);
  const env = { INFISICAL_PRODUCTION_IDENTITY_ID: '22222222-2222-2222-2222-222222222222',
    INFISICAL_CDN_PROJECT_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    INFISICAL_MACOS_PROJECT_ID: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    INFISICAL_WINDOWS_PROJECT_ID: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    INFISICAL_WINDOWS_APPROVAL_PROJECT_ID: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    INFISICAL_TAURI_PROJECT_ID: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    TAURI_SIGNING_PUBLIC_KEY: 'fixture-public', AWS_ACCESS_KEY_ID: 'ambient',
    AWS_SESSION_TOKEN: 'ambient', CLOUDFLARE_R2_API_TOKEN: 'ambient', CLOUDFLARE_R2_DEFAULT_ENDPOINT: 'https://other.invalid' };
  const [projectId, path] = {
    windows: [env.INFISICAL_WINDOWS_PROJECT_ID, '/'],
    macos: [env.INFISICAL_MACOS_PROJECT_ID, '/macos-signing'],
    cdn: [env.INFISICAL_CDN_PROJECT_ID, '/'],
    tauri: [env.INFISICAL_TAURI_PROJECT_ID, '/tauri-signing'],
  }[target];
  const values = { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_R2_ACCESS_KEY_ID: 'test-id',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'test-secret', CLOUDFLARE_R2_REGION: 'auto',
    CLOUDFLARE_R2_DEFAULT_ENDPOINT: `https://${account}.r2.cloudflarestorage.com/` };
  const calls = [];
  const masked = [];
  const core = { getIDToken: async audience => {
    assert.equal(audience, 'https://github.com/Yanhu007');
    return 'fixture-jwt';
  }, setSecret: value => masked.push(value) };
  async function request(input, options) {
    const url = new URL(input);
    assert.equal(url.origin, 'https://us.infisical.com');
    assert.equal(options.redirect, 'error');
    if (options.method === 'POST') {
      assert.equal(url.pathname, '/api/v1/auth/oidc-auth/login');
      assert.deepEqual(JSON.parse(options.body), { identityId: env.INFISICAL_PRODUCTION_IDENTITY_ID, jwt: 'fixture-jwt' });
      return Response.json({ accessToken: 'fixture-access' });
    }
    assert.equal(options.headers.Authorization, 'Bearer fixture-access');
    assert.deepEqual(Object.fromEntries(url.searchParams), { projectId,
      environment: 'prod', secretPath: path, type: 'shared', includeImports: 'false', expandSecretReferences: 'false' });
    const name = url.pathname.split('/').at(-1);
    calls.push(name);
    return Response.json({ secret: { secretKey: name, secretValue: values[name], type: 'shared',
      environment: 'prod', workspace: projectId, secretPath: path, secretValueHidden: false } });
  }
  return { env, core, request, values, calls, masked };
}

test('all release paths require the shared identity before requesting OIDC, even with legacy IDs present', async () => {
  const { core, env, request } = infisical();
  for (const role of ['MACOS', 'WINDOWS', 'TAURI', 'CDN']) env[`INFISICAL_${role}_IDENTITY_ID`] = env.INFISICAL_PRODUCTION_IDENTITY_ID;
  delete env.INFISICAL_PRODUCTION_IDENTITY_ID;
  core.getIDToken = async () => assert.fail('unexpected OIDC request');
  for (const load of [loadMacOSCredentials, windowsSigningAccount, loadTauriCredentials, loadR2Credentials]) {
    await assert.rejects(load(core, env, request), /INFISICAL_PRODUCTION_IDENTITY_ID/);
  }
  assert.throws(() => windowsApproval(core, 'CAMP_SIGN_1_0_0_1_1_0123456789ABCDEF', env, request), /INFISICAL_PRODUCTION_IDENTITY_ID/);
  assert.throws(() => checkReleaseIdentities(env), /INFISICAL_PRODUCTION_IDENTITY_ID/);
  env.INFISICAL_PRODUCTION_IDENTITY_ID = 'rockfox-production';
  assert.throws(() => checkReleaseIdentities(env), /INFISICAL_PRODUCTION_IDENTITY_ID/);
});

test('one production identity still requires five distinct projects and cannot substitute a project ID', async () => {
  const { core, env, request, masked } = infisical();
  checkReleaseIdentities(env);
  assert.throws(() => checkReleaseIdentities({ ...env, INFISICAL_PRODUCTION_IDENTITY_ID: env.INFISICAL_CDN_PROJECT_ID }), /cannot be a project ID/);
  assert.throws(() => checkReleaseIdentities({ ...env, INFISICAL_WINDOWS_PROJECT_ID: env.INFISICAL_TAURI_PROJECT_ID }), /different Infisical projects/);
  const shared = { ...env, INFISICAL_MACOS_PROJECT_ID: env.INFISICAL_CDN_PROJECT_ID.toUpperCase() };
  assert.throws(() => checkReleaseIdentities(shared), /different Infisical projects/);
  await assert.rejects(loadMacOSCredentials(core, shared, request), /different Infisical projects/);
  env.INFISICAL_PROJECT_ID = env.INFISICAL_CDN_PROJECT_ID;
  delete env.INFISICAL_CDN_PROJECT_ID;
  await assert.rejects(loadR2Credentials(core, env, request), /INFISICAL_CDN_PROJECT_ID/);
  assert.deepEqual(masked, []);
});

test('Windows signing reads only the expected account and refuses a shared approval project or wrong pin', async () => {
  const { env, core, values, request, calls } = infisical('windows');
  env.CAMP_WINDOWS_CERT_SHA256 = 'a'.repeat(64);
  Object.assign(values, { CERTUM_EMAIL: 'fixture@example.invalid', CERTUM_CERT_SHA256: 'A'.repeat(64) });
  assert.equal(await windowsSigningAccount(core, env, request), values.CERTUM_EMAIL);
  assert.deepEqual(calls.sort(), ['CERTUM_CERT_SHA256', 'CERTUM_EMAIL']);
  values.CERTUM_CERT_SHA256 = 'b'.repeat(64);
  await assert.rejects(windowsSigningAccount(core, env, request), /fingerprint mismatch/);
  env.INFISICAL_WINDOWS_APPROVAL_PROJECT_ID = env.INFISICAL_WINDOWS_PROJECT_ID;
  await assert.rejects(windowsSigningAccount(core, env, request), /different Infisical projects/);
});

test('earlier attested inputs within a run are valid, but each signing attempt has a new approval', () => {
  const run = { runId: '12', attempt: '3', revision: '1'.repeat(40) };
  const digest = 'a'.repeat(64);
  const prefix = 'https://github.com/Yanhu007/rockfox-camp/actions/runs/';
  const proof = id => [{ verificationResult: { statement: { predicateType: 'https://slsa.dev/provenance/v1',
    subject: [{ name: 'request.json', digest: { sha256: digest } }],
    predicate: { runDetails: { metadata: { invocationId: `${prefix}${id}` } } } } } }];
  verifyProvenance(proof('12/attempts/1'), run, digest);
  for (const source of ['13/attempts/1', '12/attempts/4', '12/attempts/1/more']) {
    assert.throws(() => verifyProvenance(proof(source), run, digest), /provenance/);
  }
  assert.throws(() => verifyProvenance(proof('12/attempts/1'), run, 'b'.repeat(64)), /provenance/);
  assert.notEqual(approvalName(run, [digest]), approvalName({ ...run, attempt: '4' }, [digest]));
  assert.notEqual(approvalName(run, [digest]), approvalName(run, [digest, digest]));
});

test('only a fresh edit to this request is accepted; a replacement is never consumed or removed', async () => {
  const { core, env, masked } = infisical('windows');
  const name = approvalName({ runId: '100', attempt: '2', revision: 'a'.repeat(40) }, ['x64', 'arm64']);
  const scope = { projectId: env.INFISICAL_WINDOWS_APPROVAL_PROJECT_ID, secretPath: '/', environment: 'prod', type: 'shared' };
  const entry = { id: 'batch', workspace: scope.projectId, secretPath: '/', environment: 'prod', type: 'shared',
    secretKey: name, secretValue: 'PENDING', version: 1, secretValueHidden: false };
  const events = [];
  const requests = [];
  const request = async (input, args) => {
    const url = new URL(input);
    requests.push(JSON.stringify(args));
    if (url.pathname === '/api/v1/auth/oidc-auth/login') {
      assert.equal(JSON.parse(args.body).identityId, env.INFISICAL_PRODUCTION_IDENTITY_ID);
      return Response.json({ accessToken: 'test-access' });
    }
    assert.equal(args.headers.Authorization, 'Bearer test-access');
    assert.equal(url.pathname, `/api/v4/secrets/${name}`);
    assert.equal(args.redirect, 'error');
    events.push(args.method);
    if (args.method === 'GET') {
      assert.equal(url.searchParams.get('projectId'), scope.projectId);
      assert.equal(url.searchParams.get('expandSecretReferences'), 'false');
      return Response.json({ secret: entry });
    }
    assert.deepEqual(JSON.parse(args.body), args.method === 'DELETE' ? scope
      : { ...scope, secretValue: 'PENDING', secretComment: 'batch metadata' });
    const { secretPath, ...saved } = entry;
    return Response.json({ secret: saved });
  };
  const approval = windowsApproval(core, name, env, request);
  const id = await approval.create('batch metadata');
  const fresh = { ...entry, version: 2, updatedAt: new Date().toISOString(), secretValue: '012345' };
  const code = await approval.consume(id, async () => Object.assign(entry, fresh));
  assert.equal(code, fresh.secretValue);
  assert(masked.includes(code));
  assert(!requests.some(body => body.includes(code)));
  await assert.rejects(approval.consume(id), /already consumed/);
  for (const change of [{ version: 3 }, { secretValue: 'DENY' }, { secretValue: 'not-a-code' },
    { updatedAt: new Date(0).toISOString() }, { secretValueHidden: true }, { id: 'other' }]) {
    Object.assign(entry, fresh, change);
    await assert.rejects(windowsApproval(core, name, env, request).consume(id),
      error => /fresh Windows authorization|declined|replaced or hidden/.test(error.message) && !error.message.includes(code));
  }
  await assert.rejects(approval.remove(id), /replaced/);
  assert(!events.includes('DELETE'));
  Object.assign(entry, fresh);
  await approval.remove(id, true);
  assert.equal(events.at(-1), 'DELETE');
});

test('unanswered approvals renew only the short OIDC grant and expire without signing', async t => {
  const { core, env } = infisical('windows');
  const name = approvalName({ runId: '12', attempt: '1', revision: 'a'.repeat(40) }, ['fixture']);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let logins = 0;
  const approval = windowsApproval(core, name, env, async (input, options) => {
    if (options.method === 'POST') {
      logins++;
      return Response.json({ accessToken: 'test-access' });
    }
    return Response.json({ secret: { id: 'batch', workspace: env.INFISICAL_WINDOWS_APPROVAL_PROJECT_ID,
      environment: 'prod', secretPath: '/', type: 'shared', secretKey: name, secretValueHidden: false,
      version: 1, secretValue: 'PENDING' } });
  });
  await assert.rejects(approval.consume('batch', async () => { now += 20 * 60_000; }), /timed out/);
  assert(logins > 1);
});

test('a fresh Windows runner reserves signed output without accepting stale installers', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'camp-clean-signer-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const output = join(workspace, 'dist', 'signed');
  await reserveSigningOutput(output);
  assert.deepEqual(await readdir(output), []);
  const setup = join(workspace, 'setup.exe');
  const previous = join(output, 'previous.exe');
  await writeFile(setup, 'previous');
  await stageInstaller(setup, previous);
  await writeFile(setup, 'different');
  await assert.rejects(stageInstaller(setup, previous), { code: 'EEXIST' });
  await assert.rejects(reserveSigningOutput(output), { code: 'EEXIST' });
  assert.equal(await readFile(previous, 'utf8'), 'previous');
});

test('the packaging hook can only sign one uninstaller followed by the expected installer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'camp-hook-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'Rockfox Camp_1.0.2_x64-setup.exe';
  const setup = join(root, 'bundle', name);
  const signed = [];
  const sign = async path => signed.push(path);
  const hook = async (endpoint, file) => {
    const socket = createConnection(endpoint);
    socket.write(`${file}\n`);
    let result = '';
    for await (const chunk of socket) result += chunk;
    return result;
  };
  await signBundle(root, setup, sign, async (_, endpoint) => {
    assert.equal(await hook(endpoint, 'nstAb2.tmp'), 'verified\n');
    assert.equal(await hook(endpoint, name), 'verified\n');
  });
  assert.deepEqual(signed, [join(root, 'nstAb2.tmp'), setup]);
  signed.length = 0;
  for (const file of [name, '../nsta.tmp', 'unrelated.exe']) {
    await assert.rejects(signBundle(root, setup, sign, (_, endpoint) => hook(endpoint, file)), /order or target/);
  }
  assert.deepEqual(signed, []);
  await assert.rejects(signBundle(root, setup, sign, async () => {}), /did not verify/);
  await assert.rejects(signBundle(root, setup, async () => { throw new Error('wrong timestamp'); },
    (_, endpoint) => hook(endpoint, 'nst0.tmp')), /wrong timestamp/);
  assert.deepEqual(toolEnvironment({ PATH: 'bin', CERTUM_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture', 'INPUT_GITHUB-TOKEN': 'fixture', INFISICAL_TOKEN: 'fixture' }), { PATH: 'bin' });
});

test('only the update signer requests the three Camp fields and it pins the public key', async () => {
  const { core, env, request, calls, values, masked } = infisical('tauri');
  const signer = { INFISICAL_TAURI_PROJECT_ID: env.INFISICAL_TAURI_PROJECT_ID,
    INFISICAL_PRODUCTION_IDENTITY_ID: env.INFISICAL_PRODUCTION_IDENTITY_ID, TAURI_SIGNING_PUBLIC_KEY: updatePublicKey };
  const credentials = { TAURI_SIGNING_PRIVATE_KEY: 'fixture-private', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'fixture-pass' };
  Object.assign(values, credentials, { TAURI_SIGNING_PUBLIC_KEY: signer.TAURI_SIGNING_PUBLIC_KEY });
  assert.deepEqual(await loadTauriCredentials(core, signer, request), credentials);
  assert.deepEqual(calls.sort(), [...Object.keys(credentials), 'TAURI_SIGNING_PUBLIC_KEY'].sort());
  assert(Object.values(credentials).every(value => masked.includes(value)));
  values.TAURI_SIGNING_PUBLIC_KEY = 'different-public-key';
  await assert.rejects(loadTauriCredentials(core, signer, request), /public key mismatch/);
  signer.TAURI_SIGNING_PUBLIC_KEY = values.TAURI_SIGNING_PUBLIC_KEY;
  await assert.rejects(loadTauriCredentials(core, signer, request), /public key mismatch/);
});

test('macOS signing uses the shared identity with its own prod project and folder without exposing R2 settings', async () => {
  const { core, env, request, calls, values, masked } = infisical('macos');
  const apple = { CSC_LINK: Buffer.alloc(6000, 1).toString('base64'), CSC_KEY_PASSWORD: 'fixture-password',
    APPLE_TEAM_ID: 'TESTTEAM01', APPLE_ID: 'test@example.invalid', APPLE_APP_SPECIFIC_PASSWORD: 'fixture-app-password' };
  Object.assign(values, apple);
  delete env.INFISICAL_CDN_PROJECT_ID;
  const result = await loadMacOSCredentials(core, env, request);
  assert.deepEqual(calls.sort(), Object.keys(apple).sort());
  assert.equal(result.APPLE_PASSWORD, apple.APPLE_APP_SPECIFIC_PASSWORD);
  assert.equal(result.CSC_LINK, apple.CSC_LINK);
  assert(!Object.keys(result).some(key => key.includes('CLOUDFLARE') || key.startsWith('AWS_')));
  assert(Object.values(apple).every(value => masked.includes(value)));
  values.CSC_LINK = 'https://untrusted.invalid/private.p12';
  await assert.rejects(loadMacOSCredentials(core, env, request), /Invalid Apple signing configuration/);
});

test('only the five named prod settings reach the R2 adapter; other bucket prefixes are refused', async () => {
  const { core, env, request, calls, values, masked } = infisical();
  delete env.INFISICAL_MACOS_PROJECT_ID;
  const credentials = await loadR2Credentials(core, env, request);
  assert.deepEqual(calls.sort(), Object.keys(values).sort());
  for (const value of ['fixture-access', 'test-id', 'test-secret']) assert(masked.includes(value));
  const commands = [];
  const store = r2(credentials, (tool, args, options) => {
    commands.push({ tool, args, env: options.env });
    return JSON.stringify({ ETag: '"new"' });
  });
  await assert.rejects(store.put('apps/other/production/latest.json', 'local', null), /Unexpected/);
  await assert.rejects(store.put('apps/camp/production/../latest.json', 'local', null), /Unexpected/);
  await store.put(latestKey, 'local', '"old"');
  assert.equal(commands.length, 1);
  const { args, env: child } = commands[0];
  assert.equal(args[args.indexOf('--bucket') + 1], 'rockfoxai-cdn');
  assert.equal(args[args.indexOf('--endpoint-url') + 1], values.CLOUDFLARE_R2_DEFAULT_ENDPOINT.slice(0, -1));
  assert.equal(args[args.indexOf('--if-match') + 1], '"old"');
  assert.equal(child.AWS_ACCESS_KEY_ID, 'test-id');
  assert.equal(child.AWS_SECRET_ACCESS_KEY, 'test-secret');
  assert.equal(child.AWS_DEFAULT_REGION, 'auto');
  assert(!JSON.stringify(commands).includes('ambient'));
  assert(!JSON.stringify(args).includes('test-secret'));
});

test('invalid prod credentials, denied reads and failed AWS calls stop without echoing private data', async () => {
  const { core, env, request, values } = infisical();
  const credentials = await loadR2Credentials(core, env, request);
  const store = r2(credentials, () => { throw new Error('private response'); });
  await assert.rejects(store.put(latestKey, 'local', null), error =>
    error.message.includes('R2 put-object failed') && !error.message.includes('private response'));
  values.CLOUDFLARE_R2_DEFAULT_ENDPOINT = `https://${'b'.repeat(32)}.r2.cloudflarestorage.com`;
  await assert.rejects(loadR2Credentials(core, env, request), /Invalid R2/);
  delete values.CLOUDFLARE_R2_ACCESS_KEY_ID;
  await assert.rejects(loadR2Credentials(core, env, request), /Missing or invalid Infisical secret/);
  await assert.rejects(loadR2Credentials(core, env, async () => new Response('private response', { status: 403 })),
    error => error.message.includes('HTTP 403') && !error.message.includes('private response'));
});
