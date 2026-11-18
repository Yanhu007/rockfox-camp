import { mkdir, readFile, writeFile, rename, chmod, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export class ProxyError extends Error {
  constructor(code, status = 502, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function stateDirectory(platform = process.platform, env = process.env, home = homedir()) {
  if (env.COPILOT_PROXY_HOME) return env.COPILOT_PROXY_HOME;
  if (platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'copilot-llm-proxy');
  }
  return join(home, 'Library', 'Application Support', 'copilot-llm-proxy');
}

export async function writePrivate(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export async function initialize(directory = stateDirectory()) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const keyPath = join(directory, 'proxy.key');
  try {
    await writeFile(keyPath, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await chmod(keyPath, 0o600);
  const key = (await readFile(keyPath, 'utf8')).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new ProxyError('INVALID_LOCAL_KEY', 500);
  return { directory, key };
}

export async function readAccount(directory) {
  try {
    const account = JSON.parse(await readFile(join(directory, 'm365-account.json'), 'utf8'));
    if (typeof account.nativeAccountId !== 'string' || !account.nativeAccountId
      || typeof account.homeAccountId !== 'string' || !account.homeAccountId) {
      throw new ProxyError('INVALID_M365_ACCOUNT', 500);
    }
    return account;
  } catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('M365_LOGIN_REQUIRED', 401);
    throw error;
  }
}

export async function createAudit(directory) {
  const path = join(directory, 'gateway.log');
  const handle = await open(path, 'a', 0o600);
  await handle.close();
  await chmod(path, 0o600);
  let queue = Promise.resolve();
  return async record => {
    // Keep diagnostics bounded without retaining prompts, URLs, model payloads or credentials.
    const line = JSON.stringify({ timestamp: new Date().toISOString(), source: 'copilot-proxy', ...record });
    const write = queue.then(async () => {
      if ((await stat(path)).size > 5 * 1024 * 1024) await rename(path, `${path}.1`);
      const file = await open(path, 'a', 0o600);
      try { await file.write(`${line}\n`); } finally { await file.close(); }
    });
    queue = write.catch(() => {});
    await write;
  };
}
