import { constants } from 'node:fs';
import { access, cp, lstat, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, posix, relative, sep, win32 } from 'node:path';
import { ProxyError } from '../../state.mjs';

export function windowsNativeModules(arch) {
  const cpu = arch === 'ia32' ? 'x86' : arch;
  const runtime = `@azure/msal-node-runtime/dist/windows/${cpu}`;
  return [
    `@azure/msal-node-extensions/bin/${arch}/dpapi.node`,
    `${runtime}/msal-node-runtime.node`,
    `${runtime}/msalruntime${cpu === 'x64' ? '' : `_${cpu}`}.dll`,
    'keytar/build/Release/keytar.node',
  ];
}

export const nativeModuleFile = name => /\.(?:node|dll|exe|dylib|so(?:\.\d+)*)$/i.test(name);

export async function copyWindowsDependencies(source, destination, arch = process.arch) {
  const modules = join(source, 'node_modules');
  const required = new Set(windowsNativeModules(arch));
  const folders = new Set([...required].map(name => posix.dirname(name)));
  await cp(modules, join(destination, 'node_modules'), {
    recursive: true,
    async filter(path) {
      if (basename(path).startsWith('.')) return false;
      const info = await lstat(path);
      if (info.isDirectory()) return true;
      if (!info.isFile()) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
      if (!nativeModuleFile(path)) return true;
      const name = relative(modules, path).split(sep).join('/');
      required.delete(name);
      // MSAL ships all operating systems together. Keep its JS and notices, but only this host's binaries.
      return !/^@azure\/msal-node-(?:extensions\/bin|runtime\/dist)\//.test(name) || folders.has(posix.dirname(name));
    },
  });
  if (required.size) throw new ProxyError('M365_BROKER_NOT_INSTALLED', 503);
}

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
