import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import manifest from '../../package.json' with { type: 'json' };
import { productDirectory, ProxyError, stateDirectory } from '../../state.mjs';
import { runPowerShell } from '../../windows.mjs';
import { callCamp, stateId } from '../control-client/index.mjs';
import { withStartupLock } from '../server/control.mjs';
import { activeRuntime, packaged, runtimeRoot } from './managed.mjs';
import { portInUse, serviceStatus, startPreparedRuntime, stopService } from './service.mjs';
import { startupAdapter } from './startup.mjs';
import { activateReplacement, preventDowngrade, replaceStoppedRuntime, verifyRunningRuntime } from './transition.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const changed = () => new ProxyError('RUNTIME_PLAN_CHANGED', 409);

function checkIdle(info, active) {
  if (info.status !== 'running' || info.active || info.pending || info.installing || info.authorizing
    || info.syncing || info.changingClients) throw new ProxyError('SERVER_BUSY', 409);
  verifyRunningRuntime(info, active);
}

// Pre-0.1.4 servers cannot attest to their managed slot through service.startup.
async function executable(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new ProxyError('CONTROL_IDENTITY_INVALID', 403);
  if (process.platform === 'win32') {
    return runPowerShell(`
      $p = Get-Process -Id ([int]$env:CAMP_SERVICE_PID)
      if ($p.SessionId -eq (Get-Process -Id $PID).SessionId) { $p.Path }
    `, { vars: { CAMP_SERVICE_PID: String(pid) } });
  }
  const { stdout } = await promisify(execFile)('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=,comm='], { timeout: 5000 });
  const match = /^(\d+)\s+(.+)$/.exec(stdout.trim());
  if (!match || Number(match[1]) !== process.getuid()) throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
  return match[2];
}

function legacyDirectory({ env = process.env, home = homedir() }) {
  const base = process.platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming')
    : join(home, 'Library', 'Application Support');
  const directory = env.COPILOT_PROXY_HOME || join(base, 'copilot-llm-proxy');
  if (!isAbsolute(directory)) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  return directory;
}

async function withLegacy(options, current, resuming, run) {
  const { env = process.env, home = homedir(), processPath = executable } = options;
  const directory = legacyDirectory(options);
  let id;
  try { id = await stateId(directory); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('SERVER_PORT_IN_USE', 503);
    throw error;
  }
  if (id === basename(current.root)) throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
  const root = join(dirname(productDirectory(process.platform, env, home)), 'CampServer', id);
  return withStartupLock(directory, async () => {
    const info = await serviceStatus({ directory, port: current.port });
    if (!resuming && info.status === 'stopped') throw new ProxyError('SERVER_PORT_IN_USE', 503);
    if (resuming && info.status !== 'stopped') throw changed();
    const active = await activeRuntime(root, directory, { legacy: true });
    if (!active || (current.port && active.port !== current.port)) throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
    if (resuming && await portInUse(active.port)) throw new ProxyError('SERVER_PORT_IN_USE', 503);
    if (!resuming) {
      checkIdle(info, active);
      const path = await processPath(info.pid);
      if (!isAbsolute(path) || await realpath(path) !== await realpath(active.node)) {
        throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
      }
    }
    const old = options.legacyRegistration ?? startupAdapter(root, { ...options, directory: active.directory, legacy: true });
    const next = options.registration ?? startupAdapter(current.root, { ...options, directory: current.directory });
    const [before, after] = await Promise.all([old.read(), next.read()]);
    if (![before, after].every(record => ['none', 'managed'].includes(record.kind) && typeof record.enabled === 'boolean')
      || (!current.active && after.kind !== 'none')) throw new ProxyError('STARTUP_UNVERIFIED', 409);
    return run({ root, active, info, old, next, before, after });
  });
}

