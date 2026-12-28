import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, symlink } from 'node:fs/promises';
import { basename, dirname, join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import {
  compareVersions, compatibleVersion, findAgy, findClaudeCode, findCodexCli, verifyAgy, verifyClaudeCode,
} from './clientRegistry.mjs';
import { limitedJson } from './providers.mjs';
import { ProxyError } from './state.mjs';
import { runPowerShell } from './windows.mjs';

const manifests = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
const linuxPin = '30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0';
const source = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/';
const claudeCodeSource = 'https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/';
const codexCliLatestApi = 'https://api.github.com/repos/openai/codex/releases/latest';
const codexDesktopAppcast = 'https://persistent.oaistatic.com/codex-app-prod/appcast.xml';
const claudeDesktopMacReleases = 'https://downloads.claude.ai/releases/darwin/universal/RELEASES.json';
const vscodeUpdateBase = 'https://update.code.visualstudio.com/api/update/';
const antigravityUpdateBase = 'https://antigravity-auto-updater-974169037036.us-central1.run.app/api/update/';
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

function claudeSetup(arch, sha256) {
  const version = '20.3155.1';
  return {
    version, sha256, publisher: 'Anthropic, PBC',
    // The official /setup/ download is ClaudeSetup-*.exe. Claude-*.exe is a separate legacy package.
    url: `https://downloads.claude.ai/releases/win32/${arch}/${version}/ClaudeSetup-36341367c8cb1f07dc05a61b28902830e86018f4.exe`,
    target: 'Claude Desktop (Windows)', interactive: true, args: [],
  };
}

const windowsDesktopReleases = {
  claude: {
    x64: claudeSetup('x64', 'b8a831907061eb56228534e3b734491e277845ee7249179a14503bbb67aba20e'),
    arm64: claudeSetup('arm64', '22022abb53eb2dd0a377d487a91ba75418e8ce33ec1a242e5b155c1ef0136cd1'),
  },
  vscode: {
    x64: {
      version: '1.151.1',
      url: 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/5333c1dd678257d8b3d71cbd683e0923ad2d3d0d/VSCodeUserSetup-x64-1.151.1.exe',
      sha256: 'd83d74ea0a886445c3860b73c7d4ca2ee8c346e89540f0419b4e122f9bb8f4da',
      publisher: 'Microsoft Corporation',
      target: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe',
      args: ['/VERYSILENT', '/NORESTART', '/MERGETASKS=!runcode'],
    },
    arm64: {
      version: '1.151.1',
      url: 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/5333c1dd678257d8b3d71cbd683e0923ad2d3d0d/VSCodeUserSetup-arm64-1.151.1.exe',
      sha256: '0d6bedca96cdcb0a156e9aa89cc054a60fa2c3494e57090c32b2480f7dd1c5f5',
      publisher: 'Microsoft Corporation',
      target: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe',
      args: ['/VERYSILENT', '/NORESTART', '/MERGETASKS=!runcode'],
    },
  },
  'antigravity-app': {
    x64: {
      version: '2.42.0',
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-hub/2.42.0-6194469217894400/windows-x64/Antigravity-x64.exe',
      sha256: '6f166f858139d01d7bcc1bd42a495e0279dcca3837d1bee5853347f22798e587',
      publisher: 'Google LLC',
      target: '%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe',
      args: ['/S'],
    },
    arm64: {
      version: '2.42.0',
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-hub/2.42.0-6194469217894400/windows-arm/Antigravity-arm64.exe',
      sha256: 'b8cb476611db813ead2a020ea6fedc20315ae1965c23992fff70f427e1f357cb',
      publisher: 'Google LLC',
      target: '%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe',
      args: ['/S'],
    },
  },
};

const codexCliVersion = '0.179.0';
const codexCliReleases = {
  'darwin-arm64': {
    triple: 'aarch64-apple-darwin',
    sha256: 'f5ddaf7d46079c0129c96a7f338aaa45720dc01ff0c27354c211e7beeecc9333',
  },
  'darwin-x64': {
    triple: 'x86_64-apple-darwin',
    sha256: '5010d99ff76640592280ef1a9af4b784ea7dd035baddca03894bc32892c03f61',
  },
  'win32-x64': {
    triple: 'x86_64-pc-windows-msvc',
    sha256: '8de841b1c6a3615a95f573ea20825d8b1f7f3c545a8dc6ebc5c1e0fcb0c1cf16',
  },
  'win32-arm64': {
    triple: 'aarch64-pc-windows-msvc',
    sha256: '0e5247554fdec87255c6c3d660e9f73ed5ed2d5728480d93fc808a7c3778ce6c',
  },
  'linux-x64': {
    triple: 'x86_64-unknown-linux-musl',
    sha256: '415bdd1152999b6d54c36986fb8f0b6fcf0ed6dfd1fdeab6f3137273cf1eb3cf',
  },
  'linux-arm64': {
    triple: 'aarch64-unknown-linux-musl',
    sha256: '2e03124a73bd05e332fca1d82beccdcdc05890ec3629fba919aa4044bec7d179',
  },
};

function withRevision(plan) {
  return { ...plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

function assertPlanRevision(plan) {
  if (!plan || typeof plan !== 'object') throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  const { revision, ...rest } = plan;
  if (typeof revision !== 'string' || revision !== createHash('sha256').update(JSON.stringify(rest)).digest('hex')) {
    throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
  }
}

export function resolveClientRelease(entry, platform = process.platform, arch = process.arch) {
  if (entry.installer === 'agy-darwin-arm64') return resolveAgyRelease(entry, download, platform, arch);
  if (entry.installer === 'claude-code') return resolveClaudeCodeRelease(entry, download, platform, arch);
  if (entry.installer === 'codex-cli') {
    const key = `${platform}-${arch}`;
    const release = codexCliReleases[key];
    if (!release) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
    return withRevision({
      client: entry.id, platform: key, version: codexCliVersion, sha256: release.sha256,
      url: `https://github.com/openai/codex/releases/download/rust-v${codexCliVersion}/codex-package-${release.triple}.tar.gz`,
      target: platform === 'win32' ? '%LOCALAPPDATA%\\codex\\bin\\codex.exe' : '~/.local/bin/codex',
    });
  }
  if (platform === 'win32') {
    const release = windowsDesktopReleases[entry.id]?.[arch];
    if (!release) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
    const { args: _args, publisher: _publisher, ...publicRelease } = release;
    return withRevision({ client: entry.id, platform: `win32-${arch}`, ...publicRelease });
  }
  if (platform !== 'darwin') throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const release = desktopReleases[entry.id];
  if (!release) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  return withRevision({ client: entry.id, platform: 'darwin-arm64', ...release, target: entry.app });
}

async function download(url, signal, headers) {
  const response = await fetch(url, { redirect: 'error', signal, ...(headers ? { headers } : {}) });
  if (!response.ok || !response.body) throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
  return response;
}

async function limitedText(response, limit) {
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function resolveClaudeCodeRelease(entry, fetchRelease = download, platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const supported = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64']);
  if (!supported.has(key)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const latestResp = await fetchRelease(`${claudeCodeSource}latest`, AbortSignal.timeout(15000));
  const version = (await limitedText(latestResp, 64)).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  const manifestResp = await fetchRelease(`${claudeCodeSource}${version}/manifest.json`, AbortSignal.timeout(15000));
  const manifest = await limitedJson(manifestResp, 64 * 1024);
  const asset = manifest?.platforms?.[key];
  const expectedBinary = platform === 'win32' ? 'claude.exe' : 'claude';
  if (manifest?.version !== version || asset?.binary !== expectedBinary
    || typeof asset?.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(asset.checksum)) {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  }
  return withRevision({
    client: entry.id,
    platform: key,
    version,
    sha256: asset.checksum,
    url: `${claudeCodeSource}${version}/${key}/${expectedBinary}`,
    target: platform === 'win32' ? '%LOCALAPPDATA%\\claude-code\\bin\\claude.exe' : '~/.local/bin/claude',
  });
}

export async function resolveCodexCliLatestRelease(entry, fetchRelease = download, platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const release = codexCliReleases[key];
  if (!release) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const response = await fetchRelease(codexCliLatestApi, AbortSignal.timeout(15000), {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'rockfox-camp',
  });
  const data = await limitedJson(response, 512 * 1024);
  const match = typeof data?.tag_name === 'string' && /^rust-v(\d+\.\d+\.\d+)$/.exec(data.tag_name);
  if (!match) throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  const version = match[1];
  const assetName = `codex-package-${release.triple}.tar.gz`;
  const asset = Array.isArray(data.assets) && data.assets.find(item => item?.name === assetName);
  const url = asset?.browser_download_url;
  const digest = typeof asset?.digest === 'string' && /^sha256:([a-f0-9]{64})$/.exec(asset.digest)?.[1];
  const expectedUrl = `https://github.com/openai/codex/releases/download/rust-v${version}/${assetName}`;
  if (url !== expectedUrl || !digest) throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  return withRevision({
    client: entry.id,
    platform: key,
    version,
    sha256: digest,
    url,
    target: platform === 'win32' ? '%LOCALAPPDATA%\\codex\\bin\\codex.exe' : '~/.local/bin/codex',
  });
}

export async function resolveVSCodeLatestRelease(entry, fetchRelease = download, platform = process.platform, arch = process.arch) {
  const map = {
    'darwin-arm64': { channel: 'darwin-arm64', target: entry.app },
    'darwin-x64': { channel: 'darwin', target: entry.app },
    'win32-x64': { channel: 'win32-x64-user', target: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe' },
    'win32-arm64': { channel: 'win32-arm64-user', target: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe' },
  };
  const key = `${platform}-${arch}`;
  const spec = map[key];
  if (!spec) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const response = await fetchRelease(`${vscodeUpdateBase}${spec.channel}/stable/latest`, AbortSignal.timeout(15000));
  const data = await limitedJson(response, 64 * 1024);
  const version = data?.productVersion || data?.name;
  const url = data?.url;
  const sha256 = data?.sha256hash;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)
    || typeof url !== 'string' || !url.startsWith('https://vscode.download.prss.microsoft.com/')
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  }
  return withRevision({
    client: entry.id,
    platform: key,
    version,
    url,
    sha256,
    target: spec.target,
  });
}

export async function resolveCodexDesktopLatestRelease(entry, fetchRelease = download, platform = process.platform, arch = process.arch) {
  if (platform !== 'darwin' || arch !== 'arm64') throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const response = await fetchRelease(codexDesktopAppcast, AbortSignal.timeout(15000));
  const xml = await limitedText(response, 512 * 1024);
  const item = /<item>[\s\S]*?<\/item>/.exec(xml)?.[0] || '';
  const version = /<sparkle:shortVersionString>([^<]+)<\/sparkle:shortVersionString>/.exec(item)?.[1]?.trim();
  const url = /<enclosure\b[^>]*\burl="([^"]+)"/.exec(item)?.[1]?.trim();
  if (!version || !/^\d+(?:\.\d+)+$/.test(version)
    || !url || !url.startsWith('https://persistent.oaistatic.com/codex-app-prod/ChatGPT-darwin-arm64-')
    || !url.endsWith('.zip')) {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
  }
  return withRevision({
    client: entry.id,
    platform: 'darwin-arm64',
    version,
    url,
    target: entry.app,
  });
}

export async function resolveClaudeDesktopLatestRelease(
  entry,
  fetchRelease = download,
  platform = process.platform,
  arch = process.arch,
  { detectManualUpgrade = true } = {},
) {
  if (platform === 'darwin' && arch === 'arm64') {
    const response = await fetchRelease(claudeDesktopMacReleases, AbortSignal.timeout(15000));
    const data = await limitedJson(response, 128 * 1024);
    const version = data?.currentRelease;
    const match = Array.isArray(data?.releases) && data.releases.find(item => item?.version === version);
    const url = match?.updateTo?.url;
    if (typeof version !== 'string' || !/^\d+(?:\.\d+)+$/.test(version)
      || typeof url !== 'string'
      || !url.startsWith(`https://downloads.claude.ai/releases/darwin/universal/${version}/Claude-`)
      || !url.endsWith('.zip')) {
      throw new ProxyError('CLIENT_RELEASE_INVALID', 502);
    }
    return withRevision({
      client: entry.id,
      platform: 'darwin-arm64',
      version,
      url,
      target: entry.app,
    });
  }
  if (platform === 'win32' && ['x64', 'arm64'].includes(arch)) {
    const pinned = resolveClientRelease(entry, platform, arch);
    if (!detectManualUpgrade) return pinned;
    try {
      const response = await fetchRelease(`https://downloads.claude.ai/releases/win32/${arch}/RELEASES`, AbortSignal.timeout(15000));
      const text = await limitedText(response, 64 * 1024);
      const versions = [...text.matchAll(/AnthropicClaude-(\d+\.\d+\.\d+)-full\.nupkg/g)].map(m => m[1]);
      const latest = versions.sort((a, b) => compareVersions(b, a) ?? 0)[0];
      if (latest && (compareVersions(latest, pinned.version) ?? 0) > 0) {
        return { ...pinned, version: latest, manualUpgrade: true };
      }
    } catch {}
    return pinned;
  }
  throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
}

export async function resolveAntigravityAppLatestRelease(entry, fetchRelease = download, platform = process.platform, arch = process.arch) {
  const pinned = resolveClientRelease(entry, platform, arch);
  const channel = platform === 'darwin' && arch === 'arm64' ? 'darwin-arm64'
    : platform === 'win32' && arch === 'x64' ? 'win32-x64-user'
      : platform === 'win32' && arch === 'arm64' ? 'win32-arm64-user' : null;
  if (!channel) return pinned;
  try {
    const response = await fetchRelease(`${antigravityUpdateBase}${channel}/stable/latest`, AbortSignal.timeout(15000));
    const data = await limitedJson(response, 64 * 1024);
    const version = data?.productVersion || data?.name;
    const url = data?.url;
    const sha256 = data?.sha256hash;
    if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)
      && (compareVersions(version, pinned.version) ?? -1) > 0
      && typeof url === 'string' && url.startsWith('https://storage.googleapis.com/antigravity-public/antigravity-hub/')
      && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)) {
      return withRevision({
        client: entry.id,
        platform: `${platform}-${arch}`,
        version,
        url,
        sha256,
        target: pinned.target,
      });
    }
  } catch {}
  return pinned;
}

