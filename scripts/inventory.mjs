import { execFileSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { githubEnvironment } from '../auth.mjs';
import { windowsNativeModules } from '../packages/bootstrap/dependencies.mjs';
import { checkRevision, sha256 } from '../packages/bootstrap/payload.mjs';
import { artifactName, desktopPaths } from './release.mjs';

const triples = {
  'windows-x64': 'x86_64-pc-windows-msvc',
  'windows-arm64': 'aarch64-pc-windows-msvc',
  'macos-x64': 'x86_64-apple-darwin',
  'macos-arm64': 'aarch64-apple-darwin',
};

function declaration(value) {
  // Older crates also use a slash for dual licensing.
  return typeof value === 'string' && (/^\(*[\w.+-]+\)*(?: (?:AND|OR|WITH) \(*[\w.+-]+\)*)*$/.test(value)
    || /^[\w.+-]+ *\/ *[\w.+-]+$/.test(value));
}

function component(name, version, licenses) {
  if (typeof name !== 'string' || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)
    || typeof version !== 'string' || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)
    || !licenses.length || !licenses.every(declaration)) {
    throw new Error('Missing or unsupported dependency identity or license declaration');
  }
  return { name, version, licenses };
}

const byIdentity = (a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en');

// Do not publish raw package-manager metadata: it can contain user paths, authors and registry URLs.
export function npmComponents(bom) {
  if (bom.bomFormat !== 'CycloneDX' || !bom.components?.length) throw new Error('Missing installed npm inventory');
  return bom.components.map(item => component(item.name, item.version,
    (item.licenses ?? []).map(entry => entry.license?.id ?? entry.expression))).sort(byIdentity);
}

export function cargoComponents(metadata) {
  const graph = new Map(metadata.resolve.nodes.map(node => [node.id, node.deps]));
  const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]));
  const root = metadata.resolve.root;
  if (packages.get(root)?.name !== 'rockfox-camp') throw new Error('Unexpected Cargo root');
  const selected = new Set([root]);
  for (const id of selected) {
    if (!graph.has(id) || !packages.has(id)) throw new Error('Incomplete Cargo dependency graph');
    for (const dep of graph.get(id)) {
      if (dep.dep_kinds.some(edge => edge.kind === null)) selected.add(dep.pkg);
    }
  }
  selected.delete(root);
  if (!selected.size) throw new Error('Missing Cargo dependencies');
  return [...selected].map(id => {
    const { name, version, license } = packages.get(id);
    return component(name, version, [license]);
  }).sort(byIdentity);
}

function readReport(command, args, cwd) {
  return JSON.parse(execFileSync(command, args, {
    cwd, env: githubEnvironment(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60_000,
  }));
}

export async function writeInventory(record, installed, nodeVersion) {
  const { name, version, target, revision, payloadSha256, sha256: artifactSha256 } = record;
  if (revision !== null) checkRevision(revision);
  if (name !== artifactName(version, target) || !/^v\d+\.\d+\.\d+[\w.+-]*$/.test(nodeVersion)
    || ![artifactSha256, payloadSha256].every(hash => /^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('Invalid inventory identity');
  }
  const platform = { win32: 'windows', darwin: 'macos' }[process.platform] ?? process.platform;
  const host = `${platform}-${process.arch}`;
  const app = target !== 'cli';
  if (app && (target !== host || !triples[host])) throw new Error('Inventory requires the native build host');
  const paths = app && desktopPaths(installed);
  const runtime = app ? paths.runtime : installed;
  const node = { version: nodeVersion, bundled: app };
  const binaries = [];
  if (app) {
    node.sha256 = await sha256(paths.node);
    if (platform === 'windows') {
      for (const name of windowsNativeModules(process.arch)) {
        binaries.push({ name, sha256: await sha256(join(runtime, 'node_modules', name)) });
      }
    }
  }
  let npm = [];
  if (app && platform === 'macos') {
    if ((await readdir(runtime)).includes('node_modules')) throw new Error('Unexpected macOS App npm dependencies');
  } else {
    if (!process.env.npm_execpath) throw new Error('Run the inventory check through npm');
    npm = npmComponents(readReport(process.execPath, [
      process.env.npm_execpath, 'sbom', '--offline', '--omit=dev', '--sbom-format=cyclonedx',
    ], runtime));
  }
  const cargo = app ? cargoComponents(readReport('cargo', [
    'metadata', '--offline', '--locked', '--format-version', '1', '--filter-platform', triples[host],
  ], resolve(import.meta.dirname, '..', 'apps', 'desktop'))) : [];
  const report = { format: 1, name, version, target, revision, payloadSha256, artifactSha256,
    host, node, npm, cargo, binaries };
  const directory = resolve('dist', 'inventories');
  await mkdir(directory, { recursive: true });
  const variant = app ? '' : `.${host}.node${process.versions.node.split('.')[0]}`;
  await writeFile(join(directory, `${name}${variant}.dependencies.json`), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Inventory for ${target} on ${host}: ${npm.length} npm, ${cargo.length} Cargo, ${binaries.length} native add-ons.`);
}
