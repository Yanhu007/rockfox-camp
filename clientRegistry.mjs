import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, constants, lstat, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CLIENT_APPS } from './clientApps.mjs';
import { appExecutable, checkGatewaySettings } from './antigravity.mjs';
import { focusWindowsProcess, inspectPortable, openPortable, verifyDesktopStarted } from './desktopPlatform.mjs';
import { sameDesktopState } from './admin/modules/lifecycle.js';
import { ProxyError } from './state.mjs';
import { runPowerShell } from './windows.mjs';

const execute = promisify(execFile);
const desktop = ['darwin', 'win32'];
export const CLIENT_REGISTRY = [
  { id: 'codex', name: 'ChatGPT / Codex', publisher: 'OpenAI', kind: 'desktop', platforms: desktop,
    url: 'https://chatgpt.com/download/', ...macApp('codex'), team: '2DC432GLL2', installer: 'mac-app' },
  { id: 'codex-cli', name: 'Codex CLI', publisher: 'OpenAI', kind: 'cli',
    platforms: ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'],
    aliases: ['codex', 'openai codex', 'codex cli'], installer: 'codex-cli',
    url: 'https://github.com/openai/codex' },
  { id: 'claude', name: 'Claude Desktop', publisher: 'Anthropic', kind: 'desktop', platforms: desktop,
    url: 'https://claude.com/download', ...macApp('claude'), team: 'Q6L2SF6YDW', installer: 'mac-app' },
  { id: 'claude-code', name: 'Claude Code', publisher: 'Anthropic', kind: 'cli',
    platforms: ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'],
    aliases: ['claude', 'claude cli', 'claude code', 'anthropic claude code'], installer: 'claude-code',
    url: 'https://code.claude.com/docs/en/overview' },
  { id: 'vscode', name: 'VS Code Copilot', publisher: 'Microsoft', kind: 'ide', platforms: [...desktop, 'linux'],
    aliases: ['visual studio code', 'github copilot'], url: 'https://code.visualstudio.com/download',
    bundle: 'com.microsoft.VSCode', app: '/Applications/Visual Studio Code.app', team: 'UBF8T346G9', installer: 'mac-app' },
  { id: 'antigravity-app', name: 'Google Antigravity App', publisher: 'Google', kind: 'desktop',
    platforms: ['darwin', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'], url: 'https://antigravity.google/download/', minimum: '2.15.0',
    bundle: 'com.google.antigravity', app: '/Applications/Antigravity.app', team: 'EQHXZ8M8AV', installer: 'mac-app' },
  { id: 'antigravity-cli', name: 'Google Antigravity CLI', publisher: 'Google', kind: 'cli',
    platforms: ['darwin-arm64', 'linux-x64', 'win32-x64', 'win32-arm64'], aliases: ['agy'], minimum: '1.2.15', installer: 'agy-darwin-arm64',
    url: 'https://antigravity.google/docs/getting-started/?tab=cli' },
];

function macApp(id) {
  return { bundle: CLIENT_APPS[id].darwinBundleId, app: CLIENT_APPS[id].darwinAppPath };
}

export function supportsClient(entry, platform, arch) {
  return entry.platforms.includes(platform) || entry.platforms.includes(`${platform}-${arch}`);
}

export async function openDesktop(entry, { home, platform, running, expected, env = process.env, verified = false }) {
  if (home !== homedir() || process.platform !== platform || !entry.app) {
    throw new ProxyError('CLIENT_OPEN_UNAVAILABLE', 409);
  }
  try {
    if (platform !== 'darwin') return await openPortable(entry.id, { home, platform, env }, running, expected, undefined, verified);
    if (expected && !sameDesktopState(expected, await inspectMacApp(entry, home))) {
      throw new ProxyError('CLIENT_STATE_CHANGED', 409);
    }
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
      if (expected) await verifyDesktopStarted(() => inspectMacApp(entry, home), expected);
    }
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('CLIENT_OPEN_FAILED', 409);
  }
}

export async function findAgy(home = homedir(), env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    const paths = [
      ...(env.PATH || env.Path || '').split(';').map(p => p.trim().replace(/^"|"$/g, '')),
      win32.join(local, 'agy', 'bin'),
      win32.join(home, '.local', 'bin'),
    ];
    for (const dir of new Set(paths.filter(p => p && win32.isAbsolute(p)))) {
      const file = win32.join(dir, 'agy.exe');
      try { await lstat(file); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!(await stat(file)).isFile()) throw new ProxyError('INVALID_AGY_EXECUTABLE', 409);
      return file;
    }
    return null;
  }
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

