import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { stateId } from '../packages/control-client/index.mjs';
import { startCampServer } from '../packages/server/runtime.mjs';
import { createProviders } from '../providers.mjs';
import { productDirectory, ProxyError, writePrivate } from '../state.mjs';
import { desktopEnvironment } from '../test/desktop-environment.mjs';

export async function devProfile(workspace, base = dirname(productDirectory())) {
  const root = join(base, 'Camp Dev');
  const home = join(root, await stateId(workspace));
  const directory = join(home, 'State');
  const env = { ...desktopEnvironment(home), ROCKFOX_CAMP_HOME: directory };
  for (const path of [root, home, directory, env.WEBVIEW2_USER_DATA_FOLDER]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    if (!info.isDirectory() || relative(path, await realpath(path))
      || (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Unsafe Camp Dev profile directory');
    }
  }
  return { home, directory, env };
}

async function readDevPort(file) {
  let value;
  try { value = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 18189) {
    throw new ProxyError('INVALID_PORT', 400, 'Check the Camp Dev port in dev-port.');
  }
  return port;
}

// Only the client adapters use the desktop user's home. The service and WebView keep their own profile.
export async function startDevServer({ directory }, {
  home, env, platform = process.platform, fetch, agnesCredentials, clientHubOptions, antigravityLauncher,
}) {
  if (!home || !env) throw new TypeError('An explicit client home and environment are required');
  const file = join(directory, 'dev-port');
  const port = await readDevPort(file);
  let server;
  try {
    server = await startCampServer({
      directory, home, env: { ...env, ROCKFOX_CAMP_HOME: directory }, platform, port, development: true,
      providers: createProviders(directory, { platform, enabledProviders: ['agnes'], fetch, agnesCredentials }),
      clientHubOptions, antigravityLauncher,
    });
    if (!port) await writePrivate(file, new URL(server.url).port, { exclusive: true });
    return server;
  } catch (error) {
    await server?.close();
    if (error.code === 'EADDRINUSE') {
      throw new ProxyError('SERVER_PORT_IN_USE', 503, `Camp Dev port ${port} is occupied. No client addresses were changed.`);
    }
    throw error;
  }
}
