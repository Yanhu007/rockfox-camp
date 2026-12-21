import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import source from '../package.json' with { type: 'json' };

const { values } = parseArgs({ options: { out: { type: 'string', default: 'dist' } } });
const output = resolve(values.out);
const { version, type, license, engines, repository, bin, dependencies } = source;
const manifest = {
  name: 'rockfox-camp-cli', version, type, license, engines, repository, bin, dependencies,
  description: 'Rockfox Camp CLI, local server and management portal',
};
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run pack:cli');
function pack(cwd, ...args) {
  const raw = execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(raw)[0];
}

const base = resolve(import.meta.dirname, '..');
const stage = await mkdtemp(join(tmpdir(), 'camp-cli-pack-'));
try {
  // Copy only runtime files selected by the private root package, never the checkout or its node_modules.
  for (const { path } of pack(base, '--dry-run').files) {
    if (path === 'build.mjs' || !(path === 'LICENSE' || path === 'README.md' || path === 'docs/cli.md'
      || /^(?:(?:packages\/[\w-]+|apps\/cli)\/)?[\w-]+\.mjs$/.test(path)
      || /^admin\/(?:modules\/)?[\w-]+\.(?:js|html|css|svg)$/.test(path))) continue;
    const file = join(base, path);
    if (!(await lstat(file)).isFile()) throw new Error(`Not a regular file: ${path}`);
    const dest = join(stage, path);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(file, dest);
  }
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await mkdir(output, { recursive: true });
  const packed = pack(stage, '--pack-destination', output);
  if (packed.filename !== `${manifest.name}-${version}.tgz`) throw new Error('Unexpected CLI archive name');
  console.log(join(output, packed.filename));
} finally {
  await rm(stage, { recursive: true, force: true });
}
