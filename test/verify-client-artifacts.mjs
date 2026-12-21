// Opt-in: downloads the real vendor releases. Never run as part of npm test.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLIENT_REGISTRY } from '../clientRegistry.mjs';
import { installClient, resolveClientRelease } from '../clientInstaller.mjs';

assert.equal(process.platform, 'darwin');
assert.equal(process.arch, 'arm64');
assert.equal(process.argv[2], '--confirm-download');
const entries = CLIENT_REGISTRY.filter(entry => !process.argv[3] || entry.id === process.argv[3]);
assert(entries.length);
for (const entry of entries) {
  const home = await mkdtemp(join(tmpdir(), 'rockfox-accept-'));
  try {
    const plan = await resolveClientRelease(entry);
    await installClient({
      entry, plan, home, env: {}, signal: AbortSignal.timeout(600000),
      phase: async phase => console.log(entry.id, plan.version, phase),
    }, home);
    const installed = await stat(entry.app ? join(home, basename(entry.app)) : join(home, '.local/bin/agy'));
    assert(entry.app ? installed.isDirectory() : installed.isFile());
    console.log(entry.id, 'verified');
  } catch (error) {
    console.error(entry.id, error.code || error.message);
    process.exitCode = 1;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
