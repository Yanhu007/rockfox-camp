import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CLI_PACKAGE, describePayload, isPayloadFile } from '../packages/bootstrap/payload.mjs';
import { recordArtifact } from './release.mjs';
import { releaseRun } from './production/identity.mjs';
import source from '../package.json' with { type: 'json' };

const { values } = parseArgs({ options: { out: { type: 'string', default: 'dist' }, revision: { type: 'string' } } });
const revision = values.revision ?? process.env.GITHUB_SHA ?? null;
if (process.env.GITHUB_SHA && revision !== process.env.GITHUB_SHA) throw new Error('Unexpected workflow revision');
const output = resolve(values.out);
const { version, type, license, engines, repository, bin, dependencies } = source;
const manifest = {
  name: CLI_PACKAGE, private: true, version, type, license, engines, repository, bin, dependencies,
  description: 'Embedded CLI, local server and management portal for the Rockfox Camp desktop app',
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
  const files = pack(base, '--dry-run').files.map(item => item.path).filter(isPayloadFile);
  const telemetry = process.env.CAMP_TELEMETRY_ENABLED === 'true';
  const collector = 'packages/server/telemetry.mjs';
  if (telemetry) {
    releaseRun();
    if (!files.includes(collector)) throw new Error('Missing telemetry module in release payload');
  }
  for (const path of files) {
    const file = join(base, path);
    if (!(await lstat(file)).isFile()) throw new Error(`Not a regular file: ${path}`);
    const dest = join(stage, path);
    await mkdir(dirname(dest), { recursive: true });
    // npm normalizes a CRLF bin shebang on installation. Hash the same UTF-8 bytes on every OS.
    let text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
    if (telemetry && path === collector) {
      const marker = /^const releaseEnabled = false;$/m;
      if (!marker.test(text)) throw new Error('Unexpected telemetry release marker');
      text = text.replace(marker, 'const releaseEnabled = true;');
    }
    await writeFile(dest, text, { mode: path === 'cli.mjs' ? 0o755 : 0o644 });
  }
  manifest.camp = await describePayload(stage, files, revision);
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await mkdir(output, { recursive: true });
  const packed = pack(stage, '--pack-destination', output);
  if (packed.name !== CLI_PACKAGE || packed.version !== version
    || JSON.stringify(packed.files.map(item => item.path).sort()) !== JSON.stringify([...files, 'package.json'].sort())) {
    throw new Error('Unexpected CLI archive contents');
  }
  await recordArtifact(join(output, packed.filename), 'cli', manifest.camp);
  console.log(join(output, packed.filename));
} finally {
  await rm(stage, { recursive: true, force: true });
}