const verifiedAgyFiles = new Map();

export async function verifyAgy(file, platform = process.platform) {
  if (platform === 'win32') {
    const info = await stat(file);
    const cached = verifiedAgyFiles.get(file);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return;
    const result = JSON.parse(await runPowerShell(`
      $sig = Get-AuthenticodeSignature -LiteralPath $env:ROCKFOX_AGY
      @{ valid = ($sig.Status -eq 'Valid'); publisher = if ($sig.SignerCertificate) {
           $sig.SignerCertificate.GetNameInfo('SimpleName', $false) } else { $null } } | ConvertTo-Json -Compress
    `, { vars: { ROCKFOX_AGY: file }, timeout: 15000 }));
    if (!result.valid || result.publisher !== 'Google LLC') {
      throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502);
    }
    verifiedAgyFiles.set(file, { size: info.size, mtimeMs: info.mtimeMs });
    return;
  }
  await execute('/usr/bin/codesign', ['--verify', '--strict', '-R',
    '=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"', file], { timeout: 15000 });
}

export function compareVersions(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return null;
  if (!/^\d+(?:\.\d+)*$/.test(a) || !/^\d+(?:\.\d+)*$/.test(b)) return null;
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l > r ? 1 : -1;
  }
  return 0;
}

export function compatibleVersion(version, minimum) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const diff = compareVersions(version, minimum);
  return diff !== null && diff >= 0;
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

function missingFile(error) {
  if (error.code === 'ENOENT') return null;
  throw error;
}

async function vscodeResources(path, platform) {
  if (platform === 'darwin') return join(path, 'Contents', 'Resources');
  const root = dirname(path);
  if (platform === 'win32') {
    // Multiple builds can coexist. Read the active launcher's directory token, never execute it.
    const launcher = await readFile(join(root, 'bin', 'code.cmd'), 'utf8').catch(missingFile);
    const build = /^"%~dp0\.\.\\Code\.exe"\s+"%~dp0\.\.\\([a-f0-9]{10})\\resources\\app\\out\\cli\.js"/im.exec(launcher ?? '')?.[1];
    if (build) return join(root, build, 'resources');
  }
  return join(root, 'resources');
}

