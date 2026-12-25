import { mkdir, readFile, writeFile, rename, chmod, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { runPowerShell } from './windows.mjs';

export class ProxyError extends Error {
  constructor(code, status = 502, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function productDirectory(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') {
    return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Rockfox', 'Camp');
  }
  const base = platform === 'darwin' ? posix.join(home, 'Library', 'Application Support')
    : posix.join(home, '.local', 'share');
  return posix.join(base, 'Rockfox', 'Camp');
}

export function stateDirectory(platform = process.platform, env = process.env, home = homedir()) {
  if (env.ROCKFOX_CAMP_HOME) return env.ROCKFOX_CAMP_HOME;
  return (platform === 'win32' ? win32 : posix).join(productDirectory(platform, env, home), 'State');
}

async function writeWindowsPrivate(path, value, exclusive) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await runPowerShell(`
      $target = $env:ROCKFOX_PRIVATE_PATH
      $temp = $env:ROCKFOX_PRIVATE_TEMP
      $exclusive = $env:ROCKFOX_PRIVATE_EXCLUSIVE -eq '1'
      $acl = [Security.AccessControl.FileSecurity]::new()
      $acl.SetAccessRuleProtection($true, $false)
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      foreach ($principal in @($sid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'Allow'))
      }
      $file = [IO.FileStream]::new($temp, 'CreateNew', [Security.AccessControl.FileSystemRights]::Write, 'None', 4096, 'None', $acl)
      try {
        try { [Console]::OpenStandardInput().CopyTo($file) } finally { $file.Dispose() }
        if (!$exclusive -and [IO.File]::Exists($target)) {
          [IO.File]::Replace($temp, $target, [NullString]::Value)
        } else {
          try { [IO.File]::Move($temp, $target) }
          catch {
            if ($exclusive -and [IO.File]::Exists($target)) { exit 17 }
            throw
          }
        }
      } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
      }
    `, {
      vars: { ROCKFOX_PRIVATE_PATH: path, ROCKFOX_PRIVATE_TEMP: temporary,
        ROCKFOX_PRIVATE_EXCLUSIVE: exclusive ? '1' : '0' },
      input: value,
    });
  } catch (error) {
    if (exclusive && error.code === 17) throw new ProxyError('EEXIST', 409);
    throw new ProxyError('WINDOWS_PRIVATE_WRITE_FAILED', 500, error.killed ? 'PowerShell timed out.' : undefined);
  }
}

