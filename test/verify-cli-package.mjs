import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { githubEnvironment } from '../auth.mjs';
import { verifyPayload } from '../packages/bootstrap/payload.mjs';
import { verifyCliArchive } from '../scripts/release.mjs';
import source from '../package.json' with { type: 'json' };

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run verify:cli');
const name = 'rockfox-camp-cli';
const archive = resolve(process.argv[2] ?? `dist/${name}-${source.version}.tgz`);
await access(archive);
const receipt = process.argv[2] ? null : await verifyCliArchive(archive);
const prefix = await mkdtemp(join(tmpdir(), 'camp-cli-install-'));
const directory = join(prefix, 'state');
const env = { ...githubEnvironment(), COPILOT_PROXY_HOME: directory };
const npmRun = (...args) => execFileSync(process.execPath,
  [npm, ...args, '--global', '--prefix', prefix, '--no-audit', '--no-fund'],
  { cwd: prefix, env, encoding: 'utf8', timeout: 180_000 }).trim();
const windows = process.platform === 'win32';
const execute = promisify(execFile);
async function run(bin, ...args) {
  const { stdout } = await execute(windows ? process.env.ComSpec : join(prefix, 'bin', bin),
    windows ? ['/d', '/c', `.\\${bin}.cmd`, ...args] : args,
    { cwd: prefix, env, encoding: 'utf8', timeout: 15_000 });
  return stdout.trim();
}

let instance;
try {
  const root = join(npmRun('root'), name);
  assert.equal(root, windows ? join(prefix, 'node_modules', name) : join(prefix, 'lib', 'node_modules', name));
  npmRun('install', archive);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, source.version);
  assert(!pkg.private && !pkg.devDependencies && !pkg.scripts);
  assert.deepEqual(pkg.bin, source.bin);
  const payload = await verifyPayload(root, source.version, process.env.GITHUB_SHA);
  if (receipt) assert.equal(payload.payloadSha256, receipt.payloadSha256);
  for (const bin of Object.keys(source.bin)) assert.equal(await run(bin, '--version'), source.version);
  assert.equal(JSON.parse(await run('rockfox-camp', 'status', '--json')).data.status, 'stopped');
  await assert.rejects(access(directory), { code: 'ENOENT' });
  const { startCampServer } = await import(pathToFileURL(join(root, 'packages', 'server', 'runtime.mjs')).href);
  instance = await startCampServer({ home: join(prefix, 'home'), directory, env: {}, port: 0,
    providers: { setCatalogChangeListener() {}, startCatalogRefresh() {}, close() {} }, notify: async () => {} });
  const info = JSON.parse(await run('rockfox-camp', 'status', '--json')).data;
  for (const field of ['revision', 'protocol', 'stateFormat', 'payloadSha256']) assert.equal(info[field], payload[field]);
  const url = await run('rockfox-camp', 'portal', '--page', 'clients', '--print-url');
  assert.equal(url, `${instance.url}/admin#clients`);
  assert.match(await (await fetch(url)).text(), /Rockfox Camp/);
  const clients = JSON.parse(await run('rockfox-camp', 'clients', 'catalog', '--all', '--json')).data.entries;
  assert.equal(clients.length, 6);
  await instance.close();
  npmRun('uninstall', name);
  await assert.rejects(access(root), { code: 'ENOENT' });
  await access(join(directory, 'proxy.key'));
  console.log('CLI candidate: global install, both commands, shared server, Portal and uninstall passed.');
} finally {
  await instance?.close();
  await rm(prefix, { recursive: true, force: true, maxRetries: 3 });
}
