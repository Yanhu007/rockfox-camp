import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { reconcileRelease } from '../reconcile-release.mjs';
import { checkMainCI, checkVersions, compareVersion, installer, marker, owner, releaseRun,
  repository, required, tag, version, windows } from './identity.mjs';
import { checkReleaseIdentities } from './infisical.mjs';
import { checkPackage, describe, githubFiles, installers, integrity, primary } from './package.mjs';
import { checkNpm, npmObservation, registryPackage } from './registry.mjs';

async function api(path, { method = 'GET', body, file, download, allowMissing = false } = {}) {
  const host = file ? 'uploads.github.com' : 'api.github.com';
  const headers = { Accept: download ? 'application/octet-stream' : 'application/vnd.github+json',
    Authorization: `Bearer ${required('CAMP_API_TOKEN')}`, 'X-GitHub-Api-Version': '2022-11-28' };
  if (body) headers['Content-Type'] = 'application/json';
  if (file) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Length'] = String((await describe(file)).size);
  }
  let response = await fetch(`https://${host}/repos/${repository}/${path}`, {
    method, headers, body: file ? createReadStream(file) : JSON.stringify(body), duplex: 'half',
    signal: AbortSignal.timeout(file || download ? 300_000 : 30_000), redirect: 'manual',
  });
  if (allowMissing && response.status === 404) return null;
  if (download && response.status === 302) {
    const url = new URL(response.headers.get('location'));
    if (url.protocol !== 'https:' || url.hostname !== 'release-assets.githubusercontent.com') {
      throw new Error('Unexpected release asset origin');
    }
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) });
  }
  if (!response.ok) throw new Error(`GitHub ${method} ${path} failed: HTTP ${response.status}`);
  if (download) return pipeline(response.body, createWriteStream(download, { flags: 'wx' }));
  return response.json();
}

async function checkTag(revision) {
  const ref = await api(`git/ref/tags/${tag}`);
  if (ref.object.type !== 'tag') throw new Error('Expected an annotated tag');
  const annotated = await api(`git/tags/${ref.object.sha}`);
  if (annotated.tag !== tag || annotated.object.type !== 'commit' || annotated.object.sha !== revision) {
    throw new Error('Production tag no longer matches this commit');
  }
  const latest = await api('releases/latest', { allowMissing: true });
  if (latest && (!latest.tag_name?.startsWith('v') || compareVersion(latest.tag_name.slice(1), version) > 0)) {
    throw new Error('Cannot supersede an unknown or newer release');
  }
}

async function guard() {
  const { revision } = releaseRun();
  await checkVersions(tag);
  checkReleaseIdentities();
  if (!/^[\da-f]{64}$/i.test(required('CAMP_WINDOWS_CERT_SHA256')) || required('CAMP_CREDENTIALS_READY') !== 'true') {
    throw new Error('Provision production signing and publishing credentials before tagging');
  }
  await checkTag(revision);
  const runs = await api(`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${revision}&per_page=1`);
  const ci = runs.workflow_runs[0];
  if (!ci) throw new Error('Missing main CI');
  checkMainCI(ci, (await api(`actions/runs/${ci.id}/jobs?per_page=100`)).jobs, revision);
  const pkg = await registryPackage();
  if (!pkg && (process.env.CAMP_FIRST_VERSION !== version || process.env.CAMP_FIRST_READY !== 'true')) {
    throw new Error('Provision initial npm publication for this exact version');
  }
  if (npmObservation(pkg)) throw new Error('Version already present on npm; resume only failed jobs, not a new build');
}

export function verifyDraft(release, { revision, runId }) {
  if (!release || !Number.isSafeInteger(release.id) || release.tag_name !== tag || release.prerelease !== false
    || !release.body?.includes(marker(revision, runId)) || release.author?.login !== 'github-actions[bot]') {
    throw new Error('Unexpected release identity');
  }
}

async function lookup(run) {
  const matches = (await api('releases?per_page=100')).filter(item => item.tag_name === tag);
  if (matches.length > 1) throw new Error('Duplicate releases for this tag');
  if (matches.length) verifyDraft(matches[0], run);
  return matches[0];
}

