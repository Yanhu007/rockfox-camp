import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { githubEnvironment } from '../../auth.mjs';
import { launchAgentContent, SERVICE_LABEL } from '../../clients.mjs';
import { ProxyError, writePrivate } from '../../state.mjs';
import { runPowerShell, WINDOWS_LOGIN_TASK } from '../../windows.mjs';

const execute = promisify(execFile);
const absent = { kind: 'none', enabled: false, busy: false, stamp: '' };
const foreign = { kind: 'unverified', enabled: null };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const validPort = value => /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
const winEqual = (a, b) => win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();

function windowsAction(root, systemRoot) {
  const folder = win32.join(root, 'current');
  return {
    executable: win32.join(systemRoot, 'System32', 'wscript.exe'),
    args: `//B //NoLogo "${win32.join(folder, 'start-gateway-hidden.vbs')}" --managed`,
    cwd: folder,
  };
}

export function classifyTask(task, { root, directory, systemRoot }) {
  if (!task) return absent;
  if (!task.owned || !task.executable || !task.xml || typeof task.args !== 'string') return foreign;
  const action = windowsAction(root, systemRoot);
  const common = { enabled: task.enabled, busy: task.busy, stamp: digest(task.xml),
    backup: Buffer.from(`\uFEFF${task.xml}`, 'utf16le'), action: { executable: task.executable, args: task.args, cwd: task.cwd } };
  if (winEqual(task.executable, action.executable)) {
    if (task.args.toLowerCase() === action.args.toLowerCase()) return { ...common, kind: 'managed' };
    const match = /^\/\/B\s+\/\/NoLogo\s+"([^"]+)"(?:\s+"[^"]+\\node\.exe")?$/i.exec(task.args);
    if (match && winEqual(match[1], win32.join(directory, 'start-gateway-hidden.vbs'))) {
      return { ...common, kind: 'legacy', supervisor: true };
    }
  }
  const direct = /^"([^"]+)"\s+serve\s+--port\s+(\d+)$/i.exec(task.args);
  if (direct && validPort(direct[2]) && win32.isAbsolute(task.executable)
    && win32.basename(task.executable).toLowerCase() === 'node.exe'
    && ['rockfox-camp', 'rockfox-camp-cli', 'copilot-llm-proxy'].some(name =>
      winEqual(direct[1], win32.join(directory, 'app', 'node_modules', name, 'cli.mjs')))) {
    return { ...common, kind: 'legacy', port: Number(direct[2]) };
  }
  return foreign;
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
      $triggers[0].CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger' -or
      !$triggers[0].Enabled -or ($triggers[0].UserId -and (Resolve-Sid $triggers[0].UserId) -ne $sid) -or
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
  $parameters = @{ Execute = $env:CAMP_EXE; Argument = $env:CAMP_ARGUMENTS }
  if ($env:CAMP_CWD) { $parameters.WorkingDirectory = $env:CAMP_CWD }
  $action = New-ScheduledTaskAction @parameters
  if ($existing) {
    if ($existing.State -in @('Running','Queued')) { throw 'STARTUP_BUSY' }
    Set-ScheduledTask -TaskPath '\' -TaskName $name -Action $action | Out-Null
  } else {
    if ($env:CAMP_MODE -ne 'enable') { throw 'STARTUP_CHANGED' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
  }
`;

function windowsStartup(options) {
  const { root, directory, systemRoot, taskRunner } = options;
  const vars = { CAMP_TASK: WINDOWS_LOGIN_TASK };
  const read = async () => {
    const task = JSON.parse(await taskRunner(readTask, { vars }));
    const result = classifyTask(task, options);
    if (!result.supervisor) return result;
    const script = await readFile(join(directory, 'start-gateway.ps1'), 'utf8');
    const ports = [...script.matchAll(/\bserve --port (\d+)\b/g)];
    const port = ports[0]?.[1];
    if (ports.length !== 1 || !validPort(port) || !/\$env:COPILOT_PROXY_HOME\s*=\s*\$PSScriptRoot\b/i.test(script)) return foreign;
    return { ...result, port: Number(port), supervisorHash: digest(script) };
  };
  return {
    read,
    async write(before, mode, original) {
      const action = original?.action ?? windowsAction(root, systemRoot);
      if (!original && mode !== 'disable') {
        await lstat(action.executable);
        await lstat(join(action.cwd, 'start-gateway-hidden.vbs'));
      }
      await taskRunner(changeTask, { vars: { ...vars, CAMP_MODE: mode, CAMP_STAMP: before.stamp,
        CAMP_EXE: action.executable, CAMP_ARGUMENTS: action.args, CAMP_CWD: action.cwd ?? '' } });
    },
  };
}

function macArgs(root) {
  const current = posix.join(root, 'current');
  return [posix.join(current, 'node'), posix.join(current, 'packages/bootstrap/launcher.mjs')];
}

export function classifyAgent(config, { root, directory }) {
  const args = config?.ProgramArguments;
  if (config?.Label !== SERVICE_LABEL || !Array.isArray(args) || config.Program || config.UserName
    || config.Disabled || !config.RunAtLoad || config.EnvironmentVariables?.COPILOT_PROXY_HOME !== directory) return foreign;
  if (args.length === 2 && macArgs(root).every((value, i) => args[i] === value)) return { kind: 'managed', enabled: true };
  if (args.length !== 5 || !args.every(arg => typeof arg === 'string')
    || !posix.isAbsolute(args[0]) || posix.basename(args[0]) !== 'node'
    || !posix.isAbsolute(args[1]) || !/\/node_modules\/(?:rockfox-camp(?:-cli)?|copilot-llm-proxy)\/cli\.mjs$/.test(args[1])
    || args[2] !== 'serve' || args[3] !== '--port' || !validPort(args[4])) return foreign;
  return { kind: 'legacy', port: Number(args[4]), enabled: true };
}

function macStartup({ root, directory, home, env }) {
  const path = join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
  const options = { env: githubEnvironment(env), encoding: 'utf8', timeout: 10_000 };
  const read = async () => {
    let info;
    try { info = await lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return absent; throw error; }
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 1024 * 1024) return foreign;
    const backup = await readFile(path);
    const { stdout } = await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path], options);
    const config = JSON.parse(stdout);
    const record = classifyAgent(config, { root, directory });
    if (record.kind === 'unverified') return foreign;
    let busy = false;
    if (record.kind === 'legacy') {
      try {
        await execute('/bin/launchctl', ['print', `gui/${process.getuid()}/${SERVICE_LABEL}`], options);
        busy = true;
      } catch (error) {
        if (error.code !== 113 && !/Could not find service/i.test(error.stderr ?? '')) throw error;
      }
    }
    return { ...record, busy, stamp: digest(backup), backup, searchPath: config.EnvironmentVariables.PATH };
  };
  return {
    read,
    async write(before, mode, original) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const current = await read();
      if (current.stamp !== before.stamp || current.busy) throw new ProxyError('STARTUP_CHANGED', 409);
      if (mode === 'disable') return unlink(path);
      const content = original?.backup ?? launchAgentContent(directory, macArgs(root), before.searchPath ?? env.PATH);
      await writePrivate(path, content, { exclusive: before.kind === 'none' });
    },
  };
}

export function startupAdapter(root, { directory, platform = process.platform, env = process.env, home = homedir(), taskRunner = runPowerShell }) {
  if (!['win32', 'darwin'].includes(platform)) throw new ProxyError('STARTUP_PLATFORM_UNAVAILABLE', 409);
  const adapter = platform === 'darwin' ? macStartup({ root, directory, home, env })
    : windowsStartup({ root, directory, systemRoot: env.SystemRoot || 'C:\\Windows', taskRunner });
  return {
    async read() {
      try { return await adapter.read(); }
      catch (error) {
        if (error instanceof ProxyError) throw error;
        throw new ProxyError('STARTUP_INSPECTION_FAILED', 503);
      }
    },
    async write(before, mode, original) {
      if (before.kind === 'unverified' || !['enable', 'disable', 'migrate', 'restore'].includes(mode)) {
        throw new ProxyError('STARTUP_UNVERIFIED', 409);
      }
      try { await adapter.write(before, mode, original); }
      catch (error) {
        if (error instanceof ProxyError) throw error;
        throw new ProxyError(error.message === 'STARTUP_CHANGED' ? 'STARTUP_CHANGED' : 'STARTUP_CHANGE_FAILED', 409);
      }
    },
  };
}
