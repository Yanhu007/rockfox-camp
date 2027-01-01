import { readdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = new URL('./', import.meta.url);
for (const name of await readdir(root)) {
  if (name.endsWith('.mjs')) {
    execFileSync(process.execPath, ['--check', fileURLToPath(new URL(name, root))]);
  }
}
for (const folder of ['packages', 'apps/cli']) {
  const directory = fileURLToPath(new URL(`./${folder}/`, root));
  for (const name of await readdir(directory, { recursive: true })) {
    if (name.endsWith('.mjs')) execFileSync(process.execPath, ['--check', join(directory, name)]);
  }
}
await access(new URL('./broker-worker.mjs', root));
await access(new URL('./admin/index.html', root));
for (const name of ['rockfox', 'camp']) {
  await access(new URL(`./admin/${name}.svg`, root));
}
for (const name of ['styles', 'console', 'accounts', 'models', 'clients', 'usage']) {
  await access(new URL(`./admin/${name}.css`, root));
}
await access(new URL('./admin/app.js', root));
execFileSync(process.execPath, ['--check', fileURLToPath(new URL('./admin/app.js', root))]);
for (const name of ['format', 'models', 'accounts', 'usage', 'diagnostics', 'clients', 'clientHub', 'lifecycle', 'telemetry']) {
  const mod = new URL(`./admin/modules/${name}.js`, root);
  await access(mod);
  execFileSync(process.execPath, ['--check', fileURLToPath(mod)]);
}
console.log('Standalone gateway, local admin console and repository-owned broker worker are ready.');
