import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { windowsNativeModules } from '../../packages/bootstrap/dependencies.mjs';
import { sha256, verifyPayload } from '../../packages/bootstrap/payload.mjs';
import { nativeTarget, verifyNativeModules } from '../release.mjs';
import { installer, releaseRun, repository, tag, version, windows } from './identity.mjs';

export const windowsSigner = join(import.meta.dirname, 'sign-windows.ps1');

export async function verifyWindowsInventory(inventoryFile, runtime, target, payload, revision) {
  if (!(await lstat(inventoryFile)).isFile()) throw new Error(`Expected regular Windows inventory file: ${target}`);
  const inventory = JSON.parse(await readFile(inventoryFile, 'utf8'));
  const expectedBinaries = [];
  for (const name of windowsNativeModules(target.slice('windows-'.length))) {
    expectedBinaries.push({ name, sha256: await sha256(join(runtime, 'node_modules', name)) });
  }
  if (inventory.format !== 1 || inventory.name !== installer(target) || inventory.version !== version
    || inventory.target !== target || inventory.host !== target || inventory.revision !== revision
    || inventory.payloadSha256 !== payload.payloadSha256 || !/^[a-f0-9]{64}$/.test(inventory.artifactSha256 ?? '')
    || inventory.node?.bundled !== true || inventory.node?.sha256 !== await sha256(join(runtime, 'node.exe'))
    || !Array.isArray(inventory.npm) || !inventory.npm.length || !Array.isArray(inventory.cargo) || !inventory.cargo.length
    || JSON.stringify(inventory.binaries) !== JSON.stringify(expectedBinaries)) {
    throw new Error(`Windows dependency inventory mismatch: ${target}`);
  }
  return inventory;
}

// The attested request covers the whole input, including Node, native add-ons and the verified native inventory.
export async function signingRequest(directory, target, { revision, runId }, inventoryFile) {
  const runtime = join(directory, 'runtime');
  if (!windows.includes(target) || await nativeTarget(join(directory, 'rockfox-camp.exe')) !== target
    || await nativeTarget(join(runtime, 'node.exe')) !== target) throw new Error('Wrong Windows signing target');
  const payload = await verifyPayload(runtime, version, revision);
  await verifyNativeModules(runtime, target);
  await verifyWindowsInventory(inventoryFile, runtime, target, payload, revision);
  const files = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error('Unexpected Windows signing input');
    const path = relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (path !== 'rockfox-camp.exe' && !path.startsWith('runtime/')) throw new Error('Unexpected Windows signing file');
    files.push(path);
  }
  const hash = createHash('sha256');
  for (const file of files.sort()) hash.update(`${file}\0${await sha256(join(directory, file))}\n`);
  return { format: 1, repository, tag, revision, runId, target, sha256: hash.digest('hex'),
    inventorySha256: await sha256(inventoryFile) };
}

export async function verifySigningInput(folder, target, run) {
  const request = JSON.parse(await readFile(join(folder, 'request.json'), 'utf8'));
  const expected = await signingRequest(join(folder, 'input'), target, run, join(folder, 'inventory.json'));
  if (JSON.stringify(request) !== JSON.stringify(expected)) throw new Error(`Signing input changed: ${target}`);
  return expected;
}

export async function prepareBundle(folder, target, run) {
  await verifySigningInput(folder, target, run);
  // Only native inputs come from artifacts. Use the tag's reviewed configuration and hooks.
  const project = join(folder, 'project');
  await mkdir(project);
  for (const file of ['package.json', 'rust-toolchain.toml', 'docs/brand/camp', 'apps/desktop/Cargo.toml',
    'apps/desktop/Cargo.lock', 'apps/desktop/build.rs', 'apps/desktop/installer.nsh', 'apps/desktop/src',
    'apps/desktop/permissions', 'apps/desktop/ui']) {
    await cp(file, join(project, file), { recursive: true });
  }
  const cwd = join(project, 'apps', 'desktop');
  const config = JSON.parse(await readFile(join('apps', 'desktop', 'tauri.conf.json'), 'utf8'));
  config.bundle.windows.signCommand = { cmd: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-File', windowsSigner, '-Path', '%1'] };
  await writeFile(join(cwd, 'tauri.conf.json'), JSON.stringify(config));
  const triple = target === 'windows-x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
  const out = join(cwd, 'target', triple, 'release');
  await mkdir(out, { recursive: true });
  await mkdir(join(cwd, 'gen'));
  await rename(join(cwd, 'ui'), join(cwd, 'gen', 'ui'));
  const runtime = join(cwd, 'gen', 'runtime');
  await rename(join(folder, 'input', 'runtime'), runtime);
  const app = join(out, 'rockfox-camp.exe');
  await rename(join(folder, 'input', 'rockfox-camp.exe'), app);
  return { target, cwd, triple, out, app, runtime, inventoryPath: join(folder, 'inventory.json') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = releaseRun();
  const target = `windows-${process.arch}`;
  const folder = join('dist', 'windows');
  const input = join(folder, 'input');
  const desktop = join('apps', 'desktop');
  const inventoryFile = join(folder, 'inventory.json');
  await mkdir(folder);
  await mkdir(input);
  await copyFile(join(desktop, 'target', 'release', 'rockfox-camp.exe'), join(input, 'rockfox-camp.exe'));
  await cp(join(desktop, 'gen', 'runtime'), join(input, 'runtime'), { recursive: true });
  await copyFile(join('dist', 'inventories', `${installer(target)}.dependencies.json`), inventoryFile);
  const request = await signingRequest(input, target, run, inventoryFile);
  await writeFile(join(folder, 'request.json'), JSON.stringify(request));
}
