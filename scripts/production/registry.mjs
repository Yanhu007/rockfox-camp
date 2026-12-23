import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { checkRevision, CLI_PACKAGE } from '../../packages/bootstrap/payload.mjs';
import { artifactName, checkReleaseTag, cliIntegrity, verifyCliArchive } from '../release.mjs';
import { verifyMainHead } from './github.mjs';
import { compareVersion, owner, repository, version } from './identity.mjs';

const registry = 'https://registry.npmjs.org';

export function npmRun(env = process.env) {
  if (env.CAMP_NPM_RELEASE_ENABLED !== 'true' || env.GITHUB_REPOSITORY !== repository
    || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main'
    || env.GITHUB_REF_PROTECTED !== 'true' || env.GITHUB_ACTOR !== owner || env.GITHUB_TRIGGERING_ACTOR !== owner
    || env.GITHUB_WORKFLOW_REF !== `${repository}/.github/workflows/release-npm.yml@refs/heads/main`) {
    throw new Error('npm publishing requires the enabled CLI workflow dispatched by the owner on protected main');
  }
  checkRevision(env.GITHUB_SHA);
  if (env.CAMP_NPM_VERSION !== version) throw new Error(`Expected CLI version ${version} from main`);
  checkReleaseTag(`v${version}`, version);
  return env.GITHUB_SHA;
}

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

async function publish(revision) {
  const firstToken = process.env.CAMP_FIRST_PUBLISH_TOKEN;
  delete process.env.CAMP_FIRST_PUBLISH_TOKEN;
  delete process.env.NODE_AUTH_TOKEN;
  const cli = join('dist', artifactName(version, 'cli'));
  await verifyCliArchive(cli, revision);
  const digest = await cliIntegrity(cli);
  const pkg = await registryPackage();
  if (checkNpm(pkg, digest)) return;
  const env = { ...process.env };
  if (!pkg) {
    if (env.CAMP_FIRST_VERSION !== version || !firstToken) {
      throw new Error('First npm publication has not been provisioned for this version');
    }
    env.NODE_AUTH_TOKEN = firstToken;
  }
  execFileSync('npm', ['publish', cli, '--registry', registry, '--access', 'public', '--tag', 'latest',
    '--provenance', '--ignore-scripts'], { env, stdio: 'inherit', timeout: 180_000 });
  for (let attempt = 0; attempt < 12; attempt++) {
    if (checkNpm(await registryPackage(), digest)) return;
    await delay(5000);
  }
  throw new Error('Cannot confirm npm publication; check the registry before resuming');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const revision = npmRun();
  if (process.argv[2] === 'guard') await verifyMainHead(revision);
  else if (process.argv[2] === 'publish') await publish(revision);
  else throw new Error('Expected npm workflow operation: guard or publish');
}
