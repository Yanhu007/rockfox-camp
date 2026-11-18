import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
export const M365_CLIENT_ID = '0ec893e0-5785-4de6-99da-4ed124e5296c';
export const M365_AUTHORITY = 'https://login.microsoftonline.com/organizations';
export const M365_SCOPE = '42c8f7bd-c7a8-4ba9-bc1c-91edfb716247/.default';
const CANCELLATIONS = new Set(['user_cancelled', 'user_canceled', 'user_cancel', 'user_canceled_error']);

function accountBinding(account) {
  return account ? {
    homeAccountId: account.homeAccountId,
    nativeAccountId: account.nativeAccountId,
  } : null;
}

function failure(code) {
  return { kind: 'error', code };
}

export async function executeBroker(request, loadPlugin) {
  if (!request || !['accounts', 'interactive', 'silent'].includes(request.operation)
    || request.clientId !== M365_CLIENT_ID || request.authority !== M365_AUTHORITY
    || !Array.isArray(request.scopes) || request.scopes.length !== 1 || request.scopes[0] !== M365_SCOPE
    || typeof request.correlationId !== 'string'
    || (request.operation === 'silent' && (typeof request.accountId !== 'string' || !request.accountId))) {
    return failure('failed');
  }
  let broker;
  try {
    const { NativeBrokerPlugin } = loadPlugin();
    broker = new NativeBrokerPlugin();
  } catch {
    return failure('load-failed');
  }
  if (!broker.isBrokerAvailable) return failure('unavailable');
  // Keep the official default logger; native diagnostic callbacks are not needed.
  try {
    if (request.operation === 'accounts') {
      const accounts = await broker.getAllAccounts(M365_CLIENT_ID, request.correlationId);
      return { kind: 'accounts', accounts: accounts.map(accountBinding) };
    }
    const parameters = {
      clientId: M365_CLIENT_ID, authority: M365_AUTHORITY, scopes: [M365_SCOPE],
      correlationId: request.correlationId, accountId: request.accountId,
      forceRefresh: request.forceRefresh === true,
    };
    const result = request.operation === 'silent'
      ? await broker.acquireTokenSilent(parameters)
      : await broker.acquireTokenInteractive(parameters, Buffer.alloc(1));
    return { kind: 'credential', credential: result ? {
      accessToken: result.accessToken,
      account: accountBinding(result.account),
      expiresAt: result.expiresOn instanceof Date ? result.expiresOn.getTime() : null,
    } : null };
  } catch (error) {
    const code = error?.errorCode;
    return failure(CANCELLATIONS.has(code) ? 'cancelled'
      : code === 'interaction_required' ? 'auth-required' : 'failed');
  }
}

export function attachBrokerChannel(channel, modulePath) {
  channel.once('disconnect', () => channel.exit(1));
  channel.once('message', async request => {
    const reply = await executeBroker(request, () => require(modulePath));
    channel.send(reply, error => channel.exit(error ? 1 : 0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  attachBrokerChannel(process, process.argv[2]);
}
