import { devNull } from 'node:os';
import { owner } from './identity.mjs';

const keys = ['CLOUDFLARE_R2_ACCESS_KEY_ID', 'CLOUDFLARE_R2_SECRET_ACCESS_KEY', 'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_R2_DEFAULT_ENDPOINT', 'CLOUDFLARE_R2_REGION'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function infisicalSettings(env = process.env) {
  const { INFISICAL_PROJECT_ID: projectId, INFISICAL_IDENTITY_ID: identityId, INFISICAL_REGION: region = 'us' } = env;
  if (!uuid.test(projectId) || !uuid.test(identityId) || !['us', 'eu'].includes(region)) {
    throw new Error('Expected Infisical project and machine identity IDs and a supported Cloud region');
  }
  return { projectId, identityId, base: `https://${region}.infisical.com/api` };
}

// Fetch by name, not by folder: other products and Cloudflare management credentials share this project.
export async function loadR2Credentials(core, env = process.env, request = fetch) {
  const { projectId, identityId, base } = infisicalSettings(env);
  const signal = AbortSignal.timeout(30_000);
  async function json(path, options, label) {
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
        if (bytes > 65536) throw new Error();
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
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identityId, jwt }),
  }, 'OIDC login');
  if (typeof accessToken !== 'string' || !/^\S+$/.test(accessToken)) throw new Error('Invalid Infisical login response');
  core.setSecret(accessToken);
  const query = new URLSearchParams({ projectId, environment: 'prod', secretPath: '/', type: 'shared',
    includeImports: 'false', expandSecretReferences: 'false' });
  const values = await Promise.all(keys.map(async name => {
    const { secret } = await json(`/v4/secrets/${name}?${query}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    }, `read ${name}`);
    if (secret?.secretKey !== name || secret.workspace !== projectId || secret.environment !== 'prod'
      || secret.secretPath !== '/' || secret.type !== 'shared' || secret.secretValueHidden !== false
      || typeof secret.secretValue !== 'string' || !secret.secretValue || secret.secretValue.length > 4096) {
      throw new Error(`Missing or invalid Infisical secret: ${name}`);
    }
    if (name !== 'CLOUDFLARE_R2_REGION') core.setSecret(secret.secretValue);
    return secret.secretValue;
  }));
  const [accessKey, secretKey, account, endpoint, region] = values;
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
