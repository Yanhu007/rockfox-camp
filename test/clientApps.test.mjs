import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyClientRestartRequired, restartClientApp } from '../clientApps.mjs';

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