export async function detectCopilotExtension(path, { home, platform }) {
  try {
    const extensions = await readdir(join(home, '.vscode', 'extensions'), { withFileTypes: true }).catch(missingFile);
    if (extensions?.some(item => item.isDirectory() && /^github\.copilot(?:-chat)?-\d/i.test(item.name))) return true;
    const resources = await vscodeResources(path, platform);
    const manifest = await readFile(join(resources, 'app', 'extensions', 'copilot', 'package.json'), 'utf8').catch(missingFile);
    if (manifest === null) return false;
    const extension = JSON.parse(manifest);
    if (typeof extension?.publisher !== 'string' || typeof extension.name !== 'string') return null;
    return /^github$/i.test(extension.publisher) && /^copilot(?:-chat)?$/i.test(extension.name);
  } catch (error) {
    if (error instanceof SyntaxError || ['EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

async function inspectDesktop(entry, context) {
  const { home, platform } = context;
  const result = platform === 'darwin' ? await inspectMacApp(entry, home) : await inspectPortable(entry.id, context);
  if (result.status !== 'installed') return result;
  if (entry.minimum && !compatibleVersion(result.version, entry.minimum)) {
    return { ...result, status: 'incompatible', code: 'ANTIGRAVITY_APP_UPDATE_REQUIRED' };
  }
  if (entry.id === 'vscode') result.extensionDetected = await detectCopilotExtension(result.path, context);
  return result;
}

const verifiedCodexCli = new Map();

export async function findCodexCli(home = homedir(), env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    const roaming = env.APPDATA || win32.join(home, 'AppData', 'Roaming');
    const paths = [
      win32.join(local, 'codex', 'bin'),
      ...(env.PATH || env.Path || '').split(';').map(p => p.trim().replace(/^"|"$/g, '')),
      win32.join(roaming, 'npm'),
      win32.join(home, '.local', 'bin'),
    ];
    for (const dir of new Set(paths.filter(p => p && win32.isAbsolute(p)))) {
      for (const name of ['codex.exe', 'codex.cmd', 'codex.ps1']) {
        const file = win32.join(dir, name);
        try { await lstat(file); }
        catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        if ((await stat(file)).isFile()) return file;
      }
    }
    return null;
  }
  const paths = [join(home, '.local', 'bin'), ...(env.PATH || '').split(':')];
  if (home === homedir()) paths.push('/opt/homebrew/bin', '/usr/local/bin');
  for (const dir of new Set(paths.filter(isAbsolute))) {
    const file = join(dir, 'codex');
    try { await lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!(await stat(file)).isFile()) continue;
    await access(file, constants.X_OK);
    return file;
  }
  return null;
}

async function readCodexCliVersion(file, platform = process.platform) {
  const info = await stat(file);
  const cached = verifiedCodexCli.get(file);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.version;
  let stdout = '';
  try {
    if (platform === 'win32' && /\.cmd$/i.test(file)) {
      ({ stdout } = await execute(process.env.ComSpec || 'cmd.exe', ['/d', '/c', file, '--version'], { timeout: 10000, windowsHide: true }));
    } else if (platform === 'win32' && /\.ps1$/i.test(file)) {
      ({ stdout } = await execute('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, '--version'], { timeout: 10000, windowsHide: true }));
    } else {
      ({ stdout } = await execute(file, ['--version'], { timeout: 10000, windowsHide: true }));
    }
  } catch {
    return null;
  }
  const version = stdout.match(/\d+\.\d+\.\d+/)?.[0] || null;
  verifiedCodexCli.set(file, { size: info.size, mtimeMs: info.mtimeMs, version });
  return version;
}

export async function codexCliSessionArgs(file, run = execute) {
  const binary = await realpath(file);
  if (!/^codex(?:\.exe)?$/i.test(basename(binary))) return [];
  const bin = dirname(binary);
  const manifest = join(basename(bin) === 'bin' ? dirname(bin) : bin, 'codex-package.json');
  if ((await stat(manifest).catch(missingFile))?.isFile()) return [];
  // Older Camp installs contain just the CLI. Only opt into the embedded server when advertised.
  const { stdout } = await run(file, ['--help'], { timeout: 10000, windowsHide: true });
  return /^\s*--no-daemon(?:\s|$)/m.test(stdout) ? ['--no-daemon'] : [];
}

export async function openCodexCliSession({ directory, home = homedir(), platform = process.platform, env = process.env }) {
  if (home !== homedir() || platform !== process.platform) {
    throw new ProxyError('CLIENT_OPEN_UNAVAILABLE', 409);
  }
  const file = await findCodexCli(home, env, platform);
  if (!file) throw new ProxyError('CLIENT_OPEN_UNAVAILABLE', 409);
  const args = await codexCliSessionArgs(file);
  if (platform === 'win32') {
    const quoteCmd = value => `"${String(value).replaceAll('"', '""')}"`;
    const scriptPath = join(directory || home, `codex-cli-${randomUUID()}.cmd`);
    const invoke = /\.ps1$/i.test(file)
      ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${quoteCmd(file)}`
      : /\.cmd$/i.test(file) ? `call ${quoteCmd(file)}` : quoteCmd(file);
    const lines = [
      '@echo off',
      'setlocal',
      `cd /d ${quoteCmd(home)}`,
      `set "PATH=${dirname(file)};%PATH%"`,
      [invoke, ...args].join(' '),
      'set "RC=%ERRORLEVEL%"',
      'if not "%RC%"=="0" (echo.& echo Codex CLI exited with code %RC%.& pause)',
      'del /f /q "%~f0" >nul 2>&1',
      'exit /b %RC%',
      '',
    ].join('\r\n');
    await writeFile(scriptPath, lines, { flag: 'wx' });
    const child = spawn(process.env.ComSpec || 'cmd.exe',
      ['/c', 'start', '"Codex CLI"', 'cmd.exe', '/c', quoteCmd(scriptPath)], {
        cwd: home, detached: true, stdio: 'ignore', windowsVerbatimArguments: true,
      });
    await once(child, 'spawn');
    child.unref();
    void focusWindowsProcess({ title: 'Codex CLI', waitMs: 3000 });
    return;
  }
  if (platform === 'linux') {
    const child = spawn('/usr/bin/x-terminal-emulator', ['-e', file, ...args], {
      cwd: home, env: { ...process.env, PATH: `${dirname(file)}:${process.env.PATH || ''}` },
      detached: true, stdio: 'ignore',
    });
    await once(child, 'spawn');
    child.unref();
    return;
  }
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const scriptPath = join(directory || home, `codex-cli-${randomUUID()}.command`);
  const script = ['#!/bin/sh', 'set -eu', '/bin/rm -f "$0"', 'cd "$HOME"',
    `export PATH=${quote(dirname(file))}:"$PATH"`, ['exec', quote(file), ...args].join(' '), ''].join('\n');
  await writeFile(scriptPath, script, { mode: 0o700, flag: 'wx' });
  try {
    await execute('/usr/bin/open', ['-b', 'com.apple.Terminal', scriptPath], { timeout: 10000 });
    for (let i = 0; i < 50; i++) {
      try { await access(scriptPath); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      await delay(200);
    }
    throw new ProxyError('CLIENT_OPEN_FAILED', 504);
  } finally {
    await rm(scriptPath, { force: true });
  }
}

const verifiedClaudeCode = new Map();
const verifiedAgyVersion = new Map();

export async function findClaudeCode(home = homedir(), env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    const roaming = env.APPDATA || win32.join(home, 'AppData', 'Roaming');
    const paths = [
      win32.join(local, 'claude-code', 'bin'),
      win32.join(home, '.local', 'bin'),
      ...(env.PATH || env.Path || '').split(';').map(p => p.trim().replace(/^"|"$/g, '')),
      win32.join(roaming, 'npm'),
    ];
    for (const dir of new Set(paths.filter(p => p && win32.isAbsolute(p)))) {
      for (const name of ['claude.exe', 'claude.cmd', 'claude.ps1']) {
        const file = win32.join(dir, name);
        try { await lstat(file); }
        catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        if ((await stat(file)).isFile()) return file;
      }
    }
    return null;
  }
  const paths = [join(home, '.local', 'bin'), ...(env.PATH || '').split(':')];
  if (home === homedir()) paths.push('/opt/homebrew/bin', '/usr/local/bin');
  for (const dir of new Set(paths.filter(isAbsolute))) {
    const file = join(dir, 'claude');
    try { await lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!(await stat(file)).isFile()) continue;
    await access(file, constants.X_OK);
    return file;
  }
  return null;
}

async function readCliVersion(file, cache, platform = process.platform) {
  const info = await stat(file);
  const cached = cache.get(file);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.version;
  let stdout = '';
  try {
    if (platform === 'win32' && /\.cmd$/i.test(file)) {
      ({ stdout } = await execute(process.env.ComSpec || 'cmd.exe', ['/d', '/c', file, '--version'], { timeout: 10000, windowsHide: true }));
    } else if (platform === 'win32' && /\.ps1$/i.test(file)) {
      ({ stdout } = await execute('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, '--version'], { timeout: 10000, windowsHide: true }));
    } else {
      ({ stdout } = await execute(file, ['--version'], { timeout: 10000, windowsHide: true }));
    }
  } catch {
    return null;
  }
  const version = stdout.match(/\d+\.\d+\.\d+/)?.[0] || null;
  cache.set(file, { size: info.size, mtimeMs: info.mtimeMs, version });
  return version;
}

export async function verifyClaudeCode(file, platform = process.platform) {
  if (platform === 'win32') {
    const result = JSON.parse(await runPowerShell(`
      $sig = Get-AuthenticodeSignature -LiteralPath $env:ROCKFOX_CLAUDE
      @{ valid = ($sig.Status -eq 'Valid'); publisher = if ($sig.SignerCertificate) {
           $sig.SignerCertificate.GetNameInfo('SimpleName', $false) } else { $null } } | ConvertTo-Json -Compress
    `, { vars: { ROCKFOX_CLAUDE: file }, timeout: 15000 }));
    if (!result.valid || !['Anthropic, PBC', 'Anthropic PBC'].includes(result.publisher)) {
      throw new ProxyError('CLIENT_SIGNATURE_FAILED', 502);
    }
    return;
  }
  if (platform === 'darwin') {
    await execute('/usr/bin/codesign', ['--verify', '--strict', '-R',
      '=anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"',
      file], { timeout: 15000 });
  }
}

export async function openClaudeCodeSession({ directory, home = homedir(), platform = process.platform, env = process.env }) {
  if (home !== homedir() || platform !== process.platform) {
    throw new ProxyError('CLIENT_OPEN_UNAVAILABLE', 409);
  }
  const file = await findClaudeCode(home, env, platform);
  if (!file) throw new ProxyError('CLIENT_OPEN_UNAVAILABLE', 409);
  if (platform === 'win32') {
    const quoteCmd = value => `"${String(value).replaceAll('"', '""')}"`;
    const scriptPath = join(directory || home, `claude-code-${randomUUID()}.cmd`);
    const invoke = /\.ps1$/i.test(file)
      ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${quoteCmd(file)}`
      : /\.cmd$/i.test(file) ? `call ${quoteCmd(file)}` : quoteCmd(file);
    const lines = [
      '@echo off',
      'setlocal',
      `cd /d ${quoteCmd(home)}`,
      `set "PATH=${dirname(file)};%PATH%"`,
      invoke,
      'set "RC=%ERRORLEVEL%"',
      'if not "%RC%"=="0" (echo.& echo Claude Code exited with code %RC%.& pause)',
      'del /f /q "%~f0" >nul 2>&1',
      'exit /b %RC%',
      '',
    ].join('\r\n');
    await writeFile(scriptPath, lines, { flag: 'wx' });
    const child = spawn(process.env.ComSpec || 'cmd.exe',
      ['/c', 'start', '"Claude Code"', 'cmd.exe', '/c', quoteCmd(scriptPath)], {
        cwd: home, detached: true, stdio: 'ignore', windowsVerbatimArguments: true,
      });
    await once(child, 'spawn');
    child.unref();
    void focusWindowsProcess({ title: 'Claude Code', waitMs: 3000 });
    return;
  }
  if (platform === 'linux') {
    const child = spawn('/usr/bin/x-terminal-emulator', ['-e', file], {
      cwd: home, env: { ...process.env, PATH: `${dirname(file)}:${process.env.PATH || ''}` },
      detached: true, stdio: 'ignore',
    });
    await once(child, 'spawn');
    child.unref();
    return;
  }
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const scriptPath = join(directory || home, `claude-code-${randomUUID()}.command`);
  const script = ['#!/bin/sh', 'set -eu', '/bin/rm -f "$0"', 'cd "$HOME"',
    `export PATH=${quote(dirname(file))}:"$PATH"`, `exec ${quote(file)}`, ''].join('\n');
  await writeFile(scriptPath, script, { mode: 0o700, flag: 'wx' });
  try {
    await execute('/usr/bin/open', ['-b', 'com.apple.Terminal', scriptPath], { timeout: 10000 });
    for (let i = 0; i < 50; i++) {
      try { await access(scriptPath); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      await delay(200);
    }
    throw new ProxyError('CLIENT_OPEN_FAILED', 504);
  } finally {
    await rm(scriptPath, { force: true });
  }
}

export async function detectClient(entry, { home, platform, env }) {
  if (home !== homedir() || platform !== process.platform) return { status: 'unknown' };
  if (entry.id === 'codex-cli') {
    const file = await findCodexCli(home, env, platform);
    if (!file) return { status: 'missing' };
    const version = await readCodexCliVersion(file, platform);
    const display = platform === 'win32'
      ? (file.toLowerCase().startsWith(`${home.toLowerCase()}\\`) ? `~${file.slice(home.length)}` : file)
      : (file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file);
    return { status: 'installed', path: display, ...(version ? { version } : {}) };
  }
  if (entry.id === 'claude-code') {
    const file = await findClaudeCode(home, env, platform);
    if (!file) return { status: 'missing' };
    const version = await readCliVersion(file, verifiedClaudeCode, platform);
    const display = platform === 'win32'
      ? (file.toLowerCase().startsWith(`${home.toLowerCase()}\\`) ? `~${file.slice(home.length)}` : file)
      : (file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file);
    return { status: 'installed', path: display, ...(version ? { version } : {}) };
  }
  if (entry.id.startsWith('antigravity-')) await checkGatewaySettings();
  if (entry.id === 'antigravity-cli') {
    const file = await findAgy(home, env, platform);
    if (!file) return { status: 'missing' };
    if (platform === 'darwin' || platform === 'win32') await verifyAgy(file, platform);
    const version = await readCliVersion(file, verifiedAgyVersion, platform);
    const display = platform === 'win32'
      ? (file.toLowerCase().startsWith(`${home.toLowerCase()}\\`) ? `~${file.slice(home.length)}` : file)
      : (file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file);
    return { status: 'installed', path: display, ...(version ? { version } : {}) };
  }
  return inspectDesktop(entry, { home, platform, env });
}
