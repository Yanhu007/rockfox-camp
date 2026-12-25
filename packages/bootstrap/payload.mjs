import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CONTROL_VERSION, STATE_FORMAT } from '../contracts/operations.mjs';

export const CLI_PACKAGE = 'rockfox-camp-cli';
export const WINDOWS_LAUNCHER = 'start-camp-server.vbs';

export function isProductionVersion(value) {
  return typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
}

export function compareVersion(left, right) {
  if (!isProductionVersion(left) || !isProductionVersion(right)) throw new TypeError('Expected two production versions');
  const a = left.split('.').map(BigInt);
  const b = right.split('.').map(BigInt);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export async function moveRuntime(from, to) {
  // Windows can briefly retain open handles to freshly copied native dependencies.
  for (let attempt = 0; ; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || attempt === 5) throw error;
      await delay(150 * (attempt + 1));
    }
  }
}

export function isPayloadFile(path) {
  return typeof path === 'string' && path !== 'build.mjs'
    && (['LICENSE', 'README.md', 'docs/cli.md', WINDOWS_LAUNCHER].includes(path)
      || /^(?:(?:packages\/[\w-]+|apps\/cli)\/)?[\w-]+\.mjs$/.test(path)
      || /^admin\/(?:modules\/)?[\w-]+\.(?:js|html|css|svg)$/.test(path));
}

export async function sha256(path) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function checkRevision(revision) {
  if (typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
    throw new Error('Expected a full source revision');
  }
}

export async function describePayload(directory, files, revision) {
  if (revision !== null) checkRevision(revision);
  if (!Array.isArray(files) || !files.every(isPayloadFile)
    || new Set(files.map(path => path.toLowerCase())).size !== files.length
    || !['cli.mjs', 'server.mjs', 'admin/index.html', 'admin/app.js', 'packages/server/runtime.mjs',
      'packages/contracts/operations.mjs', 'packages/bootstrap/launcher.mjs', WINDOWS_LAUNCHER,
      'broker-worker.mjs', 'LICENSE'].every(path => files.includes(path))) {
    throw new Error('Invalid Camp payload inventory');
  }
  const sorted = [...files].sort();
  const digest = createHash('sha256');
  for (const path of sorted) {
    digest.update(`${path}\0${await sha256(join(directory, path))}\n`);
  }
  return { revision, protocol: CONTROL_VERSION, stateFormat: STATE_FORMAT,
    payloadSha256: digest.digest('hex'), files: sorted };
}

export async function verifyPayload(directory, version, revision) {
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (pkg.name !== CLI_PACKAGE || pkg.version !== version || pkg.private || pkg.scripts
    || pkg.bin?.['rockfox-camp'] !== 'cli.mjs' || Object.keys(pkg.bin).length !== 1
    || pkg.camp?.protocol !== CONTROL_VERSION || pkg.camp.stateFormat !== STATE_FORMAT
    || (revision !== undefined && pkg.camp.revision !== revision)) {
    throw new Error('Incompatible Camp package');
  }
  const actual = await describePayload(directory, pkg.camp.files, pkg.camp.revision);
  if (actual.payloadSha256 !== pkg.camp.payloadSha256) throw new Error('Camp payload digest mismatch');
  return actual;
}
