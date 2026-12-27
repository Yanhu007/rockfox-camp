// Opt-in: downloads the real vendor releases. Never run as part of npm test.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLIENT_REGISTRY, findAgy, findCodexCli } from '../clientRegistry.mjs';
import { installClient, resolveClientRelease, withVerifiedWindowsInstaller } from '../clientInstaller.mjs';

const windows = process.platform === 'win32';
assert(windows ? ['x64', 'arm64'].includes(process.arch) : process.platform === 'darwin' && process.arch === 'arm64');
assert.equal(process.argv[2], '--confirm-download');
const cli = { 'codex-cli': findCodexCli, 'antigravity-cli': findAgy };
const entries = CLIENT_REGISTRY.filter(entry => !process.argv[3] || entry.id === process.argv[3]);
assert(entries.length);
for (const entry of entries) {
  const home = await mkdtemp(join(tmpdir(), 'rockfox-accept-'));
  try {
    const plan = await resolveClientRelease(entry);
    const options = {
      entry, plan, home, env: {}, signal: AbortSignal.timeout(600000),
      phase: async phase => console.log(entry.id, plan.version, phase),
    };
    const find = cli[entry.id];
    if (windows && !find) {
      // Desktop installers can change the current user's profile even with a temporary destination.
      await withVerifiedWindowsInstaller(options, async path => assert((await stat(path)).isFile()));
      console.log(entry.id, 'installer verified without execution');
      continue;
    }
    await installClient(options, home);
    const path = find ? await find(home, options.env) : join(home, basename(entry.app));
    assert(path);
    const installed = await stat(path);
    assert(find ? installed.isFile() : installed.isDirectory());
    if (entry.id === 'codex-cli') {
      const binary = await realpath(path);
      const root = dirname(dirname(binary));
      const metadata = JSON.parse(await readFile(join(root, 'codex-package.json'), 'utf8'));
      assert.equal(metadata.version, plan.version);
      assert.equal(join(root, metadata.entrypoint), binary);
      assert((await stat(join(root, metadata.execServer))).isFile());
      assert((await stat(join(root, metadata.resourcesDir))).isDirectory());
      assert((await stat(join(root, metadata.pathDir, windows ? 'rg.exe' : 'rg'))).isFile());
    }
    console.log(entry.id, 'verified in an isolated directory');
  } catch (error) {
    if (error.code === 'CLIENT_MANUAL_INSTALL_REQUIRED' && !process.argv[3]) {
      console.log(entry.id, 'manual channel, not verified');
      continue;
    }
    console.error(entry.id, error.code || error.message);
    process.exitCode = 1;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
