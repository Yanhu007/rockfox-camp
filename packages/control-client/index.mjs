import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { ProxyError, stateDirectory } from '../../state.mjs';
import { CONTROL_VERSION } from '../contracts/operations.mjs';

export const CONTROL_FILE = 'camp-control.json';
export const MAX_REQUEST = 64 * 1024;
const MAX_REPLY = 32 * 1024 * 1024;

export async function stateId(directory) {
  const root = await realpath(directory);
  return createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 32);
}

export async function controlPath(directory) {
  const id = await stateId(directory);
  // Keep Unix socket names below the macOS limit, even for a long home path.
  return process.platform === 'win32' ? `\\\\.\\pipe\\rockfox-camp-${id}` : `/tmp/rockfox-camp-${process.getuid()}-${id}/control.sock`;
}

async function descriptor(directory) {
  const path = join(directory, CONTROL_FILE);
  const info = await lstat(path);
  if (!info.isFile() || info.size > 8192
    || (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new ProxyError('CONTROL_IDENTITY_INVALID', 403);
  }
  const data = JSON.parse(await readFile(path, 'utf8'));
  if (data?.version !== CONTROL_VERSION) throw new ProxyError('CONTROL_VERSION_MISMATCH', 409);
  if (!/^[\w-]{43}$/.test(data.token) || typeof data.cert !== 'string' || !data.cert.startsWith('-----BEGIN CERTIFICATE-----')) {
    throw new ProxyError('CONTROL_IDENTITY_INVALID', 403);
  }
  return data;
}

export async function callCamp(operation, input = {}, { directory = stateDirectory(), timeout = 130_000, signal } = {}) {
  const payload = JSON.stringify({ version: CONTROL_VERSION, operation, input });
  if (Buffer.byteLength(payload) > MAX_REQUEST) throw new ProxyError('CONTROL_REQUEST_TOO_LARGE', 413);
  try {
    const { token, cert } = await descriptor(directory);
    const socketPath = await controlPath(directory);
    const deadline = AbortSignal.timeout(timeout);
    const result = await new Promise((resolve, reject) => {
      // A separate per-boot trust anchor prevents sending management credentials to an unrelated listener.
      const req = request({
        socketPath, hostname: '127.0.0.1', path: '/control', method: 'POST', agent: false,
        ca: cert, rejectUnauthorized: true, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      }, res => {
        let bytes = 0;
        const chunks = [];
        res.on('error', reject);
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > MAX_REPLY) res.destroy(new ProxyError('CONTROL_REPLY_TOO_LARGE', 502));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new ProxyError('CONTROL_INVALID_REPLY', 502)); }
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
    if (result?.version !== CONTROL_VERSION) throw new ProxyError('CONTROL_VERSION_MISMATCH', 409);
    if (result.error) {
      const { code, status, requestId, phase } = result.error;
      throw Object.assign(new ProxyError(code, status), { requestId, phase });
    }
    if (!Object.hasOwn(result, 'data')) throw new ProxyError('CONTROL_INVALID_REPLY', 502);
    return result.data;
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') throw new ProxyError('SERVER_NOT_RUNNING', 503);
    if (error.name === 'AbortError') throw new ProxyError(signal?.aborted ? 'CONTROL_CANCELLED' : 'CONTROL_TIMEOUT', 504);
    throw new ProxyError('CONTROL_CONNECTION_FAILED', 503);
  }
}
