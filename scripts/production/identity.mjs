import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkRevision } from '../../packages/bootstrap/payload.mjs';
import { artifactName, checkReleaseTag } from '../release.mjs';
import source from '../../package.json' with { type: 'json' };
import desktopConfig from '../../apps/desktop/tauri.conf.json' with { type: 'json' };

export const repository = 'Yanhu007/rockfox-camp';
export const owner = repository.split('/')[0];
export const version = source.version;
export const updatePublicKey = desktopConfig.plugins.updater.pubkey;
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
export const installer = (target, releaseVersion = version) => artifactName(releaseVersion, target);
export const updateFile = (target, releaseVersion = version) => installer(target, releaseVersion).replace(/\.dmg$/, '.app.tar.gz');
export const marker = (revision, runId, releaseTag = tag) => `<!-- camp:${releaseTag}:${revision}:${runId} -->`;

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
  if (source.private !== true || desktopConfig.version !== '../../package.json' || desktopConfig.identifier !== 'com.rockfox.camp'
    || !updatePublicKey || desktopConfig.plugins.updater.requireSignedVersion !== true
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

export function checkMainHead(main, revision) {
  checkRevision(revision);
  if (main?.name !== 'main' || main.protected !== true || main.commit?.sha !== revision) {
    throw new Error('Expected the current commit of protected main');
  }
}

export { compareVersion } from '../../packages/bootstrap/payload.mjs';