export function verifyAsset(asset, file) {
  if (asset.state !== 'uploaded' || asset.name !== file.name || asset.size !== file.size
    || asset.digest !== `sha256:${file.sha256}`) throw new Error(`Release asset conflict: ${file.name}`);
}

async function signingHandoff() {
  const run = releaseRun();
  await checkTag(run.revision);
  const release = await lookup(run) ?? await api('releases', { method: 'POST', body: {
    tag_name: tag, target_commitish: run.revision, name: `Rockfox Camp ${tag}`, draft: true, prerelease: false,
    generate_release_notes: true, body: `${marker(run.revision, run.runId)}\n\nCLI: \`npm install -g rockfox-camp-cli@${version}\``,
  } });
  verifyDraft(release, run);
  console.log('Waiting for both signed installers from the local Windows release assistant.');
  const names = windows.map(installer);
  for (const deadline = Date.now() + 40 * 60_000; Date.now() < deadline;) {
    const current = await api(`releases/${release.id}`);
    verifyDraft(current, run);
    if (!current.draft || current.assets.some(asset => !names.includes(asset.name) || asset.uploader.login !== owner)) {
      throw new Error('Unexpected signing handoff');
    }
    if (names.every(name => current.assets.some(asset => asset.name === name && asset.state === 'uploaded'))) {
      await mkdir(join('dist', 'signed'), { recursive: true });
      for (const asset of current.assets) {
        const file = join('dist', 'signed', asset.name);
        await api(`releases/assets/${asset.id}`, { download: file });
        verifyAsset(asset, await describe(file));
      }
      return;
    }
    await delay(15_000);
  }
  throw new Error('Windows signing timed out; the draft has not been published');
}

async function verifyAttachments(release, upload = false) {
  const remaining = new Map(release.assets.map(asset => [asset.name, asset]));
  if (remaining.size !== release.assets.length) throw new Error('Repeated release assets');
  for (const file of githubFiles) {
    const info = await describe(file);
    let asset = remaining.get(info.name);
    if (!asset) {
      if (!upload || !release.draft || file.endsWith('.exe')) throw new Error(`Missing asset: ${info.name}`);
      asset = await api(`releases/${release.id}/assets?name=${encodeURIComponent(info.name)}`, { method: 'POST', file });
    }
    verifyAsset(asset, info);
    remaining.delete(info.name);
  }
  if (remaining.size) throw new Error('Unexpected release assets');
}

async function confirmPublished(run) {
  const current = await api('releases/latest');
  verifyDraft(current, run);
  if (current.draft || !current.immutable) throw new Error('Expected the immutable production release as Latest');
  await verifyAttachments(current);
  return current;
}

async function publish() {
  const run = releaseRun();
  await checkPackage(run.revision);
  await checkTag(run.revision);
  const release = await lookup(run);
  if (!release) throw new Error('Missing verified release draft');
  if (release.draft) {
    if (checkNpm(await registryPackage(), await integrity())) throw new Error('npm went live before GitHub');
    await verifyAttachments(release, true);
    const draft = await api(`releases/${release.id}`);
    verifyDraft(draft, run);
    if (!draft.draft) throw new Error('Draft state changed');
    await verifyAttachments(draft);
    await checkTag(run.revision);
    await api(`releases/${draft.id}`, { method: 'PATCH', body: { draft: false, prerelease: false, make_latest: 'true' } });
  }
  await confirmPublished(run);
}

export async function confirmChannels() {
  const run = releaseRun();
  await checkPackage(run.revision);
  await checkTag(run.revision);
  const release = await confirmPublished(run);
  const names = installers.map(file => basename(file));
  const report = await reconcileRelease(primary, tag, run.revision, {
    format: 1, tag, revision: run.revision, npm: npmObservation(await registryPackage()),
    github: { tag_name: tag, tagCommit: run.revision, draft: release.draft, prerelease: release.prerelease,
      assets: release.assets.filter(asset => names.includes(asset.name)) },
  });
  if (report.status !== 'visible-on-both') throw new Error(`CDN blocked: ${report.status}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const operations = { guard, signingHandoff, publish, confirmChannels };
  const action = process.argv[2];
  if (!Object.hasOwn(operations, action)) throw new Error('Unknown release operation');
  await operations[action]();
}
