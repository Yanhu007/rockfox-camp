import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, constants, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ProxyError } from './state.mjs';
import { runPowerShell } from './windows.mjs';
import { lifecycleIssue, sameDesktopState } from './admin/modules/lifecycle.js';

const execute = promisify(execFile);
const windowsApps = {
  codex: ['ChatGPT', 'ChatGPT.exe', 'OpenAI'],
  claude: ['Claude', 'Claude.exe', 'Anthropic'],
  vscode: ['Microsoft VS Code', 'Code.exe', 'Microsoft Corporation'],
  'antigravity-app': ['Antigravity', 'Antigravity.exe', 'Google LLC'],
};
const verifiedWindowsExe = new Map();
const verifiedStoreAppIds = new Set();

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

async function inspectWindows(id, path) {
  const info = await stat(path);
  const cached = verifiedWindowsExe.get(path);
  const sigCached = Boolean(cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.id === id);
  const result = JSON.parse(await runPowerShell(`
    $file = Get-Item -LiteralPath $env:ROCKFOX_APP
    $skipSig = $env:ROCKFOX_SKIP_SIG -eq '1'
    $sigOk = $true
    $pub = $null
    if (!$skipSig) {
      $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
      $sigOk = $signature.Status -eq 'Valid'
      $pub = if ($signature.SignerCertificate) { $signature.SignerCertificate.GetNameInfo('SimpleName', $false) } else { $null }
    }
    $sessionId = (Get-Process -Id $PID).SessionId
    $candidates = @(Get-Process -Name $file.BaseName -ErrorAction SilentlyContinue | Where-Object SessionId -eq $sessionId)
    $matching = @($candidates | Where-Object Path -eq $file.FullName | Sort-Object StartTime)
    $process = ($matching | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1)
    if (!$process) { $process = $matching | Select-Object -First 1 }
    $unknown = @($candidates | Where-Object { !$_.Path -and !$_.HasExited }).Count -gt 0
    @{ valid = $sigOk; publisher = $pub;
       version = $file.VersionInfo.ProductVersion; pid = $process.Id; unknown = $unknown;
       window = $process -and $process.MainWindowHandle -ne [IntPtr]::Zero;
       startedAt = if ($process) { ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() } else { $null }
    } | ConvertTo-Json -Compress`, { vars: { ROCKFOX_APP: path, ROCKFOX_SKIP_SIG: sigCached ? '1' : '0' } }));
  if (!sigCached) {
    const publisher = windowsApps[id][2];
    if (!result.valid || ![publisher, `${publisher}, Inc.`, `${publisher}, L.L.C.`, `${publisher}, PBC`].includes(result.publisher)) {
      throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
    }
    verifiedWindowsExe.set(path, { id, size: info.size, mtimeMs: info.mtimeMs });
  }
  const version = result.version?.match(/^\d+\.\d+\.\d+/)?.[0];
  const running = result.unknown ? null : Boolean(result.pid);
  const noWindow = running && !result.window ? 'CLIENT_WINDOW_UNAVAILABLE' : null;
  return { status: 'installed', path, version, running, pid: result.unknown ? null : result.pid,
    startedAt: result.unknown ? null : result.startedAt, capabilities: { open: noWindow, restart: noWindow } };
}

const windowsPackages = {
  codex: { name: 'OpenAI.Codex', family: 'OpenAI.Codex_2p2nqsd0c76g0', entry: 'App' },
  claude: { name: 'Claude', family: 'Claude_pzs8sxrjxfjjc', entry: 'Claude' },
};

function packageClient(appId) {
  const id = Object.keys(windowsPackages).find(key => {
    const { family, entry } = windowsPackages[key];
    return appId === `${family}!${entry}`;
  });
  if (!id) throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
  return id;
}

