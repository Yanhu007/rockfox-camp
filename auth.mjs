import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { addM365Account, readAccount, ProxyError } from './state.mjs';

const execute = promisify(execFile);
export const M365_CLIENT_ID = '0ec893e0-5785-4de6-99da-4ed124e5296c';
export const M365_AUTHORITY = 'https://login.microsoftonline.com/organizations';
export const M365_SCOPE = '42c8f7bd-c7a8-4ba9-bc1c-91edfb716247/.default';
export const M365_UNSUPPORTED_DETAIL = 'Microsoft 365 Copilot is currently supported on Windows only; macOS is unsupported until the Copilot-client Broker redirect contract (AADSTS50011) is resolved. Choose GitHub Copilot instead.';

export function isM365Supported(platform = process.platform) {
  return platform === 'win32';
}

export function assertM365Supported(platform = process.platform) {
  if (!isM365Supported(platform)) {
    throw new ProxyError('M365_PROVIDER_DISABLED', 503, M365_UNSUPPORTED_DETAIL);
  }
}

export function githubEnvironment(source = process.env) {
  const env = { ...source };
  for (const name of Object.keys(env)) {
    if (/^(GH_TOKEN|GITHUB_TOKEN|ZHIPU_API_KEY)$/i.test(name)) delete env[name];
  }
  return env;
}

export async function githubToken(signal, account, hostname = 'github.com') {
  try {
    const args = ['auth', 'token', '--hostname', hostname];
    if (account) args.push('--user', account);
    const { stdout } = await execute('gh', args, {
      env: githubEnvironment(), windowsHide: true, signal, timeout: 15_000, maxBuffer: 64 * 1024,
    });
    const token = stdout.trim();
    if (!token || /[\r\n\s]/.test(token)) throw new ProxyError('GITHUB_LOGIN_REQUIRED', 401);
    return token;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('GITHUB_LOGIN_REQUIRED', 401);
  }
}

export async function brokerRequest(operation, accountId, signal, platform = process.platform) {
  assertM365Supported(platform);
  signal?.throwIfAborted();
  let modulePath;
  try {
    modulePath = createRequire(import.meta.url).resolve('@azure/msal-node-extensions');
  } catch {
    throw new ProxyError('M365_BROKER_NOT_INSTALLED', 503);
  }
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./broker-worker.mjs', import.meta.url)), [modulePath], {
      execPath: process.execPath, execArgv: [], env: githubEnvironment(),
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let response;
    let failed = false;
    let stopping = false;
    let escalation;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 1000);
    };
    const deadline = setTimeout(() => { failed = true; stop(); }, 120_000);
    const onAbort = () => stop();
    child.on('error', () => { failed = true; stop(); });
    child.on('message', message => {
      if (response || JSON.stringify(message).length > 1024 * 1024) {
        failed = true;
        stop();
      } else {
        response = message;
      }
    });
    child.once('close', (code, exitSignal) => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else if (failed || code !== 0 || exitSignal || !response) {
        reject(new ProxyError('M365_BROKER_PROCESS_FAILED', 503));
      } else if (response.kind === 'error') {
        const codes = { cancelled: 'M365_CANCELLED', 'auth-required': 'M365_LOGIN_REQUIRED',
          'load-failed': 'M365_BROKER_NOT_INSTALLED', unavailable: 'M365_BROKER_UNAVAILABLE' };
        reject(new ProxyError(codes[response.code] || 'M365_AUTH_FAILED', 401));
      } else resolve(response);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) stop();
    else child.send({ operation, clientId: M365_CLIENT_ID, authority: M365_AUTHORITY, scopes: [M365_SCOPE],
      accountId, correlationId: randomUUID(), forceRefresh: false },
    error => { if (error) { failed = true; stop(); } });
  });
}

function validCredential(reply, account) {
  const credential = reply?.kind === 'credential' && reply.credential;
  if (!credential || typeof credential.accessToken !== 'string' || !credential.accessToken
    || !Number.isFinite(credential.expiresAt) || credential.expiresAt <= Date.now() + 60_000
    || !credential.account?.nativeAccountId || !credential.account.homeAccountId
    || (account && (credential.account.homeAccountId !== account.homeAccountId
      || credential.account.nativeAccountId !== account.nativeAccountId))) {
    throw new ProxyError('M365_CREDENTIAL_REJECTED', 401);
  }
  return credential;
}

export async function loginMicrosoft(directory, signal, run = brokerRequest, platform = process.platform, requestedAccount) {
  assertM365Supported(platform);
  const expected = requestedAccount ? await readAccount(directory, requestedAccount) : null;
  const credential = validCredential(await run('interactive', undefined, signal), expected);
  signal?.throwIfAborted();
  if (expected) return expected;
  return addM365Account(directory, {
    nativeAccountId: credential.account.nativeAccountId,
    homeAccountId: credential.account.homeAccountId,
  });
}

export function microsoftTokenProvider(directory, run = brokerRequest, lifetimeSignal, platform = process.platform) {
  const cached = new Map();
  const pending = new Map();
  return async (signal, requestedAccount) => {
    assertM365Supported(platform);
    signal?.throwIfAborted();
    const account = await readAccount(directory, requestedAccount);
    const key = account.id;
    if (!pending.has(key)) {
      const acquire = (async () => {
        const existing = cached.get(key);
        if (existing?.expiresAt > Date.now() + 5 * 60_000
          && existing.account.homeAccountId === account.homeAccountId
          && existing.account.nativeAccountId === account.nativeAccountId) {
          return existing.accessToken;
        }
        const credential = validCredential(
          await run('silent', account.nativeAccountId, lifetimeSignal),
          account,
        );
        cached.set(key, credential);
        return credential.accessToken;
      })().finally(() => { pending.delete(key); });
      pending.set(key, acquire);
    }
    // A disconnected request must not cancel another request's shared silent acquisition.
    const token = await new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.get(key).then(resolve, reject).finally(() =>
        signal?.removeEventListener('abort', onAbort));
      if (signal?.aborted) onAbort();
    });
    signal?.throwIfAborted();
    return token;
  };
}
