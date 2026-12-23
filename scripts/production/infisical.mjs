import { devNull } from 'node:os';
import { owner } from './identity.mjs';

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
const projects = [cdn.project, macos.project, tauri.project, 'INFISICAL_WINDOWS_PROJECT_ID'];
const identities = [cdn.identity, macos.identity, tauri.identity];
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

async function readSecrets(core, env, request, source) {
  const base = apiBase(env, [source.project, source.identity]);
  const { identity, secretPath, keys } = source;
  const projectId = env[source.project];
  const signal = AbortSignal.timeout(30_000);
  async function json(path, options, label, limit = 65536) {
    let response;
    try {
      response = await request(`${base}${path}`, { ...options, signal, redirect: 'error' });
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

  const jwt = await core.getIDToken(`https://github.com/${owner}`);
  const { accessToken } = await json('/v1/auth/oidc-auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identityId: env[identity], jwt }),
  }, 'OIDC login');
  if (typeof accessToken !== 'string' || !/^\S+$/.test(accessToken)) throw new Error('Invalid Infisical login response');
  core.setSecret(accessToken);
  const query = new URLSearchParams({ projectId, environment: 'prod', secretPath, type: 'shared',
    includeImports: 'false', expandSecretReferences: 'false' });
  return Promise.all(keys.map(async name => {
    const limit = name === 'CSC_LINK' ? 256 * 1024 : 4096;
    const { secret } = await json(`/v4/secrets/${name}?${query}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    }, `read ${name}`, limit + 65536);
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
  if (publicKey !== env.TAURI_SIGNING_PUBLIC_KEY) throw new Error('Camp updater public key mismatch');
  return { TAURI_SIGNING_PRIVATE_KEY: privateKey, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password };
}

// The signing workstation uses a human login, never a CI identity or a folder export.
export function workstationEmail({ settings, cert, publicKey }, login, run) {
  checkReleaseIdentities(settings);
  const domain = settings.INFISICAL_REGION === 'eu' ? 'https://eu.infisical.com/api' : 'https://app.infisical.com/api';
  login(domain);
  function read(project, path, ...keys) {
    let rows;
    try {
      rows = JSON.parse(run(['secrets-manager', 'secrets', 'get', ...keys, '--projectId', project, '--env', 'prod',
        '--path', path, '--domain', domain, '--output', 'json', '--include-imports=false', '--expand=false',
        '--secret-overriding=false', '--silent']));
    } catch {
      throw new Error(`Infisical: cannot read ${keys.join(', ')}. Check your Rockfox login and project access.`);
    }
    if (!Array.isArray(rows) || rows.length !== keys.length) throw new Error('Unexpected Infisical result count');
    return keys.map(key => {
      const value = rows.find(row => row?.secretKey === key)?.secretValue;
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(`Invalid ${key}`);
      return value;
    });
  }
  const [email, fingerprint] = read(settings.INFISICAL_WINDOWS_PROJECT_ID, '/', 'CERTUM_EMAIL', 'CERTUM_CERT_SHA256');
  if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(email)) throw new Error('Invalid CERTUM_EMAIL in Infisical');
  if (!/^[\da-f]{64}$/i.test(fingerprint) || fingerprint.toLowerCase() !== cert.toLowerCase()) {
    throw new Error('Certum certificate fingerprint mismatch');
  }
  const [key] = read(settings[tauri.project], tauri.secretPath, 'TAURI_SIGNING_PUBLIC_KEY');
  if (key !== publicKey) throw new Error('Camp updater public key mismatch');
  return email;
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
