import { readFile, mkdir, copyFile, chmod, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { writePrivate, ProxyError } from './state.mjs';

async function backup(path) {
  try {
    const target = `${path}.backup-${Date.now()}`;
    await copyFile(path, target);
    await chmod(target, 0o600);
    return target;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function configureCodex({ key, url, provider, model, home = homedir() }) {
  const directory = join(home, '.codex');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'config.toml');
  let text = '';
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const name = `copilot_local_${provider}`;
  if (text.includes(`[model_providers.${name}]`)) {
    throw new ProxyError('CODEX_PROVIDER_ALREADY_CONFIGURED', 409);
  }
  const boundary = text.search(/^\s*\[/m);
  let top = boundary < 0 ? text : text.slice(0, boundary);
  const rest = boundary < 0 ? '' : text.slice(boundary);
  for (const [field, value] of [['model_provider', name], ['model', model]]) {
    const pattern = new RegExp(`^${field}\\s*=.*$`, 'm');
    const line = `${field} = ${JSON.stringify(value)}`;
    top = pattern.test(top) ? top.replace(pattern, line) : `${line}\n${top}`;
  }
  const section = `\n[model_providers.${name}]\nname = "Local Copilot (${provider})"\n`
    + `base_url = ${JSON.stringify(`${url}/${provider}/v1`)}\n`
    + 'wire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n'
    + `http_headers = { Authorization = ${JSON.stringify(`Bearer ${key}`)} }\n`;
  const saved = await backup(path);
  await writePrivate(path, `${top.trimEnd()}\n\n${rest.trimEnd()}\n${section}`);
  return { path, backup: saved };
}

export async function exportClaude({ directory, key, url, provider }) {
  const path = join(directory, `claude-${provider}-gateway.json`);
  const saved = await backup(path);
  await writePrivate(path, JSON.stringify({
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: `${url}/${provider}/claude`,
    inferenceGatewayApiKey: key,
    inferenceGatewayAuthScheme: 'bearer',
    modelDiscoveryEnabled: true,
  }, null, 2));
  return { path, backup: saved };
}

export function configureClaudePath(home, platform = process.platform, env = process.env) {
  return platform === 'win32'
    ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Claude-3p', 'configLibrary')
    : join(home, 'Library', 'Application Support', 'Claude-3p', 'configLibrary');
}

export async function configureClaude({ directory, key, url, provider, home = homedir(), platform = process.platform, env = process.env }) {
  const exported = await exportClaude({ directory, key, url, provider });
  const library = configureClaudePath(home, platform, env);
  await mkdir(library, { recursive: true, mode: 0o700 });
  const metaPath = join(library, '_meta.json');
  let meta = { appliedId: '', entries: [] };
  try { meta = JSON.parse(await readFile(metaPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!Array.isArray(meta.entries) || typeof meta.appliedId !== 'string'
    || meta.entries.some(entry => typeof entry?.id !== 'string' || typeof entry.name !== 'string')) {
    throw new ProxyError('INVALID_CLAUDE_CONFIG_LIBRARY', 409);
  }
  if (meta.hybridPointer) throw new ProxyError('CLAUDE_BOOTSTRAP_CONFIGURATION_PRESENT', 409);
  const id = randomUUID();
  const path = join(library, `${id}.json`);
  const saved = await backup(metaPath);
  await writePrivate(path, await readFile(exported.path, 'utf8'));
  await writePrivate(metaPath, JSON.stringify({
    ...meta, appliedId: id, entries: [...meta.entries, { id, name: `Local Copilot (${provider})` }],
  }, null, 2));
  return { path, metaPath, backup: saved, previousAppliedId: meta.appliedId };
}

const xml = value => String(value).replace(/[<>&"']/g, character => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
})[character]);

export async function installService({ directory, port, home = homedir() }) {
  if (process.platform !== 'darwin') throw new ProxyError('SERVICE_REQUIRES_MACOS', 400);
  const location = join(home, 'Library', 'LaunchAgents');
  await mkdir(location, { recursive: true });
  const path = join(location, 'com.kosmos.copilot-llm-proxy.plist');
  const saved = await backup(path);
  const args = [process.execPath, fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'serve', '--port', String(port)];
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.kosmos.copilot-llm-proxy</string>
<key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>
<key>COPILOT_PROXY_HOME</key><string>${xml(directory)}</string>
<key>PATH</key><string>${xml(process.env.PATH || '/usr/bin:/bin')}</string>
</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xml(join(directory, 'service.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(directory, 'service.stderr.log'))}</string>
</dict></plist>
`;
  for (const name of ['service.stdout.log', 'service.stderr.log']) {
    await writeFile(join(directory, name), '', { flag: 'a', mode: 0o600 });
    await chmod(join(directory, name), 0o600);
  }
  await writePrivate(path, content);
  return { path, backup: saved };
}
