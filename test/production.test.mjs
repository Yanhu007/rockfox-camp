import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { publishCDN, r2, verifyDownload } from '../scripts/production/cdn.mjs';
import { checkMainHead, latestKey, marker, tag, version } from '../scripts/production/identity.mjs';
import { checkReleaseIdentities, loadMacOSCredentials, loadR2Credentials, loadTauriCredentials,
  workstationEmail } from '../scripts/production/infisical.mjs';
import { verifyAsset, verifyDraft } from '../scripts/production/github.mjs';
import { checkNpm, npmRun } from '../scripts/production/registry.mjs';
import { preflight } from '../scripts/production/preflight.mjs';
import { checkSigningToolChanges } from '../scripts/production/windows.mjs';

test('an updated local signing helper cannot resume with different App inputs or release workflow', () => {
  const changes = ['scripts/production/sign-windows.ps1', 'scripts/production/local.mjs', 'test/production.test.mjs'];
  checkSigningToolChanges(changes);
  for (const file of ['apps/desktop/tauri.conf.json', 'package.json', '.github/workflows/release.yml', 'scripts/production/identity.mjs']) {
    assert.throws(() => checkSigningToolChanges([...changes, file]), /changes release inputs/);
  }
});

test('one SimplySign Desktop connection covers both installers and requires verified uninstallers',
  { skip: process.platform !== 'win32' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'camp-sign-test-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { SystemRoot, ComSpec, PATH } = process.env;
    execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', resolve('test', 'sign-windows.ps1'), home], {
      cwd: home,
      env: { SystemRoot, windir: SystemRoot, ComSpec, PATH, OS: 'Windows_NT', HOME: home, USERPROFILE: home,
        APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, ProgramFiles: home, CAMP_SIGN_ROOT: home },
      timeout: 30_000,
    });
  });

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
  for (const field of ['CERTUM_EMAIL', 'CAMP_WINDOWS_CERT_SHA256', 'production-cdn', 'production-macos', 'release.yml',
    'INFISICAL_MACOS_PROJECT_ID', 'INFISICAL_MACOS_IDENTITY_ID', 'INFISICAL_CDN_PROJECT_ID', 'INFISICAL_CDN_IDENTITY_ID',
    'production-tauri', 'INFISICAL_TAURI_PROJECT_ID', 'INFISICAL_TAURI_IDENTITY_ID', 'INFISICAL_WINDOWS_PROJECT_ID',
    'CAMP_RELEASE_ENABLED']) {
    assert(report.includes(field), field);
  }
});