// Both Claude profiles run the same signed executable with no profile argument.
// Electron's child processes identify their owner's data directory.
const claudeProfileProbe = String.raw`
  function Get-CampClaudeProfile($parent, $processes) {
    $thirdParty = Join-Path $env:LOCALAPPDATA 'Claude-3p'
    $personal = Join-Path (Join-Path $env:LOCALAPPDATA 'Claude-Data') '${windowsPackages.claude.family}'
    $gateway = $false
    $regular = $false
    foreach ($child in $processes) {
      if ($child.ParentProcessId -ne $parent.ProcessId -or $child.CreationDate -lt $parent.CreationDate -or
          $child.ExecutablePath -ne $parent.ExecutablePath -or $child.CommandLine -notmatch '(?:\s|")--type=') { continue }
      if ($child.CommandLine -match '(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^\s"]+))(?=\s|$)') {
        $dir = ($Matches[1] + $Matches[2] + $Matches[3]).TrimEnd('\')
        if ($dir -eq $thirdParty) { $gateway = $true }
        if ($dir -eq $personal) { $regular = $true }
      }
    }
    if ($gateway -eq $regular) { return 'unknown' }
    if ($gateway) { return 'gateway' }
    return 'personal'
  }
`;

function windowsPackageProbe(id) {
  if (!Object.hasOwn(windowsPackages, id)) throw new ProxyError('INVALID_CLIENT', 400);
  const { name, family, entry } = windowsPackages[id];
  const exe = windowsApps[id][1];
  return `
  ${id === 'claude' ? claudeProfileProbe : ''}
  function Get-CampPackage {
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $cached = $script:RockfoxPackage_${id}
    if ($cached -and ($nowMs - $cached.at) -lt 60000 -and (Test-Path -LiteralPath $cached.path)) {
      $path = $cached.path
      $version = $cached.version
      $appId = $cached.appId
    } else {
      $app = Get-AppxPackage -Name '${name}' | Sort-Object Version -Descending | Select-Object -First 1
      if (!$app) { $script:RockfoxPackage_${id} = $null; return }
      if ($app.PackageFamilyName -ne '${family}' -or $app.IsDevelopmentMode -or
          ${id === 'codex' ? "$app.SignatureKind -ne 'Store'" : "$app.SignatureKind -eq 'None'"}) {
        return @{ store = $false }
      }
      if ($app.Status -ne 'Ok' -or !$app.InstallLocation) {
        return @{ store = $true; unavailable = $true; version = $app.Version.ToString() }
      }
      $manifest = Get-AppxPackageManifest -Package $app.PackageFullName
      $entry = @($manifest.Package.Applications.Application | Where-Object Id -eq '${entry}')
      if ($entry.Count -ne 1 -or $entry[0].Executable.Replace('/', '\\') -ne 'app\\${exe}' -or
          $entry[0].EntryPoint -ne 'Windows.FullTrustApplication') { return @{ store = $false } }
      $path = Join-Path $app.InstallLocation 'app\\${exe}'
      ${id === 'claude' ? `
      $signature = Get-AuthenticodeSignature -LiteralPath $path
      if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate -or
          $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'Anthropic, PBC') {
        return @{ store = $false }
      }` : ''}
      $version = $app.Version.ToString()
      $appId = $app.PackageFamilyName + '!' + $entry[0].Id
      $script:RockfoxPackage_${id} = @{ at = $nowMs; path = $path; version = $version; appId = $appId }
    }
    $state = @{ store = $true; path = $path; version = $version;
                appId = $appId; running = $false; window = $false }
    $session = (Get-Process -Id $PID).SessionId
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $main = @()
    $uncertain = $false
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='${exe}' AND SessionId=$session")
    foreach ($candidate in $processes) {
      if (!$candidate.ExecutablePath -or
          ($candidate.ExecutablePath -ne $path -and $candidate.ExecutablePath -like '*\\${name}_*\\app\\${exe}')) {
        $uncertain = $true
        continue
      }
      if ($candidate.ExecutablePath -ne $path) { continue }
      if (!$candidate.CommandLine) { $uncertain = $true; continue }
      if ($candidate.CommandLine -match '(?:\\s|")--type=') { continue }
      $p = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
      if (!$p) { continue }
      $owner = Invoke-CimMethod -InputObject $candidate -MethodName GetOwnerSid
      if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid -or $p.Path -ne $path -or
          ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne
          ([DateTimeOffset]$candidate.CreationDate).ToUnixTimeMilliseconds()) {
        $uncertain = $true
        continue
      }
      ${id === 'claude' ? `
      $kind = Get-CampClaudeProfile $candidate $processes
      if ($kind -eq 'personal') { continue }
      if ($kind -ne 'gateway') { $uncertain = $true; continue }` : ''}
      $main += $p
    }
    if ($uncertain -or $main.Count -gt 1) { $state.running = $null }
    elseif ($main.Count -eq 1) {
      $state.running = $true
      $state.pid = $main[0].Id
      $state.startedAt = ([DateTimeOffset]$main[0].StartTime).ToUnixTimeMilliseconds()
      $state.window = $main[0].MainWindowHandle -ne [IntPtr]::Zero
    }
    return $state
  }
`;
}

