import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import manifest from '../../package.json' with { type: 'json' };
import { githubEnvironment } from '../../auth.mjs';
import { ProxyError, readGatewayKey, writePrivate } from '../../state.mjs';
import { callCamp } from '../control-client/index.mjs';
import { withStartupLock } from '../server/control.mjs';
import { activeRuntime, packaged, previousRuntime, runtimeRoot, stageRuntime, switchRuntime } from './managed.mjs';
import { compareVersion, isProductionVersion } from './payload.mjs';
import { portInUse, serviceStatus, startPreparedRuntime, stopService } from './service.mjs';

export async function backupServiceState(directory, port) {
  await readGatewayKey(directory);
  const id = randomUUID();
  const base = join(directory, 'service-backups');
  await mkdir(base, { recursive: true, mode: 0o700 });
  if (!(await lstat(base)).isDirectory()) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  const destination = join(base, id);
  await mkdir(destination, { mode: 0o700 });
  for (const name of ['proxy.key', 'vscode.key', 'provider-accounts.json', 'github-account.json',
    'm365-accounts.json', 'm365-account.json', 'agnes-accounts.json', 'client-hub.json', 'usage-daily.json',
    'antigravity-app.json', 'antigravity-cli.json', `antigravity-https-${port}/identity.json`]) {
    const path = join(directory, name);
    let info;
    try {
      if (name.includes('/') && !(await lstat(dirname(path))).isDirectory()) throw new ProxyError('RUNTIME_BACKUP_FAILED', 409);
      info = await lstat(path);
    }
    catch (error) { if (error.code === 'ENOENT' && name !== 'proxy.key') continue; throw error; }
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new ProxyError('RUNTIME_BACKUP_FAILED', 409);
    const target = join(destination, name);
    if (name.includes('/')) await mkdir(join(destination, `antigravity-https-${port}`), { mode: 0o700 });
    await writePrivate(target, await readFile(path), { exclusive: true });
  }
  return id;
}

function identity({ version, revision, payloadSha256 }) {
  return { version, revision, payloadSha256 };
}

export function preventDowngrade(active) {
  if (!isProductionVersion(active.version) || !isProductionVersion(manifest.version)) {
    throw new ProxyError('RUNTIME_INCOMPATIBLE', 409);
  }
  if (compareVersion(manifest.version, active.version) < 0) throw new ProxyError('RUNTIME_DOWNGRADE', 409);
}

async function inspectRepair(options) {
  if (!packaged) throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  const { directory } = options;
  if ((await serviceStatus(options)).status !== 'stopped') throw new ProxyError('RUNTIME_REPAIR_REQUIRES_STOP', 409);
  let root;
  try { root = await runtimeRoot(directory, options); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('RUNTIME_NOT_CONFIGURED', 409);
    throw error;
  }
  const active = await activeRuntime(root, directory, { metadataOnly: true });
  if (!active) throw new ProxyError('RUNTIME_NOT_CONFIGURED', 409);
  preventDowngrade(active);
  if (options.port && options.port !== active.port) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
  if (await portInUse(active.port)) throw new ProxyError('SERVER_PORT_IN_USE', 503);
  const plan = { action: 'repair', port: active.port, from: identity(active), to: identity({ ...manifest, ...manifest.camp }) };
  const planId = createHash('sha256').update(JSON.stringify([basename(root), basename(active.slot), plan])).digest('hex');
  return { root, active, plan: { ...plan, planId } };
}

export async function planRuntimeRepair(options) {
  return (await inspectRepair(options)).plan;
}

export async function repairRuntime(options, planId) {
  if (!planId) throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
  return withStartupLock(options.directory, async () => {
    const { root, active, plan } = await inspectRepair(options);
    if (planId !== plan.planId) throw new ProxyError('RUNTIME_PLAN_CHANGED', 409);
    const candidate = await replaceStoppedRuntime(options, root, active, true);
    return { outcome: 'repaired', version: candidate.version, port: plan.port };
  });
}

export async function replaceStoppedRuntime(options, root, active, repair = false) {
  preventDowngrade(active);
  const candidate = await stageRuntime(root, options.directory, active.port, { repair });
  const env = githubEnvironment(options.env);
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  try {
    const { stdout } = await promisify(execFile)(candidate.node, [candidate.launcher, '--check'],
      { cwd: candidate.slot, env, windowsHide: true, timeout: 30_000 });
    const verified = JSON.parse(stdout);
    if (verified.payloadSha256 !== manifest.camp.payloadSha256 || verified.port !== active.port) throw new Error('Unexpected payload');
  } catch {
    throw new ProxyError('RUNTIME_REPAIR_FAILED', 409);
  }
  if (!repair) await backupServiceState(options.directory, active.port);
  await switchRuntime(root, active, candidate, async () => {
    if ((await serviceStatus(options)).status !== 'stopped' || await portInUse(active.port)) {
      throw new ProxyError('RUNTIME_REPAIR_REQUIRES_STOP', 409);
    }
  }, { repair });
  return candidate;
}

