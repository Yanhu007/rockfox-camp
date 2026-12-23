import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CLI_PACKAGE } from '../packages/bootstrap/payload.mjs';
import { cliIntegrity, releaseManifest } from './release.mjs';

async function npmState(file, version, observed, candidateTag) {
  if (observed === null) return 'absent';
  const tags = observed?.['dist-tags'];
  if (observed?.name !== CLI_PACKAGE || observed.version !== version
    || !tags || typeof tags !== 'object' || Array.isArray(tags)
    || Object.values(tags).some(value => typeof value !== 'string' || !value)) {
    throw new Error('Missing or inconsistent npm observation');
  }
  if (observed.dist?.integrity !== await cliIntegrity(file)) {
    throw new Error('npm integrity conflict; do not republish this version');
  }
  if (tags.latest === version) return 'latest';
  return candidateTag && tags[candidateTag] === version ? 'staged' : 'unlinked';
}

function githubState(observed, manifest, remaining) {
  if (observed === null) return 'absent';
  if (observed?.tag_name !== manifest.tag || observed.tagCommit !== manifest.revision
    || typeof observed.draft !== 'boolean' || typeof observed.prerelease !== 'boolean'
    || !Array.isArray(observed.assets)) {
    throw new Error('Missing or inconsistent GitHub observation');
  }
  for (const asset of observed.assets) {
    const expected = remaining.get(asset?.name);
    if (!expected || asset.state !== 'uploaded' || asset.size !== expected.size
      || asset.digest !== `sha256:${expected.sha256}`) {
      throw new Error('GitHub asset conflict; do not replace assets or move the tag');
    }
    remaining.delete(asset.name);
  }
  return observed.draft ? 'draft' : observed.prerelease ? 'prerelease' : 'published';
}

export async function reconcileRelease(directory, tag, revision, snapshot) {
  const manifest = await releaseManifest(directory, tag, revision);
  const appOnly = snapshot?.format === 2 && snapshot.channel === 'app';
  if ((!appOnly && snapshot?.format !== 1) || snapshot.tag !== tag || snapshot.revision !== revision
    || (appOnly && ('npm' in snapshot || 'candidateTag' in snapshot))
    || (snapshot.candidateTag !== undefined && (typeof snapshot.candidateTag !== 'string'
      || !/^[a-z][a-z0-9-]*$/.test(snapshot.candidateTag) || snapshot.candidateTag === 'latest'))) {
    throw new Error('Expected observations for this tag and revision');
  }
  const [cli, ...apps] = manifest.artifacts;
  const remaining = new Map(apps.map(app => [app.name, app]));
  const github = githubState(snapshot.github, manifest, remaining);
  const missing = [...remaining.values()].map(app => app.target);
  if (appOnly) {
    const status = github === 'absent' ? 'not-staged' : missing.length ? 'incomplete'
      : github === 'published' && snapshot.github.immutable === true ? 'app-published' : 'hold';
    return { tag, revision, github, missing, status };
  }
  const npm = await npmState(join(directory, cli.name), manifest.version, snapshot.npm, snapshot.candidateTag);
  if (npm === 'absent') missing.unshift('cli');
  const status = npm === 'absent' && github === 'absent' ? 'not-staged'
    : missing.length ? 'incomplete'
      : npm === 'staged' && github === 'draft' ? 'awaiting-approval'
        : npm === 'latest' && github === 'published' ? 'visible-on-both'
          : 'hold';
  return { tag, revision, npm, github, missing, status };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    dir: { type: 'string' }, tag: { type: 'string' }, revision: { type: 'string' }, snapshot: { type: 'string' },
  } });
  const revision = values.revision ?? process.env.GITHUB_SHA;
  if (!values.dir || !values.tag || !revision || !values.snapshot) {
    throw new Error('Use --dir DIR --tag TAG --revision SHA --snapshot FILE');
  }
  if (process.env.GITHUB_SHA && revision !== process.env.GITHUB_SHA) throw new Error('Unexpected workflow revision');
  const file = resolve(values.snapshot);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected a small regular channel snapshot');
  const text = await readFile(file, 'utf8');
  let snapshot;
  try { snapshot = JSON.parse(text); }
  catch { throw new Error('Invalid channel snapshot JSON'); }
  const report = await reconcileRelease(resolve(values.dir), values.tag, revision, snapshot);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!['app-published', 'visible-on-both'].includes(report.status)) process.exitCode = 2;
}
