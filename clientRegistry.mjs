import { execFile } from 'node:child_process';
import { access, constants, lstat, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { CLIENT_APPS } from './clientApps.mjs';
import { appExecutable, checkGatewaySettings } from './antigravity.mjs';
import { inspectPortable, openPortable } from './desktopPlatform.mjs';
import { ProxyError } from './state.mjs';

const execute = promisify(execFile);
const desktop = ['darwin', 'win32'];
export const CLIENT_REGISTRY = [
  { id: 'codex', name: 'ChatGPT / Codex', publisher: 'OpenAI', kind: 'desktop', platforms: desktop,
    url: 'https://chatgpt.com/download/', ...macApp('codex'), team: '2DC432GLL2', installer: 'mac-app' },
  { id: 'claude', name: 'Claude Desktop', publisher: 'Anthropic', kind: 'desktop', platforms: desktop,
    url: 'https://claude.com/download', ...macApp('claude'), team: 'Q6L2SF6YDW', installer: 'mac-app' },
  { id: 'vscode', name: 'VS Code Copilot', publisher: 'Microsoft', kind: 'ide', platforms: [...desktop, 'linux'],
    aliases: ['visual studio code', 'github copilot'], url: 'https://code.visualstudio.com/download',
    bundle: 'com.microsoft.VSCode', app: '/Applications/Visual Studio Code.app', team: 'UBF8T346G9', installer: 'mac-app' },
  { id: 'antigravity-app', name: 'Google Antigravity App', publisher: 'Google', kind: 'desktop',
    platforms: ['darwin', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'], url: 'https://antigravity.google/download/', minimum: '2.15.0',
    bundle: 'com.google.antigravity', app: '/Applications/Antigravity.app', team: 'EQHXZ8M8AV', installer: 'mac-app' },
  { id: 'antigravity-cli', name: 'Google Antigravity CLI', publisher: 'Google', kind: 'cli',
    platforms: ['darwin-arm64', 'linux-x64'], aliases: ['agy'], minimum: '1.2.15', installer: 'agy-darwin-arm64',
    url: 'https://antigravity.google/docs/getting-started/?tab=cli' },
];

function macApp(id) {
  return { bundle: CLIENT_APPS[id].darwinBundleId, app: CLIENT_APPS[id].darwinAppPath };
}

export function supportsClient(entry, platform, arch) {
  return entry.platforms.includes(platform) || entry.platforms.includes(`${platform}-${arch}`);
}

export async function openDesktop(entry, { home, platform, running, env = process.env }) {
  if (home !== homedir() || process.platform !== platform || !entry.app) {
    throw new ProxyError('CLIENT_OPEN_UNAVAILABLE', 409);
  }
  try {
    if (platform !== 'darwin') return await openPortable(entry.id, { home, platform, env }, running);
    if (running) {
      // Do not start another instance if the inspected application has exited.
      await execute('/usr/bin/osascript', ['-e',
        `if application id "${entry.bundle}" is running then
           tell application id "${entry.bundle}" to activate
         else
           error "not running"
         end if`], { timeout: 5000 });
    } else {
      await execute('/usr/bin/open', [entry.app], { timeout: 10000 });
    }
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('CLIENT_OPEN_FAILED', 409);
  }
}

export async function findAgy(home = homedir(), env = process.env) {
  const paths = [...(env.PATH || '').split(':'), join(home, '.local', 'bin')];
  if (home === homedir()) paths.push('/opt/homebrew/bin', '/usr/local/bin');
  for (const path of new Set(paths.filter(isAbsolute))) {
    const file = join(path, 'agy');
    try { await lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!(await stat(file)).isFile()) throw new ProxyError('INVALID_AGY_EXECUTABLE', 409);
    await access(file, constants.X_OK);
    return file;
  }
  return null;
}

export async function verifyAgy(file) {
  await execute('/usr/bin/codesign', ['--verify', '--strict', '-R',
    '=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"', file], { timeout: 15000 });
}

export function compatibleVersion(version, minimum) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const parts = version.split('.').map(Number);
  for (const [i, required] of minimum.split('.').map(Number).entries()) {
    if (parts[i] !== required) return parts[i] > required;
  }
  return true;
}

async function inspectMacApp(entry, home) {
  try { await lstat(entry.app); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try {
      await access(join(home, entry.app.slice(1)));
      return { status: 'unknown', code: 'CLIENT_NONSTANDARD_LOCATION' };
    } catch (other) {
      if (other.code !== 'ENOENT') throw other;
    }
    try { await access('/Applications', constants.W_OK); }
    catch (denied) {
      if (denied.code === 'EACCES' || denied.code === 'EPERM') return { status: 'missing', manual: true };
      throw denied;
    }
    return { status: 'missing' };
  }
  const info = async field => (await execute('/usr/bin/plutil',
    ['-extract', field, 'raw', '-o', '-', join(entry.app, 'Contents/Info.plist')], { timeout: 5000 })).stdout.trim();
  const bundle = await info('CFBundleIdentifier');
  if (bundle !== entry.bundle) throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
  const version = await info('CFBundleShortVersionString');
  const result = { status: 'installed', path: entry.app, version };
  if (entry.minimum && !compatibleVersion(version, entry.minimum)) return { ...result, status: 'incompatible' };
  if (entry.id === 'antigravity-app') await appExecutable();
  const { stdout } = await execute('/bin/ps', ['-U', String(process.getuid()), '-o', 'lstart=,pid=,comm='],
    { timeout: 5000, env: { LC_ALL: 'C' } });
  const prefix = `${entry.app}/Contents/MacOS/`;
  result.running = false;
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line.slice(24));
    if (!match?.[2].startsWith(prefix)) continue;
    result.running = true;
    const startedAt = Date.parse(line.slice(0, 24));
    if (Number.isFinite(startedAt) && (!result.startedAt || startedAt < result.startedAt)) {
      result.startedAt = startedAt;
      result.pid = Number(match[1]);
    }
  }
  return result;
}

async function inspectDesktop(entry, context) {
  const { home, platform } = context;
  const result = platform === 'darwin' ? await inspectMacApp(entry, home) : await inspectPortable(entry.id, context);
  if (result.status !== 'installed') return result;
  if (entry.minimum && !compatibleVersion(result.version, entry.minimum)) {
    return { ...result, status: 'incompatible', code: 'ANTIGRAVITY_APP_UPDATE_REQUIRED' };
  }
  if (entry.id === 'vscode') {
    const extensions = await readdir(join(home, '.vscode', 'extensions')).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    result.extensionDetected = extensions.some(name => /^github\.copilot(?:-chat)?-\d/i.test(name));
  }
  return result;
}

export async function detectClient(entry, { home, platform, env }) {
  if (home !== homedir() || platform !== process.platform) return { status: 'unknown' };
  if (entry.id.startsWith('antigravity-')) await checkGatewaySettings();
  if (entry.id === 'antigravity-cli') {
    const file = await findAgy(home, env);
    if (!file) return { status: 'missing' };
    if (platform === 'darwin') await verifyAgy(file);
    return { status: 'installed', path: file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file };
  }
  return inspectDesktop(entry, { home, platform, env });
}
