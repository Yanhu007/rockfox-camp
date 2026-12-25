import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../packages/bootstrap/payload.mjs';
import { releaseManifest } from '../release.mjs';
import { cdnOrigin, installer, releaseRun, required, tag, updateFile, version, versionKey, windows } from './identity.mjs';
import { loadTauriCredentials } from './infisical.mjs';

export const primary = join('dist', 'primary');
export const attachments = join('dist', 'attachments');
export const updates = join('dist', 'updates');
export const pointer = join('dist', 'latest.json');
export const platforms = {
  'windows-x64': 'windows-x86_64', 'windows-arm64': 'windows-aarch64',
  'macos-x64': 'darwin-x86_64', 'macos-arm64': 'darwin-aarch64',
};
export const cli = join(primary, installer('cli'));
const manifestFile = join(attachments, 'release.json');
const dependencyFile = join(attachments, 'dependencies.json');
const updaterFile = join(updates, 'updater.json');
const checksums = join(attachments, 'SHA256SUMS');
export function releaseFiles(releaseVersion) {
  const installers = Object.keys(platforms).map(target => join(primary, installer(target, releaseVersion)));
  const updatePaths = Object.keys(platforms).map(target => join(windows.includes(target) ? primary : updates,
    updateFile(target, releaseVersion)));
  const signatures = updatePaths.map(path => join(updates, basename(path) + '.sig'));
  const cdnFiles = [...new Set([...installers, ...updatePaths, ...signatures, manifestFile, updaterFile])];
  const githubFiles = [...installers, manifestFile, dependencyFile, checksums, join(attachments, 'provenance.jsonl')];
  return { installers, updatePaths, signatures, cdnFiles, githubFiles };
}

const { installers, updatePaths, signatures, cdnFiles, githubFiles } = releaseFiles(version);
export { installers, cdnFiles, githubFiles };

export function appManifest(manifest) {
  // The verified CLI archive is a build input, not a public desktop download.
  const [payload, ...artifacts] = manifest.artifacts;
  return { ...manifest, payloadArchiveSha256: payload.sha256, artifacts };
}

export async function describe(path) {
  return { name: basename(path), size: (await stat(path)).size, sha256: await sha256(path) };
}

async function sums() {
  const lines = [];
  for (const file of [...cdnFiles, dependencyFile]) lines.push(`${await sha256(file)}  ${basename(file)}\n`);
  return lines.join('');
}

export async function checkPackage(revision) {
  const manifest = appManifest(await releaseManifest(primary, tag, revision));
  if (JSON.stringify(manifest) !== JSON.stringify(JSON.parse(await readFile(manifestFile, 'utf8')))
    || await sums() !== await readFile(checksums, 'utf8')) throw new Error('Publication files changed after verification');
  return manifest;
}

export async function verifySignature(file, signature, expectedName, expectedVersion) {
  const work = await mkdtemp(join(tmpdir(), 'camp-verify-'));
  try {
    const key = join(work, 'camp.pub');
    const sig = join(work, 'camp.minisig');
    const decoded = Buffer.from(signature, 'base64');
    await writeFile(key, Buffer.from(required('TAURI_SIGNING_PUBLIC_KEY'), 'base64'));
    await writeFile(sig, decoded);
    execFileSync('minisign', ['-V', '-q', '-p', key, '-x', sig, '-m', file], { timeout: 60_000 });
    const comment = decoded.toString().split(/\r?\n/)[2];
    if (!comment?.endsWith(`\tfile:${expectedName}\tversion:${expectedVersion}`)) {
      throw new Error('Updater signature does not bind the expected name and version');
    }
  } finally { await rm(work, { recursive: true, force: true }); }
}

async function sign(file, credentials) {
  const tool = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
  execFileSync(process.execPath, [tool, 'signer', 'sign', '--app-version', version, resolve(file)], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...credentials }, timeout: 120_000, stdio: ['ignore', 'ignore', 'inherit'],
  });
  const signature = (await readFile(`${file}.sig`, 'utf8')).trim();
  await verifySignature(file, signature, basename(file), version);
  return signature;
}

