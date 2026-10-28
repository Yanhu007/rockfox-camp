import { readdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = new URL('./', import.meta.url);
for (const name of await readdir(root)) {
  if (name.endsWith('.mjs')) {
    execFileSync(process.execPath, ['--check', fileURLToPath(new URL(name, root))]);
  }
}
await access(new URL('./broker-worker.mjs', root));
console.log('Standalone gateway and repository-owned broker worker are ready.');
