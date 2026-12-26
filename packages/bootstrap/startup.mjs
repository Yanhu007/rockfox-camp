import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { githubEnvironment } from '../../auth.mjs';
import { ProxyError, writePrivate } from '../../state.mjs';
import { runPowerShell } from '../../windows.mjs';
import { withStartupLock } from '../server/control.mjs';
import { activeRuntime, packaged, runtimeRoot } from './managed.mjs';
import { LEGACY_LAUNCHER, WINDOWS_LAUNCHER } from './payload.mjs';

export const SERVICE_NAME = 'Rockfox Camp Server';
export const SERVICE_LABEL = 'com.rockfox.camp.server';
const legacyTask = 'Rockfox M365 LLM Gateway';
const legacyLabel = 'com.kosmos.copilot-llm-proxy';
const execute = promisify(execFile);
const absent = { kind: 'none', enabled: false, busy: false, stamp: '' };
const foreign = { kind: 'unverified', enabled: null };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const winEqual = (a, b) => typeof a === 'string' && win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();

function windowsAction(root, systemRoot, legacy) {
  const folder = win32.join(root, 'current');
  const script = legacy ? LEGACY_LAUNCHER : WINDOWS_LAUNCHER;
  return {
    executable: win32.join(systemRoot, 'System32', 'wscript.exe'),
    args: `//B //NoLogo "${win32.join(folder, script)}"${legacy ? ' --managed' : ''}`,
    cwd: folder,
  };
}

export function classifyTask(task, { root, systemRoot, legacy }) {
  if (!task) return absent;
  const action = windowsAction(root, systemRoot, legacy);
  if (task.owned !== true || typeof task.enabled !== 'boolean' || typeof task.xml !== 'string' || !task.xml
    || !winEqual(task.executable, action.executable) || !winEqual(task.cwd, action.cwd)
    || typeof task.args !== 'string' || task.args.toLowerCase() !== action.args.toLowerCase()) return foreign;
  return { kind: 'managed', enabled: task.enabled, busy: task.busy, stamp: digest(task.xml) };
}

const readTask = String.raw`
  $task = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $env:CAMP_TASK
  if (!$task) { 'null'; return }
  function Resolve-Sid($value) {
    if ($value -match '^S-1-') { return $value }
    return [Security.Principal.NTAccount]::new($value).Translate([Security.Principal.SecurityIdentifier]).Value
  }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $triggers = @($task.Triggers)
  $actions = @($task.Actions)
  if ($actions.Count -ne 1 -or $triggers.Count -ne 1 -or
      $actions[0].CimClass.CimClassName -ne 'MSFT_TaskExecAction' -or
      $triggers[0].CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger' -or
      !$triggers[0].Enabled -or !$triggers[0].UserId -or (Resolve-Sid $triggers[0].UserId) -ne $sid -or
      $task.Principal.LogonType -ne 'Interactive' -or $task.Principal.RunLevel -ne 'Limited' -or
      (Resolve-Sid $task.Principal.UserId) -ne $sid) {
    '{"owned":false}'; return
  }
  [pscustomobject]@{ owned = $true; enabled = [bool]$task.Settings.Enabled; busy = $task.State -in @('Running','Queued')
    executable = $actions[0].Execute; args = $actions[0].Arguments; cwd = $actions[0].WorkingDirectory
    xml = [string](Export-ScheduledTask -TaskPath '\' -TaskName $env:CAMP_TASK)
  } | ConvertTo-Json -Compress
`;

const changeTask = String.raw`
  $name = $env:CAMP_TASK
  $existing = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name
  if ($existing) {
    $xml = [string](Export-ScheduledTask -TaskPath '\' -TaskName $name)
    $hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($xml))).Replace('-', '')
    if ($hash -ne $env:CAMP_STAMP) { throw 'STARTUP_CHANGED' }
  } elseif ($env:CAMP_STAMP) { throw 'STARTUP_CHANGED' }
  if ($existing -and $env:CAMP_MODE -eq 'enable') { Enable-ScheduledTask -TaskPath '\' -TaskName $name | Out-Null; return }
  if ($existing -and $env:CAMP_MODE -eq 'disable') { Disable-ScheduledTask -TaskPath '\' -TaskName $name | Out-Null; return }
  if ($existing -or $env:CAMP_MODE -ne 'enable') { throw 'STARTUP_CHANGED' }
  $action = New-ScheduledTaskAction -Execute $env:CAMP_EXE -Argument $env:CAMP_ARGUMENTS -WorkingDirectory $env:CAMP_CWD
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
`;

function windowsStartup(options) {
  const { root, systemRoot, taskRunner, legacy } = options;
  const vars = { CAMP_TASK: legacy ? legacyTask : SERVICE_NAME };
  return {
    async read() {
      return classifyTask(JSON.parse(await taskRunner(readTask, { vars })), options);
    },
    async write(before, mode) {
      const action = windowsAction(root, systemRoot, legacy);
      if (mode === 'enable') {
        await lstat(action.executable);
        await lstat(join(action.cwd, WINDOWS_LAUNCHER));
      }
      await taskRunner(changeTask, { vars: { ...vars, CAMP_MODE: mode, CAMP_STAMP: before.stamp,
        CAMP_EXE: action.executable, CAMP_ARGUMENTS: action.args, CAMP_CWD: action.cwd } });
    },
  };
}

function macArgs(root) {
  const current = posix.join(root, 'current');
  return [posix.join(current, 'node'), posix.join(current, 'packages/bootstrap/launcher.mjs')];
}

const xml = value => value.replace(/[<>&"']/g, character => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
})[character]);

