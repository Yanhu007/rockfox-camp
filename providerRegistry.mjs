import { ProxyError } from './state.mjs';

const GITHUB_COM = 'github.com';

function origin(value, fallback) {
  try {
    const parsed = new URL(value || fallback);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || parsed.search || parsed.hash) return fallback;
    return parsed.href.replace(/\/$/, '');
  } catch {
    return fallback;
  }
}

function envOrigin(providerId, fallback) {
  const key = `ROCKFOX_${providerId.replaceAll('-', '_').toUpperCase()}_COPILOT_API_ORIGIN`;
  return origin(process.env[key], fallback);
}

export const PROVIDER_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: 'microsoft-ghe',
    name: 'Microsoft GHE Copilot',
    shortName: 'Microsoft GHE',
    kind: 'github',
    host: 'microsoft.ghe.com',
    restApiOrigin: 'https://api.microsoft.ghe.com',
    copilotApiOrigin: envOrigin(
      'microsoft-ghe',
      'https://copilot-api.microsoft.ghe.com',
    ),
    loginUrl: 'https://microsoft.ghe.com/enterprises/microsoft/sso',
    fixedHostClassification: true,
  }),
  Object.freeze({
    id: 'msft-ghe',
    name: 'MSFT GHE Copilot',
    shortName: 'MSFT GHE',
    kind: 'github',
    host: 'msft.ghe.com',
    restApiOrigin: 'https://api.msft.ghe.com',
    copilotApiOrigin: envOrigin(
      'msft-ghe',
      'https://copilot-api.msft.ghe.com',
    ),
    loginUrl: 'https://msft.ghe.com/enterprises/msft/sso',
    fixedHostClassification: true,
  }),
  Object.freeze({
    id: 'github-emu',
    name: 'GitHub.com Microsoft Enterprise Managed User',
    shortName: 'GitHub Microsoft EMU',
    kind: 'github',
    host: GITHUB_COM,
    restApiOrigin: 'https://api.github.com',
    copilotApiOrigin: envOrigin('github-emu', 'https://api.githubcopilot.com'),
    loginUrl: 'https://github.com/enterprises/microsoft/sso?return_to=https://github.com/login/device',
    githubComType: 'emu',
  }),
  Object.freeze({
    id: 'github-personal',
    name: 'GitHub.com Personal',
    shortName: 'GitHub Personal',
    kind: 'github',
    host: GITHUB_COM,
    restApiOrigin: 'https://api.github.com',
    copilotApiOrigin: envOrigin('github-personal', 'https://api.githubcopilot.com'),
    loginUrl: 'https://github.com/login/device',
    githubComType: 'personal',
  }),
  Object.freeze({
    id: 'm365',
    name: 'Microsoft 365 Copilot',
    shortName: 'Microsoft 365',
    kind: 'm365',
    host: null,
    restApiOrigin: null,
    copilotApiOrigin: 'https://loki.delve.office.com/api/v1/llmapi',
    loginUrl: null,
  }),
  Object.freeze({
    id: 'zhipu',
    name: '智谱 GLM',
    shortName: '智谱 GLM',
    kind: 'api-key',
    host: 'open.bigmodel.cn',
    loginUrl: 'https://docs.bigmodel.cn/cn/coding-plan/notice/api-key-management',
  }),
  Object.freeze({
    id: 'agnes',
    name: 'Agnes AI',
    shortName: 'Agnes',
    kind: 'api-key',
    host: 'apihub.agnes-ai.com',
    restApiOrigin: null,
    copilotApiOrigin: 'https://apihub.agnes-ai.com/v1',
    loginUrl: 'https://platform.agnes-ai.com/',
  }),
]);

export const PROVIDER_IDS = Object.freeze(PROVIDER_DEFINITIONS.map(provider => provider.id));
export const GITHUB_PROVIDER_IDS = Object.freeze(
  PROVIDER_DEFINITIONS.filter(provider => provider.kind === 'github').map(provider => provider.id),
);

export function providerDefinition(providerId) {
  const provider = PROVIDER_DEFINITIONS.find(item => item.id === providerId);
  if (!provider) throw new ProxyError('INVALID_PROVIDER', 400);
  return provider;
}

export function isProviderId(providerId) {
  return PROVIDER_IDS.includes(providerId);
}

export function isGithubProvider(providerId) {
  return providerDefinition(providerId).kind === 'github';
}

export function validateProviderId(providerId) {
  if (typeof providerId !== 'string' || !isProviderId(providerId)) {
    throw new ProxyError('INVALID_PROVIDER', 400);
  }
  return providerId;
}

export function validateProviderAccount(providerId, value) {
  const provider = providerDefinition(providerId);
  if (typeof value !== 'string'
    || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(value)) {
    throw new ProxyError(provider.kind === 'github' ? 'INVALID_GITHUB_ACCOUNT'
      : provider.kind === 'm365' ? 'INVALID_M365_ACCOUNT' : 'INVALID_PROVIDER_ACCOUNT', 400);
  }
  return value;
}

export function githubProvidersForHost(host) {
  return PROVIDER_DEFINITIONS.filter(provider =>
    provider.kind === 'github' && provider.host === host);
}

export function fixedProviderForHost(host) {
  const candidates = githubProvidersForHost(host);
  return candidates.length === 1 ? candidates[0].id : null;
}

export function publicProviderDefinition(providerId) {
  const provider = providerDefinition(providerId);
  return {
    id: provider.id,
    name: provider.name,
    shortName: provider.shortName,
    kind: provider.kind,
    host: provider.host,
    copilotApiOrigin: provider.copilotApiOrigin,
    loginUrl: provider.loginUrl,
  };
}
