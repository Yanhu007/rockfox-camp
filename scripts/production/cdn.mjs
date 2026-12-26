import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isProductionVersion, sha256 } from '../../packages/bootstrap/payload.mjs';
import { cdnBucket, cdnOrigin, compareVersion, latestKey, releaseRun, updateFile, version, versionKey } from './identity.mjs';
import { loadR2Credentials } from './infisical.mjs';
import { attachments, cdnFiles, describe, platforms, pointer, readPointer, updates } from './package.mjs';
import { historicalKey, retainVersions } from './retention.mjs';

const keys = new Set([...cdnFiles.map(file => versionKey(version, basename(file))), latestKey]);

export function r2({ endpoint, env }, execute = execFileSync) {
  function request(action, key, ...args) {
    if (!keys.has(key) && (action === 'put-object' || !historicalKey(key, version))) {
      throw new Error('Unexpected Camp production object key');
    }
    try {
      const output = execute('aws', ['s3api', action, '--bucket', cdnBucket, '--key', key,
        '--endpoint-url', endpoint, '--no-cli-pager', '--output', 'json', ...args],
      { env, timeout: 300_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (action === 'delete-object') return;
      const { ETag } = JSON.parse(output);
      if (!ETag) throw new Error('Missing R2 ETag');
      return ETag;
    } catch (error) {
      if (action === 'get-object' && error.stderr?.includes('(NoSuchKey)')) return null;
      if (action === 'put-object' && error.stderr?.includes('(PreconditionFailed)')) return null;
      throw new Error(`R2 ${action} failed for ${key}; check permissions, endpoint and network`);
    }
  }
  return {
    async read(key) {
      const directory = await mkdtemp(join(tmpdir(), 'camp-r2-'));
      const file = join(directory, 'object');
      try {
        const etag = request('get-object', key, file);
        return etag === null ? null : { etag, bytes: await readFile(file) };
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
    async put(key, file, condition) {
      const type = key.endsWith('.json') ? 'application/json' : 'application/octet-stream';
      const cache = key === latestKey ? 'no-cache, max-age=0, must-revalidate' : 'public, max-age=31536000, immutable';
      const precondition = condition ? ['--if-match', condition] : ['--if-none-match', '*'];
      if (request('put-object', key, '--body', file, '--content-type', type, '--cache-control', cache, ...precondition)) return;
      if (key === latestKey) throw new Error('Production pointer changed concurrently');
      const existing = await this.read(key);
      if (!existing || createHash('sha256').update(existing.bytes).digest('hex') !== await sha256(file)) {
        throw new Error(`Immutable R2 object conflict: ${key}`);
      }
    },
    async remove(key, etag, previous) {
      if (!isProductionVersion(previous) || compareVersion(previous, version) >= 0
        || !historicalKey(key, previous) || !/^"[A-Za-z0-9._-]+"$/.test(etag)) {
        throw new Error('Unexpected historical Camp object or ETag');
      }
      if (request('head-object', key, '--if-match', etag) !== etag) {
        throw new Error(`Historical R2 object changed: ${key}`);
      }
      request('delete-object', key, '--if-match', etag);
    },
  };
}

export async function verifyDownload(url, expected, request = fetch) {
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(180_000),
    headers: { 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' } });
  if (response.status !== 200 || !response.body) throw new Error(`CDN read failed: HTTP ${response.status}`);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > expected.size) throw new Error(`Oversized CDN file: ${expected.name}`);
    hash.update(chunk);
  }
  if (size !== expected.size || hash.digest('hex') !== expected.sha256) {
    throw new Error(`CDN digest mismatch: ${expected.name}`);
  }
}

export async function publishCDN({ store, files, next, previous, github, verify = verifyDownload }) {
  if (previous?.paused || next.paused) throw new Error('Paused production pointer; refusing publication');
  const resumed = previous?.sha256 === next.sha256;
  if (!resumed && previous && (compareVersion(next.version, previous.version) <= 0 || next.generation <= previous.generation)) {
    throw new Error('Refusing to replace a newer or conflicting CDN pointer');
  }
  for (const file of files) {
    const path = versionKey(next.version, file.name);
    if (!resumed) await store.put(path, file.path, null);
    await verify(`${cdnOrigin}/${path}`, file);
  }
  if (!resumed) await store.put(latestKey, next.path, previous?.etag);
  await verify(`${cdnOrigin}/${latestKey}`, next);
  console.log(`Verified ${files.length} objects and ${cdnOrigin}/${latestKey}`);
  return retainVersions({ store, github, next, previous });
}

export async function publish(core, github) {
  const { revision, runId } = releaseRun();
  const meta = await readPointer(await readFile(pointer));
  const updater = join(updates, 'updater.json');
  if (meta.paused || meta.version !== version || meta.revision !== revision || meta.generation !== Number(runId)
    || meta.releaseSha256 !== await sha256(join(attachments, 'release.json'))
    || meta.updaterSha256 !== await sha256(updater)) throw new Error('Unexpected production pointer');
  const manifest = JSON.parse(await readFile(updater, 'utf8'));
  if (manifest.version !== version || Object.keys(manifest.platforms).length !== Object.keys(platforms).length
    || Object.entries(platforms).some(([target, key]) =>
      manifest.platforms[key]?.url !== `${cdnOrigin}/${versionKey(version, updateFile(target))}`)) {
    throw new Error('Signed updater URLs do not match the Camp production release');
  }
  const files = [];
  for (const path of cdnFiles) files.push({ path, ...await describe(path) });
  const store = r2(await loadR2Credentials(core));
  const current = await store.read(latestKey);
  const previous = current && { ...await readPointer(current.bytes), etag: current.etag,
    sha256: createHash('sha256').update(current.bytes).digest('hex') };
  const next = { ...meta, path: pointer, ...await describe(pointer) };
  const { kept, removed } = await publishCDN({ store, files, previous, next, github });
  for (const key of removed) console.log(`Confirmed absent from R2: ${key}`);
  console.log(`CDN retention: kept ${kept.join(', ')}; confirmed removal of ${removed.length} historical objects.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--dry-run') throw new Error('Local use: node scripts/production/cdn.mjs --dry-run');
  console.log(JSON.stringify({ bucket: cdnBucket, urls: [...keys].map(key => `${cdnOrigin}/${key}`) }, null, 2));
}
