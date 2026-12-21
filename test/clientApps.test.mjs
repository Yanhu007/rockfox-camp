import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyClientRestartRequired, restartClientApp } from '../clientApps.mjs';
import { inspectStoreCodex, openPortable } from '../desktopPlatform.mjs';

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
  const inspect = payload => inspectStoreCodex(async () => JSON.stringify({
    store: true, version: '26.1215.2850.0', running: true, window: true, ...payload,
  }));
  const app = await inspect({ registered: true, quitReady: false });
  assert.equal(app.running, true);
  assert.equal(app.capabilities.open, null);
  assert.equal(app.capabilities.restart, 'CLIENT_STORE_QUIT_UNAVAILABLE');
  assert.equal((await inspect({ registered: true, quitReady: true })).capabilities.restart, null);
  assert.equal((await inspect({ unavailable: true })).running, null);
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
