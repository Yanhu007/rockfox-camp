import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { publishCDN, r2, verifyDownload } from '../scripts/production/cdn.mjs';
import { checkMainHead, latestKey, marker, tag, updatePublicKey, version } from '../scripts/production/identity.mjs';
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
    'INFISICAL_MACOS_PROJECT_ID', 'INFISICAL_MACOS_IDENTITY_ID', 'INFISICAL_CDN_PROJECT_ID', 'INFISICAL_CDN_IDENTITY_ID',
    'production-tauri', 'INFISICAL_TAURI_PROJECT_ID', 'INFISICAL_TAURI_IDENTITY_ID', 'INFISICAL_WINDOWS_PROJECT_ID',
    'INFISICAL_WINDOWS_IDENTITY_ID', 'INFISICAL_WINDOWS_APPROVAL_PROJECT_ID', 'CAMP_RELEASE_ENABLED']) {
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
    INFISICAL_WINDOWS_APPROVAL_PROJECT_ID: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    INFISICAL_WINDOWS_IDENTITY_ID: '55555555-5555-5555-5555-555555555555',
    INFISICAL_TAURI_PROJECT_ID: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    INFISICAL_TAURI_IDENTITY_ID: '44444444-4444-4444-4444-444444444444', TAURI_SIGNING_PUBLIC_KEY: 'fixture-public',
    INFISICAL_MACOS_IDENTITY_ID: '33333333-3333-3333-3333-333333333333', AWS_ACCESS_KEY_ID: 'ambient',
    AWS_SESSION_TOKEN: 'ambient', CLOUDFLARE_R2_API_TOKEN: 'ambient', CLOUDFLARE_R2_DEFAULT_ENDPOINT: 'https://other.invalid' };
  const [projectId, identityId, path] = {
    windows: [env.INFISICAL_WINDOWS_PROJECT_ID, env.INFISICAL_WINDOWS_IDENTITY_ID, '/'],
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
      assert.equal(JSON.parse(args.body).identityId, env.INFISICAL_WINDOWS_IDENTITY_ID);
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
    INFISICAL_TAURI_IDENTITY_ID: env.INFISICAL_TAURI_IDENTITY_ID, TAURI_SIGNING_PUBLIC_KEY: updatePublicKey };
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
