import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyClientRestartRequired, restartClientApp } from '../clientApps.mjs';
import { inspectWindowsPackage, openPortable, quitWindowsApp } from '../desktopPlatform.mjs';
import { runPowerShell } from '../windows.mjs';

test('Store Codex cold start activates the registered app instead of executing the package path', async () => {
  const app = { status: 'installed', version: '26.1215.2850.0', running: false,
    path: 'C:\\Not-An-Executable\\ChatGPT.exe', appId: 'OpenAI.Codex_2p2nqsd0c76g0!App' };
  const activations = [];
  await openPortable('codex', { platform: 'win32' }, false, app, async (_script, options) => {
    if (!options) return JSON.stringify({ ...app, store: true, registered: true });
    activations.push(options.vars.ROCKFOX_APP_ID);
    return 'started';
  });
  assert.deepEqual(activations, [app.appId]);
});

test('Store Codex can expose focus without a verifiable graceful quit command', async () => {
  const inspect = payload => inspectWindowsPackage('codex', async () => JSON.stringify({
    store: true, version: '26.1215.2850.0', appId: 'OpenAI.Codex_2p2nqsd0c76g0!App', running: true, window: true, ...payload,
  }));
  const app = await inspect({ registered: true, quitReady: false });
  assert.equal(app.running, true);
  assert.equal(app.capabilities.open, null);
  assert.equal(app.capabilities.restart, 'CLIENT_STORE_QUIT_UNAVAILABLE');
  assert.equal((await inspect({ registered: true, quitReady: true })).capabilities.restart, null);
  assert.equal((await inspect({ unavailable: true })).running, null);
});

test('packaged Claude uses its own registered launch entry and never relies on the Codex file menu', async () => {
  const installed = { store: true, version: '20.3155.1.0', path: 'C:\\Test\\app\\Claude.exe',
    appId: 'Claude_pzs8sxrjxfjjc!Claude', registered: true, running: false };
  const activations = [];
  const windowActions = [];
  const run = async (_script, options) => {
    if (!options) return JSON.stringify(installed);
    if (options.vars.ROCKFOX_EXPECT_RUNNING !== undefined) {
      activations.push([options.vars.ROCKFOX_APP_ID, options.vars.ROCKFOX_EXPECT_RUNNING]);
      Object.assign(installed, { running: true, window: true, pid: 41, startedAt: 142 });
      return options.vars.ROCKFOX_EXPECT_RUNNING === '1' ? 'opened' : 'started';
    }
    windowActions.push([options.vars.ROCKFOX_PID, options.vars.ROCKFOX_STARTED]);
    return '';
  };
  const app = await inspectWindowsPackage('claude', run);
  assert.equal(app.version, '20.3155.1');
  await openPortable('claude', { platform: 'win32' }, false, app, run);
  assert.deepEqual(activations, [[installed.appId, '0']]);
  assert.equal((await inspectWindowsPackage('claude', run)).capabilities.restart, null);
  installed.window = false;
  const hidden = await inspectWindowsPackage('claude', run);
  await openPortable('claude', { platform: 'win32' }, true, hidden, run);
  assert.deepEqual(activations.at(-1), [installed.appId, '1']);
  assert.deepEqual(windowActions, [['41', '142'], ['41', '142']]);
  installed.window = false;
  await assert.rejects(quitWindowsApp(hidden, async (...args) => {
    const result = await run(...args);
    if (result === 'opened') installed.startedAt++;
    return result;
  }), { code: 'CLIENT_STATE_CHANGED' });
  assert.equal(windowActions.length, 2, 'do not close a different instance after reactivation');
  installed.appId = 'OpenAI.Codex_2p2nqsd0c76g0!App';
  await assert.rejects(inspectWindowsPackage('claude', run), { code: 'CLIENT_IDENTITY_MISMATCH' });
});

