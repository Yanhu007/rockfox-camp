import { hkdfSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { ProxyError, writePrivate } from './state.mjs';

const routes = {
  codex: ['/v1/responses', '/v1/responses/compact'],
  claude: ['/v1/messages', '/v1/messages/count_tokens'],
  vscode: ['/v1/responses', '/v1/messages', '/v1/chat/completions'],
};

// A credential identifies an integration, not the process that presented it.
export function clientKey(key, client) {
  if (!Object.hasOwn(routes, client)) throw new ProxyError('INVALID_CLIENT', 400);
  return Buffer.from(hkdfSync('sha256', key, 'rockfox-client-v1', client, 32)).toString('base64url');
}

export async function provisionVSCodeKey({ directory, key }) {
  await writePrivate(join(directory, 'vscode.key'), clientKey(key, 'vscode'));
}

export function clientAuthenticator(key) {
  const keys = Object.keys(routes).map(client => [client, Buffer.from(clientKey(key, client))]);
  return req => {
    const value = req.headers.authorization === undefined
      ? req.headers['x-api-key'] : req.headers.authorization?.replace(/^Bearer /, '');
    const bytes = Buffer.from(typeof value === 'string' ? value : '');
    return keys.find(([, expected]) => bytes.length === expected.length && timingSafeEqual(bytes, expected))?.[0];
  };
}

export function allowsClientPath(id, path, method) {
  if (method === 'GET') return path === '/v1/models' || /^\/v1\/models\/[^/]+$/.test(path);
  return method === 'POST' && routes[id].includes(path);
}
