import { ProxyError } from '../../state.mjs';

export const CONTROL_VERSION = 1;
// Compatibility epoch of the complete state directory, independent of individual JSON file versions.
export const STATE_FORMAT = 1;
export const PORTAL_PAGES = ['overview', 'connections', 'models', 'clients', 'usage', 'diagnostics', 'settings'];

// The IPC transport accepts operation IDs, never a caller-supplied URL or executable.
const routes = [
  ['overview', 'GET', 'state', 'read'],
  ['health', 'GET', 'health-analysis', 'read'],
  ['service.startup', 'GET', 'service/startup', 'read'],
  ['service.startup.set', 'POST', 'service/startup', 'write', 'enabled confirm'],
  ['system.openDirectory', 'POST', 'system/open-directory', 'launch', 'confirm'],
  ['accounts.list', 'GET', 'providers/accounts', 'read', 'provider refresh'],
  ['accounts.default', 'POST', 'providers/accounts/default', 'write', 'provider account confirm'],
  ['accounts.assign', 'POST', 'providers/accounts/assign', 'write', 'provider account confirm'],
  ['accounts.login', 'POST', 'providers/accounts/login', 'authorize', 'provider account apiKey confirm'],
  ['accounts.status', 'GET', 'providers/accounts/login', 'read', 'provider'],
  ['accounts.cancel', 'DELETE', 'providers/accounts/login', 'cancel', 'provider'],
  ['accounts.remove', 'POST', 'providers/accounts/remove', 'remove', 'provider account confirm'],
  ['models.list', 'GET', 'models', 'read', 'provider account refresh'],
  ['models.test', 'POST', 'smoke', 'inference', 'provider providerAccount githubAccount model wire confirm'],
  ['logs.list', 'GET', 'logs', 'read', 'requestId limit'],
  ['usage.summary', 'GET', 'usage', 'read', 'range provider account trendModel'],
  ['usage.history', 'GET', 'usage/history', 'read', 'days'],
  ['usage.settings', 'POST', 'usage/history/settings', 'write', 'enabled retentionDays maxBytes confirm'],
  ['usage.clear', 'POST', 'usage/history/clear', 'remove', 'confirm'],
  ['quota', 'GET', 'quota', 'read', 'provider account refresh'],
  ['billing.scopes', 'GET', 'billing/scopes', 'read', 'provider account refresh'],
  ['billing.show', 'GET', 'billing', 'read', 'provider account githubAccount scope year month refresh'],
  ['clients.catalog', 'GET', 'clients/catalog', 'read', 'q kind cursor all'],
  ['clients.shortcuts', 'POST', 'clients/shortcuts', 'read', 'refresh'],
  ['clients.insights', 'GET', 'clients/insights', 'read'],
  ['clients.inspect', 'POST', 'clients/inspect', 'read', 'client'],
  ['clients.preview', 'POST', 'clients/connect/preview', 'preview', 'client provider account model launch'],
  ['clients.connect', 'POST', 'clients/connect', 'write', 'client planId restart replace confirm'],
  ['clients.run', 'POST', 'clients/run', 'launch', 'client action target confirm'],
  ['clients.restart', 'POST', 'clients/restart', 'restart', 'client revision confirm'],
  ['clients.remove', 'DELETE', 'clients/members/:client', 'remove', 'client confirm'],
  ['clients.verify', 'POST', 'clients/members', 'write', 'client supplier confirm'],
  ['clients.vscode.models', 'GET', 'clients/vscode/models', 'read', 'provider account refresh'],
  ['clients.vscode.configure', 'POST', 'clients/vscode/configure', 'write', 'planId replace confirm'],
  ['clients.install.preview', 'POST', 'clients/install/preview', 'preview', 'client'],
  ['clients.install', 'POST', 'clients/install', 'install', 'client revision confirm'],
  ['clients.updates.check', 'POST', 'clients/updates/check', 'read', 'client force'],
  ['clients.upgrade.preview', 'POST', 'clients/upgrade/preview', 'preview', 'client'],
  ['clients.upgrade', 'POST', 'clients/upgrade', 'install', 'client revision restart confirm'],
  ['clients.backups', 'GET', 'clients/backups', 'read', 'client'],
  ['clients.restore.preview', 'POST', 'clients/restore/preview', 'preview', 'client backupId'],
  ['clients.restore', 'POST', 'clients/restore', 'write', 'client backupId expectedCurrentHash expectedBackupHash confirm'],
  ['jobs.list', 'GET', 'clients/jobs', 'read'],
  ['jobs.show', 'GET', 'clients/jobs/:jobId', 'read', 'jobId'],
  ['jobs.cancel', 'POST', 'clients/jobs/:jobId/cancel', 'cancel', 'jobId'],
  ['remote.status', 'GET', 'remote', 'read'],
  ['remote.config.set', 'POST', 'remote/config', 'write',
    'enabled mode listenHost listenPort publicUrl tlsCertPath tlsKeyPath maxConcurrent publishedModels confirm'],
  ['remote.keys.list', 'GET', 'remote/keys', 'read'],
  ['remote.keys.create', 'POST', 'remote/keys', 'write',
    'name allowedModels expiresAt rateLimitPerMinute maxConcurrent dailyLimit monthlyLimit confirm'],
  ['remote.keys.rotate', 'POST', 'remote/keys/:keyId/rotate', 'write', 'keyId confirm'],
  ['remote.keys.revoke', 'POST', 'remote/keys/:keyId/revoke', 'remove', 'keyId confirm'],
  // Compatibility endpoints use the same dispatch, but are not exported over the local control channel.
  ['legacy.github.list', 'GET', 'github/accounts', 'read'],
  ['legacy.github.default', 'POST', 'github/accounts/default', 'write'],
  ['legacy.github.login', 'POST', 'github/accounts/login', 'authorize'],
  ['legacy.github.status', 'GET', 'github/accounts/login', 'read'],
  ['legacy.github.cancel', 'DELETE', 'github/accounts/login', 'cancel'],
  ['legacy.configure.preview', 'POST', 'configure/preview', 'preview'],
  ['legacy.configure', 'POST', 'configure', 'write'],
  ['legacy.antigravity.preview', 'POST', 'antigravity/preview', 'preview'],
  ['legacy.antigravity.configure', 'POST', 'antigravity/configure', 'write'],
];

