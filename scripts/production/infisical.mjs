import { devNull } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { owner, updatePublicKey } from './identity.mjs';

const cdn = {
  project: 'INFISICAL_CDN_PROJECT_ID', identity: 'INFISICAL_CDN_IDENTITY_ID', secretPath: '/',
  keys: ['CLOUDFLARE_R2_ACCESS_KEY_ID', 'CLOUDFLARE_R2_SECRET_ACCESS_KEY', 'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_R2_DEFAULT_ENDPOINT', 'CLOUDFLARE_R2_REGION'],
};
const macos = {
  project: 'INFISICAL_MACOS_PROJECT_ID', identity: 'INFISICAL_MACOS_IDENTITY_ID', secretPath: '/macos-signing',
  keys: ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_SPECIFIC_PASSWORD'],
};
const tauri = {
  project: 'INFISICAL_TAURI_PROJECT_ID', identity: 'INFISICAL_TAURI_IDENTITY_ID', secretPath: '/tauri-signing',
  keys: ['TAURI_SIGNING_PUBLIC_KEY', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'],
};
const windows = {
  project: 'INFISICAL_WINDOWS_PROJECT_ID', identity: 'INFISICAL_WINDOWS_IDENTITY_ID', secretPath: '/',
  keys: ['CERTUM_EMAIL', 'CERTUM_CERT_SHA256'],
};
const approvals = 'INFISICAL_WINDOWS_APPROVAL_PROJECT_ID';
const projects = [cdn.project, macos.project, tauri.project, windows.project, approvals];
const identities = [cdn.identity, macos.identity, tauri.identity, windows.identity];
export const releaseIds = [...projects, ...identities];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function apiBase(env, requiredIds) {
  const { INFISICAL_REGION: region = 'us' } = env;
  const invalid = requiredIds.filter(name => !uuid.test(env[name]));
  if (invalid.length) throw new Error(`Missing or invalid: ${invalid.join(', ')}`);
  if (!['us', 'eu'].includes(region)) throw new Error('INFISICAL_REGION must be us or eu');
  for (const [kind, names] of Object.entries({ projects, identities })) {
    const ids = names.map(name => env[name]?.toLowerCase()).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw new Error(`Release roles require different Infisical ${kind}`);
  }
  return `https://${region}.infisical.com/api`;
}

export function checkReleaseIdentities(env = process.env) {
  apiBase(env, releaseIds);
}

function client(core, env, request, source) {
  const base = apiBase(env, [source.project, source.identity]);
  async function json(path, options, label, limit = 65536) {
    let response;
    try {
      response = await request(`${base}${path}`, { ...options, signal: AbortSignal.timeout(30_000), redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > limit) throw new Error();
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // Neither response bodies nor transport errors are safe to put in a public Actions log.
      const reason = response && !response.ok ? `HTTP ${response.status}` : 'network or response error';
      throw new Error(`Infisical ${label} failed (${reason})`);
    }
  }

  async function login() {
    const jwt = await core.getIDToken(`https://github.com/${owner}`);
    const { accessToken } = await json('/v1/auth/oidc-auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityId: env[source.identity], jwt }),
    }, 'OIDC login');
    if (typeof accessToken !== 'string' || !/^\S+$/.test(accessToken)) throw new Error('Invalid Infisical login response');
    core.setSecret(accessToken);
    return { Authorization: `Bearer ${accessToken}` };
  }
  return { login, json };
}

async function readSecrets(core, env, request, source) {
  const { login, json } = client(core, env, request, source);
  const headers = await login();
  const { secretPath, keys } = source;
  const projectId = env[source.project];
  const query = new URLSearchParams({ projectId, environment: 'prod', secretPath, type: 'shared',
    includeImports: 'false', expandSecretReferences: 'false' });
  return Promise.all(keys.map(async name => {
    const limit = name === 'CSC_LINK' ? 256 * 1024 : 4096;
    const { secret } = await json(`/v4/secrets/${name}?${query}`, { headers }, `read ${name}`, limit + 65536);
    if (secret?.secretKey !== name || secret.workspace !== projectId || secret.environment !== 'prod'
      || secret.secretPath !== secretPath || secret.type !== 'shared' || secret.secretValueHidden !== false
      || typeof secret.secretValue !== 'string' || !secret.secretValue || secret.secretValue.length > limit
      || secret.secretValue.includes('\0')) {
      throw new Error(`Missing or invalid Infisical secret: ${name}`);
    }
    if (name !== 'CLOUDFLARE_R2_REGION') core.setSecret(secret.secretValue);
    return secret.secretValue;
  }));
}

export async function loadTauriCredentials(core, env = process.env, request = fetch) {
  const [publicKey, privateKey, password] = await readSecrets(core, env, request, tauri);
  if (publicKey !== env.TAURI_SIGNING_PUBLIC_KEY || publicKey !== updatePublicKey) {
    throw new Error('Camp updater public key mismatch');
  }
  return { TAURI_SIGNING_PRIVATE_KEY: privateKey, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password };
}

export async function windowsSigningAccount(core, env = process.env, request = fetch) {
  apiBase(env, [windows.project, windows.identity, approvals]);
  const [email, fingerprint] = await readSecrets(core, env, request, windows);
  if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(email)) throw new Error('Invalid CERTUM_EMAIL in Infisical');
  if (!/^[\da-f]{64}$/i.test(fingerprint) || fingerprint.toLowerCase() !== env.CAMP_WINDOWS_CERT_SHA256?.toLowerCase()) {
    throw new Error('Certum certificate fingerprint mismatch');
  }
  return email;
}

