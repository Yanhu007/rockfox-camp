import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { checkRevision, compareVersion, isProductionVersion } from '../../packages/bootstrap/payload.mjs';
import { verifyAsset, verifyDraft } from './github.mjs';
import { latestKey, owner, repository, versionKey } from './identity.mjs';
import { releaseFiles } from './package.mjs';

const repo = { owner, repo: repository.split('/')[1] };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const names = paths => paths.map(path => basename(path));

// Neither bucket listings nor filenames supplied by a manifest confer deletion authority.
export function historicalKey(key, before) {
  const version = key.split('/').at(-2);
  return isProductionVersion(version) && compareVersion(version, before) < 0
    && names(releaseFiles(version).cdnFiles).some(name => key === versionKey(version, name));
}

async function successfulRuns(github, next) {
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...repo, workflow_id: 'release.yml', status: 'success', event: 'push', per_page: 100,
  });
  const history = [];
  for (const run of runs) {
    const tag = run.head_branch;
    if (run.status !== 'completed' || run.conclusion !== 'success'
      || run.event !== 'push' || run.path !== '.github/workflows/release.yml'
      || run.head_repository?.full_name !== repository || run.actor?.login !== owner
      || !tag?.startsWith('v') || !isProductionVersion(tag.slice(1))) continue;
    checkRevision(run.head_sha);
    if (!Number.isSafeInteger(run.id) || run.id <= 0) throw new Error('Invalid production run ID');
    if (run.id === next.generation && tag === `v${next.version}` && run.head_sha === next.revision) continue;
    history.push({ version: tag.slice(1), revision: run.head_sha, generation: run.id });
  }
  history.sort((a, b) => b.generation - a.generation);
  let newer = next;
  for (const release of history) {
    if (release.generation >= newer.generation || compareVersion(release.version, newer.version) >= 0) {
      throw new Error('Ambiguous or newer production history; refusing cleanup');
    }
    newer = release;
  }
  return history;
}

async function checksums(github, { version, revision, generation }) {
  const tag = `v${version}`;
  const { data: jobs } = await github.rest.actions.listJobsForWorkflowRun({
    ...repo, run_id: generation, filter: 'latest', per_page: 100,
  });
  if (!jobs.jobs.some(job => job.name === 'cdn' && job.conclusion === 'success')) {
    throw new Error(`No successful CDN deployment for ${tag}`);
  }
  const { data: release } = await github.rest.repos.getReleaseByTag({ ...repo, tag });
  verifyDraft(release, { revision, runId: generation }, tag);
  const layout = releaseFiles(version);
  const assets = new Map(release.assets.map(asset => [asset.name, asset]));
  if (release.immutable !== true || release.draft !== false || release.target_commitish !== revision
    || release.assets.length !== layout.githubFiles.length || names(layout.githubFiles).some(name =>
      assets.get(name)?.state !== 'uploaded' || !/^sha256:[a-f0-9]{64}$/.test(assets.get(name).digest))) {
    throw new Error(`Unverified historical GitHub Release: ${tag}`);
  }
  const asset = assets.get('SHA256SUMS');
  if (asset.size < 1 || asset.size > 16_384) throw new Error(`Invalid checksum size for ${tag}`);
  const { data } = await github.rest.repos.getReleaseAsset({
    ...repo, asset_id: asset.id, headers: { accept: 'application/octet-stream' },
  });
  const bytes = Buffer.from(data);
  verifyAsset(asset, { name: 'SHA256SUMS', size: bytes.length, sha256: digest(bytes) });
  const files = names(layout.cdnFiles);
  const remaining = new Set([...files, 'dependencies.json']);
  const sums = new Map();
  for (const line of bytes.toString('utf8').trimEnd().split('\n')) {
    const match = /^([a-f0-9]{64})  ([a-zA-Z0-9._-]+)$/.exec(line);
    if (!match || !remaining.delete(match[2]) || (assets.has(match[2]) && assets.get(match[2]).digest !== `sha256:${match[1]}`)) {
      throw new Error(`Invalid checksum inventory for ${tag}`);
    }
    sums.set(match[2], match[1]);
  }
  if (remaining.size) throw new Error(`Incomplete checksum inventory for ${tag}`);
  return files.map(name => ({ name, sha256: sums.get(name) }));
}

async function inspect(store, github, release, retained) {
  const { version, revision } = release;
  // Remove release.json last. A retry can still identify a partially removed version.
  const manifest = await store.read(versionKey(version, 'release.json'));
  if (!retained && !manifest) return [];
  const files = await checksums(github, release);
  const plan = [];
  for (const file of files) {
    const key = versionKey(version, file.name);
    const object = file.name === 'release.json' ? manifest : await store.read(key);
    if (!object && !retained) continue;
    if (!object?.etag || digest(object.bytes) !== file.sha256) {
      throw new Error(`Missing or conflicting R2 object: ${key}`);
    }
    if ((file.name === 'release.json' && release.releaseSha256 && file.sha256 !== release.releaseSha256)
      || (file.name === 'updater.json' && release.updaterSha256 && file.sha256 !== release.updaterSha256)) {
      throw new Error(`Historical file does not match the previous signed pointer: ${key}`);
    }
    if (file.name === 'release.json') {
      const meta = JSON.parse(object.bytes.toString('utf8'));
      if (meta.version !== version || meta.tag !== `v${version}` || meta.revision !== revision) {
        throw new Error(`Unexpected historical manifest: ${key}`);
      }
    }
    plan.push({ key, etag: object.etag });
  }
  return plan.sort((a, b) => Number(a.key.endsWith('/release.json')) - Number(b.key.endsWith('/release.json')));
}

export async function retainVersions({ store, github, next, previous }) {
  if (!previous) return { kept: [next.version], removed: [] };
  if (next.paused || previous.paused) throw new Error('Paused production pointer; refusing cleanup');
  const [prior, ...older] = await successfulRuns(github, next);
  const resumed = previous.sha256 === next.sha256;
  if (!prior && resumed) return { kept: [next.version], removed: [] };
  if (!prior || (!resumed && (prior.version !== previous.version || prior.generation !== previous.generation
    || prior.revision !== previous.revision))) {
    throw new Error('Previous CDN pointer does not match successful release history; refusing cleanup');
  }
  const kept = [next.version, prior.version];
  if (!older.length) return { kept, removed: [] };
  const active = await store.read(latestKey);
  if (!active?.etag || digest(active.bytes) !== next.sha256) throw new Error('CDN pointer changed before cleanup');
  await inspect(store, github, resumed ? prior : previous, true);
  const plan = [];
  for (const release of older) plan.push(...await inspect(store, github, release, false));
  async function assertActive() {
    const current = await store.read(latestKey);
    if (current?.etag !== active.etag || digest(current.bytes) !== next.sha256) {
      throw new Error('CDN pointer changed during cleanup');
    }
  }
  for (const { key, etag } of plan) {
    if (!historicalKey(key, prior.version)) throw new Error('Refusing to remove a protected CDN object');
    await assertActive();
    await store.remove(key, etag, prior.version);
    if (await store.read(key)) throw new Error(`R2 removal not confirmed: ${key}`);
  }
  await assertActive();
  return { kept, removed: plan.map(item => item.key) };
}
