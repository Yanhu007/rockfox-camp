import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, rm, rmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { compatibleVersion, findAgy, verifyAgy } from './clientRegistry.mjs';
import { limitedJson } from './providers.mjs';
import { ProxyError } from './state.mjs';

const manifests = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
const linuxPin = '30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0';
const source = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/';
const maxBytes = 256 * 1024 * 1024;
const execute = promisify(execFile);

// Release pins for Apple Silicon, sourced from Homebrew cask metadata. No runtime
// dependency on Homebrew. Only the vendor URL below is contacted for each app.
const desktopReleases = {
  codex: {
    version: '26.1215.41732',
    url: 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-darwin-arm64-26.1215.41732.zip',
    sha256: 'a2afcb283cd841ed70979664b9de7d114f62f70d920076f7cd447fbfcc12b6a8',
  },
  claude: {
    version: '19.39161.4',
    url: 'https://downloads.claude.ai/releases/darwin/universal/19.39161.4/Claude-bdcc341237f0c18e7a65968e2f60a781969860d6.zip',
    sha256: '8cc99938dbd1f247a3be4ba34b5f264b33d8656a12e4126a0ecfbd7fb454dee2',
  },
  'antigravity-app': {
    version: '2.42.0',
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-hub/2.42.0-6194469217894400/darwin-arm/Antigravity.dmg',
    sha256: 'b09381027574fc6a62a7fe1c4ea626007212fbe8084797116469e3c7701f1f58',
  },
  vscode: {
    version: '1.151.1',
    url: 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/5333c1dd678257d8b3d71cbd683e0923ad2d3d0d/VSCode-darwin-arm64.zip',
    sha256: 'c802ae7f615d363eb5c1b7e69618b8abf5d7423be6cf513966054431a018e643',
  },
};

export function resolveClientRelease(entry, platform = process.platform) {
  if (entry.installer === 'agy-darwin-arm64') return resolveAgyRelease(entry, download, platform);
  if (platform !== 'darwin') throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const release = desktopReleases[entry.id];
  if (!release) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const plan = { client: entry.id, platform: 'darwin-arm64', ...release, target: entry.app };
  return { ...plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

async function download(url, signal) {
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok || !response.body) throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
  return response;
}

export async function resolveAgyRelease(entry, fetchRelease = download, platform = 'darwin') {
  if (!['linux', 'darwin'].includes(platform)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const linux = platform === 'linux';
  const manifest = manifests + (linux ? 'linux_amd64.json' : 'darwin_arm64.json');
  const suffix = linux ? /^\d+\/linux-x64\/cli_linux_x64\.tar\.gz$/ : /^\d+\/darwin-arm\/cli_mac_arm64\.tar\.gz$/;
  const response = await fetchRelease(manifest, AbortSignal.timeout(15000));
  const release = await limitedJson(response, 16 * 1024);
  const { version, url, sha512 } = release || {};
  if (typeof version !== 'string' || !compatibleVersion(version, entry.minimum)
    || typeof url !== 'string' || !url.startsWith(`${source}${version}-`)
    || !suffix.test(url.slice(`${source}${version}-`.length))
    || typeof sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(sha512)) {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  }
  if (linux && (version !== '1.6.1' || sha512 !== linuxPin)) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
  const plan = { client: entry.id, platform: linux ? 'linux-x64' : 'darwin-arm64', version, url, sha512, target: '~/.local/bin/agy' };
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

async function verifyLinuxAgy(binary) {
  const file = await open(binary, 'r');
  try {
    const header = Buffer.alloc(20);
    await file.read(header);
    if (header.readUInt32BE() !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1 || header.readUInt16LE(18) !== 62) {
      throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
    }
  } finally {
    await file.close();
  }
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
    if (plan.platform === 'linux-x64') {
      if (plan.sha512 !== linuxPin) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
      await verifyLinuxAgy(binary);
    } else {
      try { await verify(binary); }
      catch { throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502); }
    }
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

async function unpackDesktop(archive, stage, entry, signal) {
  const run = (command, args) => execute(command, args, { signal, timeout: 120000 });
  if (entry.id !== 'antigravity-app') {
    await run('/usr/bin/ditto', ['-x', '-k', archive, stage]);
    return;
  }
  const mount = await mkdtemp(join(tmpdir(), 'rockfox-volume-'));
  try {
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, archive]);
    await run('/usr/bin/ditto', [join(mount, basename(entry.app)), join(stage, basename(entry.app))]);
  } finally {
    // Detach even on cancellation. Never recursively remove a mount point.
    try { await execute('/usr/bin/hdiutil', ['detach', mount], { timeout: 30000 }); }
    finally { await rmdir(mount); }
  }
}

// Only the isolated acceptance harness supplies a destination. HTTP requests
// never select a filesystem location.
export async function installClient(options, applicationDir = '/Applications') {
  const { entry, signal, phase } = options;
  if (entry.installer === 'agy-darwin-arm64') {
    if (options.plan.platform !== `${process.platform}-${process.arch}`) throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
    return installAgy(options);
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || entry.installer !== 'mac-app') {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  }
  const plan = resolveClientRelease(entry);
  if (plan.revision !== options.plan.revision) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
  const stage = await mkdtemp(join(applicationDir, '.rockfox-'));
  const bundle = join(stage, basename(entry.app));
  const archive = join(stage, plan.url.endsWith('.dmg') ? 'client.dmg' : 'client.zip');
  try {
    await phase('downloading');
    const hash = createHash('sha256');
    const response = await download(plan.url, signal);
    await saveStream(response.body, archive, 4 * maxBytes, signal, hash);
    await phase('verifying');
    if (hash.digest('hex') !== plan.sha256) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
    await unpackDesktop(archive, stage, entry, signal);
    if (!(await lstat(bundle)).isDirectory()) throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
    try {
      await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R',
        `=anchor apple generic and identifier "${entry.bundle}" and certificate leaf[subject.OU] = "${entry.team}"`,
        bundle], { signal, timeout: 120000 });
      await execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle], { signal, timeout: 60000 });
      const { stdout } = await execute('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString',
        'raw', '-o', '-', join(bundle, 'Contents/Info.plist')], { signal, timeout: 5000 });
      if (stdout.trim() !== plan.version) throw new Error('Unexpected bundle version');
    } catch {
      throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502);
    }
    await phase('installing');
    signal.throwIfAborted();
    // Target the containing directory, not a possibly pre-existing bundle.
    await execute('/bin/mv', ['-n', bundle, applicationDir], { timeout: 30000 });
    try { await lstat(bundle); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    throw new ProxyError('CLIENT_ALREADY_INSTALLED', 409);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