test('Windows selects the Claude-3p owner, not the personal instance, even when both are in the tray', {
  skip: process.platform !== 'win32',
}, async () => {
  const personal = 'Claude-Data\\claude_pzs8sxrjxfjjc';
  const thirdParty = 'Claude-3p';
  const inspect = profiles => inspectWindowsPackage('claude', script => runPowerShell(`
    $source = $env:CAMP_PROFILES | ConvertFrom-Json
    $path = 'C:\\Test\\Claude.exe'
    $stamp = [DateTime]::UtcNow
    $script:RockfoxPackage_claude = @{ at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      path = $path; version = '20.3155.1.0'; appId = 'Claude_pzs8sxrjxfjjc!Claude' }
    function Test-Path { $true }
    function Get-StartApps { @{ AppID = 'Claude_pzs8sxrjxfjjc!Claude' } }
    function Get-CimInstance {
      foreach ($row in $source) {
        @{ ProcessId = $row.id; ExecutablePath = $path; CommandLine = $path; CreationDate = $stamp }
        if ($row.profile) {
          $dir = Join-Path $env:LOCALAPPDATA $row.profile
          @{ ProcessId = $row.id + 10; ParentProcessId = $row.id; CreationDate = $stamp
             ExecutablePath = if ($row.other) { 'C:\\Other\\Claude.exe' } else { $path }
             CommandLine = $path + ' --type=renderer "--user-data-dir=' + $dir + '"' }
        }
      }
    }
    function Get-Process($Id) {
      @{ Id = $Id; SessionId = 1; MainWindowHandle = [IntPtr]::Zero; Path = $path; StartTime = $stamp }
    }
    function Invoke-CimMethod {
      @{ ReturnValue = 0; Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    }
    ${script}
  `, { vars: { CAMP_PROFILES: JSON.stringify(profiles), LOCALAPPDATA: 'C:\\Test Home\\Local' }, input: '' }));
  const a = { id: 100, profile: personal };
  const b = { id: 201, profile: thirdParty };
  const paired = await inspect([a, b]);
  assert.equal(paired.running, true);
  assert.equal(paired.pid, b.id);
  assert.equal(paired.window, false);
  assert.equal(paired.capabilities.open, null);
  assert.equal(paired.capabilities.restart, null);
  assert.equal((await inspect([a])).running, false);
  assert.equal((await inspect([b, { ...b, id: 202 }])).running, null);
  assert.equal((await inspect([a, { ...b, other: true }])).running, null);
  assert.equal((await inspect([{ ...b, profile: 'Claude-3p-elsewhere' }])).running, null);
});

test('automatic launch never quits an app that began running after confirmation', async () => {
  const calls = [];
  const result = await restartClientApp('codex', {
    platform: 'darwin', allowQuit: false, access: async () => {},
    run: async (_, args) => { calls.push(args); return { stdout: 'true' }; },
  });
  assert.equal(result.reason, 'restart_confirmation_required');
  assert.equal(calls.length, 1);
});

test('restartClientApp quits a running macOS client gracefully and relaunches by bundle ID', async () => {
  const calls = [];
  let running = true;
  const result = await restartClientApp('codex', {
    platform: 'darwin',
    access: async () => {},
    sleep: async () => {},
    run: async (command, args) => {
      calls.push([command, args]);
      if (command === 'osascript' && args[1].includes('is running')) {
        return { stdout: running ? 'true\n' : 'false\n' };
      }
      if (command === 'osascript' && args[1].includes('to quit')) {
        running = false;
        return { stdout: '' };
      }
      return { stdout: '' };
    },
  });
  assert.equal(result.restarted, true);
  assert.equal(result.wasRunning, true);
  assert.deepEqual(calls.at(-1), ['open', ['-b', 'com.openai.codex']]);
});

test('macOS lifecycle rejects an unknown or replaced app process before issuing any command that changes state', async () => {
  const expected = { status: 'installed', running: true, pid: 12, startedAt: 25 };
  const calls = [];
  const restart = run => restartClientApp('codex', {
    platform: 'darwin', expected, access: async () => {},
    inspect: async () => ({ ...expected, pid: 13 }),
    run: async (_command, args) => { calls.push(args); return run(); },
  });
  assert.equal((await restart(() => { throw Error('Process query blocked'); })).reason, 'CLIENT_RUNNING_UNKNOWN');
  assert.equal((await restart(() => ({ stdout: 'true' }))).reason, 'CLIENT_STATE_CHANGED');
  assert.equal(calls.length, 2);
  assert(calls.every(([, script]) => script.endsWith('is running')));
});

test('notifyClientRestartRequired restarts client only when user clicks the restart action', async () => {
  const restarted = [];
  const clicked = await notifyClientRestartRequired(['codex'], {
    platform: 'darwin',
    run: async (command) => {
      if (command === 'which') throw new Error('not found');
      return { stdout: '重启 ChatGPT\n' };
    },
    restart: async id => {
      restarted.push(id);
      return { restarted: true, client: id };
    },
  });
  assert.equal(clicked.notified, true);
  assert.equal(clicked.clickedRestart, true);
  assert.deepEqual(restarted, ['codex']);

  const dismissed = await notifyClientRestartRequired(['codex'], {
    platform: 'darwin',
    run: async (command) => {
      if (command === 'which') throw new Error('not found');
      return { stdout: '稍后\n' };
    },
    restart: async id => {
      restarted.push(id);
      return { restarted: true, client: id };
    },
  });
  assert.equal(dismissed.notified, true);
  assert.equal(dismissed.clickedRestart, false);
  assert.deepEqual(restarted, ['codex']);

  const alerterRestarted = [];
  const alerterResult = await notifyClientRestartRequired(['codex'], {
    platform: 'darwin',
    run: async (command) => {
      if (command === 'which') return { stdout: '/Users/test/.local/bin/alerter\n' };
      return { stdout: JSON.stringify({ activationType: 'actionClicked', activationValue: '重启 ChatGPT' }) };
    },
    restart: async id => {
      alerterRestarted.push(id);
      return { restarted: true, client: id };
    },
  });
  assert.equal(alerterResult.notified, true);
  assert.equal(alerterResult.clickedRestart, true);
  assert.deepEqual(alerterRestarted, ['codex']);
});
