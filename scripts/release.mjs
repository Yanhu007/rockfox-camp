import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { githubEnvironment } from '../auth.mjs';
import { nativeModuleFile, windowsNativeModules } from '../packages/bootstrap/dependencies.mjs';
import { checkRevision, CLI_PACKAGE, sha256, verifyPayload } from '../packages/bootstrap/payload.mjs';
import { CONTROL_VERSION, STATE_FORMAT } from '../packages/contracts/operations.mjs';
import source from '../package.json' with { type: 'json' };

const targets = ['cli', 'windows-x64', 'windows-arm64', 'macos-x64', 'macos-arm64'];
const suffix = '.camp.json';
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/;

export function checkReleaseTag(tag, version = source.version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    || tag !== `v${version}`) {
    throw new Error('Expected a production tag vX.Y.Z matching the package version');
  }
}

export function artifactName(version, target) {
  if (typeof version !== 'string') throw new Error('Invalid release version');
  const match = semver.exec(version);
  if (!match || version.includes('_') || match[4]?.split('.').some(part => /^0\d+$/.test(part))) {
    throw new Error('Invalid release version');
  }
  if (!targets.includes(target)) throw new Error('Invalid release target');
  if (target === 'cli') return `${CLI_PACKAGE}-${version}.tgz`;
  return `Rockfox-Camp-${version}-${target}.${target.startsWith('windows-') ? 'exe' : 'dmg'}`;
}

async function bytes(file, offset, length) {
  const handle = await open(file);
  try {
    const buffer = Buffer.alloc(length);
    if ((await handle.read(buffer, 0, length, offset)).bytesRead !== length) throw new Error('Truncated artifact');
    return buffer;
  } finally { await handle.close(); }
}

// An NSIS bootstrapper can itself be x86. Derive the target from the installed app and Node, not the wrapper.
export async function nativeTarget(file) {
  const header = await bytes(file, 0, 64);
  if (header.readUInt16LE(0) === 0x5a4d) {
    const pe = await bytes(file, header.readUInt32LE(60), 6);
    if (pe.readUInt32LE(0) === 0x4550) {
      const arch = { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'x86' }[pe.readUInt16LE(4)];
      if (arch) return `windows-${arch}`;
    }
  } else if (header.readUInt32LE(0) === 0xfeedfacf) {
    const arch = { 0x01000007: 'x64', 0x0100000c: 'arm64' }[header.readUInt32LE(4)];
    if (arch) return `macos-${arch}`;
  }
  throw new Error('Unsupported native executable');
}