export async function resolveLatestClientRelease(
  entry,
  platform = process.platform,
  arch = process.arch,
  { fetchRelease = download, allowFallback = false } = {},
) {
  if (entry.installer === 'agy-darwin-arm64') return resolveAgyRelease(entry, fetchRelease, platform, arch);
  if (entry.installer === 'claude-code') return resolveClaudeCodeRelease(entry, fetchRelease, platform, arch);
  try {
    if (entry.installer === 'codex-cli') return await resolveCodexCliLatestRelease(entry, fetchRelease, platform, arch);
    if (entry.id === 'vscode') return await resolveVSCodeLatestRelease(entry, fetchRelease, platform, arch);
    if (entry.id === 'codex') return await resolveCodexDesktopLatestRelease(entry, fetchRelease, platform, arch);
    if (entry.id === 'claude') {
      return await resolveClaudeDesktopLatestRelease(entry, fetchRelease, platform, arch, {
        detectManualUpgrade: !allowFallback,
      });
    }
    if (entry.id === 'antigravity-app') return await resolveAntigravityAppLatestRelease(entry, fetchRelease, platform, arch);
  } catch (error) {
    if (!allowFallback || error?.code === 'CLIENT_MANUAL_INSTALL_REQUIRED') throw error;
    return resolveClientRelease(entry, platform, arch);
  }
  return resolveClientRelease(entry, platform, arch);
}

