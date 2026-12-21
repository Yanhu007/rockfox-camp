import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { inspectRuntime } from './managed.mjs';
import { serviceStatus } from './service.mjs';
import { serveCamp } from '../server/runtime.mjs';

try {
  const slot = await realpath(resolve(import.meta.dirname, '..', '..'));
  const runtime = await inspectRuntime(slot);
  if (await realpath(process.execPath) !== await realpath(runtime.node)) throw new Error('Unexpected Node');
  if (process.argv.length === 3 && process.argv[2] === '--check') {
    console.log(JSON.stringify({ version: runtime.version, port: runtime.port, payloadSha256: runtime.payloadSha256 }));
  } else {
    const validate = process.argv.length === 3 && process.argv[2] === '--candidate';
    if (!validate && process.argv.length !== 2) throw new Error('Unexpected launcher arguments');
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GATEWAY_API_KEY']) delete process.env[key];
    process.env.COPILOT_PROXY_HOME = runtime.directory;
    const options = { directory: runtime.directory, port: runtime.port };
    if (validate || (await serviceStatus(options)).status === 'stopped') await serveCamp({ ...options, validate });
  }
} catch (error) {
  process.stderr.write(`${error.code || 'MANAGED_SERVER_START_FAILED'}\n`);
  process.exitCode = 1;
}