const storeCodexFileMenu = `
  function Get-StoreCodexFileMenu($process) {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $root = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    if (!$root -or $root.Current.ProcessId -ne $process.Id) { return }
    $scope = [Windows.Automation.TreeScope]::Descendants
    $id = [Windows.Automation.AutomationElement]::AutomationIdProperty
    $menu = $root.FindAll($scope, [Windows.Automation.PropertyCondition]::new($id, 'application-menu-trigger-file-menu'))
    $expand = $null
    if ($menu.Count -eq 1 -and $menu[0].Current.IsEnabled -and
        $menu[0].TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expand)) {
      return @{ root = $root; expand = $expand }
    }
  }
`;

export async function inspectWindowsPackage(id, run = runPowerShell) {
  const result = await run(`${windowsPackageProbe(id)}
    ${storeCodexFileMenu}
    $state = Get-CampPackage
    if ($state) {
      if ($state.store -and !$state.unavailable) {
        $state.registered = if ($env:ROCKFOX_KNOWN_APP_IDS -and ($env:ROCKFOX_KNOWN_APP_IDS -split ';' -contains $state.appId)) { $true }
          else { @(Get-StartApps | Where-Object AppID -eq $state.appId).Count -eq 1 }
        if ($state.window -and '${id}' -eq 'codex') {
          $state.quitReady = $false
          $p = Get-Process -Id $state.pid -ErrorAction SilentlyContinue
          if ($p -and $p.Path -eq $state.path -and
              ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -eq $state.startedAt) {
            try { $state.quitReady = $null -ne (Get-StoreCodexFileMenu $p) }
            catch [Windows.Automation.ElementNotAvailableException] { $state.quitReady = $false }
          }
        }
      }
      $state | ConvertTo-Json -Compress
    }`, ...(run === runPowerShell && verifiedStoreAppIds.size
      ? [{ vars: { ROCKFOX_KNOWN_APP_IDS: [...verifiedStoreAppIds].join(';') } }]
      : []));
  if (!result) return null;
  const app = JSON.parse(result);
  if (!app.store || !/^\d+(?:\.\d+){3}$/.test(app.version)) throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
  if (app.unavailable) return { status: 'installed', version: app.version, running: null, code: 'CLIENT_ACTIVATION_UNAVAILABLE' };
  if (packageClient(app.appId) !== id) throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
  if (app.registered) verifiedStoreAppIds.add(app.appId);
  const { path, appId, running, pid, startedAt } = app;
  const version = id === 'claude' ? app.version.replace(/\.0$/, '') : app.version;
  return { status: 'installed', path, version, appId, running, pid, startedAt, window: Boolean(app.window),
    capabilities: {
      start: app.registered ? null : 'CLIENT_ACTIVATION_UNAVAILABLE',
      open: running && !app.window && !app.registered ? 'CLIENT_WINDOW_UNAVAILABLE' : null,
      restart: running ? !app.window && (id !== 'claude' || !app.registered) ? 'CLIENT_WINDOW_UNAVAILABLE'
        : id === 'codex' && !app.quitReady ? 'CLIENT_STORE_QUIT_UNAVAILABLE' : null : null,
    } };
}