export const operations = routes.map(([id, method, path, risk, fields]) => ({
  id, method, path: `/admin/api/${path}`, risk, fields: fields?.split(' ') ?? [], legacy: id.startsWith('legacy.'),
  availability: /^(clients|jobs|legacy\.(configure|antigravity))\./.test(id) ? 'client'
    : /^(accounts|models|billing|legacy\.github)\.|^quota$/.test(id) ? 'provider' : 'all',
}));
const byRoute = new Map(operations.map(op => [`${op.method} ${op.path}`, op]));
const byId = new Map(operations.filter(op => !op.legacy).map(op => [op.id, op]));

export function portalOperation(method, pathname) {
  const match = /^\/admin\/api\/clients\/(?:members\/([\w-]+)|jobs\/([\da-f-]+)(\/cancel)?)$/.exec(pathname);
  const remoteKeyMatch = /^\/admin\/api\/remote\/keys\/(rkey-[1-9]\d*|[^/]+)\/(rotate|revoke)$/.exec(pathname);
  let params = {};
  if (match) {
    params = match[1] ? { client: match[1] } : { jobId: match[2] };
    pathname = match[1] ? '/admin/api/clients/members/:client'
      : `/admin/api/clients/jobs/:jobId${match[3] || ''}`;
  } else if (remoteKeyMatch) {
    params = { keyId: remoteKeyMatch[1] };
    pathname = `/admin/api/remote/keys/:keyId/${remoteKeyMatch[2]}`;
  } else if (pathname.includes(':')) {
    throw new ProxyError('ADMIN_ROUTE_NOT_FOUND', 404);
  }
  const operation = byRoute.get(`${method} ${pathname}`);
  if (!operation) throw new ProxyError('ADMIN_ROUTE_NOT_FOUND', 404);
  return { operation, params };
}

export function controlOperation(id, input) {
  const operation = byId.get(id);
  if (!operation) throw new ProxyError('UNKNOWN_OPERATION', 404);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !operation.fields.includes(key))
    || (operation.fields.includes('planId') && (typeof input.planId !== 'string' || !input.planId))
    || (operation.fields.includes('jobId') && !/^[\da-f-]{36}$/.test(input.jobId))
    || (operation.fields.includes('keyId') && (typeof input.keyId !== 'string' || !input.keyId || input.keyId.length > 64))) {
    throw new ProxyError('INVALID_OPERATION_INPUT', 400);
  }
  for (const [key, value] of Object.entries(input)) {
    if (['supplier', 'target'].includes(key)) {
      if (value != null && (typeof value !== 'object' || Array.isArray(value))) throw new ProxyError('INVALID_OPERATION_INPUT', 400);
    } else if (['publishedModels', 'allowedModels'].includes(key)) {
      if (value != null && !Array.isArray(value)) throw new ProxyError('INVALID_OPERATION_INPUT', 400);
    } else if (['confirm', 'restart', 'replace', 'launch', 'enabled', 'force'].includes(key)) {
      if (typeof value !== 'boolean') throw new ProxyError('INVALID_OPERATION_INPUT', 400);
    } else if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new ProxyError('INVALID_OPERATION_INPUT', 400);
    }
  }
  return operation;
}