async function transferStartup({ old, next, before, after }) {
  if (!before.enabled) return;
  // Never disable the old login entry until the new service has passed activation.
  await old.write(before, 'disable');
  if ((await old.read()).enabled !== false) throw new ProxyError('STARTUP_CHANGE_FAILED', 409);
  if (!after.enabled) await next.write(after, 'enable');
  if ((await next.read()).enabled !== true) throw new ProxyError('STARTUP_CHANGE_FAILED', 409);
}

export async function desktopUpdate(action, proof, options = {}) {
  if (!packaged) throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  if (!['plan', 'suspend', 'resume', 'restore'].includes(action)) throw new ProxyError('INVALID_ARGUMENT', 400);
  if (action !== 'plan' && !proof) throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
  const resuming = action === 'resume' || action === 'restore';
  const directory = options.directory ?? stateDirectory(process.platform, options.env, options.home);
  return withStartupLock(directory, async () => {
    const root = await runtimeRoot(directory, options);
    const active = await activeRuntime(root, directory);
    const port = active?.port ?? options.port;
    const info = await serviceStatus({ directory, port });
    if (resuming && info.status !== 'stopped') throw changed();
    if (active && action !== 'restore') preventDowngrade(active);
    if (resuming && port && await portInUse(port)) throw new ProxyError('SERVER_PORT_IN_USE', 503);
    if (info.status !== 'stopped') {
      checkIdle(info, active);
      // A foreground serve can have the same payload as the managed service.
      const startup = await callCamp('service.startup', {}, { directory });
      if (startup.canChange !== true) throw new ProxyError(startup.issue || 'RUNTIME_NOT_CONFIGURED', 409);
    }

    async function handoff(legacy) {
      const original = legacy ?? { root, active, info };
      const running = resuming ? proof.startsWith('running:') : info.status === 'running';
      const mode = legacy ? 'legacy' : running ? 'running' : 'stopped';
      // Only the digest crosses the installer boundary. Re-derive all paths and commands locally.
      const binding = original.active ? `${mode}:${digest([mode, root, active?.slot, original.active.port,
        original.active.slot, legacy?.before.stamp, legacy?.before.enabled, legacy?.after.stamp, legacy?.after.enabled])}` : null;
      const unchanged = !legacy && active?.version === manifest.version && active.revision === manifest.camp.revision
        && active.payloadSha256 === manifest.camp.payloadSha256;
      if (!resuming) {
        const planId = digest([binding, original.info.instanceId, manifest.version, manifest.camp.payloadSha256]);
        if (action === 'plan') return { planId, binding, unchanged,
          legacyVersion: legacy?.active.version, transferStartup: legacy?.before.enabled };
        if (proof !== planId) throw changed();
        if (original.info.status === 'running') {
          await stopService({ directory: original.active.directory, port: original.active.port, instanceId: original.info.instanceId,
            confirm: true, requireRunning: true, waitForExit: true });
        }
        return;
      }
      if (proof !== binding) throw changed();
      const params = { ...options, directory };
      if (mode === 'stopped') {
        if (action === 'resume' && !unchanged) await replaceStoppedRuntime(params, root, active);
      } else if (action === 'restore' || unchanged) {
        await startPreparedRuntime(original.root, original.active, params, false);
      } else {
        await activateReplacement(params, root, active, undefined, original);
        if (legacy) await transferStartup(legacy);
      }
    }

    // With no current slot the authenticated old service may own a non-default port.
    let useLegacy = resuming && proof.startsWith('legacy:');
    if (!resuming && info.status === 'stopped') {
      const previous = !port && await serviceStatus({ directory: legacyDirectory(options) });
      useLegacy = (previous && previous.status !== 'stopped') || await portInUse(port ?? 18189);
    }
    if (useLegacy) {
      return withLegacy(options, { root, active, port, directory: await realpath(directory) }, resuming, handoff);
    }
    return handoff();
  });
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
  try {
    const data = await desktopUpdate(process.argv[2], process.argv[3]);
    console.log(JSON.stringify({ ok: true, data }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: error instanceof ProxyError ? error.code : 'RUNTIME_RECOVERY_REQUIRED' }));
    process.exitCode = 1;
  }
}