async function activateWindowsPackage(app, run, expectRunning = false) {
  const id = packageClient(app.appId);
  if (run === runPowerShell) {
    const child = spawn('explorer.exe', [`shell:AppsFolder\\${app.appId}`], {
      detached: true, stdio: 'ignore', shell: false, windowsHide: true,
    });
    await once(child, 'spawn');
    child.unref();
    if (expectRunning || id === 'claude') return;
    await verifyDesktopStarted(() => inspectWindowsPackage(id, run), app);
    return;
  }
  const result = await run(`${windowsPackageProbe(id)}
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IApplicationActivationManager {
    [PreserveSig] int ActivateApplication(
        [MarshalAs(UnmanagedType.LPWStr)] string appId, IntPtr arguments, uint options, out uint pid);
}
public static class RockfoxActivation {
    public static void Start(string appId) {
        var type = Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
        var manager = (IApplicationActivationManager)Activator.CreateInstance(type);
        uint pid;
        Marshal.ThrowExceptionForHR(manager.ActivateApplication(appId, IntPtr.Zero, 0, out pid));
    }
}
'@
    $app = Get-CampPackage
    $wantRunning = $env:ROCKFOX_EXPECT_RUNNING -eq '1'
    if (!$app.store -or $app.path -ne $env:ROCKFOX_APP -or $app.appId -ne $env:ROCKFOX_APP_ID -or
        $app.running -ne $wantRunning -or ($wantRunning -and "$($app.pid)" -ne $env:ROCKFOX_PID)) { 'CLIENT_STATE_CHANGED'; return }
    if (@(Get-StartApps | Where-Object AppID -eq $app.appId).Count -ne 1) { 'CLIENT_ACTIVATION_UNAVAILABLE'; return }
    try { [RockfoxActivation]::Start($app.appId) }
    catch { 'CLIENT_ACTIVATION_FAILED'; return }
    if ($wantRunning) { 'opened'; return }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
      Start-Sleep -Milliseconds 250
      $latest = Get-CampPackage
      if ($latest.running -eq $true -and $latest.path -eq $app.path) { 'started'; return }
    } while ($clock.ElapsedMilliseconds -lt 6000)
    'CLIENT_START_UNVERIFIED'
  `, {
    vars: {
      ROCKFOX_APP: app.path,
      ROCKFOX_APP_ID: app.appId,
      ROCKFOX_EXPECT_RUNNING: expectRunning ? '1' : '0',
      ...(app.pid ? { ROCKFOX_PID: String(app.pid) } : {}),
    },
    timeout: 25000,
  });
  if (result !== 'started' && result !== 'opened') throw new ProxyError(result, 409);
}

async function ensureClaudeWindow(app, run) {
  if (app.running && app.window) return app;
  await activateWindowsPackage(app, run, app.running);
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = await inspectWindowsPackage('claude', run);
    if (!current || current.appId !== app.appId || current.path !== app.path || current.version !== app.version
      || (app.running && current.running !== null && !sameDesktopState(app, current))) {
      throw new ProxyError('CLIENT_STATE_CHANGED', 409);
    }
    if (current.running && current.window && Number.isInteger(current.pid) && Number.isFinite(current.startedAt)) {
      return current;
    }
    if (attempt < 19) await delay(500);
  }
  throw new ProxyError(app.running ? 'CLIENT_WINDOW_UNAVAILABLE' : 'CLIENT_START_UNVERIFIED', 409);
}

export function nativeContext() {
  return { platform: process.platform, home: homedir(), env: process.env };
}

