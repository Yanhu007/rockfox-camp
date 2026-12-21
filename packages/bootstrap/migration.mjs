import { createHash } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import manifest from '../../package.json' with { type: 'json' };
import { ProxyError, writePrivate } from '../../state.mjs';
import { withStartupLock } from '../server/control.mjs';
import { activeRuntime, linkRuntime, packaged, runtimeRoot, stageRuntime } from './managed.mjs';
import { portInUse, serviceStatus, startPreparedRuntime, stopService } from './service.mjs';
import { startupAdapter } from './startup.mjs';
import { activateCandidate, backupServiceState } from './transition.mjs';

async function inspect(options) {
  let root;
  try { root = await runtimeRoot(options.directory, options); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('RUNTIME_NOT_CONFIGURED', 409);
    throw error;
  }
  const adapter = options.registration ?? startupAdapter(root, options);
  const record = await adapter.read();
  const active = await activeRuntime(root, options.directory);
  return { root, active, adapter, record };
}

export async function startupStatus(options) {
  const { record, active } = await inspect(options);
  return { kind: record.kind, enabled: record.enabled, busy: record.busy, port: record.port ?? active?.port,
    managed: Boolean(active) };
}

export async function setServiceStartup(options, enabled, confirm) {
  if (confirm !== true) throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
  if (typeof enabled !== 'boolean') throw new ProxyError('INVALID_ARGUMENT', 400);
  if (!packaged) throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  return withStartupLock(options.directory, async () => {
    const { active, adapter, record } = await inspect(options);
    if (record.kind === 'legacy') throw new ProxyError('LEGACY_MIGRATION_REQUIRED', 409);
    if (record.kind === 'unverified') throw new ProxyError('STARTUP_UNVERIFIED', 409);
    if (enabled && !active) throw new ProxyError('RUNTIME_NOT_CONFIGURED', 409);
    if (enabled === record.enabled) return { enabled, changed: false };
    await adapter.write(record, enabled ? 'enable' : 'disable');
    const checked = await adapter.read();
    if (checked.enabled !== enabled || !['none', 'managed'].includes(checked.kind)) throw new ProxyError('STARTUP_CHANGE_FAILED', 409);
    return { enabled, changed: true };
  });
}

async function migration(options) {
  if (!packaged) throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  const { directory } = options;
  const found = await inspect(options);
  const { root, record, active } = found;
  if (record.kind === 'unverified') throw new ProxyError('STARTUP_UNVERIFIED', 409);
  if (record.kind !== 'legacy') throw new ProxyError('LEGACY_STARTUP_NOT_FOUND', 409);
  const { port, enabled } = record;
  if ((options.port && port !== options.port) || (active && active.port !== port)) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
  if (record.busy || (await serviceStatus({ directory })).status !== 'stopped' || await portInUse(port)) {
    throw new ProxyError('LEGACY_STARTUP_BUSY', 409);
  }
  const target = active ?? { ...manifest.camp, version: manifest.version };
  const plan = { port, enabled, version: target.version, revision: target.revision, payloadSha256: target.payloadSha256 };
  const planId = createHash('sha256').update(JSON.stringify([
    'migrate', basename(root), record.stamp, record.supervisorHash, active && basename(active.slot), plan,
  ])).digest('hex');
  return { ...found, plan: { ...plan, planId } };
}

export async function planMigration(options) {
  return (await migration(options)).plan;
}

export async function migrateStartup(options, planId) {
  if (!planId) throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
  const { directory } = options;
  return withStartupLock(directory, async () => {
    const { root, adapter, record, active, plan } = await migration(options);
    if (plan.planId !== planId) throw new ProxyError('RUNTIME_PLAN_CHANGED', 409);
    const candidate = active ?? await stageRuntime(root, directory, plan.port);
    const backupId = await backupServiceState(directory, plan.port);
    const backup = join(directory, 'service-backups', backupId, 'login-startup');
    await writePrivate(backup, record.backup, { exclusive: true });
    let next;
    let linked = false;
    let replacement;
    try {
      next = await startPreparedRuntime(root, candidate, options);
      if (!active) {
        await linkRuntime(root, candidate.slot);
        linked = true;
      }
      const latest = await adapter.read();
      if (latest.busy || latest.stamp !== record.stamp || latest.supervisorHash !== record.supervisorHash) {
        throw new ProxyError('STARTUP_CHANGED', 409);
      }
      await adapter.write(record, 'migrate');
      replacement = await adapter.read();
      if (replacement.kind !== 'managed' || replacement.enabled !== record.enabled) throw new ProxyError('STARTUP_CHANGED', 409);
      await activateCandidate(directory, next.instanceId);
      return { outcome: 'migrated', version: candidate.version, port: plan.port, enabled: plan.enabled, backupId };
    } catch (error) {
      try {
        if (next) await stopService({ directory, instanceId: next.instanceId, confirm: true });
        const current = await adapter.read();
        if (current.stamp !== record.stamp) {
          if (current.kind !== 'managed' || current.stamp !== replacement?.stamp) throw new ProxyError('STARTUP_CHANGED', 409);
          await adapter.write(current, 'restore', record);
          const restored = await adapter.read();
          if (restored.kind !== 'legacy' || restored.enabled !== record.enabled || restored.port !== plan.port) {
            throw new ProxyError('STARTUP_CHANGED', 409);
          }
        }
        if (linked) {
          const link = join(root, 'current');
          if (await realpath(link) !== await realpath(candidate.slot)) throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
          await unlink(link);
        }
      } catch (recovery) {
        throw Object.assign(new ProxyError('RUNTIME_RECOVERY_REQUIRED', 503),
          { result: { backupId, reason: recovery instanceof ProxyError ? recovery.code : 'STARTUP_RESTORE_FAILED' } });
      }
      throw Object.assign(new ProxyError('MIGRATION_NOT_APPLIED', 409),
        { result: { backupId, reason: error instanceof ProxyError ? error.code : 'STARTUP_CHANGE_FAILED' } });
    }
  });
}
