import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { githubEnvironment, githubToken } from './auth.mjs';
import {
  fixedProviderForHost,
  githubProvidersForHost,
  GITHUB_PROVIDER_IDS,
  isGithubProvider,
  providerDefinition,
  publicProviderDefinition,
  validateProviderAccount,
} from './providerRegistry.mjs';
import {
  readGithubDefaultAccount,
  readProviderAccountState,
  writeGithubDefaultAccount,
  writeProviderAccountState,
  ProxyError,
} from './state.mjs';

const execute = promisify(execFile);
const HOST = 'github.com';
const ACCOUNT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;

export function validateGithubAccount(value) {
  if (typeof value !== 'string' || !ACCOUNT_PATTERN.test(value)) {
    throw new ProxyError('INVALID_GITHUB_ACCOUNT', 400);
  }
  return value;
}

export function parseGithubAccounts(payload, hostname = HOST, required = true) {
  if (!payload || typeof payload !== 'object' || !payload.hosts) {
    throw new ProxyError('INVALID_GITHUB_ACCOUNTS', 502);
  }
  const hosts = payload.hosts;
  const raw = Array.isArray(hosts)
    ? hosts.filter(host => host?.hostname === hostname)
      .flatMap(host => Array.isArray(host.accounts) ? host.accounts : [])
    : Array.isArray(hosts[hostname]) ? hosts[hostname] : [];
  const accounts = raw.map(account => {
    const login = validateGithubAccount(account?.login);
    return {
      login,
      active: account.active === true,
      state: typeof account.state === 'string' ? account.state : 'unknown',
      tokenSource: typeof account.tokenSource === 'string' ? account.tokenSource : null,
      gitProtocol: typeof account.gitProtocol === 'string' ? account.gitProtocol : null,
      scopes: typeof account.scopes === 'string'
        ? account.scopes.split(',').map(scope => scope.trim()).filter(Boolean)
        : [],
      expiresAt: typeof account.tokenExpiresAt === 'string' ? account.tokenExpiresAt : null,
      error: typeof account.error === 'string' ? account.error : null,
    };
  }).filter((account, index, all) =>
    all.findIndex(candidate => candidate.login.toLowerCase() === account.login.toLowerCase()) === index);
  if (required && !accounts.length) throw new ProxyError('GITHUB_LOGIN_REQUIRED', 401);
  return accounts.sort((left, right) =>
    Number(right.active) - Number(left.active) || left.login.localeCompare(right.login));
}

function classificationFromUser(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const plan = typeof payload.plan?.name === 'string'
    ? payload.plan.name.toLowerCase()
    : null;
  if (plan === 'emu_user' || payload.is_enterprise_managed_user === true) {
    return 'github-emu';
  }
  return typeof payload.login === 'string' ? 'github-personal' : null;
}

function verificationUrlFromOutput(output, host) {
  const matched = /press enter to open\s+(https:\/\/[^\s]+)/i.exec(output)?.[1]
    || /open this url to continue in your web browser:\s*(https:\/\/[^\s]+)/i.exec(output)?.[1];
  if (!matched) return null;
  try {
    const parsed = new URL(matched.replace(/[),.;]+$/, ''));
    return parsed.hostname === host && !parsed.username && !parsed.password
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

async function classifyResponse(response) {
  if (!response?.ok) {
    await response?.body?.cancel();
    return null;
  }
  const declared = Number(response.headers.get('content-length'));
  if (declared > 256 * 1024) throw new ProxyError('GITHUB_CLASSIFICATION_RESPONSE_TOO_LARGE', 502);
  const text = await response.text();
  if (Buffer.byteLength(text) > 256 * 1024) {
    throw new ProxyError('GITHUB_CLASSIFICATION_RESPONSE_TOO_LARGE', 502);
  }
  try { return JSON.parse(text); }
  catch { throw new ProxyError('INVALID_GITHUB_CLASSIFICATION', 502); }
}

function copyToSystemClipboard(text) {
  if (typeof text !== 'string' || !text) return Promise.resolve(false);
  const candidates = process.platform === 'darwin'
    ? [['pbcopy', []]]
    : process.platform === 'win32'
      ? [['clip.exe', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];

  const attempt = ([command, args]) => new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const child = spawn(command, args, {
      env: githubEnvironment(),
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(false);
    }, 3000);
    child.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    child.once('close', code => {
      clearTimeout(timer);
      finish(code === 0);
    });
    child.stdin?.on?.('error', () => {});
    child.stdin?.end(text);
  });

  return (async () => {
    for (const candidate of candidates) {
      if (await attempt(candidate)) return true;
    }
    return false;
  })();
}