export async function inspectPortable(id, context = nativeContext()) {
  const candidates = desktopCandidates(id, context);
  const nativePackage = context.platform === 'win32' && process.platform === 'win32'
    && Object.hasOwn(windowsPackages, id) && context.home === homedir();
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (context.platform === 'win32') {
      const desktop = await inspectWindows(id, path);
      if (!nativePackage) return desktop;
      const store = await inspectWindowsPackage(id);
      if (!store) return desktop;
      if (store.running == null || desktop.running == null || (store.running && desktop.running)) {
        return { status: 'installed', running: null, code: 'CLIENT_INSTALLATION_AMBIGUOUS' };
      }
      return store.running ? store : desktop;
    }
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
  if (nativePackage) {
    const storeApp = await inspectWindowsPackage(id);
    if (storeApp) return storeApp;
  }
  return { status: candidates.length ? 'missing' : 'unsupported' };
}

export async function verifyDesktopStarted(inspect, expected, sleep = delay) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const app = await inspect();
    if (app.running === true && app.path === expected.path && app.version === expected.version
      && Number.isInteger(app.pid) && Number.isFinite(app.startedAt)
      && (app.pid !== expected.pid || app.startedAt !== expected.startedAt)) return;
    if (attempt < 7) await sleep(500);
  }
  throw new ProxyError('CLIENT_START_UNVERIFIED', 409);
}

const windowsFocusHelper = `
  if (-not ('RockfoxFocus' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RockfoxFocus {
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_SHOWWINDOW = 0x0040;
    public static bool BringToFront(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        ShowWindowAsync(hWnd, IsIconic(hWnd) ? 9 : 5);
        IntPtr fg = GetForegroundWindow();
        uint dummy;
        uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
        uint targetThread = GetWindowThreadProcessId(hWnd, out dummy);
        bool attached = fgThread != 0 && targetThread != 0 && fgThread != targetThread && AttachThreadInput(fgThread, targetThread, true);
        try {
            SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            BringWindowToTop(hWnd);
            SetForegroundWindow(hWnd);
            return true;
        } finally {
            if (attached) AttachThreadInput(fgThread, targetThread, false);
        }
    }
}
'@
  }
`;

export async function focusWindowsProcess({ path = '', title = '', waitMs = 3500 } = {}) {
  if (process.platform !== 'win32' || (!path && !title)) return;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const hit = await runPowerShell(`
        ${windowsFocusHelper}
        $sessionId = (Get-Process -Id $PID).SessionId
        $target = $null
        if ($env:ROCKFOX_TITLE) {
          $target = Get-Process -ErrorAction SilentlyContinue | Where-Object {
            $_.SessionId -eq $sessionId -and $_.MainWindowHandle -ne [IntPtr]::Zero -and
            $_.MainWindowTitle -like "*$($env:ROCKFOX_TITLE)*"
          } | Sort-Object StartTime -Descending | Select-Object -First 1
        } elseif ($env:ROCKFOX_APP) {
          $base = [IO.Path]::GetFileNameWithoutExtension($env:ROCKFOX_APP)
          $target = Get-Process -Name $base -ErrorAction SilentlyContinue | Where-Object {
            $_.SessionId -eq $sessionId -and $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Path -eq $env:ROCKFOX_APP
          } | Sort-Object StartTime -Descending | Select-Object -First 1
        }
        if ($target) {
          [void][RockfoxFocus]::BringToFront($target.MainWindowHandle)
          'focused'
        }
      `, { vars: { ROCKFOX_APP: path, ROCKFOX_TITLE: title }, timeout: 5000 });
      if (hit === 'focused') return;
    } catch {
      return;
    }
    await delay(200);
  }
}

async function focusWindowsApp(app, run) {
  await windowsWindowAction(app, `
    ${windowsFocusHelper}
    if (![RockfoxFocus]::BringToFront($p.MainWindowHandle)) {
      if (!(New-Object -ComObject WScript.Shell).AppActivate($p.Id)) { 'CLIENT_FOCUS_UNAVAILABLE'; return }
    }
  `, run);
}

