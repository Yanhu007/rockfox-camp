import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkRevision } from '../../packages/bootstrap/payload.mjs';
import { artifactName, checkReleaseTag } from '../release.mjs';
import source from '../../package.json' with { type: 'json' };

export const repository = 'Yanhu007/rockfox-camp';
export const owner = repository.split('/')[0];
export const version = source.version;
export const tag = `v${version}`;
export const cdnOrigin = 'https://cdn.rockfoxai.com';
export const cdnBucket = 'rockfoxai-cdn';
const cdnPrefix = 'apps/camp/production';
export const latestKey = `${cdnPrefix}/latest.json`;

export function versionKey(releaseVersion, name) {
  checkReleaseTag(`v${releaseVersion}`, releaseVersion);
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('Invalid CDN filename');
  return `${cdnPrefix}/${releaseVersion}/${name}`;
}

export const windows = ['windows-x64', 'windows-arm64'];
export const installer = target => artifactName(version, target);
export const updateFile = target => installer(target).replace(/\.dmg$/, '.app.tar.gz');
export const marker = (revision, runId) => `<!-- camp:${tag}:${revision}:${runId} -->`;

export function required(name) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value;
}

export async function checkVersions(ref) {
  checkReleaseTag(ref);
  const desktop = join('apps', 'desktop');
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
  const cargo = await readFile(join(desktop, 'Cargo.toml'), 'utf8');
  const crates = await readFile(join(desktop, 'Cargo.lock'), 'utf8');
  const tauri = JSON.parse(await readFile(join(desktop, 'tauri.conf.json'), 'utf8'));
  if (source.private !== true || tauri.version !== '../../package.json' || tauri.identifier !== 'com.rockfox.camp'
    || lock.version !== version || lock.packages[''].version !== version
    || /^version = "([^"]+)"\s*$/m.exec(cargo)?.[1] !== version
    || /^name = "rockfox-camp"\r?\nversion = "([^"]+)"/m.exec(crates)?.[1] !== version) {
    throw new Error('Package, locks and desktop product identity must agree');
  }
}

export function releaseRun() {
  const revision = required('GITHUB_SHA');
  const runId = required('GITHUB_RUN_ID');
  checkRevision(revision);
  checkReleaseTag(tag);
  if (process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF !== `refs/tags/${tag}`
    || process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF_PROTECTED !== 'true'
    || process.env.GITHUB_ACTOR !== owner || !/^[1-9]\d+$/.test(runId)) {
    throw new Error('Expected a protected production tag pushed by the repository owner');
  }
  return { revision, runId };
}

export function checkMainCI(run, jobs, revision) {
  const expected = ['payload', 'gateway (macos-latest, 22.12.0)', 'gateway (macos-latest, 24.x)',
    'gateway (ubuntu-latest, 24.x)', 'gateway (windows-latest, 24.x)', 'desktop (windows-latest, x64)',
    'desktop (windows-11-arm, arm64)', 'desktop (macos-26-intel, x64)', 'desktop (macos-latest, arm64)'];
  if (run?.head_sha !== revision || run.head_branch !== 'main' || run.event !== 'push'
    || run.path !== '.github/workflows/ci.yml' || run.conclusion !== 'success'
    || !expected.every(name => jobs.some(job => job.name === name && job.conclusion === 'success'))) {
    throw new Error('All main CI jobs must pass for this exact release commit');
  }
}

export function compareVersion(left, right) {
  checkReleaseTag(`v${left}`, left);
  checkReleaseTag(`v${right}`, right);
  const a = left.split('.').map(BigInt);
  const b = right.split('.').map(BigInt);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}
