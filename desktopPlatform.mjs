import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, constants, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { ProxyError } from './state.mjs';

const execute = promisify(execFile);
const windowsApps = {
  codex: ['ChatGPT', 'ChatGPT.exe', 'OpenAI'],
  claude: ['Claude', 'Claude.exe', 'Anthropic'],
  vscode: ['Microsoft VS Code', 'Code.exe', 'Microsoft Corporation'],
  'antigravity-app': ['Antigravity', 'Antigravity.exe', 'Google LLC'],
};

export function desktopCandidates(id, { home, platform, env }) {
  if (platform === 'win32' && Object.hasOwn(windowsApps, id)) {
    const [product, exe] = windowsApps[id];
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    return [win32.join(local, 'Programs'), local, env.ProgramFiles || 'C:\\Program Files']
      .map(root => win32.join(root, product, exe));
  }
  if (platform !== 'linux') return [];
  if (id === 'vscode') return ['/usr/share/code/code', '/snap/code/current/usr/share/code/code'];
  if (id === 'antigravity-app') return ['/opt/Antigravity/antigravity', '/usr/share/antigravity/antigravity'];
  return [];
}

async function powershell(script, vars) {
  const command = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execute(command, ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`],
  { timeout: 15000, windowsHide: true, env: { ...process.env, ...vars } });
  return stdout.trim();
}

async function inspectWindows(id, path) {
  const result = JSON.parse(await powershell(`
    $file = Get-Item -LiteralPath $env:ROCKFOX_APP
    $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
    $process = Get-Process -Name $file.BaseName -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -eq $file.FullName } | Sort-Object StartTime | Select-Object -First 1
    @{ valid = ($signature.Status -eq 'Valid'); publisher = if ($signature.SignerCertificate) {
         $signature.SignerCertificate.GetNameInfo('SimpleName', $false) } else { $null };
       version = $file.VersionInfo.ProductVersion; pid = $process.Id;
       startedAt = if ($process) { ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() } else { $null }
    } | ConvertTo-Json -Compress`, { ROCKFOX_APP: path }));
  const publisher = windowsApps[id][2];
  if (!result.valid || ![publisher, `${publisher}, Inc.`, `${publisher}, L.L.C.`, `${publisher}, PBC`].includes(result.publisher)) {
    throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
  }
  const version = result.version?.match(/^\d+\.\d+\.\d+/)?.[0];
  return { status: 'installed', path, version, running: Boolean(result.pid), pid: result.pid, startedAt: result.startedAt };
}

export function nativeContext() {
  return { platform: process.platform, home: homedir(), env: process.env };
}

export async function inspectPortable(id, context = nativeContext()) {
  const candidates = desktopCandidates(id, context);
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (context.platform === 'win32') return inspectWindows(id, path);
    const binary = await realpath(path);
    const info = await stat(binary);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)) throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
    const { stdout } = await execute('/bin/ps', ['-U', String(process.getuid()), '-o', 'pid=,etimes=,comm='],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    const result = { status: 'installed', path, running: false };
    for (const line of stdout.split('\n')) {
      const [pid, elapsed, command] = line.trim().split(/\s+/);
      if (!/^(code|antigravity)$/i.test(command)) continue;
      let executable;
      try { executable = await readlink(`/proc/${pid}/exe`); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (executable !== binary) continue;
      const startedAt = Date.now() - Number(elapsed) * 1000;
      if (!result.running || startedAt < result.startedAt) Object.assign(result, { running: true, startedAt, pid: Number(pid) });
    }
    try {
      const metadata = JSON.parse(await readFile(join(dirname(binary), 'resources/app/package.json'), 'utf8'));
      if (/^\d+\.\d+\.\d+$/.test(metadata.version)) result.version = metadata.version;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return result;
  }
  return { status: candidates.length ? 'missing' : 'unsupported', manual: true };
}

export async function openPortable(id, context, running) {
  const app = await inspectPortable(id, context);
  if (app.status !== 'installed' || app.running !== running) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
  if (running) {
    if (context.platform === 'win32') {
      await powershell(`if (-not (New-Object -ComObject WScript.Shell).AppActivate([int]$env:ROCKFOX_PID)) { throw 'Unavailable' }`,
        { ROCKFOX_PID: String(app.pid) });
      return;
    }
    if (!context.env.DISPLAY) throw new ProxyError('CLIENT_FOCUS_UNAVAILABLE', 409);
    const { stdout } = await execute('/usr/bin/wmctrl', ['-lp'], { timeout: 5000 });
    const window = stdout.split('\n').map(line => line.split(/\s+/)).find(fields => Number(fields[2]) === app.pid);
    if (!window) throw new ProxyError('CLIENT_FOCUS_UNAVAILABLE', 409);
    await execute('/usr/bin/wmctrl', ['-ia', window[0]], { timeout: 5000 });
    return;
  }
  const env = { ...context.env };
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GATEWAY_API_KEY']) delete env[name];
  const child = spawn(app.path, [], { cwd: context.home, env, detached: true, stdio: 'ignore', shell: false });
  await once(child, 'spawn');
  child.unref();
}

export async function quitWindowsApp(app) {
  if (!app.running || !Number.isInteger(app.pid)) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
  await powershell(`
    $p = Get-Process -Id ([int]$env:ROCKFOX_PID)
    if ($p.Path -ne $env:ROCKFOX_APP -or -not $p.CloseMainWindow() -or -not $p.WaitForExit(10000)) { throw 'Quit failed' }
  `, { ROCKFOX_PID: String(app.pid), ROCKFOX_APP: app.path });
}