async function inventory(manifest) {
  const reports = [];
  const folder = join('dist', 'inventories');
  for (const file of (await readdir(folder)).sort()) {
    const report = JSON.parse(await readFile(join(folder, file), 'utf8'));
    const artifact = manifest.artifacts.find(entry => entry.target === report.target);
    if (!artifact || report.name !== artifact.name || report.artifactSha256 !== artifact.sha256
      || report.version !== version || report.revision !== manifest.revision || report.payloadSha256 !== manifest.payloadSha256
      || (report.target !== 'cli' && report.host !== report.target)) throw new Error('Dependency inventory identity mismatch');
    reports.push(report);
  }
  if (!manifest.artifacts.every(entry => reports.some(report => report.target === entry.target))) {
    throw new Error('Missing installed dependency inventory');
  }
  return reports.filter(report => report.target !== 'cli');
}

export async function assemble(core) {
  const { revision, runId } = releaseRun();
  const expected = new Set(['inventories', 'updates']);
  for (const file of [cli, ...installers]) {
    expected.add(basename(file));
    expected.add(basename(file) + '.camp.json');
  }
  for (const name of await readdir('dist')) {
    if (!expected.has(name)) throw new Error(`Unexpected release input: ${name}`);
  }
  for (const name of await readdir(updates)) {
    if (!updatePaths.includes(join(updates, name))) throw new Error(`Unexpected update input: ${name}`);
  }
  await mkdir(primary);
  await mkdir(attachments);
  for (const path of [cli, ...installers]) {
    for (const suffix of ['', '.camp.json']) await rename(join('dist', basename(path) + suffix), path + suffix);
  }
  const manifest = await releaseManifest(primary, tag, revision);
  await writeFile(manifestFile, JSON.stringify(appManifest(manifest), null, 2) + '\n');
  await writeFile(dependencyFile, JSON.stringify(await inventory(manifest), null, 2) + '\n');
  const updater = { version, notes: `Rockfox Camp ${tag}`, pub_date: new Date().toISOString(), platforms: {} };
  const credentials = await loadTauriCredentials(core);
  for (const [index, target] of Object.keys(platforms).entries()) {
    const path = updatePaths[index];
    const { name, size, sha256: digest } = await describe(path);
    if (!size) throw new Error('Empty updater artifact');
    const signature = await sign(path, credentials);
    if (windows.includes(target)) await rename(`${path}.sig`, signatures[index]);
    updater.platforms[platforms[target]] = { url: `${cdnOrigin}/${versionKey(version, name)}`, size, sha256: digest, signature };
  }
  await writeFile(updaterFile, JSON.stringify(updater, null, 2) + '\n');
  await writeFile(checksums, await sums());
  await checkPackage(revision);
  const payload = Buffer.from(JSON.stringify({ product: 'com.rockfox.camp', version, revision,
    generation: Number(runId), paused: false, releaseSha256: await sha256(manifestFile),
    updaterSha256: await sha256(updaterFile) }));
  const raw = join('dist', 'latest.payload');
  await writeFile(raw, payload);
  const signature = await sign(raw, credentials);
  await writeFile(pointer, JSON.stringify({ payload: payload.toString('base64'), signature }) + '\n');
}

export async function readPointer(bytes) {
  if (!bytes.length || bytes.length > 16_384) throw new Error('Invalid update pointer size');
  const { payload, signature } = JSON.parse(bytes.toString());
  const data = Buffer.from(payload, 'base64');
  const meta = JSON.parse(data.toString());
  if (meta.product !== 'com.rockfox.camp' || !Number.isSafeInteger(meta.generation) || meta.generation < 1
    || typeof meta.paused !== 'boolean') throw new Error('Invalid update pointer');
  const work = await mkdtemp(join(tmpdir(), 'camp-pointer-'));
  try {
    const file = join(work, 'latest.payload');
    await writeFile(file, data);
    await verifySignature(file, signature, 'latest.payload', meta.version);
  } finally { await rm(work, { recursive: true, force: true }); }
  return meta;
}