export async function recordArtifact(file, target, payload) {
  const name = artifactName(source.version, target);
  if (basename(file) !== name) throw new Error(`Expected ${name}`);
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error('Expected a nonempty regular artifact');
  const { revision, protocol, stateFormat, payloadSha256 } = payload;
  const record = { name, target, version: source.version, revision, protocol, stateFormat,
    payloadSha256, size: stat.size, sha256: await sha256(file) };
  await writeFile(file + suffix, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export async function extractCliArchive(file, directory) {
  // GNU tar on Git Bash treats a Windows drive prefix as a remote archive host.
  const archive = await open(file, 'r');
  try {
    const args = directory ? ['-xzf', '-', '--strip-components=1'] : ['-xzOf', '-', 'package/package.json'];
    return execFileSync('tar', args, { cwd: directory, env: githubEnvironment(),
      encoding: 'utf8', stdio: [archive.fd, 'pipe', 'inherit'] });
  } finally { await archive.close(); }
}

export async function cliIntegrity(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return `sha512-${hash.digest('base64')}`;
}

export async function verifyCliArchive(file, revision = process.env.GITHUB_SHA, version = source.version) {
  const record = JSON.parse(await readFile(file + suffix, 'utf8'));
  if (record.target !== 'cli' || record.name !== artifactName(version, 'cli') || record.name !== basename(file)
    || record.version !== version || record.protocol !== CONTROL_VERSION || record.stateFormat !== STATE_FORMAT
    || (revision !== undefined && record.revision !== revision)
    || (await lstat(file)).size !== record.size || await sha256(file) !== record.sha256) {
    throw new Error('CLI archive does not match its build record');
  }
  const pkg = JSON.parse(await extractCliArchive(file));
  if (pkg.name !== CLI_PACKAGE || pkg.version !== record.version || pkg.private || pkg.scripts
    || pkg.bin?.['rockfox-camp'] !== 'cli.mjs' || pkg.bin?.['copilot-llm-proxy'] !== 'cli.mjs'
    || !pkg.camp || ['revision', 'protocol', 'stateFormat', 'payloadSha256'].some(key => pkg.camp[key] !== record[key])) {
    throw new Error('CLI package identity mismatch');
  }
  return record;
}

export function desktopPaths(installed, platform = process.platform) {
  if (!['win32', 'darwin'].includes(platform)) throw new Error('Unsupported desktop platform');
  const windows = platform === 'win32';
  const runtime = windows ? join(installed, 'runtime') : join(installed, 'Contents', 'Resources', 'runtime');
  const binary = windows ? join(installed, 'rockfox-camp.exe') : join(installed, 'Contents', 'MacOS', 'rockfox-camp');
  return { binary, runtime, node: join(runtime, windows ? 'node.exe' : 'node') };
}

export async function verifyNativeModules(runtime, target) {
  const expected = new Set(target.startsWith('windows-')
    ? windowsNativeModules(target.slice('windows-'.length)).map(name => `node_modules/${name}`) : []);
  for (const entry of await readdir(runtime, { recursive: true, withFileTypes: true })) {
    if (!nativeModuleFile(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    const name = relative(runtime, file).split(sep).join('/');
    if (name === 'node.exe' && target.startsWith('windows-')) continue;
    if (!entry.isFile() || !expected.delete(name)) throw new Error(`Unexpected native dependency: ${name}`);
    if (await nativeTarget(file) !== target) throw new Error(`Native dependency target mismatch: ${name}`);
  }
  if (expected.size) throw new Error(`Missing native dependencies: ${[...expected].join(', ')}`);
}

export async function recordApp(file, installed, platform = process.platform) {
  const windows = platform === 'win32';
  const { binary, runtime, node } = desktopPaths(installed, platform);
  const target = await nativeTarget(binary);
  if (!target.startsWith(windows ? 'windows-' : 'macos-') || await nativeTarget(node) !== target) {
    throw new Error('App and embedded Node targets differ');
  }
  await verifyNativeModules(runtime, target);
  if (windows) {
    if (!(await nativeTarget(file)).startsWith('windows-')) throw new Error('Expected a Windows installer');
  } else {
    const { size } = await lstat(file);
    if (size < 512 || (await bytes(file, size - 512, 4)).toString() !== 'koly') throw new Error('Expected a macOS disk image');
  }
  return recordArtifact(file, target, await verifyPayload(runtime, source.version, process.env.GITHUB_SHA));
}

export function assembleRelease(records, { version, tag, revision }) {
  checkRevision(revision);
  checkReleaseTag(tag, version);
  const byTarget = new Map();
  const names = new Set();
  const payloadSha256 = records.find(row => row.target === 'cli')?.payloadSha256;
  for (const record of records) {
    const { name, target, sha256, size } = record;
    if (byTarget.has(target) || names.has(name)) throw new Error('Duplicate release artifact');
    if (name !== artifactName(version, target) || record.version !== version || record.revision !== revision
      || record.protocol !== CONTROL_VERSION || record.stateFormat !== STATE_FORMAT
      || record.payloadSha256 !== payloadSha256 || !/^[a-f0-9]{64}$/.test(payloadSha256)
      || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 1) {
      throw new Error(`Inconsistent release artifact: ${target}`);
    }
    names.add(name);
    byTarget.set(target, { target, name, size, sha256 });
  }
  const missing = targets.filter(target => !byTarget.has(target));
  if (missing.length) throw new Error(`Missing release targets: ${missing.join(', ')}`);
  return { version, tag, revision, protocol: CONTROL_VERSION, stateFormat: STATE_FORMAT, payloadSha256,
    artifacts: targets.map(target => byTarget.get(target)) };
}

export async function releaseManifest(directory, tag, revision) {
  const records = [];
  const names = new Set(await readdir(directory));
  for (const name of names) {
    if (name.endsWith(suffix)) {
      if (!(await lstat(join(directory, name))).isFile()) throw new Error('Expected a regular build record');
      const record = JSON.parse(await readFile(join(directory, name), 'utf8'));
      if (`${record.name}${suffix}` !== name) throw new Error('Artifact record filename mismatch');
      if (!names.has(record.name)) throw new Error(`Missing release artifact: ${record.name}`);
      records.push(record);
    } else if (!targets.some(target => name === artifactName(source.version, target))) {
      throw new Error(`Unexpected release file: ${name}`);
    }
  }
  const result = assembleRelease(records, { version: source.version, tag, revision });
  for (const artifact of result.artifacts) {
    const path = join(directory, artifact.name);
    if (artifact.target === 'cli') await verifyCliArchive(path, revision);
    else if ((await lstat(path)).size !== artifact.size || await sha256(path) !== artifact.sha256) {
      throw new Error(`Release artifact digest mismatch: ${artifact.name}`);
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    dir: { type: 'string' }, tag: { type: 'string' }, revision: { type: 'string' },
    app: { type: 'string' }, installed: { type: 'string' },
  } });
  const revision = values.revision ?? process.env.GITHUB_SHA;
  if (process.env.GITHUB_SHA && revision !== process.env.GITHUB_SHA) throw new Error('Unexpected workflow revision');
  if (values.app || values.installed) {
    if (!values.app || !values.installed || values.dir || values.tag || values.revision) throw new Error('Use --app FILE --installed PATH');
    await recordApp(resolve(values.app), resolve(values.installed));
  } else {
    if (!values.dir || !values.tag || !revision) throw new Error('Use --dir DIR --tag TAG --revision SHA');
    const manifest = await releaseManifest(resolve(values.dir), values.tag, revision);
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  }
}
