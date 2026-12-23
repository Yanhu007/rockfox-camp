import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { githubEnvironment } from '../../auth.mjs';
import { checkRevision, sha256 } from '../../packages/bootstrap/payload.mjs';
import { checkMainCI, checkVersions, installer, owner, repository, tag, windows } from './identity.mjs';
import { workstationEmail } from './infisical.mjs';
import { preflight } from './preflight.mjs';
import { verifyDraft } from './github.mjs';
import { prepareBundle } from './windows.mjs';

const restoring = process.argv[2] === '--restore';
const checkOnly = restoring || process.argv[2] === '--check';
if (process.platform !== 'win32' || (restoring && process.env.CI)
  || (!checkOnly && (process.env.CI || !process.stdin.isTTY)) || process.argv.length !== 3) {
  throw new Error('Run npm run release:production -- vX.Y.Z in an interactive Windows terminal');
}
await checkVersions(checkOnly ? tag : process.argv[2]);
const env = githubEnvironment();
const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
env[pathKey] += `;${join(process.env.ProgramFiles, 'Git', 'usr', 'bin')};${join(process.env.USERPROFILE, '.cargo', 'bin')}`;
for (const key of Object.keys(env)) {
  if (/^(CERTUM_.*|NODE_OPTIONS|NODE_PATH|CARGO_TARGET_DIR|TAURI_.*|INFISICAL_.*TOKEN)$/i.test(key)) delete env[key];
}
env.GH_PROMPT_DISABLED = '1';
env.GIT_TERMINAL_PROMPT = '0';
const run = (tool, ...args) => execFileSync('env', ['-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', tool, ...args],
  { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600_000, maxBuffer: 16 * 1024 * 1024 }).trim();
const git = (...args) => run('git', '--no-pager', ...args);
const gh = (...args) => run('gh', ...args);
const api = path => JSON.parse(gh('api', `repos/${repository}/${path}`));
const revision = git('rev-parse', 'HEAD');
checkRevision(revision);
const signer = resolve('scripts', 'production', 'sign-windows.ps1');
const tauri = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
const ref = `refs/tags/${tag}`;
const remote = git('ls-remote', 'origin', ref, `${ref}^{}`);
const email = restoring ? undefined : process.env.CERTUM_EMAIL || execFileSync('pwsh', ['-NoProfile', '-NonInteractive',
  '-Command', "[Environment]::GetEnvironmentVariable('CERTUM_EMAIL','User')"], { env, encoding: 'utf8' }).trim();
const report = await preflight({ api, gh, git, revision, remote, restoring, email });
const { issues, cert } = report;
if (remote && !remote.split(/\r?\n/).includes(`${revision}\t${ref}^{}`)) {
  (restoring ? report.publishIssues : issues).push('远端标签与当前提交不一致');
}
if (issues.length) {
  console.error(`Camp App ${tag} 发布预检未通过，未写入任何渠道：\n- ${issues.join('\n- ')}\n参见 docs/release-and-updates.md`);
  process.exit(1);
}
const signing = { ...env, CAMP_WINDOWS_CERT_SHA256: cert, CERTUM_EMAIL: email };
const pwsh = (...args) => execFileSync('pwsh', ['-NoProfile', '-File', signer, ...args], { env: signing, stdio: 'inherit' });