// The only writable project is dedicated to temporary Camp approvals, never the shared account.
export function windowsApproval(core, name, env = process.env, request = fetch) {
  apiBase(env, [windows.project, windows.identity, approvals]);
  if (!/^CAMP_SIGN_\d+_\d+_\d+_\d+_\d+_[A-F0-9]{16}$/.test(name)) throw new Error('Invalid request key');
  const { login, json } = client(core, env, request, windows);
  const scope = { projectId: env[approvals], environment: 'prod', secretPath: '/', type: 'shared' };
  const path = `/v4/secrets/${name}`;
  const query = new URLSearchParams({ ...scope, includeImports: 'false', expandSecretReferences: 'false' });
  let headers;
  let refreshAt = 0;
  let consumed = false;
  async function call(method, fields, metadataOnly = false) {
    if (Date.now() >= refreshAt) {
      headers = await login();
      refreshAt = Date.now() + 180_000;
    }
    const read = method === 'GET';
    const suffix = metadataOnly ? '&viewSecretValue=false' : '';
    const { secret } = await json(read ? `${path}?${query}${suffix}` : path, {
      method, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: read ? undefined : JSON.stringify({ ...scope, ...fields }),
    }, `Windows authorization ${method}`);
    if (secret?.secretKey !== name || secret.workspace !== scope.projectId || secret.environment !== scope.environment
      || (read && secret.secretPath !== '/') || secret.type !== scope.type || !secret.id) {
      throw new Error('Unexpected Infisical authorization record');
    }
    return secret;
  }
  return {
    async create(comment) {
      const entry = await call('POST', { secretValue: 'PENDING', secretComment: comment });
      if (entry.version !== 1) throw new Error('Expected a new Windows signing request');
      return entry.id;
    },
    async consume(id, wait = delay) {
      if (!id) throw new Error('Missing signing request identity');
      if (consumed) throw new Error('Signing request already consumed');
      consumed = true;
      const deadline = Date.now() + 40 * 60_000;
      for (;;) {
        const entry = await call('GET');
        if (entry.id !== id || entry.secretValueHidden !== false) throw new Error('Signing request was replaced or hidden');
        if (Date.now() >= deadline) throw new Error('Windows authorization timed out');
        if (entry.version === 1 && entry.secretValue === 'PENDING') {
          await wait(4000);
          continue;
        }
        if (entry.secretValue === 'DENY') throw new Error('Windows signing declined');
        const age = Date.now() - Date.parse(entry.updatedAt);
        if (entry.version !== 2 || !Number.isFinite(age) || age < -5000 || age > 30_000
          || typeof entry.secretValue !== 'string' || !/^[0-9]{6}$/.test(entry.secretValue)) {
          throw new Error('Expected a single fresh Windows authorization');
        }
        core.setSecret(entry.secretValue);
        return entry.secretValue;
      }
    },
    async remove(id, accepted) {
      const entry = await call('GET', undefined, true);
      if (!id || entry.id !== id) throw new Error('Refusing to delete a replaced signing request');
      const removed = await call('DELETE');
      if (removed.id !== id || (accepted && (entry.version !== 2 || removed.version !== 2))) {
        throw new Error('Signing request changed during cleanup');
      }
    },
  };
}

export async function loadMacOSCredentials(core, env = process.env, request = fetch) {
  const [p12, password, appleId, team, appPassword] = await readSecrets(core, env, request, macos);
  const certificate = p12.replace(/\s/g, '');
  if (!certificate || Buffer.from(certificate, 'base64').toString('base64') !== certificate
    || !/^[A-Z0-9]{10}$/.test(team) || !appleId.trim() || !appPassword.trim()) {
    throw new Error('Invalid Apple signing configuration in Infisical prod /macos-signing');
  }
  if (certificate !== p12) core.setSecret(certificate);
  return { CSC_LINK: certificate, CSC_KEY_PASSWORD: password, APPLE_ID: appleId,
    APPLE_TEAM_ID: team, APPLE_PASSWORD: appPassword };
}

export async function loadR2Credentials(core, env = process.env, request = fetch) {
  const [accessKey, secretKey, account, endpoint, region] = await readSecrets(core, env, request, cdn);
  if (!/^[a-f0-9]{32}$/i.test(account) || endpoint.replace(/\/$/, '') !== `https://${account}.r2.cloudflarestorage.com`
    || region !== 'auto' || ![accessKey, secretKey].every(value => /^[a-z0-9/+_=.-]+$/i.test(value))) {
    throw new Error('Invalid R2 credentials, account, endpoint or region in Infisical prod');
  }
  return {
    endpoint: endpoint.replace(/\/$/, ''),
    env: { PATH: env.PATH, AWS_ACCESS_KEY_ID: accessKey, AWS_SECRET_ACCESS_KEY: secretKey, AWS_DEFAULT_REGION: region,
      AWS_CONFIG_FILE: devNull, AWS_SHARED_CREDENTIALS_FILE: devNull, AWS_EC2_METADATA_DISABLED: 'true',
      AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required', AWS_MAX_ATTEMPTS: '1' },
  };
}