export async function openPortable(id, context, running, expected, runWindows = runPowerShell, verified = false) {
  const fresh = verified && expected && Number.isFinite(Date.parse(expected.checkedAt))
    && Date.now() - Date.parse(expected.checkedAt) < 5000;
  const app = fresh ? expected
    : (expected?.appId && context.platform === 'win32' ? await inspectWindowsPackage(id, runWindows) : await inspectPortable(id, context))
      ?? { status: 'missing' };
  const issue = lifecycleIssue(app, running ? 'open' : 'start');
  if (issue) throw new ProxyError(issue, 409);
  if (app.status !== 'installed' || app.running !== running) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
  if (app.appId && packageClient(app.appId) !== id) throw new ProxyError('CLIENT_IDENTITY_MISMATCH', 409);
  if (expected && context.platform === 'win32' && !sameDesktopState(expected, app)) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
  if (app.appId && id === 'claude') {
    // Path-only focusing can select a different, personal Claude window.
    return focusWindowsApp(await ensureClaudeWindow(app, runWindows), runWindows);
  }
  if (running) {
    if (context.platform === 'win32') {
      if (app.appId && app.window === false) {
        await activateWindowsPackage(app, runWindows, true);
        if (runWindows === runPowerShell) void focusWindowsProcess({ path: app.path, waitMs: 3000 });
        return;
      }
      return focusWindowsApp(app, runWindows);
    }
    if (!context.env.DISPLAY) throw new ProxyError('CLIENT_FOCUS_UNAVAILABLE', 409);
    const { stdout } = await execute('/usr/bin/wmctrl', ['-lp'], { timeout: 5000 });
    const window = stdout.split('\n').map(line => line.split(/\s+/)).find(fields => Number(fields[2]) === app.pid);
    if (!window) throw new ProxyError('CLIENT_FOCUS_UNAVAILABLE', 409);
    await execute('/usr/bin/wmctrl', ['-ia', window[0]], { timeout: 5000 });
    return;
  }
  if (app.appId) {
    await activateWindowsPackage(app, runWindows);
    if (runWindows === runPowerShell) void focusWindowsProcess({ path: app.path, waitMs: 4000 });
    return;
  }
  const env = { ...context.env };
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GATEWAY_API_KEY']) delete env[name];
  const child = spawn(app.path, [], { cwd: context.home, env, detached: true, stdio: 'ignore', shell: false });
  await once(child, 'spawn');
  child.unref();
  if (context.platform === 'win32') {
    await verifyDesktopStarted(() => inspectWindows(id, app.path), app);
    void focusWindowsProcess({ path: app.path, waitMs: 4000 });
  }
}

// Closing Claude's last window can just hide it in the tray. Request a
// non-forced shutdown of the confirmed PID and creation time, not the package.
const quitClaude = `
  if (-not ('CampClaudeExit' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class CampClaudeExit {
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct UniqueProcess { public int pid; public long started; }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll")]
    static extern int RmRegisterResources(uint session, uint fileCount, IntPtr files,
        uint count, ref UniqueProcess process, uint serviceCount, IntPtr services);
    [DllImport("rstrtmgr.dll")]
    static extern int RmShutdown(uint session, uint flags, IntPtr callback);
    [DllImport("rstrtmgr.dll")]
    static extern int RmEndSession(uint session);
    public static bool Request(Process process) {
        var target = new UniqueProcess { pid = process.Id, started = process.StartTime.ToFileTimeUtc() };
        uint session;
        if (RmStartSession(out session, 0, new StringBuilder(33)) != 0) return false;
        try {
            return RmRegisterResources(session, 0, IntPtr.Zero, 1, ref target, 0, IntPtr.Zero) == 0
                && RmShutdown(session, 0, IntPtr.Zero) == 0;
        } finally {
            RmEndSession(session);
        }
    }
}
'@
  }
  if (![CampClaudeExit]::Request($p)) { 'CLIENT_QUIT_FAILED'; return }
  if (!$p.WaitForExit(10000)) { 'CLIENT_QUIT_TIMEOUT'; return }
`;

