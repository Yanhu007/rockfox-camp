import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishCDN, r2, verifyDownload } from '../scripts/production/cdn.mjs';
import { latestKey, marker, tag, version } from '../scripts/production/identity.mjs';
import { checkReleaseIdentities, loadMacOSCredentials, loadR2Credentials } from '../scripts/production/infisical.mjs';
import { verifyAsset, verifyDraft } from '../scripts/production/github.mjs';
import { checkNpm } from '../scripts/production/registry.mjs';
import { preflight } from '../scripts/production/preflight.mjs';

test('first release preflight reports missing protections and provisioning together without reading secret values', async () => {
  const revision = 'a'.repeat(40);
  const resources = { 'branches/main': { commit: { sha: revision }, protected: false }, rulesets: [],
    'immutable-releases': { enabled: false }, 'actions/workflows': { workflows: [] }, environments: { environments: [] } };
  const { issues } = await preflight({
    revision, api: path => resources[path], registry: async () => null,
    git: command => command === 'remote' ? 'https://github.com/Yanhu007/rockfox-camp.git' : '',
    gh(command, ...args) {
      if (command === 'api') return 'Yanhu007';
      assert.equal(args[0], 'list');
      assert.deepEqual(args.slice(-2), ['--json', 'name']);
      return '[]';
    },
  });
  const report = issues.join('\n');
  assert(!report.includes('CSC_LINK'));
  for (const field of ['CERTUM_EMAIL', 'CAMP_WINDOWS_CERT_SHA256', 'production-cdn', 'production-macos', 'release.yml',
    'INFISICAL_MACOS_PROJECT_ID', 'INFISICAL_MACOS_IDENTITY_ID', 'INFISICAL_CDN_PROJECT_ID', 'INFISICAL_CDN_IDENTITY_ID',
    'CAMP_FIRST_VERSION', 'CAMP_FIRST_PUBLISH_TOKEN', 'CAMP_RELEASE_ENABLED']) {
    assert(report.includes(field), field);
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
    INFISICAL_MACOS_IDENTITY_ID: '33333333-3333-3333-3333-333333333333', AWS_ACCESS_KEY_ID: 'ambient',
    AWS_SESSION_TOKEN: 'ambient', CLOUDFLARE_R2_API_TOKEN: 'ambient', CLOUDFLARE_R2_DEFAULT_ENDPOINT: 'https://other.invalid' };
  const [projectId, identityId, path] = target === 'macos'
    ? [env.INFISICAL_MACOS_PROJECT_ID, env.INFISICAL_MACOS_IDENTITY_ID, '/macos-signing']
    : [env.INFISICAL_CDN_PROJECT_ID, env.INFISICAL_CDN_IDENTITY_ID, '/'];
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
  const shared = { ...env, INFISICAL_MACOS_PROJECT_ID: env.INFISICAL_CDN_PROJECT_ID.toUpperCase() };
  assert.throws(() => checkReleaseIdentities(shared), /different Infisical projects/);
  await assert.rejects(loadMacOSCredentials(core, shared, request), /different Infisical projects/);
  env.INFISICAL_PROJECT_ID = env.INFISICAL_CDN_PROJECT_ID;
  delete env.INFISICAL_CDN_PROJECT_ID;
  await assert.rejects(loadR2Credentials(core, env, request), /INFISICAL_CDN_PROJECT_ID/);
  assert.deepEqual(masked, []);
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
