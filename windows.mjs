import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';

const WORKER_MAX_AGE_MS = 24 * 60 * 60_000;
const WORKER_MAX_CALLS = 500;
const WORKER_STARTUP_MS = 30_000;
const COMMAND_TIMEOUT_MS = 15_000;
const WORKER_READY = '__ROCKFOX_READY__';
const WORKER_LOOP = `
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
$runspace = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
$runspace.ApartmentState = 'STA'
$runspace.ThreadOptions = 'ReuseThread'
$runspace.Open()
$runspace.SessionStateProxy.SetVariable('ErrorActionPreference', [Management.Automation.ActionPreference]::Stop)
$runner = [PowerShell]::Create()
$runner.Runspace = $runspace
$writer.WriteLine('${WORKER_READY}')
while ($null -ne ($line = $reader.ReadLine())) {
  if (!$line) { continue }
  $fields = $line.Split(':')
  $id = $fields[0]
  $writer.WriteLine("__ROCKFOX_RES_$($id)__ read")
  $saved = @{}
  try {
    if ($fields.Length -lt 2 -or $fields.Length % 2) { throw 'INVALID_WORKER_FRAME' }
    for ($i = 2; $i -lt $fields.Length; $i += 2) {
      $name = $utf8.GetString([Convert]::FromBase64String($fields[$i]))
      $value = $utf8.GetString([Convert]::FromBase64String($fields[$i + 1]))
      $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
      [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }
    $code = $utf8.GetString([Convert]::FromBase64String($fields[1]))
    # Run the pipeline with closed input; only the framing loop reads the long-lived stdin pipe.
    [void]$runner.AddScript($code, $true).AddCommand('Out-String')
    $writer.WriteLine("__ROCKFOX_RES_$($id)__ running")
    $result = $runner.Invoke()
    $out = ([string]$result[0]).Trim()
    $b64 = [Convert]::ToBase64String($utf8.GetBytes($out))
    $response = "__ROCKFOX_RES_$($id)__ ok $b64"
  } catch {
    $msg = $_.Exception.GetBaseException().Message.Trim()
    $b64 = [Convert]::ToBase64String($utf8.GetBytes($msg))
    $response = "__ROCKFOX_RES_$($id)__ err $b64"
  } finally {
    $runner.Commands.Clear()
    $runner.Streams.ClearStreams()
    foreach ($k in $saved.Keys) {
      [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process')
    }
  }
  $writer.WriteLine($response)
}
$runner.Dispose()
$runspace.Dispose()
`.trim();

function powershellCommand() {
  return win32.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function cleanEnv(vars) {
  const env = { ...process.env, ...vars };
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'PSMODULEPATH') delete env[name];
  return env;
}

let worker = null;
let workerQueue = Promise.resolve();
let workerExitHooked = false;

function destroyWorker(current) {
  if (!current) return;
  if (worker === current) worker = null;
  try { current.child.kill(); } catch {}
}

function setWorkerRef(active) {
  if (!worker) return;
  const method = active ? 'ref' : 'unref';
  worker.child[method]?.();
  worker.child.stdin?.[method]?.();
  worker.child.stdout?.[method]?.();
}

function ensureWorker() {
  if (worker && worker.child.exitCode === null && !worker.child.killed) {
    return worker;
  }
  if (!workerExitHooked) {
    workerExitHooked = true;
    process.once('exit', () => destroyWorker(worker));
  }
  const child = spawn(powershellCommand(), ['-NoProfile', '-NonInteractive', '-Command', WORKER_LOOP], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: cleanEnv(),
  });
  const instance = { child, buffer: '', ready: false, pending: null, createdAt: Date.now(), calls: 0 };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    instance.buffer += chunk;
    let idx;
    while ((idx = instance.buffer.indexOf('\n')) >= 0) {
      const line = instance.buffer.slice(0, idx).replace(/\r$/, '');
      instance.buffer = instance.buffer.slice(idx + 1);
      if (!instance.ready) {
        if (line === WORKER_READY) {
          instance.ready = true;
          instance.pending?.send();
        }
        continue;
      }
      if (!instance.pending) continue;
      const prefix = `__ROCKFOX_RES_${instance.pending.id}__ `;
      if (!line.startsWith(prefix)) continue;
      const rest = line.slice(prefix.length);
      if (rest === 'read' || rest === 'running') {
        instance.pending.phase = rest === 'read' ? 'worker decoding' : 'command';
        continue;
      }
      const sp = rest.indexOf(' ');
      const status = sp >= 0 ? rest.slice(0, sp) : rest;
      const payload = sp >= 0 ? Buffer.from(rest.slice(sp + 1), 'base64').toString('utf8') : '';
      const { resolve, reject, timer } = instance.pending;
      instance.pending = null;
      clearTimeout(timer);
      if (status === 'ok') resolve(payload);
      else reject(new Error(payload || 'PowerShell command failed'));
    }
  });
  const failAll = err => {
    if (instance.pending) {
      const { reject, timer } = instance.pending;
      instance.pending = null;
      clearTimeout(timer);
      reject(err || new Error('PowerShell worker exited'));
    }
    destroyWorker(instance);
  };
  child.on('error', failAll);
  child.stdin.on('error', failAll);
  child.on('exit', () => failAll(new Error('PowerShell worker exited')));
  worker = instance;
  setWorkerRef(false);
  return instance;
}

