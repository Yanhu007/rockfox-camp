import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CLI_PACKAGE } from '../../packages/bootstrap/payload.mjs';
import { compareVersion, releaseRun, version } from './identity.mjs';
import { checkPackage, cli, integrity } from './package.mjs';

const registry = 'https://registry.npmjs.org';

export async function registryPackage() {
  const response = await fetch(`${registry}/${CLI_PACKAGE}`, {
    redirect: 'error', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Cannot check npm: HTTP ${response.status}`);
  const pkg = await response.json();
  if (pkg.name !== CLI_PACKAGE || !pkg.versions || !pkg['dist-tags']?.latest || !pkg.versions[pkg['dist-tags'].latest]) {
    throw new Error('Incomplete npm response');
  }
  if (compareVersion(pkg['dist-tags'].latest, version) > 0) throw new Error('A newer npm release is already live');
  return pkg;
}

export function npmObservation(pkg) {
  const current = pkg?.versions[version];
  if (!current) return null;
  return { name: current.name, version: current.version, dist: { integrity: current.dist?.integrity }, 'dist-tags': pkg['dist-tags'] };
}

export function checkNpm(pkg, digest) {
  const item = npmObservation(pkg);
  if (!item) return false;
  if (item.name !== CLI_PACKAGE || item.version !== version || item.dist.integrity !== digest
    || item['dist-tags'].latest !== version) throw new Error('npm release conflict; never republish or move latest automatically');
  return true;
}

async function publish() {
  const { revision } = releaseRun();
  await checkPackage(revision);
  const digest = await integrity();
  const pkg = await registryPackage();
  if (checkNpm(pkg, digest)) return;
  const env = { ...process.env };
  delete env.NODE_AUTH_TOKEN;
  delete env.CAMP_FIRST_PUBLISH_TOKEN;
  if (!pkg) {
    if (env.CAMP_FIRST_VERSION !== version || !process.env.CAMP_FIRST_PUBLISH_TOKEN) {
      throw new Error('First npm publication has not been provisioned for this version');
    }
    env.NODE_AUTH_TOKEN = process.env.CAMP_FIRST_PUBLISH_TOKEN;
  }
  execFileSync('npm', ['publish', cli, '--registry', registry, '--access', 'public', '--tag', 'latest',
    '--provenance', '--ignore-scripts'], { env, stdio: 'inherit', timeout: 180_000 });
  for (let attempt = 0; attempt < 12; attempt++) {
    if (checkNpm(await registryPackage(), digest)) return;
    await delay(5000);
  }
  throw new Error('Cannot confirm npm publication; check the registry before resuming');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await publish();
