import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdir, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:https';
import { connect, createServer as createLock } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLoopbackCertificate } from '../../antigravity.mjs';
import { ProxyError, writePrivate } from '../../state.mjs';
import { CONTROL_FILE, controlPath, MAX_REQUEST } from '../control-client/index.mjs';
import { CONTROL_VERSION, STATE_FORMAT, operations } from '../contracts/operations.mjs';
import manifest from '../../package.json' with { type: 'json' };

async function prepareUnixSocket(path) {
  const parent = dirname(path);
  await mkdir(parent, { mode: 0o700, recursive: true });
  const root = await lstat(parent);
  if (!root.isDirectory() || root.uid !== process.getuid() || (root.mode & 0o077)) {
    throw new ProxyError('CONTROL_DIRECTORY_UNSAFE', 403);
  }
  let existing;
  try { existing = await lstat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!existing.isSocket() || existing.uid !== BigInt(process.getuid())) throw new ProxyError('CONTROL_DIRECTORY_UNSAFE', 403);
  const probe = connect(path);
  probe.setTimeout(2000, () => probe.destroy(new ProxyError('SERVER_ALREADY_RUNNING', 409)));
  try {
    await once(probe, 'connect');
    throw new ProxyError('SERVER_ALREADY_RUNNING', 409);
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
    // Only reclaim the refused socket we actually probed, never a replacement.
    let current;
    try { current = await lstat(path, { bigint: true }); }
    catch (cause) { if (cause.code === 'ENOENT') return; throw cause; }
    if (current.ino !== existing.ino || current.dev !== existing.dev || current.ctimeNs !== existing.ctimeNs) {
      throw new ProxyError('SERVER_ALREADY_RUNNING', 409);
    }
    try { await unlink(path); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
  } finally { probe.destroy(); }
}

async function listenExclusive(server, path) {
  if (process.platform !== 'win32') await prepareUnixSocket(path);
  try {
    server.listen({ path, exclusive: true });
    await once(server, 'listening');
    if (process.platform !== 'win32') await chmod(path, 0o600);
  } catch (error) {
    if (server.listening) server.close();
    if (error.code === 'EADDRINUSE') throw new ProxyError('SERVER_ALREADY_RUNNING', 409);
    throw error;
  }
}

async function removeEmptyParent(path) {
  if (process.platform === 'win32') return;
  try { await rmdir(dirname(path)); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
}

export async function withStartupLock(directory, run) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = `${await controlPath(directory)}-start`;
  const lock = createLock(socket => socket.destroy());
  const deadline = Date.now() + 45_000;
  for (;;) {
    try { await listenExclusive(lock, path); break; }
    catch (error) {
      if (!['SERVER_ALREADY_RUNNING', 'ENOENT'].includes(error.code)) throw error;
      if (Date.now() >= deadline) throw new ProxyError('SERVER_START_TIMEOUT', 504);
      await delay(150);
    }
  }
  try { return await run(); }
  finally {
    const closed = once(lock, 'close');
    lock.close();
    await closed;
    await removeEmptyParent(path);
  }
}

async function readOperation(req, token) {
  const provided = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) throw new ProxyError('CONTROL_UNAUTHORIZED', 403);
  if (req.method !== 'POST' || req.url !== '/control' || req.headers['content-type'] !== 'application/json') {
    throw new ProxyError('CONTROL_BAD_REQUEST', 400);
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST) throw new ProxyError('CONTROL_REQUEST_TOO_LARGE', 413);
    chunks.push(chunk);
  }
  let request;
  try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ProxyError('CONTROL_BAD_REQUEST', 400); }
  if (request?.version !== CONTROL_VERSION) throw new ProxyError('CONTROL_VERSION_MISMATCH', 409);
  return request;
}

export async function acquireControl(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const socketPath = await controlPath(directory);
  const file = join(directory, CONTROL_FILE);
  const { key, cert } = await createLoopbackCertificate('CONTROL_TLS_FAILED');
  const token = randomBytes(32).toString('base64url');
  const instanceId = randomUUID();
  let gateway;
  const server = createServer({ key, cert, handshakeTimeout: 5000, requestTimeout: 10_000 }, async (req, res) => {
    const respond = (status, result) => {
      const json = JSON.stringify({ version: CONTROL_VERSION, ...result });
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(json);
    };
    try {
      const { operation, input } = await readOperation(req, token);
      if (!gateway) throw new ProxyError('SERVER_NOT_READY', 503);
      let data;
      if (operation === 'server.info') {
        data = { instanceId, protocol: CONTROL_VERSION, stateFormat: STATE_FORMAT, version: manifest.version,
          revision: manifest.camp?.revision ?? null, payloadSha256: manifest.camp?.payloadSha256 ?? null, url: gateway.url, pid: process.pid,
          ...gateway.activity(), operations: operations.filter(op => !op.legacy).map(op => op.id) };
      } else if (operation === 'server.activate') {
        if (input?.confirm !== true) throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
        if (input.instanceId !== instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
        gateway.activate();
        data = { instanceId, outcome: 'activated' };
      } else if (operation === 'server.stop') {
        if (input?.confirm !== true) throw new ProxyError('SERVER_STOP_CONFIRMATION_REQUIRED', 409);
        if (input.instanceId !== instanceId) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
        const close = gateway.beginStop();
        const finish = () => close().catch(() => {
          process.stderr.write('SHUTDOWN_FAILED\n');
          process.exitCode = 1;
        });
        res.once('close', finish);
        data = { outcome: 'stopping' };
      } else {
        data = await gateway.invoke(operation, input);
      }
      respond(200, { data });
    } catch (error) {
      const { code, status, phase, requestId } = error instanceof ProxyError
        ? error : new ProxyError('CONTROL_OPERATION_FAILED', 500);
      respond(status, { error: { code, status, phase, requestId } });
    }
  });
  server.maxConnections = 32;
  await listenExclusive(server, socketPath);
  return {
    async publish(instance) {
      // We hold the listener lock. Always create a fresh private file, never inherit an old DACL.
      try { await unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await writePrivate(file, JSON.stringify({ version: CONTROL_VERSION, token, cert }), { exclusive: true });
      gateway = instance;
    },
    async close() {
      try {
        if (gateway) await unlink(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally {
        gateway = null;
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
        await removeEmptyParent(socketPath);
      }
    },
  };
}