export async function writePrivate(path, value, { exclusive = false } = {}) {
  if (process.platform === 'win32') return writeWindowsPrivate(path, value, exclusive);
  if (exclusive) return writeFile(path, value, { mode: 0o600, flag: 'wx' });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export async function initialize(directory = stateDirectory()) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const keyPath = join(directory, 'proxy.key');
  if (process.platform === 'win32') {
    try {
      await stat(keyPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await writePrivate(keyPath, randomBytes(32).toString('base64url'), { exclusive: true })
        .catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
  } else {
    try {
      await writePrivate(keyPath, randomBytes(32).toString('base64url'), { exclusive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await chmod(keyPath, 0o600);
  }
  return { directory, key: await readGatewayKey(directory) };
}

export async function readGatewayKey(directory = stateDirectory()) {
  let key;
  try {
    key = (await readFile(join(directory, 'proxy.key'), 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
    throw new ProxyError('GATEWAY_KEY_UNAVAILABLE', 503, 'Use the same state directory as the running gateway.');
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new ProxyError('INVALID_LOCAL_KEY', 500);
  return key;
}

function providerAccountState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1
    || !value.defaults || typeof value.defaults !== 'object' || Array.isArray(value.defaults)
    || !value.assignments || typeof value.assignments !== 'object' || Array.isArray(value.assignments)) {
    throw new ProxyError('INVALID_PROVIDER_ACCOUNTS', 500);
  }
  const accountPattern = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;
  for (const [providerId, account] of Object.entries(value.defaults)) {
    if (typeof providerId !== 'string'
      || !/^[a-z][a-z0-9-]{0,49}$/.test(providerId)
      || typeof account !== 'string'
      || !accountPattern.test(account)) {
      throw new ProxyError('INVALID_PROVIDER_ACCOUNTS', 500);
    }
  }
  for (const [host, assignments] of Object.entries(value.assignments)) {
    if (typeof host !== 'string' || host.length > 253
      || !assignments || typeof assignments !== 'object' || Array.isArray(assignments)
      || Object.entries(assignments).some(([account, providerId]) =>
        typeof account !== 'string'
        || !accountPattern.test(account)
        || typeof providerId !== 'string'
        || !/^[a-z][a-z0-9-]{0,49}$/.test(providerId))) {
      throw new ProxyError('INVALID_PROVIDER_ACCOUNTS', 500);
    }
  }
  return {
    version: 1,
    defaults: { ...value.defaults },
    assignments: { ...value.assignments },
    legacyGithub: value.legacyGithub && typeof value.legacyGithub === 'object'
      && typeof value.legacyGithub.providerId === 'string'
      && typeof value.legacyGithub.account === 'string'
      ? { providerId: value.legacyGithub.providerId, account: value.legacyGithub.account }
      : null,
  };
}

export async function readProviderAccountState(directory) {
  try {
    return providerAccountState(
      JSON.parse(await readFile(join(directory, 'provider-accounts.json'), 'utf8')),
    );
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { version: 1, defaults: {}, assignments: {}, legacyGithub: null };
    }
    throw error;
  }
}

export async function writeProviderAccountState(directory, value) {
  await writePrivate(
    join(directory, 'provider-accounts.json'),
    JSON.stringify(providerAccountState(value)),
  );
}

function validM365Binding(account) {
  return account && typeof account === 'object' && !Array.isArray(account)
    && typeof account.nativeAccountId === 'string' && account.nativeAccountId
    && account.nativeAccountId.length <= 2048
    && typeof account.homeAccountId === 'string' && account.homeAccountId
    && account.homeAccountId.length <= 2048;
}

function m365AccountId(account) {
  return `m365-${createHash('sha256')
    .update(`${account.homeAccountId}\0${account.nativeAccountId}`)
    .digest('base64url')
    .slice(0, 16)}`;
}

function normalizeM365Accounts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1
    || !Array.isArray(value.accounts)) {
    throw new ProxyError('INVALID_M365_ACCOUNT', 500);
  }
  const accounts = [];
  for (const account of value.accounts) {
    if (!validM365Binding(account)
      || typeof account.id !== 'string'
      || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(account.id)
      || typeof account.label !== 'string' || !account.label || account.label.length > 100
      || (account.addedAt !== undefined && !Number.isFinite(Date.parse(account.addedAt)))) {
      throw new ProxyError('INVALID_M365_ACCOUNT', 500);
    }
    if (accounts.some(item => item.id === account.id
      || (item.homeAccountId === account.homeAccountId
        && item.nativeAccountId === account.nativeAccountId))) {
      throw new ProxyError('INVALID_M365_ACCOUNT', 500);
    }
    accounts.push({
      id: account.id,
      label: account.label,
      homeAccountId: account.homeAccountId,
      nativeAccountId: account.nativeAccountId,
      addedAt: account.addedAt || new Date(0).toISOString(),
    });
  }
  if (!accounts.length) throw new ProxyError('INVALID_M365_ACCOUNT', 500);
  const defaultAccount = typeof value.defaultAccount === 'string'
    ? value.defaultAccount
    : accounts[0].id;
  if (!accounts.some(account => account.id === defaultAccount)) {
    throw new ProxyError('INVALID_M365_ACCOUNT', 500);
  }
  return { version: 1, defaultAccount, accounts };
}

export async function readM365Accounts(directory) {
  let value;
  try {
    value = JSON.parse(await readFile(join(directory, 'm365-accounts.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try {
      const legacy = JSON.parse(await readFile(join(directory, 'm365-account.json'), 'utf8'));
      if (!validM365Binding(legacy)) throw new ProxyError('INVALID_M365_ACCOUNT', 500);
      const id = m365AccountId(legacy);
      return {
        version: 1,
        defaultAccount: id,
        accounts: [{
          id,
          label: 'Microsoft 365 account 1',
          ...legacy,
          addedAt: new Date(0).toISOString(),
        }],
      };
    } catch (legacyError) {
      if (legacyError.code === 'ENOENT') throw new ProxyError('M365_LOGIN_REQUIRED', 401);
      throw legacyError;
    }
  }
  return normalizeM365Accounts(value);
}

export async function writeM365Accounts(directory, value) {
  const normalized = normalizeM365Accounts(value);
  await writePrivate(
    join(directory, 'm365-accounts.json'),
    JSON.stringify(normalized),
  );
  const selected = normalized.accounts.find(account =>
    account.id === normalized.defaultAccount);
  await writePrivate(join(directory, 'm365-account.json'), JSON.stringify({
    nativeAccountId: selected.nativeAccountId,
    homeAccountId: selected.homeAccountId,
  }));
  return normalized;
}

export async function addM365Account(directory, binding) {
  if (!validM365Binding(binding)) throw new ProxyError('INVALID_M365_ACCOUNT', 500);
  let state;
  try {
    state = await readM365Accounts(directory);
  } catch (error) {
    if (!(error instanceof ProxyError) || error.code !== 'M365_LOGIN_REQUIRED') throw error;
    state = { version: 1, defaultAccount: null, accounts: [] };
  }
  let selected = state.accounts.find(account =>
    account.homeAccountId === binding.homeAccountId
    && account.nativeAccountId === binding.nativeAccountId);
  if (!selected) {
    selected = {
      id: m365AccountId(binding),
      label: `Microsoft 365 account ${state.accounts.length + 1}`,
      homeAccountId: binding.homeAccountId,
      nativeAccountId: binding.nativeAccountId,
      addedAt: new Date().toISOString(),
    };
    state.accounts.push(selected);
  }
  state.defaultAccount ||= selected.id;
  await writeM365Accounts(directory, state);
  return { id: selected.id, label: selected.label, addedAt: selected.addedAt };
}

export async function setM365DefaultAccount(directory, accountId) {
  const state = await readM365Accounts(directory);
  const account = state.accounts.find(item => item.id === accountId);
  if (!account) throw new ProxyError('M365_ACCOUNT_NOT_FOUND', 404);
  state.defaultAccount = account.id;
  await writeM365Accounts(directory, state);
  return account.id;
}

export async function removeM365Account(directory, accountId) {
  const state = await readM365Accounts(directory);
  const index = state.accounts.findIndex(item => item.id === accountId);
  if (index < 0) throw new ProxyError('M365_ACCOUNT_NOT_FOUND', 404);
  const [removed] = state.accounts.splice(index, 1);
  if (state.defaultAccount === removed.id) {
    state.defaultAccount = state.accounts[0]?.id || null;
  }
  await writeM365Accounts(directory, state);
  return removed.id;
}

export function publicM365Accounts(state) {
  return state.accounts.map(account => ({
    id: account.id,
    label: account.label,
    addedAt: account.addedAt,
    isDefault: account.id === state.defaultAccount,
  }));
}

export async function readAccount(directory, requested) {
  const state = await readM365Accounts(directory);
  const account = requested
    ? state.accounts.find(item => item.id === requested)
    : state.accounts.find(item => item.id === state.defaultAccount);
  if (!account) throw new ProxyError('M365_ACCOUNT_NOT_FOUND', 404);
  return account;
}

export async function readGithubDefaultAccount(directory) {
  try {
    const value = JSON.parse(await readFile(join(directory, 'github-account.json'), 'utf8'));
    if (typeof value?.defaultAccount !== 'string' || !value.defaultAccount
      || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(value.defaultAccount)) {
      throw new ProxyError('INVALID_GITHUB_ACCOUNT', 500);
    }
    return value.defaultAccount;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeGithubDefaultAccount(directory, account) {
  if (typeof account !== 'string'
    || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(account)) {
    throw new ProxyError('INVALID_GITHUB_ACCOUNT', 400);
  }
  await writePrivate(join(directory, 'github-account.json'), JSON.stringify({ defaultAccount: account }));
}

export async function readModelCatalogCache(directory) {
  if (!directory) return { version: 1, entries: {} };
  try {
    const value = JSON.parse(await readFile(join(directory, 'model-catalog-cache.json'), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.version !== 1
      || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) {
      return { version: 1, entries: {} };
    }
    return { version: 1, entries: value.entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

export async function writeModelCatalogCache(directory, value) {
  if (!directory) return;
  await writePrivate(
    join(directory, 'model-catalog-cache.json'),
    JSON.stringify({ version: 1, entries: value?.entries || {} }),
  );
}

export const AUDIT_SOURCE = 'rockfox-camp';

export async function createAudit(directory) {
  const path = join(directory, 'gateway.log');
  const handle = await open(path, 'a', 0o600);
  await handle.close();
  await chmod(path, 0o600);
  let queue = Promise.resolve();
  return async record => {
    // Keep diagnostics bounded without retaining prompts, URLs, model payloads or credentials.
    const line = JSON.stringify({ timestamp: new Date().toISOString(), source: AUDIT_SOURCE, ...record });
    const write = queue.then(async () => {
      if ((await stat(path)).size > 5 * 1024 * 1024) await rename(path, `${path}.1`);
      const file = await open(path, 'a', 0o600);
      try { await file.write(`${line}\n`); } finally { await file.close(); }
    });
    queue = write.catch(() => {});
    await write;
  };
}
