import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { compatibleVersion, findAgy, verifyAgy } from './clientRegistry.mjs';
import { limitedJson } from './providers.mjs';
import { ProxyError } from './state.mjs';

const manifest = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json';
const source = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/';
const maxBytes = 256 * 1024 * 1024;

async function download(url, signal) {
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok || !response.body) throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
  return response;
}

export async function resolveAgyRelease(entry, fetchRelease = download) {
  const response = await fetchRelease(manifest, AbortSignal.timeout(15000));
  const release = await limitedJson(response, 16 * 1024);
  const { version, url, sha512 } = release || {};
  if (typeof version !== 'string' || !compatibleVersion(version, entry.minimum)
    || typeof url !== 'string' || !url.startsWith(`${source}${version}-`)
    || !/^\d+\/darwin-arm\/cli_mac_arm64\.tar\.gz$/.test(url.slice(`${source}${version}-`.length))
    || typeof sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(sha512)) {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  }
  const plan = { client: entry.id, platform: 'darwin-arm64', version, url, sha512, target: '~/.local/bin/agy' };
  return { ...plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

async function saveStream(stream, path, limit, signal, hash) {
  await pipeline(stream, async function* (chunks) {
    let bytes = 0;
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > limit) throw new ProxyError('CLIENT_PACKAGE_TOO_LARGE', 502);
      hash?.update(chunk);
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
}

export async function installAgy({ plan, home, env, signal, phase }, fetchRelease = download, verify = verifyAgy) {
  const bin = join(home, '.local', 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(bin, '.rockfox-'));
  const archive = join(temp, 'client.tar.gz');
  const binary = join(temp, 'agy');
  try {
    await phase('downloading');
    const response = await fetchRelease(plan.url, signal);
    const hash = createHash('sha512');
    await saveStream(response.body, archive, maxBytes, signal, hash);
    await phase('verifying');
    if (hash.digest('hex') !== plan.sha512) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
    // Stream only the expected member to a fixed file, never extract archive paths.
    const tar = spawn('/usr/bin/tar', ['-xOzf', archive, 'antigravity'], {
      signal, env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const [[code]] = await Promise.all([once(tar, 'close'), saveStream(tar.stdout, binary, 2 * maxBytes, signal)]);
      if (code !== 0) throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
    } finally {
      if (tar.exitCode === null && !tar.signalCode) tar.kill();
    }
    await chmod(binary, 0o700);
    try { await verify(binary); }
    catch { throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502); }
    signal.throwIfAborted();
    await phase('installing');
    if (await findAgy(home, env)) throw new ProxyError('CLIENT_ALREADY_INSTALLED', 409);
    signal.throwIfAborted();
    // Atomic publication without overwriting a concurrent user installation.
    await link(binary, join(bin, 'agy'));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