export function openDefaultBrowser(url) {
  let command;
  let args;
  if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/d', '/s', '/c', 'start', '', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn(command, args, {
      detached: true,
      env: githubEnvironment(),
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('spawn', () => {
      child.unref();
      finish(true);
    });
    child.once('error', () => finish(false));
  });
}

export function createProviderAccountManager(directory, options = {}) {
  const run = options.run || execute;
  const spawnProcess = options.spawn || spawn;
  const launchBrowser = options.launchBrowser
    || (options.spawn ? async () => false : openDefaultBrowser);
  const copyCode = options.copyCode
    || (options.spawn ? async () => false : copyToSystemClipboard);
  const tokenProvider = options.tokenProvider || githubToken;
  const classify = options.classify || null;
  const request = options.fetch || globalThis.fetch;
  const hostCache = new Map();
  const loginFlows = new Map();
  let accountState;
  let stateWrite = Promise.resolve();

  const state = async () => {
    if (accountState) return accountState;
    accountState = await readProviderAccountState(directory);
    return accountState;
  };

  const updateState = mutation => {
    const operation = stateWrite.then(async () => {
      const current = await state();
      const next = structuredClone(current);
      const result = mutation(next);
      await writeProviderAccountState(directory, next);
      accountState = next;
      return result;
    });
    stateWrite = operation.catch(() => {});
    return operation;
  };

  let supportsNoRefresh = true;

  const listHost = async (hostname, signal, force = false) => {
    const current = hostCache.get(hostname);
    if (!force && current && Date.now() - current.cachedAt < 60_000) return current;
    let status;
    let code = null;
    const execHostStatus = useNoRefresh => {
      const args = ['auth', 'status', '--hostname', hostname, '--json', 'hosts'];
      if (useNoRefresh) args.push('--no-refresh');
      return run('gh', args, {
        env: githubEnvironment(),
        windowsHide: true,
        signal,
        timeout: 15_000,
        maxBuffer: 256 * 1024,
      });
    };
    try {
      let output;
      try {
        output = await execHostStatus(supportsNoRefresh);
      } catch (error) {
        const msg = `${error?.stderr || ''}\n${error?.message || ''}`;
        if (supportsNoRefresh && /unknown flag:\s*--no-refresh/i.test(msg)) {
          supportsNoRefresh = false;
          output = await execHostStatus(false);
        } else {
          throw error;
        }
      }
      try { status = parseGithubAccounts(JSON.parse(String(output.stdout)), hostname, false); }
      catch (error) {
        if (!(error instanceof ProxyError)) throw error;
        throw error;
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof ProxyError && error.code === 'INVALID_GITHUB_ACCOUNTS') throw error;
      status = [];
      code = error?.code === 'ENOENT' ? 'GITHUB_CLI_NOT_FOUND' : 'GITHUB_LOGIN_REQUIRED';
    }
    const result = { hostname, accounts: status, error: code, cachedAt: Date.now() };
    hostCache.set(hostname, result);
    return result;
  };

  const assignment = async (hostname, login) => {
    const current = await state();
    const host = current.assignments[hostname];
    return host && typeof host === 'object'
      ? host[String(login).toLowerCase()] || null
      : null;
  };

  const setAssignment = async (providerId, login) => {
    const provider = providerDefinition(providerId);
    if (!isGithubProvider(providerId)) throw new ProxyError('INVALID_PROVIDER', 400);
    validateGithubAccount(login);
    await updateState(current => {
      const host = {
        ...(current.assignments[provider.host] || {}),
        [login.toLowerCase()]: providerId,
      };
      current.assignments[provider.host] = host;
    });
  };

  const classifyAccount = async (account, hostname, signal) => {
    const fixed = fixedProviderForHost(hostname);
    if (fixed) return { providerId: fixed, classificationError: null };
    const saved = await assignment(hostname, account.login);
    if (saved && githubProvidersForHost(hostname).some(provider => provider.id === saved)) {
      return { providerId: saved, classificationError: null };
    }
    try {
      let providerId = null;
      if (classify) {
        providerId = await classify({
          hostname,
          login: account.login,
          account,
          signal,
        });
      } else if (account.state === 'success') {
        const provider = providerDefinition('github-personal');
        const token = await tokenProvider(signal, account.login, hostname);
        const response = await request(`${provider.restApiOrigin}/user`, {
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2026-03-10',
            'User-Agent': 'GitHubCopilotChat/0.26.7',
          },
          signal,
        });
        providerId = classificationFromUser(await classifyResponse(response));
      }
      if (providerId && githubProvidersForHost(hostname).some(provider => provider.id === providerId)) {
        if (!options.isValidating?.()) await setAssignment(providerId, account.login);
        return { providerId, classificationError: null };
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return {
        providerId: null,
        classificationError: error instanceof ProxyError
          ? error.code
          : 'GITHUB_CLASSIFICATION_FAILED',
      };
    }
    return { providerId: null, classificationError: 'GITHUB_ACCOUNT_CLASSIFICATION_REQUIRED' };
  };

  const migrateLegacyDefault = async (classified) => {
    const legacy = await readGithubDefaultAccount(directory);
    if (!legacy) return;
    const match = classified.find(item =>
      item.login.toLowerCase() === legacy.toLowerCase() && item.providerId);
    if (!match) return;
    const current = await state();
    if (current.legacyGithub) return;
    await updateState(value => {
      value.legacyGithub = { providerId: match.providerId, account: match.login };
      value.defaults[match.providerId] ||= match.login;
    });
  };

  const classifiedHostAccounts = async (hostname, signal, force = false) => {
    const host = await listHost(hostname, signal, force);
    const classified = await Promise.all(host.accounts.map(async account => {
      const classification = await classifyAccount(account, hostname, signal);
      return { ...account, ...classification, providerId: classification.providerId };
    }));
    if (hostname === HOST && !options.isValidating?.()) await migrateLegacyDefault(classified);
    return { ...host, accounts: classified };
  };

  const accounts = async (providerId, signal, force = false) => {
    const provider = providerDefinition(providerId);
    if (provider.kind !== 'github') throw new ProxyError('INVALID_PROVIDER', 400);
    const host = await classifiedHostAccounts(provider.host, signal, force);
    const current = await state();
    const available = host.accounts.filter(account => account.providerId === providerId);
    const saved = current.defaults[providerId];
    const unusedHost = host.error === 'GITHUB_CLI_NOT_FOUND'
      && !saved && current.legacyGithub?.providerId !== providerId
      && !Object.values(current.assignments[provider.host] || {}).includes(providerId)
      && !(provider.host === HOST && !current.legacyGithub && await readGithubDefaultAccount(directory));
    const active = available.find(account => account.active)?.login || null;
    const defaultAccount = available.some(account =>
      account.login.toLowerCase() === String(saved || '').toLowerCase()
      && account.state === 'success')
      ? available.find(account => account.login.toLowerCase() === saved.toLowerCase()).login
      : available.find(account => account.active && account.state === 'success')?.login
        || available.find(account => account.state === 'success')?.login
        || null;
    return {
      providerId,
      ...publicProviderDefinition(providerId),
      host: provider.host,
      hostError: host.error || null,
      ...(unusedHost ? { unconfigured: true } : {}),
      activeAccount: active,
      defaultAccount,
      accounts: available.map(account => ({
        ...account,
        providerId,
        isDefault: account.login === defaultAccount,
        endpoint: null,
      })),
      unassignedAccounts: provider.host === HOST
        ? host.accounts.filter(account => !account.providerId).map(account => ({
          login: account.login,
          active: account.active,
          state: account.state,
          classificationError: account.classificationError,
        }))
        : [],
    };
  };

  const all = async (signal, force = false) => {
    const values = await Promise.all(GITHUB_PROVIDER_IDS.map(providerId =>
      accounts(providerId, signal, force)));
    const unassigned = new Map();
    for (const provider of values) {
      for (const account of provider.unassignedAccounts) unassigned.set(account.login.toLowerCase(), account);
    }
    return { providers: values, unassignedAccounts: [...unassigned.values()] };
  };

  const resolve = async (providerId, requested, signal) => {
    validateProviderAccount(providerId, requested ?? 'placeholder');
    const available = await accounts(providerId, signal);
    if (requested !== undefined && requested !== null) {
      const login = validateGithubAccount(requested);
      const match = available.accounts.find(account =>
        account.login.toLowerCase() === login.toLowerCase());
      if (!match) throw new ProxyError('GITHUB_ACCOUNT_NOT_FOUND', 404);
      if (match.state !== 'success') throw new ProxyError('GITHUB_ACCOUNT_UNAVAILABLE', 401);
      return match.login;
    }
    if (available.defaultAccount) return available.defaultAccount;
    throw new ProxyError('GITHUB_LOGIN_REQUIRED', 401);
  };

  const setDefault = async (providerId, login, signal) => {
    const provider = providerDefinition(providerId);
    const safeLogin = await resolve(providerId, login, signal);
    await updateState(current => {
      current.defaults[providerId] = safeLogin;
      if (provider.host === HOST) current.legacyGithub = { providerId, account: safeLogin };
    });
    if (provider.host === HOST) await writeGithubDefaultAccount(directory, safeLogin);
    return safeLogin;
  };

  const assign = async (providerId, login, signal) => {
    const provider = providerDefinition(providerId);
    if (provider.host !== HOST || !['github-emu', 'github-personal'].includes(providerId)) {
      throw new ProxyError('GITHUB_ACCOUNT_ASSIGNMENT_NOT_SUPPORTED', 400);
    }
    const safeLogin = validateGithubAccount(login);
    const host = await classifiedHostAccounts(HOST, signal, true);
    const account = host.accounts.find(item =>
      item.login.toLowerCase() === safeLogin.toLowerCase());
    if (!account) throw new ProxyError('GITHUB_ACCOUNT_NOT_FOUND', 404);
    if (account.state !== 'success') throw new ProxyError('GITHUB_ACCOUNT_UNAVAILABLE', 401);
    await setAssignment(providerId, account.login);
    return account.login;
  };

  const locate = async (login, signal) => {
    const safeLogin = validateGithubAccount(login);
    for (const providerId of ['github-emu', 'github-personal']) {
      const available = await accounts(providerId, signal);
      const match = available.accounts.find(item =>
        item.login.toLowerCase() === safeLogin.toLowerCase());
      if (match) return providerId;
    }
    throw new ProxyError('GITHUB_ACCOUNT_NOT_FOUND', 404);
  };

  const legacyProvider = async (requested, signal) => {
    if (requested) return locate(requested, signal);
    const current = await state();
    if (current.legacyGithub) {
      try {
        await resolve(current.legacyGithub.providerId, current.legacyGithub.account, signal);
        return current.legacyGithub.providerId;
      } catch (error) {
        if (!(error instanceof ProxyError)
          || !['GITHUB_ACCOUNT_NOT_FOUND', 'GITHUB_ACCOUNT_UNAVAILABLE'].includes(error.code)) throw error;
      }
    }
    for (const providerId of ['github-personal', 'github-emu']) {
      const providerAccounts = await accounts(providerId, signal);
      if (providerAccounts.defaultAccount) return providerId;
    }
    return 'github-personal';
  };

  const token = async (providerId, signal, requested) => {
    const provider = providerDefinition(providerId);
    const login = await resolve(providerId, requested, signal);
    return tokenProvider(signal, login, provider.host);
  };

  const publicLoginFlow = flow => flow ? {
    id: flow.id,
    providerId: flow.providerId,
    host: flow.host,
    mode: flow.mode || 'add',
    targetAccount: flow.targetAccount || null,
    status: flow.status,
    code: flow.code,
    codeCopied: flow.codeCopied === true,
    codeCopyAttempted: flow.codeCopyAttempted === true,
    verificationUrl: flow.verificationUrl,
    startedAt: flow.startedAt,
    completedAt: flow.completedAt || null,
    addedAccounts: flow.addedAccounts || [],
    updatedAccount: flow.updatedAccount || null,
    error: flow.error || null,
    browserOpened: flow.browserOpened === true,
    browserOpenAttempted: flow.browserOpenAttempted === true,
  } : null;

  const startLogin = async (providerId, signal, options = {}) => {
    const provider = providerDefinition(providerId);
    if (provider.kind !== 'github') throw new ProxyError('INVALID_PROVIDER', 400);
    const targetAccount = options?.account ? validateGithubAccount(options.account) : null;
    for (const flow of loginFlows.values()) {
      if (flow.host === provider.host && ['starting', 'waiting'].includes(flow.status)) {
        const sameTarget = (flow.targetAccount || null) === targetAccount;
        if (flow.providerId === providerId && sameTarget) {
          return publicLoginFlow(flow);
        }
        throw new ProxyError('GITHUB_LOGIN_IN_PROGRESS', 409);
      }
    }
    const before = new Set((await listHost(provider.host, signal, true)).accounts
      .map(account => account.login.toLowerCase()));
    const child = spawnProcess('gh', [
      'auth', 'login',
      '--hostname', provider.host,
      '--web',
      '--git-protocol', 'https',
      '--skip-ssh-key',
    ], {
      env: {
        ...githubEnvironment(),
        GH_BROWSER: 'true',
        GH_PROMPT_DISABLED: '1',
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const useProviderLoginUrl = providerId === 'github-emu' && typeof provider.loginUrl === 'string' && provider.loginUrl;
    const flow = {
      id: randomUUID(),
      providerId,
      host: provider.host,
      mode: targetAccount ? 'update' : 'add',
      targetAccount,
      status: 'starting',
      code: null,
      codeCopied: false,
      codeCopyAttempted: false,
      verificationUrl: useProviderLoginUrl
        ? provider.loginUrl
        : `https://${provider.host}/login/device`,
      startedAt: new Date().toISOString(),
      completedAt: null,
      addedAccounts: [],
      updatedAccount: null,
      error: null,
      browserOpened: false,
      browserOpenAttempted: false,
      child,
      output: '',
      deadline: null,
      entered: false,
    };
    loginFlows.set(providerId, flow);
    const observe = chunk => {
      flow.output = `${flow.output}${String(chunk).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')}`.slice(-16_384);
      const code = /one-time code:\s*([A-Z0-9-]{6,20})/i.exec(flow.output)?.[1]
        || /one-time code\s*\(([A-Z0-9-]{6,20})\)/i.exec(flow.output)?.[1]
        || /device code:\s*([A-Z0-9-]{6,20})/i.exec(flow.output)?.[1];
      if (code) {
        flow.code = code.toUpperCase();
        flow.status = 'waiting';
      }
      if (!useProviderLoginUrl) {
        const verificationUrl = verificationUrlFromOutput(flow.output, provider.host);
        if (verificationUrl) flow.verificationUrl = verificationUrl;
      }
      if (flow.code && !flow.codeCopyAttempted) {
        flow.codeCopyAttempted = true;
        const codeToCopy = flow.code;
        flow.copyPromise = Promise.resolve(copyCode(codeToCopy))
          .then(copied => {
            if (loginFlows.get(providerId) === flow) flow.codeCopied = copied === true;
            return copied === true;
          })
          .catch(() => false);
      }
      if (flow.code && flow.verificationUrl && !flow.browserOpenAttempted) {
        flow.browserOpenAttempted = true;
        // Wait for clipboard copy before opening the browser so Cmd+V / Ctrl+V works immediately.
        Promise.resolve(flow.copyPromise)
          .then(() => {
            if (loginFlows.get(providerId) !== flow || !['starting', 'waiting'].includes(flow.status)) {
              return false;
            }
            return launchBrowser(flow.verificationUrl);
          })
          .then(opened => {
            if (loginFlows.get(providerId) === flow) flow.browserOpened = opened === true;
          })
          .catch(() => {});
      }
      if (!flow.entered && /press enter to open/i.test(flow.output)) {
        flow.entered = true;
        child.stdin?.write('\n');
      } else if (/authenticate git with your github credentials/i.test(flow.output)
        && !flow.confirmedGit) {
        flow.confirmedGit = true;
        child.stdin?.write('\n');
      }
    };
    child.stdout?.on('data', observe);
    child.stderr?.on('data', observe);
    child.stdin?.on?.('error', () => {});
    child.once('error', error => {
      if (loginFlows.get(providerId) !== flow) return;
      flow.status = 'failed';
      flow.error = error.code === 'ENOENT' ? 'GITHUB_CLI_NOT_FOUND' : 'GITHUB_LOGIN_PROCESS_FAILED';
      flow.completedAt = new Date().toISOString();
    });
    child.once('close', async code => {
      clearTimeout(flow.deadline);
      clearTimeout(flow.confirmGitTimer);
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      if (loginFlows.get(providerId) !== flow || flow.status === 'cancelled') return;
      if (code !== 0) {
        flow.status = 'failed';
        flow.error = flow.error || `GITHUB_LOGIN_EXIT_${code ?? 'UNKNOWN'}`;
        flow.completedAt = new Date().toISOString();
        return;
      }
      try {
        const host = await classifiedHostAccounts(provider.host, undefined, true);
        const added = host.accounts.filter(account =>
          !before.has(account.login.toLowerCase()));
        flow.addedAccounts = added.map(account => account.login);
        if (targetAccount) {
          const signedIn = /logged in as\s+([\w.@-]+)/i.exec(flow.output)?.[1];
          if (!signedIn || signedIn.toLowerCase() !== targetAccount.toLowerCase()) {
            throw new ProxyError(signedIn ? 'GITHUB_LOGIN_ACCOUNT_MISMATCH' : 'GITHUB_LOGIN_VERIFICATION_FAILED', 409);
          }
          const matched = host.accounts.find(account =>
            account.login.toLowerCase() === targetAccount.toLowerCase() && account.state === 'success');
          if (!matched || matched.providerId !== providerId) throw new ProxyError('GITHUB_LOGIN_VERIFICATION_FAILED', 409);
          flow.updatedAccount = matched.login;
        }
        if (!targetAccount && provider.host === HOST) {
          for (const account of added) await setAssignment(providerId, account.login);
        }
        flow.status = 'complete';
      } catch (error) {
        flow.status = 'failed';
        flow.error = error instanceof ProxyError ? error.code : 'GITHUB_LOGIN_VERIFICATION_FAILED';
      } finally {
        flow.completedAt = new Date().toISOString();
      }
    });
    flow.deadline = setTimeout(() => {
      if (!['complete', 'failed', 'cancelled'].includes(flow.status)) {
        flow.status = 'failed';
        flow.error = 'GITHUB_LOGIN_TIMEOUT';
        flow.completedAt = new Date().toISOString();
        child.kill('SIGTERM');
      }
    }, 10 * 60_000);
    flow.confirmGitTimer = setTimeout(() => {
      if (['starting', 'waiting'].includes(flow.status)
        && !flow.confirmedGit
        && !flow.entered) {
        flow.confirmedGit = true;
        child.stdin?.write('\n');
      }
    }, 750);
    setTimeout(() => {
      if (flow.status === 'starting') flow.status = 'waiting';
    }, 500);
    return publicLoginFlow(flow);
  };

  const loginStatus = providerId => publicLoginFlow(loginFlows.get(providerId));

  const cancelLogin = providerId => {
    const flow = loginFlows.get(providerId);
    if (!flow || !['starting', 'waiting'].includes(flow.status)) {
      return publicLoginFlow(flow);
    }
    clearTimeout(flow.deadline);
    clearTimeout(flow.confirmGitTimer);
    flow.status = 'cancelled';
    flow.completedAt = new Date().toISOString();
    flow.child.kill('SIGTERM');
    return publicLoginFlow(flow);
  };

  const removeAccount = async (providerId, login, signal) => {
    const provider = providerDefinition(providerId);
    if (provider.kind !== 'github') throw new ProxyError('INVALID_PROVIDER', 400);
    const safeLogin = validateGithubAccount(login);
    const available = await accounts(providerId, signal, true);
    const match = available.accounts.find(item => item.login.toLowerCase() === safeLogin.toLowerCase())
      || available.unassignedAccounts?.find(item => item.login.toLowerCase() === safeLogin.toLowerCase());
    if (!match) throw new ProxyError('GITHUB_ACCOUNT_NOT_FOUND', 404);
    try {
      await run('gh', ['auth', 'logout', '--hostname', provider.host, '--user', match.login], {
        env: { ...githubEnvironment(), GH_PROMPT_DISABLED: '1' },
        windowsHide: true,
        signal,
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new ProxyError(
        error?.code === 'ENOENT' ? 'GITHUB_CLI_NOT_FOUND' : 'GITHUB_ACCOUNT_REMOVE_FAILED',
        502,
      );
    }
    hostCache.delete(provider.host);
    const normalized = match.login.toLowerCase();
    await updateState(current => {
      if (current.defaults[providerId]?.toLowerCase() === normalized) {
        delete current.defaults[providerId];
      }
      if (current.legacyGithub?.account?.toLowerCase() === normalized
        && current.legacyGithub?.providerId === providerId) {
        delete current.legacyGithub;
      }
      const hostAssignments = current.assignments?.[provider.host];
      if (hostAssignments && Object.hasOwn(hostAssignments, normalized)) {
        delete hostAssignments[normalized];
      }
    });
    return match.login;
  };

  const close = () => {
    for (const providerId of loginFlows.keys()) cancelLogin(providerId);
    hostCache.clear();
  };

  return {
    listHost,
    accounts,
    all,
    resolve,
    setDefault,
    assign,
    removeAccount,
    locate,
    legacyProvider,
    token,
    startLogin,
    loginStatus,
    cancelLogin,
    close,
  };
}

export function createGithubAccountManager(directory, options = {}) {
  const manager = createProviderAccountManager(directory, {
    ...options,
    classify: options.classify || (() => 'github-personal'),
  });
  const list = async (signal, force = false) =>
    (await manager.listHost(HOST, signal, force)).accounts;
  const accounts = async (signal, force = false) => {
    const value = await manager.accounts('github-personal', signal, force);
    return {
      host: HOST,
      activeAccount: value.activeAccount,
      defaultAccount: value.defaultAccount,
      accounts: value.accounts,
    };
  };
  const setDefault = async (login, signal) =>
    manager.setDefault('github-personal', login, signal);
  return {
    list,
    accounts,
    resolve: (requested, signal) => manager.resolve('github-personal', requested, signal),
    setDefault,
    token: (signal, account) => manager.token('github-personal', signal, account),
    startLogin: signal => manager.startLogin('github-personal', signal),
    loginStatus: () => manager.loginStatus('github-personal'),
    cancelLogin: () => manager.cancelLogin('github-personal'),
    close: manager.close,
    host: HOST,
  };
}
