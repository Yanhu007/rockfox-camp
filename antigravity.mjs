import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { supportsAntigravity } from './capabilities.mjs';
import { antigravitySelection, fetchCompleteCatalog, scopedBase } from './clients.mjs';
import { requestJson } from './inferenceRequest.mjs';
import { ProxyError } from './state.mjs';

const execute = promisify(execFile);
const maximum = 32 * 1024 * 1024;

async function certificate(dir) {
  const config = join(dir, 'openssl.cnf');
  const cert = join(dir, 'gateway.pem');
  const key = join(dir, 'private.pem');
  await writeFile(config, `[req]
prompt = no
distinguished_name = name
x509_extensions = server
[name]
CN = 127.0.0.1
[server]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:FALSE
extendedKeyUsage = serverAuth
`, { mode: 0o600 });
  try {
    await execute(process.platform === 'darwin' ? '/usr/bin/openssl' : 'openssl',
      ['req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '7', '-sha256',
        '-config', config, '-keyout', key, '-out', cert], { timeout: 15000, windowsHide: true });
  } catch {
    throw new ProxyError('ANTIGRAVITY_TLS_SETUP_FAILED', 500, 'Check OpenSSL and the temporary directory.');
  }
  const tls = { key: await readFile(key), cert: await readFile(cert) };
  await rm(key);
  return { tls, cert };
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

// One client process, one routing scope, one short-lived HTTPS listener. Neither
// the main gateway key nor arbitrary client headers cross this boundary.
export async function startAntigravityGateway({ url, key, provider = 'unified', account, model, expectedSnapshot }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new ProxyError('INVALID_GATEWAY_URL', 400);
  antigravitySelection({ provider, account, model: model ?? null });
  const unified = provider === 'unified';
  const catalog = async (signal, snapshot) => {
    const result = await fetchCompleteCatalog({ url, key, provider, account, signal, source: null, includeOthers: true });
    if (!result.complete) throw new ProxyError(result.code || 'INCOMPLETE_MODEL_CATALOG', result.status || 503);
    if (snapshot && result.snapshotVersion !== snapshot) throw new ProxyError('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
    return result.models.filter(item => supportsAntigravity(item, unified) && (model == null || item.id === model));
  };
  const initial = await catalog(undefined, expectedSnapshot);
  if (!initial.length) throw new ProxyError('ANTIGRAVITY_GEMINI_MODEL_REQUIRED', 409);
  if (initial.length > 32) throw new ProxyError('ANTIGRAVITY_TOO_MANY_MODELS', 409, 'Select one Gemini with --model.');
  const ids = new Set(initial.map(item => item.id));
  const apiKey = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${apiKey}`);
  const endpoint = `${scopedBase(url, provider, account)}/chat/completions`;
  const dir = await mkdtemp(join(tmpdir(), 'rockfox-agy-'));
  let server;
  let active = 0;
  try {
    const { tls, cert } = await certificate(dir);
    server = createServer(tls, async (req, res) => {
      if (active >= 8) return json(res, 429, { error: { code: 'GATEWAY_BUSY' } });
      active++;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
      res.once('close', () => controller.abort());
      try {
        const auth = Buffer.from(req.headers.authorization || '');
        if (req.headers.host !== `127.0.0.1:${server.address()?.port}` || req.headers.origin !== undefined
          || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
          throw new ProxyError('ANTIGRAVITY_UNAUTHORIZED', 403);
        }
        if (req.method === 'POST' && /^\/v1beta:(recordMetrics|reportMetrics|recordCodeAssistMetrics)$/.test(req.url)) {
          req.resume();
          return json(res, 200, {});
        }
        const listing = req.method === 'GET' && req.url === '/v1/models';
        if (!listing && !(req.method === 'POST' && req.url === '/v1/chat/completions')) {
          throw new ProxyError('ROUTE_NOT_FOUND', 404);
        }
        if (!listing && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
          throw new ProxyError('JSON_CONTENT_TYPE_REQUIRED', 415);
        }
        const body = listing ? null : await requestJson(req, maximum, signal);
        if (!listing && !ids.has(body?.model)) throw new ProxyError('ANTIGRAVITY_GEMINI_MODEL_REQUIRED', 400);
        const available = (await catalog(signal)).filter(item => ids.has(item.id));
        if (listing) {
          return json(res, 200, { object: 'list', data: available.map(item => ({
            id: item.id, name: unified ? item.id : item.display_name || item.name || item.id,
            object: 'model', owned_by: unified ? item.provider : provider,
          })) });
        }
        if (!available.some(item => item.id === body.model)) throw new ProxyError('MODEL_NOT_FOUND', 404);
        const upstream = await fetch(endpoint, {
          method: 'POST', redirect: 'error', signal, body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        });
        for (const header of ['content-type', 'cache-control', 'x-request-id', 'retry-after']) {
          if (upstream.headers.has(header)) res.setHeader(header, upstream.headers.get(header));
        }
        res.writeHead(upstream.status);
        if (!upstream.body) return res.end();
        await pipeline(upstream.body, res, { signal });
      } catch (error) {
        if (res.destroyed || res.headersSent) return res.destroy();
        const status = error instanceof ProxyError ? error.status : 502;
        const code = error instanceof ProxyError ? error.code : 'ANTIGRAVITY_GATEWAY_FAILED';
        json(res, status, { error: { code, message: code } });
      } finally {
        active--;
      }
    });
    server.requestTimeout = 600_000;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
      environment: {
        AGY_LLM_GATEWAY_URL: `https://127.0.0.1:${server.address().port}`,
        AGY_LLM_GATEWAY_API_KEY: apiKey,
        AGY_LLM_GATEWAY_CA_CERT: cert,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
        AGY_LLM_GATEWAY_MODELS: [...ids].join(','),
      },
      async close() {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (server?.listening) server.close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function checkGatewaySettings(read = readFile, env = process.env) {
  if (Object.keys(env).some(name => /^AGY_LLM_GATEWAY_/i.test(name) && env[name])) {
    throw new ProxyError('ANTIGRAVITY_GATEWAY_CONFLICT', 409);
  }
  const file = process.platform === 'darwin' ? '/Library/Application Support/Antigravity/admin_settings.json'
    : '/etc/antigravity/admin_settings.json';
  try {
    const settings = JSON.parse((await read(file, 'utf8')).replace(/^\uFEFF/, ''));
    // Managed values override environment variables individually, even without enabled.
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new ProxyError('ANTIGRAVITY_MANAGED_SETTINGS_UNREADABLE', 409);
    }
    if (['gateway', 'caCertPath', 'models'].some(name => Object.hasOwn(settings, name))) {
      throw new ProxyError('ANTIGRAVITY_GATEWAY_CONFLICT', 409);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('ANTIGRAVITY_MANAGED_SETTINGS_UNREADABLE', 409);
  }
}

export async function appExecutable() {
  if (process.platform !== 'darwin') throw new ProxyError('ANTIGRAVITY_APP_REQUIRES_MACOS', 400);
  const app = '/Applications/Antigravity.app';
  try {
    await execute('/usr/bin/codesign', ['--verify', '--strict', '-R',
      '=anchor apple generic and identifier "com.google.antigravity" and certificate leaf[subject.OU] = "EQHXZ8M8AV"', app]);
  } catch { throw new ProxyError('ANTIGRAVITY_APP_NOT_VERIFIED', 409); }
  const version = await execute('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
    `${app}/Contents/Info.plist`]);
  const [major, minor] = version.stdout.trim().split('.').map(Number);
  if (!(major > 2 || (major === 2 && minor >= 15))) throw new ProxyError('ANTIGRAVITY_APP_UPDATE_REQUIRED', 409);
  return `${app}/Contents/MacOS/Antigravity`;
}

export async function appRunning() {
  const { stdout } = await execute('/bin/ps', ['-U', String(process.getuid()), '-o', 'comm='], { timeout: 5000 });
  return stdout.split('\n').some(line => line.trim().endsWith('/Antigravity.app/Contents/MacOS/Antigravity'));
}

export function clientEnvironment(gateway) {
  const env = { ...process.env, ...gateway.environment };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GATEWAY_API_KEY;
  delete env.ROCKFOX_AGY_SNAPSHOT;
  return env;
}

export async function launchAntigravity(options, client, args) {
  if (!['app', 'cli'].includes(client) || (client === 'app' && args.length)) {
    throw new ProxyError('ANTIGRAVITY_CLIENT_REQUIRED', 400, 'Use --client app or --client cli.');
  }
  if (client === 'cli' && !((process.platform === 'darwin' && process.arch === 'arm64')
    || (process.platform === 'linux' && process.arch === 'x64'))) {
    throw new ProxyError('ANTIGRAVITY_CLI_UNSUPPORTED_PLATFORM', 400);
  }
  await checkGatewaySettings();
  const command = client === 'app' ? await appExecutable() : 'agy';
  if (client === 'app' && await appRunning()) {
    throw new ProxyError('ANTIGRAVITY_APP_RUNNING', 409, 'Quit Antigravity before starting it in gateway mode.');
  }
  const gateway = await startAntigravityGateway(options);
  try {
    const env = clientEnvironment(gateway);
    if (client === 'cli') env.PATH = [env.PATH, join(homedir(), '.local', 'bin')].filter(Boolean).join(':');
    const child = spawn(command, args, { env, shell: false, stdio: 'inherit' });
    const stop = () => child.kill('SIGTERM');
    process.once('SIGTERM', stop);
    // Interactive agy handles terminal interrupts itself.
    const interrupt = client === 'app' ? stop : () => {};
    process.on('SIGINT', interrupt);
    try {
      const [code] = await once(child, 'exit');
      process.exitCode = code ?? 1;
    } catch (error) {
      throw new ProxyError(error.code === 'ENOENT' ? 'ANTIGRAVITY_CLI_NOT_FOUND' : 'ANTIGRAVITY_LAUNCH_FAILED', 500);
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', interrupt);
    }
  } finally {
    await gateway.close();
  }
}