function runOnWorker(script, vars, timeout) {
  const task = workerQueue.then(() => new Promise((resolve, reject) => {
    const inst = ensureWorker();
    setWorkerRef(true);
    const id = randomUUID().replaceAll('-', '');
    const deadline = ms => {
      const timer = setTimeout(() => {
        if (inst.pending?.id !== id) return;
        const phase = inst.ready ? inst.pending.phase : 'worker startup';
        inst.pending = null;
        destroyWorker(inst);
        reject(new Error(`PowerShell ${phase} timed out after ${ms}ms`));
      }, ms);
      timer.unref();
      return timer;
    };
    // Cold runspace initialization can outlast a command on ARM64. An explicit caller limit still covers both.
    const cold = !inst.ready && timeout === undefined;
    const timer = deadline(cold ? WORKER_STARTUP_MS : timeout ?? COMMAND_TIMEOUT_MS);
    inst.calls++;
    // Base64 fields keep values out of script text and require no PowerShell cmdlet to decode the pipe.
    const encode = value => Buffer.from(value, 'utf8').toString('base64');
    const fields = [id, encode(script)];
    for (const [key, value] of Object.entries(vars ?? {})) {
      if (value !== undefined) fields.push(encode(key), encode(String(value ?? '')));
    }
    // Do not send the first request until the worker owns both redirected streams.
    const send = () => {
      if (cold) {
        clearTimeout(timer);
        inst.pending.timer = deadline(COMMAND_TIMEOUT_MS);
      }
      inst.child.stdin.write(`${fields.join(':')}\r\n`);
    };
    inst.pending = { id, resolve, reject, timer, send, phase: 'worker input' };
    if (inst.ready) send();
  })).finally(() => {
    if (worker && !worker.pending) {
      setWorkerRef(false);
      if (worker.calls >= WORKER_MAX_CALLS || Date.now() - worker.createdAt >= WORKER_MAX_AGE_MS) {
        destroyWorker(worker);
      }
    }
  });
  workerQueue = task.catch(() => {});
  return task;
}

export function runPowerShell(script, { vars, input, timeout } = {}) {
  if (input === undefined && process.platform === 'win32') {
    return runOnWorker(script, vars, timeout);
  }
  return new Promise((resolve, reject) => {
    let inputError;
    const child = execFile(powershellCommand(), ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`],
    { timeout: timeout ?? COMMAND_TIMEOUT_MS, windowsHide: true, env: cleanEnv(vars) }, (error, stdout) => {
      if (error || inputError) reject(error || inputError);
      else resolve(stdout.trim());
    });
    child.stdin.on('error', error => { inputError = error; });
    child.stdin.end(input);
  });
}

export const WINDOWS_LOGIN_TASK = 'Rockfox M365 LLM Gateway';

export async function windowsLoginTask() {
  try {
    const status = await runPowerShell(`
      function Get-Sid($user) {
        if ($user -match '^S-1-') { return $user }
        return [Security.Principal.NTAccount]::new($user).Translate([Security.Principal.SecurityIdentifier]).Value
      }
      $task = Get-ScheduledTask -TaskPath '\\' | Where-Object TaskName -eq $env:ROCKFOX_TASK
      if (!$task) { 'not_configured'; return }
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      if ((Get-Sid $task.Principal.UserId) -ne $sid) { 'not_configured'; return }
      $triggers = @($task.Triggers | Where-Object {
        $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and
        (!$_.UserId -or (Get-Sid $_.UserId) -eq $sid)
      })
      if (!$triggers.Count) { 'not_configured'; return }
      if ($task.Settings.Enabled -and @($triggers | Where-Object Enabled).Count) { 'enabled' }
      else { 'disabled' }
    `, { vars: { ROCKFOX_TASK: WINDOWS_LOGIN_TASK } });
    if (['enabled', 'disabled', 'not_configured'].includes(status)) return status;
  } catch {
    // Unavailable Task Scheduler access is not evidence that the task is missing.
  }
  return 'unknown';
}
