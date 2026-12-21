import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import { inspectPortable, nativeContext, openPortable, quitWindowsApp, verifyDesktopStarted } from './desktopPlatform.mjs';
import { lifecycleIssue, sameDesktopState } from './admin/modules/lifecycle.js';
import { ProxyError } from './state.mjs';

const execute = promisify(execFile);

export const CLIENT_APPS = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    name: 'ChatGPT',
    darwinBundleId: 'com.openai.codex',
    darwinAppPath: '/Applications/ChatGPT.app',
  }),
  claude: Object.freeze({
    id: 'claude',
    name: 'Claude',
    darwinBundleId: 'com.anthropic.claudefordesktop',
    darwinAppPath: '/Applications/Claude.app',
  }),
});

const activeNotifications = new Set();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function isDarwinAppInstalled(app, checkAccess) {
  try {
    await checkAccess(app.darwinAppPath);
    return true;
  } catch {
    return false;
  }
}

async function isDarwinAppRunning(bundleId, run) {
  const { stdout } = await run('osascript', [
    '-e', `application id "${bundleId}" is running`,
  ], { timeout: 5_000 }).catch(() => { throw new ProxyError('CLIENT_RUNNING_UNKNOWN', 409); });
  if (!['true', 'false'].includes(stdout.trim())) throw new ProxyError('CLIENT_RUNNING_UNKNOWN', 409);
  return stdout.trim() === 'true';
}

export async function restartClientApp(clientId, options = {}) {
  const app = CLIENT_APPS[clientId];
  if (!app) return { restarted: false, client: clientId, reason: 'unknown_client' };
  const platform = options.platform || process.platform;
  if (platform === 'win32' && platform === process.platform) {
    try {
      const installed = await inspectPortable(clientId);
      if (options.expected && !sameDesktopState(installed, options.expected)) {
        return { restarted: false, client: clientId, reason: 'CLIENT_STATE_CHANGED' };
      }
      const issue = lifecycleIssue(installed, installed.running ? 'restart' : 'start');
      if (issue) return { restarted: false, client: clientId, reason: issue };
      if (installed.running) {
        if (options.allowQuit === false) return { restarted: false, client: clientId, reason: 'restart_confirmation_required' };
        await quitWindowsApp(installed);
      }
      const stopped = { ...installed, running: false, pid: null, startedAt: null };
      await openPortable(clientId, nativeContext(), false, stopped);
      return { restarted: true, client: clientId, appName: app.name, wasRunning: installed.running };
    } catch (error) {
      return { restarted: false, client: clientId, reason: error instanceof ProxyError ? error.code : 'CLIENT_OPEN_FAILED' };
    }
  }
  if (platform !== 'darwin') {
    return { restarted: false, client: clientId, reason: 'unsupported_platform' };
  }
  const run = options.run || execute;
  const checkAccess = options.access || access;
  const delay = options.sleep || sleep;
  if (!(await isDarwinAppInstalled(app, checkAccess))) {
    return { restarted: false, client: clientId, reason: 'app_not_installed' };
  }
  try {
    const running = await isDarwinAppRunning(app.darwinBundleId, run);
    if (options.expected && (running !== options.expected.running
      || !sameDesktopState(options.expected, await options.inspect()))) {
      return { restarted: false, client: clientId, reason: 'CLIENT_STATE_CHANGED' };
    }
    if (running) {
      if (options.allowQuit === false) {
        return { restarted: false, client: clientId, reason: 'restart_confirmation_required' };
      }
      await run('osascript', [
        '-e', `tell application id "${app.darwinBundleId}" to quit`,
      ], { timeout: 5_000 });
      for (let attempt = 0; attempt < 20; attempt++) {
        await delay(250);
        if (!(await isDarwinAppRunning(app.darwinBundleId, run))) break;
        if (attempt === 19) return { restarted: false, client: clientId, reason: 'CLIENT_QUIT_TIMEOUT' };
      }
    }
    if (options.expected) {
      const { pid, startedAt, ...previous } = options.expected;
      const stopped = await options.inspect();
      if (!sameDesktopState({ ...previous, running: false }, stopped)) {
        return { restarted: false, client: clientId, reason: 'CLIENT_STATE_CHANGED' };
      }
    }
    await run('open', ['-b', app.darwinBundleId], { timeout: 10_000 });
    if (options.expected) await verifyDesktopStarted(options.inspect, options.expected, delay);
    return { restarted: true, client: clientId, appName: app.name, wasRunning: running };
  } catch (error) {
    return {
      restarted: false,
      client: clientId,
      appName: app.name,
      reason: error?.code || 'restart_failed',
    };
  }
}

async function hasCommand(command, run) {
  try {
    await run('which', [command], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

export async function notifyClientRestartRequired(clientIds, options = {}) {
  const platform = options.platform || process.platform;
  const targets = [...new Set(clientIds)].filter(id => Boolean(CLIENT_APPS[id]));
  if (!targets.length || platform !== 'darwin') {
    return { notified: false, restartedClients: [] };
  }
  const run = options.run || execute;
  const restart = options.restart || (id => restartClientApp(id, options));
  const pending = targets.filter(id => !activeNotifications.has(id));
  if (!pending.length) return { notified: false, skipped: 'already_notified', restartedClients: [] };
  for (const id of pending) activeNotifications.add(id);

  const names = pending.map(id => CLIENT_APPS[id].name).join('、');
  const title = 'Rockfox 模型目录已更新';
  const message = `${names} 的本地模型目录已自动同步，重启后即可在模型列表中生效。`;
  const actionLabel = `重启 ${names}`;

  try {
    let clickedRestart = false;
    if (await hasCommand('alerter', run)) {
      const { stdout } = await run('alerter', [
        '--title', title,
        '--message', message,
        '--actions', actionLabel,
        '--close-label', '稍后',
        '--timeout', '60',
        '--json',
      ], { timeout: 65_000 }).catch(() => ({ stdout: '' }));
      const output = stdout.trim();
      try {
        const parsed = JSON.parse(output);
        clickedRestart = parsed?.activationValue === actionLabel;
      } catch {
        clickedRestart = output === actionLabel;
      }
    } else {
      const script = [
        `button returned of (display alert ${JSON.stringify(title)}`,
        `message ${JSON.stringify(message)}`,
        `buttons {"稍后", ${JSON.stringify(actionLabel)}}`,
        `default button ${JSON.stringify(actionLabel)}`,
        'giving up after 60)',
      ].join(' ');
      const { stdout } = await run('osascript', ['-e', script], {
        timeout: 65_000,
      }).catch(() => ({ stdout: '' }));
      clickedRestart = stdout.trim() === actionLabel;
    }
    const restartedClients = [];
    if (clickedRestart) {
      for (const id of pending) {
        const result = await restart(id);
        if (result?.restarted) restartedClients.push(id);
      }
    }
    return { notified: true, clickedRestart, restartedClients };
  } finally {
    for (const id of pending) activeNotifications.delete(id);
  }
}
