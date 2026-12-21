import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { posix, win32 } from 'node:path';

// GUI apps and launch agents do not necessarily inherit paths from the user's shell.
export function servicePath(env = process.env, platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix;
  const key = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const entries = (key ? env[key] : '').split(path.delimiter).filter(Boolean);
  if (platform === 'darwin') entries.push('/opt/homebrew/bin', '/usr/local/bin');
  if (platform === 'win32') {
    if (env.ProgramFiles) entries.push(win32.join(env.ProgramFiles, 'GitHub CLI'));
    if (env.LOCALAPPDATA) entries.push(win32.join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI'));
  }
  return [...new Set(entries)].join(path.delimiter);
}

export async function findGitHubCli(env = process.env, platform = process.platform) {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  for (const item of servicePath(env, platform).split(path.delimiter)) {
    const folder = item.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(folder)) continue;
    const file = path.join(folder, windows ? 'gh.exe' : 'gh');
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return true;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return false;
}

export function brokerInstalled() {
  if (process.platform !== 'win32') return null;
  try {
    const require = createRequire(import.meta.url);
    const { NativeBrokerPlugin } = require('@azure/msal-node-extensions');
    // The JS export also exists when MSAL substitutes a stub for an unloadable native binary.
    return typeof NativeBrokerPlugin === 'function' && new NativeBrokerPlugin().isBrokerAvailable === true;
  } catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(error.code)) throw error;
    return false;
  }
}