export function launchAgentContent(root, directory, searchPath) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${SERVICE_LABEL}</string>
<key>ProgramArguments</key><array>${macArgs(root).map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>
<key>ROCKFOX_CAMP_HOME</key><string>${xml(directory)}</string>
<key>PATH</key><string>${xml(searchPath || '/usr/bin:/bin')}</string>
</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>StandardOutPath</key><string>${xml(posix.join(directory, 'service.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(posix.join(directory, 'service.stderr.log'))}</string>
</dict></plist>
`;
}

export function classifyAgent(config, { root, directory, legacy }) {
  const path = config?.EnvironmentVariables?.PATH;
  if (typeof path !== 'string' || !path) return foreign;
  const expected = {
    Label: legacy ? legacyLabel : SERVICE_LABEL, ProgramArguments: macArgs(root),
    EnvironmentVariables: { [legacy ? 'COPILOT_PROXY_HOME' : 'ROCKFOX_CAMP_HOME']: directory, PATH: path },
    RunAtLoad: true, KeepAlive: { SuccessfulExit: false },
    StandardOutPath: posix.join(directory, 'service.stdout.log'),
    StandardErrorPath: posix.join(directory, 'service.stderr.log'),
  };
  return isDeepStrictEqual(config, expected) ? { kind: 'managed', enabled: true } : foreign;
}

function macStartup({ root, directory, home, env, legacy }) {
  const path = join(home, 'Library', 'LaunchAgents', `${legacy ? legacyLabel : SERVICE_LABEL}.plist`);
  const options = { env: githubEnvironment(env), encoding: 'utf8', timeout: 10_000 };
  const read = async () => {
    let info;
    try { info = await lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return absent; throw error; }
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 1024 * 1024) return foreign;
    const content = await readFile(path);
    const { stdout } = await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path], options);
    const config = JSON.parse(stdout);
    const record = classifyAgent(config, { root, directory, legacy });
    if (record.kind === 'unverified') return foreign;
    return { ...record, busy: false, stamp: digest(content) };
  };
  return {
    read,
    async write(before, mode) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const current = await read();
      if (current.stamp !== before.stamp) throw new ProxyError('STARTUP_CHANGED', 409);
      if (mode === 'disable') return unlink(path);
      await writePrivate(path, launchAgentContent(root, directory, env.PATH), { exclusive: true });
    },
  };
}

export function startupAdapter(root, { directory, platform = process.platform, env = process.env, home = homedir(),
  taskRunner = runPowerShell, legacy = false }) {
  if (!['win32', 'darwin'].includes(platform)) throw new ProxyError('STARTUP_PLATFORM_UNAVAILABLE', 409);
  const adapter = platform === 'darwin' ? macStartup({ root, directory, home, env, legacy })
    : windowsStartup({ root, systemRoot: env.SystemRoot || 'C:\\Windows', taskRunner, legacy });
  return {
    async read() {
      try { return await adapter.read(); }
      catch (error) {
        if (error instanceof ProxyError) throw error;
        throw new ProxyError('STARTUP_INSPECTION_FAILED', 503);
      }
    },
    async write(before, mode) {
      if (!['none', 'managed'].includes(before.kind) || !['enable', 'disable'].includes(mode)
        || (legacy && (before.kind !== 'managed' || mode !== 'disable'))) {
        throw new ProxyError('STARTUP_UNVERIFIED', 409);
      }
      try { await adapter.write(before, mode); }
      catch (error) {
        if (error instanceof ProxyError) throw error;
        throw new ProxyError(error.message === 'STARTUP_CHANGED' ? 'STARTUP_CHANGED' : 'STARTUP_CHANGE_FAILED', 409);
      }
    },
  };
}

async function inspectStartup(options) {
  let directory;
  try { directory = await realpath(options.directory); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('RUNTIME_NOT_CONFIGURED', 409);
    throw error;
  }
  const root = await runtimeRoot(directory, options);
  const adapter = options.registration ?? startupAdapter(root, { ...options, directory });
  const record = await adapter.read();
  const active = await activeRuntime(root, directory);
  if (options.runtimeSlot && active?.slot !== options.runtimeSlot) throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
  if (options.port && active && active.port !== options.port) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
  return { active, adapter, record };
}

export async function startupStatus(options) {
  const { record, active } = await inspectStartup(options);
  return { kind: record.kind, enabled: record.enabled, busy: record.busy, port: active?.port, managed: Boolean(active) };
}

export async function setServiceStartup(options, enabled, confirm) {
  if (confirm !== true && typeof confirm !== 'function') throw new ProxyError('RUNTIME_CONFIRMATION_REQUIRED', 409);
  if (typeof enabled !== 'boolean') throw new ProxyError('INVALID_ARGUMENT', 400);
  if (!packaged) throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  return withStartupLock(options.directory, async () => {
    const { active, adapter, record } = await inspectStartup(options);
    if (!['none', 'managed'].includes(record.kind)) throw new ProxyError('STARTUP_UNVERIFIED', 409);
    if (enabled && !active) throw new ProxyError('RUNTIME_NOT_CONFIGURED', 409);
    if (enabled === record.enabled) return { enabled, changed: false };
    if (typeof confirm === 'function' && await confirm(enabled) !== true) throw new ProxyError('OPERATION_CANCELLED', 409);
    await adapter.write(record, enabled ? 'enable' : 'disable');
    const checked = await adapter.read();
    if (checked.enabled !== enabled || !['none', 'managed'].includes(checked.kind)) throw new ProxyError('STARTUP_CHANGE_FAILED', 409);
    return { enabled, changed: true };
  });
}
