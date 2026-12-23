import { devNull } from 'node:os';
import { owner } from './identity.mjs';

const r2Keys = ['CLOUDFLARE_R2_ACCESS_KEY_ID', 'CLOUDFLARE_R2_SECRET_ACCESS_KEY', 'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_R2_DEFAULT_ENDPOINT', 'CLOUDFLARE_R2_REGION'];
const appleKeys = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_SPECIFIC_PASSWORD'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function settings(env, identities) {
  const { INFISICAL_PROJECT_ID: projectId, INFISICAL_REGION: region = 'us' } = env;
  const invalid = ['INFISICAL_PROJECT_ID', ...identities].filter(name => !uuid.test(env[name]));
  if (invalid.length) throw new Error(`Missing or invalid: ${invalid.join(', ')}`);
  if (!['us', 'eu'].includes(region)) throw new Error('INFISICAL_REGION must be us or eu');
  if (env.INFISICAL_IDENTITY_ID?.toLowerCase() === env.INFISICAL_MACOS_IDENTITY_ID?.toLowerCase()) {
    throw new Error('Apple signing and CDN publishing require different Infisical identities');
  }
  return { projectId, base: `https://${region}.infisical.com/api` };
}

export function checkReleaseIdentities(env = process.env) {
  settings(env, ['INFISICAL_IDENTITY_ID', 'INFISICAL_MACOS_IDENTITY_ID']);
}

// Fetch by name, not by folder: other products and Cloudflare management credentials share this project.
async function readSecrets(core, env, request, identity, secretPath, keys) {
  const { projectId, base } = settings(env, [identity]);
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

export async function loadMacOSCredentials(core, env = process.env, request = fetch) {
  const [p12, password, appleId, team, appPassword] = await readSecrets(
    core, env, request, 'INFISICAL_MACOS_IDENTITY_ID', '/macos-signing', appleKeys);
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
  const [accessKey, secretKey, account, endpoint, region] = await readSecrets(
    core, env, request, 'INFISICAL_IDENTITY_ID', '/', r2Keys);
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