export async function quitWindowsApp(app, runWindows = runPowerShell) {
  if (app.appId && packageClient(app.appId) === 'claude') {
    if (!app.running || !Number.isInteger(app.pid) || !Number.isFinite(app.startedAt)) {
      throw new ProxyError('CLIENT_STATE_CHANGED', 409);
    }
    return windowsWindowAction(await ensureClaudeWindow(app, runWindows), quitClaude, runWindows, 50000);
  }
  await windowsWindowAction(app, app.appId && packageClient(app.appId) === 'codex' ? `
    ${storeCodexFileMenu}
    $menu = Get-StoreCodexFileMenu $p
    if (!$menu) { 'CLIENT_STORE_QUIT_UNAVAILABLE'; return }
    $root = $menu.root
    $expand = $menu.expand
    $scope = [Windows.Automation.TreeScope]::Descendants
    $id = [Windows.Automation.AutomationElement]::AutomationIdProperty
    $opened = $expand.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Collapsed
    if ($opened) { $expand.Expand() }
    $menuId = [Windows.Automation.PropertyCondition]::new($id, 'application-menu-content')
    $item = [Windows.Automation.PropertyCondition]::new(
      [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)
    $quit = @()
    for ($i = 0; $i -lt 15; $i++) {
      $popup = $root.FindAll($scope, $menuId)
      if ($popup.Count -eq 1) {
        $quit = @($popup[0].FindAll($scope, $item) | Where-Object {
          $_.Current.IsEnabled -and ($_.Current.AcceleratorKey -eq 'Ctrl+Q' -or
            $_.Current.Name -match '^Quit ChatGPT(?:\\s+Ctrl\\+Q)?$')
        })
        if ($quit.Count -gt 0) { break }
      }
      Start-Sleep -Milliseconds 100
    }
    $invoke = $null
    if ($quit.Count -ne 1 -or !$quit[0].TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
      if ($opened) { $expand.Collapse() }
      'CLIENT_STORE_QUIT_UNAVAILABLE'; return
    }
    try { $invoke.Invoke() } catch [Windows.Automation.ElementNotAvailableException] {
      # The application can destroy its UI while completing the quit command.
    }
    if (!$p.WaitForExit(10000)) { 'CLIENT_QUIT_TIMEOUT'; return }
  ` : `
    if (!$p.CloseMainWindow()) { 'CLIENT_QUIT_FAILED'; return }
    if (!$p.WaitForExit(10000)) { 'CLIENT_QUIT_TIMEOUT'; return }
  `, runWindows);
}

async function windowsWindowAction(app, action, run = runPowerShell, timeout = 22000) {
  if (!app.running || !Number.isInteger(app.pid) || !Number.isFinite(app.startedAt)) {
    throw new ProxyError('CLIENT_STATE_CHANGED', 409);
  }
  const result = await run(`
    ${app.appId ? `${windowsPackageProbe(packageClient(app.appId))}
      $store = Get-CampPackage
      if (!$store.running -or $store.pid -ne [int]$env:ROCKFOX_PID -or $store.appId -ne $env:ROCKFOX_APP_ID) {
        'CLIENT_STATE_CHANGED'; return
      }` : ''}
    $p = Get-Process -Id ([int]$env:ROCKFOX_PID) -ErrorAction SilentlyContinue
    if (!$p -or $p.Path -ne $env:ROCKFOX_APP -or $p.SessionId -ne (Get-Process -Id $PID).SessionId -or
        ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne [long]$env:ROCKFOX_STARTED) {
      'CLIENT_STATE_CHANGED'; return
    }
    if ($p.MainWindowHandle -eq [IntPtr]::Zero) { 'CLIENT_WINDOW_UNAVAILABLE'; return }
    ${action}
  `, { vars: { ROCKFOX_PID: String(app.pid), ROCKFOX_APP: app.path, ROCKFOX_STARTED: String(app.startedAt),
    ...(app.appId ? { ROCKFOX_APP_ID: app.appId } : {}) }, timeout });
  if (result) throw new ProxyError(result, 409);
}
