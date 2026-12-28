import { hkdfSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { ProxyError, writePrivate } from './state.mjs';

const routes = {
  codex: ['/v1/responses', '/v1/responses/compact'],
  claude: ['/v1/messages', '/v1/messages/count_tokens'],
  'claude-code': ['/v1/messages', '/v1/messages/count_tokens'],
  vscode: ['/v1/responses', '/v1/messages', '/v1/chat/completions'],
};

// A credential identifies an integration, not the process that presented it.
export function clientKey(key, client, scope = '') {
  if (!Object.hasOwn(routes, client)) throw new ProxyError('INVALID_CLIENT', 400);
  // A mapped profile must not authorize a different target or the native endpoints.
  const identity = scope ? `${client}:${scope}` : client;
  return Buffer.from(hkdfSync('sha256', key, 'rockfox-client-v1', identity, 32)).toString('base64url');
}

export async function provisionVSCodeKey({ directory, key }) {
  await writePrivate(join(directory, 'vscode.key'), clientKey(key, 'vscode'));
}

export function clientAuthenticator(key) {
  const keys = Object.keys(routes).map(client => [client, Buffer.from(clientKey(key, client))]);
  return (req, mapping) => {
    const value = req.headers.authorization === undefined
      ? req.headers['x-api-key'] : req.headers.authorization?.replace(/^Bearer /, '');
    const bytes = Buffer.from(typeof value === 'string' ? value : '');
    const candidates = mapping ? [['claude', Buffer.from(clientKey(key, 'claude', mapping.path))]] : keys;
    return candidates.find(([, expected]) => bytes.length === expected.length && timingSafeEqual(bytes, expected))?.[0];
  };
}

export function isClaudeCredential(client) {
  return client === 'claude' || client === 'claude-code';
}

export function modelLookupPath(path, client) {
  // Claude's SDK can send a full gateway model ID with either literal or escaped slashes.
  if (isClaudeCredential(client) && path.length <= '/v1/models/'.length + 3 * 200) {
    return /^\/v1\/models\/([^/]+(?:\/[^/]+\/[^/]+)?)$/.exec(path);
  }
  return /^\/v1\/models\/([^/]{1,200})$/.exec(path);
}

export function allowsClientPath(id, path, method) {
  if (method === 'GET') return path === '/v1/models' || Boolean(modelLookupPath(path, id));
  return method === 'POST' && routes[id].includes(path);
}
