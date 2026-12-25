import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { githubEnvironment } from '../../auth.mjs';
import { ProxyError } from '../../state.mjs';
import { runPowerShell } from '../../windows.mjs';
import { SERVICE_NAME, setServiceStartup, startupStatus } from '../bootstrap/startup.mjs';

const execute = promisify(execFile);

export async function nativeConfirmation(enabled, { platform = process.platform, windows = runPowerShell, mac = execute } = {}) {
  const action = enabled ? '开启' : '关闭';
  const message = `是否${action}登录时自动启动 ${SERVICE_NAME}？\n仅影响下次登录，不会停止当前服务或更改系统菜单。`;
  try {
    if (platform === 'win32') {
      // A separate process keeps the shared PowerShell worker free while the user decides.
      const answer = await windows(`
        $dialog = New-Object -ComObject WScript.Shell
        $dialog.Popup($env:CAMP_QUESTION, 30, 'Rockfox Camp', 4 + 32 + 256 + 65536)
      `, { input: '', timeout: 40_000, vars: { CAMP_QUESTION: message } });
      if (answer === '-1') throw new ProxyError('STARTUP_CONFIRMATION_TIMEOUT', 409);
      if (answer === '6' || answer === '7') return answer === '6';
      throw new ProxyError('STARTUP_CONFIRMATION_FAILED', 503);
    }
    if (platform === 'darwin') {
      const { stdout } = await mac('/usr/bin/osascript', ['-e', `on run argv
        try
          set choice to display dialog (item 1 of argv) with title "Rockfox Camp" buttons {"取消", (item 2 of argv)} default button 1 cancel button 1 giving up after 30
          if gave up of choice then return "timeout"
          if button returned of choice is (item 2 of argv) then return "approved"
        on error number -128
          return "cancelled"
        end try
      end run`, message, action], { env: githubEnvironment(), timeout: 40_000 });
      if (stdout.trim() === 'timeout') throw new ProxyError('STARTUP_CONFIRMATION_TIMEOUT', 409);
      if (stdout.trim() === 'approved' || stdout.trim() === 'cancelled') return stdout.trim() === 'approved';
      throw new ProxyError('STARTUP_CONFIRMATION_FAILED', 503);
    }
    throw new ProxyError('STARTUP_PLATFORM_UNAVAILABLE', 409);
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('STARTUP_CONFIRMATION_FAILED', 503);
  }
}

async function openStateDirectory(directory) {
  try {
    const folder = await realpath(directory);
    const env = githubEnvironment();
    if (process.platform === 'win32') {
      const child = spawn(join(process.env.SystemRoot, 'explorer.exe'), [folder],
        { env, windowsHide: true, stdio: 'ignore', detached: true });
      await once(child, 'spawn');
      child.unref();
    } else if (process.platform === 'darwin') {
      await execute('/usr/bin/open', [folder], { env, timeout: 10_000 });
    } else throw new ProxyError('STARTUP_PLATFORM_UNAVAILABLE', 409);
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('STATE_DIRECTORY_OPEN_FAILED', 503);
  }
}

// Only the real service entry point grants these fixed actions. Embedded gateways get no OS access.
export function systemActions({ directory, port, runtimeSlot }) {
  const options = { directory, port, runtimeSlot };
  return {
    managed: Boolean(runtimeSlot),
    readStartup: () => startupStatus(options),
    setStartup: (enabled, confirmedLocally) =>
      setServiceStartup(options, enabled, confirmedLocally === true ? true : nativeConfirmation),
    openDirectory: () => openStateDirectory(directory),
  };
}
