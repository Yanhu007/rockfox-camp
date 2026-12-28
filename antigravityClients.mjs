import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  appExecutable, appRunning, checkGatewaySettings, prepareAntigravity, startDetachedApp, syncAntigravityUserConfig,
} from './antigravity.mjs';
import { supportsAntigravity } from './capabilities.mjs';
import { antigravitySelection, backup } from './clients.mjs';
import { findAgy } from './clientRegistry.mjs';
import { focusWindowsProcess, inspectPortable, quitWindowsApp } from './desktopPlatform.mjs';
import { ProxyError, writePrivate } from './state.mjs';

const execute = promisify(execFile);
const clients = ['app', 'cli'];
const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url));

async function findCli() {
  const file = await findAgy();
  if (!file) throw new ProxyError('ANTIGRAVITY_CLI_NOT_FOUND', 409);
  return file;
}

async function openTerminal({ directory, url, provider, account, model, expectedSnapshot }) {
  const executable = await findCli();
  const args = [process.execPath, cliPath, 'antigravity', '--client', 'cli', '--port', new URL(url).port,
    '--provider', provider, ...(account ? ['--account', account] : []),
    ...(model ? ['--model', model] : []), '--', '--no-server'];
  const env = { ROCKFOX_CAMP_HOME: directory, ROCKFOX_AGY_SNAPSHOT: expectedSnapshot };
  if (process.platform === 'win32') {
    const quoteCmd = value => `"${String(value).replaceAll('"', '""')}"`;
    const scriptPath = join(directory, `antigravity-${randomUUID()}.cmd`);
    const lines = [
      '@echo off',
      'setlocal',
      `cd /d ${quoteCmd(homedir())}`,
      ...Object.entries(env).map(([name, value]) => `set "${name}=${value}"`),
      `set "PATH=${dirname(executable)};%PATH%"`,
      args.map(quoteCmd).join(' '),
      'set "RC=%ERRORLEVEL%"',
      'if not "%RC%"=="0" (echo.& echo Antigravity CLI exited with code %RC%.& pause)',
      'del /f /q "%~f0" >nul 2>&1',
      'exit /b %RC%',
      '',
    ].join('\r\n');
    await writeFile(scriptPath, lines, { flag: 'wx' });
    const child = spawn(process.env.ComSpec || 'cmd.exe',
      ['/c', 'start', '"Google Antigravity CLI"', 'cmd.exe', '/c', quoteCmd(scriptPath)], {
        cwd: homedir(),
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      });
    await once(child, 'spawn');
    child.unref();
    void focusWindowsProcess({ title: 'Google Antigravity CLI', waitMs: 3000 });
    return;
  }
  if (process.platform === 'linux') {
    const child = spawn('/usr/bin/x-terminal-emulator', ['-e', ...args], {
      cwd: homedir(), env: { ...process.env, ...env, PATH: `${dirname(executable)}:${process.env.PATH}` },
      detached: true, stdio: 'ignore',
    });
    await once(child, 'spawn');
    child.unref();
    return;
  }
  // Terminal opens an interactive TTY. Its launcher reads the key locally; the script contains no credentials.
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const path = join(directory, `antigravity-${randomUUID()}.command`);
  const script = ['#!/bin/sh', 'set -eu', '/bin/rm -f "$0"', 'cd "$HOME"',
    ...Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`),
    `export PATH=${quote(dirname(executable))}:"$PATH"`, `exec ${args.map(quote).join(' ')}`, ''].join('\n');
  await writeFile(path, script, { mode: 0o700, flag: 'wx' });
  try {
    await execute('/usr/bin/open', ['-b', 'com.apple.Terminal', path], { timeout: 10000 });
    for (let i = 0; i < 50; i++) {
      try { await access(path); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      await delay(200);
    }
    throw new ProxyError('ANTIGRAVITY_TERMINAL_TIMEOUT', 504);
  } finally {
    await rm(path, { force: true });
  }
}

async function restartIfRunning(restart) {
  if (!await appRunning()) return false;
  if (!restart) throw new ProxyError('CLIENT_RESTART_CONFIRMATION_REQUIRED', 409);
  if (process.platform === 'linux') throw new ProxyError('CLIENT_MANUAL_QUIT_REQUIRED', 409);
  try {
    if (process.platform === 'win32') await quitWindowsApp(await inspectPortable('antigravity-app'));
    else await execute('/usr/bin/osascript', ['-e', 'tell application id "com.google.antigravity" to quit'],
      { timeout: 15000 });
  } catch {
    throw new ProxyError('ANTIGRAVITY_QUIT_FAILED', 409);
  }
  for (let i = 0; i < 40; i++) {
    if (!await appRunning()) return true;
    await delay(250);
  }
  throw new ProxyError('ANTIGRAVITY_QUIT_FAILED', 409);
}

function nativeLauncher(home, platform) {
  let closing = false;
  return {
    async inspect(client) {
      if (home !== homedir() || platform !== process.platform) throw new ProxyError('ANTIGRAVITY_ISOLATED_HOME', 409);
      await checkGatewaySettings();
      if (client === 'app') {
        if (platform !== 'darwin') {
          const result = await inspectPortable('antigravity-app');
          if (result.status !== 'installed' || !result.version) throw new ProxyError('ANTIGRAVITY_APP_NOT_VERIFIED', 409);
          const [major, minor] = result.version.split('.').map(Number);
          if (major < 2 || (major === 2 && minor < 15)) throw new ProxyError('ANTIGRAVITY_APP_UPDATE_REQUIRED', 409);
          return { running: result.running };
        }
        await appExecutable();
        return { running: await appRunning() };
      }
      if (!((platform === 'darwin' && process.arch === 'arm64')
        || (platform === 'linux' && process.arch === 'x64')
        || (platform === 'win32' && ['x64', 'arm64'].includes(process.arch)))) {
        throw new ProxyError('ANTIGRAVITY_CLI_UNSUPPORTED_PLATFORM', 409);
      }
      await findCli();
      return { running: false };
    },
    async launch(options) {
      if (closing) throw new ProxyError('GATEWAY_ADMISSION_STOPPED', 503);
      if (options.client === 'cli') {
        await openTerminal(options);
        return 'terminal';
      }
      let command;
      let restarted = false;
      if (platform !== 'darwin') {
        const result = await inspectPortable('antigravity-app');
        if (result.status !== 'installed' || !result.version) throw new ProxyError('ANTIGRAVITY_APP_NOT_VERIFIED', 409);
        const [major, minor] = result.version.split('.').map(Number);
        if (major < 2 || (major === 2 && minor < 15)) throw new ProxyError('ANTIGRAVITY_APP_UPDATE_REQUIRED', 409);
        command = result.path;
        const gateway = await prepareAntigravity(options);
        if (closing) throw new ProxyError('GATEWAY_ADMISSION_STOPPED', 503);
        await syncAntigravityUserConfig({ home, listSource: gateway.listSource });
        if (result.running) restarted = await restartIfRunning(options.restart);
        if (closing) throw new ProxyError('GATEWAY_ADMISSION_STOPPED', 503);
        const child = await startDetachedApp(command, gateway, home);
        await delay(600);
        if (child.exitCode !== null || child.signalCode) throw new ProxyError('ANTIGRAVITY_APP_EXITED', 409);
        if (platform === 'win32') void focusWindowsProcess({ path: command, waitMs: 4000 });
        return restarted ? 'restarted' : 'started';
      }
      command = await appExecutable();
      const gateway = await prepareAntigravity(options);
      if (closing) throw new ProxyError('GATEWAY_ADMISSION_STOPPED', 503);
      await syncAntigravityUserConfig({ home, listSource: gateway.listSource });
      restarted = await restartIfRunning(options.restart);
      if (closing) throw new ProxyError('GATEWAY_ADMISSION_STOPPED', 503);
      const child = await startDetachedApp(command, gateway, home);
      await delay(600);
      if (child.exitCode !== null || child.signalCode) throw new ProxyError('ANTIGRAVITY_APP_EXITED', 409);
      return restarted ? 'restarted' : 'started';
    },
    async close() {
      closing = true;
    },
  };
}

export function createAntigravityClients({ directory, home, platform, key, catalog, launcher = nativeLauncher(home, platform) }) {
  const busy = new Set();
  const file = client => join(directory, `antigravity-${client}.json`);
  async function saved(client) {
    if (!directory) return null;
    try {
      return antigravitySelection(JSON.parse(await readFile(file(client), 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new ProxyError('ANTIGRAVITY_CONFIG_UNREADABLE', 409);
    }
  }
  async function preview(runtime, body) {
    const { client, provider, account = null } = body;
    if (!clients.includes(client)) throw new ProxyError('INVALID_CLIENT', 400);
    if (!directory) throw new ProxyError('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
    antigravitySelection({ provider, account, model: null });
    const result = await catalog(runtime, provider, account);
    const models = result.data.filter(item => supportsAntigravity(item, provider === 'unified')).map(item => item.id);
    if (!models.length) throw new ProxyError('ANTIGRAVITY_CHAT_MODEL_REQUIRED', 409);
    const previous = await saved(client);
    const snapshot = result.snapshot_version;
    if (!snapshot) throw new ProxyError('INCOMPLETE_MODEL_CATALOG', 503);
    let running = false;
    let issue = null;
    try { ({ running } = await launcher.inspect(client)); }
    catch (error) { issue = error instanceof ProxyError ? error.code : 'ANTIGRAVITY_INSPECTION_FAILED'; }
    const choices = (models.length <= 32 ? [null, ...models] : models).map(model => ({
      model, revision: createHash('sha256')
        .update(JSON.stringify([client, runtime.url, provider, account, model, previous, snapshot, running]))
        .digest('hex'),
    }));
    return { previous, choices, running, issue, snapshot };
  }
  return {
    async state() {
      return Promise.all(clients.map(async client => {
        try { return { client, saved: await saved(client) }; }
        catch (error) { return { client, error: error.code }; }
      }));
    },
    preview,
    async launchSaved(runtime, client, expected) {
      if (busy.has(client)) throw new ProxyError('ANTIGRAVITY_BUSY', 409);
      busy.add(client);
      try {
        const target = await saved(client);
        if (!target || target.provider !== expected?.provider || target.account !== expected.account
          || target.model !== expected.model) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
        const plan = await preview(runtime, { client, ...target });
        if (plan.issue) throw new ProxyError(plan.issue, 409);
        if (plan.running || !plan.choices.some(choice => choice.model === target.model)
          || JSON.stringify(plan.previous) !== JSON.stringify(target)) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
        const outcome = await launcher.launch({
          ...target, model: target.model ?? undefined, client, key, directory, url: runtime.url,
          expectedSnapshot: plan.snapshot, restart: false,
        });
        return { outcome };
      } finally {
        busy.delete(client);
      }
    },
    async configure(runtime, body) {
      const { client, launch, restart } = body;
      if (!clients.includes(client)) throw new ProxyError('INVALID_CLIENT', 400);
      if (body.confirm !== true || typeof launch !== 'boolean') throw new ProxyError('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
      if (busy.has(client)) throw new ProxyError('ANTIGRAVITY_BUSY', 409);
      busy.add(client);
      try {
        const target = antigravitySelection(body);
        const plan = await preview(runtime, body);
        if (!plan.choices.some(item => item.model === target.model && item.revision === body.revision)) {
          throw new ProxyError('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
        }
        if (launch && plan.issue) throw new ProxyError(plan.issue, 409);
        if (launch && plan.running && restart !== true) throw new ProxyError('CLIENT_RESTART_CONFIRMATION_REQUIRED', 409);
        if (JSON.stringify(plan.previous) !== JSON.stringify(target)) {
          if (plan.previous) await backup(file(client));
          await writePrivate(file(client), JSON.stringify(target));
        }
        if (!launch) return { outcome: 'saved' };
        try {
          const outcome = await launcher.launch({
            ...target, model: target.model ?? undefined, client, key, directory, url: runtime.url,
            expectedSnapshot: plan.snapshot, restart: plan.running && restart === true,
          });
          return { outcome };
        } catch (error) {
          return { outcome: 'launch_failed', saved: true,
            code: error instanceof ProxyError ? error.code : 'ANTIGRAVITY_LAUNCH_FAILED' };
        }
      } finally {
        busy.delete(client);
      }
    },
    close: () => launcher.close?.(),
  };
}
