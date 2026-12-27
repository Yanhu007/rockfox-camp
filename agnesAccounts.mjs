import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { githubEnvironment } from './auth.mjs';
import { stateId } from './packages/control-client/index.mjs';
import { publicProviderDefinition, validateProviderAccount } from './providerRegistry.mjs';
import { ProxyError, writePrivate } from './state.mjs';

const execute = promisify(execFile);

// The macOS service ships without node_modules. Feed the password as hex over stdin,
// never as a process argument or as command syntax interpreted by security -i.
async function keychain(args, input) {
  const task = execute('/usr/bin/security', args, {
    env: githubEnvironment(), timeout: 15_000, maxBuffer: 16 * 1024,
  });
  try {
    if (input) await Promise.all([task, pipeline([input], task.child.stdin)]);
    return (await task).stdout.trimEnd();
  } catch (error) {
    if (!input && error.code === 44) return null; // errSecItemNotFound
    throw error;
  }
}

const macKeychain = {
  getPassword: (service, id) => keychain(['find-generic-password', '-s', service, '-a', id, '-w']),
  deletePassword: (service, id) => keychain(['delete-generic-password', '-s', service, '-a', id]),
  setPassword: (service, id, key) => keychain(['-i', '-q'],
    `add-generic-password -U -s ${service} -a ${id} -X ${Buffer.from(key).toString('hex')}\n`),
};

function validKey(value) {
  return typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value);
}

export function createAgnesAccounts(directory, { platform, credentials, verify, onVerified }) {
  let changing = false;
  let flow;
  let pending;

  async function credential(method, id, ...args) {
    try {
      const store = credentials ?? (platform === 'darwin' ? macKeychain : (await import('keytar')).default);
      const service = `com.rockfox.camp.agnes.${await stateId(directory)}`;
      return await store[method](service, id, ...args);
    } catch {
      throw new ProxyError('AGNES_KEYCHAIN_UNAVAILABLE', 503);
    }
  }

  async function read() {
    let state;
    try {
      state = JSON.parse(await readFile(join(directory, 'agnes-accounts.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new ProxyError('INVALID_AGNES_ACCOUNTS', 500);
    }
    const seen = new Set();
    if (state?.version !== 1 || !Array.isArray(state.accounts)) {
      throw new ProxyError('INVALID_AGNES_ACCOUNTS', 500);
    }
    return state.accounts.map(item => {
      if (typeof item?.id !== 'string' || !/^key-[a-f0-9]{12}$/.test(item.id) || seen.has(item.id)
        || typeof item.verifiedAt !== 'string' || !Number.isFinite(Date.parse(item.verifiedAt))) {
        throw new ProxyError('INVALID_AGNES_ACCOUNTS', 500);
      }
      seen.add(item.id);
      return { id: item.id, verifiedAt: item.verifiedAt };
    });
  }

  function select(accounts, requested) {
    if (requested == null) {
      if (!accounts.length) throw new ProxyError('AGNES_LOGIN_REQUIRED', 401);
      return accounts[0];
    }
    const id = validateProviderAccount('agnes', requested).toLowerCase();
    const selected = accounts.find(item => item.id === id);
    if (!selected) throw new ProxyError('PROVIDER_ACCOUNT_NOT_FOUND', 404);
    return selected;
  }

  async function change(operation) {
    if (changing) throw new ProxyError('AGNES_ACCOUNT_BUSY', 409);
    changing = true;
    try { return await operation(); }
    finally { changing = false; }
  }

  const storeKey = (id, key) => key == null
    ? credential('deletePassword', id)
    : credential('setPassword', id, key);

  // The first binding is the default. Only opaque local IDs and verification times go on disk.
  async function save(accounts, id, next) {
    const previous = id && await credential('getPassword', id);
    if (id) await storeKey(id, next);
    try {
      if (id && (await credential('getPassword', id) ?? null) !== next) {
        throw new ProxyError('AGNES_KEYCHAIN_UNAVAILABLE', 503);
      }
      await writePrivate(join(directory, 'agnes-accounts.json'), JSON.stringify({ version: 1, accounts }));
    } catch (error) {
      if (id) await storeKey(id, previous);
      throw error instanceof ProxyError ? error : new ProxyError('AGNES_ACCOUNT_WRITE_FAILED', 500);
    }
  }

  return {
    async accounts() {
      const accounts = await read();
      return {
        providerId: 'agnes', ...publicProviderDefinition('agnes'),
        activeAccount: null, defaultAccount: accounts[0]?.id ?? null, unassignedAccounts: [],
        accounts: accounts.map((item, index) => ({ ...item, state: 'success', isDefault: index === 0 })),
      };
    },
    async resolve(requested) {
      return select(await read(), requested).id;
    },
    async token(id) {
      const key = await credential('getPassword', id);
      if (!validKey(key)) throw new ProxyError('AGNES_LOGIN_REQUIRED', 401);
      return key;
    },
    setDefault(requested) {
      return change(async () => {
        const accounts = await read();
        const selected = select(accounts, requested);
        await save([selected, ...accounts.filter(item => item !== selected)]);
        return selected.id;
      });
    },
    remove(requested) {
      return change(async () => {
        const accounts = await read();
        const selected = select(accounts, requested);
        await save(accounts.filter(item => item !== selected), selected.id, null);
        return selected.id;
      });
    },
    login({ account, apiKey }, signal) {
      if (!validKey(apiKey)) throw new ProxyError('INVALID_AGNES_API_KEY', 400);
      return change(async () => {
        flow = { id: randomUUID(), providerId: 'agnes', mode: 'api-key', status: 'waiting', addedAccounts: [], updatedAccount: null };
        pending = new AbortController();
        const check = AbortSignal.any([pending.signal, signal]);
        try {
          const accounts = await read();
          const selected = account == null ? { id: `key-${randomBytes(6).toString('hex')}` } : select(accounts, account);
          const models = await verify(apiKey, check);
          check.throwIfAborted();
          pending = null;
          selected.verifiedAt = new Date().toISOString();
          if (account == null) accounts.push(selected);
          await save(accounts, selected.id, apiKey);
          await onVerified(selected.id, models);
          if (account == null) flow.addedAccounts.push(selected.id);
          else flow.updatedAccount = selected.id;
          flow.status = 'complete';
          return flow;
        } catch (error) {
          const failure = check.aborted && pending ? check.reason : error;
          flow.status = failure?.code === 'OPERATION_CANCELLED' ? 'cancelled' : 'failed';
          flow.error = failure instanceof ProxyError ? failure.code : 'AGNES_VERIFICATION_FAILED';
          throw failure instanceof ProxyError ? failure : new ProxyError(flow.error, 502);
        } finally {
          pending = null;
        }
      });
    },
    status: () => flow,
    cancel() {
      if (pending) {
        pending.abort(new ProxyError('OPERATION_CANCELLED', 409));
        flow.status = 'cancelled';
      }
      return flow;
    },
  };
}
