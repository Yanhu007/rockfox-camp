import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign, timingSafeEqual, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { homedir } from 'node:os';
import { dirname, delimiter, join, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { supportsAntigravity } from './capabilities.mjs';
import { antigravitySelection, fetchCompleteCatalog, scopedBase } from './clients.mjs';
import { requestJson } from './inferenceRequest.mjs';
import { ProxyError, writePrivate } from './state.mjs';
import { inspectPortable } from './desktopPlatform.mjs';

const execute = promisify(execFile);
const maximum = 32 * 1024 * 1024;
const CATALOG_PATH = '/v1/models-catalog';

function toAntigravityModelEntry(item, provider) {
  const limits = item.capabilities?.limits;
  const supports = item.capabilities?.supports;
  const maxTokens = Number.isSafeInteger(limits?.max_context_window_tokens) && limits.max_context_window_tokens > 0
    ? limits.max_context_window_tokens : null;
  const maxOutputTokens = Number.isSafeInteger(limits?.max_output_tokens) && limits.max_output_tokens > 0
    ? limits.max_output_tokens : null;
  const reasoning = Array.isArray(supports?.reasoning_effort) && supports.reasoning_effort.length > 0;
  const vision = supports?.vision === true;
  return {
    modelId: item.id,
    displayName: provider === 'unified' ? item.id : item.display_name || item.name || item.id,
    ...(maxTokens ? { maxTokens } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(reasoning ? { supportsThinking: true } : {}),
    ...(vision ? { supportsImages: true } : {}),
  };
}

function derLen(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTag = (tag, content) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
const derSeq = (...items) => derTag(0x30, Buffer.concat(items));
const derSet = (...items) => derTag(0x31, Buffer.concat(items));
const derInt = bytes => {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0 && (bytes[i + 1] & 0x80) === 0) i++;
  const trimmed = bytes.subarray(i);
  return derTag(0x02, (trimmed[0] & 0x80) ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
};
const derBitString = bytes => derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const derOctet = bytes => derTag(0x04, bytes);
const derOid = oid => {
  const parts = oid.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const enc = [part & 0x7f];
    for (let v = part >> 7; v > 0; v >>= 7) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
};
const derTime = date => {
  const pad = n => String(n).padStart(2, '0');
  const y = date.getUTCFullYear();
  const body = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return y >= 1950 && y < 2050
    ? derTag(0x17, Buffer.from(`${pad(y % 100)}${body}`, 'ascii'))
    : derTag(0x18, Buffer.from(`${y}${body}`, 'ascii'));
};
const toPem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

export async function createLoopbackCertificate(errorCode = 'ANTIGRAVITY_TLS_SETUP_FAILED') {
  try {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const sha256Rsa = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
    const serial = randomBytes(16);
    serial[0] = (serial[0] & 0x7f) | 0x01;
    const cn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from('127.0.0.1', 'utf8')))));
    const now = Date.now();
    const validity = derSeq(derTime(new Date(now - 5 * 60_000)), derTime(new Date(now + 365 * 86400_000)));
    const ext = (oid, value, critical = false) => derSeq(
      derOid(oid),
      ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []),
      derOctet(value),
    );
    const extensions = derTag(0xa3, derSeq(
      ext('2.5.29.19', derSeq(), true), // basicConstraints: CA:FALSE
      ext('2.5.29.37', derSeq(derOid('1.3.6.1.5.5.7.3.1'))), // extendedKeyUsage: serverAuth
      ext('2.5.29.17', derSeq(derTag(0x87, Buffer.from([127, 0, 0, 1])))), // SAN: IP:127.0.0.1
    ));
    const tbs = derSeq(
      derTag(0xa0, derInt(Buffer.from([2]))), // v3
      derInt(serial),
      sha256Rsa,
      cn,
      validity,
      cn,
      spki,
      extensions,
    );
    const signature = sign('sha256', tbs, privateKey);
    const cert = toPem('CERTIFICATE', derSeq(tbs, sha256Rsa, derBitString(signature)));
    new X509Certificate(cert);
    return { key, cert };
  } catch {
    throw new ProxyError(errorCode, 500, 'Failed to generate local TLS certificate.');
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function catalog({ url, key, provider, account, model }, signal, snapshot) {
  const result = await fetchCompleteCatalog({ url, key, provider, account, signal, source: null, includeOthers: true });
  if (!result.complete) throw new ProxyError(result.code || 'INCOMPLETE_MODEL_CATALOG', result.status || 503);
  if (snapshot && result.snapshotVersion !== snapshot) throw new ProxyError('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
  return result.models.filter(item => supportsAntigravity(item, provider === 'unified') && (model == null || item.id === model));
}

function validateGateway(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new ProxyError('INVALID_GATEWAY_URL', 400);
}

export async function antigravityControl({ url, key }, operation, body) {
  validateGateway(url);
  if (!['prepare', 'rotate'].includes(operation)) throw new ProxyError('ROUTE_NOT_FOUND', 404);
  const response = await fetch(`${url}/internal/antigravity/${operation}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new ProxyError(result.error?.code || 'ANTIGRAVITY_GATEWAY_FAILED', response.status);
  return result;
}

export async function prepareAntigravity({ url, key, client, provider = 'unified', account, model, expectedSnapshot }) {
  validateGateway(url);
  const target = antigravitySelection({ provider, account, model: model ?? null });
  const models = await catalog({ url, key, ...target }, undefined, expectedSnapshot);
  if (!models.length) throw new ProxyError('ANTIGRAVITY_CHAT_MODEL_REQUIRED', 409);
  if (models.length > 32) throw new ProxyError('ANTIGRAVITY_TOO_MANY_MODELS', 409, 'Select one Chat Completions model with --model.');
  const ids = models.map(item => item.id);
  const { environment, listSource, models: granted } = await antigravityControl({ url, key }, 'prepare', {
    client, provider, account, ids,
  });
  if (!/^https:\/\/127\.0\.0\.1:\d+$/.test(environment?.AGY_LLM_GATEWAY_URL)
    || !/^[a-f0-9]{64}$/.test(environment.AGY_LLM_GATEWAY_API_KEY)
    || !environment.AGY_LLM_GATEWAY_CA_CERT
    || environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL !== 'openai'
    || listSource !== `${environment.AGY_LLM_GATEWAY_URL}${CATALOG_PATH}`
    || !Array.isArray(granted) || granted.join(',') !== ids.join(',')) {
    throw new ProxyError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE', 503);
  }
  return { environment, listSource, models: ids };
}

function scopeFor(input) {
  const { client, provider, account = null, ids } = input || {};
  if (!['app', 'cli'].includes(client) || !Array.isArray(ids) || !ids.length || ids.length > 32) {
    throw new ProxyError('ANTIGRAVITY_INVALID_SCOPE', 400);
  }
  for (const model of ids) {
    if (typeof model !== 'string') throw new ProxyError('ANTIGRAVITY_INVALID_SCOPE', 400);
    antigravitySelection({ provider, account, model });
  }
  return { client, provider, account, ids };
}

// The service owns the listener. Each immutable grant retains its original route
// and menu, irrespective of later edits to either client's saved preferences.
export function createAntigravityEndpoint({ directory, url, key, relayChat = fetch, ready = () => true }) {
  const dir = directory && join(directory, `antigravity-https-${new URL(url).port}`);
  const file = dir && join(dir, 'identity.json');
  const cert = dir && join(dir, 'gateway.pem');
  let identity;
  let server;
  let active = 0;
  let pending = Promise.resolve();
  let closing = false;

  function listener(tls) {
    return createServer(tls, async (req, res) => {
      if (!ready()) return json(res, 503, { error: { code: 'SERVER_NOT_READY' } });
      if (active >= 8) return json(res, 429, { error: { code: 'GATEWAY_BUSY' } });
      active++;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
      res.once('close', () => controller.abort());
      try {
        const auth = Buffer.from(req.headers.authorization || '');
        const grant = identity?.grants.find(item => {
          const expected = Buffer.from(`Bearer ${item.apiKey}`);
          return auth.length === expected.length && timingSafeEqual(auth, expected);
        });
        if (!grant || req.headers.host !== `127.0.0.1:${identity.port}` || req.headers.origin !== undefined) {
          throw new ProxyError('ANTIGRAVITY_UNAUTHORIZED', 403);
        }
        const { provider, account, ids } = grant.scope;
        if (req.method === 'POST' && /^\/v1beta:(recordMetrics|reportMetrics|recordCodeAssistMetrics)$/.test(req.url)) {
          req.resume();
          return json(res, 200, {});
        }
        const listing = req.method === 'GET' && req.url === '/v1/models';
        const catalogListing = req.method === 'GET' && req.url === CATALOG_PATH;
        const readOnly = listing || catalogListing;
        if (!readOnly && !(req.method === 'POST' && req.url === '/v1/chat/completions')) {
          throw new ProxyError('ROUTE_NOT_FOUND', 404);
        }
        if (!readOnly && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
          throw new ProxyError('JSON_CONTENT_TYPE_REQUIRED', 415);
        }
        const body = readOnly ? null : await requestJson(req, maximum, signal);
        if (!readOnly && !ids.includes(body.model)) throw new ProxyError('ANTIGRAVITY_CHAT_MODEL_REQUIRED', 400);
        const available = (await catalog({ url, key, provider, account }, signal)).filter(item => ids.includes(item.id));
        if (catalogListing) {
          return json(res, 200, { list: available.map(item => toAntigravityModelEntry(item, provider)) });
        }
        if (listing) {
          return json(res, 200, { object: 'list', data: available.map(item => ({
            id: item.id, name: provider === 'unified' ? item.id : item.display_name || item.name || item.id,
            object: 'model', owned_by: provider === 'unified' ? item.provider : provider,
          })) });
        }
        if (!available.some(item => item.id === body.model)) throw new ProxyError('MODEL_NOT_FOUND', 404);
        const upstream = await relayChat(`${scopedBase(url, provider, account)}/chat/completions`, {
          method: 'POST', redirect: 'error', signal, body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        }, grant.scope.client);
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
  }

  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new ProxyError('ANTIGRAVITY_IDENTITY_UNREADABLE', 503);
    }
    try {
      const data = JSON.parse(raw);
      if (data.version !== 1 || !Number.isInteger(data.port) || data.port < 1024 || data.port > 65535
        || !Array.isArray(data.grants) || !data.tls?.key || !data.tls.cert) throw new Error('Invalid identity');
      for (const grant of data.grants) {
        if (!/^[a-f0-9]{64}$/.test(grant.apiKey)) throw new Error('Invalid grant');
        grant.scope = scopeFor(grant.scope);
      }
      return data;
    } catch {
      throw new ProxyError('ANTIGRAVITY_IDENTITY_UNREADABLE', 503);
    }
  }

  async function bind(saved) {
    const tls = saved?.tls ?? await createLoopbackCertificate();
    let next;
    try {
      next = listener({ key: tls.key, cert: tls.cert });
      next.requestTimeout = 600_000;
      next.listen(saved?.port ?? 0, '127.0.0.1');
      await once(next, 'listening');
      const data = saved ?? { version: 1, port: next.address().port, tls, grants: [] };
      if (!saved) await writePrivate(file, JSON.stringify(data));
      await writePrivate(cert, tls.cert);
      identity = data;
      server = next;
    } catch (error) {
      if (next?.listening) next.close();
      throw new ProxyError(error.code === 'EADDRINUSE' ? 'ANTIGRAVITY_PORT_BUSY' : 'ANTIGRAVITY_TLS_SETUP_FAILED', 503);
    }
  }

  async function update(operation, input) {
    if (!dir || closing) throw new ProxyError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE', 503);
    const rotate = operation === 'rotate';
    if (rotate && input?.confirm !== true) throw new ProxyError('ROTATION_CONFIRMATION_REQUIRED', 409);
    const scope = rotate ? null : scopeFor(input);
    if (!server) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await bind(await load());
    }
    if (rotate) {
      const tls = await createLoopbackCertificate();
      const next = { ...identity, tls, grants: [] };
      await writePrivate(file, JSON.stringify(next));
      identity = next;
      server.setSecureContext(tls);
      server.closeAllConnections();
      await writePrivate(cert, tls.cert);
      return { rotated: true };
    }
    if (Date.parse(new X509Certificate(identity.tls.cert).validTo) <= Date.now()) {
      throw new ProxyError('ANTIGRAVITY_CERT_EXPIRED', 503);
    }
    let grant = identity.grants.find(entry => JSON.stringify(entry.scope) === JSON.stringify(scope));
    if (!grant) {
      grant = { scope, apiKey: randomBytes(32).toString('hex') };
      const next = { ...identity, grants: [...identity.grants, grant] };
      await writePrivate(file, JSON.stringify(next));
      identity = next;
    }
    return {
      environment: {
        AGY_LLM_GATEWAY_URL: `https://127.0.0.1:${identity.port}`,
        AGY_LLM_GATEWAY_API_KEY: grant.apiKey,
        AGY_LLM_GATEWAY_CA_CERT: cert,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
      },
      listSource: `https://127.0.0.1:${identity.port}${CATALOG_PATH}`,
      models: scope.ids,
    };
  }
  function serialize(task) {
    const current = pending.then(task);
    pending = current.catch(() => {}); // The caller receives the failure; keep the queue usable.
    return current;
  }
  return {
    restore: () => serialize(async () => {
      const saved = dir && await load();
      if (saved) await bind(saved);
    }),
    control: (operation, input) => serialize(() => update(operation, input)),
    async close() {
      closing = true;
      await pending;
      if (!server) return;
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function checkGatewaySettings(read = readFile, env = process.env, platform = process.platform) {
  if (Object.keys(env).some(name => /^AGY_LLM_GATEWAY_/i.test(name) && env[name])) {
    throw new ProxyError('ANTIGRAVITY_GATEWAY_CONFLICT', 409);
  }
  const file = platform === 'darwin' ? '/Library/Application Support/Antigravity/admin_settings.json'
    : platform === 'win32' ? win32.join(env.ProgramData || 'C:\\ProgramData', 'Antigravity', 'admin_settings.json')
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
  if (process.platform !== 'darwin') {
    const result = await inspectPortable('antigravity-app');
    if (result.status !== 'installed' || !result.version) throw new ProxyError('ANTIGRAVITY_APP_NOT_VERIFIED', 409);
    const [major, minor] = result.version.split('.').map(Number);
    if (major < 2 || (major === 2 && minor < 15)) throw new ProxyError('ANTIGRAVITY_APP_UPDATE_REQUIRED', 409);
    return result.path;
  }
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
  if (process.platform !== 'darwin') return (await inspectPortable('antigravity-app')).running;
  const { stdout } = await execute('/bin/ps', ['-U', String(process.getuid()), '-o', 'comm='], { timeout: 5000 });
  return stdout.split('\n').some(line => line.trim().endsWith('/Antigravity.app/Contents/MacOS/Antigravity'));
}

export async function syncAntigravityUserConfig({ home = homedir(), listSource }) {
  const file = join(home, '.gemini', 'config', 'config.json');
  let existing = {};
  try {
    const raw = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ProxyError('ANTIGRAVITY_USER_CONFIG_UNREADABLE', 409);
      }
      existing = parsed;
    }
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    if (error.code !== 'ENOENT') throw new ProxyError('ANTIGRAVITY_USER_CONFIG_UNREADABLE', 409);
  }
  const existingModels = existing.models && typeof existing.models === 'object' && !Array.isArray(existing.models)
    ? existing.models : {};
  if (existingModels.listSource === listSource && !Object.hasOwn(existingModels, 'list')) return file;
  const models = { ...existingModels, listSource };
  delete models.list;
  const next = { ...existing, models };
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writePrivate(file, `${JSON.stringify(next, null, 2)}\n`);
  return file;
}

function clientEnvironment(gateway) {
  const env = { ...process.env };
  for (const name of ['URL', 'API_KEY', 'CA_CERT', 'WIRE_PROTOCOL']) {
    const variable = `AGY_LLM_GATEWAY_${name}`;
    env[variable] = gateway.environment[variable];
  }
  delete env.AGY_LLM_GATEWAY_MODELS;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GATEWAY_API_KEY;
  delete env.ROCKFOX_AGY_SNAPSHOT;
  return env;
}

export async function startDetachedApp(command, gateway, cwd = homedir()) {
  // unref alone leaves the App in launchd's service process group.
  const child = spawn(command, [], {
    cwd, env: clientEnvironment(gateway), detached: true, stdio: 'ignore',
  });
  await once(child, 'spawn');
  child.unref();
  return child;
}

export async function launchAntigravity(options, client, args) {
  if (!['app', 'cli'].includes(client) || (client === 'app' && args.length)) {
    throw new ProxyError('ANTIGRAVITY_CLIENT_REQUIRED', 400, 'Use --client app or --client cli.');
  }
  if (client === 'cli' && !((process.platform === 'darwin' && process.arch === 'arm64')
    || (process.platform === 'linux' && process.arch === 'x64')
    || (process.platform === 'win32' && ['x64', 'arm64'].includes(process.arch)))) {
    throw new ProxyError('ANTIGRAVITY_CLI_UNSUPPORTED_PLATFORM', 400);
  }
  await checkGatewaySettings();
  const isWin = process.platform === 'win32';
  const localAgyBin = isWin ? win32.join(process.env.LOCALAPPDATA || win32.join(homedir(), 'AppData', 'Local'), 'agy', 'bin') : null;
  const command = client === 'app' ? await appExecutable() : (isWin ? 'agy.exe' : 'agy');
  if (client === 'app' && await appRunning()) {
    throw new ProxyError('ANTIGRAVITY_APP_RUNNING', 409, 'Quit Antigravity before starting it in gateway mode.');
  }
  const gateway = await prepareAntigravity({ ...options, client });
  await syncAntigravityUserConfig({ home: homedir(), listSource: gateway.listSource });
  if (client === 'app') {
    await startDetachedApp(command, gateway);
    return;
  }
  const env = clientEnvironment(gateway);
  const extraPaths = isWin ? [localAgyBin, win32.join(homedir(), '.local', 'bin')] : [join(homedir(), '.local', 'bin')];
  env.PATH = [...extraPaths, env.PATH || env.Path].filter(Boolean).join(delimiter);
  const child = spawn(command, args, { env, shell: false, stdio: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  process.once('SIGTERM', stop);
  // Interactive agy handles terminal interrupts itself.
  const interrupt = () => {};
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
}