export async function resolveAgyRelease(entry, fetchRelease = download, platform = 'darwin', arch = process.arch) {
  if (!['linux', 'darwin', 'win32'].includes(platform)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const linux = platform === 'linux';
  const windows = platform === 'win32';
  if (windows && !['x64', 'arm64'].includes(arch)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
  const manifest = manifests + (windows
    ? (arch === 'arm64' ? 'windows_arm64.json' : 'windows_amd64.json')
    : linux ? 'linux_amd64.json' : 'darwin_arm64.json');
  const suffix = windows
    ? (arch === 'arm64' ? /^\d+\/windows-arm\/cli_windows_arm64\.exe$/ : /^\d+\/windows-x64\/cli_windows_x64\.exe$/)
    : linux ? /^\d+\/linux-x64\/cli_linux_x64\.tar\.gz$/ : /^\d+\/darwin-arm\/cli_mac_arm64\.tar\.gz$/;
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
  const plan = {
    client: entry.id,
    platform: windows ? `win32-${arch}` : linux ? 'linux-x64' : 'darwin-arm64',
    version,
    url,
    sha512,
    target: windows ? '%LOCALAPPDATA%\\agy\\bin\\agy.exe' : '~/.local/bin/agy',
  };
  return { ...plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

function contentLength(response) {
  const raw = response.headers?.get?.('content-length');
  const parsed = raw ? Number(raw) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function saveStream(stream, path, limit, signal, hash, onProgress) {
  let lastReport = 0;
  let bytes = 0;
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > limit) throw new ProxyError('CLIENT_PACKAGE_TOO_LARGE', 502);
      hash?.update(chunk);
      if (onProgress) {
        const now = Date.now();
        if (now - lastReport >= 150) {
          lastReport = now;
          onProgress(bytes);
        }
      }
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  if (onProgress) onProgress(bytes);
}

async function verifyLinuxBinary(binary, arch) {
  const file = await open(binary, 'r');
  try {
    const header = Buffer.alloc(20);
    await file.read(header);
    if (header.readUInt32BE() !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1
      || header.readUInt16LE(18) !== (arch === 'arm64' ? 183 : 62)) {
      throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
    }
  } finally {
    await file.close();
  }
}

export async function installAgy({ plan, home, env, signal, phase, progress, upgrade = false }, fetchRelease = download, verify = verifyAgy) {
  if (plan.platform.startsWith('win32-')) {
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    const bin = win32.join(local, 'agy', 'bin');
    await mkdir(bin, { recursive: true });
    const temp = await mkdtemp(win32.join(bin, '.rockfox-'));
    const binary = win32.join(temp, 'agy.exe');
    try {
      await phase('downloading');
      const response = await fetchRelease(plan.url, signal);
      const totalBytes = contentLength(response);
      progress?.({ bytes: 0, totalBytes });
      const hash = createHash('sha512');
      await saveStream(response.body, binary, 4 * maxBytes, signal, hash, bytes => progress?.({ bytes, totalBytes }));
      await phase('verifying');
      if (hash.digest('hex') !== plan.sha512) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
      try { await verify(binary, 'win32'); }
      catch { throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502); }
      signal.throwIfAborted();
      await phase('installing');
      const existing = await findAgy(home, env, 'win32');
      if (!upgrade && existing) throw new ProxyError('CLIENT_ALREADY_INSTALLED', 409);
      signal.throwIfAborted();
      const target = upgrade && existing ? existing : win32.join(bin, 'agy.exe');
      if (upgrade) await rename(binary, target);
      else await link(binary, target);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
    return;
  }
  const bin = join(home, '.local', 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(bin, '.rockfox-'));
  const archive = join(temp, 'client.tar.gz');
  const binary = join(temp, 'agy');
  try {
    await phase('downloading');
    const response = await fetchRelease(plan.url, signal);
    const totalBytes = contentLength(response);
    progress?.({ bytes: 0, totalBytes });
    const hash = createHash('sha512');
    await saveStream(response.body, archive, maxBytes, signal, hash, bytes => progress?.({ bytes, totalBytes }));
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
      await verifyLinuxBinary(binary, 'x64');
    } else {
      try { await verify(binary); }
      catch { throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502); }
    }
    signal.throwIfAborted();
    await phase('installing');
    const existing = await findAgy(home, env);
    if (!upgrade && existing) throw new ProxyError('CLIENT_ALREADY_INSTALLED', 409);
    signal.throwIfAborted();
    const target = upgrade && existing?.startsWith(`${home}/`) ? existing : join(bin, 'agy');
    if (upgrade) await rename(binary, target);
    else await link(binary, target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function installClaudeCode(
  { plan, home, env, signal, phase, progress, upgrade = false },
  fetchRelease = download,
  verify = verifyClaudeCode,
) {
  assertPlanRevision(plan);
  if (plan.client !== 'claude-code' || plan.platform !== `${process.platform}-${process.arch}`
    || typeof plan.url !== 'string' || !plan.url.startsWith(`${claudeCodeSource}${plan.version}/${plan.platform}/`)
    || typeof plan.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(plan.sha256)) {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  }
  const windows = process.platform === 'win32';
  const bin = windows
    ? win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'claude-code', 'bin')
    : join(home, '.local', 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(bin, '.rockfox-claude-'));
  const binaryName = windows ? 'claude.exe' : 'claude';
  const binary = join(temp, binaryName);
  try {
    await phase('downloading');
    const response = await fetchRelease(plan.url, signal);
    const totalBytes = contentLength(response);
    progress?.({ bytes: 0, totalBytes });
    const hash = createHash('sha256');
    await saveStream(response.body, binary, 4 * maxBytes, signal, hash, bytes => progress?.({ bytes, totalBytes }));
    await phase('verifying');
    if (hash.digest('hex') !== plan.sha256) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
    if (!windows) await chmod(binary, 0o700);
    if (process.platform === 'linux') {
      await verifyLinuxBinary(binary, process.arch);
    } else {
      try { await verify(binary, process.platform); }
      catch { throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502); }
    }
    signal.throwIfAborted();
    await phase('installing');
    const existing = await findClaudeCode(home, env, process.platform);
    if (!upgrade && existing) throw new ProxyError('CLIENT_ALREADY_INSTALLED', 409);
    signal.throwIfAborted();
    const target = upgrade && existing && (windows
      ? /\.exe$/i.test(existing) && win32.dirname(existing).toLowerCase() === bin.toLowerCase()
      : existing.startsWith(`${home}/`))
      ? existing
      : join(bin, binaryName);
    if (upgrade) await rename(binary, target);
    else await link(binary, target);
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

async function verifyWindowsPublisher(file, publisher) {
  const result = JSON.parse(await runPowerShell(`
    $sig = Get-AuthenticodeSignature -LiteralPath $env:ROCKFOX_INSTALLER
    @{ valid = ($sig.Status -eq 'Valid'); publisher = if ($sig.SignerCertificate) {
         $sig.SignerCertificate.GetNameInfo('SimpleName', $false) } else { $null } } | ConvertTo-Json -Compress
  `, { vars: { ROCKFOX_INSTALLER: file }, timeout: 30000 }));
  if (!result.valid || result.publisher !== publisher) {
    throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502);
  }
}

function isAllowedDesktopUrl(id, platform, url) {
  if (typeof url !== 'string') return false;
  if (id === 'vscode') return url.startsWith('https://vscode.download.prss.microsoft.com/');
  if (id === 'antigravity-app') return url.startsWith('https://storage.googleapis.com/antigravity-public/antigravity-hub/');
  if (id === 'claude') {
    return platform === 'win32'
      ? url.startsWith('https://downloads.claude.ai/releases/win32/')
      : url.startsWith('https://downloads.claude.ai/releases/darwin/universal/');
  }
  if (id === 'codex') return platform === 'darwin' && url.startsWith('https://persistent.oaistatic.com/codex-app-prod/ChatGPT-darwin-arm64-');
  return false;
}

export async function withVerifiedWindowsInstaller({ entry, plan, signal, phase, progress }, useInstaller) {
  if (process.platform !== 'win32') throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  const release = windowsDesktopReleases[entry.id]?.[process.arch];
  if (!release) throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  assertPlanRevision(plan);
  if (plan.client !== entry.id || plan.platform !== `win32-${process.arch}`
    || !isAllowedDesktopUrl(entry.id, 'win32', plan.url)
    || typeof plan.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(plan.sha256)) {
    throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
  }
  const stage = await mkdtemp(join(tmpdir(), 'rockfox-win-install-'));
  const installer = join(stage, entry.id === 'claude' ? 'ClaudeSetup.exe' : 'installer.exe');
  try {
    await phase('downloading');
    const hash = createHash('sha256');
    const response = await download(plan.url, signal);
    const totalBytes = contentLength(response);
    progress?.({ bytes: 0, totalBytes });
    await saveStream(response.body, installer, 4 * maxBytes, signal, hash, bytes => progress?.({ bytes, totalBytes }));
    await phase('verifying');
    if (hash.digest('hex') !== plan.sha256) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
    await verifyWindowsPublisher(installer, release.publisher);
    signal.throwIfAborted();
    await useInstaller(installer, release.args);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function downloadGitHubRelease(url, signal) {
  const allowed = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
  let current = url;
  for (let i = 0; i < 4; i++) {
    const target = new URL(current);
    if (target.protocol !== 'https:' || target.username || target.password || !allowed.has(target.host)) {
      throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
    }
    const response = await fetch(current, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = response.headers.get('location');
      if (!next) throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
      current = new URL(next, current).toString();
      continue;
    }
    if (!response.ok || !response.body) throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
    return response;
  }
  throw new ProxyError('CLIENT_DOWNLOAD_FAILED', 502);
}

async function unpackCodexPackage(archive, root, triple, expectedVersion, signal) {
  const windows = process.platform === 'win32';
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const tar = windows ? join(systemRoot, 'System32', 'tar.exe') : '/usr/bin/tar';
  const suffix = windows ? '.exe' : '';
  const binaries = ['codex', 'codex-exec-server', 'codex-code-mode-host'].map(name => `bin/${name}${suffix}`);
  try {
    // Only the verified archive is unpacked. The daemon locates helpers relative to this manifest.
    await execute(tar, ['-xzf', archive, '-C', root, '--no-same-owner', '--no-same-permissions',
      'bin', 'codex-package.json', 'codex-path', 'codex-resources'], {
      env: windows ? { SystemRoot: systemRoot, PATH: join(systemRoot, 'System32') } : { PATH: '/usr/bin:/bin' },
      windowsHide: true, timeout: 120000, signal,
    });
    const manifest = JSON.parse(await readFile(join(root, 'codex-package.json'), 'utf8'));
    if (manifest.layoutVersion !== 1 || manifest.variant !== 'codex' || manifest.version !== expectedVersion
      || manifest.target !== triple || manifest.entrypoint !== binaries[0] || manifest.execServer !== binaries[1]
      || manifest.resourcesDir !== 'codex-resources' || manifest.pathDir !== 'codex-path') {
      throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
    }
    for (const file of [...binaries, `codex-path/rg${suffix}`, `codex-resources/voice/bin/codex-voice-host${suffix}`,
      ...(windows ? ['codex-resources/codex-command-runner.exe', 'codex-resources/codex-windows-sandbox-setup.exe'] : [])]) {
      const info = await lstat(join(root, file));
      if (!info.isFile() || !info.size || (!windows && !(info.mode & 0o100))) {
        throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('CLIENT_ARCHIVE_INVALID', 502);
  }
  for (const file of binaries) {
    signal.throwIfAborted();
    const path = join(root, file);
    if (windows) await verifyWindowsPublisher(path, 'OpenAI OpCo, LLC');
    else if (process.platform === 'linux') await verifyLinuxBinary(path, process.arch);
    else {
      try {
        await execute('/usr/bin/codesign', ['--verify', '--strict', '-R',
          '=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"', path], { signal, timeout: 30000 });
      } catch {
        signal.throwIfAborted();
        throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502);
      }
    }
  }
}

async function installCodexCli({ entry, plan, home, env, signal, phase, progress, upgrade = false }) {
  const key = `${process.platform}-${process.arch}`;
  const release = codexCliReleases[key];
  if (!release) throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  assertPlanRevision(plan);
  const expectedUrl = `https://github.com/openai/codex/releases/download/rust-v${plan.version}/codex-package-${release.triple}.tar.gz`;
  if (plan.client !== entry.id || plan.platform !== key || plan.url !== expectedUrl
    || typeof plan.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(plan.sha256)) {
    throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
  }
  const windows = process.platform === 'win32';
  const parent = windows ? env.LOCALAPPDATA || join(home, 'AppData', 'Local') : join(home, '.local', 'lib');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, `rockfox-codex-${plan.version}-`));
  const archive = join(root, 'codex.tar.gz');
  let published = false;
  try {
    await phase('downloading');
    const response = await downloadGitHubRelease(plan.url, signal);
    const totalBytes = contentLength(response);
    progress?.({ bytes: 0, totalBytes });
    const hash = createHash('sha256');
    await saveStream(response.body, archive, maxBytes, signal, hash, bytes => progress?.({ bytes, totalBytes }));
    await phase('verifying');
    if (hash.digest('hex') !== plan.sha256) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
    await unpackCodexPackage(archive, root, release.triple, plan.version, signal);
    await rm(archive);
    signal.throwIfAborted();
    await phase('installing');
    const existing = await findCodexCli(home, env, process.platform);
    if (!upgrade && existing) throw new ProxyError('CLIENT_ALREADY_INSTALLED', 409);
    signal.throwIfAborted();
    if (windows) {
      const targetDir = join(parent, 'codex');
      if (upgrade) {
        const backupDir = join(parent, `.rockfox-codex-old-${Date.now()}`);
        let movedOld = false;
        try {
          await rename(targetDir, backupDir);
          movedOld = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        try {
          await rename(root, targetDir);
          published = true;
        } catch (error) {
          if (movedOld) await rename(backupDir, targetDir).catch(() => {});
          throw error;
        }
        if (movedOld) await rm(backupDir, { recursive: true, force: true }).catch(() => {});
      } else {
        await rename(root, targetDir);
        published = true;
      }
    } else {
      const bin = join(home, '.local', 'bin');
      await mkdir(bin, { recursive: true, mode: 0o700 });
      const linkPath = join(bin, 'codex');
      let oldPackageDir = null;
      if (upgrade) {
        try {
          const resolved = await realpath(linkPath);
          const candidate = dirname(dirname(resolved));
          if (candidate.startsWith(join(parent, 'rockfox-codex-'))) oldPackageDir = candidate;
        } catch {}
        const tempLink = join(bin, `.codex-next-${Date.now()}`);
        await symlink(join(root, 'bin', 'codex'), tempLink);
        await rename(tempLink, linkPath);
        published = true;
        if (oldPackageDir && oldPackageDir !== root) {
          await rm(oldPackageDir, { recursive: true, force: true }).catch(() => {});
        }
      } else {
        // Codex resolves the symlink to locate the package. A hard link loses that information.
        await symlink(join(root, 'bin', 'codex'), linkPath);
        published = true;
      }
    }
  } finally {
    if (!published) await rm(root, { recursive: true, force: true });
  }
}

// Only the isolated acceptance harness supplies a destination. HTTP requests
// never select a filesystem location.
export async function installClient(options, applicationDir = '/Applications') {
  const { entry, plan, signal, phase, progress, upgrade = false, beforeInstall } = options;
  if (entry.installer === 'agy-darwin-arm64') {
    if (plan.platform !== `${process.platform}-${process.arch}`) throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
    return installAgy(options);
  }
  if (entry.installer === 'claude-code') {
    if (plan.platform !== `${process.platform}-${process.arch}`) throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
    return installClaudeCode(options);
  }
  if (entry.installer === 'codex-cli') {
    if (plan.platform !== `${process.platform}-${process.arch}`) throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
    return installCodexCli(options);
  }
  if (process.platform === 'win32' && windowsDesktopReleases[entry.id]?.[process.arch]) {
    return withVerifiedWindowsInstaller(options, async (installer, args) => {
      await phase('installing');
      if (upgrade && beforeInstall) await beforeInstall();
      // Claude Setup handles the native authorization and the option to install without Cowork.
      const interactive = windowsDesktopReleases[entry.id][process.arch].interactive;
      await execute(installer, args, { signal, timeout: 300000, windowsHide: !interactive });
    });
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || entry.installer !== 'mac-app') {
    throw new ProxyError('CLIENT_RELEASE_INVALID', 409);
  }
  assertPlanRevision(plan);
  if (plan.client !== entry.id || plan.platform !== 'darwin-arm64'
    || !isAllowedDesktopUrl(entry.id, 'darwin', plan.url)) {
    throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
  }
  const stage = await mkdtemp(join(applicationDir, '.rockfox-'));
  const bundle = join(stage, basename(entry.app));
  const archive = join(stage, plan.url.endsWith('.dmg') ? 'client.dmg' : 'client.zip');
  try {
    await phase('downloading');
    const hash = plan.sha256 ? createHash('sha256') : null;
    const response = await download(plan.url, signal);
    const totalBytes = contentLength(response);
    progress?.({ bytes: 0, totalBytes });
    await saveStream(response.body, archive, 4 * maxBytes, signal, hash, bytes => progress?.({ bytes, totalBytes }));
    await phase('verifying');
    if (hash && hash.digest('hex') !== plan.sha256) throw new ProxyError('CLIENT_CHECKSUM_FAILED', 502);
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
    if (upgrade && beforeInstall) await beforeInstall();
    signal.throwIfAborted();
    const targetApp = join(applicationDir, basename(entry.app));
    if (upgrade) {
      const backupApp = join(stage, `previous-${basename(entry.app)}`);
      let movedOld = false;
      try {
        await rename(targetApp, backupApp);
        movedOld = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        await rename(bundle, targetApp);
      } catch (error) {
        if (movedOld) await rename(backupApp, targetApp).catch(() => {});
        throw error;
      }
      return;
    }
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