function restoreWorkstation() {
  const recovered = workstationEmail(report, domain => {
    const status = spawnSync('infisical.exe', ['login', 'status', '--domain', domain, '--silent'],
      { env, stdio: 'ignore', timeout: 30_000 });
    if (status.error) throw status.error;
    if (status.status === 1) execFileSync('infisical.exe', ['login', '--domain', domain], { env, stdio: 'inherit' });
    else if (status.status !== 0) throw new Error('Cannot determine Infisical login status');
  }, args => execFileSync('infisical.exe', args, {
    env, timeout: 30_000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $previous = [Environment]::GetEnvironmentVariable('CERTUM_EMAIL', 'User')
    if ($previous -and $previous -cne $env:CERTUM_EMAIL) {
      throw 'CERTUM_EMAIL differs from Infisical. Confirm the signing account before replacing the user setting.'
    }
    if (!$previous) { [Environment]::SetEnvironmentVariable('CERTUM_EMAIL', $env:CERTUM_EMAIL, 'User') }
    if ([Environment]::GetEnvironmentVariable('CERTUM_EMAIL', 'User') -cne $env:CERTUM_EMAIL) {
      throw 'Failed to persist CERTUM_EMAIL.'
    }
  `], { env: { ...env, CERTUM_EMAIL: recovered }, stdio: ['ignore', 'inherit', 'inherit'], timeout: 30_000 });
  console.log('Windows 发布环境已恢复，证书指纹和更新公钥一致。未打标、签名或发布。');
  if (report.publishIssues.length) {
    console.error(`正式发布仍受以下条件阻止：\n- ${report.publishIssues.join('\n- ')}`);
    process.exitCode = 2;
  }
}

async function waitFor(label, minutes, read) {
  console.log(label);
  for (const deadline = Date.now() + minutes * 60_000; Date.now() < deadline;) {
    const result = read();
    if (result) return result;
    await delay(15_000);
  }
  throw new Error(`Timed out: ${label}. Check Actions before resuming the same tag.`);
}

pwsh('-CheckTools');
execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'],
  { env, cwd: join('apps', 'desktop'), stdio: ['ignore', 'ignore', 'inherit'] });
if (checkOnly) {
  if (restoring) restoreWorkstation();
  else console.log(`Camp App ${tag} 配置预检通过。未打标、签名或发布。`);
  process.exit(process.exitCode ?? 0);
}

async function start() {
  if (remote) return;
  await waitFor('Waiting for main CI on the version commit', 60, () => {
    const [ci] = api(`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${revision}&per_page=1`).workflow_runs;
    if (!ci || ci.status !== 'completed') return false;
    checkMainCI(ci, api(`actions/runs/${ci.id}/jobs?per_page=100`).jobs, revision);
    return true;
  });
  if (api('branches/main').commit.sha !== revision || git('rev-parse', 'HEAD') !== revision || git('status', '--porcelain')) {
    throw new Error('New tags require the clean, current main commit');
  }
  if (!git('tag', '--list', tag)) git('tag', '-a', tag, revision, '-m', `Rockfox Camp ${tag}`);
  if (git('cat-file', '-t', ref) !== 'tag' || git('rev-parse', `${ref}^{commit}`) !== revision) {
    throw new Error('Local release tag does not match the approved commit');
  }
  git('push', 'origin', `${ref}:${ref}`);
}

async function prepareInput(root, target, runId) {
  const folder = join(root, target);
  gh('run', 'download', runId, '--repo', repository, '--name', `sign-${target}`, '--dir', folder);
  gh('attestation', 'verify', join(folder, 'request.json'), '--bundle', join(folder, 'request.jsonl'),
    '--repo', repository, '--signer-workflow', `${repository}/.github/workflows/release.yml`,
    '--source-digest', revision, '--source-ref', `refs/tags/${tag}`, '--deny-self-hosted-runners');
  return prepareBundle(folder, target, { revision, runId });
}

async function sign(root, runId, draftId) {
  const batch = [];
  for (const target of windows) batch.push(await prepareInput(root, target, runId));
  const zip = 'ssign-windows-x86_64.zip';
  gh('release', 'download', 'v0.1.8', '--repo', 'Le-Syl21/ssign', '--pattern', zip, '--dir', root);
  if (await sha256(join(root, zip)) !== '89cbac647d19819a1a82645d2254ac51d2b34050835421294584385dadde1298') {
    throw new Error('Unexpected signing tool archive');
  }
  execFileSync('tar.exe', ['-xf', zip, 'ssign.exe'], { cwd: root, env });
  checkHandoff(draftId);
  if (git('rev-parse', 'HEAD') !== revision || git('status', '--porcelain')) {
    throw new Error('The local checkout changed while waiting for the signing request');
  }
  Object.assign(signing, { CAMP_SIGN_ROOT: root, TEMP: root, TMP: root });
  pwsh('-FirstApp', batch[0].app, '-SecondApp', batch[1].app);
  const installers = [];
  for (const { target, cwd, triple, out } of batch) {
    // Patching the already signed executable would invalidate its Authenticode signature.
    execFileSync(process.execPath, [tauri, 'bundle', '--ci', '--bundles', 'nsis', '--target', triple, '--no-binary-patching'],
      { cwd, env: signing, stdio: 'inherit', timeout: 480_000 });
    const nsis = join(out, 'bundle', 'nsis');
    const found = (await readdir(nsis)).filter(file => file.endsWith('-setup.exe'));
    if (found.length !== 1) throw new Error('Expected one signed NSIS installer');
    const file = join(root, installer(target));
    await rename(join(nsis, found[0]), file);
    pwsh('-Verify', file);
    installers.push(file);
  }
  return installers;
}

await start();
const workflow = await waitFor('Waiting for the production workflow', 5, () =>
  api(`actions/workflows/release.yml/runs?event=push&head_sha=${revision}&per_page=100`).workflow_runs.find(item =>
    item.head_branch === tag && item.actor.login === owner && item.head_sha === revision));
const runId = String(workflow.id);
console.log(workflow.html_url);
function finished() {
  const job = api(`actions/runs/${runId}`);
  if (job.status !== 'completed') return false;
  if (job.conclusion !== 'success') throw new Error(`Release ${job.conclusion}: ${workflow.html_url}`);
  const { jobs } = api(`actions/runs/${runId}/jobs?per_page=100`);
  if (!['github-release', 'cdn'].every(name => jobs.some(item => item.name === name && item.conclusion === 'success'))) {
    throw new Error('App publication was not completed; check GitHub Release and CDN jobs');
  }
  return true;
}
function draft() {
  const release = api('releases?per_page=100').find(item => item.tag_name === tag);
  if (release) verifyDraft(release, { revision, runId });
  return release;
}
function checkHandoff(id) {
  const current = draft();
  if (finished() || !current?.draft || current.id !== id || current.assets.length) {
    throw new Error('Signing request changed; refusing to continue');
  }
}
const ready = await waitFor('Waiting for both native builds and the signing request', 120, () => finished() || draft());
if (ready !== true && ready.draft && !windows.every(target => ready.assets.some(item => item.name === installer(target)))) {
  if (ready.assets.length) throw new Error('Partial upload: reconcile the existing draft before signing again');
  const root = await mkdtemp(join(tmpdir(), 'camp-sign-'));
  try {
    const files = await sign(root, runId, ready.id);
    checkHandoff(ready.id);
    gh('release', 'upload', tag, ...files, '--repo', repository);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
await waitFor('Waiting for signed installation, GitHub Release and CDN verification', 120, finished);
console.log(`Rockfox Camp App ${tag} published: ${workflow.html_url}`);
