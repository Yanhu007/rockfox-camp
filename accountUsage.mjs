import { githubToken } from './auth.mjs';
import { limitedJson } from './providers.mjs';
import { isProviderId, providerDefinition } from './providerRegistry.mjs';
import { ProxyError } from './state.mjs';

const GITHUB_API_VERSION = '2026-03-10';
const MAX_ACCOUNT_RESPONSE = 8 * 1024 * 1024;

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function accountName(value) {
  const normalized = text(value);
  if (!normalized || normalized.length > 100
    || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(normalized)) {
    throw new ProxyError('INVALID_BILLING_ACCOUNT', 400);
  }
  return normalized;
}

function requestHeaders(token, apiVersion = false) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    ...(apiVersion ? { 'X-GitHub-Api-Version': GITHUB_API_VERSION } : {}),
    'User-Agent': 'GitHubCopilotChat/0.26.7',
    'Editor-Version': 'vscode/1.99.3',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'Copilot-Integration-Id': 'copilot-developer-app',
  };
}

async function readJson(response, codePrefix) {
  if (!response.ok) {
    const status = response.status;
    await response.body?.cancel();
    throw new ProxyError(`${codePrefix}_${status}`, status >= 500 ? 502 : status);
  }
  return limitedJson(response, MAX_ACCOUNT_RESPONSE);
}

function sum(values) {
  return values.reduce((total, value) => {
    const numeric = finiteNumber(value);
    return total + (numeric === null ? 0 : numeric);
  }, 0);
}

function billingItem(value) {
  const item = record(value);
  if (!item) return null;
  return {
    product: text(item.product),
    sku: text(item.sku),
    model: text(item.model),
    unitType: text(item.unitType),
    pricePerUnit: finiteNumber(item.pricePerUnit),
    grossQuantity: finiteNumber(item.grossQuantity),
    grossAmount: finiteNumber(item.grossAmount),
    discountQuantity: finiteNumber(item.discountQuantity),
    discountAmount: finiteNumber(item.discountAmount),
    netQuantity: finiteNumber(item.netQuantity),
    netAmount: finiteNumber(item.netAmount),
    tokenInput: finiteNumber(item.tokenInput),
    tokenOutput: finiteNumber(item.tokenOutput),
    tokenImageInput: finiteNumber(item.tokenImageInput),
    tokenImageOutput: finiteNumber(item.tokenImageOutput),
    tokenCacheRead: finiteNumber(item.tokenCacheRead),
    tokenCacheWrite: finiteNumber(item.tokenCacheWrite),
  };
}

export function normalizeBillingReport(payload) {
  const document = record(payload);
  if (!document) throw new ProxyError('INVALID_BILLING_USAGE', 502);
  const items = Array.isArray(document.usageItems)
    ? document.usageItems.map(billingItem).filter(Boolean)
    : [];
  const byModel = new Map();
  for (const item of items) {
    const key = item.model || 'unknown';
    const current = byModel.get(key) || {
      model: key,
      grossQuantity: 0,
      discountQuantity: 0,
      netQuantity: 0,
      grossAmount: 0,
      discountAmount: 0,
      netAmount: 0,
      tokenInput: 0,
      tokenOutput: 0,
      tokenImageInput: 0,
      tokenImageOutput: 0,
      tokenCacheRead: 0,
      tokenCacheWrite: 0,
    };
    for (const field of ['grossQuantity', 'discountQuantity', 'netQuantity',
      'grossAmount', 'discountAmount', 'netAmount', 'tokenInput', 'tokenOutput',
      'tokenImageInput', 'tokenImageOutput', 'tokenCacheRead', 'tokenCacheWrite']) {
      current[field] += finiteNumber(item[field]) || 0;
    }
    byModel.set(key, current);
  }
  const timePeriod = record(document.timePeriod);
  return {
    period: timePeriod ? {
      year: finiteNumber(timePeriod.year),
      ...(timePeriod.month !== undefined ? { month: finiteNumber(timePeriod.month) } : {}),
      ...(timePeriod.day !== undefined ? { day: finiteNumber(timePeriod.day) } : {}),
    } : null,
    itemCount: items.length,
    totals: {
      grossQuantity: sum(items.map(item => item.grossQuantity)),
      discountQuantity: sum(items.map(item => item.discountQuantity)),
      netQuantity: sum(items.map(item => item.netQuantity)),
      grossAmount: sum(items.map(item => item.grossAmount)),
      discountAmount: sum(items.map(item => item.discountAmount)),
      netAmount: sum(items.map(item => item.netAmount)),
      tokenInput: sum(items.map(item => item.tokenInput)),
      tokenOutput: sum(items.map(item => item.tokenOutput)),
      tokenImageInput: sum(items.map(item => item.tokenImageInput)),
      tokenImageOutput: sum(items.map(item => item.tokenImageOutput)),
      tokenCacheRead: sum(items.map(item => item.tokenCacheRead)),
      tokenCacheWrite: sum(items.map(item => item.tokenCacheWrite)),
    },
    byModel: [...byModel.values()].sort((left, right) => right.netQuantity - left.netQuantity),
  };
}