export function verifyRunningRuntime(running, active) {
  if (!active || running.version !== active.version || Number(new URL(running.url).port) !== active.port
    || running.protocol !== active.protocol || running.stateFormat !== active.stateFormat
    || running.payloadSha256 !== active.payloadSha256 || running.revision !== active.revision) {
    throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
  }
}

async function inspectChange(options, rollback) {
  if (!packaged) throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  const running = await serviceStatus(options);
  if (running.status !== 'running') throw new ProxyError('SERVER_NOT_RUNNING', 503);
  const root = await runtimeRoot(options.directory, options);
  const active = await activeRuntime(root, options.directory);
  verifyRunningRuntime(running, active);
  if (!rollback) preventDowngrade(active);
  const previous = rollback ? await previousRuntime(root, active) : null;
  const target = previous ?? { version: manifest.version, ...manifest.camp };
  const plan = { action: rollback ? 'rollback' : 'update', port: active.port, instanceId: running.instanceId,
    from: identity(active), to: identity(target), unchanged: active.version === target.version
      && active.revision === target.revision && active.payloadSha256 === target.payloadSha256 };
  const planId = createHash('sha256').update(JSON.stringify([basename(root), basename(active.slot), plan])).digest('hex');
  return { plan: { ...plan, planId }, root, active, previous };
}

export async function planRuntimeChange(options, rollback = false) {
  return (await inspectChange(options, rollback)).plan;
}

export async function activateCandidate(directory, instanceId) {
  try {
    await callCamp('server.activate', { instanceId, confirm: true }, { directory, timeout: 10_000 });
  } catch (error) {
    // A lost acknowledgement is not a reason to replay activation or stop an already promoted instance.
    const current = await serviceStatus({ directory });
    if (current.status !== 'running' || current.instanceId !== instanceId) throw error;
  }
}

export async function applyRuntimeChange(options, planId, rollback = false) {
  const { directory } = options;
  if (!planId) throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
  return withStartupLock(directory, async () => {
    const { plan, root, active, previous } = await inspectChange(options, rollback);
    if (planId !== plan.planId) throw new ProxyError('RUNTIME_PLAN_CHANGED', 409);
    if (plan.unchanged) return { outcome: 'unchanged', version: active.version };
    const candidate = previous ?? await stageRuntime(root, directory, plan.port);
    if (JSON.stringify(identity(candidate)) !== JSON.stringify(plan.to)) throw new ProxyError('RUNTIME_PLAN_CHANGED', 409);
    await stopService({ directory, port: plan.port, instanceId: plan.instanceId, confirm: true, requireRunning: true, waitForExit: true });
    return activateReplacement(options, root, active, candidate);
  });
}

export async function activateReplacement(options, root, active, candidate, original = { root, active }) {
  const { directory } = options;
  const { port } = original.active;
  let next;
  let backupId;
  try {
    // After a desktop update the new payload is only available once the app has reopened.
    candidate ??= await stageRuntime(root, directory, port);
    if (candidate.slot === active?.slot) return await startPreparedRuntime(root, active, options, false);
    if (active) backupId = await backupServiceState(directory, port);
    next = await startPreparedRuntime(root, candidate, options);
    await switchRuntime(root, active, candidate, () => activateCandidate(directory, next.instanceId));
    return { outcome: 'activated', version: candidate.version, instanceId: next.instanceId, port, backupId };
  } catch (error) {
    try {
      const selected = await activeRuntime(root, directory);
      if (selected?.slot !== active?.slot) throw new ProxyError('RUNTIME_SWITCH_INTERRUPTED', 409);
      const live = await serviceStatus({ directory });
      if (live.status !== 'stopped') {
        if (live.instanceId !== next?.instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
        await stopService({ directory, instanceId: next.instanceId, confirm: true, waitForExit: true });
      }
      await startPreparedRuntime(original.root, original.active, options, false);
    } catch (recovery) {
      throw Object.assign(new ProxyError('RUNTIME_RECOVERY_REQUIRED', 503),
        { result: { backupId, reason: recovery instanceof ProxyError ? recovery.code : 'SERVER_START_FAILED' } });
    }
    throw Object.assign(new ProxyError('RUNTIME_ROLLED_BACK', 409),
      { result: { backupId, reason: error instanceof ProxyError ? error.code : 'RUNTIME_SWITCH_FAILED' } });
  }
}
