import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { githubEnvironment } from '../../auth.mjs';
import { ProxyError, stateDirectory } from '../../state.mjs';
import { callCamp } from '../control-client/index.mjs';
import { withStartupLock } from '../server/control.mjs';
import { activeRuntime, linkRuntime, packaged, runtimeRoot, stageRuntime } from './managed.mjs';
import { startupAdapter } from './startup.mjs';

const entry = fileURLToPath(new URL('../../cli.mjs', import.meta.url));

export async function serviceStatus(options = {}) {
  try {
    const info = await callCamp('server.info', {}, { timeout: 3000, ...options });
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) throw new ProxyError('CONTROL_IDENTITY_INVALID', 403);
    if (options.port && Number(new URL(info.url).port) !== options.port) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
    return { ...info, status: info.closing ? 'stopping' : info.pendingActivation ? 'validating' : 'running' };
  } catch (error) {
    if (error.code !== 'SERVER_NOT_RUNNING') throw error;
    return { status: 'stopped' };
  }
}

export async function portInUse(port) {
  const socket = createConnection({ host: '127.0.0.1', port });
  socket.setTimeout(2000, () => socket.destroy(new ProxyError('SERVER_PORT_UNKNOWN', 503)));
  try {
    await once(socket, 'connect');
    return true;
  } catch (error) {
    if (error.code === 'ECONNREFUSED') return false;
    throw error;
  } finally { socket.destroy(); }
}

async function launch({ directory, port, runtime, validate }) {
  const env = githubEnvironment();
  for (const key of Object.keys(env)) {
    if (/^(GATEWAY_API_KEY|NODE_OPTIONS|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|ROCKFOX_CAMP_HOME)$/i.test(key)) delete env[key];
  }
  env.ROCKFOX_CAMP_HOME = resolve(directory);
  const args = runtime ? [runtime.launcher, ...(validate ? ['--candidate'] : [])] : [entry, 'serve', '--port', String(port)];
  const child = spawn(runtime?.node ?? process.execPath, args, {
    detached: true, windowsHide: true, stdio: 'ignore', env, cwd: runtime?.slot,
  });
  await once(child, 'spawn');
  child.unref();
  return child;
}

export async function startService({ directory = stateDirectory(), port, launchServer = launch, home, env } = {}) {
  const current = await serviceStatus({ directory, port });
  if (current.status === 'running') return { ...current, reused: true };
  if (current.status === 'stopping') throw new ProxyError('SERVER_BUSY', 409);
  return withStartupLock(directory, async () => {
    const latest = await serviceStatus({ directory, port });
    if (latest.status === 'running') return { ...latest, reused: true };
    if (latest.status !== 'stopped') throw new ProxyError('SERVER_BUSY', 409);
    const root = packaged ? await runtimeRoot(directory, { home, env }) : null;
    const active = root && await activeRuntime(root, directory);
    if (root && !active && launchServer === launch && ['win32', 'darwin'].includes(process.platform)) {
      const record = await startupAdapter(root, { directory, home, env }).read();
      if (record.kind === 'managed') throw new ProxyError('RUNTIME_DAMAGED', 409);
      if (record.kind === 'unverified') throw new ProxyError('STARTUP_UNVERIFIED', 409);
    }
    if (active && port && port !== active.port) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
    const target = port ?? active?.port ?? 18189;
    return startAtPort({ directory, root, active, target, launchServer });
  });
}

