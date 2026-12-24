import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256, verifyPayload } from '../../packages/bootstrap/payload.mjs';
import { nativeTarget, verifyNativeModules } from '../release.mjs';
import { releaseRun, repository, tag, version, windows } from './identity.mjs';

export const windowsSigner = join(import.meta.dirname, 'sign-windows.ps1');

export function checkSigningToolChanges(files) {
  const allowed = new Set([
    'scripts/production/local.mjs', 'scripts/production/windows.mjs',
    'scripts/production/sign-windows.ps1', 'scripts/production/restore-windows.ps1',
    'test/production.test.mjs', 'test/sign-windows.ps1', 'test/restore-windows.ps1',
    '.github/prompts/release.prompt.md', 'docs/release-and-updates.md', 'docs/ci-and-release.md', 'docs/product-checklist.md',
  ]);
  if (files.some(file => file && !allowed.has(file))) throw new Error('Signing tools revision changes release inputs');
}

// The attested request covers the whole input, including Node and files outside the common JS payload.
export async function signingRequest(directory, target, { revision, runId }) {
  const runtime = join(directory, 'runtime');
  if (!windows.includes(target) || await nativeTarget(join(directory, 'rockfox-camp.exe')) !== target
    || await nativeTarget(join(runtime, 'node.exe')) !== target) throw new Error('Wrong Windows signing target');
  await verifyPayload(runtime, version, revision);
  await verifyNativeModules(runtime, target);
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
  return { format: 1, repository, tag, revision, runId, target, sha256: hash.digest('hex') };
}

export async function prepareBundle(folder, target, run) {
  const request = JSON.parse(await readFile(join(folder, 'request.json'), 'utf8'));
  const expected = await signingRequest(join(folder, 'input'), target, run);
  if (JSON.stringify(request) !== JSON.stringify(expected)) throw new Error(`Signing input changed: ${target}`);

  // Only data and native binaries come from Actions. Use local, reviewed configuration and hooks.
  const project = join(folder, 'project');
  await mkdir(project);
  for (const file of ['package.json', 'rust-toolchain.toml', 'docs/brand/camp', 'apps/desktop/Cargo.toml',
    'apps/desktop/Cargo.lock', 'apps/desktop/build.rs', 'apps/desktop/src', 'apps/desktop/permissions', 'apps/desktop/ui']) {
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
  await rename(join(folder, 'input', 'runtime'), join(cwd, 'gen', 'runtime'));
  const app = join(out, 'rockfox-camp.exe');
  await rename(join(folder, 'input', 'rockfox-camp.exe'), app);
  return { target, cwd, triple, out, app };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = releaseRun();
  const folder = join('dist', 'windows');
  const input = join(folder, 'input');
  const desktop = join('apps', 'desktop');
  await mkdir(folder);
  await mkdir(input);
  await copyFile(join(desktop, 'target', 'release', 'rockfox-camp.exe'), join(input, 'rockfox-camp.exe'));
  await cp(join(desktop, 'gen', 'runtime'), join(input, 'runtime'), { recursive: true });
  const request = await signingRequest(input, `windows-${process.arch}`, run);
  await writeFile(join(folder, 'request.json'), JSON.stringify(request));
}
