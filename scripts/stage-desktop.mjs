import { execFileSync } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { githubEnvironment } from '../auth.mjs';
import { CLIENT_REGISTRY } from '../clientRegistry.mjs';
import { PROVIDER_DEFINITIONS } from '../providerRegistry.mjs';
import { copyWindowsDependencies } from '../packages/bootstrap/dependencies.mjs';
import { moveRuntime, verifyPayload } from '../packages/bootstrap/payload.mjs';
import { artifactName, extractCliArchive, verifyCliArchive, verifyNativeModules } from './release.mjs';
import source from '../package.json' with { type: 'json' };

const npm = process.env.npm_execpath;
if (!npm || !['win32', 'darwin'].includes(process.platform)
  || !['x64', 'arm64'].includes(process.arch) || process.release.name !== 'node'
  || process.versions.electron || process.config.variables.node_shared) {
  throw new Error('Stage with a standalone Node.js distribution on the target platform and architecture.');
}
const base = resolve(import.meta.dirname, '..');
const desktop = join(base, 'apps', 'desktop');
const gen = join(desktop, 'gen');
const runtime = join(gen, 'runtime');
const archive = join(base, 'dist', artifactName(source.version, 'cli'));
const record = await verifyCliArchive(archive);
const windows = process.platform === 'win32';
await mkdir(gen, { recursive: true });
const stage = await mkdtemp(join(gen, 'stage-'));
try {
  const options = { cwd: stage, env: githubEnvironment(), stdio: 'inherit' };
  // Assemble the native dependencies for this host from the lock, not the development node_modules.
  if (windows) {
    const install = join(stage, 'dependencies');
    await mkdir(install);
    for (const name of ['package.json', 'package-lock.json']) await copyFile(join(base, name), join(install, name));
    execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--no-audit', '--no-fund'], { ...options, cwd: install });
    await copyWindowsDependencies(install, stage);
    await rm(install, { recursive: true, maxRetries: 5 });
  }
  await extractCliArchive(archive, stage);
  const payload = await verifyPayload(stage, source.version, record.revision);
  if (payload.payloadSha256 !== record.payloadSha256) throw new Error('Unexpected desktop payload');
  const node = windows ? 'node.exe' : 'node';
  await copyFile(process.execPath, join(stage, node));
  if (!windows) await chmod(join(stage, node), 0o755);
  await verifyNativeModules(stage, `${windows ? 'windows' : 'macos'}-${process.arch}`);
  await cp(join(desktop, 'ui'), join(gen, 'ui'), { recursive: true });
  await copyFile(join(stage, 'admin', 'camp.svg'), join(gen, 'ui', 'camp.svg'));
  await copyFile(join(stage, 'admin', 'rockfox.svg'), join(gen, 'ui', 'rockfox.svg'));
  const links = ['https://cli.github.com/', ...CLIENT_REGISTRY.map(client => client.url), ...PROVIDER_DEFINITIONS
    .flatMap(provider => provider.kind === 'github' ? [provider.loginUrl, `https://${provider.host}/login/device`]
      : provider.loginUrl ? [provider.loginUrl] : [])];
  await writeFile(join(gen, 'links.json'), JSON.stringify([...new Set(links)]));
  await mkdir(join(stage, 'apps', 'desktop'), { recursive: true });
  await copyFile(join(desktop, 'monitor.mjs'), join(stage, 'apps', 'desktop', 'monitor.mjs'));
  await rm(runtime, { recursive: true, force: true, maxRetries: 5 });
  await moveRuntime(stage, runtime);
  const version = execFileSync(join(runtime, node), ['cli.mjs', '--version'],
    { ...options, cwd: runtime, stdio: 'pipe', encoding: 'utf8' }).trim();
  if (version !== source.version) throw new Error('Incompatible embedded Node.js runtime');
  console.log(`Camp ${version} staged for ${process.platform} ${process.arch} with Node ${process.version}`);
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 5 });
}