test('App release and recovery keep the tag gate but need neither an npm account nor registry access', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('App preflight must not query a registry'));
  const revision = '1'.repeat(40);
  const env = { ...infisical().env, CAMP_WINDOWS_CERT_SHA256: 'b'.repeat(64) };
  const policy = { type: 'tag', name: 'v*.*.*' };
  const resources = { 'branches/main': { commit: { sha: revision }, protected: true },
    rulesets: [{ target: 'tag', enforcement: 'active' }], 'immutable-releases': { enabled: true },
    'actions/workflows': { workflows: [{ path: '.github/workflows/release.yml', state: 'active' }] },
    environments: { environments: ['production', 'production-macos', 'production-cdn', 'production-tauri']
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
  assert.match((await preflight(options)).issues.join(' '), /CERTUM_EMAIL.*CAMP_RELEASE_ENABLED/);
  env.CAMP_RELEASE_ENABLED = 'true';
  assert.deepEqual((await preflight({ ...options, email: 'test@example.invalid' })).issues, []);
  policy.type = 'branch';
  assert.match((await preflight({ ...options, restoring: true })).issues.join(' '), /production-tauri/);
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

function fixture() {
  const events = [];
  const file = (name, content) => ({ path: name, name, content, size: content.length,
    sha256: createHash('sha256').update(content).digest('hex') });
  const files = [file('setup.exe', 'signed exe'), file('app.tar.gz', 'signed app'), file('updater.json', 'update')];
  const previous = { version: '0.9.0', generation: 9, etag: '"old"', sha256: 'previous' };
  const next = { ...file('latest.json', 'current'), version: '0.10.0', generation: 10 };
  const store = { async put(key, path, condition) { events.push(['write', key, condition]); } };
  const verify = async (url, expected) => {
    const dir = expected.name === 'latest.json' ? '' : '0.10.0/';
    assert.equal(url, `https://cdn.rockfoxai.com/apps/camp/production/${dir}${expected.name}`);
    events.push(['read', expected.name]);
    await verifyDownload(url, expected, async () => new Response(expected.content));
  };
  return { events, files, next, previous, store, verify };
}

test('CDN reads back immutable bytes before conditionally changing the one production pointer', async () => {
  const state = fixture();
  await publishCDN(state);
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
  const env = { INFISICAL_CDN_PROJECT_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    INFISICAL_CDN_IDENTITY_ID: '22222222-2222-2222-2222-222222222222',
    INFISICAL_MACOS_PROJECT_ID: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    INFISICAL_WINDOWS_PROJECT_ID: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    INFISICAL_TAURI_PROJECT_ID: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    INFISICAL_TAURI_IDENTITY_ID: '44444444-4444-4444-4444-444444444444', TAURI_SIGNING_PUBLIC_KEY: 'fixture-public',
    INFISICAL_MACOS_IDENTITY_ID: '33333333-3333-3333-3333-333333333333', AWS_ACCESS_KEY_ID: 'ambient',
    AWS_SESSION_TOKEN: 'ambient', CLOUDFLARE_R2_API_TOKEN: 'ambient', CLOUDFLARE_R2_DEFAULT_ENDPOINT: 'https://other.invalid' };
  const [projectId, identityId, path] = {
    macos: [env.INFISICAL_MACOS_PROJECT_ID, env.INFISICAL_MACOS_IDENTITY_ID, '/macos-signing'],
    cdn: [env.INFISICAL_CDN_PROJECT_ID, env.INFISICAL_CDN_IDENTITY_ID, '/'],
    tauri: [env.INFISICAL_TAURI_PROJECT_ID, env.INFISICAL_TAURI_IDENTITY_ID, '/tauri-signing'],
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
      assert.deepEqual(JSON.parse(options.body), { identityId, jwt: 'fixture-jwt' });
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

test('release requires distinct projects and identities and cannot fall back to the old shared project', async () => {
  const { core, env, request, masked } = infisical();
  checkReleaseIdentities(env);
  assert.throws(() => checkReleaseIdentities({ ...env, INFISICAL_MACOS_IDENTITY_ID: env.INFISICAL_CDN_IDENTITY_ID }), /different Infisical identities/);
  assert.throws(() => checkReleaseIdentities({ ...env, INFISICAL_TAURI_IDENTITY_ID: env.INFISICAL_MACOS_IDENTITY_ID }), /different Infisical identities/);
  assert.throws(() => checkReleaseIdentities({ ...env, INFISICAL_WINDOWS_PROJECT_ID: env.INFISICAL_TAURI_PROJECT_ID }), /different Infisical projects/);
  const shared = { ...env, INFISICAL_MACOS_PROJECT_ID: env.INFISICAL_CDN_PROJECT_ID.toUpperCase() };
  assert.throws(() => checkReleaseIdentities(shared), /different Infisical projects/);
  await assert.rejects(loadMacOSCredentials(core, shared, request), /different Infisical projects/);
  env.INFISICAL_PROJECT_ID = env.INFISICAL_CDN_PROJECT_ID;
  delete env.INFISICAL_CDN_PROJECT_ID;
  await assert.rejects(loadR2Credentials(core, env, request), /INFISICAL_CDN_PROJECT_ID/);
  assert.deepEqual(masked, []);
});

test('recovery reads only the two Windows fields and updater public key and refuses mismatches', () => {
  const { env: settings } = infisical();
  const options = { settings, cert: 'a'.repeat(64), publicKey: settings.TAURI_SIGNING_PUBLIC_KEY };
  const login = domain => assert.equal(domain, 'https://app.infisical.com/api');
  const values = { CERTUM_EMAIL: 'test@example.invalid', CERTUM_CERT_SHA256: options.cert.toUpperCase(),
    TAURI_SIGNING_PUBLIC_KEY: options.publicKey };
  const requests = [];
  const run = args => {
    const i = args.indexOf('--projectId');
    const keys = args.slice(3, i);
    requests.push([args.slice(0, 3).join(' '), args[i + 1], args[args.indexOf('--path') + 1], keys]);
    assert.equal(args[args.indexOf('--env') + 1], 'prod');
    for (const flag of ['--include-imports=false', '--secret-overriding=false', '--expand=false']) assert(args.includes(flag));
    return JSON.stringify(keys.toReversed().map(secretKey => ({ secretKey, secretValue: values[secretKey] })));
  };
  assert.equal(workstationEmail(options, login, run), values.CERTUM_EMAIL);
  assert.deepEqual(requests, [
    ['secrets-manager secrets get', settings.INFISICAL_WINDOWS_PROJECT_ID, '/', ['CERTUM_EMAIL', 'CERTUM_CERT_SHA256']],
    ['secrets-manager secrets get', settings.INFISICAL_TAURI_PROJECT_ID, '/tauri-signing', ['TAURI_SIGNING_PUBLIC_KEY']],
  ]);
  assert.throws(() => workstationEmail({ ...options, cert: 'b'.repeat(64) }, login, run), /fingerprint mismatch/);
  assert.throws(() => workstationEmail({ ...options, publicKey: 'wrong' }, login, run), /public key mismatch/);
  assert.throws(() => workstationEmail(options, login, () => { throw new Error(values.CERTUM_EMAIL); }),
    error => error.message.includes('Infisical') && !error.message.includes(values.CERTUM_EMAIL));
});

test('only the update signer requests the three Camp fields and it pins the public key', async () => {
  const { core, env, request, calls, values, masked } = infisical('tauri');
  const signer = { INFISICAL_TAURI_PROJECT_ID: env.INFISICAL_TAURI_PROJECT_ID,
    INFISICAL_TAURI_IDENTITY_ID: env.INFISICAL_TAURI_IDENTITY_ID, TAURI_SIGNING_PUBLIC_KEY: env.TAURI_SIGNING_PUBLIC_KEY };
  const credentials = { TAURI_SIGNING_PRIVATE_KEY: 'fixture-private', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'fixture-pass' };
  Object.assign(values, credentials, { TAURI_SIGNING_PUBLIC_KEY: signer.TAURI_SIGNING_PUBLIC_KEY });
  assert.deepEqual(await loadTauriCredentials(core, signer, request), credentials);
  assert.deepEqual(calls.sort(), [...Object.keys(credentials), 'TAURI_SIGNING_PUBLIC_KEY'].sort());
  assert(Object.values(credentials).every(value => masked.includes(value)));
  values.TAURI_SIGNING_PUBLIC_KEY = 'different-public-key';
  await assert.rejects(loadTauriCredentials(core, signer, request), /public key mismatch/);
});

test('macOS signing uses its own prod project, identity and folder without exposing R2 settings', async () => {
  const { core, env, request, calls, values, masked } = infisical('macos');
  const apple = { CSC_LINK: Buffer.alloc(6000, 1).toString('base64'), CSC_KEY_PASSWORD: 'fixture-password',
    APPLE_TEAM_ID: 'TESTTEAM01', APPLE_ID: 'test@example.invalid', APPLE_APP_SPECIFIC_PASSWORD: 'fixture-app-password' };
  Object.assign(values, apple);
  delete env.INFISICAL_CDN_PROJECT_ID;
  delete env.INFISICAL_CDN_IDENTITY_ID;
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
  delete env.INFISICAL_MACOS_IDENTITY_ID;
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
