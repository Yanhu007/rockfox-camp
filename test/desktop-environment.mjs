import { copyFile, cp, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubEnvironment } from '../auth.mjs';

export async function desktopHome(prefix) {
  // On macOS /var is a link. Tauri rejects executable paths containing symlinks.
  return mkdtemp(join(await realpath(tmpdir()), prefix));
}

export async function copyDesktopDriver(home, runtime) {
  const windows = process.platform === 'win32';
  const driver = join(home, 'driver');
  const suffix = windows ? '.exe' : '';
  const exe = join(driver, `verify-webview-${process.pid}${suffix}`);
  await mkdir(driver);
  await cp(runtime, windows ? join(driver, 'runtime') : join(home, 'Resources', 'runtime'), { recursive: true });
  await copyFile(join('apps', 'desktop', 'target', 'debug', 'examples', `webview${suffix}`), exe);
  return exe;
}

export function desktopEnvironment(home) {
  const env = githubEnvironment();
  for (const key of Object.keys(env)) {
    if (/^(path|node_options|node_path|gateway_api_key|home|userprofile|localappdata|appdata|gh_config_dir|rockfox_camp_home|copilot_proxy_home|webview2_.*)$/i.test(key)) delete env[key];
  }
  return {
    ...env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    PATH: process.platform === 'win32' ? `${process.env.SystemRoot};${join(process.env.SystemRoot, 'System32')}` : '/usr/bin:/bin',
    GH_CONFIG_DIR: join(home, 'gh'), WEBVIEW2_USER_DATA_FOLDER: join(home, 'webview'),
    CAMP_TEST_NO_UPDATES: '1',
  };
}