async function startAtPort({ directory, root, active, target, launchServer, validate = false }) {
  if (!Number.isInteger(target) || target < 1 || target > 65535) throw new ProxyError('INVALID_PORT', 400);
  // A legacy instance may occupy the port but have no authenticated control channel.
  // Never send it a key or attempt to stop it.
  const occupied = await portInUse(target);
  const runtime = root && !occupied ? active ?? await stageRuntime(root, directory, target) : null;
  const first = runtime && !active;
  if (first) await linkRuntime(root, runtime.slot);
  try {
    const child = occupied ? null : await launchServer({ directory, port: target, runtime, validate });
    const result = await waitForService(directory, target, child, occupied, validate);
    if (!result.reused && runtime && (result.version !== runtime.version || result.payloadSha256 !== runtime.payloadSha256
      || result.revision !== runtime.revision || result.stateFormat !== runtime.stateFormat)) {
      throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
    }
    return result;
  } catch (error) {
    if (first && await realpath(join(root, 'current')) === await realpath(runtime.slot)) await unlink(join(root, 'current'));
    throw error;
  }
}

export async function startPreparedRuntime(root, runtime, { launchServer = launch } = {}, validate = true) {
  const result = await startAtPort({ directory: runtime.directory, root, active: runtime, target: runtime.port, launchServer, validate });
  if (result.reused || result.status !== (validate ? 'validating' : 'running')) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  return result;
}

async function waitForService(directory, target, child, occupied, validate) {
  const started = Date.now();
  const deadline = started + (occupied ? 2500 : validate ? 90_000 : 20_000);
  do {
    await delay(100);
    try {
      const next = await serviceStatus({ directory, port: target });
      if (next.status === 'running' || (validate && next.status === 'validating')) {
        return { ...next, reused: next.pid !== child?.pid };
      }
    } catch (error) {
      // The control descriptor can be visible before its private writer exits and publish() finishes.
      if (!child || !(error instanceof ProxyError) || error.code !== 'SERVER_NOT_READY') throw error;
    }
    if (child?.exitCode != null && Date.now() - started > 3000) break;
  } while (Date.now() < deadline);
  throw new ProxyError(occupied ? 'SERVER_PORT_IN_USE' : 'SERVER_START_FAILED', 503);
}

function processExited(pid) {
  // Signal 0 only checks liveness. Never signal or terminate a process based on a port or PID.
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return true;
    throw new ProxyError('SERVER_STOP_UNVERIFIED', 503);
  }
  return false;
}

export async function stopService({ directory = stateDirectory(), port, instanceId, confirm, requireRunning = false,
  waitForExit = false } = {}) {
  const current = await serviceStatus({ directory, port });
  if (requireRunning && current.status !== 'running') throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  if (current.status === 'stopped') return current;
  if (!instanceId || current.instanceId !== instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  if (waitForExit && (!Number.isSafeInteger(current.pid) || current.pid < 1)) {
    throw new ProxyError('CONTROL_IDENTITY_INVALID', 403);
  }
  await callCamp('server.stop', { instanceId, confirm }, { directory });
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    await delay(100);
    const next = await serviceStatus({ directory, port });
    if (next.status === 'stopped') {
      if (!waitForExit) return next;
      // An embedded server closes its control endpoint without exiting the host process.
      if (current.pid !== process.pid && !processExited(current.pid)) continue;
      if (await portInUse(Number(new URL(current.url).port))) throw new ProxyError('SERVER_PORT_IN_USE', 503);
      return next;
    }
    if (next.instanceId !== instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  }
  throw new ProxyError('SERVER_STOP_TIMEOUT', 504);
}

export async function restartService(options) {
  const current = await serviceStatus(options);
  if (current.status !== 'running') throw new ProxyError('SERVER_NOT_RUNNING', 409);
  const target = Number(new URL(current.url).port);
  const directory = options.directory ?? stateDirectory();
  return withStartupLock(directory, async () => {
    const root = packaged ? await runtimeRoot(directory, options) : null;
    const active = root && await activeRuntime(root, directory);
    if (active && active.port !== target) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
    if (active && (current.payloadSha256 !== active.payloadSha256 || current.revision !== active.revision)) {
      throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
    }
    await stopService({ ...options, requireRunning: true, waitForExit: true });
    return startAtPort({ directory, root, active, target, launchServer: options.launchServer ?? launch });
  });
}
