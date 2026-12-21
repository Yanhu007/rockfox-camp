import { execFileSync } from 'node:child_process';
import { readdir, rename, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubEnvironment } from '../auth.mjs';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import { artifactName, nativeTarget, verifyCliArchive, verifyNativeModules } from './release.mjs';
import source from '../package.json' with { type: 'json' };

const base = resolve(import.meta.dirname, '..');
const desktop = join(base, 'apps', 'desktop');
const runtime = join(desktop, 'gen', 'runtime');
const dist = join(base, 'dist');
const windows = process.platform === 'win32';
if (!windows && process.platform !== 'darwin') throw new Error('Build on Windows or macOS.');
const target = `${windows ? 'windows' : 'macos'}-${process.arch}`;
const file = artifactName(source.version, target);
const cli = await verifyCliArchive(join(dist, artifactName(source.version, 'cli')));
const payload = await verifyPayload(runtime, source.version, cli.revision);
if (cli.payloadSha256 !== payload.payloadSha256 || await nativeTarget(join(runtime, windows ? 'node.exe' : 'node')) !== target) {
  throw new Error('Restage the desktop runtime for this build.');
}
await verifyNativeModules(runtime, target);

const kind = windows ? 'nsis' : 'dmg';
const started = Date.now();
const tool = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
execFileSync(process.execPath, [tool, 'build', '--ci', '--no-sign', '--bundles', kind, '--', '--locked'], {
  cwd: desktop, env: githubEnvironment(), stdio: 'inherit',
});
const folder = join(desktop, 'target', 'release', 'bundle', kind);
const candidates = [];
for (const entry of await readdir(folder, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(windows ? '.exe' : '.dmg')) continue;
  const path = join(folder, entry.name);
  if ((await stat(path)).mtimeMs >= started - 1000) candidates.push(path);
}
if (candidates.length !== 1) throw new Error('Expected exactly one newly built desktop installer');
await rename(candidates[0], join(dist, file));
console.log(`Unsigned test candidate: ${file}`);
