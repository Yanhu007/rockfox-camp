import { execFileSync, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { githubEnvironment } from '../auth.mjs';
import { serviceStatus } from '../packages/bootstrap/service.mjs';
import { callCamp } from '../packages/control-client/index.mjs';
import { withStartupLock } from '../packages/server/control.mjs';
import { devProfile, startDevServer } from './dev-environment.mjs';

const root = resolve(import.meta.dirname, '..');
const target = join(root, 'apps', 'desktop', 'target');
const debug = join(target, 'debug');
const suffix = process.platform === 'win32' ? '.exe' : '';
const binary = join(debug, `rockfox-camp-dev${suffix}`);
const nativeHost = process.argv[2] === '--serve';
if ((!nativeHost && !process.env.npm_execpath) || !['win32', 'darwin'].includes(process.platform)) {
  throw new Error('Run npm run dev:desktop on Windows or macOS');
}
const profile = await devProfile(root);
const { directory } = profile;

async function build() {
  const env = githubEnvironment();
  const cargoBin = join(env.CARGO_HOME || join(homedir(), '.cargo'), 'bin');
  const options = { cwd: root, env, stdio: 'inherit', windowsHide: true };
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'stage:desktop'], options);
  const path = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  env[path] = `${cargoBin}${delimiter}${env[path] || ''}`;
  execFileSync('cargo', ['build', '--locked', '--quiet', '--manifest-path', join('apps', 'desktop', 'Cargo.toml'),
    '--target-dir', target, '--example', 'dev'], options);
  // Tauri looks up the staged runtime next to the executable, not in examples/.
  await copyFile(join(debug, 'examples', `dev${suffix}`), binary);
}

let server;
async function serveWindow(instanceId) {
  // Only the isolated profile overrides cross the pipe, never the inherited environment.
  const set = Object.fromEntries(Object.entries(profile.env).filter(([name, value]) => process.env[name] !== value));
  const unset = Object.keys(process.env).filter(name => !Object.hasOwn(profile.env, name));
  const closed = server && once(process.stdin, 'end');
  if (server) process.stdin.resume();
  process.stdout.write(`${JSON.stringify({ instanceId, directory, set, unset })}\n`);
  if (server) await closed;
}

async function launchWindow(instanceId) {
  const responses = channel('http.server.response.finish');
  const ready = Promise.withResolvers();
  const observe = ({ request, response }) => {
    if (request.url === '/admin/api/state' && `http://${request.headers.host}` === server.url) {
      ready.resolve(response.statusCode);
    }
  };
  if (server) responses.subscribe(observe);
  const child = spawn(binary, [], {
    cwd: profile.home, env: { ...profile.env, CAMP_DEV_INSTANCE: instanceId },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const stop = () => {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
  };
  const exit = once(child, 'exit');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (server) {
      const timer = setTimeout(() => ready.reject(new Error('Camp Dev portal startup timed out')), 45_000);
      try {
        if (await Promise.race([ready.promise, exit]) !== 200) throw new Error('Camp Dev portal did not load');
      } finally {
        clearTimeout(timer);
        responses.unsubscribe(observe);
      }
      console.log(`Rockfox Camp Dev · ${server.url}/admin · ${directory}`);
    }
    const [code, signal] = await exit;
    if (code !== 0 && !child.killed) throw new Error(`Camp Dev exited: ${signal || code}`);
  } finally {
    stop();
  }
}

try {
  const info = await withStartupLock(directory, async () => {
    const current = await serviceStatus({ directory });
    if (current.status === 'stopped') {
      if (!nativeHost) await build();
      server = await startDevServer(profile, { home: homedir(), env: githubEnvironment() });
      return serviceStatus({ directory });
    }
    if (current.status !== 'running' || !(await callCamp('overview', {}, { directory })).gateway.development) {
      throw new Error('The profile does not have a ready Camp Dev server');
    }
    return current;
  });
  if (!info.instanceId || (server && (server.url !== info.url || info.pid !== process.pid))) {
    throw new Error('Camp Dev service identity mismatch');
  }
  if (nativeHost) await serveWindow(info.instanceId);
  else await launchWindow(info.instanceId);
} finally {
  await server?.close();
}
