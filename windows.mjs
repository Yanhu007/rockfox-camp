import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';

const WORKER_MAX_AGE_MS = 24 * 60 * 60_000;
const WORKER_MAX_CALLS = 500;
const WORKER_READY = '__ROCKFOX_READY__';
const WORKER_READ = '__ROCKFOX_READ__';
const WORKER_LOOP = `
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
$writer.WriteLine('${WORKER_READY}')
while ($null -ne ($line = $reader.ReadLine())) {
  if (!$line) { continue }
  $writer.WriteLine('${WORKER_READ}')
  $req = ConvertFrom-Json -InputObject $line
  $id = $req.id
  $saved = @{}
  try {
    if ($req.vars) {
      foreach ($prop in $req.vars.PSObject.Properties) {
        $saved[$prop.Name] = [Environment]::GetEnvironmentVariable($prop.Name, 'Process')
        [Environment]::SetEnvironmentVariable($prop.Name, [string]$prop.Value, 'Process')
      }
    }
    $code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.b64))
    $sb = [scriptblock]::Create($code)
    $out = (& $sb | Out-String).Trim()
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($out))
    $response = "__ROCKFOX_RES_$($id)__ ok $b64"
  } catch {
    $msg = ($_.Exception.Message | Out-String).Trim()
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($msg))
    $response = "__ROCKFOX_RES_$($id)__ err $b64"
  } finally {
    foreach ($k in $saved.Keys) {
      [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process')
    }
  }
  $writer.WriteLine($response)
}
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
      if (line === WORKER_READ) {
        instance.pending.received = true;
        continue;
      }
      const prefix = `__ROCKFOX_RES_${instance.pending.id}__ `;
      if (!line.startsWith(prefix)) continue;
      const rest = line.slice(prefix.length);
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
    const timer = setTimeout(() => {
      if (inst.pending?.id === id) {
        const phase = !inst.ready ? 'worker startup' : inst.pending.received ? 'command' : 'worker input';
        inst.pending = null;
        destroyWorker(inst);
        reject(new Error(`PowerShell ${phase} timed out after ${timeout}ms`));
      }
    }, timeout);
    timer.unref?.();
    inst.calls++;
    const payload = JSON.stringify({
      id,
      b64: Buffer.from(script, 'utf8').toString('base64'),
      ...(vars ? { vars } : {}),
    });
    // Do not send the first request until the worker owns both redirected streams.
    const send = () => inst.child.stdin.write(`${payload}\r\n`);
    inst.pending = { id, resolve, reject, timer, send, received: false };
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

export function runPowerShell(script, { vars, input, timeout = 15000 } = {}) {
  if (input === undefined && process.platform === 'win32') {
    return runOnWorker(script, vars, timeout);
  }
  return new Promise((resolve, reject) => {
    let inputError;
    const child = execFile(powershellCommand(), ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`],
    { timeout, windowsHide: true, env: cleanEnv(vars) }, (error, stdout) => {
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
