import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { githubEnvironment } from '../auth.mjs';
import { CLI_PACKAGE } from '../packages/bootstrap/payload.mjs';
import { desktopEnvironment } from './desktop-environment.mjs';

const execute = promisify(execFile);

export function cliInstallation(prefix, directory, home = join(prefix, 'home')) {
  const windows = process.platform === 'win32';
  const root = windows ? join(prefix, 'node_modules', CLI_PACKAGE) : join(prefix, 'lib', 'node_modules', CLI_PACKAGE);
  const env = { ...githubEnvironment(), COPILOT_PROXY_HOME: directory };
  const commandEnv = desktopEnvironment(home);
  commandEnv.PATH = `${dirname(process.execPath)}${delimiter}${commandEnv.PATH}`;
  commandEnv.COPILOT_PROXY_HOME = directory;
  const npmRun = (...args) => {
    if (!process.env.npm_execpath) throw new Error('Run this check through npm');
    return execFileSync(process.execPath,
      [process.env.npm_execpath, ...args, '--global', '--prefix', prefix, '--no-audit', '--no-fund'],
      { cwd: prefix, env, encoding: 'utf8', timeout: 180_000 }).trim();
  };
  async function run(bin, ...args) {
    const { stdout } = await execute(windows ? process.env.ComSpec : join(prefix, 'bin', bin),
      windows ? ['/d', '/c', `.\\${bin}.cmd`, ...args] : args,
      { cwd: prefix, env: commandEnv, encoding: 'utf8', timeout: 30_000 });
    return stdout.trim();
  }
  return {
    root, run,
    install(archive) {
      assert.equal(join(npmRun('root'), CLI_PACKAGE), root);
      npmRun('install', archive);
    },
    uninstall: () => npmRun('uninstall', CLI_PACKAGE),
    async command(...args) {
      const result = JSON.parse(await run('rockfox-camp', ...args, '--json', '--no-input'));
      assert.equal(result.ok, true);
      return result.data;
    },
  };
}
