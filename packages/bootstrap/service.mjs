import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { githubEnvironment } from '../../auth.mjs';
import { ProxyError, stateDirectory } from '../../state.mjs';
import { callCamp } from '../control-client/index.mjs';

const entry = fileURLToPath(new URL('../../cli.mjs', import.meta.url));

export async function serviceStatus(options = {}) {
  try {
    const info = await callCamp('server.info', {}, { timeout: 3000, ...options });
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) throw new ProxyError('CONTROL_IDENTITY_INVALID', 403);
    if (options.port && Number(new URL(info.url).port) !== options.port) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
    return { ...info, status: info.closing ? 'stopping' : 'running' };
  } catch (error) {
    if (error.code !== 'SERVER_NOT_RUNNING') throw error;
    return { status: 'stopped' };
  }
}

async function portInUse(port) {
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

async function launch({ directory, port }) {
  const env = githubEnvironment();
  delete env.GATEWAY_API_KEY;
  env.COPILOT_PROXY_HOME = resolve(directory);
  const child = spawn(process.execPath, [entry, 'serve', '--port', String(port)], {
    detached: true, windowsHide: true, stdio: 'ignore', env,
  });
  await once(child, 'spawn');
  child.unref();
  return child;
}

export async function startService({ directory = stateDirectory(), port, launchServer = launch } = {}) {
  const current = await serviceStatus({ directory, port });
  if (current.status === 'running') return { ...current, reused: true };
  if (current.status === 'stopping') throw new ProxyError('SERVER_BUSY', 409);
  const target = port ?? 18189;
  if (!Number.isInteger(target) || target < 1 || target > 65535) throw new ProxyError('INVALID_PORT', 400);
  // A legacy instance may occupy the port but have no authenticated control channel.
  // Never send it a key or attempt to stop it.
  const occupied = await portInUse(target);
  const child = occupied ? null : await launchServer({ directory, port: target });
  const started = Date.now();
  const deadline = started + (occupied ? 2500 : 20_000);
  do {
    await delay(100);
    const next = await serviceStatus({ directory, port: target });
    if (next.status === 'running') return { ...next, reused: next.pid !== child?.pid };
    if (child?.exitCode != null && Date.now() - started > 3000) break;
  } while (Date.now() < deadline);
  throw new ProxyError(occupied ? 'SERVER_PORT_IN_USE' : 'SERVER_START_FAILED', 503);
}

export async function stopService({ directory = stateDirectory(), port, instanceId, confirm } = {}) {
  const current = await serviceStatus({ directory, port });
  if (current.status === 'stopped') return current;
  if (!instanceId || current.instanceId !== instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  await callCamp('server.stop', { instanceId, confirm }, { directory });
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    await delay(100);
    const next = await serviceStatus({ directory, port });
    if (next.status === 'stopped') return next;
    if (next.instanceId !== instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  }
  throw new ProxyError('SERVER_STOP_TIMEOUT', 504);
}

export async function restartService(options) {
  const current = await serviceStatus(options);
  if (current.status !== 'running') throw new ProxyError('SERVER_NOT_RUNNING', 409);
  await stopService(options);
  return startService({ ...options, port: Number(new URL(current.url).port) });
}