export function normalizeCopilotQuota(payload) {
  const document = record(payload);
  if (!document) throw new ProxyError('INVALID_COPILOT_QUOTA', 502);
  const snapshots = record(document.quota_snapshots);
  const premium = record(snapshots?.premium_interactions);
  const unlimited = premium?.unlimited === true;
  const entitlement = finiteNumber(premium?.entitlement);
  const remaining = finiteNumber(premium?.remaining ?? premium?.quota_remaining);
  const percentRemaining = finiteNumber(premium?.percent_remaining);
  let usedPercent = null;
  if (!unlimited && entitlement !== 0 && percentRemaining !== null) {
    usedPercent = Math.round(Math.max(0, Math.min(100, 100 - percentRemaining)) * 10) / 10;
  } else if (!unlimited && entitlement !== null && entitlement > 0 && remaining !== null) {
    usedPercent = Math.round(
      Math.max(0, Math.min(100, ((entitlement - remaining) / entitlement) * 100)) * 10,
    ) / 10;
  }
  return {
    source: 'copilot-quota-snapshot',
    plan: text(document.copilot_plan) ?? text(document.access_type_sku),
    unlimited,
    entitlement,
    remaining: remaining === null ? null : Math.max(0, remaining),
    usedPercent,
    percentRemaining: percentRemaining === null ? null : Math.max(0, Math.min(100, percentRemaining)),
    resetsAt: text(document.quota_reset_date_utc)
      ?? text(document.quota_reset_date)
      ?? text(document.limited_user_reset_date),
  };
}

export function createAccountUsage(options = {}) {
  const tokenProvider = options.tokenProvider || ((signal, account, providerId) => {
    const provider = providerId === 'github' ? 'github-personal' : providerId;
    return githubToken(signal, account, providerDefinition(provider).host);
  });
  const fetch = options.fetch || globalThis.fetch;
  const now = options.now || Date.now;
  const providerInfo = providerId => {
    const id = providerId || 'github-personal';
    if (id === 'github') {
      return { id, kind: 'github', host: 'github.com', restApiOrigin: 'https://api.github.com' };
    }
    if (!isProviderId(id) || providerDefinition(id).kind !== 'github') {
      throw new ProxyError('GITHUB_PROVIDER_REQUIRED', 400);
    }
    return providerDefinition(id);
  };
  const requestToken = (signal, account, providerId) =>
    tokenProvider(signal, account, providerId);

  const request = async (url, token, signal, apiVersion = false, codePrefix = 'GITHUB_ACCOUNT_USAGE') => {
    const response = await fetch(url, {
      redirect: 'error',
      headers: requestHeaders(token, apiVersion),
      signal,
    });
    return readJson(response, codePrefix);
  };

  const quota = async (account, signal, providerId = 'github-personal') => {
    const provider = providerInfo(providerId);
    const token = await requestToken(signal, account, provider.id);
    const payload = await request(
      `${provider.restApiOrigin}/copilot_internal/user`,
      token,
      signal,
      false,
      'COPILOT_QUOTA_HTTP',
    );
    return {
      ...normalizeCopilotQuota(payload),
      account: account || null,
      provider: provider.id,
      fetchedAt: new Date(now()).toISOString(),
    };
  };

  const billingScopes = async (account, signal, providerId = 'github-personal') => {
    const provider = providerInfo(providerId);
    const token = await requestToken(signal, account, provider.id);
    const user = await request(
      `${provider.restApiOrigin}/user`,
      token,
      signal,
      true,
      'BILLING_USER_HTTP',
    );
    const login = accountName(user?.login);
    let organizations = [];
    let organizationsStatus = 'available';
    try {
      const response = await request(
        `${provider.restApiOrigin}/user/orgs?per_page=100`,
        token,
        signal,
        true,
        'BILLING_ORGANIZATIONS_HTTP',
      );
      if (Array.isArray(response)) {
        organizations = response
          .map(org => text(org?.login))
          .filter(Boolean)
          .sort((left, right) => left.localeCompare(right));
      }
    } catch (error) {
      if (!(error instanceof ProxyError) || ![401, 403, 404].includes(error.status)) throw error;
      organizationsStatus = 'unavailable';
    }
    return {
      source: 'github-billing',
      provider: provider.id,
      githubAccount: account || null,
      user: { login },
      organizations,
      organizationsStatus,
      fetchedAt: new Date(now()).toISOString(),
    };
  };

  const billing = async ({
    scope, account, year, month, githubAccount, providerId = 'github-personal',
  }, signal) => {
    if (!['user', 'organization'].includes(scope)) throw new ProxyError('INVALID_BILLING_SCOPE', 400);
    const safeAccount = accountName(account);
    if (!Number.isInteger(year) || year < 2024 || year > 2100
      || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new ProxyError('INVALID_BILLING_PERIOD', 400);
    }
    const provider = providerInfo(providerId);
    const token = await requestToken(signal, githubAccount, provider.id);
    const prefix = scope === 'organization' ? `organizations/${safeAccount}` : `users/${safeAccount}`;
    const query = `?year=${year}&month=${month}`;
    const report = async (kind) => {
      const response = await fetch(
        `${provider.restApiOrigin}/${prefix}/settings/billing/${kind}/usage${query}`,
        {
        redirect: 'error',
        headers: requestHeaders(token, true),
        signal,
        },
      );
      if (response.status === 403 || response.status === 404) {
        await response.body?.cancel();
        return { status: response.status === 403 ? 'forbidden' : 'not_found', httpStatus: response.status };
      }
      const payload = await readJson(response, `BILLING_${kind.toUpperCase()}_HTTP`);
      return { status: 'available', httpStatus: 200, ...normalizeBillingReport(payload) };
    };
    const [aiCredits, premiumRequests] = await Promise.all([
      report('ai_credit'),
      report('premium_request'),
    ]);
    return {
      source: 'github-billing',
      provider: provider.id,
      githubAccount: githubAccount || null,
      scope,
      account: safeAccount,
      period: { year, month },
      aiCredits,
      premiumRequests,
      fetchedAt: new Date(now()).toISOString(),
    };
  };

  return { quota, billingScopes, billing };
}
